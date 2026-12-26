import { describe, beforeEach, afterEach, it, mock } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { Range } from "lumine";
import ChangesView from "../../lib/views/changes-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildMultiFilePatch, buildSelectionPatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function hunk(before, oldText, newText, after, start) {
  return {
    oldStartLine: start,
    oldLineCount: 3,
    newStartLine: start,
    newLineCount: 3,
    heading: "",
    lines: [` ${before}`, `-${oldText}`, `+${newText}`, ` ${after}`],
  };
}

function changedFile(
  hunks = [
    hunk("before one", "old one", "new one", "after one", 10),
    hunk("before two", "old two", "new two", "after two", 30),
  ],
) {
  return {
    oldPath: "example.txt",
    newPath: "example.txt",
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks,
  };
}

const fileHeader = "diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n";
const firstHunk = "@@ -10,3 +10,3 @@\n before one\n-old one\n+new one\n after one\n";
const secondHunk = "@@ -30,3 +30,3 @@\n before two\n-old two\n+new two\n after two\n";
const selectedDiff =
  fileHeader +
  "@@ -10,3 +10,4 @@\n before one\n old one\n+new one\n after one\n" +
  "@@ -30,3 +31,2 @@\n before two\n-old two\n after two\n\n";

describe("copying a diff from mounted chunk controls", () => {
  let view, container, stylesheet, clipboard, repository, discardLines;
  const patches = [];

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display:flex;width:1000px;height:500px";
    globalThis.attachToDOM(container);
    clipboard = { write: t.mock.fn(async () => {}) };
    repository = {
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      applyPatchToIndex: t.mock.fn(async () => {}),
      stageFiles: t.mock.fn(async () => {}),
      unstageFiles: t.mock.fn(async () => {}),
      stageFileModeChange: t.mock.fn(async () => {}),
      stageFileSymlinkChange: t.mock.fn(async () => {}),
    };
    discardLines = t.mock.fn(async () => {});
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    for (const patch of patches.splice(0)) patch.dispose();
    container.remove();
    stylesheet.dispose();
  });

  function build(files) {
    const patch = buildMultiFilePatch(files, { largeDiffThreshold: Infinity });
    patches.push(patch);
    return patch;
  }

  async function mount(layout, options = {}) {
    const { files = [changedFile()], multiFilePatch = build(files), ...props } = options;
    view = new ChangesView({
      title: "Changes",
      multiFilePatch,
      stagingStatus: "unstaged",
      surfaceKind: "file",
      readOnly: false,
      initialDiffView: layout,
      clipboard,
      repository,
      discardLines,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
      surface: () => {},
      ...props,
    });
    container.appendChild(view.element);
    await flushViews(() => {});
    await flushViews(() => {});
  }

  function controller() {
    return view.refPatchController.get();
  }

  function patchView() {
    return controller().refView.get();
  }

  function selection() {
    return {
      rows: Array.from(controller().state.selectedRows),
      mode: controller().state.selectionMode,
      ranges: patchView()
        .getCanonicalSelectionRanges()
        .map(({ start, end }) => [start.row, start.column, end.row, end.column]),
    };
  }

  async function selectLines(...texts) {
    const lines = controller().props.multiFilePatch.getBuffer().getText().split("\n");
    const rows = texts.map((text) => {
      const row = lines.indexOf(text);
      assert.ok(row >= 0);
      return row;
    });
    await flushViews(() => {
      // The gutter sets this before selecting rows; the canonical API retains it.
      patchView().nextSelectionMode = "line";
      patchView().setCanonicalSelectionRanges(
        rows.map((row) => new Range([row, 0], [row, Infinity])),
        { autoscroll: false },
      );
    });
    await flushViews(() => {});
    assert.deepEqual(Array.from(controller().state.selectedRows), rows);
    assert.equal(controller().state.selectionMode, "line");
    assert.deepEqual(Array.from(patchView().props.selectedRows), rows);
    assert.equal(patchView().props.selectionMode, "line");
  }

  function actionButton(index, action) {
    return view.element
      .querySelectorAll(".git-panel-HunkHeaderView")
      [index].querySelector(`.git-panel-HunkHeaderView-${action}Button`);
  }

  function copyButton(index) {
    const button = view.element.querySelectorAll(".git-panel-HunkHeaderView-copyButton")[index];
    assert.notEqual(button, undefined);
    return button;
  }

  function clickCopy(index) {
    const button = copyButton(index);
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button.focus();
    button.click();
  }

  function visibleTooltip(index) {
    const id = copyButton(index).getAttribute("aria-describedby");
    return id ? document.getElementById(id) : null;
  }

  function expectCopyFeedback(index, copied) {
    const button = copyButton(index);
    assert.equal(button.classList.contains("icon-clippy"), true);
    assert.equal(button.classList.contains("icon-check"), false);
    const tooltip = visibleTooltip(index);
    if (copied) {
      assert.equal(tooltip?.isConnected, true);
      assert.equal(tooltip?.classList.contains("in"), true);
      assert.equal(tooltip?.querySelector(".tooltip-inner")?.textContent, "Copied");
    } else {
      assert.notEqual(tooltip?.querySelector(".tooltip-inner")?.textContent, "Copied");
      assert.ok(
        !Array.from(
          document.querySelectorAll(".tooltip.in .tooltip-inner"),
          (node) => node.textContent,
        ).includes("Copied"),
      );
    }
  }

  function expectNoMutation() {
    for (const method of [
      "applyPatchToIndex",
      "stageFiles",
      "unstageFiles",
      "stageFileModeChange",
      "stageFileSymlinkChange",
    ])
      assert.equal(repository[method].mock.callCount(), 0);
    assert.equal(discardLines.mock.callCount(), 0);
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`excludes the next nonempty row at column zero from all ${layout} selection actions`, async () => {
      const file = changedFile([
        {
          oldStartLine: 1,
          oldLineCount: 2,
          newStartLine: 1,
          newLineCount: 4,
          heading: "",
          lines: [" before", "+first", "+second", " after"],
        },
      ]);
      await mount(layout, { files: [file] });
      const editor = patchView().refEditor.get();
      await flushViews(() =>
        editor.setSelectedBufferRange(
          [
            [1, 0],
            [2, 0],
          ],
          { autoscroll: false },
        ),
      );
      await flushViews(() => {});
      assert.equal(editor.getSelectedText(), "first\n");
      assert.deepEqual([...controller().state.selectedRows], [1]);
      const click = (name) => flushViews(() => actionButton(0, name).click());
      await click("copy");
      const copied = clipboard.write.mock.calls.at(0).arguments[0];
      assert.ok(copied.includes("+first"));
      assert.ok(!copied.includes("+second"));
      await click("discard");
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[controller().props.multiFilePatch, new Set([1]), repository]],
      );
      const applied = [];
      repository.applyPatchToIndex.mock.mockImplementation(async (patch) =>
        applied.push(patch.toString()),
      );
      await click("stage");
      assert.deepEqual(applied, [copied]);
    });

    for (const stagingStatus of ["unstaged", "staged"]) {
      it(`keeps focus and selection on other lines when using ${stagingStatus} ${layout} hunk buttons`, async () => {
        await mount(layout, { stagingStatus });
        await selectLines("new one");
        const before = selection();
        const outside = document.createElement("button");
        container.appendChild(outside);
        outside.focus();
        const second = view.element.querySelectorAll(".git-panel-HunkHeaderView")[1];
        const click = async (action) => {
          const button = second.querySelector(`.git-panel-HunkHeaderView-${action}Button`);
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          if (button.dispatchEvent(press)) button.focus();
          assert.equal(press.defaultPrevented, true);
          await flushViews(() => button.click());
          assert.equal(document.activeElement, outside);
          assert.deepEqual(selection(), before);
        };
        await click("copy");
        assert.deepEqual(
          clipboard.write.mock.calls.map((call) => call.arguments),
          [[fileHeader + secondHunk + "\n"]],
        );
        if (stagingStatus === "unstaged") {
          await click("discard");
          const patch = controller().props.multiFilePatch;
          const lines = patch.getBuffer().getText().split("\n");
          assert.deepEqual(
            discardLines.mock.calls.map((call) => call.arguments),
            [[patch, new Set([lines.indexOf("old two"), lines.indexOf("new two")]), repository]],
          );
        }
        await click("stage");
        assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
      });
    }

    it(`undoes one complete discard only when every path belongs to the ${layout} unstaged entries`, async (t) => {
      const entries = [
        { relPath: "example.txt", stagingStatus: "unstaged" },
        { relPath: "other.txt", stagingStatus: "unstaged" },
        { relPath: "staged-only.txt", stagingStatus: "staged" },
      ];
      const snapshots = [{ filePath: "example.txt" }, { filePath: "other.txt" }];
      repository.getLastHistorySnapshots = () => snapshots;
      const undoLastDiscard = t.mock.fn(async () => {});
      await mount(layout, {
        multiFilePatch: buildSelectionPatch([
          { stagingStatus: "unstaged", diffs: [changedFile()] },
        ]),
        document: PatchDocument.selection(repository.getWorkingDirectoryPath(), entries),
        surfaceKind: "selection",
        stagingStatus: null,
        undoLastDiscard,
      });
      patches.push(controller().props.multiFilePatch);
      const target = patchView().getScrollmapEditor().getElement();
      assert.equal(lumine.commands.canDispatch(target, "core:undo"), true);
      await flushViews(() => lumine.commands.dispatch(target, "core:undo"));
      assert.deepEqual(
        undoLastDiscard.mock.calls.map((call) => call.arguments),
        [[null, repository]],
      );
      snapshots.push({ filePath: "staged-only.txt" });
      assert.equal(controller().canUndoLastDiscard(), false);
      await controller().undoLastDiscard(null);
      snapshots.length = 0;
      assert.equal(controller().canUndoLastDiscard(), false);
      assert.equal(undoLastDiscard.mock.callCount(), 1);
    });

    it(`blocks mutations but copies both sides of a mixed ${layout} diff`, async () => {
      const patch = buildSelectionPatch([
        {
          stagingStatus: "staged",
          diffs: [changedFile([hunk("before", "head", "index", "after", 1)])],
        },
        { stagingStatus: "unstaged", diffs: [changedFile()] },
      ]);
      patches.push(patch);
      await mount(layout, { multiFilePatch: patch, surfaceKind: "selection", stagingStatus: null });
      const target = patchView().getScrollmapEditor().getElement();
      const command = "git-panel:discard-selected-lines";
      const local = (index) => actionButton(index, "discard");
      assert.equal(local(0).disabled, true);
      local(0).click();
      expectNoMutation();
      await selectLines("index", "new one", "old two");
      const rows = [...controller().state.selectedRows];
      for (const index of [0, 1, 2]) {
        assert.equal(local(index).disabled, true);
        assert.equal(actionButton(index, "stage").disabled, true);
        local(index).click();
        actionButton(index, "stage").click();
      }
      await flushViews(() => clickCopy(1));
      const copied = clipboard.write.mock.calls.at(0).arguments[0];
      assert.ok(copied.includes("+index"));
      assert.ok(copied.includes("+new one"));
      assert.ok(copied.includes("-old two"));
      assert.equal(lumine.commands.canDispatch(target, command), false);
      await controller().discardRows();
      expectNoMutation();
      assert.equal(local(1).getAttribute("aria-label"), "Discard Lines");
      assert.deepEqual([...controller().state.selectedRows], rows);
      await selectLines("new one");
      assert.equal(local(1).disabled, false);
      assert.equal(actionButton(1, "stage").disabled, false);
      assert.equal(lumine.commands.canDispatch(target, command), true);
      assert.equal(local(2).getAttribute("aria-label"), "Discard Hunk");
      await flushViews(() => local(2).click());
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[patch, new Set([rows[2], rows[2] + 1]), repository]],
      );
    });

    it(`applies the full unstaged selection across files from a selected ${layout} hunk and command`, async () => {
      const other = {
        ...changedFile([hunk("context", "old other", "new other", "end", 1)]),
        oldPath: "other.txt",
        newPath: "other.txt",
      };
      const patch = buildSelectionPatch([
        { stagingStatus: "unstaged", diffs: [changedFile()] },
        { stagingStatus: "unstaged", diffs: [other] },
        { stagingStatus: "staged", diffs: [changedFile([hunk("a", "head", "index", "b", 1)])] },
      ]);
      patches.push(patch);
      await mount(layout, { multiFilePatch: patch, surfaceKind: "selection", stagingStatus: null });
      await selectLines("new one", "old other");
      const rows = new Set(controller().state.selectedRows);
      const action = actionButton(2, "discard");
      assert.equal(action.disabled, false);
      await flushViews(() => action.click());
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[patch, rows, repository]],
      );
      discardLines.mock.resetCalls();
      await flushViews(() =>
        lumine.commands.dispatch(
          patchView().getScrollmapEditor().getElement(),
          "git-panel:discard-selected-lines",
        ),
      );
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[patch, rows, repository]],
      );
      assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
      const applied = [];
      repository.applyPatchToIndex.mock.mockImplementation(async (patch) =>
        applied.push(patch.toString()),
      );
      await flushViews(() => actionButton(0, "stage").click());
      assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(applied), 1);
      assert.ok(applied[0].includes("+new one"));
      assert.ok(applied[0].includes("-old other"));
      assert.ok(!applied[0].includes("-old two"));
      assert.ok(!applied[0].includes("+index"));
    });

    it(`copies and discards only the requested side of a partially staged file in ${layout}`, async (t) => {
      const staged = changedFile([hunk("context", "head", "index", "after", 1)]);
      const patch = buildSelectionPatch([
        { stagingStatus: "unstaged", diffs: [changedFile()] },
        { stagingStatus: "staged", diffs: [staged] },
      ]);
      patches.push(patch);
      const discard = t.mock.fn(async () => {});
      await mount(layout, {
        multiFilePatch: patch,
        surfaceKind: "selection",
        stagingStatus: null,
        discardWorkDirChangesForPaths: discard,
      });
      await selectLines("new one");
      const before = selection();
      const [working, indexed] = view.element.querySelectorAll(".git-panel-FilePatchView-header");
      const copyButton = (header) =>
        header.querySelector(".git-panel-FilePatchHeaderView-copyButton");
      const discardButton = (header) =>
        header.querySelector(".git-panel-FilePatchHeaderView-discardButton");
      copyButton(working).click();
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + firstHunk + secondHunk]],
      );
      clipboard.write.mock.resetCalls();
      copyButton(indexed).click();
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + "@@ -1,3 +1,3 @@\n context\n-head\n+index\n after\n"]],
      );
      assert.deepEqual(selection(), before);
      assert.equal(discardButton(indexed).disabled, true);
      discardButton(indexed).click();
      await controller().discardFile(patch.getFilePatches()[1]);
      assert.equal(discard.mock.callCount(), 0);
      assert.equal(discardButton(working).disabled, false);
      await flushViews(() => discardButton(working).click());
      assert.deepEqual(
        discard.mock.calls.map((call) => call.arguments),
        [[["example.txt"], repository]],
      );
      expectNoMutation();
    });

    it(`copies a folded or deferred file in ${layout} without expanding it`, async () => {
      const patch = buildMultiFilePatch([changedFile()], { largeDiffThreshold: 1 });
      patches.push(patch);
      await mount(layout, { multiFilePatch: patch, surfaceKind: "selection" });
      const file = patch.getFilePatches()[0];
      for (let i = 0; i < 2; i++) {
        const status = file.getRenderStatus();
        const copy = view.element.querySelector(".git-panel-FilePatchHeaderView-copyButton");
        copy.click();
        assert.deepEqual(
          clipboard.write.mock.calls.map((call) => call.arguments),
          [[fileHeader + firstHunk + secondHunk]],
        );
        assert.equal(file.getRenderStatus(), status);
        assert.equal(patch.getBuffer().isEmpty(), true);
        clipboard.write.mock.resetCalls();
        await flushViews(() => patchView().changePatchRenderStatus(file, true));
        assert.equal(
          ((item) => item.size ?? item.length ?? Object.keys(item).length)(file.getHunks()),
          2,
        );
        await flushViews(() => patchView().changePatchRenderStatus(file, false));
      }
      expectNoMutation();
    });

    it(`updates the active ${layout} hunk after switching layouts`, async (t) => {
      await mount(layout === "unified" ? "side-by-side" : "unified");
      await flushViews(() => view.setDiffView(layout));
      const renderEditor = t.mock.method(patchView(), "renderPatchEditor");
      await selectLines("new one");
      assert.equal(copyButton(0).getAttribute("aria-label"), "Copy Lines as Diff");
      await selectLines("old two");
      assert.equal(copyButton(0).getAttribute("aria-label"), "Copy Hunk Diff");
      assert.equal(copyButton(1).getAttribute("aria-label"), "Copy Lines as Diff");
      assert.equal(actionButton(1, "discard").disabled, false);
      assert.equal(renderEditor.mock.callCount(), 0);
    });

    it(`updates only affected ${layout} headers while extending a selection and discards the selected lines`, async (t) => {
      await mount(layout);
      await selectLines("new one");
      const discard = actionButton(1, "discard");
      const renderEditor = t.mock.method(patchView(), "renderPatchEditor");
      await selectLines("new one", "old two");
      assert.equal(copyButton(1).getAttribute("aria-label"), "Copy Lines as Diff");
      await selectLines("old two");
      assert.equal(copyButton(0).getAttribute("aria-label"), "Copy Hunk Diff");
      assert.equal(renderEditor.mock.callCount(), 0);
      assert.equal(discard.disabled, false);
      await flushViews(() => discard.click());
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[controller().props.multiFilePatch, controller().state.selectedRows, repository]],
      );
    });

    it(`copies the clicked ${layout} chunk when selected lines belong to another chunk`, async () => {
      await mount(layout);
      await selectLines("new one");
      const before = selection();
      assert.equal(copyButton(1).getAttribute("aria-label"), "Copy Hunk Diff");
      await flushViews(() => clickCopy(1));
      await flushViews(() => {});
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + secondHunk + "\n"]],
      );
      expectCopyFeedback(1, true);
      assert.deepEqual(selection(), before);
      expectNoMutation();
    });

    it(`acts on every selected line from either ${layout} hunk without adding toolbar actions`, async () => {
      await mount(layout);
      const header = view.element.querySelector(".git-panel-ChangesView-header");
      const height = header.getBoundingClientRect().height;
      await selectLines("new one", "old two");
      assert.equal(header.querySelector(".git-panel-DiffHeaderButton"), null);
      assert.equal(header.getBoundingClientRect().height, height);
      const before = selection();
      for (const index of [0, 1]) {
        assert.equal(copyButton(index).getAttribute("aria-label"), "Copy Lines as Diff");
        assert.equal(actionButton(index, "stage").textContent, "Stage Lines");
        await flushViews(() => clickCopy(index));
        assert.deepEqual(
          clipboard.write.mock.calls.map((call) => call.arguments),
          [[selectedDiff]],
        );
        clipboard.write.mock.resetCalls();
        assert.deepEqual(selection(), before);
      }
      expectNoMutation();
      await flushViews(() => actionButton(1, "discard").click());
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[controller().props.multiFilePatch, new Set(before.rows), repository]],
      );
      const applied = [];
      repository.applyPatchToIndex.mock.mockImplementation(async (patch) =>
        applied.push(patch.toString()),
      );
      await flushViews(() => actionButton(0, "stage").click());
      assert.deepEqual(applied, [selectedDiff]);
      for (const index of [0, 1]) assert.equal(actionButton(index, "stage").disabled, true);
    });

    it(`applies a continuous range crossing two ${layout} hunks from the last header`, async () => {
      await mount(layout);
      await flushViews(() =>
        patchView().setCanonicalSelectionRanges([new Range([2, 0], [5, Infinity])], {
          autoscroll: false,
        }),
      );
      await flushViews(() => {});
      assert.deepEqual([...controller().state.selectedRows], [2, 5]);
      await flushViews(() => clickCopy(1));
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[selectedDiff]],
      );
      await flushViews(() => actionButton(0, "discard").click());
      assert.deepEqual(
        discardLines.mock.calls.map((call) => call.arguments),
        [[controller().props.multiFilePatch, new Set([2, 5]), repository]],
      );
    });

    it(`uses the latest ${layout} selection even if the same two headers remain selected`, async (t) => {
      await mount(layout);
      await selectLines("new one", "old two");
      const renderEditor = t.mock.method(patchView(), "renderPatchEditor");
      await selectLines("old one", "new two");
      await flushViews(() => clickCopy(0));
      const copied = clipboard.write.mock.calls.at(0).arguments[0];
      assert.ok(copied.includes("-old one"));
      assert.ok(copied.includes("+new two"));
      assert.ok(!copied.includes("+new one"));
      assert.ok(!copied.includes("-old two"));
      assert.equal(renderEditor.mock.callCount(), 0);
      await selectLines("new one");
      assert.equal(actionButton(1, "stage").textContent, "Stage Hunk");
      assert.equal(actionButton(0, "stage").textContent, "Stage Lines");
      clipboard.write.mock.resetCalls();
      await flushViews(() => clickCopy(0));
      assert.ok(clipboard.write.mock.calls.at(0).arguments[0].includes("+new one"));
      assert.ok(!clipboard.write.mock.calls.at(0).arguments[0].includes("-old two"));
    });

    it(`offers whole-hunk actions over unchanged context in ${layout}`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await selectLines("old one", "new one");
      assert.equal(actionButton(0, "stage").textContent, "Unstage Lines");
      assert.equal(actionButton(0, "discard").disabled, true);
      await flushViews(() =>
        patchView().setCanonicalSelectionRanges([new Range([0, 0], [0, 0])], { autoscroll: false }),
      );
      await flushViews(() => {});
      assert.equal(actionButton(0, "stage").textContent, "Unstage Hunk");
      assert.equal(actionButton(0, "discard").disabled, true);
      assert.equal(controller().canChangeSelectedRows(), false);
      assert.equal(view.canCopySelection(), false);
      expectNoMutation();
    });

    it(`treats multiple selected ${layout} hunk headers as one selection`, async () => {
      await mount(layout);
      const hunks = controller().props.multiFilePatch.getFilePatches()[0].getHunks();
      const select = (...indices) =>
        flushViews(() =>
          patchView().selectWithMode("hunk", () =>
            patchView().setCanonicalSelectionRanges(
              indices.map((i) => hunks[i].getRange()),
              { autoscroll: false },
            ),
          ),
        );
      await select(0, 1);
      assert.equal(actionButton(0, "stage").textContent, "Stage Hunks");
      assert.equal(actionButton(1, "discard").getAttribute("aria-label"), "Discard Hunks");
      await flushViews(() => clickCopy(1));
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + firstHunk + secondHunk + "\n"]],
      );
      await select(0);
      assert.equal(actionButton(0, "stage").textContent, "Stage Hunk");
      assert.equal(actionButton(1, "stage").textContent, "Stage Hunk");
    });

    it(`copies forward changes from a staged ${layout} chunk without unstaging them`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await flushViews(() => clickCopy(0));
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + firstHunk + "\n"]],
      );
      expectNoMutation();
    });

    it(`unstages the full selection from a selected ${layout} hunk`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await selectLines("new one", "old two");
      const action = actionButton(1, "stage");
      assert.equal(action.textContent, "Unstage Lines");
      assert.equal(action.disabled, false);
      const local = view.element.querySelectorAll(".git-panel-HunkHeaderView-stageButton");
      assert.deepEqual(
        [...local].map((button) => button.textContent),
        ["Unstage Lines", "Unstage Lines"],
      );
      const reversed = controller().props.multiFilePatch.getUnstagePatchForLines(
        controller().state.selectedRows,
      );
      patches.push(reversed);
      const applied = [];
      repository.applyPatchToIndex.mock.mockImplementation(async (patch) =>
        applied.push(patch.toString()),
      );
      await flushViews(() => action.click());
      assert.deepEqual(applied, [reversed.toString()]);
      assert.equal(action.disabled, true);
    });

    it(`keeps copy available on a read-only ${layout} commit`, async () => {
      await mount(layout, { readOnly: true, surfaceKind: "commit" });
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView-stageButton"), null);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView-discardButton"), null);
      assert.equal(
        view.element.querySelector(".git-panel-DiffToolbar .git-panel-DiffHeaderButton"),
        null,
      );
      const before = selection();
      await flushViews(() => clickCopy(0));
      assert.deepEqual(
        clipboard.write.mock.calls.map((call) => call.arguments),
        [[fileHeader + firstHunk + "\n"]],
      );
      assert.deepEqual(selection(), before);
      expectNoMutation();
    });
  }

  it("copies selected changes across files without copying either complete file", async () => {
    await mount("unified", {
      surfaceKind: undefined,
      files: [
        changedFile([hunk("before one", "old one", "new one", "after one", 10)]),
        {
          ...changedFile([hunk("before other", "old other", "new other", "after other", 30)]),
          oldPath: "another.txt",
          newPath: "another.txt",
        },
      ],
    });
    await selectLines("new one", "old other");
    assert.equal(actionButton(0, "discard").disabled, false);
    const before = selection();
    await flushViews(() => clickCopy(0));
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [
        [
          fileHeader +
            "@@ -10,3 +10,4 @@\n before one\n old one\n+new one\n after one\n" +
            "diff --git a/another.txt b/another.txt\n--- a/another.txt\n+++ b/another.txt\n" +
            "@@ -30,3 +30,2 @@\n before other\n-old other\n after other\n\n",
        ],
      ],
    );
    assert.deepEqual(selection(), before);
    expectNoMutation();
  });

  it("copies mode-only file changes without empty text hunks", async () => {
    await mount("unified", { files: [{ ...changedFile([]), newMode: "100755" }] });
    view.element.querySelector(".git-panel-FilePatchHeaderView-copyButton").click();
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [["diff --git a/example.txt b/example.txt\nold mode 100644\nnew mode 100755\n"]],
    );
    expectNoMutation();
  });

  it("includes the addition mode, native path and missing final newline", async () => {
    await mount("unified", {
      files: [
        {
          oldPath: null,
          newPath: path.join("dir", "new file.txt"),
          oldMode: null,
          newMode: "100755",
          status: "added",
          hunks: [
            {
              oldStartLine: 0,
              oldLineCount: 0,
              newStartLine: 1,
              newLineCount: 1,
              heading: "",
              lines: ["+new", "\\ No newline at end of file"],
            },
          ],
        },
      ],
    });
    await flushViews(() => clickCopy(0));
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [
        [
          "diff --git a/dir/new file.txt b/dir/new file.txt\n" +
            "new file mode 100755\n--- /dev/null\n+++ b/dir/new file.txt\n" +
            "@@ -0,0 +1,1 @@\n+new\n\\ No newline at end of file\n\n",
        ],
      ],
    );
    expectNoMutation();
  });

  it("keeps full file deletion headers and the missing final newline", async () => {
    await mount("unified", {
      files: [
        {
          oldPath: "removed.txt",
          newPath: null,
          oldMode: "100644",
          newMode: null,
          status: "deleted",
          hunks: [
            {
              oldStartLine: 1,
              oldLineCount: 1,
              newStartLine: 0,
              newLineCount: 0,
              heading: "",
              lines: ["-gone", "\\ No newline at end of file"],
            },
          ],
        },
      ],
    });
    await flushViews(() => clickCopy(0));
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [
        [
          "diff --git a/removed.txt b/removed.txt\n" +
            "deleted file mode 100644\n--- a/removed.txt\n+++ /dev/null\n" +
            "@@ -1,1 +0,0 @@\n-gone\n\\ No newline at end of file\n\n",
        ],
      ],
    );
    expectNoMutation();
  });

  it("captures the clicked snapshot before an asynchronous clipboard write and refresh", async () => {
    let finishWrite;
    const mockResult = new Promise((resolve) => {
      finishWrite = resolve;
    });
    clipboard.write.mock.mockImplementation(() => mockResult);
    await mount("unified", { readOnly: true, surfaceKind: "commit" });
    const oldSnapshot = controller().props.multiFilePatch;
    await flushViews(() => clickCopy(0));
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [[fileHeader + firstHunk + "\n"]],
    );
    expectCopyFeedback(0, false);
    await flushViews(() =>
      view.update({
        ...view.props,
        multiFilePatch: build([
          changedFile([hunk("before refresh", "old refresh", "new refresh", "after refresh", 50)]),
        ]),
      }),
    );
    assert.equal(oldSnapshot.isDisposed(), true);
    finishWrite();
    await flushViews(() => {});
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [[fileHeader + firstHunk + "\n"]],
    );
    expectCopyFeedback(0, false);
    expectNoMutation();
  });

  it("does not show success when the clipboard rejects the write", async (t) => {
    const notificationManager = { addError: t.mock.fn() };
    await mount("unified", { notificationManager });
    clipboard.write.mock.mockImplementation(async () => {
      throw new Error("Clipboard write rejected");
    });
    await flushViews(() => clickCopy(0));
    expectCopyFeedback(0, false);
    assert.deepEqual(
      notificationManager.addError.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to copy diff",
          {
            detail: "Clipboard write rejected",
            dismissable: true,
          },
        ],
      ],
    );
    expectNoMutation();
  });

  it("clears earlier success while another copy is pending and keeps it cleared after failure", async (t) => {
    const notificationManager = { addError: t.mock.fn() };
    await mount("unified", { notificationManager });
    await flushViews(() => clickCopy(0));
    await flushViews(() => {});
    expectCopyFeedback(0, true);
    let rejectWrite;
    const mockResult2 = new Promise((resolve, reject) => {
      rejectWrite = reject;
    });
    clipboard.write.mock.mockImplementation(() => mockResult2);
    await flushViews(() => clickCopy(0));
    assert.equal(clipboard.write.mock.callCount(), 2);
    expectCopyFeedback(0, false);
    rejectWrite(new Error("Clipboard write rejected"));
    await flushViews(() => {});
    expectCopyFeedback(0, false);
    assert.deepEqual(
      notificationManager.addError.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to copy diff",
          {
            detail: "Clipboard write rejected",
            dismissable: true,
          },
        ],
      ],
    );
    expectNoMutation();
  });

  it("shows Copied after each immediate successful click and then restores the hover hint", async () => {
    await mount("unified");
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      for (let count = 1; count <= 2; count++) {
        await flushViews(() => clickCopy(0));
        await flushViews(() => {});
        assert.equal(clipboard.write.mock.callCount(), count);
        expectCopyFeedback(0, true);
      }
      mock.timers.tick(1500);
      await flushViews(() => {});
      await flushViews(() => {});
      expectCopyFeedback(0, false);
      copyButton(0).dispatchEvent(new MouseEvent("mouseenter"));
      mock.timers.tick(1000);
      await flushViews(() => {});
      assert.equal(
        visibleTooltip(0)?.querySelector(".tooltip-inner")?.textContent,
        "Copy Hunk Diff",
      );
      expectNoMutation();
    } finally {
      mock.timers.reset();
    }
  });

  it("leaves the clipboard unchanged when no changed rows are selected", async () => {
    await mount("unified");
    await flushViews(() =>
      patchView().setCanonicalSelectionRanges([new Range([0, 0], [0, Infinity])], {
        autoscroll: false,
      }),
    );
    assert.deepEqual(Array.from(controller().state.selectedRows), []);
    await controller().copyRows();
    assert.equal(clipboard.write.mock.callCount(), 0);
    expectNoMutation();
  });
});
