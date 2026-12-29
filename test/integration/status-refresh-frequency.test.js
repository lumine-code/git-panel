import { describe, beforeEach, afterEach, it, mock } from "node:test";
import assert from "node:assert/strict";

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { Disposable, GitRepository } from "lumine";

import GitPackage from "../../lib/git-package.js";
import GitTabContainer from "../../lib/containers/git-tab-container.js";
import { createViewModel } from "../helpers/etch.js";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import Repository from "../../lib/models/repository.js";
import WorkdirContext, { createRepoSym } from "../../lib/models/workdir-context.js";

async function flush() {
  for (let pass = 0; pass < 30; pass++) await Promise.resolve();
}

describe("status refresh frequency", () => {
  let core, panel, context, observation, watchChanges, watchInvalidations, snapshots, revision;
  const directory = path.resolve("status-refresh-frequency-repository");
  const gitDirectory = path.resolve("status-refresh-frequency-metadata");

  beforeEach((t) => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    snapshots = [];
    revision = 0;
    watchChanges = new Map();
    watchInvalidations = new Map();
    core = new GitRepository(
      {
        getPath: () => gitDirectory,
        getWorkingDirectory: () => directory,
      },
      {
        gitHostClient: {
          async getSnapshot(_descriptor, request) {
            snapshots.push(request);
            const statusFingerprint = `status-${revision}`;
            const refsFingerprint = `refs-${revision}`;
            return {
              status: !request.status
                ? undefined
                : request.knownFingerprints.status === statusFingerprint
                  ? { fingerprint: statusFingerprint, unchanged: true }
                  : {
                      fingerprint: statusFingerprint,
                      unchanged: false,
                      value: {
                        schemaVersion: 1,
                        generation: request.generations.status,
                        initialized: true,
                        includesIgnored: true,
                        head: {
                          oid: revision.toString(16).padStart(40, "0"),
                          name: "main",
                          unborn: false,
                          detached: false,
                        },
                        upstream: null,
                        files: [],
                        counts: {
                          total: 0,
                          staged: 0,
                          unstaged: 0,
                          conflicted: 0,
                          untracked: 0,
                          ignored: 0,
                        },
                      },
                    },
              refs: !request.refs
                ? undefined
                : request.knownFingerprints.refs === refsFingerprint
                  ? { fingerprint: refsFingerprint, unchanged: true }
                  : {
                      fingerprint: refsFingerprint,
                      value: {
                        schemaVersion: 1,
                        generation: request.generations.refs,
                        initialized: true,
                        head: { oid: revision.toString(16).padStart(40, "0"), name: "main" },
                        branches: [],
                        remoteBranches: [],
                        tags: [],
                        remotes: [],
                        worktrees: [],
                      },
                    },
            };
          },
        },
      },
    );
    // The editor resolves its own workspace root during teardown while the
    // spy is still installed. Only the fixture belongs to this repository.
    const lookup = lumine.repositories.getForPath.bind(lumine.repositories);
    t.mock.method(lumine.repositories, "getForPath", (candidate, ...args) =>
      candidate === directory ? core : lookup(candidate, ...args),
    );
    const addResult = { repository: core, dispose() {} };
    t.mock.method(lumine.repositories, "add", async () => addResult);
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (root) => ({
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: (callback) => {
        watchChanges.set(root, callback);
        return new Disposable();
      },
      onDidInvalidate: (callback) => {
        watchInvalidations.set(root, callback);
        return new Disposable();
      },
      onDidError: () => new Disposable(),
      dispose() {},
    }));
  });

  afterEach(async () => {
    observation?.dispose();
    await context?.destroy();
    await panel?.deactivate();
    core?.destroy();
    await flush();
    observation = context = panel = null;
    mock.timers.reset();
  });

  async function observe(t, { workspace } = {}) {
    panel = new GitPackage({
      workspace: lumine.workspace,
      project: lumine.project,
      config: lumine.config,
      repositories: lumine.repositories,
      getInitialPaths: () => [],
    });
    const strategy = new GitShellOutStrategy(directory);
    const getCoreRepositoryResult = core;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult);
    const resolveDotGitDirResult = gitDirectory;
    t.mock.method(strategy, "resolveDotGitDir", async () => resolveDotGitDirResult);
    const resolveCommonGitDirResult = gitDirectory;
    t.mock.method(strategy, "resolveCommonGitDir", async () => resolveCommonGitDirResult);
    t.mock.method(strategy, "getConfig", async () => null);
    context = panel.contextPool.add(directory, {
      [createRepoSym]: () => new Repository(directory, strategy),
      workspace,
    });
    const useWorkspaceChangeObserverResult = Boolean(workspace);
    t.mock.method(context, "useWorkspaceChangeObserver", () => useWorkspaceChangeObserverResult);
    observation = panel.contextPool.retain(directory);
    await observation.ready;
    await flush();
    snapshots.length = 0;
  }

  function change(name = "changed.txt") {
    watchChanges.get(directory)([{ action: "modified", path: path.join(directory, name) }]);
  }

  it("does not poll an idle repository", async (t) => {
    await observe(t);
    mock.timers.tick(60000);
    await flush();

    assert.equal(snapshots.length, 0);
  });

  it("combines separate native event batches into one current status read", async (t) => {
    await observe(t);
    for (let batch = 0; batch < 6; batch++) {
      revision++;
      change(`changed-${batch}.txt`);
      await flush();
      mock.timers.tick(20);
    }

    assert.equal(snapshots.length, 0);
    mock.timers.tick(30);
    await flush();
    assert.equal(snapshots.length, 1);
    assert.partialDeepStrictEqual(snapshots[0], { status: true, refs: false });
    assert.equal(core.getStatusSnapshot().head.oid, "6".padStart(40, "0"));
  });

  it("shares a later core watcher notification for the same file event", async (t) => {
    await observe(t);
    revision++;
    change();
    await flush();
    core.scheduleStatusSnapshotRefresh();
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.equal(core.getStatusSnapshot().head.oid, "1".padStart(40, "0"));
  });

  it("shares an earlier core watcher notification for the same file event", async (t) => {
    await observe(t);
    revision++;
    core.scheduleStatusSnapshotRefresh();
    change();
    await flush();
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.equal(core.getStatusSnapshot().head.oid, "1".padStart(40, "0"));
  });

  it("refreshes only status for a save reported by the workspace observer", async (t) => {
    let save;
    const buffer = {
      getPath: () => path.join(directory, "changed.txt"),
      onDidSave: (callback) => {
        save = callback;
        return new Disposable();
      },
      onDidReload: () => new Disposable(),
    };
    await observe(t, {
      workspace: {
        observeTextEditorBuffers(callback) {
          return callback(buffer);
        },
      },
    });
    revision++;
    save();
    await flush();
    assert.deepEqual(snapshots, []);
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.partialDeepStrictEqual(snapshots[0], { status: true, refs: false });
  });

  it("refreshes status and refs once for a branch changed in external Git metadata", async (t) => {
    await observe(t);
    revision++;
    watchChanges.get(gitDirectory)([
      { action: "modified", path: path.join(gitDirectory, "refs", "heads", "main") },
    ]);
    await flush();
    assert.deepEqual(snapshots, []);
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.partialDeepStrictEqual(snapshots[0], { status: true, refs: true });
    assert.equal(core.getStatusSnapshot().head.oid, "1".padStart(40, "0"));
    assert.equal(core.getRefsSnapshot().head.oid, "1".padStart(40, "0"));
  });

  it("refreshes only status when external MERGE_HEAD changes", async (t) => {
    await observe(t);
    watchChanges.get(gitDirectory)([
      { action: "deleted", path: path.join(gitDirectory, "MERGE_HEAD") },
    ]);
    await flush();
    assert.deepEqual(snapshots, []);
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.partialDeepStrictEqual(snapshots[0], { status: true, refs: false });
  });

  it("refreshes both snapshots after the watcher loses continuity", async (t) => {
    await observe(t);
    watchInvalidations.get(directory)({ reason: "worker-restart" });
    await flush();
    assert.deepEqual(snapshots, []);
    mock.timers.tick(150);
    await flush();

    assert.equal(snapshots.length, 1);
    assert.partialDeepStrictEqual(snapshots[0], { status: true, refs: true });
  });
});

