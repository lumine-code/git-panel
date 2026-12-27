import { TextBuffer } from "lumine";

export function textSource(value = "") {
  return TextBuffer.createTextSnapshot(value);
}

// Accumulate short strings in bounded blocks. Large shared snapshots go
// straight into the result without reading their contents.
const BLOCK_UNITS = 16 * 1024;
const INLINE_ROW_UNITS = 1024;

export function joinSources(parts, separator = "") {
  let result = textSource();
  let text = "";
  let first = true;
  function flush() {
    if (!text.length) return;
    result = result.replace(result.length, result.length, text);
    text = "";
  }
  function append(value) {
    if (typeof value !== "string" || value.length > BLOCK_UNITS) {
      flush();
      result = result.replace(result.length, result.length, value);
    } else {
      text += value;
      if (text.length >= BLOCK_UNITS) flush();
    }
  }
  for (const part of parts) {
    if (!first && separator) append(separator);
    append(part);
    first = false;
  }
  flush();
  return result;
}

export function rowSource(buffer, row) {
  if (row === null) return "";
  const length = buffer.lineLengthForRow(row);
  return length <= INLINE_ROW_UNITS
    ? buffer.lineForRow(row)
    : buffer.getTextSnapshotInRange([
        [row, 0],
        [row, length],
      ]);
}

export function chompSource(source) {
  let end = source.length;
  if (end && source.charCodeAt(end - 1) === 10) {
    end--;
    if (end && source.charCodeAt(end - 1) === 13) end--;
  }
  return source.subtext(0, end);
}

export async function* utf8Chunks(value) {
  let carry = "";
  for (const chunk of textSource(value).chunks()) {
    let text = carry + chunk;
    const last = text.charCodeAt(text.length - 1);
    carry = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
    if (carry) text = text.slice(0, -1);
    if (text) yield Buffer.from(text, "utf8");
  }
  if (carry) yield Buffer.from(carry, "utf8");
}
