import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";

describe("Git repository endpoints", () => {
  let strategy;

  beforeEach(() => {
    strategy = new GitShellOutStrategy("/repo");
  });

  afterEach(() => {
    strategy.destroy();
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
    assert.ok(getIndexFile.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["a.txt"])));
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

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        getDiff.mock.calls,
        [
          {
            from: { type: "empty" },
            to: { type: "commit", revision: sha256 },
            maxBytes: 256 * 1024 * 1024,
            detectRenames: false,
            format: "structured",
          },
        ],
      ),
    );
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
