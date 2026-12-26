import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createRequire } from "node:module";
import fs from "fs";
import externalGit from "../helpers/external-git.js";
import os from "os";
import path from "path";
import { Disposable } from "lumine";

import GitTabContainer from "../../lib/containers/git-tab-container.js";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import ModelObserver from "../../lib/models/model-observer.js";
import Repository from "../../lib/models/repository.js";
import WorkdirContext from "../../lib/models/workdir-context.js";
import { Keys } from "../../lib/models/repository-states/cache/keys.js";
import ObserveModel from "../../lib/views/observe-model.js";
import { createViewHost, createViewModel, h } from "../helpers/etch.js";

const require = createRequire(import.meta.url);

// Git workers and debounced filesystem refreshes both need real event-loop time.
async function waitUntil(check, timeout = 4000) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (performance.now() < deadline);
  throw new Error("Condition was not met");
}

describe("Lumine Git transport", () => {
  it("reads effective Git config without a repository", async (t) => {
    const addResult = Promise.resolve(null);
    t.mock.method(lumine.repositories, "add", () => addResult);
    const executeGit = t.mock.method(lumine.repositories, "executeGit", (args) => {
      const configured = args[args.length - 1] === "user.name";
      return Promise.resolve({
        stdout: configured ? "Global Author\0" : "",
        stderr: "",
        exitCode: configured ? 0 : 1,
      });
    });
    const strategy = new GitShellOutStrategy(path.parse(process.cwd()).root);

    try {
      assert.equal(await strategy.getConfig("user.name"), "Global Author");
      assert.deepEqual(executeGit.mock.calls.at(-1).arguments[0].slice(-4), [
        "config",
        "-z",
        "--get",
        "user.name",
      ]);
      assert.equal(await strategy.getConfig("identity.not-configured"), null);
    } finally {
      strategy.destroy();
    }
  });

  it("provides only navigation through the Git panel service", () => {
    const loaded = require("../../lib/panel-service");
    const createPanelService = loaded.default || loaded;
    const service = createPanelService({
      openGitTab: () => "git",
    });
    assert.deepEqual(Object.keys(service), ["openGitTab"]);
    assert.equal(service.openGitTab(), "git");
  });

  it("stages through the panel repository model and its composite strategy proxy", async () => {
    // The model wraps strategies in the firstImplementer Proxy, so `this`
    // inside delegated operations is the proxy rather than the strategy.
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-model-stage-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "panel\n");
      await panelRepository.stageFiles(["a.txt"]);
      const statuses = await panelRepository.getStatusesForChangedFiles();
      assert.equal(statuses.stagedFiles["a.txt"], "added");
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("undoes the last commit and restages its files", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-undo-commit-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      await panelRepository.setConfig("user.name", "Lumine Specs");
      await panelRepository.setConfig("user.email", "specs@lumine.invalid");

      fs.writeFileSync(path.join(workingDirectory, "first.txt"), "first\n");
      await panelRepository.stageFiles(["first.txt"]);
      await panelRepository.commit("First commit");
      fs.writeFileSync(path.join(workingDirectory, "second.txt"), "second\n");
      await panelRepository.stageFiles(["second.txt"]);
      await panelRepository.commit("Second commit");

      await panelRepository.undoLastCommit();

      // HEAD moved back one commit and the undone commit's files are staged.
      const lastCommit = await panelRepository.getLastCommit();
      assert.equal(lastCommit.getMessageSubject(), "First commit");
      const statuses = await panelRepository.getStatusesForChangedFiles();
      assert.equal(statuses.stagedFiles["second.txt"], "added");
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("lists submodule paths once across repeated discards", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-submodule-cache-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    const originalGetSubmodulePaths = coreRepository.getSubmodulePaths.bind(coreRepository);
    let submoduleListings = 0;
    coreRepository.getSubmodulePaths = (...args) => {
      submoduleListings++;
      return originalGetSubmodulePaths(...args);
    };

    // Both files exist before the initial load: a bare Repository has no
    // filesystem watcher, so only files present at load (or writes routed
    // through the model) are visible to its cached status.
    fs.writeFileSync(path.join(workingDirectory, "one.txt"), "one\n");
    fs.writeFileSync(path.join(workingDirectory, "two.txt"), "two\n");

    try {
      await panelRepository.getLoadPromise();
      await panelRepository.discardWorkDirChangesForPaths(["one.txt"]);
      await panelRepository.discardWorkDirChangesForPaths(["two.txt"]);

      // `git submodule status` runs once; the second discard reads the cache.
      assert.equal(submoduleListings, 1);
      assert.equal(fs.existsSync(path.join(workingDirectory, "one.txt")), false);
      assert.equal(fs.existsSync(path.join(workingDirectory, "two.txt")), false);
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("ignores .git internals that are not watched cache signals", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-reflog-events-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      await panelRepository.getStatusBundle();
      assert.equal(panelRepository.getCache().storage.has("status-bundle"), false);

      let updates = 0;
      const subscription = panelRepository.onDidUpdate(() => updates++);

      // A reflog append (every commit, reset, pull) is not a cache signal: it
      // must neither invalidate the status bundle nor trigger a refetch round.
      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, ".git", "logs", "HEAD"), action: "modified" },
      ]);
      assert.ok(updates === 0);
      assert.equal(panelRepository.getCache().storage.has("status-bundle"), false);

      // A real ref event still invalidates and repaints.
      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, ".git", "refs", "heads", "main"), action: "modified" },
      ]);
      assert.equal(updates, 1);

      subscription.dispose();
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("rebuilds both cached unstaged patches after a file is renamed", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-rename-patches-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);
    const oldPath = path.join(workingDirectory, "old.txt");
    const newPath = path.join(workingDirectory, "new.txt");

    try {
      await panelRepository.getLoadPromise();
      await panelRepository.setConfig("user.name", "Git Panel Specs");
      await panelRepository.setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(oldPath, "original\n");
      fs.writeFileSync(newPath, "destination\n");
      await panelRepository.stageFiles(["old.txt", "new.txt"]);
      await panelRepository.commit("Initial commit");
      fs.writeFileSync(oldPath, "changed\n");

      const oldPatch = await panelRepository.getFilePatchForPath("old.txt");
      const newPatch = await panelRepository.getFilePatchForPath("new.txt");
      assert.equal(oldPatch.getFilePatches()[0].getStatus(), "modified");

      fs.renameSync(oldPath, newPath);
      panelRepository.observeFilesystemChange([{ action: "renamed", path: newPath, oldPath }]);

      const removedPatch = await panelRepository.getFilePatchForPath("old.txt");
      const replacedPatch = await panelRepository.getFilePatchForPath("new.txt");
      assert.notEqual(removedPatch, oldPatch);
      assert.equal(removedPatch.getFilePatches()[0].getStatus(), "deleted");
      assert.notEqual(replacedPatch, newPatch);
      assert.equal(replacedPatch.getFilePatches()[0].getStatus(), "modified");

      // Buffer paths can become null; the former path remains a cache signal.
      fs.unlinkSync(newPath);
      panelRepository.observeFilesystemChange([
        { action: "renamed", path: null, oldPath: newPath },
      ]);
      const unboundPatch = await panelRepository.getFilePatchForPath("new.txt");
      assert.notEqual(unboundPatch, replacedPatch);
      assert.equal(unboundPatch.getFilePatches()[0].getStatus(), "deleted");
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
      await fs.promises.rm(workingDirectory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  it("invalidates commit caches for refs inside a separately named Git directory", async () => {
    const directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-separate-metadata-")),
    );
    const workingDirectory = path.join(directory, "worktree");
    const gitDirectory = path.join(directory, "metadata");
    fs.mkdirSync(workingDirectory);
    await externalGit([
      "-C",
      workingDirectory,
      "init",
      "--initial-branch=main",
      "--separate-git-dir",
      gitDirectory,
    ]);
    const lease = await lumine.repositories.add(workingDirectory, { persist: false });
    const coreRepository = lease.repository;
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      assert.equal(panelRepository.getGitDirectoryPath(), gitDirectory);
      await panelRepository.setConfig("user.name", "Git Panel Specs");
      await panelRepository.setConfig("user.email", "specs@lumine.invalid");
      const filePath = path.join(workingDirectory, "a.txt");
      fs.writeFileSync(filePath, "first\n");
      await panelRepository.stageFiles(["a.txt"]);
      await panelRepository.commit("First commit");
      assert.equal((await panelRepository.getLastCommit()).getMessageSubject(), "First commit");

      fs.writeFileSync(filePath, "second\n");
      await coreRepository.getOperations().stageFiles(["a.txt"]);
      await coreRepository.getOperations().commit("Second commit");
      panelRepository.observeFilesystemChange([
        { action: "modified", path: path.join(gitDirectory, "refs", "heads", "main") },
      ]);

      assert.equal((await panelRepository.getLastCommit()).getMessageSubject(), "Second commit");
    } finally {
      panelRepository.destroy();
      lease.dispose();
      lumine.repositories.forget(coreRepository);
      await fs.promises.rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  it("only resets the commit message when the template actually changed", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-commit-template-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);
    const configEvent = [
      { path: path.join(workingDirectory, ".git", "config"), action: "modified" },
    ];

    try {
      await panelRepository.getLoadPromise();

      // A config write with no template configured — what every discard's
      // history save produces — must not wipe a typed message.
      panelRepository.setCommitMessage("WIP");
      await panelRepository.updateCommitMessageAfterFileSystemChange(configEvent);
      assert.equal(panelRepository.getCommitMessage(), "WIP");

      // A template appearing while the box is clean is adopted.
      const templatePath = path.join(workingDirectory, "template.txt");
      fs.writeFileSync(templatePath, "TEMPLATE\n");
      await panelRepository.setConfig("commit.template", templatePath);
      panelRepository.setCommitMessage("");
      await panelRepository.updateCommitMessageAfterFileSystemChange(configEvent);
      assert.equal(panelRepository.getCommitMessage(), "TEMPLATE\n");

      // The template disappearing while the box still equals it clears the box.
      await panelRepository.unsetConfig("commit.template");
      await panelRepository.updateCommitMessageAfterFileSystemChange(configEvent);
      assert.equal(panelRepository.getCommitMessage(), "");

      // The template disappearing under a user-modified box preserves it.
      await panelRepository.setConfig("commit.template", templatePath);
      await panelRepository.updateCommitMessageAfterFileSystemChange(configEvent);
      assert.equal(panelRepository.getCommitMessage(), "TEMPLATE\n");
      panelRepository.setCommitMessage("TEMPLATE\nplus my notes");
      await panelRepository.unsetConfig("commit.template");
      await panelRepository.updateCommitMessageAfterFileSystemChange(configEvent);
      assert.equal(panelRepository.getCommitMessage(), "TEMPLATE\nplus my notes");
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("drops cached status and repaints through the acceptInvalidation delegate", async () => {
    // proceedWithLastDiscardUndo restores files with plain fs calls and then marks the change
    // and invalidates the restored paths through these delegates — pin both.
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-accept-invalidation-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);
    let originalRefresh;

    try {
      await panelRepository.getLoadPromise();
      await panelRepository.getStatusBundle();
      assert.equal(panelRepository.getCache().storage.has("status-bundle"), false);

      originalRefresh = coreRepository.refreshStatusSnapshot.bind(coreRepository);
      let refreshCount = 0;
      coreRepository.refreshStatusSnapshot = (...args) => {
        refreshCount++;
        return originalRefresh(...args);
      };

      let updates = 0;
      const subscription = panelRepository.onDidUpdate(() => updates++);
      panelRepository.observeStatusChange();
      panelRepository.acceptInvalidation(() => Keys.workdirOperationKeys(["a.txt"]));

      assert.equal(updates, 1);
      assert.equal(panelRepository.getCache().storage.has("status-bundle"), false);
      subscription.dispose();

      // The restore reached disk outside lumine.repositories, so the rebuilt bundle has to come
      // from a status of its own rather than from the snapshot that predates it.
      await panelRepository.getStatusBundle();
      assert.equal(refreshCount, 1);
    } finally {
      if (originalRefresh) {
        coreRepository.refreshStatusSnapshot = originalRefresh;
      }
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("shares one in-flight status refresh between concurrent snapshot reads", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-status-refresh-share-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      // Initialize before observing a change so both reads below await its refresh.
      await strategy.getStatusSnapshot();
      strategy.observeStatusChange();

      const originalRefresh = coreRepository.refreshStatusSnapshot.bind(coreRepository);
      let refreshes = 0;
      coreRepository.refreshStatusSnapshot = (...args) => {
        refreshes++;
        return originalRefresh(...args);
      };

      const [snapshotA, snapshotB] = await Promise.all([
        strategy.getStatusSnapshot(),
        strategy.getStatusSnapshot(),
      ]);

      assert.equal(refreshes, 1);
      assert.equal(snapshotA, snapshotB);
    } finally {
      strategy.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("reports the unborn branch as the current branch before the first commit", async () => {
    // A freshly initialized repository is on an unborn branch: HEAD names it
    // but `git for-each-ref` lists nothing, so the branch set is empty. The
    // current branch must still be reported (not a detached HEAD), matching the
    // core status snapshot other consumers read.
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-unborn-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      const branch = await panelRepository.getCurrentBranch();
      assert.equal(branch.isPresent(), true);
      assert.equal(branch.isDetached(), false);
      assert.equal(branch.getName(), "main");
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("executes with Lumine's Git service without a package-local Dugite", async () => {
    const strategy = new GitShellOutStrategy(process.cwd());

    try {
      const output = await strategy.exec(["--version"]);
      assert.match(output, /^git version /);
    } finally {
      strategy.destroy();
    }
  });

  it("resolves no repository once the environment has dropped its registry", async () => {
    // A window reload destroys the environment without deactivating packages
    // first, so panel reads can still be in flight when `lumine.repositories`
    // goes away. They have to resolve to "no repository" rather than crash.
    const strategy = new GitShellOutStrategy(process.cwd());
    const registry = lumine.repositories;

    try {
      lumine.repositories = null;
      assert.equal(await strategy.getCoreRepository(), null);
      assert.equal(await strategy.getRepositoryOperations(), null);
      assert.deepEqual(await strategy.getUntrackedFiles(), []);
      assert.equal(await strategy.getRefsSnapshot(), null);
    } finally {
      lumine.repositories = registry;
      strategy.destroy();
    }
  });

  it("delegates write operations to lumine.repositories and refreshes core state", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-operations-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);
    const finishedOperations = [];
    const subscription = repository
      .getOperations()
      .onDidFinishOperation((event) => finishedOperations.push(event.name));

    try {
      await strategy.setConfig("user.name", "Git Panel Specs");
      await strategy.setConfig("user.email", "specs@lumine.invalid");
      await repository.refreshStatusSnapshot();

      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "panel\n");
      await strategy.stageFiles(["a.txt"]);
      // The registry refreshed the snapshot after the operation; no explicit refresh here.
      assert.equal(repository.getStatusEntry("a.txt").indexStatus, "A");

      await strategy.commit("Panel commit", {});
      assert.equal(repository.getStatusEntry("a.txt"), null);
      assert.equal(repository.getShortHead(), "main");
      assert.equal((await strategy.getHeadCommit()).messageSubject, "Panel commit");

      assert.deepEqual(finishedOperations, ["setConfig", "setConfig", "stageFiles", "commit"]);
    } finally {
      subscription.dispose();
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("drives staging, branches, and conflict plumbing through lumine.repositories", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-plumbing-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      await strategy.setConfig("user.name", "Git Panel Specs");
      await strategy.setConfig("user.email", "specs@lumine.invalid");

      // Unstaging works before the first commit exists.
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "base\n");
      await strategy.stageFiles(["file.txt"]);
      await strategy.unstageFiles(["file.txt"]);
      assert.equal((await strategy.exec(["ls-files", "-s"])).trim(), "");

      await strategy.stageFiles(["file.txt"]);
      await strategy.commit("Initial commit", {});

      // Index reads resolve through the core getFileAtRevision(":path").
      assert.equal(await strategy.readFileFromIndex("file.txt"), "base\n");

      await strategy.checkout("feature", { createNew: true });
      assert.equal((await strategy.exec(["branch", "--show-current"])).trim(), "feature");

      // Blob and conflict plumbing used by the discard history. The two blob
      // creations run concurrently through the panel queue (createBlob is not
      // a writeOperation) and must both land intact.
      const [oursSha, theirsSha] = await Promise.all([
        strategy.createBlob({ stdin: "ours\n" }),
        strategy.createBlob({ stdin: "theirs\n" }),
      ]);
      assert.equal(await strategy.getBlobContents(oursSha), "ours\n");
      assert.equal(await strategy.getBlobContents(theirsSha), "theirs\n");
      const expanded = path.join(workingDirectory, "expanded.txt");
      await strategy.expandBlobToFile(expanded, oursSha);
      assert.equal(fs.readFileSync(expanded, "utf8"), "ours\n");

      fs.writeFileSync(path.join(workingDirectory, "ours.txt"), "ours\n");
      fs.writeFileSync(path.join(workingDirectory, "base.txt"), "base\n");
      fs.writeFileSync(path.join(workingDirectory, "theirs.txt"), "theirs\n");
      const mergeResult = await strategy.mergeFile(
        "ours.txt",
        "base.txt",
        "theirs.txt",
        "merged.txt",
      );
      assert.equal(mergeResult.conflict, true);
      assert.ok(
        fs
          .readFileSync(path.join(workingDirectory, "merged.txt"), "utf8")
          .includes("<<<<<<< current"),
      );

      await strategy.writeMergeConflictToIndex("file.txt", null, oursSha, theirsSha);
      const stageLines = (await strategy.exec(["ls-files", "-s", "--", "file.txt"]))
        .trim()
        .split("\n");
      assert.deepEqual(
        stageLines.map((line) => line.split(/\s+/)[2]),
        ["2", "3"],
      );
      assert.equal(
        stageLines.every((line) => line.startsWith("100644")),
        true,
      );
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("reads branches, remotes, and config through the core typed APIs", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-reads-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      await strategy.setConfig("user.name", "Git Panel Specs");
      await strategy.setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one\n");
      await strategy.stageFiles(["a.txt"]);
      await strategy.commit("Initial commit", {});

      await strategy.addRemote("origin", "https://example.com/repo.git");
      await strategy.setConfig("branch.main.remote", "origin");
      await strategy.setConfig("branch.main.merge", "refs/heads/main");
      await repository.refreshRefsSnapshot();

      const branches = await strategy.getBranches();
      const main = branches.find((branch) => branch.name === "main");
      assert.equal(main.head, true);
      assert.match(main.sha, /^[0-9a-f]{40}$/);
      assert.deepEqual(main.upstream, {
        trackingRef: "refs/remotes/origin/main",
        remoteName: "origin",
        remoteRef: "refs/heads/main",
      });

      assert.deepEqual(await strategy.getRemotes(), [
        {
          name: "origin",
          fetchUrl: "https://example.com/repo.git",
          pushUrl: "https://example.com/repo.git",
        },
      ]);

      assert.equal(await strategy.getConfig("user.name"), "Git Panel Specs");
      assert.equal(await strategy.getConfig("does.not.exist"), null);

      // Niche reads now routed through typed core wrappers.
      assert.match(await strategy.describeHead(), /\S/);
      assert.ok((await strategy.getBranchesWithCommit(main.sha)).includes("refs/heads/main"));
      assert.deepEqual(await strategy.getSubmodulePaths(), []);
      assert.equal(await strategy.getFileMode("a.txt"), "100644");
      assert.ok((await strategy.resolveDotGitDir()).includes(".git"));
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("reads commit history, patches, and co-authors through the core log APIs", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-log-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      await strategy.setConfig("user.name", "Author One");
      await strategy.setConfig("user.email", "one@example.com");
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one\n");
      await strategy.stageFiles(["a.txt"]);
      await strategy.commit("First commit", {
        coAuthors: [{ name: "Co Author", email: "co@example.com" }],
      });

      const head = await strategy.getHeadCommit();
      assert.equal(head.unbornRef, false);
      assert.equal(head.messageSubject, "First commit");
      assert.ok(head.authorDate > 0);
      assert.equal(head.coAuthors.length, 1);

      // includePatch diffs a root commit against the empty tree.
      const [withPatch] = await strategy.getCommits({
        max: 1,
        ref: head.sha,
        includePatch: true,
      });
      assert.equal(withPatch.patch.length, 1);
      assert.equal(withPatch.patch[0].status, "added");
      assert.equal(withPatch.patch[0].newPath, "a.txt");

      // getAuthors aggregates authors and co-author trailers into a name map.
      const authors = await strategy.getAuthors({ max: 10 });
      assert.equal(authors["one@example.com"], "Author One");
      assert.equal(authors["co@example.com"], "Co Author");
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("reports an unborn repository as an empty commit history", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-unborn-log-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      assert.deepEqual(await strategy.getHeadCommit(), { sha: "", message: "", unbornRef: true });
      assert.deepEqual(await strategy.getCommits({ max: 5 }), []);
      assert.deepEqual(await strategy.getAuthors(), {});
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("reads file diffs and per-file status through the core diff APIs", async (t) => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-diff-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      await strategy.setConfig("user.name", "Author One");
      await strategy.setConfig("user.email", "one@example.com");
      fs.writeFileSync(path.join(workingDirectory, "tracked.txt"), "one\ntwo\n");
      await strategy.stageFiles(["tracked.txt"]);
      await strategy.commit("seed", {});

      fs.writeFileSync(path.join(workingDirectory, "tracked.txt"), "one\nTWO\n");
      fs.writeFileSync(path.join(workingDirectory, "new.txt"), "brand new\n");
      fs.writeFileSync(path.join(workingDirectory, "staged.txt"), "staged\n");
      await strategy.stageFiles(["staged.txt"]);
      await repository.refreshStatusSnapshot();
      const getDiff = t.mock.method(repository, "getDiff");

      assert.deepEqual(await strategy.getUntrackedFiles(), ["new.txt"]);

      const unstaged = await strategy.getDiffsForFilePath("tracked.txt", { staged: false });
      assert.equal(unstaged.length, 1);
      assert.equal(unstaged[0].newPath, "tracked.txt");
      assert.equal(
        unstaged[0].hunks[0].lines.some((line) => line.kind === "deleted" && line.text === "two"),
        true,
      );
      assert.equal(
        unstaged[0].hunks[0].lines.some((line) => line.kind === "added" && line.text === "TWO"),
        true,
      );

      // An untracked file is synthesized as an added patch from disk.
      const untracked = await strategy.getDiffsForFilePath("new.txt", { staged: false });
      assert.equal(untracked.length, 1);
      assert.equal(untracked[0].status, "added");
      assert.equal(untracked[0].newPath, "new.txt");

      // A staged addition diffs against the empty tree base when needed.
      const staged = await strategy.getDiffsForFilePath("staged.txt", { staged: true });
      assert.equal(staged[0].status, "added");

      const stagedPatch = await strategy.getStagedChangesPatch();
      assert.equal(
        stagedPatch.some((diff) => diff.newPath === "staged.txt"),
        true,
      );

      assert.equal(
        getDiff.mock.calls
          .map((call) => call.arguments)
          .every(([options]) => options.format === "structured"),
        true,
      );
      const headOid = repository.getStatusSnapshot().head.oid;
      assert.deepEqual(
        await strategy.getConflictFileStatuses(["tracked.txt", "staged.txt"], headOid),
        { "tracked.txt": "modified", "staged.txt": "added" },
      );
      assert.partialDeepStrictEqual(getDiff.mock.calls.at(-1).arguments[0], {
        from: { type: "commit", revision: headOid },
        to: { type: "worktree" },
        paths: ["tracked.txt", "staged.txt"],
        format: "name-status",
        detectRenames: false,
      });
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("stages and unstages all changes through the panel repository model", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-stageall-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const context = new WorkdirContext(workingDirectory);
    const observation = context.retainObservation();

    const stagedNames = async () =>
      Object.keys((await panelRepository.getStatusesForChangedFiles()).stagedFiles).sort();
    const unstagedNames = async () =>
      Object.keys((await panelRepository.getStatusesForChangedFiles()).unstagedFiles).sort();
    let panelRepository;

    try {
      await observation.ready;
      panelRepository = context.getRepository();
      await panelRepository.getLoadPromise();
      await waitUntil(() => context.coreRepositoryLease);

      await coreRepository.getOperations().setConfig("user.name", "Git Panel Specs");
      await coreRepository.getOperations().setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "1\n");
      fs.writeFileSync(path.join(workingDirectory, "b.txt"), "1\n");
      await panelRepository.stageFiles(["a.txt", "b.txt"]);
      await panelRepository.commit("seed", {});

      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "2\n");
      fs.writeFileSync(path.join(workingDirectory, "b.txt"), "2\n");
      await coreRepository.refreshStatusSnapshot();
      await waitUntil(async () => (await unstagedNames()).length === 2);

      // Stage All uses the "." pathspec through the model.
      await panelRepository.stageFiles(["."]);
      await waitUntil(async () => (await stagedNames()).length === 2);
      assert.deepEqual(await stagedNames(), ["a.txt", "b.txt"]);

      // Unstage All uses the "." pathspec through the model. The model must fire
      // onDidUpdate so ObserveModel re-fetches and the panel re-renders (the
      // button disables and the files move back to the unstaged list).
      let updateCount = 0;
      const updateSub = panelRepository.onDidUpdate(() => {
        updateCount++;
      });
      await panelRepository.unstageFiles(["."]);
      await waitUntil(async () => (await stagedNames()).length === 0);
      updateSub.dispose();
      assert.deepEqual(await unstagedNames(), ["a.txt", "b.txt"]);
      assert.ok(updateCount > 0);
    } finally {
      observation.dispose();
      await context.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("reuses the post-stage status snapshot for the panel refresh", async (t) => {
    // This test counts cache reads from the post-operation snapshot. Real OS
    // events are independent invalidations and are covered by the observer
    // integration suite and the observer-only refresh test below.
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (root) => ({
      path: root,
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
      dispose() {},
    }));
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-stage-refresh-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const context = new WorkdirContext(workingDirectory);
    const observation = context.retainObservation();
    let observer;
    let originalRefresh;

    try {
      await observation.ready;
      const panelRepository = context.getRepository();
      await panelRepository.getLoadPromise();
      await waitUntil(() => context.coreRepositoryLease);

      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one\n");
      await coreRepository.refreshStatusSnapshot();

      observer = new ModelObserver({
        fetchData: async (repository) => ({
          unstaged: await repository.getUnstagedChanges(),
          staged: await repository.getStagedChanges(),
        }),
      });
      observer.setActiveModel(panelRepository);
      await waitUntil(() => observer.getActiveModelData()?.unstaged.length === 1);

      originalRefresh = coreRepository.refreshStatusSnapshot.bind(coreRepository);
      let refreshCount = 0;
      coreRepository.refreshStatusSnapshot = (...args) => {
        refreshCount++;
        return originalRefresh(...args);
      };

      await panelRepository.stageFiles(["a.txt"]);
      await waitUntil(() => observer.getActiveModelData()?.staged.length === 1);

      assert.equal(refreshCount, 1);

      // One stage invalidates the status bundle twice: once for the write, and once for the
      // snapshot-change event core emits from the registry's post-operation refresh. Whether
      // the second round lands before or after a read is a matter of timing, so drive it
      // explicitly — the snapshot it reacts to is the one the first round already built from,
      // and rebuilding from it must not buy another `git status`.
      panelRepository.acceptInvalidation(() => [Keys.statusBundle]);
      assert.equal((await panelRepository.getStagedChanges()).length, 1);
      assert.equal(refreshCount, 1);
    } finally {
      observer?.destroy();
      if (originalRefresh) {
        coreRepository.refreshStatusSnapshot = originalRefresh;
      }
      observation.dispose();
      await context.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("shows published staging status while a later watcher refresh is pending", async (t) => {
    // Drive the watcher event below so an actual OS event cannot release the
    // deliberately stalled request or add another refresh to the test.
    t.mock.method(lumine.fileWatchClient, "watchDirectory", (root) => ({
      path: root,
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: () => new Disposable(),
      onDidInvalidate: () => new Disposable(),
      onDidError: () => new Disposable(),
      dispose() {},
    }));
    const workdir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-accepted-stage-status-")),
    );
    const coreRepository = await lumine.repositories.initialize(workdir, { initialBranch: "main" });
    const context = new WorkdirContext(workdir);
    const observation = context.retainObservation();
    const watcher = Promise.withResolvers();
    const watcherStarted = Promise.withResolvers();
    const element = document.createElement("div");
    globalThis.attachToDOM(element);
    const root = createViewHost(element);
    let explicitRead;

    try {
      await observation.ready;
      const repository = context.getRepository();
      await repository.getLoadPromise();
      fs.writeFileSync(path.join(workdir, "a.txt"), "stage me\n");
      await coreRepository.refreshStatusSnapshot();

      const tab = createViewModel(GitTabContainer, { repository });
      await root.update(
        h(ObserveModel, { model: repository, fetchData: tab.fetchData }, (data) =>
          h(
            "div",
            {},
            h(
              "output",
              { className: "staged" },
              data?.stagedChanges.map(({ filePath }) => filePath).join(",") ?? "",
            ),
            h(
              "output",
              { className: "unstaged" },
              data?.unstagedChanges.map(({ filePath }) => filePath).join(",") ?? "",
            ),
          ),
        ),
      );
      const displayed = (list) => element.querySelector(`.${list}`).textContent;
      await waitUntil(() => displayed("unstaged") === "a.txt");

      const refresh = coreRepository.refreshStatusSnapshot.bind(coreRepository);
      t.mock.method(coreRepository, "refreshStatusSnapshot", (options) => {
        if (!options?.debounce) return refresh(options);
        watcherStarted.resolve();
        return watcher.promise;
      });
      repository.observeFilesystemChange([
        { path: path.join(coreRepository.getPath(), "index"), action: "modified" },
      ]);
      await watcherStarted.promise;
      let explicitReadFinished = false;
      explicitRead = repository.getStagedChanges().then((result) => {
        explicitReadFinished = true;
        return result;
      });

      await repository.stageFiles(["a.txt"]);
      assert.equal(coreRepository.getStatusEntry("a.txt").staged, true);
      await waitUntil(() => displayed("staged") === "a.txt" && displayed("unstaged") === "");
      assert.equal(explicitReadFinished, false);

      watcher.resolve(coreRepository.getStatusSnapshot());
      assert.deepEqual(
        (await explicitRead).map(({ filePath }) => filePath),
        ["a.txt"],
      );

      fs.writeFileSync(path.join(workdir, "b.txt"), "write outside the panel\n");
      await coreRepository.refreshStatusSnapshot();
      await waitUntil(() => displayed("unstaged") === "b.txt");
      assert.equal(displayed("staged"), "a.txt");
    } finally {
      watcher.resolve(coreRepository.getStatusSnapshot());
      await explicitRead;
      await root.destroy();
      observation.dispose();
      await context.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("refreshes the status snapshot for a change only its own observer saw", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-observed-refresh-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    // Core schedules its own debounced refresh for the same write. This spec is about what the
    // panel asks for, so hold core's scheduler still and count only the panel's requests.
    coreRepository.scheduleStatusSnapshotRefresh = () => {};
    const panelRepository = new Repository(workingDirectory);
    let originalRefresh;

    try {
      await panelRepository.getLoadPromise();
      await coreRepository.refreshStatusSnapshot();
      assert.deepEqual(await panelRepository.getUnstagedChanges(), []);

      originalRefresh = coreRepository.refreshStatusSnapshot.bind(coreRepository);
      let refreshCount = 0;
      coreRepository.refreshStatusSnapshot = (...args) => {
        refreshCount++;
        return originalRefresh(...args);
      };

      // A write that reached disk without passing through lumine.repositories: core's snapshot
      // predates it, so reusing that snapshot would report a working directory that is clean.
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one\n");
      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, "a.txt"), action: "created" },
      ]);
      assert.equal((await panelRepository.getUnstagedChanges()).length, 1);
      assert.equal(refreshCount, 1);

      // Nothing observed since that refresh, so the rounds after it reuse what it produced.
      panelRepository.acceptInvalidation(() => [Keys.statusBundle]);
      assert.equal((await panelRepository.getUnstagedChanges()).length, 1);
      assert.equal(refreshCount, 1);
    } finally {
      if (originalRefresh) {
        coreRepository.refreshStatusSnapshot = originalRefresh;
      }
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("marks a status change only for filesystem events that invalidate the bundle", async (t) => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-observe-marking-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const panelRepository = new Repository(workingDirectory);

    try {
      await panelRepository.getLoadPromise();
      const observeStatusChange = t.mock.method(
        panelRepository.git,
        "observeStatusChange",
        () => {},
      );

      // Reflogs do not change the status summary; publishing a ref can move HEAD.
      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, ".git", "logs", "HEAD"), action: "modified" },
      ]);
      assert.equal(observeStatusChange.mock.callCount(), 0);

      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, ".git", "refs", "heads", "main"), action: "modified" },
      ]);
      assert.equal(observeStatusChange.mock.callCount(), 1);

      panelRepository.observeFilesystemChange([
        { path: path.join(workingDirectory, ".git", "index"), action: "modified" },
      ]);
      assert.equal(observeStatusChange.mock.callCount(), 2);
    } finally {
      panelRepository.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("builds the status bundle from the core status snapshot", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-status-bundle-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);
    const panelRepository = new Repository(workingDirectory);

    try {
      await strategy.setConfig("user.name", "Git Panel Specs");
      await strategy.setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one\n");
      fs.writeFileSync(path.join(workingDirectory, "b.txt"), "two\n");
      await strategy.stageFiles(["a.txt", "b.txt"]);
      await strategy.commit("Initial commit", {});

      fs.writeFileSync(path.join(workingDirectory, "a.txt"), "one!\n");
      fs.writeFileSync(path.join(workingDirectory, "c.txt"), "three\n");
      await strategy.exec(["mv", "b.txt", "d.txt"]);

      await panelRepository.getLoadPromise();
      const bundle = await panelRepository.getStatusBundle();
      assert.equal(bundle.branch.head, "main");
      assert.deepEqual(bundle.branch.aheadBehind, { ahead: null, behind: null });
      assert.deepEqual(bundle.stagedFiles, { "b.txt": "deleted", "d.txt": "added" });
      assert.deepEqual(bundle.unstagedFiles, { "a.txt": "modified", "c.txt": "added" });
      assert.deepEqual(bundle.mergeConflictFiles, {});
      assert.equal(await panelRepository.getStatusBundle(), bundle);

      // A bundle built right after a delegated write reuses the snapshot the registry
      // already refreshed instead of spawning another status subprocess.
      await strategy.stageFiles(["c.txt"]);
      const generation = repository.getStatusSnapshot().generation;
      const afterWrite = await panelRepository.getStatusBundle();
      assert.equal(afterWrite.stagedFiles["c.txt"], "added");
      assert.equal(repository.getStatusSnapshot().generation, generation);
    } finally {
      panelRepository.destroy();
      strategy.destroy();
      lumine.repositories.forget(repository);
    }
  });

  it("refreshes panel status caches from core snapshot events", async () => {
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-core-events-")),
    );
    const coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const context = new WorkdirContext(workingDirectory);
    const observation = context.retainObservation();

    try {
      await observation.ready;
      const panelRepository = context.getRepository();
      await panelRepository.getLoadPromise();
      await waitUntil(() => context.coreRepositoryLease);

      assert.deepEqual((await panelRepository.getStatusesForChangedFiles()).unstagedFiles, {});

      // A change observed by core (no panel filesystem watcher is running here) invalidates
      // the panel's cached status through the snapshot change event.
      fs.writeFileSync(path.join(workingDirectory, "external.txt"), "external\n");
      await coreRepository.refreshStatusSnapshot();

      await waitUntil(async () => {
        const { unstagedFiles } = await panelRepository.getStatusesForChangedFiles();
        return unstagedFiles["external.txt"] === "added";
      });
    } finally {
      observation.dispose();
      await context.destroy();
      lumine.repositories.forget(coreRepository);
    }
  });

  it("follows opened files with the window's active repository", async () => {
    const workdirA = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-active-a-")),
    );
    const workdirB = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-active-b-")),
    );
    const repoA = await lumine.repositories.initialize(workdirA, { initialBranch: "main" });
    const repoB = await lumine.repositories.initialize(workdirB, { initialBranch: "main" });

    try {
      fs.writeFileSync(path.join(workdirA, "a.txt"), "a\n");
      fs.writeFileSync(path.join(workdirB, "b.txt"), "b\n");

      await lumine.workspace.open(path.join(workdirA, "a.txt"));
      assert.equal(lumine.repositories.getActiveRepository(), repoA);

      await lumine.workspace.open(path.join(workdirB, "b.txt"));
      assert.equal(lumine.repositories.getActiveRepository(), repoB);

      // A pinned manual selection survives item changes; clearing it follows
      // the current item again.
      lumine.repositories.setActiveRepository(repoA, { pin: true });
      await lumine.workspace.open(path.join(workdirB, "b2.txt"));
      assert.equal(lumine.repositories.getActiveRepository(), repoA);
      assert.equal(lumine.repositories.isActiveRepositoryPinned(), true);

      lumine.repositories.setActiveRepository(null);
      assert.equal(lumine.repositories.getActiveRepository(), repoB);
      assert.equal(lumine.repositories.isActiveRepositoryPinned(), false);
    } finally {
      lumine.repositories.setActiveRepository(null);
      lumine.repositories.forget(repoA);
      lumine.repositories.forget(repoB);
    }
  });

  it("loads only native CSS stylesheets", async () => {
    const packagePath = path.resolve(import.meta.dirname, "../..");
    const pack = lumine.packages.loadPackage(packagePath);

    try {
      pack.activateStylesheets();
      const styleElements = lumine.styles
        .getStyleElements()
        .filter((element) => element.sourcePath?.startsWith(path.join(packagePath, "styles")));

      assert.equal(styleElements.length, 1);
      assert.equal(styleElements[0].sourcePath, path.join(packagePath, "styles", "main.css"));
      assert.equal(
        styleElements.every((element) => element.sourcePath.endsWith(".css")),
        true,
      );
      assert.doesNotThrow(() => {
        for (const element of styleElements) {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(element.textContent);
        }
      });
      for (const element of styleElements) {
        // Negated custom properties need calc(-1 * var(...)); a bare -var() is
        // invalid and the browser silently drops the whole declaration.
        assert.doesNotMatch(element.textContent, /-var\(/);
      }
      assert.equal(CSS.supports("color", "color-mix(in srgb, red 50%, blue)"), true);
      assert.equal(CSS.supports("color", "hsl(from red calc(h + 80) s l)"), true);
    } finally {
      await lumine.packages.unloadPackage(pack.name);
    }
  });
});
