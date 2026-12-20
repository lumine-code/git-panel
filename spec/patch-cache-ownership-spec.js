/** @babel */
import { Emitter } from "lumine";
import Present from "../lib/models/repository-states/present.js";
import Commit from "../lib/models/commit.js";
import PatchBuffer from "../lib/models/patch/patch-buffer.js";
import PatchContainer from "../lib/containers/patch-container.js";
import PatchDocument from "../lib/models/patch-document.js";
import { flushViews } from "./helpers/etch.js";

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
    expect(await state.getDiffsForFilePath("example.txt")).toEqual([change]);
    expect((await state.getFilePatchForPath("example.txt")).getFilePatches()).toHaveSize(1);
    expect(await state.getBlobContents(sha)).toBe("contents");
    expect(await state.getCommit(sha)).toBeInstanceOf(Commit);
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
    expect(combined.getBuffer().isEmpty()).toBeTrue();
    for (const staged of [true, false]) {
      const patch = await state.getFilePatchForPath("example.txt", { staged });
      expect(patch.getBuffer().getLineCount()).toBe(902);
      expect(patch.getFilePatches()[0].getHunks()).toHaveSize(1);
    }
    expect(combined.getBuffer().isEmpty()).toBeTrue();
  });

  it("releases evicted cache ownership while a shared consumer keeps its model alive", async () => {
    createState();
    const first = await state.getFilePatchForPath("example.txt");
    const second = await state.getFilePatchForPath("example.txt");
    expect(second).toBe(first);
    const buffer = first.getBuffer();
    const lease = first.retain();
    leases.push(lease);
    state.cache.clear();
    expect(first.isDisposed()).toBe(false);
    expect(buffer.isDestroyed()).toBe(false);
    lease.dispose();
    expect(first.isDisposed()).toBe(true);
    expect(buffer.isDestroyed()).toBe(true);
  });

  it("disposes a snapshot built after eviction and rejects the superseded read", async () => {
    let finish;
    createState({
      getDiffsForFilePath: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const acquired = [];
    const original = PatchBuffer.prototype.acquire;
    spyOn(PatchBuffer.prototype, "acquire").and.callFake(function () {
      acquired.push(this.getBuffer());
      return original.call(this);
    });
    const pending = state.getFilePatchForPath("example.txt");
    state.cache.clear();
    finish([raw()]);
    await expectAsync(pending).toBeRejectedWith(jasmine.objectContaining({ code: "ABORT_ERR" }));
    expect(acquired.length).toBeGreaterThan(0);
    expect(acquired.every((buffer) => buffer.isDestroyed())).toBe(true);
  });

  it("keeps metadata-only history free of native buffers and releases a lazily opened patch", () => {
    const acquire = spyOn(PatchBuffer.prototype, "acquire").and.callThrough();
    const commits = Array.from({ length: 1000 }, (_, index) => new Commit({ sha: String(index) }));
    models.push(...commits);
    expect(acquire).not.toHaveBeenCalled();
    const patch = commits[0].getMultiFileDiff();
    const buffer = patch.getBuffer();
    expect(acquire).toHaveBeenCalledTimes(1);
    commits[0].dispose();
    expect(buffer.isDestroyed()).toBe(true);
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
    jasmine.attachToDOM(first.element);
    jasmine.attachToDOM(second.element);
    await flushViews(async () => {});
    const cached = await state.getFilePatchForPath("example.txt");
    const one = first.lastMultiFilePatch,
      two = second.lastMultiFilePatch;
    expect(one.getBuffer()).not.toBe(two.getBuffer());
    expect(one.getBuffer()).not.toBe(cached.getBuffer());
    one.collapseFilePatch(one.getFilePatches()[0]);
    await flushViews(async () => {});
    expect(two.getBuffer().getText()).toContain("after");
    expect(cached.getBuffer().getText()).toContain("after");
    state.cache.clear();
    currentRaw = raw("latest");
    emitter.emit("did-update");
    await flushViews(async () => {});
    expect(first.lastMultiFilePatch.getBuffer()).toBe(one.getBuffer());
    expect(second.lastMultiFilePatch.getBuffer()).toBe(two.getBuffer());
    expect(second.lastMultiFilePatch.getBuffer().getText()).toContain("latest");
    expect(cached.getBuffer().isDestroyed()).toBe(true);
  });
});
