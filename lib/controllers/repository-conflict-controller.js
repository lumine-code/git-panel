/** @babel */
/** @jsx h */
import path from "path";
import { View, h } from "../etch/view.js";
import { CompositeDisposable, TextEditor } from "lumine";

import ObserveModel from "../views/observe-model.js";
import { LargeRepoError } from "../git-errors.js";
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

    this.conflictPathKeys = null;
    this.subscriptions = new CompositeDisposable();

    this.initialize();
  }

  didMount() {
    const { workspace } = this.props;
    if (workspace.isDestroyed()) return;
    const matches = (filePath) => filePath && this.conflictPathKeys?.has(keyForPath(filePath));

    this.subscriptions.add(
      workspace.onDidAddTextEditor(({ textEditor }) => {
        if (matches(textEditor.getPath())) this.invalidate();
      }),
      workspace.onDidDestroyPaneItem(({ item }) => {
        if (item instanceof TextEditor && matches(item.getPath())) this.invalidate();
      }),
      workspace.observeTextEditorBuffers((buffer) => {
        let filePath = buffer.getPath();
        return buffer.onDidChangePath(() => {
          const previous = filePath;
          filePath = buffer.getPath();
          if (matches(previous) || matches(filePath)) this.invalidate();
        });
      }),
      this.props.config.observe("git-panel.graphicalConflictResolution", () => this.invalidate()),
    );
  }

  fetchData = async (repository) => {
    const workingDirectoryPath = repository.getWorkingDirectoryPath();
    if (!workingDirectoryPath) return null;

    const [conflicts, isRebasing] = await Promise.all([
      repository.getMergeConflicts({ reportErrors: true }).catch((error) => {
        if (error instanceof LargeRepoError) return [];
        throw error;
      }),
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
    // ObserveModel can still hold the previous repository's data while switching.
    this.conflictPathKeys =
      repoData &&
      repoData.repository === this.props.repository &&
      this.props.config.get("git-panel.graphicalConflictResolution")
        ? repoData.conflictPathKeys
        : null;
    const controls = [];
    for (const key of this.conflictPathKeys ?? []) {
      for (const editor of this.props.workspace.getTextEditorsForPath(key)) {
        const filePath = editor.getPath();
        controls.push(
          <EditorConflictController
            key={`${editor.id}:${filePath}`}
            commands={this.props.commands}
            resolutionProgress={this.props.resolutionProgress}
            editor={editor}
            filePath={filePath}
            isRebase={repoData.isRebasing}
            refreshResolutionProgress={this.props.refreshResolutionProgress}
          />,
        );
      }
    }
    return <div>{controls}</div>;
  }

  willDestroy() {
    this.subscriptions.dispose();
  }
}
