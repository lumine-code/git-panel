import { patchKey } from "../patch-document.js";
import PatchBuffer from "./patch-buffer.js";
import Hunk from "./hunk.js";
import File, { nullFile } from "./file.js";
import Patch, { DEFERRED, EXPANDED, REMOVED } from "./patch.js";
import { Unchanged, Addition, Deletion, NoNewline } from "./region.js";
import FilePatch from "./file-patch.js";
import MultiFilePatch from "./multi-file-patch.js";
import { wordDiff } from "./word-diff.js";
import { hasLeadingEdit } from "./line-alignment.js";

export const DEFAULT_OPTIONS = {
  // Number of lines after which we consider the diff "large"
  largeDiffThreshold: 800,

  // Map of file path (relative to repository root) to Patch render status (EXPANDED, COLLAPSED, DEFERRED)
  renderStatusOverrides: {},

  // Existing patch buffer to render onto
  patchBuffer: null,

  preserveOriginal: false,

  // Paths of file patches that have been removed from the patch before parsing
  removed: new Set(),
};

export function buildFilePatch(diffs, options) {
  return buildFilePatchModel(diffs, options, true);
}

// Repository reads can defer word highlights until the next turn. The
// synchronous diff service always returns a complete patch.
export function buildFilePatchModel(diffs, options, populateWords = false) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const patchBuffer = new PatchBuffer();

  let filePatch;
  try {
    if (diffs.length === 0) {
      filePatch = emptyDiffFilePatch();
    } else if (diffs.length === 1) {
      filePatch = singleDiffFilePatch(diffs[0], patchBuffer, opts);
    } else if (diffs.length === 2) {
      filePatch = dualDiffFilePatch(diffs[0], diffs[1], patchBuffer, opts);
    } else {
      throw new Error(`Unexpected number of diffs: ${diffs.length}`);
    }

    // Delete the trailing newline.
    patchBuffer.deleteLastNewline();

    return new MultiFilePatch({ patchBuffer, filePatches: [filePatch], populateWords });
  } finally {
    filePatch?.dispose();
    patchBuffer.dispose();
  }
}

// A selected path can occur on both sides of the index. Only the two halves
// of a type change within one side may be paired.
export function buildSelectionPatch(entries, options) {
  const patchBuffer = new PatchBuffer();
  const filePatches = [];
  try {
    for (const { stagingStatus, diffs } of entries) {
      if (!diffs.length) continue;
      const path = diffs[0].oldPath ?? diffs[0].newPath;
      const override = options?.renderStatusOverrides?.[patchKey(path, stagingStatus)];
      const opts = {
        ...DEFAULT_OPTIONS,
        ...options,
        stagingStatus,
        renderStatusOverrides: override ? { [path]: override } : {},
      };
      const file =
        diffs.length === 1
          ? singleDiffFilePatch(diffs[0], patchBuffer, opts)
          : dualDiffFilePatch(diffs[0], diffs[1], patchBuffer, opts);
      filePatches.push(file);
    }
    patchBuffer.deleteLastNewline();
    return new MultiFilePatch({ patchBuffer, filePatches });
  } finally {
    for (const file of filePatches) file.dispose();
    patchBuffer.dispose();
  }
}

export function buildMultiFilePatch(diffs, options) {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  const patchBuffer = new PatchBuffer({ forDisplay: opts.forDisplay });
  const filePatches = [];
  try {
    const byPath = new Map();
    const actions = [];

    let index = 0;
    for (const diff of diffs) {
      const thePath = diff.oldPath || diff.newPath;

      if (diff.status === "added" || diff.status === "deleted") {
        // Potential paired diff. Either a symlink deletion + content addition or a symlink addition +
        // content deletion.
        const otherHalf = byPath.get(thePath);
        if (otherHalf) {
          // The second half. Complete the paired diff, or fail if they have unexpected statuses or modes.
          const [otherDiff, otherIndex] = otherHalf;
          actions[otherIndex] = (function (_diff, _otherDiff) {
            return () => dualDiffFilePatch(_diff, _otherDiff, patchBuffer, opts);
          })(diff, otherDiff);
          byPath.delete(thePath);
        } else {
          // The first half we've seen.
          byPath.set(thePath, [diff, index]);
          index++;
        }
      } else {
        actions[index] = (function (_diff) {
          return () => singleDiffFilePatch(_diff, patchBuffer, opts);
        })(diff);
        index++;
      }
    }

    // Populate unpaired diffs that looked like they could be part of a pair, but weren't.
    for (const [unpairedDiff, originalIndex] of byPath.values()) {
      actions[originalIndex] = (function (_unpairedDiff) {
        return () => singleDiffFilePatch(_unpairedDiff, patchBuffer, opts);
      })(unpairedDiff);
    }

    for (const action of actions) filePatches.push(action());

    // Delete the final trailing newline from the last non-empty patch.
    patchBuffer.deleteLastNewline();

    // Append hidden patches corresponding to each removed file.
    for (const removedPath of opts.removed) {
      const removedFile = new File({ path: removedPath });
      const removedMarker = patchBuffer.markPosition(
        Patch.layerName,
        patchBuffer.getBuffer().getEndPosition(),
        {
          invalidate: "never",
          exclusive: false,
        },
      );
      filePatches.push(
        FilePatch.createHiddenFilePatch(
          removedFile,
          removedFile,
          removedMarker,
          REMOVED,
          /* istanbul ignore next */
          () => {
            throw new Error(`Attempt to expand removed file patch ${removedPath}`);
          },
        ),
      );
    }

    return new MultiFilePatch({ patchBuffer, filePatches });
  } finally {
    for (const filePatch of filePatches) filePatch.dispose();
    patchBuffer.dispose();
  }
}

