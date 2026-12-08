/** @babel */
/** @jsx h */
import path from "path";
import { View, h } from "../etch/view.js";
import { CompositeDisposable } from "lumine";

import ObserveModel from "../views/observe-model.js";
import ResolutionProgress, { keyForPath } from "../models/conflicts/resolution-progress.js";
import EditorConflictController from "./editor-conflict-controller.js";

/**
 * Render an `EditorConflictController` for each `TextEditor` open on a file that contains git conflict markers.
 */
export default class RepositoryConflictController extends View {
  static defaultProps = {
    refreshResolutionProgress: () => {},
    resolutionProgress: new ResolutionProgress(),
  };

  constructor(props, children) {
    super(props, children);

    this.state = { openEditors: this.props.workspace.getTextEditors() };
    this.subscriptions = new CompositeDisposable();

    this.initialize();
  }

  didMount() {
    if (this.props.workspace.isDestroyed()) return;

    const updateState = () => {
      this.updateState({
        openEditors: this.props.workspace.getTextEditors(),
      });
    };

    this.subscriptions.add(
      this.props.workspace.observeTextEditors(updateState),
      this.props.workspace.onDidDestroyPaneItem(updateState),
      this.props.config.observe("git-panel.graphicalConflictResolution", () => this.invalidate()),
    );
  }

  fetchData = async (repository) => {
    const workingDirectoryPath = repository.getWorkingDirectoryPath();
    if (!workingDirectoryPath) return null;

    const [conflicts, isRebasing] = await Promise.all([
      repository.getMergeConflicts(),
      repository.isRebasing(),
    ]);
    return {
      repository,
      isRebasing,
      conflictPathKeys: new Set(
        conflicts.map(({ filePath }) => keyForPath(path.join(workingDirectoryPath, filePath))),
      ),
    };
  };

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      <ObserveModel model={this.props.repository} fetchData={this.fetchData}>
        {(data) => this.renderWithData(data)}
      </ObserveModel>,
    );
  }

  renderWithData(repoData) {
    const conflictingEditors = this.getConflictingEditors(repoData);

    return (
      <div>
        {conflictingEditors.map((editor) => (
          <EditorConflictController
            key={editor.id}
            commands={this.props.commands}
            resolutionProgress={this.props.resolutionProgress}
            editor={editor}
            isRebase={repoData.isRebasing}
            refreshResolutionProgress={this.props.refreshResolutionProgress}
          />
        ))}
      </div>
    );
  }

  getConflictingEditors(repoData) {
    // Etch renders changed props before ObserveModel clears the previous repository's data.
    if (
      !repoData ||
      repoData.repository !== this.props.repository ||
      repoData.conflictPathKeys.size === 0 ||
      this.state.openEditors.length === 0 ||
      !this.props.config.get("git-panel.graphicalConflictResolution")
    ) {
      return [];
    }

    return this.state.openEditors.filter((editor) => {
      const editorPath = editor.getPath();
      return editorPath && repoData.conflictPathKeys.has(keyForPath(editorPath));
    });
  }

  willDestroy() {
    this.subscriptions.dispose();
  }
}
