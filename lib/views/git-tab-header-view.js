/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";
import path from "path";

import Octicon from "../lumine/octicon.js";
import SelectBox from "./select-box.js";
import Avatar from "./avatar.js";

// Accumulate wheel deltas so a trackpad doesn't skip several repositories per
// event, then commit the (async) switch once the gesture fully settles. The
// commit is deferred until the wheel goes quiet so scrolling *through* a large
// repository never selects (and loads) it — only stopping on one does.
const WHEEL_STEP_THRESHOLD = 60;
const WHEEL_COMMIT_DELAY = 200;

export default class GitTabHeaderView extends View {
  constructor(props, children) {
    super(props, children);
    this.wheelAccumulator = 0;
    this.wheelSource = null;
    this.wheelPreviewWorkDir = null;
    this.wheelCommitTimeout = null;

    this.initialize();
  }

  didMount() {
    if (this.selectRef) {
      this.selectRef.element.addEventListener("wheel", this.handleWheel, { passive: false });
    }
  }

  didUpdate() {
    if (this.wheelSource !== null && !this.isWheelCurrent()) this.cancelWheelPreview();
  }

  willDestroy() {
    if (this.selectRef) {
      this.selectRef.element.removeEventListener("wheel", this.handleWheel);
    }
    this.cancelWheelPreview();
  }

  cancelWheelPreview() {
    clearTimeout(this.wheelCommitTimeout);
    this.wheelCommitTimeout = null;
    this.wheelSource = null;
    this.wheelPreviewWorkDir = null;
    this.wheelAccumulator = 0;
  }

  isWheelCurrent() {
    return (
      !this.destroyed &&
      !this.props.changingWorkDir &&
      this.wheelSource === this.getCurrentWorkDir() &&
      (this.wheelPreviewWorkDir == null ||
        this.props.workdirs.some((dir) => path.normalize(dir) === this.wheelPreviewWorkDir))
    );
  }

  render() {
    const items = this.renderWorkDirs();
    const lockIcon = this.props.contextLocked ? "lock" : "unlock";
    const lockToggleTitle = this.props.contextLocked
      ? "Change repository with the dropdown"
      : "Follow the active pane item";

    return (
      <header
        className="git-panel-Project"
        ref={(el) => {
          this.rootRef = el;
        }}
        tabIndex="-1"
      >
        {this.renderCommitter()}
        <SelectBox
          ref={(el) => {
            this.selectRef = el;
          }}
          className="git-panel-Project-path"
          ariaLabel="Repository"
          value={
            this.wheelPreviewWorkDir != null && this.isWheelCurrent()
              ? this.wheelPreviewWorkDir
              : this.getCurrentWorkDir()
          }
          disabled={this.props.changingWorkDir}
          onDidChange={this.handleWorkDirSelect}
          items={items}
        />
        <button
          type="button"
          className="git-panel-Project-lock"
          onClick={this.props.handleLockToggle}
          disabled={this.props.changingLock}
          title={lockToggleTitle}
          attributes={{ "aria-label": lockToggleTitle }}
        >
          <Octicon icon={lockIcon} />
        </button>
      </header>
    );
  }

  handleWheel = (event) => {
    if (event.defaultPrevented || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
    if (!this.selectRef || this.props.changingWorkDir || this.destroyed) return;
    const items = this.selectRef.items;
    if (!items.length) return;
    event.preventDefault();
    event.stopPropagation();

    const source = this.getCurrentWorkDir();
    if (source !== this.wheelSource) {
      this.cancelWheelPreview();
      this.wheelSource = source;
    }
    // Match the repository control in the status bar. A complete step wins
    // over a small remainder in the opposite direction.
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? WHEEL_STEP_THRESHOLD : 1;
    const delta = event.deltaY * unit;
    this.wheelAccumulator =
      Math.abs(delta) >= WHEEL_STEP_THRESHOLD ? delta : this.wheelAccumulator + delta;
    if (Math.abs(this.wheelAccumulator) >= WHEEL_STEP_THRESHOLD) {
      const direction = this.wheelAccumulator > 0 ? 1 : -1;
      this.wheelAccumulator = 0;

      const current = this.wheelPreviewWorkDir ?? this.selectRef.value;
      const currentIndex = items.findIndex((item) => item.value === current);
      const nextIndex = currentIndex + direction;
      if (nextIndex >= 0 && nextIndex < items.length) {
        // Preview the option immediately for responsiveness; the switch itself
        // is deferred until the gesture stops.
        const nextValue = items[nextIndex].value;
        this.wheelPreviewWorkDir = nextValue;
        this.selectRef.setValue(nextValue);
      }
    }

    // Even a small nudge extends the gesture. A pause expires any
    // unfinished step before a new gesture can consume it.
    this.scheduleWheelCommit();
  };

  scheduleWheelCommit() {
    if (this.wheelCommitTimeout) {
      clearTimeout(this.wheelCommitTimeout);
    }
    const timer = setTimeout(() => {
      // The pane can change repository before Etch has rendered its new
      // props. Never let a retired gesture take that newer selection back.
      if (this.wheelCommitTimeout !== timer) return;
      const target = this.wheelPreviewWorkDir;
      const commit = target != null && target !== this.wheelSource && this.isWheelCurrent();
      this.cancelWheelPreview();
      if (commit) this.props.handleWorkDirSelect(target);
    }, WHEEL_COMMIT_DELAY);
    this.wheelCommitTimeout = timer;
  }

  handleWorkDirSelect = ({ value }) => {
    this.cancelWheelPreview();
    this.props.handleWorkDirSelect(value);
  };

  getCurrentWorkDir() {
    return this.props.workdir ? path.normalize(this.props.workdir) : "";
  }

  renderWorkDirs() {
    const { workdirs } = this.props;
    if (
      this.workdirs?.length === workdirs.length &&
      workdirs.every((dir, i) => this.workdirs[i] === dir)
    )
      return this.items;
    this.workdirs = workdirs.slice();
    this.items = workdirs.map((workdir) => ({
      value: path.normalize(workdir),
      label: path.basename(workdir),
    }));
    return this.items;
  }

  renderCommitter() {
    const email = this.props.committer.getEmail();
    const avatarUrl = this.props.committer.getAvatarUrl();
    const name = this.props.committer.getFullName();

    return (
      <button
        type="button"
        className="git-panel-Project-avatarBtn"
        attributes={{ "aria-label": `Change commit identity (${name})` }}
        disabled={!this.props.handleAvatarClick}
        onClick={this.props.handleAvatarClick}
      >
        <Avatar
          className="git-panel-Project-avatar"
          src={avatarUrl}
          title={`${name} ${email}`}
          alt={`${name}'s avatar`}
        />
      </button>
    );
  }

  contains(element) {
    return this.rootRef && this.rootRef.contains(element);
  }

  focus() {
    if (this.selectRef?.element && !this.selectRef.element.disabled) {
      this.selectRef.focus();
    } else if (this.rootRef) {
      this.rootRef.focus();
    }
  }
}
