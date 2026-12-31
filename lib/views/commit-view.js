import { PureView, h } from "../etch/view.js";
import { CompositeDisposable } from "lumine";
import cx from "classnames";
import CoAuthorSelect from "./co-author-select.js";

import Tooltip from "../lumine/tooltip.js";
import LumineTextEditor from "../lumine/lumine-text-editor.js";
import CoAuthorForm from "./co-author-form.js";
import { LAST_COMMIT_CONTROL, RECENT_COMMIT } from "./commit-focus.js";
import Commands, { Command } from "../lumine/commands.js";
import RefHolder from "../models/ref-holder.js";

import ObserveModel from "./observe-model.js";
import { autobind } from "../helpers.js";
import { hasMessageContent, MAX_COMMIT_UNITS } from "../commit-message-source.js";

const TOOLTIP_DELAY = 200;

export default class CommitView extends PureView {
  static focus = {
    EDITOR: Symbol("commit-editor"),
    COAUTHOR_INPUT: Symbol("coauthor-input"),
    ABORT_MERGE_BUTTON: Symbol("commit-abort-merge-button"),
    COMMIT_BUTTON: Symbol("commit-button"),
  };

  static firstFocus = CommitView.focus.EDITOR;

  static lastFocus = LAST_COMMIT_CONTROL;

