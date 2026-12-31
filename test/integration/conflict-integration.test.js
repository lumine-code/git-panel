/** @babel */
/** @jsx h */
import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import fs from "fs";
import os from "os";
import path from "path";
import { h, flushViews, createViewHost } from "../helpers/etch.js";

import EditorConflictController from "../../lib/controllers/editor-conflict-controller.js";
import GitTabController from "../../lib/controllers/git-tab-controller.js";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import Conflict from "../../lib/models/conflicts/conflict.js";
import ResolutionProgress from "../../lib/models/conflicts/resolution-progress.js";

const requireCurrent = createRequire(import.meta.url);

async function nextTurn() {
  await new Promise((resolve) => setImmediate(resolve));
}

function normalizeEol(text) {
  return text.replace(/\r\n/g, "\n");
}

describe("conflict resolution against a real Git repository", () => {
  let workingDirectory;
  let coreRepository;
  let panelRepository;
  let strategy;
  let editors;
  let roots;
  let containers;

  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    editors = [];
    roots = [];
    containers = [];

    workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-conflict-drive-")),
    );
    coreRepository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    strategy = new GitShellOutStrategy(workingDirectory);
    // A previous suite can reload the package. Repository and its lazy
    // state constructors must share the same registration map.
    const Repository = requireCurrent("../../lib/models/repository.js").default;
    panelRepository = new Repository(workingDirectory);
    await panelRepository.getLoadPromise();
    await strategy.setConfig("user.name", "Git Panel Conflict Specs");
    await strategy.setConfig("user.email", "conflicts@lumine.invalid");
  });

  afterEach(async () => {
    for (const root of roots) {
      await flushViews(async () => root.destroy());
    }
    containers.forEach((container) => container.remove());
    editors.forEach((editor) => editor.destroy());
    panelRepository?.destroy();
    strategy?.destroy();
    if (coreRepository) lumine.repositories.forget(coreRepository);
  });

  async function createDivergingBranches({ base, feature, main }) {
    // Only the finished history is a test input. Refresh the repository once
    // after constructing it instead of after every checkout, add and commit.
    await coreRepository.getOperations().runWorkflow("prepare-conflict", async (git) => {
      async function writeAndCommit(contentsByPath, message) {
        for (const [filePath, contents] of Object.entries(contentsByPath)) {
          const target = path.join(workingDirectory, filePath);
          if (contents === null) fs.unlinkSync(target);
          else fs.writeFileSync(target, contents);
        }
        await git.stageFiles(Object.keys(contentsByPath));
        await git.commit(message);
      }

      await writeAndCommit(base, "base");
      await git.checkout("feature", { createNew: true });
      await writeAndCommit(feature, "feature changes");
      await git.checkout("main");
      await writeAndCommit(main, "main changes");
    });
  }

  async function createTwoFileMergeConflict() {
    await createDivergingBranches({
      base: {
        ".gitattributes": "custom.txt conflict-marker-size=12\n",
        "standard.txt": "base\n",
        "custom.txt": "base\n",
      },
      feature: { "standard.txt": "feature\n", "custom.txt": "feature\n" },
      main: { "standard.txt": "main\n", "custom.txt": "main\n" },
    });

    let mergeFailed = false;
    try {
      await strategy.merge("feature");
    } catch (_error) {
      mergeFailed = true;
    }
    assert.equal(mergeFailed, true);
    assert.notEqual((await strategy.exec(["ls-files", "-u"])).trim(), "");
  }

  async function diskMarkerCount(filePath) {
    return Conflict.countFromStream(fs.createReadStream(filePath, { encoding: "utf8" }));
  }

  async function mountConflictEditor(relativePath, resolutionProgress, { isRebase = false } = {}) {
    const fullPath = path.join(workingDirectory, relativePath);
    const editor = await lumine.workspace.open(fullPath, { activatePane: false });
    editors.push(editor);

    const container = document.createElement("div");
    document.body.appendChild(container);
    containers.push(container);
    const root = createViewHost(container);
    roots.push(root);

    const refreshResolutionProgress = async (filePath) => {
      const count = await diskMarkerCount(filePath);
      resolutionProgress.reportDiskMarkerCount(filePath, count);
      return count;
    };
    await refreshResolutionProgress(fullPath);

    let controller;
    await flushViews(async () => {
      root.update(
        <EditorConflictController
          ref={(instance) => (controller = instance)}
          editor={editor}
          isRebase={isRebase}
          resolutionProgress={resolutionProgress}
          refreshResolutionProgress={refreshResolutionProgress}
          commands={lumine.commands}
        />,
      );
    });

    return { controller, editor, fullPath, refreshResolutionProgress };
  }

  function buildStageController(t, resolutionProgress, mergeConflicts, notificationManager) {
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository: panelRepository,
      notificationManager,
      resolutionProgress,
      workingDirectoryPath: workingDirectory,
      mergeConflicts,
      unstagedChanges: [],
      confirm: t.mock.fn(),
    };
    return controller;
  }

  // Keep the native Git setup on its own deadline. A timed-out spec starts
  // teardown even when an outstanding status refresh is still using the repo.
  describe("with standard and custom markers", () => {
    beforeEach(() => createTwoFileMergeConflict(), { timeout: 20000 });
    it(
      "shares a path-limited status read and preserves known changes if that read fails",
      { timeout: 20000 },
      (t) => checkStatusFallback(t),
    );
    it("isolates editors, blocks dirty resolutions, and stages saved standard and custom markers", (t) =>
      resolveTextConflicts(t));
  });

  async function checkStatusFallback(t) {
    fs.writeFileSync(path.join(workingDirectory, "staged.txt"), "staged\n");
    await strategy.stageFiles(["staged.txt"]);
    fs.writeFileSync(path.join(workingDirectory, "untracked.txt"), "untracked\n");
    const snapshot = await coreRepository.refreshStatusSnapshot();
    const getDiff = t.mock.method(coreRepository, "getDiff");

    const [unstaged, staged, conflicts] = await Promise.all([
      panelRepository.getUnstagedChanges(),
      panelRepository.getStagedChanges(),
      panelRepository.getMergeConflicts(),
    ]);
    assert.deepEqual(globalThis.callArgs(getDiff), [
      [
        {
          from: { type: "commit", revision: snapshot.head.oid },
          to: { type: "worktree" },
          paths: ["custom.txt", "standard.txt"],
          format: "name-status",
          detectRenames: false,
        },
      ],
    ]);
    assert.deepEqual(unstaged, [{ filePath: "untracked.txt", status: "added" }]);
    assert.deepEqual(staged, [{ filePath: "staged.txt", status: "added" }]);
    assert.equal(conflicts.length, 2);
    assert.equal(conflicts[0].status.file, "modified");

    const conflictPath = path.join(workingDirectory, "custom.txt");
    fs.writeFileSync(conflictPath, "main\n");
    panelRepository.observeFilesystemChange([{ path: conflictPath, action: "modified" }]);
    const resolved = await panelRepository.getStatusBundle();
    assert.equal(coreRepository.getStatusSnapshot(), snapshot);
    assert.equal(getDiff.mock.callCount(), 2);
    assert.equal(resolved.mergeConflictFiles["custom.txt"].file, "equivalent");

    const mockFailure = new Error("Metadata read failed");
    getDiff.mock.mockImplementation(() => Promise.reject(mockFailure));
    panelRepository.observeFilesystemChange([{ path: conflictPath, action: "modified" }]);
    const fallback = await panelRepository.getStatusBundle();
    assert.equal(getDiff.mock.callCount(), 3);
    assert.equal(coreRepository.getStatusSnapshot(), snapshot);
    assert.equal(fallback.branch.head, "main");
    assert.deepEqual(fallback.stagedFiles, { "staged.txt": "added" });
    assert.deepEqual(fallback.unstagedFiles, { "untracked.txt": "added" });
    assert.deepEqual(Object.keys(fallback.mergeConflictFiles), ["custom.txt", "standard.txt"]);
  }

  async function resolveTextConflicts(t) {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    assert.deepEqual(mergeConflicts.map((conflict) => conflict.filePath).sort(), [
      "custom.txt",
      "standard.txt",
    ]);

    const resolutionProgress = new ResolutionProgress();
    const standard = await mountConflictEditor("standard.txt", resolutionProgress);
    const custom = await mountConflictEditor("custom.txt", resolutionProgress);
    assert.equal(standard.controller.state.conflicts.size, 1);
    assert.equal(custom.controller.state.conflicts.size, 1);
    assert.ok(custom.editor.getText().includes("<<<<<<<<<<<< HEAD"));

    standard.editor.setCursorBufferPosition([0, 0]);
    lumine.commands.dispatch(standard.editor.getElement(), "git-panel:resolve-as-ours");
    await flushViews(async () => nextTurn());

    assert.equal(normalizeEol(standard.editor.getText()), "main\n");
    assert.equal(standard.editor.getFileState(), "modified");
    assert.ok(custom.editor.getText().includes("<<<<<<<<<<<< HEAD"));
    assert.equal(custom.editor.getFileState(), "unmodified");

    const notifications = {
      addWarning: t.mock.fn(),
      addError: t.mock.fn(),
    };
    const stageController = buildStageController(
      t,
      resolutionProgress,
      mergeConflicts,
      notifications,
    );
    await stageController.stageFiles(["standard.txt"]);
    assert.notEqual((await strategy.exec(["ls-files", "-u", "--", "standard.txt"])).trim(), "");
    assert.ok(notifications.addWarning.mock.callCount() > 0);

    await flushViews(async () => {
      await standard.editor.save();
      await standard.refreshResolutionProgress(standard.fullPath);
      await nextTurn();
    });
    assert.equal(resolutionProgress.isStagingReady(standard.fullPath), true);
    await stageController.stageFiles(["standard.txt"]);
    assert.equal((await strategy.exec(["ls-files", "-u", "--", "standard.txt"])).trim(), "");

    custom.editor.setCursorBufferPosition([0, 0]);
    lumine.commands.dispatch(custom.editor.getElement(), "git-panel:resolve-as-ours");
    await flushViews(async () => {
      await nextTurn();
      await custom.editor.save();
      await custom.refreshResolutionProgress(custom.fullPath);
      await nextTurn();
    });
    assert.equal(normalizeEol(custom.editor.getText()), "main\n");
    assert.equal(resolutionProgress.isStagingReady(custom.fullPath), true);
    await stageController.stageFiles(["custom.txt"]);

    assert.equal((await strategy.exec(["ls-files", "-u"])).trim(), "");
    assert.equal(
      normalizeEol(fs.readFileSync(path.join(workingDirectory, "standard.txt"), "utf8")),
      "main\n",
    );
    assert.equal(
      normalizeEol(fs.readFileSync(path.join(workingDirectory, "custom.txt"), "utf8")),
      "main\n",
    );
    assert.equal(notifications.addError.mock.callCount(), 0);
  }

  describe("with a rebase conflict", () => {
    beforeEach(() => createRebaseConflict(), { timeout: 20000 });
    it("keeps user-facing ours semantics while rebasing", (t) => resolveRebaseConflict(t));
  });

  async function createRebaseConflict() {
    await createDivergingBranches({
      base: { "rebase.txt": "base\n" },
      feature: { "rebase.txt": "feature\n" },
      main: { "rebase.txt": "main\n" },
    });
    await strategy.checkout("feature");

    let rebaseFailed = false;
    try {
      await strategy.exec(["rebase", "main"], { writeOperation: true });
    } catch (_error) {
      rebaseFailed = true;
    }
    assert.equal(rebaseFailed, true);
    assert.equal(await panelRepository.isRebasing(), true);
  }

  async function resolveRebaseConflict(t) {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    assert.deepEqual(
      mergeConflicts.map((conflict) => conflict.filePath),
      ["rebase.txt"],
    );
    const resolutionProgress = new ResolutionProgress();
    const rebase = await mountConflictEditor("rebase.txt", resolutionProgress, {
      isRebase: true,
    });

    rebase.editor.setCursorBufferPosition([0, 0]);
    lumine.commands.dispatch(rebase.editor.getElement(), "git-panel:resolve-as-ours");
    await flushViews(async () => {
      await nextTurn();
      await rebase.editor.save();
      await rebase.refreshResolutionProgress(rebase.fullPath);
      await nextTurn();
    });

    assert.equal(normalizeEol(rebase.editor.getText()), "feature\n");
    assert.equal(resolutionProgress.isStagingReady(rebase.fullPath), true);
    const notifications = {
      addWarning: t.mock.fn(),
      addError: t.mock.fn(),
    };
    const stageController = buildStageController(
      t,
      resolutionProgress,
      mergeConflicts,
      notifications,
    );
    await stageController.stageFiles(["rebase.txt"]);

    assert.equal((await strategy.exec(["ls-files", "-u"])).trim(), "");
    assert.equal(normalizeEol(fs.readFileSync(rebase.fullPath, "utf8")), "feature\n");
    assert.equal(notifications.addWarning.mock.callCount(), 0);
    assert.equal(notifications.addError.mock.callCount(), 0);
  }

  describe("with conflicts that have no text markers", () => {
    beforeEach(() => createNonTextConflicts(), { timeout: 20000 });
    it("requires an explicit choice for binary and delete-modify conflicts", (t) =>
      resolveNonTextConflicts(t));
  });

  async function createNonTextConflicts() {
    await createDivergingBranches({
      base: {
        ".gitattributes": "binary.bin binary\n",
        "binary.bin": Buffer.from([0, 1, 2, 3]),
        "delete-modify.txt": "base\n",
      },
      feature: {
        "binary.bin": Buffer.from([0, 4, 5, 6]),
        "delete-modify.txt": "feature keeps this file\n",
      },
      main: { "binary.bin": Buffer.from([0, 7, 8, 9]), "delete-modify.txt": null },
    });

    let mergeFailed = false;
    try {
      await strategy.merge("feature");
    } catch (_error) {
      mergeFailed = true;
    }
    assert.equal(mergeFailed, true);
  }

  async function resolveNonTextConflicts(t) {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    assert.deepEqual(mergeConflicts.map((conflict) => conflict.filePath).sort(), [
      "binary.bin",
      "delete-modify.txt",
    ]);
    assert.equal(await panelRepository.pathHasMergeMarkers("binary.bin"), false);
    assert.equal(await panelRepository.pathHasMergeMarkers("delete-modify.txt"), false);

    const resolutionProgress = new ResolutionProgress();
    for (const conflict of mergeConflicts) {
      resolutionProgress.reportDiskMarkerCount(path.join(workingDirectory, conflict.filePath), 0);
      assert.equal(
        resolutionProgress.getStatus(path.join(workingDirectory, conflict.filePath)).reason,
        "choice",
      );
    }

    const notifications = {
      addWarning: t.mock.fn(),
      addError: t.mock.fn(),
    };
    const stageController = buildStageController(
      t,
      resolutionProgress,
      mergeConflicts,
      notifications,
    );
    const mockResult = Promise.resolve(1);
    stageController.props.confirm.mock.mockImplementation(() => mockResult);
    await stageController.stageFiles(["binary.bin"]);
    assert.notEqual((await strategy.exec(["ls-files", "-u", "--", "binary.bin"])).trim(), "");

    const mockResult2 = Promise.resolve(0);
    stageController.props.confirm.mock.mockImplementation(() => mockResult2);
    await stageController.stageFiles(["binary.bin", "delete-modify.txt"]);
    assert.equal((await strategy.exec(["ls-files", "-u"])).trim(), "");
    assert.equal(
      normalizeEol(fs.readFileSync(path.join(workingDirectory, "delete-modify.txt"), "utf8")),
      "feature keeps this file\n",
    );
    assert.equal(notifications.addWarning.mock.callCount(), 0);
    assert.equal(notifications.addError.mock.callCount(), 0);
  }
});
