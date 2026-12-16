/** @babel */
/** @jsx h */
import { View, h, transaction } from "../etch/view.js";
import path from "path";
import { CompositeDisposable, Disposable } from "lumine";

import { autobind, equalSets } from "../helpers.js";

import { changedRowsInRanges, groupSelectedRows } from "../views/patch-selection.js";
import MultiFilePatchView from "../views/multi-file-patch-view.js";
import RefHolder from "../models/ref-holder.js";

export default class MultiFilePatchController extends View {
  update(props, children) {
    return transaction(() => {
      if (props.document?.getURI() !== this.props.document?.getURI()) {
        this.rememberPrevious();
        this.state = {
          ...this.state,
          selectionMode: "hunk",
          selectedRows: new Set(),
          hasMultipleFileSelections: false,
        };
        this.mouseSelectionInProgress = false;
        this.resetStagingOperation();
      } else if (props.multiFilePatch !== this.props.multiFilePatch) {
        // Render the replacement rows and their decorations together. Reusing
        // the old row numbers would highlight the next hunk for one frame.
        const view = this.refView.getOr(null);
        if (view?.pendingSelectionPatch === props.multiFilePatch && view.refreshRanges) {
          this.rememberPrevious();
          const selectedRows = changedRowsInRanges(props.multiFilePatch, view.refreshRanges);
          this.state = {
            ...this.state,
            selectedRows,
            selectionMode: selectedRows.size ? this.state.selectionMode : "hunk",
            hasMultipleFileSelections: props.multiFilePatch.spansMultipleFiles(selectedRows),
          };
          this.props.commands?.invalidateAvailability?.();
        }
      }
      return super.update(props, children);
    });
  }
  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "selectedRowsChanged",
      "undoLastDiscard",
      "diveIntoMirrorPatch",
      "openFile",
      "toggleFile",
      "toggleRows",
      "toggleModeChange",
      "toggleSymlinkChange",
      "discardRows",
      "copyRows",
      "discardFile",
      "copyFile",
    );

    this.state = {
      selectionMode: props.presentationState?.selectionMode || "hunk",
      selectedRows: new Set(),
      hasMultipleFileSelections: false,
    };

    this.mouseSelectionInProgress = false;
    this.refView = new RefHolder();
    this.stagingOperationInProgress = false;
    this.activeStagingOperation = null;

    this.lastPatchSnapshot = null;
    this.patchChangePromise = new Promise((resolve) => {
      this.resolvePatchChangePromise = resolve;
    });

    this.initialize();
  }

  didMount() {
    this.publishSelectionActions();
    const view = this.refView.getOr(null);
    // The editor can publish its initial selection while this controller's
    // children are still being constructed, before it can schedule a render.
    if (
      view &&
      (!equalSets(view.props.selectedRows, this.state.selectedRows) ||
        view.props.selectionMode !== this.state.selectionMode ||
        view.props.hasMultipleFileSelections !== this.state.hasMultipleFileSelections)
    ) {
      this.invalidate();
    }
  }

  didUpdate(prevProps) {
    this.publishSelectionActions();
    if (this.lastPatchSnapshot !== null && this.lastPatchSnapshot !== this.stagingSnapshot()) {
      this.resolvePatchChangePromise();
      this.patchChangePromise = new Promise((resolve) => {
        this.resolvePatchChangePromise = resolve;
      });
    }
  }

  willDestroy() {
    this.resetStagingOperation();
  }

  publishSelectionActions() {
    if (!this.props.selectionActions) return;
    const previous = this.props.selectionActions.getOr(false);
    const hunks = this.rowsByHunk.size;
    const summary = {
      count: hunks ? this.state.selectedRows.size : 0,
      hunks,
      status: hunks ? this.selectedStatus : this.props.stagingStatus,
      busy: this.stagingOperationInProgress || Boolean(this.discardInProgress),
      readOnly: this.props.readOnly || this.props.surfaceKind === "commit",
      copy: this.copyRows,
      toggle: this.toggleRows,
      discard: this.canDiscardSelectedRows() ? this.discardRows : null,
    };
    if (Object.keys(summary).some((key) => previous[key] !== summary[key]))
      this.props.selectionActions.setter(summary);
  }

  canDiscardRows(rows) {
    return (
      !this.props.readOnly &&
      this.props.surfaceKind !== "commit" &&
      !this.discardInProgress &&
      !this.stagingOperationInProgress &&
      rows.size > 0 &&
      this.statusForRows(rows) === "unstaged"
    );
  }

  canDiscardSelectedRows = () => this.canDiscardRows(this.state.selectedRows);

  canUndoLastDiscard = () => {
    const { surfaceKind, readOnly, repository, document, hasUndoHistory, undoLastDiscard } =
      this.props;
    if (readOnly || !undoLastDiscard || this.discardInProgress || this.stagingOperationInProgress)
      return false;
    if (surfaceKind === "file") return Boolean(hasUndoHistory);
    if (surfaceKind !== "selection" || !document?.entries) return false;
    // Keep a repository-wide undo from restoring files outside this tab.
    // A discarded file can disappear from the patch but remains in the document.
    const snapshots = repository.getLastHistorySnapshots?.();
    if (!snapshots?.length) return false;
    const paths = new Set(
      document.entries
        .filter((entry) => entry.stagingStatus === "unstaged")
        .map((entry) => entry.relPath),
    );
    return snapshots.every(({ filePath }) => paths.has(filePath));
  };

  canChangeSelectedRows = () =>
    !this.props.readOnly &&
    !this.discardInProgress &&
    !this.stagingOperationInProgress &&
    this.state.selectedRows.size > 0 &&
    (this.props.surfaceKind !== "selection" ||
      Boolean(this.statusForRows(this.state.selectedRows)));

  render() {
    this.rowsByHunk = groupSelectedRows(this.props.multiFilePatch, this.state.selectedRows);
    this.selectedStatus = this.statusForRows(this.state.selectedRows);
    return h(
      "span",
      { style: { display: "contents" } },
      <MultiFilePatchView
        {...this.props}
        ref={this.refView.setter}
        selectedRows={this.state.selectedRows}
        rowsByHunk={this.rowsByHunk}
        selectedStagingStatus={this.selectedStatus}
        canChangeSelectedRows={this.canChangeSelectedRows}
        canDiscardSelectedRows={this.canDiscardSelectedRows}
        canUndoLastDiscard={this.canUndoLastDiscard}
        selectionMode={this.state.selectionMode}
        hasMultipleFileSelections={this.state.hasMultipleFileSelections}
        selectedRowsChanged={this.selectedRowsChanged}
        diveIntoMirrorPatch={this.diveIntoMirrorPatch}
        openFile={this.openFile}
        toggleFile={this.toggleFile}
        copyFile={this.copyFile}
        discardFile={this.props.discardWorkDirChangesForPaths ? this.discardFile : null}
        toggleRows={this.toggleRows}
        toggleModeChange={this.toggleModeChange}
        toggleSymlinkChange={this.toggleSymlinkChange}
        undoLastDiscard={this.undoLastDiscard}
        discardRows={this.discardRows}
        copyRows={this.copyRows}
        selectNextHunk={this.selectNextHunk}
        selectPreviousHunk={this.selectPreviousHunk}
        switchToIssueish={this.props.switchToIssueish}
      />,
    );
  }

  goToSourceLine(lineNumber) {
    return this.refView.map((view) => view.goToSourceLine(lineNumber));
  }

  observeNavigationHeaders(callback) {
    let observation;
    const reference = this.refView.observe((view) => {
      observation?.dispose();
      observation = view.observeNavigationHeaders(callback);
    });
    return new CompositeDisposable(reference, new Disposable(() => observation?.dispose()));
  }

  navigateToNavigationHeader(header, options) {
    return this.refView.getOr(null)?.navigateToNavigationHeader(header, options);
  }

  setAllExpanded(expanded) {
    return this.refView.get().setAllExpanded(expanded);
  }

  stopFolding() {
    this.refView.getOr(null)?.stopFolding();
  }

  getDiffView() {
    return this.refView.map((view) => view.state.diffView).getOr("unified");
  }

  focus() {
    this.refView.getOr(null)?.focus();
  }

  capturePresentationState() {
    const state = this.refView.getOr(null)?.capturePresentationState();
    return state && { ...state, selectionMode: this.state.selectionMode };
  }

  setDiffView(diffView) {
    return this.refView.map((view) => view.didChangeDiffView(diffView)).getOr(Promise.resolve());
  }

  undoLastDiscard(filePatch, { eventSource } = {}) {
    if (!this.canUndoLastDiscard()) return Promise.resolve();
    const path =
      this.props.surfaceKind === "selection" ? null : (filePatch?.getPath() ?? this.props.relPath);
    if (path === undefined) return Promise.resolve();
    return this.props.undoLastDiscard(path, this.props.repository);
  }

  diveIntoMirrorPatch(filePatch) {
    const mirrorStatus = this.withStagingStatus(
      { staged: "unstaged", unstaged: "staged" },
      filePatch.stagingStatus,
    );
    return this.props.openMirrorPatch?.(filePatch.getPath(), mirrorStatus);
  }

  async openFile(filePatch, positions, pending, options = {}) {
    const absolutePath = path.join(
      this.props.repository.getWorkingDirectoryPath(),
      filePatch.getPath(),
    );
    const editor = await this.props.workspace.open(absolutePath, { pending, ...options });
    // An open can decline, e.g. when the workspace center is full.
    if (editor && positions.length > 0) {
      editor.setCursorBufferPosition(positions[0], { autoscroll: false });
      for (const position of positions.slice(1)) {
        editor.addCursorAtBufferPosition(position, { autoscroll: false });
      }
      editor.scrollToBufferPosition(positions[positions.length - 1], { mode: "zone" });
    }
    return editor;
  }

  toggleFile(filePatch) {
    if (this.props.readOnly) return Promise.resolve();
    return this.stagingOperation(() => {
      const methodName = this.withStagingStatus(
        { staged: "unstageFiles", unstaged: "stageFiles" },
        filePatch.stagingStatus,
      );
      return this.props.repository[methodName]([filePatch.getPath()]);
    });
  }

  async discardFile(filePatch) {
    const { multiFilePatch, repository, stagingStatus, discardWorkDirChangesForPaths } = this.props;
    if (
      this.destroyed ||
      this.props.readOnly ||
      this.props.surfaceKind === "commit" ||
      this.discardInProgress ||
      this.stagingOperationInProgress ||
      !discardWorkDirChangesForPaths ||
      !multiFilePatch.getFilePatches().includes(filePatch) ||
      (!filePatch.getRenderStatus().isVisible() && !filePatch.getRenderStatus().isExpandable()) ||
      (filePatch.stagingStatus ?? stagingStatus) !== "unstaged"
    )
      return;
    try {
      await this.runDiscard(() => discardWorkDirChangesForPaths([filePatch.getPath()], repository));
    } catch (error) {
      // The root controller has already reported the failure.
      if (this.props.debug) console.error(error);
    }
  }

  async runDiscard(discard) {
    this.discardInProgress = true;
    this.publishSelectionActions();
    this.props.commands?.invalidateAvailability?.();
    try {
      return await discard();
    } finally {
      this.discardInProgress = false;
      if (!this.destroyed) {
        this.publishSelectionActions();
        this.props.commands?.invalidateAvailability?.();
      }
    }
  }

  async toggleRows(rowSet, nextSelectionMode, { eventSource } = {}) {
    if (this.props.readOnly) return;
    const chosenRows = rowSet ? new Set(rowSet) : this.state.selectedRows;
    // Hunk buttons target their own rows without replacing the editor selection.
    if (rowSet && eventSource !== "button") {
      const isCurrent = this.rowActionGuard();
      const nextMultipleFileSelections = this.props.multiFilePatch.spansMultipleFiles(chosenRows);
      await this.selectedRowsChanged(chosenRows, nextSelectionMode, nextMultipleFileSelections);
      if (!isCurrent() || !equalSets(this.state.selectedRows, chosenRows)) return;
    }

    if (chosenRows.size === 0) {
      return Promise.resolve();
    }

    const status = this.statusForRows(chosenRows);
    if (!status) return;
    return this.stagingOperation(async () => {
      const patch = this.withStagingStatus(
        {
          staged: () => this.props.multiFilePatch.getUnstagePatchForLines(chosenRows),
          unstaged: () => this.props.multiFilePatch.getStagePatchForLines(chosenRows),
        },
        status,
      );
      try {
        return await this.props.repository.applyPatchToIndex(patch);
      } finally {
        patch.dispose();
      }
    });
  }

  toggleModeChange(filePatch) {
    if (this.props.readOnly) return Promise.resolve();
    return this.stagingOperation(() => {
      const targetMode = this.withStagingStatus(
        {
          unstaged: filePatch.getNewMode(),
          staged: filePatch.getOldMode(),
        },
        filePatch.stagingStatus,
      );
      return this.props.repository.stageFileModeChange(filePatch.getPath(), targetMode);
    });
  }

  copyFile(filePatch) {
    const { multiFilePatch } = this.props;
    if (
      this.destroyed ||
      filePatch.isBinary() ||
      !multiFilePatch.getFilePatches().includes(filePatch)
    )
      return Promise.resolve(false);
    return this.copyDiff(() => filePatch.getDiffText(multiFilePatch.getBuffer()));
  }

  async copyRows(rowSet = this.state.selectedRows) {
    if (rowSet.size === 0) return false;
    return this.copyDiff(() => {
      // Copy the displayed old-to-new changes, including when the source is staged.
      const patch = this.props.multiFilePatch.getStagePatchForLines(rowSet);
      try {
        if (!patch.getFilePatches().some((file) => file.getHunks().length > 0)) return false;
        return patch.toString();
      } finally {
        patch.dispose();
      }
    });
  }

  async copyDiff(getText) {
    try {
      const text = getText();
      if (!text) return false;
      await (this.props.clipboard || lumine.clipboard).write(text);
      return true;
    } catch (error) {
      (this.props.notificationManager || lumine.notifications).addError("Unable to copy diff", {
        detail: error.message,
        dismissable: true,
      });
      return false;
    }
  }

  toggleSymlinkChange(filePatch) {
    if (this.props.readOnly) return Promise.resolve();
    return this.stagingOperation(() => {
      const relPath = filePatch.getPath();
      const repository = this.props.repository;
      return this.withStagingStatus(
        {
          unstaged: () => {
            if (filePatch.hasTypechange() && filePatch.getStatus() === "added") {
              return repository.stageFileSymlinkChange(relPath);
            }

            return repository.stageFiles([relPath]);
          },
          staged: () => {
            if (filePatch.hasTypechange() && filePatch.getStatus() === "deleted") {
              return repository.stageFileSymlinkChange(relPath);
            }

            return repository.unstageFiles([relPath]);
          },
        },
        filePatch.stagingStatus,
      );
    });
  }

  async discardRows(rowSet, nextSelectionMode, { eventSource } = {}) {
    const chosenRows = rowSet ? new Set(rowSet) : this.state.selectedRows;
    if (!this.canDiscardRows(chosenRows)) return;
    if (rowSet && eventSource !== "button") {
      const isCurrent = this.rowActionGuard();
      const nextMultipleFileSelections = this.props.multiFilePatch.spansMultipleFiles(chosenRows);
      await this.selectedRowsChanged(chosenRows, nextSelectionMode, nextMultipleFileSelections);
      if (!isCurrent() || !equalSets(this.state.selectedRows, chosenRows)) return;
      if (!this.canDiscardRows(chosenRows)) return;
    }

    const { discardLines, multiFilePatch, repository } = this.props;
    return this.runDiscard(() => discardLines(multiFilePatch, chosenRows, repository));
  }

  rowActionGuard() {
    const { multiFilePatch, repository, stagingStatus } = this.props;
    const text = multiFilePatch.getBuffer().getTextSnapshot();
    return () =>
      !this.destroyed &&
      !this.props.readOnly &&
      this.props.multiFilePatch === multiFilePatch &&
      this.props.repository === repository &&
      this.props.stagingStatus === stagingStatus &&
      multiFilePatch.getBuffer().getTextSnapshot() === text;
  }

  selectedRowsChanged(rows, nextSelectionMode, nextMultipleFileSelections) {
    if (
      equalSets(this.state.selectedRows, rows) &&
      this.state.selectionMode === nextSelectionMode &&
      this.state.hasMultipleFileSelections === nextMultipleFileSelections
    ) {
      return Promise.resolve();
    }

    const update = this.updateState({
      selectedRows: rows,
      selectionMode: nextSelectionMode,
      hasMultipleFileSelections: nextMultipleFileSelections,
    });
    this.props.commands?.invalidateAvailability?.();
    return update;
  }

  statusForRows(rows) {
    if (this.props.surfaceKind !== "selection") return this.props.stagingStatus;
    let status;
    for (const file of this.props.multiFilePatch.getFilePatchesContaining(rows)) {
      if (!file?.stagingStatus || (status && status !== file.stagingStatus)) return null;
      status = file.stagingStatus;
    }
    return status;
  }

  withStagingStatus(callbacks, status) {
    const callback = callbacks[status ?? this.props.stagingStatus];
    /* istanbul ignore if */
    if (!callback) {
      throw new Error(`Unknown staging status: ${this.props.stagingStatus}`);
    }
    return callback instanceof Function ? callback() : callback;
  }

  stagingSnapshot() {
    // The same diff text can move from one side of the index to the other.
    // The selection cache publishes a new snapshot when a member changes.
    return this.props.surfaceKind === "selection"
      ? this.props.multiFilePatch
      : this.props.multiFilePatch.toString();
  }

  stagingOperation(fn) {
    if (this.stagingOperationInProgress || this.discardInProgress) {
      return null;
    }

    const operation = {};
    this.lastPatchSnapshot = this.stagingSnapshot();
    this.activeStagingOperation = operation;
    this.stagingOperationInProgress = true;
    this.publishSelectionActions();
    this.props.commands?.invalidateAvailability?.();
    const patchChangePromise = this.patchChangePromise;
    let operationPromise;
    try {
      operationPromise = fn();
    } catch (error) {
      this.finishStagingOperation(operation);
      throw error;
    }

    Promise.resolve(operationPromise)
      .then(() => patchChangePromise)
      .then(() => this.finishStagingOperation(operation))
      .catch((e) => {
        this.finishStagingOperation(operation);
        if (this.props.debug) {
          console.error(e);
        }
      });

    return operationPromise;
  }

  finishStagingOperation(operation) {
    if (this.activeStagingOperation !== operation) return;
    this.activeStagingOperation = null;
    this.stagingOperationInProgress = false;
    this.publishSelectionActions();
    this.props.commands?.invalidateAvailability?.();
    this.lastPatchSnapshot = null;
  }

  resetStagingOperation() {
    // A new document may have exactly the same diff text. Wake the old
    // operation's refresh wait, and isolate its completion from the new one.
    this.resolvePatchChangePromise();
    this.patchChangePromise = new Promise((resolve) => {
      this.resolvePatchChangePromise = resolve;
    });
    this.activeStagingOperation = null;
    this.stagingOperationInProgress = false;
    this.lastPatchSnapshot = null;
  }
}
