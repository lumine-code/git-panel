import { diffWordsWithSpace } from "diff";

import { WORD_ADDITION_LAYER, WORD_DELETION_LAYER } from "./patch-buffer.js";
import {
  alignReplacement,
  MIN_SHARED_FRACTION,
  movedClosingDelimiter,
  skipPositionalDetail,
} from "./line-alignment.js";

export function populateWordDiffs(patchBuffer, hunks) {
  return populateBoundedWordDiffs(patchBuffer, hunks);
}

// Keep the population boundary observable by tests and pipeline profiling
// without replacing immutable native ESM bindings.
export const wordDiff = { populateWordDiffs, populateBoundedWordDiffs };

export const WORD_DIFF_LIMITS = Object.freeze({
  maxLineCodeUnits: 256 * 1024,
  maxEditLength: 256,
  lineTimeoutMs: 8,
  populationBudgetMs: 50,
});

function* rowsInRanges(ranges) {
  for (const { start, end } of ranges) {
    for (let row = start.row; row <= end.row; row++) yield row;
  }
}

export function createWordDiffStats() {
  return {
    pairedLines: 0,
    detailedPairs: 0,
    omittedPairs: 0,
    unchangedPairs: 0,
    reasons: {
      lineLength: 0,
      editOrTimeLimit: 0,
      populationBudget: 0,
      unrelated: 0,
      ambiguous: 0,
      delimiter: 0,
    },
    elapsedMs: 0,
  };
}

// `performance.now` measures real elapsed time even when test timers freeze Date.now.
export function populateBoundedWordDiffs(patchBuffer, hunks, options = {}) {
  const limits = { ...WORD_DIFF_LIMITS, ...options };
  const now = options.clock || (() => performance.now());
  const started = now();
  const stats = createWordDiffStats();
  patchBuffer.wordDiffStats = stats;

  const buffer = patchBuffer.getBuffer();
  buffer.batchMarkerLayerUpdates(() => {
    patchBuffer.getLayer(WORD_DELETION_LAYER).clear();
    patchBuffer.getLayer(WORD_ADDITION_LAYER).clear();
    for (const hunk of hunks) {
      const hunkStarted = now();
      const hunkStats = createWordDiffStats();
      hunk.wordDiffStats = hunkStats;
      const record = (result, count = 1) => {
        for (const summary of [stats, hunkStats]) {
          if (result === "unchanged") summary.unchangedPairs += count;
          else if (result === "detailed") summary.detailedPairs += count;
          else {
            summary.omittedPairs += count;
            summary.reasons[result] += count;
          }
        }
      };
      // A replacement may span hundreds of thousands of rows even when the
      // remaining budget only permits a few pairs. Keep the regions compact.
      const deletions = [];
      let deletedRows = 0;

      for (const region of hunk.getRegions()) {
        if (region.isDeletion()) {
          const range = region.getRange();
          deletions.push(range);
          deletedRows += range.getRowCount();
          continue;
        }
        // A missing-final-newline marker describes the preceding content.
        // It must not split a replacement into two unrelated runs.
        if (region.isNoNewline()) continue;
        if (deletedRows && region.isAddition()) {
          const addition = region.getRange();
          const addedRows = addition.getRowCount();
          const pairCount = Math.min(deletedRows, addedRows);
          const rows = rowsInRanges(deletions);
          let alignment = null;
          const oldRows = [];
          stats.pairedLines += pairCount;
          hunkStats.pairedLines += pairCount;

          for (let i = 0; i < pairCount; i++) {
            let remaining = limits.populationBudgetMs - (now() - started);
            if (remaining <= 0) {
              record("populationBudget", pairCount - i);
              break;
            }
            if (i === 0) {
              if (skipPositionalDetail(deletedRows, addedRows)) {
                record("ambiguous", pairCount);
                break;
              }
              alignment = alignReplacement(
                buffer,
                deletedRows,
                addedRows,
                (index) => {
                  oldRows[index] = rows.next().value;
                  return oldRows[index];
                },
                (index) => addition.start.row + index,
                limits.maxLineCodeUnits,
              );
              if (alignment) {
                remaining = limits.populationBudgetMs - (now() - started);
                if (remaining <= 0) {
                  record("populationBudget", pairCount);
                  break;
                }
              }
            }
            if (alignment?.ambiguous[i]) {
              record("ambiguous");
              continue;
            }
            const oldIndex = deletedRows > addedRows ? (alignment?.positions[i] ?? i) : i;
            const newIndex = addedRows > deletedRows ? (alignment?.positions[i] ?? i) : i;
            const result = markWordDiffForRows(
              patchBuffer,
              buffer,
              oldRows[oldIndex] ?? rows.next().value,
              addition.start.row + newIndex,
              Math.max(deletedRows, addedRows) >= 2 * pairCount,
              limits,
              remaining,
              now,
            );
            record(result);
          }
        }
        deletions.length = 0;
        deletedRows = 0;
      }
      hunkStats.elapsedMs = now() - hunkStarted;
    }
  });
  stats.elapsedMs = now() - started;
  Object.freeze(stats.reasons);
  Object.freeze(stats);
  return stats;
}

