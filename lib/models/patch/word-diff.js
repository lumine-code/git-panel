/** @babel */
import { diffWordsWithSpace } from "diff";

import { WORD_ADDITION_LAYER, WORD_DELETION_LAYER } from "./patch-buffer.js";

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

// `performance.now` measures real elapsed time even when test timers freeze Date.now.
export function populateBoundedWordDiffs(patchBuffer, hunks, options = {}) {
  const limits = { ...WORD_DIFF_LIMITS, ...options };
  const now = options.clock || (() => performance.now());
  const started = now();
  const stats = {
    pairedLines: 0,
    detailedPairs: 0,
    omittedPairs: 0,
    unchangedPairs: 0,
    reasons: { lineLength: 0, editOrTimeLimit: 0, populationBudget: 0 },
    elapsedMs: 0,
  };
  patchBuffer.wordDiffStats = stats;

  const buffer = patchBuffer.getBuffer();
  buffer.batchMarkerLayerUpdates(() => {
    patchBuffer.getLayer(WORD_DELETION_LAYER).clear();
    patchBuffer.getLayer(WORD_ADDITION_LAYER).clear();
    for (const hunk of hunks) {
      const hunkStarted = now();
      const hunkStats = {
        pairedLines: 0,
        detailedPairs: 0,
        omittedPairs: 0,
        unchangedPairs: 0,
        reasons: { lineLength: 0, editOrTimeLimit: 0, populationBudget: 0 },
        elapsedMs: 0,
      };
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
        if (deletedRows && region.isAddition()) {
          const addition = region.getRange();
          const pairCount = Math.min(deletedRows, addition.getRowCount());
          const rows = rowsInRanges(deletions);
          stats.pairedLines += pairCount;
          hunkStats.pairedLines += pairCount;

          for (let i = 0; i < pairCount; i++) {
            const remaining = limits.populationBudgetMs - (now() - started);
            if (remaining <= 0) {
              record("populationBudget", pairCount - i);
              break;
            }
            const result = markWordDiffForRows(
              patchBuffer,
              buffer,
              rows.next().value,
              addition.start.row + i,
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

function markWordDiffForRows(
  patchBuffer,
  buffer,
  deletionRow,
  additionRow,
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
  // Repeated whitespace tokens can align across different word boundaries.
  // Keep a line that differs only in spacing out of the detailed highlights.
  if (deletionText.trim().replace(/\s+/g, " ") === additionText.trim().replace(/\s+/g, " ")) {
    return "unchanged";
  }
  // Whitespace-aware tokens preserve both source strings. diffWords may use
  // the added side's spacing in a common part, shifting the deleted columns.
  const lineStarted = now();
  const timeout = Math.min(limits.lineTimeoutMs, remaining);
  const changes = diffWordsWithSpace(deletionText, additionText, {
    timeout,
    maxEditLength: limits.maxEditLength,
  });
  if (!changes || now() - lineStarted > timeout) return "editOrTimeLimit";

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
