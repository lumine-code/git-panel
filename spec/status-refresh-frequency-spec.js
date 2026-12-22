/** @babel */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { Disposable, GitRepository } from "lumine";

import GitPackage from "../lib/git-package.js";
import GitShellOutStrategy from "../lib/git-shell-out-strategy.js";
import Repository from "../lib/models/repository.js";
import WorkdirContext, { createRepoSym } from "../lib/models/workdir-context.js";

async function flush() {
  for (let pass = 0; pass < 30; pass++) await Promise.resolve();
}

describe("status refresh frequency", () => {
  let core, panel, context, observation, watchChanges, watchInvalidations, snapshots, revision;
  const directory = path.resolve("status-refresh-frequency-repository");
  const gitDirectory = path.resolve("status-refresh-frequency-metadata");

  beforeEach(() => {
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
    const lookup = spyOn(lumine.repositories, "getForPath").and.callThrough();
    lookup.withArgs(directory).and.returnValue(core);
    spyOn(lumine.repositories, "add").and.resolveTo({ repository: core, dispose() {} });
    spyOn(lumine.fileWatchClient, "watchDirectory").and.callFake((root) => ({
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
  });

  async function observe({ workspace } = {}) {
    panel = new GitPackage({
      workspace: lumine.workspace,
      project: lumine.project,
      config: lumine.config,
      repositories: lumine.repositories,
      getInitialPaths: () => [],
    });
    const strategy = new GitShellOutStrategy(directory);
    spyOn(strategy, "getCoreRepository").and.resolveTo(core);
    spyOn(strategy, "resolveDotGitDir").and.resolveTo(gitDirectory);
    spyOn(strategy, "resolveCommonGitDir").and.resolveTo(gitDirectory);
    spyOn(strategy, "getConfig").and.resolveTo(null);
    context = panel.contextPool.add(directory, {
      [createRepoSym]: () => new Repository(directory, strategy),
      workspace,
    });
    spyOn(context, "useWorkspaceChangeObserver").and.returnValue(Boolean(workspace));
    observation = panel.contextPool.retain(directory);
    await observation.ready;
    await flush();
    snapshots.length = 0;
  }

  function change(name = "changed.txt") {
    watchChanges.get(directory)([{ action: "modified", path: path.join(directory, name) }]);
  }

  it("does not poll an idle repository", async () => {
    await observe();
    globalThis.advanceClock(60000);
    await flush();

    expect(snapshots.length).toBe(0);
  });

  it("combines separate native event batches into one current status read", async () => {
    await observe();
    for (let batch = 0; batch < 6; batch++) {
      revision++;
      change(`changed-${batch}.txt`);
      await flush();
      globalThis.advanceClock(20);
    }

    expect(snapshots.length).toBe(0);
    globalThis.advanceClock(30);
    await flush();
    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toEqual(jasmine.objectContaining({ status: true, refs: false }));
    expect(core.getStatusSnapshot().head.oid).toBe("6".padStart(40, "0"));
  });

  it("shares a later core watcher notification for the same file event", async () => {
    await observe();
    revision++;
    change();
    await flush();
    core.scheduleStatusSnapshotRefresh();
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(core.getStatusSnapshot().head.oid).toBe("1".padStart(40, "0"));
  });

  it("shares an earlier core watcher notification for the same file event", async () => {
    await observe();
    revision++;
    core.scheduleStatusSnapshotRefresh();
    change();
    await flush();
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(core.getStatusSnapshot().head.oid).toBe("1".padStart(40, "0"));
  });

  it("refreshes only status for a save reported by the workspace observer", async () => {
    let save;
    const buffer = {
      getPath: () => path.join(directory, "changed.txt"),
      onDidSave: (callback) => {
        save = callback;
        return new Disposable();
      },
      onDidReload: () => new Disposable(),
    };
    await observe({
      workspace: {
        observeTextEditorBuffers(callback) {
          return callback(buffer);
        },
      },
    });
    revision++;
    save();
    await flush();
    expect(snapshots).toEqual([]);
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toEqual(jasmine.objectContaining({ status: true, refs: false }));
  });

  it("refreshes status and refs once for a branch changed in external Git metadata", async () => {
    await observe();
    revision++;
    watchChanges.get(gitDirectory)([
      { action: "modified", path: path.join(gitDirectory, "refs", "heads", "main") },
    ]);
    await flush();
    expect(snapshots).toEqual([]);
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toEqual(jasmine.objectContaining({ status: true, refs: true }));
    expect(core.getStatusSnapshot().head.oid).toBe("1".padStart(40, "0"));
    expect(core.getRefsSnapshot().head.oid).toBe("1".padStart(40, "0"));
  });

  it("refreshes only status when external MERGE_HEAD changes", async () => {
    await observe();
    watchChanges.get(gitDirectory)([
      { action: "deleted", path: path.join(gitDirectory, "MERGE_HEAD") },
    ]);
    await flush();
    expect(snapshots).toEqual([]);
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toEqual(jasmine.objectContaining({ status: true, refs: false }));
  });

  it("refreshes both snapshots after the watcher loses continuity", async () => {
    await observe();
    watchInvalidations.get(directory)({ reason: "worker-restart" });
    await flush();
    expect(snapshots).toEqual([]);
    globalThis.advanceClock(150);
    await flush();

    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toEqual(jasmine.objectContaining({ status: true, refs: true }));
  });
});

describe("shared project worktree updates", () => {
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

  it("refreshes a patch with unchanged porcelain and resumes raw observation when coverage ends", async () => {
    jasmine.useRealClock();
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
      spyOn(context, "useWorkspaceChangeObserver").and.returnValue(false);
      lease = context.retainObservation();
      await lease.ready;
      const updates = context.observation.projectWorktreeUpdates;
      expect(await updates.ready).toBeTrue();
      expect(updates.covers({ action: "updated", path: tracked })).toBeTrue();
      expect(
        updates.covers({ action: "updated", path: path.join(directory, ".git", "MERGE_HEAD") }),
      ).toBeFalse();
      expect(
        updates.covers({ action: "renamed", path: tracked, oldPath: tracked + ".old" }),
      ).toBeFalse();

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
      expect(initial.getBuffer().getText()).toContain("first dirty content");
      const shared = spyOn(model, "observeWorktreeUpdates").and.callThrough();
      const raw = spyOn(model, "observeFilesystemChange").and.callThrough();
      const rawForTracked = () =>
        raw.calls.allArgs().some(([events]) => events.some((event) => event.path === tracked));
      fs.writeFileSync(tracked, "shared dirty content\n");
      await globalThis.conditionPromise(() => shared.calls.any(), "the shared Git worktree update");
      const [paths, statusRefresh] = shared.calls.mostRecent().args;
      expect(paths).toEqual(["tracked.txt"]);
      await statusRefresh;
      expect(core.getStatusSnapshot()).toBe(initialSnapshot);
      expect(rawForTracked()).toBeFalse();
      const refreshed = await model.getFilePatchForPath("tracked.txt");
      expect(refreshed.getBuffer().getText()).toContain("shared dirty content");

      lumine.project.removePath(directory);
      expect(updates.covers({ action: "updated", path: tracked })).toBeFalse();
      fs.writeFileSync(tracked, "fallback dirty content\n");
      await globalThis.conditionPromise(rawForTracked, "the fallback Git worktree update");
      const fallback = await model.getFilePatchForPath("tracked.txt");
      expect(fallback.getBuffer().getText()).toContain("fallback dirty content");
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
