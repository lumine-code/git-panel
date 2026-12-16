/** @babel */
/** @jsx h */
import { View, h, transaction } from "../etch/view.js";
import cx from "classnames";
import MultiFilePatchController from "../controllers/multi-file-patch-controller.js";
import RefHolder from "../models/ref-holder.js";
import DiffViewToggle from "./diff-view-toggle.js";
import CommitDetailHeaderView from "./commit-detail-header-view.js";
import { registerPatchHeader } from "../patch-drop.js";
import Commands, { Command } from "../lumine/commands.js";

// The document owns data; this frame owns the patch renderer for its whole lifetime.
export default class PatchView extends View {
  constructor(props, children, initialize = true) {
    super(props, children);
    this.refRoot = new RefHolder();
    this.refToolbar = new RefHolder();
    this.selectionActions = new RefHolder();
    this.refPatchController = new RefHolder();
    this.controllerSubscription = this.refPatchController.observe((controller) => {
      this.forwardedPatchController = controller;
      this.props.refPatchController?.setter(controller);
    });
    if (initialize) this.initialize();
  }

  render() {
    const commit = Boolean(
      this.props.commit &&
      (this.props.document?.kind === "commit" || this.props.surfaceKind === "commit"),
    );
    const foldable = this.props.surfaceKind !== "file" && !this.props.compact;
    const toolbar = (
      <DiffViewToggle
        ref={this.refToolbar.setter}
        selectionActions={this.selectionActions}
        diffView={this.getDiffView()}
        onDiffViewChange={this.didChangeDiffView}
        foldable={foldable}
        canExpand={foldable && this.canExpand()}
        canCollapse={foldable && this.canCollapse()}
        busy={this.state.folding}
        expandAll={this.expandAll}
        collapseAll={this.collapseAll}
        stop={this.stopFolding}
      />
    );
    const summary = this.props.summary;
    const selection = this.props.document?.kind === "selection";
    return (
      <div
        className={cx("git-panel-ChangesView", {
          "git-panel-CommitDetailView": commit,
          "git-panel-ChangesView--compact": this.props.compact,
          "git-panel-ChangesView--canSurface": Boolean(this.props.surface),
        })}
        ref={this.refRoot.setter}
      >
        <Commands registry={this.props.commands} target={this.refRoot}>
          {this.props.surface && (
            <Command
              command="git-panel:surface"
              description="Return to the list that opened this diff."
              callback={this.props.surface}
            />
          )}
          <Command
            command="git-panel:toggle-diff-view"
            description="Switch between Unified and Side by Side while keeping your place."
            callback={this.toggleDiffView}
          />
          <Command
            command="git-panel:copy-selected-diff"
            description="Copy the selected changes as a unified diff."
            isAvailable={this.canCopySelection}
            callback={this.copySelection}
          />
          {foldable && (
            <Command
              command="git-panel:expand-all"
              description="Expand all files in this diff, including deferred changes."
              isAvailable={this.canExpand}
              callback={this.expandAll}
            />
          )}
          {foldable && (
            <Command
              command="git-panel:collapse-all"
              description="Show only the file headers in this diff."
              isAvailable={this.canCollapse}
              callback={this.collapseAll}
            />
          )}
        </Commands>
        {commit ? (
          <CommitDetailHeaderView
            key="patch-header"
            document={this.props.document}
            commit={this.props.commit}
            currentRemote={this.props.currentRemote}
            isCommitPushed={this.props.isCommitPushed}
            toolbar={toolbar}
          />
        ) : (
          <div
            key="patch-header"
            ref={this.props.appendPatches ? this.bindDropHeader : undefined}
            className="git-panel-ChangesView-header native-key-bindings"
            tabIndex="-1"
          >
            <h3 className="git-panel-ChangesView-title">
              {selection && summary ? (
                <span>
                  {summary.files} {summary.files === 1 ? "file" : "files"}
                </span>
              ) : (
                this.props.title
              )}
              {selection && summary && (
                <span className="git-panel-ChangesView-counts">
                  <span>{summary.unstaged} Unstaged</span>
                  <span>{summary.staged} Staged</span>
                </span>
              )}
            </h3>
            {this.props.appendPatches && (
              <span className="git-panel-ChangesView-dropHint icon icon-plus">Add to Diff</span>
            )}
            {toolbar}
          </div>
        )}
        <MultiFilePatchController
          {...this.getPatchControllerProps()}
          onFoldsChanged={this.onFoldsChanged}
          selectionActions={this.selectionActions}
          key="patch-controller"
          ref={this.refPatchController.setter}
        />
      </div>
    );
  }

  canExpand = () =>
    !this.state.folding &&
    this.props.multiFilePatch
      .getFilePatches()
      .some((file) => file.isPresent() && file.getRenderStatus().isExpandable());

  canCollapse = () =>
    !this.state.folding &&
    this.props.multiFilePatch
      .getFilePatches()
      .some((file) => file.isPresent() && file.getRenderStatus().isVisible());

  expandAll = () => this.canExpand() && this.refPatchController.get().setAllExpanded(true);
  toggleDiffView = () =>
    this.didChangeDiffView(this.getDiffView() === "unified" ? "side-by-side" : "unified");
  canCopySelection = () => this.refPatchController.getOr(null)?.state.selectedRows.size > 0;
  copySelection = () => this.refPatchController.getOr(null)?.copyRows();
  collapseAll = () => this.canCollapse() && this.refPatchController.get().setAllExpanded(false);
  stopFolding = () => this.refPatchController.get().stopFolding();

  onFoldsChanged = (folding) => {
    if (this.destroyed) return;
    this.updateState({ folding });
    this.props.commands?.invalidateAvailability?.();
  };

  getPatchControllerProps() {
    return this.props;
  }

  bindDropHeader = (element) => {
    this.dropTarget?.dispose();
    this.dropTarget = element ? registerPatchHeader(element, this) : null;
  };

  update(props, children) {
    return transaction(() => super.update(props, children));
  }

  didChangeDiffView = async (diffView) => {
    await this.refPatchController
      .map((controller) => controller.setDiffView(diffView))
      .getOr(Promise.resolve());
    if (!this.destroyed) {
      const current = this.getDiffView();
      this.props.onDiffViewChange?.(current);
      // The patch has already switched. Only the toolbar needs to catch up.
      const toolbar = this.refToolbar.getOr(null);
      if (toolbar && toolbar.props.diffView !== current)
        await toolbar.update({ ...toolbar.props, diffView: current });
    }
  };

  getDiffView() {
    return this.refPatchController
      .map((controller) => controller.getDiffView())
      .getOr(this.props.initialDiffView === "side-by-side" ? "side-by-side" : "unified");
  }

  setDiffView(diffView) {
    return this.didChangeDiffView(diffView);
  }

  focus() {
    this.refPatchController.getOr(null)?.focus();
  }

  capturePresentationState() {
    return this.refPatchController.getOr(null)?.capturePresentationState();
  }

  didUpdate(previous) {
    if (previous.refPatchController !== this.props.refPatchController) {
      this.clearExternalController(previous.refPatchController);
      if (this.forwardedPatchController)
        this.props.refPatchController?.setter(this.forwardedPatchController);
    }
  }

  clearExternalController(holder) {
    if (holder && (!holder.getOr || holder.getOr(null) === this.forwardedPatchController))
      holder.setter(null);
  }

  willDestroy() {
    this.dropTarget?.dispose();
    this.controllerSubscription.dispose();
    this.clearExternalController(this.props.refPatchController);
    this.forwardedPatchController = null;
  }
}
