import { TextBuffer, Range, Point, Disposable } from "lumine";
import { inspect } from "util";

// Intraline markers travel with the reused patch buffer so an adoption cannot
// leave a view-owned marker generation attached to newly adopted text.
export const WORD_DELETION_LAYER = "word-deletion";
export const WORD_ADDITION_LAYER = "word-addition";
const MIN_REUSABLE_MARKERS = 64;

const LAYER_NAMES = [
  "unchanged",
  "addition",
  "deletion",
  "nonewline",
  WORD_DELETION_LAYER,
  WORD_ADDITION_LAYER,
  "hunk",
  "patch",
];

function markerOptions(marker) {
  // getProperties() excludes the marker's built-in tracking behavior.
  return {
    ...marker.getProperties(),
    reversed: marker.isReversed(),
    tailed: marker.hasTail(),
    invalidate: marker.getInvalidationStrategy(),
    exclusive: marker.isExclusive(),
  };
}

// Use the same bounded comparison to identify a local edit and a rewrite.
// The editor already skips its exact fallback for larger snapshots.
function changedRows(before, next) {
  if (before.length + next.length > 2 * 1024 * 1024) return null;
  if (Math.min(before.lineCount, next.lineCount) < MIN_REUSABLE_MARKERS) return null;
  const prefix = before.commonPrefixLength(next);
  if (prefix === before.length && prefix === next.length) return { local: true, identical: true };
  const suffix = before.commonSuffixLength(next, Math.min(before.length, next.length) - prefix);
  const first = before.positionAt(prefix).row;
  const end = before.positionAt(before.length - suffix);
  const nextEnd = next.positionAt(next.length - suffix);
  return { first, end, nextEnd, suffix, local: first === end.row && first === nextEnd.row };
}

// A large multi-file refresh can change thousands of lines in place with
// short islands of identical context. Replace each changed block once, only
// when no line in it could match elsewhere in the other snapshot. Otherwise
// leave alignment (including moves and sparse edits) to the editor.
function replaceAlignedBlocks(buffer, before, next, first, last, oldLines) {
  const previous = Array.from(before.lines(first, last + 1));
  const incoming = Array.from(next.lines(first, last + 1));
  const newLines = new Set(incoming);
  const edits = [];
  let changed = 0;
  for (let i = 0; i < previous.length;) {
    if (previous[i] === incoming[i]) {
      // lines() strips CRLF. A retained row must also have the same ending.
      const row = first + i++;
      if (
        row + 1 < before.lineCount &&
        before.lineStart(row + 1) - before.lineStart(row) !==
          next.lineStart(row + 1) - next.lineStart(row)
      )
        return false;
      continue;
    }
    const start = first + i;
    do {
      if (oldLines.has(incoming[i]) || newLines.has(previous[i])) return false;
      changed++;
      i++;
    } while (i < previous.length && previous[i] !== incoming[i]);
    const end = first + i - 1;
    const oldEnd = before.lineStart(end) + previous[i - 1].length;
    const newEnd = next.lineStart(end) + incoming[i - 1].length;
    // Keep the separator immediately before an unchanged row outside the edit.
    if (
      end + 1 < before.lineCount &&
      before.lineStart(end + 1) - oldEnd !== next.lineStart(end + 1) - newEnd
    )
      return false;
    edits.push({
      range: [
        [start, 0],
        [end, previous[i - 1].length],
      ],
      text: next.slice(next.lineStart(start), newEnd),
    });
  }
  if (edits.length < 64 || changed < 512 || changed < 2 * edits.length) return false;
  return buffer.setTextInIndependentRanges(edits);
}

