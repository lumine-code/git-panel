import { View, h } from "../etch/view.js";
import { CompositeDisposable } from "lumine";

import { classNameForStatus } from "../helpers.js";
import RefHolder from "../models/ref-holder.js";

export default class MergeConflictListItemView extends View {
  constructor(props, children) {
    super(props, children);

    this.refItem = new RefHolder();
    this.subs = new CompositeDisposable(
      this.refItem.observe((item) =>
        this.props.registerItemElement(this.props.mergeConflict, item),
      ),
    );

    this.initialize();
  }

  render() {
    const { mergeConflict, ...others } = this.props;
    delete others.resolutionStatus;
    delete others.registerItemElement;
    const fileStatus = classNameForStatus[mergeConflict.status.file];
    const oursStatus = classNameForStatus[mergeConflict.status.ours];
    const theirsStatus = classNameForStatus[mergeConflict.status.theirs];

    return h(
      "div",
      {
        ref: this.refItem.setter,
        ...others,
        className: `git-panel-MergeConflictListView-item is-${fileStatus}`,
      },
      h(
        "div",
        { className: "git-panel-FilePatchListView-item git-panel-FilePatchListView-pathItem" },
        h("span", {
          className: `git-panel-FilePatchListView-icon icon icon-diff-${fileStatus} status-${fileStatus}`,
        }),
        h("span", { className: "git-panel-FilePatchListView-path" }, mergeConflict.filePath),
        h(
          "span",
          { className: "git-panel-FilePatchListView ours-theirs-info" },
          h("span", { className: `git-panel-FilePatchListView-icon icon icon-diff-${oursStatus}` }),
          h("span", {
            className: `git-panel-FilePatchListView-icon icon icon-diff-${theirsStatus}`,
          }),
        ),
      ),
      h(
        "div",
        {
          className: "git-panel-FilePatchListView-item git-panel-FilePatchListView-resolutionItem",
        },
        this.renderRemainingConflicts(),
      ),
    );
  }

  renderRemainingConflicts() {
    const status = this.props.resolutionStatus;
    if (status?.ready) {
      return h(
        "span",
        { className: "icon icon-check git-panel-RemainingConflicts text-success" },
        "ready",
      );
    } else if (status?.reason === "unsaved") {
      return h(
        "span",
        { className: "git-panel-RemainingConflicts text-warning" },
        "save before staging",
      );
    } else if (status?.reason === "choice") {
      return h(
        "span",
        { className: "git-panel-RemainingConflicts text-warning" },
        "choose a resolution",
      );
    } else if (status?.remaining !== undefined) {
      const pluralConflicts = status.remaining === 1 ? "" : "s";

      return h(
        "span",
        { className: "git-panel-RemainingConflicts text-warning" },
        status.remaining,
        " conflict",
        pluralConflicts,
        " remaining",
      );
    } else {
      return h("span", { className: "git-panel-RemainingConflicts text-subtle" }, "calculating");
    }
  }

  willDestroy() {
    this.subs.dispose();
  }
}
