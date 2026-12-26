import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { CompositeDisposable, Disposable } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import PaneItemHost from "../../lib/items/pane-item-host.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import adapter from "../../lib/navigation-adapter.js";
import { flushViews } from "../helpers/etch.js";

function diff(filePath, hunks = [1, 20], overrides = {}) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: hunks.map((line) => ({
      oldStartLine: line,
      newStartLine: line,
      oldLineCount: 2,
      newLineCount: 2,
      heading: `${filePath} section ${line}`,
      lines: [" context", "-before", "+after"],
    })),
    ...overrides,
  };
}

describe("patch navigation outline", () => {
  let view, container, stylesheet, subscriptions, host;
  const patches = [];

  beforeEach(() => {
    subscriptions = new CompositeDisposable();
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 700px; height: 300px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    lumine.config.unset("editor.scrollZone");
    subscriptions.dispose();
    host?.destroy();
    host = null;
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    container.remove();
    stylesheet.dispose();
  });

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
  }

  async function mount(patch, layout) {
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
    });
    container.append(view.element);
    await paint();
    await paint();
  }

  it("reveals next and previous unified hunks through the native editor", async (t) => {
    const patch = build([diff("file.txt")]);
    await mount(patch, "unified");
    const [first, second] = patch.getFilePatches()[0].getHunks();
    const editor = view.refEditor.get();
    view.setCanonicalSelectionRanges([first.getRange()], { autoscroll: false });
    const requested = t.mock.fn();
    subscriptions.add(editor.onDidRequestAutoscroll(requested));

    await flushViews(() => view.selectNextHunk());
    assert.deepEqual(editor.getSelectedBufferRange(), second.getRange());
    assert.deepEqual(requested.mock.calls.at(-1).arguments[0].options.mode, editor.getScrollZone());

    await flushViews(() => view.selectPreviousHunk());
    assert.deepEqual(editor.getSelectedBufferRange(), first.getRange());
    assert.deepEqual(requested.mock.calls.at(-1).arguments[0].options.mode, editor.getScrollZone());
  });

  it("uses the nearest surviving source line without walking every displayed row", async (t) => {
    const patch = build([diff("target.txt", [1, 21])]);
    await mount(patch, "unified");
    const [first, second] = patch.getFilePatches()[0].getHunks();
    const editor = view.refEditor.get();
    const cursor = () => editor.getCursorBufferPosition().row;
    const firstSearch = t.mock.method(first, "closestNewLine");
    const secondSearch = t.mock.method(second, "closestNewLine");
    view.goToSourceLine(11);
    assert.equal(cursor(), first.getRange().end.row);
    view.goToSourceLine(12);
    assert.equal(cursor(), second.getRange().start.row);
    view.goToSourceLine(22);
    assert.equal(cursor(), second.getRange().end.row);
    view.goToSourceLine(1);
    assert.equal(cursor(), first.getRange().start.row);
    assert.deepEqual(globalThis.callArgs(firstSearch), [[11], [12], [22], [1]]);
    assert.deepEqual(globalThis.callArgs(secondSearch), [[11], [12], [22]]);
  });

  it("opens deletions at the same line in separate files", async (t) => {
    const patch = build([diff("one.txt", [1]), diff("two.txt", [1])]);
    await mount(patch, "unified");
    const open = t.mock.method(view.props, "openFile", () => {});
    view.refEditor.get().setSelectedBufferRanges([
      [
        [1, 0],
        [1, 0],
      ],
      [
        [4, 0],
        [4, 0],
      ],
    ]);
    await view.didOpenFile({});
    assert.deepEqual(
      globalThis.callArgs(open).map(([file, positions]) => [file.getPath(), positions]),
      [
        ["one.txt", [[1, 0]]],
        ["two.txt", [[1, 0]]],
      ],
    );
  });

  it("ignores an open action retained from a superseded file with the same path", async (t) => {
    const original = build([diff("same.txt")]);
    const next = build([diff("same.txt", [8])]);
    await mount(next, "unified");
    const open = t.mock.method(view.props, "openFile", () => {});
    await view.didOpenFile({ selectedFilePatch: original.getFilePatches()[0], single: true });
    assert.equal(open.mock.callCount(), 0);
    await view.didOpenFile({ selectedFilePatch: next.getFilePatches()[0], single: true });
    assert.equal(open.mock.callCount(), 1);
  });

  for (const layout of ["unified", "side-by-side"]) {
    it(`lists hidden hunks and reveals only the chosen file in ${layout}`, async () => {
      const patch = build([diff("first.txt"), diff("second.txt")], { largeDiffThreshold: 1 });
      await mount(patch, layout);
      let headers;
      const updates = [];
      subscriptions.add(
        view.observeNavigationHeaders((next) => {
          headers = next;
          updates.push(next);
        }),
      );
      assert.deepEqual(
        headers.map((header) => header.text),
        ["first.txt", "second.txt"],
      );
      assert.deepEqual(
        headers.map((header) => header.children.length),
        [2, 2],
      );
      assert.equal(headers[1].children[1].text, "@@ -20,2 +20,2 @@ second.txt section 20");
      assert.equal(headers[1].children[1].startPoint, undefined);
      assert.equal(patch.getBuffer().isEmpty(), true);
      assert.deepEqual(
        view.getScrollmapState().markers.filter((marker) => marker.level === 2),
        [],
      );
      const input = document.createElement("input");
      container.append(input);
      input.focus();
      updates.length = 0;
      await flushViews(() =>
        view.navigateToNavigationHeader(headers[1].children[1], { focus: false }),
      );
      await paint();
      assert.equal(updates.length, 1);
      const [first, second] = patch.getFilePatches();
      assert.equal(first.getRenderStatus().isVisible(), false);
      assert.equal(second.getRenderStatus().isVisible(), true);
      assert.deepEqual(
        headers[1].children.map((header) => header.text),
        Array.from(view.element.querySelectorAll(".git-panel-HunkHeaderView-title"), (element) =>
          element.textContent.trim(),
        ),
      );
      assert.deepEqual(view.getCanonicalSelectionRanges(), [second.getHunks()[1].getRange()]);
      assert.equal(document.activeElement, input);
      assert.equal(headers[1].children[1].currentCount, 1);
      assert.equal(headers[1].stackCount, 1);
      const state = view.getScrollmapState();
      const hunkMarkers = state.markers.filter((marker) => marker.level === 2);
      assert.equal(hunkMarkers.length, 2);
      assert.equal(hunkMarkers[1].current, true);
      assert.equal(hunkMarkers[1].end, undefined);
      const ids = headers[1].children.map((header) => header.id);
      await flushViews(() => view.changePatchRenderStatus(second, false));
      assert.deepEqual(
        headers[1].children.map((header) => header.id),
        ids,
      );
      await flushViews(() => view.navigateToNavigationHeader(headers[1].children[0]));
      assert.deepEqual(view.getCanonicalSelectionRanges(), [second.getHunks()[0].getRange()]);
      assert.equal(view.element.contains(document.activeElement), true);
    });

    it(`reveals the exact no-content file header without loading it in ${layout}`, async () => {
      lumine.config.set("editor.scrollZone", [40]);
      const files = Array.from({ length: 24 }, (_, index) => diff(`empty-${index}.txt`, []));
      files.push(diff("large.txt"));
      const patch = build(files, { largeDiffThreshold: 1 });
      await mount(patch, layout);
      const headers = view.getNavigationHeaders();
      const fileMarkers = view.getScrollmapState().markers.filter((marker) => marker.level === 1);
      assert.equal(fileMarkers.length, files.length);
      assert.equal(new Set(fileMarkers.map((marker) => marker.top)).size, files.length);
      const target = headers[10];
      const file = patch.getFilePatches()[10];
      await flushViews(() => view.navigateToNavigationHeader(target, { focus: false }));
      await paint();
      const pair = view.refSideBySide.getOr(null);
      const element = pair
        ? pair.sharedHeaderRecords.get(file).element
        : view.fileHeaderDecorations.get(file).content;
      const editorElement = pair
        ? pair.editors[pair.activeSide].get().getElement()
        : view.refEditor.get().getElement();
      const spacer = pair
        ? pair.sharedHeaderRecords.get(file).spacers[pair.activeSide]
        : view.fileHeaderDecorations.get(file).spacer;
      const component = editorElement.getComponent();
      const spacerBounds = spacer.getBoundingClientRect();
      const margin = component.getVerticalAutoscrollMargin();
      const travel = component.getScrollContainerClientHeight() - 2 * margin - spacerBounds.height;
      const zoneOffset = margin + travel * 0.4;
      const paintedOffset = spacerBounds.top - editorElement.getBoundingClientRect().top;
      // Native painting quantizes scrolling to physical pixels.
      assert.ok(Math.abs(paintedOffset - zoneOffset) <= 1 / (window.devicePixelRatio || 1) + 0.01);
      const difference =
        element.getBoundingClientRect().top - editorElement.getBoundingClientRect().top;
      assert.ok(difference >= -3);
      assert.ok(
        element.getBoundingClientRect().bottom <= editorElement.getBoundingClientRect().bottom + 3,
      );
      assert.equal(patch.getFilePatches().at(-1).getRenderStatus().isVisible(), false);
      assert.equal(view.getNavigationHeaders()[10].currentCount, 1);
    });

    it(`rejects old headers after replacing the patch in ${layout}`, async (t) => {
      const patch = build([diff("old.txt")]);
      await mount(patch, layout);
      const oldHeader = view.getNavigationHeaders()[0].children[1];
      let latest;
      const callback = t.mock.fn((headers) => (latest = headers));
      const observation = view.observeNavigationHeaders(callback);
      subscriptions.add(observation);
      const next = build([diff("new.txt", [50])]);
      await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
      await paint();
      assert.equal(latest[0].text, "new.txt");
      assert.equal(latest[0].children.length, 1);
      const selections = view.getCanonicalSelectionRanges();
      await view.navigateToNavigationHeader(oldHeader);
      assert.deepEqual(view.getCanonicalSelectionRanges(), selections);
      observation.dispose();
      callback.mock.resetCalls();
      await flushViews(() => view.changePatchRenderStatus(next.getFilePatches()[0], false));
      assert.equal(callback.mock.callCount(), 0);
    });

    it(`publishes one outline change per hunk jump and follows the cursor in ${layout}`, async (t) => {
      const patch = build([diff("example.txt")]);
      await mount(patch, layout);
      const callback = t.mock.fn();
      subscriptions.add(view.observeNavigationHeaders(callback));
      callback.mock.resetCalls();
      const target = view.getNavigationHeaders()[0].children[1];
      await flushViews(() => view.navigateToNavigationHeader(target, { focus: false }));
      await paint();
      assert.equal(callback.mock.callCount(), 1);
      const hunk = patch.getFilePatches()[0].getHunks()[1];
      const pair = view.refSideBySide.getOr(null);
      callback.mock.resetCalls();
      await flushViews(() => {
        if (pair) pair.goToPatchPosition({ row: hunk.getRange().start.row, column: 1 });
        else view.refEditor.get().setCursorBufferPosition([hunk.getRange().start.row, 1]);
      });
      assert.equal(callback.mock.callCount(), 0);
      await flushViews(() => {
        const first = patch.getFilePatches()[0].getHunks()[0].getRange().start;
        if (pair) pair.goToPatchPosition(first);
        else view.refEditor.get().setCursorBufferPosition(first);
      });
      assert.equal(callback.mock.callCount(), 1);
      assert.equal(callback.mock.calls.at(-1).arguments[0][0].children[0].currentCount, 1);
    });
  }

  it("keeps renamed and binary files without inventing hunks", async () => {
    const patch = build([
      diff("before.txt", [], { newPath: "after.txt", status: "renamed" }),
      diff("binary.bin", [], { binary: true }),
    ]);
    await mount(patch, "unified");
    assert.deepEqual(
      view.getNavigationHeaders().map(({ text, children }) => ({ text, children })),
      [
        { text: "before.txt → after.txt", children: [] },
        { text: "binary.bin", children: [] },
      ],
    );
  });

  it("retains a remaining hunk's identity when a preceding hunk disappears", async () => {
    await mount(build([diff("example.txt")]), "unified");
    const id = view.getNavigationHeaders()[0].children[1].id;
    const next = build([diff("example.txt", [20])]);
    await flushViews(() => view.update({ ...view.props, multiFilePatch: next }));
    assert.equal(view.getNavigationHeaders()[0].children[0].id, id);
  });

  it("uses the same chunk title for an empty or whitespace-padded section heading", async () => {
    const file = diff("example.txt");
    file.hunks[0].heading = "";
    file.hunks[1].heading = "  section heading  ";
    await mount(build([file]), "unified");
    const titles = Array.from(
      view.element.querySelectorAll(".git-panel-HunkHeaderView-title"),
      (element) => element.textContent,
    );
    assert.deepEqual(titles, ["@@ -1,2 +1,2 @@", "@@ -20,2 +20,2 @@ section heading"]);
    assert.deepEqual(
      view.getNavigationHeaders()[0].children.map((header) => header.text),
      titles,
    );
  });

  it("subscribes after hydration and cancels a disposed hydration observer", async (t) => {
    host = PaneItemHost.create("git-patch");
    const callback = t.mock.fn();
    const observation = adapter.observeHeaders(host, callback);
    assert.equal(adapter.handlesItem(host), true);
    globalThis.assertCalledWith(callback, [], { instant: true });
    observation.dispose();
    const mockResult = new Disposable();
    const observeNavigationHeaders = t.mock.fn(() => mockResult);
    host.hydrate({ observeNavigationHeaders });
    await globalThis.flushMicrotasks();
    assert.equal(observeNavigationHeaders.mock.callCount(), 0);
    const gitHost = PaneItemHost.create("git");
    assert.equal(adapter.handlesItem(gitHost), false);
    gitHost.destroy();
  });

  it("populates an already active host when its view hydrates and releases its observer", async (t) => {
    host = PaneItemHost.create("git-patch");
    const callback = t.mock.fn();
    const observation = adapter.observeHeaders(host, callback);
    const patch = build([diff("hydrated.txt")]);
    await mount(patch, "unified");
    host.hydrate(view);
    await globalThis.flushMicrotasks();
    assert.equal(callback.mock.calls.at(-1).arguments[0][0].text, "hydrated.txt");
    assert.equal(view.navigationObserverCount, 1);
    observation.dispose();
    assert.equal(view.navigationObserverCount, 0);
  });

  it("integrates search and next-header with Navigation Panel through the service", async () => {
    const patch = build([diff("first.txt"), diff("second.txt")]);
    await mount(patch, "side-by-side");
    host = PaneItemHost.create("git-patch");
    host.getElement().append(view.element);
    host.hydrate({
      observeNavigationHeaders: (callback) => view.observeNavigationHeaders(callback),
      navigateToNavigationHeader: (header, options) =>
        view.navigateToNavigationHeader(header, options),
    });
    subscriptions.add(lumine.packages.serviceHub.provide("navigation.adapter", "1.0.0", adapter));
    const pkg = await lumine.packages.activatePackage("navigation-panel");
    const main = pkg.mainModule;
    const tree = main.getNavigationTree();
    await lumine.workspace.open(host);
    await flushViews(() => {});
    assert.deepEqual(
      main.headers.map((header) => header.text),
      ["first.txt", "second.txt"],
    );
    await flushViews(() => main.headers[0].children[0].navigate({ focus: false }));
    await flushViews(() => main.navigateHeader(1));
    assert.deepEqual(view.getCanonicalSelectionRanges(), [
      patch.getFilePatches()[0].getHunks()[1].getRange(),
    ]);
    tree.searchQuery = "section";
    await flushViews(() => {
      tree.filter();
      return tree.update(main.headers, { instant: true });
    });
    assert.equal(tree.element.querySelectorAll(".navigation-text").length, 4);
    assert.equal(new Set(tree.searches.map((header) => header.id)).size, 4);
    await lumine.packages.deactivatePackage("navigation-panel");
  });
});
