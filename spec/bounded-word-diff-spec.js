/** @babel */
import { buildMultiFilePatch } from "../lib/models/patch/index.js";
import { populateBoundedWordDiffs, WORD_DIFF_LIMITS } from "../lib/models/patch/word-diff.js";
import { useDeterministicWordDiffClock, withDiffDateClock } from "./helpers/word-diff-clock.js";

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

  it("skips lines exceeding the UTF-16 code-unit ceiling without changing raw patch or staging coordinates", () => {
    const long = "a".repeat(WORD_DIFF_LIMITS.maxLineCodeUnits + 1);
    const raw = replacement([long], ["b" + long]);
    const model = build(raw, { preserveOriginal: true });
    const stats = model.getWordDiffStats();
    expect(stats.omittedPairs).toBe(1);
    expect(stats.reasons.lineLength).toBe(1);
    expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
    expect(model.getAdditionLayer().getMarkerCount()).toBe(1);
    expect(model.getDeletionLayer().getMarkerCount()).toBe(1);
    expect(model.getFilePatches()[0].getRawContentPatch()).toBe(raw);
    const read = spyOn(model.getBuffer(), "lineForRow").and.throwError(
      "Must reject before reading the whole line",
    );
    const repeated = populateBoundedWordDiffs(
      model.getPatchBuffer(),
      model.getFilePatches()[0].getHunks(),
    );
    expect(repeated.reasons.lineLength).toBe(1);
    expect(read).not.toHaveBeenCalled();
    const staged = model.getStagePatchForLines(new Set([0, 1]));
    owned.push(staged);
    expect(staged.toString().trimEnd()).toBe(model.toString().trimEnd());
    expect(model.getHunkAt(1).getNewRowAt(1)).toBe(1);
  });

  it("respects the custom length and time budgets while aligning uneven replacements", () => {
    const model = build(replacement(["old value", "second value"], ["new value"]));
    const buffer = model.getBuffer();
    const read = spyOn(buffer, "lineForRow").and.callThrough();
    const populate = (options) =>
      populateBoundedWordDiffs(
        model.getPatchBuffer(),
        model.getFilePatches()[0].getHunks(),
        options,
      );
    expect(populate({ maxLineCodeUnits: 4, clock: () => 0 }).reasons.lineLength).toBe(1);
    expect(read).not.toHaveBeenCalled();
    let tick = 0;
    expect(populate({ populationBudgetMs: 3, clock: () => tick++ }).reasons.populationBudget).toBe(
      1,
    );
    expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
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
    expect(stats.omittedPairs).toBe(1);
    expect(stats.reasons.editOrTimeLimit).toBe(1);
    expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
    expect(model.toString()).toBe(raw);
  });

  it("checks long blank replacements against an empty line without reading either string", () => {
    const spaces = "\t \u00a0".repeat(60000);
    const model = build(replacement(["", spaces], [spaces, ""]));
    const buffer = model.getBuffer();
    const read = spyOn(buffer, "lineForRow").and.throwError("Unexpected line read");
    const stats = populateBoundedWordDiffs(
      model.getPatchBuffer(),
      model.getFilePatches()[0].getHunks(),
      { clock: () => 0 },
    );
    expect(stats.unchangedPairs).toBe(2);
    expect(read).not.toHaveBeenCalled();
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
    expect(stats.pairedLines).toBe(30);
    expect(stats.detailedPairs).toBeGreaterThan(0);
    expect(stats.omittedPairs).toBeGreaterThan(0);
    expect(stats.reasons.populationBudget).toBe(stats.omittedPairs);
    expect(stats.detailedPairs + stats.omittedPairs + stats.unchangedPairs).toBe(30);
    expect(model.getAdditionLayer().getMarkerCount()).toBe(1);
  });

  it("keeps exact UTF-16 columns for normal emoji replacements", () => {
    useDeterministicWordDiffClock();
    const model = build(replacement(["😀 old value"], ["😀 new value"]));
    expect(model.getWordDiffStats().omittedPairs).toBe(0);
    const oldRange = model.getWordDeletionLayer().getMarkers()[0].getRange();
    const newRange = model.getWordAdditionLayer().getMarkers()[0].getRange();
    expect([oldRange.start.row, oldRange.start.column, oldRange.end.column]).toEqual([0, 3, 6]);
    expect([newRange.start.row, newRange.start.column, newRange.end.column]).toEqual([1, 3, 6]);
  });

  it("omits inline markers on unrelated headings even when the call syntax matches", () => {
    useDeterministicWordDiffClock();
    const model = build(
      replacement(
        ["doc.s(1, r'Rozdział pierwszy') #?#", "other content", ""],
        ["doc.s(2, r'Zestawienie wyników') #?#"],
      ),
    );
    expect(model.getWordDiffStats().reasons.unrelated).toBe(1);
    expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
    expect(model.getWordDeletionLayer().getMarkerCount()).toBe(0);
    expect(model.getAdditionLayer().getMarkerCount()).toBe(1);
    expect(model.getDeletionLayer().getMarkerCount()).toBe(1);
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
      expect(model.getWordDiffStats().reasons.ambiguous).toBe(1);
      expect(model.getWordDeletionLayer().getMarkerCount()).toBe(0);
      expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
      expect(model.getDeletionLayer().getMarkerCount()).toBe(1);
      expect(model.getAdditionLayer().getMarkerCount()).toBe(1);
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
    expect(model.getWordDiffStats().reasons.ambiguous).toBe(1);
    const rows = (layer) => layer.getMarkers().map((m) => m.getRange().start.row);
    expect(rows(model.getWordDeletionLayer())).toEqual([2]);
    expect(rows(model.getWordAdditionLayer())).toEqual([5]);
  });

  it("still highlights an isolated argument change and distinct calls with shared syntax", () => {
    useDeterministicWordDiffClock();
    const single = build(replacement(["s.new('C4' )"], ["    s.new(idm)"]));
    expect(single.getWordDiffStats().detailedPairs).toBe(1);
    const model = build(
      replacement(
        ["s.new('width', 1)", "s.new('height', 2)"],
        ["setup()", "s.new('width', 3)", "s.new('height', 4)"],
      ),
    );
    expect(model.getWordDiffStats().detailedPairs).toBe(2);
    expect(
      model
        .getWordAdditionLayer()
        .getMarkers()
        .map((m) => m.getRange().start.row),
    ).toEqual([3, 4]);
  });

  it("skips positional detail for a 16-to-47 rewrite without scanning either block", () => {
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
      expect(staged.toString().replace(/\n+$/, "")).toBe(original.replace(/\n+$/, ""));
      const read = spyOn(model.getBuffer(), "lineForRow").and.throwError("Unexpected line read");
      const stats = populateBoundedWordDiffs(model.getPatchBuffer(), [hunk], { clock: () => 0 });
      expect(stats.reasons.ambiguous).toBe(16);
      expect(stats.omittedPairs).toBe(stats.pairedLines);
      expect(model.getWordDeletionLayer().getMarkerCount()).toBe(0);
      expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("retains positional detail in large nearly balanced replacements", () => {
    useDeterministicWordDiffClock();
    const before = Array.from({ length: 33 }, (_, i) => `width_${i} = 10`);
    const after = before.map((line) => line.replace("= 10", "= 11"));
    const model = build(replacement(before, [...after, "extra"]));
    expect(model.getWordDiffStats().detailedPairs).toBe(33);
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
      expect(patch.getWordDiffStats().reasons.delimiter).toBe(1);
      expect(patch.getWordAdditionLayer().getMarkerCount()).toBe(0);
      expect(patch.getWordDeletionLayer().getMarkerCount()).toBe(0);
    }
    const single = build(replacement(["refs = {"], empty));
    expect(single.getWordAdditionLayer().getMarkerCount()).toBe(1);
    const operator = build(replacement(["value == limit", "extra"], ["value != limit"]));
    expect(operator.getWordAdditionLayer().getMarkerCount()).toBe(1);
    const brackets = build(replacement(["value = data[key]", "extra"], ["value = data(key)"]));
    expect(brackets.getWordAdditionLayer().getMarkerCount()).toBeGreaterThan(0);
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
    expect(stats.detailedPairs).toBe(0);
    expect(stats.omittedPairs).toBe(1);
    expect(stats.reasons.editOrTimeLimit).toBe(1);
    expect(model.getWordAdditionLayer().getMarkerCount()).toBe(0);
    expect(model.getWordDeletionLayer().getMarkerCount()).toBe(0);
    expect(Date.now).toBe(dateNow);
  });

  it("updates omission metadata after deferred expansion and removes it again after collapse", () => {
    const text = "a".repeat(WORD_DIFF_LIMITS.maxLineCodeUnits + 1);
    const model = build(replacement([text], ["b" + text]), { largeDiffThreshold: 0 });
    const file = model.getFilePatches()[0];
    expect(model.getWordDiffStats().omittedPairs).toBe(0);
    model.expandFilePatch(file);
    expect(model.getWordDiffStats().omittedPairs).toBe(1);
    model.collapseFilePatch(file);
    expect(model.getWordDiffStats().omittedPairs).toBe(0);
  });
});
