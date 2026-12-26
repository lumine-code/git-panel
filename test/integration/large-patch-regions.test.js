import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Range } from "lumine";
import { populateBoundedWordDiffs } from "../../lib/models/patch/word-diff.js";
import MultiFilePatch from "../../lib/models/patch/multi-file-patch.js";
import PatchBuffer from "../../lib/models/patch/patch-buffer.js";
import { Addition, Deletion } from "../../lib/models/patch/region.js";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";

const ROW_COUNT = 200000;
const largeRows = () => Array.from({ length: ROW_COUNT }, (_, index) => index);

describe("large patch regions without variadic argument limits", () => {
  it("finds the selected files and hunks by crossing marker boundaries", (t) => {
    const range = new Range([0, 0], [ROW_COUNT - 1, 0]);
    const boundary = ROW_COUNT / 2;
    const model = (start, end) => ({
      getMarker: () => ({ getRange: () => new Range([start, 0], [end, 0]) }),
    });
    const first = model(0, boundary - 1);
    const second = model(boundary, ROW_COUNT - 1);
    const file = model(0, ROW_COUNT - 1);
    const view = Object.create(MultiFilePatchView.prototype);
    const getHunkAt = t.mock.fn((row) => (row < boundary ? first : second));
    const getFilePatchAt = t.mock.fn(() => file);
    view.props = { multiFilePatch: { getHunkAt, getFilePatchAt } };
    view.getCanonicalSelectionRanges = () => [range];
    t.mock.method(range, "getRows", () => assert.fail("expanded the selection"));
    assert.deepEqual(view.getSelectedHunks(), [first, second]);
    assert.deepEqual([...view.getSelectedFilePatches()], [file]);
    assert.deepEqual(globalThis.callArgs(getHunkAt), [[0], [boundary]]);
    assert.deepEqual(globalThis.callArgs(getFilePatchAt), [[0]]);
  });

  it("reports the entire deletion/addition pair when the detail budget is already exhausted", (t) => {
    const removed = new Deletion({ getRange: () => new Range([0, 0], [ROW_COUNT - 1, 0]) });
    const added = new Addition({
      getRange: () => new Range([ROW_COUNT, 0], [2 * ROW_COUNT - 1, 0]),
    });
    t.mock.method(removed, "getBufferRows", () => {
      throw new Error("Expanded all deleted rows");
    });
    t.mock.method(added, "getBufferRows", () => {
      throw new Error("Expanded all added rows");
    });
    const lineForRow = t.mock.fn();
    const clear = t.mock.fn();
    const buffer = { batchMarkerLayerUpdates: (callback) => callback(), lineForRow };
    const patchBuffer = { getBuffer: () => buffer, getLayer: () => ({ clear }) };
    const hunk = { getRegions: () => [removed, added] };
    const stats = populateBoundedWordDiffs(patchBuffer, [hunk], {
      clock: () => 0,
      populationBudgetMs: 0,
    });
    assert.equal(stats.pairedLines, ROW_COUNT);
    assert.equal(stats.omittedPairs, ROW_COUNT);
    assert.equal(stats.reasons.populationBudget, ROW_COUNT);
    assert.equal(stats.detailedPairs, 0);
    assert.equal(lineForRow.mock.callCount(), 0);
    assert.equal(clear.mock.callCount(), 2);
  });

  it("collects a large marker layer in its original order", (t) => {
    const markers = largeRows();
    const patchBuffer = Object.create(PatchBuffer.prototype);
    const query = { endPosition: [0, 0] };
    patchBuffer.findMarkers = t.mock.fn((layer) => (layer === "word-addition" ? markers : []));
    const collected = patchBuffer.findAllMarkers(query);
    assert.equal(collected.length, ROW_COUNT);
    assert.equal(collected[0], 0);
    assert.equal(collected[ROW_COUNT - 1], ROW_COUNT - 1);
    globalThis.assertCalledWith(patchBuffer.findMarkers, "word-addition", query);
  });

  it("finds the maximum of a large unsorted selection before preserving its logical position", (t) => {
    const selection = new Set(
      Array.from({ length: ROW_COUNT }, (_, index) => ROW_COUNT + 2 - index),
    );
    const intersectsRow = t.mock.fn((row) => row === ROW_COUNT + 2);
    const intersections = [
      {
        gap: true,
        intersection: Range.fromObject([
          [0, 0],
          [2, Infinity],
        ]),
      },
      { gap: false, intersection: { intersectsRow, start: { row: 3 } } },
    ];
    const model = Object.create(MultiFilePatch.prototype);
    model.getFilePatches = () => [
      { getHunks: () => [{ getChanges: () => [{ intersectRows: () => intersections }] }] },
    ];
    assert.equal(model.getMaxSelectionIndex(selection), 3);
    assert.deepEqual(globalThis.callArgs(intersectsRow), [[ROW_COUNT + 2]]);
  });

  it("passes every changed row of a large hunk to staging", async (t) => {
    const rows = largeRows();
    const toggleRows = t.mock.fn(async () => {});
    const view = Object.create(MultiFilePatchView.prototype);
    view.props = { toggleRows };
    await view.toggleHunkSelection({ getChanges: () => [{ getBufferRows: () => rows }] }, false);
    const [selection, mode, options] = toggleRows.mock.calls.at(-1).arguments;
    assert.equal(selection.size, ROW_COUNT);
    assert.equal(selection.has(0), true);
    assert.equal(selection.has(ROW_COUNT - 1), true);
    assert.equal(mode, "hunk");
    assert.deepEqual(options, { eventSource: "button" });
  });

  it("passes every changed row of a large hunk to discard", async (t) => {
    const rows = largeRows();
    const discardRows = t.mock.fn(async () => {});
    const view = Object.create(MultiFilePatchView.prototype);
    view.props = { discardRows };
    await view.discardHunkSelection({ getChanges: () => [{ getBufferRows: () => rows }] }, false);
    const [selection, mode, options] = discardRows.mock.calls.at(-1).arguments;
    assert.equal(selection.size, ROW_COUNT);
    assert.equal(selection.has(0), true);
    assert.equal(selection.has(ROW_COUNT - 1), true);
    assert.equal(mode, "hunk");
    assert.deepEqual(options, { eventSource: "button" });
  });
});
