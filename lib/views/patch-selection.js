/** @babel */
import { Range } from "lumine";

// Keep mouse clicks on header actions from moving focus or highlighting a hunk.
// The header title and keyboard focus still follow their normal behavior.
export function preserveHeaderActionFocus(event, selector = ".git-panel-DiffHeaderButton") {
  if (!event.target.closest(selector)) return false;
  if (event.button === 0 && !(event.ctrlKey && process.platform === "darwin")) {
    event.preventDefault();
  }
  return true;
}

// A text selection ending at column zero includes the preceding newline,
// not the next line's text. A selected blank diff row itself ends at zero.
export function selectedTextRange(buffer, range) {
  const { start, end } = range;
  if (end.column !== 0 || start.row === end.row || buffer.lineLengthForRow(end.row) === 0)
    return range;
  return new Range(start, [end.row - 1, buffer.lineLengthForRow(end.row - 1)]);
}

// Dragging back over a previously selected row shrinks the range. Always
// measure from the original press, not the most recent selection bounds.
export function extendGutterSelection(editor, anchor, row, autoscroll) {
  editor.getLastSelection().setBufferRange(
    [
      [Math.min(anchor, row), 0],
      [Math.max(anchor, row), Infinity],
    ],
    { reversed: row < anchor, autoscroll },
  );
}

// Build the lookup once per render. A hunk action never consumes another
// header's lines, even when both headers describe the same path.
export function groupSelectedRows(patch, rows) {
  const grouped = new Map();
  let hunk, range;
  for (const row of rows ?? []) {
    if (!range?.intersectsRow(row)) {
      hunk = patch.getHunkAt(row);
      range = hunk?.getRange();
    }
    if (!hunk) continue;
    if (!grouped.has(hunk)) grouped.set(hunk, new Set());
    grouped.get(hunk).add(row);
  }
  return grouped;
}

// A single native range can span multiple files. Keep only the portions
// that were actually selected, even if a new hunk appears between them.
function captureRanges(view) {
  const patch = view.props.multiFilePatch;
  const segments = [];
  for (const range of view.getCanonicalSelectionRanges()) {
    if (range.isEmpty() && !view.props.selectedRows.size) continue;
    for (let row = range.start.row; row <= range.end.row;) {
      const hunk = patch.getHunkAt(row);
      if (!hunk) {
        row++;
        continue;
      }
      const bounds = hunk.getRange();
      const start = row === range.start.row ? range.start : bounds.start;
      const end = range.end.row <= bounds.end.row ? range.end : bounds.end;
      segments.push({
        range,
        file: patch.getFilePatchAt(row),
        hunk,
        origin: bounds.start.row,
        start,
        end,
      });
      row = bounds.end.row + 1;
    }
  }
  return segments;
}

function restoreRanges(segments, resolve) {
  const ranges = [];
  let previous;
  for (const { range, file, hunk, origin, start, end } of segments) {
    const target = resolve(file, hunk);
    if (!target) continue;
    const offset = target.getRange().start.row - origin;
    const next = new Range([start.row + offset, start.column], [end.row + offset, end.column]);
    const last = ranges.at(-1);
    if (previous === range && last.end.row + 1 === next.start.row) last.end = next.end;
    else ranges.push(next);
    previous = range;
  }
  return ranges;
}

// Compare snapshots before adoption replaces the old buffer. Index hunks
// only for selected files. One side can move when the index changes.
export function survivingRanges(view, nextPatch) {
  const segments = captureRanges(view);
  if (!segments.length) return [];
  const previous = view.props.multiFilePatch;
  const files = new Map();
  for (const { file } of segments) {
    const key = file.getKey();
    if (!files.has(key)) files.set(key, { oldRows: new Map(), newRows: new Map() });
  }
  for (const file of nextPatch.getFilePatches()) {
    const index = files.get(file.getKey());
    if (!index) continue;
    for (const hunk of file.getHunks()) {
      index.oldRows.set(hunk.getOldStartRow(), hunk);
      index.newRows.set(hunk.getNewStartRow(), hunk);
    }
  }
  const matches = new Map();
  return restoreRanges(segments, (file, hunk) => {
    if (matches.has(hunk)) return matches.get(hunk);
    const { oldRows, newRows } = files.get(file.getKey());
    const candidates = new Set([
      oldRows.get(hunk.getOldStartRow()),
      newRows.get(hunk.getNewStartRow()),
    ]);
    for (const candidate of candidates) {
      if (
        candidate &&
        candidate.getOldRowCount() === hunk.getOldRowCount() &&
        candidate.getNewRowCount() === hunk.getNewRowCount() &&
        nextPatch.getBuffer().getTextInRange(candidate.getRange()) ===
          previous.getBuffer().getTextInRange(hunk.getRange())
      ) {
        matches.set(hunk, candidate);
        return candidate;
      }
    }
    matches.set(hunk, null);
    return null;
  });
}