function emptyDiffFilePatch() {
  return FilePatch.createNull();
}

function singleDiffFilePatch(diff, patchBuffer, opts) {
  const wasSymlink = diff.oldMode === File.modes.SYMLINK;
  const isSymlink = diff.newMode === File.modes.SYMLINK;

  let oldSymlink = null;
  let newSymlink = null;
  if (wasSymlink && !isSymlink) {
    oldSymlink = findDiffLineText(diff, "deleted");
  } else if (!wasSymlink && isSymlink) {
    newSymlink = findDiffLineText(diff, "added");
  } else if (wasSymlink && isSymlink) {
    oldSymlink = findDiffLineText(diff, "deleted");
    newSymlink = findDiffLineText(diff, "added");
  }

  const oldFile =
    diff.oldPath !== null || diff.oldMode !== null
      ? new File({ path: diff.oldPath, mode: diff.oldMode, symlink: oldSymlink })
      : nullFile;
  const newFile =
    diff.newPath !== null || diff.newMode !== null
      ? new File({ path: diff.newPath, mode: diff.newMode, symlink: newSymlink })
      : nullFile;

  const renderStatusOverride =
    (oldFile.isPresent() &&
      Object.hasOwn(opts.renderStatusOverrides, oldFile.getPath()) &&
      opts.renderStatusOverrides[oldFile.getPath()]) ||
    (newFile.isPresent() &&
      Object.hasOwn(opts.renderStatusOverrides, newFile.getPath()) &&
      opts.renderStatusOverrides[newFile.getPath()]) ||
    undefined;

  const renderStatus = renderStatusOverride || (isDiffLarge([diff], opts) && DEFERRED) || EXPANDED;
  const rawPatches = opts.preserveOriginal ? { content: diff } : null;

  if (!renderStatus.isVisible()) {
    const patchMarker = patchBuffer.markPosition(
      Patch.layerName,
      patchBuffer.getBuffer().getEndPosition(),
      {
        invalidate: "never",
        exclusive: false,
      },
    );

    const patch = Patch.createHiddenPatch(
      patchMarker,
      renderStatus,
      () => {
        const subPatchBuffer = new PatchBuffer();
        try {
          const [hunks, nextPatchMarker] = buildHunks(diff, subPatchBuffer, opts);
          const nextPatch = new Patch({ status: diff.status, hunks, marker: nextPatchMarker });

          subPatchBuffer.deleteLastNewline();
          wordDiff.populateWordDiffs(subPatchBuffer, hunks);
          return { patch: nextPatch, patchBuffer: subPatchBuffer };
        } catch (error) {
          subPatchBuffer.dispose();
          throw error;
        }
      },
      null,
      diff.hunks.map(hunkSummary),
    );
    return new FilePatch(oldFile, newFile, patch, rawPatches, {
      binary: diff.binary,
      stagingStatus: opts.stagingStatus,
    });
  } else {
    const [hunks, patchMarker] = buildHunks(diff, patchBuffer, opts);
    const patch = new Patch({ status: diff.status, hunks, marker: patchMarker });

    return new FilePatch(oldFile, newFile, patch, rawPatches, {
      binary: diff.binary,
      stagingStatus: opts.stagingStatus,
    });
  }
}

