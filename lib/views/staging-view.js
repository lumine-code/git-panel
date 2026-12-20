/** @babel */
/** @jsx h */
import { AnimationFrame, CompositeDisposable } from "lumine";
import { View, h, Fragment, transaction } from "../etch/view.js";
import path from "path";

import FilePatchListItemView from "./file-patch-list-item-view.js";
import ObserveModel from "./observe-model.js";
import MergeConflictListItemView from "./merge-conflict-list-item-view.js";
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

const PAGE_SIZE = 1000;
function pageStart(items, head) {
  if (items.length <= PAGE_SIZE) return 0;
  return Math.floor(Math.max(0, items.indexOf(head)) / PAGE_SIZE) * PAGE_SIZE;
}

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

export default class StagingView extends View {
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
    this.itemViewsByItem = new WeakMap();
    this.refRoot = new RefHolder();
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
    const { workspace } = this.props;
    const center = workspace.getCenter();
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
    this.props.commands?.invalidateAvailability?.();
    const previousSelection = prevState.selection;
    const previousHeadItem = previousSelection.getHeadItem();
    const selection = this.state.selection;
    const headItem = this.state.selection.getHeadItem();
    const didChangeHeadItem =
      selection.getActiveListKey() !== previousSelection.getActiveListKey() ||
      headItem?.filePath !== previousHeadItem?.filePath;
    // An insertion before the cursor can move the same file from the end of
    // one page to the beginning of the next while the old scroll offset survives.
    const changedPage =
      prevState.source !== this.state.source &&
      (selection.editorPair ? ["unstaged", "staged"] : [selection.getActiveListKey()]).some(
        (key) =>
          pageStart(previousSelection.getListItems(key), previousSelection.cursors[key]) !==
          pageStart(selection.getListItems(key), selection.cursors[key]),
      );

