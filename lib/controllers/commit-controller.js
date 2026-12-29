/** @babel */
/** @jsx h */
import { TextBuffer } from "lumine";

import { View, h } from "../etch/view.js";
import { CompositeDisposable } from "lumine";
import fs from "fs/promises";
import { utf8Chunks } from "../text-source.js";
import { commitText } from "../commit-message-source.js";

import CommitView from "../views/commit-view.js";
import RefHolder from "../models/ref-holder.js";
import { autobind, getCommitMessageEditors, getCommitMessagePath } from "../helpers.js";

export const COMMIT_GRAMMAR_SCOPE = "text.git-commit";

export default class CommitController extends View {
  static focus = {
    ...CommitView.focus,
  };

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "commit",
      "handleMessageChange",
      "toggleExpandedCommitMessageEditor",
      "grammarAdded",
    );

    this.subscriptions = new CompositeDisposable();
    this.refCommitView = new RefHolder();

    this.commitMessageBuffer = new TextBuffer({ text: this.getCommitMessage() });
    this.subscriptions.add(this.commitMessageBuffer.onDidChange(this.handleMessageChange));

    this.props.grammars.assignLanguageMode(this.commitMessageBuffer, "source.gfm");

    this.initialize();
  }

  didMount() {
    this.subscriptions.add(
      this.props.workspace.onDidAddTextEditor(({ textEditor }) => {
        if (
          this.props.repository.isPresent() &&
          textEditor.getPath() === this.getCommitMessagePath()
        ) {
          this.messageRead = null;
          const grammar = this.props.grammars.grammarForScopeName(COMMIT_GRAMMAR_SCOPE);
          if (grammar) {
            textEditor.setGrammar(grammar);
          }
        }
      }),
      this.props.workspace.onDidDestroyPaneItem(async ({ item }) => {
        if (
          this.props.repository.isPresent() &&
          item.getPath &&
          item.getPath() === this.getCommitMessagePath() &&
          this.getCommitMessageEditors().length === 0
        ) {
          // A second close, a reopened file or typing in the box supersedes
          // this asynchronous import, even after a return to the same repo.
          const request = (this.messageRead = {});
          const revision = this.commitMessageBuffer.getTextRevision();
          try {
            const repository = this.props.repository,
              filePath = this.getCommitMessagePath();
            const loaded = await TextBuffer.load(filePath);
            const text = loaded.getTextSnapshot();
            loaded.destroy();
            if (
              !this.destroyed &&
              this.messageRead === request &&
              this.props.repository === repository &&
              !this.commitMessageBuffer.isDestroyed() &&
              this.commitMessageBuffer.getTextRevision() === revision &&
              !this.getCommitMessageEditors().length
            )
              this.commitMessageBuffer.setTextViaDiff(text);
          } catch (e) {
            if (e.code !== "ENOENT" && this.messageRead === request) {
              throw e;
            }
          } finally {
            if (this.messageRead === request) this.messageRead = null;
          }
        }
      }),
    );
  }

  update(props, children) {
    if (props.repository !== this.props.repository) this.retireMessageEditor();
    return super.update(props, children);
  }

  retireMessageEditor() {
    this.messageRead = null;
    this.messageOpen?.abort();
    this.messageOpen = null;
    this.releaseGrammarSubscription();
  }

  render() {
    const operationStates = this.props.repository.getOperationStates();

    return h(
      "span",
      { style: { display: "contents" } },
      <CommitView
        ref={this.refCommitView.setter}
        workspace={this.props.workspace}
        tooltips={this.props.tooltips}
        config={this.props.config}
        stagedChangesExist={this.props.stagedChangesExist}
        mergeConflictsExist={this.props.mergeConflictsExist}
        prepareToCommit={this.props.prepareToCommit}
        commit={this.commit}
        abortMerge={this.props.abortMerge}
        commands={this.props.commands}
        maximumCharacterLimit={72}
        messageBuffer={this.commitMessageBuffer}
        isMerging={this.props.isMerging}
        isCommitting={operationStates.isCommitInProgress()}
        lastCommit={this.props.lastCommit}
        currentBranch={this.props.currentBranch}
        toggleExpandedCommitMessageEditor={this.toggleExpandedCommitMessageEditor}
        deactivateCommitBox={this.isCommitMessageEditorExpanded()}
        userStore={this.props.userStore}
        selectedCoAuthors={this.props.selectedCoAuthors}
        updateSelectedCoAuthors={this.props.updateSelectedCoAuthors}
      />,
    );
  }

  didUpdate() {
    this.commitMessageBuffer.setTextViaDiff(this.getCommitMessage());
  }

  willDestroy() {
    this.retireMessageEditor();
    this.subscriptions.dispose();
    this.commitMessageBuffer.destroy();
  }

  commit(message, coAuthors = [], amend = false) {
    let msg, verbatim;
    const [editor] = this.getCommitMessageEditors();
    if (editor) {
      msg = commitText(editor.getBuffer().getTextSnapshot());
      verbatim = false;
    } else {
      const wrapMessage = this.props.config.get("git-panel.automaticCommitMessageWrapping");
      message = commitText(message);
      msg = wrapMessage ? wrapCommitMessage(message) : message;
      verbatim = true;
    }

    return this.props.commit(msg.trim(), { amend, coAuthors, verbatim });
  }

  setCommitMessage(message, options) {
    if (!this.props.repository.isPresent()) {
      return;
    }
    this.props.repository.setCommitMessage(message, options);
  }

  getCommitMessage() {
    return (
      this.props.repository.getCommitMessageSnapshot?.() ?? this.props.repository.getCommitMessage()
    );
  }

  getCommitMessagePath() {
    return getCommitMessagePath(this.props.repository);
  }

  handleMessageChange() {
    this.messageRead = null;
    this.messageOpen?.abort();
    if (!this.props.repository.isPresent()) {
      return;
    }
    this.setCommitMessage(this.commitMessageBuffer.getTextSnapshot(), { suppressUpdate: true });
  }

  getCommitMessageEditors() {
    return getCommitMessageEditors(this.props.repository, this.props.workspace);
  }

  async toggleExpandedCommitMessageEditor(messageFromBox) {
    const [editor] = this.getCommitMessageEditors();
    if (editor) {
      if (this.commitMessageEditorIsInForeground()) {
        await this.closeAllOpenCommitMessageEditors();
        this.invalidate();
      } else {
        await this.activateCommitMessageEditor(editor);
      }
    } else {
      await this.openCommitMessageEditor(messageFromBox);
      this.invalidate();
    }
  }

  isCommitMessageEditorExpanded() {
    return this.getCommitMessageEditors().length > 0;
  }

  commitMessageEditorIsInForeground() {
    const filePath = this.getCommitMessagePath();
    return this.props.workspace
      .getPanes()
      .some((pane) => pane.getActiveItem()?.getPath?.() === filePath);
  }

  activateCommitMessageEditor(editor = this.getCommitMessageEditors()[0]) {
    if (!editor) return Promise.resolve();
    return this.props.workspace.open(editor, { searchAllPanes: true });
  }

  closeAllOpenCommitMessageEditors() {
    const filePath = this.getCommitMessagePath();
    return Promise.all(
      this.props.workspace.getPanes().map((pane) => {
        return Promise.all(
          pane.getItems().map(async (item) => {
            if (item?.getPath?.() === filePath) {
              const destroyed = await pane.destroyItem(item);
              if (!destroyed) {
                pane.activateItem(item);
              }
            }
          }),
        );
      }),
    );
  }

  async openCommitMessageEditor(messageFromBox) {
    if (this.destroyed || this.messageOpen) return;
    const file = this.getCommitMessagePath();
    const revision = this.commitMessageBuffer.getTextRevision();
    this.messageRead = null;
    const request = (this.messageOpen = new AbortController());
    try {
      await fs.writeFile(file, utf8Chunks(messageFromBox));
      if (request.signal.aborted || revision !== this.commitMessageBuffer.getTextRevision()) return;
      const commitEditor = await this.props.workspace.open(file, { signal: request.signal });
      if (request.signal.aborted || !commitEditor || commitEditor.isDestroyed?.()) return;

      const grammar = this.props.grammars.grammarForScopeName(COMMIT_GRAMMAR_SCOPE);
      if (grammar) {
        commitEditor.setGrammar(grammar);
      } else if (!this.grammarSubscription) {
        this.grammarSubscription = this.props.grammars.onDidAddGrammar(this.grammarAdded);
        this.subscriptions.add(this.grammarSubscription);
      }
    } catch (error) {
      if (!request.signal.aborted || error.name !== "AbortError") throw error;
    } finally {
      if (this.messageOpen === request) this.messageOpen = null;
    }
  }

  releaseGrammarSubscription() {
    if (!this.grammarSubscription) return;
    this.subscriptions.remove(this.grammarSubscription);
    this.grammarSubscription.dispose();
    this.grammarSubscription = null;
  }

  grammarAdded(grammar) {
    if (grammar.scopeName !== COMMIT_GRAMMAR_SCOPE) {
      return;
    }

    this.getCommitMessageEditors().forEach((editor) => editor.setGrammar(grammar));
    this.releaseGrammarSubscription();
  }

  getFocus(element) {
    return this.refCommitView.map((view) => view.getFocus(element)).getOr(null);
  }

  setFocus(focus) {
    return this.refCommitView.map((view) => view.setFocus(focus)).getOr(false);
  }

  advanceFocusFrom(...args) {
    return this.refCommitView.map((view) => view.advanceFocusFrom(...args)).getOr(false);
  }

  retreatFocusFrom(...args) {
    return this.refCommitView.map((view) => view.retreatFocusFrom(...args)).getOr(false);
  }
}

function wrapCommitMessage(message) {
  // hard wrap message (except for first line) at 72 characters
  let results = [];
  message.split("\n").forEach((line, index) => {
    if (line.length <= 72 || index === 0) {
      results.push(line);
    } else {
      const matches = line.match(/.{1,72}(\s|$)|\S+?(\s|$)/g).map((match) => {
        return match.endsWith("\n") ? match.substr(0, match.length - 1) : match;
      });
      results = results.concat(matches);
    }
  });

  return results.join("\n");
}
