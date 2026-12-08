/** @babel */
import fs from "node:fs/promises";
import os from "node:os";
import path from "path";
import DiscardHistory from "../lib/models/discard-history.js";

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
      expect(results.length).toBe(1);
      expect(results[0].deleted).toBe(true);
      expect(results[0].conflict).toBe(false);
      expect(results[0].currentSha).toBe("sha-after");
      expect(createBlobCalls).toEqual(["a.txt"]);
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
    expect(started).toEqual(["before-sha", "after-sha"]);
    releaseExpands();

    const [{ theirsPath, commonBasePath, resultPath }] = await resultPromise;
    expect(path.basename(theirsPath)).toBe("a.txt-before-discard");
    expect(path.basename(commonBasePath)).toBe("a.txt-after-discard");
    expect(path.basename(resultPath)).toBe("~a.txt-merge-result");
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

    expect(failures).toEqual([]);
    expect(snapshots).toEqual({ "a.txt": { beforeSha: "sha-one", afterSha: "sha-two" } });
    expect(history.getLastSnapshots()).toEqual([
      { filePath: "a.txt", beforeSha: "sha-one", afterSha: "sha-two" },
    ]);
    expect(history.popHistory()).toEqual({
      "a.txt": { beforeSha: "sha-one", afterSha: "sha-two" },
    });
    expect(history.hasHistory()).toBe(false);
  });

  it("aborts the whole batch when a missing path is recreated after the preimages", async () => {
    const missing = path.join(workdir, "missing.txt");
    const modified = path.join(workdir, "modified.txt");
    await fs.writeFile(modified, "user edits");
    const history = buildHistory({
      createBlob: async ({ filePath }) => (filePath === "missing.txt" ? null : "modified-sha"),
    });
    const discard = jasmine.createSpy("discard");

    await expectAsync(
      history.storeBeforeAndAfterBlobs(
        ["missing.txt", "modified.txt"],
        async () => {
          await fs.writeFile(missing, "recreated before discard");
          return true;
        },
        (runDiscard) => runDiscard(discard),
      ),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_BLOB_SOURCE_CHANGED" }));
    expect(discard).not.toHaveBeenCalled();
    expect(await fs.readFile(missing, "utf8")).toBe("recreated before discard");
    expect(await fs.readFile(modified, "utf8")).toBe("user edits");
    expect(history.getLastSnapshots()).toEqual([]);
  });

  it("allows mutation to recheck snapshots after preparing a whole-file discard", async () => {
    const sourcePath = path.join(workdir, "modified.txt");
    await fs.writeFile(sourcePath, "original edits");
    const history = buildHistory();
    const discard = jasmine.createSpy("discard");

    await expectAsync(
      history.storeBeforeAndAfterBlobs(
        ["modified.txt"],
        () => true,
        async (runDiscard) => {
          await fs.writeFile(sourcePath, "new edits after routing");
          await runDiscard(discard);
        },
      ),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_BLOB_SOURCE_CHANGED" }));
    expect(discard).not.toHaveBeenCalled();
    expect(await fs.readFile(sourcePath, "utf8")).toBe("new edits after routing");
    expect(history.getLastSnapshots()).toEqual([]);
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

    expect(failures).toEqual([failure]);
    expect(snapshots).toEqual({
      "readable.txt": { beforeSha: "edit one", afterSha: "original one" },
    });
    expect(history.getLastSnapshots()).toEqual([
      { filePath: "readable.txt", beforeSha: "edit one", afterSha: "original one" },
    ]);
  });
});
