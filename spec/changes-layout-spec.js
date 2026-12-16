/** @babel */
import path from "path";
import { Disposable, Range } from "lumine";
import PatchView from "../lib/views/patch-view.js";
import PatchDocument from "../lib/models/patch-document.js";
import RefHolder from "../lib/models/ref-holder.js";
import { buildMultiFilePatch } from "../lib/models/patch/index.js";
import { flushViews } from "./helpers/etch.js";

function diff(filePath, oldValue = "old value", newValue = "new value", context = []) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: 3 + context.length,
        newStartLine: 1,
        newLineCount: 3 + context.length,
        heading: "",
        lines: [" before", `-${oldValue}`, `+${newValue}`, " after", ...context],
      },
    ],
  };
}

const surfaces = [
  {
    name: "unstaged file changes",
    kind: "file",
    stagingStatus: "unstaged",
    title: "Unstaged Changes",
    fileCount: 1,
  },
  {
    name: "staged file changes",
    kind: "file",
    stagingStatus: "staged",
    title: "Staged Changes",
    fileCount: 1,
  },
  {
    name: "combined staged changes",
    kind: "staged-all",
    stagingStatus: "staged",
    title: "Staged Changes",
    fileCount: 2,
  },
];

describe("changes diff layout", () => {
  let view;
  let container;
  let stylesheet;
  let refPatchController;
  let refEditor;
  let repository;
  let discardLines;
  let appliedPatches;
  const patches = [];

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 400px;";
    jasmine.attachToDOM(container);
    refPatchController = new RefHolder();
    refEditor = new RefHolder();
    appliedPatches = [];
    repository = {
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      applyPatchToIndex: jasmine.createSpy("apply index patch").and.callFake(async (patch) => {
        appliedPatches.push(patch.toString());
      }),
    };
    discardLines = jasmine.createSpy("discard selected changes").and.resolveTo();
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    container.remove();
    stylesheet.dispose();
  });

  function build(raw) {
    const patch = buildMultiFilePatch(raw, { largeDiffThreshold: Infinity });
    patches.push(patch);
    return patch;
  }

  async function mount(surface, raw) {
    const patch = build(
      raw || Array.from({ length: surface.fileCount }, (_, index) => diff(`file-${index + 1}.txt`)),
    );
    view = new PatchView({
      multiFilePatch: patch,
      document:
        surface.kind === "file"
          ? PatchDocument.file(
              path.dirname(import.meta.filename),
              "file-1.txt",
              surface.stagingStatus,
            )
          : PatchDocument.staged(path.dirname(import.meta.filename)),
      title: surface.title,
      stagingStatus: surface.stagingStatus,
      surfaceKind: surface.kind === "file" ? "file" : undefined,
      readOnly: false,
      repository,
      refPatchController,
      refEditor,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      surface: () => {},
      discardLines,
      undoLastDiscard: () => {},
    });
    container.appendChild(view.element);
    await renderEditors();
    spyOn(controller(), "setDiffView").and.callThrough();
    return patch;
  }

  function controller() {
    return refPatchController.get();
  }

  function patchView() {
    return controller().refView.get();
  }

  function pair() {
    return patchView().refSideBySide.get();
  }

  function button(mode) {
    return view.element.querySelector(`[data-diff-view="${mode}"]`);
  }

  it("can stop a long batch between frames and resume from the remaining files", async () => {
    const patch = await mount(
      surfaces[2],
      Array.from({ length: 70 }, (_, i) => diff("group-" + i + ".js")),
    );
    const run = view.collapseAll();
    view.stopFolding();
    await run;
    await renderEditors();
    const visible = () =>
      patch.getFilePatches().filter((file) => file.getRenderStatus().isVisible()).length;
    expect(visible()).toBeGreaterThan(0);
    expect(visible()).toBeLessThan(70);
    await view.collapseAll();
    await renderEditors();
    expect(visible()).toBe(0);
    await view.expandAll();
    await renderEditors();
    expect(visible()).toBe(70);
    expect(
      patch
        .getBuffer()
        .getText()
        .match(/new value/g),
    ).toHaveSize(70);
    expect(
      patch
        .getFilePatches()
        .every((file) => patch.getFilePatchAt(file.getHunks()[0].getRange().start.row) === file),
    ).toBeTrue();
  }, 30000);

  for (const layout of ["unified", "side-by-side"]) {
    it(`folds all files in batches without selecting the inserted text in ${layout}`, async () => {
      const patch = await mount(
        surfaces[2],
        Array.from({ length: 6 }, (_, i) => diff("file-" + i + ".js")),
      );
      await view.setDiffView(layout);
      await renderEditors();
      const expand = () => view.element.querySelector('[aria-label="Expand All"]');
      const collapse = () => view.element.querySelector('[aria-label="Collapse All"]');
      expect(expand().disabled).toBeTrue();
      expect(collapse().disabled).toBeFalse();
      const stats = spyOn(patch, "refreshWordDiffStats").and.callThrough();
      const target = patchView().getScrollmapEditor().getElement();
      expect(lumine.commands.canDispatch(target, "git-panel:collapse-all")).toBeTrue();
      await lumine.commands.dispatch(target, "git-panel:collapse-all");
      await renderEditors();
      expect(stats).toHaveBeenCalledTimes(1);
      expect(view.element.querySelectorAll(".git-panel-FilePatchView-header")).toHaveSize(6);
      expect(view.element.querySelectorAll(".git-panel-HunkHeaderView")).toHaveSize(0);
      expect(view.element.querySelector(".git-panel-FilePatchView-showDiffButton")).toBeNull();
      expect(expand().disabled).toBeFalse();
      expect(collapse().disabled).toBeTrue();
      expand().click();
      await renderEditors();
      await renderEditors();
      expect(patch.getFilePatches().every((file) => file.getHunks().length === 1)).toBeTrue();
      expect(view.element.querySelectorAll(".git-panel-HunkHeaderView")).toHaveSize(6);
      expect(view.element.querySelector(".git-panel-SelectionActions")).toBeNull();
      expect(stats).toHaveBeenCalledTimes(2);
      expect(lumine.commands.canDispatch(target, "git-panel:expand-all")).toBeFalse();
    });

    it(`pins one file header while scrolling in ${layout}`, async () => {
      const lines = Array.from({ length: 120 }, (_, i) => " context " + i);
      await mount(
        surfaces[2],
        ["a.js", "b.js"].map((path) => diff(path, "old", "new", lines)),
      );
      await view.setDiffView(layout);
      await renderEditors();
      const editor = patchView().getScrollmapEditor().getElement();
      editor.setScrollTop(810);
      await renderEditors();
      const pinned = () =>
        view.element.querySelectorAll(".is-pinned-file .git-panel-FilePatchView-header");
      expect(pinned()).toHaveSize(1);
      expect(pinned()[0].textContent).toContain("a.js");
      expect(getComputedStyle(pinned()[0]).visibility).toBe("visible");
      expect(pinned()[0].getBoundingClientRect().top).toBeCloseTo(
        editor.getBoundingClientRect().top,
        0,
      );
      editor.setScrollTop(editor.getMaxScrollTop());
      await renderEditors();
      expect(pinned()).toHaveSize(1);
      expect(pinned()[0].textContent).toContain("b.js");
      editor.setScrollTop(0);
      await renderEditors();
      expect(pinned()).toHaveSize(0);
    });
  }

  async function renderEditors() {
    for (let pass = 0; pass < 3; pass++) {
      await flushViews(async () => {});
      const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
    }
  }

  async function clickLayout(mode) {
    await flushViews(() => {
      button(mode).click();
      return controller().setDiffView.calls.mostRecent().returnValue;
    });
    await renderEditors();
  }

  function expectHeader(surface, mode) {
    const header = view.element.querySelector(".git-panel-ChangesView-header.native-key-bindings");
    const toggles = view.element.querySelectorAll(".git-panel-DiffViewToggle");
    expect(toggles.length).toBe(1);
    expect(header.contains(toggles[0])).toBe(true);
    expect(header.querySelector(".git-panel-ChangesView-title").textContent).toBe(surface.title);
    expect(
      view.element.querySelectorAll(".git-panel-FilePatchView-header [data-diff-view]").length,
    ).toBe(0);
    for (const candidate of ["unified", "side-by-side"]) {
      expect(button(candidate).classList.contains("btn")).toBe(true);
      expect(button(candidate).classList.contains("selected")).toBe(candidate === mode);
      expect(button(candidate).getAttribute("aria-pressed")).toBe(String(candidate === mode));
    }
  }

  function selectedRanges() {
    return patchView()
      .getCanonicalSelectionRanges()
      .map((range) => range.serialize());
  }

  for (const surface of surfaces) {
    describe(surface.name, () => {
      it("defaults to unified and switches the whole patch through one header toggle", async () => {
        const patch = await mount(surface);
        expect(controller().getDiffView()).toBe("unified");
        expect(view.element.querySelectorAll("lumine-text-editor").length).toBe(1);
        expectHeader(surface, "unified");

        await clickLayout("side-by-side");
        expect(controller().getDiffView()).toBe("side-by-side");
        expect(view.element.querySelectorAll("lumine-text-editor").length).toBe(2);
        expect(pair().projection.fileRanges.size).toBe(surface.fileCount);
        expect(pair().editors.old.get().getText()).toContain("old value");
        expect(pair().editors.new.get().getText()).toContain("new value");
        expectHeader(surface, "side-by-side");

        await clickLayout("unified");
        expect(controller().getDiffView()).toBe("unified");
        expect(view.element.querySelectorAll("lumine-text-editor").length).toBe(1);
        expect(patchView().refEditor.get().getBuffer()).toBe(patch.getBuffer());
        expectHeader(surface, "unified");
      });

      it("preserves canonical selected rows and editor focus while changing layouts", async () => {
        await mount(surface);
        const editor = patchView().refEditor.get();
        editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
        editor.getElement().focus();
        await flushViews(async () => {});
        const ranges = selectedRanges();
        const rows = Array.from(controller().state.selectedRows);
        const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        button("side-by-side").dispatchEvent(mouseDown);
        expect(mouseDown.defaultPrevented).toBe(true);
        expect(editor.getElement().contains(document.activeElement)).toBe(true);

        await clickLayout("side-by-side");
        expect(selectedRanges()).toEqual(ranges);
        expect(Array.from(controller().state.selectedRows)).toEqual(rows);
        expect(pair().editors.old.get().getElement().contains(document.activeElement)).toBe(true);
        await clickLayout("unified");
        expect(selectedRanges()).toEqual(ranges);
        expect(Array.from(controller().state.selectedRows)).toEqual(rows);
        expect(patchView().refEditor.get().getElement().contains(document.activeElement)).toBe(
          true,
        );
      });

      it("keeps side-by-side selected after a refreshed patch arrives", async () => {
        await mount(surface);
        await clickLayout("side-by-side");
        const originalController = controller();
        const refreshed = build(
          Array.from({ length: surface.fileCount }, (_, index) =>
            diff(`file-${index + 1}.txt`, "previous content", "refreshed content"),
          ),
        );
        await flushViews(() => view.update({ ...view.props, multiFilePatch: refreshed }));
        await renderEditors();
        expect(controller()).toBe(originalController);
        expect(controller().getDiffView()).toBe("side-by-side");
        expect(pair().editors.old.get().getText()).toContain("previous content");
        expect(pair().editors.new.get().getText()).toContain("refreshed content");
        expectHeader(surface, "side-by-side");
      });

      it("applies the chosen side's canonical line through the repository staging handler", async () => {
        const patch = await mount(surface);
        await clickLayout("side-by-side");
        const editor = pair().editors.new.get();
        editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
        await flushViews(async () => {});
        expect(Array.from(controller().state.selectedRows)).toEqual([2]);
        const selectedPatch =
          surface.stagingStatus === "unstaged"
            ? patch.getStagePatchForLines(new Set([2]))
            : patch.getUnstagePatchForLines(new Set([2]));
        patches.push(selectedPatch);
        const expectedPatch = selectedPatch.toString();
        lumine.commands.dispatch(editor.getElement(), "core:confirm");
        await flushViews(async () => {});
        expect(repository.applyPatchToIndex).toHaveBeenCalledTimes(1);
        expect(appliedPatches).toEqual([expectedPatch]);
      });
    });
  }

  it("forwards the loaded patch controller and editor for changed-file navigation", async () => {
    const loaded = refPatchController.getPromise();
    await mount(surfaces[0]);
    expect(await loaded).toBe(controller());
    controller().goToSourceLine(2);
    expect(refEditor.get()).toBe(patchView().refEditor.get());
    expect(refEditor.get().getCursorBufferPosition().row).toBe(2);
    await clickLayout("side-by-side");
    controller().goToSourceLine(2);
    expect(refEditor.get()).toBe(pair().editors.new.get());
    expect(refEditor.get().getCursorBufferPosition().row).toBe(1);
  });

  it("transfers the external controller reference and clears it when the changes view closes", async () => {
    await mount(surfaces[0]);
    const originalHolder = refPatchController;
    const currentController = controller();
    const replacementHolder = new RefHolder();
    await flushViews(() => view.update({ ...view.props, refPatchController: replacementHolder }));
    expect(originalHolder.getOr(null)).toBeNull();
    expect(replacementHolder.get()).toBe(currentController);
    await view.destroy();
    expect(replacementHolder.getOr(null)).toBeNull();
  });

  it("discards only the selected canonical line in unstaged side-by-side changes", async () => {
    const patch = await mount(surfaces[0]);
    await clickLayout("side-by-side");
    const editor = pair().editors.new.get();
    editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
    await flushViews(async () => {});
    lumine.commands.dispatch(editor.getElement(), "git-panel:discard-selected-lines");
    await flushViews(async () => {});
    expect(discardLines).toHaveBeenCalledOnceWith(patch, new Set([2]), repository);
    expect(repository.applyPatchToIndex).not.toHaveBeenCalled();
  });

  it("keeps keyboard focus on the combined staged changes header buttons", async () => {
    await mount(surfaces[2]);
    for (const mode of ["side-by-side", "unified"]) {
      button(mode).focus();
      await clickLayout(mode);
      expect(document.activeElement).toBe(button(mode));
      expectHeader(surfaces[2], mode);
    }
  });

  it("unstages selections from both files in the combined side-by-side view", async () => {
    const patch = await mount(surfaces[2]);
    await clickLayout("side-by-side");
    const editor = pair().editors.new.get();
    editor.setSelectedBufferRanges(
      [new Range([1, 0], [1, Infinity]), new Range([4, 0], [4, Infinity])],
      { autoscroll: false },
    );
    await flushViews(async () => {});
    expect(Array.from(controller().state.selectedRows)).toEqual([2, 6]);
    expect(controller().state.hasMultipleFileSelections).toBe(true);
    const selectedPatch = patch.getUnstagePatchForLines(new Set([2, 6]));
    patches.push(selectedPatch);
    const expectedPatch = selectedPatch.toString();
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    await flushViews(async () => {});
    expect(repository.applyPatchToIndex).toHaveBeenCalledTimes(1);
    expect(appliedPatches).toEqual([expectedPatch]);
    expect(appliedPatches[0]).toContain("file-1.txt");
    expect(appliedPatches[0]).toContain("file-2.txt");
  });

  it("uses shared headers, wrapping, and one right scrollbar for combined staged changes", async () => {
    container.style.width = "700px";
    await mount(surfaces[2], [
      diff(
        "first.txt",
        "old words ".repeat(45),
        "new words ".repeat(15),
        Array.from({ length: 80 }, (_, index) => ` context ${index}`),
      ),
      diff("second.txt"),
    ]);
    await clickLayout("side-by-side");
    const oldEditor = pair().editors.old.get();
    const newEditor = pair().editors.new.get();
    const oldElement = oldEditor.getElement();
    const newElement = newEditor.getElement();
    expect(pair().sharedHeaders.filter((record) => record.kind === "file").length).toBe(2);
    expect(pair().sharedHeaders.filter((record) => record.kind === "hunk").length).toBe(2);
    for (const element of [oldElement, newElement]) {
      expect(element.querySelector(".git-panel-FilePatchView-header")).toBeNull();
      expect(element.querySelector(".git-panel-HunkHeaderView")).toBeNull();
    }
    for (const editor of [oldEditor, newEditor]) {
      expect(editor.isSoftWrapped()).toBe(true);
      expect(editor.getScreenLineCount()).toBeGreaterThan(editor.getLineCount());
    }
    for (let row = 0; row < pair().projection.rows.length; row++) {
      expect(oldElement.pixelPositionForBufferPosition([row, 0]).top).toBeCloseTo(
        newElement.pixelPositionForBufferPosition([row, 0]).top,
        0,
      );
    }
    const visibleScrollbars = Array.from(
      view.element.querySelectorAll(".vertical-scrollbar"),
    ).filter((scrollbar) => getComputedStyle(scrollbar).visibility !== "hidden");
    expect(visibleScrollbars).toEqual([newElement.querySelector(".vertical-scrollbar")]);
    expect(newElement.getMaxScrollTop()).toBeGreaterThan(200);
    oldElement.setScrollTop(150);
    await renderEditors();
    expect(newElement.getScrollTop()).toBe(150);
    expect(oldElement.getScrollTop()).toBe(150);
    expectHeader(surfaces[2], "side-by-side");
  });
});
