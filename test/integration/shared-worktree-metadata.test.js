import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";

import fs from "fs";
import externalGit from "../helpers/external-git.js";
import os from "os";
import path from "path";
import { Disposable } from "lumine";
import { metadataDirectories, relativeMetadataPath } from "../../lib/models/repository-metadata.js";

const requireCurrent = createRequire(import.meta.url);

describe("Shared worktree metadata", () => {
  let Repository, FileSystemChangeObserver, WorkspaceChangeObserver, FOCUS, GitShellOutStrategy;
  let fixture;
  let repository;
  let observer;
  let core;

  beforeEach(() => {
    repository = null;
    observer = null;
    core = null;
    fixture = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-shared-metadata-")),
    );
    // Other suites can unload the package after this file registers its tests.
    // Loading and its lazy Present state must share a registry and FOCUS symbol.
    Repository = requireCurrent("../../lib/models/repository.js").default;
    FileSystemChangeObserver = requireCurrent(
      "../../lib/models/file-system-change-observer.js",
    ).default;
    ({ default: WorkspaceChangeObserver, FOCUS } = requireCurrent(
      "../../lib/models/workspace-change-observer.js",
    ));
    GitShellOutStrategy = requireCurrent("../../lib/git-shell-out-strategy.js").default;
  });

  afterEach(async () => {
    await observer?.destroy();
    repository?.destroy();
    if (core) await lumine.repositories.forget(core);
    await fs.promises.rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const git = (directory, ...args) =>
    externalGit([
      "-C",
      directory,
      "-c",
      "user.name=Shared Metadata Specs",
      "-c",
      "user.email=specs@lumine.invalid",
      ...args,
    ]);

  async function worktree() {
    const main = path.join(fixture, "main");
    const linked = path.join(fixture, "linked");
    fs.mkdirSync(main);
    await git(main, "init", "--initial-branch=main");
    await git(main, "commit", "--allow-empty", "-m", "Initial");
    const initial = (await git(main, "rev-parse", "HEAD")).stdout.trim();
    await git(main, "remote", "add", "origin", "https://example.invalid/old.git");
    await git(main, "update-ref", "refs/remotes/origin/main", initial);
    await git(main, "update-ref", "refs/remotes/origin/next", initial);
    await git(main, "worktree", "add", "--track", "-b", "linked-branch", linked, "origin/main");
    repository = new Repository(linked);
    await repository.getLoadPromise();
    assert.equal(repository.isPresent(), true);
    core = await repository.git.getCoreRepository();
    return { main, linked, initial, common: path.join(main, ".git") };
  }

  it("publishes private and common paths before the repository becomes present", async () => {
    const { common } = await worktree();
    assert.equal(core.getCommonDirectory(), common);
    assert.equal(repository.getCommonDirectoryPath(), common);
    assert.equal(repository.getGitDirectoryPath(), path.join(common, "worktrees", "linked"));
  });

  it("classifies private metadata before its containing shared directory", () => {
    const common = path.join(fixture, "metadata");
    const privateDirectory = path.join(common, "worktrees", "linked");
    const directories = metadataDirectories({
      getGitDirectoryPath: () => privateDirectory,
      getCommonDirectoryPath: () => common,
    });
    assert.equal(relativeMetadataPath(directories, path.join(privateDirectory, "HEAD")), "HEAD");
    assert.equal(relativeMetadataPath(directories, path.join(common, "config")), "config");
    assert.equal(relativeMetadataPath(directories, path.join(`${common}-other`, "config")), null);
    const nested = path.join(privateDirectory, "shared");
    assert.equal(
      relativeMetadataPath([privateDirectory, nested], path.join(nested, "config")),
      "config",
    );
  });

  it(
    "observes external shared refs and config through one common metadata stream",
    { timeout: 15000 },
    async () => {
      const { main, linked, initial, common } = await worktree();
      observer = new FileSystemChangeObserver(repository);
      const changes = [];
      observer.onDidChange((events) => {
        changes.push(...events);
        repository.observeFilesystemChange(events);
      });
      await observer.start();
      assert.equal(observer.currentFileWatcher.path, linked);
      assert.deepEqual(
        observer.currentMetadataWatchers.map(({ path }) => path),
        [common],
      );
      assert.equal((await repository.getLastCommit()).getSha(), initial);
      assert.equal(
        (await repository.getCurrentBranch()).getUpstream().getName(),
        "refs/remotes/origin/main",
      );
      assert.equal(
        (await repository.getRemotes()).withName("origin").fetchUrl,
        "https://example.invalid/old.git",
      );
      assert.equal(
        await repository.getConfig("remote.origin.url"),
        "https://example.invalid/old.git",
      );

      const external = (
        await git(main, "commit-tree", "HEAD^{tree}", "-p", initial, "-m", "External common commit")
      ).stdout.trim();
      await git(main, "update-ref", "refs/heads/linked-branch", external);
      await git(main, "config", "remote.origin.url", "https://example.invalid/new.git");
      await git(main, "config", "branch.linked-branch.merge", "refs/heads/next");
      // Either write can produce the first config event. The tracking update
      // must actually reach the repository snapshot before we check it.
      await globalThis.conditionPromise(
        async () =>
          changes.some(
            ({ path: target }) => target === path.join(common, "refs", "heads", "linked-branch"),
          ) &&
          changes.some(({ path: target }) => target === path.join(common, "config")) &&
          (await repository.getCurrentBranch()).getUpstream().getName() ===
            "refs/remotes/origin/next",
        "shared worktree metadata and the new upstream to be published",
      );

      assert.equal((await repository.getLastCommit()).getSha(), external);
      assert.equal(
        (await repository.getCurrentBranch()).getUpstream().getName(),
        "refs/remotes/origin/next",
      );
      assert.equal(
        (await repository.getRemotes()).withName("origin").fetchUrl,
        "https://example.invalid/new.git",
      );
      assert.equal(
        await repository.getConfig("remote.origin.url"),
        "https://example.invalid/new.git",
      );
    },
  );

  it("ignores other worktrees' private files while accepting common refs and packed refs", async (t) => {
    const { common } = await worktree();
    observer = new WorkspaceChangeObserver(null, null, repository);
    let notify;
    const handle = {
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: (callback) => {
        notify = callback;
        return new Disposable();
      },
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
      dispose() {},
    };
    const watchDirectoryResult = handle;
    const watch = t.mock.method(
      lumine.fileWatchClient,
      "watchDirectory",
      () => watchDirectoryResult,
    );
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    await observer.watchActiveRepositoryGitDirectory();
    assert.deepEqual(globalThis.callArgs(watch), [[common, { recursive: true }]]);
    notify([{ action: "updated", path: path.join(common, "worktrees", "other", "HEAD") }]);
    notify([{ action: "created", path: path.join(common, "refs", "heads", "linked-branch.lock") }]);
    notify([
      { action: "updated", path: path.join(common, "reftable", "tables.list.tmp") },
      { action: "created", path: path.join(common, "reftable", "0001.ref") },
    ]);
    assert.equal(changed.mock.callCount(), 0);
    for (const relative of [
      "config",
      "packed-refs",
      path.join("refs", "heads", "linked-branch"),
      "reftable",
      path.join("reftable", "tables.list"),
    ]) {
      const event = { action: "updated", path: path.join(common, relative) };
      notify([event]);
      assert.deepEqual(changed.mock.calls.at(-1).arguments, [[event]]);
    }
  });

  describe("after the linked worktree is ready", () => {
    let paths;
    beforeEach(
      async () => {
        paths = await worktree();
      },
      { timeout: 15000 },
    );

    it("makes full refresh and focus clear mutable ref/config caches", async (t) => {
      await repository.getCurrentBranch();
      const dirty = t.mock.method(repository.git, "observeRefsChange");
      repository.refresh();
      assert.equal(dirty.mock.callCount(), 1);
      repository.observeFilesystemChange([{ special: FOCUS }]);
      assert.equal(dirty.mock.callCount(), 2);
    });

    for (const relative of ["reftable", path.join("reftable", "tables.list")]) {
      it(`rebuilds mutable HEAD and branch caches on publication at ${relative}`, async () => {
        const { main, initial, common } = paths;
        assert.equal((await repository.getLastCommit()).getSha(), initial);
        assert.ok(!(await repository.getBranches()).getNames().includes("external-branch"));
        const external = (
          await git(main, "commit-tree", "HEAD^{tree}", "-p", initial, "-m", "New backend head")
        ).stdout.trim();
        await git(main, "update-ref", "refs/heads/linked-branch", external);
        await git(main, "branch", "external-branch");
        repository.observeFilesystemChange([
          { action: "updated", path: path.join(common, relative) },
        ]);
        assert.equal((await repository.getLastCommit()).getSha(), external);
        assert.ok((await repository.getBranches()).getNames().includes("external-branch"));
      });
    }
  });

  it("delegates resumed ref freshness to core's snapshot refresh", async (t) => {
    const strategy = new GitShellOutStrategy(fixture);
    const snapshot = { initialized: true };
    const repository = {
      ensureRefsSnapshot: t.mock.fn(() => Promise.resolve(snapshot)),
      refreshRefsSnapshot: t.mock.fn(() => Promise.resolve(snapshot)),
    };
    const getCoreRepositoryResult = repository;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult);
    try {
      assert.equal(await strategy.getRefsSnapshot(), snapshot);
      strategy.observeRefsChange();
      assert.equal(await strategy.getRefsSnapshot(), snapshot);
      assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 1);
    } finally {
      strategy.destroy();
    }
  });

  it("disposes and awaits independent private and common metadata streams", async (t) => {
    const privateDirectory = `${fixture}-private`;
    const common = `${fixture}-common`;
    const handles = new Map();
    let finishCommon;
    const commonClosed = new Promise((resolve) => {
      finishCommon = resolve;
    });
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (directory) => {
      const handle = {
        path: directory,
        ready: Promise.resolve(),
        closed: directory === common ? commonClosed : Promise.resolve(),
        onDidChange: () => new Disposable(),
        onDidInvalidate: () => new Disposable(),
        onDidError: () => new Disposable(),
        dispose: t.mock.fn(),
      };
      handles.set(directory, handle);
      return handle;
    });
    observer = new FileSystemChangeObserver({
      getWorkingDirectoryPath: () => fixture,
      getGitDirectoryPath: () => privateDirectory,
      getCommonDirectoryPath: () => common,
    });
    await observer.start();
    assert.equal(handles.size, 3);
    let closed = false;
    const closing = observer.destroy().then(() => {
      closed = true;
    });
    await Promise.resolve();
    for (const handle of handles.values()) assert.equal(handle.dispose.mock.callCount(), 1);
    assert.equal(closed, false);
    finishCommon();
    await closing;
    assert.deepEqual(observer.currentMetadataWatchers, []);
  });

  it("releases both workspace metadata streams if the common stream fails to arm", async (t) => {
    const privateDirectory = `${fixture}-private`;
    const common = `${fixture}-common`;
    const failure = new Error("Common metadata could not be watched");
    const handles = [];
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (directory) => {
      const handle = {
        ready: directory === common ? Promise.reject(failure) : Promise.resolve(),
        closed: Promise.resolve(),
        onDidChange: () => new Disposable(),
        onDidInvalidate: () => new Disposable(),
        onDidError: () => new Disposable(),
        dispose: t.mock.fn(),
      };
      handles.push(handle);
      return handle;
    });
    observer = new WorkspaceChangeObserver(null, null, {
      getWorkingDirectoryPath: () => fixture,
      getGitDirectoryPath: () => privateDirectory,
      getCommonDirectoryPath: () => common,
    });
    await assert.rejects(
      observer.watchActiveRepositoryGitDirectory(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    for (const handle of handles) assert.equal(handle.dispose.mock.callCount(), 1);
    assert.deepEqual(observer.currentFileWatchers, []);
    assert.equal(observer.currentFileWatcher, null);
  });
});