    const changedDirectory = prevProps.workingDirectoryPath !== this.props.workingDirectoryPath;
    if (changedDirectory) {
      this.clearRowPress();
      this.endPatchDrag();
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
      (didChangeHeadItem || changedPage || selection.editorPair !== previousSelection.editorPair)
    )
      this.revealSelection(selection);
  }

  revealSelection(selection) {
    if (selection.editorPair) {
      for (const row of selection.getSelectedItems()) this.revealItem(row);
    } else if (selection.getHeadItem()) this.revealItem(selection.getHeadItem());
  }

  revealItem(item) {
    const element = this.listElementsByItem.get(item);
    if (element?.scrollIntoViewIfNeeded) element.scrollIntoViewIfNeeded(false);
    else element?.scrollIntoView({ block: "nearest" });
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
    const items = selection.getActiveListItems();
    // A new page or a change to the cross-page selection summary also
    // needs a list render. Ordinary moves keep the two-row update path.
    if (
      selection !== previousSelection &&
      (this.props.unstagedChanges.length > PAGE_SIZE ||
        this.props.stagedChanges.length > PAGE_SIZE ||
        this.props.mergeConflicts.length > PAGE_SIZE) &&
      (selection.getActiveListKey() !== previousSelection.getActiveListKey() ||
        pageStart(items, selection.getHeadItem()) !==
          pageStart(items, previousSelection.getHeadItem()) ||
        selection.getSelectedCount() > 1 ||
        previousSelection.getSelectedCount() > 1)
    )
      return super.updateState(partial, callback);
    const previousItems = previousSelection.getSelectedItems();
    const selectedItems = selection.getSelectedItems();
    this.state = { ...previousState, selection };
    transaction(() => {
      for (const item of new Set([...previousItems, ...selectedItems])) {
        if (previousItems.has(item) === selectedItems.has(item)) continue;
        const row = this.itemViewsByItem.get(item);
        if (row) row.update({ ...row.props, selected: selectedItems.has(item) });
      }
    });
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
      <ObserveModel model={this.props.resolutionProgress} fetchData={noop}>
        {this.renderBody}
      </ObserveModel>,
    );
  }

  renderBody() {
    const selectedItems = this.state.selection.getSelectedItems();
    const unstaged = this.page("unstaged", this.props.unstagedChanges, selectedItems);
    const staged = this.page("staged", this.props.stagedChanges, selectedItems);

    return (
      <div
        ref={this.refRoot.setter}
        className={`git-panel-StagingView ${this.state.selection.getActiveListKey()}-changes-focused`}
        tabIndex="-1"
        onDragEnter={this.previewPatchDrop}
        onDragOver={this.previewPatchDrop}
        onDragLeave={this.leavePatchDrop}
        onDrop={this.dropPatches}
      >
        {this.renderCommands()}
        <div className="git-panel-StagingView-group git-panel-UnstagedChanges">
          <header className="git-panel-StagingView-header">
            <span className="icon icon-list-unordered" />
            <span className="git-panel-StagingView-title">Unstaged Changes</span>
            {this.renderActionsMenu()}
            <button
              className="git-panel-StagingView-headerButton icon icon-move-down"
              disabled={this.props.unstagedChanges.length === 0}
              onClick={this.stageAll}
            >
              Stage All
            </button>
          </header>
          <div
            ref={this.listRefs.get("unstaged").setter}
            className="git-panel-StagingView-list git-panel-FilePatchListView git-panel-StagingView-unstaged"
          >
            {unstaged.rows.map((filePatch) => (
              <FilePatchListItemView
                key={filePatch.filePath}
                registerItemElement={this.registerItemElement}
                filePatch={filePatch}
                {...this.getItemHandlers(filePatch, true)}
                selected={selectedItems.has(filePatch)}
              />
            ))}
          </div>
          {unstaged.footer}
        </div>
        <div className="git-panel-StagingView-group git-panel-StagedChanges">
          <header className="git-panel-StagingView-header">
            <span className="icon icon-tasklist" />
            <span className="git-panel-StagingView-title">Staged Changes</span>
            <button
              type="button"
              ref={this.refCommitPreviewButton.setter}
              className="git-panel-StagingView-headerButton git-panel-StagingView-headerButton--iconOnly icon icon-diff"
              disabled={this.props.stagedChanges.length === 0}
              attributes={{ "aria-pressed": String(this.state.commitPreviewActive) }}
              onClick={this.toggleCommitPreview}
              title={
                this.state.commitPreviewActive
                  ? "Hide all staged changes"
                  : "See all staged changes"
              }
            />
            <button
              className="git-panel-StagingView-headerButton icon icon-move-up"
              disabled={this.props.stagedChanges.length === 0}
              onClick={this.unstageAll}
            >
              Unstage All
            </button>
          </header>
          <div
            ref={this.listRefs.get("staged").setter}
            className="git-panel-StagingView-list git-panel-FilePatchListView git-panel-StagingView-staged"
          >
            {staged.rows.map((filePatch) => (
              <FilePatchListItemView
                key={filePatch.filePath}
                filePatch={filePatch}
                registerItemElement={this.registerItemElement}
                {...this.getItemHandlers(filePatch, true)}
                selected={selectedItems.has(filePatch)}
              />
            ))}
          </div>
          {staged.footer}
        </div>
        {this.renderMergeConflicts()}
      </div>
    );
  }

  getItemHandlers(item, draggable = false) {
    let handlers = this.handlersByItem.get(item);
    if (!handlers) {
      handlers = {
        ref: (view) => {
          if (view) {
            this.itemViewsByItem.set(item, view);
            this.listElementsByItem.set(item, view.element);
          } else {
            this.itemViewsByItem.delete(item);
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
    return (
      <Fragment>
        <Commands registry={this.props.commands} target=".git-panel-StagingView">
          <Command command="core:move-up" callback={() => this.selectPrevious()} />
          <Command command="core:move-down" callback={() => this.selectNext()} />
          <Command
            command="git-panel:show-diff-view"
            description="Open the diff of whatever is selected in the list."
            isAvailable={() => this.canShowSelection()}
            callback={this.showDiffView}
          />
          <Command
            command="git-panel:focus-diff-view"
            description="Move focus into the diff beside the file list."
            isAvailable={() => this.canShowSelection()}
            callback={this.diveIntoSelection}
          />
          <Command command="core:select-up" callback={() => this.selectPrevious(true)} />
          <Command command="core:select-down" callback={() => this.selectNext(true)} />
          <Command command="core:select-all" callback={this.selectAll} />
          <Command command="core:move-to-top" callback={() => this.selectFirst()} />
          <Command command="core:move-to-bottom" callback={() => this.selectLast()} />
          <Command command="core:select-to-top" callback={() => this.selectFirst(true)} />
          <Command command="core:select-to-bottom" callback={() => this.selectLast(true)} />
          <Command
            command="core:confirm"
            isAvailable={() => this.state.selection.getSingleListKey() !== null}
            callback={this.confirmSelectedItems}
          />
          <Command
            command="git-panel:activate-next-list"
            description="Move the selection to the next list in the panel."
            callback={this.activateNextList}
          />
          <Command
            command="git-panel:activate-previous-list"
            description="Move the selection to the previous list in the panel."
            callback={this.activatePreviousList}
          />
          <Command
            command="git-panel:jump-to-file"
            description="Open the real file at the line the diff is showing."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={this.openFile}
          />
          <Command
            command="git-panel:jump-to-file-in-next-pane"
            description="Open the source in the next pane, splitting right if needed."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={this.openFileInNextPane}
          />
          <Command
            command="git-panel:split-up"
            description="Open the selected files in a new pane above the active editor."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={() => this.splitFile("up")}
          />
          <Command
            command="git-panel:split-down"
            description="Open the selected files in a new pane below the active editor."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={() => this.splitFile("down")}
          />
          <Command
            command="git-panel:split-left"
            description="Open the selected files in a new pane to the left of the active editor."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={() => this.splitFile("left")}
          />
          <Command
            command="git-panel:split-right"
            description="Open the selected files in a new pane to the right of the active editor."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={() => this.splitFile("right")}
          />
          <Command
            command="git-panel:resolve-file-as-ours"
            description="Resolve every conflict in this file by keeping our side."
            isAvailable={() =>
              this.state.selection.getActiveListKey() === "conflicts" &&
              this.state.selection.getSelectedCount() > 0
            }
            callback={this.resolveCurrentAsOurs}
          />
          <Command
            command="git-panel:resolve-file-as-theirs"
            description="Resolve every conflict in this file by keeping their side."
            isAvailable={() =>
              this.state.selection.getActiveListKey() === "conflicts" &&
              this.state.selection.getSelectedCount() > 0
            }
            callback={this.resolveCurrentAsTheirs}
          />
          <Command
            command="git-panel:discard-changes-in-selected-files"
            description="Throw away the unstaged changes in the selected files."
            isAvailable={() => this.state.selection.getSingleListKey() === "unstaged"}
            callback={this.discardChangesFromCommand}
          />
          <Command command="core:undo" callback={this.undoLastDiscardFromCoreUndo} />
        </Commands>
        <Commands registry={this.props.commands} target="lumine-workspace">
          <Command
            command="git-panel:stage-all-changes"
            description="Move every working-tree change into the index."
            isAvailable={() =>
              this.props.unstagedChanges.length + this.props.mergeConflicts.length > 0
            }
            callback={this.stageAll}
          />
          <Command
            command="git-panel:unstage-all-changes"
            description="Take every staged change back out of the index."
            isAvailable={() => this.props.stagedChanges.length > 0}
            callback={this.unstageAll}
          />
          <Command
            command="git-panel:discard-all-changes"
            description="Throw away every unstaged change in the working tree."
            isAvailable={() => this.props.unstagedChanges.length > 0}
            callback={this.discardAllFromCommand}
          />
          <Command
            command="git-panel:undo-last-discard-in-git-tab"
            description="Bring back the changes the last discard threw away."
            isAvailable={() => Boolean(this.props.hasUndoHistory)}
            callback={this.undoLastDiscardFromCommand}
          />
        </Commands>
      </Fragment>
    );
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
      return (
        <button
          type="button"
          className="git-panel-StagingView-headerButton git-panel-StagingView-headerButton--iconOnly icon icon-ellipses"
          attributes={{ "aria-label": "More staging actions" }}
          onClick={this.showActionsMenu}
        />
      );
    } else {
      return null;
    }
  }

  renderUndoButton() {
    return (
      <button
        className="git-panel-StagingView-headerButton git-panel-StagingView-headerButton--fullWidth icon icon-history"
        onClick={this.undoLastDiscardFromButton}
      >
        Undo Discard
      </button>
    );
  }

  page(key, items, selectedItems) {
    if (items.length <= PAGE_SIZE) return { rows: items };
    const selection = this.state.selection;
    const start = pageStart(items, selection.cursors[key]);
    const rows = items.slice(start, start + PAGE_SIZE);
    const end = start + rows.length;
    const selectedCount = items.filter((item) => selectedItems.has(item)).length;
    const elsewhere = selectedCount - rows.filter((item) => selectedItems.has(item)).length;
    const selectPage = (index) => {
      this.refRoot.map((root) => root.focus());
      this.quietlySelectItem(items[index].filePath, key);
    };
    return {
      rows,
      footer: (
        <div className="git-panel-StagingView-group-truncatedMsg">
          <button
            type="button"
            className="btn btn-xs native-key-bindings"
            disabled={!start}
            onClick={() => selectPage(start - PAGE_SIZE)}
          >
            Previous
          </button>
          <span role="status">
            {`${start + 1}–${end} of ${items.length}`}
            {elsewhere > 0 && (
              <strong>{`${selectedCount} selected, ${elsewhere} on other pages`}</strong>
            )}
          </span>
          <button
            type="button"
            className="btn btn-xs native-key-bindings"
            disabled={end === items.length}
            onClick={() => selectPage(end)}
          >
            Next
          </button>
        </div>
      ),
    };
  }

  renderMergeConflicts() {
    const mergeConflicts = this.props.mergeConflicts;

    if (mergeConflicts && mergeConflicts.length > 0) {
      const selectedItems = this.state.selection.getSelectedItems();
      const conflicts = this.page("conflicts", mergeConflicts, selectedItems);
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

      const bulkResolveDropdown = anyUnresolved ? (
        <button
          key="resolve"
          type="button"
          className="inline-block icon icon-ellipses git-panel-StagingView-bulkResolveButton"
          attributes={{ "aria-label": "Resolve all merge conflicts", "aria-haspopup": "menu" }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={this.showBulkResolveMenu}
        />
      ) : null;

      return (
        <div className="git-panel-StagingView-group git-panel-MergeConflictPaths">
          <header className="git-panel-StagingView-header">
            <span className={"git-panel-FilePatchListView-icon icon icon-alert status-modified"} />
            <span className="git-panel-StagingView-title">Merge Conflicts</span>
            {bulkResolveDropdown}
            <button
              key="stage"
              className="git-panel-StagingView-headerButton icon icon-move-down"
              disabled={anyNotReady}
              onClick={this.stageAllMergeConflicts}
            >
              Stage All
            </button>
          </header>
          <div
            ref={this.listRefs.get("conflicts").setter}
            className="git-panel-StagingView-list git-panel-FilePatchListView git-panel-StagingView-merge"
          >
            {conflicts.rows.map((mergeConflict) => {
              const fullPath = path.join(this.props.workingDirectoryPath, mergeConflict.filePath);

              return (
                <MergeConflictListItemView
                  key={fullPath}
                  mergeConflict={mergeConflict}
                  resolutionStatus={resolutionProgress.getStatus(fullPath)}
                  registerItemElement={this.registerItemElement}
                  {...this.getItemHandlers(mergeConflict)}
                  selected={selectedItems.has(mergeConflict)}
                />
              );
            })}
          </div>
          {conflicts.footer}
        </div>
      );
    } else {
      return null;
    }
  }

  willDestroy() {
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

  selectPrevious(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectPreviousItem(preserveTail),
    }));
    this.revealScrollbar();
    return update;
  }

  selectNext(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectNextItem(preserveTail),
    }));
    this.revealScrollbar();
    return update;
  }

  selectAll() {
    this.revealScrollbar();
    return this.updateState((prevState) => ({
      selection: prevState.selection.selectAllItems(),
    }));
  }

  selectFirst(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectFirstItem(preserveTail),
    }));
    this.revealScrollbar();
    return update;
  }

  selectLast(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectLastItem(preserveTail),
    }));
    this.revealScrollbar();
    return update;
  }

  revealScrollbar() {
    if (this.destroyed || !this.state.selection.getActiveListItems().length) return;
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
    const next = selection.selectEditorFile(relative);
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
      const next = selection.selectPatches(document.entries);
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
          unstagedChanges.length > PAGE_SIZE && selectedItemCount > 1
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

  // Follow an open patch without triggering another preview.
  quietlySelectItem(filePath, stagingStatus) {
    return this.updateState((prevState) => {
      const item = prevState.selection.findItem(
        (each, key) => each.filePath === filePath && key === stagingStatus,
      );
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
        dismissable: true,
      });
      return;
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
    // Limit the preview to a few mounted rows even for a cross-page selection.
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
