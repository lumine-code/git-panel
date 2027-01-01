import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { Range } from "lumine";
import ChangesView from "../../lib/views/changes-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

describe("selection in mounted patch views", () => {
  let view, patch, container, stylesheet;

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = `
      display: flex; width: 1000px; height: 500px;
      --syntax-selection-color: rgb(100, 110, 120);
      --syntax-background-color: rgb(220, 230, 240);
    `;
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    patch?.dispose();
    patch = null;
    container.remove();
    stylesheet.dispose();
  });

  function controller() {
    return view.refPatchController.get();
  }

  function patchView() {
    return controller().refView.get();
  }

  function editor() {
    return patchView().state.diffView === "side-by-side"
      ? patchView().refSideBySide.get().editors.new.get()
      : patchView().refEditor.get();
  }

  async function paint() {
    await flushViews(() => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const pending = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(pending);
    await globalThis.flushMicrotasks();
  }

  async function mount(t, layout, readOnly = false) {
    patch = buildMultiFilePatch([
      {
        oldPath: "example.txt",
        newPath: "example.txt",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        hunks: [
          {
            oldStartLine: 1,
            oldLineCount: 0,
            newStartLine: 1,
            newLineCount: 1,
            heading: "",
            lines: ["+new value"],
          },
        ],
      },
    ]);
    view = new ChangesView({
      title: "Changes",
      multiFilePatch: patch,
      stagingStatus: "unstaged",
      surfaceKind: "file",
      readOnly,
      initialDiffView: layout,
      clipboard: { write: t.mock.fn(async () => {}) },
      repository: { getWorkingDirectoryPath: () => path.dirname(import.meta.filename) },
      discardLines: t.mock.fn(async () => {}),
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
      surface: () => {},
    });
    container.appendChild(view.element);
    await paint();
    await paint();
  }

  it("refreshes a read-only service view without a second marker copy or retained undo entries", async (t) => {
    await mount(t, "unified", true);
    const sourceText = patch.getBuffer().getText();
    const displayed = view.ownedPatch.getBuffer();
    assert.ok(displayed !== patch.getBuffer());
    const prototype = Object.getPrototypeOf(view.ownedPatch.getPatchBuffer());
    const clone = t.mock.method(prototype, "adopt");
    const replacement = changed("changed value");
    try {
      const expected = replacement.getBuffer().getText();
      const before = clone.mock.callCount();
      await flushViews(() => view.update({ ...view.props, multiFilePatch: replacement }));
      await paint();
      assert.equal(
        clone.mock.callCount() - before,
        1,
        "only the final displayed buffer needs the incoming markers",
      );
      assert.ok(view.ownedPatch.getBuffer() === displayed);
      assert.equal(displayed.getText(), expected);
      assert.equal(displayed.getHistory().undoStack.length, 0);
      assert.equal(displayed.getHistory().redoStack.length, 0);
      assert.equal(patch.getBuffer().getText(), sourceText);
      assert.equal(replacement.getBuffer().getText(), expected);
      assert.ok(view.ownedPatch.getAdditionLayer().getMarkerCount() > 0);
    } finally {
      replacement.dispose();
    }
  });

  function changed(text) {
    return buildMultiFilePatch([
      {
        oldPath: "example.txt",
        newPath: "example.txt",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        hunks: [
          {
            oldStartLine: 1,
            oldLineCount: 1,
            newStartLine: 1,
            newLineCount: 1,
            heading: "",
            lines: ["-old value", "+" + text],
          },
        ],
      },
    ]);
  }

  for (const hook of ["onWillUpdatePatch", "onDidUpdatePatch"]) {
    it("keeps a newer read-only result published in " + hook, async (t) => {
      await mount(t, "unified", true);
      const first = changed("first");
      const latest = changed("latest");
      const clone = t.mock.method(first, "clone");
      const update = (multiFilePatch) => view.update({ ...view.props, multiFilePatch });
      let nested;
      const listener = view[hook](() => {
        listener.dispose();
        nested = update(latest);
      });
      try {
        await flushViews(() => update(first));
        await nested;
        await paint();
        assert.ok(view.sourcePatch === latest, "late refresh replaced the newer patch");
        assert.equal(view.ownedPatch.getBuffer().getText(), latest.getBuffer().getText());
        assert.equal(editor().getText(), latest.getBuffer().getText());
        assert.ok(
          clone.mock.calls[0].result.isDisposed(),
          "the superseded display copy was not released",
        );
        assert.equal(first.getBuffer().getText(), "old value\nfirst");
        assert.equal(latest.getBuffer().getText(), "old value\nlatest");
      } finally {
        listener.dispose();
        first.dispose();
        latest.dispose();
      }
    });
    it("does not revive a service view destroyed in " + hook, async (t) => {
      await mount(t, "unified", true);
      const source = changed("changed");
      const clone = t.mock.method(source, "clone");
      const listener = view[hook](() => view.destroy());
      try {
        await flushViews(() => view.update({ ...view.props, multiFilePatch: source }));
        await view.destroy();
        assert.ok(view.destroyed);
        assert.ok(!view.ownedPatch, "a destroyed view kept a display buffer");
        assert.ok(
          clone.mock.calls[0].result.isDisposed(),
          "the closed display copy was not released",
        );
        assert.ok(!source.isDisposed());
      } finally {
        listener.dispose();
        source.dispose();
      }
    });
  }
  async function clickHeader(multiple = false) {
    await flushViews(() => {
      view.element.querySelector(".git-panel-HunkHeaderView-title").dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          ctrlKey: multiple && process.platform !== "darwin",
          metaKey: multiple && process.platform === "darwin",
        }),
      );
    });
    await paint();
    assert.equal(patchView().element.matches(":focus-within"), true);
  }

  async function selectText(range) {
    await flushViews(() => {
      editor().getElement().focus();
      editor().setSelectedBufferRange(range, { autoscroll: false });
    });
    await paint();
  }

  function expectMode(mode) {
    assert.equal(controller().state.selectionMode, mode);
    assert.equal(patchView().props.selectionMode, mode);
    assert.equal(
      patchView().element.classList.contains("git-panel-FilePatchView--hunkMode"),
      mode === "hunk",
    );
  }

  function selectionColor() {
    const regions = editor().getElement().querySelectorAll(".highlight.selection .region");
    assert.ok(regions.length > 0);
    const colors = Array.from(regions, (region) => getComputedStyle(region).backgroundColor);
    for (const color of colors) assert.notEqual(color, "rgba(0, 0, 0, 0)");
    return colors[0];
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`clears the last ${layout} header without leaving a selectable first row`, async (t) => {
      await mount(t, layout);
      await clickHeader();
      const readRows = t.mock.method(patchView(), "getSelectedRows");
      await clickHeader(true);
      assert.equal(readRows.mock.callCount(), 1);
      assert.deepEqual(patchView().getCanonicalSelectionRanges(), []);
      assert.equal(controller().state.selectedRows.size, 0);
      assert.equal(patchView().getNavigationHeaders()[0].stackCount, 0);
      assert.equal(controller().canChangeSelectedRows(), false);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-line--selected"), null);
      assert.equal(
        view.element.querySelector(".git-panel-HunkHeaderView-stageButton").textContent,
        "Stage Hunk",
      );
      await clickHeader(true);
      assert.deepEqual([...controller().state.selectedRows], [0]);
      assert.equal(patchView().getNavigationHeaders()[0].stackCount, 1);
    });

    it(`selects a ${layout} hunk when clicking its header leaves the native range unchanged`, async (t) => {
      await mount(t, layout);
      if (layout === "unified") {
        expectMode("hunk");
        assert.deepEqual(
          Array.from(patchView().props.selectedRows),
          Array.from(controller().state.selectedRows),
        );
        assert.notEqual(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
      }
      await clickHeader();
      const hunkRange = editor().getSelectedBufferRange();
      expectMode("hunk");
      assert.deepEqual(Array.from(controller().state.selectedRows), [
        patch.getFilePatches()[0].getHunks()[0].getRange().start.row,
      ]);
      assert.notEqual(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
      const hunkColor = selectionColor();

      await selectText(new Range([hunkRange.start.row, 1], [hunkRange.end.row, 6]));
      await selectText(hunkRange);
      expectMode("line");
      assert.notEqual(selectionColor(), hunkColor);
      const before = editor().getSelectedBufferRange();
      await clickHeader();
      assert.equal(editor().getSelectedBufferRange().isEqual(before), true);
      expectMode("hunk");
      assert.equal(selectionColor(), hunkColor);
    });

    it(`leaves ${layout} hunk mode after repeated header clicks followed by native selection on the same row`, async (t) => {
      await mount(t, layout);
      await clickHeader();
      const hunkRange = editor().getSelectedBufferRange();
      await clickHeader();
      assert.equal(editor().getSelectedBufferRange().isEqual(hunkRange), true);
      const hunkColor = selectionColor();
      const selectedRows = Array.from(controller().state.selectedRows);
      await selectText(new Range([hunkRange.start.row, 1], [hunkRange.end.row, 6]));
      const nativeRange = editor().getSelectedBufferRange();
      assert.equal(nativeRange.start.row, hunkRange.start.row);
      assert.equal(nativeRange.end.row, hunkRange.end.row);
      assert.deepEqual(Array.from(controller().state.selectedRows), selectedRows);
      expectMode("line");
      assert.notEqual(selectionColor(), hunkColor);
    });
  }
});
