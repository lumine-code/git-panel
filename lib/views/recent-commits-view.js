/** @babel */
/** @jsx h */
import { ListViewport } from "lumine";
import { View, h, transaction } from "../etch/view.js";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime.js";
dayjs.extend(relativeTime);
import cx from "classnames";
import { emojify } from "../commit-emoji.js";

import Commands, { Command } from "../lumine/commands.js";
import RefHolder from "../models/ref-holder.js";

import { LAST_COMMIT_CONTROL, RECENT_COMMIT } from "./commit-focus.js";
import Timeago from "./timeago.js";
import Avatar from "./avatar.js";

// A history page is an immutable snapshot. The controller and view can
// navigate it while the viewport is still displaying the previous page.
const positionsByHistory = new WeakMap();
export function commitPositions(commits) {
  let positions = positionsByHistory.get(commits);
  if (!positions) {
    positions = new Map();
    for (let i = 0; i < commits.length; i++) positions.set(commits[i].getSha(), i);
    positionsByHistory.set(commits, positions);
  }
  return positions;
}

export class RecentCommitView extends View {
  constructor(props, children) {
    super(props, children);

    this.clickCommit = this.clickCommit.bind(this);

    this.initialize();
  }

  render() {
    const authorMoment = dayjs(this.props.commit.getAuthorDate() * 1000);
    const fullMessage = this.props.commit.getFullMessage();

    return (
      <li
        className={cx("git-panel-RecentCommit", {
          "most-recent": this.props.isMostRecent,
        })}
        dataset={{ commitSha: this.props.commit.getSha() }}
        onMouseDown={this.props.onMouseDown}
        onClick={this.clickCommit}
      >
        {this.renderAuthors()}
        <span className="git-panel-RecentCommit-message" title={emojify(fullMessage)}>
          {emojify(this.props.commit.getMessageSubject())}
        </span>
        {this.props.isMostRecent && (
          <button className="btn git-panel-RecentCommit-undoButton" onClick={this.undoLastCommit}>
            Undo
          </button>
        )}
        <Timeago
          className="git-panel-RecentCommit-time"
          type="time"
          displayStyle="short"
          time={authorMoment}
          title={authorMoment.format("MMM D, YYYY")}
        />
      </li>
    );
  }

  clickCommit(event) {
    if (event.button !== 0) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    this.props.openCommit();
  }

  renderAuthor(author) {
    const email = author.getEmail();
    const avatarUrl = author.getAvatarUrl();

    return (
      <span className="git-panel-RecentCommit-avatar" key={email}>
        <Avatar src={avatarUrl} title={email} alt={`${email}'s avatar`} />
      </span>
    );
  }

  renderAuthors() {
    const coAuthors = this.props.commit.getCoAuthors();
    const seen = new Set();
    const authors = [this.props.commit.getAuthor(), ...coAuthors].filter((a) => {
      const email = a.getEmail();
      if (seen.has(email)) return false;
      seen.add(email);
      return true;
    });

    return <span className="git-panel-RecentCommit-authors">{authors.map(this.renderAuthor)}</span>;
  }

  undoLastCommit = (event) => {
    event.stopPropagation();
    this.props.undoLastCommit();
  };
}

export default class RecentCommitsView extends View {
  static focus = {
    RECENT_COMMIT,
  };

  static firstFocus = RecentCommitsView.focus.RECENT_COMMIT;

  static lastFocus = RecentCommitsView.focus.RECENT_COMMIT;

  constructor(props, children) {
    super(props, children);
    this.refRoot = new RefHolder();
    this.refList = new RefHolder();
    this.loadMoreRequest = null;

    this.initialize();
  }

  navigate(callback, boundary) {
    this.revealRepository();
    const { commits, selectedCommitSha } = this.props;
    if (commits.length) {
      this.refRoot.map((root) => lumine.scrollbars.reveal(root));
      const target = commits.at(boundary);
      if (target.getSha() === selectedCommitSha) {
        this.navigation.interrupt();
        this.viewport?.reveal(this.viewport.indexOf(target));
      }
    }
    return callback();
  }

  didMount() {
    this.navigation = lumine.scrollbars.createPageScroller(this.element, {
      wheel: true,
      onScroll: () => this.viewport?.update(),
    });
    this.syncCommits();
  }

  didUpdate(prevProps) {
    if (prevProps.repository !== this.props.repository) {
      this.loadMoreRequest = null;
      this.navigation.interrupt();
      if (this.destroyed) return;
      this.viewport?.dispose();
      this.viewport = null;
      this.resetHistory();
    }
    this.syncCommits(prevProps);
    if (
      this.props.commits !== prevProps.commits ||
      this.props.selectedCommitSha !== prevProps.selectedCommitSha
    )
      this.props.commands?.invalidateAvailability?.({ target: this.element });
  }

  willDestroy() {
    this.cancelHistoryReset();
    this.navigation.dispose();
    this.viewport?.dispose();
  }

