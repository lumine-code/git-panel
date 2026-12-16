/** @babel */
import blockPositions from "./block-positions.js";

function positions(view) {
  const editor = view.getScrollmapEditor();
  if (!editor || editor.isDestroyed()) return [];
  const tops = blockPositions(editor);
  const pair = view.refSideBySide.getOr(null);
  return view.props.multiFilePatch.getFilePatches().flatMap((file) => {
    const decoration = pair
      ? pair.sharedHeaderRecords.get(file)?.decorations.new
      : view.fileHeaderDecorations.get(file)?.decoration;
    const top = tops.get(decoration?.decorationHolder.getOr(null));
    return top == null ? [] : [{ file, top }];
  });
}

export function captureFile(view, preferred) {
  const element = view.getScrollmapEditor()?.getElement();
  if (!element) return null;
  const top = element.getScrollTop();
  const files = positions(view);
  const active = view.navigationFile;
  const current =
    files.find((entry) => entry.file === preferred) ??
    files.find(
      (entry) => entry.file === active && entry.top >= top && entry.top < top + element.getHeight(),
    ) ??
    files.findLast((entry) => entry.top <= top + 1) ??
    files[0];
  if (!current) return null;
  return {
    key: current.file.getKey(),
    path: current.file.getPath(),
    index: files.indexOf(current),
    offset: Math.max(0, current.top - top),
  };
}

export async function restoreFile(view, anchor, patch) {
  if (!anchor || view.destroyed) return;
  const owner = view.element.ownerDocument.defaultView;
  if (!owner) return;
  await new Promise((resolve) => owner.requestAnimationFrame(resolve));
  if (view.destroyed || view.props.multiFilePatch !== patch) return;
  restoreFilePosition(view, anchor);
}

// Folding keeps the same mounted editors. Measure the new blocks and place
// the viewport before yielding to the browser, including the empty buffer.
export function finishFold(view, anchor) {
  const pair = view.refSideBySide.getOr(null);
  if (pair) {
    pair.wrapAlignment.synchronize();
  } else {
    view.fullWidthHeaders.measure();
    view.refEditor.get().getElement().getComponent().updateSync();
  }
  if (anchor) restoreFilePosition(view, anchor, view.props.multiFilePatch.getBuffer().isEmpty());
  if (pair) pair.synchronizeSharedHeaders();
  else view.fullWidthHeaders.synchronize();
}

function restoreFilePosition(view, anchor, collapsed = false) {
  const files = positions(view);
  const current =
    files.find((entry) => entry.file.getKey() === anchor.key) ??
    files.find((entry) => entry.file.getPath() === anchor.path) ??
    files[Math.min(anchor.index, files.length - 1)];
  if (!current) return;
  const pair = view.refSideBySide.getOr(null);
  pair?.releasePatchViewport();
  view.fullWidthHeaders.releaseViewport();
  for (const editor of pair
    ? [pair.editors.old.get(), pair.editors.new.get()]
    : [view.refEditor.get()]) {
    const component = editor.getElement().getComponent();
    component.scrollAnimator.cancel();
    // Scroll-past-end must not leave the collapsed list above the viewport.
    const limit = collapsed
      ? component.getContentHeight() - component.getContentViewportHeight()
      : Infinity;
    if (component.setScrollTop(Math.max(0, Math.min(current.top - anchor.offset, limit))))
      component.updateScrollAnimationFrame({ horizontal: false, vertical: true });
  }
  // A scroll anchor can belong to a different file than the surviving
  // selection. Only mark the anchor when no selected hunk remains.
  if (!view.getCanonicalSelectionRanges().length) view.navigationFile = current.file;
  view.publishNavigationHeaders();
}
