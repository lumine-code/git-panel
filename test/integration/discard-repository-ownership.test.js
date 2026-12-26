import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

describe("Git discard repository ownership", () => {
  let scratch,
    temporaryRoot,
    coreRepositories,
    repositories,
    controller,
    gates,
    work,
    tabControllers,
    stagingView,
    GitTabController,
    StagingView,
    createViewModel;
  const sourceFile = (index) =>
    path.join(repositories[index].getWorkingDirectoryPath(), "same.txt");
  const prepareHistory = async () => {
    const repository = repositories[0];
    await repository.storeBeforeAndAfterBlobs(
      ["same.txt"],
      () => true,
      (runDiscard) => repository.discardWorkDirChangesForPaths(["same.txt"], runDiscard),
    );
    await assert.rejects(fs.access(sourceFile(0)));
  };
  const hold = (t, repository, method) => {
    const entered = deferred();
    const release = deferred();
    gates.push(release);
    const original = repository[method].bind(repository);
    t.mock.method(repository, method, async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    return { entered: entered.promise, release: release.resolve };
  };
  const switchRepository = () =>
    controller.update({ ...controller.props, repository: repositories[1] });

  async function commitPaths(filePaths) {
    const repository = repositories[0];
    await repository.stageFiles(filePaths);
    await repository.commit("Track discard fixtures");
  }

  async function selectUnstagedFiles() {
    await coreRepositories[0].refreshStatusSnapshot();
    const repository = repositories[0];
    stagingView = createViewModel(StagingView, {
      workspace: lumine.workspace,
      workingDirectoryPath: repository.getWorkingDirectoryPath(),
      unstagedChanges: await repository.getUnstagedChanges(),
      stagedChanges: [],
      mergeConflicts: [],
      discardWorkDirChangesForPaths: controller.discardWorkDirChangesForPaths,
    });
    stagingView.state.selection = stagingView.state.selection.selectAllItems();
    return stagingView;
  }

  function failHashingPath(t, blockedPath, stderr, owner) {
    const source = path.join(lumine.application.getResourcePath(), "src");
    const GitRepositoryOperationProvider = require(
      path.join(source, "git-repository-operation-provider"),
    );
    const GitOperationError = require(path.join(source, "git-operation-error"));
    const ordinaryProvider = new GitRepositoryOperationProvider();
    // A selected file still reaches the core hash operation. Inject only the
    // child Git failure so the test is independent of host ACLs and locale.
    const exec = t.mock.fn(async ([command]) => {
      throw new GitOperationError(command, { exitCode: 128, stdout: "", stderr });
    });
    const failingProvider = new GitRepositoryOperationProvider({ exec });
    const registration = lumine.repositories.addOperationProvider({
      getRepositoryOperationCapabilities: ({ repository }) =>
        repository === owner ? ["createBlob"] : [],
      createRepositoryOperations(context) {
        const ordinary = ordinaryProvider.createRepositoryOperations(context);
        const failing = failingProvider.createRepositoryOperations(context);
        return {
          createBlob: (options) =>
            (options.filePath === blockedPath ? failing : ordinary).createBlob(options),
        };
      },
    });
    return { exec, registration };
  }

  beforeEach(async (t) => {
    // Another spec can unload Git Panel and clear its registered repository states.
    // Resolve the constructors from the current module generation for each fixture.
    const { default: Repository } = require("../../lib/models/repository.js");
    const { default: GitRootController } = require("../../lib/controllers/git-root-controller.js");
    ({ default: GitTabController } = require("../../lib/controllers/git-tab-controller.js"));
    ({ default: StagingView } = require("../../lib/views/staging-view.js"));
    ({ createViewModel } = require("../helpers/etch.js"));

    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    temporaryRoot = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "discard-owner-")));
    coreRepositories = [];
    repositories = [];
    gates = [];
    work = [];
    tabControllers = [];
    stagingView = null;
    for (const [name, text] of [
      ["first", "first repository\n"],
      ["second", "second repository\n"],
    ]) {
      const directory = path.join(scratch, name);
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "same.txt"), text);
      const coreRepository = await lumine.repositories.initialize(directory, {
        initialBranch: "main",
      });
      coreRepositories.push(coreRepository);
      await fs.appendFile(
        path.join(coreRepository.getPath(), "config"),
        `\n[core]\n\tautocrlf = false\n[user]\n\tname = Controlled ${name}\n\temail = ${name}@example.invalid\n`,
      );
      const repository = new Repository(directory);
      repositories.push(repository);
      await repository.getLoadPromise();
    }
    // Keep the render shell out of this filesystem proof. The controller,
    // props update boundary, workspace and both Git repository models are real.
    controller = createViewModel(GitRootController, {
      repository: repositories[0],
      workspace: lumine.workspace,
      busySignal: null,
      gitTabTracker: { ensureVisible() {} },
      notificationManager: lumine.notifications,
      confirm: async () => 0,
    });
  });

  afterEach(async () => {
    for (const gate of gates) gate.resolve();
    await Promise.allSettled(work);
    await stagingView?.destroy();
    controller?.destroy();
    for (const tab of tabControllers) tab.destroy();
    for (const repository of repositories) repository.destroy();
    for (const repository of coreRepositories) await lumine.repositories.forget(repository);
    const relative = path.relative(temporaryRoot, scratch);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Unsafe scratch cleanup target");
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("discards only the accepted repository after the panel selects another one", async (t) => {
    const gate = hold(t, repositories[0], "storeBeforeAndAfterBlobs");
    const discarding = controller.discardWorkDirChangesForPaths(["same.txt"]);
    work.push(discarding);
    await gate.entered;
    await switchRepository();
    gate.release();
    await discarding;
    await assert.rejects(fs.access(sourceFile(0)));
    assert.equal(await fs.readFile(sourceFile(1), "utf8"), "second repository\n");
  });

  it("restores only the accepted repository after a pending undo switches panels", async (t) => {
    await prepareHistory();
    const gate = hold(t, repositories[0], "restoreLastDiscardInTempFiles");
    const restoring = controller.undoLastDiscard();
    work.push(restoring);
    await gate.entered;
    await switchRepository();
    gate.release();
    await restoring;
    assert.equal(await fs.readFile(sourceFile(1), "utf8"), "second repository\n");
    assert.equal(await fs.readFile(sourceFile(0), "utf8"), "first repository\n");
    assert.deepEqual(repositories[0].getLastHistorySnapshots(), []);
  });

  it("still restores ordinary live undo data and clears its actual history", async () => {
    await prepareHistory();
    await controller.undoLastDiscard();
    assert.equal(await fs.readFile(sourceFile(0), "utf8"), "first repository\n");
    assert.equal(await fs.readFile(sourceFile(1), "utf8"), "second repository\n");
    assert.deepEqual(repositories[0].getLastHistorySnapshots(), []);
  });

  for (const [locale, stderr] of [
    ["English", "fatal: could not open 'blocked.txt' for reading: Permission denied"],
    ["German", "fatal: Zugriff beim Lesen von 'blocked.txt' verweigert"],
  ]) {
    it(`stops a selected discard batch on a snapshot failure with ${locale} Git diagnostics`, async (t) => {
      const directory = repositories[0].getWorkingDirectoryPath();
      const blocked = path.join(directory, "blocked.txt");
      const modified = path.join(directory, "modified.txt");
      await Promise.all([
        fs.writeFile(blocked, "old blocked"),
        fs.writeFile(modified, "old modified"),
      ]);
      await commitPaths(["blocked.txt", "modified.txt", "same.txt"]);
      await Promise.all([
        fs.writeFile(blocked, "new blocked"),
        fs.writeFile(modified, "new modified"),
        fs.unlink(sourceFile(0)),
      ]);
      const staging = await selectUnstagedFiles();
      assert.deepEqual(staging.getSelectedItemFilePaths(), [
        "blocked.txt",
        "modified.txt",
        "same.txt",
      ]);

      const notify = t.mock.method(lumine.notifications, "addError", () => {});
      const { exec, registration } = failHashingPath(t, "blocked.txt", stderr, coreRepositories[0]);
      try {
        await staging.discardChanges();
        assert.equal(exec.mock.callCount(), 1);
        assert.equal(exec.mock.calls.at(-1).arguments[0][0], "hash-object");
        assert.equal(notify.mock.callCount(), 1);
        const [title, options] = notify.mock.calls.at(-1).arguments;
        assert.equal(title, "Cannot discard changes in selected files.");
        assert.ok(options.detail.includes(stderr));
        assert.equal(await fs.readFile(blocked, "utf8"), "new blocked");
        assert.equal(await fs.readFile(modified, "utf8"), "new modified");
        await assert.rejects(fs.lstat(sourceFile(0)), { code: "ENOENT" });
        assert.deepEqual(repositories[0].getLastHistorySnapshots(), []);
      } finally {
        registration.dispose();
      }
    });
  }

  it(
    "keeps a successful checkout undoable when another selected file cannot be removed",
    { timeout: 15_000 },
    async (t) => {
      await commitPaths(["same.txt"]);
      const repository = repositories[0];
      const blocked = path.join(repository.getWorkingDirectoryPath(), "blocked.txt");
      await Promise.all([
        fs.writeFile(blocked, "untracked contents"),
        fs.writeFile(sourceFile(0), "modified tracked contents\n"),
      ]);
      const staging = await selectUnstagedFiles();
      assert.deepEqual(staging.getSelectedItemFilePaths(), ["blocked.txt", "same.txt"]);

      const permissionError = Object.assign(new Error("Permission denied removing blocked.txt"), {
        code: "EACCES",
      });
      const remove = fs.rm.bind(fs);
      const removeFile = t.mock.method(fs, "rm", async (target, options) => {
        if (target === blocked) throw permissionError;
        return remove(target, options);
      });
      const notify = t.mock.method(lumine.notifications, "addError", () => {});
      await staging.discardChanges();

      assert.equal(
        removeFile.mock.calls.map((call) => call.arguments).some(([target]) => target === blocked),
        true,
      );
      assert.equal(notify.mock.callCount(), 1);
      const [title, options] = notify.mock.calls.at(-1).arguments;
      assert.equal(title, "Discard did not complete.");
      assert.ok(options.detail.includes(permissionError.message));
      assert.ok(options.detail.includes("Undo is available for 1 path."));
      assert.equal(await fs.readFile(sourceFile(0), "utf8"), "first repository\n");
      assert.equal(await fs.readFile(blocked, "utf8"), "untracked contents");
      await repository.updateDiscardHistory();
      assert.deepEqual(
        repository.getLastHistorySnapshots().map(({ filePath }) => filePath),
        ["same.txt"],
      );

      await controller.undoLastDiscard();
      assert.equal(await fs.readFile(sourceFile(0), "utf8"), "modified tracked contents\n");
      assert.equal(await fs.readFile(blocked, "utf8"), "untracked contents");
      assert.deepEqual(repository.getLastHistorySnapshots(), []);
    },
  );

  for (const alreadyAbsent of [false, true]) {
    it(`restores a deleted file from the staging view and undoes the discard${alreadyAbsent ? " after the file is deleted again" : ""}`, async () => {
      await commitPaths(["same.txt"]);
      await fs.unlink(sourceFile(0));
      const staging = await selectUnstagedFiles();
      assert.deepEqual(staging.getSelectedItemFilePaths(), ["same.txt"]);

      await staging.discardChanges();
      assert.equal(await fs.readFile(sourceFile(0), "utf8"), "first repository\n");
      const snapshots = repositories[0].getLastHistorySnapshots();
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0].filePath, "same.txt");
      assert.equal(snapshots[0].beforeSha, null);
      assert.match(snapshots[0].afterSha, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

      if (alreadyAbsent) await fs.unlink(sourceFile(0));
      await controller.undoLastDiscard();
      await assert.rejects(fs.lstat(sourceFile(0)), { code: "ENOENT" });
      assert.deepEqual(repositories[0].getLastHistorySnapshots(), []);
    });
  }

  const buildTab = () => {
    const tab = createViewModel(GitTabController, {
      repository: repositories[0],
      workingDirectoryPath: repositories[0].getWorkingDirectoryPath(),
      username: "",
      email: "",
      config: lumine.config,
      mergeConflicts: [],
      resolutionProgress: { getStatus: () => ({ ready: true }) },
      notificationManager: lumine.notifications,
      confirm: async () => 0,
    });
    tabControllers.push(tab);
    return tab;
  };
  const switchTab = (tab) =>
    tab.update({
      ...tab.props,
      repository: repositories[1],
      workingDirectoryPath: repositories[1].getWorkingDirectoryPath(),
    });

  it("reads both sides of the index and refreshes the selected diff after staging a hunk", async (t) => {
    const repository = repositories[0];
    await commitPaths(["same.txt"]);
    await fs.writeFile(sourceFile(0), "in the index\n");
    await repository.stageFiles(["same.txt"]);
    await fs.writeFile(sourceFile(0), "in the worktree\n");
    await fs.writeFile(path.join(repository.getWorkingDirectoryPath(), "new.txt"), "new file\n");
    await coreRepositories[0].refreshStatusSnapshot();
    const getDiff = t.mock.method(coreRepositories[0], "getDiff");
    const entries = [
      { relPath: "new.txt", stagingStatus: "unstaged" },
      { relPath: "same.txt", stagingStatus: "unstaged" },
      { relPath: "same.txt", stagingStatus: "staged" },
    ];
    const combined = await repository.getSelectedChangesPatch(entries);
    assert.equal(getDiff.mock.callCount(), 2);
    assert.equal(await repository.getSelectedChangesPatch(entries), combined);
    const [added, working, indexed] = combined.getFilePatches();
    assert.ok(added.toStringIn(combined.getBuffer()).includes("+new file"));
    assert.ok(working.toStringIn(combined.getBuffer()).includes("-in the index"));
    assert.ok(working.toStringIn(combined.getBuffer()).includes("+in the worktree"));
    assert.ok(indexed.toStringIn(combined.getBuffer()).includes("-first repository"));
    assert.ok(indexed.toStringIn(combined.getBuffer()).includes("+in the index"));
    const hunk = combined.getStagePatchForHunk(working.getHunks()[0]);
    try {
      await repository.applyPatchToIndex(hunk);
    } finally {
      hunk.dispose();
    }
    assert.equal(combined.isDisposed(), true);
    const refreshed = await repository.getSelectedChangesPatch(entries);
    assert.deepEqual(
      refreshed.getFilePatches().map((file) => file.getKey()),
      ["unstaged:new.txt", "staged:same.txt"],
    );
    assert.ok(refreshed.toString().includes("+in the worktree"));
    assert.ok(!refreshed.toString().includes("in the index"));
    assert.deepEqual(await repositories[1].getStagedChanges(), []);
  });

  it("unstages complete additions across two selected files without leaving empty index entries", async () => {
    const repository = repositories[0];
    await commitPaths(["same.txt"]);
    const names = ["first file.txt", "second.txt"];
    await Promise.all(
      names.map((name) =>
        fs.writeFile(path.join(repository.getWorkingDirectoryPath(), name), name + "\n"),
      ),
    );
    await repository.stageFiles(names);
    const combined = await repository.getSelectedChangesPatch(
      names.map((relPath) => ({ relPath, stagingStatus: "staged" })),
    );
    const rows = combined.getFilePatches().flatMap((file) => file.getHunks()[0].getBufferRows());
    const patch = combined.getUnstagePatchForLines(new Set(rows));
    try {
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(patch.getFilePatches()),
        2,
      );
      await repository.applyPatchToIndex(patch);
    } finally {
      patch.dispose();
    }
    await coreRepositories[0].refreshStatusSnapshot();
    assert.deepEqual(await repository.getStagedChanges(), []);
    assert.deepEqual(
      (await repository.getUnstagedChanges()).map((row) => row.filePath),
      names,
    );
  });

  it("stages and unstages a dropped file only in the panel's repository", async (t) => {
    await commitPaths(["same.txt"]);
    await fs.appendFile(sourceFile(0), "worktree edit\n");
    const repository = repositories[0];
    const tab = buildTab();
    const attempt = t.mock.method(tab, "attemptFileStageOperation");
    async function readChanges() {
      await coreRepositories[0].refreshStatusSnapshot();
      const [unstagedChanges, stagedChanges] = await Promise.all([
        repository.getUnstagedChanges(),
        repository.getStagedChanges(),
      ]);
      return { unstagedChanges, stagedChanges };
    }

    stagingView = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: repository.getWorkingDirectoryPath(),
      attemptFileStageOperation: attempt,
      ...(await readChanges()),
    });
    tab.refStagingView.setter(stagingView);
    globalThis.attachToDOM(stagingView.element);
    for (const [source, target] of [
      ["unstaged", "staged"],
      ["staged", "unstaged"],
    ]) {
      const list = (key) => stagingView.listRefs.get(key).get();
      const row = list(source).firstElementChild;
      const options = { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() };
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      row.dispatchEvent(new DragEvent("dragstart", options));
      list(target).dispatchEvent(new DragEvent("dragover", options));
      list(target).dispatchEvent(new DragEvent("drop", options));
      row.dispatchEvent(new DragEvent("dragend", options));
      assert.deepEqual(
        attempt.mock.calls.map((call) => call.arguments),
        [[["same.txt"], source]],
      );
      const operation = attempt.mock.calls.at(-1).result;
      await operation.stageOperationPromise;
      const changes = await readChanges();
      assert.deepEqual(changes[source + "Changes"], []);
      assert.deepEqual(
        changes[target + "Changes"].map((item) => item.filePath),
        ["same.txt"],
      );
      await stagingView.update({ ...stagingView.props, ...changes });
      await operation.selectionUpdatePromise;
      assert.deepEqual(await repositories[1].getStagedChanges(), []);
      attempt.mock.resetCalls();
    }
    assert.ok((await fs.readFile(sourceFile(0), "utf8")).includes("worktree edit"));
  });

  it("keeps a confirmed merge abort on the repository named before the confirmation wait", async (t) => {
    const tab = buildTab();
    const confirmation = deferred();
    gates.push(confirmation);
    tab.props.confirm = () => confirmation.promise;
    // The outer execution boundary is controlled; neither scratch repository
    // has a merge in progress and this case claims command targeting only.
    const first = t.mock.method(repositories[0], "abortMerge", async () => {});
    const second = t.mock.method(repositories[1], "abortMerge", async () => {});
    const aborting = tab.abortMerge();
    work.push(aborting);
    await switchTab(tab);
    confirmation.resolve(0);
    await aborting;
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
  });

  for (const switchDuringWait of [false, true]) {
    it(`stages the accepted repository ${switchDuringWait ? "after a panel switch" : "in ordinary live use"}`, async (t) => {
      const tab = buildTab();
      const gate = hold(t, repositories[0], "pathHasMergeMarkers");
      const staging = tab.stageFiles(["same.txt"]);
      work.push(staging);
      await gate.entered;
      if (switchDuringWait) await switchTab(tab);
      gate.release();
      await staging;
      assert.deepEqual(
        (await repositories[0].getStagedChanges()).map((change) => change.filePath),
        ["same.txt"],
      );
      assert.deepEqual(await repositories[1].getStagedChanges(), []);
      assert.equal(await fs.readFile(sourceFile(1), "utf8"), "second repository\n");
    });

    it(`sets both local identity fields in the accepted repository ${switchDuringWait ? "after a panel switch" : "in ordinary live use"}`, async (t) => {
      const tab = buildTab();
      const secondIdentity = await Promise.all([
        repositories[1].getConfig("user.name"),
        repositories[1].getConfig("user.email"),
      ]);
      const gate = hold(t, repositories[0], "setConfig");
      const setting = tab.setLocalIdentity({
        username: "Controlled Audit Person",
        email: "controlled@example.invalid",
      });
      work.push(setting);
      await gate.entered;
      if (switchDuringWait) await switchTab(tab);
      gate.release();
      await setting;
      assert.equal(await repositories[0].getConfig("user.name"), "Controlled Audit Person");
      assert.equal(await repositories[0].getConfig("user.email"), "controlled@example.invalid");
      assert.deepEqual(
        await Promise.all([
          repositories[1].getConfig("user.name"),
          repositories[1].getConfig("user.email"),
        ]),
        secondIdentity,
      );
    });
  }
});