function dualDiffFilePatch(diff1, diff2, patchBuffer, opts) {
  let modeChangeDiff, contentChangeDiff;
  if (diff1.oldMode === File.modes.SYMLINK || diff1.newMode === File.modes.SYMLINK) {
    modeChangeDiff = diff1;
    contentChangeDiff = diff2;
  } else {
    modeChangeDiff = diff2;
    contentChangeDiff = diff1;
  }

  const filePath = contentChangeDiff.oldPath || contentChangeDiff.newPath;
  const symlink = findDiffLineText(
    modeChangeDiff,
    modeChangeDiff.status === "added" ? "added" : "deleted",
  );

  let status;
  let oldMode, newMode;
  let oldSymlink = null;
  let newSymlink = null;
  if (modeChangeDiff.status === "added") {
    // contents were deleted and replaced with symlink
    status = "deleted";
    oldMode = contentChangeDiff.oldMode;
    newMode = modeChangeDiff.newMode;
    newSymlink = symlink;
  } else if (modeChangeDiff.status === "deleted") {
    // contents were added after symlink was deleted
    status = "added";
    oldMode = modeChangeDiff.oldMode;
    oldSymlink = symlink;
    newMode = contentChangeDiff.newMode;
  } else {
    throw new Error(`Invalid mode change diff status: ${modeChangeDiff.status}`);
  }

  const oldFile = new File({ path: filePath, mode: oldMode, symlink: oldSymlink });
  const newFile = new File({ path: filePath, mode: newMode, symlink: newSymlink });

  const renderStatus =
    (Object.hasOwn(opts.renderStatusOverrides, filePath) && opts.renderStatusOverrides[filePath]) ||
    (isDiffLarge([contentChangeDiff], opts) && DEFERRED) ||
    EXPANDED;
  const rawPatches = opts.preserveOriginal
    ? { content: contentChangeDiff, mode: modeChangeDiff }
    : null;

  if (!renderStatus.isVisible()) {
    const patchMarker = patchBuffer.markPosition(
      Patch.layerName,
      patchBuffer.getBuffer().getEndPosition(),
      {
        invalidate: "never",
        exclusive: false,
      },
    );

    const patch = Patch.createHiddenPatch(
      patchMarker,
      renderStatus,
      () => {
        const subPatchBuffer = new PatchBuffer();
        try {
          const [hunks, nextPatchMarker] = buildHunks(contentChangeDiff, subPatchBuffer, opts);
          const nextPatch = new Patch({ status, hunks, marker: nextPatchMarker });

          subPatchBuffer.deleteLastNewline();
          wordDiff.populateWordDiffs(subPatchBuffer, hunks);
          return { patch: nextPatch, patchBuffer: subPatchBuffer };
        } catch (error) {
          subPatchBuffer.dispose();
          throw error;
        }
      },
      null,
      contentChangeDiff.hunks.map(hunkSummary),
    );
    return new FilePatch(oldFile, newFile, patch, rawPatches, {
      binary: contentChangeDiff.binary,
      stagingStatus: opts.stagingStatus,
    });
  } else {
    const [hunks, patchMarker] = buildHunks(contentChangeDiff, patchBuffer, opts);
    const patch = new Patch({ status, hunks, marker: patchMarker });

    return new FilePatch(oldFile, newFile, patch, rawPatches, {
      binary: contentChangeDiff.binary,
      stagingStatus: opts.stagingStatus,
    });
  }
}

const CHANGEKIND = {
  "+": Addition,
  "-": Deletion,
  " ": Unchanged,
  "\\": NoNewline,
};

const STRUCTURED_CHANGEKIND = {
  added: Addition,
  deleted: Deletion,
  context: Unchanged,
  nonewline: NoNewline,
};

function diffLineText(line) {
  return typeof line === "string" ? line.slice(1) : line.text;
}

function diffLineKind(line) {
  if (typeof line !== "string") return line.kind;
  return { "+": "added", "-": "deleted", " ": "context", "\\": "nonewline" }[line[0]];
}

function findDiffLineText(diff, kind) {
  for (const hunk of diff.hunks) {
    const line = hunk.lines.find((candidate) => diffLineKind(candidate) === kind);
    if (line) return diffLineText(line);
  }
  return null;
}

function diffLine(line) {
  if (typeof line === "string") {
    return { RegionKind: CHANGEKIND[line[0]], text: line.slice(1), kind: line[0] };
  }

  return {
    RegionKind: STRUCTURED_CHANGEKIND[line.kind],
    // Core represents the no-newline marker semantically. Keep the canonical
    // payload in the patch buffer so partial-stage serialization remains a
    // valid patch accepted by `git apply`.
    text: line.kind === "nonewline" ? " No newline at end of file" : line.text,
    kind: line.kind,
  };
}

function hunkSummary(rawHunk) {
  return {
    oldStartRow: rawHunk.oldStartLine ?? rawHunk.oldStart,
    newStartRow: rawHunk.newStartLine ?? rawHunk.newStart,
    oldRowCount: rawHunk.oldLineCount ?? rawHunk.oldLines,
    newRowCount: rawHunk.newLineCount ?? rawHunk.newLines,
    sectionHeading: rawHunk.heading ?? "",
  };
}

