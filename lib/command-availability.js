function activeRepository() {
  const repository = lumine.repositories.getActiveRepository();
  return repository && !repository.isDestroyed?.() ? repository : null;
}

function hasHistory() {
  const repository = activeRepository();
  if (!repository) return false;
  const status = repository.getStatusSnapshot?.();
  return !status?.initialized || Boolean(status.head?.oid);
}

const currentFileDiffRequests = new WeakMap();

function captureFileDiffRequest(event, workspace, registry) {
  const { editor, path, repository } = registry.getCommandContext(event, { scope: "file" });
  if (!editor) return null;
  const context = event?.context ?? workspace?.resolveCommandContext?.(event);
  const editorPane = workspace?.paneForItem?.(editor);
  const pane = context?.documentPane ?? editorPane ?? workspace?.getActivePane?.();
  const sourceItem = editorPane === pane ? editor : context?.documentItem;
  const window = pane?.getContainer?.()?.getWindow?.() ?? context?.window;
  const focusedWindow = workspace?.getFocusedWindow?.();
  const focusDocument = focusedWindow?.getDocument?.() ?? event?.target?.ownerDocument;
  const request = {
    editor,
    path,
    line: (editor.getCursorBufferPosition?.()?.row ?? 0) + 1,
    repository,
    pane,
    sourceItem,
    activeItem: pane?.getActiveItem?.(),
    pendingItem: pane?.getPendingItem?.(),
    window,
    focusedWindow,
    focusDocument,
    focusedElement: focusDocument?.activeElement,
  };
  const owner = pane ?? editor;
  const controller = new AbortController();
  const previous = currentFileDiffRequests.get(owner);
  currentFileDiffRequests.set(owner, controller);
  previous?.abort();
  return Object.freeze({ ...request, signal: controller.signal });
}

function fileChanges(stagingStatus, event) {
  const { repository, editor, path } = lumine.repositories.getCommandContext(event, {
    scope: "file",
  });
  if (!repository || repository.isDestroyed?.() || !editor || !path || editor.isDestroyed?.())
    return false;
  const status = repository.getStatusSnapshot?.();
  return !status?.initialized || Boolean(repository.getStatusEntry?.(path)?.[stagingStatus]);
}

function matchesPatchItem(item, options) {
  const view = typeof item.getHydratedView === "function" ? item.getHydratedView() : item;
  if (!view?.isPatchItem?.()) return false;
  if (options?.workingDirectory && view.getWorkingDirectory?.() !== options.workingDirectory)
    return false;
  if (options?.onlyStaged) return view.getStagingStatus() === "staged";
  return !options?.empty || Boolean(view.isEmpty?.());
}

function hasPatchItems(options) {
  return lumine.workspace.getPaneItems().some((item) => matchesPatchItem(item, options));
}

function canPreviewCommit() {
  const repository = activeRepository();
  if (!repository) return false;
  const status = repository.getStatusSnapshot?.();
  if (!status?.initialized || status.counts?.staged > 0) return true;
  // An existing preview can still be closed after the last file is unstaged.
  const workdir = encodeURIComponent(repository.getWorkingDirectory());
  return Boolean(
    lumine.workspace.getPaneItemForURI(`lumine-git://patch/staged-all?workdir=${workdir}`),
  );
}

module.exports = {
  canPreviewCommit,
  captureFileDiffRequest,
  fileChanges,
  hasHistory,
  hasPatchItems,
  matchesPatchItem,
};
