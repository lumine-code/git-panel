import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { Disposable, Emitter } from "lumine";
import PatchContainer from "../../lib/containers/patch-container.js";
import PatchDocument from "../../lib/models/patch-document.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function hunk(section, count = 60, start = section * 300 + 1) {
  return {
    oldStartLine: start,
    newStartLine: start,
    oldLineCount: count,
    newLineCount: count,
    heading: `section ${section}`,
    lines: Array.from({ length: count }, (_, row) => [
      `-old ${section}:${row} ${"long content ".repeat(25)}`,
      `+new ${section}:${row} ${"long content ".repeat(25)}`,
    ]).flat(),
  };
}

describe("mounted diff snapshots from repository updates", () => {
  let view, container, stylesheet, emitter, repository, source, refEditor, refPatchController;
  let discardLines;
  const patches = [];
  const paintMonitors = [];

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 340px;";
    globalThis.attachToDOM(container);
    emitter = new Emitter();
    refEditor = new RefHolder();
    refPatchController = new RefHolder();
    repository = {
      isLoading: () => false,
      onDidUpdate: (callback) => emitter.on("did-update", callback),
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      getFilePatchForPath: t.mock.fn(() => source),
      isPartiallyStaged: () => false,
      hasDiscardHistory: () => false,
      applyPatchToIndex: t.mock.fn(async () => {
        emitter.emit("did-update");
      }),
    };
    discardLines = t.mock.fn(async () => {
      emitter.emit("did-update");
    });
  });

  afterEach(async () => {
    for (const finish of paintMonitors.splice(0)) finish(false);
    await view?.destroy();
    view = null;
    for (const patch of patches.splice(0)) patch.dispose();
    emitter.dispose();
    container.remove();
    stylesheet.dispose();
  });

  function build(hunks) {
    const patch = buildMultiFilePatch(
      [
        {
          oldPath: "example.txt",
          newPath: "example.txt",
          oldMode: "100644",
          newMode: "100644",
          status: "modified",
          hunks,
        },
      ],
      { largeDiffThreshold: Infinity },
    );
    patches.push(patch);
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

  function editors() {
    return Array.from(view.element.querySelectorAll("lumine-text-editor"), (element) =>
      element.getModel(),
    );
  }

  async function settle(didPaint = () => {}) {
    for (let pass = 0; pass < 4; pass++) {
      await flushViews(() => {});
      const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
      for (const element of elements) didPaint(element.getComponent());
    }
  }

  async function mount(mode, hunks) {
    source = build(hunks);
    view = new PatchContainer({
      repository,
      document: PatchDocument.file(path.dirname(import.meta.filename), "example.txt", "unstaged"),

      initialDiffView: mode,
      refEditor,
      refPatchController,
      workspace: lumine.workspace,
      config: lumine.config,
      commands: lumine.commands,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      surface: () => {},
      discardLines,
      undoLastDiscard: () => {},
    });
    container.appendChild(view.element);
    await settle();
    for (const editor of editors()) {
      assert.equal(editor.isReadOnly(), true);
      editor.setSoftWrapped(false);
    }
    await settle();
    if (mode === "side-by-side") pair().releaseInitialScrollAnchor();
    const element = refEditor.get().getElement();
    const component = element.getComponent();
    const row = mode === "side-by-side" ? 80 : 160;
    element.setScrollTop(component.pixelPositionBeforeBlocksForRow(row) + 7);
    await settle();
    element.setScrollLeft(180);
    await settle();
  }

  function snapshot() {
    return editors().map((editor) => ({
      editor,
      element: editor.getElement(),
      buffer: editor.getBuffer(),
      top: editor.getElement().getScrollTop(),
      left: editor.getElement().getScrollLeft(),
    }));
  }

  function expectStable(previous) {
    const current = editors();
    assert.equal(current.length, previous.length);
    current.forEach((editor, index) => {
      const before = previous[index];
      assert.equal(editor, before.editor);
      assert.equal(editor.getElement(), before.element);
      assert.equal(editor.getBuffer(), before.buffer);
      assert.ok(isCloseTo(editor.getElement().getScrollTop(), before.top, 0));
      assert.ok(isCloseTo(editor.getElement().getScrollLeft(), before.left, 0));
    });
    assert.equal(view.element.querySelector(".git-panel-Loader"), null);
  }

  function monitorPaints(previous) {
    const frames = [];
    const sample = () => {
      frames.push({
        editors: editors(),
        loading: Boolean(view.element.querySelector(".git-panel-Loader")),
        offsets: previous.map(({ element }) => {
          const component = element.getComponent();
          return [component.renderedScrollTop, component.renderedScrollLeft];
        }),
      });
      frame = requestAnimationFrame(sample);
    };
    let frame = requestAnimationFrame(sample);
    const finish = (verify = true) => {
      cancelAnimationFrame(frame);
      if (!verify) return;
      assert.ok(frames.length > 0);
      assert.equal(
        frames.every((paint) => !paint.loading),
        true,
      );
      assert.equal(
        frames.every((paint) =>
          paint.editors.every((editor, index) => editor === previous[index].editor),
        ),
        true,
      );
      previous.forEach((before, index) => {
        assert.ok(
          Math.max(...frames.map((paint) => Math.abs(paint.offsets[index][0] - before.top))) <= 1,
        );
        assert.ok(
          Math.max(...frames.map((paint) => Math.abs(paint.offsets[index][1] - before.left))) <= 1,
        );
      });
    };
    paintMonitors.push(finish);
    return finish;
  }

  function expectSnapshot(mode, hunks) {
    const patch = controller().props.multiFilePatch;
    const loadedHunks = patch.getFilePatches()[0].getHunks();
    assert.equal(loadedHunks.length, hunks.length);
    assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, hunks.length);
    let canonicalRow = 0;
    let displayRow = 0;
    loadedHunks.forEach((loaded, index) => {
      const expected = hunks[index];
      assert.equal(loaded.getRange().start.row, canonicalRow);
      assert.equal(patch.getHunkAt(canonicalRow), loaded);
      assert.equal(patch.getHunkAt(canonicalRow + expected.lines.length - 1), loaded);
      if (mode === "side-by-side") {
        for (const side of ["old", "new"]) {
          const editor = pair().editors[side].get();
          const gutter = editor.gutterWithName(`${side}-line-numbers`);
          assert.equal(
            editor.lineTextForBufferRow(displayRow),
            expected.lines[side === "old" ? 0 : 1].slice(1),
          );
          assert.equal(
            gutter.labelFn({ bufferRow: displayRow, softWrapped: false }),
            String(expected[`${side}StartLine`]),
          );
        }
        const entry = pair().projection.rows[displayRow];
        assert.equal(entry.hunk, loaded);
        assert.equal(entry.oldRow, canonicalRow);
        assert.equal(entry.newRow, canonicalRow + 1);
      } else {
        assert.equal(
          patchView().oldLineNumberLabel({ bufferRow: canonicalRow, softWrapped: false }).trim(),
          String(expected.oldStartLine),
        );
        assert.equal(
          patchView()
            .newLineNumberLabel({ bufferRow: canonicalRow + 1, softWrapped: false })
            .trim(),
          String(expected.newStartLine),
        );
      }
      canonicalRow += expected.lines.length;
      displayRow += expected.oldLineCount;
    });
  }

  for (const mode of ["unified", "side-by-side"]) {
    it(`updates ${mode} text, source line numbers and markers from external changes in place`, async () => {
      const hunks = [hunk(0), hunk(1), hunk(2)];
      await mount(mode, hunks);
      const previous = snapshot();
      const finishPaints = monitorPaints(previous);
      assert.equal(
        previous.every((entry) => entry.top > 0 && entry.left > 0),
        true,
      );
      const originalSource = source;
      const nextHunks = [hunks[0], hunk(3, 70, 850), hunks[2]];
      source = build(nextHunks);
      await flushViews(() => emitter.emit("did-update"));
      await settle((component) => {
        const before = previous.find((entry) => entry.element === component.element);
        assert.ok(Math.abs(component.renderedScrollTop - before.top) <= 1);
      });
      expectStable(previous);
      finishPaints();
      assert.equal(controller().getDiffView(), mode);
      assert.ok(refEditor.get().getText().includes("new 3:0"));
      assert.ok(!refEditor.get().getText().includes("new 1:0"));
      assert.ok(originalSource.getBuffer().getText().includes("new 1:0"));
      assert.ok(!originalSource.getBuffer().getText().includes("new 3:0"));
      expectSnapshot(mode, nextHunks);
      source.dispose();
      assert.equal(controller().props.multiFilePatch.getBuffer().isDestroyed(), false);
      expectStable(previous);
    });

    it(`keeps ${mode} mounted while queued updates supersede an asynchronous repository read`, async () => {
      const hunks = [hunk(0), hunk(1), hunk(2)];
      await mount(mode, hunks);
      const previous = snapshot();
      const finishPaints = monitorPaints(previous);
      const changed = [];
      const subscriptions = previous.map(({ buffer }) =>
        buffer.onDidChangeText((event) => changed.push(...event.changes)),
      );
      let complete;
      source = new Promise((resolve) => {
        complete = resolve;
      });
      await flushViews(() => emitter.emit("did-update"));
      source = build([hunks[0], hunk(3, 70, 850), hunks[2]]);
      await flushViews(() => {
        emitter.emit("did-update");
        emitter.emit("did-update");
      });
      await settle();
      expectStable(previous);
      assert.ok(refEditor.get().getText().includes("new 1:0"));
      const superseded = build([hunks[0], hunk(4), hunks[2]]);
      complete(superseded);
      await settle((component) => {
        const before = previous.find((entry) => entry.element === component.element);
        assert.ok(Math.abs(component.renderedScrollTop - before.top) <= 1);
      });
      for (const subscription of subscriptions) subscription.dispose();
      finishPaints();
      assert.equal(repository.getFilePatchForPath.mock.callCount(), 3);
      expectStable(previous);
      assert.ok(refEditor.get().getText().includes("new 3:0"));
      assert.ok(!refEditor.get().getText().includes("new 4:0"));
      assert.ok(changed.length > 0);
      for (const change of changed) assert.ok(!change.newText.includes("new 4:0"));
      expectSnapshot(mode, [hunks[0], hunk(3, 70, 850), hunks[2]]);
    });
  }

  for (const kind of ["stage", "delete"]) {
    it(`keeps both Side by Side viewports stable after a ${kind} chunk`, async () => {
      const hunks = [hunk(0), hunk(1), hunk(2)];
      await mount("side-by-side", hunks);
      const previous = snapshot();
      const finishPaints = monitorPaints(previous);
      source = build([hunks[0], hunks[2]]);
      const suffix = kind === "stage" ? "stageButton" : "discardButton";
      await flushViews(() => {
        const button = view.element.querySelectorAll(`.git-panel-HunkHeaderView-${suffix}`)[1];
        button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        button.focus();
        button.click();
      });
      await settle((component) => {
        const before = previous.find((entry) => entry.element === component.element);
        assert.ok(Math.abs(component.renderedScrollTop - before.top) <= 1);
      });
      assert.equal(
        (kind === "stage" ? repository.applyPatchToIndex : discardLines).mock.callCount(),
        1,
      );
      expectStable(previous);
      finishPaints();
      assert.ok(!pair().editors.old.get().getText().includes("old 1:0"));
      assert.ok(!pair().editors.new.get().getText().includes("new 1:0"));
      assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 2);
    });
  }

  it("retains both Side by Side offsets without text edits when an identical snapshot arrives", async (t) => {
    const hunks = [hunk(0), hunk(1), hunk(2)];
    await mount("side-by-side", hunks);
    const previous = snapshot();
    const finishPaints = monitorPaints(previous);
    const changed = t.mock.fn();
    const subscriptions = previous.map(({ buffer }) => buffer.onDidChangeText(changed));
    source = build(hunks);
    await flushViews(() => emitter.emit("did-update"));
    await settle((component) => {
      const before = previous.find((entry) => entry.element === component.element);
      assert.ok(Math.abs(component.renderedScrollTop - before.top) <= 1);
    });
    for (const subscription of subscriptions) subscription.dispose();
    finishPaints();
    expectStable(previous);
    assert.equal(changed.mock.callCount(), 0);
  });
});
