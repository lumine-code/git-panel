/** @babel */
import path from "path";
import { Range } from "lumine";
import ChangesView from "../lib/views/changes-view.js";
import PatchDocument from "../lib/models/patch-document.js";
import { buildMultiFilePatch, buildSelectionPatch } from "../lib/models/patch/index.js";
import { flushViews } from "./helpers/etch.js";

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

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display:flex;width:1000px;height:500px";
    jasmine.attachToDOM(container);
    clipboard = { write: jasmine.createSpy("copy unified diff").and.resolveTo() };
    repository = {
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      applyPatchToIndex: jasmine.createSpy("stage rows").and.resolveTo(),
      stageFiles: jasmine.createSpy("stage files").and.resolveTo(),
      unstageFiles: jasmine.createSpy("unstage files").and.resolveTo(),
      stageFileModeChange: jasmine.createSpy("stage mode").and.resolveTo(),
      stageFileSymlinkChange: jasmine.createSpy("stage symlink").and.resolveTo(),
    };
    discardLines = jasmine.createSpy("discard rows").and.resolveTo();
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
      expect(row).toBeGreaterThanOrEqual(0);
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
    expect(Array.from(controller().state.selectedRows)).toEqual(rows);
    expect(controller().state.selectionMode).toBe("line");
    expect(Array.from(patchView().props.selectedRows)).toEqual(rows);
    expect(patchView().props.selectionMode).toBe("line");
  }

  function actionButton(index, action) {
    return view.element
      .querySelectorAll(".git-panel-HunkHeaderView")
      [index].querySelector(`.git-panel-HunkHeaderView-${action}Button`);
  }

  function copyButton(index) {
    const button = view.element.querySelectorAll(".git-panel-HunkHeaderView-copyButton")[index];
    expect(button).toBeDefined();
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
    expect(button.classList.contains("icon-clippy")).toBe(true);
    expect(button.classList.contains("icon-check")).toBe(false);
    const tooltip = visibleTooltip(index);
    if (copied) {
      expect(tooltip?.isConnected).toBe(true);
      expect(tooltip?.classList.contains("in")).toBe(true);
      expect(tooltip?.querySelector(".tooltip-inner")?.textContent).toBe("Copied");
    } else {
      expect(tooltip?.querySelector(".tooltip-inner")?.textContent).not.toBe("Copied");
      expect(
        Array.from(
          document.querySelectorAll(".tooltip.in .tooltip-inner"),
          (node) => node.textContent,
        ),
      ).not.toContain("Copied");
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
      expect(repository[method]).not.toHaveBeenCalled();
    expect(discardLines).not.toHaveBeenCalled();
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
      expect(editor.getSelectedText()).toBe("first\n");
      expect([...controller().state.selectedRows]).toEqual([1]);
      const click = (name) => flushViews(() => actionButton(0, name).click());
      await click("copy");
      const copied = clipboard.write.calls.first().args[0];
      expect(copied).toContain("+first");
      expect(copied).not.toContain("+second");
      await click("discard");
      expect(discardLines).toHaveBeenCalledOnceWith(
        controller().props.multiFilePatch,
        new Set([1]),
        repository,
      );
      const applied = [];
      repository.applyPatchToIndex.and.callFake(async (patch) => applied.push(patch.toString()));
      await click("stage");
      expect(applied).toEqual([copied]);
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
          expect(press.defaultPrevented).toBeTrue();
          await flushViews(() => button.click());
          expect(document.activeElement).toBe(outside);
          expect(selection()).toEqual(before);
        };
        await click("copy");
        expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + secondHunk + "\n");
        if (stagingStatus === "unstaged") {
          await click("discard");
          const patch = controller().props.multiFilePatch;
          const lines = patch.getBuffer().getText().split("\n");
          expect(discardLines).toHaveBeenCalledOnceWith(
            patch,
            new Set([lines.indexOf("old two"), lines.indexOf("new two")]),
            repository,
          );
        }
        await click("stage");
        expect(repository.applyPatchToIndex).toHaveBeenCalledTimes(1);
      });
    }

    it(`undoes one complete discard only when every path belongs to the ${layout} unstaged entries`, async () => {
      const entries = [
        { relPath: "example.txt", stagingStatus: "unstaged" },
        { relPath: "other.txt", stagingStatus: "unstaged" },
        { relPath: "staged-only.txt", stagingStatus: "staged" },
      ];
      const snapshots = [{ filePath: "example.txt" }, { filePath: "other.txt" }];
      repository.getLastHistorySnapshots = () => snapshots;
      const undoLastDiscard = jasmine.createSpy("undo combined discard").and.resolveTo();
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
      expect(lumine.commands.canDispatch(target, "core:undo")).toBeTrue();
      await flushViews(() => lumine.commands.dispatch(target, "core:undo"));
      expect(undoLastDiscard).toHaveBeenCalledOnceWith(null, repository);
      snapshots.push({ filePath: "staged-only.txt" });
      expect(controller().canUndoLastDiscard()).toBeFalse();
      await controller().undoLastDiscard(null);
      snapshots.length = 0;
      expect(controller().canUndoLastDiscard()).toBeFalse();
      expect(undoLastDiscard).toHaveBeenCalledTimes(1);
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
      expect(local(0).disabled).toBeTrue();
      local(0).click();
      expectNoMutation();
      await selectLines("index", "new one", "old two");
      const rows = [...controller().state.selectedRows];
      for (const index of [0, 1, 2]) {
        expect(local(index).disabled).toBeTrue();
        expect(actionButton(index, "stage").disabled).toBeTrue();
        local(index).click();
        actionButton(index, "stage").click();
      }
      await flushViews(() => clickCopy(1));
      const copied = clipboard.write.calls.first().args[0];
      expect(copied).toContain("+index");
      expect(copied).toContain("+new one");
      expect(copied).toContain("-old two");
      expect(lumine.commands.canDispatch(target, command)).toBeFalse();
      await controller().discardRows();
      expectNoMutation();
      expect(local(1).getAttribute("aria-label")).toBe("Discard Lines");
      expect([...controller().state.selectedRows]).toEqual(rows);
      await selectLines("new one");
      expect(local(1).disabled).toBeFalse();
      expect(actionButton(1, "stage").disabled).toBeFalse();
      expect(lumine.commands.canDispatch(target, command)).toBeTrue();
      expect(local(2).getAttribute("aria-label")).toBe("Discard Hunk");
      await flushViews(() => local(2).click());
      expect(discardLines).toHaveBeenCalledOnceWith(
        patch,
        new Set([rows[2], rows[2] + 1]),
        repository,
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
      expect(action.disabled).toBeFalse();
      await flushViews(() => action.click());
      expect(discardLines).toHaveBeenCalledOnceWith(patch, rows, repository);
      discardLines.calls.reset();
      await flushViews(() =>
        lumine.commands.dispatch(
          patchView().getScrollmapEditor().getElement(),
          "git-panel:discard-selected-lines",
        ),
      );
      expect(discardLines).toHaveBeenCalledOnceWith(patch, rows, repository);
      expect(repository.applyPatchToIndex).not.toHaveBeenCalled();
      const applied = [];
      repository.applyPatchToIndex.and.callFake(async (patch) => applied.push(patch.toString()));
      await flushViews(() => actionButton(0, "stage").click());
      expect(applied).toHaveSize(1);
      expect(applied[0]).toContain("+new one");
      expect(applied[0]).toContain("-old other");
      expect(applied[0]).not.toContain("-old two");
      expect(applied[0]).not.toContain("+index");
    });

    it(`copies and discards only the requested side of a partially staged file in ${layout}`, async () => {
      const staged = changedFile([hunk("context", "head", "index", "after", 1)]);
      const patch = buildSelectionPatch([
        { stagingStatus: "unstaged", diffs: [changedFile()] },
        { stagingStatus: "staged", diffs: [staged] },
      ]);
      patches.push(patch);
      const discard = jasmine.createSpy("discard files").and.resolveTo();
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
      expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + secondHunk);
      clipboard.write.calls.reset();
      copyButton(indexed).click();
      expect(clipboard.write).toHaveBeenCalledOnceWith(
        fileHeader + "@@ -1,3 +1,3 @@\n context\n-head\n+index\n after\n",
      );
      expect(selection()).toEqual(before);
      expect(discardButton(indexed).disabled).toBeTrue();
      discardButton(indexed).click();
      await controller().discardFile(patch.getFilePatches()[1]);
      expect(discard).not.toHaveBeenCalled();
      expect(discardButton(working).disabled).toBeFalse();
      await flushViews(() => discardButton(working).click());
      expect(discard).toHaveBeenCalledOnceWith(["example.txt"], repository);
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
        expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + secondHunk);
        expect(file.getRenderStatus()).toBe(status);
        expect(patch.getBuffer().isEmpty()).toBeTrue();
        clipboard.write.calls.reset();
        await flushViews(() => patchView().changePatchRenderStatus(file, true));
        expect(file.getHunks()).toHaveSize(2);
        await flushViews(() => patchView().changePatchRenderStatus(file, false));
      }
      expectNoMutation();
    });

    it(`updates the active ${layout} hunk after switching layouts`, async () => {
      await mount(layout === "unified" ? "side-by-side" : "unified");
      await flushViews(() => view.setDiffView(layout));
      const renderEditor = spyOn(patchView(), "renderPatchEditor").and.callThrough();
      await selectLines("new one");
      expect(copyButton(0).getAttribute("aria-label")).toBe("Copy Lines as Diff");
      await selectLines("old two");
      expect(copyButton(0).getAttribute("aria-label")).toBe("Copy Hunk Diff");
      expect(copyButton(1).getAttribute("aria-label")).toBe("Copy Lines as Diff");
      expect(actionButton(1, "discard").disabled).toBeFalse();
      expect(renderEditor).not.toHaveBeenCalled();
    });

    it(`updates only affected ${layout} headers while extending a selection and discards the selected lines`, async () => {
      await mount(layout);
      await selectLines("new one");
      const discard = actionButton(1, "discard");
      const renderEditor = spyOn(patchView(), "renderPatchEditor").and.callThrough();
      await selectLines("new one", "old two");
      expect(copyButton(1).getAttribute("aria-label")).toBe("Copy Lines as Diff");
      await selectLines("old two");
      expect(copyButton(0).getAttribute("aria-label")).toBe("Copy Hunk Diff");
      expect(renderEditor).not.toHaveBeenCalled();
      expect(discard.disabled).toBeFalse();
      await flushViews(() => discard.click());
      expect(discardLines).toHaveBeenCalledOnceWith(
        controller().props.multiFilePatch,
        controller().state.selectedRows,
        repository,
      );
    });

    it(`copies the clicked ${layout} chunk when selected lines belong to another chunk`, async () => {
      await mount(layout);
      await selectLines("new one");
      const before = selection();
      expect(copyButton(1).getAttribute("aria-label")).toBe("Copy Hunk Diff");
      await flushViews(() => clickCopy(1));
      await flushViews(() => {});
      expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + secondHunk + "\n");
      expectCopyFeedback(1, true);
      expect(selection()).toEqual(before);
      expectNoMutation();
    });

    it(`acts on every selected line from either ${layout} hunk without adding toolbar actions`, async () => {
      await mount(layout);
      const header = view.element.querySelector(".git-panel-ChangesView-header");
      const height = header.getBoundingClientRect().height;
      await selectLines("new one", "old two");
      expect(header.querySelector(".git-panel-DiffHeaderButton")).toBeNull();
      expect(header.getBoundingClientRect().height).toBe(height);
      const before = selection();
      for (const index of [0, 1]) {
        expect(copyButton(index).getAttribute("aria-label")).toBe("Copy Lines as Diff");
        expect(actionButton(index, "stage").textContent).toBe("Stage Lines");
        await flushViews(() => clickCopy(index));
        expect(clipboard.write).toHaveBeenCalledOnceWith(selectedDiff);
        clipboard.write.calls.reset();
        expect(selection()).toEqual(before);
      }
      expectNoMutation();
      await flushViews(() => actionButton(1, "discard").click());
      expect(discardLines).toHaveBeenCalledOnceWith(
        controller().props.multiFilePatch,
        new Set(before.rows),
        repository,
      );
      const applied = [];
      repository.applyPatchToIndex.and.callFake(async (patch) => applied.push(patch.toString()));
      await flushViews(() => actionButton(0, "stage").click());
      expect(applied).toEqual([selectedDiff]);
      for (const index of [0, 1]) expect(actionButton(index, "stage").disabled).toBeTrue();
    });

    it(`applies a continuous range crossing two ${layout} hunks from the last header`, async () => {
      await mount(layout);
      await flushViews(() =>
        patchView().setCanonicalSelectionRanges([new Range([2, 0], [5, Infinity])], {
          autoscroll: false,
        }),
      );
      await flushViews(() => {});
      expect([...controller().state.selectedRows]).toEqual([2, 5]);
      await flushViews(() => clickCopy(1));
      expect(clipboard.write).toHaveBeenCalledOnceWith(selectedDiff);
      await flushViews(() => actionButton(0, "discard").click());
      expect(discardLines).toHaveBeenCalledOnceWith(
        controller().props.multiFilePatch,
        new Set([2, 5]),
        repository,
      );
    });

    it(`uses the latest ${layout} selection even if the same two headers remain selected`, async () => {
      await mount(layout);
      await selectLines("new one", "old two");
      const renderEditor = spyOn(patchView(), "renderPatchEditor").and.callThrough();
      await selectLines("old one", "new two");
      await flushViews(() => clickCopy(0));
      const copied = clipboard.write.calls.first().args[0];
      expect(copied).toContain("-old one");
      expect(copied).toContain("+new two");
      expect(copied).not.toContain("+new one");
      expect(copied).not.toContain("-old two");
      expect(renderEditor).not.toHaveBeenCalled();
      await selectLines("new one");
      expect(actionButton(1, "stage").textContent).toBe("Stage Hunk");
      expect(actionButton(0, "stage").textContent).toBe("Stage Lines");
      clipboard.write.calls.reset();
      await flushViews(() => clickCopy(0));
      expect(clipboard.write.calls.first().args[0]).toContain("+new one");
      expect(clipboard.write.calls.first().args[0]).not.toContain("-old two");
    });

    it(`offers whole-hunk actions over unchanged context in ${layout}`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await selectLines("old one", "new one");
      expect(actionButton(0, "stage").textContent).toBe("Unstage Lines");
      expect(actionButton(0, "discard").disabled).toBeTrue();
      await flushViews(() =>
        patchView().setCanonicalSelectionRanges([new Range([0, 0], [0, 0])], { autoscroll: false }),
      );
      await flushViews(() => {});
      expect(actionButton(0, "stage").textContent).toBe("Unstage Hunk");
      expect(actionButton(0, "discard").disabled).toBeTrue();
      expect(controller().canChangeSelectedRows()).toBeFalse();
      expect(view.canCopySelection()).toBeFalse();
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
      expect(actionButton(0, "stage").textContent).toBe("Stage Hunks");
      expect(actionButton(1, "discard").getAttribute("aria-label")).toBe("Discard Hunks");
      await flushViews(() => clickCopy(1));
      expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + secondHunk + "\n");
      await select(0);
      expect(actionButton(0, "stage").textContent).toBe("Stage Hunk");
      expect(actionButton(1, "stage").textContent).toBe("Stage Hunk");
    });

    it(`copies forward changes from a staged ${layout} chunk without unstaging them`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await flushViews(() => clickCopy(0));
      expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + "\n");
      expectNoMutation();
    });

    it(`unstages the full selection from a selected ${layout} hunk`, async () => {
      await mount(layout, { stagingStatus: "staged" });
      await selectLines("new one", "old two");
      const action = actionButton(1, "stage");
      expect(action.textContent).toBe("Unstage Lines");
      expect(action.disabled).toBeFalse();
      const local = view.element.querySelectorAll(".git-panel-HunkHeaderView-stageButton");
      expect([...local].map((button) => button.textContent)).toEqual([
        "Unstage Lines",
        "Unstage Lines",
      ]);
      const reversed = controller().props.multiFilePatch.getUnstagePatchForLines(
        controller().state.selectedRows,
      );
      patches.push(reversed);
      const applied = [];
      repository.applyPatchToIndex.and.callFake(async (patch) => applied.push(patch.toString()));
      await flushViews(() => action.click());
      expect(applied).toEqual([reversed.toString()]);
      expect(action.disabled).toBeTrue();
    });

    it(`keeps copy available on a read-only ${layout} commit`, async () => {
      await mount(layout, { readOnly: true, surfaceKind: "commit" });
      expect(view.element.querySelector(".git-panel-HunkHeaderView-stageButton")).toBeNull();
      expect(view.element.querySelector(".git-panel-HunkHeaderView-discardButton")).toBeNull();
      expect(
        view.element.querySelector(".git-panel-DiffToolbar .git-panel-DiffHeaderButton"),
      ).toBeNull();
      const before = selection();
      await flushViews(() => clickCopy(0));
      expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + "\n");
      expect(selection()).toEqual(before);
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
    expect(actionButton(0, "discard").disabled).toBeFalse();
    const before = selection();
    await flushViews(() => clickCopy(0));
    expect(clipboard.write).toHaveBeenCalledOnceWith(
      fileHeader +
        "@@ -10,3 +10,4 @@\n before one\n old one\n+new one\n after one\n" +
        "diff --git a/another.txt b/another.txt\n--- a/another.txt\n+++ b/another.txt\n" +
        "@@ -30,3 +30,2 @@\n before other\n-old other\n after other\n\n",
    );
    expect(selection()).toEqual(before);
    expectNoMutation();
  });

  it("copies mode-only file changes without empty text hunks", async () => {
    await mount("unified", { files: [{ ...changedFile([]), newMode: "100755" }] });
    view.element.querySelector(".git-panel-FilePatchHeaderView-copyButton").click();
    expect(clipboard.write).toHaveBeenCalledOnceWith(
      "diff --git a/example.txt b/example.txt\nold mode 100644\nnew mode 100755\n",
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
    expect(clipboard.write).toHaveBeenCalledOnceWith(
      "diff --git a/dir/new file.txt b/dir/new file.txt\n" +
        "new file mode 100755\n--- /dev/null\n+++ b/dir/new file.txt\n" +
        "@@ -0,0 +1,1 @@\n+new\n\\ No newline at end of file\n\n",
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
    expect(clipboard.write).toHaveBeenCalledOnceWith(
      "diff --git a/removed.txt b/removed.txt\n" +
        "deleted file mode 100644\n--- a/removed.txt\n+++ /dev/null\n" +
        "@@ -1,1 +0,0 @@\n-gone\n\\ No newline at end of file\n\n",
    );
    expectNoMutation();
  });

  it("captures the clicked snapshot before an asynchronous clipboard write and refresh", async () => {
    let finishWrite;
    clipboard.write.and.returnValue(
      new Promise((resolve) => {
        finishWrite = resolve;
      }),
    );
    await mount("unified", { readOnly: true, surfaceKind: "commit" });
    const oldSnapshot = controller().props.multiFilePatch;
    await flushViews(() => clickCopy(0));
    expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + "\n");
    expectCopyFeedback(0, false);
    await flushViews(() =>
      view.update({
        ...view.props,
        multiFilePatch: build([
          changedFile([hunk("before refresh", "old refresh", "new refresh", "after refresh", 50)]),
        ]),
      }),
    );
    expect(oldSnapshot.isDisposed()).toBe(true);
    finishWrite();
    await flushViews(() => {});
    expect(clipboard.write).toHaveBeenCalledOnceWith(fileHeader + firstHunk + "\n");
    expectCopyFeedback(0, false);
    expectNoMutation();
  });

  it("does not show success when the clipboard rejects the write", async () => {
    const notificationManager = { addError: jasmine.createSpy("copy failure") };
    await mount("unified", { notificationManager });
    clipboard.write.and.callFake(async () => {
      throw new Error("Clipboard write rejected");
    });
    await flushViews(() => clickCopy(0));
    expectCopyFeedback(0, false);
    expect(notificationManager.addError).toHaveBeenCalledOnceWith("Unable to copy diff", {
      detail: "Clipboard write rejected",
      dismissable: true,
    });
    expectNoMutation();
  });

  it("clears earlier success while another copy is pending and keeps it cleared after failure", async () => {
    const notificationManager = { addError: jasmine.createSpy("copy failure") };
    await mount("unified", { notificationManager });
    await flushViews(() => clickCopy(0));
    await flushViews(() => {});
    expectCopyFeedback(0, true);
    let rejectWrite;
    clipboard.write.and.returnValue(
      new Promise((resolve, reject) => {
        rejectWrite = reject;
      }),
    );
    await flushViews(() => clickCopy(0));
    expect(clipboard.write).toHaveBeenCalledTimes(2);
    expectCopyFeedback(0, false);
    rejectWrite(new Error("Clipboard write rejected"));
    await flushViews(() => {});
    expectCopyFeedback(0, false);
    expect(notificationManager.addError).toHaveBeenCalledOnceWith("Unable to copy diff", {
      detail: "Clipboard write rejected",
      dismissable: true,
    });
    expectNoMutation();
  });

  it("shows Copied after each immediate successful click and then restores the hover hint", async () => {
    await mount("unified");
    for (let count = 1; count <= 2; count++) {
      await flushViews(() => clickCopy(0));
      await flushViews(() => {});
      expect(clipboard.write).toHaveBeenCalledTimes(count);
      expectCopyFeedback(0, true);
    }
    globalThis.advanceClock(1500);
    await flushViews(() => {});
    await flushViews(() => {});
    expectCopyFeedback(0, false);
    copyButton(0).dispatchEvent(new MouseEvent("mouseenter"));
    globalThis.advanceClock(1000);
    await flushViews(() => {});
    expect(visibleTooltip(0)?.querySelector(".tooltip-inner")?.textContent).toBe("Copy Hunk Diff");
    expectNoMutation();
  });

  it("leaves the clipboard unchanged when no changed rows are selected", async () => {
    await mount("unified");
    await flushViews(() =>
      patchView().setCanonicalSelectionRanges([new Range([0, 0], [0, Infinity])], {
        autoscroll: false,
      }),
    );
    expect(Array.from(controller().state.selectedRows)).toEqual([]);
    await controller().copyRows();
    expect(clipboard.write).not.toHaveBeenCalled();
    expectNoMutation();
  });
});
