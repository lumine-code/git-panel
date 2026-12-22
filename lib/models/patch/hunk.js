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

  getOldRowAt(row) {
    let current = this.oldStartRow;

    for (const region of this.getRegions()) {
      if (region.includesBufferRow(row)) {
        const offset = row - region.getStartBufferRow();

        return region.when({
          unchanged: () => current + offset,
          addition: () => null,
          deletion: () => current + offset,
          nonewline: () => null,
        });
      } else {
        current += region.when({
          unchanged: () => region.bufferRowCount(),
          addition: () => 0,
          deletion: () => region.bufferRowCount(),
          nonewline: () => 0,
        });
      }
    }

    return null;
  }

  getNewRowAt(row) {
    let current = this.newStartRow;

    for (const region of this.getRegions()) {
      if (region.includesBufferRow(row)) {
        const offset = row - region.getStartBufferRow();

        return region.when({
          unchanged: () => current + offset,
          addition: () => current + offset,
          deletion: () => null,
          nonewline: () => null,
        });
      } else {
        current += region.when({
          unchanged: () => region.bufferRowCount(),
          addition: () => region.bufferRowCount(),
          deletion: () => 0,
          nonewline: () => 0,
        });
      }
    }

    return null;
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
    this.marker = map.get(this.marker) || this.marker;
    for (const region of this.regions) {
      region.updateMarkers(map);
    }
  }

  destroyMarkers() {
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
