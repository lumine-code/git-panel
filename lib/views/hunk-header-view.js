/** @babel */
/** @jsx h */
import { View, h, Fragment } from "../etch/view.js";
import cx from "classnames";

import { autobind } from "../helpers.js";
import RefHolder from "../models/ref-holder.js";
import Tooltip from "../lumine/tooltip.js";
import hunkTitle from "../hunk-title.js";
import { preserveHeaderActionFocus } from "./patch-selection.js";

export default class HunkHeaderView extends View {
  constructor(props, children) {
    super(props, children);
    autobind(this, "didMouseDown", "renderButtons");

    this.refDiscardButton = new RefHolder();
    this.refCopyButton = new RefHolder();

    this.initialize();
  }

  render() {
    const state = this.props.actionState();
    const conditional = {
      "git-panel-HunkHeaderView--isSelected": state.mode === "hunk",
    };

    return (
      <div className={cx("git-panel-HunkHeaderView", conditional)} onMouseDown={this.didMouseDown}>
        <span className="git-panel-HunkHeaderView-title">
          {hunkTitle(this.props.hunk.getSummary())}
        </span>
        {this.renderButtons(state)}
      </div>
    );
  }

  renderButtons({ mode, multiple, mixed, busy }) {
    const editable = !this.props.readOnly && this.props.surfaceKind !== "commit";
    const suffix = mode === "line" ? "Lines" : multiple ? "Hunks" : "Hunk";
    const verb = this.props.stagingStatus === "unstaged" ? "Stage" : "Unstage";
    const copyLabel = suffix === "Hunk" ? "Copy Hunk Diff" : `Copy ${suffix} as Diff`;
    const detail = multiple ? "all selected " + suffix.toLowerCase() : null;
    return (
      <Fragment>
        {editable && (
          <button
            className="git-panel-DiffHeaderButton git-panel-HunkHeaderView-stageButton"
            disabled={mixed || busy}
            title={
              mixed
                ? "Select only staged or only unstaged changes"
                : detail
                  ? `${verb} ${detail}`
                  : ""
            }
            onClick={this.props.toggleSelection}
          >
            {`${verb} ${suffix}`}
          </button>
        )}
        <button
          type="button"
          ref={this.refCopyButton.setter}
          className="git-panel-DiffHeaderButton icon icon-clippy git-panel-HunkHeaderView-copyButton"
          attributes={{ "aria-label": copyLabel }}
          onClick={this.copySelection}
        />
        <Tooltip
          manager={this.props.tooltips}
          target={this.refCopyButton}
          title={this.state.copied ? "Copied" : detail ? `Copy ${detail} as diff` : copyLabel}
          trigger={this.state.copied ? "manual" : "hover"}
        />
        {editable && (
          <Fragment>
            <button
              type="button"
              ref={this.refDiscardButton.setter}
              className="git-panel-DiffHeaderButton icon icon-trashcan git-panel-HunkHeaderView-discardButton"
              attributes={{ "aria-label": `Discard ${suffix}` }}
              disabled={mixed || busy || this.props.stagingStatus !== "unstaged"}
              onClick={this.props.discardSelection}
            />
            <Tooltip
              manager={this.props.tooltips}
              target={this.refDiscardButton}
              title={
                mixed
                  ? "Select only unstaged changes"
                  : detail
                    ? `Discard ${detail}`
                    : `Discard ${suffix}`
              }
            />
          </Fragment>
        )}
      </Fragment>
    );
  }

  copySelection = async () => {
    if (this.copyInProgress) return;
    this.copyInProgress = true;
    const hunk = this.props.hunk;
    clearTimeout(this.copyFeedbackTimeout);
    try {
      const copyResult = this.props.copySelection();
      if (this.state.copied) await this.updateState({ copied: false });
      const copied = await copyResult;
      if (!copied || this.destroyed || this.props.hunk !== hunk) return;
      await this.updateState({ copied: true });
      if (this.destroyed) return;
      this.copyFeedbackTimeout = setTimeout(() => this.updateState({ copied: false }), 1500);
    } finally {
      this.copyInProgress = false;
    }
  };

  didUpdate(previous) {
    if (previous.hunk !== this.props.hunk && this.state.copied) {
      clearTimeout(this.copyFeedbackTimeout);
      this.updateState({ copied: false });
    }
  }

  willDestroy() {
    clearTimeout(this.copyFeedbackTimeout);
  }

  didMouseDown(event) {
    if (preserveHeaderActionFocus(event)) {
      event.stopPropagation();
      return;
    }
    return this.props.mouseDown(event, this.props.hunk);
  }
}