// A single changed ASCII word surrounded by identical tokens has a
// two-edit script. Keep punctuation and spacing on their respective sides.
// Leave changes to word boundaries, Unicode and large lines to the differ.
function changedWord(before, after) {
  if (
    before.length > 1024 ||
    after.length > 1024 ||
    /\P{ASCII}/u.test(before) ||
    /\P{ASCII}/u.test(after)
  )
    return null;
  let common = 0;
  while (common < before.length && before[common] === after[common]) common++;
  if (common === before.length && common === after.length) return null;
  let start = common;
  while (start && /\w/.test(before[start - 1])) start--;
  let left = common,
    right = common;
  while (left < before.length && /\w/.test(before[left])) left++;
  while (right < after.length && /\w/.test(after[right])) right++;
  if (left === start || right === start || before.slice(left) !== after.slice(right)) return null;
  return [
    { value: before.slice(0, start) },
    { value: before.slice(start, left), removed: true },
    { value: after.slice(start, right), added: true },
    { value: before.slice(left) },
  ];
}

function markWordDiffForRows(
  patchBuffer,
  buffer,
  deletionRow,
  additionRow,
  unevenRewrite,
  limits,
  remaining,
  now,
) {
  const deletionLength = buffer.lineLengthForRow(deletionRow);
  if (deletionLength > limits.maxLineCodeUnits) return "lineLength";
  const additionLength = buffer.lineLengthForRow(additionRow);
  if (additionLength > limits.maxLineCodeUnits) return "lineLength";
  if (
    (deletionLength === 0 && buffer.isRowBlank(additionRow)) ||
    (additionLength === 0 && buffer.isRowBlank(deletionRow))
  )
    return "unchanged";
  const deletionText = deletionLength ? buffer.lineForRow(deletionRow) : "";
  const additionText = additionLength ? buffer.lineForRow(additionRow) : "";
  if (unevenRewrite && movedClosingDelimiter(deletionText, additionText)) return "delimiter";
  // Repeated whitespace tokens can align across different word boundaries.
  // Keep a line that differs only in spacing out of the detailed highlights.
  if (deletionText.trim().replace(/\s+/g, " ") === additionText.trim().replace(/\s+/g, " ")) {
    return "unchanged";
  }
  // Whitespace-aware tokens preserve both source strings. diffWords may use
  // the added side's spacing in a common part, shifting the deleted columns.
  const lineStarted = now();
  const timeout = Math.min(limits.lineTimeoutMs, remaining);
  const changes =
    (limits.maxEditLength >= 2 && timeout > 0 ? changedWord(deletionText, additionText) : null) ??
    diffWordsWithSpace(deletionText, additionText, {
      timeout,
      maxEditLength: limits.maxEditLength,
    });
  if (!changes || now() - lineStarted > timeout) return "editOrTimeLimit";

  // Shared indentation, delimiters and call syntax alone don't establish a
  // meaningful edit. Keep the line colors but omit misleading word markers.
  let shared = 0;
  let changed = 0;
  for (const change of changes) {
    const length = change.value.replace(/[^\p{L}\p{N}_]+/gu, "").length;
    if (change.added || change.removed) changed += length;
    else shared += length;
  }
  if (!shared || (2 * shared) / (2 * shared + changed) < MIN_SHARED_FRACTION) return "unrelated";

  let deletionColumn = 0;
  let additionColumn = 0;

  for (const change of changes) {
    if (change.removed) {
      if (/\S/.test(change.value)) {
        patchBuffer.markRange(
          WORD_DELETION_LAYER,
          [
            [deletionRow, deletionColumn],
            [deletionRow, deletionColumn + change.value.length],
          ],
          { invalidate: "never", exclusive: true },
        );
      }
      deletionColumn += change.value.length;
    } else if (change.added) {
      if (/\S/.test(change.value)) {
        patchBuffer.markRange(
          WORD_ADDITION_LAYER,
          [
            [additionRow, additionColumn],
            [additionRow, additionColumn + change.value.length],
          ],
          { invalidate: "never", exclusive: true },
        );
      }
      additionColumn += change.value.length;
    } else {
      deletionColumn += change.value.length;
      additionColumn += change.value.length;
    }
  }
  return "detailed";
}