  // The repository constructs a branch object on each status read. The
  // button depends only on the name and detached state.
  resolveProps({ currentBranch, ...props }, children) {
    if (currentBranch) {
      props.branchName = currentBranch.isPresent() ? currentBranch.getName() : null;
      props.detached = currentBranch.isDetached();
    }
    return super.resolveProps(props, children);
  }

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "submitNewCoAuthor",
      "cancelNewCoAuthor",
      "didMoveCursor",
      "toggleHardWrap",
      "toggleCoAuthorInput",
      "abortMerge",
      "commit",
      "amendLastCommit",
      "toggleExpandedCommitMessageEditor",
      "renderCoAuthorListItem",
      "onSelectedCoAuthorsChanged",
      "excludeCoAuthor",
      "updateCommitControls",
    );

    this.state = {
      showWorking: false,
      showCoAuthorInput: false,
      showCoAuthorForm: false,
      coAuthorInput: "",
    };

    this.timeoutHandle = null;
    this.subscriptions = new CompositeDisposable();

    this.refRoot = new RefHolder();
    this.refExpandButton = new RefHolder();
    this.refCommitButton = new RefHolder();
    this.refRemainingCharacters = new RefHolder();
    this.refHardWrapButton = new RefHolder();
    this.refAbortMergeButton = new RefHolder();
    this.refCoAuthorToggle = new RefHolder();
    this.refCoAuthorSelect = new RefHolder();
    this.refCoAuthorForm = new RefHolder();
    this.refEditorComponent = new RefHolder();
    this.refEditorModel = new RefHolder();

    this.subs = new CompositeDisposable();

    this.coAuthorSelectWrapper = null;
    this.messageIsValid = this.isValidMessage();
    this.messageHasBody = this.props.messageBuffer.getLineCount() > 1;
    this.messageOverBudget = this.props.messageBuffer.getLength() > MAX_COMMIT_UNITS;

    this.initialize();
  }

  proxyKeyCode(keyCode) {
    this.keyHandlers ??= new Map();
    if (!this.keyHandlers.has(keyCode)) {
      this.keyHandlers.set(keyCode, (event) =>
        this.refCoAuthorSelect.map((picker) => picker.handleKey(keyCode, event)),
      );
    }
    return this.keyHandlers.get(keyCode);
  }

  canCommit = () => this.commitIsEnabled(false);
  canAmend = () => this.commitIsEnabled(true);

  didMount() {
    this.scheduleShowWorking(this.props);

    this.subs.add(
      this.props.config.onDidChange("git-panel.automaticCommitMessageWrapping", () =>
        this.invalidate(),
      ),
    );
    this.bindMessageBuffer();
  }

  render() {
    let remainingCharsClassName = "";
    const remainingCharacters = parseInt(this.getRemainingCharacters(), 10);
    if (remainingCharacters < 0) {
      remainingCharsClassName = "is-error";
    } else if (remainingCharacters < this.props.maximumCharacterLimit / 4) {
      remainingCharsClassName = "is-warning";
    }

    const showAbortMergeButton = this.props.isMerging || null;

    /* istanbul ignore next */
    const modKey = process.platform === "darwin" ? "Cmd" : "Ctrl";

    return h(
      "div",
      { className: "git-panel-CommitView", ref: this.refRoot.setter },
      h(
        Commands,
        { registry: this.props.commands, target: "lumine-workspace" },
        h(Command, {
          command: "git-panel:commit",
          description: "Commit whatever is staged, with the message written above.",
          isAvailable: this.canCommit,
          callback: this.commit,
        }),
        h(Command, {
          command: "git-panel:amend-last-commit",
          description: "Fold the staged changes into the previous commit.",
          isAvailable: this.canAmend,
          callback: this.amendLastCommit,
        }),
        h(Command, {
          command: "git-panel:toggle-co-authors",
          description: "Show or hide the field for naming co-authors.",
          callback: this.toggleCoAuthorInput,
        }),
        h(Command, {
          command: "git-panel:toggle-expanded-commit-message-editor",
          description: "Write the commit message in a full editor instead.",
          callback: this.toggleExpandedCommitMessageEditor,
        }),
      ),
      h(
        Commands,
        { registry: this.props.commands, target: ".git-panel-CommitView-coAuthorEditor" },
        h(Command, { command: "git-panel:selectbox-down", callback: this.proxyKeyCode(40) }),
        h(Command, { command: "git-panel:selectbox-up", callback: this.proxyKeyCode(38) }),
        h(Command, { command: "git-panel:selectbox-enter", callback: this.proxyKeyCode(13) }),
        h(Command, { command: "git-panel:selectbox-tab", callback: this.proxyKeyCode(9) }),
        h(Command, { command: "git-panel:selectbox-backspace", callback: this.proxyKeyCode(8) }),
        h(Command, { command: "git-panel:selectbox-pageup", callback: this.proxyKeyCode(33) }),
        h(Command, { command: "git-panel:selectbox-pagedown", callback: this.proxyKeyCode(34) }),
        h(Command, { command: "git-panel:selectbox-end", callback: this.proxyKeyCode(35) }),
        h(Command, { command: "git-panel:selectbox-home", callback: this.proxyKeyCode(36) }),
        h(Command, { command: "git-panel:selectbox-delete", callback: this.proxyKeyCode(46) }),
        h(Command, { command: "git-panel:selectbox-escape", callback: this.proxyKeyCode(27) }),
        h(Command, {
          command: "git-panel:co-author-exclude",
          description: "Drop the co-author the cursor is on from the commit.",
          callback: this.excludeCoAuthor,
        }),
      ),
      h(
        "div",
        {
          className: cx("git-panel-CommitView-editor", {
            "is-expanded": this.props.deactivateCommitBox,
          }),
        },
        h(LumineTextEditor, {
          ref: this.refEditorComponent.setter,
          refModel: this.refEditorModel,
          className: "git-panel-CommitView-messageEditor",
          softWrapped: true,
          placeholderText: "Commit message",
          lineNumberGutterVisible: false,
          showInvisibles: false,
          autoHeight: false,
          scrollPastEnd: false,
          buffer: this.props.messageBuffer,
          workspace: this.props.workspace,
          didChangeCursorPosition: this.didMoveCursor,
          registerWithLumine: true,
          registerWithLinter: true,
          registerWithAutocomplete: true,
        }),
        this.props.messageBuffer.getLength() > MAX_COMMIT_UNITS &&
          h(
            "div",
            { className: "text-warning" },
            "This draft exceeds the 32 Mi UTF-16 commit budget. Its complete text remains editable.",
          ),
        h(
          "button",
          {
            type: "button",
            ref: this.refCoAuthorToggle.setter,
            className: cx("git-panel-CommitView-coAuthorToggle", {
              focused: this.state.showCoAuthorInput,
            }),
            onClick: this.toggleCoAuthorInput,
            attributes: {
              "aria-label": "Toggle co-authors",
              "aria-pressed": String(this.state.showCoAuthorInput),
            },
          },
          this.renderCoAuthorToggleIcon(),
        ),
        h(Tooltip, {
          manager: this.props.tooltips,
          target: this.refCoAuthorToggle,
          title: `${this.state.showCoAuthorInput ? "Remove" : "Add"} co-authors`,
          showDelay: TOOLTIP_DELAY,
        }),
        h(
          "div",
          { className: "git-panel-CommitView-editorControls" },
          h(
            "button",
            {
              type: "button",
              ref: this.refHardWrapButton.setter,
              onClick: this.toggleHardWrap,
              className: "git-panel-CommitView-hardwrap hard-wrap-icons",
              attributes: { "aria-label": "Toggle hard wrap on commit" },
            },
            this.renderHardWrapIcon(),
          ),
          h(Tooltip, {
            manager: this.props.tooltips,
            target: this.refHardWrapButton,
            className: "git-panel-CommitView-hardwrap-tooltip",
            title: "Toggle hard wrap on commit",
            showDelay: TOOLTIP_DELAY,
          }),
          h(
            "div",
            {
              ref: this.refRemainingCharacters.setter,
              className: `git-panel-CommitView-remaining-characters ${remainingCharsClassName}`,
            },
            this.getRemainingCharacters(),
          ),
          h(
            "button",
            {
              type: "button",
              ref: this.refExpandButton.setter,
              className: "git-panel-CommitView-expandButton",
              onClick: this.toggleExpandedCommitMessageEditor,
              attributes: { "aria-label": "Toggle expanded commit message editor" },
            },
            h(
              "svg",
              { viewBox: "0 0 16 16", "aria-hidden": "true" },
              h("path", { d: "M5.5 2.5h-3v3m8-3h3v3m0 5v3h-3m-5 0h-3v-3" }),
            ),
          ),
          h(Tooltip, {
            manager: this.props.tooltips,
            target: this.refExpandButton,
            className: "git-panel-CommitView-expandButton-tooltip",
            title: "Expand commit message editor",
            showDelay: TOOLTIP_DELAY,
          }),
        ),
      ),
      this.renderCoAuthorForm(),
      this.renderCoAuthorInput(),
      h(
        "footer",
        { className: "git-panel-CommitView-bar" },
        showAbortMergeButton &&
          h(
            "button",
            {
              ref: this.refAbortMergeButton.setter,
              className:
                "btn git-panel-CommitView-button git-panel-CommitView-abortMerge is-secondary",
              onClick: this.abortMerge,
            },
            "Abort Merge",
          ),
        h(
          "button",
          {
            ref: this.refCommitButton.setter,
            className:
              "git-panel-CommitView-button git-panel-CommitView-commit btn btn-primary native-key-bindings",
            onClick: this.commit,
            disabled: !this.commitIsEnabled(false),
          },
          this.commitButtonText(),
        ),
        h(Tooltip, {
          manager: this.props.tooltips,
          target: this.refCommitButton,
          className: "git-panel-CommitView-button-tooltip",
          title: `${modKey}-enter to commit`,
          showDelay: TOOLTIP_DELAY,
        }),
      ),
    );
  }

  renderCoAuthorToggleIcon() {
    return h(
      "svg",
      {
        className: "git-panel-CommitView-coAuthorToggleIcon",
        viewBox: "0 0 16 16",
        "aria-hidden": "true",
      },
      h("circle", { cx: "6", cy: "5", r: "2.5" }),
      h("path", { d: "M1.5 13v-1a4.5 4.5 0 0 1 9 0v1M12.5 5.5v5m-2.5-2.5h5" }),
    );
  }

  renderCoAuthorInput() {
    if (!this.state.showCoAuthorInput) {
      return null;
    }

    return h(
      ObserveModel,
      { model: this.props.userStore, fetchData: (store) => store.getUsers() },
      (mentionableUsers) => {
        const options = mentionableUsers || [];
        return h(
          "div",
          {
            ref: (el) => {
              this.coAuthorSelectWrapper = el;
            },
          },
          h(CoAuthorSelect, {
            ref: this.refCoAuthorSelect.setter,
            className: "git-panel-CommitView-coAuthorEditor input-textarea native-key-bindings",
            placeholder: "Co-Authors",
            options,
            renderOption: this.renderCoAuthorListItem,
            renderValue: (author) => this.renderCoAuthorValue(author),
            onChange: this.onSelectedCoAuthorsChanged,
            value: this.props.selectedCoAuthors,
            tabIndex: 5,
          }),
        );
      },
    );
  }

  renderHardWrapIcon() {
    const singleLineMessage = this.props.messageBuffer.getLineCount() === 1;
    const hardWrap = this.props.config.get("git-panel.automaticCommitMessageWrapping");
    const notApplicable = this.props.deactivateCommitBox || singleLineMessage;

    const svgPaths = {
      hardWrapEnabled: {
        path1:
          "M7.058 10.2h-.975v2.4L2 9l4.083-3.6v2.4h.97l1.202 1.203L7.058 10.2zm2.525-4.865V4.2h2.334v1.14l-1.164 1.165-1.17-1.17z",
        path2:
          "M7.842 6.94l2.063 2.063-2.122 2.12.908.91 2.123-2.123 1.98 1.98.85-.848L11.58 8.98l2.12-2.123-.824-.825-2.122 2.12-2.062-2.06z",
      },
      hardWrapDisabled: {
        path1: "M11.917 8.4c0 .99-.788 1.8-1.75 1.8H6.083v2.4L2 9l4.083-3.6v2.4h3.5V4.2h2.334v4.2z",
      },
    };

    if (notApplicable) {
      return null;
    }

    if (hardWrap) {
      return h(
        "div",
        {
          className: cx("icon", "hardwrap", "icon-hardwrap-enabled", {
            hidden: notApplicable || !hardWrap,
          }),
        },
        h(
          "svg",
          { width: "16", height: "16", viewBox: "0 0 16 16", xmlns: "http://www.w3.org/2000/svg" },
          h("path", { d: svgPaths.hardWrapDisabled.path1, fillRule: "evenodd" }),
        ),
      );
    } else {
      return h(
        "div",
        {
          className: cx("icon", "no-hardwrap", "icon-hardwrap-disabled", {
            hidden: notApplicable || hardWrap,
          }),
        },
        h(
          "svg",
          { width: "16", height: "16", viewBox: "0 0 16 16", xmlns: "http://www.w3.org/2000/svg" },
          h(
            "g",
            { fillRule: "evenodd" },
            h("path", { d: svgPaths.hardWrapEnabled.path1 }),
            h("path", { fillRule: "nonzero", d: svgPaths.hardWrapEnabled.path2 }),
          ),
        ),
      );
    }
  }

  renderCoAuthorForm() {
    if (!this.state.showCoAuthorForm) {
      return null;
    }

    return h(CoAuthorForm, {
      ref: this.refCoAuthorForm.setter,
      commands: this.props.commands,
      onSubmit: this.submitNewCoAuthor,
      onCancel: this.cancelNewCoAuthor,
      name: this.state.coAuthorInput,
    });
  }

  submitNewCoAuthor(newAuthor) {
    this.props.updateSelectedCoAuthors(this.props.selectedCoAuthors, newAuthor);
    this.hideNewAuthorForm();
  }

  cancelNewCoAuthor() {
    this.hideNewAuthorForm();
  }

  hideNewAuthorForm() {
    this.updateState({ showCoAuthorForm: false }, () => {
      this.refCoAuthorSelect.map((c) => c.focus());
    });
  }

  didUpdate(previousProps) {
    if (previousProps.messageBuffer !== this.props.messageBuffer) this.bindMessageBuffer();
    else this.updateCommitControls();
    if (previousProps.isCommitting !== this.props.isCommitting) {
      this.scheduleShowWorking(this.props);
    }
  }

  willDestroy() {
    clearTimeout(this.timeoutHandle);
    this.timeoutHandle = null;
    this.subs.dispose();
  }

  didMoveCursor() {
    this.updateCommitControls();
  }

  updateCommitControls() {
    if (this.destroyed) return;
    const messageHasBody = this.props.messageBuffer.getLineCount() > 1;
    const messageOverBudget = this.props.messageBuffer.getLength() > MAX_COMMIT_UNITS;
    if (this.messageHasBody !== messageHasBody || this.messageOverBudget !== messageOverBudget) {
      this.messageHasBody = messageHasBody;
      this.messageOverBudget = messageOverBudget;
      this.invalidate();
    }
    const commit = this.commitIsEnabled(false),
      amend = this.commitIsEnabled(true);
    if (this.commandAvailability?.commit !== commit || this.commandAvailability?.amend !== amend) {
      this.commandAvailability = { commit, amend };
      this.props.commands?.invalidateAvailability?.();
    }
    const remaining = this.getRemainingCharacters();
    const number = parseInt(remaining, 10);
    this.refRemainingCharacters.map((element) => {
      if (element.textContent !== remaining) element.textContent = remaining;
      element.classList.toggle("is-error", number < 0);
      element.classList.toggle(
        "is-warning",
        number >= 0 && number < this.props.maximumCharacterLimit / 4,
      );
    });
    this.refCommitButton.map((button) => {
      if (button.disabled !== !commit) button.disabled = !commit;
    });
  }

  toggleHardWrap() {
    const currentSetting = this.props.config.get("git-panel.automaticCommitMessageWrapping");
    this.props.config.set("git-panel.automaticCommitMessageWrapping", !currentSetting);
  }

  toggleCoAuthorInput() {
    this.updateState(
      {
        showCoAuthorInput: !this.state.showCoAuthorInput,
      },
      () => {
        if (this.state.showCoAuthorInput) {
          this.refCoAuthorSelect.map((c) => c.focus());
        } else {
          // if input is closed, remove all co-authors
          this.props.updateSelectedCoAuthors([]);
          this.refEditorComponent.map((c) => c.focus());
        }
      },
    );
  }

  excludeCoAuthor() {
    const author = this.refCoAuthorSelect
      .map((picker) => (picker.state.open ? picker.getFocusedAuthor() : null))
      .getOr(null);
    if (!author || author.isNew()) {
      return;
    }

    let excluded = this.props.config.get("git-panel.excludedUsers");
    if (excluded && excluded !== "") {
      excluded += ", ";
    }
    excluded += author.getEmail();
    this.props.config.set("git-panel.excludedUsers", excluded);
  }

  abortMerge() {
    this.props.abortMerge();
  }

  async commit(event, amend) {
    if ((await this.props.prepareToCommit()) && this.commitIsEnabled(amend)) {
      try {
        await this.props.commit(
          this.props.messageBuffer.getTextSnapshot(),
          this.props.selectedCoAuthors,
          amend,
        );
      } catch (e) {
        if (e.code === "ERR_GIT_COMMIT_MESSAGE_TOO_LARGE")
          lumine.notifications.addError("Commit message is too large", {
            detail: e.message,
            persistent: true,
          });
        // do nothing - error was taken care of in pipeline manager
        if (lumine.config.get("git-panel.debug")) {
          console.error(e);
        }
      }
    } else {
      this.setFocus(CommitView.focus.EDITOR);
    }
  }

  amendLastCommit() {
    this.commit(null, true);
  }

  getRemainingCharacters() {
    return this.refEditorModel
      .map((editor) => {
        if (editor.getCursorBufferPosition().row === 0) {
          return (
            this.props.maximumCharacterLimit - editor.getBuffer().lineLengthForRow(0)
          ).toString();
        } else {
          return "∞";
        }
      })
      .getOr(this.props.maximumCharacterLimit || "");
  }

  // We don't want the user to see the UI flicker in the case
  // the commit takes a very small time to complete. Instead we
  // will only show the working message if we are working for longer
  // than 1 second as per https://www.nngroup.com/articles/response-times-3-important-limits/
  //
  // The closure is created to restrict variable access
  scheduleShowWorking(props) {
    if (props.isCommitting) {
      if (!this.state.showWorking && this.timeoutHandle === null) {
        this.timeoutHandle = setTimeout(() => {
          this.timeoutHandle = null;
          this.updateState({ showWorking: true });
        }, 1000);
      }
    } else {
      clearTimeout(this.timeoutHandle);
      this.timeoutHandle = null;
      if (this.state.showWorking) this.updateState({ showWorking: false });
    }
  }

  isValidMessage() {
    // ensure that there are at least some non-comment lines in the commit message.
    // Commented lines are stripped out of commit messages by git, by default configuration.
    return hasMessageContent(this.props.messageBuffer.getTextSnapshot());
  }

  bindMessageBuffer() {
    if (this.messageSubscription) {
      this.subs.remove(this.messageSubscription);
      this.messageSubscription.dispose();
    }
    this.messageIsValid = this.isValidMessage();
    this.messageSubscription = this.props.messageBuffer.onDidChange(() => {
      this.messageIsValid = this.isValidMessage();
      this.updateCommitControls();
    });
    this.subs.add(this.messageSubscription);
    this.updateCommitControls();
  }

  commitIsEnabled(amend) {
    return Boolean(
      !this.props.isCommitting &&
      (amend || this.props.stagedChangesExist) &&
      !this.props.mergeConflictsExist &&
      this.props.lastCommit.isPresent() &&
      (!amend || !this.props.lastCommit.isUnbornRef?.()) &&
      (this.props.deactivateCommitBox || amend || this.messageIsValid),
    );
  }

  commitButtonText() {
    if (this.props.isCommitting && this.state.showWorking) {
      return "Working...";
    } else if (this.props.detached) {
      return "Create detached commit";
    } else if (this.props.branchName != null) {
      return `Commit to ${this.props.branchName}`;
    } else {
      return "Commit";
    }
  }

  toggleExpandedCommitMessageEditor() {
    return this.props.toggleExpandedCommitMessageEditor(this.props.messageBuffer.getTextSnapshot());
  }

  renderCoAuthorListItemField(fieldName, value) {
    if (!value || value.length === 0) {
      return null;
    }

    return h("span", { className: `git-panel-CommitView-coAuthorEditor-${fieldName}` }, value);
  }

  renderCoAuthorListItem(author) {
    return h(
      "div",
      {
        className: cx("git-panel-CommitView-coAuthorEditor-selectListItem", {
          "new-author": author.isNew(),
        }),
      },
      this.renderCoAuthorListItemField("name", author.getFullName()),
      author.hasLogin() && this.renderCoAuthorListItemField("login", "@" + author.getLogin()),
      this.renderCoAuthorListItemField("email", author.getEmail()),
    );
  }

  renderCoAuthorValue(author) {
    const fullName = author.getFullName();
    if (fullName && fullName.length > 0) {
      return h("span", null, author.getFullName());
    }
    if (author.hasLogin()) {
      return h("span", null, "@", author.getLogin());
    }

    return h("span", null, author.getEmail());
  }

  onSelectedCoAuthorsChanged(selectedCoAuthors) {
    const newAuthor = selectedCoAuthors.find((author) => author.isNew());

    if (newAuthor) {
      this.updateState({ coAuthorInput: newAuthor.getFullName(), showCoAuthorForm: true });
    } else {
      this.props.updateSelectedCoAuthors(selectedCoAuthors);
    }
  }

  hasFocus() {
    return this.refRoot.map((element) => element.contains(document.activeElement)).getOr(false);
  }

  getFocus(element) {
    if (this.refEditorComponent.map((editor) => editor.contains(element)).getOr(false)) {
      return CommitView.focus.EDITOR;
    }

    if (this.refAbortMergeButton.map((e) => e.contains(element)).getOr(false)) {
      return CommitView.focus.ABORT_MERGE_BUTTON;
    }

    if (this.refCommitButton.map((e) => e.contains(element)).getOr(false)) {
      return CommitView.focus.COMMIT_BUTTON;
    }

    if (this.coAuthorSelectWrapper && this.coAuthorSelectWrapper.contains(element)) {
      return CommitView.focus.COAUTHOR_INPUT;
    }

    return null;
  }

  setFocus(focus) {
    let fallback = false;
    const focusElement = (element) => {
      element.focus();
      return true;
    };

    if (focus === CommitView.focus.EDITOR) {
      if (this.refEditorComponent.map(focusElement).getOr(false)) {
        if (this.props.messageBuffer.getLength() > 0 && !this.isValidMessage()) {
          // there is likely a commit message template present
          // we want the cursor to be at the beginning, not at the and of the template
          this.refEditorComponent.get().getModel().setCursorBufferPosition([0, 0]);
        }
        return true;
      }
    }

    if (focus === CommitView.focus.ABORT_MERGE_BUTTON) {
      if (this.refAbortMergeButton.map(focusElement).getOr(false)) {
        return true;
      }
      fallback = true;
    }

    if (focus === CommitView.focus.COMMIT_BUTTON) {
      if (this.refCommitButton.map(focusElement).getOr(false)) {
        return true;
      }
      fallback = true;
    }

    if (focus === CommitView.focus.COAUTHOR_INPUT) {
      if (this.refCoAuthorSelect.map(focusElement).getOr(false)) {
        return true;
      }
      fallback = true;
    }

    if (focus === CommitView.lastFocus) {
      if (this.state.showCoAuthorInput) {
        return this.setFocus(CommitView.focus.COAUTHOR_INPUT);
      } else {
        return this.setFocus(CommitView.focus.EDITOR);
      }
    }

    if (fallback && this.refEditorComponent.map(focusElement).getOr(false)) {
      return true;
    }

    return false;
  }

  advanceFocusFrom(focus) {
    const f = this.constructor.focus;

    let next = null;
    switch (focus) {
      case f.EDITOR:
        if (this.state.showCoAuthorInput) {
          next = f.COAUTHOR_INPUT;
        } else {
          next = RECENT_COMMIT;
        }
        break;
      case f.COAUTHOR_INPUT:
        next = RECENT_COMMIT;
        break;
    }

    return Promise.resolve(next);
  }

  retreatFocusFrom(focus) {
    const f = this.constructor.focus;

    let previous = null;
    switch (focus) {
      case f.COAUTHOR_INPUT:
        previous = f.EDITOR;
        break;
    }

    return Promise.resolve(previous);
  }
}