// Bound both the alignment check and the independent edits by the same
// snapshot size and row limits as the single disjoint replacement.
function replaceDisjointLines(buffer, before, next, { first, end, nextEnd, suffix }) {
  if (Math.min(end.row, nextEnd.row) - first + 1 < 512) return false;
  if (Math.max(end.row, nextEnd.row) - first + 1 > 32768) return false;
  // An ordinary refresh often edits many rows with intact context between
  // them. Check the first interior row before indexing the entire patch.
  const [oldContext] = before.lines(first + 1, first + 2);
  const [newContext] = next.lines(first + 1, first + 2);
  if (oldContext === newContext) return false;
  const start = before.lineStart(first);
  const rows = new Set(before.lines(first, end.row + 1));
  for (const line of next.lines(first, nextEnd.row + 1)) {
    if (rows.has(line)) {
      return (
        end.row === nextEnd.row &&
        before.lineCount === next.lineCount &&
        replaceAlignedBlocks(buffer, before, next, first, end.row, rows)
      );
    }
  }
  // A common suffix may begin in the middle of a CRLF. Never let a clipped
  // buffer position change how many characters are kept.
  if (buffer.characterIndexForPosition(end) !== before.length - suffix) return false;
  buffer.setTextInRange([[first, 0], end], next.subtext(start, next.length - suffix), {
    normalizeLineEndings: false,
  });
  return true;
}

export default class PatchBuffer {
  constructor({ forDisplay = false } = {}) {
    // The repository owns the versions shown by a view. Keeping every
    // refresh in the editor undo stack retains old text and markers long
    // after their patch was released. Independent model copies keep undo.
    // A consumer can still request changes since a checkpoint on that view.
    this.buffer = new TextBuffer({ checkpointHistoryOnly: forDisplay });
    this.buffer.retain();
    this.constructionOwnerAvailable = true;
    this.wordDiffStats = null;

    this.layers = LAYER_NAMES.reduce((map, layerName) => {
      map[layerName] = this.buffer.addMarkerLayer();
      return map;
    }, {});
  }

  getBuffer() {
    return this.buffer;
  }

  // The first model takes the builder's retain; shared models acquire their own.
  acquire() {
    if (this.buffer.isDestroyed()) throw new Error("Cannot acquire a disposed patch buffer");
    if (this.constructionOwnerAvailable) this.constructionOwnerAvailable = false;
    else this.buffer.retain();
    const buffer = this.buffer;
    return new Disposable(() => {
      if (!buffer.isDestroyed()) buffer.release();
    });
  }

  dispose() {
    if (!this.constructionOwnerAvailable) return;
    this.constructionOwnerAvailable = false;
    if (!this.buffer.isDestroyed()) this.buffer.release();
  }

  isDisposed() {
    return this.buffer.isDestroyed();
  }

  getWordDiffStats() {
    return this.wordDiffStats;
  }

  getInsertionPoint() {
    return this.buffer.getEndPosition();
  }

  getLayer(layerName) {
    return this.layers[layerName];
  }

  findMarkers(layerName, ...args) {
    return this.layers[layerName].findMarkers(...args);
  }

  findAllMarkers(...args) {
    return LAYER_NAMES.reduce((arr, layerName) => {
      for (const marker of this.findMarkers(layerName, ...args)) arr.push(marker);
      return arr;
    }, []);
  }

  markPosition(layerName, ...args) {
    return this.layers[layerName].markPosition(...args);
  }

  markRange(layerName, ...args) {
    return this.layers[layerName].markRange(...args);
  }

  clearAllLayers() {
    for (const layerName of LAYER_NAMES) {
      this.layers[layerName].clear();
    }
  }

  createInserterAt(insertionPoint) {
    return new Inserter(this, Point.fromObject(insertionPoint));
  }

  createInserterAtEnd() {
    return new PatchAppender(this, this.getInsertionPoint());
  }

