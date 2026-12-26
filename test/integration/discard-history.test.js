import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs/promises";
import os from "node:os";
import path from "path";
import DiscardHistory from "../../lib/models/discard-history.js";

describe("DiscardHistory", () => {
  let workdir;

  beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), "git-panel-discard-history-spec-"));
  });

  afterEach(async () => {
    await fs.rm(workdir, { recursive: true, force: true });
  });

  function buildHistory({ createBlob, expandBlobToFile, mergeFile } = {}) {
    return new DiscardHistory(
      createBlob || (async () => "created-sha"),
      expandBlobToFile || (async (filePath) => filePath),
      mergeFile || (async () => ({ conflict: false })),
      workdir,
    );
  }

  it("hashes each file only once while undoing a discarded deletion", async () => {
    await fs.writeFile(path.join(workdir, "a.txt"), "restored");
    const createBlobCalls = [];
    const history = buildHistory({
      createBlob: async ({ filePath }) => {
        createBlobCalls.push(filePath);
        return "sha-after";
      },
    });
    // A discard that restored a deleted file: no before blob, only after.
    history.updateHistory({
      wholeFileHistory: [{ "a.txt": { beforeSha: null, afterSha: "sha-after" } }],
    });

    const { results, dispose } = await history.restoreLastDiscardInTempFiles(() => true);
    try {
      assert.equal(results.length, 1);
      assert.equal(results[0].deleted, true);
      assert.equal(results[0].conflict, false);
      assert.equal(results[0].currentSha, "sha-after");
      assert.deepEqual(createBlobCalls, ["a.txt"]);
    } finally {
      await dispose();
    }
  });

  it("expands the before and after blobs in parallel", async () => {
    const started = [];
    let releaseExpands;
    const expandGate = new Promise((resolve) => (releaseExpands = resolve));
    let signalBothStarted;
    const bothStarted = new Promise((resolve) => (signalBothStarted = resolve));
    const history = buildHistory({
      expandBlobToFile: async (filePath, sha) => {
        started.push(sha);
        if (started.length === 2) signalBothStarted();
        await expandGate;
        return filePath;
      },
    });

    const resultPromise = history.expandBlobsToFilesInTempFolder(
      [{ filePath: "a.txt", beforeSha: "before-sha", afterSha: "after-sha" }],
      workdir,
    );

    // Under the old sequential awaits this never resolves: the first expansion
    // blocks on the gate and the second one never starts.
    await bothStarted;
    assert.deepEqual(started, ["before-sha", "after-sha"]);
    releaseExpands();

    const [{ theirsPath, commonBasePath, resultPath }] = await resultPromise;
    assert.equal(path.basename(theirsPath), "a.txt-before-discard");
    assert.equal(path.basename(commonBasePath), "a.txt-after-discard");
    assert.equal(path.basename(resultPath), "~a.txt-merge-result");
  });

  it("keeps the whole-file store and pop round trip intact", async () => {
    const sourcePath = path.join(workdir, "a.txt");
    await fs.writeFile(sourcePath, "one");
    const history = buildHistory({
      createBlob: async ({ filePath }) =>
        `sha-${await fs.readFile(path.join(workdir, filePath), "utf8")}`,
    });

    const { snapshots, failures } = await history.storeBeforeAndAfterBlobs(
      ["a.txt"],
      () => true,
      (runDiscard) => runDiscard(() => fs.writeFile(sourcePath, "two")),
    );

    assert.deepEqual(failures, []);
    assert.deepEqual(snapshots, { "a.txt": { beforeSha: "sha-one", afterSha: "sha-two" } });
    assert.deepEqual(history.getLastSnapshots(), [
      { filePath: "a.txt", beforeSha: "sha-one", afterSha: "sha-two" },
    ]);
    assert.deepEqual(history.popHistory(), {
      "a.txt": { beforeSha: "sha-one", afterSha: "sha-two" },
    });
    assert.equal(history.hasHistory(), false);
  });

  it("aborts the whole batch when a missing path is recreated after the preimages", async (t) => {
    const missing = path.join(workdir, "missing.txt");
    const modified = path.join(workdir, "modified.txt");
    await fs.writeFile(modified, "user edits");
    const history = buildHistory({
      createBlob: async ({ filePath }) => (filePath === "missing.txt" ? null : "modified-sha"),
    });
    const discard = t.mock.fn();

    await assert.rejects(
      history.storeBeforeAndAfterBlobs(
        ["missing.txt", "modified.txt"],
        async () => {
          await fs.writeFile(missing, "recreated before discard");
          return true;
        },
        (runDiscard) => runDiscard(discard),
      ),
      { code: "ERR_GIT_BLOB_SOURCE_CHANGED" },
    );
    assert.equal(discard.mock.callCount(), 0);
    assert.equal(await fs.readFile(missing, "utf8"), "recreated before discard");
    assert.equal(await fs.readFile(modified, "utf8"), "user edits");
    assert.deepEqual(history.getLastSnapshots(), []);
  });

  it("allows mutation to recheck snapshots after preparing a whole-file discard", async (t) => {
    const sourcePath = path.join(workdir, "modified.txt");
    await fs.writeFile(sourcePath, "original edits");
    const history = buildHistory();
    const discard = t.mock.fn();

    await assert.rejects(
      history.storeBeforeAndAfterBlobs(
        ["modified.txt"],
        () => true,
        async (runDiscard) => {
          await fs.writeFile(sourcePath, "new edits after routing");
          await runDiscard(discard);
        },
      ),
      { code: "ERR_GIT_BLOB_SOURCE_CHANGED" },
    );
    assert.equal(discard.mock.callCount(), 0);
    assert.equal(await fs.readFile(sourcePath, "utf8"), "new edits after routing");
    assert.deepEqual(history.getLastSnapshots(), []);
  });

  it("keeps the verified undo entry when another changed path cannot be snapshotted again", async () => {
    const readable = path.join(workdir, "readable.txt");
    const blocked = path.join(workdir, "blocked.txt");
    await Promise.all([fs.writeFile(readable, "edit one"), fs.writeFile(blocked, "edit two")]);
    const failure = Object.assign(new Error("Cannot read the resulting working copy"), {
      code: "ERR_GIT_BLOB_SOURCE_UNREADABLE",
    });
    let discarded = false;
    const history = buildHistory({
      createBlob: async ({ filePath }) => {
        if (discarded && filePath === "blocked.txt") throw failure;
        return fs.readFile(path.join(workdir, filePath), "utf8");
      },
    });

    const { snapshots, failures } = await history.storeBeforeAndAfterBlobs(
      ["readable.txt", "blocked.txt"],
      () => true,
      (runDiscard) =>
        runDiscard(async () => {
          await Promise.all([
            fs.writeFile(readable, "original one"),
            fs.writeFile(blocked, "original two"),
          ]);
          discarded = true;
        }),
    );

    assert.deepEqual(failures, [failure]);
    assert.deepEqual(snapshots, {
      "readable.txt": { beforeSha: "edit one", afterSha: "original one" },
    });
    assert.deepEqual(history.getLastSnapshots(), [
      { filePath: "readable.txt", beforeSha: "edit one", afterSha: "original one" },
    ]);
  });
});
