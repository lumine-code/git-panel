/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";
import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime.js";
dayjs.extend(relativeTime);
import cx from "classnames";
import { emojify } from "../commit-emoji.js";

import Commands, { Command } from "../lumine/commands.js";
import RefHolder from "../models/ref-holder.js";

import CommitView from "./commit-view.js";
import Timeago from "./timeago.js";
import Avatar from "./avatar.js";

export class RecentCommitView extends View {
  constructor(props, children) {
    super(props, children);

    this.refRoot = new RefHolder();
    this.clickCommit = this.clickCommit.bind(this);

    this.initialize();
  }

  didMount() {
    if (this.props.isSelected) {
      this.refRoot.map((root) => root.scrollIntoViewIfNeeded(false));
    }
  }

  didUpdate(prevProps) {
    if (this.props.isSelected && !prevProps.isSelected) {
      this.refRoot.map((root) => root.scrollIntoViewIfNeeded(false));
    }
  }

  render() {
    const authorMoment = dayjs(this.props.commit.getAuthorDate() * 1000);
    const fullMessage = this.props.commit.getFullMessage();

    return (
      <li
        ref={this.refRoot.setter}
        className={cx("git-panel-RecentCommit", {
          "most-recent": this.props.isMostRecent,
          "is-selected": this.props.isSelected,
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
    RECENT_COMMIT: Symbol("recent_commit"),
  };

  static firstFocus = RecentCommitsView.focus.RECENT_COMMIT;

  static lastFocus = RecentCommitsView.focus.RECENT_COMMIT;

  constructor(props, children) {
    super(props, children);
    this.refRoot = new RefHolder();
    this.loadMoreRequest = null;

    this.initialize();
  }

  navigate(callback) {
    if (this.props.commits.length) this.refRoot.map((root) => lumine.scrollbars.reveal(root));
    return callback();
  }

  didUpdate(prevProps) {
    if (prevProps.repository !== this.props.repository) {
      this.loadMoreRequest = null;
      this.refRoot.map((root) => {
        root.scrollTop = 0;
      });
    }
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
    this.commitsBySha = new Map(this.props.commits.map((commit) => [commit.getSha(), commit]));
    this.hasSelectedCommit = this.commitsBySha.has(this.props.selectedCommitSha);
    return (
      <div
        className="git-panel-RecentCommits"
        attributes={{ "data-scroll-wheel": "" }}
        tabIndex="-1"
        ref={this.refRoot.setter}
        onScroll={this.loadMoreCommitsAtScrollEnd}
      >
        <Commands registry={this.props.commands} target={this.refRoot}>
          <Command
            command="core:move-down"
            callback={() => this.navigate(this.props.selectNextCommit)}
          />
          <Command
            command="core:move-up"
            callback={() => this.navigate(this.props.selectPreviousCommit)}
          />
          <Command
            command="core:move-to-top"
            callback={() => this.navigate(this.props.selectFirstCommit)}
          />
          <Command
            command="core:move-to-bottom"
            callback={() => this.navigate(this.props.selectLastCommit)}
          />
          <Command
            command="core:confirm"
            isAvailable={() => this.hasSelectedCommit}
            callback={this.confirmSelectedCommit}
          />
          <Command
            command="git-panel:dive"
            isAvailable={() => this.hasSelectedCommit}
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
        {this.renderCommits()}
      </div>
    );
  }

  renderCommits() {
    if (this.props.commits.length === 0) {
      if (this.props.isLoading) {
        return <div className="git-panel-RecentCommits-message">Recent commits</div>;
      } else {
        return <div className="git-panel-RecentCommits-message">Make your first commit</div>;
      }
    } else {
      return (
        <ul className="git-panel-RecentCommits-list">
          {this.props.commits.map((commit, i) => {
            return (
              <RecentCommitView
                key={commit.getSha()}
                isMostRecent={i === 0}
                commit={commit}
                undoLastCommit={this.props.undoLastCommit}
                openCommit={() =>
                  this.props.openCommit({ sha: commit.getSha(), preserveFocus: true })
                }
                onMouseDown={(event) => this.mousedownOnCommit(event, commit)}
                isSelected={this.props.selectedCommitSha === commit.getSha()}
              />
            );
          })}
        </ul>
      );
    }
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
    if (this.destroyed || !this.props.hasMoreCommits || !this.props.loadMoreCommits) {
      return;
    }

    if (this.loadMoreRequest) {
      return;
    }

    const element = event.currentTarget;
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

  openSelectedCommit = () => {
    if (!this.props.commits.some((commit) => commit.getSha() === this.props.selectedCommitSha))
      return;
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
    return this.commitsBySha
      ? this.commitsBySha.get(sha)
      : this.props.commits.find((commit) => commit.getSha() === sha);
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
      return Promise.resolve(CommitView.lastFocus);
    }

    return Promise.resolve(null);
  }
}
