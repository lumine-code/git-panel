import { Range, Disposable } from "lumine";
import { joinSources } from "../../text-source.js";
import { assertPatchLength } from "../../patch-text.js";

import PatchBuffer, { WORD_ADDITION_LAYER, WORD_DELETION_LAYER } from "./patch-buffer.js";
import Hunk from "./hunk.js";
import Patch from "./patch.js";
import { createWordDiffStats, wordDiff } from "./word-diff.js";

export default class MultiFilePatch {
  static createNull() {
    return new this({ patchBuffer: new PatchBuffer(), filePatches: [] });
  }

  constructor({ patchBuffer, filePatches, populateWords = true, forAdoption = false }) {
    // Repository updates can return the same snapshot. Folding and replacing
    // its backing buffer also change the display without changing its identity.
    this.renderVersion = 0;
    this.patchBuffer = patchBuffer;
    this.awaitingAdoption = forAdoption;
    this.filePatches = filePatches;
    this.fileIndices = new WeakMap(filePatches.map((file, index) => [file, index]));
    this.references = 1;
    this.creationOwnerReleased = false;
    this.bufferLease = patchBuffer.acquire();
    this.filePatchLeases = [];

    this.filePatchesByMarker = new Map();
    this.filePatchesByPath = new Map();
    this.hunksByMarker = new Map();

    // Store each file patch's ordered hunk end rows in the original diff output.
    this.diffRowOffsetIndices = new Map();

    try {
      for (const filePatch of this.filePatches) this.filePatchLeases.push(filePatch.acquire());
      for (const filePatch of this.filePatches) {
        this.filePatchesByPath.set(filePatch.getKey(), filePatch);
        this.filePatchesByMarker.set(filePatch.getMarker(), filePatch);

        this.populateDiffRowOffsetIndices(filePatch);
      }
      if (populateWords) this.populateWordDiffs();
      else if (!forAdoption) this.refreshWordDiffStats();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  retain() {
    if (this.isDisposed()) throw new Error("Cannot retain a disposed multi-file patch");
    this.references++;
    return new Disposable(() => this.releaseReference());
  }

  dispose() {
    if (this.creationOwnerReleased) return;
    this.creationOwnerReleased = true;
    this.releaseReference();
  }

  isDisposed() {
    return this.references === 0;
  }

  releaseReference() {
    if (this.references === 0 || --this.references !== 0) return;
    for (const lease of this.filePatchLeases) lease.dispose();
    this.filePatchLeases = [];
    this.bufferLease.dispose();
    this.filePatches = [];
    this.filePatchesByMarker.clear();
    this.filePatchesByPath.clear();
    this.hunksByMarker.clear();
    this.diffRowOffsetIndices.clear();
  }

  clone(opts = {}) {
    if (this.isDisposed()) throw new Error("Cannot clone a disposed multi-file patch");
    if (opts.patchBuffer && opts.patchBuffer !== this.patchBuffer) {
      return new this.constructor({
        patchBuffer: opts.patchBuffer,
        filePatches:
          opts.filePatches ?? this.getFilePatches().map((filePatch) => filePatch.clone()),
      });
    }
    // A replacement only reads the cached markers until adoptBuffer maps the
    // cloned descriptors onto the editor's existing layers. Other copies own
    // independent markers immediately. Neither case needs a clipped subrange.
    const forAdoption = opts.forAdoption && !opts.filePatches;
    const patchBuffer = forAdoption
      ? this.patchBuffer
      : new PatchBuffer({ forDisplay: opts.forDisplay });
    const filePatches = [];
    try {
      const markerMap = forAdoption ? null : patchBuffer.adopt(this.patchBuffer);
      for (const original of opts.filePatches ?? this.getFilePatches()) {
        const filePatch = original.clone();
        filePatches.push(filePatch);
        if (markerMap) filePatch.updateMarkers(markerMap);
      }
      return new this.constructor({
        patchBuffer,
        filePatches,
        populateWords: opts.filePatches !== undefined,
        forAdoption,
      });
    } finally {
      for (const filePatch of filePatches) filePatch.dispose();
      if (!forAdoption) patchBuffer.dispose();
    }
  }

  getPatchBuffer() {
    return this.patchBuffer;
  }

  getBuffer() {
    return this.getPatchBuffer().getBuffer();
  }

  getWordDiffStats() {
    return this.patchBuffer.getWordDiffStats();
  }

  populateWordDiffs() {
    wordDiff.populateWordDiffs(
      this.patchBuffer,
      this.filePatches.flatMap((filePatch) => filePatch.getHunks()),
    );
    this.refreshWordDiffStats();
    this.renderVersion++;
  }

  refreshWordDiffStats() {
    const summaries = this.filePatches.flatMap((file) =>
      file
        .getHunks()
        .map((hunk) => hunk.wordDiffStats)
        .filter(Boolean),
    );
    const stats = createWordDiffStats();
    for (const summary of summaries) {
      for (const key of [
        "pairedLines",
        "detailedPairs",
        "omittedPairs",
        "unchangedPairs",
        "elapsedMs",
      ])
        stats[key] += summary[key];
      for (const key of Object.keys(stats.reasons)) stats.reasons[key] += summary.reasons[key];
    }
    this.patchBuffer.wordDiffStats = stats;
  }

  getPatchLayer() {
    return this.getPatchBuffer().getLayer("patch");
  }

  getHunkLayer() {
    return this.getPatchBuffer().getLayer("hunk");
  }

  getUnchangedLayer() {
    return this.getPatchBuffer().getLayer("unchanged");
  }

  getAdditionLayer() {
    return this.getPatchBuffer().getLayer("addition");
  }

  getDeletionLayer() {
    return this.getPatchBuffer().getLayer("deletion");
  }

  getWordAdditionLayer() {
    return this.getPatchBuffer().getLayer(WORD_ADDITION_LAYER);
  }

  getWordDeletionLayer() {
    return this.getPatchBuffer().getLayer(WORD_DELETION_LAYER);
  }

  getNoNewlineLayer() {
    return this.getPatchBuffer().getLayer("nonewline");
  }

  getFilePatches() {
    return this.filePatches;
  }

  getPatchForPath(path) {
    return this.filePatchesByPath.get(path);
  }

  getPathSet() {
    return this.getFilePatches().reduce((pathSet, filePatch) => {
      for (const file of [filePatch.getOldFile(), filePatch.getNewFile()]) {
        if (file.isPresent()) {
          pathSet.add(file.getPath());
        }
      }
      return pathSet;
    }, new Set());
  }

  getFilePatchAt(bufferRow) {
    if (bufferRow < 0 || bufferRow > this.patchBuffer.getBuffer().getLastRow()) {
      return undefined;
    }
    const markers = this.patchBuffer.findMarkers("patch", { intersectsRow: bufferRow });
    // A collapsed header can share a row with the next file's first hunk.
    const marker =
      markers.length > 1
        ? markers.find((m) => this.filePatchesByMarker.get(m)?.getHunks().length)
        : markers[0];
    return this.filePatchesByMarker.get(marker ?? markers[0]);
  }

  getHunkAt(bufferRow) {
    if (bufferRow < 0) {
      return undefined;
    }
    const [marker] = this.patchBuffer.findMarkers("hunk", { intersectsRow: bufferRow });
    return this.hunksByMarker.get(marker);
  }

  getStagePatchForLines(selectedLineSet) {
    return this.buildLinePatch(selectedLineSet, "buildStagePatchForLines");
  }

  getStagePatchForHunk(hunk) {
    return this.getStagePatchForLines(new Set(hunk.getBufferRows()));
  }

  getUnstagePatchForLines(selectedLineSet) {
    return this.buildLinePatch(selectedLineSet, "buildUnstagePatchForLines");
  }

  buildLinePatch(selectedLineSet, method) {
    const nextPatchBuffer = new PatchBuffer();
    const filePatches = [];
    try {
      // Whole-file additions and deletions compare the selected line count
      // with their own size. Keep canonical row numbers, partitioned by file.
      const sorted = [...selectedLineSet].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length;) {
        const file = this.getFilePatchAt(sorted[i]);
        const rows = new Set([sorted[i++]]);
        while (i < sorted.length && file.containsRow(sorted[i])) rows.add(sorted[i++]);
        filePatches.push(file[method](this.getBuffer(), nextPatchBuffer, rows));
      }
      return this.clone({ patchBuffer: nextPatchBuffer, filePatches });
    } finally {
      for (const file of filePatches) file.dispose();
      nextPatchBuffer.dispose();
    }
  }

  getUnstagePatchForHunk(hunk) {
    return this.getUnstagePatchForLines(new Set(hunk.getBufferRows()));
  }

  getMaxSelectionIndex(selectedRows) {
    if (selectedRows.size === 0) {
      return 0;
    }

    let lastMax = -Infinity;
    for (const row of selectedRows) lastMax = Math.max(lastMax, row);

    let selectionIndex = 0;
    // counts unselected lines in changed regions from the old patch
    // until we get to the bottom-most selected line from the old patch (lastMax).
    patchLoop: for (const filePatch of this.getFilePatches()) {
      for (const hunk of filePatch.getHunks()) {
        for (const change of hunk.getChanges()) {
          for (const { intersection, gap } of change.intersectRows(selectedRows, true)) {
            // Only include a partial range if this intersection includes the last selected buffer row.
            const includesMax = intersection.intersectsRow(lastMax);
            const delta = includesMax
              ? lastMax - intersection.start.row + 1
              : intersection.getRowCount();

            if (gap) {
              // Range of unselected changes.
              selectionIndex += delta;
            }

            if (includesMax) {
              break patchLoop;
            }
          }
        }
      }
    }

    return selectionIndex;
  }

  getSelectionRangeForIndex(selectionIndex) {
    // Iterate over changed lines in this patch in order to find the
    // new row to be selected based on the last selection index.
    // As we walk through the changed lines, we whittle down the
    // remaining lines until we reach the row that corresponds to the
    // last selected index.

    let selectionRow = 0;
    let remainingChangedLines = selectionIndex;

    let foundRow = false;
    let lastChangedRow = 0;

    patchLoop: for (const filePatch of this.getFilePatches()) {
      for (const hunk of filePatch.getHunks()) {
        for (const change of hunk.getChanges()) {
          if (remainingChangedLines < change.bufferRowCount()) {
            selectionRow = change.getStartBufferRow() + remainingChangedLines;
            foundRow = true;
            break patchLoop;
          } else {
            remainingChangedLines -= change.bufferRowCount();
            lastChangedRow = change.getEndBufferRow();
          }
        }
      }
    }

    // If we never got to the last selected index, that means it is
    // no longer present in the new patch (ie. we staged the last line of the file).
    // In this case we want the next selected line to be the last changed row in the file
    if (!foundRow) {
      selectionRow = lastChangedRow;
    }

    return Range.fromObject([
      [selectionRow, 0],
      [selectionRow, Infinity],
    ]);
  }

  isDiffRowOffsetIndexEmpty(filePatchPath) {
    const diffRowOffsetIndex = this.diffRowOffsetIndices.get(filePatchPath);
    return diffRowOffsetIndex.hunkEndRows.length === 0;
  }

  populateDiffRowOffsetIndices(filePatch) {
    let diffRow = 1;
    const hunkEndRows = [];
    const index = {
      filePatch,
      hunkEndRows,
    };
    this.diffRowOffsetIndices.set(filePatch.getKey(), index);

    for (const hunk of filePatch.getHunks()) {
      this.hunksByMarker.set(hunk.getMarker(), hunk);
      if (hunk.sourceRows) {
        index.displayRows ??= new Map();
        for (const [display, source] of hunk.sourceRows)
          index.displayRows.set(diffRow + source, diffRow + display);
      }

      // Advance past the hunk body
      diffRow += hunk.bufferRowCount();
      hunkEndRows.push(diffRow);

      // Advance past the next hunk header
      diffRow++;
    }
  }

  adoptBuffer(nextPatchBuffer) {
    if (this.isDisposed()) throw new Error("Cannot adopt into a disposed multi-file patch");
    if (nextPatchBuffer === this.patchBuffer) return;
    const nextLease = nextPatchBuffer.acquire();
    let markerMap;
    try {
      markerMap = nextPatchBuffer.adopt(this.patchBuffer);
    } catch (error) {
      nextLease.dispose();
      throw error;
    }

    this.filePatchesByMarker.clear();
    this.hunksByMarker.clear();

    for (const filePatch of this.getFilePatches()) {
      filePatch.updateMarkers(markerMap);
      this.filePatchesByMarker.set(filePatch.getMarker(), filePatch);

      for (const hunk of filePatch.getHunks()) {
        this.hunksByMarker.set(hunk.getMarker(), hunk);
      }
    }

    const previousLease = this.bufferLease;
    this.patchBuffer = nextPatchBuffer;
    this.awaitingAdoption = false;
    this.bufferLease = nextLease;
    this.renderVersion++;
    previousLease.dispose();
  }

  /*
   * Efficiently locate the FilePatch instances that contain at least one row from a Set.
   */
  getFilePatchesContaining(rowSet) {
    const sortedRowSet = Array.from(rowSet);
    sortedRowSet.sort((a, b) => a - b);

    const filePatches = [];
    let lastFilePatch = null;
    for (const row of sortedRowSet) {
      // Because the rows are sorted, consecutive rows will almost certainly belong to the same patch, so we can save
      // many avoidable marker index lookups by comparing with the last.
      if (lastFilePatch && lastFilePatch.containsRow(row)) {
        continue;
      }

      lastFilePatch = this.getFilePatchAt(row);
      filePatches.push(lastFilePatch);
    }

    return filePatches;
  }

  anyPresent() {
    return this.patchBuffer !== null && this.filePatches.some((fp) => fp.isPresent());
  }

  didAnyChangeExecutableMode() {
    for (const filePatch of this.getFilePatches()) {
      if (filePatch.didChangeExecutableMode()) {
        return true;
      }
    }
    return false;
  }

  anyHaveTypechange() {
    return this.getFilePatches().some((fp) => fp.hasTypechange());
  }

  getMaxLineNumberWidth() {
    return this.getFilePatches().reduce((maxWidth, filePatch) => {
      const width = filePatch.getMaxLineNumberWidth();
      return maxWidth >= width ? maxWidth : width;
    }, 0);
  }

  spansMultipleFiles(rows) {
    let lastFilePatch = null;
    for (const row of rows) {
      if (lastFilePatch) {
        if (lastFilePatch.containsRow(row)) {
          continue;
        }

        return true;
      } else {
        lastFilePatch = this.getFilePatchAt(row);
      }
    }
    return false;
  }

  collapseFilePatch(filePatch) {
    this.setFilesExpanded([filePatch], false);
  }

  expandFilePatch(filePatch) {
    this.setFilesExpanded([filePatch], true);
  }

  setFilesExpanded(files, expanded) {
    if (this.isDisposed()) return;
    // A view can request a different fold state while a refresh is pending.
    // Detach before editing the snapshot, never splice into the cache.
    if (this.awaitingAdoption) this.adoptBuffer(new PatchBuffer());
    this.getBuffer().batchMarkerLayerUpdates(() => {
      for (const file of files) {
        const status = file.getRenderStatus();
        if (expanded ? status.isExpandable() : status.isVisible())
          this.setFileExpanded(file, expanded);
      }
    });
    this.refreshWordDiffStats();
  }

  setFileExpanded(filePatch, expanded) {
    const index = this.fileIndices.get(filePatch);
    if (index == null || this.isDisposed()) return;

    this.filePatchesByMarker.delete(filePatch.getMarker());
    for (const hunk of filePatch.getHunks()) {
      this.hunksByMarker.delete(hunk.getMarker());
    }

    const before = this.getMarkersBefore(index);
    const after = this.getMarkersAfter(index);

    if (expanded) filePatch.triggerExpandIn(this.patchBuffer, { before, after });
    else filePatch.triggerCollapseIn(this.patchBuffer, { before, after });

    this.filePatchesByMarker.set(filePatch.getMarker(), filePatch);
    this.populateDiffRowOffsetIndices(filePatch);
    this.renderVersion++;
  }

  getMarkersBefore(filePatchIndex) {
    const before = [];
    let beforeIndex = filePatchIndex - 1;
    while (beforeIndex >= 0) {
      const beforeFilePatch = this.filePatches[beforeIndex];
      before.push(...beforeFilePatch.getEndingMarkers());

      if (!beforeFilePatch.getMarker().getRange().isEmpty()) {
        break;
      }
      beforeIndex--;
    }
    return before;
  }

  getMarkersAfter(filePatchIndex) {
    const after = [];
    let afterIndex = filePatchIndex + 1;
    while (afterIndex < this.filePatches.length) {
      const afterFilePatch = this.filePatches[afterIndex];
      after.push(...afterFilePatch.getStartingMarkers());

      if (!afterFilePatch.getMarker().getRange().isEmpty()) {
        break;
      }
      afterIndex++;
    }
    return after;
  }

  isPatchVisible = (filePatchPath) => {
    const patch = this.filePatchesByPath.get(filePatchPath);
    if (!patch) {
      return false;
    }
    return patch.getRenderStatus().isVisible();
  };

  getBufferRowForDiffPosition = (fileName, diffRow) => {
    const offsetIndex = this.diffRowOffsetIndices.get(fileName);
    if (!offsetIndex) {
      console.error("Attempt to compute buffer row for invalid diff position: file not included", {
        fileName,
        diffRow,
        validFileNames: Array.from(this.diffRowOffsetIndices.keys()),
      });
      return null;
    }
    const { filePatch, hunkEndRows } = offsetIndex;

    // Find the first hunk end at or after the requested diff row.
    let first = 0;
    let last = hunkEndRows.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (hunkEndRows[middle] < diffRow) first = middle + 1;
      else last = middle;
    }

    if (first === hunkEndRows.length) {
      console.error(
        "Attempt to compute buffer row for invalid diff position: diff row out of range",
        {
          fileName,
          diffRow,
        },
      );
      return null;
    }
    // The buffer omits one header row for each hunk through the matching hunk.
    // The marker follows folds in preceding files without rebuilding every index.
    const startBufferRow = filePatch.getStartRange().start.row;
    return startBufferRow + (offsetIndex.displayRows?.get(diffRow) ?? diffRow) - (first + 1);
  };

