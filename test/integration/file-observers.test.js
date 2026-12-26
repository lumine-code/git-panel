import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import fs from "fs";
import externalGit from "../helpers/external-git.js";
import os from "os";
import path from "path";
import { Disposable, Emitter } from "lumine";
import FileSystemChangeObserver from "../../lib/models/file-system-change-observer.js";
import WorkspaceChangeObserver from "../../lib/models/workspace-change-observer.js";
import Repository from "../../lib/models/repository.js";

describe("file observation for repository state", () => {
  let directory, observer;
  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "git-observer-")));
    observer = new FileSystemChangeObserver({ getWorkingDirectoryPath: () => directory });
  });
  afterEach(async () => {
    await observer.destroy();
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });
  it("delivers native changes after ready and releases the subscription on destroy", async () => {
    const events = [];
    observer.onDidChange((batch) => events.push(...batch));
    const firstStart = observer.start();
    assert.equal(observer.start(), firstStart);
    await firstStart;
    const filePath = path.join(directory, "outside.txt");
    fs.writeFileSync(filePath, "outside");
    await globalThis.conditionPromise(() => events.some((event) => event.path === filePath));
    await observer.destroy();
    assert.equal(observer.isStarted(), false);
    assert.equal(observer.currentFileWatcher, null);
  });
  it("invalidates repository state when the watch stream loses continuity", async (t) => {
    let invalidate;
    const handle = {
      path: directory,
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: (callback) => {
        invalidate = callback;
        return new Disposable();
      },
      onDidError: () => new Disposable(),
      dispose() {},
    };
    const watchDirectoryResult = handle;
    t.mock.method(lumine.fileWatchClient, "watchDirectory", () => watchDirectoryResult);
    const changed = t.mock.fn();
    observer.onDidInvalidate(changed);
    await observer.start();
    invalidate({ path: directory, reason: "worker-restart", generation: 2 });
    assert.equal(changed.mock.callCount(), 1);
  });

  function fakeWatcher(
    t,
    directoryPath,
    { ready = Promise.resolve(), closed = Promise.resolve() } = {},
  ) {
    const callbacks = {};
    const handle = {
      path: directoryPath,
      ready,
      closed,
      onDidChange: (callback) => {
        callbacks.change = callback;
        return new Disposable();
      },
      onDidInvalidate: (callback) => {
        callbacks.invalidate = callback;
        return new Disposable();
      },
      onDidError: () => new Disposable(),
      dispose: t.mock.fn(),
    };
    return { handle, callbacks };
  }

  it("uses one recursive watcher when the Git directory is inside the working directory", async (t) => {
    const { handle } = fakeWatcher(t, directory);
    const watchDirectoryResult2 = handle;
    const watch = t.mock.method(
      lumine.fileWatchClient,
      "watchDirectory",
      () => watchDirectoryResult2,
    );
    observer.repository.getGitDirectoryPath = () => path.join(directory, ".git");

    await observer.start();

    assert.deepEqual(
      watch.mock.calls.map((call) => call.arguments),
      [[directory, { recursive: true }]],
    );
    assert.equal(observer.currentFileWatcher, handle);
  });

  it("filters metadata relative to an arbitrarily named Git directory inside the root", async (t) => {
    const gitDirectory = path.join(directory, "metadata");
    observer.repository.getGitDirectoryPath = () => gitDirectory;
    const { handle, callbacks } = fakeWatcher(t, directory);
    const watchDirectoryResult3 = handle;
    const watch = t.mock.method(
      lumine.fileWatchClient,
      "watchDirectory",
      () => watchDirectoryResult3,
    );
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    await observer.start();

    callbacks.change([{ action: "modified", path: path.join(gitDirectory, "objects", "HEAD") }]);
    assert.equal(changed.mock.callCount(), 0);

    const refEvent = {
      action: "modified",
      path: path.join(gitDirectory, "refs", "heads", "main"),
    };
    callbacks.change([refEvent]);
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[[refEvent]]],
    );
    assert.equal(watch.mock.callCount(), 1);
  });

  it("disposes and awaits both streams when the Git directory is outside the working directory", async (t) => {
    const gitDirectory = `${directory}-metadata`;
    observer.repository.getGitDirectoryPath = () => gitDirectory;
    let finishMetadataClose;
    const metadataClosed = new Promise((resolve) => (finishMetadataClose = resolve));
    const root = fakeWatcher(t, directory);
    const metadata = fakeWatcher(t, gitDirectory, { closed: metadataClosed });
    const watch = t.mock.method(lumine.fileWatchClient, "watchDirectory", (directoryPath) =>
      directoryPath === directory ? root.handle : metadata.handle,
    );
    const invalidated = t.mock.fn();
    observer.onDidInvalidate(invalidated);
    await observer.start();
    assert.deepEqual(
      watch.mock.calls.map((call) => call.arguments),
      [
        [directory, { recursive: true }],
        [gitDirectory, { recursive: true }],
      ],
    );
    assert.equal(observer.currentFileWatcher, root.handle);

    metadata.callbacks.invalidate({ reason: "worker-restart" });
    assert.equal(invalidated.mock.callCount(), 1);

    let completed = false;
    const teardown = observer.destroy().then(() => (completed = true));
    await Promise.resolve();
    assert.equal(root.handle.dispose.mock.callCount(), 1);
    assert.equal(metadata.handle.dispose.mock.callCount(), 1);
    assert.equal(completed, false);
    finishMetadataClose();
    await teardown;
    assert.equal(observer.currentFileWatcher, null);
  });

  it("disposes both streams while metadata arming is pending and never starts after destroy", async (t) => {
    const gitDirectory = `${directory}-metadata`;
    observer.repository.getGitDirectoryPath = () => gitDirectory;
    let finishMetadataReady;
    const metadataReady = new Promise((resolve) => (finishMetadataReady = resolve));
    const root = fakeWatcher(t, directory);
    const metadata = fakeWatcher(t, gitDirectory, { ready: metadataReady });
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (directoryPath) =>
      directoryPath === directory ? root.handle : metadata.handle,
    );

    const starting = observer.start();
    await observer.destroy();
    assert.equal(root.handle.dispose.mock.callCount(), 1);
    assert.equal(metadata.handle.dispose.mock.callCount(), 1);
    assert.equal(observer.isStarted(), false);

    finishMetadataReady();
    await starting;
    assert.equal(observer.isStarted(), false);
    assert.equal(observer.currentFileWatcher, null);
    assert.equal(observer.currentGitDirectoryWatcher, null);
  });

  it("releases both streams when the metadata watcher fails to arm", async (t) => {
    const gitDirectory = `${directory}-metadata`;
    observer.repository.getGitDirectoryPath = () => gitDirectory;
    const failure = new Error("Metadata watch failed");
    const root = fakeWatcher(t, directory);
    const metadata = fakeWatcher(t, gitDirectory, { ready: Promise.reject(failure) });
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (directoryPath) =>
      directoryPath === directory ? root.handle : metadata.handle,
    );

    await assert.rejects(
      observer.start(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );

    assert.equal(root.handle.dispose.mock.callCount(), 1);
    assert.equal(metadata.handle.dispose.mock.callCount(), 1);
    assert.equal(observer.currentFileWatcher, null);
    assert.equal(observer.currentGitDirectoryWatcher, null);
    assert.equal(observer.isStarted(), false);
  });

  it("releases the root stream when creating the metadata watcher throws", async (t) => {
    const gitDirectory = `${directory}-metadata`;
    observer.repository.getGitDirectoryPath = () => gitDirectory;
    const failure = new Error("Metadata watch failed");
    const root = fakeWatcher(t, directory);
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (directoryPath) => {
      if (directoryPath === directory) return root.handle;
      throw failure;
    });

    await assert.rejects(
      observer.start(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );

    assert.equal(root.handle.dispose.mock.callCount(), 1);
    assert.equal(observer.currentFileWatcher, null);
    assert.equal(observer.isStarted(), false);
  });

  it(
    "receives external commits from a real separate Git directory",
    { timeout: 15000 },
    async () => {
      const workingDirectory = path.join(directory, "worktree");
      const gitDirectory = path.join(directory, "metadata");
      fs.mkdirSync(workingDirectory);
      const git = (...args) =>
        externalGit([
          "-C",
          workingDirectory,
          "-c",
          "user.name=Git Observer Specs",
          "-c",
          "user.email=specs@lumine.invalid",
          ...args,
        ]);
      await git("init", "--initial-branch=main", "--separate-git-dir", gitDirectory);
      const filePath = path.join(workingDirectory, "a.txt");
      fs.writeFileSync(filePath, "first\n");
      await git("add", "a.txt");
      await git("commit", "-m", "First commit");
      await observer.destroy();
      observer = new FileSystemChangeObserver({
        getWorkingDirectoryPath: () => workingDirectory,
        getGitDirectoryPath: () => gitDirectory,
      });
      const panelRepository = new Repository(workingDirectory);
      const events = [];
      observer.onDidChange((batch) => {
        events.push(...batch);
        panelRepository.observeFilesystemChange(batch);
      });
      let coreRepository;
      try {
        await panelRepository.getLoadPromise();
        coreRepository = lumine.repositories.getForPath(workingDirectory);
        assert.equal((await panelRepository.getLastCommit()).getMessageSubject(), "First commit");
        await observer.start();

        fs.writeFileSync(filePath, "second\n");
        await git("add", "a.txt");
        await git("commit", "-m", "Second commit");

        const refPath = path.join(gitDirectory, "refs", "heads", "main");
        await globalThis.conditionPromise(() => events.some((event) => event.path === refPath));
        assert.equal(
          events.some((event) => event.path === path.join(gitDirectory, "index")),
          true,
        );
        assert.equal((await panelRepository.getLastCommit()).getMessageSubject(), "Second commit");
      } finally {
        await observer.destroy();
        panelRepository.destroy();
        if (coreRepository) lumine.repositories.forget(coreRepository);
      }
    },
  );
  it(
    "receives HEAD changes from a linked worktree's private Git directory",
    { timeout: 15000 },
    async () => {
      const mainDirectory = path.join(directory, "main");
      const linkedDirectory = path.join(directory, "linked");
      fs.mkdirSync(mainDirectory);
      const git = (cwd, ...args) =>
        externalGit([
          "-C",
          cwd,
          "-c",
          "user.name=Git Observer Specs",
          "-c",
          "user.email=specs@lumine.invalid",
          ...args,
        ]);
      await git(mainDirectory, "init", "--initial-branch=main");
      fs.writeFileSync(path.join(mainDirectory, "a.txt"), "first\n");
      await git(mainDirectory, "add", "a.txt");
      await git(mainDirectory, "commit", "-m", "First commit");
      await git(mainDirectory, "worktree", "add", "-b", "feature", linkedDirectory);
      const result = await git(linkedDirectory, "rev-parse", "--absolute-git-dir");
      const gitDirectory = path.normalize(result.stdout.trim());
      await observer.destroy();
      observer = new FileSystemChangeObserver({
        getWorkingDirectoryPath: () => linkedDirectory,
        getGitDirectoryPath: () => gitDirectory,
      });
      const events = [];
      observer.onDidChange((batch) => events.push(...batch));
      await observer.start();

      await git(linkedDirectory, "switch", "-c", "changed");

      const headPath = path.join(gitDirectory, "HEAD");
      await globalThis.conditionPromise(() => events.some((event) => event.path === headPath));
    },
  );
});

