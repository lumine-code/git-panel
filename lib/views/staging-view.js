/** @babel */
/** @jsx h */
import { AnimationFrame, Disposable, CompositeDisposable } from "lumine";
import { View, h, Fragment, transaction } from "../etch/view.js";
import path from "path";

import FilePatchListItemView from "./file-patch-list-item-view.js";
import ObserveModel from "./observe-model.js";
import MergeConflictListItemView from "./merge-conflict-list-item-view.js";
import CompositeListSelection from "../models/composite-list-selection.js";
import ResolutionProgress from "../models/conflicts/resolution-progress.js";
import CommitView from "./commit-view.js";
import RefHolder from "../models/ref-holder.js";
import PatchDocument from "../models/patch-document.js";
import Commands, { Command } from "../lumine/commands.js";
import { watchWorkspaceItem } from "../watch-workspace-item.js";
import { autobind, fileExists, showContextMenu } from "../helpers.js";

function statusState({ unstagedChanges, stagedChanges, mergeConflicts }, previous) {
  const listsByKey = [
    ["unstaged", unstagedChanges],
    ["staged", stagedChanges],
    ["conflicts", mergeConflicts],
  ];
  return {
    source: { unstagedChanges, stagedChanges, mergeConflicts },
    selection: previous
      ? previous.updateLists(listsByKey)
      : new CompositeListSelection({ listsByKey, idForItem: (item) => item.filePath }),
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
      "mousemoveOnItem",
      "mouseup",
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
      "didChangeSelectedItems",
      "toggleCommitPreview",
    );

    this.contextMenuFrame = new AnimationFrame();
    this.subs = new CompositeDisposable(this.contextMenuFrame);

    this.state = statusState(this.props);

    this.mouseSelectionInProgress = false;
    this.listElementsByItem = new WeakMap();
    this.handlersByItem = new WeakMap();
    this.itemViewsByItem = new WeakMap();
    this.refRoot = new RefHolder();
    this.listRefs = new Map(
      ["unstaged", "staged", "conflicts"].map((key) => [key, new RefHolder()]),
    );
    this.refCommitPreviewButton = new RefHolder();

    // The staged-changes header owns the "see all staged changes" toggle, which
    // opens/closes the combined commit-preview diff. Track whether that item is
    // active so the button reflects it.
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
      return statusState(nextProps, prevState.selection);
    return null;
  }

  didMount() {
    window.addEventListener("mouseup", this.mouseup);
    this.subs.add(
      new Disposable(() => window.removeEventListener("mouseup", this.mouseup)),
      this.props.workspace.onDidChangeActivePaneItem(() => {
        this.syncWithWorkspace();
      }),
    );

    if (this.isPopulated(this.props)) {
      this.syncWithWorkspace();
    }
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
      pageStart(previousSelection.getActiveSelection().getItems(), previousHeadItem) !==
        pageStart(selection.getActiveSelection().getItems(), headItem);

    if ((didChangeHeadItem || changedPage) && headItem) {
      const element = this.listElementsByItem.get(headItem);
      if (element) {
        if (element.scrollIntoViewIfNeeded) {
          element.scrollIntoViewIfNeeded(false);
        } else {
          element.scrollIntoView({ block: "nearest" });
        }
      }
    }

    if (!this.isPopulated(prevProps) && this.isPopulated(this.props)) {
      this.syncWithWorkspace();
    }

    if (prevProps.workingDirectoryPath !== this.props.workingDirectoryPath) {
      this.previewWatcher.setPattern(this.getCommitPreviewURI());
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
    const items = selection.getActiveSelection().getItems();
    // A new page or a change to the cross-page selection summary also
    // needs a list render. Ordinary moves keep the two-row update path.
    if (
      selection !== previousSelection &&
      (items.length > PAGE_SIZE ||
        previousSelection.getActiveSelection().getItems().length > PAGE_SIZE) &&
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
      for (const [key, selector] of [
        ["unstaged", ".git-panel-UnstagedChanges"],
        ["staged", ".git-panel-StagedChanges"],
        ["conflicts", ".git-panel-MergeConflictPaths"],
      ])
        root.querySelector(selector)?.classList.toggle("is-focused", key === activeList);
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
      >
        {this.renderCommands()}
        <div
          className={`git-panel-StagingView-group git-panel-UnstagedChanges ${this.getFocusClass("unstaged")}`}
        >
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
                {...this.getItemHandlers(filePatch)}
                selected={selectedItems.has(filePatch)}
              />
            ))}
          </div>
          {unstaged.footer}
        </div>
        <div
          className={`git-panel-StagingView-group git-panel-StagedChanges ${this.getFocusClass("staged")}`}
        >
          <header className="git-panel-StagingView-header">
            <span className="icon icon-tasklist" />
            <span className="git-panel-StagingView-title">Staged Changes</span>
            <button
              type="button"
              ref={this.refCommitPreviewButton.setter}
              className={
                "git-panel-StagingView-headerButton git-panel-StagingView-headerButton--iconOnly icon icon-diff" +
                (this.state.commitPreviewActive ? " selected" : "")
              }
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
                {...this.getItemHandlers(filePatch)}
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

  getItemHandlers(item) {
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
        onMouseMove: (event) => this.mousemoveOnItem(event, item),
      };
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
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
            callback={this.showDiffView}
          />
          <Command
            command="git-panel:focus-diff-view"
            description="Move focus into the diff beside the file list."
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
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
            isAvailable={() => this.state.selection.getSelectedCount() > 0}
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
            description="Resolve every conflict in this file by keeping their side."
            callback={this.resolveCurrentAsTheirs}
          />
          <Command
            command="git-panel:discard-changes-in-selected-files"
            description="Throw away the unstaged changes in the selected files."
            isAvailable={() =>
              this.state.selection.getActiveListKey() === "unstaged" &&
              this.state.selection.getSelectedCount() > 0
            }
            description="Throw away the unstaged changes in the selected files."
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
            description="Bring back the changes the last discard threw away."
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
    const start = pageStart(items, selection.activateListKey(key).getHeadItem());
    const rows = items.slice(start, start + PAGE_SIZE);
    const end = start + rows.length;
    const elsewhere =
      selection.getActiveListKey() === key
        ? selectedItems.size - rows.filter((item) => selectedItems.has(item)).length
        : 0;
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
              <strong>{`${selectedItems.size} selected, ${elsewhere} on other pages`}</strong>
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
        <div
          className={`git-panel-StagingView-group git-panel-MergeConflictPaths ${this.getFocusClass("conflicts")}`}
        >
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
    this.subs.dispose();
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
    return Array.from(this.state.selection.getSelectedItems(), (item) => item.filePath);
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
      return { selection: next.coalesce() };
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
      return { selection: next.coalesce() };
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

      return { selection: next.coalesce() };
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
      const itemPaths = this.getSelectedItemFilePaths();
      await this.props.attemptFileStageOperation(
        itemPaths,
        this.state.selection.getActiveListKey(),
      );
      await this.updateState((prevState) => ({ selection: prevState.selection.coalesce() }));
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
      selection: prevState.selection.selectPreviousItem(preserveTail).coalesce(),
    }));
    this.revealScrollbar();
    return update;
  }

  selectNext(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectNextItem(preserveTail).coalesce(),
    }));
    this.revealScrollbar();
    return update;
  }

  selectAll() {
    this.revealScrollbar();
    return this.updateState((prevState) => ({
      selection: prevState.selection.selectAllItems().coalesce(),
    }));
  }

  selectFirst(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectFirstItem(preserveTail).coalesce(),
    }));
    this.revealScrollbar();
    return update;
  }

  selectLast(preserveTail = false) {
    const update = this.updateState((prevState) => ({
      selection: prevState.selection.selectLastItem(preserveTail).coalesce(),
    }));
    this.revealScrollbar();
    return update;
  }

  revealScrollbar() {
    if (this.destroyed || !this.state.selection.getActiveSelection().getItems().length) return;
    this.listRefs
      .get(this.state.selection.getActiveListKey())
      ?.map((list) => lumine.scrollbars.reveal(list));
  }

  async diveIntoSelection() {
    try {
      const selectedItems = this.state.selection.getSelectedItems();
      if (selectedItems.size !== 1) {
        return;
      }

      const selectedItem = selectedItems.values().next().value;
      const stagingStatus = this.state.selection.getActiveListKey();

      if (stagingStatus === "conflicts") {
        this.showMergeConflictFileForPath(selectedItem.filePath, { activate: true });
      } else {
        await this.showFilePatchItem(
          selectedItem.filePath,
          this.state.selection.getActiveListKey(),
          { activate: true },
        );
      }
    } catch (e) {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    }
  }

  async syncWithWorkspace() {
    const item = this.props.workspace.getActivePaneItem();
    if (!item) {
      return;
    }

    const selection = this.state.selection;
    const workingDirectoryPath = this.props.workingDirectoryPath;
    const realItemPromise = item.whenHydrated && item.whenHydrated();
    const realItem = await realItemPromise;
    if (
      !realItem ||
      this.destroyed ||
      this.state.selection !== selection ||
      this.props.workspace.getActivePaneItem() !== item ||
      this.props.workingDirectoryPath !== workingDirectoryPath
    ) {
      return;
    }

    const isFilePatchItem = realItem.isFilePatchItem && realItem.isFilePatchItem();
    const isMatch =
      realItem.getWorkingDirectory &&
      realItem.getWorkingDirectory() === this.props.workingDirectoryPath;

    if (isFilePatchItem && isMatch) {
      const filePath = realItem.getFilePath();
      const stagingStatus = realItem.getStagingStatus();
      // Opening a pending diff may activate it after the user has extended the selection.
      if (
        selection.getActiveListKey() === stagingStatus &&
        Array.from(selection.getSelectedItems()).some((selected) => selected.filePath === filePath)
      ) {
        return;
      }
      this.quietlySelectItem(filePath, stagingStatus);
    }
  }

  async showDiffView() {
    try {
      const selectedItems = this.state.selection.getSelectedItems();
      if (selectedItems.size !== 1) {
        return;
      }

      const selectedItem = selectedItems.values().next().value;
      const stagingStatus = this.state.selection.getActiveListKey();

      if (stagingStatus === "conflicts") {
        this.showMergeConflictFileForPath(selectedItem.filePath);
      } else {
        await this.showFilePatchItem(
          selectedItem.filePath,
          this.state.selection.getActiveListKey(),
        );
      }
    } catch (e) {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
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
            selection.getActiveListKey() === "unstaged" &&
            selectedItemCount > 0,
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

  // Directly modify the selection to include only the item identified by the file path and stagingStatus tuple.
  // Re-render the component, but don't notify didSelectSingleItem() or other callback functions. This is useful to
  // avoid circular callback loops for actions originating in FilePatchView or TextEditors with merge conflicts.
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

  getSelectedItems() {
    const stagingStatus = this.state.selection.getActiveListKey();
    return Array.from(this.state.selection.getSelectedItems(), (item) => {
      return {
        filePath: item.filePath,
        stagingStatus,
      };
    });
  }

  didChangeSelectedItems(openNew) {
    const selectedItems = Array.from(this.state.selection.getSelectedItems());
    if (selectedItems.length === 1) {
      this.didSelectSingleItem(selectedItems[0], openNew);
    }
  }

  async didSelectSingleItem(selectedItem, openNew = false) {
    if (!this.hasFocus()) {
      return;
    }

    if (this.state.selection.getActiveListKey() === "conflicts") {
      if (openNew) {
        await this.showMergeConflictFileForPath(selectedItem.filePath, { activate: true });
      }
    } else {
      if (openNew) {
        // User explicitly asked to view diff, such as via click
        await this.showFilePatchItem(
          selectedItem.filePath,
          this.state.selection.getActiveListKey(),
          { activate: false },
        );
      } else {
        const panesWithStaleItemsToUpdate = this.getPanesWithStalePendingFilePatchItem();
        if (panesWithStaleItemsToUpdate.length > 0) {
          // Update stale items to reflect new selection
          await Promise.all(
            panesWithStaleItemsToUpdate.map(async (pane) => {
              await this.showFilePatchItem(
                selectedItem.filePath,
                this.state.selection.getActiveListKey(),
                {
                  activate: false,
                  pane,
                },
              );
            }),
          );
        } else {
          // Selection was changed via keyboard navigation, update pending item in active pane
          const activePane = this.props.workspace.getCenter().getActivePane();
          const activePendingItem = activePane.getPendingItem();
          if (activePendingItem?.isPatchItem?.()) {
            await this.showFilePatchItem(
              selectedItem.filePath,
              this.state.selection.getActiveListKey(),
              {
                activate: false,
                pane: activePane,
              },
            );
          }
        }
      }
    }
  }

  getPanesWithStalePendingFilePatchItem() {
    // "stale" meaning there is no longer a changed file associated with item
    // due to changes being fully staged/unstaged/stashed/deleted/etc
    return this.props.workspace.getPanes().filter((pane) => {
      const pendingItem = pane.getPendingItem();
      if (!pendingItem || !pendingItem.getHydratedView) {
        return false;
      }
      const realItem = pendingItem.getHydratedView();
      if (!realItem?.isFilePatchItem?.()) {
        return false;
      }
      // We only want to update pending diff views for currently active repo
      const isInActiveRepo = realItem.getWorkingDirectory() === this.props.workingDirectoryPath;
      const isStale = !this.changedFileExists(realItem.getFilePath(), realItem.getStagingStatus());
      return isInActiveRepo && isStale;
    });
  }

  changedFileExists(filePath, stagingStatus) {
    return this.state.selection.findItem((item, key) => {
      return key === stagingStatus && item.filePath === filePath;
    });
  }

  async showFilePatchItem(filePath, stagingStatus, { activate, pane } = { activate: false }) {
    const uri = PatchDocument.file(
      this.props.workingDirectoryPath,
      filePath,
      stagingStatus,
    ).getURI();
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
    if (!changedFileItem) return;
    if (activate) {
      const itemRoot = changedFileItem.getElement();
      const focusRoot = itemRoot.querySelector("[tabIndex]");
      if (focusRoot) {
        focusRoot.focus();
      }
    }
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
    const replay = new owner.MouseEvent(event.type, event);
    return this.updateState(
      (prevState) => ({ selection: prevState.selection.selectItem(item, event.shiftKey) }),
      () => {
        this.contextMenuFrame.schedule(owner, () => {
          if (target.ownerDocument.defaultView !== owner || !target.isConnected) return;
          if (this.state.selection.getSelectedItems().has(item))
            target.parentNode.dispatchEvent(replay);
        });
      },
    );
  }

  async mousedownOnItem(event, item) {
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
    if (event.ctrlKey && darwin) {
      return;
    } // simply open context menu
    if (event.button === 0) {
      this.mouseSelectionInProgress = true;
      const primaryModifier = event.metaKey || (event.ctrlKey && !darwin);
      await this.updateState((previous) => {
        const selection = previous.selection;
        return {
          selection:
            event.shiftKey && primaryModifier
              ? selection.addRangeToItem(item)
              : event.shiftKey
                ? selection.selectRangeToItem(item)
                : primaryModifier
                  ? selection.addOrSubtractSelection(item)
                  : selection.selectItem(item),
        };
      });
    }
  }

  async mousemoveOnItem(event, item) {
    if (this.mouseSelectionInProgress) {
      await this.updateState((prevState) => ({
        selection: prevState.selection.selectItem(item, true),
      }));
    }
  }

  async mouseup() {
    const hadSelectionInProgress = this.mouseSelectionInProgress;
    this.mouseSelectionInProgress = false;

    await this.updateState((prevState) => ({
      selection: prevState.selection.coalesce(),
    }));
    if (!this.destroyed && hadSelectionInProgress) {
      this.didChangeSelectedItems(true);
    }
  }

  undoLastDiscard({ eventSource } = {}) {
    if (!this.props.hasUndoHistory) {
      return;
    }

    this.props.undoLastDiscard();
  }

  getFocusClass(listKey) {
    return this.state.selection.getActiveListKey() === listKey ? "is-focused" : "";
  }

  registerItemElement(item, element) {
    this.listElementsByItem.set(item, element);
  }

  getFocus(element) {
    if (!this.refRoot.map((root) => root.contains(element)).getOr(false)) {
      return null;
    }

    return FOCUS_BY_LIST_KEY.get(this.state.selection.getActiveListKey()) || null;
  }

  setFocus(focus) {
    if (focus === this.constructor.focus.STAGING) {
      focus = this.getActiveFocus() || this.getFirstFocus();
    }

    const listKey = LIST_KEY_BY_FOCUS.get(focus);
    if (!listKey || !this.hasItemsForListKey(listKey)) {
      return false;
    }

    this.activateList(listKey, () => this.refRoot.map((root) => root.focus()));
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

      return { selection: selection.coalesce() };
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
