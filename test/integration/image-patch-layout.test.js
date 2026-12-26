import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "node:path";
import { Disposable } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { COLLAPSED } from "../../lib/models/patch/patch.js";
import { flushViews } from "../helpers/etch.js";

// A valid 160 × 260 PNG makes intrinsic image sizing exceed the loading placeholder.
const imageBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAAEECAYAAACvNT9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAKqSURBVHhe7dIhAQAgAMAwwlKJmGQATwBuJmauP+baByrjDfCTAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZDUBZareAsRKPnKAAAAAElFTkSuQmCC",
  "base64",
);

const shorterImageBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAYAAAA/xl1SAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAEBSURBVHhe7dIhAQAgAMAwwlKJmGQATwBuJmauP+baByrjDfCTAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQlAFJGZCUAUkZkJQBSRmQ1AWzkNq/EtPcGgAAAABJRU5ErkJggg==",
  "base64",
);

// A 1-bit 640 × 1000 PNG exercises fitting tall images without a fixed height cap.
const largeImageBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAoAAAAPoAQAAAABmZnINAAAAZElEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8Gg8dwABRPNwIgAAAABJRU5ErkJggg==",
  "base64",
);

function imageDiff(filePath = "image.png", overrides = {}) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    binary: true,
    hunks: [],
    ...overrides,
  };
}

function textDiff(filePath) {
  return {
    ...imageDiff(filePath),
    binary: false,
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: 2,
        newStartLine: 1,
        newLineCount: 2,
        heading: "",
        lines: [" same", "-before", "+after"],
      },
    ],
  };
}

