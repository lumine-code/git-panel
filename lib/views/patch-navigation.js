/** @babel */
import { Disposable } from "lumine";
import revealBlock from "./reveal-block.js";
import blockPositions from "./block-positions.js";
import hunkTitle from "../hunk-title.js";

export function getNavigationHeaders(view) {
  if (view.destroyed) return [];
  const patch = view.props.multiFilePatch;
  // Each header needs a stable identifier, without repeating the URI's
  // entire selection for every file and hunk.
  const uri =
    view.props.document?.kind === "selection"
      ? view.props.document.workingDirectory
      : view.props.document?.getURI() || "";
  const positions = view.getCanonicalCursorPositions();
  const currentCounts = new Map();
  if (!view.navigationFile)
    for (const position of positions) {
      const hunk = patch.getHunkAt(position.row);
      if (hunk) currentCounts.set(hunk, (currentCounts.get(hunk) || 0) + 1);
    }
  return patch.getFilePatches().flatMap((file, fileIndex) => {
    if (!file.isPresent()) return [];
    const filePath = file.getPath();
    const fileKey = file.getKey();
    const renamed =
      file.getOldPath() && file.getNewPath() && file.getOldPath() !== file.getNewPath();
    const fileSelected = view.navigationFile === file;
    const children = file.getHunkSummaries().map((summary, hunkIndex) => {
      const hunk = file.getHunks()[hunkIndex];
      const range = hunk?.getRange();
      const currentCount = currentCounts.get(hunk) || 0;
      return {
        id: JSON.stringify([uri, fileKey, "hunk", summary.oldStartRow, summary.newStartRow]),
        text: hunkTitle(summary),
        level: 2,
        children: [],
        classList: [],
        filePath,
        startPoint: range?.start,
        endPoint: range?.end,
        currentCount,
        stackCount: currentCount,
        patch,
        fileIndex,
        hunkIndex,
      };
    });
    return [
      {
        id: JSON.stringify([uri, fileKey, "file"]),
        text:
          (file.stagingStatus
            ? file.stagingStatus === "staged"
              ? "Staged · "
              : "Unstaged · "
            : "") + (renamed ? `${file.getOldPath()} → ${file.getNewPath()}` : filePath),
        level: 1,
        children,
        classList: [],
        filePath,
        currentCount: fileSelected ? 1 : 0,
        stackCount: fileSelected
          ? 1
          : children.reduce((count, child) => count + child.currentCount, 0),
        patch,
        fileIndex,
      },
    ];
  });
}

export function observeNavigationHeaders(view, callback) {
  view.navigationObserverCount = (view.navigationObserverCount || 0) + 1;
  const subscription = view.navigationEmitter.on("did-change-headers", ({ headers, options }) =>
    callback(headers, options),
  );
  const headers = getNavigationHeaders(view);
  if (view.navigationObserverCount === 1) rememberNavigationHeaders(view, headers);
  callback(headers);
  return new Disposable(() => {
    subscription.dispose();
    view.navigationObserverCount--;
  });
}

export function publishNavigationHeaders(view) {
  // Editing the patch buffer moves cursors through unrelated hunks. The fold
  // operation publishes once after restoring selection and the file anchor.
  if (view.folding || !view.navigationObserverCount || view.navigationPublicationPending) return;
  view.navigationPublicationPending = true;
  queueMicrotask(() => {
    view.navigationPublicationPending = false;
    flushNavigationHeaders(view);
  });
}

export function flushNavigationHeaders(view, options) {
  if (view.destroyed || view.folding || !view.navigationObserverCount) return;
  if (!view.props.multiFilePatch.getFilePatches().includes(view.navigationFile))
    view.navigationFile = null;
  const headers = getNavigationHeaders(view);
  const signature = navigationHeaderSignature(headers);
  if (
    view.navigationPublishedPatch === view.props.multiFilePatch &&
    signature === view.navigationPublishedSignature
  )
    return;
  // A reused preview replaces its document before the next paint. Its
  // outline must switch together with the file rows, just like a fresh tab.
  if (view.navigationPublishedPatch !== view.props.multiFilePatch)
    options = { ...options, synchronous: true };
  rememberNavigationHeaders(view, headers, signature);
  view.navigationEmitter.emit("did-change-headers", { headers, options });
}

function navigationHeaderSignature(headers) {
  return JSON.stringify(
    headers
      .flatMap((file) => [file, ...file.children])
      .map((header) => [
        header.id,
        header.text,
        header.currentCount,
        header.stackCount,
        header.startPoint?.row,
        header.startPoint?.column,
        header.endPoint?.row,
        header.endPoint?.column,
      ]),
  );
}

function rememberNavigationHeaders(view, headers, signature = navigationHeaderSignature(headers)) {
  view.navigationPublishedPatch = view.props.multiFilePatch;
  view.navigationPublishedSignature = signature;
}