  cancelHistoryReset() {
    this.historyReset?.abort();
    this.historyReset = null;
  }

  resetHistory() {
    this.cancelHistoryReset();
    const port = this.element;
    if (port.checkVisibility()) {
      port.scrollTop = 0;
      return;
    }
    // The port survives repository changes, including an empty loading
    // state, but Chromium ignores scroll writes behind another dock tab.
    const owner = port.ownerDocument.defaultView;
    const reset = (this.historyReset = new owner.AbortController());
    const reveal = () => {
      if (this.historyReset === reset) this.revealRepository();
    };
    const observer = new owner.ResizeObserver(reveal);
    observer.observe(port);
    reset.signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    // User input can arrive between activation and the first resize.
    for (const type of ["pointerdown", "wheel", "keydown"])
      port.addEventListener(type, reveal, { capture: true, passive: true, signal: reset.signal });
  }

  revealRepository() {
    if (!this.historyReset || !this.element.checkVisibility()) return;
    this.cancelHistoryReset();
    this.element.scrollTop = 0;
    const { commits, selectedCommitSha } = this.props;
    this.viewport?.reveal(commitPositions(commits).get(selectedCommitSha));
  }

  syncCommits(previous) {
    const { commits, selectedCommitSha } = this.props;
    if (!commits.length) {
      this.navigation.interrupt();
      this.viewport?.dispose();
      this.viewport = null;
      return;
    }
    const created = !this.viewport;
    this.viewport ??= new ListViewport(this.element, this.refList.get(), {
      key: (commit) => commit.getSha(),
      estimate: 24,
      threshold: 30,
      margin: 4,
      spacer: () => this.element.ownerDocument.createElement("li"),
      mount: (commit, index) => this.mountCommit(commit, index),
    });
    const selectionChanged = created || previous?.selectedCommitSha !== selectedCommitSha;
    const positions = commitPositions(commits);
    const selected = positions.get(selectedCommitSha);
    if (created || commits !== previous?.commits) {
      this.viewport.setItems(commits);
    } else if (selectionChanged) {
      // Selection only changes the two row backgrounds. Keep the avatars,
      // timestamps and message content out of keyboard navigation.
      const previousIndex = positions.get(previous.selectedCommitSha);
      this.viewport.elementAt(previousIndex)?.classList.remove("is-selected");
      this.viewport.elementAt(selected)?.classList.add("is-selected");
    }
    // A row returning during manual scroll must never reveal itself.
    if (selected != null && selectionChanged) {
      this.navigation.interrupt();
      this.viewport.reveal(selected);
    }
  }

  mountCommit(commit, index) {
    const propsFor = (item, position) => ({
      commit: item,
      isMostRecent: position === 0,
      undoLastCommit: () => this.props.undoLastCommit(),
      openCommit: () => this.props.openCommit({ sha: item.getSha(), preserveFocus: true }),
      onMouseDown: (event) => this.mousedownOnCommit(event, item),
    });
    const view = new RecentCommitView(propsFor(commit, index));
    const syncSelection = (item) =>
      view.element.classList.toggle("is-selected", this.props.selectedCommitSha === item.getSha());
    syncSelection(commit);
    return {
      element: view.element,
      rebind: (item, position) => {
        if (view.props.commit !== item || view.props.isMostRecent !== (position === 0))
          transaction(() => view.update(propsFor(item, position)));
        syncSelection(item);
      },
      destroy: () => view.destroy(),
    };
  }

  setFocus(focus) {
    if (focus === this.constructor.focus.RECENT_COMMIT) {
      return this.refRoot
        .map((element) => {
          element.focus();
          return true;
        })
        .getOr(false);
    }

    return false;
  }

  getFocus(element) {
    return this.refRoot.map((e) => e.contains(element)).getOr(false)
      ? this.constructor.focus.RECENT_COMMIT
      : null;
  }

  render() {
    return (
      <div
        className="git-panel-RecentCommits"
        attributes={{ "data-scrollbar": "auto" }}
        tabIndex="-1"
        ref={this.refRoot.setter}
        onScroll={this.loadMoreCommitsAtScrollEnd}
      >
        {this.renderCommands()}
        {this.renderCommits()}
      </div>
    );
  }

