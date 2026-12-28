import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import { Disposable } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import ImagePatchView from "../../lib/views/image-patch-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { addPatchScrollmap, consumeScrollmapWidget } from "../../lib/scrollmap-widget.js";
import { flushViews } from "../helpers/etch.js";

describe("Patch measurement across presentation windows", () => {
  let extra, view, patch, stylesheet;
  const leases = [];

  beforeEach(async () => {
    const root = lumine.workspace.getElement();
    root.style.cssText = "width: 900px; height: 500px";
    globalThis.attachToDOM(root);
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });

  afterEach(async () => {
    while (leases.length) leases.pop().dispose();
    await view?.destroy();
    view = null;
    patch?.dispose();
    patch = null;
    await lumine.workspace.discardEditorWindows();
    stylesheet.dispose();
  });

  async function mount(layout) {
    patch = buildMultiFilePatch(
      [
        {
          oldPath: "example.txt",
          newPath: "example.txt",
          oldMode: "100644",
          newMode: "100644",
          status: "modified",
          hunks: [
            {
              oldStartLine: 1,
              newStartLine: 1,
              oldLineCount: 2,
              newLineCount: 2,
              heading: "",
              lines: [" context", `-${"long words ".repeat(30)}`, "+short"],
            },
          ],
        },
      ],
      { largeDiffThreshold: Infinity },
    );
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
      selectedRowsChanged() {},
      toggleRows() {},
      discardRows() {},
      toggleFile() {},
      openFile() {},
      surface() {},
      undoLastDiscard() {},
      diveIntoMirrorPatch() {},
    });
    const item = { element: view.element, getTitle: () => "Patch measurement" };
    await lumine.workspace.open(item);
    await flushViews(() => {});
    return item;
  }

  it("rebinds full-width controls to the destination document", async (t) => {
    const item = await mount("unified");
    const observer = view.fullWidthHeaders.resizeObserver;
    const disconnect = t.mock.method(observer, "disconnect");
    await lumine.workspace.movePaneItem(item, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.ok(disconnect.mock.callCount() > 0);
    assert.equal(
      view.fullWidthHeaders.resizeObserver instanceof extra.getDOMWindow().ResizeObserver,
      true,
    );
  });

  it("rebinds side-by-side wrapping and shared headers to the destination document", async (t) => {
    const item = await mount("side-by-side");
    const pair = view.refSideBySide.get();
    const observers = [
      pair.wrapAlignment.resizeObserver,
      pair.wrapAlignment.selectionObserver,
      pair.headerResizeObserver,
      pair.headerPaintObserver,
    ];
    const disconnects = observers.map((observer) => t.mock.method(observer, "disconnect"));
    await lumine.workspace.movePaneItem(item, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    for (const disconnect of disconnects) assert.ok(disconnect.mock.callCount() > 0);
    assert.equal(
      pair.wrapAlignment.resizeObserver instanceof extra.getDOMWindow().ResizeObserver,
      true,
    );
    assert.equal(pair.headerResizeObserver instanceof extra.getDOMWindow().ResizeObserver, true);
  });

  it("keeps the scrollbar widget on the core track after transfer", async () => {
    const editor = await lumine.workspace.open();
    const widgets = [];
    class Widget {
      constructor() {
        this.element = document.createElement("div");
        widgets.push(this);
      }
      setItems() {}
      update() {}
      destroy() {
        this.element.remove();
      }
    }
    leases.push(consumeScrollmapWidget(Widget));
    leases.push(
      addPatchScrollmap({
        getScrollmapEditor: () => editor,
        getScrollmapState: () => ({ editor, markers: [] }),
        observeScrollmapState(callback) {
          callback();
          return new Disposable();
        },
      }),
    );
    await globalThis.waitForFrames(() => widgets.length === 1);
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.equal(
      widgets[0].element.parentNode,
      lumine.scrollbars.getVerticalTrack(editor.getElement()),
    );
  });

  it("fits the image to the destination document after transfer", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 600;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const png = Buffer.from(await blob.arrayBuffer());
    patch = buildMultiFilePatch([
      {
        oldPath: "image.png",
        newPath: "image.png",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        binary: true,
        hunks: [],
      },
    ]);
    view = new ImagePatchView({
      filePatch: patch.getFilePatches()[0],
      document: { kind: "file", stagingStatus: "unstaged" },
      repository: { readFileAtEndpoint: async () => png },
    });
    const item = { element: view.element, getTitle: () => "Image patch" };
    await lumine.workspace.open(item);
    await flushViews(() => view.loading);
    const stage = view.element.querySelector(".git-panel-ImagePatchView-stage");
    await lumine.workspace.movePaneItem(item, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.equal(stage.ownerDocument, extra.getDOMWindow().document);
    const viewport = stage.parentElement;
    viewport.style.cssText = "flex: none; width: 240px; height: 200px; padding: 0;";
    assert.equal(stage.getBoundingClientRect().height, 120);
    viewport.style.height = "80px";
    assert.equal(stage.getBoundingClientRect().width, 160);
  });
});