  createSubBuffer(rangeLike, options = {}) {
    const opts = {
      exclude: new Set(),
      ...options,
    };

    const range = Range.fromObject(rangeLike);
    const baseOffset = range.start.negate();
    const includedMarkersByLayer = LAYER_NAMES.reduce((map, layerName) => {
      map[layerName] = this.layers[layerName]
        .findMarkers({ intersectsRange: range })
        .filter((m) => !opts.exclude.has(m));
      return map;
    }, {});
    const markerMap = new Map();

    const subBuffer = new PatchBuffer();
    try {
      subBuffer
        .getBuffer()
        .setTextInRange(
          subBuffer.getBuffer().getRange(),
          this.buffer.getTextSnapshotInRange(range),
          { normalizeLineEndings: false },
        );

      for (const layerName of LAYER_NAMES) {
        for (const oldMarker of includedMarkersByLayer[layerName]) {
          const oldRange = oldMarker.getRange();

          const clippedStart = oldRange.start.isLessThanOrEqual(range.start)
            ? range.start
            : oldRange.start;
          const clippedEnd = oldRange.end.isGreaterThanOrEqual(range.end)
            ? range.end
            : oldRange.end;

          // Exclude non-empty markers that intersect *only* at the range start or end
          if (clippedStart.isEqual(clippedEnd) && !oldRange.start.isEqual(oldRange.end)) {
            continue;
          }

          const startOffset =
            clippedStart.row === range.start.row ? baseOffset : [baseOffset.row, 0];
          const endOffset = clippedEnd.row === range.start.row ? baseOffset : [baseOffset.row, 0];

          const newMarker = subBuffer.markRange(
            layerName,
            [clippedStart.translate(startOffset), clippedEnd.translate(endOffset)],
            markerOptions(oldMarker),
          );
          markerMap.set(oldMarker, newMarker);
        }
      }

      subBuffer.wordDiffStats = this.wordDiffStats;
      return { patchBuffer: subBuffer, markerMap };
    } catch (error) {
      subBuffer.dispose();
      throw error;
    }
  }

  extractPatchBuffer(rangeLike, options = {}) {
    const { patchBuffer: subBuffer, markerMap } = this.createSubBuffer(rangeLike, options);

    try {
      // The buffer clips a range at the start of CRLF. Git's payload includes
      // the CR, so a folded file must keep it when losing its separator.
      const { end } = Range.fromObject(rangeLike);
      if (
        end.column >= this.buffer.lineLengthForRow(end.row) &&
        this.buffer.lineEndingForRow(end.row) === "\r\n"
      )
        subBuffer.getBuffer().append("\r", { normalizeLineEndings: false });
      for (const oldMarker of markerMap.keys()) oldMarker.destroy();
      this.buffer.setTextInRange(rangeLike, "");
      return { patchBuffer: subBuffer, markerMap };
    } catch (error) {
      subBuffer.dispose();
      throw error;
    }
  }

  deleteLastNewline() {
    const last = this.buffer.getLastRow();
    if (last > 0 && this.buffer.lineLengthForRow(last) === 0) {
      // Only LF separates Git records. Keep any CR belonging to the final one.
      const crlf = this.buffer.lineEndingForRow(last - 1) === "\r\n";
      this.buffer.deleteRow(last);
      if (crlf) this.buffer.append("\r", { normalizeLineEndings: false });
    }

    return this;
  }

