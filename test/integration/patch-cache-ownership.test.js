import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";
import Present from "../../lib/models/repository-states/present.js";
import { Keys } from "../../lib/models/repository-states/cache/keys.js";
import Commit from "../../lib/models/commit.js";
import PatchBuffer from "../../lib/models/patch/patch-buffer.js";
import { wordDiff } from "../../lib/models/patch/word-diff.js";
import PatchContainer from "../../lib/containers/patch-container.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { flushViews } from "../helpers/etch.js";

const raw = (text = "after") => ({
  oldPath: "example.txt",
  newPath: "example.txt",
  status: "modified",
  oldMode: "100644",
  newMode: "100644",
  hunks: [
    {
      oldStartLine: 1,
      newStartLine: 1,
      oldLineCount: 1,
      newLineCount: 1,
      heading: "",
      lines: ["-before", "+" + text],
    },
  ],
});

describe("repository snapshot cache ownership", () => {
  let state, emitter;
  const views = [],
    models = [],
    leases = [];
  function createState(strategy = {}) {
    emitter = new Emitter();
    const repository = {
      emitter,
      getWorkingDirectoryPath: () => import.meta.dirname,
      getMergeMessage: () => Promise.resolve(null),
      git: {
        fetchCommitMessageTemplate: () => Promise.resolve(null),
        getDiffsForFilePath: () => Promise.resolve([raw()]),
        ...strategy,
      },
    };
    state = new Present(repository);
    repository.state = state;
    return repository;
  }
  afterEach(async () => {
    while (views.length) await views.pop().destroy();
    while (leases.length) leases.pop().dispose();
    while (models.length) models.pop().dispose();
    state?.cache.destroy();
    emitter?.dispose();
  });

  it("keeps raw diffs, rendered patches, commits and blob contents in separate cache entries", async () => {
    const change = raw();
    const sha = "a".repeat(40);
    createState({
      getDiffsForFilePath: async () => [change],
      getCommits: async () => [{ sha, patch: [change] }],
      getBlobContents: async () => "contents",
    });
    assert.deepEqual(await state.getDiffsForFilePath("example.txt"), [change]);
    assert.equal((await state.getFilePatchForPath("example.txt")).getFilePatches().length, 1);
    assert.equal(await state.getBlobContents(sha), "contents");
    assert.ok((await state.getCommit(sha)) instanceof Commit);
  });

  it("opens a large file directly on either side while deferring it in a combined diff", async () => {
    const change = raw();
    change.hunks[0].lines.push(...Array(900).fill(" context"));
    change.hunks[0].oldLineCount = change.hunks[0].newLineCount = 901;
    createState({
      getDiffsForFilePath: async () => [change],
      getStagedChangesPatch: async () => [change],
    });
    const combined = await state.getStagedChangesPatch();
    assert.equal(combined.getBuffer().isEmpty(), true);
    for (const staged of [true, false]) {
      const patch = await state.getFilePatchForPath("example.txt", { staged });
      assert.equal(patch.getBuffer().getLineCount(), 902);
      assert.equal(patch.getFilePatches()[0].getHunks().length, 1);
    }
    assert.equal(combined.getBuffer().isEmpty(), true);
  });

  it("releases evicted cache ownership while a shared consumer keeps its model alive", async () => {
    createState();
    const first = await state.getFilePatchForPath("example.txt");
    const second = await state.getFilePatchForPath("example.txt");
    assert.equal(second, first);
    const buffer = first.getBuffer();
    const lease = first.retain();
    leases.push(lease);
    state.cache.clear();
    assert.equal(first.isDisposed(), false);
    assert.equal(buffer.isDestroyed(), false);
    lease.dispose();
    assert.equal(first.isDisposed(), true);
    assert.equal(buffer.isDestroyed(), true);
  });

  it("unlinks the stored key from all groups however the path is invalidated", async () => {
    createState();
    const { cache } = state;
    const primary = () => Keys.filePatch.oneWith("example.txt", { staged: false });
    const group = Keys.filePatch.eachWithFileOpts(["example.txt"], [{ staged: false }]);
    for (const evict of [
      () => cache.invalidate(group),
      () => cache.invalidate([primary()]),
      () => cache.removePrimary(primary().getPrimary()),
    ]) {
      for (let i = 0; i < 3; i++) {
        const patch = await state.getFilePatchForPath("example.txt");
        evict();
        assert.ok(patch.isDisposed());
        assert.equal(cache.byGroup.size, 0);
      }
    }
    const staged = await state.getFilePatchForPath("example.txt", { staged: true });
    await state.getFilePatchForPath("example.txt");
    cache.invalidate(group);
    assert.equal(await state.getFilePatchForPath("example.txt", { staged: true }), staged);
    cache.invalidate([Keys.filePatch.all]);
    assert.ok(staged.isDisposed());
    assert.equal(cache.byGroup.size, 0);
  });

  for (const singleFile of [true, false]) {
    it(`prevents a superseded ${singleFile ? "file" : "staged"} read from overwriting the newer buffer`, async (t) => {
      let finish;
      const read = () =>
        new Promise((resolve) => {
          finish = resolve;
        });
      createState({ getDiffsForFilePath: read, getStagedChangesPatch: read });
      const patchBuffer = new PatchBuffer();
      t.after(() => patchBuffer.dispose());
      const request = (options) =>
        singleFile
          ? state.getFilePatchForPath("example.txt", options)
          : state.getStagedChangesPatch(options);
      const before = t.mock.fn();
      const after = t.mock.fn();
      const stale = request({ patchBuffer, before, after });
      const resolveStale = finish;
      state.cache.invalidate([singleFile ? Keys.filePatch.all : Keys.stagedChanges]);
      const newer = request({ patchBuffer });
      finish([raw("latest")]);
      const accepted = await newer;
      const acquire = t.mock.method(PatchBuffer.prototype, "acquire");
      resolveStale([raw("stale")]);
      await assert.rejects(stale, { name: "AbortError", code: "ABORT_ERR" });
      assert.equal(acquire.mock.callCount(), 0);
      assert.equal(before.mock.callCount(), 0);
      assert.equal(after.mock.callCount(), 0);
      assert.equal(await request(), accepted);
      assert.equal(accepted.getBuffer(), patchBuffer.getBuffer());
      assert.equal(accepted.getBuffer().getText(), "before\nlatest");
    });
  }

  it("releases a completed snapshot evicted before the cache publishes it", async () => {
    createState();
    let buffer;
    const pending = state.getFilePatchForPath("example.txt", {
      after(patch) {
        buffer = patch.getBuffer();
        state.cache.clear();
      },
    });
    await assert.rejects(pending, { code: "ABORT_ERR" });
    assert.ok(buffer.isDestroyed());
  });

  it("drops a large read between building the private model and highlighting words", async (t) => {
    const change = raw();
    change.hunks[0].lines.push(...Array(900).fill(" context"));
    change.hunks[0].oldLineCount = change.hunks[0].newLineCount = 901;
    createState({ getDiffsForFilePath: async () => [change] });
    const words = t.mock.method(wordDiff, "populateWordDiffs");
    const acquire = PatchBuffer.prototype.acquire;
    let buffer;
    t.mock.method(
      PatchBuffer.prototype,
      "acquire",
      function () {
        buffer = this.getBuffer();
        queueMicrotask(() => state.cache.invalidate([Keys.filePatch.all]));
        return acquire.call(this);
      },
      { times: 1 },
    );
    const pending = state.getFilePatchForPath("example.txt");
    assert.equal(state.getFilePatchForPath("example.txt"), pending);
    await assert.rejects(pending, { code: "ABORT_ERR" });
    assert.ok(buffer.isDestroyed());
    assert.equal(words.mock.callCount(), 0);
    const next = await state.getFilePatchForPath("example.txt");
    assert.equal(next.getBuffer().getLineCount(), 902);
    assert.equal(words.mock.callCount(), 1);
    assert.equal(next.getWordDiffStats().pairedLines, 1);
  });

  it("keeps metadata-only history free of native buffers and releases a lazily opened patch", (t) => {
    const acquire = t.mock.method(PatchBuffer.prototype, "acquire");
    const commits = Array.from({ length: 1000 }, (_, index) => new Commit({ sha: String(index) }));
    models.push(...commits);
    assert.equal(acquire.mock.callCount(), 0);
    const patch = commits[0].getMultiFileDiff();
    const buffer = patch.getBuffer();
    assert.equal(acquire.mock.callCount(), 1);
    commits[0].dispose();
    assert.equal(buffer.isDestroyed(), true);
  });

  it("keeps a displayed commit separate from the history of editable model copies", () => {
    const source = new Commit({ sha: "abc123", patch: [raw()] });
    models.push(source);
    const deferred = source.clone({ forDisplay: true });
    models.push(deferred);
    assert.ok(!deferred.multiFileDiff, "metadata-only clones must stay lazy");
    const original = source.getMultiFileDiff().getBuffer();
    const item = source.clone({ forDisplay: true });
    const independent = source.clone();
    models.push(item, independent);
    const copy = independent.getMultiFileDiff().getBuffer();
    const displayed = item.getMultiFileDiff().getBuffer();
    const text = original.getText();
    assert.ok(text.includes("after"));
    assert.ok(displayed !== original && copy !== original && displayed !== copy);
    copy.append("independent");
    assert.ok(copy.undo());
    assert.equal(copy.getText(), text);
    assert.equal(original.getText(), text);
    assert.equal(displayed.getText(), text);
    assert.equal(displayed.getHistory().undoStack.length, 0);
    const lazy = deferred.getMultiFileDiff().getBuffer();
    assert.equal(lazy.getText(), text);
    assert.equal(lazy.getHistory().undoStack.length, 0);
    assert.equal(lazy.getHistory().redoStack.length, 0);
  });

  it("keeps two mounted cache consumers independent through collapse and refresh", async () => {
    let currentRaw = raw();
    const repository = createState({ getDiffsForFilePath: () => Promise.resolve([currentRaw]) });
    Object.assign(repository, {
      isLoading: () => false,
      onDidUpdate: (callback) => emitter.on("did-update", callback),
      getFilePatchForPath: (...args) => state.getFilePatchForPath(...args),
      isPartiallyStaged: () => false,
      hasDiscardHistory: () => false,
    });
    const props = {
      repository,
      document: PatchDocument.file(import.meta.dirname, "example.txt", "unstaged"),
      surface: () => {},

      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
    };
    const first = new PatchContainer(props);
    const second = new PatchContainer(props);
    views.push(first, second);
    globalThis.attachToDOM(first.element);
    globalThis.attachToDOM(second.element);
    await flushViews(async () => {});
    const cached = await state.getFilePatchForPath("example.txt");
    const one = first.lastMultiFilePatch,
      two = second.lastMultiFilePatch;
    assert.notEqual(one.getBuffer(), two.getBuffer());
    assert.notEqual(one.getBuffer(), cached.getBuffer());
    one.collapseFilePatch(one.getFilePatches()[0]);
    await flushViews(async () => {});
    assert.ok(two.getBuffer().getText().includes("after"));
    assert.ok(cached.getBuffer().getText().includes("after"));
    state.cache.clear();
    currentRaw = raw("latest");
    emitter.emit("did-update");
    await flushViews(async () => {});
    assert.equal(first.lastMultiFilePatch.getBuffer(), one.getBuffer());
    assert.equal(second.lastMultiFilePatch.getBuffer(), two.getBuffer());
    assert.ok(second.lastMultiFilePatch.getBuffer().getText().includes("latest"));
    for (const owner of [first, second]) {
      const { undoStack, redoStack } = owner.lastMultiFilePatch.getBuffer().getHistory();
      assert.equal(undoStack.length, 0, "a rendered patch retained a previous repository state");
      assert.equal(redoStack.length, 0);
    }
    assert.equal(cached.getBuffer().isDestroyed(), true);
  });
});
