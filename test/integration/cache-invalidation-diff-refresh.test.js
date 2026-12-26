import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import fs from "fs";
import os from "os";
import path from "path";
import { Disposable } from "lumine";
import PatchItem from "../../lib/items/patch-item.js";
import PatchDocument from "../../lib/models/patch-document.js";
import GitRootController from "../../lib/controllers/git-root-controller.js";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import Repository from "../../lib/models/repository.js";
import WorkdirContextPool from "../../lib/models/workdir-context-pool.js";
import { createRepoSym } from "../../lib/models/workdir-context.js";
import { Keys } from "../../lib/models/repository-states/cache/keys.js";
import { flushViews } from "../helpers/etch.js";

const UPDATE_TIMEOUT_MS = 10000;

async function waitUntil(check) {
  const deadline = performance.now() + UPDATE_TIMEOUT_MS;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("Repository update did not finish");
}

describe("diff refreshes while the repository cache invalidates an in-flight patch", () => {
  let directory, coreRepository, repository, pool, item, container, stylesheet;
  let pendingReads, frame;
  beforeEach(async (t) => {
    pendingReads = [];
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (root) => ({
      path: root,
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
      dispose() {},
    }));
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-live-diff-refresh-")),
    );
    coreRepository = await lumine.repositories.initialize(directory, { initialBranch: "main" });
    const strategy = new GitShellOutStrategy(directory);
    await strategy.setConfig("user.name", "Git Panel Diff Specs");
    await strategy.setConfig("user.email", "diffs@lumine.invalid");
    const lines = Array.from(
      { length: 1000 },
      (_, row) => `old ${row} ${"long content ".repeat(25)}`,
    );
    fs.writeFileSync(path.join(directory, "example.txt"), `${lines.join("\n")}\n`);
    await strategy.stageFiles(["example.txt"]);
    await strategy.commit("Initial lines", {});
    for (const start of [100, 400, 700]) {
      for (let row = start; row < start + 40; row++) lines[row] = lines[row].replace("old", "new");
    }
    fs.writeFileSync(path.join(directory, "example.txt"), `${lines.join("\n")}\n`);
    await coreRepository.refreshStatusSnapshot();
    repository = new Repository(directory, strategy);
    await repository.getLoadPromise();
    pool = new WorkdirContextPool();
    pool.add(directory, { [createRepoSym]: () => repository });
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 340px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    cancelAnimationFrame(frame);
    for (const read of pendingReads) read.release();
    await item?.destroy();
    item = null;
    const context = pool?.getContext(directory);
    pool?.clear();
    await context?.destroy();
    if (coreRepository) lumine.repositories.forget(coreRepository);
    container?.remove();
    stylesheet?.dispose();
    if (directory) {
      const tempRoot = fs.realpathSync.native(os.tmpdir());
      if (path.dirname(directory) !== tempRoot) throw new Error("Unexpected temporary repo path");
      await fs.promises.rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  async function settle() {
    for (let pass = 0; pass < 4; pass++) {
      await flushViews(() => {});
      const elements = Array.from(item.element.querySelectorAll("lumine-text-editor"));
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
    }
  }

  async function openPatch(t, layout) {
    const discardLines = t.mock.fn((...args) =>
      GitRootController.prototype.discardLines.call(
        { ensureNoUnsavedFiles: async () => true },
        ...args,
      ),
    );
    item = new PatchItem({
      workdirContextPool: pool,
      document: PatchDocument.file(directory, "example.txt", "unstaged"),
      initialDiffView: layout,
      workspace: lumine.workspace,
      config: lumine.config,
      commands: lumine.commands,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      surfaceDocument: () => {},
      discardLines,
      undoLastDiscard: () => {},
    });
    container.appendChild(item.element);
    await item.getPatchLoadedPromise();
    await settle();
    return discardLines;
  }

  it("stages an adjacent description edit ahead of a separate rewrite and reverses the complete hunk", async (t) => {
    const file = path.join(directory, "example.txt");
    const calls = Array.from({ length: 15 }, (_, i) => `assign('key${i}', source)`);
    const oldDescription = "Read values from source file.";
    const newDescription = "Read values from the source file.";
    const contents = (description, lines) => ["start", description, ...lines, "end", ""].join("\n");
    const before = contents(oldDescription, calls);
    const after = contents(newDescription, ["for key in items:", "    assign(key, source)"]);
    fs.writeFileSync(file, before);
    await repository.git.stageFiles(["example.txt"]);
    fs.writeFileSync(file, after);
    await coreRepository.refreshStatusSnapshot();
    await openPatch(t, "unified");
    const current = item.refPatchController.get().props.multiFilePatch;
    assert.deepEqual(item.refEditor.get().getText().split("\n").slice(1, 3), [
      oldDescription,
      newDescription,
    ]);
    const [hunk] = current.getFilePatches()[0].getHunks();
    const description = current.getStagePatchForLines(new Set([1, 2]));
    const restore = current.getUnstagePatchForLines(new Set(hunk.getBufferRows()));
    const whole = current.getStagePatchForHunk(hunk);
    try {
      await repository.applyPatchToIndex(description);
      assert.equal(
        await coreRepository.getIndexFile("example.txt"),
        contents(newDescription, calls),
      );
      await repository.git.stageFiles(["example.txt"]);
      await repository.applyPatchToIndex(restore);
      assert.equal(await coreRepository.getIndexFile("example.txt"), before);
      await repository.applyPatchToIndex(whole);
      assert.equal(await coreRepository.getIndexFile("example.txt"), after);
      assert.equal(fs.readFileSync(file, "utf8"), after);
    } finally {
      description.dispose();
      restore.dispose();
      whole.dispose();
    }
  });

  it("refreshes the open diff and stages only the insertion before an unchanged section", async (t) => {
    const blocks = (count, label) =>
      Array.from({ length: count }, (_, i) => ["", "text(", label + i, ")"]).flat();
    const start = ["preamble", "start"];
    const section = Array.from({ length: 10 }, (_, i) => "section " + i);
    const original = [...blocks(8, "old"), "last", ""];
    const insertion = blocks(8, "inserted");
    const file = path.join(directory, "example.txt");
    fs.writeFileSync(file, [...start, ...section, ...original].join("\n"));
    await repository.git.stageFiles(["example.txt"]);
    fs.writeFileSync(
      file,
      [...start, ...insertion, ...section, ...blocks(2, "new"), "last", ""].join("\n"),
    );
    await repository.setConfig("diff.algorithm", "myers");
    await coreRepository.refreshStatusSnapshot();
    const key = "git.diffAlgorithm";
    const previous = lumine.config.get(key);
    try {
      lumine.config.set(key, "auto");
      await openPatch(t, "unified");
      const current = () => item.refPatchController.get().props.multiFilePatch;
      const hunks = () => current().getFilePatches()[0].getHunks();
      assert.equal(hunks().length, 1);
      assert.ok(current().toString().includes("-section 0"));
      lumine.config.set(key, "histogram");
      await waitUntil(() => hunks().length === 2);
      assert.ok(!current().toString().includes("-section 0"));
      const patch = current().getStagePatchForHunk(hunks()[0]);
      try {
        await repository.applyPatchToIndex(patch);
        assert.equal(
          await coreRepository.getIndexFile("example.txt"),
          [...start, ...insertion, ...section, ...original].join("\n"),
        );
      } finally {
        patch.dispose();
      }
    } finally {
      if (previous === undefined) lumine.config.unset(key);
      else lumine.config.set(key, previous);
    }
  });

  async function refreshThroughEviction(t, { wrapped, kind, layout = "unified", unequal = false }) {
    if (unequal) {
      const filePath = path.join(directory, "example.txt");
      const lines = fs.readFileSync(filePath, "utf8").split("\n");
      for (const start of [100, 400, 700])
        for (let row = start; row < start + 40; row++) lines[row] = `new ${row} short`;
      fs.writeFileSync(filePath, lines.join("\n"));
      repository.observeFilesystemChange([{ action: "modified", path: filePath }]);
      await coreRepository.refreshStatusSnapshot();
    }
    const discardLines = await openPatch(t, layout);
    const editor = item.refEditor.get();
    if (!wrapped) {
      editor.setSoftWrapped(false);
      await settle();
    }
    const patchView = item.refPatchController.get().refView.get();
    const pair = layout === "side-by-side" ? patchView.refSideBySide.get() : null;
    if (pair) assert.equal(pair.initialScrollAnchor ?? null, null);
    const nativeEditors = () =>
      Array.from(item.element.querySelectorAll("lumine-text-editor"), (element) =>
        element.getModel(),
      );
    const element = editor.getElement();
    const component = element.getComponent();
    const buffer = editor.getBuffer();
    const displayRow = pair
      ? kind === "external"
        ? pair.projection.patchRowToDisplayRow.get(95)
        : pair.projection.hunkRanges.get(
            pair.props.multiFilePatch.getFilePatches()[0].getHunks()[1],
          )[0]
      : 95;
    const screenRow = editor.screenPositionForBufferPosition([displayRow, 0]).row;
    element.setScrollTop(
      component.pixelPositionBeforeBlocksForRow(screenRow) +
        (pair && kind !== "external" ? -30 : 7),
    );
    if (!wrapped) element.setScrollLeft(180);
    await settle();
    const top = element.getScrollTop();
    const left = element.getScrollLeft();
    assert.ok(top > 0);
    assert.equal(editor.isSoftWrapped(), wrapped);
    if (!wrapped) assert.ok(left > 0);
    assert.equal(item.element.querySelectorAll(".git-panel-HunkHeaderView").length, 3);
    const originals = nativeEditors().map((model) => {
      const element = model.getElement();
      const firstChangedDecoration = model
        .getDecorations({ type: "line" })
        .find((decoration) =>
          /git-panel-FilePatchView-line--(?:added|deleted)/.test(decoration.getProperties().class),
        );
      return {
        model,
        element,
        component: element.getComponent(),
        buffer: model.getBuffer(),
        marker: pair ? firstChangedDecoration?.getMarker() : null,
      };
    });
    if (pair) {
      assert.equal(originals.length, 2);
      assert.equal(
        originals.every((entry) => entry.marker !== null),
        true,
      );
      assert.ok(isCloseTo(originals[0].element.getScrollTop(), top, 0));
      if (unequal) assert.ok(pair.wrapAlignment.padding[1].size > 0);
    }

    const frames = [];
    const sample = () => {
      frames.push({
        editors: nativeEditors(),
        loading: Boolean(item.element.querySelector(".git-panel-Loader")),
        offsets: originals.map(({ component }) => [
          component.renderedScrollTop,
          component.renderedScrollLeft,
        ]),
      });
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    let holdingReads = true;
    const strategy = repository.git;
    const originalDiffs = strategy.getDiffsForFilePath.bind(strategy);
    t.mock.method(strategy, "getDiffsForFilePath", async (...args) => {
      const diffs = await originalDiffs(...args);
      if (holdingReads) {
        let release;
        const held = new Promise((resolve) => (release = resolve));
        pendingReads.push({ release });
        await held;
      }
      return diffs;
    });
    const errors = [];
    const originalPatch = repository.getFilePatchForPath.bind(repository);
    t.mock.method(repository, "getFilePatchForPath", (...args) => {
      const result = originalPatch(...args);
      result.catch((error) => errors.push(error));
      return result;
    });
    const stage = t.mock.method(repository, "applyPatchToIndex");
    if (kind === "external") {
      const filePath = path.join(directory, "example.txt");
      const lines = fs.readFileSync(filePath, "utf8").split("\n");
      for (let row = 400; row < 440; row++) lines[row] = `old ${row} ${"long content ".repeat(25)}`;
      fs.writeFileSync(filePath, lines.join("\n"));
      repository.observeFilesystemChange([{ action: "modified", path: filePath }]);
      await coreRepository.refreshStatusSnapshot();
    } else {
      await flushViews(() => {
        const suffix = kind === "stage" ? "stageButton" : "discardButton";
        const button = item.element.querySelectorAll(`.git-panel-HunkHeaderView-${suffix}`)[1];
        if (pair) {
          assert.equal(getComputedStyle(button).visibility, "visible");
          const buttonRect = button.getBoundingClientRect();
          const viewport = element.getBoundingClientRect();
          assert.ok(buttonRect.bottom > viewport.top);
          assert.ok(buttonRect.top < viewport.bottom);
        }
        button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        button.focus();
        button.click();
      });
      const operation = kind === "stage" ? stage : discardLines;
      await operation.mock.calls.at(-1).result;
      assert.equal(operation.mock.callCount(), 1);
    }
    await waitUntil(() => pendingReads.length === 1);
    repository.acceptInvalidation(() => [Keys.filePatch.all]);
    pendingReads[0].release();
    await waitUntil(() => pendingReads.length === 2);
    await settle();
    assert.equal(
      errors.some((error) => error.name === "AbortError" && error.code === "ABORT_ERR"),
      true,
    );
    assert.equal(item.element.querySelector(".git-panel-Loader"), null);
    assert.deepEqual(
      nativeEditors(),
      originals.map(({ model }) => model),
    );
    assert.equal(editor.isDestroyed(), false);
    assert.equal(item.refEditor.get(), editor);
    assert.equal(item.refEditor.get().getBuffer(), buffer);
    assert.equal(editor.isSoftWrapped(), wrapped);
    assert.ok(isCloseTo(element.getScrollTop(), top, 0));
    assert.ok(isCloseTo(element.getScrollLeft(), left, 0));

    holdingReads = false;
    pendingReads[1].release();
    await waitUntil(() => item.element.querySelectorAll(".git-panel-HunkHeaderView").length === 2);
    await settle();
    cancelAnimationFrame(frame);
    assert.equal(item.refEditor.get(), editor);
    assert.equal(item.refEditor.get().getBuffer(), buffer);
    assert.equal(editor.isSoftWrapped(), wrapped);
    assert.ok(!item.refEditor.get().getText().includes("new 400 "));
    assert.ok(item.refEditor.get().getText().includes("new 100 "));
    assert.ok(item.refEditor.get().getText().includes("new 700 "));
    assert.ok(isCloseTo(element.getScrollTop(), top, 0));
    assert.ok(isCloseTo(element.getScrollLeft(), left, 0));
    assert.ok(frames.length > 0);
    assert.equal(
      frames.every((paint) => !paint.loading),
      true,
    );
    assert.equal(pool.getContext(directory).getRepository(), repository);
    assert.equal(repository.isPresent(), true);
    originals.forEach((before, index) => {
      const current = nativeEditors()[index];
      assert.equal(current, before.model);
      assert.equal(current.getBuffer(), before.buffer);
      assert.equal(current.getElement(), before.element);
      assert.ok(isCloseTo(current.getElement().getScrollTop(), top, 0));
      assert.ok(isCloseTo(current.getElement().getScrollLeft(), left, 0));
      assert.equal(current.isSoftWrapped(), wrapped);
      if (before.marker) {
        const markers = current
          .getDecorations({ type: "line" })
          .map((decoration) => decoration.getMarker());
        assert.ok(markers.includes(before.marker));
      }
      assert.equal(
        frames.every((paint) => paint.editors[index] === before.model),
        true,
      );
      assert.ok(Math.max(...frames.map((paint) => Math.abs(paint.offsets[index][0] - top))) <= 1);
      assert.ok(Math.max(...frames.map((paint) => Math.abs(paint.offsets[index][1] - left))) <= 1);
    });
    if (pair) {
      assert.ok(
        Math.max(...frames.map((paint) => Math.abs(paint.offsets[0][0] - paint.offsets[1][0]))) <=
          1,
      );
      assert.ok(
        Math.max(...frames.map((paint) => Math.abs(paint.offsets[0][1] - paint.offsets[1][1]))) <=
          1,
      );
      if (unequal) assert.ok(pair.wrapAlignment.padding[1].size > 0);
    }
  }

  for (const scenario of [
    { wrapped: true, kind: "stage" },
    { wrapped: false, kind: "stage" },
    { wrapped: true, kind: "delete" },
    { wrapped: false, kind: "external" },
    { wrapped: true, kind: "stage", layout: "side-by-side" },
    { wrapped: true, kind: "stage", layout: "side-by-side", unequal: true },
    { wrapped: true, kind: "external", layout: "side-by-side", unequal: true },
  ]) {
    it(
      `keeps a ${scenario.wrapped ? "wrapped" : "unwrapped"} real ${scenario.layout || "unified"} changed-file pane ${scenario.unequal ? "with unequal line lengths " : ""}stable after ${scenario.kind} updates supersede its cache read`,
      { timeout: 30000 },
      async (t) => {
        await refreshThroughEviction(t, scenario);
      },
    );
  }
});
