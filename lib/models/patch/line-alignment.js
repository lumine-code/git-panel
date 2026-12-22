/** @babel */

export const MIN_SHARED_FRACTION = 0.4;
const MAX_ALIGNMENT_ROWS = 32;
const MAX_ALIGNMENT_LINE_LENGTH = 1024;
const MIN_LEADING_SIMILARITY = 0.75;

// Beyond the alignment budget the layout pairs by position. When at least
// half the longer run has no partner, a shared row number is too weak a
// reason to mark individual words.
export function skipPositionalDetail(oldCount, newCount) {
  const long = Math.max(oldCount, newCount);
  return long > MAX_ALIGNMENT_ROWS && long >= 2 * Math.min(oldCount, newCount);
}

// Compare the amount of shared text so a shorter argument cannot win
// a tie between similar calls. In a balanced run, repeated identical
// candidates produce the same word edits whichever copy is chosen.
function consider(line, candidate, shared, balanced) {
  if (shared > line.best) {
    line.best = shared;
    line.partner = candidate.text;
  } else if (shared === line.best && (!balanced || line.partner !== candidate.text)) {
    line.partner = null;
  }
}

function tokens(text) {
  if (!text || text.length > MAX_ALIGNMENT_LINE_LENGTH) return null;
  const words = new Set(text.match(/[\p{L}\p{N}_]+/gu));
  let length = 0;
  for (const word of words) length += word.length;
  return { text, words, length, best: 0, partner: null };
}

function sharedLength(a, b) {
  if (!a?.length || !b?.length) return 0;
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared += word.length;
  return shared;
}

// A block can move its closing delimiter onto its opening line, or back
// onto a separate line. A bracket substitution is still a genuine edit.
export function movedClosingDelimiter(before, after) {
  const a = before.trim();
  const b = after.trim();
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  const closing = { "(": ")", "[": "]", "{": "}" }[shorter.at(-1)];
  if (!closing || !longer.startsWith(shorter)) return false;
  const suffix = longer.slice(shorter.length).trim();
  return suffix.startsWith(closing) && /^[)\]},;\s]+$/.test(suffix);
}

// Separate an edited leading line from a rewrite immediately following it.
// Check the two edges of the similarity matrix only, before building markers.
export function hasLeadingEdit(oldCount, newCount, oldText, newText) {
  if (
    oldCount === newCount ||
    Math.min(oldCount, newCount) < 2 ||
    Math.max(oldCount, newCount) > MAX_ALIGNMENT_ROWS
  )
    return false;
  const a = tokens(oldText(0));
  const b = tokens(newText(0));
  const shared = sharedLength(a, b);
  if (!shared || (2 * shared) / (a.length + b.length) < MIN_LEADING_SIMILARITY) return false;
  if (movedClosingDelimiter(a.text, b.text)) return false;
  for (let i = 1; i < oldCount; i++)
    if (sharedLength(tokens(oldText(i)), b) >= shared) return false;
  for (let j = 1; j < newCount; j++)
    if (sharedLength(a, tokens(newText(j))) >= shared) return false;
  return true;
}

// The layout must place every row even on ties. Word highlights additionally
// require a unique match in both directions. Check all candidates, including
// those outside the order-preserving alignment's available gaps.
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
  if (!short || long === 1 || long > MAX_ALIGNMENT_ROWS) return null;

  function read(row) {
    const size = buffer.lineLengthForRow(row);
    if (!size || size > Math.min(maxLength, MAX_ALIGNMENT_LINE_LENGTH)) return null;
    return tokens(buffer.lineForRow(row));
  }
  const [shortRow, longRow] = oldCount < newCount ? [oldRow, newRow] : [newRow, oldRow];
  const shorter = Array.from({ length: short }, (_, i) => read(shortRow(i)));
  const longer = Array.from({ length: long }, (_, i) => read(longRow(i)));

  const gaps = long - short;
  const similarities = new Float64Array(short * long);
  for (let i = 0; i < short; i++) {
    const a = shorter[i];
    if (!a?.length) continue;
    for (let j = 0; j < long; j++) {
      const b = longer[j];
      if (!b?.length) continue;
      const shared = sharedLength(a, b);
      const similarity = (2 * shared) / (a.length + b.length);
      if (similarity < MIN_SHARED_FRACTION) continue;
      similarities[i * long + j] = similarity;
      consider(a, b, shared, !gaps);
      consider(b, a, shared, !gaps);
    }
  }

  function ambiguous(i, j) {
    if (!similarities[i * long + j]) return false;
    const a = shorter[i],
      b = longer[j];
    return a.partner !== b.text || b.partner !== a.text;
  }

  // Only reliable matches may open a gap. On ties keep consecutive rows
  // together and put any remaining padding at the end of the block.
  const scores = new Float64Array(gaps + 1);
  const offsets = Array.from({ length: short }, () => new Uint8Array(gaps + 1));
  for (let i = short - 1; i >= 0; i--) {
    for (let gap = gaps; gap >= 0; gap--) {
      if (!ambiguous(i, i + gap)) scores[gap] += similarities[i * long + i + gap];
      if (gap < gaps && scores[gap + 1] > scores[gap]) {
        scores[gap] = scores[gap + 1];
        offsets[i][gap] = offsets[i][gap + 1];
      } else {
        offsets[i][gap] = gap;
      }
    }
  }
  let gap = 0;
  const positions = offsets.map((row, i) => {
    gap = row[gap];
    return i + gap;
  });
  return { positions, ambiguous: positions.map((j, i) => ambiguous(i, j)) };
}
