/** @babel */

export const MIN_SHARED_FRACTION = 0.4;
const MAX_ALIGNMENT_ROWS = 32;
const MAX_ALIGNMENT_LINE_LENGTH = 1024;

// For small uneven replacements, place gaps where the surrounding lines
// share the most text. Keep source order and prefer the earliest match on
// ties. Both the word markers and the two-column projection use this map.
export function alignReplacement(
  buffer,
  oldCount,
  newCount,
  oldRow,
  newRow,
  maxLength = MAX_ALIGNMENT_LINE_LENGTH,
) {
  const short = Math.min(oldCount, newCount);
  const long = Math.max(oldCount, newCount);
  if (!short || short === long || long > MAX_ALIGNMENT_ROWS) return null;

  function tokens(row) {
    if (buffer.lineLengthForRow(row) > Math.min(maxLength, MAX_ALIGNMENT_LINE_LENGTH)) return null;
    const words = new Set(buffer.lineForRow(row).match(/[\p{L}\p{N}_]+/gu));
    let length = 0;
    for (const word of words) length += word.length;
    return { words, length };
  }
  const [shortRow, longRow] = oldCount < newCount ? [oldRow, newRow] : [newRow, oldRow];
  const shorter = Array.from({ length: short }, (_, i) => tokens(shortRow(i)));
  const longer = Array.from({ length: long }, (_, i) => tokens(longRow(i)));

  // Each shorter row can skip up to long - short rows on the other side.
  const gaps = long - short;
  const scores = new Float64Array(gaps + 1);
  const offsets = Array.from({ length: short }, () => new Uint8Array(gaps + 1));
  for (let i = short - 1; i >= 0; i--) {
    for (let gap = gaps; gap >= 0; gap--) {
      const a = shorter[i];
      const b = longer[i + gap];
      if (a?.length && b?.length) {
        let shared = 0;
        for (const word of a.words) if (b.words.has(word)) shared += word.length;
        const similarity = (2 * shared) / (a.length + b.length);
        if (similarity >= MIN_SHARED_FRACTION) scores[gap] += similarity;
      }
      if (gap < gaps && scores[gap + 1] > scores[gap]) {
        scores[gap] = scores[gap + 1];
        offsets[i][gap] = offsets[i][gap + 1];
      } else {
        offsets[i][gap] = gap;
      }
    }
  }
  let gap = 0;
  return offsets.map((row, i) => {
    gap = row[gap];
    return i + gap;
  });
}
