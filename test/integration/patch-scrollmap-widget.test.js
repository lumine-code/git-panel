import { describe, beforeEach, afterEach, mock, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { CompositeDisposable, Disposable } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import PaneItemHost from "../../lib/items/pane-item-host.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { consumeScrollmapWidget } from "../../lib/scrollmap-widget.js";
import { flushViews } from "../helpers/etch.js";

function diff(filePath, starts = [1, 20]) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: starts.map((line) => ({
      oldStartLine: line,
      newStartLine: line,
      oldLineCount: 2,
      newLineCount: 2,
      heading: `Section ${line}`,
      lines: [" context", `-${"before ".repeat(45)}`, `+${"after ".repeat(45)}`],
    })),
  };
}

describe("patch scrollbar widget", () => {
  let view, container, stylesheet, subscriptions, host, widgets;
  const patches = [];

  beforeEach(() => {
    subscriptions = new CompositeDisposable();
    widgets = [];
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 700px; height: 300px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    subscriptions.dispose();
    host?.destroy();
    host = null;
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    container.remove();
    stylesheet.dispose();
  });

  class Widget {
    constructor() {
      this.element = document.createElement("div");
      this.element.className = "simplemap";
      this.element.style.cssText = "position: absolute; top: 0; right: 0; pointer-events: none;";
      this.items = [];
      this.setItems = mock.fn((items) => (this.items = items));
      this.update = mock.fn();
      this.destroy = mock.fn(() => this.element.remove());
      widgets.push(this);
    }
  }

  function build(files, options) {
    const patch = buildMultiFilePatch(files, options);
    patches.push(patch);
    return patch;
  }

  async function paint() {
    await flushViews(() => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const pending = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(pending);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  async function mount(patch, layout, parent = container, props = {}) {
    view = new MultiFilePatchView({
      multiFilePatch: patch,
      initialDiffView: layout,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      stagingStatus: "unstaged",
      selectedRows: new Set(),
      selectionMode: "hunk",
      selectedRowsChanged: () => {},
      toggleRows: () => {},
      discardRows: () => {},
      toggleFile: () => {},
      toggleModeChange: () => {},
      toggleSymlinkChange: () => {},
      openFile: () => {},
      surface: () => {},
      undoLastDiscard: () => {},
      diveIntoMirrorPatch: () => {},
      ...props,
    });
    parent.append(view.element);
    await paint();
    await paint();
  }

  function assertPercentages(widget) {
    const state = view.getScrollmapState();
    const component = state.editor.getElement().getComponent();
    assert.equal(widget.items.length, state.markers.length);
    for (const [index, marker] of state.markers.entries()) {
      assert.ok(
        isCloseTo(
          widget.items[index].prc,
          Math.max(0, Math.min(100, (marker.top / component.getScrollHeight()) * 100)),
          5,
        ),
      );
      assert.equal(widget.items[index].end, undefined);
      assert.equal(widget.items[index].height, undefined);
    }
    assert.equal(
      widget.element.style.width,
      `${lumine.scrollbars.getGeometry(state.editor.getElement()).verticalSize}px`,
    );
    const geometry = lumine.scrollbars.getGeometry(state.editor.getElement());
    assert.equal(
      widget.element.style.height,
      `${geometry.verticalTrackSize ?? geometry.viewportHeight}px`,
    );
  }

  function longLineScreenRows(editor) {
    // Inspect an already projected line. getScreenLineCount() materializes
    // the lazy tail and changes the scrollbar estimate after the map paints.
    return editor
      .screenRangeForBufferRange([
        [1, 0],
        [1, Infinity],
      ])
      .getRowCount();
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`skips outline and scrollmap rebuilds within the same ${layout} hunk`, async (t) => {
      subscriptions.add(consumeScrollmapWidget(Widget));
      const patch = build([diff("first.txt")]);
      await mount(patch, layout);
      subscriptions.add(view.observeNavigationHeaders(() => {}));
      const editor = view.getScrollmapEditor();
      editor.setCursorBufferPosition([0, 1], { autoscroll: false });
      await paint();
      const state = t.mock.method(view, "getScrollmapState");
      const summaries = t.mock.method(patch.getFilePatches()[0], "getHunkSummaries");
      editor.setCursorBufferPosition([0, 2], { autoscroll: false });
      await paint();
      assert.equal(summaries.mock.callCount(), 0);
      assert.equal(state.mock.callCount(), 0);
      editor.setCursorBufferPosition([editor.getLastBufferRow(), 1], { autoscroll: false });
      await paint();
      assert.ok(summaries.mock.callCount() > 0);
      assert.ok(state.mock.callCount() > 0);
    });

    it(`draws no markers for compact ${layout} views without headers`, async () => {
      subscriptions.add(consumeScrollmapWidget(Widget));
      await mount(build([diff("first.txt")]), layout, container, { compact: true });
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-header"), null);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView-title"), null);
      assert.deepEqual(view.getScrollmapState().markers, []);
      assert.deepEqual(widgets[0].items, []);
    });

    it(`attaches a late widget to the native scrollbar and uses wrapped/header pixels in ${layout}`, async () => {
      const patch = build([diff("first.txt"), diff("second.txt")]);
      await mount(patch, layout);
      assert.equal(widgets.length, 0);
      subscriptions.add(consumeScrollmapWidget(Widget));
      await paint();
      const widget = widgets[0];
      const state = view.getScrollmapState();
      assert.equal(widget.update.mock.callCount(), 0);
      assert.equal(
        widget.element.parentElement,
        lumine.scrollbars.getVerticalTrack(state.editor.getElement()),
      );
      assert.equal(widget.items.filter((item) => item.cls.includes("marker-git-file")).length, 2);
      assert.equal(widget.items.filter((item) => item.cls.includes("marker-git-hunk")).length, 4);
      assert.equal(
        widget.items.every((item) => item.position === undefined),
        true,
      );
      assert.ok(longLineScreenRows(state.editor) > 1);
      assertPercentages(widget);
      const secondFile = widget.items.filter((item) => item.cls.includes("marker-git-file"))[1];
      assert.ok(secondFile.prc > 0);

      await flushViews(() =>
        view.navigateToNavigationHeader(view.getNavigationHeaders()[1].children[1], {
          focus: false,
        }),
      );
      await paint();
      const current = widget.items.filter((item) => item.cls.includes(" current"));
      assert.equal(current.filter((item) => item.cls.includes("marker-git-file")).length, 1);
      assert.equal(current.filter((item) => item.cls.includes("marker-git-hunk")).length, 1);
      const count = widget.setItems.mock.callCount();
      view.navigationEmitter.emit("did-change-scrollmap-state");
      view.navigationEmitter.emit("did-change-scrollmap-state");
      await paint();
      assert.equal(widget.setItems.mock.callCount(), count);
    });

    it(`maps collapsed file blocks without creating fake markers for hidden hunks in ${layout}`, async () => {
      subscriptions.add(consumeScrollmapWidget(Widget));
      const patch = build([diff("first.txt"), diff("second.txt")], { largeDiffThreshold: 1 });
      await mount(patch, layout);
      const widget = widgets[0];
      assert.equal(widget.items.length, 2);
      assert.ok(widget.items[0].cls.includes("marker-git-file"));
      assert.ok(widget.items[1].prc > widget.items[0].prc);
      assert.equal(patch.getBuffer().isEmpty(), true);
      await flushViews(() =>
        view.navigateToNavigationHeader(view.getNavigationHeaders()[1].children[0], {
          focus: false,
        }),
      );
      await paint();
      assert.equal(widget.items.filter((item) => item.cls.includes("marker-git-hunk")).length, 2);
      assert.equal(patch.getFilePatches()[0].getRenderStatus().isVisible(), false);
      assertPercentages(widget);
    });

    it(`repaints wrapped geometry without buffer edits or an element resize in ${layout}`, async (t) => {
      subscriptions.add(consumeScrollmapWidget(Widget));
      await mount(build([diff("first.txt"), diff("second.txt")]), layout);
      const { editor } = view.getScrollmapState();
      const element = editor.getElement();
      const component = element.getComponent();
      const text = editor.getText();
      const width = element.getBoundingClientRect().width;
      const wrappedRows = longLineScreenRows(editor);
      const updates = widgets[0].setItems.mock.callCount();
      // Settling character measurements changes wrapping at the same pixel
      // width, so ResizeObserver and buffer change events cannot detect it.
      t.mock.method(component, "getScrollContainerClientWidthInBaseCharacters", () => 20);
      await paint();
      assert.equal(editor.getText(), text);
      assert.equal(element.getBoundingClientRect().width, width);
      assert.ok(longLineScreenRows(editor) > wrappedRows);
      assert.ok(widgets[0].setItems.mock.callCount() > updates);
      assertPercentages(widgets[0]);
    });
  }

  it("moves to the right rail on layout replacement and keeps old-side selection current", async () => {
    subscriptions.add(consumeScrollmapWidget(Widget));
    const patch = build([diff("first.txt")]);
    await mount(patch, "unified");
    const previous = widgets[0];
    const previousEditor = view.getScrollmapState().editor;
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await paint();
    const pair = view.refSideBySide.get();
    const widget = widgets.at(-1);
    assert.equal(previous.destroy.mock.callCount(), 1);
    assert.equal(previousEditor.isDestroyed(), true);
    assert.equal(
      widget.element.parentElement,
      lumine.scrollbars.getVerticalTrack(pair.editors.new.get().getElement()),
    );
    assert.equal(view.element.querySelectorAll(".git-panel-patch-scrollmap").length, 1);
    pair.editors.old.get().getElement().focus();
    assert.equal(pair.activeSide, "old");
    pair.setCanonicalSelectionRanges([patch.getFilePatches()[0].getHunks()[1].getRange()]);
    await paint();
    assert.equal(
      widget.items.filter((item) => item.cls.includes("marker-git-hunk current")).length,
      1,
    );
    assert.equal(
      widget.element.parentElement,
      lumine.scrollbars.getVerticalTrack(pair.editors.new.get().getElement()),
    );
    assertPercentages(widget);
  });

  it("replaces markers with the current patch while retaining the same pane view", async () => {
    subscriptions.add(consumeScrollmapWidget(Widget));
    await mount(build([diff("old.txt")]), "unified");
    const oldItems = widgets[0].items;
    const next = build([diff("new.txt", [100])]);
    await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
    await paint();
    const widget = widgets.at(-1);
    assert.notEqual(widget.items, oldItems);
    assert.equal(widget.items.length, 2);
    assert.equal(view.getNavigationHeaders()[0].text, "new.txt");
    assert.equal(view.element.querySelectorAll(".git-panel-patch-scrollmap").length, 1);
    assertPercentages(widget);
  });

  it("moves the thumb without rebuilding file and hunk markers", async (t) => {
    subscriptions.add(consumeScrollmapWidget(Widget));
    await mount(build([diff("first.txt"), diff("second.txt")]), "unified");
    await paint();
    const editor = view.getScrollmapEditor();
    const state = t.mock.method(view, "getScrollmapState");
    const count = widgets[0].setItems.mock.callCount();
    editor.getElement().setScrollTop(100);
    await paint();
    assert.equal(state.mock.callCount(), 0);
    assert.equal(widgets[0].setItems.mock.callCount(), count);
  });

  it("waits for patch-host hydration and removes widgets on service withdrawal", async (t) => {
    host = PaneItemHost.create("git-patch");
    container.append(host.getElement());
    const lease = consumeScrollmapWidget(Widget);
    subscriptions.add(lease);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(widgets.length, 0);
    await mount(build([diff("first.txt")]), "unified", host.getElement());
    host.hydrate(view);
    const widget = widgets[0];
    assert.equal(widget.element.isConnected, true);
    const state = t.mock.method(view, "getScrollmapState");
    lease.dispose();
    assert.equal(widget.destroy.mock.callCount(), 1);
    assert.equal(widget.element.isConnected, false);
    view.navigationEmitter.emit("did-change-scrollmap-state");
    await paint();
    assert.equal(state.mock.callCount(), 0);
    subscriptions.add(consumeScrollmapWidget(Widget));
    await paint();
    assert.equal(widgets.length, 2);
    assert.equal(view.element.querySelectorAll(".git-panel-patch-scrollmap").length, 1);
    host.destroy();
    await paint();
    assert.equal(widgets[1].destroy.mock.callCount(), 1);
  });

  it("cancels a queued repaint when its provider edge disappears before first paint", async () => {
    await mount(build([diff("first.txt")]), "unified");
    const lease = consumeScrollmapWidget(Widget);
    lease.dispose();
    await paint();
    assert.equal(widgets.length, 0);
  });

  it("paints real Simplemap markers with the marker and scrollmap services active", async (t) => {
    const markerWasActive = lumine.packages.isPackageActive("marker");
    const scrollmapWasActive = lumine.packages.isPackageActive("scrollmap");
    let lease;
    try {
      await lumine.packages.activatePackage("marker");
      const scrollmap = (await lumine.packages.activatePackage("scrollmap")).mainModule;
      const Simplemap = scrollmap.provideScrollmapWidget();
      let widget;
      class CapturedSimplemap extends Simplemap {
        constructor() {
          super();
          widget = this;
        }
      }
      lease = consumeScrollmapWidget(CapturedSimplemap);
      subscriptions.add(lease);
      await mount(build([diff("first.txt")]), "side-by-side");
      const maps = view.element.querySelectorAll(".git-panel-patch-scrollmap");
      assert.equal(maps.length, 1);
      const canvas = maps[0].querySelector("canvas");
      assert.notEqual(canvas, null);
      assert.ok(canvas.width > 0);
      assert.ok(canvas.height > 0);
      const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      assert.equal(
        pixels.some((value, index) => index % 4 === 3 && value > 0),
        true,
      );
      for (let row = 0; row < canvas.height; row++) {
        assert.equal(pixels[row * canvas.width * 4 + 3], 0);
        assert.equal(pixels[(row * canvas.width + canvas.width - 1) * 4 + 3], 0);
      }
      const centerColor = (item) => {
        const row = Math.min(canvas.height - 1, Math.floor((item.prc / 100) * canvas.height) + 1);
        const offset = (row * canvas.width + Math.floor(canvas.width / 2)) * 4;
        const color = Array.from(pixels.slice(offset, offset + 4));
        assert.ok(color[3] > 0);
        return color.slice(0, 3);
      };
      const fileItem = widget.items.find((item) => item.cls.includes("marker-git-file"));
      const hunkItem = widget.items.find((item) => item.cls.includes("marker-git-hunk"));
      assert.notDeepEqual(centerColor(fileItem), centerColor(hunkItem));
      assert.equal(
        widget.items.every((item) => item.end === undefined && item.height === undefined),
        true,
      );
      const columnsFor = (item) => {
        const row = Math.min(canvas.height - 1, Math.floor((item.prc / 100) * canvas.height) + 1);
        return Array.from({ length: canvas.width }, (_, column) => column).filter(
          (column) => pixels[(row * canvas.width + column) * 4 + 3] > 0,
        );
      };
      const fileColumns = columnsFor(fileItem);
      const hunkColumns = columnsFor(hunkItem);
      assert.deepEqual(fileColumns, hunkColumns);
      assert.ok(fileColumns.length > 0);
      assert.ok(fileColumns.length < canvas.width);
      assert.ok(Math.abs((fileColumns[0] + fileColumns.at(-1) + 1) / 2 - canvas.width / 2) <= 1);
      const paintedRuns = [];
      for (let row = 0; row < canvas.height; row++) {
        const alpha = pixels[(row * canvas.width + Math.floor(canvas.width / 2)) * 4 + 3];
        if (!alpha) continue;
        const previous = paintedRuns.at(-1);
        if (previous && previous.end === row - 1) previous.end = row;
        else paintedRuns.push({ start: row, end: row });
      }
      assert.equal(paintedRuns.length, widget.items.length);
      for (const run of paintedRuns) {
        assert.ok(run.end - run.start + 1 <= Math.ceil(3 * window.devicePixelRatio) + 1);
      }
      const fileProbe = maps[0].querySelector(".marker-git-file.scrollmap-style-probe");
      const hunkProbe = maps[0].querySelector(".marker-git-hunk.scrollmap-style-probe");
      const fileColor = getComputedStyle(fileProbe).backgroundColor;
      const hunkColor = getComputedStyle(hunkProbe).backgroundColor;
      assert.notEqual(fileColor, hunkColor);
      assert.equal(getComputedStyle(fileProbe).width, getComputedStyle(hunkProbe).width);
      assert.equal(getComputedStyle(fileProbe).height, "3px");
      assert.equal(getComputedStyle(hunkProbe).height, "2px");
      assert.equal(getComputedStyle(fileProbe).opacity, "0.7");
      assert.equal(getComputedStyle(hunkProbe).opacity, "0.7");
      const assertDefaultCenter = () => {
        const baseProbe = widget.canvas.styles.probeFor("marker");
        assert.equal(baseProbe.className, "marker scrollmap-style-probe");
        baseProbe.style.backgroundColor = "rgb(255, 255, 255)";
        const baseWidth = getComputedStyle(baseProbe).width;
        const file = maps[0].querySelector(".marker-git-file.scrollmap-style-probe");
        const hunk = maps[0].querySelector(".marker-git-hunk.scrollmap-style-probe");
        assert.equal(getComputedStyle(file).width, baseWidth);
        assert.equal(getComputedStyle(hunk).width, baseWidth);
        const items = widget.items;
        const baseItem = { prc: 95 };
        widget.setItems([...items, baseItem]);
        lumine.views.performDocumentUpdate();
        const drawn = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        const columns = (item) => {
          const row = Math.min(canvas.height - 1, Math.ceil((item.prc / 100) * canvas.height));
          return Array.from({ length: canvas.width }, (_, column) => column).filter(
            (column) => drawn[(row * canvas.width + column) * 4 + 3] > 0,
          );
        };
        const baseColumns = columns(baseItem);
        assert.ok(baseColumns.length > 0);
        assert.deepEqual(
          columns(items.find((item) => item.cls.includes("marker-git-file"))),
          baseColumns,
        );
        assert.deepEqual(
          columns(items.find((item) => item.cls.includes("marker-git-hunk"))),
          baseColumns,
        );
        widget.setItems(items);
        return baseWidth;
      };
      const baseWidth = assertDefaultCenter();
      await flushViews(() =>
        view.navigateToNavigationHeader(view.getNavigationHeaders()[0].children[0], {
          focus: false,
        }),
      );
      await paint();
      const currentFileProbe = maps[0].querySelector(
        ".marker-git-file.current.scrollmap-style-probe",
      );
      const currentHunkProbe = maps[0].querySelector(
        ".marker-git-hunk.current.scrollmap-style-probe",
      );
      assert.equal(getComputedStyle(currentFileProbe).backgroundColor, fileColor);
      assert.equal(getComputedStyle(currentHunkProbe).backgroundColor, hunkColor);
      assert.equal(
        getComputedStyle(currentFileProbe).width,
        getComputedStyle(currentHunkProbe).width,
      );
      assert.equal(getComputedStyle(currentFileProbe).width, baseWidth);
      assert.equal(getComputedStyle(currentFileProbe).height, "3px");
      assert.equal(getComputedStyle(currentHunkProbe).height, "2px");
      assert.equal(getComputedStyle(currentFileProbe).opacity, "1");
      assert.equal(getComputedStyle(currentHunkProbe).opacity, "1");
      const readGeometry = lumine.scrollbars.getGeometry.bind(lumine.scrollbars);
      t.mock.method(lumine.scrollbars, "getGeometry", (element) => ({
        ...readGeometry(element),
        verticalSize: 3,
      }));
      widget.update();
      await paint();
      assert.equal(widget.element.style.width, "3px");
      assertDefaultCenter();
    } finally {
      lease?.dispose();
      if (!scrollmapWasActive) await lumine.packages.deactivatePackage("scrollmap");
      if (!markerWasActive) await lumine.packages.deactivatePackage("marker");
    }
  });
});
