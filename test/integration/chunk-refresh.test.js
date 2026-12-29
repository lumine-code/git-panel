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

function hunk(section, count = 90, width = 0) {
  const start = section * 300 + 1;
  return {
    oldStartLine: start,
    newStartLine: start,
    oldLineCount: count,
    newLineCount: count,
    heading: `section ${section}`,
    lines: Array.from({ length: count }, (_, row) => [
      `-old ${section}:${row} ${"long content ".repeat(width)}`,
      `+new ${section}:${row} ${"long content ".repeat(width)}`,
    ]).flat(),
  };
}

describe("mounted diff chunk refreshes", () => {
  let view, container, stylesheet, emitter, repository, source, refEditor, refPatchController;
  let discardLines;
  const patches = [];

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 780px; height: 340px;";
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

  async function mount(hunks, overrides = {}) {
    source = build(hunks);
    view = new PatchContainer({
      repository,
      document: PatchDocument.file(path.dirname(import.meta.filename), "example.txt", "unstaged"),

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
      ...overrides,
    });
    container.appendChild(view.element);
    await settle();
    assert.equal(editor().isReadOnly(), true);
  }

  function editor() {
    return refEditor.get();
  }

  function expectReleasedViewport() {
    const component = editor().getElement().getComponent();
    const overlay = refPatchController.get().refView.get().fullWidthHeaders;
    assert.equal(overlay.viewportRestoration, null);
    for (const key of ["pendingScrollAnchor", "settlingScrollAnchor", "pendingReflowScrollAnchor"])
      assert.equal(component[key], null);
  }

  async function scrollTo(row, column = 0) {
    const model = editor();
    const component = model.getElement().getComponent();
    const screenRow = model.screenPositionForBufferPosition([row, column]).row;
    model.getElement().setScrollTop(component.pixelPositionBeforeBlocksForRow(screenRow) + 7);
    await settle();
    return model.getElement().getScrollTop();
  }

  function clickChunk(kind, index) {
    const suffix = kind === "stage" ? "stageButton" : "discardButton";
    const button = view.element.querySelectorAll(`.git-panel-HunkHeaderView-${suffix}`)[index];
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    button.focus();
    button.click();
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`keeps ${layout} decorations on a cache hit and updates changed file actions`, async (t) => {
      await mount([hunk(0, 3), hunk(1, 3)], { initialDiffView: layout });
      const patchView = refPatchController.get().refView.get();
      assert.equal(patchView.state.diffView, layout);
      const render = t.mock.method(patchView, "render");
      const before = repository.getFilePatchForPath.mock.callCount();
      const header = view.element.querySelector(".git-panel-HunkHeaderView");
      assert.ok(header);
      await flushViews(() => emitter.emit("did-update"));
      assert.equal(repository.getFilePatchForPath.mock.callCount(), before + 1);
      assert.equal(render.mock.callCount(), 0);
      assert.ok(
        header === view.element.querySelector(".git-panel-HunkHeaderView"),
        "Keep the hunk header",
      );
      const undo = () => view.element.querySelector('[aria-label="Undo Discard"]');
      assert.ok(!undo());
      repository.hasDiscardHistory = () => true;
      await flushViews(() => emitter.emit("did-update"));
      assert.ok(undo());
    });
  }

  for (const [layout, direction, expected] of [
    ["unified", "down", 2],
    ["side-by-side", "up", 0],
  ]) {
    it(`continues from the removed middle hunk with ${direction} in ${layout}`, async (t) => {
      const bindings = lumine.keymaps.add(
        "git-panel-diff-keyboard-spec",
        lumine.keymaps.readKeymap(path.join(import.meta.dirname, "../../keymaps/main.json")),
      );
      const clipboard = { write: t.mock.fn(async () => {}) };
      const surface = t.mock.fn();
      const press = async (key) => {
        const event = new KeyboardEvent("keydown", { cancelable: true });
        await flushViews(() =>
          lumine.keymaps.dispatchKeystroke(key, document.activeElement, event),
        );
        assert.equal(event.defaultPrevented, true, key);
        await settle();
      };
      try {
        const hunks = [hunk(0, 3), hunk(1, 3), hunk(2, 3)];
        await mount(hunks, { surface, clipboard });
        const controller = refPatchController.get();
        const patchView = controller.refView.get();
        controller.focus();
        if (layout === "side-by-side") await press("v");
        assert.equal(controller.getDiffView(), layout);
        await press("f7");
        assert.equal(patchView.getSelectedHunks()[0].getSectionHeading(), "section 1");
        await press("c");
        assert.equal(clipboard.write.mock.callCount(), 1);
        assert.ok(clipboard.write.mock.calls.at(0).arguments[0].includes("new 1:0"));
        source = build([hunks[0], hunks[2]]);
        await press("enter");
        assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
        assert.equal(controller.state.selectedRows.size, 0);
        assert.equal(lumine.commands.canDispatch(document.activeElement, "core:confirm"), false);
        assert.equal(
          lumine.commands.canDispatch(document.activeElement, "git-panel:copy-selected-diff"),
          false,
        );
        assert.equal(patchView.element.contains(document.activeElement), true);
        await press(direction);
        assert.equal(patchView.getSelectedHunks()[0].getSectionHeading(), "section " + expected);
        await press("escape");
        assert.equal(surface.mock.callCount(), 1);
      } finally {
        bindings.dispose();
      }
    });
  }

  for (const kind of ["stage", "delete"]) {
    it(`leaves no line or hunk selected after ${kind} removes the selected hunk`, async () => {
      const hunks = [hunk(0, 3), hunk(1, 3)];
      await mount(hunks);
      const controller = refPatchController.get();
      assert.ok(controller.state.selectedRows.size > 0);
      source = build([hunks[1]]);
      await flushViews(() => clickChunk(kind, 0));
      await settle();
      assert.ok(editor().getText().includes("new 1:0"));
      assert.equal(editor().getSelectedBufferRange().isEmpty(), true);
      assert.equal(controller.state.selectedRows.size, 0);
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-line--selected"), null);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
      assert.equal(controller.canChangeSelectedRows(), false);
      assert.equal(
        view.element.querySelector(".git-panel-HunkHeaderView-stageButton").textContent,
        "Stage Hunk",
      );
      const patchView = controller.refView.get();
      assert.deepEqual(patchView.getCanonicalSelectionRanges(), []);
      assert.equal(patchView.getNavigationHeaders()[0].stackCount, 0);
      assert.equal(
        patchView.getScrollmapState().markers.some((marker) => marker.current),
        false,
      );
      source = build([hunks[1]]);
      await flushViews(() => emitter.emit("did-update"));
      await settle();
      assert.equal(controller.state.selectedRows.size, 0);
      await flushViews(() => patchView.selectNextHunk());
      await settle();
      assert.ok(controller.state.selectedRows.size > 0);
    });

    it(
      `keeps the editor and viewport while a ${kind} chunk refresh waits, then removes its hunk`,
      { timeout: 15000 },
      async () => {
        const hunks = [hunk(0), hunk(1), hunk(2)];
        await mount(hunks);
        const previousEditor = editor();
        const previousElement = previousEditor.getElement();
        const previousBuffer = previousEditor.getBuffer();
        const scrollTop = await scrollTo(205);
        assert.ok(scrollTop > 0);
        let complete;
        source = new Promise((resolve) => {
          complete = resolve;
        });
        await flushViews(() => clickChunk(kind, 1));
        await settle();
        assert.equal(
          (kind === "stage" ? repository.applyPatchToIndex : discardLines).mock.callCount(),
          1,
        );
        assert.equal(editor(), previousEditor);
        assert.equal(view.element.querySelector("lumine-text-editor"), previousElement);
        assert.equal(editor().getBuffer(), previousBuffer);
        assert.ok(isCloseTo(editor().getElement().getScrollTop(), scrollTop, 0));
        assert.ok(editor().getText().includes("new 1:0"));
        assert.equal(view.element.querySelector(".git-panel-Loader"), null);

        const changes = [];
        const changeSub = previousBuffer.onDidChangeText((event) => changes.push(...event.changes));
        source = build([hunks[0], hunks[2]]);
        complete(source);
        await settle((component) => {
          assert.ok(Math.abs(component.renderedScrollTop - scrollTop) <= 1);
        });
        changeSub.dispose();
        assert.equal(editor(), previousEditor);
        assert.equal(view.element.querySelector("lumine-text-editor"), previousElement);
        assert.equal(editor().getBuffer(), previousBuffer);
        assert.ok(!editor().getText().includes("new 1:0"));
        assert.ok(isCloseTo(editor().getElement().getScrollTop(), scrollTop, 0));
        expectReleasedViewport();
        assert.equal(
          refPatchController.get().props.multiFilePatch.getFilePatches()[0].getHunks().length,
          2,
        );
        assert.ok(changes.length > 0);
        for (const change of changes) {
          assert.ok(!change.oldText.includes("new 0:0"));
          assert.ok(!change.oldText.includes("new 2:0"));
        }
      },
    );
  }

  it("keeps a selection on surviving text when staging an earlier hunk shifts its rows", async () => {
    const hunks = [hunk(0, 2), hunk(1, 3)];
    await mount(hunks);
    await flushViews(() =>
      editor().setSelectedBufferRange(
        [
          [5, 0],
          [5, 3],
        ],
        { autoscroll: false },
      ),
    );
    assert.equal(editor().getSelectedText(), "new");
    source = build([{ ...hunks[1], oldStartLine: 304 }]);
    await flushViews(() => clickChunk("stage", 0));
    await settle();
    assert.equal(editor().getSelectedText(), "new");
    assert.deepEqual([...refPatchController.get().state.selectedRows], [1]);
  });

  it("does not select a new hunk inserted between previously selected changes", async () => {
    const hunks = [hunk(0, 2), hunk(1, 2), hunk(2, 2)];
    await mount([hunks[0], hunks[2]]);
    await flushViews(() => editor().selectAll());
    assert.equal(refPatchController.get().state.selectedRows.size, 8);
    source = build(hunks);
    await flushViews(() => emitter.emit("did-update"));
    await settle();
    assert.deepEqual([...refPatchController.get().state.selectedRows], [0, 1, 2, 3, 8, 9, 10, 11]);
    assert.equal(editor().getSelectedBufferRanges().length, 2);
  });

  it("retains the viewport through sequential wrapped refreshes and rebuilt headers", async () => {
    const hunks = [hunk(0, 24, 15), hunk(1, 24, 15), hunk(2, 24, 15), hunk(3, 24, 15)];
    await mount(hunks);
    editor().setSoftWrapped(true);
    await settle();
    const previousEditor = editor();
    const scrollTop = await scrollTo(60, 90);
    for (const nextHunks of [
      [hunks[1], hunks[2], hunks[3]],
      [hunks[2], hunks[3]],
    ]) {
      source = build(nextHunks);
      await flushViews(() => emitter.emit("did-update"));
      await settle((component) => {
        assert.ok(Math.abs(component.renderedScrollTop - scrollTop) <= 1);
      });
      assert.equal(editor(), previousEditor);
      assert.ok(isCloseTo(editor().getElement().getScrollTop(), scrollTop, 0));
      expectReleasedViewport();
      assert.equal(
        view.element.querySelectorAll(".git-panel-HunkHeaderView").length,
        nextHunks.length,
      );
    }
  });

  it(
    "clamps the preserved viewport when the remaining chunk is shorter",
    { timeout: 15000 },
    async () => {
      const hunks = [hunk(0, 40), hunk(1, 90)];
      await mount(hunks);
      const previousEditor = editor();
      const scrollTop = await scrollTo(220);
      source = build([hunks[0]]);
      await flushViews(() => clickChunk("delete", 1));
      await settle();
      const component = editor().getElement().getComponent();
      assert.equal(editor(), previousEditor);
      assert.ok(component.getMaxScrollTop() < scrollTop);
      assert.ok(isCloseTo(editor().getElement().getScrollTop(), component.getMaxScrollTop(), 0));
    },
  );

  it("keeps both scroll offsets without replacing unchanged text on a fresh snapshot", async (t) => {
    const hunks = [hunk(0, 50, 25), hunk(1, 50, 25)];
    await mount(hunks);
    editor().setSoftWrapped(false);
    await settle();
    const previousEditor = editor();
    const scrollTop = await scrollTo(120);
    editor().getElement().setScrollLeft(180);
    await settle();
    const scrollLeft = editor().getElement().getScrollLeft();
    assert.ok(scrollLeft > 0);
    const changed = t.mock.fn();
    const changeSub = editor().getBuffer().onDidChangeText(changed);
    source = build(hunks);
    await flushViews(() => emitter.emit("did-update"));
    await settle();
    changeSub.dispose();
    assert.equal(editor(), previousEditor);
    assert.ok(isCloseTo(editor().getElement().getScrollTop(), scrollTop, 0));
    assert.ok(isCloseTo(editor().getElement().getScrollLeft(), scrollLeft, 0));
    assert.equal(changed.mock.callCount(), 0);
    expectReleasedViewport();
  });

  it("releases a unified viewport without clearing a newer anchor", async () => {
    await mount([hunk(0, 50), hunk(1, 50)]);
    const element = editor().getElement();
    const overlay = refPatchController.get().refView.get().fullWidthHeaders;
    overlay.preserveViewport(element.getScrollTop(), element.getScrollLeft());
    const pin = overlay.viewportRestoration.handle;
    const replacement = element.holdScrollAnchor(element.captureScrollAnchor({ anchorTop: true }));
    overlay.releaseViewport();
    assert.equal(pin.isActive(), false);
    assert.ok(replacement.isActive());
    replacement.dispose();
  });

  it("lets a wheel gesture replace a refresh viewport before the headers are measured", async () => {
    await mount([hunk(0, 50), hunk(1, 50)]);
    editor().update({ smoothScrolling: false });
    const scrollTop = await scrollTo(90);
    const element = editor().getElement();
    const overlay = refPatchController.get().refView.get().fullWidthHeaders;
    overlay.preserveViewport(scrollTop, element.getScrollLeft());
    const pin = overlay.viewportRestoration.handle;
    assert.ok(pin.isActive());
    const wheel = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
    element.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, true);
    const moved = element.getScrollTop();
    assert.ok(moved > scrollTop);
    assert.equal(overlay.viewportRestoration, null);
    assert.equal(pin.isActive(), false);
    await settle((painted) => {
      assert.ok(Math.abs(painted.renderedScrollTop - moved) <= 1);
    });
    overlay.measure();
    await settle();
    assert.ok(isCloseTo(element.getScrollTop(), moved, 0));
  });

  it("shows the empty diff after the last chunk is staged", async () => {
    await mount([hunk(0, 20)]);
    const previousEditor = editor();
    const previousBuffer = previousEditor.getBuffer();
    previousEditor.getElement().focus();
    const empty = buildMultiFilePatch([]);
    patches.push(empty);
    source = empty;
    await flushViews(() => clickChunk("stage", 0));
    await settle();
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
    assert.equal(view.element.querySelector("lumine-text-editor"), previousEditor.getElement());
    assert.equal(view.element.querySelector(".git-panel-FilePatchView-editor").hidden, true);
    assert.equal(editor(), previousEditor);
    assert.equal(editor().getBuffer(), previousBuffer);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchView-message").textContent,
      "No changes to display",
    );
    assert.equal(view.element.querySelector(".git-panel-Loader"), null);
    assert.equal(previousEditor.isDestroyed(), false);
    assert.equal(document.activeElement, refPatchController.get().refView.get().element);
    assert.equal(lumine.commands.canDispatch(document.activeElement, "git-panel:surface"), true);
  });
});
