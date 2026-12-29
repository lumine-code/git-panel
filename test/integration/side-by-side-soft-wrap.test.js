import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { Disposable, Emitter } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function hunk(lines, start = 1) {
  return {
    oldStartLine: start,
    newStartLine: start,
    oldLineCount: lines.filter((line) => line[0] !== "+").length,
    newLineCount: lines.filter((line) => line[0] !== "-").length,
    heading: "",
    lines,
  };
}

const longOld = "old words ".repeat(45);
const longNew = "new words ".repeat(15);

describe("side-by-side soft wrapping", () => {
  let view;
  let container;
  let stylesheet;
  let publication;
  let patch;

  function pair() {
    return view.refSideBySide.get();
  }

  function editor(side) {
    return pair().editors[side].get();
  }

  async function render() {
    for (let pass = 0; pass < 3; pass++) {
      await flushViews(async () => {});
      const elements = [editor("old").getElement(), editor("new").getElement()];
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
    }
  }

  async function mount(
    t,
    hunks = [
      hunk([`-${longOld}`, `+${longNew}`, " after"]),
      hunk(["-gone", `+${longOld}`, "+extra"], 30),
    ],
  ) {
    patch = buildMultiFilePatch(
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
      selectedRowsChanged: (rows, mode, multiple) => {
        queueMicrotask(() => {
          if (!view.destroyed)
            void view.update({
              ...view.props,
              selectedRows: rows,
              selectionMode: mode,
              hasMultipleFileSelections: multiple,
            });
        });
      },
      toggleRows: t.mock.fn(),
      discardRows: () => {},
      toggleFile: () => {},
      toggleModeChange: () => {},
      toggleSymlinkChange: () => {},
      openFile: () => {},
      surface: () => {},
      undoLastDiscard: () => {},
      diveIntoMirrorPatch: () => {},
      onWillUpdatePatch: (callback) => publication.on("will-update", callback),
      onDidUpdatePatch: (callback) => publication.on("did-update", callback),
    });
    container.appendChild(view.element);
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await render();
  }

  function assertAlignedRows() {
    for (let row = 0; row < pair().projection.rows.length; row++)
      assert.ok(
        isCloseTo(
          editor("old").getElement().pixelPositionForBufferPosition([row, 0]).top,
          editor("new").getElement().pixelPositionForBufferPosition([row, 0]).top,
          0,
        ),
      );
    assert.ok(
      isCloseTo(
        editor("old").getElement().getScrollHeight(),
        editor("new").getElement().getScrollHeight(),
        0,
      ),
    );
    for (const record of pair().sharedHeaders) {
      if (record.spacers.old.isConnected && record.spacers.new.isConnected)
        assert.ok(
          isCloseTo(
            record.spacers.old.getBoundingClientRect().top,
            record.spacers.new.getBoundingClientRect().top,
            0,
          ),
        );
    }
  }

  beforeEach(() => {
    publication = new Emitter();
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 700px; height: 500px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    patch?.dispose();
    publication.dispose();
    container.remove();
    stylesheet.dispose();
  });

  it("skips per-row measurements when neither column has wrapped or folded lines", async (t) => {
    await mount(t, [hunk(["-before", "+after", ...Array(200).fill(" context")])]);
    const components = ["old", "new"].map((side) => editor(side).getElement().getComponent());
    const lookups = ["old", "new"].map((side) =>
      t.mock.method(editor(side), "screenRowForBufferRow"),
    );
    const padding = pair().wrapAlignment.measurePadding(components);
    for (const column of padding) assert.equal(column.size, 0);
    for (const lookup of lookups) assert.equal(lookup.mock.callCount(), 0);
  });

  it("wraps both native columns by default and aligns shorter rows, missing rows, and headers", async (t) => {
    await mount(t);
    for (const side of ["old", "new"]) {
      assert.equal(editor(side).isSoftWrapped(), true);
      assert.ok(editor(side).getScreenLineCount() > editor(side).getLineCount());
    }
    assert.ok(pair().wrapAlignment.padding[0].size > 0);
    assert.ok(pair().wrapAlignment.padding[1].size > 0);
    assertAlignedRows();
  });

  it("keeps toggles from either editor in sync and preserves them through selection rerenders", async (t) => {
    await mount(t);
    lumine.commands.dispatch(editor("old").getElement(), "editor:toggle-soft-wrap");
    await render();
    assert.equal(editor("old").isSoftWrapped(), false);
    assert.equal(editor("new").isSoftWrapped(), false);
    assert.equal(
      pair().wrapAlignment.padding.every((padding) => padding.size === 0),
      true,
    );
    await flushViews(() => view.update({ ...view.props, selectedRows: new Set([0]) }));
    await render();
    assert.equal(editor("old").isSoftWrapped(), false);
    assert.equal(editor("new").isSoftWrapped(), false);
    lumine.commands.dispatch(editor("new").getElement(), "editor:toggle-soft-wrap");
    await render();
    assert.equal(editor("old").isSoftWrapped(), true);
    assert.equal(editor("new").isSoftWrapped(), true);
    assertAlignedRows();
  });

  it("retains measured native gutters through selection and passive prop updates", async (t) => {
    await mount(t);
    const gutters = ["old", "new"].map((side) =>
      editor(side).gutterWithName(`${side}-line-numbers`),
    );
    await flushViews(() => view.update({ ...view.props, selectedRows: new Set([1]) }));
    await render();
    await flushViews(() => view.update({ ...view.props }));
    await render();
    for (const [index, side] of ["old", "new"].entries())
      assert.equal(editor(side).gutterWithName(`${side}-line-numbers`), gutters[index]);
    assertAlignedRows();
  });

  for (const [side, prefix, index] of [
    ["old", "+", 0],
    ["new", "-", 1],
  ]) {
    it(`fills the missing ${side} cell through all wrapped continuation rows`, async (t) => {
      await mount(t, [hunk([`${prefix}${longOld}`, `${prefix}short`, " context"])]);
      const element = editor(side).getElement();
      const block = pair().wrapAlignment.padding[index].get(0);
      const first = element.querySelector('.line[data-screen-row="0"]');
      const next = element.querySelector('.line[data-screen-row="1"]');
      assert.ok(block.height > editor(side).getLineHeightInPixels());
      assert.equal(
        block.element.classList.contains("git-panel-SideBySidePatchView-placeholder"),
        true,
      );
      assert.equal(
        getComputedStyle(block.element).backgroundColor,
        getComputedStyle(first).backgroundColor,
      );
      assert.notEqual(getComputedStyle(block.element).backgroundColor, "rgba(0, 0, 0, 0)");
      assert.ok(
        isCloseTo(
          block.element.getBoundingClientRect().top,
          first.getBoundingClientRect().bottom,
          0,
        ),
      );
      assert.ok(
        isCloseTo(
          block.element.getBoundingClientRect().bottom,
          next.getBoundingClientRect().top,
          0,
        ),
      );
      const fill = block.gutterFill;
      const gutters = element.getComponent().refs.gutterContainer.element.getBoundingClientRect();
      assert.equal(fill.isConnected, true);
      assert.ok(
        isCloseTo(fill.getBoundingClientRect().top, block.element.getBoundingClientRect().top, 0),
      );
      assert.ok(
        isCloseTo(
          fill.getBoundingClientRect().bottom,
          block.element.getBoundingClientRect().bottom,
          0,
        ),
      );
      assert.ok(isCloseTo(fill.getBoundingClientRect().left, gutters.left, 0));
      assert.ok(isCloseTo(fill.getBoundingClientRect().right, gutters.right, 0));
      assert.equal(
        getComputedStyle(fill).backgroundColor,
        getComputedStyle(block.element).backgroundColor,
      );
      assertAlignedRows();
    });
  }

  it("extends the changed row background through padding on the shorter wrapped side", async (t) => {
    await mount(t);
    for (const side of ["old", "new"])
      editor(side).setCursorBufferPosition([0, 0], { autoscroll: false });
    await render();
    for (const [side, index, row, type] of [
      ["new", 1, 0, "added"],
      ["old", 0, 2, "deleted"],
    ]) {
      const element = editor(side).getElement();
      element.setScrollTop(element.pixelPositionForBufferPosition([row, 0]).top - 100);
      await render();
      const block = pair().wrapAlignment.padding[index].get(row);
      const screenRow = editor(side).screenRowForBufferRow(row);
      const line = element.querySelector(`.line[data-screen-row="${screenRow}"]`);
      assert.equal(block.element.isConnected, true);
      assert.equal(block.gutterFill.isConnected, true);
      assert.equal(
        getComputedStyle(block.gutterFill).backgroundColor,
        getComputedStyle(block.element).backgroundColor,
      );
      assert.equal(block.element.classList.contains(`git-panel-FilePatchView-line--${type}`), true);
      assert.equal(
        getComputedStyle(block.element).backgroundColor,
        getComputedStyle(line).backgroundColor,
      );
      assert.notEqual(getComputedStyle(block.element).backgroundColor, "rgba(0, 0, 0, 0)");
      assertAlignedRows();
    }
  });

  it("restores gutter padding colors after native selection tint is cleared", async (t) => {
    await mount(t);
    const current = editor("new");
    const block = pair().wrapAlignment.padding[1].get(0);
    current.setSelectedBufferRange(
      [
        [0, 0],
        [current.getLastBufferRow(), Infinity],
      ],
      { autoscroll: false },
    );
    await render();
    assert.equal(block.element.hasAttribute("data-block-decoration-selected"), true);
    assert.equal(
      getComputedStyle(block.gutterFill).backgroundColor,
      getComputedStyle(block.element).backgroundColor,
    );
    current.setCursorBufferPosition([0, 0], { autoscroll: false });
    await render();
    assert.equal(block.element.hasAttribute("data-block-decoration-selected"), false);
    assert.equal(
      getComputedStyle(block.gutterFill).backgroundColor,
      getComputedStyle(block.element).backgroundColor,
    );
  });

  it("mirrors only mounted padding when selecting rows and restores the tint on reveal", async (t) => {
    await mount(t, [hunk(Array.from({ length: 60 }, () => [`-${longOld}`, "+short"]).flat())]);
    const current = editor("new");
    const alignment = pair().wrapAlignment;
    const distant = alignment.padding[1].get(48);
    assert.ok(distant && !distant.element.isConnected);
    const tint = t.mock.method(alignment, "syncGutterSelection");
    current.setSelectedBufferRange(
      [
        [0, 0],
        [52, Infinity],
      ],
      { autoscroll: false },
    );
    await render();
    assert.ok(!tint.mock.calls.some(({ arguments: [block] }) => block === distant));
    const element = current.getElement();
    element.setScrollTop(element.pixelPositionForBufferPosition([48, 0]).top);
    await render();
    assert.ok(distant.element.isConnected && distant.gutterFill.isConnected);
    assert.equal(distant.element.hasAttribute("data-block-decoration-selected"), true);
    assert.equal(distant.gutterFill.hasAttribute("data-block-decoration-selected"), true);
    current.setCursorBufferPosition([48, 0], { autoscroll: false });
    await render();
    assert.equal(distant.gutterFill.hasAttribute("data-block-decoration-selected"), false);
  });

  it("aligns both columns on the first paint after shrinking and growing", async (t) => {
    await mount(t, [hunk([`-${"word ".repeat(29)}`, "+short", " after"])]);
    for (const side of ["old", "new"]) editor(side).getElement().setUpdatedSynchronously(false);
    const top = (side) => {
      const model = editor(side);
      return model
        .getElement()
        .getComponent()
        .lineComponentForRow(model.screenRowForBufferRow(1))
        .element.getBoundingClientRect().top;
    };
    for (const width of [1100, 700]) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const column = editor("old").getSoftWrapColumn();
      const positions = await new Promise((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve([top("old"), top("new")]);
        });
        observer.observe(container);
        container.style.width = width + "px";
      });
      assert.notEqual(editor("old").getSoftWrapColumn(), column);
      assert.ok(isCloseTo(positions[0], positions[1], 0));
    }
  });

  it("reconciles wrapped row padding after a width change while retaining existing blocks", async (t) => {
    await mount(t);
    const block = pair().wrapAlignment.padding[1].get(0);
    const previousHeight = block.height;
    container.style.width = "480px";
    await render();
    assert.equal(pair().wrapAlignment.padding[1].get(0), block);
    assert.ok(block.height > previousHeight);
    assertAlignedRows();
  });

  it("updates virtualized row padding after resize before that row enters the viewport", async (t) => {
    const unchanged = Array.from({ length: 80 }, (_, index) => ` context ${index}`);
    await mount(t, [hunk([...unchanged, `-${longOld}`, `+${longNew}`, " after"])]);
    for (const side of ["old", "new"]) editor(side).getElement().setScrollTop(0);
    await render();
    const block = pair().wrapAlignment.padding[1].get(80);
    const previousHeight = block.height;
    assert.equal(block.element.isConnected, false);
    for (const side of ["old", "new"]) editor(side).getElement().setUpdatedSynchronously(false);
    container.style.width = "480px";
    await render();
    assert.equal(pair().wrapAlignment.padding[1].get(80), block);
    assert.ok(block.height > previousHeight);
    assertAlignedRows();
    editor("new").getElement().scrollToBottom();
    await render();
    assert.equal(block.element.isConnected, true);
    assert.equal(
      editor("old").getElement().getScrollTop(),
      editor("new").getElement().getScrollTop(),
    );
    assertAlignedRows();
  });

  it("updates row padding when line height changes without resizing the viewport", async (t) => {
    await mount(t);
    const block = pair().wrapAlignment.padding[1].get(0);
    const previousHeight = block.height;
    for (const side of ["old", "new"]) {
      const element = editor(side).getElement();
      element.style.lineHeight = "36px";
      element.getComponent().didUpdateStyles();
    }
    await render();
    assert.ok(block.height > previousHeight);
    assertAlignedRows();
  });

  it("settles repeated resizes and wrap toggles without ResizeObserver feedback", async (t) => {
    const errors = [];
    const didError = (event) => {
      if (event.message.includes("ResizeObserver")) errors.push(event.message);
    };
    window.addEventListener("error", didError);
    try {
      await mount(t);
      for (const side of ["old", "new"]) editor(side).getElement().setUpdatedSynchronously(false);
      for (const width of [480, 850, 620, 1000, 500, 900]) {
        // Native update promises may resolve inside observer delivery. Start
        // each simulated user resize in a fresh frame, outside that callback.
        await new Promise((resolve) => requestAnimationFrame(resolve));
        container.style.width = `${width}px`;
        await render();
        assertAlignedRows();
        editor("old").toggleSoftWrapped();
        await render();
        assertAlignedRows();
      }
      assert.deepEqual(errors, []);
    } finally {
      window.removeEventListener("error", didError);
    }
  });

  it("stages the selected canonical changed line after choosing a wrapped continuation", async (t) => {
    await mount(t);
    const newEditor = editor("new");
    const continuation = newEditor.screenPositionForBufferPosition([0, 80]);
    assert.ok(continuation.row > newEditor.screenRowForBufferRow(0));
    newEditor.setSelectedScreenRange(
      [
        [continuation.row, 0],
        [continuation.row, Infinity],
      ],
      { autoscroll: false },
    );
    await render();
    assert.deepEqual(Array.from(view.props.selectedRows), [1]);
    lumine.commands.dispatch(newEditor.getElement(), "core:confirm");
    globalThis.assertCalledWith(view.props.toggleRows);
  });

  it("keeps aligned rendered rows in every rapid smooth wheel frame with wrapped gaps", async (t) => {
    const unchanged = Array.from({ length: 80 }, (_, index) => ` context ${index}`);
    await mount(t, [
      hunk([`-${longOld}`, `+${longNew}`, ...unchanged, "-deleted", `+${longOld}`, "+extra"]),
    ]);
    const components = [
      editor("old").getElement().getComponent(),
      editor("new").getElement().getComponent(),
    ];
    for (const component of components) {
      component.element.getModel().update({ smoothScrolling: true, wheelScrollDuration: 120 });
      component.element.setUpdatedSynchronously(false);
      component.scrollAnimator.raf = () => 0;
      component.scrollAnimator.caf = () => {};
    }
    await render();
    for (const deltaY of [700, -300, 800, -1000]) {
      components[0].element.dispatchEvent(
        new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
      );
      for (let frame = 0; frame < 3; frame++) {
        components[1].scrollAnimator.advance(1000 / 60);
        assert.equal(components[0].renderedScrollTop, components[1].renderedScrollTop);
      }
    }
  });

  it("releases wrap padding when the side-by-side view closes", async (t) => {
    await mount(t);
    const alignment = pair().wrapAlignment;
    const markers = alignment.padding.flatMap((padding) =>
      Array.from(padding.values(), (block) => block.marker),
    );
    assert.ok(markers.length > 0);
    await view.destroy();
    assert.equal(alignment.disposed, true);
    assert.equal(
      markers.every((marker) => marker.isDestroyed()),
      true,
    );
    assert.equal(
      container.querySelectorAll(".git-panel-SideBySidePatchView-wrapPadding").length,
      0,
    );
  });
});
