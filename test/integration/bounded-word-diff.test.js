import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { populateBoundedWordDiffs, WORD_DIFF_LIMITS } from "../../lib/models/patch/word-diff.js";
import { useDeterministicWordDiffClock, withDiffDateClock } from "../helpers/word-diff-clock.js";

function replacement(oldLines, newLines) {
  return {
    oldPath: "example.txt",
    newPath: "example.txt",
    status: "modified",
    oldMode: "100644",
    newMode: "100644",
    hunks: [
      {
        oldStartLine: 1,
        newStartLine: 1,
        oldLineCount: oldLines.length,
        newLineCount: newLines.length,
        heading: "",
        lines: [...oldLines.map((line) => "-" + line), ...newLines.map((line) => "+" + line)],
      },
    ],
  };
}

describe("bounded detailed word highlighting", () => {
  const owned = [];
  afterEach(() => {
    while (owned.length) owned.pop().dispose();
  });
  const build = (raw, options) => {
    const model = buildMultiFilePatch([raw], { largeDiffThreshold: Infinity, ...options });
    owned.push(model);
    return model;
  };

  it("skips lines exceeding the UTF-16 code-unit ceiling without changing raw patch or staging coordinates", (testContext) => {
    const long = "a".repeat(WORD_DIFF_LIMITS.maxLineCodeUnits + 1);
    const raw = replacement([long], ["b" + long]);
    const model = build(raw, { preserveOriginal: true });
    const stats = model.getWordDiffStats();
    assert.equal(stats.omittedPairs, 1);
    assert.equal(stats.reasons.lineLength, 1);
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    assert.equal(model.getAdditionLayer().getMarkerCount(), 1);
    assert.equal(model.getDeletionLayer().getMarkerCount(), 1);
    assert.equal(model.getFilePatches()[0].getRawContentPatch(), raw);
    const read = testContext.mock.method(model.getBuffer(), "lineForRow", () => {
      throw new Error("Must reject before reading the whole line");
    });
    const repeated = populateBoundedWordDiffs(
      model.getPatchBuffer(),
      model.getFilePatches()[0].getHunks(),
    );
    assert.equal(repeated.reasons.lineLength, 1);
    assert.equal(read.mock.callCount(), 0);
    const staged = model.getStagePatchForLines(new Set([0, 1]));
    owned.push(staged);
    assert.equal(staged.toString().trimEnd(), model.toString().trimEnd());
    assert.equal(model.getHunkAt(1).getNewRowAt(1), 1);
  });

  it("respects the custom length and time budgets while aligning uneven replacements", (testContext) => {
    const model = build(replacement(["old value", "second value"], ["new value"]));
    const buffer = model.getBuffer();
    const read = testContext.mock.method(buffer, "lineForRow");
    const populate = (options) =>
      populateBoundedWordDiffs(
        model.getPatchBuffer(),
        model.getFilePatches()[0].getHunks(),
        options,
      );
    assert.equal(populate({ maxLineCodeUnits: 4, clock: () => 0 }).reasons.lineLength, 1);
    assert.equal(read.mock.callCount(), 0);
    let tick = 0;
    assert.equal(
      populate({ populationBudgetMs: 3, clock: () => tick++ }).reasons.populationBudget,
      1,
    );
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
  });

  it("aborts structurally expensive edits even when Date timers are frozen", () => {
    const oldText = Array.from({ length: 512 }, (_, index) => `old${index}`).join(" ");
    const newText = Array.from({ length: 512 }, (_, index) => `new${index}`).join(" ");
    const model = build(replacement([oldText], [newText]));
    const raw = model.toString();
    const hunk = model.getFilePatches()[0].getHunks()[0];
    const stats = withDiffDateClock(() =>
      populateBoundedWordDiffs(model.getPatchBuffer(), [hunk], { clock: () => 0 }),
    );
    assert.equal(stats.omittedPairs, 1);
    assert.equal(stats.reasons.editOrTimeLimit, 1);
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    assert.equal(model.toString(), raw);
  });

  it("checks long blank replacements against an empty line without reading either string", (testContext) => {
    const spaces = "\t \u00a0".repeat(60000);
    const model = build(replacement(["", spaces], [spaces, ""]));
    const buffer = model.getBuffer();
    const read = testContext.mock.method(buffer, "lineForRow", () => {
      throw new Error("Unexpected line read");
    });
    const stats = populateBoundedWordDiffs(
      model.getPatchBuffer(),
      model.getFilePatches()[0].getHunks(),
      { clock: () => 0 },
    );
    assert.equal(stats.unchangedPairs, 2);
    assert.equal(read.mock.callCount(), 0);
  });

  it("uses a monotonic total budget and reports all remaining uncomputed pairs", () => {
    const model = build(replacement(Array(30).fill("before value"), Array(30).fill("after value")));
    const hunks = model.getFilePatches()[0].getHunks();
    let ticks = 0;
    const stats = populateBoundedWordDiffs(model.getPatchBuffer(), hunks, {
      clock: () => ticks++,
      lineTimeoutMs: 8,
      populationBudgetMs: 10,
    });
    assert.equal(stats.pairedLines, 30);
    assert.ok(stats.detailedPairs > 0);
    assert.ok(stats.omittedPairs > 0);
    assert.equal(stats.reasons.populationBudget, stats.omittedPairs);
    assert.equal(stats.detailedPairs + stats.omittedPairs + stats.unchangedPairs, 30);
    assert.equal(model.getAdditionLayer().getMarkerCount(), 1);
  });

  it("keeps exact UTF-16 columns for normal emoji replacements", () => {
    useDeterministicWordDiffClock();
    const model = build(replacement(["😀 old value"], ["😀 new value"]));
    assert.equal(model.getWordDiffStats().omittedPairs, 0);
    const oldRange = model.getWordDeletionLayer().getMarkers()[0].getRange();
    const newRange = model.getWordAdditionLayer().getMarkers()[0].getRange();
    assert.deepEqual([oldRange.start.row, oldRange.start.column, oldRange.end.column], [0, 3, 6]);
    assert.deepEqual([newRange.start.row, newRange.start.column, newRange.end.column], [1, 3, 6]);
  });

  it("keeps the entire changed word with its own UTF-16 columns on each side", () => {
    useDeterministicWordDiffClock();
    for (const [prefix, oldWord, newWord, suffix] of [
      ["const item_33 = ", "old_33", "new_33_10", ";"],
      ["prefix = ", "count", "counter", " + count;"],
      ["shared\tname.", "read_value", "read", "(value)"],
      ["prefix.name = $", "width", "w", " + 1;"],
      ["Greek_π = ", "tło", "światło", ";"],
      ["😀 const tag = ", "old_name", "new_name", ";"],
      ["object.value = ", "a", "ab", ""],
    ]) {
      for (const reverse of [false, true]) {
        const pair = reverse ? [newWord, oldWord] : [oldWord, newWord];
        const model = build(replacement([prefix + pair[0] + suffix], [prefix + pair[1] + suffix]));
        assert.equal(model.getWordDiffStats().detailedPairs, 1);
        for (const [row, layer] of [
          model.getWordDeletionLayer(),
          model.getWordAdditionLayer(),
        ].entries()) {
          const markers = layer.getMarkers();
          assert.equal(markers.length, 1);
          const word = pair[row];
          assert.deepEqual(markers[0].getRange().serialize(), [
            [row, prefix.length],
            [row, prefix.length + word.length],
          ]);
          assert.equal(model.getBuffer().getTextInRange(markers[0].getRange()), word);
        }
      }
    }
  });

  it("omits a word replacement when the surrounding code is too short to identify a pair", () => {
    useDeterministicWordDiffClock();
    for (const prefix of ["tag = ", "😀 tag = "]) {
      const model = build(replacement([prefix + "old_name;"], [prefix + "new_name;"]));
      assert.equal(model.getWordDiffStats().reasons.unrelated, 1);
      assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
      assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    }
  });

  it("still enforces the edit limit for a single identifier replacement", () => {
    const model = build(replacement(["const value = abc;"], ["const value = xyz;"]));
    const populate = (maxEditLength) =>
      withDiffDateClock(() =>
        populateBoundedWordDiffs(model.getPatchBuffer(), model.getFilePatches()[0].getHunks(), {
          maxEditLength,
          clock: () => 0,
        }),
      );
    assert.equal(populate(1).reasons.editOrTimeLimit, 1);
    assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    assert.equal(populate(2).detailedPairs, 1);
  });

  it("omits inline markers on unrelated headings even when the call syntax matches", () => {
    useDeterministicWordDiffClock();
    const model = build(
      replacement(
        ["doc.s(1, r'Rozdział pierwszy') #?#", "other content", ""],
        ["doc.s(2, r'Zestawienie wyników') #?#"],
      ),
    );
    assert.equal(model.getWordDiffStats().reasons.unrelated, 1);
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
    assert.equal(model.getAdditionLayer().getMarkerCount(), 1);
    assert.equal(model.getDeletionLayer().getMarkerCount(), 1);
  });

  it("does not turn a list of calls into one arbitrary argument replacement", () => {
    useDeterministicWordDiffClock();
    const calls = ["s.new('A')", "s.new('B2')", "s.new('c14')"];
    const loop = ["for name in names:", "    s.new(name)"];
    for (const [before, after] of [
      [calls, loop],
      [loop, calls],
    ]) {
      const model = build(replacement(before, after));
      assert.equal(model.getWordDiffStats().reasons.ambiguous, 1);
      assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
      assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
      assert.equal(model.getDeletionLayer().getMarkerCount(), 1);
      assert.equal(model.getAdditionLayer().getMarkerCount(), 1);
    }
  });

  it("keeps unique edits beside ambiguous calls even when the row counts match", () => {
    useDeterministicWordDiffClock();
    const model = build(
      replacement(
        ["s.new('A')", "s.new('B2')", "width = 120"],
        ["for name in names:", "    s.new(name)", "width = 140"],
      ),
    );
    assert.equal(model.getWordDiffStats().reasons.ambiguous, 1);
    const rows = (layer) => layer.getMarkers().map((m) => m.getRange().start.row);
    assert.deepEqual(rows(model.getWordDeletionLayer()), [2]);
    assert.deepEqual(rows(model.getWordAdditionLayer()), [5]);
  });

  it("still highlights an isolated argument change and distinct calls with shared syntax", () => {
    useDeterministicWordDiffClock();
    const single = build(replacement(["s.new('C4' )"], ["    s.new(idm)"]));
    assert.equal(single.getWordDiffStats().detailedPairs, 1);
    const model = build(
      replacement(
        ["s.new('width', 1)", "s.new('height', 2)"],
        ["setup()", "s.new('width', 3)", "s.new('height', 4)"],
      ),
    );
    assert.equal(model.getWordDiffStats().detailedPairs, 2);
    assert.deepEqual(
      model
        .getWordAdditionLayer()
        .getMarkers()
        .map((m) => m.getRange().start.row),
      [3, 4],
    );
  });

  it("skips positional detail for a 16-to-47 rewrite without scanning either block", (testContext) => {
    useDeterministicWordDiffClock();
    const calls = Array.from({ length: 16 }, (_, i) => `s.new('K${i}')`);
    const rewritten = Array.from({ length: 47 }, (_, i) =>
      i === 7 ? "    s.new(idm)" : `other_${i}`,
    );
    for (const [before, after] of [
      [calls, rewritten],
      [rewritten, calls],
    ]) {
      const model = build(replacement(before, after));
      const hunk = model.getFilePatches()[0].getHunks()[0];
      const original = model.toString();
      const staged = model.getStagePatchForHunk(hunk);
      owned.push(staged);
      // Staging separates successive file patches with a blank line.
      assert.equal(staged.toString().replace(/\n+$/, ""), original.replace(/\n+$/, ""));
      const read = testContext.mock.method(model.getBuffer(), "lineForRow", () => {
        throw new Error("Unexpected line read");
      });
      const stats = populateBoundedWordDiffs(model.getPatchBuffer(), [hunk], { clock: () => 0 });
      assert.equal(stats.reasons.ambiguous, 16);
      assert.equal(stats.omittedPairs, stats.pairedLines);
      assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
      assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
      assert.equal(read.mock.callCount(), 0);
    }
  });

  it("retains positional detail in large nearly balanced replacements", () => {
    useDeterministicWordDiffClock();
    const before = Array.from({ length: 33 }, (_, i) => `width_${i} = 10`);
    const after = before.map((line) => line.replace("= 10", "= 11"));
    const model = build(replacement(before, [...after, "extra"]));
    assert.equal(model.getWordDiffStats().detailedPairs, 33);
  });

  it("omits a lone delimiter inside a collapsed or expanded block, preserving ordinary edits", () => {
    useDeterministicWordDiffClock();
    const literal = [
      "refs = {",
      ...Array.from({ length: 24 }, (_, i) => `    'k${i}': ${i},`),
      "}",
    ];
    const empty = ["refs = {}"];
    for (const [before, after] of [
      [literal, empty],
      [empty, literal],
    ]) {
      const patch = build(replacement(before, after));
      assert.equal(patch.getWordDiffStats().reasons.delimiter, 1);
      assert.equal(patch.getWordAdditionLayer().getMarkerCount(), 0);
      assert.equal(patch.getWordDeletionLayer().getMarkerCount(), 0);
    }
    const single = build(replacement(["refs = {"], empty));
    assert.equal(single.getWordAdditionLayer().getMarkerCount(), 1);
    const operator = build(replacement(["value == limit", "extra"], ["value != limit"]));
    assert.equal(operator.getWordAdditionLayer().getMarkerCount(), 1);
    const brackets = build(replacement(["value = data[key]", "extra"], ["value = data(key)"]));
    assert.ok(brackets.getWordAdditionLayer().getMarkerCount() > 0);
  });

  it("reports omitted detail when the monotonic line budget expires after diff completion", () => {
    const model = build(replacement(["before value"], ["after value"]));
    const hunks = model.getFilePatches()[0].getHunks();
    let calls = 0;
    const dateNow = Date.now;
    const stats = withDiffDateClock(() =>
      populateBoundedWordDiffs(model.getPatchBuffer(), hunks, {
        clock: () => (++calls < 5 ? 0 : 9),
      }),
    );
    assert.equal(stats.detailedPairs, 0);
    assert.equal(stats.omittedPairs, 1);
    assert.equal(stats.reasons.editOrTimeLimit, 1);
    assert.equal(model.getWordAdditionLayer().getMarkerCount(), 0);
    assert.equal(model.getWordDeletionLayer().getMarkerCount(), 0);
    assert.equal(Date.now, dateNow);
  });

  it("updates omission metadata after deferred expansion and removes it again after collapse", () => {
    const text = "a".repeat(WORD_DIFF_LIMITS.maxLineCodeUnits + 1);
    const model = build(replacement([text], ["b" + text]), { largeDiffThreshold: 0 });
    const file = model.getFilePatches()[0];
    assert.equal(model.getWordDiffStats().omittedPairs, 0);
    model.expandFilePatch(file);
    assert.equal(model.getWordDiffStats().omittedPairs, 1);
    model.collapseFilePatch(file);
    assert.equal(model.getWordDiffStats().omittedPairs, 0);
  });
});
