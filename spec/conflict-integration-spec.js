/** @babel */
/** @jsx h */

import fs from "fs";
import os from "os";
import path from "path";
import { h, flushViews, createViewHost } from "./helpers/etch.js";

import EditorConflictController from "../lib/controllers/editor-conflict-controller.js";
import GitTabController from "../lib/controllers/git-tab-controller.js";
import GitShellOutStrategy from "../lib/git-shell-out-strategy.js";
import Conflict from "../lib/models/conflicts/conflict.js";
import ResolutionProgress from "../lib/models/conflicts/resolution-progress.js";
import Repository from "../lib/models/repository.js";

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
    expect(mergeFailed).toBe(true);
    expect((await strategy.exec(["ls-files", "-u"])).trim()).not.toBe("");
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

  function buildStageController(resolutionProgress, mergeConflicts, notificationManager) {
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository: panelRepository,
      notificationManager,
      resolutionProgress,
      workingDirectoryPath: workingDirectory,
      mergeConflicts,
      unstagedChanges: [],
      confirm: jasmine.createSpy("confirm"),
    };
    return controller;
  }

  // Keep the native Git setup on its own deadline. A timed-out spec starts
  // teardown even when an outstanding status refresh is still using the repo.
  describe("with standard and custom markers", () => {
    beforeEach(createTwoFileMergeConflict, 20000);
    it(
      "shares a path-limited status read and preserves known changes if that read fails",
      checkStatusFallback,
      20000,
    );
    it(
      "isolates editors, blocks dirty resolutions, and stages saved standard and custom markers",
      resolveTextConflicts,
    );
  });

  async function checkStatusFallback() {
    jasmine.useRealClock();
    fs.writeFileSync(path.join(workingDirectory, "staged.txt"), "staged\n");
    await strategy.stageFiles(["staged.txt"]);
    fs.writeFileSync(path.join(workingDirectory, "untracked.txt"), "untracked\n");
    const snapshot = await coreRepository.refreshStatusSnapshot();
    const getDiff = spyOn(coreRepository, "getDiff").and.callThrough();

    const [unstaged, staged, conflicts] = await Promise.all([
      panelRepository.getUnstagedChanges(),
      panelRepository.getStagedChanges(),
      panelRepository.getMergeConflicts(),
    ]);
    expect(getDiff).toHaveBeenCalledOnceWith({
      from: { type: "commit", revision: snapshot.head.oid },
      to: { type: "worktree" },
      paths: ["custom.txt", "standard.txt"],
      format: "name-status",
      detectRenames: false,
    });
    expect(unstaged).toEqual([{ filePath: "untracked.txt", status: "added" }]);
    expect(staged).toEqual([{ filePath: "staged.txt", status: "added" }]);
    expect(conflicts).toHaveSize(2);
    expect(conflicts[0].status.file).toBe("modified");

    const conflictPath = path.join(workingDirectory, "custom.txt");
    fs.writeFileSync(conflictPath, "main\n");
    panelRepository.observeFilesystemChange([{ path: conflictPath, action: "modified" }]);
    const resolved = await panelRepository.getStatusBundle();
    expect(coreRepository.getStatusSnapshot()).toBe(snapshot);
    expect(getDiff).toHaveBeenCalledTimes(2);
    expect(resolved.mergeConflictFiles["custom.txt"].file).toBe("equivalent");

    getDiff.and.rejectWith(new Error("Metadata read failed"));
    panelRepository.observeFilesystemChange([{ path: conflictPath, action: "modified" }]);
    const fallback = await panelRepository.getStatusBundle();
    expect(getDiff).toHaveBeenCalledTimes(3);
    expect(coreRepository.getStatusSnapshot()).toBe(snapshot);
    expect(fallback.branch.head).toBe("main");
    expect(fallback.stagedFiles).toEqual({ "staged.txt": "added" });
    expect(fallback.unstagedFiles).toEqual({ "untracked.txt": "added" });
    expect(Object.keys(fallback.mergeConflictFiles)).toEqual(["custom.txt", "standard.txt"]);
  }

  async function resolveTextConflicts() {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    expect(mergeConflicts.map((conflict) => conflict.filePath).sort()).toEqual([
      "custom.txt",
      "standard.txt",
    ]);

    const resolutionProgress = new ResolutionProgress();
    const standard = await mountConflictEditor("standard.txt", resolutionProgress);
    const custom = await mountConflictEditor("custom.txt", resolutionProgress);
    expect(standard.controller.state.conflicts.size).toBe(1);
    expect(custom.controller.state.conflicts.size).toBe(1);
    expect(custom.editor.getText()).toContain("<<<<<<<<<<<< HEAD");

    standard.editor.setCursorBufferPosition([0, 0]);
    lumine.commands.dispatch(standard.editor.getElement(), "git-panel:resolve-as-ours");
    await flushViews(async () => nextTurn());

    expect(normalizeEol(standard.editor.getText())).toBe("main\n");
    expect(standard.editor.getFileState()).toBe("modified");
    expect(custom.editor.getText()).toContain("<<<<<<<<<<<< HEAD");
    expect(custom.editor.getFileState()).toBe("unmodified");

    const notifications = {
      addWarning: jasmine.createSpy("addWarning"),
      addError: jasmine.createSpy("addError"),
    };
    const stageController = buildStageController(resolutionProgress, mergeConflicts, notifications);
    await stageController.stageFiles(["standard.txt"]);
    expect((await strategy.exec(["ls-files", "-u", "--", "standard.txt"])).trim()).not.toBe("");
    expect(notifications.addWarning).toHaveBeenCalled();

    await flushViews(async () => {
      await standard.editor.save();
      await standard.refreshResolutionProgress(standard.fullPath);
      await nextTurn();
    });
    expect(resolutionProgress.isStagingReady(standard.fullPath)).toBe(true);
    await stageController.stageFiles(["standard.txt"]);
    expect((await strategy.exec(["ls-files", "-u", "--", "standard.txt"])).trim()).toBe("");

    custom.editor.setCursorBufferPosition([0, 0]);
    lumine.commands.dispatch(custom.editor.getElement(), "git-panel:resolve-as-ours");
    await flushViews(async () => {
      await nextTurn();
      await custom.editor.save();
      await custom.refreshResolutionProgress(custom.fullPath);
      await nextTurn();
    });
    expect(normalizeEol(custom.editor.getText())).toBe("main\n");
    expect(resolutionProgress.isStagingReady(custom.fullPath)).toBe(true);
    await stageController.stageFiles(["custom.txt"]);

    expect((await strategy.exec(["ls-files", "-u"])).trim()).toBe("");
    expect(normalizeEol(fs.readFileSync(path.join(workingDirectory, "standard.txt"), "utf8"))).toBe(
      "main\n",
    );
    expect(normalizeEol(fs.readFileSync(path.join(workingDirectory, "custom.txt"), "utf8"))).toBe(
      "main\n",
    );
    expect(notifications.addError).not.toHaveBeenCalled();
  }

  describe("with a rebase conflict", () => {
    beforeEach(createRebaseConflict, 20000);
    it("keeps user-facing ours semantics while rebasing", resolveRebaseConflict);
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
    expect(rebaseFailed).toBe(true);
    expect(await panelRepository.isRebasing()).toBe(true);
  }

  async function resolveRebaseConflict() {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    expect(mergeConflicts.map((conflict) => conflict.filePath)).toEqual(["rebase.txt"]);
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

    expect(normalizeEol(rebase.editor.getText())).toBe("feature\n");
    expect(resolutionProgress.isStagingReady(rebase.fullPath)).toBe(true);
    const notifications = {
      addWarning: jasmine.createSpy("addWarning"),
      addError: jasmine.createSpy("addError"),
    };
    const stageController = buildStageController(resolutionProgress, mergeConflicts, notifications);
    await stageController.stageFiles(["rebase.txt"]);

    expect((await strategy.exec(["ls-files", "-u"])).trim()).toBe("");
    expect(normalizeEol(fs.readFileSync(rebase.fullPath, "utf8"))).toBe("feature\n");
    expect(notifications.addWarning).not.toHaveBeenCalled();
    expect(notifications.addError).not.toHaveBeenCalled();
  }

  describe("with conflicts that have no text markers", () => {
    beforeEach(createNonTextConflicts, 20000);
    it(
      "requires an explicit choice for binary and delete-modify conflicts",
      resolveNonTextConflicts,
    );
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
    expect(mergeFailed).toBe(true);
  }

  async function resolveNonTextConflicts() {
    const mergeConflicts = await panelRepository.getMergeConflicts();
    expect(mergeConflicts.map((conflict) => conflict.filePath).sort()).toEqual([
      "binary.bin",
      "delete-modify.txt",
    ]);
    expect(await panelRepository.pathHasMergeMarkers("binary.bin")).toBe(false);
    expect(await panelRepository.pathHasMergeMarkers("delete-modify.txt")).toBe(false);

    const resolutionProgress = new ResolutionProgress();
    for (const conflict of mergeConflicts) {
      resolutionProgress.reportDiskMarkerCount(path.join(workingDirectory, conflict.filePath), 0);
      expect(
        resolutionProgress.getStatus(path.join(workingDirectory, conflict.filePath)).reason,
      ).toBe("choice");
    }

    const notifications = {
      addWarning: jasmine.createSpy("addWarning"),
      addError: jasmine.createSpy("addError"),
    };
    const stageController = buildStageController(resolutionProgress, mergeConflicts, notifications);
    stageController.props.confirm.and.returnValue(Promise.resolve(1));
    await stageController.stageFiles(["binary.bin"]);
    expect((await strategy.exec(["ls-files", "-u", "--", "binary.bin"])).trim()).not.toBe("");

    stageController.props.confirm.and.returnValue(Promise.resolve(0));
    await stageController.stageFiles(["binary.bin", "delete-modify.txt"]);
    expect((await strategy.exec(["ls-files", "-u"])).trim()).toBe("");
    expect(
      normalizeEol(fs.readFileSync(path.join(workingDirectory, "delete-modify.txt"), "utf8")),
    ).toBe("feature keeps this file\n");
    expect(notifications.addWarning).not.toHaveBeenCalled();
    expect(notifications.addError).not.toHaveBeenCalled();
  }
});
