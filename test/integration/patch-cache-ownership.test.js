import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";
import Present from "../../lib/models/repository-states/present.js";
import Commit from "../../lib/models/commit.js";
import PatchBuffer from "../../lib/models/patch/patch-buffer.js";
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
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(
        (await state.getFilePatchForPath("example.txt")).getFilePatches(),
      ),
      1,
    );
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
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          patch.getFilePatches()[0].getHunks(),
        ),
        1,
      );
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

  it("disposes a snapshot built after eviction and rejects the superseded read", async (t) => {
    let finish;
    createState({
      getDiffsForFilePath: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const acquired = [];
    const original = PatchBuffer.prototype.acquire;
    t.mock.method(PatchBuffer.prototype, "acquire", function () {
      acquired.push(this.getBuffer());
      return original.call(this);
    });
    const pending = state.getFilePatchForPath("example.txt");
    state.cache.clear();
    finish([raw()]);
    await assert.rejects(pending, { code: "ABORT_ERR" });
    assert.ok(acquired.length > 0);
    assert.equal(
      acquired.every((buffer) => buffer.isDestroyed()),
      true,
    );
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
    assert.equal(cached.getBuffer().isDestroyed(), true);
  });
});
