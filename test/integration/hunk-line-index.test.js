import { test } from "node:test";
import assert from "node:assert/strict";

import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import PatchBuffer from "../../lib/models/patch/patch-buffer.js";

function change(name, lines) {
  return {
    oldPath: name,
    newPath: name,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStartLine: 10,
        newStartLine: 20,
        oldLineCount: lines.filter((line) => " -".includes(line[0])).length,
        newLineCount: lines.filter((line) => " +".includes(line[0])).length,
        heading: "",
        lines,
      },
    ],
  };
}

test("appends adjacent regions in one edit while retaining each marker's extent", (t) => {
  const patch = new PatchBuffer();
  t.after(() => patch.dispose());
  const buffer = patch.getBuffer();
  const changed = t.mock.fn();
  const subscription = buffer.onDidChange(changed);
  t.after(() => subscription.dispose());
  const contents = ["first\n🌍", "second", "", "third", "last"];
  const markers = [];
  const layer = patch.getLayer("addition");
  const updates = [];
  const listener = layer.onDidUpdate(() => updates.push([layer.getMarkerCount(), markers.length]));
  t.after(() => listener.dispose());
  const options = Object.freeze({
    invalidate: "never",
    callback: (marker) => markers.push(marker),
  });
  const appender = patch.createInserterAtEnd();
  for (const text of contents) {
    appender.insertMarked(text, "addition", options);
    appender.insert("\n");
  }
  appender.apply();
  assert.equal(changed.mock.callCount(), 1);
  assert.deepEqual(updates, [[contents.length, contents.length]]);
  for (const marker of markers) {
    assert.equal(marker.getInvalidationStrategy(), "never");
    assert.equal(Object.hasOwn(marker.getProperties(), "callback"), false);
  }
  assert.equal(buffer.getText(), contents.join("\n") + "\n");
  assert.deepEqual(
    markers.map((marker) => buffer.getTextInRange(marker.getRange())),
    contents,
  );
});

test("a CR on a region boundary leaves subsequent LF endings intact", (t) => {
  const patch = buildMultiFilePatch([
    change("crlf.txt", ["-first\r", "+later", " unchanged", "-before", "+after"]),
  ]);
  t.after(() => patch.dispose());
  assert.equal(patch.getBuffer().getText(), "first\r\nlater\nunchanged\nbefore\nafter");
  assert.ok(patch.toString().endsWith("-first\r\n+later\n unchanged\n-before\n+after\n"));
  assert.equal(patch.getHunkAt(4).getNewRowAt(4), 22);
});

test("a fragmented diff only reads each needed region once while numbering both sides", (t) => {
  const lines = Array.from({ length: 80 }, (_, i) => [
    " context " + i,
    "-old " + i,
    "+new " + i,
  ]).flat();
  const patch = buildMultiFilePatch([change("fragmented.txt", lines)]);
  t.after(() => patch.dispose());
  const hunk = patch.getHunkAt(0);
  const last = t.mock.method(hunk.getRegions().at(-1), "getRange");
  const first = t.mock.method(hunk.getRegions()[0], "getRange");

  assert.equal(hunk.getNewRowAt(0), 20);
  assert.equal(last.mock.callCount(), 0);
  for (let i = 79; i >= 0; i--) {
    const row = i * 3;
    assert.equal(hunk.getNewRowAt(row + 2), 21 + i * 2);
    assert.equal(hunk.getNewRowAt(row + 1), null);
    assert.equal(hunk.getInsertionLineAt(row + 1), 21 + i * 2);
    assert.equal(hunk.getOldRowAt(row + 2), null);
    assert.equal(hunk.getOldRowAt(row + 1), 11 + i * 2);
    assert.equal(hunk.getOldRowAt(row), 10 + i * 2);
    assert.equal(hunk.getNewRowAt(row), 20 + i * 2);
    assert.deepEqual(hunk.closestNewLine(21 + i * 2), { line: 21 + i * 2, row: row + 2 });
  }
  assert.equal(first.mock.callCount(), 1);
  assert.equal(last.mock.callCount(), 1);
});

test("folding earlier files moves both source and diff navigation with the live file marker", (t) => {
  const patch = buildMultiFilePatch([
    change("first.txt", [" unchanged", "-old", "+new"]),
    change("second.txt", [" one", " two", "-before", "+after"]),
  ]);
  t.after(() => patch.dispose());
  const [first, second] = patch.getFilePatches();
  const hunk = second.getHunks()[0];
  const check = (start) => {
    assert.equal(patch.getBufferRowForDiffPosition("second.txt", 1), start);
    assert.equal(patch.getBufferRowForDiffPosition("second.txt", 4), start + 3);
    assert.equal(hunk.getNewRowAt(start + 3), 22);
    assert.equal(hunk.getOldRowAt(start + 2), 12);
    assert.deepEqual(hunk.closestNewLine(22), { line: 22, row: start + 3 });
    assert.equal(hunk.getNewRowAt(start - 1), null);
    assert.equal(hunk.getNewRowAt(start + 4), null);
  };
  check(3);
  patch.collapseFilePatch(first);
  check(0);
  patch.expandFilePatch(first);
  check(3);
});

test("source navigation skips deleted and no-newline rows, including a deletion-only hunk", (t) => {
  const note = "\\ No newline at end of file";
  const patch = buildMultiFilePatch([
    change("one.txt", ["-left", note, "+right", note]),
    change("two.txt", ["-deleted", note]),
  ]);
  t.after(() => patch.dispose());
  const first = patch.getHunkAt(0);
  assert.deepEqual(first.closestNewLine(-1), { row: 2, line: 20 });
  assert.deepEqual(first.closestNewLine(200), { row: 2, line: 20 });
  assert.equal(first.getInsertionLineAt(0), 20);
  assert.equal(first.getNewRowAt(1), null);
  assert.equal(first.getOldRowAt(3), null);
  assert.equal(first.getInsertionLineAt(3), 21);
  const second = patch.getFilePatches()[1].getHunks()[0];
  assert.equal(second.closestNewLine(21), null);
  assert.equal(second.getInsertionLineAt(second.getRange().start.row), 20);
});
