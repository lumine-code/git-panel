import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import buildSideBySidePatch from "../../lib/models/patch/side-by-side.js";
import { wordDiff } from "../../lib/models/patch/word-diff.js";

function hunk(lines, oldStartLine = 10, newStartLine = 20) {
  return {
    oldStartLine,
    newStartLine,
    oldLineCount: lines.filter((line) => line[0] === " " || line[0] === "-").length,
    newLineCount: lines.filter((line) => line[0] === " " || line[0] === "+").length,
    heading: "section",
    lines,
  };
}

function diff(path, hunks, overrides = {}) {
  return {
    oldPath: path,
    newPath: path,
    oldMode: "100644",
    newMode: "100755",
    status: "modified",
    hunks,
    ...overrides,
  };
}

describe("owned preview patch models", () => {
  const owned = [];
  const own = (model) => {
    owned.push(model);
    return model;
  };
  const build = (raw, options) =>
    own(buildMultiFilePatch(raw, { largeDiffThreshold: Infinity, ...options }));
  const preview = (source, path, position, rows) =>
    own(source.createPreviewPatch(path, position, rows));
  const wordRanges = (layer) => layer.getMarkers().map((marker) => marker.getRange().serialize());

  afterEach(() => {
    while (owned.length) owned.pop().dispose();
  });

  it("clips only the requested file and hunk while retaining source line numbers and file metadata", () => {
    const source = build([
      diff("before.txt", [hunk(["-before", "+after"])]),
      diff("target.txt", [
        hunk([
          " before zero",
          " before one",
          "-old red",
          "+new green",
          " after zero",
          " after one",
        ]),
        hunk([" later", "-last old", "+last new"], 50, 80),
      ]),
      diff("after.txt", [hunk(["-before", "+after"])]),
    ]);
    const snippet = preview(source, "target.txt", 4, 3);
    assert.equal(snippet.getBuffer().getText(), "before one\nold red\nnew green");
    assert.deepEqual(
      snippet.getFilePatches().map((file) => file.getPath()),
      ["target.txt"],
    );
    assert.equal(snippet.getPatchLayer().getMarkerCount(), 1);
    assert.equal(snippet.getHunkLayer().getMarkerCount(), 1);
    const [file] = snippet.getFilePatches();
    const [clipped] = file.getHunks();
    assert.equal(file.getOldMode(), "100644");
    assert.equal(file.getNewMode(), "100755");
    assert.notEqual(file.getOldFile(), source.getPatchForPath("target.txt").getOldFile());
    assert.notEqual(file.getNewFile(), source.getPatchForPath("target.txt").getNewFile());
    assert.equal(clipped.getSectionHeading(), "section");
    assert.deepEqual([clipped.getOldStartRow(), clipped.getNewStartRow()], [11, 21]);
    assert.deepEqual([clipped.getOldRowCount(), clipped.getNewRowCount()], [2, 2]);
    assert.equal(clipped.getOldRowAt(1), 12);
    assert.equal(clipped.getNewRowAt(2), 22);
    const projection = buildSideBySidePatch(snippet);
    assert.deepEqual(
      projection.rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [11, 21],
        [12, 22],
      ],
    );
    const later = preview(source, "target.txt", 10, 2);
    assert.equal(later.getBuffer().getText(), "last old\nlast new");
    assert.equal(later.getFilePatches()[0].getHunks()[0].getHeader(), "@@ -51,1 +81,1 @@");
  });

  it("matches the existing preview window and never crosses its hunk start", () => {
    const source = build([diff("target.txt", [hunk([" before", "-old", "+new", " after"])])]);
    for (const [position, rowCount] of [
      [1, 1],
      [3, 2],
      [4, 100],
    ]) {
      const buffer = source.getPreviewPatchBuffer("target.txt", position, rowCount);
      try {
        const snippet = preview(source, "target.txt", position, rowCount);
        assert.equal(snippet.getBuffer().getText(), buffer.getBuffer().getText());
        assert.ok(snippet.getBuffer().getLineCount() <= rowCount);
      } finally {
        buffer.dispose();
      }
    }
  });

  it("maps diff rows on both sides of a hunk boundary", () => {
    const source = build([
      diff("before.txt", [hunk(["-before", "+after"])]),
      diff("target.txt", [hunk(["-old", "+new"]), hunk(["-last", "+final"], 50, 80)]),
    ]);
    const startRow = source.getPatchForPath("target.txt").getStartRange().start.row;

    assert.deepEqual(
      [2, 3, 4, 5].map((row) => source.getBufferRowForDiffPosition("target.txt", row)),
      [startRow + 1, startRow + 2, startRow + 2, startRow + 3],
    );
  });

  it("counts no-newline annotations as preview rows without advancing either source line", () => {
    const source = build([
      diff("target.txt", [
        hunk([
          " before",
          "-old",
          "\\ No newline at end of file",
          "+new",
          "\\ No newline at end of file",
        ]),
      ]),
    ]);
    const snippet = preview(source, "target.txt", 5, 4);
    const clipped = snippet.getHunkAt(0);
    assert.equal(snippet.getBuffer().getLineCount(), 4);
    assert.equal(snippet.getNoNewlineLayer().getMarkerCount(), 2);
    assert.deepEqual([clipped.getOldStartRow(), clipped.getNewStartRow()], [11, 21]);
    assert.deepEqual([clipped.getOldRowCount(), clipped.getNewRowCount()], [1, 1]);
    assert.equal(clipped.getOldRowAt(1), null);
    assert.equal(clipped.getNewRowAt(3), null);
    assert.deepEqual(
      buildSideBySidePatch(snippet).rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [11, 21],
        [null, null],
      ],
    );
  });

  it("copies existing word markers without recomputing bounded highlighting", (t) => {
    const source = build([
      diff("other.txt", [hunk(["-old apple", "+new pear"])]),
      diff("target.txt", [hunk([" context", "-😀 old value", "+😀 new value"])]),
    ]);
    const sourceWords = wordRanges(source.getWordAdditionLayer());
    const population = t.mock.method(wordDiff, "populateWordDiffs");
    const snippet = preview(source, "target.txt", 3, 2);
    assert.equal(population.mock.callCount(), 0);
    assert.deepEqual(wordRanges(snippet.getWordDeletionLayer()), [
      [
        [0, 3],
        [0, 6],
      ],
    ]);
    assert.deepEqual(wordRanges(snippet.getWordAdditionLayer()), [
      [
        [1, 3],
        [1, 6],
      ],
    ]);
    assert.deepEqual(wordRanges(source.getWordAdditionLayer()), sourceWords);
    assert.equal(snippet.getWordDiffStats().detailedPairs, 1);
  });

  it("keeps descriptors for a preview containing only an empty added final line", () => {
    const source = build([diff("target.txt", [hunk(["-old", "+new", "+"])])]);
    const snippet = preview(source, "target.txt", 3, 1);
    assert.equal(snippet.getBuffer().getText(), "");
    assert.equal(snippet.getFilePatches().length, 1);
    assert.equal(snippet.getPatchLayer().getMarkerCount(), 1);
    assert.equal(snippet.getHunkLayer().getMarkerCount(), 1);
    assert.equal(snippet.getAdditionLayer().getMarkerCount(), 1);
    const clipped = snippet.getHunkAt(0);
    assert.deepEqual([clipped.getOldRowCount(), clipped.getNewRowCount()], [0, 1]);
    assert.equal(clipped.getNewRowAt(0), 21);
    assert.equal(buildSideBySidePatch(snippet).rows[0].newLineNumber, 21);
  });

  it("retains the source hunk's omission decisions instead of restarting its population budget", () => {
    const source = build([
      diff("target.txt", [hunk(["-old first", "-old second", "+new first", "+new second"])]),
    ]);
    const stats = wordDiff.populateBoundedWordDiffs(
      source.getPatchBuffer(),
      source.getPatchForPath("target.txt").getHunks(),
      { populationBudgetMs: 0, clock: () => 0 },
    );
    const snippet = preview(source, "target.txt", 4, 2);
    assert.ok(snippet.getWordAdditionLayer().getMarkerCount() === 0);
    assert.ok(snippet.getWordDeletionLayer().getMarkerCount() === 0);
    assert.deepEqual(snippet.getWordDiffStats(), stats);
    assert.equal(snippet.getWordDiffStats().reasons.populationBudget, 2);
    assert.notEqual(snippet.getHunkAt(0).wordDiffStats, source.getHunkAt(0).wordDiffStats);
    assert.notEqual(
      snippet.getHunkAt(0).wordDiffStats.reasons,
      source.getHunkAt(0).wordDiffStats.reasons,
    );
  });

  it("owns only copied markers and remains usable after the source is disposed", () => {
    const source = build([
      diff("target.txt", [hunk([" context", "-old red", "+new green", " trailing"])]),
      diff("other.txt", [hunk(["-other old", "+other new"])]),
    ]);
    const sourceBuffer = source.getBuffer();
    const sourceMarkers = source.getPatchBuffer().findAllMarkers({});
    const snippet = preview(source, "target.txt", 3, 2);
    const snippetBuffer = snippet.getBuffer();
    const snippetMarkers = snippet.getPatchBuffer().findAllMarkers({});
    assert.notEqual(snippetBuffer, sourceBuffer);
    assert.equal(sourceBuffer.refcount, 1);
    assert.equal(snippetBuffer.refcount, 1);
    assert.equal(
      snippetMarkers.every((marker) => !sourceMarkers.includes(marker)),
      true,
    );
    const [file] = snippet.getFilePatches();
    assert.ok(snippetMarkers.includes(file.getMarker()));
    for (const clipped of file.getHunks()) {
      assert.ok(snippetMarkers.includes(clipped.getMarker()));
      for (const region of clipped.getRegions())
        assert.ok(snippetMarkers.includes(region.getMarker()));
    }
    source.dispose();
    assert.equal(sourceBuffer.isDestroyed(), true);
    assert.equal(snippetBuffer.isDestroyed(), false);
    assert.ok(snippet.toString().includes("@@ -11,1 +21,1 @@"));
    assert.equal(buildSideBySidePatch(snippet).newText, "new green");
    snippet.dispose();
    assert.equal(snippetBuffer.isDestroyed(), true);
    assert.equal(
      snippetMarkers.every((marker) => marker.isDestroyed()),
      true,
    );
  });

  it("can release a preview without destroying or altering source markers", () => {
    const source = build([diff("target.txt", [hunk([" context", "-old", "+new", " trailing"])])]);
    const original = source.toString();
    const markers = source.getPatchBuffer().findAllMarkers({});
    preview(source, "target.txt", 3, 1).dispose();
    assert.equal(source.toString(), original);
    assert.equal(
      markers.every((marker) => !marker.isDestroyed()),
      true,
    );
  });

  it("returns independently disposable empty models for unavailable positions", (t) => {
    const source = build([diff("target.txt", [hunk(["-old", "+new"])])]);
    t.mock.method(console, "error", () => {});
    for (const [path, position, count] of [
      ["missing.txt", 1, 4],
      ["target.txt", 999, 4],
      ["target.txt", 0, 4],
      ["target.txt", -1, 4],
      ["target.txt", 1, 0],
    ]) {
      const snippet = preview(source, path, position, count);
      assert.deepEqual(snippet.getFilePatches(), []);
      assert.equal(snippet.getBuffer().isEmpty(), true);
      const buffer = snippet.getBuffer();
      snippet.dispose();
      assert.equal(buffer.isDestroyed(), true);
    }
    const hidden = build([diff("target.txt", [hunk(["-old", "+new"])])], { largeDiffThreshold: 0 });
    assert.deepEqual(preview(hidden, "target.txt", 1, 4).getFilePatches(), []);
  });
});
