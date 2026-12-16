/** @babel */
/** @jsx h */
import { View, h, transaction } from "../etch/view.js";
import cx from "classnames";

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
    return (
      <div className="git-panel-DiffToolbar">
        {this.props.foldable && (
          <div
            className="git-panel-DiffFolds"
            attributes={{ role: "group", "aria-label": "File visibility" }}
          >
            {this.props.busy ? (
              <button
                type="button"
                className="icon icon-stop"
                title="Stop"
                onClick={this.props.stop}
              >
                Stop
              </button>
            ) : (
              [
                ["Expand All", "unfold", this.props.canExpand, this.props.expandAll],
                ["Collapse All", "fold", this.props.canCollapse, this.props.collapseAll],
              ].map(([label, icon, enabled, action]) => (
                <button
                  type="button"
                  key={icon}
                  title={label}
                  attributes={{ "aria-label": label }}
                  className={"icon icon-" + icon}
                  disabled={!enabled}
                  onClick={action}
                >
                  <span>{label}</span>
                </button>
              ))
            )}
          </div>
        )}
        <div
          className="btn-group git-panel-DiffViewToggle"
          attributes={{ role: "group", "aria-label": "Diff view" }}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {[
            ["unified", "Unified"],
            ["side-by-side", "Side by Side"],
          ].map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={cx("btn", { selected: this.props.diffView === mode })}
              attributes={{
                "data-diff-view": mode,
                "aria-pressed": String(this.props.diffView === mode),
              }}
              onClick={() => this.props.onDiffViewChange(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    );
  }
}
