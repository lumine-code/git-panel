/** @babel */
import { Range } from "lumine";

// Build the lookup once per render. A hunk action never consumes another
// header's lines, even when both headers describe the same path.
export function groupSelectedRows(patch, rows) {
  const grouped = new Map();
  for (const row of rows ?? []) {
    const hunk = patch.getHunkAt(row);
    if (!hunk) continue;
    if (!grouped.has(hunk)) grouped.set(hunk, new Set());
    grouped.get(hunk).add(row);
  }
  return grouped;
}

// Inserting text at an empty selection can make the native editor select
// the whole inserted patch. Restore endpoints relative to their own hunks.
export function rememberRanges(view) {
  const patch = view.props.multiFilePatch;
  const locate = (point) => {
    const hunk = patch.getHunkAt(point.row);
    if (!hunk) return null;
    const file = patch.getFilePatchAt(point.row);
    return {
      file,
      index: file.getHunks().indexOf(hunk),
      row: point.row - hunk.getRange().start.row,
      column: point.column,
    };
  };
  const ranges = view
    .getCanonicalSelectionRanges()
    .map(({ start, end }) => [locate(start), locate(end)]);
  const mode = view.props.selectionMode;
  return () => {
    const resolve = (point) => {
      const hunk = point?.file.getHunks()[point.index];
      return hunk && [hunk.getRange().start.row + point.row, point.column];
    };
    const restored = ranges
      .map((range) => range.map(resolve))
      .filter(([start, end]) => start && end);
    if (!restored.length && view.state.diffView === "unified")
      restored.push([
        [0, 0],
        [0, 0],
      ]);
    view.selectWithMode(mode, () =>
      view.setCanonicalSelectionRanges(restored, { autoscroll: false, notify: false }),
    );
  };
}

export function selectedChangeRows(view) {
  return new Set(
    view.getCanonicalSelectionRanges().reduce((acc, range) => {
      for (const row of range.getRows()) {
        if (view.isChangeRow(row)) {
          acc.push(row);
        }
      }
      return acc;
    }, []),
  );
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

  const options = {
    add: false,
    ...opts,
  };

  // Normalize the target selection range
  const converted = Range.fromObject(rangeLike);
  const range = view.refEditor.map((editor) => editor.clipBufferRange(converted)).getOr(converted);

  if (isMac ? event.metaKey : event.ctrlKey) {
    view.refEditor.map((editor) => {
      let intersects = false;
      let without = null;

      for (const selection of editor.getSelections()) {
        if (selection.intersectsBufferRange(range)) {
          // Remove range from this selection by truncating it to the "near edge" of the range and creating a
          // new selection from the "far edge" to the previous end. Omit either side if it is empty.
          intersects = true;
          const selectionRange = selection.getBufferRange();

          const newRanges = [];

          if (!range.start.isEqual(selectionRange.start)) {
            // Include the bit from the selection's previous start to the range's start.
            let nudged = range.start;
            if (range.start.column === 0) {
              const lastColumn = editor.getBuffer().lineLengthForRow(range.start.row - 1);
              nudged = [range.start.row - 1, lastColumn];
            }

            newRanges.push([selectionRange.start, nudged]);
          }

          if (!range.end.isEqual(selectionRange.end)) {
            // Include the bit from the range's end to the selection's end.
            let nudged = range.end;
            const lastColumn = editor.getBuffer().lineLengthForRow(range.end.row);
            if (range.end.column === lastColumn) {
              nudged = [range.end.row + 1, 0];
            }

            newRanges.push([nudged, selectionRange.end]);
          }

          if (newRanges.length > 0) {
            selection.setBufferRange(newRanges[0]);
            for (const newRange of newRanges.slice(1)) {
              editor.addSelectionForBufferRange(newRange, { reversed: selection.isReversed() });
            }
          } else {
            without = selection;
          }
        }
      }

      if (without !== null) {
        const replacementRanges = editor
          .getSelections()
          .filter((each) => each !== without)
          .map((each) => each.getBufferRange());
        if (replacementRanges.length > 0) {
          editor.setSelectedBufferRanges(replacementRanges);
        }
      }

      if (!intersects) {
        // Add this range as a new, distinct selection.
        editor.addSelectionForBufferRange(range);
      }

      return null;
    });
  } else if (options.add || event.shiftKey) {
    // Extend the existing selection to encompass this range.
    view.refEditor.map((editor) => {
      const lastSelection = editor.getLastSelection();
      const lastSelectionRange = lastSelection.getBufferRange();

      const isBefore = range.start.isLessThan(lastSelectionRange.start);
      const farEdge = isBefore ? range.start : range.end;
      const newRange = isBefore
        ? [farEdge, lastSelectionRange.end]
        : [lastSelectionRange.start, farEdge];

      lastSelection.setBufferRange(newRange, { reversed: isBefore });
      return null;
    });
  } else {
    view.refEditor.map((editor) => editor.setSelectedBufferRange(range));
  }

  return true;
}