describe("shared project worktree updates", () => {
  it("confirms rewritten text, binary and extensionless files in one Git read", async (t) => {
    const directory = await globalThis.createTempDirectory("git-panel-rewrite-");
    const core = await lumine.repositories.initialize(directory, { initialBranch: "main" });
    const model = new Repository(directory);
    t.after(async () => {
      model.destroy();
      await lumine.repositories.forget(core);
    });
    await model.getLoadPromise();
    const originals = {
      Makefile: "all: build\n",
      "data.bin": Buffer.from([0, 1, 2, 255]),
      "report.tex": "original text\n",
    };
    const write = (name, contents) => fs.writeFileSync(path.join(directory, name), contents);
    for (const [name, contents] of Object.entries(originals)) write(name, contents);
    await model.stageFiles(Object.keys(originals));
    const tab = createViewModel(GitTabContainer, { repository: model });
    const read = () => tab.fetchSnapshot(model);
    const initial = await read();
    assert.deepEqual(initial.unstagedChanges, []);

    fs.unlinkSync(path.join(directory, "Makefile"));
    write("data.bin", Buffer.from([0]));
    write("report.tex", "");
    const refresh = core.refreshStatusSnapshot.bind(core);
    assert.equal((await refresh()).counts.unstaged, 3);
    for (const [name, contents] of Object.entries(originals)) write(name, contents);
    const checks = t.mock.method(core, "refreshStatusSnapshot");
    const restored = await read();
    assert.deepEqual(restored.unstagedChanges, []);
    assert.deepEqual(restored.stagedChanges, initial.stagedChanges);
    assert.equal(checks.mock.callCount(), 1);

    write("report.tex", "revised text\n");
    await refresh();
    assert.deepEqual((await read()).unstagedChanges, [
      { filePath: "report.tex", status: "modified" },
    ]);
    assert.equal(checks.mock.callCount(), 2);
    write("extra.txt", "untracked");
    await refresh();
    assert.deepEqual((await read()).unstagedChanges, [
      { filePath: "extra.txt", status: "added" },
      { filePath: "report.tex", status: "modified" },
    ]);
    assert.equal(checks.mock.callCount(), 2);
  });

  async function removeFixture(directory, temporary) {
    const resolved = fs.realpathSync.native(directory);
    if (
      path.dirname(resolved) !== temporary ||
      !path.basename(resolved).startsWith("git-panel-worktree-update-") ||
      fs.lstatSync(directory).isSymbolicLink()
    )
      throw new Error("Unsafe Git worktree fixture cleanup");
    // Let pending Windows file notifications finish while the fixture is removed.
    await fs.promises.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  it("refreshes a patch with unchanged porcelain and resumes raw observation when coverage ends", async (t) => {
    const temporary = fs.realpathSync.native(os.tmpdir());
    const directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporary, "git-panel-worktree-update-")),
    );
    const tracked = path.join(directory, "tracked.txt");
    const run = (...args) =>
      execFileSync("git", ["-C", directory, ...args], { windowsHide: true, stdio: "ignore" });
    const roots = lumine.project.getPaths();
    let context, lease, core;
    try {
      run("init", "--initial-branch=main");
      fs.writeFileSync(tracked, "base\n");
      run("add", "tracked.txt");
      run(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "base",
      );
      lumine.project.setPaths([directory]);
      await lumine.project.getWatcherPromise(directory);
      core = await lumine.repositories.resolveForPath(directory);
      context = new WorkdirContext(directory, { workspace: lumine.workspace });
      t.mock.method(context, "useWorkspaceChangeObserver", () => false);
      lease = context.retainObservation();
      await lease.ready;
      const updates = context.observation.projectWorktreeUpdates;
      assert.equal(await updates.ready, true);
      assert.equal(updates.covers({ action: "updated", path: tracked }), true);
      assert.equal(
        updates.covers({ action: "updated", path: path.join(directory, ".git", "MERGE_HEAD") }),
        false,
      );
      assert.equal(
        updates.covers({ action: "renamed", path: tracked, oldPath: tracked + ".old" }),
        false,
      );

      const model = context.getRepository();
      // FSEvents can retain a creation flag on the first write seen by a
      // recursive watch. Establish the dirty baseline on both live streams
      // before asserting how the next, ordinary update is routed.
      const observed = new Set();
      const record = (stream) => (events) => {
        if (events.some((event) => event.path === tracked)) observed.add(stream);
      };
      const projectChange = lumine.project.onDidChangeFiles(record("project"));
      const rawChange = context.observer.currentFileWatcher.onDidChange(record("raw"));
      try {
        fs.writeFileSync(tracked, "first dirty content\n");
        await globalThis.conditionPromise(
          () => observed.size === 2,
          "both Git watchers to observe the initial dirty file",
        );
        await core.refreshStatusSnapshot();
      } finally {
        projectChange.dispose();
        rawChange.dispose();
      }
      const initialSnapshot = core.getStatusSnapshot();
      const initial = await model.getFilePatchForPath("tracked.txt");
      assert.ok(initial.getBuffer().getText().includes("first dirty content"));
      const shared = t.mock.method(model, "observeWorktreeUpdates");
      const raw = t.mock.method(model, "observeFilesystemChange");
      const rawForTracked = () =>
        globalThis.callArgs(raw).some(([events]) => events.some((event) => event.path === tracked));
      fs.writeFileSync(tracked, "shared dirty content\n");
      await globalThis.conditionPromise(
        () => shared.mock.callCount() > 0,
        "the shared Git worktree update",
      );
      const [paths, statusRefresh] = shared.mock.calls.at(-1).arguments;
      assert.deepEqual(paths, ["tracked.txt"]);
      await statusRefresh;
      assert.equal(core.getStatusSnapshot(), initialSnapshot);
      assert.equal(rawForTracked(), false);
      const refreshed = await model.getFilePatchForPath("tracked.txt");
      assert.ok(refreshed.getBuffer().getText().includes("shared dirty content"));

      lumine.project.removePath(directory);
      assert.equal(updates.covers({ action: "updated", path: tracked }), false);
      fs.writeFileSync(tracked, "fallback dirty content\n");
      await globalThis.conditionPromise(rawForTracked, "the fallback Git worktree update");
      const fallback = await model.getFilePatchForPath("tracked.txt");
      assert.ok(fallback.getBuffer().getText().includes("fallback dirty content"));
    } finally {
      lease?.dispose();
      await context?.destroy();
      lumine.project.setPaths(roots);
      if (core) lumine.repositories.forget(core);
      await lumine.fileWatchClient.settlePendingTeardown();
      await removeFixture(directory, temporary);
    }
  });
});
