/** @babel */
/** @jsx h */
import path from "path";

import { View, h } from "../etch/view.js";
import { TextBuffer } from "lumine";

import GitTabView from "../views/git-tab-view.js";
import UserStore from "../models/user-store.js";
import RefHolder from "../models/ref-holder.js";
import { sameWorkingDirectory } from "../models/patch-document.js";
import { mapWithConcurrency, withBusyMessage } from "../helpers.js";
import { isGitError } from "../git-errors.js";
import { keyForPath } from "../models/conflicts/resolution-progress.js";
import { acceptScalarInputs } from "../scalar-input.js";

// Staging scans every text path in bounded chunks for merge markers.
// Keep the reads in flight few enough that staging a large working directory
// does not exhaust file descriptors.
const MERGE_MARKER_CONCURRENCY = 16;

export function pathsForStageAll(props, stageStatus) {
  const changes = stageStatus === "staged" ? props.stagedChanges : props.unstagedChanges;
  return changes.map((change) => change.filePath);
}

export default class GitTabController extends View {
  static focus = {
    ...GitTabView.focus,
  };

  constructor(props, children) {
    super(props, children);

    this.stagingOperationInProgress = false;
    this.commitPreparationEpoch = 0;
    this.lastFocus = GitTabView.focus.STAGING;
    this.pendingFocus = null;

    this.refView = new RefHolder();
    this.refRoot = new RefHolder();
    this.refStagingView = new RefHolder();

    this.state = {
      selectedCoAuthors: [],
      editingIdentity: false,
      manuallyEditingIdentity: false,
    };

    this.usernameBuffer = new TextBuffer({ text: props.username });
    this.usernameBuffer.retain();
    this.emailBuffer = new TextBuffer({ text: props.email });
    this.emailBuffer.retain();

    this.userStore = new UserStore({
      repository: this.props.repository,
      config: this.props.config,
    });

    this.initialize();
  }

