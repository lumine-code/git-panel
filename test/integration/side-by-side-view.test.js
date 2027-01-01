import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { Disposable, Emitter, Range } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { projected } from "../helpers/projected.js";
import { flushViews } from "../helpers/etch.js";

function hunk(lines, oldStartLine = 1, newStartLine = oldStartLine) {
  return {
    oldStartLine,
    oldLineCount: lines.filter((line) => line[0] !== "+").length,
    newStartLine,
    newLineCount: lines.filter((line) => line[0] !== "-").length,
    heading: "",
    lines,
  };
}

function diff(hunks) {
  return {
    oldPath: "example.txt",
    newPath: "example.txt",
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks,
  };
}

function exampleDiff() {
  return diff([
    hunk([" before", "-old value", "+new value", " after"]),
    hunk(["-old later", "+new later"], 20),
  ]);
}

describe("mounted side-by-side diff view", () => {
  let view;
  let container;
  let stylesheet;
  let publication;
  let nextSelection;
  const patches = [];

  function build(raw = exampleDiff(), options = {}) {
    const patch = buildMultiFilePatch([raw], { largeDiffThreshold: Infinity, ...options });
    patches.push(patch);
    return patch;
  }

  beforeEach(() => {
    publication = new Emitter();
    nextSelection = null;
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 320px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    publication.dispose();
    container.remove();
    stylesheet.dispose();
  });

  async function settleSelection() {
    await flushViews(async () => {});
    if (nextSelection) {
      const selection = nextSelection;
      nextSelection = null;
      await flushViews(() => view.update({ ...view.props, ...selection }));
    }
  }

  async function mount(t, raw = exampleDiff(), options) {
    const patch = build(raw, options);
    view = new MultiFilePatchView({
      multiFilePatch: patch,
      surfaceKind: "file",
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      stagingStatus: "unstaged",
      selectedRows: new Set(),
      selectionMode: "hunk",
      selectedRowsChanged: t.mock.fn((rows, mode, multiple) => {
        nextSelection = {
          selectedRows: rows,
          selectionMode: mode,
          hasMultipleFileSelections: multiple,
        };
      }),
      toggleRows: t.mock.fn(),
      discardRows: t.mock.fn(),
      toggleFile: () => {},
      toggleModeChange: () => {},
      toggleSymlinkChange: () => {},
      openFile: t.mock.fn(),
      surface: () => {},
      undoLastDiscard: () => {},
      diveIntoMirrorPatch: () => {},
      onWillUpdatePatch: (callback) => publication.on("will-update", callback),
      onDidUpdatePatch: (callback) => publication.on("did-update", callback),
    });
    container.appendChild(view.element);
    await settleSelection();
    return patch;
  }

  function pair() {
    return view.refSideBySide.get();
  }

  function editor(side) {
    return pair().editors[side].get();
  }

  async function layout(mode) {
    await flushViews(() => view.didChangeDiffView(mode));
    await settleSelection();
  }

  async function renderEditors() {
    await flushViews(async () => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const updates = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(updates);
  }

  it("defaults to unified and switches into two read-only native editors", async (t) => {
    const patch = await mount(t);
    assert.equal(view.state.diffView, "unified");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
    assert.equal(view.refEditor.get().getBuffer(), patch.getBuffer());
    assert.equal(view.element.querySelector('[data-diff-view="side-by-side"]'), null);
    await layout("side-by-side");
    assert.equal(view.state.diffView, "side-by-side");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 2);
    assert.equal(editor("old").getText(), "before\nold value\nafter\nold later");
    assert.equal(editor("new").getText(), "before\nnew value\nafter\nnew later");
    for (const side of ["old", "new"]) {
      assert.equal(editor(side).isReadOnly(), true);
      assert.equal(editor(side).isSoftWrapped(), true);
    }
    assert.equal(view.element.querySelector(".git-panel-SideBySidePatchView-toolbar"), null);
  });

  for (const [side, canonicalRow, included, excluded] of [
    ["old", 1, "-old value", "+new value"],
    ["new", 2, "+new value", "-old value"],
  ]) {
    it(`stages just the chosen ${side} changed line using the canonical patch row`, async (t) => {
      const patch = await mount(t);
      await layout("side-by-side");
      editor(side).setSelectedBufferRange(
        [
          [1, 0],
          [1, Infinity],
        ],
        { autoscroll: false },
      );
      await settleSelection();
      assert.deepEqual(Array.from(view.props.selectedRows), [canonicalRow]);
      assert.equal(view.props.selectionMode, "line");
      lumine.commands.dispatch(editor(side).getElement(), "core:confirm");
      globalThis.assertCalledWith(view.props.toggleRows);
      const staged = patch.getStagePatchForLines(view.props.selectedRows);
      patches.push(staged);
      assert.ok(staged.toString().includes(included));
      assert.ok(!staged.toString().includes(excluded));
    });
  }

  it("preserves disjoint canonical selections while switching layouts in both directions", async (t) => {
    await mount(t);
    const selected = [new Range([1, 0], [1, Infinity]), new Range([5, 0], [5, Infinity])];
    view.refEditor.get().setSelectedBufferRanges(selected, { autoscroll: false });
    await settleSelection();
    const expected = view.getCanonicalSelectionRanges().map((range) => range.serialize());
    await layout("side-by-side");
    assert.deepEqual(
      view.getCanonicalSelectionRanges().map((range) => range.serialize()),
      expected,
    );
    assert.deepEqual(Array.from(view.props.selectedRows), [1, 5]);
    await layout("unified");
    assert.deepEqual(
      view.refEditor
        .get()
        .getSelectedBufferRanges()
        .map((range) => range.serialize()),
      expected,
    );
    assert.deepEqual(Array.from(view.props.selectedRows), [1, 5]);
  });

  for (const mode of ["unified", "side-by-side"]) {
    it(
      "keeps a " + mode + " selection until the primary release reaches a nested control",
      async (t) => {
        await mount(t, diff([hunk(["+one", "+two", "+three", "+four", "+five"])]));
        await layout(mode);
        const event = (type, bufferRow) => ({
          bufferRow,
          domEvent: new MouseEvent(type, { button: 0, buttons: 1 }),
        });
        const press = () =>
          mode === "unified"
            ? view.didMouseDownOnLineNumber(event("mousedown", 2))
            : pair().didMouseDownOnLineNumber("new", event("mousedown", 2));
        const move = async (row) => {
          if (mode === "unified") view.didMouseMoveOnLineNumber(event("mousemove", row));
          else pair().didMouseMoveOnLineNumber("new", event("mousemove", row));
          await settleSelection();
        };
        press();
        await settleSelection();
        window.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1 }));
        await move(4);
        assert.deepEqual([...view.props.selectedRows], [2, 3, 4]);
        const target = document.createElement("button");
        globalThis.attachToDOM(target);
        target.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
        target.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        await move(0);
        assert.deepEqual([...view.props.selectedRows], [2, 3, 4]);
        press();
        await move(3);
        window.dispatchEvent(new FocusEvent("blur"));
        await move(0);
        assert.deepEqual([...view.props.selectedRows], [2, 3]);
        press();
        await move(4);
        window.dispatchEvent(new MouseEvent("mousemove", { buttons: 0 }));
        await move(1);
        assert.deepEqual([...view.props.selectedRows], [2, 3, 4]);
      },
    );

    it(`shrinks and reverses a ${mode} gutter drag around the pressed row`, async (t) => {
      await mount(t, diff([hunk(["+one", "+two", "+three", "+four", "+five"])]));
      await layout(mode);
      const event = (type, bufferRow) => ({
        bufferRow,
        domEvent: new MouseEvent(type, { button: 0, buttons: 1 }),
      });
      if (mode === "unified") view.didMouseDownOnLineNumber(event("mousedown", 2));
      else pair().didMouseDownOnLineNumber("new", event("mousedown", 2));
      await settleSelection();
      const move = async (row, expected) => {
        if (mode === "unified") view.didMouseMoveOnLineNumber(event("mousemove", row));
        else pair().didMouseMoveOnLineNumber("new", event("mousemove", row));
        await settleSelection();
        assert.deepEqual([...view.props.selectedRows], expected);
      };
      await move(4, [2, 3, 4]);
      await move(3, [2, 3]);
      await move(0, [0, 1, 2]);
      await move(1, [1, 2]);
      await move(2, [2]);
      view.didMouseUp();
      await move(0, [2]);
    });

    for (const platform of ["win32", "linux", "darwin"]) {
      it(`adds and removes disjoint ranges with the primary click modifier in ${mode} on ${platform}`, async (t) => {
        await mount(t);
        await layout(mode);
        const first = new Range([1, 0], [1, Infinity]);
        const last = new Range([5, 0], [5, Infinity]);
        view.handleSelectionEvent({ button: 0 }, first);
        const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { ...descriptor, value: platform });
        try {
          const primary = {
            button: 0,
            ctrlKey: platform !== "darwin",
            metaKey: platform === "darwin",
          };
          view.handleSelectionEvent(primary, last);
          assert.deepEqual(Array.from(nextSelection.selectedRows), [1, 5]);
          view.handleSelectionEvent(primary, last);
          assert.deepEqual(Array.from(nextSelection.selectedRows), [1]);
          view.handleSelectionEvent(primary, first);
          assert.deepEqual(Array.from(nextSelection.selectedRows), []);
          assert.deepEqual(view.getCanonicalSelectionRanges(), []);
          assert.deepEqual(view.getCanonicalCursorPositions(), []);
          assert.deepEqual(view.capturePresentationState().selectionRanges, []);
          view.handleSelectionEvent(primary, first);
          assert.deepEqual(Array.from(nextSelection.selectedRows), [1]);
          if (platform === "darwin") {
            assert.equal(view.handleSelectionEvent({ button: 0, ctrlKey: true }, last), false);
            assert.deepEqual(Array.from(nextSelection.selectedRows), [1]);
          }
        } finally {
          Object.defineProperty(process, "platform", descriptor);
        }
      });
    }
  }

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`uses primary-click for independent side-by-side gutter ranges on ${platform}`, async (t) => {
      await mount(t, diff([hunk(["+one", "+two", "+three"])]));
      await layout("side-by-side");
      pair().didMouseDownOnLineNumber("new", {
        bufferRow: 0,
        domEvent: new MouseEvent("mousedown", { button: 0 }),
      });
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { ...descriptor, value: platform });
      try {
        pair().didMouseDownOnLineNumber("new", {
          bufferRow: 2,
          domEvent: new MouseEvent("mousedown", {
            button: 0,
            ctrlKey: platform !== "darwin",
            metaKey: platform === "darwin",
          }),
        });
        assert.deepEqual(Array.from(nextSelection.selectedRows), [0, 2]);
        if (platform === "darwin") {
          pair().didMouseDownOnLineNumber("new", {
            bufferRow: 1,
            domEvent: new MouseEvent("mousedown", { button: 0, ctrlKey: true }),
          });
          assert.deepEqual(Array.from(nextSelection.selectedRows), [0, 2]);
        }
      } finally {
        Object.defineProperty(process, "platform", descriptor);
      }
    });
  }

  it("keeps disjoint selections across both gutters and clears the last one", async (t) => {
    await mount(t, diff([hunk(["-before"]), hunk(["+after"], 20)]));
    await layout("side-by-side");
    const click = async (side, row, multiple) => {
      pair().didMouseDownOnLineNumber(side, {
        bufferRow: row,
        domEvent: new MouseEvent("mousedown", {
          button: 0,
          ctrlKey: multiple && process.platform !== "darwin",
          metaKey: multiple && process.platform === "darwin",
        }),
      });
      view.didMouseUp();
      await settleSelection();
    };
    await click("old", 0, false);
    await click("new", 1, true);
    assert.deepEqual([...view.props.selectedRows], [0, 1]);
    assert.deepEqual(
      view.getNavigationHeaders()[0].children.map((h) => h.currentCount),
      [1, 1],
    );
    assert.equal(
      view.getScrollmapState().markers.filter((m) => m.level === 2 && m.current).length,
      2,
    );
    await click("old", 0, true);
    assert.deepEqual([...view.props.selectedRows], [1]);
    await click("new", 1, true);
    assert.deepEqual([...view.props.selectedRows], []);
    await layout("unified");
    assert.deepEqual(view.getCanonicalSelectionRanges(), []);
    assert.equal(view.getNavigationHeaders()[0].stackCount, 0);
    assert.equal(
      view.getScrollmapState().markers.some((m) => m.current),
      false,
    );
  });

  it("navigates hunks and switches hunk or line selection through the registered commands", async (t) => {
    const patch = await mount(t);
    const [first, second] = patch.getFilePatches()[0].getHunks();
    await layout("side-by-side");
    lumine.commands.dispatch(editor("new").getElement(), "git-panel:select-next-hunk");
    await settleSelection();
    assert.deepEqual(view.getSelectedHunks(), [second]);
    assert.deepEqual(Array.from(view.props.selectedRows), [4, 5]);
    assert.equal(view.props.selectionMode, "hunk");
    lumine.commands.dispatch(editor("old").getElement(), "git-panel:select-previous-hunk");
    await settleSelection();
    assert.deepEqual(view.getSelectedHunks(), [first]);
    assert.deepEqual(Array.from(view.props.selectedRows), [1, 2]);
    lumine.commands.dispatch(editor("old").getElement(), "git-panel:toggle-patch-selection-mode");
    await settleSelection();
    assert.equal(view.props.selectionMode, "line");
    assert.deepEqual(Array.from(view.props.selectedRows), [1]);
    lumine.commands.dispatch(editor("old").getElement(), "git-panel:toggle-patch-selection-mode");
    await settleSelection();
    assert.equal(view.props.selectionMode, "hunk");
    assert.deepEqual(Array.from(view.props.selectedRows), [1, 2]);
  });

  it("moves selection markers between columns without rebuilding the patch or anchoring the viewport", async (t) => {
    await mount(t);
    await layout("side-by-side");
    const columns = t.mock.method(pair(), "renderSide");
    const anchor = t.mock.method(pair(), "preservePatchViewport");
    const selected = (side) =>
      projected(editor(side), "line", "git-panel-FilePatchView-line--selected");
    for (const [side, other] of [
      ["old", "new"],
      ["new", "old"],
    ]) {
      editor(side).setSelectedBufferRange(
        [
          [1, 0],
          [1, Infinity],
        ],
        { autoscroll: false },
      );
      await settleSelection();
      assert.equal(selected(side).length, 1);
      assert.equal(selected(side)[0].marker.getBufferRange().start.row, 1);
      assert.equal(selected(other).length, 0);
    }
    assert.equal(columns.mock.callCount(), 0);
    assert.equal(anchor.mock.callCount(), 0);
  });

  it("keeps word highlights attached to the changed words on their respective side", async (t) => {
    await mount(t);
    await layout("side-by-side");
    for (const [side, kind, word] of [
      ["old", "deleted", "old"],
      ["new", "added", "new"],
    ]) {
      const highlights = projected(
        editor(side),
        "highlight",
        `git-panel-FilePatchView-word--${kind}`,
      );
      assert.ok(highlights.length > 0);
      const words = highlights.map(({ marker }) =>
        editor(side).getTextInBufferRange(marker.getBufferRange()),
      );
      assert.ok(words.includes(word));
      assert.equal(
        projected(
          editor(side),
          "highlight",
          `git-panel-FilePatchView-word--${kind === "added" ? "deleted" : "added"}`,
        ).length,
        0,
      );
    }
  });

  for (const [side, expected] of [
    ["old", [0, 1]],
    ["new", [2, 3]],
  ]) {
    it(`extends ${side} gutter selections without adding changed rows from the opposite side`, async (t) => {
      await mount(t, diff([hunk(["-old one", "-old two", "+new one", "+new two"])]));
      await layout("side-by-side");
      pair().didMouseDownOnLineNumber(side, {
        bufferRow: 0,
        domEvent: new MouseEvent("mousedown", { button: 0 }),
      });
      await settleSelection();
      pair().didMouseDownOnLineNumber(side, {
        bufferRow: 1,
        domEvent: new MouseEvent("mousedown", { button: 0, shiftKey: true }),
      });
      await settleSelection();
      assert.deepEqual(Array.from(view.props.selectedRows), expected);
      assert.equal(view.props.selectionMode, "line");
      pair().didMouseDownOnLineNumber(side, {
        bufferRow: 0,
        domEvent: new MouseEvent("mousedown", { button: 0 }),
      });
      pair().didMouseMoveOnLineNumber(side, {
        bufferRow: 1,
        domEvent: new MouseEvent("mousemove", { buttons: 1 }),
      });
      await settleSelection();
      assert.deepEqual(Array.from(view.props.selectedRows), expected);
    });
  }

  it("moves to the present editor when hunk navigation reaches a deletion-only hunk", async (t) => {
    const patch = await mount(t, diff([hunk(["-old", "+new"]), hunk(["-deleted later"], 20)]));
    await layout("side-by-side");
    lumine.commands.dispatch(editor("new").getElement(), "git-panel:select-next-hunk");
    await settleSelection();
    assert.deepEqual(view.getSelectedHunks(), [patch.getFilePatches()[0].getHunks()[1]]);
    assert.deepEqual(Array.from(view.props.selectedRows), [2]);
    assert.equal(pair().activeSide, "old");
    assert.equal(
      pair()
        .getCanonicalCursorPositions()
        .every((position) => position.row === 2),
      true,
    );
  });

  it("keeps a focused deletion selection on its present side and jumps to the corresponding file line", async (t) => {
    const patch = await mount(t, diff([hunk(["-old", "+new"]), hunk(["-deleted later"], 20)]));
    const unifiedEditor = view.refEditor.get();
    unifiedEditor.setSelectedBufferRange(
      [
        [2, 0],
        [2, Infinity],
      ],
      { autoscroll: false },
    );
    unifiedEditor.getElement().focus();
    await settleSelection();
    await layout("side-by-side");
    assert.equal(pair().activeSide, "old");
    assert.equal(editor("old").getElement().contains(document.activeElement), true);
    lumine.commands.dispatch(editor("old").getElement(), "git-panel:jump-to-file");
    globalThis.assertCalledWith(view.props.openFile, patch.getFilePatches()[0], [[19, 0]], true);
  });

  it("loads a collapsed diff through its button and refreshes a collapsed model in place", async (t) => {
    const patch = await mount(t, exampleDiff(), { largeDiffThreshold: 0 });
    await layout("side-by-side");
    assert.equal(editor("old").getText(), "");
    assert.equal(editor("new").getText(), "");
    const button = view.element.querySelector(".git-panel-FilePatchView-showDiffButton");
    assert.notEqual(button, null);
    await flushViews(() => button.click());
    await settleSelection();
    assert.equal(editor("old").getText(), "before\nold value\nafter\nold later");
    assert.equal(editor("new").getText(), "before\nnew value\nafter\nnew later");
    patch.collapseFilePatch(patch.getFilePatches()[0]);
    await flushViews(() => view.update({ ...view.props }));
    await settleSelection();
    assert.equal(editor("old").getText(), "");
    assert.equal(editor("new").getText(), "");
    assert.equal(pair().projection.hunkRanges.size, 0);
  });

  it("aligns corresponding native rows and block headers at a narrow pane width", async (t) => {
    container.style.width = "700px";
    await mount(t);
    await layout("side-by-side");
    await renderEditors();
    await renderEditors();
    const oldElement = editor("old").getElement();
    const newElement = editor("new").getElement();
    const oldColumn = view.element.querySelector('[data-diff-side="old"]');
    const newColumn = view.element.querySelector('[data-diff-side="new"]');
    assert.ok(
      isCloseTo(
        oldColumn.getBoundingClientRect().width,
        newColumn.getBoundingClientRect().width,
        0,
      ),
    );
    for (let row = 0; row < pair().projection.rows.length; row++) {
      assert.ok(
        isCloseTo(
          oldElement.pixelPositionForBufferPosition([row, 0]).top,
          newElement.pixelPositionForBufferPosition([row, 0]).top,
          0,
        ),
      );
    }
    assert.ok(
      oldElement.pixelPositionForBufferPosition([3, 0]).top >
        oldElement.pixelPositionForBufferPosition([1, 0]).top,
    );
  });

  it("keeps long lines unwrapped and synchronizes horizontal scrolling", async (t) => {
    const oldPrefix = "a".repeat(2000);
    const newPrefix = "a".repeat(3000);
    container.style.width = "700px";
    await mount(t, diff([hunk([`-${oldPrefix} old`, `+${newPrefix} new`, " after"])]));
    await layout("side-by-side");
    for (const side of ["old", "new"]) {
      editor(side).setSoftWrapped(false);
      editor(side).update({ unwrappedLineLengthLimit: Infinity });
    }
    await renderEditors();
    const oldElement = editor("old").getElement();
    const newElement = editor("new").getElement();
    for (const side of ["old", "new"]) {
      assert.equal(editor(side).getScreenLineCount(), 2);
      assert.ok(editor(side).getElement().getScrollWidth() > editor(side).getElement().getWidth());
    }
    oldElement.setScrollLeft(180);
    await renderEditors();
    assert.equal(newElement.getScrollLeft(), 180);
    assert.ok(
      isCloseTo(
        oldElement.pixelPositionForBufferPosition([1, 0]).top,
        newElement.pixelPositionForBufferPosition([1, 0]).top,
        0,
      ),
    );
  });

  it("decorates an empty added final line and its aligned placeholder", async (t) => {
    await mount(t, diff([hunk(["-old", "+new", "+"])]));
    await layout("side-by-side");
    const onEmptyLine = ({ marker }) => marker.getBufferRange().intersectsRow(1);
    const addition = projected(editor("new"), "line", "git-panel-FilePatchView-line--added").find(
      onEmptyLine,
    );
    const placeholder = projected(
      editor("old"),
      "line",
      "git-panel-SideBySidePatchView-placeholder",
    ).find(onEmptyLine);
    assert.notEqual(addition, undefined);
    assert.notEqual(placeholder, undefined);
    assert.equal(addition.properties.omitEmptyLastRow, false);
    assert.equal(placeholder.properties.omitEmptyLastRow, false);
  });

  it("uses one right scrollbar for both columns and synchronizes scrolling from either editor", async (t) => {
    const unchanged = Array.from({ length: 80 }, (_, index) => ` context ${index}`);
    await mount(t, diff([hunk(["-old", "+new", ...unchanged])]));
    await layout("side-by-side");
    const oldElement = editor("old").getElement();
    const newElement = editor("new").getElement();
    oldElement.setHeight(180);
    newElement.setHeight(180);
    await Promise.all([oldElement.getNextUpdatePromise(), newElement.getNextUpdatePromise()]);
    await renderEditors();
    assert.ok(oldElement.getMaxScrollTop() > 240);
    assert.ok(newElement.getMaxScrollTop() > 240);
    const oldScrollbar = oldElement.querySelector(".vertical-scrollbar");
    const sharedScrollbar = newElement.querySelector(".vertical-scrollbar");
    const thumb = sharedScrollbar.querySelector(".scrollbar-thumb");
    const expectThumbPosition = (position) => {
      const geometry = lumine.scrollbars.getGeometry(newElement);
      const trackBounds = sharedScrollbar.getBoundingClientRect();
      const thumbBounds = thumb.getBoundingClientRect();
      const travel = trackBounds.height - thumbBounds.height;
      const maximum = geometry.scrollHeight - geometry.viewportHeight;
      assert.ok(isCloseTo(thumbBounds.top - trackBounds.top, (position / maximum) * travel, 0));
    };
    const clickTrackAt = (position) => {
      const geometry = lumine.scrollbars.getGeometry(newElement);
      const trackBounds = sharedScrollbar.getBoundingClientRect();
      const thumbBounds = thumb.getBoundingClientRect();
      const travel = trackBounds.height - thumbBounds.height;
      const maximum = geometry.scrollHeight - geometry.viewportHeight;
      const pointer = {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        button: 0,
        clientX: trackBounds.left + trackBounds.width / 2,
        clientY: trackBounds.top + thumbBounds.height / 2 + (position / maximum) * travel,
      };
      sharedScrollbar.dispatchEvent(new PointerEvent("pointerdown", pointer));
      sharedScrollbar.dispatchEvent(new PointerEvent("pointerup", pointer));
    };
    const visibleScrollbars = Array.from(
      view.element.querySelectorAll(".vertical-scrollbar"),
    ).filter((scrollbar) => getComputedStyle(scrollbar).visibility !== "hidden");
    assert.equal(getComputedStyle(oldScrollbar).visibility, "hidden");
    assert.deepEqual(visibleScrollbars, [sharedScrollbar]);
    assert.ok(
      isCloseTo(
        sharedScrollbar.getBoundingClientRect().right,
        newElement.getBoundingClientRect().right,
        0,
      ),
    );
    oldElement.setScrollTop(120);
    await renderEditors();
    assert.equal(oldElement.getScrollTop(), 120);
    assert.equal(newElement.getScrollTop(), 120);
    expectThumbPosition(120);
    newElement.setScrollTop(240);
    await renderEditors();
    assert.equal(newElement.getScrollTop(), 240);
    assert.equal(oldElement.getScrollTop(), 240);
    expectThumbPosition(240);
    clickTrackAt(360);
    await renderEditors();
    assert.ok(isCloseTo(newElement.getScrollTop(), 360, 0));
    assert.ok(isCloseTo(oldElement.getScrollTop(), 360, 0));
    expectThumbPosition(newElement.getScrollTop());
    clickTrackAt(newElement.getScrollHeight());
    await renderEditors();
    // The track uses fractional block geometry. The editor caps it at the nearest physical pixel.
    const bottom = lumine.scrollbars.getGeometry(newElement);
    const end = Math.min(bottom.scrollHeight - bottom.viewportHeight, newElement.getMaxScrollTop());
    assert.equal(newElement.getScrollTop(), end);
    assert.equal(oldElement.getScrollTop(), end);
    assert.equal(Math.round(end), oldElement.getMaxScrollTop());
    expectThumbPosition(end);
    container.style.height = "420px";
    oldElement.style.height = "100%";
    newElement.style.height = "100%";
    await renderEditors();
    await renderEditors();
    // Forced paints can finish before ResizeObserver delivers the new height.
    // Compare extents only after both editors measure that input size.
    await globalThis.waitForFrames(
      () =>
        [oldElement, newElement].every((element) => {
          const component = element.getComponent();
          return (
            component.getClientContainerHeight() === component.refs.clientContainer.offsetHeight
          );
        }),
      { description: "both diff editors to measure the resized viewport" },
    );
    const geometry = lumine.scrollbars.getGeometry(newElement);
    assert.equal(
      Math.round(geometry.scrollHeight - geometry.viewportHeight),
      newElement.getMaxScrollTop(),
    );
    assert.ok(
      isCloseTo(
        sharedScrollbar.getBoundingClientRect().height,
        newElement.getComponent().getScrollContainerHeight(),
        0,
      ),
    );
    assert.ok(
      isCloseTo(geometry.verticalTrackSize, sharedScrollbar.getBoundingClientRect().height, 0),
    );
    assert.ok(
      isCloseTo(
        sharedScrollbar.getBoundingClientRect().bottom,
        newElement.getComponent().refs.scrollContainer.getBoundingClientRect().bottom,
        0,
      ),
    );
    expectThumbPosition(newElement.getScrollTop());
    assert.equal(newElement.getMaxScrollTop(), oldElement.getMaxScrollTop());
  });

  function wheelOver(target) {
    const event = new WheelEvent("wheel", { deltaY: 10, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  it("lets a nested list or block handle its wheel before either patch column", async (t) => {
    await mount(t, diff([hunk(["-old", "+new", ...Array(80).fill(" context")])]));
    await layout("side-by-side");
    const columns = ["old", "new"].map((side) => editor(side).getElement());
    const ports = columns.map(() => {
      const port = document.createElement("div");
      port.style.cssText = "width: 120px; height: 32px; overflow: auto";
      const child = document.createElement("div");
      child.style.height = "160px";
      port.append(child);
      return port;
    });
    const [list, block] = ports;
    columns[0].getComponent().refs.scrollContainer.append(list);
    list.dataset.scrollWheel = "";
    const controller = lumine.scrollbars.attach(list);
    const marker = editor("new").markBufferPosition([1, 0]);
    const decoration = editor("new").decorateMarker(marker, {
      type: "block",
      position: "after",
      item: block,
    });
    block.addEventListener("wheel", (event) => {
      block.scrollTop += event.deltaY;
      event.preventDefault();
    });
    try {
      await renderEditors();
      const initial = columns.map((column) => column.getScrollTop());
      const release = t.mock.method(pair(), "releaseInitialScrollAnchor");
      const viewport = t.mock.method(pair(), "releasePatchViewport");
      for (const port of ports) {
        assert.ok(port.isConnected && port.scrollHeight > port.clientHeight);
        assert.ok(wheelOver(port.firstElementChild).defaultPrevented);
        assert.equal(release.mock.callCount(), 0);
        assert.equal(viewport.mock.callCount(), 0);
        assert.ok(columns.every((column) => !column.getComponent().scrollAnimator.isAnimating()));
        if (port === list) await controller.wheelBinding.finished;
        assert.ok(port.scrollTop > 0);
        assert.deepEqual(
          columns.map((column) => column.getScrollTop()),
          initial,
        );
      }
    } finally {
      controller.dispose();
      list.remove();
      decoration.destroy();
      marker.destroy();
    }
  });

  it("leaves nested text fields and editable regions in charge of their wheel", async (t) => {
    await mount(t, diff([hunk(["-old", "+new", ...Array(80).fill(" context")])]));
    await layout("side-by-side");
    await renderEditors();
    const columns = ["old", "new"].map((side) => editor(side).getElement());
    const release = t.mock.method(pair(), "releaseInitialScrollAnchor");
    const viewport = t.mock.method(pair(), "releasePatchViewport");
    for (const column of columns) {
      const content = column.getComponent().refs.scrollContainer;
      for (const mode of ["true", "", "plaintext-only", "field"]) {
        const item = document.createElement(mode === "field" ? "input" : "div");
        content.append(item);
        let received = false;
        item.addEventListener("wheel", (event) => {
          received = true;
          event.preventDefault();
        });
        try {
          if (mode !== "field") item.setAttribute("contenteditable", mode);
          assert.equal(wheelOver(item).defaultPrevented, true);
          assert.ok(received, mode || "empty attribute");
          assert.equal(release.mock.callCount(), 0, mode || "empty attribute");
          assert.equal(viewport.mock.callCount(), 0);
        } finally {
          item.remove();
        }
      }
    }
  });

  it("scrolls both columns over text, gutters and unclaimed shared headers", async (t) => {
    await mount(t, diff([hunk(["-old", "+new", ...Array(80).fill(" context")])]));
    await layout("side-by-side");
    for (const side of ["old", "new"]) editor(side).update({ smoothScrolling: false });
    await renderEditors();
    const columns = ["old", "new"].map((side) => editor(side).getElement());
    const release = t.mock.method(pair(), "releaseInitialScrollAnchor");
    for (const column of columns) {
      for (const selector of [".line[data-screen-row] span", ".gutter .line-number"]) {
        const before = column.getScrollTop();
        const target = column.querySelector(selector);
        assert.ok(target, selector);
        assert.ok(wheelOver(target).defaultPrevented);
        assert.ok(column.getScrollTop() > before);
        assert.equal(columns[0].getScrollTop(), columns[1].getScrollTop());
      }
    }
    const header = pair().refs.sharedHeaders.firstElementChild;
    const before = columns[0].getScrollTop();
    header.addEventListener("wheel", (event) => event.preventDefault(), { once: true });
    assert.ok(wheelOver(header).defaultPrevented);
    assert.equal(columns[0].getScrollTop(), before);
    assert.equal(release.mock.callCount(), 4);
    assert.ok(wheelOver(header).defaultPrevented);
    assert.ok(columns[0].getScrollTop() > before);
    assert.equal(columns[0].getScrollTop(), columns[1].getScrollTop());
    assert.equal(release.mock.callCount(), 5);
  });

  it("paints both columns in each smooth wheel frame when gestures reverse and cross the divider", async (t) => {
    const unchanged = Array.from(
      { length: 300 },
      (_, index) => ` context ${index} ${"x".repeat(400)}`,
    );
    await mount(t, diff([hunk(["-old", "+new", ...unchanged])]));
    await layout("side-by-side");
    for (const side of ["old", "new"]) editor(side).setSoftWrapped(false);
    for (const side of ["old", "new"])
      editor(side).update({
        smoothScrolling: true,
        wheelScrollDuration: 120,
        wheelScrollMultiplier: 1.2,
      });
    await renderEditors();
    const oldComponent = editor("old").getElement().getComponent();
    const newComponent = editor("new").getElement().getComponent();
    for (const component of [oldComponent, newComponent]) {
      // The runner updates editors synchronously. Production schedules
      // them. Use the real scheduling mode so a follower frame delay is visible.
      component.element.setUpdatedSynchronously(false);
      component.scrollAnimator.raf = () => 0;
      component.scrollAnimator.caf = () => {};
    }
    const assertAlignedFrame = () => {
      assert.equal(oldComponent.getScrollTop(), newComponent.getScrollTop());
      assert.equal(oldComponent.getScrollLeft(), newComponent.getScrollLeft());
      assert.equal(oldComponent.renderedScrollTop, newComponent.renderedScrollTop);
      assert.equal(oldComponent.renderedScrollLeft, newComponent.renderedScrollLeft);
      assert.equal(
        oldComponent.refs.content.style.transform,
        newComponent.refs.content.style.transform,
      );
    };
    for (const [side, deltaX, deltaY] of [
      ["old", 40, 600],
      ["new", 40, 600],
      ["old", -30, -900],
      ["new", -30, -600],
      ["old", 80, 1600],
      ["new", -40, -700],
      ["old", 20, 1200],
      ["new", -40, -2000],
    ]) {
      const event = new WheelEvent("wheel", {
        deltaX,
        deltaY,
        bubbles: true,
        cancelable: true,
      });
      editor(side).getElement().getComponent().refs.scrollContainer.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(oldComponent.scrollAnimator.isAnimating(), false);
      assert.equal(newComponent.scrollAnimator.isAnimating(), true);
      for (let frame = 0; frame < 3; frame++) {
        newComponent.scrollAnimator.advance(1000 / 60);
        assertAlignedFrame();
      }
    }
    for (let frame = 0; newComponent.scrollAnimator.isAnimating() && frame < 1000; frame++) {
      newComponent.scrollAnimator.advance(1000 / 60);
      assertAlignedFrame();
    }
    assert.equal(newComponent.scrollAnimator.isAnimating(), false);
  });

  it("shares the wheel animation with Before when its removed lines are wider than After", async (t) => {
    const unchanged = Array.from({ length: 80 }, (_, index) => ` context ${index}`);
    await mount(t, diff([hunk([`-${"x".repeat(2000)}`, "+short line", ...unchanged])]));
    await layout("side-by-side");
    for (const side of ["old", "new"]) editor(side).setSoftWrapped(false);
    for (const side of ["old", "new"])
      editor(side).update({
        smoothScrolling: true,
        wheelScrollDuration: 120,
        wheelScrollMultiplier: 1.2,
      });
    await renderEditors();
    const oldComponent = editor("old").getElement().getComponent();
    const newComponent = editor("new").getElement().getComponent();
    for (const component of [oldComponent, newComponent]) {
      component.element.setUpdatedSynchronously(false);
      component.scrollAnimator.raf = () => 0;
      component.scrollAnimator.caf = () => {};
    }
    assert.ok(oldComponent.getMaxScrollLeft() > newComponent.getMaxScrollLeft());
    const event = new WheelEvent("wheel", {
      deltaX: oldComponent.getMaxScrollLeft() / 1.2,
      deltaY: 500,
      bubbles: true,
      cancelable: true,
    });
    newComponent.refs.scrollContainer.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(oldComponent.scrollAnimator.isAnimating(), true);
    assert.equal(newComponent.scrollAnimator.isAnimating(), false);
    for (let frame = 0; oldComponent.scrollAnimator.isAnimating() && frame < 1000; frame++) {
      oldComponent.scrollAnimator.advance(1000 / 60);
      assert.equal(oldComponent.renderedScrollTop, newComponent.renderedScrollTop);
    }
    assert.equal(oldComponent.scrollAnimator.isAnimating(), false);
    assert.equal(oldComponent.getScrollLeft(), oldComponent.getMaxScrollLeft());
    assert.equal(newComponent.getScrollLeft(), newComponent.getMaxScrollLeft());
  });

  it("refreshes the projected editors, preserves a logical line selection, and releases the old patch", async (t) => {
    const previous = await mount(t);
    await layout("side-by-side");
    const oldEditor = editor("old");
    const newEditor = editor("new");
    newEditor.setSelectedBufferRange(
      [
        [1, 0],
        [1, Infinity],
      ],
      { autoscroll: false },
    );
    await settleSelection();
    const next = build(diff([hunk([" before", "-old value", "+latest value", " after"])]));
    publication.emit("will-update");
    next.adoptBuffer(previous.getPatchBuffer());
    publication.emit("did-update", next);
    await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
    previous.dispose();
    await settleSelection();
    assert.equal(previous.isDisposed(), true);
    assert.equal(editor("old"), oldEditor);
    assert.equal(editor("new"), newEditor);
    assert.equal(newEditor.getText(), "before\nlatest value\nafter");
    for (const column of [oldEditor, newEditor]) {
      const { undoStack, redoStack } = column.getBuffer().getHistory();
      assert.equal(undoStack.length, 0, "read-only columns must release the old projection");
      assert.equal(redoStack.length, 0);
    }
    assert.deepEqual(Array.from(view.props.selectedRows), [2]);
    assert.equal(view.props.selectionMode, "line");
  });

  it("reports column changes to checkpoint observers without retaining later refreshes", async (t) => {
    let patch = await mount(t, diff([hunk([" before", "-old value", "+new value", " after"])]));
    await layout("side-by-side");
    const left = editor("old").getBuffer();
    const right = editor("new").getBuffer();
    const checkpoint = right.createCheckpoint();
    const refresh = async (n) => {
      const next = build(diff([hunk([" before", "-old value " + n, "+new value " + n, " after"])]));
      publication.emit("will-update");
      next.adoptBuffer(patch.getPatchBuffer());
      publication.emit("did-update", next);
      await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
      patch.dispose();
      patch = next;
      await settleSelection();
      assert.ok(
        left === editor("old").getBuffer() && right === editor("new").getBuffer(),
        "replaced a column",
      );
      assert.equal(right.getText(), "before\nnew value " + n + "\nafter");
    };
    await refresh(1);
    await refresh(2);
    const changes = right.getChangesSinceCheckpoint(checkpoint);
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].oldRange.serialize(), [
      [1, 9],
      [1, 9],
    ]);
    assert.deepEqual(changes[0].newRange.serialize(), [
      [1, 9],
      [1, 11],
    ]);
    assert.equal(changes[0].oldText, "");
    assert.equal(changes[0].newText, " 2");
    assert.deepEqual(left.getHistory().undoStack, []);
    right.clearUndoStack();
    await refresh(3);
    assert.deepEqual(right.getHistory().undoStack, []);
  });

  it("destroys both projected editor generations and their buffers when the view closes", async (t) => {
    const patch = await mount(t);
    await layout("side-by-side");
    const oldEditor = editor("old");
    const newEditor = editor("new");
    const oldBuffer = oldEditor.getBuffer();
    const newBuffer = newEditor.getBuffer();
    patch.dispose();
    assert.equal(patch.isDisposed(), false);
    await view.destroy();
    assert.equal(oldEditor.isDestroyed(), true);
    assert.equal(newEditor.isDestroyed(), true);
    assert.equal(oldBuffer.isDestroyed(), true);
    assert.equal(newBuffer.isDestroyed(), true);
    assert.equal(patch.isDisposed(), true);
    assert.equal(container.querySelectorAll("lumine-text-editor").length, 0);
  });
});
