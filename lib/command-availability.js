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

function hasPatchItems({ empty = false, stagedPreview = false, workingDirectory } = {}) {
  return lumine.workspace.getPaneItems().some((item) => {
    const uri = item.getURI?.();
    if (stagedPreview)
      return (
        uri === `lumine-git://patch/staged-all?workdir=${encodeURIComponent(workingDirectory)}`
      );
    const view = typeof item.getHydratedView === "function" ? item.getHydratedView() : item;
    return Boolean(view?.isPatchItem?.() && (!empty || view.isEmpty?.()));
  });
}

function canPreviewCommit() {
  const repository = activeRepository();
  if (!repository) return false;
  if (hasPatchItems({ stagedPreview: true, workingDirectory: repository.getWorkingDirectory() }))
    return true;
  const status = repository.getStatusSnapshot?.();
  return !status?.initialized || status.counts.staged > 0;
}

module.exports = {
  canPreviewCommit,
  captureFileDiffRequest,
  fileChanges,
  hasHistory,
  hasPatchItems,
};