  adopt(original) {
    const markerMap = new Map();
    if (original === this) return markerMap;
    // A mounted layer subscriber must see the complete replacement once, rather
    // than rescanning its growing marker index after every inserted marker.
    this.buffer.batchMarkerLayerUpdates(() => {
      const before = this.buffer.getTextSnapshot();
      const next = original.getBuffer().getTextSnapshot();
      const rows = changedRows(before, next);
      // Tracking thousands of old markers through a dense rewrite costs more
      // than replacing them. A single edited row can leave most layers intact.
      const local = rows?.local;
      if (local) {
        for (const layer of Object.values(this.layers)) {
          if (layer.getMarkerCount() < MIN_REUSABLE_MARKERS || layer.getRangeTracker())
            layer.clear();
        }
      } else this.clearAllLayers();
      // Preserve unchanged screen lines and editor-owned markers while adopting
      // Git's new snapshot, rather than replacing the entire displayed diff.
      const replaced = rows && !local && replaceDisjointLines(this.buffer, before, next, rows);
      if (!replaced && !rows?.identical) this.buffer.setTextViaDiff(next);
      for (const layerName of LAYER_NAMES) {
        const layer = this.layers[layerName];
        const incoming = original.getLayer(layerName).getMarkers();
        if (local && layer.getMarkerCount()) {
          // Compare after the native edit has moved the ranges. Match the
          // complete layer, including marker properties and tracking options.
          const current = layer.getMarkers();
          if (
            current.length === incoming.length &&
            current.every((marker, i) => marker.isValid() && marker.isEqual(incoming[i]))
          ) {
            for (let i = 0; i < incoming.length; i++) markerMap.set(incoming[i], current[i]);
            continue;
          }
          layer.clear();
        }
        for (const originalMarker of incoming) {
          const newMarker = this.markRange(
            layerName,
            originalMarker.getRange(),
            markerOptions(originalMarker),
          );
          markerMap.set(originalMarker, newMarker);
        }
      }
    });
    this.wordDiffStats = original.wordDiffStats;
    return markerMap;
  }

  /* istanbul ignore next */
  inspect(opts = {}) {
    /* istanbul ignore next */
    const options = {
      layerNames: LAYER_NAMES,
      ...opts,
    };

    let inspectString = "";

    const increasingMarkers = [];
    for (const layerName of options.layerNames) {
      for (const marker of this.findMarkers(layerName, {})) {
        increasingMarkers.push({
          layerName,
          point: marker.getRange().start,
          start: true,
          id: marker.id,
        });
        increasingMarkers.push({
          layerName,
          point: marker.getRange().end,
          end: true,
          id: marker.id,
        });
      }
    }
    increasingMarkers.sort((a, b) => {
      const cmp = a.point.compare(b.point);
      if (cmp !== 0) {
        return cmp;
      } else if (a.start && b.start) {
        return 0;
      } else if (a.start && !b.start) {
        return -1;
      } else if (!a.start && b.start) {
        return 1;
      } else {
        return 0;
      }
    });

    let inspectPoint = Point.fromObject([0, 0]);
    for (const marker of increasingMarkers) {
      if (!marker.point.isEqual(inspectPoint)) {
        inspectString += inspect(this.buffer.getTextInRange([inspectPoint, marker.point])) + "\n";
      }

      if (marker.start) {
        inspectString += `  start ${marker.layerName}@${marker.id}\n`;
      } else if (marker.end) {
        inspectString += `  end ${marker.layerName}@${marker.id}\n`;
      }

      inspectPoint = marker.point;
    }

    return inspectString;
  }
}

class Inserter {
  constructor(patchBuffer, insertionPoint) {
    const clipped = patchBuffer.getBuffer().clipPosition(insertionPoint);

    this.patchBuffer = patchBuffer;
    this.startPoint = clipped.copy();
    this.insertionPoint = clipped.copy();
    this.markerBlueprints = [];
    this.markerMapCallbacks = [];

    this.markersBefore = new Set();
    this.markersAfter = new Set();
  }

  keepBefore(markers) {
    for (const marker of markers) {
      if (marker.getRange().end.isEqual(this.startPoint)) {
        this.markersBefore.add(marker);
      }
    }
    return this;
  }

  keepAfter(markers) {
    for (const marker of markers) {
      if (marker.getRange().start.isEqual(this.startPoint)) {
        this.markersAfter.add(marker);
      }
    }
    return this;
  }

  markWhile(layerName, block, markerOpts) {
    const start = this.insertionPoint.copy();
    block();
    const end = this.insertionPoint.copy();
    this.markerBlueprints.push({ layerName, range: new Range(start, end), markerOpts });
    return this;
  }

