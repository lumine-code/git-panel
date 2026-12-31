import { AnimationFrame, CompositeDisposable } from "lumine";
import { PureView, h, Fragment } from "../etch/view.js";
import path from "path";

import StagingList from "./staging-list.js";
import ObserveModel from "./observe-model.js";

import CompositeListSelection from "../models/composite-list-selection.js";
import ResolutionProgress from "../models/conflicts/resolution-progress.js";
import CommitView from "./commit-view.js";
import RefHolder from "../models/ref-holder.js";
import PatchDocument, { sameWorkingDirectory } from "../models/patch-document.js";
import { registerPatchDrag } from "../patch-drop.js";
import Commands, { Command } from "../lumine/commands.js";
import { watchWorkspaceItem } from "../watch-workspace-item.js";
import { bindStagingView } from "../reveal-file.js";
import { autobind, fileExists, showContextMenu } from "../helpers.js";

function statusState(
  { workingDirectoryPath, unstagedChanges, stagedChanges, mergeConflicts },
  previous,
) {
  const listsByKey = [
    ["unstaged", unstagedChanges],
    ["staged", stagedChanges],
    ["conflicts", mergeConflicts],
  ];
  return {
    source: { workingDirectoryPath, unstagedChanges, stagedChanges, mergeConflicts },
    selection: previous
      ? previous.selection.updateLists(listsByKey, {
          reset: previous.source.workingDirectoryPath !== workingDirectoryPath,
        })
      : new CompositeListSelection({ listsByKey }),
  };
}

const noop = () => {};

const FOCUS_STAGING = Symbol("staging");
const FOCUS_UNSTAGED = Symbol("unstaged");
const FOCUS_STAGED = Symbol("staged");
const FOCUS_MERGE_CONFLICTS = Symbol("merge-conflicts");

const LIST_KEY_BY_FOCUS = new Map([
  [FOCUS_UNSTAGED, "unstaged"],
  [FOCUS_STAGED, "staged"],
  [FOCUS_MERGE_CONFLICTS, "conflicts"],
]);

const FOCUS_BY_LIST_KEY = new Map(Array.from(LIST_KEY_BY_FOCUS, ([focus, key]) => [key, focus]));

export default class StagingView extends PureView {
  static defaultProps = {
    mergeConflicts: [],
    resolutionProgress: new ResolutionProgress(),
  };

  static focus = {
    STAGING: FOCUS_STAGING,
    UNSTAGED: FOCUS_UNSTAGED,
    STAGED: FOCUS_STAGED,
    MERGE_CONFLICTS: FOCUS_MERGE_CONFLICTS,
  };

  static firstFocus = StagingView.focus.STAGING;