describe("image previews in mounted patch layouts", () => {
  let view, container, stylesheet, repository;
  const patches = [];
  const workingDirectory = path.dirname(import.meta.filename);

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 600px;";
    globalThis.attachToDOM(container);
    repository = {
      getWorkingDirectoryPath: () => workingDirectory,
      readFileAtEndpoint: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(imageBytes),
      ),
    };
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    container.remove();
    stylesheet.dispose();
  });

  function own(patch) {
    patches.push(patch);
    return patch;
  }

  function build(diffs, options = {}) {
    return own(buildMultiFilePatch(diffs, { largeDiffThreshold: Infinity, ...options }));
  }

  async function paint() {
    await flushViews(() => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const pending = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(pending);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  async function mount(t, patch, layout, props = {}) {
    view = new MultiFilePatchView({
      multiFilePatch: patch,
      document: PatchDocument.file(workingDirectory, "image.png", "unstaged"),
      repository,
      initialDiffView: layout,
      surfaceKind: "file",
      stagingStatus: "unstaged",
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      selectedRows: new Set(),
      selectionMode: "hunk",
      selectedRowsChanged: () => {},
      toggleRows: t.mock.fn(),
      discardRows: t.mock.fn(),
      toggleFile: t.mock.fn(),
      toggleModeChange: () => {},
      toggleSymlinkChange: () => {},
      openFile: () => {},
      surface: () => {},
      undoLastDiscard: () => {},
      diveIntoMirrorPatch: () => {},
      ...props,
    });
    container.append(view.element);
    await paint();
    await paint();
  }

  function previews() {
    return Array.from(view.element.querySelectorAll(".git-panel-ImagePatchView"));
  }

  function urls() {
    return Array.from(
      view.element.querySelectorAll(".git-panel-ImagePatchView img"),
      (img) => img.src,
    );
  }

  function fileBlock(filePatch) {
    const pair = view.refSideBySide.getOr(null);
    if (pair) {
      const record = pair.sharedHeaderRecords.get(filePatch);
      return { element: record.element, spacers: Object.values(record.spacers) };
    }
    const decoration = view.fileHeaderDecorations.get(filePatch);
    return { element: decoration.content, spacers: [decoration.spacer] };
  }

  async function loaded(imageCount = 2) {
    await globalThis.waitForFrames(
      () => {
        const images = Array.from(view.element.querySelectorAll(".git-panel-ImagePatchView img"));
        return (
          images.length === imageCount &&
          images.every((img) => img.complete && img.naturalWidth > 0)
        );
      },
      { description: "binary image versions to decode" },
    );
    await paint();
    await globalThis.waitForFrames(
      () =>
        view.props.multiFilePatch.getFilePatches().every((filePatch) => {
          const { element, spacers } = fileBlock(filePatch);
          return spacers.every(
            (spacer) =>
              Math.abs(parseFloat(spacer.style.height) - element.getBoundingClientRect().height) <
              0.5,
          );
        }),
      { description: "image headers and both native spacer heights to agree" },
    );
    await paint();
  }

  function reads() {
    return repository.readFileAtEndpoint.mock.calls
      .map((call) => call.arguments)
      .map(([filePath, endpoint]) => [filePath, endpoint]);
  }

  for (const layout of ["unified", "side-by-side"]) {
    it(`shows external binary patches without image sources in ${layout}`, async (t) => {
      const patch = build([imageDiff()]);
      await mount(t, patch, layout, { repository: null, document: null, readOnly: true });

      const { element } = fileBlock(patch.getFilePatches()[0]);
      assert.equal(patch.getBuffer().isEmpty(), true);
      assert.ok(
        element.querySelector(".git-panel-FilePatchView-header").textContent.includes("image.png"),
      );
      assert.equal(
        element.querySelector(".git-panel-FilePatchView-message").textContent,
        "Binary file changed",
      );
      assert.ok(!view.element.textContent.includes("No changes to display"));
      assert.deepEqual(previews(), []);
      assert.equal(view.element.querySelector("img"), null);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 0);
    });

    it(`keeps unsupported binary files visible without invoking the image loader in ${layout}`, async (t) => {
      const patch = build([imageDiff("opaque.bin")]);
      await mount(t, patch, layout);

      const { element } = fileBlock(patch.getFilePatches()[0]);
      assert.equal(patch.getBuffer().isEmpty(), true);
      assert.ok(
        element.querySelector(".git-panel-FilePatchView-header").textContent.includes("opaque.bin"),
      );
      assert.equal(
        element.querySelector(".git-panel-FilePatchView-message").textContent,
        "Binary file changed",
      );
      assert.deepEqual(previews(), []);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 0);
    });

    it(`shows both binary versions above an empty text buffer in ${layout}`, async (t) => {
      const patch = build([imageDiff()]);
      const [filePatch] = patch.getFilePatches();
      await mount(t, patch, layout);
      await loaded();

      assert.equal(patch.getBuffer().isEmpty(), true);
      assert.equal(previews().length, 1);
      assert.ok(!view.element.textContent.includes("No changes to display"));
      assert.deepEqual(reads(), [
        ["image.png", { type: "index" }],
        ["image.png", { type: "worktree" }],
      ]);
      const block = fileBlock(filePatch).element;
      assert.notEqual(block.querySelector(".git-panel-FilePatchView-header"), null);
      assert.equal(block.querySelector(".git-panel-ImagePatchView"), previews()[0]);
      if (layout === "side-by-side") {
        const [oldSide, newSide] = previews()[0].querySelectorAll("figure");
        assert.deepEqual([oldSide.dataset.side, newSide.dataset.side], ["old", "new"]);
        assert.ok(oldSide.textContent.includes("Index"));
        assert.ok(newSide.textContent.includes("Working Tree"));
        assert.ok(oldSide.getBoundingClientRect().right <= newSide.getBoundingClientRect().left);
        assert.equal(previews()[0].querySelector('input[type="range"]'), null);
        assert.equal(previews()[0].querySelector('[role="slider"]'), null);
      } else {
        assert.notEqual(previews()[0].querySelector(".git-panel-ImagePatchView-comparison"), null);
        assert.ok(
          previews()[0].querySelectorAll("figure.git-panel-ImagePatchView-side").length === 0,
        );
        assert.equal(previews()[0].querySelector('input[type="range"]'), null);
        assert.notEqual(
          previews()[0].querySelector('.git-panel-ImagePatchView-divider[role="slider"]'),
          null,
        );
        assert.ok(previews()[0].textContent.includes("Index"));
        assert.ok(previews()[0].textContent.includes("Working Tree"));
      }
      for (const img of previews()[0].querySelectorAll("img")) {
        assert.equal(img.src.startsWith("blob:"), true);
        assert.equal(img.naturalWidth, 160);
        assert.equal(img.naturalHeight, 260);
        if (layout === "unified") {
          assert.ok(img.getBoundingClientRect().width <= img.naturalWidth + 0.01);
          assert.ok(img.getBoundingClientRect().height <= img.naturalHeight + 0.01);
        }
      }
      const stageButton = block.querySelector(
        ".git-panel-FilePatchHeaderView-button.icon-move-down",
      );
      assert.notEqual(stageButton, null);
      await flushViews(() => stageButton.click());
      assert.deepEqual(
        view.props.toggleFile.mock.calls.map((call) => call.arguments),
        [[filePatch]],
      );
      assert.equal(view.props.toggleRows.mock.callCount(), 0);
      assert.equal(view.element.querySelector(".git-panel-HunkHeaderView"), null);
    });

    for (const surface of ["staged", "commit"]) {
      it(`uses ${surface} endpoints and retains its file controls in ${layout}`, async (t) => {
        const document =
          surface === "staged"
            ? PatchDocument.staged(workingDirectory)
            : PatchDocument.commit(workingDirectory, "selected-commit");
        const patch = build([imageDiff()]);
        await mount(t, patch, layout, {
          document,
          stagingStatus: document.getStagingStatus(),
          surfaceKind: surface === "commit" ? "commit" : "staged-all",
          readOnly: document.isReadOnly(),
        });
        await loaded();
        assert.deepEqual(
          reads(),
          surface === "staged"
            ? [
                ["image.png", { type: "commit", revision: "HEAD" }],
                ["image.png", { type: "index" }],
              ]
            : [
                ["image.png", { type: "commit", revision: "selected-commit^1" }],
                ["image.png", { type: "commit", revision: "selected-commit" }],
              ],
        );
        assert.equal(
          view.element.querySelector(".git-panel-FilePatchHeaderView-button.icon-move-up") !== null,
          surface === "staged",
        );
        assert.equal(
          view.element.querySelector(".git-panel-FilePatchHeaderView-button") === null,
          surface === "commit",
        );
      });
    }

    it(`keeps absent versions and renamed paths distinct in ${layout}`, async (t) => {
      const patch = build([
        imageDiff("added.png", { oldPath: null, oldMode: null, status: "added" }),
        imageDiff("deleted.png", { newPath: null, newMode: null, status: "deleted" }),
        imageDiff("old-name.png", { newPath: "new-name.png", status: "renamed" }),
      ]);
      await mount(t, patch, layout, { surfaceKind: "staged-all" });
      await loaded(4);
      const [added, deleted, renamed] = previews();
      assert.equal(previews().length, 3);
      assert.equal(added.querySelector('[data-side="old"] img'), null);
      assert.ok(added.textContent.includes("File absent in this version"));
      assert.equal(deleted.querySelector('[data-side="new"] img'), null);
      assert.ok(deleted.textContent.includes("File absent in this version"));
      assert.equal(renamed.querySelector('[data-side="old"] img').alt, "Old: old-name.png");
      assert.equal(renamed.querySelector('[data-side="new"] img').alt, "New: new-name.png");
      assert.equal(added.querySelector('input[type="range"]'), null);
      assert.equal(deleted.querySelector('input[type="range"]'), null);
      assert.equal(added.querySelector('[role="slider"]'), null);
      assert.equal(deleted.querySelector('[role="slider"]'), null);
      if (layout === "unified") {
        assert.equal(added.querySelectorAll("figure").length, 1);
        assert.equal(deleted.querySelectorAll("figure").length, 1);
      }
      assert.equal(renamed.querySelector('[role="slider"]') !== null, layout === "unified");
      assert.equal(renamed.querySelector('input[type="range"]'), null);
      assert.deepEqual(reads(), [
        ["added.png", { type: "worktree" }],
        ["deleted.png", { type: "index" }],
        ["old-name.png", { type: "index" }],
        ["new-name.png", { type: "worktree" }],
      ]);
      assert.equal(patch.getBuffer().isEmpty(), true);
    });

    it(`remeasures image headers and spacers between text files after decoding in ${layout}`, async (t) => {
      const pending = [];
      repository.readFileAtEndpoint.mock.mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );
      const patch = build([
        textDiff("before.txt"),
        imageDiff(),
        textDiff("after.txt"),
        imageDiff("binary.bin"),
      ]);
      await mount(t, patch, layout, { surfaceKind: "staged-all" });
      const [, imagePatch] = patch.getFilePatches();
      const initialHeight = fileBlock(imagePatch).element.getBoundingClientRect().height;
      assert.equal(pending.length, 2);
      assert.equal(previews().length, 1);
      assert.ok(patch.getBuffer().getText().includes("before\nafter"));

      pending.forEach((resolve) => resolve(imageBytes));
      await loaded();
      const { element, spacers } = fileBlock(imagePatch);
      assert.ok(element.getBoundingClientRect().height > initialHeight + 100);
      for (const spacer of spacers)
        assert.ok(
          isCloseTo(parseFloat(spacer.style.height), element.getBoundingClientRect().height, 0),
        );
      assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 2);
      assert.deepEqual(
        view.getNavigationHeaders().map((header) => header.text),
        ["before.txt", "image.png", "after.txt", "binary.bin"],
      );
      assert.deepEqual(
        reads().map(([filePath]) => filePath),
        ["image.png", "image.png"],
      );
    });

    it(`reads only expanded images and removes their preview when collapsed in ${layout}`, async (t) => {
      const patch = build([imageDiff()], { renderStatusOverrides: { "image.png": COLLAPSED } });
      const [filePatch] = patch.getFilePatches();
      await mount(t, patch, layout, { surfaceKind: "staged-all" });
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 0);
      assert.deepEqual(previews(), []);

      await flushViews(() => view.changePatchRenderStatus(filePatch, true));
      await loaded();
      const originalURLs = urls();
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
      await flushViews(() => view.changePatchRenderStatus(filePatch, false));
      await paint();
      assert.deepEqual(previews(), []);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
      assert.equal(
        repository.readFileAtEndpoint.mock.calls
          .map((call) => call.arguments)
          .every(([, , { signal }]) => signal.aborted),
        true,
      );

      await flushViews(() => view.changePatchRenderStatus(filePatch, true));
      await loaded();
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 4);
      assert.equal(
        urls().every((url) => !originalURLs.includes(url)),
        true,
      );
    });

    it(`refreshes cloned image patches and reloads each layout without duplicate previews in ${layout}`, async (t) => {
      const patch = build([imageDiff()]);
      await mount(t, patch, layout);
      await loaded();
      const initialURLs = urls();
      const snapshot = own(patch.clone());
      await flushViews(() => view.update({ ...view.props, multiFilePatch: snapshot }));
      await loaded();
      assert.equal(previews().length, 1);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 4);
      const refreshedURLs = urls();
      assert.equal(
        refreshedURLs.every((url) => !initialURLs.includes(url)),
        true,
      );

      await flushViews(() => view.update({ ...view.props, selectedRows: new Set() }));
      await paint();
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 4);
      const nextLayout = layout === "unified" ? "side-by-side" : "unified";
      await flushViews(() => view.didChangeDiffView(nextLayout));
      await loaded();
      assert.equal(previews().length, 1);
      assert.equal(view.state.diffView, nextLayout);
      assert.equal(
        previews()[0].querySelector(".git-panel-ImagePatchView-comparison") !== null,
        nextLayout === "unified",
      );
      assert.equal(
        previews()[0].querySelector('[role="slider"]') !== null,
        nextLayout === "unified",
      );
      assert.equal(previews()[0].querySelector('input[type="range"]'), null);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 6);
      assert.equal(
        urls().every((url) => !refreshedURLs.includes(url)),
        true,
      );
      assert.equal(snapshot.getBuffer().isEmpty(), true);
    });
  }

  it("shows a single unified image when its other version is unavailable", async (t) => {
    repository.readFileAtEndpoint.mock.mockImplementation(async (_filePath, endpoint) =>
      endpoint.type === "index" ? null : imageBytes,
    );
    await mount(t, build([imageDiff()]), "unified");
    await loaded(1);
    const preview = previews()[0];
    assert.equal(preview.querySelector('[data-side="old"] img'), null);
    assert.notEqual(preview.querySelector('[data-side="new"] img'), null);
    assert.ok(preview.textContent.includes("Image unavailable"));
    assert.equal(preview.querySelector('input[type="range"]'), null);
    assert.equal(preview.querySelector('[role="slider"]'), null);
    assert.equal(preview.querySelectorAll("figure").length, 1);
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
  });

  it("shows a single unified image when a rename has an unsupported old format", async (t) => {
    const patch = build([imageDiff("old.bin", { newPath: "new.png", status: "renamed" })]);
    await mount(t, patch, "unified");
    await loaded(1);
    const preview = previews()[0];
    assert.equal(preview.querySelector('[data-side="old"] img'), null);
    assert.equal(preview.querySelector('[data-side="new"] img').alt, "New: new.png");
    assert.ok(preview.textContent.includes("This version is not a supported image"));
    assert.equal(preview.querySelector('input[type="range"]'), null);
    assert.equal(preview.querySelector('[role="slider"]'), null);
    assert.equal(preview.querySelectorAll("figure").length, 1);
    assert.deepEqual(reads(), [["new.png", { type: "worktree" }]]);
  });

  it("fits large unequal unified images to the viewport at one scale capped at their natural size", async (t) => {
    repository.readFileAtEndpoint.mock.mockImplementation(async (_filePath, endpoint) =>
      endpoint.type === "index" ? largeImageBytes : shorterImageBytes,
    );
    await mount(t, build([imageDiff()]), "unified");
    await loaded();
    const preview = previews()[0];
    const comparison = preview.querySelector(".git-panel-ImagePatchView-comparison");
    const stage = preview.querySelector(".git-panel-ImagePatchView-stage");
    const oldLayer = preview.querySelector(".git-panel-ImagePatchView-oldLayer");
    const oldImage = preview.querySelector('[data-side="old"] img');
    const newImage = preview.querySelector('[data-side="new"] img');
    assert.notEqual(comparison, null);
    const oldBounds = oldImage.getBoundingClientRect();
    const newBounds = newImage.getBoundingClientRect();
    const stageBounds = stage.getBoundingClientRect();
    assert.equal(oldImage.naturalHeight, 1000);
    assert.equal(newImage.naturalHeight, 90);
    assert.ok(isCloseTo(oldBounds.left, newBounds.left, 0));
    assert.ok(isCloseTo(oldBounds.top, newBounds.top, 0));
    assert.ok(isCloseTo(oldBounds.left, stageBounds.left, 0));
    assert.ok(isCloseTo(oldBounds.top, stageBounds.top, 0));
    assert.ok(isCloseTo(stageBounds.width, oldBounds.width, 0));
    assert.ok(isCloseTo(stageBounds.height, oldBounds.height, 0));
    assert.ok(isCloseTo(oldLayer.getBoundingClientRect().height, stageBounds.height, 0));
    assert.ok(isCloseTo(oldBounds.width / 640, newBounds.width / 160, 2));
    assert.ok(isCloseTo(oldBounds.width / oldBounds.height, 640 / 1000, 2));
    assert.ok(isCloseTo(newBounds.width / newBounds.height, 160 / 90, 2));
    assert.ok(stageBounds.height > 360);
    const viewport = preview.querySelector(".git-panel-ImagePatchView-viewport");
    const panel = view.element.querySelector(".git-panel-FilePatchView-container");
    const remainingHeight =
      panel.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top;
    assert.ok(stageBounds.height > remainingHeight * 0.8);
    assert.ok(stageBounds.width <= viewport.clientWidth);

    container.style.cssText = "display: flex; width: 1400px; height: 1400px;";
    await paint();
    await globalThis.waitForFrames(
      () => stage.getBoundingClientRect().height > stageBounds.height + 100,
      { description: "image canvas to expand with the patch viewport" },
    );
    await loaded();
    const expandedHeight = stage.getBoundingClientRect().height;
    assert.ok(isCloseTo(expandedHeight, 1000, 0));
    assert.ok(isCloseTo(stage.getBoundingClientRect().width, 640, 0));
    assert.ok(oldImage.getBoundingClientRect().height <= oldImage.naturalHeight + 0.01);
    assert.ok(newImage.getBoundingClientRect().height <= newImage.naturalHeight + 0.01);
    assert.ok(
      isCloseTo(
        oldImage.getBoundingClientRect().width / oldImage.getBoundingClientRect().height,
        640 / 1000,
        2,
      ),
    );
    assert.ok(
      isCloseTo(
        newImage.getBoundingClientRect().width / newImage.getBoundingClientRect().height,
        160 / 90,
        2,
      ),
    );

    container.style.cssText = "display: flex; width: 300px; height: 320px;";
    await paint();
    await globalThis.waitForFrames(
      () => stage.getBoundingClientRect().height < expandedHeight - 150,
      { description: "image canvas to fit the smaller patch viewport" },
    );
    await loaded();
    const resized = stage.getBoundingClientRect();
    assert.ok(resized.width <= viewport.clientWidth);
    assert.ok(resized.bottom <= panel.getBoundingClientRect().bottom + 1);
    assert.ok(
      isCloseTo(
        oldImage.getBoundingClientRect().width / oldImage.getBoundingClientRect().height,
        640 / 1000,
        2,
      ),
    );
    assert.ok(
      isCloseTo(
        newImage.getBoundingClientRect().width / newImage.getBoundingClientRect().height,
        160 / 90,
        2,
      ),
    );
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
    assert.equal(view.props.toggleRows.mock.callCount(), 0);
  });

  it("drags the unified divider directly and retains accessible keyboard controls", async (t) => {
    await mount(t, build([imageDiff()]), "unified");
    await loaded();
    const preview = previews()[0];
    const stage = preview.querySelector(".git-panel-ImagePatchView-stage");
    const divider = preview.querySelector('.git-panel-ImagePatchView-divider[role="slider"]');
    const oldLayer = preview.querySelector(".git-panel-ImagePatchView-oldLayer");
    assert.notEqual(divider, null);
    assert.equal(preview.querySelector('input[type="range"]'), null);
    assert.ok(divider.tabIndex === 0);
    assert.equal(divider.classList.contains("native-key-bindings"), false);
    assert.equal(divider.getAttribute("aria-valuemin"), "0");
    assert.equal(divider.getAttribute("aria-valuemax"), "100");
    assert.equal(divider.getAttribute("aria-valuenow"), "50");
    assert.ok(divider.getAttribute("aria-valuetext").includes("50%"));
    let captured = false;
    // Synthetic PointerEvents cannot acquire browser capture, so spy on that boundary.
    t.mock.method(divider, "setPointerCapture", () => {
      captured = true;
    });
    t.mock.method(divider, "hasPointerCapture", () => captured);
    t.mock.method(divider, "releasePointerCapture", () => {
      captured = false;
    });
    const bounds = stage.getBoundingClientRect();
    const event = (type, fraction, options = {}) =>
      new PointerEvent(type, {
        pointerId: 7,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX: bounds.left + bounds.width * fraction,
        clientY: bounds.top + bounds.height / 2,
        bubbles: true,
        cancelable: true,
        ...options,
      });
    const down = event("pointerdown", 0.5);
    await flushViews(() => divider.dispatchEvent(down));
    assert.equal(down.defaultPrevented, true);
    assert.deepEqual(
      divider.setPointerCapture.mock.calls.map((call) => call.arguments),
      [[7]],
    );
    assert.equal(document.activeElement, divider);
    await flushViews(() => divider.dispatchEvent(event("pointermove", 0.75)));
    assert.ok(isCloseTo(Number(divider.getAttribute("aria-valuenow")), 75, 0));
    assert.ok(
      isCloseTo(parseFloat(oldLayer.style.clipPath.match(/inset\(\S+\s+([\d.]+)%/)[1]), 25, 0),
    );
    await flushViews(() => divider.dispatchEvent(event("pointermove", 1.2)));
    assert.equal(divider.getAttribute("aria-valuenow"), "100");
    assert.ok(oldLayer.style.clipPath.includes("0%"));
    await flushViews(() => divider.dispatchEvent(event("pointermove", -0.2)));
    assert.equal(divider.getAttribute("aria-valuenow"), "0");
    assert.ok(oldLayer.style.clipPath.includes("100%"));
    await flushViews(() => divider.dispatchEvent(event("pointerup", -0.2, { buttons: 0 })));
    assert.deepEqual(
      divider.releasePointerCapture.mock.calls.map((call) => call.arguments),
      [[7]],
    );
    await flushViews(() => divider.dispatchEvent(event("pointermove", 0.8, { buttons: 0 })));
    assert.equal(divider.getAttribute("aria-valuenow"), "0");

    for (const [key, value] of [
      ["ArrowRight", 1],
      ["Home", 0],
      ["End", 100],
      ["PageDown", 90],
      ["PageUp", 100],
      ["ArrowLeft", 99],
    ]) {
      const keyboard = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await flushViews(() => divider.dispatchEvent(keyboard));
      assert.equal(keyboard.defaultPrevented, true);
      assert.equal(divider.getAttribute("aria-valuenow"), String(value));
      assert.ok(divider.getAttribute("aria-valuetext").includes(`${value}%`));
    }
    for (const shiftKey of [false, true]) {
      const tab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      await flushViews(() => divider.dispatchEvent(tab));
      assert.equal(tab.defaultPrevented, false);
      assert.equal(divider.getAttribute("aria-valuenow"), "99");
    }
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
    assert.equal(view.props.toggleRows.mock.callCount(), 0);
  });

  it("releases active pointer capture when image sources refresh or the layout changes", async (t) => {
    const patch = build([imageDiff()]);
    await mount(t, patch, "unified");
    await loaded();
    const beginDrag = async (pointerId) => {
      const divider = previews()[0].querySelector('[role="slider"]');
      const stage = previews()[0].querySelector(".git-panel-ImagePatchView-stage");
      const bounds = stage.getBoundingClientRect();
      let captured = false;
      const captureSpy = (method, callback) => {
        const spy =
          typeof divider[method]?.mock?.callCount === "function"
            ? divider[method]
            : t.mock.method(divider, method, () => {});
        spy.mock.resetCalls();
        spy.mock.mockImplementation(callback);
      };
      captureSpy("setPointerCapture", () => {
        captured = true;
      });
      captureSpy("hasPointerCapture", () => captured);
      captureSpy("releasePointerCapture", () => {
        captured = false;
      });
      await flushViews(() =>
        divider.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId,
            pointerType: "mouse",
            button: 0,
            buttons: 1,
            clientX: bounds.left + bounds.width / 4,
            clientY: bounds.top + bounds.height / 2,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      assert.deepEqual(
        divider.setPointerCapture.mock.calls.map((call) => call.arguments),
        [[pointerId]],
      );
      assert.equal(divider.getAttribute("aria-valuenow"), "25");
      return divider;
    };
    const firstDivider = await beginDrag(9);
    const originalURLs = urls();
    const snapshot = own(patch.clone());
    await flushViews(() => view.update({ ...view.props, multiFilePatch: snapshot }));
    await loaded();
    assert.deepEqual(
      firstDivider.releasePointerCapture.mock.calls.map((call) => call.arguments),
      [[9]],
    );
    assert.equal(firstDivider.hasPointerCapture(9), false);
    assert.equal(
      previews()[0].querySelector('[role="slider"]').getAttribute("aria-valuenow"),
      "25",
    );
    assert.equal(
      urls().every((url) => !originalURLs.includes(url)),
      true,
    );

    const nextDivider = await beginDrag(10);
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await loaded();
    assert.deepEqual(
      nextDivider.releasePointerCapture.mock.calls.map((call) => call.arguments),
      [[10]],
    );
    assert.equal(nextDivider.isConnected, false);
    assert.equal(previews()[0].querySelector('[role="slider"]'), null);
    assert.equal(
      repository.readFileAtEndpoint.mock.calls
        .map((call) => call.arguments)
        .slice(0, 4)
        .every(([, , { signal }]) => signal.aborted),
      true,
    );
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 6);
  });

  it("toggles full old and new on middle click without starting autoscroll or reacting to left clicks", async (t) => {
    await mount(t, build([imageDiff()]), "unified");
    await loaded();
    const preview = previews()[0];
    const divider = preview.querySelector('[role="slider"]');
    const image = preview.querySelector('[data-side="new"] img');
    const oldLayer = preview.querySelector(".git-panel-ImagePatchView-oldLayer");
    const click = (button) =>
      new MouseEvent("mousedown", {
        button,
        buttons: button === 1 ? 4 : 1,
        bubbles: true,
        cancelable: true,
      });
    await flushViews(() => image.dispatchEvent(click(0)));
    assert.equal(divider.getAttribute("aria-valuenow"), "50");
    for (const [value, clipped] of [
      ["100", "0%"],
      ["0", "100%"],
    ]) {
      const middle = click(1);
      await flushViews(() => image.dispatchEvent(middle));
      assert.equal(middle.defaultPrevented, true);
      assert.equal(divider.getAttribute("aria-valuenow"), value);
      assert.ok(oldLayer.style.clipPath.includes(clipped));
      const auxiliary = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
      await flushViews(() => image.dispatchEvent(auxiliary));
      assert.equal(auxiliary.defaultPrevented, true);
      assert.equal(divider.getAttribute("aria-valuenow"), value);
    }
    await flushViews(() => image.dispatchEvent(click(0)));
    assert.equal(divider.getAttribute("aria-valuenow"), "0");
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
    assert.equal(view.props.toggleRows.mock.callCount(), 0);
  });
});