  renderCommands() {
    // Targets are stable and each callback reads live props. Replacing the
    // registry (including disabling the panel) must still rebind the commands.
    if (this.commandNode && this.commandNode.props.registry === this.props.commands)
      return this.commandNode;
    this.commandNode = (
      <Commands registry={this.props.commands} target={this.refRoot}>
        <Command
          command="core:move-down"
          callback={() => this.navigate(this.props.selectNextCommit, -1)}
        />
        <Command
          command="core:move-up"
          callback={() => this.navigate(this.props.selectPreviousCommit, 0)}
        />
        <Command
          command="core:move-to-top"
          callback={() => this.navigate(this.props.selectFirstCommit, 0)}
        />
        <Command
          command="core:move-to-bottom"
          callback={() => this.navigate(this.props.selectLastCommit, -1)}
        />
        <Command
          command="core:confirm"
          isAvailable={this.hasSelectedCommit}
          callback={this.confirmSelectedCommit}
        />
        <Command
          command="git-panel:dive"
          isAvailable={this.hasSelectedCommit}
          description="Open the selected commit and show what it changed."
          callback={this.openSelectedCommit}
        />
        <Command
          command="git-panel:undo-last-commit"
          isAvailable={() => this.props.commits.length > 0}
          description="Undo the last commit, keeping its changes staged."
          callback={this.undoLastCommit}
        />
        <Command
          command="git-panel:copy-commit-sha"
          description="Copy the selected commit's full hash to the clipboard."
          isAvailable={(event) => Boolean(this.getCommitForEvent(event))}
          callback={this.copyCommitSha}
        />
        <Command
          command="git-panel:copy-commit-subject"
          description="Copy the selected commit's subject line."
          isAvailable={(event) => Boolean(this.getCommitForEvent(event))}
          callback={this.copyCommitSubject}
        />
        <Command
          command="git-panel:checkout-to-commit"
          description="Check out the selected commit, leaving the branch behind."
          isAvailable={(event) => Boolean(this.getCommitForEvent(event))}
          callback={this.checkoutToCommit}
        />
      </Commands>
    );
    return this.commandNode;
  }

  renderCommits() {
    if (this.props.commits.length === 0) {
      if (this.props.isLoading) {
        return <div className="git-panel-RecentCommits-message">Recent commits</div>;
      } else {
        return <div className="git-panel-RecentCommits-message">Make your first commit</div>;
      }
    }
    return <ul className="git-panel-RecentCommits-list" ref={this.refList.setter} />;
  }

  mousedownOnCommit(event, commit) {
    if (
      event.target?.closest?.(".git-panel-RecentCommit-undoButton") ||
      (event.button !== 1 && event.button !== 2)
    ) {
      return;
    }

    if (event.button === 1) event.preventDefault();
    event.stopPropagation();
    this.props.selectCommit(commit.getSha());
    this.setFocus(this.constructor.focus.RECENT_COMMIT);
  }

  loadMoreCommitsAtScrollEnd = async (event) => {
    // A scroll from the previous history can arrive before ResizeObserver.
    if (this.historyReset) {
      this.revealRepository();
      return;
    }
    if (this.destroyed || !this.props.hasMoreCommits || !this.props.loadMoreCommits) {
      return;
    }

    if (this.loadMoreRequest) {
      return;
    }

    const element = event.currentTarget;
    if (!element.clientHeight) return;
    const scrollBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (scrollBottom <= 8) {
      const request = {};
      this.loadMoreRequest = request;
      try {
        await this.props.loadMoreCommits();
      } finally {
        if (this.loadMoreRequest === request) this.loadMoreRequest = null;
      }
    }
  };

  hasSelectedCommit = () => commitPositions(this.props.commits).has(this.props.selectedCommitSha);

  openSelectedCommit = () => {
    if (!this.hasSelectedCommit()) return;
    this.refRoot.map((root) => lumine.scrollbars.reveal(root));
    return this.props.openCommit({ sha: this.props.selectedCommitSha, preserveFocus: false });
  };

  confirmSelectedCommit = (event) => {
    if (event.target?.closest?.(".git-panel-RecentCommit-undoButton")) {
      event.abortKeyBinding?.();
      return;
    }
    return this.openSelectedCommit();
  };

  getCommitForEvent(event) {
    const row = event.target?.closest?.("[data-commit-sha]");
    const sha = row?.dataset.commitSha ?? this.props.selectedCommitSha;
    const { commits } = this.props;
    return commits[commitPositions(commits).get(sha)];
  }

  copyCommitSha = (event) => {
    event.stopPropagation();
    const commit = this.getCommitForEvent(event);
    if (commit) this.props.clipboard.write(commit.getSha());
  };

  copyCommitSubject = (event) => {
    event.stopPropagation();
    const commit = this.getCommitForEvent(event);
    if (commit) this.props.clipboard.write(commit.getMessageSubject());
  };

  checkoutToCommit = (event) => {
    event.stopPropagation();
    const commit = this.getCommitForEvent(event);
    if (commit) this.props.checkout(commit.getSha());
  };

  undoLastCommit = (event) => {
    event.stopPropagation();
    this.props.undoLastCommit();
  };

  advanceFocusFrom(focus) {
    if (focus === this.constructor.focus.RECENT_COMMIT) {
      return Promise.resolve(this.constructor.focus.RECENT_COMMIT);
    }

    return Promise.resolve(null);
  }

  retreatFocusFrom(focus) {
    if (focus === this.constructor.focus.RECENT_COMMIT) {
      return Promise.resolve(LAST_COMMIT_CONTROL);
    }

    return Promise.resolve(null);
  }
}