describe("workspace observation for repository state", () => {
  let workingDirectory, gitDirectory, observer;

  beforeEach(() => {
    workingDirectory = path.join(os.tmpdir(), "git-workspace-observer-repo");
    gitDirectory = path.join(workingDirectory, ".git");
    observer = new WorkspaceChangeObserver(new EventTarget(), lumine.workspace, {
      getWorkingDirectoryPath: () => workingDirectory,
      getGitDirectoryPath: () => gitDirectory,
    });
  });

  afterEach(async () => {
    await observer.destroy();
  });

  function observeBuffer(initialPath) {
    let filePath = initialPath;
    const events = new Emitter();
    const subscription = observer.observeBuffer({
      getPath: () => filePath,
      onDidSave: (callback) => events.on("save", callback),
      onDidReload: (callback) => events.on("reload", callback),
    });
    observer.disposables.add(subscription);
    return {
      save: (newPath = filePath) => {
        filePath = newPath;
        events.emit("save");
      },
      reload: () => events.emit("reload"),
      destroy: () => subscription.dispose(),
    };
  }

  async function observeMetadata(t) {
    let onChange;
    const handle = {
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: (callback) => {
        onChange = callback;
        return new Disposable();
      },
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
      dispose() {},
    };
    const watchDirectoryResult4 = handle;
    const watch = t.mock.method(
      lumine.fileWatchClient,
      "watchDirectory",
      () => watchDirectoryResult4,
    );
    await observer.watchActiveRepositoryGitDirectory();
    assert.deepEqual(
      watch.mock.calls.map((call) => call.arguments),
      [[gitDirectory, { recursive: true }]],
    );
    return onChange;
  }

  it("reports changes to watched Git metadata", async (t) => {
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const notify = await observeMetadata(t);

    for (const relativePath of [
      "HEAD",
      "MERGE_HEAD",
      "index",
      "config",
      path.join("refs", "heads", "main"),
    ]) {
      const event = { action: "modified", path: path.join(gitDirectory, relativePath) };
      notify([event]);
      assert.deepEqual(changed.mock.calls.at(-1).arguments, [[event]]);
    }
    assert.equal(changed.mock.callCount(), 5);
  });

  it("observes refs relative to a separate Git directory with an arbitrary name", async (t) => {
    gitDirectory = path.join(os.tmpdir(), "repository-metadata");
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const notify = await observeMetadata(t);
    const event = {
      action: "renamed",
      path: path.join(gitDirectory, "refs", "heads", "new-name"),
      oldPath: path.join(gitDirectory, "refs", "heads", "old-name"),
    };

    notify([event]);

    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[[event]]],
    );
  });

  it("ignores metadata lookalikes below objects and outside the chosen Git directory", async (t) => {
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const notify = await observeMetadata(t);

    notify([
      { action: "modified", path: path.join(gitDirectory, "objects", "HEAD") },
      { action: "modified", path: path.join(`${gitDirectory}-other`, "HEAD") },
    ]);

    assert.equal(changed.mock.callCount(), 0);
  });

  it("matches repository path boundaries rather than directory name substrings", () => {
    assert.equal(
      observer.activeRepositoryContainsPath(path.join(workingDirectory, "file.txt")),
      true,
    );
    assert.equal(
      observer.activeRepositoryContainsPath(path.join(`${workingDirectory}-other`, "file.txt")),
      false,
    );
    assert.equal(observer.activeRepositoryContainsPath(null), false);
  });

  it("reports the final path once when the last editor closes a retained buffer", async (t) => {
    const first = await lumine.workspace.open();
    const buffer = first.getBuffer().retain();
    const second = first.copy();
    lumine.workspace.paneForItem(first).splitRight({ items: [second] });
    const oldPath = path.join(workingDirectory, "first.txt");
    const newPath = path.join(workingDirectory, "renamed.txt");
    const getPathResult = oldPath;
    const getPath = t.mock.method(buffer, "getPath", () => getPathResult);
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    t.mock.method(observer, "watchActiveRepositoryGitDirectory", async () => {});
    const observe = t.mock.method(observer, "observeBuffer");
    let reopened;
    try {
      await observer.start();
      const subscriptions = () =>
        observe.mock.calls.filter(({ arguments: args }) => args[0] === buffer);
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(subscriptions()),
        1,
      );
      const lease = subscriptions()[0].result;
      first.destroy();
      assert.equal(lease.disposed, false);
      assert.equal(changed.mock.callCount(), 0);

      const mockResult = newPath;
      getPath.mock.mockImplementation(() => mockResult);
      second.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(lease.disposed, true);
      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [[[{ action: "renamed", path: newPath, oldPath }]]],
      );

      reopened = lumine.workspace.buildTextEditor({ buffer });
      lumine.workspace.getActivePane().addItem(reopened);
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(subscriptions()),
        2,
      );
      reopened.destroy();
      assert.equal(changed.mock.callCount(), 2);
      assert.deepEqual(changed.mock.calls.at(-1).arguments, [
        [{ action: "modified", path: newPath }],
      ]);
    } finally {
      reopened?.destroy();
      first.destroy();
      second.destroy();
      buffer.release();
    }
    assert.equal(changed.mock.callCount(), 2);
  });

  it("releases the buffer silently when the repository observer stops", async (t) => {
    const report = t.mock.method(observer, "didChange", () => {});
    const buffer = observeBuffer(path.join(workingDirectory, "file.txt"));
    await observer.destroy();
    buffer.save();
    buffer.reload();
    buffer.destroy();
    assert.equal(report.mock.callCount(), 0);
  });

  it("does not invalidate a repository for saves in a sibling with a shared name prefix", (t) => {
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const buffer = observeBuffer(path.join(`${workingDirectory}-other`, "file.txt"));

    buffer.save();
    buffer.reload();
    buffer.destroy();

    assert.equal(changed.mock.callCount(), 0);
  });

  it("reports a rename out of the repository once and ignores later saves outside it", (t) => {
    const oldPath = path.join(workingDirectory, "file.txt");
    const newPath = path.join(os.tmpdir(), "another-repository", "file.txt");
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const buffer = observeBuffer(oldPath);

    buffer.save(newPath);
    buffer.save();

    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[[{ action: "renamed", path: newPath, oldPath }]]],
    );
  });

  it("reports a rename into the repository from its prior buffer path", (t) => {
    const oldPath = path.join(`${workingDirectory}-other`, "file.txt");
    const newPath = path.join(workingDirectory, "file.txt");
    const changed = t.mock.fn();
    observer.onDidChange(changed);
    const buffer = observeBuffer(oldPath);

    buffer.save(newPath);

    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[[{ action: "renamed", path: newPath, oldPath }]]],
    );
  });

  it("reports the prior repository path when a buffer loses its path", (t) => {
    const oldPath = path.join(workingDirectory, "file.txt");
    const changed = t.mock.fn();
    t.mock.method(observer.logger, "isEnabled", () => true);
    observer.onDidChange(changed);
    const buffer = observeBuffer(oldPath);

    buffer.save(null);
    buffer.save();
    buffer.destroy();

    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[[{ action: "renamed", path: null, oldPath }]]],
    );
  });
});
