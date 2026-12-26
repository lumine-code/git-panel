import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { Range } from "lumine";
import ChangesView from "../../lib/views/changes-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

describe("shared read-only diff views", () => {
  let view, container, stylesheet;
  const patches = [];

  function patch(value = "new") {
    const model = buildMultiFilePatch([
      {
        oldPath: "example.txt",
        newPath: "example.txt",
        oldMode: "100644",
        newMode: "100755",
        status: "modified",
        hunks: [
          {
            oldStartLine: 10,
            oldLineCount: 3,
            newStartLine: 10,
            newLineCount: 3,
            heading: "",
            lines: [" before", "-old", `+${value}`, " after"],
          },
        ],
      },
    ]);
    patches.push(model);
    return model;
  }

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display:flex;width:1000px;height:500px";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    for (const model of patches.splice(0)) model.dispose();
    container.remove();
    stylesheet.dispose();
  });

  async function mount(t, source = patch(), initialDiffView = "unified") {
    view = new ChangesView({
      title: "Snapshot",
      multiFilePatch: source,
      readOnly: true,
      initialDiffView,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
      repository: {
        applyPatchToIndex: t.mock.fn(),
        stageFiles: t.mock.fn(),
        stageFileModeChange: t.mock.fn(),
        stageFileSymlinkChange: t.mock.fn(),
        unstageFiles: t.mock.fn(),
      },
      discardLines: t.mock.fn(),
      undoLastDiscard: t.mock.fn(),
    });
    container.appendChild(view.element);
    await flushViews(() => {});
    return source;
  }

  function controller() {
    return view.refPatchController.get();
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`owns the complete ${layout} pane layout without a consumer's styles`, async (t) => {
      await mount(t, patch(), layout);
      const root = view.element.getBoundingClientRect();
      const bounds = container.getBoundingClientRect();
      assert.ok(isCloseTo(root.width, bounds.width, 0));
      assert.ok(isCloseTo(root.height, bounds.height, 0));
      const header = view.element.querySelector(".git-panel-ChangesView-header");
      const patchArea = view.element.querySelector(".git-panel-FilePatchView-container");
      assert.ok(
        isCloseTo(patchArea.getBoundingClientRect().top, header.getBoundingClientRect().bottom, 0),
      );
      assert.ok(isCloseTo(patchArea.getBoundingClientRect().bottom, bounds.bottom, 0));
      const nodes = Array.from(view.element.querySelectorAll("lumine-text-editor"));
      const minimumWidth = layout === "unified" ? 800 : 350;
      for (const node of nodes) {
        assert.ok(node.getComponent().getScrollContainerClientWidth() > minimumWidth);
        assert.ok(node.getBoundingClientRect().bottom <= bounds.bottom + 1);
      }
      container.style.width = "800px";
      await flushViews(() => {});
      assert.ok(isCloseTo(view.element.getBoundingClientRect().width, 800, 0));
    });
  }

  it("clones the caller's patch and releases its own data after the source is disposed", async (t) => {
    const source = await mount(t);
    const sourceBuffer = source.getBuffer();
    const owned = controller().props.multiFilePatch;
    const ownBuffer = owned.getBuffer();
    assert.notEqual(owned, source);
    assert.notEqual(ownBuffer, sourceBuffer);
    await flushViews(() =>
      view.element.querySelector(".git-panel-FilePatchView-collapseButton").click(),
    );
    assert.equal(owned.getFilePatches()[0].getRenderStatus().isVisible(), false);
    assert.equal(source.getFilePatches()[0].getRenderStatus().isVisible(), true);
    source.dispose();
    assert.equal(sourceBuffer.isDestroyed(), true);
    assert.equal(ownBuffer.isDestroyed(), false);
    await view.destroy();
    assert.equal(owned.isDisposed(), true);
    assert.equal(ownBuffer.isDestroyed(), true);
  });

  it("renders a generic read-only commit surface without Git commit metadata", async (t) => {
    await mount(t);
    await flushViews(() => view.update({ ...view.props, surfaceKind: "commit" }));
    assert.equal(
      view.element.querySelector(".git-panel-ChangesView-title").textContent,
      "Snapshot",
    );
    assert.equal(view.element.querySelector(".git-panel-CommitDetailView-header"), null);
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
    assert.equal(controller().props.readOnly, true);
    assert.equal(view.element.querySelector(".git-panel-HunkHeaderView-stageButton"), null);
    await controller().toggleRows(new Set([1]), "line");
    assert.equal(view.props.repository.applyPatchToIndex.mock.callCount(), 0);
  });

  it("opens Side by Side without activating the first hunk and keeps mutation controls disabled", async (t) => {
    await mount(t, patch(), "side-by-side");
    assert.equal(view.getDiffView(), "side-by-side");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 2);
    assert.deepEqual(Array.from(controller().state.selectedRows), []);
    assert.deepEqual(controller().refView.get().getCanonicalSelectionRanges(), []);
    assert.equal(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
    for (const node of view.element.querySelectorAll("lumine-text-editor")) {
      assert.equal(
        node
          .getModel()
          .getSelectedBufferRanges()
          .every((range) => range.isEmpty()),
        true,
      );
      assert.ok(node.getScrollTop() === 0);
    }
    assert.equal(view.element.querySelector(".git-panel-HunkHeaderView-stageButton"), null);
    assert.equal(view.element.querySelector(".git-panel-FilePatchView-metaButton"), null);
    const fileActions = [...view.element.querySelectorAll(".git-panel-FilePatchHeaderView-button")];
    assert.ok(fileActions.length > 0);
    assert.equal(
      fileActions.every((button) => button.getAttribute("aria-label") === "Copy Diff"),
      true,
    );
    const file = controller().props.multiFilePatch.getFilePatches()[0];
    await controller().toggleRows(new Set([1]), "line");
    await controller().toggleFile(file);
    await controller().toggleModeChange(file);
    await controller().toggleSymlinkChange(file);
    await controller().discardRows(new Set([1]), "line");
    await controller().undoLastDiscard(file);
    for (const callback of Object.values(view.props.repository))
      assert.equal(callback.mock.callCount(), 0);
    assert.equal(view.props.discardLines.mock.callCount(), 0);
    assert.equal(view.props.undoLastDiscard.mock.callCount(), 0);
  });

  it("keeps a fresh Side by Side view unselected after a snapshot refresh", async (t) => {
    await mount(t, patch(), "side-by-side");
    await flushViews(() => view.update({ ...view.props, multiFilePatch: patch("refreshed") }));
    assert.deepEqual(Array.from(controller().state.selectedRows), []);
    assert.deepEqual(controller().refView.get().getCanonicalSelectionRanges(), []);
    assert.equal(view.element.querySelector(".git-panel-HunkHeaderView--isSelected"), null);
    await flushViews(() => controller().refView.get().selectNextHunk());
    assert.deepEqual(Array.from(controller().state.selectedRows), [1, 2]);
  });

  it("adopts refreshed snapshots inside the view while preserving layout and source ownership", async (t) => {
    const source = await mount(t);
    await flushViews(() => view.setDiffView("side-by-side"));
    const native = Array.from(view.element.querySelectorAll("lumine-text-editor"), (node) =>
      node.getModel(),
    );
    const owned = controller().props.multiFilePatch;
    const next = patch("latest");
    await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
    assert.equal(owned.isDisposed(), true);
    assert.ok(source.getBuffer().getText().includes("new"));
    assert.ok(!source.getBuffer().getText().includes("latest"));
    assert.equal(view.getDiffView(), "side-by-side");
    assert.deepEqual(
      Array.from(view.element.querySelectorAll("lumine-text-editor"), (node) => node.getModel()),
      native,
    );
    assert.ok(native[1].getText().includes("latest"));
    next.dispose();
    assert.equal(controller().props.multiFilePatch.getBuffer().isDestroyed(), false);
  });

  it("notifies layout changes and preserves a disjoint selected source line", async (t) => {
    await mount(t);
    const callback = t.mock.fn();
    await flushViews(() =>
      view.update({ ...view.props, multiFilePatch: view.sourcePatch, onDiffViewChange: callback }),
    );
    controller()
      .refView.get()
      .setCanonicalSelectionRanges([new Range([2, 0], [2, Infinity])], { autoscroll: false });
    await flushViews(() => view.setDiffView("side-by-side"));
    assert.ok(
      callback.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["side-by-side"])),
    );
    assert.deepEqual(Array.from(controller().state.selectedRows), [2]);
  });
});
