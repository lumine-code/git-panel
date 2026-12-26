/** @babel */
import { joinSources } from "../../text-source.js";
import { assertPatchLength } from "../../patch-text.js";
export default class Hunk {
  static layerName = "hunk";

  constructor({
    oldStartRow,
    newStartRow,
    oldRowCount,
    newRowCount,
    sectionHeading,
    sourceRows,
    marker,
    regions,
  }) {
    this.oldStartRow = oldStartRow;
    this.newStartRow = newStartRow;
    this.oldRowCount = oldRowCount;
    this.newRowCount = newRowCount;
    this.sectionHeading = sectionHeading;
    this.sourceRows = sourceRows;

    this.marker = marker;
    this.regions = regions;
  }

  getOldStartRow() {
    return this.oldStartRow;
  }

  getNewStartRow() {
    return this.newStartRow;
  }

  getOldRowCount() {
    return this.oldRowCount;
  }

  getNewRowCount() {
    return this.newRowCount;
  }

  getHeader() {
    return `@@ -${this.oldStartRow},${this.oldRowCount} +${this.newStartRow},${this.newRowCount} @@`;
  }

  getSectionHeading() {
    return this.sectionHeading;
  }

  getSummary() {
    return {
      oldStartRow: this.oldStartRow,
      newStartRow: this.newStartRow,
      oldRowCount: this.oldRowCount,
      newRowCount: this.newRowCount,
      sectionHeading: this.sectionHeading,
    };
  }

  getRegions() {
    return this.regions;
  }

  clone() {
    const result = new this.constructor({
      oldStartRow: this.oldStartRow,
      newStartRow: this.newStartRow,
      oldRowCount: this.oldRowCount,
      newRowCount: this.newRowCount,
      sectionHeading: this.sectionHeading,
      sourceRows: this.sourceRows,
      marker: this.marker,
      regions: this.regions.map((region) => new region.constructor(region.getMarker())),
    });
    result.wordDiffStats = this.wordDiffStats;
    return result;
  }

  getChanges() {
    return this.regions.filter((change) => change.isChange());
  }

  getMarker() {
    return this.marker;
  }

  getRange() {
    return this.getMarker().getRange();
  }

  getBufferRows() {
    return this.getRange().getRows();
  }

  bufferRowCount() {
    return this.getRange().getRowCount();
  }

  includesBufferRow(row) {
    return this.getRange().intersectsRow(row);
  }

  // Extend the index only as far as the visible row or requested source line.
  // Relative offsets survive folding an earlier file. A no-newline annotation
  // advances the patch row without consuming either source line.
  lineIndex(origin, field, target) {
    const index = (this.sourceLines ??= {
      old: [],
      current: [],
      nextRegion: 0,
      end: 0,
      oldLine: this.oldStartRow,
      newLine: this.newStartRow,
    });
    while (index.nextRegion < this.regions.length && index[field] <= target) {
      const region = this.regions[index.nextRegion++];
      const range = region.getRange();
      const row = range.start.row - origin;
      const length = range.getRowCount();
      index.end = row + length;
      if (region.isDeletion() || region.isUnchanged()) {
        index.old.push({ row, length, line: index.oldLine });
        index.oldLine += length;
      }
      if (region.isAddition() || region.isUnchanged()) {
        index.current.push({ row, length, line: index.newLine });
        index.newLine += length;
      }
    }
    return index;
  }

  getOldRowAt(row) {
    const origin = this.getRange().start.row;
    return lineAt(this.lineIndex(origin, "end", row - origin).old, row - origin);
  }

  getNewRowAt(row) {
    const origin = this.getRange().start.row;
    return lineAt(this.lineIndex(origin, "end", row - origin).current, row - origin);
  }

  // Opening a deletion uses the insertion point after the last surviving line.
  getInsertionLineAt(row) {
    const origin = this.getRange().start.row;
    const runs = this.lineIndex(origin, "end", row - origin).current;
    const run = precedingRun(runs, "row", row - origin);
    return run ? run.line + run.length : this.newStartRow;
  }

  closestNewLine(line) {
    const origin = this.getRange().start.row;
    const runs = this.lineIndex(origin, "newLine", Math.max(line, this.newStartRow)).current;
    if (!runs.length) return null;
    const run = precedingRun(runs, "line", line) ?? runs[0];
    const offset = Math.max(0, Math.min(run.length - 1, line - run.line));
    return { line: run.line + offset, row: origin + run.row + offset };
  }

  getMaxLineNumberWidth() {
    const oldEndRow = this.oldRowCount > 0 ? this.oldStartRow + this.oldRowCount - 1 : 0;
    const newEndRow = this.newRowCount > 0 ? this.newStartRow + this.newRowCount - 1 : 0;
    return Math.max(oldEndRow.toString().length, newEndRow.toString().length);
  }

  changedLineCount() {
    return this.regions
      .filter((region) => region.isChange())
      .reduce((count, change) => count + change.bufferRowCount(), 0);
  }

  updateMarkers(map) {
    this.sourceLines = null;
    this.marker = map.get(this.marker) || this.marker;
    for (const region of this.regions) {
      region.updateMarkers(map);
    }
  }

  destroyMarkers() {
    this.sourceLines = null;
    this.marker.destroy();
    for (const region of this.regions) {
      region.destroyMarkers();
    }
  }

  toStringIn(buffer) {
    assertPatchLength(this.getTextLengthIn(buffer));
    return this.toTextSourceIn(buffer).toString();
  }

  getTextLengthIn(buffer) {
    return (
      this.getHeader().length +
      1 +
      this.getRegions().reduce((length, region) => length + region.getTextLengthIn(buffer), 0)
    );
  }

  toTextSourceIn(buffer) {
    assertPatchLength(this.getTextLengthIn(buffer));
    // Copying a complete diff retains Git's original order. Partial patches
    // already contain the selected edits interleaved with their new context.
    let regions = this.getRegions();
    if (this.sourceRows) {
      const start = this.getRange().start.row;
      const originalRow = (region) => {
        const row = region.getStartBufferRow() - start;
        return this.sourceRows.get(row) ?? row;
      };
      regions = regions.slice().sort((a, b) => originalRow(a) - originalRow(b));
    }
    return joinSources([
      this.getHeader(),
      "\n",
      ...regions.map((region) => region.toTextSourceIn(buffer)),
    ]);
  }

  /*
   * Construct a String containing internal diagnostic information.
   */
  /* istanbul ignore next */
  inspect(opts = {}) {
    const options = {
      indent: 0,
      ...opts,
    };

    let indentation = "";
    for (let i = 0; i < options.indent; i++) {
      indentation += " ";
    }

    let inspectString = `${indentation}(Hunk marker=${this.marker.id}\n`;
    if (this.marker.isDestroyed()) {
      inspectString += " [destroyed]";
    }
    if (!this.marker.isValid()) {
      inspectString += " [invalid]";
    }
    for (const region of this.regions) {
      inspectString += region.inspect({ indent: options.indent + 2 });
    }
    inspectString += `${indentation})\n`;
    return inspectString;
  }
}

function precedingRun(runs, key, value) {
  let first = 0,
    last = runs.length;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (runs[middle][key] <= value) first = middle + 1;
    else last = middle;
  }
  return runs[first - 1];
}

function lineAt(runs, row) {
  const run = precedingRun(runs, "row", row);
  return run && row < run.row + run.length ? run.line + row - run.row : null;
}