  static deriveState(props, state) {
    if (state.manuallyEditingIdentity) {
      return null;
    }

    return {
      editingIdentity:
        !props.fetchInProgress &&
        props.repository.isPresent() &&
        !props.repositoryDrift &&
        (props.username === "" || props.email === ""),
    };
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      <GitTabView
        ref={this.refView.setter}
        refRoot={this.refRoot}
        refStagingView={this.refStagingView}
        isLoading={this.props.fetchInProgress}
        gitTabStartup={this.props.gitTabStartup}
        isSwitchingRepository={this.props.isSwitchingRepository}
        editingIdentity={this.state.editingIdentity}
        repository={this.props.repository}
        usernameBuffer={this.usernameBuffer}
        emailBuffer={this.emailBuffer}
        lastCommit={this.props.lastCommit}
        recentCommits={this.props.recentCommits}
        hasMoreRecentCommits={this.props.hasMoreRecentCommits}
        loadMoreRecentCommits={this.props.loadMoreRecentCommits}
        isMerging={this.props.isMerging}
        isRebasing={this.props.isRebasing}
        hasUndoHistory={this.props.hasUndoHistory}
        currentBranch={this.props.currentBranch}
        unstagedChanges={this.props.unstagedChanges}
        stagedChanges={this.props.stagedChanges}
        mergeConflicts={this.props.mergeConflicts}
        workingDirectoryPath={this.props.workingDirectoryPath || this.props.currentWorkDir}
        mergeMessage={this.props.mergeMessage}
        userStore={this.userStore}
        selectedCoAuthors={this.state.selectedCoAuthors}
        updateSelectedCoAuthors={this.updateSelectedCoAuthors}
        resolutionProgress={this.props.resolutionProgress}
        workspace={this.props.workspace}
        commands={this.props.commands}
        grammars={this.props.grammars}
        tooltips={this.props.tooltips}
        notificationManager={this.props.notificationManager}
        project={this.props.project}
        confirm={this.props.confirm}
        config={this.props.config}
        toggleIdentityEditor={this.toggleIdentityEditor}
        closeIdentityEditor={this.closeIdentityEditor}
        setLocalIdentity={this.setLocalIdentity}
        setGlobalIdentity={this.setGlobalIdentity}
        repositorySetup={this.props.repositorySetup}
        openFiles={this.props.openFiles}
        discardWorkDirChangesForPaths={this.props.discardWorkDirChangesForPaths}
        undoLastDiscard={this.props.undoLastDiscard}
        attemptFileStageOperation={this.attemptFileStageOperation}
        attemptStageAllOperation={this.attemptStageAllOperation}
        prepareToCommit={this.prepareToCommit}
        commit={this.commit}
        undoLastCommit={this.undoLastCommit}
        checkout={this.checkout}
        abortMerge={this.abortMerge}
        resolveAsOurs={this.resolveAsOurs}
        resolveAsTheirs={this.resolveAsTheirs}
      />,
    );
  }

  didMount() {
    this.refreshResolutionProgress(false, false);
    this.refRoot.map((root) => {
      root.addEventListener("focusin", this.rememberLastFocus);
      root.addEventListener("focusout", this.rememberLastFocus);
    });

    if (this.props.controllerRef) {
      this.props.controllerRef.setter(this);
    }
  }

  didUpdate(prevProps) {
    this.userStore.setRepository(this.props.repository);
    // Repository updates may be caused by edits made outside the editor. Recount persisted
    // conflict contents even when this path has been seen before.
    this.refreshResolutionProgress(false, true);
    this.focusPendingTarget();

    if (prevProps.username !== this.props.username) {
      this.usernameBuffer.setTextViaDiff(this.props.username);
    }

    if (prevProps.email !== this.props.email) {
      this.emailBuffer.setTextViaDiff(this.props.email);
    }
  }

  willDestroy() {
    this.refRoot.map((root) => {
      root.removeEventListener("focusin", this.rememberLastFocus);
      root.removeEventListener("focusout", this.rememberLastFocus);
    });
    this.userStore.dispose();
    this.usernameBuffer.release();
    this.emailBuffer.release();
    this.props.controllerRef?.setter(null);
  }

  /*
   * Begin (but don't await) an async conflict-counting task for each merge conflict path that has no conflict
   * marker count yet. Buffer counts and persisted-file counts are tracked separately, so open files are counted too.
   *
   * includeOpen - retained for call-site compatibility; open files are always counted on disk
   * includeCounted - update marker counts for files that have been counted before
   */
  refreshResolutionProgress(includeOpen, includeCounted) {
    if (this.props.fetchInProgress) {
      return;
    }

    const conflictPaths = this.props.mergeConflicts.map((conflict) =>
      path.join(this.props.workingDirectoryPath, conflict.filePath),
    );
    this.props.resolutionProgress.retainPaths(conflictPaths);

    for (let i = 0; i < this.props.mergeConflicts.length; i++) {
      const conflictPath = conflictPaths[i];

      if (
        !includeCounted &&
        this.props.resolutionProgress.getRemaining(conflictPath) !== undefined
      ) {
        continue;
      }

      this.props.refreshResolutionProgress(conflictPath);
    }
  }

  attemptStageAllOperation = (stageStatus) => {
    return this.attemptFileStageOperation(pathsForStageAll(this.props, stageStatus), stageStatus);
  };

  attemptFileStageOperation = (filePaths, stageStatus) => {
    if (this.stagingOperationInProgress) {
      return {
        stageOperationPromise: Promise.resolve(),
        selectionUpdatePromise: Promise.resolve(),
      };
    }

    this.stagingOperationInProgress = true;

    const fileListUpdatePromise = this.refStagingView
      .map((view) => {
        return view.getNextListUpdatePromise();
      })
      .getOr(Promise.resolve());
    const verb = stageStatus === "staged" ? "Unstaging" : "Staging";
    const target =
      filePaths.length === 1 && filePaths[0] === "."
        ? "all changes"
        : `${filePaths.length} ${filePaths.length === 1 ? "file" : "files"}`;
    const stageOperation =
      stageStatus === "staged"
        ? () => this.unstageFiles(filePaths)
        : () => this.stageFiles(filePaths);
    let stageOperationPromise = withBusyMessage(
      this.props.busySignal,
      `${verb} ${target}`,
      stageOperation,
    );
    stageOperationPromise = stageOperationPromise.catch((e) => {
      // A failed operation never changes the lists, so the list-update promise
      // guarding re-entry would keep every further click swallowed. Re-arm.
      this.stagingOperationInProgress = false;
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
      this.props.notificationManager.addError(`${verb} failed`, {
        detail: e.message,
        dismissable: true,
      });
    });
    // Both, never the list update alone: it resolves on whichever list update
    // lands next, and a refresh the operation did not cause opened the guard
    // while the operation was still running. Every further click then started
    // another concurrent stage of the same paths.
    const selectionUpdatePromise = Promise.all([stageOperationPromise, fileListUpdatePromise]).then(
      () => {
        this.stagingOperationInProgress = false;
      },
    );

    return { stageOperationPromise, selectionUpdatePromise };
  };

  async stageFiles(filePaths) {
    const props = this.props;
    if (filePaths.includes(".")) {
      filePaths = props.unstagedChanges.map((change) => change.filePath);
    }
    const pathsToStage = new Set(filePaths);
    const mergeConflictPaths = new Set(
      props.mergeConflicts.map((conflict) => keyForPath(conflict.filePath)),
    );

    const mergeMarkers = await mapWithConcurrency(
      filePaths,
      MERGE_MARKER_CONCURRENCY,
      async (filePath) => {
        const fullPath = path.join(props.workingDirectoryPath, filePath);
        return {
          filePath,
          fullPath,
          isMergeConflict: mergeConflictPaths.has(keyForPath(filePath)),
          resolutionStatus: props.resolutionProgress.getStatus(fullPath),
          hasMarkers: await props.repository.pathHasMergeMarkers(filePath),
        };
      },
    );

    const blockedConflictPaths = [];
    for (const {
      filePath,
      fullPath,
      isMergeConflict,
      resolutionStatus,
      hasMarkers,
    } of mergeMarkers) {
      if (isMergeConflict && resolutionStatus.reason === "choice" && !hasMarkers) {
        const choice = await props.confirm({
          message: "Stage the current conflict resolution?",
          detail: `No text conflict markers were found. Staging will keep the current working-tree contents.\n${filePath}`,
          buttons: ["Stage Resolution", "Cancel"],
        });
        if (choice === 0) {
          props.resolutionProgress.markResolutionSelected(fullPath);
        } else {
          pathsToStage.delete(filePath);
        }
        continue;
      }
      if (isMergeConflict && (!resolutionStatus.ready || hasMarkers)) {
        pathsToStage.delete(filePath);
        blockedConflictPaths.push(filePath);
        continue;
      }
      if (hasMarkers) {
        const choice = await props.confirm({
          message: "File contains merge markers: ",
          detail: `Do you still want to stage this file?\n${filePath}`,
          buttons: ["Stage", "Cancel"],
        });
        if (choice !== 0) {
          pathsToStage.delete(filePath);
        }
      }
    }

    if (blockedConflictPaths.length > 0) {
      props.notificationManager.addWarning("Merge conflicts are not ready to stage", {
        description: "Save marker-free resolutions first.",
        detail: blockedConflictPaths.join("\n"),
        detailCollapsed: blockedConflictPaths.length > 1,
        dismissable: true,
      });
    }

    return pathsToStage.size > 0
      ? props.repository.stageFiles(Array.from(pathsToStage))
      : Promise.resolve(null);
  }

  unstageFiles(filePaths) {
    return this.props.repository.unstageFiles(filePaths);
  }

  update(props, children) {
    if (props?.repository !== this.props.repository) this.commitPreparationEpoch++;
    return super.update(props, children);
  }

  prepareToCommit = async () => {
    const epoch = this.commitPreparationEpoch;
    const repository = this.props.repository;
    const switched = await this.props.ensureGitTab();
    return (
      !switched &&
      !this.destroyed &&
      epoch === this.commitPreparationEpoch &&
      repository === this.props.repository
    );
  };

  commit = (message, options) => {
    return this.props.repository.commit(message, options);
  };

  updateSelectedCoAuthors = (selectedCoAuthors, newAuthor) => {
    if (newAuthor) {
      this.userStore.addUsers([newAuthor]);
      selectedCoAuthors = selectedCoAuthors.concat([newAuthor]);
    }
    this.updateState({ selectedCoAuthors });
  };

  undoLastCommit = async () => {
    try {
      const repo = this.props.repository;
      const lastCommit = await repo.getLastCommit();
      if (lastCommit.isUnbornRef()) {
        return null;
      }

      // Restore the message and co-authors before the reset even starts — a
      // cache hit makes this instant, so the commit box is already filled by
      // the time the undone files land in the staged list.
      const previousMessage = repo.getCommitMessage();
      const previousCoAuthors = this.state.selectedCoAuthors;
      repo.setCommitMessage(lastCommit.getFullMessage());
      this.updateSelectedCoAuthors(lastCommit.getCoAuthors());

      try {
        await withBusyMessage(this.props.busySignal, "Undoing last commit", () =>
          repo.undoLastCommit(),
        );
      } catch (e) {
        // The reset failed: put the box back the way it was.
        repo.setCommitMessage(previousMessage);
        this.updateState({ selectedCoAuthors: previousCoAuthors });
        throw e;
      }

      this.pendingFocus = GitTabView.focus.STAGED;
      this.focusPendingTarget();
    } catch (e) {
      this.props.notificationManager.addError("Unable to undo the last commit", {
        detail: e.message,
        dismissable: true,
      });
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }

    return null;
  };

  abortMerge = async () => {
    const { repository, confirm } = this.props;
    const choice = await confirm({
      message: "Abort merge",
      detail: "Are you sure?",
      buttons: ["Abort", "Cancel"],
    });
    if (choice !== 0) {
      return;
    }

    try {
      await repository.abortMerge();
    } catch (e) {
      if (e.code === "EDIRTYSTAGED") {
        this.props.notificationManager.addError(
          "Cannot abort the merge while a file is dirty and staged",
          {
            detail: `Path: ${e.path}`,
            dismissable: true,
          },
        );
      } else {
        this.props.notificationManager.addError("Unable to abort the merge", {
          detail: e.message,
          dismissable: true,
        });
        if (lumine.config.get("git-panel.debug")) console.error(e);
      }
    }
  };

  resolveAsOurs = async (paths) => {
    if (this.props.fetchInProgress) {
      return;
    }

    try {
      const side = this.props.isRebasing ? "theirs" : "ours";
      await this.props.repository.checkoutSide(side, paths);
      paths.forEach((filePath) =>
        this.props.resolutionProgress.markResolutionSelected(
          path.join(this.props.workingDirectoryPath, filePath),
        ),
      );
      this.refreshResolutionProgress(false, true);
    } catch (e) {
      this.props.notificationManager.addError("Unable to resolve conflicts as ours", {
        detail: e.message,
        dismissable: true,
      });
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }
  };

  resolveAsTheirs = async (paths) => {
    if (this.props.fetchInProgress) {
      return;
    }

    try {
      const side = this.props.isRebasing ? "ours" : "theirs";
      await this.props.repository.checkoutSide(side, paths);
      paths.forEach((filePath) =>
        this.props.resolutionProgress.markResolutionSelected(
          path.join(this.props.workingDirectoryPath, filePath),
        ),
      );
      this.refreshResolutionProgress(false, true);
    } catch (e) {
      this.props.notificationManager.addError("Unable to resolve conflicts as theirs", {
        detail: e.message,
        dismissable: true,
      });
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }
  };

  checkout = async (branchName, options) => {
    try {
      return await this.props.repository.checkout(branchName, options);
    } catch (e) {
      if (!isGitError(e) && lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }
    return null;
  };

  rememberLastFocus = (event) => {
    this.lastFocus =
      this.refView.map((view) => view.getFocus(event.target)).getOr(null) ||
      GitTabView.focus.STAGING;
  };

  toggleIdentityEditor = () =>
    this.updateState((before) => ({
      editingIdentity: !before.editingIdentity,
      manuallyEditingIdentity: !before.editingIdentity,
    }));

  closeIdentityEditor = () =>
    this.updateState({
      editingIdentity: false,
      manuallyEditingIdentity: false,
    });

  setLocalIdentity = () => this.setIdentity({});

  setGlobalIdentity = () => this.setIdentity({ global: true });

  async setIdentity(options) {
    if (!acceptScalarInputs(this.usernameBuffer, this.emailBuffer)) return;
    const repository = this.props.repository;
    const newUsername = this.usernameBuffer.getText();
    const newEmail = this.emailBuffer.getText();

    try {
      if (newUsername.length > 0 || options.global) {
        await repository.setConfig("user.name", newUsername, options);
      } else {
        await repository.unsetConfig("user.name");
      }

      if (newEmail.length > 0 || options.global) {
        await repository.setConfig("user.email", newEmail, options);
      } else {
        await repository.unsetConfig("user.email");
      }
      this.closeIdentityEditor();
    } catch (error) {
      this.props.notificationManager.addError("Unable to save Git identity", {
        detail: error.message,
        dismissable: true,
      });
    }
  }

  restoreFocus() {
    this.refView.map((view) => view.setFocus(this.lastFocus));
  }

  focusPendingTarget() {
    if (this.pendingFocus === null) {
      return;
    }

    if (this.pendingFocus === GitTabView.focus.STAGED && this.props.stagedChanges.length === 0) {
      return;
    }

    if (this.refView.map((view) => view.setFocus(this.pendingFocus)).getOr(false)) {
      this.pendingFocus = null;
    }
  }

  hasFocus() {
    return this.refRoot.map((root) => root.contains(document.activeElement)).getOr(false);
  }

  wasActivated(isStillActive) {
    process.nextTick(() => {
      !this.destroyed && isStillActive() && this.restoreFocus();
    });
  }

  focusAndSelectStagingItem(filePath, stagingStatus) {
    return this.refView
      .map((view) => view.focusAndSelectStagingItem(filePath, stagingStatus))
      .getOr(null);
  }

  async focusAndSelectPatches(document) {
    const view = this.refStagingView.getOr(null);
    if (!view || !sameWorkingDirectory(view.props.workingDirectoryPath, document.workingDirectory))
      return;
    await view.updateState(({ selection }) => ({
      selection: selection.selectPatches(document.entries),
    }));
    if (!view.destroyed) view.setFocus(GitTabView.focus.STAGING);
  }

  focusAndSelectCommitPreviewButton() {
    return this.refView.map((view) => view.focusAndSelectCommitPreviewButton());
  }

  focusAndSelectRecentCommit() {
    return this.refView.map((view) => view.focusAndSelectRecentCommit());
  }

  quietlySelectItem(filePath, stagingStatus) {
    return this.refView.map((view) => view.quietlySelectItem(filePath, stagingStatus)).getOr(null);
  }
}
