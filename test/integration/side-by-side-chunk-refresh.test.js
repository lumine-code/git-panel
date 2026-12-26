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

const sides = ["old", "new"];

function hunk(section, count = 16) {
  const widths = [
    [28, 4],
    [4, 40],
    [18, 2],
  ][section];
  return {
    oldStartLine: section * 100 + 1,
    newStartLine: section * 100 + 1,
    oldLineCount: count,
    newLineCount: count,
    heading: `section ${section}`,
    lines: Array.from({ length: count }, (_, row) => [
      `-before ${section}:${row} ${"before words ".repeat(widths[0] + (row % 3))}`,
      `+after ${section}:${row} ${"after words ".repeat(widths[1] + (row % 3))}`,
    ]).flat(),
  };
}

describe("mounted Side by Side chunk refreshes", () => {
  let view, container, stylesheet, emitter, repository, source, refPatchController, discardLines;
  const patches = [];

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 760px; height: 340px;";
    globalThis.attachToDOM(container);
    emitter = new Emitter();
    refPatchController = new RefHolder();
    repository = {
      isLoading: () => false,
      onDidUpdate: (callback) => emitter.on("did-update", callback),
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      getFilePatchForPath: () => source,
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

  function pair() {
    return refPatchController.get().refView.get().refSideBySide.get();
  }

  function editor(side) {
    return pair().editors[side].get();
  }

  function expectReleasedViewport() {
    assert.equal(pair().patchViewportRestoration, null);
    for (const side of sides) {
      const component = editor(side).getElement().getComponent();
      for (const key of [
        "pendingScrollAnchor",
        "settlingScrollAnchor",
        "pendingReflowScrollAnchor",
      ])
        assert.equal(component[key], null);
    }
  }

  async function settle() {
    // Stop when the actual wrap and viewport work has settled. Repeating four
    // complete render passes after every operation needlessly exhausts this
    // test's deadline on a slower compositor, even when the first pass is ready.
    for (let pass = 0; pass < 20; pass++) {
      await flushViews(() => {});
      const elements = sides.map((side) => editor(side).getElement());
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (
        !pair().wrapAlignment.pending &&
        !pair().patchViewportRestoration &&
        elements.every((element) => {
          const component = element.getComponent();
          return !component.nextUpdatePromise;
        })
      )
        return;
    }
    throw new Error("Side by Side wrapping and viewport restoration did not settle.");
  }

  async function mount(hunks) {
    source = build(hunks);
    view = new PatchContainer({
      repository,
      document: PatchDocument.file(path.dirname(import.meta.filename), "example.txt", "unstaged"),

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
    await flushViews(() => {});
    await flushViews(() => refPatchController.get().setDiffView("side-by-side"));
    await settle();
    for (const side of sides) {
      assert.equal(editor(side).isReadOnly(), true);
      assert.equal(editor(side).isSoftWrapped(), true);
    }
    for (const padding of pair().wrapAlignment.padding) assert.ok(padding.size > 0);
  }

  async function revealHunk(index) {
    pair().releaseInitialScrollAnchor();
    const selected = refPatchController.get().props.multiFilePatch.getFilePatches()[0].getHunks()[
      index
    ];
    const row = pair().projection.patchRowToDisplayRow.get(selected.getRange().start.row);
    const model = editor("new");
    const screenRow = model.screenPositionForBufferPosition([row, 0]).row;
    const component = model.getElement().getComponent();
    model.getElement().setScrollTop(component.pixelPositionBeforeBlocksForRow(screenRow) - 30);
    await settle();
    return sides.map((side) => editor(side).getElement().getScrollTop());
  }

  function recordFrames() {
    const frames = [];
    let frameId;
    const record = () => {
      frames.push(sides.map((side) => editor(side).getElement().getComponent().renderedScrollTop));
      frameId = requestAnimationFrame(record);
    };
    frameId = requestAnimationFrame(record);
    return {
      frames,
      stop: () => cancelAnimationFrame(frameId),
    };
  }

  function clickChunk(kind, index) {
    const suffix = kind === "stage" ? "stageButton" : "discardButton";
    const button = view.element.querySelectorAll(`.git-panel-HunkHeaderView-${suffix}`)[index];
    const header = button.closest(".git-panel-HunkHeaderView").getBoundingClientRect();
    const viewport = editor("new")
      .getElement()
      .getComponent()
      .refs.scrollContainer.getBoundingClientRect();
    assert.ok(header.top >= viewport.top);
    assert.ok(header.bottom <= viewport.bottom);
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button.focus();
    button.click();
  }

  for (const kind of ["stage", "delete"]) {
    it(`clears both columns after ${kind} removes the selected hunk`, async () => {
      const hunks = [hunk(0, 3), hunk(1, 3)];
      await mount(hunks);
      const controller = refPatchController.get();
      assert.ok(controller.state.selectedRows.size > 0);
      source = build([hunks[1]]);
      await flushViews(() => clickChunk(kind, 0));
      await settle();
      assert.ok(editor("new").getText().includes("after 1:0"));
      assert.deepEqual(pair().getCanonicalSelectionRanges(), []);
      assert.ok(controller.state.selectedRows.size === 0);
      assert.ok(controller.refView.get().getNavigationHeaders()[0].stackCount === 0);
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-line--selected"), null);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
      assert.equal(controller.canChangeSelectedRows(), false);
      assert.equal(
        view.element.querySelector(".git-panel-HunkHeaderView-stageButton").textContent,
        "Stage Hunk",
      );
    });

    it(
      `keeps both wrapped viewports through the visible ${kind} chunk control and its refresh`,
      { timeout: 15000 },
      async () => {
        const hunks = [hunk(0), hunk(1), hunk(2)];
        await mount(hunks);
        const models = sides.map((side) => editor(side));
        const elements = models.map((model) => model.getElement());
        const buffers = models.map((model) => model.getBuffer());
        const viewport = await revealHunk(1);
        assert.ok(viewport[0] > 0);
        assert.ok(isCloseTo(viewport[0], viewport[1], 0));
        let complete;
        source = new Promise((resolve) => {
          complete = resolve;
        });
        const recording = recordFrames();
        try {
          await flushViews(() => clickChunk(kind, 1));
          await settle();
          assert.equal(
            (kind === "stage" ? repository.applyPatchToIndex : discardLines).mock.callCount(),
            1,
          );
          for (let index = 0; index < sides.length; index++)
            assert.ok(
              isCloseTo(editor(sides[index]).getElement().getScrollTop(), viewport[index], 0),
              "while the refreshed patch is pending",
            );
          source = build([hunks[0], hunks[2]]);
          complete(source);
          await settle();
        } finally {
          recording.stop();
        }
        assert.ok(recording.frames.length > 0);
        for (let index = 0; index < sides.length; index++) {
          const side = sides[index];
          assert.equal(editor(side), models[index]);
          assert.equal(editor(side).getElement(), elements[index]);
          assert.equal(editor(side).getBuffer(), buffers[index]);
          assert.ok(
            !editor(side)
              .getText()
              .includes(`${side === "old" ? "before" : "after"} 1:0`),
          );
          assert.ok(isCloseTo(editor(side).getElement().getScrollTop(), viewport[index], 0));
          assert.ok(
            Math.max(
              ...recording.frames.map((frame) => Math.abs(frame[index] - viewport[index])),
            ) <= 1,
            `${side} column's largest painted viewport drift`,
          );
        }
        expectReleasedViewport();
        for (const side of sides) editor(side).update({ smoothScrolling: false });
        editor("new")
          .getElement()
          .dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
        const moved = editor("new").getElement().getScrollTop();
        assert.ok(moved > viewport[1]);
        await settle();
        pair().measureSharedHeaders();
        pair().wrapAlignment.synchronize();
        await settle();
        for (const side of sides)
          assert.ok(isCloseTo(editor(side).getElement().getScrollTop(), moved, 0));
        container.style.width = "700px";
        await settle();
        assert.ok(
          isCloseTo(
            editor("old").getElement().getScrollTop(),
            editor("new").getElement().getScrollTop(),
            0,
          ),
        );
        assert.ok(editor("new").getElement().getScrollTop() > 0);
        expectReleasedViewport();
      },
    );
  }

  it(
    "clamps both wrapped viewports when deleting the final visible chunk shortens the diff",
    { timeout: 15000 },
    async () => {
      const hunks = [hunk(0, 8), hunk(1, 8), hunk(2, 8)];
      await mount(hunks);
      const models = sides.map((side) => editor(side));
      const viewport = await revealHunk(2);
      const recording = recordFrames();
      try {
        source = build([hunks[0], hunks[1]]);
        await flushViews(() => clickChunk("delete", 2));
        await settle();
      } finally {
        recording.stop();
      }
      assert.equal(discardLines.mock.callCount(), 1);
      for (let index = 0; index < sides.length; index++) {
        const current = editor(sides[index]);
        const maximum = current.getElement().getComponent().getMaxScrollTop();
        assert.equal(current, models[index]);
        assert.ok(maximum < viewport[index]);
        assert.ok(isCloseTo(current.getElement().getScrollTop(), maximum, 0));
        assert.ok(Math.min(...recording.frames.map((frame) => frame[index])) >= maximum - 1);
        assert.ok(
          Math.max(...recording.frames.map((frame) => frame[index])) <= viewport[index] + 1,
        );
      }
      expectReleasedViewport();
    },
  );
});
