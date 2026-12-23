/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";

export default class GitIdentityView extends View {
  constructor(props, children) {
    super(props, children);
    this.state = { pending: false };
    const singleLine = (value) => (/[\r\n]/.test(value) ? "Use a single line." : null);
    this.dialog = lumine.workspace.buildInputDialog({
      fields: [
        { id: "username", placeholderText: "Name", validate: singleLine },
        { id: "email", placeholderText: "Email address", validate: singleLine },
      ],
      values: { username: props.username ?? "", email: props.email ?? "" },
    });
    this.dialog.onDidConfirm(() => this.save(false));
    this.initialize();
  }

  didMount() {
    this.refs.fields.appendChild(this.dialog.getElement());
  }

  didUpdate(previous) {
    for (const id of ["username", "email"]) {
      if (previous.repository !== this.props.repository || previous[id] !== this.props[id])
        this.dialog.getFieldEditor(id).setText(this.props[id] ?? "");
    }
  }

  async save(global) {
    if (
      this.state.pending ||
      (!global && !this.props.canWriteLocal) ||
      !this.dialog.validateFields()
    )
      return;
    const values = this.dialog.getValues();
    this.dialog.setReadOnly(true);
    this.updateState({ pending: true });
    try {
      await (global ? this.props.setGlobal : this.props.setLocal)(values);
    } finally {
      if (!this.destroyed) {
        this.dialog.setReadOnly(false);
        this.updateState({ pending: false });
      }
    }
  }

  willDestroy() {
    this.dialog.destroy();
  }

  render() {
    return (
      <div className="git-panel-GitIdentity">
        <h1 className="git-panel-GitIdentity-title">Git Identity</h1>
        <p className="git-panel-GitIdentity-explanation">
          Please set the username and email address that you wish to use to author git commits. This
          will write to the
          <code>user.name</code> and <code>user.email</code> values in your git configuration at the
          chosen scope.
        </p>
        <div className="git-panel-GitIdentity-text" ref="fields" />
        <div className="git-panel-GitIdentity-buttons">
          <button className="btn" disabled={this.state.pending} onClick={this.props.close}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            title="Configure git for this repository"
            attributes={{ "aria-label": "Use for this repository" }}
            onClick={() => this.save(false)}
            disabled={this.state.pending || !this.props.canWriteLocal}
          >
            Use here
          </button>
          <button
            className="btn btn-primary"
            title="Configure git globally for your operating system user account"
            attributes={{ "aria-label": "Use for all repositories" }}
            onClick={() => this.save(true)}
            disabled={this.state.pending}
          >
            Use for all
          </button>
        </div>
      </div>
    );
  }
}
