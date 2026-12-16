/** @babel */
import blockPositions from "./block-positions.js";

// Move only the header, never its spacer, image or mode metadata. The native
// coordinates remain available when the editor recycles the original tile.
export class StickyFileHeaders {
  files = [];

  measure(editor, records) {
    this.clear();
    this.files = [];
    if (!records.length || !editor || editor.isDestroyed()) return;
    const positions = blockPositions(editor);
    for (const { element, decoration } of records) {
      const top = positions.get(decoration);
      const header = element?.querySelector(".git-panel-FilePatchView-header");
      if (top == null || !header) continue;
      this.files.push({
        element,
        header,
        top: top + header.offsetTop,
        height: header.offsetHeight,
      });
    }
    this.files.sort((a, b) => a.top - b.top);
  }

  synchronize(scrollTop, layerTop) {
    let start = 0,
      end = this.files.length;
    while (start < end) {
      const mid = (start + end) >> 1;
      if (this.files[mid].top < scrollTop) start = mid + 1;
      else end = mid;
    }
    const current = this.files[start - 1];
    if (current !== this.pinned) this.clear();
    if (!current) return;
    const { element, header, height } = current;
    const origin = element.getBoundingClientRect().top - layerTop + header.offsetTop;
    const limit = this.files[start]?.top ?? Infinity;
    const offset = Math.min(0, limit - scrollTop - height) - origin;
    if (this.pinned !== current) {
      element.classList.add("is-pinned-file");
      this.pinned = current;
    }
    header.style.translate = "0 " + offset + "px";
  }

  clear() {
    if (!this.pinned) return;
    this.pinned.element.classList.remove("is-pinned-file");
    this.pinned.header.style.translate = "";
    this.pinned = null;
  }
}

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
    editor.getElement().getComponent().scrollAnimator.cancel();
    editor.getElement().setScrollTop(Math.max(0, current.top - anchor.offset));
  }
  view.navigationFile = current.file;
  view.publishNavigationHeaders();
}
