import { View, h, transaction } from "../etch/view.js";
import cx from "classnames";
import { preserveHeaderActionFocus } from "./patch-selection.js";

function onToolbarMouseDown(event) {
  if (preserveHeaderActionFocus(event, "button")) event.stopPropagation();
}

export default class DiffViewToggle extends View {
  update(props, children) {
    return transaction(() => super.update(props, children));
  }
  static defaultProps = { diffView: "unified" };

  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  render() {
    return h(
      "div",
      { className: "git-panel-DiffToolbar", onMouseDown: onToolbarMouseDown },
      this.props.foldable &&
        h(
          "div",
          {
            className: "git-panel-DiffFolds",
            attributes: { role: "group", "aria-label": "File visibility" },
          },
          this.props.busy
            ? h(
                "button",
                {
                  type: "button",
                  className: "icon icon-stop",
                  title: "Stop",
                  onClick: this.props.stop,
                },
                "Stop",
              )
            : [
                ["Expand All", "unfold", this.props.canExpand, this.props.expandAll],
                ["Collapse All", "fold", this.props.canCollapse, this.props.collapseAll],
              ].map(([label, icon, enabled, action]) =>
                h(
                  "button",
                  {
                    type: "button",
                    key: icon,
                    title: label,
                    attributes: { "aria-label": label },
                    className: "icon icon-" + icon,
                    disabled: !enabled,
                    onClick: action,
                  },
                  h("span", { className: "git-panel-foldLabel" }, label),
                ),
              ),
        ),
      h(
        "div",
        {
          className: "btn-group git-panel-DiffViewToggle",
          attributes: { role: "group", "aria-label": "Diff view" },
        },
        [
          ["unified", "Unified"],
          ["side-by-side", "Side by Side"],
        ].map(([mode, label]) =>
          h(
            "button",
            {
              key: mode,
              type: "button",
              title: label,
              className: cx("btn", { selected: this.props.diffView === mode }),
              attributes: {
                "data-diff-view": mode,
                "aria-label": label,
                "aria-pressed": String(this.props.diffView === mode),
              },
              onClick: () => this.props.onDiffViewChange(mode),
            },
            h("span", { className: "git-panel-layoutLabel" }, label),
            h("span", {
              className:
                "git-panel-layoutIcon icon " + (mode === "unified" ? "icon-diff" : "icon-split"),
              attributes: { "aria-hidden": "true" },
            }),
          ),
        ),
      ),
    );
  }
}