  insert(text) {
    const insertedRange = this.patchBuffer
      .getBuffer()
      .insert(this.insertionPoint, text, { normalizeLineEndings: false });
    this.insertionPoint = insertedRange.end;
    return this;
  }

  insertMarked(text, layerName, markerOpts) {
    return this.markWhile(layerName, () => this.insert(text), markerOpts);
  }

  insertPatchBuffer(subPatchBuffer, opts) {
    const baseOffset = this.insertionPoint.copy();
    this.insert(subPatchBuffer.getBuffer().getTextSnapshot());

    const subMarkerMap = new Map();
    for (const layerName of LAYER_NAMES) {
      for (const oldMarker of subPatchBuffer.findMarkers(layerName, {})) {
        const startOffset = oldMarker.getRange().start.row === 0 ? baseOffset : [baseOffset.row, 0];
        const endOffset = oldMarker.getRange().end.row === 0 ? baseOffset : [baseOffset.row, 0];

        const range = oldMarker.getRange().translate(startOffset, endOffset);
        const markerOpts = {
          ...markerOptions(oldMarker),
          callback: (newMarker) => {
            subMarkerMap.set(oldMarker, newMarker);
          },
        };
        this.markerBlueprints.push({ layerName, range, markerOpts });
      }
    }

    this.markerMapCallbacks.push({ markerMap: subMarkerMap, callback: opts.callback });

    return this;
  }

  apply() {
    for (const { layerName, range, markerOpts } of this.markerBlueprints) {
      const { callback, ...options } = markerOpts;
      const marker = this.patchBuffer.markRange(layerName, range, options);
      if (callback) {
        callback(marker);
      }
    }

    for (const { markerMap, callback } of this.markerMapCallbacks) {
      callback(markerMap);
    }

    for (const beforeMarker of this.markersBefore) {
      const isEmpty = beforeMarker.getRange().isEmpty();

      if (!beforeMarker.isReversed()) {
        beforeMarker.setHeadPosition(this.startPoint);
        if (isEmpty) {
          beforeMarker.setTailPosition(this.startPoint);
        }
      } else {
        beforeMarker.setTailPosition(this.startPoint);
        if (isEmpty) {
          beforeMarker.setHeadPosition(this.startPoint);
        }
      }
    }

    for (const afterMarker of this.markersAfter) {
      const isEmpty = afterMarker.getRange().isEmpty();

      if (!afterMarker.isReversed()) {
        afterMarker.setTailPosition(this.insertionPoint);
        if (isEmpty) {
          afterMarker.setHeadPosition(this.insertionPoint);
        }
      } else {
        afterMarker.setHeadPosition(this.insertionPoint);
        if (isEmpty) {
          afterMarker.setTailPosition(this.insertionPoint);
        }
      }
    }
  }
}

// Patch construction appends strings and only installs its markers in apply().
// Accumulate short regions and separators so each one doesn't start its own
// buffer transaction. Keep large strings out of the temporary batch.
class PatchAppender extends Inserter {
  pending = "";

  insert(text) {
    if (typeof text !== "string" || this.pending.length + text.length > 64 * 1024) {
      this.flush();
      return super.insert(text);
    }
    this.pending += text;
    // Range.fromText treats a lone CR as a line break. A Git record can
    // contain literal CRs, including one just before the next insertion's LF.
    const end = this.insertionPoint.copy();
    let start = 0;
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", start)) {
      end.row++;
      end.column = 0;
      start = i + 1;
    }
    end.column += text.length - start;
    this.insertionPoint = end;
    return this;
  }

  flush() {
    if (this.pending) {
      this.patchBuffer.getBuffer().append(this.pending, { normalizeLineEndings: false });
      this.pending = "";
    }
  }

  apply() {
    // Let layer observers inspect the completed regions once, after the last
    // text chunk and its individual marker callbacks have both been applied.
    this.patchBuffer.getBuffer().batchMarkerLayerUpdates(() => {
      this.flush();
      super.apply();
    });
  }
}
