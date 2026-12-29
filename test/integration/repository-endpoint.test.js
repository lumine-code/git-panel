import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";

import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import Repository from "../../lib/models/repository.js";
import Present from "../../lib/models/repository-states/present.js";

describe("Git repository endpoints", () => {
  let strategy;

  beforeEach(() => {
    strategy = new GitShellOutStrategy("/repo");
  });

  afterEach(() => {
    strategy.destroy();
  });

  it("finds HEAD once per refs snapshot without projecting unrelated branches", async () => {
    let checks = 0;
    let projections = 0;
    const head = {
      name: "main",
      isHead: true,
      oid: "a".repeat(40),
      upstream: { ref: "refs/remotes/origin/main" },
      push: { ref: "refs/remotes/fork/topic" },
    };
    const branches = Array.from({ length: 1000 }, (_, index) => ({
      get isHead() {
        checks++;
        return false;
      },
      get name() {
        projections++;
        return "branch-" + index;
      },
    }));
    let snapshot = { branches: [head, ...branches] };
    strategy.getRefsSnapshot = async () => snapshot;
    const repository = Object.create(Repository.prototype);
    repository.state = Object.create(Present.prototype);
    repository.state.git = () => strategy;

    const current = await repository.getCurrentBranch();
    assert.equal(current.getName(), "main");
    assert.equal(current.getSha(), head.oid);
    assert.equal(current.getUpstream().getRemoteName(), "origin");
    assert.equal(current.getPush().getShortRemoteRef(), "topic");
    const initialChecks = checks;
    assert.equal((await repository.getCurrentBranch()).getName(), "main");
    assert.equal(checks, initialChecks);
    assert.equal(projections, 0);

    snapshot = { branches: [...branches, { ...head, name: "next" }] };
    assert.equal((await repository.getCurrentBranch()).getName(), "next");
    assert.equal(projections, 0);
    const all = await repository.getBranches();
    assert.equal(all.getNames().length, branches.length + 1);
    assert.equal(all.getHeadBranch().getName(), "next");
    assert.equal(all.getPushSources("fork", "refs/heads/topic").length, 1);
  });

  it("checks only requested paths in the status index for an unstaged diff", async (t) => {
    const tracked = path.join("folder", "tracked.txt");
    const added = path.join("folder", "added.txt");
    const files = [
      { path: "folder/tracked.txt", kind: "ordinary" },
      { path: "folder/added.txt", kind: "untracked" },
      { path: "ignored", kind: "untracked", ignored: true },
    ];
    let scans = 0;
    const status = {
      initialized: true,
      get files() {
        scans++;
        return files;
      },
    };
    let current = { initialized: false };
    const entries = new Map([
      [tracked, files[0]],
      [added, files[1]],
      ["ignored", files[2]],
    ]);
    const getStatusEntry = t.mock.fn((name) => entries.get(name));
    strategy.getCoreRepository = async () => ({
      getStatusSnapshot: () => current,
      ensureStatusSnapshot: async () => (current = status),
      getStatusEntry,
      getDiff: async () => ({ files: [] }),
    });

    assert.deepEqual(await strategy.getDiffsForFilePath(tracked), []);
    assert.deepEqual(globalThis.callArgs(getStatusEntry), [[tracked]]);
    assert.deepEqual(await strategy.getUntrackedFiles(["ignored", added, "gone"]), [added]);
    assert.equal(scans, 0);
    assert.deepEqual(await strategy.getUntrackedFiles(), [added]);
    assert.equal(scans, 1);
  });

  it("keeps exact Git paths when case-folded index entries collide", async () => {
    const tracked = { path: "A.txt", kind: "ordinary" };
    const files = [tracked, { path: "a.txt", kind: "untracked" }];
    strategy.getCoreRepository = async () => ({
      getStatusSnapshot: () => ({ initialized: true, files }),
      getStatusEntry: () => tracked,
    });
    assert.deepEqual(await strategy.getUntrackedFiles(["a.txt", "a.TXT", "A.txt"]), ["a.txt"]);
  });

  it("uses an algorithm-neutral empty endpoint for an unborn staged diff", async () => {
    const repository = {
      getStatusSnapshot: () => ({ initialized: true, head: { unborn: true } }),
    };

    assert.deepEqual(await strategy.diffEndpoints(repository, { staged: true }), {
      from: { type: "empty" },
      to: { type: "index" },
    });
  });

  it("reads stage zero through the explicit index-file API", async (t) => {
    const mockResult = Promise.resolve("index contents\n");
    const getIndexFile = t.mock.fn(() => mockResult);
    strategy.getCoreRepository = () => Promise.resolve({ getIndexFile });

    assert.equal(await strategy.readFileFromIndex("a.txt"), "index contents\n");
    globalThis.assertCalledWith(getIndexFile, "a.txt");
  });

  it("diffs a root commit from empty without assuming an object-id algorithm", async (t) => {
    const sha256 = "a".repeat(64);
    const mockResult2 = Promise.resolve({ schemaVersion: 1, files: [] });
    const getDiff = t.mock.fn(() => mockResult2);
    strategy.getCoreRepository = () =>
      Promise.resolve({
        getCommits: () =>
          Promise.resolve({
            commits: [
              {
                sha: sha256,
                parents: [],
                subject: "root",
                body: "root\n",
                author: { name: "Author", email: "author@example.com", date: new Date(0) },
              },
            ],
          }),
        getDiff,
      });

    await strategy.getCommits({ includePatch: true });

    globalThis.assertCalledWith(getDiff, {
      from: { type: "empty" },
      to: { type: "commit", revision: sha256 },
      maxBytes: 256 * 1024 * 1024,
      detectRenames: false,
      format: "structured",
    });
  });

  it("does not label an unknown revision as an unborn branch", async () => {
    strategy.getCoreRepository = () =>
      Promise.resolve({
        getCommits: () => Promise.resolve({ commits: [] }),
        getStatusSnapshot: () => ({ initialized: true, head: { unborn: false } }),
      });

    assert.equal(await strategy.getCommit("missing"), undefined);
  });

  it("retains the unborn sentinel when HEAD does not exist", async () => {
    strategy.getCoreRepository = () =>
      Promise.resolve({
        getCommits: () => Promise.resolve({ commits: [] }),
        getStatusSnapshot: () => ({ initialized: true, head: { unborn: true } }),
      });

    assert.deepEqual(await strategy.getHeadCommit(), { sha: "", message: "", unbornRef: true });
  });

  it("represents a confirmed missing createBlob source as an absent snapshot", async () => {
    const missing = new Error("unable to read blob source file");
    missing.code = "ERR_GIT_BLOB_SOURCE_MISSING";
    strategy.runRepositoryOperation = () => Promise.reject(missing);

    assert.equal(await strategy.createBlob({ filePath: "gone.txt" }), null);
  });

  it("propagates Git failures without interpreting localized stderr as file absence", async () => {
    const failure = new Error("git hash-object failed");
    failure.code = "ERR_GIT_COMMAND_FAILED";
    failure.stderr = "fatal: « a.txt » : Permission non accordée";
    strategy.runRepositoryOperation = () => Promise.reject(failure);

    await assert.rejects(
      strategy.createBlob({ filePath: "a.txt" }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
  });
});
