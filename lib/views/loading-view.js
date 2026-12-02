/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";

export default class LoadingView extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  render() {
    const { message, icon, className } = this.props;
    if (message) {
      return (
        <div
          className={className}
          style={{ display: "contents" }}
          ref={(element) => {
            if (element && !element.firstChild)
              element.append(lumine.views.createDockLoadingView({ icon, message }));
          }}
        />
      );
    }
    return (
      <div className="git-panel-Loader">
        <span className="git-panel-Spinner" />
      </div>
    );
  }
}