// During folding, hunks in other files retain their markers as rows move.
export function rememberRanges(view) {
  const patch = view.props.multiFilePatch;
  const segments = captureRanges(view);
  const mode = view.props.selectionMode;
  return () => {
    const restored = restoreRanges(segments, (file, hunk) =>
      file.getRenderStatus().isVisible() ? hunk : null,
    );
    view.setCanonicalSelectionRanges(restored, { autoscroll: false, notify: false });
    const selected = view.getSelectedRows();
    view.props.selectedRowsChanged(selected, mode, patch.spansMultipleFiles(selected));
  };
}

export function selectedChangeRows(view) {
  return changedRowsInRanges(view.props.multiFilePatch, view.getCanonicalSelectionRanges());
}

export function changedRowsInRanges(patch, ranges) {
  const rows = new Set();
  // Query each change layer once per selected range, even when a mouse
  // drag extends through thousands of unchanged lines.
  for (const { start, end } of ranges) {
    const intersectsRowRange = [start.row, end.row];
    const changes = [
      ...patch.getAdditionLayer().findMarkers({ intersectsRowRange }),
      ...patch.getDeletionLayer().findMarkers({ intersectsRowRange }),
    ].map((marker) => marker.getRange());
    changes.sort((a, b) => a.start.row - b.start.row);
    for (const change of changes) {
      const last = Math.min(end.row, change.end.row);
      for (let row = Math.max(start.row, change.start.row); row <= last; row++) rows.add(row);
    }
  }
  return rows;
}

// A primary click toggles whole patch rows, regardless of which column
// displays them. Removing the last range leaves no actionable Git rows.
export function toggleRowRanges(ranges, range) {
  const remaining = [];
  let intersects = false;
  for (const existing of ranges) {
    if (!existing.intersectsWith(range)) {
      remaining.push(existing);
      continue;
    }
    intersects = true;
    if (existing.start.row < range.start.row)
      remaining.push(new Range(existing.start, [range.start.row - 1, Infinity]));
    if (existing.end.row > range.end.row)
      remaining.push(new Range([range.end.row + 1, 0], existing.end));
  }
  if (!intersects) remaining.push(range);
  return remaining;
}

export function handleSelectionEvent(view, event, rangeLike, opts) {
  if (event.button !== 0) {
    return false;
  }

  const isMac = process.platform === "darwin";
  if (event.ctrlKey && isMac) {
    // Allow the context menu to open.
    return false;
  }

  if (view.state.diffView === "side-by-side") {
    view.refSideBySide.map((view) => view.handleSelectionEvent(event, rangeLike, opts));
    return true;
  }

  const { add = false, autoscroll = true } = opts ?? {};

  // Normalize the target selection range
  const converted = Range.fromObject(rangeLike);
  const range = view.refEditor.map((editor) => editor.clipBufferRange(converted)).getOr(converted);

  if (isMac ? event.metaKey : event.ctrlKey) {
    view.setCanonicalSelectionRanges(toggleRowRanges(view.getCanonicalSelectionRanges(), range), {
      autoscroll: false,
    });
  } else if ((add || event.shiftKey) && !view.hasFallbackCursor) {
    // Extend the existing selection to encompass this range.
    view.refEditor.map((editor) => {
      const lastSelection = editor.getLastSelection();
      const lastSelectionRange = lastSelection.getBufferRange();

      const isBefore = range.start.isLessThan(lastSelectionRange.start);
      const farEdge = isBefore ? range.start : range.end;
      const newRange = isBefore
        ? [farEdge, lastSelectionRange.end]
        : [lastSelectionRange.start, farEdge];

      lastSelection.setBufferRange(newRange, { reversed: isBefore, autoscroll });
      return null;
    });
  } else {
    view.setCanonicalSelectionRanges([range], { autoscroll });
  }

  return true;
}
