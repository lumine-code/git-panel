import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import { registerRevealFile } from "../../lib/reveal-file.js";
import StagingView from "../../lib/views/staging-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { flushViews } from "../helpers/etch.js";
import menu from "../../menus/main.json" with { type: "json" };

describe("primary-click list selection", () => {
  const items = ["a", "b", "c", "d", "e"].map((name) => ({ filePath: `${name}.txt` }));

  let view;
  beforeEach(async (t) => {
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: import.meta.dirname,
      unstagedChanges: items,
      stagedChanges: [{ ...items[0] }, { ...items[1] }],
      attemptFileStageOperation: t.mock.fn(),
      discardWorkDirChangesForPaths: t.mock.fn(async () => {}),
      openFiles: t.mock.fn(),
    });
    globalThis.attachToDOM(view.element);
    await flushViews(() => {});
    view.refRoot.get().focus();
    // Range and drag gestures start with an explicitly selected first row.
    await view.selectFirst();
    t.mock.method(view, "showFilePatchItem", () => {});
  });

  afterEach(() => view.destroy());

  function event({ shiftKey = false, primaryModifier = false } = {}) {
    return {
      button: 0,
      ctrlKey: primaryModifier && process.platform !== "darwin",
      metaKey: primaryModifier && process.platform === "darwin",
      shiftKey,
      bubbles: true,
      cancelable: true,
    };
  }

  function mouse(item, type, modifiers) {
    const row = view.listElementsByItem.get(item);
    row.dispatchEvent(new MouseEvent(type, event(modifiers)));
  }

  async function click(item, modifiers) {
    await flushViews(() => {
      for (const type of ["mousedown", "mouseup", "click"]) mouse(item, type, modifiers);
    });
  }

  function selectedItems() {
    return Array.from(view.state.selection.getSelectedItems());
  }

  it("reveals the clicked row on either side while preserving a mixed selection", async (t) => {
    const revealPath = t.mock.fn(async () => "revealed");
    const service = { revealPath };
    const command = "git-panel:reveal-file";
    const registration = registerRevealFile(lumine.commands, () => service);
    const context = lumine.contextMenu.add(menu["context-menu"]);
    try {
      await view.selectAll();
      const before = selectedItems();
      for (const item of [items[3], view.props.stagedChanges[0]]) {
        const row = view.listElementsByItem.get(item);
        const target = row.querySelector(".git-panel-FilePatchListView-path");
        const template = lumine.contextMenu.templateForElement(target);
        assert.equal(template[0].command, "git-panel:show-diff-view");
        const action = template.find((entry) => entry.command === command);
        assert.equal(action.label, "Reveal File in Tree View");
        assert.notEqual(action.enabled, false);
        await lumine.commands.dispatch(target, command);
        assert.deepEqual(
          revealPath.mock.calls.map((call) => call.arguments),
          [
            [
              path.join(import.meta.dirname, item.filePath),
              {
                show: true,
                navigation: true,
              },
            ],
          ],
        );
        revealPath.mock.resetCalls();
        assert.deepEqual(selectedItems(), before);
      }
      const root = view.refRoot.get();
      await lumine.commands.dispatch(root, command);
      assert.deepEqual(
        revealPath.mock.calls.map((call) => call.arguments),
        [
          [
            path.join(import.meta.dirname, view.state.selection.getHeadItem().filePath),
            { show: true, navigation: true },
          ],
        ],
      );
      assert.equal(view.showFilePatchItem.mock.callCount(), 0);
      assert.equal(view.props.openFiles.mock.callCount(), 0);
      assert.equal(lumine.commands.canDispatch(lumine.workspace.getElement(), command), false);
    } finally {
      context.dispose();
      registration.dispose();
    }
  });

  it("disables reveal without a provider, a live row or a selected file", async (t) => {
    const command = "git-panel:reveal-file";
    const root = view.refRoot.get();
    let provider;
    const registration = registerRevealFile(lumine.commands, () => provider);
    try {
      assert.equal(lumine.commands.canDispatch(root, command), false);
      provider = { revealPath: t.mock.fn() };
      assert.equal(lumine.commands.canDispatch(root, command), true);
      await view.updateState({ selection: view.state.selection.clearSelection() });
      assert.equal(lumine.commands.canDispatch(root, command), false);
      const row = view.listElementsByItem.get(items[0]);
      await flushViews(() =>
        view.update({
          ...view.props,
          unstagedChanges: [{ ...items[0], status: "deleted" }],
        }),
      );
      assert.equal(lumine.commands.canDispatch(row, command), false);
      await lumine.commands.dispatch(row, command);
      assert.equal(provider.revealPath.mock.callCount(), 0);
    } finally {
      registration.dispose();
    }
  });

  it("offers Show Diff on both lists and keeps a mixed selection when right-clicked", async (t) => {
    const registration = lumine.contextMenu.add({
      ...menu["context-menu"],
      ".git-panel-FilePatchListView": [
        {
          label: "Stage Files",
          command: "core:confirm",
          beforeGroupContaining: ["git-panel:jump-to-file"],
        },
      ],
    });
    const open = t.mock.method(view, "showPatchDocument", async () => {});
    try {
      await view.selectAll();
      const expected = view.selectedDocument();
      for (const item of [items[0], view.props.stagedChanges[0]]) {
        const row = view.listElementsByItem.get(item);
        await view.contextMenuOnItem(new MouseEvent("contextmenu"), item);
        const template = lumine.contextMenu.templateForElement(row);
        const [action] = template;
        assert.equal(
          template.some((entry) => entry.command === "core:confirm"),
          true,
        );
        assert.equal(action.command, "git-panel:show-diff-view");
        assert.equal(action.label, "Show Diff");
        assert.notEqual(action.enabled, false);
        await lumine.commands.dispatch(row, action.command);
        assert.deepEqual(open.mock.calls.at(-1).arguments, [expected, { activate: false }]);
      }
      assert.equal(open.mock.callCount(), 2);
    } finally {
      registration.dispose();
    }
  });

  it("keeps the row as the context target when right-clicking its padding", async (t) => {
    const item = view.props.stagedChanges[1];
    const row = view.listElementsByItem.get(item);
    const replay = t.mock.fn();
    row.parentElement.addEventListener("contextmenu", (event) => {
      event.stopPropagation();
      replay(event.target);
    });
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.deepEqual(
      replay.mock.calls.map((call) => call.arguments),
      [[row]],
    );
    assert.deepEqual(selectedItems(), [item]);
    assert.equal(
      view.selectedDocument().getURI(),
      PatchDocument.file(import.meta.dirname, item.filePath, "staged").getURI(),
    );
  });

  function drag(row) {
    const dataTransfer = new DataTransfer();
    const options = { bubbles: true, cancelable: true, dataTransfer };
    const started = row.dispatchEvent(new DragEvent("dragstart", options));
    row.dispatchEvent(new DragEvent("dragend", options));
    return { started, descriptor: lumine.workspaceDrops.read(dataTransfer) };
  }

  function startDrag(item) {
    mouse(item, "mousedown");
    const row = view.listElementsByItem.get(item);
    const dataTransfer = new DataTransfer();
    const send = (target, type, options = {}) => {
      const event = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer,
        ...options,
      });
      target.dispatchEvent(event);
      return event;
    };
    send(row, "dragstart");
    return { row, send, dataTransfer };
  }

  for (const [source, target] of [
    ["unstaged", "staged"],
    ["staged", "unstaged"],
  ]) {
    it(`drops only the ${source} rows of a mixed selection onto the ${target} header`, async () => {
      await view.selectAll();
      const list = view.listRefs.get(target).get();
      const group = list.parentElement;
      const header = group.querySelector("header");
      const { row, send } = startDrag(items[0]);
      assert.equal(send(header, "dragover").defaultPrevented, true);
      assert.equal(group.classList.contains("is-drop-target"), true);
      send(header, "dragleave", { relatedTarget: list });
      assert.equal(group.classList.contains("is-drop-target"), true);
      assert.equal(send(header, "drop").defaultPrevented, true);
      send(row, "dragend");
      assert.equal(group.classList.contains("is-drop-target"), false);
      assert.deepEqual(
        view.props.attemptFileStageOperation.mock.calls.map((call) => call.arguments),
        [[view.props[source + "Changes"].map((item) => item.filePath), source]],
      );
      assert.equal(view.showFilePatchItem.mock.callCount(), 0);
    });
  }

  it("uses the original batch after a selection change and accepts an empty target", async () => {
    await flushViews(() => view.update({ ...view.props, stagedChanges: [] }));
    await click(items[1], { shiftKey: true });
    const { send } = startDrag(items[0]);
    await view.selectLast();
    const list = view.listRefs.get("staged").get();
    assert.equal(send(list, "dragover").defaultPrevented, true);
    send(list, "drop");
    send(list, "drop");
    assert.deepEqual(
      view.props.attemptFileStageOperation.mock.calls.map((call) => call.arguments),
      [[["a.txt", "b.txt"], "unstaged"]],
    );
  });

  it("uses the space below a short list up to the next section header", (t) => {
    const root = view.refRoot.get();
    const unstaged = view.listRefs.get("unstaged").get().parentElement;
    const staged = view.listRefs.get("staged").get().parentElement;
    const getBoundingClientRectResult = { top: 10, bottom: 60 };
    t.mock.method(unstaged, "getBoundingClientRect", () => getBoundingClientRectResult);
    const getBoundingClientRectResult2 = { top: 150, bottom: 210 };
    t.mock.method(staged, "getBoundingClientRect", () => getBoundingClientRectResult2);
    const { send } = startDrag(view.props.stagedChanges[0]);
    send(root, "dragover", { clientY: 100 });
    assert.equal(unstaged.classList.contains("is-drop-target"), true);
    send(root, "dragover", { clientY: 220 });
    assert.equal(unstaged.classList.contains("is-drop-target"), false);
    assert.equal(staged.classList.contains("is-drop-target"), false);
    send(root, "drop", { clientY: 100 });
    assert.deepEqual(
      view.props.attemptFileStageOperation.mock.calls.map((call) => call.arguments),
      [[["a.txt"], "staged"]],
    );
  });

  it("clears the target on cancel and ignores same-section, stale and foreign drops", async () => {
    const list = view.listRefs.get("staged").get();
    const first = startDrag(items[0]);
    first.send(first.row, "dragover");
    assert.equal(first.dataTransfer.dropEffect, "none");
    assert.equal(view.element.querySelector(".is-drop-target"), null);
    first.send(first.row, "drop");
    const second = startDrag(items[1]);
    second.send(list, "dragover");
    second.send(second.row, "dragend");
    assert.equal(list.parentElement.classList.contains("is-drop-target"), false);
    second.send(list, "drop");
    const third = startDrag(items[2]);
    third.send(list, "drop", { dataTransfer: first.dataTransfer });
    const fourth = startDrag(items[3]);
    await flushViews(() => view.update({ ...view.props, unstagedChanges: items.slice(0, 3) }));
    fourth.send(list, "drop");
    const fifth = startDrag(items[0]);
    await flushViews(() => view.update({ ...view.props, workingDirectoryPath: "other" }));
    fifth.send(list, "drop");
    assert.equal(view.props.attemptFileStageOperation.mock.callCount(), 0);
  });

  it("drags the whole selection in list order and cancels without opening a preview", async () => {
    await click(items[4], { primaryModifier: true });
    await click(items[2], { primaryModifier: true });
    mouse(items[2], "mousedown", { primaryModifier: true });
    const { started, descriptor } = drag(view.listElementsByItem.get(items[2]));
    assert.equal(started, true);
    assert.equal(descriptor.kind, "paths");
    assert.deepEqual(descriptor.allowedLocations, ["center"]);
    assert.equal(descriptor.effect, "copy");
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(descriptor.items),
      1,
    );
    assert.deepEqual(
      PatchDocument.fromURI(descriptor.items[0].path).entries,
      [items[0], items[2], items[4]].map(({ filePath }) => ({
        relPath: filePath,
        stagingStatus: "unstaged",
      })),
    );
    window.dispatchEvent(new MouseEvent("mouseup"));
    assert.deepEqual(selectedItems(), [items[0], items[2], items[4]]);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
    assert.equal(view.props.attemptFileStageOperation.mock.callCount(), 0);
    await click(items[4]);
    assert.deepEqual(selectedItems(), [items[4]]);
    assert.deepEqual(
      view.showFilePatchItem.mock.calls.map((call) => call.arguments),
      [[items[4].filePath, "unstaged"]],
    );
  });

  it("drags an unselected deleted file by its patch URI across a status refresh", async () => {
    await click(items[3], { shiftKey: true });
    const item = view.props.stagedChanges[1];
    const row = view.listElementsByItem.get(item);
    mouse(item, "mousedown");
    await flushViews(() =>
      view.update({
        ...view.props,
        stagedChanges: [{ ...item, status: "deleted" }],
      }),
    );
    const { descriptor } = drag(row);
    assert.deepEqual(descriptor.items, [
      {
        type: "file",
        path: PatchDocument.file(import.meta.dirname, item.filePath, "staged").getURI(),
      },
    ]);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("rejects a drag after switching repositories between press and drag start", async () => {
    await view.selectAll();
    const refreshed = view.getNextListUpdatePromise();
    const row = view.listElementsByItem.get(items[0]);
    mouse(items[0], "mousedown");
    await flushViews(() => view.update({ ...view.props, workingDirectoryPath: "other" }));
    await refreshed;
    assert.deepEqual(selectedItems(), []);
    // The old press must remain invalid even if the same path is selected again.
    await view.selectFirst();
    assert.deepEqual(selectedItems(), [items[0]]);
    const { started, descriptor } = drag(row);
    assert.equal(started, false);
    assert.equal(descriptor, null);
  });

  for (const end of ["release on another row", "release outside", "blur"]) {
    it(`ends conflict range selection on ${end} and preserves subsequent clicks`, async (t) => {
      const mergeConflicts = ["a", "b", "c", "d"].map((filePath) => ({
        filePath,
        status: { file: "modified", ours: "modified", theirs: "added" },
      }));
      await flushViews(() => view.update({ ...view.props, mergeConflicts }));
      const [first, second, third, fourth] = mergeConflicts;
      const move = (item) =>
        flushViews(() =>
          view.listElementsByItem
            .get(item)
            .dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 })),
        );
      await flushViews(() => mouse(first, "mousedown"));
      await move(third);
      assert.deepEqual(selectedItems(), [first, second, third]);
      if (end === "blur") window.dispatchEvent(new FocusEvent("blur"));
      else if (end === "release outside") window.dispatchEvent(new MouseEvent("mouseup"));
      else mouse(third, "mouseup");
      assert.equal(view.rowPress, null);
      const header = view.element.querySelector(".git-panel-MergeConflictPaths header");
      header.dispatchEvent(new MouseEvent("mousedown", event()));
      await move(fourth);
      assert.deepEqual(selectedItems(), [first, second, third]);
      mouse(fourth, "mouseup");
      const open = t.mock.method(view, "showMergeConflictFileForPath", () => {});
      await click(second);
      assert.deepEqual(selectedItems(), [second]);
      assert.deepEqual(
        open.mock.calls.map((call) => call.arguments),
        [[second.filePath, { activate: true }]],
      );
      await click(fourth, { shiftKey: true });
      assert.deepEqual(selectedItems(), [second, third, fourth]);
    });
  }

  it("keeps conflicts outside Select All and clears the drag image when destroyed", async () => {
    const conflict = {
      filePath: "merge.txt",
      status: { file: "modified", ours: "modified", theirs: "added" },
    };
    await flushViews(() => view.update({ ...view.props, mergeConflicts: [conflict] }));
    await view.selectAll();
    assert.deepEqual(selectedItems(), [...items, ...view.props.stagedChanges]);
    assert.equal(view.listElementsByItem.get(conflict).draggable, false);
    mouse(items[0], "mousedown");
    const { descriptor } = drag(view.listElementsByItem.get(items[0]));
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(
        PatchDocument.fromURI(descriptor.items[0].path).entries,
      ),
      7,
    );
    const preview = view.dragImage;
    assert.ok(preview.textContent.includes("+2 more"));
    await view.destroy();
    assert.equal(preview.isConnected, false);
  });

  it("selects only the clicked item", async () => {
    await click(items[2]);

    assert.deepEqual(selectedItems(), [items[2]]);
    assert.deepEqual(
      view.showFilePatchItem.mock.calls.map((call) => call.arguments),
      [[items[2].filePath, "unstaged"]],
    );
  });

  it("selects a continuous range with shift-click", async () => {
    await click(items[2], { primaryModifier: true });
    await click(items[4], { shiftKey: true });

    assert.deepEqual(selectedItems(), items.slice(2));
  });

  it("adds or removes one item with ctrl-click or cmd-click", async () => {
    await click(items[2], { primaryModifier: true });
    assert.deepEqual(selectedItems(), [items[0], items[2]]);

    await click(items[2], { primaryModifier: true });
    assert.deepEqual(selectedItems(), [items[0]]);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("adds a continuous range with ctrl-shift-click or cmd-shift-click", async () => {
    await click(items[2], { primaryModifier: true });
    await click(items[4], { shiftKey: true, primaryModifier: true });

    assert.deepEqual(selectedItems(), [items[0], ...items.slice(2)]);
  });

  it("keeps the click anchor when neighboring rows are toggled or a range reverses", async () => {
    await click(items[1], { primaryModifier: true });
    await click(items[4], { shiftKey: true });
    assert.deepEqual(selectedItems(), items.slice(1));
    await click(items[2], { shiftKey: true, primaryModifier: true });
    await click(items[0], { shiftKey: true });
    assert.deepEqual(selectedItems(), items.slice(0, 2));
    await click(items[1], { primaryModifier: true });
    await click(items[3], { shiftKey: true });
    assert.deepEqual(selectedItems(), items.slice(1, 4));
  });

  it("shrinks and reverses the range with Shift+Arrow across the original anchor", async () => {
    await click(items[2]);
    await click(items[4], { shiftKey: true });
    await view.selectPrevious(true);
    assert.deepEqual(selectedItems(), items.slice(2, 4));
    await view.selectPrevious(true);
    await view.selectPrevious(true);
    assert.deepEqual(selectedItems(), items.slice(1, 3));
  });

  it("extends the range when Shift-click crosses into the staged list", async () => {
    await click(items[4], { shiftKey: true });
    await click(view.props.stagedChanges[1], { shiftKey: true });
    assert.equal(view.state.selection.getActiveListKey(), "staged");
    assert.deepEqual(selectedItems(), [...items, ...view.props.stagedChanges]);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("extends and shrinks across the section boundary in both directions", async () => {
    await click(items[4]);
    await view.selectNext(true);
    assert.deepEqual(selectedItems(), [items[4], view.props.stagedChanges[0]]);
    await view.selectPrevious(true);
    assert.deepEqual(selectedItems(), [items[4]]);
    await click(view.props.stagedChanges[0]);
    await view.selectPrevious(true);
    assert.deepEqual(selectedItems(), [items[4], view.props.stagedChanges[0]]);
    await view.selectNext(true);
    assert.deepEqual(selectedItems(), [view.props.stagedChanges[0]]);
  });

  it("blocks mixed Git operations and opens a shared working file just once", async () => {
    const staged = view.props.stagedChanges[0];
    await click(staged);
    await click(items[0], { primaryModifier: true });
    const root = view.refRoot.get();
    assert.deepEqual(selectedItems(), [items[0], staged]);
    assert.equal(view.state.selection.getActiveListKey(), "unstaged");
    for (const command of ["core:confirm", "git-panel:discard-changes-in-selected-files"]) {
      assert.equal(lumine.commands.canDispatch(root, command), false);
      await lumine.commands.dispatch(root, command);
    }
    await view.confirmSelectedItems();
    await view.discardChanges();
    assert.equal(view.props.attemptFileStageOperation.mock.callCount(), 0);
    assert.equal(view.props.discardWorkDirChangesForPaths.mock.callCount(), 0);
    await view.openFile();
    assert.deepEqual(
      view.props.openFiles.mock.calls.map((call) => call.arguments),
      [[["a.txt"]]],
    );
    await click(staged, { primaryModifier: true });
    assert.equal(lumine.commands.canDispatch(root, "core:confirm"), true);
    assert.equal(
      lumine.commands.canDispatch(root, "git-panel:discard-changes-in-selected-files"),
      true,
    );
    await lumine.commands.dispatch(root, "core:confirm");
    assert.deepEqual(
      view.props.attemptFileStageOperation.mock.calls.map((call) => call.arguments),
      [[["a.txt"], "unstaged"]],
    );
  });

  it("waits for a click before reducing a selection and preserves double-click staging", async () => {
    await click(items[3], { shiftKey: true });
    mouse(items[1], "mousedown");
    mouse(items[2], "mousemove");
    assert.deepEqual(selectedItems(), items.slice(0, 4));
    mouse(items[1], "mouseup");
    mouse(items[1], "click");
    assert.deepEqual(selectedItems(), [items[1]]);
    assert.deepEqual(
      view.showFilePatchItem.mock.calls.map((call) => call.arguments),
      [[items[1].filePath, "unstaged"]],
    );
    mouse(items[1], "dblclick");
    assert.deepEqual(
      view.props.attemptFileStageOperation.mock.calls.map((call) => call.arguments),
      [[["b.txt"], "unstaged"]],
    );
  });
});
