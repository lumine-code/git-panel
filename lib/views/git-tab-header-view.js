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
    if (this.wheelPreviewWorkDir && !this.hasPreview()) this.cancelWheelPreview();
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
    this.wheelPreviewWorkDir = null;
    this.wheelAccumulator = 0;
  }

  hasPreview() {
    return (
      this.wheelPreviewWorkDir != null &&
      this.items.some((item) => item.value === this.wheelPreviewWorkDir)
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
          value={this.hasPreview() ? this.wheelPreviewWorkDir : this.getCurrentWorkDir()}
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
    if (!this.selectRef || this.props.changingWorkDir) {
      return;
    }
    const items = this.selectRef?.items || [];
    if (items.length === 0) {
      return;
    }
    // The picker is the repository switcher, so take over its wheel entirely
    // rather than stepping the value per raw event.
    event.preventDefault();

    this.wheelAccumulator += event.deltaY;
    if (Math.abs(this.wheelAccumulator) >= WHEEL_STEP_THRESHOLD) {
      const direction = this.wheelAccumulator > 0 ? 1 : -1;
      this.wheelAccumulator = 0;

      const currentIndex =
        this.wheelPreviewWorkDir != null
          ? items.findIndex((item) => item.value === this.wheelPreviewWorkDir)
          : items.findIndex((item) => item.value === this.selectRef.value);
      const nextIndex = currentIndex + direction;
      if (nextIndex >= 0 && nextIndex < items.length) {
        // Preview the option immediately for responsiveness; the switch itself
        // is deferred until the gesture stops.
        const nextValue = items[nextIndex].value;
        this.wheelPreviewWorkDir = nextValue;
        this.selectRef.setValue(nextValue);
      }
    }

    // Re-arm the commit on every wheel event (not only when the preview steps),
    // so continuous scrolling — even sub-threshold nudges — keeps deferring the
    // switch until the wheel is truly idle.
    if (this.wheelPreviewWorkDir != null) {
      this.scheduleWheelCommit();
    }
  };

  scheduleWheelCommit() {
    if (this.wheelCommitTimeout) {
      clearTimeout(this.wheelCommitTimeout);
    }
    this.wheelCommitTimeout = setTimeout(() => {
      this.wheelCommitTimeout = null;
      const target = this.wheelPreviewWorkDir;
      this.wheelPreviewWorkDir = null;
      if (target != null && target !== this.getCurrentWorkDir()) {
        this.props.handleWorkDirSelect(target);
      }
    }, WHEEL_COMMIT_DELAY);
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
    this.workdirs = workdirs;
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
