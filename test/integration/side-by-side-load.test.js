import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { Disposable, Emitter } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import Marker from "../../lib/lumine/marker.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { projected } from "../helpers/projected.js";
import { flushViews } from "../helpers/etch.js";

function diff(name, count = 1) {
  return {
    oldPath: name,
    newPath: name,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: count + 1,
        newStartLine: 1,
        newLineCount: count + 1,
        heading: name,
        lines: [
          `-${name} before`,
          `+${name} after`,
          ...Array.from({ length: count }, (_, row) => ` ${name} context ${row}`),
        ],
      },
    ],
  };
}

describe("loading initially collapsed side-by-side files", () => {
  let view;
  let container;
  let stylesheet;
  let publication;
  const patches = [];

  beforeEach(() => {
    publication = new Emitter();
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 700px; height: 400px;";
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

  function build(diffs, options = {}) {
    const patch = buildMultiFilePatch(diffs, { largeDiffThreshold: 6, ...options });
    patches.push(patch);
    return patch;
  }

  async function paint() {
    await flushViews(async () => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const pending = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(pending);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await globalThis.flushMicrotasks();
  }

  async function mount(patch = build([diff("large.txt", 10), diff("small.txt")])) {
    view = new MultiFilePatchView({
      multiFilePatch: patch,
      surfaceKind: "commit",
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
      onWillUpdatePatch: (callback) => publication.on("will-update", callback),
      onDidUpdatePatch: (callback) => publication.on("did-update", callback),
    });
    container.appendChild(view.element);
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await paint();
    await paint();
    return patch;
  }

  function pair() {
    return view.refSideBySide.get();
  }

  function fileHeader(file) {
    return pair().sharedHeaderRecords.get(file).element;
  }

  async function click(element) {
    await flushViews(() => element.click());
    await paint();
    await paint();
  }

  function expectHeaderOwnership() {
    const records = pair().sharedHeaders;
    assert.equal(new Set(records.map((record) => record.key)).size, records.length);
    assert.equal(new Set(records.map((record) => record.element)).size, records.length);
    for (const record of records) {
      assert.equal(record.element.isConnected, true);
      for (const side of ["old", "new"]) {
        assert.notEqual(record.spacers[side], undefined);
        const decoration = record.decorations[side].decorationHolder.get();
        assert.equal(decoration.isDestroyed(), false);
        assert.equal(decoration.getMarker().getStartBufferPosition().row, record.row);
        assert.equal(
          decoration.getProperties().item.getElement().contains(record.spacers[side]),
          true,
        );
      }
    }
  }

  it("projects fragmented line and word decorations without mounting a component per marker", async (t) => {
    const iconSetting = "git-panel.showDiffIconGutter";
    lumine.config.set(iconSetting, true, { local: true });
    t.after(() => lumine.config.unset(iconSetting, { local: true }));
    const change = diff("fragmented.txt");
    const count = 80;
    const [hunk] = change.hunks;
    hunk.lines = Array.from({ length: count }, (_, i) => [
      ` context ${i}`,
      `-original value ${i}`,
      `+updated value ${i}`,
    ]).flat();
    hunk.oldLineCount = hunk.newLineCount = 2 * count;
    const components = t.mock.method(Marker.prototype, "didMount");
    const patch = await mount(build([change], { largeDiffThreshold: 3 * count }));
    assert.ok(components.mock.callCount() < count);
    const mounted = [];
    const decorations = new Set();
    for (const side of ["old", "new"]) {
      const editor = pair().editors[side].get();
      const kind = side === "old" ? "deleted" : "added";
      const lines = projected(editor, "line", `git-panel-FilePatchView-line--${kind}`);
      assert.equal(lines.length, count);
      assert.deepEqual(
        lines.map(({ marker }) => marker.getBufferRange().start.row),
        Array.from({ length: count }, (_, index) => 2 * index + 1),
      );
      const words = projected(editor, "highlight", `git-panel-FilePatchView-word--${kind}`);
      const layer = side === "old" ? patch.getWordDeletionLayer() : patch.getWordAdditionLayer();
      assert.equal(words.length, layer.getMarkerCount());
      const lineLayers = new Set(lines.map(({ marker }) => marker.layer));
      assert.equal(lineLayers.size, 1);
      const wordLayers = new Set(words.map(({ marker }) => marker.layer));
      assert.equal(wordLayers.size, Number(words.length > 0));
      for (const displayed of [...lineLayers, ...wordLayers]) {
        const shared = editor.decorationManager.layerDecorationsByMarkerLayer.get(displayed);
        assert.equal(shared.size, lineLayers.has(displayed) ? 3 : 1);
        for (const decoration of shared) decorations.add(decoration);
      }
      const gutters = projected(editor, "line-number", `git-panel-FilePatchView-line--${kind}`);
      for (const name of [`${side}-line-numbers`, "diff-icons"]) {
        const ids = gutters
          .filter(({ properties }) => properties.gutterName === name)
          .map(({ marker }) => marker.id);
        assert.deepEqual(
          ids,
          lines.map(({ marker }) => marker.id),
        );
      }
      mounted.push(...lines, ...words);
    }
    await flushViews(() => view.changePatchRenderStatus(patch.getFilePatches()[0], false));
    await paint();
    assert.ok(mounted.every(({ marker }) => marker.isDestroyed()));
    assert.ok([...decorations].every((decoration) => decoration.isDestroyed()));
  });

  it("loads the first large file when a later file already has a hunk header", async () => {
    const patch = await mount();
    const [large, small] = patch.getFilePatches();
    assert.equal(large.getRenderStatus().isVisible(), false);
    assert.equal(small.getRenderStatus().isVisible(), true);
    assert.equal(pair().sharedHeaders.filter((record) => record.kind === "hunk").length, 1);
    assert.ok(!pair().editors.new.get().getText().includes("large.txt after"));

    await click(fileHeader(large).querySelector(".git-panel-FilePatchView-showDiffButton"));

    assert.equal(large.getRenderStatus().isVisible(), true);
    assert.equal(fileHeader(large).querySelector(".git-panel-FilePatchView-message"), null);
    assert.notEqual(fileHeader(large).querySelector(".icon-chevron-down"), null);
    assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 2);
    assert.ok(pair().editors.old.get().getText().includes("large.txt before"));
    assert.ok(pair().editors.new.get().getText().includes("large.txt after"));
    assert.ok(pair().editors.new.get().getText().includes("small.txt after"));
    expectHeaderOwnership();
  });

  it("preserves each header's controls and spacers through repeated load and collapse", async () => {
    const patch = await mount();
    const [large, small] = patch.getFilePatches();
    const smallHunk = small.getHunks()[0];
    const smallRecord = pair().sharedHeaderRecords.get(smallHunk);
    const smallElement = smallRecord.element;
    for (let iteration = 0; iteration < 2; iteration++) {
      await click(fileHeader(large).querySelector(".git-panel-FilePatchView-collapseButton"));
      assert.equal(fileHeader(large).querySelector(".git-panel-FilePatchView-message"), null);
      assert.equal(pair().sharedHeaderRecords.get(smallHunk), smallRecord);
      assert.equal(smallRecord.element, smallElement);
      expectHeaderOwnership();
      await click(fileHeader(large).querySelector(".git-panel-FilePatchView-collapseButton"));
      assert.equal(large.getRenderStatus().isVisible(), false);
      assert.equal(
        fileHeader(large).querySelector(".git-panel-FilePatchView-showDiffButton"),
        null,
      );
      assert.equal(pair().sharedHeaderRecords.get(smallHunk), smallRecord);
      assert.equal(smallRecord.element, smallElement);
      expectHeaderOwnership();
    }
    await click(fileHeader(small).querySelector(".git-panel-FilePatchView-collapseButton"));
    assert.equal(small.getRenderStatus().isVisible(), false);
    assert.equal(large.getRenderStatus().isVisible(), false);
    await click(fileHeader(large).querySelector(".git-panel-FilePatchView-collapseButton"));
    assert.equal(large.getRenderStatus().isVisible(), true);
    assert.equal(small.getRenderStatus().isVisible(), false);
    expectHeaderOwnership();
  });

  it("replaces retired header generations when a refresh changes file identities and indices", async () => {
    const previous = await mount();
    const oldRecords = pair().sharedHeaders.slice();
    const oldKeys = new Set(oldRecords.map((record) => record.key));
    const next = build([diff("inserted.txt"), diff("large.txt", 10), diff("small.txt")]);
    publication.emit("will-update");
    next.adoptBuffer(previous.getPatchBuffer());
    publication.emit("did-update", next);
    await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
    previous.dispose();
    await paint();
    await paint();
    expectHeaderOwnership();
    for (const record of oldRecords) {
      assert.equal(record.element?.isConnected || false, false);
      for (const side of ["old", "new"]) {
        assert.equal(record.decorations[side]?.decorationHolder.getOr(null) || null, null);
      }
    }
    for (const record of pair().sharedHeaders) assert.equal(oldKeys.has(record.key), false);
    const [inserted, large, small] = next.getFilePatches();
    await click(fileHeader(large).querySelector(".git-panel-FilePatchView-showDiffButton"));
    assert.equal(large.getRenderStatus().isVisible(), true);
    assert.equal(fileHeader(large).querySelector(".git-panel-FilePatchView-message"), null);
    assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 3);
    await click(fileHeader(inserted).querySelector(".git-panel-FilePatchView-collapseButton"));
    assert.equal(inserted.getRenderStatus().isVisible(), false);
    assert.equal(large.getRenderStatus().isVisible(), true);
    assert.equal(small.getRenderStatus().isVisible(), true);
    expectHeaderOwnership();
  });
});
