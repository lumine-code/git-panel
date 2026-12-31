import { View, h } from "../etch/view.js";
import cx from "classnames";

export default class FilePatchMetaView extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  renderMetaControls() {
    if (this.props.readOnly || this.props.surfaceKind === "commit") {
      return null;
    }
    return h(
      "div",
      { className: "git-panel-FilePatchView-metaControls" },
      h(
        "button",
        {
          className: cx("git-panel-FilePatchView-metaButton", "icon", this.props.actionIcon),
          onClick: this.props.action,
        },
        this.props.actionText,
      ),
    );
  }

  render() {
    return h(
      "div",
      { className: "git-panel-FilePatchView-meta" },
      h(
        "div",
        { className: "git-panel-FilePatchView-metaContainer" },
        h(
          "header",
          { className: "git-panel-FilePatchView-metaHeader" },
          h("h3", { className: "git-panel-FilePatchView-metaTitle" }, this.props.title),
          this.renderMetaControls(),
        ),
        h("div", { className: "git-panel-FilePatchView-metaDetails" }, this.props.children),
      ),
    );
  }
}
