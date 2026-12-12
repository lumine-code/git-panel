/** @babel */
const NON_MARKER = { "<": /[^<]/, "|": /[^|]/, "=": /[^=]/, ">": /[^>]/ };

export function lineEnd(source, row) {
  if (row + 1 === source.lineCount) return source.length;
  const lf = source.lineStart(row + 1) - 1;
  return source.charCodeAt(lf - 1) === 13 ? lf - 1 : lf;
}

// Each parser, including recursive diff3 sides, reads the scan's immutable text.
export class EditorAdapter {
  constructor(source, startRow) {
    this.source = source;
    this.currentRow = startRow;
  }

  getCurrentRow() {
    return this.currentRow;
  }

  isAtBoundary(kinds, width) {
    if (this.isAtEnd()) return null;
    const { source, currentRow } = this;
    const start = source.lineStart(currentRow);
    const kind = String.fromCharCode(source.charCodeAt(start));
    if (!kinds.includes(kind)) return null;
    const end = start + width;
    const limit = lineEnd(source, currentRow);
    if (kind === "=") {
      if (end !== limit) return null;
    } else if (end >= limit || source.charCodeAt(end) !== 32) return null;
    for (const chunk of source.subtext(start, end).chunks())
      if (NON_MARKER[kind].test(chunk)) return null;
    return kind;
  }

  advanceRow() {
    this.currentRow++;
  }

  isAtEnd() {
    return this.currentRow >= this.source.lineCount;
  }
}