  getPreviewPatchBuffer(fileName, diffRow, maxRowCount) {
    const bufferRow = this.getBufferRowForDiffPosition(fileName, diffRow);
    if (bufferRow === null) {
      return new PatchBuffer();
    }

    const filePatch = this.getFilePatchAt(bufferRow);
    const filePatchIndex = this.filePatches.indexOf(filePatch);
    const hunk = this.getHunkAt(bufferRow);

    const previewStartRow = Math.max(bufferRow - maxRowCount + 1, hunk.getRange().start.row);
    const previewEndRow = bufferRow;

    const before = this.getMarkersBefore(filePatchIndex);
    const after = this.getMarkersAfter(filePatchIndex);
    const exclude = new Set([...before, ...after]);

    return this.patchBuffer.createSubBuffer(
      [
        [previewStartRow, 0],
        [previewEndRow, Infinity],
      ],
      { exclude },
    ).patchBuffer;
  }

  // Inline previews own their clipped descriptors and markers, so their source
  // snapshot can be released while either diff layout still displays them.
  createPreviewPatch(fileName, diffRow, maxRowCount) {
    if (this.isDisposed()) throw new Error("Cannot preview a disposed multi-file patch");
    const originalFile = this.getPatchForPath(fileName);
    if (!originalFile || !Number.isInteger(diffRow) || diffRow < 1 || !(maxRowCount > 0))
      return this.constructor.createNull();
    const bufferRow = this.getBufferRowForDiffPosition(fileName, diffRow);
    const originalHunk = bufferRow === null ? null : this.getHunkAt(bufferRow);
    if (!originalHunk || !originalFile.getHunks().includes(originalHunk))
      return this.constructor.createNull();
    const startRow = Math.max(
      bufferRow - Math.ceil(maxRowCount) + 1,
      originalHunk.getRange().start.row,
    );
    const range = new Range([startRow, 0], [bufferRow, Infinity]);
    const included = new Set([
      originalFile.getMarker(),
      originalHunk.getMarker(),
      ...originalHunk.getRegions().map((region) => region.getMarker()),
    ]);
    const exclude = new Set();
    for (const layer of ["patch", "hunk", "unchanged", "addition", "deletion", "nonewline"])
      for (const marker of this.patchBuffer.getLayer(layer).getMarkers())
        if (!included.has(marker)) exclude.add(marker);
    const { patchBuffer, markerMap } = this.patchBuffer.createSubBuffer(range, { exclude });
    let filePatch;
    try {
      const markerFor = (original, layer, markerRange) =>
        markerMap.get(original) ||
        patchBuffer.markRange(layer, markerRange, {
          ...original.getProperties(),
          reversed: original.isReversed(),
          tailed: original.hasTail(),
          invalidate: original.getInvalidationStrategy(),
          exclusive: original.isExclusive(),
        });
      const regions = originalHunk
        .getRegions()
        .filter(
          (region) =>
            region.getStartBufferRow() <= bufferRow && region.getEndBufferRow() >= startRow,
        )
        .map((region) => {
          // A preview of an empty final line has a zero-width range. The
          // sub-buffer excludes boundary-only intersections, but that row
          // still needs its own addition/deletion and structural markers.
          const clippedRange = [
            [Math.max(startRow, region.getStartBufferRow()) - startRow, 0],
            [Math.min(bufferRow, region.getEndBufferRow()) - startRow, Infinity],
          ];
          return new region.constructor(
            markerFor(region.getMarker(), region.constructor.layerName, clippedRange),
          );
        });
      const wholeRange = [[0, 0], patchBuffer.getBuffer().getEndPosition()];
      let oldStartRow = originalHunk.getOldStartRow();
      let newStartRow = originalHunk.getNewStartRow();
      for (const region of originalHunk.getRegions()) {
        const skipped = Math.max(
          0,
          Math.min(startRow, region.getEndBufferRow() + 1) - region.getStartBufferRow(),
        );
        if (region.isUnchanged() || region.isDeletion()) oldStartRow += skipped;
        if (region.isUnchanged() || region.isAddition()) newStartRow += skipped;
      }
      const hunk = new Hunk({
        oldStartRow,
        newStartRow,
        oldRowCount: regions.reduce(
          (count, region) =>
            count + (region.isUnchanged() || region.isDeletion() ? region.bufferRowCount() : 0),
          0,
        ),
        newRowCount: regions.reduce(
          (count, region) =>
            count + (region.isUnchanged() || region.isAddition() ? region.bufferRowCount() : 0),
          0,
        ),
        sectionHeading: originalHunk.getSectionHeading(),
        marker: markerFor(originalHunk.getMarker(), "hunk", wholeRange),
        regions,
      });
      if (originalHunk.wordDiffStats)
        hunk.wordDiffStats = {
          ...originalHunk.wordDiffStats,
          reasons: { ...originalHunk.wordDiffStats.reasons },
        };
      filePatch = originalFile.clone({
        oldFile: originalFile.getOldFile().clone(),
        newFile: originalFile.getNewFile().clone(),
        patch: new Patch({
          status: originalFile.getStatus(),
          hunks: [hunk],
          marker: markerFor(originalFile.getMarker(), "patch", wholeRange),
        }),
        rawPatches: null,
      });
      return new this.constructor({ patchBuffer, filePatches: [filePatch], populateWords: false });
    } finally {
      filePatch?.dispose();
      patchBuffer.dispose();
    }
  }

  /*
   * Construct an apply-able patch String.
   */
  toString() {
    assertPatchLength(
      this.filePatches.reduce(
        (length, patch) => length + patch.getTextLengthIn(this.getBuffer()),
        1,
      ),
    );
    return joinSources([
      ...this.filePatches.map((patch) => patch.toTextSourceIn(this.getBuffer())),
      "\n",
    ]).toString();
  }

  /*
   * Construct a string of diagnostic information useful for debugging.
   */
  /* istanbul ignore next */
  inspect() {
    let inspectString = "(MultiFilePatch";
    inspectString += ` filePatchesByMarker=(${Array.from(this.filePatchesByMarker.keys(), (m) => m.id).join(", ")})`;
    inspectString += ` hunksByMarker=(${Array.from(this.hunksByMarker.keys(), (m) => m.id).join(", ")})\n`;
    for (const filePatch of this.filePatches) {
      inspectString += filePatch.inspect({ indent: 2 });
    }
    inspectString += ")\n";
    return inspectString;
  }

  /* istanbul ignore next */
  isEqual(other) {
    return this.toString() === other.toString();
  }
}
