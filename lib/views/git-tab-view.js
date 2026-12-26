/** @babel */
/** @jsx h */
import { View, h, Fragment } from "../etch/view.js";
import cx from "classnames";
import { AnimationFrame, CompositeDisposable, Disposable } from "lumine";

import StagingView from "./staging-view.js";
import LoadingView from "./loading-view.js";
import GitIdentityView from "./git-identity-view.js";
import GitTabHeaderController from "../controllers/git-tab-header-controller.js";
import CommitController from "../controllers/commit-controller.js";
import RecentCommitsController from "../controllers/recent-commits-controller.js";
import RefHolder from "../models/ref-holder.js";
import { isValidWorkdir, autobind } from "../helpers.js";
import { MAX_STATUS_ENTRY_COUNT } from "../git-errors.js";

const FOCUS_NO_REPOSITORY = Symbol("no-repository");
const FOCUS_TRUST_REPOSITORY = Symbol("trust-repository");

export default class GitTabView extends View {
  static focus = {
    ...GitTabHeaderController.focus,
    ...StagingView.focus,
    ...CommitController.focus,
    ...RecentCommitsController.focus,
    NO_REPOSITORY: FOCUS_NO_REPOSITORY,
    TRUST_REPOSITORY: FOCUS_TRUST_REPOSITORY,
  };

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "initializeRepo",
      "cloneRepo",
      "blur",
      "advanceFocus",
      "retreatFocus",
      "focusProject",
      "focusUnstaged",
      "focusStaged",
      "focusCommit",
      "focusRecentCommits",
      "selectNextNoRepoAction",
      "selectPreviousNoRepoAction",
      "selectFirstNoRepoAction",
      "selectLastNoRepoAction",
      "activateSelectedNoRepoAction",
      "clearNoRepoSelectionOnFocusLost",
      "quietlySelectItem",
    );

    this.state = { selectedNoRepoAction: null, confirmingRepositoryTrust: false };
    this.pendingLoadingFocus = null;
    this.startup = props.gitTabStartup ?? { ready: false };

    this.focusFrame = new AnimationFrame();
    this.subscriptions = new CompositeDisposable(this.focusFrame);

    this.refHeaderController = new RefHolder();
    this.refCommitController = new RefHolder();
    this.refRecentCommitsController = new RefHolder();
    this.refInitializeButton = new RefHolder();
    this.refCloneButton = new RefHolder();
    this.refTrustButton = new RefHolder();

    this.initialize();
  }

  didMount() {
    if (!this.isLoading()) this.startup.ready = true;
    this.props.refRoot.map((root) => {
      root.addEventListener("focusout", this.clearNoRepoSelectionOnFocusLost);
      return this.subscriptions.add(
        new Disposable(() => {
          root.removeEventListener("focusout", this.clearNoRepoSelectionOnFocusLost);
        }),
        this.props.commands.add(root, {
          "tool-panel:unfocus": this.blur,
          "core:focus-next": this.advanceFocus,
          "core:focus-previous": this.retreatFocus,
          "core:move-up": this.selectPreviousNoRepoAction,
          "core:move-down": this.selectNextNoRepoAction,
          "core:move-to-top": this.selectFirstNoRepoAction,
          "core:move-to-bottom": this.selectLastNoRepoAction,
          "core:confirm": {
            isAvailable: () => this.isNoRepoView() && this.noRepoControls().length > 0,
            didDispatch: this.activateSelectedNoRepoAction,
          },
          "git-panel:focus-project": {
            description: "Move focus to the project section of the panel.",
            didDispatch: this.focusProject,
          },
          "git-panel:focus-unstaged": {
            description: "Move focus to the list of unstaged changes.",
            didDispatch: this.focusUnstaged,
          },
          "git-panel:focus-staged": {
            description: "Move focus to the list of staged changes.",
            didDispatch: this.focusStaged,
          },
          "git-panel:focus-commit": {
            description: "Move focus to the commit message box.",
            didDispatch: this.focusCommit,
          },
          "git-panel:focus-recent-commits": {
            description: "Move focus to the list of recent commits.",
            didDispatch: this.focusRecentCommits,
          },
        }),
      );
    });
  }

  render() {
    let renderMethod = "renderNormal";
    let isEmpty = false;
    const isLoading = this.isLoading();
    let isNoRepository = false;
    if (isLoading) {
      renderMethod = "renderLoading";
    } else if (this.props.repository.getTrustCandidate?.()) {
      renderMethod = "renderUntrustedRepository";
      isEmpty = true;
    } else if (this.props.tooLarge || this.props.repository.isTooLarge()) {
      renderMethod = "renderTooLarge";
      isEmpty = true;
    } else if (this.props.editingIdentity) {
      renderMethod = "renderIdentityView";
    } else if (
      this.props.repository.hasDirectory() &&
      this.props.repository.getWorkingDirectoryPath() &&
      !isValidWorkdir(this.props.repository.getWorkingDirectoryPath())
    ) {
      renderMethod = "renderUnsupportedDir";
      isEmpty = true;
    } else if (this.props.repository.showGitTabInit()) {
      renderMethod = "renderNoRepo";
      isEmpty = true;
      isNoRepository = true;
    }

    return (
      <div
        className={cx("git-panel-Git", {
          "is-empty": isEmpty,
          "is-loading": !isEmpty && isLoading,
          "is-no-repository": isNoRepository,
          "is-switching-repository": this.props.isSwitchingRepository,
        })}
        attributes={{ "aria-busy": String(Boolean(isLoading || this.props.isSwitchingRepository)) }}
        inert={Boolean(this.props.isSwitchingRepository)}
        tabIndex="-1"
        ref={this.props.refRoot.setter}
      >
        {!isLoading && this.renderHeader()}
        {this[renderMethod]()}
        {this.props.isSwitchingRepository && (
          <LoadingView
            className="git-panel-Git-switch-progress"
            icon="git-panel-logo"
            message="Loading repository…"
          />
        )}
      </div>
    );
  }

  renderLoading() {
    if (this.startup.ready) return null;
    return (
      <LoadingView
        className="git-panel-Git-loading"
        icon="git-panel-logo"
        message="Loading repository…"
      />
    );
  }

  didUpdate() {
    if (this.isLoading()) return;
    this.startup.ready = true;
    if (this.pendingLoadingFocus === null) return;

    const focus = this.pendingLoadingFocus;
    this.pendingLoadingFocus = null;
    if (this.hasFocus()) {
      this.setFocus(focus);
    }
  }

  isLoading() {
    return (
      !this.props.isSwitchingRepository &&
      Boolean(this.props.isLoading || this.props.repository.showGitTabLoading())
    );
  }

  renderHeader() {
    const { repository } = this.props;
    return (
      <GitTabHeaderController
        ref={this.refHeaderController.setter}
        getCommitter={() => (repository.isDestroyed() ? null : repository.getCommitter())}
        // The switcher, its option list, and the pin come from lumine.repositories;
        // only the active workdir (for the selected option) flows from the panel.
        currentWorkDir={this.props.workingDirectoryPath}
        // Event Handlers
        onDidClickAvatar={repository.getTrustCandidate?.() ? null : this.props.toggleIdentityEditor}
        onDidUpdateRepo={(callback) =>
          repository.isDestroyed() ? new Disposable(() => {}) : repository.onDidUpdate(callback)
        }
      />
    );
  }

  renderNormal() {
    // The previous snapshot remains visible during a switch. Inert covers
    // its DOM, but workspace commands are registered outside that subtree.
    const commands = this.props.isSwitchingRepository ? null : this.props.commands;
    return (
      <Fragment>
        <StagingView
          ref={this.props.refStagingView.setter}
          commands={commands}
          notificationManager={this.props.notificationManager}
          workspace={this.props.workspace}
          stagedChanges={this.props.stagedChanges}
          unstagedChanges={this.props.unstagedChanges}
          mergeConflicts={this.props.mergeConflicts}
          workingDirectoryPath={this.props.workingDirectoryPath}
          resolutionProgress={this.props.resolutionProgress}
          openFiles={this.props.openFiles}
          discardWorkDirChangesForPaths={this.props.discardWorkDirChangesForPaths}
          attemptFileStageOperation={this.props.attemptFileStageOperation}
          attemptStageAllOperation={this.props.attemptStageAllOperation}
          undoLastDiscard={this.props.undoLastDiscard}
          abortMerge={this.props.abortMerge}
          resolveAsOurs={this.props.resolveAsOurs}
          resolveAsTheirs={this.props.resolveAsTheirs}
          lastCommit={this.props.lastCommit}
          isLoading={this.props.isLoading}
          hasUndoHistory={this.props.hasUndoHistory}
          isMerging={this.props.isMerging}
        />
        <CommitController
          ref={this.refCommitController.setter}
          tooltips={this.props.tooltips}
          config={this.props.config}
          stagedChangesExist={this.props.stagedChanges.length > 0}
          mergeConflictsExist={this.props.mergeConflicts.length > 0}
          prepareToCommit={this.props.prepareToCommit}
          commit={this.props.commit}
          abortMerge={this.props.abortMerge}
          currentBranch={this.props.currentBranch}
          workspace={this.props.workspace}
          commands={commands}
          notificationManager={this.props.notificationManager}
          grammars={this.props.grammars}
          mergeMessage={this.props.mergeMessage}
          isMerging={this.props.isMerging}
          isLoading={this.props.isLoading}
          lastCommit={this.props.lastCommit}
          repository={this.props.repository}
          userStore={this.props.userStore}
          selectedCoAuthors={this.props.selectedCoAuthors}
          updateSelectedCoAuthors={this.props.updateSelectedCoAuthors}
        />
        <RecentCommitsController
          ref={this.refRecentCommitsController.setter}
          commands={commands}
          commits={this.props.recentCommits}
          hasMoreCommits={this.props.hasMoreRecentCommits}
          loadMoreCommits={this.props.loadMoreRecentCommits}
          isLoading={this.props.isLoading}
          undoLastCommit={this.props.undoLastCommit}
          checkout={this.props.checkout}
          workspace={this.props.workspace}
          repository={this.props.repository}
        />
      </Fragment>
    );
  }

  renderTooLarge() {
    return (
      <div className="git-panel-Git too-many-changes">
        <div className="git-panel-Git-LargeIcon icon icon-diff" />
        <h1>Too many changes</h1>
        <div className="initialize-repo-description">
          The repository at <strong>{this.props.workingDirectoryPath}</strong> exceeds the Git panel
          limit of {MAX_STATUS_ENTRY_COUNT.toLocaleString()} changed paths. The list will return
          when the number of changes falls within this limit.
        </div>
      </div>
    );
  }

  renderUnsupportedDir() {
    return (
      <div className="git-panel-Git unsupported-directory">
        <div className="git-panel-Git-LargeIcon icon icon-alert" />
        <h1>Unsupported directory</h1>
        <div className="initialize-repo-description">
          {lumine.branding.name} does not support managing Git repositories in your home or root
          directories.
        </div>
      </div>
    );
  }

  renderUntrustedRepository() {
    const repository = this.props.repository;
    const { displayPath, trustToken } = repository.getTrustCandidate();
    const confirming = this.state.confirmingRepositoryTrust;
    return (
      <div className="git-panel-Git untrusted-repository">
        <div className="git-panel-Git-LargeIcon icon icon-alert" />
        <h1>Untrusted Git repository</h1>
        <div>Git blocked access because the repository has a different owner.</div>
        <strong className="git-panel-UntrustedRepository-path" attributes={{ dir: "ltr" }}>
          {displayPath}
        </strong>
        {trustToken ? (
          <button
            className="btn"
            type="button"
            ref={this.refTrustButton.setter}
            disabled={confirming}
            onClick={() => this.confirmRepositoryTrust(repository)}
          >
            Trust Repository…
          </button>
        ) : (
          <div>This path cannot be trusted from Lumine.</div>
        )}
      </div>
    );
  }

  async confirmRepositoryTrust(repository) {
    if (this.state.confirmingRepositoryTrust) return;
    this.updateState({ confirmingRepositoryTrust: true });
    try {
      await repository.requestTrust();
    } finally {
      if (!this.destroyed) {
        await this.updateState({ confirmingRepositoryTrust: false });
        if (this.props.repository === repository) this.setFocus(GitTabView.focus.TRUST_REPOSITORY);
      }
    }
  }

  renderNoRepo() {
    return (
      <div className="git-panel-Git no-repository">
        <div className="git-panel-Git-LargeIcon icon icon-repo" />
        <h1>Create Repository</h1>
        <div className="initialize-repo-description">
          {this.props.repository.hasDirectory() ? (
            <span>
              Initialize <strong>{this.props.workingDirectoryPath}</strong> with a Git repository
            </span>
          ) : (
            <span>Initialize a new project directory with a Git repository</span>
          )}
        </div>
        <button
          ref={this.refInitializeButton.setter}
          onClick={this.initializeRepo}
          onFocus={() => this.updateState({ selectedNoRepoAction: 0 })}
          disabled={!this.props.repositorySetup || this.props.repository.showGitTabInitInProgress()}
          className={cx("btn", "btn-primary", {
            selected: this.state.selectedNoRepoAction === 0,
          })}
        >
          {this.props.repository.showGitTabInitInProgress()
            ? "Creating repository..."
            : "Create repository"}
        </button>
        <button
          ref={this.refCloneButton.setter}
          onClick={this.cloneRepo}
          onFocus={() => this.updateState({ selectedNoRepoAction: 1 })}
          disabled={!this.props.repositorySetup || this.props.repository.showGitTabInitInProgress()}
          className={cx("btn", {
            selected: this.state.selectedNoRepoAction === 1,
          })}
        >
          Clone repository
        </button>
      </div>
    );
  }

  renderIdentityView() {
    return (
      <GitIdentityView
        username={this.props.username}
        email={this.props.email}
        repository={this.props.repository}
        canWriteLocal={this.props.repository.isPresent()}
        setLocal={this.props.setLocalIdentity}
        setGlobal={this.props.setGlobalIdentity}
        close={this.props.closeIdentityEditor}
      />
    );
  }

  willDestroy() {
    this.subscriptions.dispose();
  }

  initializeRepo(event) {
    event.preventDefault();

    const workdir = this.props.repository.isAbsent()
      ? null
      : this.props.repository.getWorkingDirectoryPath();
    return this.props.repositorySetup?.openInitializeDialog({ event, directoryPath: workdir });
  }

  cloneRepo(event) {
    event.preventDefault();
    return this.props.repositorySetup?.openCloneDialog({ event });
  }

  noRepoControls() {
    return [this.refInitializeButton, this.refCloneButton]
      .map((ref) => ref.getOr(null))
      .filter((button) => button && !button.disabled);
  }

  isNoRepoView() {
    return (
      !this.props.isSwitchingRepository &&
      !this.isLoading() &&
      this.props.repository.showGitTabInit()
    );
  }

  selectNoRepoAction(index, event) {
    if (!this.isNoRepoView()) {
      return false;
    }

    const controls = this.noRepoControls();
    if (controls.length === 0) {
      return false;
    }

    event?.stopPropagation();
    const selectedIndex = (index + controls.length) % controls.length;
    this.updateState({ selectedNoRepoAction: selectedIndex }, () => {
      const control = controls[selectedIndex];
      control.focus();
      if (control.scrollIntoViewIfNeeded) {
        control.scrollIntoViewIfNeeded(false);
      } else {
        control.scrollIntoView({ block: "nearest" });
      }
    });
    return true;
  }

  moveNoRepoSelection(delta, event) {
    const controls = this.noRepoControls();
    if (controls.length === 0) {
      return;
    }

    let currentIndex = this.state.selectedNoRepoAction;
    if (currentIndex == null) {
      currentIndex = delta < 0 ? 0 : -1;
    }
    this.selectNoRepoAction(currentIndex + delta, event);
  }

  selectNextNoRepoAction(event) {
    this.moveNoRepoSelection(1, event);
  }

  selectPreviousNoRepoAction(event) {
    this.moveNoRepoSelection(-1, event);
  }

  selectFirstNoRepoAction(event) {
    this.selectNoRepoAction(0, event);
  }

  selectLastNoRepoAction(event) {
    this.selectNoRepoAction(this.noRepoControls().length - 1, event);
  }

  activateSelectedNoRepoAction(event) {
    if (!this.isNoRepoView()) {
      return;
    }

    const controls = this.noRepoControls();
    if (controls.length === 0) {
      return;
    }

    event?.stopPropagation();
    const index = this.state.selectedNoRepoAction ?? 0;
    const control = controls[index] ?? controls[0];
    control.click();
  }

  focusNoRepoView() {
    if (!this.isNoRepoView()) {
      return false;
    }

    return this.props.refRoot
      .map((root) => {
        root.focus();
        return true;
      })
      .getOr(false);
  }

  clearNoRepoSelectionOnFocusLost() {
    if (this.state.selectedNoRepoAction == null) return;
    const root = this.props.refRoot.getOr(null);
    if (!root) return;
    const owner = root.ownerDocument;
    this.focusFrame.schedule(owner.defaultView, () => {
      if (root.ownerDocument !== owner || root.contains(owner.activeElement)) return;
      this.updateState({ selectedNoRepoAction: null });
    });
  }

  getFocus(element) {
    if (element && this.refTrustButton.getOr(null) === element)
      return GitTabView.focus.TRUST_REPOSITORY;
    for (const ref of [
      this.refHeaderController,
      this.props.refStagingView,
      this.refCommitController,
      this.refRecentCommitsController,
    ]) {
      const focus = ref.map((sub) => sub.getFocus(element)).getOr(null);
      if (focus !== null) {
        return focus;
      }
    }
    if (this.isNoRepoView()) {
      const root = this.props.refRoot.getOr(null);
      if (root?.contains(element)) {
        return GitTabView.focus.NO_REPOSITORY;
      }
    }
    return null;
  }

  setFocus(focus) {
    if (this.isLoading()) {
      this.pendingLoadingFocus = focus;
      return this.props.refRoot
        .map((root) => {
          root.focus();
          return true;
        })
        .getOr(false);
    }

    if (focus === GitTabView.focus.NO_REPOSITORY) {
      return this.focusNoRepoView();
    }

    if (
      focus === GitTabView.focus.TRUST_REPOSITORY ||
      (focus === GitTabView.focus.STAGING && this.props.repository.getTrustCandidate?.())
    ) {
      return this.refTrustButton
        .map((button) => {
          if (button.disabled) return false;
          button.focus();
          return true;
        })
        .getOr(false);
    }

    for (const ref of [
      this.refHeaderController,
      this.props.refStagingView,
      this.refCommitController,
      this.refRecentCommitsController,
    ]) {
      if (ref.map((sub) => sub.setFocus(focus)).getOr(false)) {
        return true;
      }
    }

    if (focus === GitTabView.focus.STAGING) {
      if (this.isNoRepoView()) {
        return this.setFocus(GitTabView.focus.NO_REPOSITORY);
      }
      return this.setFocus(this.getFirstStagingFocus() || GitTabView.focus.EDITOR);
    }

    return false;
  }

  blur() {
    this.props.workspace.getCenter().activate();
  }

  async advanceFocus(evt) {
    const currentFocus = this.getFocus(this.element.ownerDocument.activeElement);

    if (this.props.repository.getTrustCandidate?.()) {
      evt.stopPropagation();
      this.setFocus(
        currentFocus === GitTabView.focus.TRUST_REPOSITORY
          ? GitTabView.focus.PROJECT
          : GitTabView.focus.TRUST_REPOSITORY,
      );
      return;
    }

    if (this.isNoRepoView()) {
      evt.stopPropagation();
      if (currentFocus === GitTabView.focus.PROJECT || this.state.selectedNoRepoAction == null) {
        this.selectNoRepoAction(this.state.selectedNoRepoAction ?? 0);
      } else {
        this.setFocus(GitTabView.focus.PROJECT);
      }
      return;
    }

    let next;
    if (currentFocus === GitTabView.focus.PROJECT) {
      next = this.getFirstStagingFocus() || GitTabView.focus.EDITOR;
    } else if (this.isStagingFocus(currentFocus)) {
      next = await this.props.refStagingView
        .map((view) => view.advanceFocusFrom(currentFocus))
        .getOr(null);
    } else if (this.isCommitFocus(currentFocus)) {
      next = await this.refCommitController
        .map((view) => view.advanceFocusFrom(currentFocus))
        .getOr(null);
      next = next || GitTabView.focus.RECENT_COMMIT;
    } else if (currentFocus === GitTabView.focus.RECENT_COMMIT) {
      next = GitTabView.focus.PROJECT;
    } else {
      next = GitTabView.focus.PROJECT;
    }

    if (next !== null) {
      evt.stopPropagation();
      if (next !== currentFocus) {
        this.setFocus(next);
      }
    }
  }

  async retreatFocus(evt) {
    const currentFocus = this.getFocus(this.element.ownerDocument.activeElement);

    if (this.props.repository.getTrustCandidate?.()) return this.advanceFocus(evt);

    if (this.isNoRepoView()) {
      evt.stopPropagation();
      if (currentFocus === GitTabView.focus.PROJECT || this.state.selectedNoRepoAction == null) {
        this.selectNoRepoAction(this.state.selectedNoRepoAction ?? 0);
      } else {
        this.setFocus(GitTabView.focus.PROJECT);
      }
      return;
    }

    let previous;
    if (currentFocus === GitTabView.focus.PROJECT) {
      previous = GitTabView.focus.RECENT_COMMIT;
    } else if (this.isStagingFocus(currentFocus)) {
      previous = await this.props.refStagingView
        .map((view) => view.retreatFocusFrom(currentFocus))
        .getOr(null);
      previous = previous || GitTabView.focus.PROJECT;
    } else if (this.isCommitFocus(currentFocus)) {
      previous = await this.refCommitController
        .map((view) => view.retreatFocusFrom(currentFocus))
        .getOr(null);
      previous = previous || this.getLastStagingFocus() || GitTabView.focus.PROJECT;
    } else if (currentFocus === GitTabView.focus.RECENT_COMMIT) {
      previous = await this.refRecentCommitsController
        .map((view) => view.retreatFocusFrom(currentFocus))
        .getOr(null);
      previous = previous || GitTabView.focus.EDITOR;
    } else {
      previous = GitTabView.focus.RECENT_COMMIT;
    }

    if (previous !== null) {
      evt.stopPropagation();
      if (previous !== currentFocus) {
        this.setFocus(previous);
      }
    }
  }

  focusProject(evt) {
    if (this.abortFromTextEditor(evt)) {
      return;
    }
    evt.stopPropagation();
    this.setFocus(GitTabView.focus.PROJECT);
  }

  focusUnstaged(evt) {
    if (this.abortFromTextEditor(evt)) {
      return;
    }
    evt.stopPropagation();
    this.setFocus(GitTabView.focus.UNSTAGED);
  }

  focusStaged(evt) {
    if (this.abortFromTextEditor(evt)) {
      return;
    }
    evt.stopPropagation();
    this.setFocus(GitTabView.focus.STAGED);
  }

  focusCommit(evt) {
    if (this.abortFromTextEditor(evt)) {
      return;
    }
    evt.stopPropagation();
    this.setFocus(GitTabView.focus.EDITOR);
  }

  focusRecentCommits(evt) {
    if (this.abortFromTextEditor(evt)) {
      return;
    }
    evt.stopPropagation();
    this.setFocus(GitTabView.focus.RECENT_COMMIT);
  }

  abortFromTextEditor(evt) {
    if (!evt.target || !evt.target.closest("lumine-text-editor")) {
      return false;
    }

    evt.abortKeyBinding();
    return true;
  }

  isStagingFocus(focus) {
    return this.props.refStagingView.map((view) => view.isStagingFocus(focus)).getOr(false);
  }

  getFirstStagingFocus() {
    return this.props.refStagingView.map((view) => view.getFirstFocus()).getOr(null);
  }

  getLastStagingFocus() {
    return this.props.refStagingView.map((view) => view.getLastFocus()).getOr(null);
  }

  isCommitFocus(focus) {
    return [
      GitTabView.focus.EDITOR,
      GitTabView.focus.COAUTHOR_INPUT,
      GitTabView.focus.ABORT_MERGE_BUTTON,
      GitTabView.focus.COMMIT_BUTTON,
    ].includes(focus);
  }

  async focusAndSelectStagingItem(filePath, stagingStatus) {
    await this.quietlySelectItem(filePath, stagingStatus);
    this.setFocus(GitTabView.focus.STAGING);
  }

  focusAndSelectRecentCommit() {
    this.setFocus(RecentCommitsController.focus.RECENT_COMMIT);
  }

  focusAndSelectCommitPreviewButton() {
    // The commit-preview toggle now lives in the staging view's staged header.
    this.props.refStagingView.map((view) => view.focusCommitPreviewButton());
  }

  quietlySelectItem(filePath, stagingStatus) {
    return this.props.refStagingView
      .map((view) => view.quietlySelectItem(filePath, stagingStatus))
      .getOr(false);
  }

  hasFocus() {
    return this.props.refRoot
      .map((root) => root.contains(root.ownerDocument.activeElement))
      .getOr(false);
  }
}
