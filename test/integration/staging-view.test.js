import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import ResolutionProgress from "../../lib/models/conflicts/resolution-progress.js";
import StagingView from "../../lib/views/staging-view.js";
import FilePatchListItemView from "../../lib/views/file-patch-list-item-view.js";
import { flushViews } from "../helpers/etch.js";

describe("native staging list updates", () => {
  let view;
  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  async function createView(count = 50, overrides = {}) {
    const changes = Array.from({ length: count }, (_, index) => ({
      filePath: `file-${index}.txt`,
      status: "modified",
    }));
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: "C:\\native-staging-spec",
      unstagedChanges: changes,
      stagedChanges: [],
      mergeConflicts: [],
      hasUndoHistory: false,
      ...overrides,
    });
    // The standalone fixture has no dock flexbox constraining the scrollport.
    for (const port of view.element.querySelectorAll(".git-panel-StagingView-list"))
      port.style.cssText = "height:160px;width:300px;overflow:auto";
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    return changes;
  }

  it("selects both lists with the platform Select All shortcut from either side", async () => {
    const staged = { filePath: "file-0.txt", status: "modified" };
    const unstaged = await createView(2, { stagedChanges: [staged] });
    const bindings = lumine.keymaps.add(
      "git-staging-select-all-spec",
      lumine.keymaps.readKeymap(path.join(import.meta.dirname, "../../keymaps/main.json")),
    );
    try {
      const list = view.refRoot.get();
      list.focus();
      for (const side of ["unstaged", "staged"]) {
        await flushViews(() => view.quietlySelectItem(staged.filePath, side));
        assert.equal(view.state.selection.getSelectedCount(), 1);
        const key = lumine.keymaps.constructor.buildKeydownEvent("a", {
          target: list,
          ctrl: process.platform !== "darwin",
          cmd: process.platform === "darwin",
        });
        await flushViews(() => lumine.keymaps.handleKeyboardEvent(key));
        assert.equal(key.defaultPrevented, true);
        assert.deepEqual(view.state.selection.getSelectedItems(), new Set([...unstaged, staged]));
        assert.equal(view.state.selection.getActiveListKey(), side);
      }
    } finally {
      bindings.dispose();
    }
  });

  it("keeps the preview button unselected when its tab becomes active", async () => {
    await createView(0, { stagedChanges: [{ filePath: "a.txt", status: "modified" }] });
    const button = view.refCommitPreviewButton.get();
    await flushViews(() => view.updateState({ commitPreviewActive: true }));
    assert.equal(button.classList.contains("selected"), false);
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.title, "Hide all staged changes");
    await flushViews(() => view.updateState({ commitPreviewActive: false }));
    assert.equal(button.title, "See all staged changes");
  });

  it("chooses a specific section from an empty or mixed selection while general focus preserves it", async () => {
    await createView(2, { stagedChanges: [{ filePath: "file-0.txt", status: "modified" }] });
    await flushViews(() => view.updateState({ selection: view.state.selection.clearSelection() }));
    view.setFocus(StagingView.focus.UNSTAGED);
    assert.equal(view.state.selection.getSingleListKey(), "unstaged");
    await view.selectAll();
    view.setFocus(StagingView.focus.STAGING);
    assert.equal(view.state.selection.getSelectedCount(), 3);
    view.setFocus(StagingView.focus.UNSTAGED);
    assert.equal(view.state.selection.getSelectedCount(), 1);
    assert.equal(view.state.selection.getSingleListKey(), "unstaged");
    view.setFocus(StagingView.focus.STAGED);
    assert.equal(view.state.selection.getSingleListKey(), "staged");
    assert.equal(view.hasFocus(), true);
  });

  it("keeps the selected file past 1000 through both unrelated and same-list refreshes", async (t) => {
    const stage = t.mock.fn(async () => {});
    const changes = await createView(1001, { attemptFileStageOperation: stage });
    const list = view.listRefs.get("unstaged").get();
    const footer = () => view.element.querySelector(".git-panel-StagingView-summary");
    const selected = () =>
      list.querySelector(".is-selected .git-panel-FilePatchListView-path")?.textContent;
    assert.ok(list.childElementCount < 80);
    assert.ok(footer().textContent.includes("1001 files"));
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-bottom"));
    assert.equal(selected(), changes[1000].filePath);
    assert.deepEqual(view.getSelectedItemFilePaths(), [changes[1000].filePath]);
    assert.ok(footer().textContent.includes("1 selected"));
    assert.ok(list.childElementCount < 80);
    assert.equal(view.listElementsByItem.get(changes[0]), undefined);
    await flushViews(() => view.update({ ...view.props, stagedChanges: [{ ...changes[0] }] }));
    assert.equal(view.state.selection.getHeadItem(), changes[1000]);
    const refreshed = changes.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    assert.equal(selected(), changes[1000].filePath);
    assert.equal(view.state.selection.getHeadItem(), refreshed[1000]);
    await flushViews(() => lumine.commands.dispatch(list, "core:confirm"));
    assert.deepEqual(globalThis.callArgs(stage), [[[changes[1000].filePath], "unstaged"]]);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-top"));
    assert.equal(selected(), changes[0].filePath);
    await flushViews(() => view.quietlySelectItem(changes[1000].filePath, "unstaged"));
    assert.equal(selected(), changes[1000].filePath);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-top"));
    assert.deepEqual(view.getSelectedItemFilePaths(), [changes[0].filePath]);
  });

  it("reveals the existing last selection on End after scrolling back to the start", async () => {
    const changes = await createView(1001);
    const list = view.listRefs.get("unstaged").get();
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-bottom"));
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    assert.equal(list.querySelector(".is-selected"), null);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-bottom"));
    assert.equal(view.state.selection.getHeadItem(), changes.at(-1));
    assert.ok(list.scrollTop > 0);
    assert.ok(list.querySelector(".is-selected"));
  });

  it("keeps a manually scrolled window through visible and hidden status insertions", async (t) => {
    const style = document.createElement("style");
    style.textContent =
      ".git-panel-StagingView-unstaged > .git-panel-FilePatchListView-item {box-sizing:border-box;height:26px}";
    document.head.append(style);
    t.after(() => style.remove());
    const changes = await createView(1001);
    const list = view.listRefs.get("unstaged").get();
    list.style.flex = "none";
    await flushViews(() => view.selectLast());
    assert.equal(list.clientHeight, 160);
    list.scrollTop = 320 * 26 + 4;
    list.dispatchEvent(new Event("scroll"));
    const anchor = view.listElementsByItem.get(changes[320]);
    const check = () => {
      assert.ok(
        view.listElementsByItem.get(changes[320]) === anchor,
        "retained first visible file",
      );
      assert.ok(
        Math.abs(anchor.getBoundingClientRect().top - list.getBoundingClientRect().top + 4) <= 1,
        "first visible file retained its offset",
      );
      assert.deepEqual(view.getSelectedItemFilePaths(), [changes.at(-1).filePath]);
    };
    check();
    for (const hidden of [false, true]) {
      if (hidden) list.style.display = "none";
      const unstagedChanges = [
        { filePath: `prefix-${hidden}.txt`, status: "added" },
        ...view.props.unstagedChanges,
      ];
      await flushViews(() => view.update({ ...view.props, unstagedChanges }));
      if (hidden) {
        list.style.display = "";
        await globalThis.conditionPromise(
          () => Math.abs(list.scrollTop - (322 * 26 + 4)) <= 1,
          "restored list",
        );
      }
      check();
    }
    await flushViews(() => view.selectLast());
    assert.ok(list.querySelector(".is-selected"));
    await flushViews(() =>
      view.update({ ...view.props, workingDirectoryPath: import.meta.dirname }),
    );
    assert.equal(list.scrollTop, 0);
  });

  it("follows a visible selection across a change in sort order", async () => {
    const changes = await createView(1000);
    await flushViews(() => view.selectFirst());
    const list = view.listRefs.get("unstaged").get();
    assert.equal(list.scrollTop, 0);
    await flushViews(() => view.update({ ...view.props, unstagedChanges: changes.toReversed() }));
    assert.ok(list.scrollTop > 0);
    assert.ok(list.querySelector(".is-selected").textContent.includes(changes[0].filePath));
  });

  it("skips unchanged snapshots and rebinds only the affected file on status changes", async (t) => {
    const commands = { add: t.mock.fn((...args) => lumine.commands.add(...args)) };
    const changes = await createView(1000, { commands });
    const list = view.lists.get("unstaged");
    const props = t.mock.method(list, "propsFor");
    const render = t.mock.method(view, "render");
    commands.add.mock.resetCalls();
    await flushViews(() => view.update({ ...view.props }));
    assert.equal(render.mock.callCount(), 0);
    await flushViews(() => view.selectFirst());
    const unstagedChanges = changes.with(1, { ...changes[1], status: "deleted" });
    await flushViews(() => view.update({ ...view.props, unstagedChanges }));
    assert.equal(props.mock.callCount(), 1);
    assert.ok(props.mock.calls[0].arguments[0] === unstagedChanges[1], "rebound changed row");
    assert.ok(list.viewport.elementAt(0).classList.contains("is-selected"));
    assert.equal(commands.add.mock.callCount(), 0);
    await flushViews(() => view.update({ ...view.props, commands: null }));
    assert.equal(lumine.commands.canDispatch(list.element, "git-panel:show-diff-view"), false);
    await flushViews(() => view.update({ ...view.props, commands }));
    assert.ok(commands.add.mock.callCount() > 0);
    assert.equal(lumine.commands.canDispatch(list.element, "git-panel:show-diff-view"), true);
  });

  it("reveals the newly selected row when crossing the former page boundary in either direction", async () => {
    const changes = await createView(2000);
    const list = view.listRefs.get("unstaged").get();
    list.style.cssText = "height:160px;width:300px;overflow:auto";
    await flushViews(() => view.quietlySelectItem(changes[999].filePath, "unstaged"));
    assert.ok(list.scrollTop > 0);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-down"));
    assert.deepEqual(view.getSelectedItemFilePaths(), [changes[1000].filePath]);
    assert.ok(list.scrollTop > 0);
    assert.ok(
      list.querySelector(".is-selected").getBoundingClientRect().bottom <=
        list.getBoundingClientRect().bottom + 1,
    );
    await flushViews(() => lumine.commands.dispatch(list, "core:move-up"));
    assert.deepEqual(view.getSelectedItemFilePaths(), [changes[999].filePath]);
    assert.ok(list.scrollTop > 0);
    const updated = [{ filePath: "a.txt", status: "added" }, ...changes];
    await flushViews(() => view.update({ ...view.props, unstagedChanges: updated }));
    assert.deepEqual(view.getSelectedItemFilePaths(), [changes[999].filePath]);
    assert.ok(list.scrollTop > 0);
    assert.ok(
      list.querySelector(".is-selected").getBoundingClientRect().bottom <=
        list.getBoundingClientRect().bottom + 1,
    );
  });

  it("discloses offscreen selections and only discards the active unstaged selection", async (t) => {
    const show = t.mock.method(lumine.contextMenu, "show", () => {});
    const discard = t.mock.fn(async () => {});
    const changes = await createView(1000, {
      stagedChanges: [{ filePath: "staged.txt", status: "added" }],
      discardWorkDirChangesForPaths: discard,
    });
    const list = view.listRefs.get("unstaged").get();
    const menu = view.element.querySelector('[aria-label="More staging actions"]');
    const footer = () => view.element.querySelector(".git-panel-StagingView-summary");
    assert.ok(footer().textContent.includes("1000 files"));
    await flushViews(() => view.quietlySelectItem(changes.at(-1).filePath, "unstaged"));
    const expanded = [{ filePath: "a.txt", status: "added" }, ...changes];
    await flushViews(() => view.update({ ...view.props, unstagedChanges: expanded }));
    assert.equal(view.state.selection.getHeadItem(), changes[999]);
    assert.ok(list.querySelector(".is-selected").textContent.includes(changes[999].filePath));
    await flushViews(() => lumine.commands.dispatch(list, "core:select-up"));
    assert.ok(footer().textContent.includes("2 selected"));
    await flushViews(() => view.selectNext());
    await flushViews(() => lumine.commands.dispatch(list, "core:select-all"));
    assert.ok(footer().textContent.includes("1001 selected"));
    const refreshed = expanded.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    assert.ok(footer().textContent.includes("1001 selected"));
    assert.equal(view.state.selection.getSelectedCount(), 1002);
    menu.click();
    assert.equal(lumine.commands.canDispatch(menu, "git-panel:discard-selected"), false);
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    assert.equal(discard.mock.callCount(), 0);
    await flushViews(() =>
      view.updateState({
        selection: view.state.selection.addOrSubtractSelection(view.props.stagedChanges[0]),
      }),
    );
    menu.click();
    assert.ok(show.mock.callCount() > 0);
    assert.ok(show.mock.calls.at(-1).arguments[1][0].label.includes("1001 Selected Files"));
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    assert.deepEqual(globalThis.callArgs(discard), [[refreshed.map((item) => item.filePath)]]);
    await flushViews(() => view.activateList("staged"));
    assert.equal(lumine.commands.canDispatch(menu, "git-panel:discard-selected"), false);
    menu.click();
    assert.equal(lumine.commands.canDispatch(menu, "git-panel:discard-selected"), false);
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    assert.equal(discard.mock.callCount(), 1);
  });

  it("counts conflicts and checks readiness beyond the first window", async (t) => {
    const directory = import.meta.dirname;
    const progress = new ResolutionProgress();
    const conflicts = Array.from({ length: 1001 }, (_, index) => {
      const filePath = `conflict-${index}.txt`;
      const fullPath = path.join(directory, filePath);
      progress.reportDiskMarkerCount(fullPath, index === 1000 ? 1 : 0);
      if (index !== 1000) progress.markResolutionSelected(fullPath);
      return { filePath, status: { file: "modified", ours: "modified", theirs: "added" } };
    });
    const resolveAsOurs = t.mock.fn();
    const stage = t.mock.fn();
    t.mock.method(lumine.contextMenu, "show", () => {});
    await createView(0, {
      workingDirectoryPath: directory,
      resolutionProgress: progress,
      mergeConflicts: conflicts,
      resolveAsOurs,
      attemptFileStageOperation: stage,
    });
    const group = view.element.querySelector(".git-panel-MergeConflictPaths");
    const stageAll = group.querySelector(".git-panel-StagingView-headerButton");
    assert.ok(group.textContent.includes("1001 files"));
    assert.equal(stageAll.disabled, true);
    const resolve = group.querySelector(".git-panel-StagingView-bulkResolveButton");
    resolve.click();
    assert.equal(lumine.commands.canDispatch(resolve, "git-panel:resolve-all-as-ours"), true);
    const refreshed = conflicts.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, mergeConflicts: refreshed }));
    assert.equal(lumine.commands.canDispatch(resolve, "git-panel:resolve-all-as-ours"), false);
    await lumine.commands.dispatch(resolve, "git-panel:resolve-all-as-ours");
    assert.equal(resolveAsOurs.mock.callCount(), 0);
    await flushViews(() =>
      progress.reportDiskMarkerCount(path.join(directory, conflicts[1000].filePath), 0),
    );
    assert.equal(stageAll.disabled, false);
    stageAll.click();
    assert.deepEqual(globalThis.callArgs(stage), [
      [conflicts.map((item) => item.filePath), "unstaged"],
    ]);
  });

  it("keeps every row's DOM identity and moves selection without rendering row contents", async (t) => {
    await createView();
    const before = Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"));
    const render = t.mock.method(FilePatchListItemView.prototype, "render");
    const renderList = t.mock.method(view, "render");
    await flushViews(() => view.selectNext());
    assert.equal(render.mock.callCount(), 0);
    const after = Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"));
    assert.equal(after.length, before.length);
    assert.ok(
      after.every((row, i) => row === before[i]),
      "The visible rows must stay mounted",
    );
    assert.equal(
      view.element.querySelectorAll(".git-panel-FilePatchListView-item.is-selected").length,
      1,
    );
    assert.equal(renderList.mock.callCount(), 0);
    const first = view.element.querySelector(".is-selected");
    await flushViews(() => view.selectNext());
    assert.equal(render.mock.callCount(), 0);
    assert.equal(first.classList.contains("is-selected"), false);
    assert.ok(first.nextElementSibling.classList.contains("is-selected"));
  });

  it("refreshes saved list targets locally and workspace commands on status changes", async (t) => {
    const invalidateAvailability = t.mock.fn();
    const commands = { add: (...args) => lumine.commands.add(...args), invalidateAvailability };
    await createView(3, { commands });
    const target = view.element.querySelector(".git-panel-FilePatchListView-path");
    const outside = document.createElement("input");
    globalThis.attachToDOM(outside);
    outside.focus();
    invalidateAvailability.mock.resetCalls();
    await flushViews(() => view.selectNext());
    const calls = globalThis.callArgs(invalidateAvailability);
    assert.equal(calls.length, 1);
    const scope = calls[0][0].target;
    assert.ok(scope.contains(target) && !scope.contains(outside), "Only staging targets changed");
    assert.ok(document.activeElement === outside, "The saved target should stay unfocused");

    invalidateAvailability.mock.resetCalls();
    await flushViews(() => view.update({ ...view.props, unstagedChanges: [] }));
    assert.deepEqual(globalThis.callArgs(invalidateAvailability), [[]]);
  });

  it("leaves file rows and summary text alone when only preview state changes", async (t) => {
    await createView(1000);
    await flushViews(() => view.selectFirst());
    const list = view.lists.get("unstaged");
    const props = t.mock.method(list, "propsFor");
    const summary = list.element.nextElementSibling;
    const initial = summary.firstChild;
    assert.equal(initial.textContent, "1000 files · 1 selected");
    await flushViews(() => view.updateState({ commitPreviewActive: true }));
    assert.equal(props.mock.callCount(), 0);
    assert.equal(summary.firstChild, initial);
    await flushViews(() => view.selectNext());
    assert.equal(summary.firstChild, initial);
    await flushViews(() => view.selectNext(true));
    assert.equal(summary.textContent, "1000 files · 2 selected");
  });

  it("reveals the active staging list for navigation at its boundary", async (t) => {
    await createView(1);
    await flushViews(() => view.selectFirst());
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    await flushViews(() => view.selectPrevious());
    const list = view.listRefs.get(view.state.selection.getActiveListKey()).getOr(null);
    assert.equal(list?.classList.contains("git-panel-StagingView-list"), true);
    globalThis.assertCalledWith(reveal, list);
    reveal.mock.resetCalls();
    view.element.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("tracks refreshed row objects without replacing their keyed DOM", async () => {
    const changes = await createView(2);
    const oldRows = Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"));
    const refreshed = changes.map((change) => ({ ...change }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    assert.deepEqual(
      Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item")),
      oldRows,
    );
    assert.equal(view.listElementsByItem.get(refreshed[0]), oldRows[0]);
    assert.equal(view.listElementsByItem.get(refreshed[1]), oldRows[1]);
  });

  it("settles a selection update when its view is destroyed before the frame", async () => {
    await createView(2);
    const pending = view.selectNext();
    await view.destroy();
    await flushViews(() => pending);
    assert.equal(view.destroyed, true);
    assert.equal(view.element.isConnected, false);
  });

  it("selects a native context-menu event without a synthetic event API", async (t) => {
    const changes = await createView(2);
    const row = view.listElementsByItem.get(changes[1]);
    const event = {
      target: row,
      type: "contextmenu",
      shiftKey: false,
      stopPropagation: t.mock.fn(),
    };
    await flushViews(() => view.contextMenuOnItem(event, changes[1]));
    assert.ok(event.stopPropagation.mock.callCount() > 0);
    assert.equal(view.state.selection.getHeadItem(), changes[1]);
    await view.destroy();
  });

  it("replays only the latest context menu and cancels pending work on destruction", async (t) => {
    const changes = await createView(3);
    const contextMenu = (index) =>
      view.contextMenuOnItem(
        {
          target: view.listElementsByItem.get(changes[index]),
          type: "contextmenu",
          clientX: index,
          stopPropagation() {},
        },
        changes[index],
      );
    const menu = t.mock.fn();
    view.listElementsByItem.get(changes[1]).parentNode.addEventListener("contextmenu", menu);
    await contextMenu(1);
    await contextMenu(2);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(menu.mock.callCount(), 1);
    assert.equal(menu.mock.calls.at(0).arguments[0].clientX, 2);
    await contextMenu(1);
    assert.equal(view.contextMenuFrame.pending, true);
    await view.destroy();
    assert.equal(view.contextMenuFrame.pending, false);
  });
});
