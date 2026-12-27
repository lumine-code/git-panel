import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import buildSideBySidePatch from "../../lib/models/patch/side-by-side.js";
import { COLLAPSED } from "../../lib/models/patch/patch.js";
import { useDeterministicWordDiffClock } from "../helpers/word-diff-clock.js";

function diff(path, hunks, overrides = {}) {
  return {
    oldPath: path,
    newPath: path,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks,
    ...overrides,
  };
}

function hunk(lines, oldStartLine = 1, newStartLine = 1) {
  return {
    oldStartLine,
    oldLineCount: lines.filter((line) => line.kind === "context" || line.kind === "deleted").length,
    newStartLine,
    newLineCount: lines.filter((line) => line.kind === "context" || line.kind === "added").length,
    heading: "",
    lines,
  };
}

const context = (text) => ({ kind: "context", text });
const deleted = (text) => ({ kind: "deleted", text });
const added = (text) => ({ kind: "added", text });
const noNewline = () => ({ kind: "nonewline", text: "" });

describe("side-by-side patch projection", () => {
  const patches = [];

  function build(diffs, options) {
    const patch = buildMultiFilePatch(diffs, options);
    patches.push(patch);
    return patch;
  }

  afterEach(() => {
    while (patches.length > 0) patches.pop().dispose();
  });

  it("pairs a replacement while retaining canonical rows and source line numbers", () => {
    const patch = build([
      diff("a.txt", [
        hunk([context("before"), deleted("old"), added("new"), context("after")], 8, 9),
      ]),
    ]);
    const [filePatch] = patch.getFilePatches();
    const [patchHunk] = filePatch.getHunks();
    const projection = buildSideBySidePatch(patch);

    assert.equal(projection.oldText, "before\nold\nafter");
    assert.equal(projection.newText, "before\nnew\nafter");
    assert.deepEqual(projection.rows, [
      {
        oldRow: 0,
        newRow: 0,
        oldLineNumber: 8,
        newLineNumber: 9,
        oldType: "unchanged",
        newType: "unchanged",
        filePatch,
        hunk: patchHunk,
      },
      {
        oldRow: 1,
        newRow: 2,
        oldLineNumber: 9,
        newLineNumber: 10,
        oldType: "deleted",
        newType: "added",
        filePatch,
        hunk: patchHunk,
      },
      {
        oldRow: 3,
        newRow: 3,
        oldLineNumber: 10,
        newLineNumber: 11,
        oldType: "unchanged",
        newType: "unchanged",
        filePatch,
        hunk: patchHunk,
      },
    ]);
    assert.deepEqual(projection.fileRanges.get(filePatch), [0, 2]);
    assert.deepEqual(projection.hunkRanges.get(patchHunk), [0, 2]);
    assert.deepEqual(Array.from(projection.patchRowToDisplayRow), [
      [0, 0],
      [1, 1],
      [2, 1],
      [3, 2],
    ]);
  });

  it("aligns related lines and their inline edits across extra additions and deletions", () => {
    useDeterministicWordDiffClock();
    const patch = build([
      diff("a.txt", [
        hunk([
          deleted("width = 1"),
          added("description"),
          added("width = 2"),
          context("same"),
          deleted("obsolete"),
          deleted("height = 3"),
          added("height = 4"),
        ]),
      ]),
    ]);
    const projection = buildSideBySidePatch(patch);
    assert.deepEqual(
      projection.rows.map(({ oldRow, newRow }) => [oldRow, newRow]),
      [
        [null, 1],
        [0, 2],
        [3, 3],
        [4, null],
        [5, 6],
      ],
    );
    const rows = (layer) => layer.getMarkers().map((marker) => marker.getRange().start.row);
    assert.deepEqual(rows(patch.getWordDeletionLayer()), [0, 5]);
    assert.deepEqual(rows(patch.getWordAdditionLayer()), [2, 6]);
    assert.equal(projection.patchRowToDisplayRow.get(0), 1);
    assert.equal(projection.patchRowToDisplayRow.get(6), 4);
  });

  it("pairs the edited description without highlighting a loop as a change to one of many calls", () => {
    useDeterministicWordDiffClock();
    const calls = Array.from({ length: 15 }, (_, i) =>
      deleted(`    model.set_value('K${i}', source, True)`),
    );
    const files = [
      diff("example.py", [
        hunk([
          deleted("    '''Read values from source file.'''"),
          ...calls,
          added("    '''Read values from the source file.'''"),
          added("    for key in entries:"),
          added("        model.set_value(key, source, True)"),
        ]),
      ]),
    ];
    const patch = build(files);
    const buffer = patch.getBuffer();
    assert.ok(buffer.lineForRow(0).includes("from source"));
    assert.ok(buffer.lineForRow(1).includes("from the source"));
    assert.ok(buffer.lineForRow(2).includes("K0"));
    assert.equal(patch.getBufferRowForDiffPosition("example.py", 17), 1);
    assert.equal(patch.getBufferRowForDiffPosition("example.py", 2), 2);
    const copy = patch.clone();
    patches.push(copy);
    assert.equal(copy.getBufferRowForDiffPosition("example.py", 17), 1);
    const projection = buildSideBySidePatch(patch);
    assert.equal(projection.rows[0].oldRow, 0);
    assert.equal(projection.rows[0].newRow, 1);
    assert.deepEqual(projection.newText.split("\n").slice(1, 3), [
      "    for key in entries:",
      "        model.set_value(key, source, True)",
    ]);
    assert.equal(
      projection.rows.slice(3).every((row) => row.newRow === null),
      true,
    );
    assert.equal(patch.getWordDeletionLayer().getMarkerCount(), 0);
    const markers = patch.getWordAdditionLayer().getMarkers();
    assert.equal(markers.length, 1);
    const range = markers[0].getRange();
    assert.equal(range.start.row, 1);
    assert.equal(patch.getBuffer().getTextInRange(range).trim(), "the");
    assert.equal(patch.getWordDiffStats().reasons.ambiguous, 1);
    const original = build(files, { preserveOriginal: true });
    assert.equal(patch.toString(), original.toString());
    assert.equal(copy.toString(), original.toString());
    assert.ok(original.getBuffer().lineForRow(16).includes("from the source"));
    assert.equal(original.getBufferRowForDiffPosition("example.py", 17), 16);
    assert.equal(buildSideBySidePatch(original).newText, projection.newText);
  });

  it("pads the shorter side of replacements without consuming source line numbers", () => {
    const patch = build([
      diff("a.txt", [
        hunk([
          deleted("old one"),
          deleted("old two"),
          added("new"),
          context("same"),
          deleted("old"),
          added("new one"),
          added("new two"),
        ]),
      ]),
    ]);
    const projection = buildSideBySidePatch(patch);

    assert.equal(projection.oldText, "old one\nold two\nsame\nold\n");
    assert.equal(projection.newText, "new\n\nsame\nnew one\nnew two");
    assert.deepEqual(
      projection.rows.map((row) => [row.oldRow, row.newRow]),
      [
        [0, 2],
        [1, null],
        [3, 3],
        [4, 5],
        [null, 6],
      ],
    );
    assert.deepEqual(
      projection.rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [1, 1],
        [2, null],
        [3, 2],
        [4, 3],
        [null, 4],
      ],
    );
    assert.equal(projection.rows[1].newType, null);
    assert.equal(projection.rows[4].oldType, null);
  });

  it("keeps additions and deletions separate across unchanged context", () => {
    const patch = build([
      diff("a.txt", [hunk([added("inserted"), context("middle"), deleted("removed")], 5, 6)]),
    ]);
    const projection = buildSideBySidePatch(patch);

    assert.equal(projection.oldText, "\nmiddle\nremoved");
    assert.equal(projection.newText, "inserted\nmiddle\n");
    assert.deepEqual(
      projection.rows.map((row) => [row.oldRow, row.newRow]),
      [
        [null, 0],
        [1, 1],
        [2, null],
      ],
    );
    assert.deepEqual(
      projection.rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [null, 6],
        [5, 7],
        [6, null],
      ],
    );
  });

  it("projects a newly added and a deleted file onto their present side", () => {
    const patch = build([
      diff("new.txt", [hunk([added("new")], 0, 1)], {
        oldPath: null,
        oldMode: null,
        status: "added",
      }),
      diff("old.txt", [hunk([deleted("old")], 1, 0)], {
        newPath: null,
        newMode: null,
        status: "deleted",
      }),
    ]);
    const projection = buildSideBySidePatch(patch);

    assert.equal(projection.oldText, "\nold");
    assert.equal(projection.newText, "new\n");
    assert.deepEqual(
      projection.rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [null, 1],
        [1, null],
      ],
    );
  });

  it("keeps inline highlights paired across a missing-newline marker", () => {
    useDeterministicWordDiffClock();
    const patch = build([
      diff("a.txt", [hunk([deleted("total = 1"), noNewline(), added("total = 2"), noNewline()])]),
    ]);
    assert.deepEqual(
      patch
        .getWordDeletionLayer()
        .getMarkers()
        .map((m) => m.getRange().start.row),
      [0],
    );
    assert.deepEqual(
      patch
        .getWordAdditionLayer()
        .getMarkers()
        .map((m) => m.getRange().start.row),
      [2],
    );
  });

  it("aligns replacement content around no-newline markers on each side", () => {
    const patch = build([
      diff("a.txt", [hunk([deleted("old"), noNewline(), added("new"), noNewline()])]),
    ]);
    const projection = buildSideBySidePatch(patch);

    assert.deepEqual(
      projection.rows.map((row) => [row.oldRow, row.newRow]),
      [
        [0, 2],
        [1, 3],
      ],
    );
    assert.deepEqual(
      projection.rows.map((row) => [row.oldType, row.newType]),
      [
        ["deleted", "added"],
        ["nonewline", "nonewline"],
      ],
    );
    assert.equal(projection.rows[1].oldLineNumber, null);
    assert.equal(projection.rows[1].newLineNumber, null);
    assert.equal(projection.oldText, "old\n No newline at end of file");
    assert.equal(projection.newText, "new\n No newline at end of file");
    assert.equal(projection.patchRowToDisplayRow.get(1), 1);
    assert.equal(projection.patchRowToDisplayRow.get(3), 1);
  });

  it("attaches a single no-newline marker only to its preceding side", () => {
    const patch = build([
      diff("a.txt", [hunk([deleted("old"), noNewline(), added("new one"), added("new two")])]),
    ]);
    const projection = buildSideBySidePatch(patch);

    assert.deepEqual(
      projection.rows.map((row) => [row.oldRow, row.newRow]),
      [
        [0, 2],
        [1, null],
        [null, 3],
      ],
    );
    assert.equal(projection.rows[1].oldType, "nonewline");
    assert.equal(projection.rows[1].newType, null);
    assert.equal(projection.newText, "new one\n\nnew two");
  });

  it("shows a no-newline marker after unchanged context on both sides", () => {
    const patch = build([diff("a.txt", [hunk([context("same"), noNewline()])])]);
    const projection = buildSideBySidePatch(patch);

    assert.deepEqual(
      projection.rows.map((row) => [row.oldRow, row.newRow]),
      [
        [0, 0],
        [1, 1],
      ],
    );
    assert.equal(projection.rows[1].oldType, "nonewline");
    assert.equal(projection.rows[1].newType, "nonewline");
    assert.equal(projection.oldText, projection.newText);
  });

  it("anchors collapsed and metadata-only files without exposing their hidden hunks", () => {
    const patch = build(
      [
        diff("hidden.txt", [hunk([deleted("hidden old"), added("hidden new")])]),
        diff("mode.txt", [], { newMode: "100755" }),
        diff("visible.txt", [hunk([added("visible")])]),
      ],
      { renderStatusOverrides: { "hidden.txt": COLLAPSED } },
    );
    const projection = buildSideBySidePatch(patch);
    const [hidden, mode, visible] = patch.getFilePatches();

    assert.equal(projection.rows.length, 3);
    for (const row of projection.rows.slice(0, 2)) {
      assert.equal(row.oldRow, null);
      assert.equal(row.newRow, null);
      assert.equal(row.hunk, null);
    }
    assert.deepEqual(projection.fileRanges.get(hidden), [0, 0]);
    assert.deepEqual(projection.fileRanges.get(mode), [1, 1]);
    assert.deepEqual(projection.fileRanges.get(visible), [2, 2]);
    assert.equal(projection.hunkRanges.size, 1);
    assert.equal(projection.oldText, "\n\n");
    assert.equal(projection.newText, "\n\nvisible");
  });

  it("records distinct ranges for multiple files and hunks", () => {
    const patch = build([
      diff("first.txt", [
        hunk([deleted("first old"), added("first new")], 3, 3),
        hunk([added("later")], 20, 21),
      ]),
      diff("second.txt", [hunk([context("same"), deleted("last")], 100, 101)]),
    ]);
    const [first, second] = patch.getFilePatches();
    const [firstHunk, laterHunk] = first.getHunks();
    const [lastHunk] = second.getHunks();
    const projection = buildSideBySidePatch(patch);

    assert.deepEqual(projection.fileRanges.get(first), [0, 1]);
    assert.deepEqual(projection.fileRanges.get(second), [2, 3]);
    assert.deepEqual(projection.hunkRanges.get(firstHunk), [0, 0]);
    assert.deepEqual(projection.hunkRanges.get(laterHunk), [1, 1]);
    assert.deepEqual(projection.hunkRanges.get(lastHunk), [2, 3]);
    assert.deepEqual(
      projection.rows.map((row) => [row.oldLineNumber, row.newLineNumber]),
      [
        [3, 3],
        [null, 21],
        [100, 101],
        [101, null],
      ],
    );
  });

  it("does not mutate patch text or the row set used by staging", () => {
    const patch = build([diff("a.txt", [hunk([deleted("old"), added("new")])])]);
    const originalText = patch.getBuffer().getText();
    const originalPatch = patch.toString();
    const projection = buildSideBySidePatch(patch);
    const stagePatch = patch.getStagePatchForLines(
      new Set([projection.rows[0].oldRow, projection.rows[0].newRow]),
    );
    try {
      assert.equal(patch.getBuffer().getText(), originalText);
      assert.equal(patch.toString(), originalPatch);
      assert.ok(stagePatch.toString().includes("-old\n+new"));
    } finally {
      stagePatch.dispose();
    }
  });

  it("joins short rows in blocks without copying long rows into document strings", (t) => {
    const before = "A".repeat(32768) + "👋🏽";
    const after = "B".repeat(65536) + "🧩";
    const surrounding = Array.from({ length: 2048 }, (_, row) =>
      row % 13 ? "context " + row + " ą" : "",
    );
    const patch = build(
      [
        diff("mixed.txt", [
          hunk([
            ...surrounding.map(context),
            deleted(before),
            added(after),
            context("last"),
            context(""),
          ]),
        ]),
      ],
      { largeDiffThreshold: Infinity },
    );
    const buffer = patch.getBuffer();
    const snapshot = t.mock.method(buffer, "getTextSnapshotInRange");
    const line = buffer.lineForRow.bind(buffer);
    t.mock.method(buffer, "lineForRow", (row) => {
      assert.ok(buffer.lineLengthForRow(row) < 32768);
      return line(row);
    });
    const output = buildSideBySidePatch(patch);
    assert.equal(output.oldText, [...surrounding, before, "last", ""].join("\n"));
    assert.equal(output.newText, [...surrounding, after, "last", ""].join("\n"));
    assert.ok(snapshot.mock.callCount() < 10);
  });

  it("projects a large replacement without variadic argument limits", () => {
    const count = 100000;
    const lines = [];
    for (let index = 0; index < count; index++) lines.push(deleted(`old ${index}`));
    for (let index = 0; index < count; index++) lines.push(added(`new ${index}`));
    const patch = build([diff("large.txt", [hunk(lines)])], {
      largeDiffThreshold: Infinity,
    });
    const projection = buildSideBySidePatch(patch);

    assert.equal(projection.rows.length, count);
    assert.equal(projection.rows[0].oldRow, 0);
    assert.equal(projection.rows[0].newRow, count);
    assert.equal(projection.rows[count - 1].oldRow, count - 1);
    assert.equal(projection.rows[count - 1].newRow, 2 * count - 1);
    assert.equal(projection.patchRowToDisplayRow.size, 2 * count);
    assert.equal(projection.oldText.endsWith(`old ${count - 1}`), true);
    assert.equal(projection.newText.endsWith(`new ${count - 1}`), true);
  });
});
