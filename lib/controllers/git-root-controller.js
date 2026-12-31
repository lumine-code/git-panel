/** @babel */
/** @jsx h */
import { createRequire } from "node:module";
import { createReadStream } from "fs";
import fs from "fs/promises";
import path from "path";
import { View, h, Fragment } from "../etch/view.js";
import { CompositeDisposable, Disposable } from "lumine";

import PaneItem from "../lumine/pane-item.js";
import { openCommitDetailItem } from "../views/open-commit-dialog.js";
import PatchItem from "../items/patch-item.js";
import PatchDocument, { sameWorkingDirectory } from "../models/patch-document.js";
import gitDockItem from "../items/git-dock-item.js";
import DialogsController, { dialogRequests } from "./dialogs-controller.js";
import RepositoryConflictController from "./repository-conflict-controller.js";
import GitCacheView from "../views/git-cache-view.js";
import GitTimingsView from "../views/git-timings-view.js";
import Conflict from "../models/conflicts/conflict.js";
import { keyForPath } from "../models/conflicts/resolution-progress.js";
import { Keys } from "../models/repository-states/cache/keys.js";
import {
  destroyPatchPaneItems,
  destroyEmptyPatchPaneItems,
  autobind,
  settleFileOperations,
  withBusyMessage,
} from "../helpers.js";
import { isGitError } from "../git-errors.js";
import { resolveRepositoryForPath } from "../repository-api.js";
import openInNextPane from "../open-in-next-pane.js";
import commandAvailability from "../command-availability.js";

const require = import.meta.require ?? createRequire(import.meta.url);
const { GIT_TAB_URI } = gitDockItem;

// Opening a diff or a diagnostic report needs the dock's URI. Its staging
// controls are only needed when the workspace actually displays the tab.
let gitTabModule;

async function openCurrentFileDiff(workspace, uri, options, request, focusStillOwned) {
  if (options.split) return workspace.open(uri, options);

  // Pane.addItem replaces the current pending tab even for a background open.
  // A diff can replace its own source preview only while it still owns focus.
  const { pane } = options;
  const mayReplacePendingItem = () => {
    const pending = pane.getPendingItem?.();
    return (
      !pending ||
      pending.getURI?.() === uri ||
      (pending === request.pendingItem && pending === request.sourceItem && focusStillOwned())
    );
  };
  if (!mayReplacePendingItem()) return;

  const opening = new AbortController();
  const checkPendingItem = () => {
    if (!mayReplacePendingItem()) opening.abort();
  };
  const subscriptions = new CompositeDisposable();
  const addSubscription = (subscription) => {
    if (subscription) subscriptions.add(subscription);
  };
  try {
    addSubscription(pane.onItemDidBecomePendingState?.(checkPendingItem));
    addSubscription(pane.onDidChangeActiveItem?.(checkPendingItem));
    addSubscription(
      request.focusedWindow?.onDidBlur?.(() => {
        const pending = pane.getPendingItem?.();
        if (pending && pending.getURI?.() !== uri) opening.abort();
      }),
    );
    const focusDocument = request.focusDocument;
    if (focusDocument) {
      focusDocument.addEventListener("focusin", checkPendingItem, true);
      subscriptions.add(
        new Disposable(() => focusDocument.removeEventListener("focusin", checkPendingItem, true)),
      );
    }
    checkPendingItem();
    if (opening.signal.aborted) return;
    const signal = AbortSignal.any([options.signal, opening.signal]);
    const item = await workspace.open(uri, { ...options, signal });
    if (!signal.aborted) return item;
  } finally {
    subscriptions.dispose();
  }
}