// Git emits all removals before all additions. Move an unmistakable
// leading edit beside its original, keeping each side's source order.
// Build regions in this order so staging just the pair also inserts it
// before the unselected lines that will become context.
function groupedRows(lines) {
  let sourceRows;
  for (let start = 0; start < lines.length;) {
    if (diffLineKind(lines[start]) !== "deleted") {
      start++;
      continue;
    }
    let split = start + 1;
    while (split < lines.length && diffLineKind(lines[split]) === "deleted") split++;
    let end = split;
    while (end < lines.length && diffLineKind(lines[end]) === "added") end++;
    if (
      (end === lines.length || diffLineKind(lines[end]) === "context") &&
      hasLeadingEdit(
        split - start,
        end - split,
        (i) => diffLineText(lines[start + i]),
        (i) => diffLineText(lines[split + i]),
      )
    ) {
      sourceRows ??= new Map();
      sourceRows.set(start + 1, split);
      for (let row = start + 2; row <= split; row++) sourceRows.set(row, row - 1);
    }
    start = end;
  }
  return sourceRows;
}

function buildHunks(diff, patchBuffer, options) {
  const inserter = patchBuffer
    .createInserterAtEnd()
    .keepBefore(patchBuffer.findAllMarkers({ endPosition: patchBuffer.getInsertionPoint() }));

  let patchMarker = null;
  let firstHunk = true;
  const hunks = [];

  inserter.markWhile(
    Patch.layerName,
    () => {
      for (const rawHunk of diff.hunks) {
        let firstRegion = true;
        const regions = [];
        // Review comments and externally supplied patches own their exact
        // diff positions. Never regroup their source rows.
        const sourceRows = options.preserveOriginal ? undefined : groupedRows(rawHunk.lines);

        // Separate hunks with an unmarked newline
        if (firstHunk) {
          firstHunk = false;
        } else {
          inserter.insert("\n");
        }

        inserter.markWhile(
          Hunk.layerName,
          () => {
            let firstRegionLine = true;
            let currentRegionText = "";
            let CurrentRegionKind = null;

            function finishRegion() {
              if (CurrentRegionKind === null) {
                return;
              }

              // Separate regions with an unmarked newline
              if (firstRegion) {
                firstRegion = false;
              } else {
                inserter.insert("\n");
              }

              inserter.insertMarked(currentRegionText, CurrentRegionKind.layerName, {
                invalidate: "never",
                exclusive: false,
                callback: (function (_regions, _CurrentRegionKind) {
                  return (regionMarker) => {
                    _regions.push(new _CurrentRegionKind(regionMarker));
                  };
                })(regions, CurrentRegionKind),
              });
            }

            for (let row = 0; row < rawHunk.lines.length; row++) {
              const rawLine = rawHunk.lines[sourceRows?.get(row) ?? row];
              const { RegionKind: NextRegionKind, text: nextLine, kind } = diffLine(rawLine);
              if (NextRegionKind === undefined) {
                throw new Error(`Unknown diff line kind: "${kind}"`);
              }

              let separator = "";
              if (firstRegionLine) {
                firstRegionLine = false;
              } else {
                separator = "\n";
              }

              if (NextRegionKind === CurrentRegionKind) {
                currentRegionText += separator + nextLine;

                continue;
              } else {
                finishRegion();

                CurrentRegionKind = NextRegionKind;
                currentRegionText = nextLine;
              }
            }
            finishRegion();
          },
          {
            invalidate: "never",
            exclusive: false,
            callback: (function (_hunks, _rawHunk, _regions) {
              return (hunkMarker) => {
                _hunks.push(
                  new Hunk({
                    ...hunkSummary(_rawHunk),
                    sourceRows,
                    marker: hunkMarker,
                    regions: _regions,
                  }),
                );
              };
            })(hunks, rawHunk, regions),
          },
        );
      }
    },
    {
      invalidate: "never",
      exclusive: false,
      callback: (marker) => {
        patchMarker = marker;
      },
    },
  );

  // Separate multiple non-empty patches on the same buffer with an unmarked newline. The newline after the final
  // non-empty patch (if there is one) should be deleted before MultiFilePatch construction.
  if (diff.hunks.length > 0) {
    inserter.insert("\n");
  }

  inserter.apply();

  return [hunks, patchMarker];
}

function isDiffLarge(diffs, opts) {
  const size = diffs.reduce((diffSizeCounter, diff) => {
    return (
      diffSizeCounter +
      diff.hunks.reduce((hunkSizeCounter, hunk) => {
        return hunkSizeCounter + hunk.lines.length;
      }, 0)
    );
  }, 0);

  return size > opts.largeDiffThreshold;
}
