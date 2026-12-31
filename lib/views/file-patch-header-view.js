import path from "path";

import { View, h, Fragment } from "../etch/view.js";
import cx from "classnames";

import Octicon from "../lumine/octicon.js";
import { preserveHeaderActionFocus } from "./patch-selection.js";

export default class FilePatchHeaderView extends View {
  constructor(props, children) {
    super(props, children);

    this.initialize();
  }

  render() {
    return h(
      "header",
      {
        className: "git-panel-FilePatchView-header",
        tabIndex: "-1",
        onMouseDown: preserveHeaderActionFocus,
      },
      this.renderFileTitle(),
      this.props.deferred &&
        h("button", {
          type: "button",
          className:
            "git-panel-DiffHeaderButton git-panel-FilePatchView-showDiffButton icon icon-diff",
          title: "Load changes for this large file",
          attributes: { "aria-label": "Load Diff" },
          onClick: this.props.triggerExpand,
        }),
      this.renderButtons(),
    );
  }

  togglePatchCollapse = () => {
    if (this.props.isCollapsed) {
      this.props.triggerExpand();
    } else {
      this.props.triggerCollapse();
    }
  };

  renderFileTitle() {
    const title = h(
      "span",
      { title: this.props.relPath, className: "git-panel-FilePatchView-title" },
      this.renderTitle(),
    );
    if (this.props.surfaceKind === "file") return title;
    const icon = this.props.isCollapsed ? "chevron-right" : "chevron-down";
    return h(
      "button",
      {
        type: "button",
        className: "git-panel-FilePatchView-collapseButton",
        attributes: { "aria-expanded": String(!this.props.isCollapsed) },
        onClick: this.togglePatchCollapse,
      },
      h(Octicon, {
        className: "git-panel-FilePatchView-collapseButtonIcon",
        icon,
        attributes: { "aria-hidden": "true" },
      }),
      title,
    );
  }

  renderTitle() {
    const status = this.props.stagingStatus;
    return h(
      Fragment,
      null,
      this.renderDisplayPath(),
      status &&
        this.props.surfaceKind === "selection" &&
        h(
          "span",
          { className: "git-panel-FilePatchHeaderView-stage" },
          status === "staged" ? "Staged" : "Unstaged",
        ),
    );
  }

  renderDisplayPath() {
    if (this.props.newPath && this.props.newPath !== this.props.relPath) {
      const oldPath = this.renderPath(this.props.relPath);
      const newPath = this.renderPath(this.props.newPath);
      return h("span", null, oldPath, " ", h("span", null, "→"), " ", newPath);
    } else {
      return this.renderPath(this.props.relPath);
    }
  }

  renderPath(filePath) {
    if (typeof filePath !== "string") {
      return null;
    }
    const dirname = path.dirname(filePath);
    const basename = path.basename(filePath);

    return h(
      "span",
      { className: "git-panel-FilePatchHeaderView-path", title: filePath },
      h("span", { className: "git-panel-FilePatchHeaderView-basename" }, basename),
      dirname !== "." &&
        h("span", { className: "git-panel-FilePatchHeaderView-directory" }, dirname),
    );
  }

  renderButtons() {
    const copy = h("button", {
      type: "button",
      className:
        "git-panel-DiffHeaderButton git-panel-FilePatchHeaderView-button git-panel-FilePatchHeaderView-copyButton icon icon-clippy",
      title: "Copy Diff",
      attributes: { "aria-label": "Copy Diff" },
      disabled: !this.props.copyFile,
      onClick: this.props.copyFile,
    });
    if (this.props.readOnly || this.props.surfaceKind === "commit") {
      return this.props.copyFile ? copy : null;
    } else {
      return h(
        Fragment,
        null,
        this.renderUndoDiscardButton(),
        this.renderMirrorPatchButton(),
        this.props.remove &&
          h("button", {
            type: "button",
            className: "git-panel-DiffHeaderButton git-panel-removePatch icon icon-x",
            title: "Remove from Diff",
            attributes: { "aria-label": "Remove from Diff" },
            onClick: this.props.remove,
          }),
        this.renderOpenFileButton(),
        this.renderToggleFileButton(),
        copy,
        h("button", {
          type: "button",
          className:
            "git-panel-DiffHeaderButton git-panel-FilePatchHeaderView-button git-panel-FilePatchHeaderView-discardButton icon icon-trashcan",
          title: "Discard File",
          attributes: { "aria-label": "Discard File" },
          disabled: this.props.stagingStatus !== "unstaged" || !this.props.discardFile,
          onClick: this.props.discardFile,
        }),
      );
    }
  }

  renderUndoDiscardButton() {
    const unstagedFileDocument =
      this.props.surfaceKind === "file" && this.props.stagingStatus === "unstaged";
    if (unstagedFileDocument && this.props.hasUndoHistory) {
      return h("button", {
        type: "button",
        className:
          "git-panel-DiffHeaderButton git-panel-FilePatchHeaderView-button icon icon-history",
        title: "Undo Discard",
        attributes: { "aria-label": "Undo Discard" },
        onClick: this.props.undoLastDiscard,
      });
    } else {
      return null;
    }
  }

  renderMirrorPatchButton() {
    if (!this.props.isPartiallyStaged) {
      return null;
    }

    const attrs =
      this.props.stagingStatus === "unstaged"
        ? {
            iconClass: "icon-tasklist",
            buttonText: "View Staged",
          }
        : {
            iconClass: "icon-list-unordered",
            buttonText: "View Unstaged",
          };

    return h("button", {
      type: "button",
      className: cx(
        "git-panel-DiffHeaderButton",
        "git-panel-FilePatchHeaderView-button",
        "icon",
        attrs.iconClass,
      ),
      title: attrs.buttonText,
      attributes: { "aria-label": attrs.buttonText },
      onClick: this.props.diveIntoMirrorPatch,
    });
  }

  renderOpenFileButton() {
    return h("button", {
      className:
        "git-panel-DiffHeaderButton git-panel-FilePatchHeaderView-button icon icon-code git-panel-FilePatchHeaderView-jumpToFileButton",
      type: "button",
      title: "Jump to File",
      attributes: { "aria-label": "Jump to File" },
      onClick: this.props.openFile,
    });
  }

  renderToggleFileButton() {
    const attrs =
      this.props.stagingStatus === "unstaged"
        ? {
            buttonClass: "icon-move-down",
            buttonText: "Stage File",
          }
        : {
            buttonClass: "icon-move-up",
            buttonText: "Unstage File",
          };

    return h("button", {
      type: "button",
      className: cx(
        "git-panel-DiffHeaderButton",
        "git-panel-FilePatchHeaderView-button",
        "icon",
        attrs.buttonClass,
      ),
      title: attrs.buttonText,
      attributes: { "aria-label": attrs.buttonText },
      onClick: this.props.toggleFile,
    });
  }
}