export default class GitRootController extends View {
  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "showWaterfallDiagnostics",
      "showCacheDiagnostics",
      "destroyPatchPaneItems",
      "destroyEmptyPatchPaneItems",
      "quietlySelectItem",
      "viewUnstagedChangesForCurrentFile",
      "viewStagedChangesForCurrentFile",
      "openFiles",
      "getUnsavedFiles",
      "ensureNoUnsavedFiles",
      "discardWorkDirChangesForPaths",
      "discardLines",
      "undoLastDiscard",
      "refreshResolutionProgress",
    );

    this.state = {
      dialogRequest: dialogRequests.null,
    };

    this.gitTabRepositoryData = new WeakMap();
    this.gitTabStartup = { ready: false };

    this.subscription = new CompositeDisposable();
    if (!this.props.repository.isDestroyed()) {
      this.subscription.add(
        this.props.repository.onPullError(this.props.gitTabTracker.ensureVisible),
      );
    }

    this.initialize();
  }

  willDestroy() {
    this.fileDiffLifetime?.abort();
    for (const { readStream } of this.resolutionProgressRefreshes?.values() ?? [])
      readStream.destroy();
    this.resolutionProgressRefreshes?.clear();
    this.subscription.dispose();
  }

  didUpdate(prevProps) {
    if (prevProps.repository !== this.props.repository) {
      this.subscription.dispose();
      this.subscription = new CompositeDisposable();
      if (!this.props.repository.isDestroyed()) {
        this.subscription.add(
          this.props.repository.onPullError(() => this.props.gitTabTracker.ensureVisible()),
        );
      }
    }
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      <Fragment>
        {this.renderPaneItems()}
        {this.renderDialogs()}
        {this.renderConflictResolver()}
      </Fragment>,
    );
  }

  renderDialogs() {
    return (
      <DialogsController
        request={this.state.dialogRequest}
        workspace={this.props.workspace}
        commands={this.props.commands}
        config={this.props.config}
      />
    );
  }

  renderConflictResolver() {
    if (!this.props.repository) {
      return null;
    }

    return (
      <RepositoryConflictController
        workspace={this.props.workspace}
        config={this.props.config}
        repository={this.props.repository}
        resolutionProgress={this.props.resolutionProgress}
        refreshResolutionProgress={this.refreshResolutionProgress}
        commands={this.props.commands}
      />
    );
  }

  renderPaneItems() {
    return (
      <Fragment>
        <PaneItem
          workspace={this.props.workspace}
          uriPattern={GIT_TAB_URI}
          className="git-panel-Git-root"
          createPaneItem={this.props.createGitPaneItem}
        >
          {({ itemHolder, paneItem }) => {
            gitTabModule ??= require("../items/git-tab-item.js");
            const GitTabItem = gitTabModule.default ?? gitTabModule;
            return (
              <GitTabItem
                ref={itemHolder.setter}
                dockItem={paneItem}
                workspace={this.props.workspace}
                commands={this.props.commands}
                notificationManager={this.props.notificationManager}
                tooltips={this.props.tooltips}
                grammars={this.props.grammars}
                project={this.props.project}
                confirm={this.props.confirm}
                config={this.props.config}
                repository={this.props.repository}
                repositoryDataCache={this.gitTabRepositoryData}
                sortPaths={this.props.sortPaths}
                gitTabStartup={this.gitTabStartup}
                startupContextPending={this.props.startupContextPending}
                repositorySetup={this.props.repositorySetup}
                resolutionProgress={this.props.resolutionProgress}
                ensureGitTab={this.props.gitTabTracker.ensureVisible}
                openFiles={this.openFiles}
                busySignal={this.props.busySignal}
                discardWorkDirChangesForPaths={this.discardWorkDirChangesForPaths}
                undoLastDiscard={this.undoLastDiscard}
                refreshResolutionProgress={this.refreshResolutionProgress}
                currentWorkDir={this.props.currentWorkDir}
              />
            );
          }}
        </PaneItem>
        <PaneItem
          workspace={this.props.workspace}
          uriPattern={PatchDocument.uriPattern}
          className="git-panel-Patch-root"
          createPaneItem={this.props.createPatchPaneItem}
          canReusePendingItem={(view, { document }) => view.canReusePendingItem(document)}
          reusePendingItem={(view, { document }, options) =>
            view.reusePendingItem(document, options)
          }
        >
          {({ itemHolder, params, deserialized }) => (
            <PatchItem
              ref={itemHolder.setter}
              workdirContextPool={this.props.workdirContextPool}
              document={params.document}
              presentationState={deserialized.presentationState}
              copySnapshot={deserialized.copySnapshot}
              tooltips={this.props.tooltips}
              commands={this.props.commands}
              keymaps={this.props.keymaps}
              workspace={this.props.workspace}
              config={this.props.config}
              discardWorkDirChangesForPaths={this.discardWorkDirChangesForPaths}
              discardLines={this.discardLines}
              undoLastDiscard={this.undoLastDiscard}
              surfaceDocument={this.surfaceDocument}
            />
          )}
        </PaneItem>
        <PaneItem
          workspace={this.props.workspace}
          uriPattern={GitTimingsView.uriPattern}
          className="git-panel-GitTimings-root"
          createPaneItem={this.props.createGitTimingsPaneItem}
        >
          {({ itemHolder, deserialized }) => (
            <GitTimingsView {...deserialized} ref={itemHolder.setter} />
          )}
        </PaneItem>
        <PaneItem
          workspace={this.props.workspace}
          uriPattern={GitCacheView.uriPattern}
          className="git-panel-GitCache-root"
          createPaneItem={this.props.createGitCachePaneItem}
        >
          {({ itemHolder, deserialized }) => (
            <GitCacheView
              {...deserialized}
              ref={itemHolder.setter}
              repository={this.props.repository}
            />
          )}
        </PaneItem>
      </Fragment>
    );
  }

  closeDialog = (request = this.state.dialogRequest, { completed = false } = {}) => {
    if (this.destroyed || this.state.dialogRequest !== request || (request.pending && !completed))
      return;
    return this.updateState({ dialogRequest: dialogRequests.null });
  };

  openCommitDialog = () => {
    if (this.state.dialogRequest.pending) return;
    const dialogRequest = dialogRequests.commit();
    dialogRequest.onProgressingAccept(async (ref) => {
      await openCommitDetailItem(ref, {
        workspace: this.props.workspace,
        repository: this.props.repository,
      });
      await this.closeDialog(dialogRequest, { completed: true });
    });
    dialogRequest.onCancel(() => this.closeDialog(dialogRequest));

    return this.updateState({ dialogRequest });
  };

  toggleCommitPreviewItem = () => {
    const workdir = this.props.repository.getWorkingDirectoryPath();
    if (!workdir) {
      this.props.notificationManager.addWarning(
        "Select a Git repository before previewing staged changes.",
      );
      return Promise.resolve();
    }
    const uri = PatchDocument.staged(workdir).getURI();
    if (this.props.workspace.hide(uri)) return Promise.resolve();
    return this.props.workspace.open(uri, { searchAllPanes: true, pending: true });
  };

  showWaterfallDiagnostics() {
    this.props.workspace.open(GitTimingsView.buildURI());
  }

  showCacheDiagnostics() {
    this.props.workspace.open(GitCacheView.buildURI());
  }

  surfaceDocument = async (document) => {
    await this.props.selectRepository(document.workingDirectory);
    if (this.destroyed) return;
    await this.props.gitTabTracker.ensureVisible();
    const gitTab = this.props.gitTabTracker.getComponent();
    if (!gitTab) return;
    if (document.kind === "file")
      return gitTab.focusAndSelectStagingItem(document.relPath, document.stagingStatus);
    if (document.kind === "selection") return gitTab.focusAndSelectPatches(document);
    if (document.kind === "staged-all") return gitTab.focusAndSelectCommitPreviewButton();
    return gitTab.focusAndSelectRecentCommit();
  };

  destroyPatchPaneItems() {
    destroyPatchPaneItems({ onlyStaged: false }, this.props.workspace);
  }

  destroyEmptyPatchPaneItems() {
    destroyEmptyPatchPaneItems(this.props.workspace);
  }

  quietlySelectItem(filePath, stagingStatus) {
    const gitTab = this.props.gitTabTracker.getComponent();
    return gitTab && gitTab.quietlySelectItem(filePath, stagingStatus);
  }

  async viewChangesForCurrentFile(stagingStatus, event, request) {
    const { workspace, repositories } = this.props;
    if (request === undefined)
      request = commandAvailability.captureFileDiffRequest(event, workspace, repositories);
    if (!request || this.destroyed || request.signal.aborted) return;
    const { editor, path: file, line, pane, sourceItem, window } = request;
    if (!file) {
      this.props.notificationManager.addWarning("Save the file before viewing its Git changes.");
      return;
    }
    this.fileDiffLifetime ??= new AbortController();
    const signal = AbortSignal.any([request.signal, this.fileDiffLifetime.signal]);
    const sourceStillValid = () =>
      !signal.aborted &&
      !editor.isDestroyed?.() &&
      editor.getPath() === file &&
      !pane?.isDestroyed?.() &&
      !window?.isDestroyed?.() &&
      (!pane?.getContainer || !window || pane.getContainer()?.getWindow?.() === window) &&
      (!pane ||
        !sourceItem ||
        !workspace.paneForItem ||
        workspace.paneForItem(sourceItem) === pane);
    const windowStillFocused = () => request.focusedWindow === workspace?.getFocusedWindow?.();
    const focusStillOwned = () =>
      windowStillFocused() &&
      request.focusedElement === request.focusDocument?.activeElement &&
      request.activeItem === pane?.getActiveItem?.();
    if (!sourceStillValid()) return;
    const splitDirection = this.props.config?.get(
      "git-panel.viewChangesForCurrentFileDiffPaneSplitDirection",
    );

    let absFilePath, repository;
    try {
      absFilePath = await fs.realpath(file);
      if (!sourceStillValid()) return;
      repository =
        request.repository || (await resolveRepositoryForPath(repositories, absFilePath));
    } catch (error) {
      if (!sourceStillValid()) return;
      throw error;
    }
    if (!sourceStillValid()) return;
    const repoPath = repository?.getWorkingDirectory() || null;
    if (repoPath === null) {
      const [projectPath] = this.props.project.relativizePath(file);
      const directoryPath = projectPath || path.dirname(absFilePath);
      const notification = this.props.notificationManager.addWarning(
        "This file is outside a Git repository.",
        {
          description:
            "You can create a Git repository to track changes to the files in your project.",
          persistent: true,
          buttons: this.props.repositorySetup
            ? [
                {
                  className: "btn btn-primary",
                  text: "Create a repository now",
                  onDidClick: async () => {
                    notification.dismiss();
                    if (!sourceStillValid()) return;
                    const repository = await this.props.repositorySetup?.openInitializeDialog({
                      event,
                      directoryPath,
                    });
                    const createdPath = repository?.getWorkingDirectory();
                    const normalize = (value) => {
                      const normalized = path.resolve(value);
                      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
                    };
                    // If the user confirmed repository creation for this project path,
                    // retry the operation that got them here in the first place
                    if (
                      sourceStillValid() &&
                      createdPath &&
                      normalize(createdPath) === normalize(directoryPath)
                    ) {
                      return this.viewChangesForCurrentFile(stagingStatus, event, {
                        ...request,
                        repository,
                      });
                    }
                  },
                },
              ]
            : [],
        },
      );
      return;
    }
    if (!pane) return;
    const filePath = path.normalize(repository.posixRelativePath(absFilePath));
    const uri = PatchDocument.file(repoPath, filePath, stagingStatus).getURI();
    const focusedBeforeOpen = focusStillOwned();
    const item = await openCurrentFileDiff(
      workspace,
      uri,
      {
        pane,
        ...(splitDirection === "right" || splitDirection === "down"
          ? { split: splitDirection }
          : {}),
        pending: true,
        activatePane: false,
        activateItem: false,
        signal,
      },
      request,
      focusStillOwned,
    );
    if (!item || signal.aborted) return;
    const destination = workspace.paneForItem(item);
    const ownsItem = () =>
      !signal.aborted &&
      !!destination &&
      !destination.isDestroyed() &&
      !item.isDestroyed?.() &&
      workspace.paneForItem(item) === destination &&
      (typeof item.getURI !== "function" || item.getURI() === uri);
    if (!ownsItem()) return;

    // Replacing a pending source item may remove its DOM focus during our own
    // open. A different focused control or window always keeps its focus.
    const replacedFocusedSource =
      focusedBeforeOpen &&
      windowStillFocused() &&
      request.activeItem === sourceItem &&
      request.focusedElement?.isConnected === false &&
      request.focusDocument?.activeElement === request.focusDocument?.body &&
      sourceItem?.isDestroyed?.();
    const activate = focusStillOwned() || replacedFocusedSource;
    if (activate) destination.activateItem(item, { activatePane: true, pending: true });
    const focusedWindow = workspace.getFocusedWindow?.();
    const openedElement = item.getElement?.();
    const document = openedElement?.ownerDocument;
    const openedFocus = document?.activeElement;
    const ownsPresentation = () =>
      ownsItem() &&
      destination.isActive?.() !== false &&
      destination.getActiveItem() === item &&
      workspace.getFocusedWindow?.() === focusedWindow &&
      (!document ||
        document.activeElement === openedFocus ||
        openedElement.contains(document.activeElement));
    const view = await item.whenHydrated();
    if (!view || !ownsItem()) return;
    await view.getPatchLoadedPromise();
    if (view.destroyed || !ownsItem() || (activate && !ownsPresentation())) return;
    if (sameWorkingDirectory(this.props.repository.getWorkingDirectoryPath(), repoPath))
      this.quietlySelectItem(filePath, stagingStatus);
    if (!ownsItem() || (activate && !ownsPresentation())) return;
    view.goToDiffLine(line);
    if (activate && ownsPresentation()) view.focus();
  }

  viewUnstagedChangesForCurrentFile(event, request) {
    return this.viewChangesForCurrentFile("unstaged", event, request);
  }

  viewStagedChangesForCurrentFile(event, request) {
    return this.viewChangesForCurrentFile("staged", event, request);
  }

  async openFiles(filePaths, repository = this.props.repository, { split, nextPane } = {}) {
    const { workspace } = this.props;
    if (nextPane) {
      return openInNextPane(
        workspace,
        filePaths.map((filePath) => (options) => {
          const absolutePath = path.join(repository.getWorkingDirectoryPath(), filePath);
          return workspace.open(absolutePath, { pending: filePaths.length === 1, ...options });
        }),
      );
    }
    if (!split) {
      return Promise.all(
        filePaths.map((filePath) => {
          const absolutePath = path.join(repository.getWorkingDirectoryPath(), filePath);
          return workspace.open(absolutePath, { pending: filePaths.length === 1 });
        }),
      );
    }

    if (filePaths.length === 0) return [];

    let pane = workspace.getCenter().getActivePane();
    const items = [];
    for (const filePath of filePaths) {
      const absolutePath = path.join(repository.getWorkingDirectoryPath(), filePath);
      const item = await workspace.open(absolutePath, {
        pane,
        ...(items.length === 0 ? { split } : {}),
        pending: filePaths.length === 1,
      });
      if (!item) break;
      items.push(item);
      pane = workspace.paneForItem(item);
    }
    return items;
  }

  getUnsavedFiles(filePaths, workdirPath) {
    return filePaths.filter((filePath) =>
      this.props.workspace
        .getTextEditorsForPath(path.join(workdirPath, filePath), { exact: true })
        .some((editor) => editor.getFileState() !== "unmodified"),
    );
  }

  ensureNoUnsavedFiles(
    filePaths,
    message,
    workdirPath = this.props.repository.getWorkingDirectoryPath(),
  ) {
    const unsavedFiles = this.getUnsavedFiles(filePaths, workdirPath).join("\n");
    if (unsavedFiles.length) {
      this.props.notificationManager.addError(message, {
        detail: `You have unsaved changes in:\n${unsavedFiles}`,
        persistent: true,
      });
      return false;
    } else {
      return true;
    }
  }

  async discardWorkDirChangesForPaths(filePaths, repository = this.props.repository) {
    const { busySignal } = this.props;
    const message = "Cannot discard changes in selected files.";
    const label = filePaths.length === 1 ? "1 file" : `${filePaths.length} files`;
    try {
      return await withBusyMessage(busySignal, `Discarding ${label}`, () =>
        repository.storeBeforeAndAfterBlobs(
          filePaths,
          () => this.ensureNoUnsavedFiles(filePaths, message, repository.getWorkingDirectoryPath()),
          (runDiscard) => repository.discardWorkDirChangesForPaths(filePaths, runDiscard),
        ),
      );
    } catch (error) {
      this.reportDiscardError(message, error);
      throw error;
    }
  }

  reportDiscardError(message, error) {
    const errors = error.errors || [error];
    const detail = [
      error.message,
      ...errors.flatMap(({ message, stderr, cause }) => [message, stderr, cause?.message]),
    ].filter(
      (part, index, parts) => part && !parts.slice(0, index).some((entry) => entry?.includes(part)),
    );
    const title =
      error.code === "ERR_GIT_DISCARD_INCOMPLETE" ? "Discard did not complete." : message;
    this.props.notificationManager.addError(title, {
      detail: detail.join("\n"),
      persistent: true,
    });
  }

  async discardLines(multiFilePatch, lines, repository = this.props.repository) {
    if (!lines.size) return null;
    const message = "Cannot discard lines.";
    let inverse;
    try {
      // Capture the inverse before any asynchronous work. The pane can refresh
      // or fold files while the repository saves the working copies for undo.
      inverse = multiFilePatch.getUnstagePatchForLines(lines);
      const files = inverse.getFilePatches();
      if (!files.length || files.some((file) => file.stagingStatus === "staged")) return null;
      const paths = [...inverse.getPathSet()];
      // A file tab has its own undo history. Combined diffs use one Git panel
      // history entry for the complete operation, even for one selected hunk.
      const singleFile = multiFilePatch.getFilePatches().length === 1 && !files[0].stagingStatus;
      return await repository.storeBeforeAndAfterBlobs(
        paths,
        () => this.ensureNoUnsavedFiles(paths, message, repository.getWorkingDirectoryPath()),
        (runDiscard) => runDiscard(() => repository.applyPatchToWorkdir(inverse)),
        singleFile ? paths[0] : null,
      );
    } catch (error) {
      this.reportDiscardError(message, error);
      return null;
    } finally {
      inverse?.dispose();
    }
  }

  getFilePathsForLastDiscard(partialDiscardFilePath = null, repository = this.props.repository) {
    let lastSnapshots = repository.getLastHistorySnapshots(partialDiscardFilePath);
    if (partialDiscardFilePath) {
      lastSnapshots = lastSnapshots ? [lastSnapshots] : [];
    }
    return lastSnapshots.map((snapshot) => snapshot.filePath);
  }

  async undoLastDiscard(partialDiscardFilePath = null, repository = this.props.repository) {
    const filePaths = this.getFilePathsForLastDiscard(partialDiscardFilePath, repository);
    const message = "Cannot undo last discard.";
    const isSafe = () =>
      this.ensureNoUnsavedFiles(filePaths, message, repository.getWorkingDirectoryPath());
    let restoration;
    let openedInEditors = false;
    try {
      restoration = await withBusyMessage(
        this.props.busySignal,
        "Restoring discarded changes",
        () => repository.restoreLastDiscardInTempFiles(isSafe, partialDiscardFilePath),
      );
      if (!restoration) return;

      const { results, verifySources } = restoration;
      const conflicts = results.filter(({ conflict }) => conflict);
      if (conflicts.length > 0) {
        const choice = await this.confirmDiscardUndo(conflicts);
        if (choice === 1) {
          // The editors open the result files by path and keep them as their backing files.
          openedInEditors = true;
          await this.openConflictsInNewEditors(conflicts.map(({ resultPath }) => resultPath));
          return;
        }
        if (choice !== 0) return;
      }
      await verifySources();
      if (!isSafe()) return;
      await this.proceedWithLastDiscardUndo(results, partialDiscardFilePath, repository);
    } catch (error) {
      if (isGitError(error) && (error.stderr || "").match(/fatal: Not a valid object name/)) {
        this.cleanUpHistoryForFilePaths(filePaths, partialDiscardFilePath, repository);
      } else {
        this.reportDiscardError(message, error);
      }
    } finally {
      if (restoration && !openedInEditors) {
        await restoration
          .dispose()
          .catch((error) => this.reportDiscardError("Cannot remove temporary undo files.", error));
      }
    }
  }

  confirmDiscardUndo(conflicts) {
    const conflictedFiles = conflicts.map(({ filePath }) => `\t${filePath}`).join("\n");
    return this.props.confirm({
      message: "Undoing will result in conflicts...",
      detail:
        `for the following files:\n${conflictedFiles}\n` +
        "Would you like to apply the changes with merge conflict markers, " +
        "or open the text with merge conflict markers in a new file?",
      buttons: ["Merge with conflict markers", "Open in new file", "Cancel"],
    });
  }

  cleanUpHistoryForFilePaths(
    filePaths,
    partialDiscardFilePath = null,
    repository = this.props.repository,
  ) {
    repository.clearDiscardHistory(partialDiscardFilePath);
    const filePathsStr = filePaths.join("\n");
    this.props.notificationManager.addError("Discard history has expired.", {
      description: "Stale discard history has been deleted.",
      detail: `Cannot undo discard for:\n${filePathsStr}`,
      detailCollapsed: filePaths.length > 1,
      persistent: true,
    });
  }

  async proceedWithLastDiscardUndo(
    results,
    partialDiscardFilePath = null,
    repository = this.props.repository,
  ) {
    const changes = results.filter(({ resultPath, deleted }) => resultPath || deleted);
    const promises = changes.map(async (result) => {
      const { filePath, resultPath, deleted, conflict, theirsSha, commonBaseSha, currentSha } =
        result;
      const absFilePath = path.join(repository.getWorkingDirectoryPath(), filePath);
      if (deleted && resultPath === null) {
        await fs.rm(absFilePath, { force: true });
      } else {
        await fs.cp(resultPath, absFilePath, { force: currentSha !== null, errorOnExist: true });
      }
      if (conflict) {
        await repository.writeMergeConflictToIndex(filePath, commonBaseSha, currentSha, theirsSha);
      }
    });
    await settleFileOperations(promises);
    // The fs restore above bypasses the repository model, so invalidate the
    // restored paths directly instead of waiting for the watcher round trip.
    if (changes.length > 0) {
      const restoredPaths = changes.map(({ filePath }) => filePath);
      repository.observeStatusChange();
      repository.acceptInvalidation(() => Keys.workdirOperationKeys(restoredPaths));
    }
    await repository.popDiscardHistory(partialDiscardFilePath);
  }

  async openConflictsInNewEditors(resultPaths) {
    const editorPromises = resultPaths.map((resultPath) => {
      return this.props.workspace.open(resultPath);
    });
    return await Promise.all(editorPromises);
  }

  /*
   * Asynchronously count the conflict markers present in a file specified by full path.
   */
  async refreshResolutionProgress(fullPath, signal) {
    if (this.destroyed || signal?.aborted) return null;
    if (!this.resolutionProgressRefreshes) this.resolutionProgressRefreshes = new Map();
    const key = keyForPath(fullPath);
    const readStream = createReadStream(fullPath, { encoding: "utf8", signal });
    const refresh = { readStream };
    this.resolutionProgressRefreshes.get(key)?.readStream.destroy();
    this.resolutionProgressRefreshes.set(key, refresh);
    try {
      const count = await Conflict.countFromStream(readStream);
      if (signal?.aborted || this.resolutionProgressRefreshes.get(key) !== refresh) return null;
      this.props.resolutionProgress.reportDiskMarkerCount(fullPath, count);
      return count;
    } catch (error) {
      if (signal?.aborted || this.resolutionProgressRefreshes.get(key) !== refresh) return null;
      if (error.code === "ENOENT") {
        this.props.resolutionProgress.reportDiskMarkerCount(fullPath, 0);
        return 0;
      }
      this.props.notificationManager.addError("Unable to inspect merge conflicts", {
        detail: `Path: ${fullPath}\n\n${error.message}`,
        persistent: true,
      });
      if (lumine.config.get("git-panel.debug")) console.error(error);
      return null;
    } finally {
      if (this.resolutionProgressRefreshes.get(key) === refresh) {
        this.resolutionProgressRefreshes.delete(key);
      }
    }
  }
}