  static lastFocus = StagingView.focus.STAGING;

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "dblclickOnItem",
      "contextMenuOnItem",
      "mousedownOnItem",
      "registerItemElement",
      "renderBody",
      "openFile",
      "openFileInNextPane",
      "discardChanges",
      "activateNextList",
      "activatePreviousList",
      "activateLastList",
      "stageAll",
      "unstageAll",
      "stageAllMergeConflicts",
      "discardAll",
      "confirmSelectedItems",
      "selectAll",
      "selectFirst",
      "selectLast",
      "diveIntoSelection",
      "showDiffView",
      "showBulkResolveMenu",
      "showActionsMenu",
      "resolveCurrentAsOurs",
      "resolveCurrentAsTheirs",
      "quietlySelectItem",
      "toggleCommitPreview",
    );

    this.contextMenuFrame = new AnimationFrame();
    this.dragImageFrame = new AnimationFrame();
    this.subs = new CompositeDisposable(this.contextMenuFrame, this.dragImageFrame);

    this.state = statusState(this.props);

    this.rowPress = null;
    this.listElementsByItem = new WeakMap();
    this.itemsByElement = new WeakMap();
    this.handlersByItem = new WeakMap();
    this.refRoot = new RefHolder();
    this.lists = new Map();
    this.listRefs = new Map(
      ["unstaged", "staged", "conflicts"].map((key) => [key, new RefHolder()]),
    );
    this.refCommitPreviewButton = new RefHolder();

    // Keep the preview tooltip and accessibility state in sync with the tab.
    this.previewWatcher = watchWorkspaceItem(
      this.props.workspace,
      this.getCommitPreviewURI(),
      this,
      "commitPreviewActive",
    );
    this.subs.add(this.previewWatcher);

    this.initialize();
  }

  static deriveState(nextProps, prevState) {
    if (Object.keys(prevState.source).some((key) => prevState.source[key] !== nextProps[key]))
      return statusState(nextProps, prevState);
    return null;
  }

  didMount() {
    this.updateCounts();
    const { workspace } = this.props;
    const center = workspace.getCenter();
    if (this.props.dockItem) {
      this.subs.add(
        workspace.observeDockItemVisibility(this.props.dockItem, (visible) => {
          this.dockVisible = visible;
          if (!visible || !this.pendingReveal) return;
          // The dock can publish its selection before exposing its DOM. A
          // document switch in this same turn may also supersede the reveal.
          queueMicrotask(() => {
            if (!this.destroyed && this.dockVisible && this.pendingReveal)
              this.revealSelection(this.state.selection);
          });
        }),
      );
    }
    this.subs.add(
      this.refRoot.observe((root) => this.subs.add(bindStagingView(root, this))),
      center.observeActivePaneItem((item) => {
        this.activePathSubscription?.dispose();
        this.activePathSubscription = item?.onDidChangePath?.(() => this.syncWithWorkspace());
        if (this.isPopulated(this.props)) this.syncWithWorkspace();
      }),
      workspace.onDidChangePaneItemURI(({ item, oldURI }) => {
        if (item === center.getActivePaneItem()) this.syncWithWorkspace(oldURI);
      }),
    );
  }

  didUpdate(prevProps, prevState) {
    const previousSelection = prevState.selection;
    const previousHeadItem = previousSelection.getHeadItem();
    const selection = this.state.selection;
    // Workspace commands depend on repository data. A local selection only
    // affects commands dispatched from this list, including saved menu targets.
    if (prevProps !== this.props) this.props.commands?.invalidateAvailability?.();
    else if (selection !== previousSelection)
      this.props.commands?.invalidateAvailability?.({ target: this.refRoot.getOr(null) });
    const headItem = this.state.selection.getHeadItem();
    const didChangeHeadItem =
      selection.getActiveListKey() !== previousSelection.getActiveListKey() ||
      headItem?.filePath !== previousHeadItem?.filePath;
    this.updateCounts();
    const changedDirectory = prevProps.workingDirectoryPath !== this.props.workingDirectoryPath;
    if (changedDirectory || (prevProps.commands && !this.props.commands)) {
      this.menuCommandSubs?.dispose();
      this.clearRowPress();
      this.endPatchDrag();
    }
    if (changedDirectory) {
      this.previewWatcher.setPattern(this.getCommitPreviewURI());
    }
    if (prevState.source !== this.state.source && this.isPopulated(this.props)) {
      if (changedDirectory || !this.isPopulated(prevProps)) this.syncWithWorkspace();
      else if (!this.hasFocus()) {
        const item = this.props.workspace.getCenter().getActivePaneItem();
        this.followEditor(item?.getPath?.(), previousSelection);
      }
    }
    // Following the active file may have replaced the fallback row picked
    // during the status refresh. Only reveal the final selection.
    if (
      selection === this.state.selection &&
      (didChangeHeadItem || selection.editorPair !== previousSelection.editorPair)
    )
      this.revealSelection(selection);
  }

  revealSelection(selection) {
    // Keep commands and selection live in background tabs. Only the final
    // destination needs a measured viewport and its own window of rows.
    this.pendingReveal = this.dockVisible === false && Boolean(selection.getHeadItem());
    if (this.pendingReveal) return;
    if (selection.editorPair) {
      for (const row of selection.getSelectedItems()) this.revealItem(row);
    } else if (selection.getHeadItem()) this.revealItem(selection.getHeadItem());
  }

  revealItem(item) {
    this.lists.get(this.state.selection.listKeyForItem(item))?.reveal(item);
  }

  updateCounts() {
    for (const [key, list] of this.lists) {
      const summary = list.element.nextElementSibling;
      if (!summary?.classList.contains("git-panel-StagingView-summary")) continue;
      let selected = 0;
      for (const row of list.selected)
        if (this.state.selection.listKeyForItem(row) === key) selected++;
      const total = list.viewport.items.length;
      const text = selected > 0 ? `${total} files · ${selected} selected` : `${total} files`;
      if (summary.textContent !== text) summary.textContent = text;
    }
  }

  updateState(update, callback) {
    if (this.destroyed) return Promise.resolve();
    const partial = typeof update === "function" ? update(this.state, this.props) : update;
    if (
      !this.initialized ||
      this.pendingPrevious ||
      !partial?.selection ||
      Object.keys(partial).some((key) => key !== "selection")
    ) {
      return super.updateState(partial, callback);
    }
    const previousState = this.state;
    const previousSelection = previousState.selection;
    const selection = partial.selection;
    const selectedItems = selection.getSelectedItems();
    this.state = { ...previousState, selection };
    for (const list of this.lists.values()) list.selected = selectedItems;
    // Following an editor changes at most one row on each side of the index.
    // Large manual ranges instead visit just the mounted window.
    if (previousSelection.getSelectedCount() <= 2 && selectedItems.size <= 2) {
      const previous = previousSelection.getSelectedItems();
      for (const item of previous)
        if (!selectedItems.has(item))
          this.listElementsByItem.get(item)?.classList.remove("is-selected");
      for (const item of selectedItems)
        if (!previous.has(item)) this.listElementsByItem.get(item)?.classList.add("is-selected");
    } else {
      for (const list of this.lists.values()) {
        for (const [index, row] of list.viewport.mounted) {
          row.element.classList.toggle(
            "is-selected",
            selectedItems.has(list.viewport.items[index]),
          );
        }
      }
    }
    const root = this.refRoot.getOr(null);
    const previousList = previousSelection.getActiveListKey();
    const activeList = selection.getActiveListKey();
    if (root && previousList !== activeList) {
      root.classList.remove(`${previousList}-changes-focused`);
      root.classList.add(`${activeList}-changes-focused`);
    }
    this.didUpdate(this.props, previousState);
    if (!this.destroyed) callback?.();
    return Promise.resolve();
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      h(ObserveModel, { model: this.props.resolutionProgress, fetchData: noop }, this.renderBody),
    );
  }

  renderBody() {
    const selectedItems = this.state.selection.getSelectedItems();
    return h(
      "div",
      {
        ref: this.refRoot.setter,
        className: `git-panel-StagingView ${this.state.selection.getActiveListKey()}-changes-focused`,
        tabIndex: "-1",
        onDragEnter: this.previewPatchDrop,
        onDragOver: this.previewPatchDrop,
        onDragLeave: this.leavePatchDrop,
        onDrop: this.dropPatches,
      },
      this.renderCommands(),
      h(
        "div",
        { className: "git-panel-StagingView-group git-panel-UnstagedChanges" },
        h(
          "header",
          { className: "git-panel-StagingView-header" },
          h("span", { className: "icon icon-list-unordered" }),
          h("span", { className: "git-panel-StagingView-title" }, "Unstaged Changes"),
          this.renderActionsMenu(),
          h(
            "button",
            {
              className: "git-panel-StagingView-headerButton icon icon-move-down",
              disabled: this.props.unstagedChanges.length === 0,
              onClick: this.stageAll,
            },
            "Stage All",
          ),
        ),
        h(StagingList, {
          owner: this,
          kind: "unstaged",
          items: this.props.unstagedChanges,
          selected: selectedItems,
        }),
        this.props.unstagedChanges.length > 200 &&
          h("div", { role: "status", className: "git-panel-StagingView-summary" }),
      ),
      h(
        "div",
        { className: "git-panel-StagingView-group git-panel-StagedChanges" },
        h(
          "header",
          { className: "git-panel-StagingView-header" },
          h("span", { className: "icon icon-tasklist" }),
          h("span", { className: "git-panel-StagingView-title" }, "Staged Changes"),
          h("button", {
            type: "button",
            ref: this.refCommitPreviewButton.setter,
            className:
              "git-panel-StagingView-headerButton git-panel-StagingView-headerButton--iconOnly icon icon-diff",
            disabled: this.props.stagedChanges.length === 0,
            attributes: { "aria-pressed": String(this.state.commitPreviewActive) },
            onClick: this.toggleCommitPreview,
            title: this.state.commitPreviewActive
              ? "Hide all staged changes"
              : "See all staged changes",
          }),
          h(
            "button",
            {
              className: "git-panel-StagingView-headerButton icon icon-move-up",
              disabled: this.props.stagedChanges.length === 0,
              onClick: this.unstageAll,
            },
            "Unstage All",
          ),
        ),
        h(StagingList, {
          owner: this,
          kind: "staged",
          items: this.props.stagedChanges,
          selected: selectedItems,
        }),
        this.props.stagedChanges.length > 200 &&
          h("div", { role: "status", className: "git-panel-StagingView-summary" }),
      ),
      this.renderMergeConflicts(),
    );
  }

  getItemHandlers(item, draggable = false) {
    let handlers = this.handlersByItem.get(item);
    if (!handlers) {
      handlers = {
        ref: (view) => {
          if (view) {
            this.listElementsByItem.set(item, view.element);
          } else {
            this.listElementsByItem.delete(item);
            this.handlersByItem.delete(item);
          }
        },
        onDoubleClick: (event) => this.dblclickOnItem(event, item),
        onContextMenu: (event) => this.contextMenuOnItem(event, item),
        onMouseDown: (event) => this.mousedownOnItem(event, item),
        onClick: () => this.clickOnItem(item),
      };
      if (draggable) {
        handlers.draggable = true;
        handlers.onDragStart = (event) => this.dragStartOnItem(event, item);
      } else {
        handlers.onMouseMove = (event) => this.extendConflictSelection(event, item);
      }
      this.handlersByItem.set(item, handlers);
    }
    return handlers;
  }

  renderCommands() {
    // The selectors and handlers stay mounted for this registry. Every
    // predicate reads the current selection and availability is invalidated
    // in didUpdate, including when the selected rows are offscreen.
    if (this.commandNodes && this.commandRegistry === this.props.commands) return this.commandNodes;
    this.commandRegistry = this.props.commands;
    this.commandNodes = h(
      Fragment,
      null,
      h(
        Commands,
        { registry: this.props.commands, target: ".git-panel-StagingView" },
        h(Command, { command: "core:move-up", callback: () => this.selectPrevious() }),
        h(Command, { command: "core:move-down", callback: () => this.selectNext() }),
        h(Command, {
          command: "git-panel:show-diff-view",
          description: "Open the diff of whatever is selected in the list.",
          isAvailable: () => this.canShowSelection(),
          callback: this.showDiffView,
        }),
        h(Command, {
          command: "git-panel:focus-diff-view",
          description: "Move focus into the diff beside the file list.",
          isAvailable: () => this.canShowSelection(),
          callback: this.diveIntoSelection,
        }),
        h(Command, { command: "core:select-up", callback: () => this.selectPrevious(true) }),
        h(Command, { command: "core:select-down", callback: () => this.selectNext(true) }),
        h(Command, { command: "core:select-all", callback: this.selectAll }),
        h(Command, { command: "core:move-to-top", callback: () => this.selectFirst() }),
        h(Command, { command: "core:move-to-bottom", callback: () => this.selectLast() }),
        h(Command, { command: "core:select-to-top", callback: () => this.selectFirst(true) }),
        h(Command, { command: "core:select-to-bottom", callback: () => this.selectLast(true) }),
        h(Command, {
          command: "core:confirm",
          isAvailable: () => this.state.selection.getSingleListKey() !== null,
          callback: this.confirmSelectedItems,
        }),
        h(Command, {
          command: "git-panel:activate-next-list",
          description: "Move the selection to the next list in the panel.",
          callback: this.activateNextList,
        }),
        h(Command, {
          command: "git-panel:activate-previous-list",
          description: "Move the selection to the previous list in the panel.",
          callback: this.activatePreviousList,
        }),
        h(Command, {
          command: "git-panel:jump-to-file",
          description: "Open the real file at the line the diff is showing.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: this.openFile,
        }),
        h(Command, {
          command: "git-panel:jump-to-file-in-next-pane",
          description: "Open the source in the next pane, splitting right if needed.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: this.openFileInNextPane,
        }),
        h(Command, {
          command: "git-panel:split-up",
          description: "Open the selected files in a new pane above the active editor.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: () => this.splitFile("up"),
        }),
        h(Command, {
          command: "git-panel:split-down",
          description: "Open the selected files in a new pane below the active editor.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: () => this.splitFile("down"),
        }),
        h(Command, {
          command: "git-panel:split-left",
          description: "Open the selected files in a new pane to the left of the active editor.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: () => this.splitFile("left"),
        }),
        h(Command, {
          command: "git-panel:split-right",
          description: "Open the selected files in a new pane to the right of the active editor.",
          isAvailable: () => this.state.selection.getSelectedCount() > 0,
          callback: () => this.splitFile("right"),
        }),
        h(Command, {
          command: "git-panel:resolve-file-as-ours",
          description: "Resolve every conflict in this file by keeping our side.",
          isAvailable: () =>
            this.state.selection.getActiveListKey() === "conflicts" &&
            this.state.selection.getSelectedCount() > 0,
          callback: this.resolveCurrentAsOurs,
        }),
        h(Command, {
          command: "git-panel:resolve-file-as-theirs",
          description: "Resolve every conflict in this file by keeping their side.",
          isAvailable: () =>
            this.state.selection.getActiveListKey() === "conflicts" &&
            this.state.selection.getSelectedCount() > 0,
          callback: this.resolveCurrentAsTheirs,
        }),
        h(Command, {
          command: "git-panel:discard-changes-in-selected-files",
          description: "Throw away the unstaged changes in the selected files.",
          isAvailable: () => this.state.selection.getSingleListKey() === "unstaged",
          callback: this.discardChangesFromCommand,
        }),
        h(Command, { command: "core:undo", callback: this.undoLastDiscardFromCoreUndo }),
      ),
      h(
        Commands,
        { registry: this.props.commands, target: "lumine-workspace" },
        h(Command, {
          command: "git-panel:stage-all-changes",
          description: "Move every working-tree change into the index.",
          isAvailable: () =>
            this.props.unstagedChanges.length + this.props.mergeConflicts.length > 0,
          callback: this.stageAll,
        }),
        h(Command, {
          command: "git-panel:unstage-all-changes",
          description: "Take every staged change back out of the index.",
          isAvailable: () => this.props.stagedChanges.length > 0,
          callback: this.unstageAll,
        }),
        h(Command, {
          command: "git-panel:discard-all-changes",
          description: "Throw away every unstaged change in the working tree.",
          isAvailable: () => this.props.unstagedChanges.length > 0,
          callback: this.discardAllFromCommand,
        }),
        h(Command, {
          command: "git-panel:undo-last-discard-in-git-tab",
          description: "Bring back the changes the last discard threw away.",
          isAvailable: () => Boolean(this.props.hasUndoHistory),
          callback: this.undoLastDiscardFromCommand,
        }),
      ),
    );
    return this.commandNodes;
  }

  undoLastDiscardFromCoreUndo = () => {
    this.undoLastDiscard({ eventSource: { command: "core:undo" } });
  };

  undoLastDiscardFromCommand = () => {
    this.undoLastDiscard({ eventSource: { command: "git-panel:undo-last-discard-in-git-tab" } });
  };

  undoLastDiscardFromButton = () => {
    this.undoLastDiscard({ eventSource: "button" });
  };

  undoLastDiscardFromHeaderMenu = () => {
    this.undoLastDiscard({ eventSource: "header-menu" });
  };

  discardChangesFromCommand = () => {
    this.discardChanges({
      eventSource: { command: "git-panel:discard-changes-in-selected-files" },
    });
  };

  discardAllFromCommand = () => {
    this.discardAll({ eventSource: { command: "git-panel:discard-all-changes" } });
  };

  renderActionsMenu() {
    if (this.props.unstagedChanges.length || this.props.hasUndoHistory) {
      return h("button", {
        type: "button",
        className:
          "git-panel-StagingView-headerButton git-panel-StagingView-headerButton--iconOnly icon icon-ellipses",
        attributes: { "aria-label": "More staging actions" },
        onClick: this.showActionsMenu,
      });
    } else {
      return null;
    }
  }

  renderUndoButton() {
    return h(
      "button",
      {
        className:
          "git-panel-StagingView-headerButton git-panel-StagingView-headerButton--fullWidth icon icon-history",
        onClick: this.undoLastDiscardFromButton,
      },
      "Undo Discard",
    );
  }

  renderMergeConflicts() {
    const mergeConflicts = this.props.mergeConflicts;

    if (mergeConflicts && mergeConflicts.length > 0) {
      const selectedItems = this.state.selection.getSelectedItems();

      const resolutionProgress = this.props.resolutionProgress;
      let anyNotReady = false;
      let anyUnresolved = false;
      for (const { filePath } of mergeConflicts) {
        const status = resolutionProgress.getStatus(
          path.join(this.props.workingDirectoryPath, filePath),
        );
        if (status.ready) continue;
        anyNotReady = true;
        if (status.reason !== "unsaved") {
          anyUnresolved = true;
          break;
        }
      }

      const bulkResolveDropdown = anyUnresolved
        ? h("button", {
            key: "resolve",
            type: "button",
            className: "inline-block icon icon-ellipses git-panel-StagingView-bulkResolveButton",
            attributes: { "aria-label": "Resolve all merge conflicts", "aria-haspopup": "menu" },
            onMouseDown: (event) => event.preventDefault(),
            onClick: this.showBulkResolveMenu,
          })
        : null;

      return h(
        "div",
        { className: "git-panel-StagingView-group git-panel-MergeConflictPaths" },
        h(
          "header",
          { className: "git-panel-StagingView-header" },
          h("span", {
            className: "git-panel-FilePatchListView-icon icon icon-alert status-modified",
          }),
          h("span", { className: "git-panel-StagingView-title" }, "Merge Conflicts"),
          bulkResolveDropdown,
          h(
            "button",
            {
              key: "stage",
              className: "git-panel-StagingView-headerButton icon icon-move-down",
              disabled: anyNotReady,
              onClick: this.stageAllMergeConflicts,
            },
            "Stage All",
          ),
        ),
        h(StagingList, {
          owner: this,
          kind: "conflicts",
          items: mergeConflicts,
          selected: selectedItems,
        }),
        mergeConflicts.length > 200 &&
          h("div", { role: "status", className: "git-panel-StagingView-summary" }),
      );
    } else {
      return null;
    }
  }

  willDestroy() {
    // A status limit can replace the list while a stage operation awaits it.
    this.state.selection.finishUpdate();
    this.clearRowPress();
    this.endPatchDrag();
    this.activePathSubscription?.dispose();
    this.subs.dispose();
    this.dragImage?.remove();
    if (this.menuCommandSubs) this.menuCommandSubs.dispose();
  }

  toggleCommitPreview() {
    const uri = this.getCommitPreviewURI();
    if (!uri) return Promise.resolve();
    if (this.props.workspace.hide(uri)) {
      return Promise.resolve();
    }
    return this.props.workspace.open(uri, { searchAllPanes: true, pending: true });
  }

  getCommitPreviewURI() {
    const directory = this.props.workingDirectoryPath;
    return directory ? PatchDocument.staged(directory).getURI() : null;
  }

  focusCommitPreviewButton() {
    this.refCommitPreviewButton.map((button) => button.focus());
  }

  getSelectedItemFilePaths() {
    return [
      ...new Set(Array.from(this.state.selection.getSelectedItems(), (item) => item.filePath)),
    ];
  }

  getSelectedConflictPaths() {
    if (this.state.selection.getActiveListKey() !== "conflicts") {
      return [];
    }
    return this.getSelectedItemFilePaths();
  }

  openFile() {
    const filePaths = this.getSelectedItemFilePaths();
    return this.props.openFiles(filePaths);
  }

  openFileInNextPane() {
    return this.props.openFiles(this.getSelectedItemFilePaths(), undefined, { nextPane: true });
  }

  splitFile(direction) {
    return this.props.openFiles(this.getSelectedItemFilePaths(), undefined, { split: direction });
  }

  discardChanges({ eventSource } = {}) {
    if (this.state.selection.getSingleListKey() !== "unstaged") return;
    const filePaths = this.getSelectedItemFilePaths();
    return this.props.discardWorkDirChangesForPaths(filePaths).catch((e) => {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    });
  }

  activateNextList() {
    let advanced = false;
    const update = this.updateState((prevState) => {
      const next = prevState.selection.activateNextSelection();
      if (prevState.selection === next) {
        return {};
      }

      advanced = true;
      return { selection: next };
    });
    this.revealScrollbar();
    return update.then(() => advanced);
  }

  activatePreviousList() {
    let retreated = false;
    const update = this.updateState((prevState) => {
      const next = prevState.selection.activatePreviousSelection();
      if (prevState.selection === next) {
        return {};
      }

      retreated = true;
      return { selection: next };
    });
    this.revealScrollbar();
    return update.then(() => retreated);
  }

  activateLastList() {
    let emptySelection = false;
    return this.updateState((prevState) => {
      const next = prevState.selection.activateLastSelection();
      emptySelection = next.getSelectedCount() > 0;

      if (prevState.selection === next) {
        return {};
      }

      return { selection: next };
    }).then(() => emptySelection);
  }

  stageAll() {
    if (this.props.unstagedChanges.length === 0) {
      return null;
    }
    return this.props.attemptStageAllOperation("unstaged");
  }

  unstageAll() {
    if (this.props.stagedChanges.length === 0) {
      return null;
    }
    return this.props.attemptStageAllOperation("staged");
  }

  stageAllMergeConflicts() {
    if (this.props.mergeConflicts.length === 0) {
      return null;
    }
    const filePaths = this.props.mergeConflicts.map((conflict) => conflict.filePath);
    return this.props.attemptFileStageOperation(filePaths, "unstaged");
  }

  discardAll({ eventSource } = {}) {
    if (this.props.unstagedChanges.length === 0) {
      return null;
    }
    const filePaths = this.props.unstagedChanges.map((filePatch) => filePatch.filePath);
    return this.props.discardWorkDirChangesForPaths(filePaths).catch((e) => {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    });
  }

  confirmSelectedItems = async () => {
    try {
      const key = this.state.selection.getSingleListKey();
      if (!key) return;
      await this.props.attemptFileStageOperation(this.getSelectedItemFilePaths(), key);
    } catch (e) {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }
  };

  getNextListUpdatePromise() {
    return this.state.selection.getNextUpdatePromise();
  }

  navigateSelection(selection) {
    const previous = this.state.selection;
    const update = previous === selection ? Promise.resolve() : this.updateState({ selection });
    // The current selection can be far outside the viewport after a wheel
    // gesture. Home, End and an arrow at a boundary still own the reveal.
    const head = selection.getHeadItem();
    if (
      head &&
      head === previous.getHeadItem() &&
      selection === this.state.selection &&
      previous.editorPair === selection.editorPair
    )
      this.revealSelection(selection);
    this.revealScrollbar();
    return update;
  }

  selectPrevious(preserveTail = false) {
    return this.navigateSelection(this.state.selection.selectPreviousItem(preserveTail));
  }

  selectNext(preserveTail = false) {
    return this.navigateSelection(this.state.selection.selectNextItem(preserveTail));
  }

  selectAll() {
    this.revealScrollbar();
    return this.updateState((prevState) => ({
      selection: prevState.selection.selectAllItems(),
    }));
  }

  selectFirst(preserveTail = false) {
    return this.navigateSelection(this.state.selection.selectFirstItem(preserveTail));
  }

  selectLast(preserveTail = false) {
    return this.navigateSelection(this.state.selection.selectLastItem(preserveTail));
  }

  revealScrollbar() {
    if (
      this.destroyed ||
      this.dockVisible === false ||
      !this.state.selection.getActiveListItems().length
    )
      return;
    this.listRefs
      .get(this.state.selection.getActiveListKey())
      ?.map((list) => lumine.scrollbars.reveal(list));
  }

  canShowSelection() {
    const { selection } = this.state;
    const count = selection.getSelectedCount();
    return count === 1 || (count > 1 && selection.getActiveListKey() !== "conflicts");
  }

  diveIntoSelection() {
    return this.openSelection(true);
  }

  showDiffView() {
    return this.openSelection(false);
  }

  openSelection(activate) {
    if (!this.canShowSelection()) return;
    const { selection } = this.state;
    if (selection.getActiveListKey() === "conflicts")
      return this.showMergeConflictFileForPath(selection.getHeadItem().filePath, { activate });
    return this.showPatchDocument(this.selectedDocument(), { activate });
  }

  selectedDocument() {
    const { selection } = this.state;
    const entries = Array.from(selection.getSelectedItems(), (item) => ({
      relPath: item.filePath,
      stagingStatus: selection.listKeyForItem(item),
    }));
    const directory = this.props.workingDirectoryPath;
    return entries.length === 1
      ? PatchDocument.file(directory, entries[0].relPath, entries[0].stagingStatus)
      : PatchDocument.selection(directory, entries);
  }

  followEditor(absolutePath, previousSelection) {
    const { workingDirectoryPath } = this.props;
    const { selection } = this.state;
    if (
      !workingDirectoryPath ||
      typeof absolutePath !== "string" ||
      !path.isAbsolute(absolutePath) ||
      selection.hasManualMultiSelection() ||
      previousSelection?.hasManualMultiSelection()
    )
      return;
    const relative = path.relative(workingDirectoryPath, absolutePath);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      return;

    // A status refresh can introduce the active file or move it across the
    // index. Unrelated refreshes must not undo a manual choice in the panel.
    if (
      previousSelection &&
      previousSelection.getHeadItem()?.filePath !== relative &&
      (previousSelection.findItem((row) => row.filePath === relative) ||
        !selection.findItem((row) => row.filePath === relative))
    )
      return;
    const next = selection.selectEditorFile(relative, (key, items) =>
      this.fileIndex(key, items, relative),
    );
    if (next !== selection) return this.updateState({ selection: next });
    if (!previousSelection) this.revealSelection(selection);
  }

  async syncWithWorkspace(oldURI) {
    if (this.destroyed) return;
    const center = this.props.workspace.getCenter();
    const item = center.getActivePaneItem();
    const selection = this.state.selection;
    if (!item) {
      if (selection.getSelectedCount() && !selection.hasManualMultiSelection())
        return this.updateState({ selection: selection.clearSelection() });
      return;
    }
    if (typeof item.getPath === "function") return this.followEditor(item.getPath());

    // The preview may finish after another arrow key has moved the list.
    // Follow other workspace items normally, but never undo that newer choice.
    const opening = this.openingPreview;
    if (opening && item.getURI?.() === opening.uri && selection !== opening.selection) return;

    const workingDirectoryPath = this.props.workingDirectoryPath;
    const realItemPromise = item.whenHydrated && item.whenHydrated();
    const realItem = await realItemPromise;
    if (
      !realItem ||
      this.destroyed ||
      this.state.selection !== selection ||
      center.getActivePaneItem() !== item ||
      this.props.workingDirectoryPath !== workingDirectoryPath
    ) {
      return;
    }

    const isFilePatchItem = realItem.isFilePatchItem && realItem.isFilePatchItem();
    if (!sameWorkingDirectory(realItem.getWorkingDirectory?.(), workingDirectoryPath)) return;

    // Removing a section retargets the same tab. Shrink the selection only
    // when it still represents the previous document, not a newer range.
    const previous = oldURI && PatchDocument.fromURI(oldURI);
    const followsPrevious =
      previous?.kind === "selection" &&
      sameWorkingDirectory(previous.workingDirectory, workingDirectoryPath) &&
      selection.matchesPatches(previous.entries);
    const document = realItem.getDocument?.();
    if (document?.kind === "selection") {
      const selected = selection.getSelectedItems();
      const current = ["unstaged", "staged"].every(
        (key) => this.lists.get(key)?.viewport.items === selection.getListItems(key),
      );
      const next = selection.selectPatches(
        document.entries,
        current ? (key, items, path) => this.fileIndex(key, items, path) : null,
      );
      if (followsPrevious || [...next.getSelectedItems()].some((row) => !selected.has(row))) {
        await this.updateState({ selection: next });
      }
    } else if (isFilePatchItem) {
      const filePath = realItem.getFilePath();
      const stagingStatus = realItem.getStagingStatus();
      // Opening a pending diff may activate it after the user has extended the selection.
      if (
        !followsPrevious &&
        !selection.editorPair &&
        Array.from(selection.getSelectedItems()).some(
          (selected) =>
            selection.listKeyForItem(selected) === stagingStatus && selected.filePath === filePath,
        )
      ) {
        return;
      }
      this.quietlySelectItem(filePath, stagingStatus);
    }
  }

  showBulkResolveMenu(event) {
    event.preventDefault();

    const target = event.target;
    const { mergeConflicts, workingDirectoryPath } = this.props;
    const conflictPaths = mergeConflicts.map((c) => c.filePath);
    const hasCurrentConflicts = () =>
      this.props.workingDirectoryPath === workingDirectoryPath &&
      this.props.mergeConflicts === mergeConflicts &&
      mergeConflicts.length > 0;

    if (this.menuCommandSubs) this.menuCommandSubs.dispose();
    this.menuCommandSubs = new CompositeDisposable();
    this.menuCommandSubs.add(
      lumine.commands.add(target, {
        "git-panel:resolve-all-as-ours": {
          description: "Resolve every conflicted file by keeping our side.",
          isAvailable: hasCurrentConflicts,
          didDispatch: () => this.props.resolveAsOurs(conflictPaths),
        },
        "git-panel:resolve-all-as-theirs": {
          description: "Resolve every conflicted file by keeping their side.",
          isAvailable: hasCurrentConflicts,
          didDispatch: () => this.props.resolveAsTheirs(conflictPaths),
        },
      }),
    );

    showContextMenu(target, [
      { label: "Resolve All as Ours", command: "git-panel:resolve-all-as-ours" },
      { label: "Resolve All as Theirs", command: "git-panel:resolve-all-as-theirs" },
    ]);
  }

  showActionsMenu(event) {
    event.preventDefault();

    const target = event.target;
    const selection = this.state.selection;
    const { unstagedChanges, workingDirectoryPath } = this.props;
    const hasCurrentChanges = () =>
      this.props.workingDirectoryPath === workingDirectoryPath &&
      this.props.unstagedChanges === unstagedChanges &&
      unstagedChanges.length > 0;
    const selectedItemCount = selection.getSelectedCount();
    const pluralization = selectedItemCount > 1 ? "s" : "";

    if (this.menuCommandSubs) this.menuCommandSubs.dispose();
    this.menuCommandSubs = new CompositeDisposable();
    this.menuCommandSubs.add(
      lumine.commands.add(target, {
        "git-panel:discard-all": {
          description: "Throw away every unstaged change in the working tree.",
          isAvailable: hasCurrentChanges,
          didDispatch: () => this.discardAll({ eventSource: "header-menu" }),
        },
        "git-panel:discard-selected": {
          description: "Throw away the unstaged changes in the selected files.",
          isAvailable: () =>
            hasCurrentChanges() &&
            this.state.selection === selection &&
            selection.getSingleListKey() === "unstaged",
          didDispatch: () => this.discardChanges({ eventSource: "header-menu" }),
        },
        "git-panel:undo-last-discard": {
          description: "Bring back the changes the last discard threw away.",
          isAvailable: () => Boolean(this.props.hasUndoHistory),
          didDispatch: () => this.undoLastDiscard({ eventSource: "header-menu" }),
        },
      }),
    );

    showContextMenu(target, [
      {
        label:
          selectedItemCount > 1
            ? `Discard Changes in ${selectedItemCount} Selected Files`
            : "Discard Changes in Selected File" + pluralization,
        command: "git-panel:discard-selected",
      },
      {
        label: "Undo Last Discard",
        command: "git-panel:undo-last-discard",
      },
      { type: "separator" },
      {
        label: "Discard All Unstaged Changes",
        command: "git-panel:discard-all",
      },
    ]);
  }

  resolveCurrentAsOurs() {
    this.props.resolveAsOurs(this.getSelectedConflictPaths());
  }

  resolveCurrentAsTheirs() {
    this.props.resolveAsTheirs(this.getSelectedConflictPaths());
  }

  fileIndex(key, items, filePath) {
    // The viewport already indexes every path, including virtualized rows.
    // A pending render can still hold the previous status snapshot.
    const viewport = this.lists.get(key)?.viewport;
    return viewport?.items === items
      ? viewport.indexOf({ filePath })
      : items.findIndex((row) => row.filePath === filePath);
  }

  // Follow an open patch without triggering another preview.
  quietlySelectItem(filePath, stagingStatus) {
    return this.updateState((prevState) => {
      const items = prevState.selection.getListItems(stagingStatus);
      if (!items?.length) return null;
      const item = items[this.fileIndex(stagingStatus, items, filePath)];
      if (!item) {
        return null;
      }

      return { selection: prevState.selection.selectItem(item) };
    });
  }

  showFilePatchItem(filePath, stagingStatus, options) {
    return this.showPatchDocument(
      PatchDocument.file(this.props.workingDirectoryPath, filePath, stagingStatus),
      options,
    );
  }

  async showPatchDocument(document, { activate = false, pane } = {}) {
    const uri = document.getURI();
    const opening = { uri, selection: this.state?.selection };
    this.openingPreview = opening;
    let changedFileItem;
    try {
      changedFileItem = await this.props.workspace.open(uri, {
        pending: true,
        activatePane: activate,
        activateItem: true,
        pane,
      });
    } catch (error) {
      if (error.code !== "ERR_GIT_DIFF_TOO_LARGE" && error.code !== "ERR_GIT_HOST_RESULT_TOO_LARGE")
        throw error;
      this.props.notificationManager.addError("Unable to display Git diff", {
        detail: error.message,
        persistent: true,
      });
      return;
    } finally {
      if (this.openingPreview === opening) this.openingPreview = null;
    }
    // An open can decline, e.g. when the workspace center is full.
    if (!changedFileItem || !activate || this.destroyed) return;
    if (this.props.workspace.getCenter().getActivePaneItem() === changedFileItem)
      changedFileItem.focus();
  }

  async showMergeConflictFileForPath(relativeFilePath, { activate } = { activate: false }) {
    const absolutePath = path.join(this.props.workingDirectoryPath, relativeFilePath);
    if (await fileExists(absolutePath)) {
      return this.props.workspace.open(absolutePath, {
        activatePane: activate,
        activateItem: activate,
        pending: true,
      });
    } else {
      this.props.notificationManager.addInfo("File has been deleted.");
      return null;
    }
  }

  dblclickOnItem(event, item) {
    if (event.button !== 0) {
      return;
    }

    return this.props.attemptFileStageOperation(
      [item.filePath],
      this.state.selection.listKeyForItem(item),
    );
  }

  async contextMenuOnItem(event, item) {
    if (this.state.selection.getSelectedItems().has(item)) {
      this.contextMenuFrame.cancel();
      return;
    }
    event.stopPropagation();
    const { target } = event;
    const owner = target.ownerDocument.defaultView;
    if (!owner) return;
    const replay = new owner.MouseEvent(
      event.type,
      event.bubbles ? event : { ...event, bubbles: true },
    );
    return this.updateState(
      (prevState) => ({ selection: prevState.selection.selectItem(item) }),
      () => {
        this.contextMenuFrame.schedule(owner, () => {
          if (target.ownerDocument.defaultView !== owner || !target.isConnected) return;
          // Keep the row in the menu's event path even on its empty padding.
          if (this.state.selection.getSelectedItems().has(item)) target.dispatchEvent(replay);
        });
      },
    );
  }

  async mousedownOnItem(event, item) {
    this.clearRowPress();
    const listKey = this.state.selection.listKeyForItem(item);
    if (event.button === 1 && (listKey === "unstaged" || listKey === "staged")) {
      event.preventDefault();
      event.stopPropagation();

      await this.updateState((prevState) => ({
        selection: prevState.selection.selectItem(item),
      }));
      this.refRoot.map((root) => root.focus());
      return;
    }

    const darwin = process.platform === "darwin";
    if (event.button !== 0 || (darwin && event.ctrlKey) || !listKey) return;

    // A selected row may be the handle for the whole selection. Only a
    // completed click should collapse it, toggle it or open a preview.
    const press = {
      listKey,
      filePath: item.filePath,
      directory: this.props.workingDirectoryPath,
      shift: event.shiftKey,
      primary: event.metaKey || (event.ctrlKey && !darwin),
      deferred: this.state.selection.getSelectedItems().has(item),
    };
    this.rowPress = press;
    if (listKey === "conflicts") this.trackConflictPress(event.currentTarget);
    if (!press.deferred) return this.selectPressedItem(item, press);
  }

  // A range can end over another row or outside the panel. Only a release
  // on the original row can still deliver its deferred click.
  trackConflictPress(row) {
    const owner = row.ownerDocument.defaultView;
    const controller = new owner.AbortController();
    this.conflictPress = controller;
    const options = { capture: true, signal: controller.signal };
    const cancel = () => this.clearRowPress();
    owner.addEventListener("blur", cancel, { signal: controller.signal });
    owner.addEventListener("mousedown", cancel, options);
    owner.addEventListener(
      "mouseup",
      (event) => {
        if (event.composedPath().includes(row)) {
          controller.abort();
          this.conflictPress = null;
        } else {
          cancel();
        }
      },
      options,
    );
  }

  clearRowPress() {
    this.conflictPress?.abort();
    this.conflictPress = null;
    this.rowPress = null;
  }

  selectPressedItem(item, { shift, primary }) {
    const { selection } = this.state;
    return this.updateState({
      selection: shift
        ? selection.selectRangeToItem(item, primary)
        : primary
          ? selection.addOrSubtractSelection(item)
          : selection.selectItem(item),
    });
  }

  takeRowPress(item) {
    const press = this.rowPress;
    this.clearRowPress();
    // Status refreshes replace row objects even when the keyed DOM survives.
    if (
      press &&
      press.directory === this.props.workingDirectoryPath &&
      press.filePath === item.filePath &&
      press.listKey === this.state.selection.listKeyForItem(item) &&
      this.state.selection.getSelectedItems().has(item)
    )
      return press;
    return null;
  }

  clickOnItem(item) {
    const press = this.takeRowPress(item);
    if (!press) return;
    if (press.deferred) this.selectPressedItem(item, press);
    if (
      press.shift ||
      press.primary ||
      !this.hasFocus() ||
      this.state.selection.getSelectedCount() !== 1
    )
      return;
    if (press.listKey === "conflicts") {
      return this.showMergeConflictFileForPath(item.filePath, { activate: true });
    }
    return this.showFilePatchItem(item.filePath, press.listKey);
  }

  extendConflictSelection(event, item) {
    if (!this.conflictPress) return;
    if (!(event.buttons & 1)) return this.clearRowPress();
    const { selection } = this.state;
    if (selection.getActiveListKey() !== "conflicts" || selection.getHeadItem() === item) return;
    this.rowPress.deferred = false;
    this.updateState({ selection: selection.selectRangeToItem(item) });
  }

  dragStartOnItem(event, item) {
    this.endPatchDrag();
    const press = this.takeRowPress(item);
    if (!press?.directory || !event.dataTransfer) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    event.dataTransfer.effectAllowed = "copyMove";
    // Capture each source list and the workdir now. A file can have two distinct
    // diffs, and even a deleted file still has a valid patch URI.
    const { selection } = this.state;
    const selected = selection.getSelectedItems();
    const paths = { staged: [], unstaged: [] };
    for (const row of selected) paths[selection.listKeyForItem(row)].push(row.filePath);
    this.showDragImage(event, selected);
    const document = this.selectedDocument();
    const { id } = lumine.workspaceDrops.write(event.dataTransfer, {
      kind: "paths",
      effect: "copy",
      allowedLocations: ["center"],
      source: { windowId: lumine.window.getId() },
      items: [{ type: "file", path: document.getURI() }],
    });
    // Only this panel can change the index. The editor still receives a
    // normal document drop, and no paths from outside the panel are staged.
    this.patchDrag = {
      id,
      paths,
      directory: press.directory,
      provider: registerPatchDrag(id, document),
      source: event.currentTarget,
    };
    // The source row can leave the list on a status refresh before dragend.
    this.patchDrag.source.addEventListener("dragend", this.endPatchDrag, { once: true });
  }

  patchDropTarget(event) {
    const drag = this.patchDrag;
    if (!drag || drag.directory !== this.props.workingDirectoryPath) return null;
    const offer = lumine.workspaceDrops.inspect(event.dataTransfer);
    if (offer?.kind !== "paths" || offer.source.windowId !== lumine.window.getId()) return null;
    const root = event.currentTarget;
    let group = event.target.closest(".git-panel-StagingView-group");
    // The slack below a short list is its auto margin, so the root receives
    // events there. Include it up to the next section's header.
    if (event.target === root) {
      for (const section of root.querySelectorAll(":scope > .git-panel-StagingView-group")) {
        if (section.getBoundingClientRect().top > event.clientY) break;
        group = section;
      }
    }
    let source;
    if (group?.classList.contains("git-panel-StagedChanges")) source = "unstaged";
    else if (group?.classList.contains("git-panel-UnstagedChanges")) source = "staged";
    else return null;
    const paths = drag.paths[source];
    return paths.length ? { group, source, paths } : null;
  }

  setPatchDropTarget(group) {
    if (group === this.dropGroup) return;
    this.dropGroup?.classList.remove("is-drop-target");
    this.dropGroup = group;
    group?.classList.add("is-drop-target");
  }

  previewPatchDrop = (event) => {
    const target = this.patchDropTarget(event);
    this.setPatchDropTarget(target?.group);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
  };

  leavePatchDrop = (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) this.setPatchDropTarget(null);
  };

  endPatchDrag = () => {
    this.setPatchDropTarget(null);
    this.patchDrag?.source.removeEventListener("dragend", this.endPatchDrag);
    this.patchDrag?.provider.dispose();
    this.patchDrag = null;
  };

  dropPatches = (event) => {
    const target = this.patchDropTarget(event);
    const drag = this.patchDrag;
    this.endPatchDrag();
    if (!target || lumine.workspaceDrops.read(event.dataTransfer)?.id !== drag.id) return;
    event.preventDefault();
    event.stopPropagation();
    const { source, paths } = target;
    // Git status may have refreshed while dragging. Never substitute the new
    // selection or act on a path that has since left the source section.
    const rows = source === "unstaged" ? this.props.unstagedChanges : this.props.stagedChanges;
    const current = new Set(rows.map((row) => row.filePath));
    if (!paths.every((path) => current.has(path))) return;
    return this.props.attemptFileStageOperation(paths, source);
  };

  showDragImage(event, selected) {
    // The preview uses mounted rows while the operation keeps the full selection.
    const row = event.currentTarget;
    const document = row.ownerDocument;
    const image = document.createElement("div");
    image.className = "git-panel-FilePatchListView git-panel-StagingView-drag";
    image.style.width = row.getBoundingClientRect().width + "px";
    for (const item of selected) {
      const element = this.listElementsByItem.get(item);
      if (element) image.append(element.cloneNode(true));
      if (image.childElementCount === 5) break;
    }
    const remaining = selected.size - image.childElementCount;
    if (remaining > 0) {
      const summary = document.createElement("div");
      summary.className = "git-panel-FilePatchListView-item";
      summary.textContent = "+" + remaining + " more";
      image.append(summary);
    }
    this.dragImage?.remove();
    this.dragImage = image;
    document.body.append(image);
    this.dragImageFrame.schedule(document.defaultView, () => {
      image.remove();
      this.dragImage = null;
    });
    event.dataTransfer.setDragImage(image, 0, 0);
  }

  undoLastDiscard({ eventSource } = {}) {
    if (!this.props.hasUndoHistory) {
      return;
    }

    this.props.undoLastDiscard();
  }

  registerItemElement(item, element) {
    this.listElementsByItem.set(item, element);
    this.itemsByElement.set(element, item);
  }

  getRevealPath(target) {
    const { workingDirectoryPath } = this.props;
    if (!workingDirectoryPath || target?.closest?.(".git-panel-MergeConflictPaths")) return null;
    const row = target?.closest?.(".git-panel-FilePatchListView-item");
    const { selection } = this.state;
    const item = row ? this.itemsByElement.get(row) : selection.getHeadItem();
    if (!item || item.status === "deleted") return null;
    const key = selection.listKeyForItem(item);
    if (key !== "unstaged" && key !== "staged") return null;
    return path.resolve(workingDirectoryPath, item.filePath);
  }

  getFocus(element) {
    if (!this.refRoot.map((root) => root.contains(element)).getOr(false)) {
      return null;
    }

    return FOCUS_BY_LIST_KEY.get(this.state.selection.getActiveListKey()) || null;
  }

  setFocus(focus) {
    const specific = focus !== this.constructor.focus.STAGING;
    if (!specific) {
      focus = this.getActiveFocus() || this.getFirstFocus();
    }

    const listKey = LIST_KEY_BY_FOCUS.get(focus);
    if (!listKey || !this.hasItemsForListKey(listKey)) {
      return false;
    }

    const focusList = () => this.refRoot.map((root) => root.focus());
    const { selection } = this.state;
    // Explicit section navigation can resolve a mixed selection. Returning
    // from a combined diff must keep the original selection intact.
    if (specific && selection.getActiveListKey() === listKey && !selection.getSingleListKey()) {
      const row = selection.cursors[listKey] ?? selection.getActiveListItems()[0];
      this.updateState({ selection: selection.selectItem(row) }, focusList);
    } else this.activateList(listKey, focusList);
    return true;
  }

  async advanceFocusFrom(focus) {
    if (this.isStagingFocus(focus)) {
      return this.getNextFocus(focus) || CommitView.focus.EDITOR;
    }

    return null;
  }

  async retreatFocusFrom(focus) {
    if (focus === CommitView.focus.EDITOR) {
      return this.getLastFocus();
    }

    if (this.isStagingFocus(focus)) {
      return this.getPreviousFocus(focus);
    }

    return false;
  }

  isStagingFocus(focus) {
    return LIST_KEY_BY_FOCUS.has(focus);
  }

  hasItemsForListKey(listKey) {
    const itemsByListKey = {
      unstaged: this.props.unstagedChanges,
      staged: this.props.stagedChanges,
      conflicts: this.props.mergeConflicts,
    };
    return (itemsByListKey[listKey] || []).length > 0;
  }

  getAvailableFocuses() {
    return [FOCUS_UNSTAGED, FOCUS_STAGED, FOCUS_MERGE_CONFLICTS].filter((focus) =>
      this.hasItemsForListKey(LIST_KEY_BY_FOCUS.get(focus)),
    );
  }

  getFirstFocus() {
    return this.getAvailableFocuses()[0] || null;
  }

  getActiveFocus() {
    return FOCUS_BY_LIST_KEY.get(this.state.selection.getActiveListKey()) || null;
  }

  getLastFocus() {
    const focuses = this.getAvailableFocuses();
    return focuses.length > 0 ? focuses[focuses.length - 1] : null;
  }

  getNextFocus(focus) {
    const focuses = this.getAvailableFocuses();
    const index = focuses.indexOf(focus);
    return index === -1 ? this.getFirstFocus() : focuses[index + 1] || null;
  }

  getPreviousFocus(focus) {
    const focuses = this.getAvailableFocuses();
    const index = focuses.indexOf(focus);
    return index > 0 ? focuses[index - 1] : null;
  }

  activateList(listKey, callback = null) {
    if (this.state.selection.getActiveListKey() === listKey) {
      if (callback) {
        callback();
      }
      return;
    }

    this.updateState((prevState) => {
      const selection = prevState.selection.activateListKey(listKey);
      if (selection === prevState.selection) {
        return null;
      }

      return { selection };
    }, callback);
  }

  hasFocus() {
    return this.refRoot.map((root) => root.contains(root.ownerDocument.activeElement)).getOr(false);
  }

  isPopulated(props) {
    return (
      props.workingDirectoryPath != null &&
      (props.unstagedChanges.length > 0 ||
        props.mergeConflicts.length > 0 ||
        props.stagedChanges.length > 0)
    );
  }
}
