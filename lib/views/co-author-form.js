/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";
import Author from "../models/author.js";

export default class CoAuthorForm extends View {
  static defaultProps = { onSubmit: () => {}, onCancel: () => {} };

  constructor(props, children) {
    super(props, children);
    this.state = { submitDisabled: true };
    const required = (value) => !value.trim() || /[\r\n]/.test(value);
    this.dialog = lumine.workspace.buildInputDialog({
      fields: [
        {
          id: "name",
          placeholderText: "Co-author name",
          validate: (value) => (required(value) ? "Enter a name on one line." : null),
        },
        {
          id: "email",
          placeholderText: "Email address",
          validate: (value) =>
            required(value) || !value.includes("@") ? "Enter an email address." : null,
        },
      ],
      values: { name: props.name ?? "" },
    });
    this.dialog.onDidConfirm(({ values }) =>
      this.props.onSubmit(new Author(values.email.trim(), values.name.trim())),
    );
    this.dialog.onDidChangeValues(({ values }) => {
      this.updateState({
        submitDisabled:
          required(values.name) || required(values.email) || !values.email.includes("@"),
      });
    });
    this.initialize();
  }

  didMount() {
    this.refs.fields.appendChild(this.dialog.getElement());
    this.commands = this.props.commands.add(this.element, {
      "core:cancel": (event) => {
        event.stopPropagation();
        this.props.onCancel();
      },
    });
    this.focusTimer = setTimeout(() => {
      if (!this.destroyed) this.dialog.focusField("name");
    });
  }

  willDestroy() {
    clearTimeout(this.focusTimer);
    this.commands?.dispose();
    this.dialog.destroy();
  }

  render() {
    return (
      <div className="git-panel-CoAuthorForm">
        <div ref="fields" />
        <footer className="git-panel-CoAuthorForm-row has-buttons">
          <button className="btn git-panel-CancelButton" onClick={() => this.props.onCancel()}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={this.state.submitDisabled}
            onClick={() => this.dialog.confirm()}
          >
            Add Co-Author
          </button>
        </footer>
      </div>
    );
  }
}
