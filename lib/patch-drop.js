/** @babel */
// Workspace drag events are claimed in capture, before a header's DOM handlers.
// Only the matching Git drag can claim this target. Everything else keeps the
// pane's normal opening and splitting behavior.
const patchHeader = Symbol("patch-header");

export function registerPatchHeader(element, view) {
  const highlight = () => element.classList.add("is-drop-target");
  return lumine.workspaceDrops.addTarget(element, {
    [patchHeader]: view,
    allowPaneFallback: true,
    canDrop: ({ provider }) => provider[patchHeader] === true,
    onDragEnter: highlight,
    onDragOver: highlight,
    onDragLeave: () => element.classList.remove("is-drop-target"),
  });
}

export function registerPatchDrag(id, document) {
  return lumine.workspaceDrops.addProvider({
    [patchHeader]: true,
    propose({ target, offer }) {
      const view = target.adapter?.[patchHeader];
      if (!view || offer.kind !== "paths" || offer.source.windowId !== lumine.window.getId())
        return null;
      if (view.props.document.workingDirectory !== document.workingDirectory) return null;
      return {
        effect: "copy",
        allowedLocations: ["center"],
        allowSplit: false,
        showOverlay: false,
      };
    },
    perform({ descriptor, target, pane }) {
      const view = target.adapter[patchHeader];
      if (descriptor.id !== id || view.destroyed) return;
      return view.props.appendPatches(document, pane);
    },
  });
}