export async function navigateToNavigationHeader(view, header, options = {}) {
  if (view.destroyed || header.patch !== view.props.multiFilePatch) return;
  const patch = header.patch;
  const file = patch.getFilePatches()[header.fileIndex];
  if (!file?.isPresent()) return;
  const request = ++view.navigationRequest;
  const layout = view.state.diffView;
  const isCurrent = () =>
    !view.destroyed &&
    request === view.navigationRequest &&
    patch === view.props.multiFilePatch &&
    layout === view.state.diffView;
  const revealHiddenHunk = header.hunkIndex !== undefined && !file.getRenderStatus().isVisible();
  if (header.hunkIndex !== undefined) {
    if (revealHiddenHunk) {
      if (!file.getRenderStatus().isExpandable()) return;
      // The requested hunk, rather than its parent, is the final navigation target.
      await view.changePatchRenderStatus(file, true, { deferNavigation: true });
      if (!isCurrent()) return;
    }
    const hunk = file.getHunks()[header.hunkIndex];
    if (!hunk) return;
    view.navigationFile = null;
    const ranges = options.addCursor ? view.getCanonicalSelectionRanges() : [];
    view.selectWithMode("hunk", () =>
      view.setCanonicalSelectionRanges([...ranges, hunk.getRange()], { autoscroll: false }),
    );
    if (layout === "side-by-side") {
      view.refSideBySide.get().revealPatchPosition(hunk.getRange().start);
    } else {
      view.fullWidthHeaders.releaseViewport();
      view.refEditor.get().scrollToBufferPosition(hunk.getRange().start, { mode: "zone" });
    }
  } else {
    const firstHunk = file.getHunks()[0];
    if (firstHunk) {
      view.selectWithMode("hunk", () =>
        view.setCanonicalSelectionRanges([firstHunk.getRange()], { autoscroll: false }),
      );
    } else {
      view.setCanonicalSelectionRanges([], { autoscroll: false, notify: false });
      await view.props.selectedRowsChanged(new Set(), "hunk", false);
      if (!isCurrent()) return;
    }
    let revealed;
    if (layout === "side-by-side") {
      revealed = await view.refSideBySide.get().revealFilePatch(file, isCurrent);
    } else {
      view.fullWidthHeaders.releaseViewport();
      revealed = await revealBlock(
        view.refEditor.get(),
        file.getStartRange().start,
        () => view.fileHeaderDecorations.get(file)?.spacer,
        isCurrent,
      );
    }
    if (!revealed || !isCurrent()) return;
    view.navigationFile = file;
  }
  if (!isCurrent()) return;
  if (revealHiddenHunk) flushNavigationHeaders(view, { synchronous: true });
  else view.publishNavigationHeaders();
  view.navigationEmitter.emit("did-change-scrollmap-state");
  if (options.focus !== false) {
    if (header.hunkIndex === undefined && !file.getHunks().length) {
      const root =
        layout === "side-by-side"
          ? view.refSideBySide.get().sharedHeaderRecords.get(file)?.element
          : view.fileHeaderDecorations.get(file)?.content;
      root?.querySelector(".git-panel-FilePatchView-header")?.focus();
    } else if (layout === "side-by-side") view.refSideBySide.get().focus();
    else view.refEditor.get().getElement().focus();
  }
}

export function observeScrollmapState(view, callback) {
  const subscription = view.navigationEmitter.on("did-change-scrollmap-state", callback);
  callback();
  return subscription;
}

export function getScrollmapEditor(view) {
  if (view.destroyed) return null;
  const pair = view.state.diffView === "side-by-side" ? view.refSideBySide.getOr(null) : null;
  return pair ? pair.editors.new.getOr(null) : view.refEditor.getOr(null);
}

export function getScrollmapState(view) {
  if (view.destroyed) return null;
  const pair = view.state.diffView === "side-by-side" ? view.refSideBySide.getOr(null) : null;
  const editor = getScrollmapEditor(view);
  if (!editor || editor.isDestroyed()) return null;
  const blockTops = blockPositions(editor);
  const markers = [];
  const positions = view.getCanonicalCursorPositions();
  const currentHunks = new Set();
  if (!view.navigationFile)
    for (const position of positions) {
      const hunk = view.props.multiFilePatch.getHunkAt(position.row);
      if (hunk) currentHunks.add(hunk);
    }
  const topOf = (model, record) => {
    const decoration = pair
      ? pair.sharedHeaderRecords.get(model)?.decorations.new?.decorationHolder.getOr(null)
      : record?.decoration?.decorationHolder.getOr(null);
    return decoration ? (blockTops.get(decoration) ?? null) : null;
  };
  for (const file of view.props.multiFilePatch.getFilePatches()) {
    if (!file.isPresent()) continue;
    const fileTop = topOf(file, view.fileHeaderDecorations.get(file));
    const hunks = file.getHunks();
    if (fileTop !== null)
      markers.push({
        top: fileTop,
        level: 1,
        current: view.navigationFile === file || hunks.some((hunk) => currentHunks.has(hunk)),
      });
    for (const hunk of hunks) {
      const headerTop = topOf(hunk, view.hunkHeaderDecorations.get(hunk));
      if (headerTop !== null)
        markers.push({
          top: headerTop,
          level: 2,
          current: currentHunks.has(hunk),
        });
    }
  }
  return { editor, markers };
}
