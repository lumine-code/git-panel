/** @babel */
import { patchKey } from "../patch-document.js";
import { Emitter, Disposable } from "lumine";
import { textSource, joinSources } from "../../text-source.js";
import { assertPatchLength } from "../../patch-text.js";

import { nullFile } from "./file.js";
import Patch, { COLLAPSED } from "./patch.js";
import { toGitPathSep } from "../../helpers.js";

export default class FilePatch {
  static createNull() {
    return new this(nullFile, nullFile, Patch.createNull());
  }

  static createHiddenFilePatch(oldFile, newFile, marker, renderStatus, showFn) {
    return new this(oldFile, newFile, Patch.createHiddenPatch(marker, renderStatus, showFn));
  }

  constructor(oldFile, newFile, patch, rawPatches, { binary = false, stagingStatus = null } = {}) {
    this.stagingStatus = stagingStatus;
    this.oldFile = oldFile;
    this.newFile = newFile;
    this.patch = patch;
    this.rawPatches = rawPatches;
    this.binary = Boolean(binary);

    this.emitter = new Emitter();
    this.owners = 1;
    this.constructionOwnerAvailable = true;
  }

  acquire() {
    if (this.owners === 0) throw new Error("Cannot acquire a disposed file patch");
    if (this.constructionOwnerAvailable) this.constructionOwnerAvailable = false;
    else this.owners++;
    return new Disposable(() => this.releaseOwner());
  }

  dispose() {
    if (!this.constructionOwnerAvailable) return;
    this.constructionOwnerAvailable = false;
    this.releaseOwner();
  }

  releaseOwner() {
    if (this.owners === 0) return;
    if (--this.owners === 0) {
      this.patch.dispose?.();
      this.emitter.dispose();
      this.rawPatches = null;
    }
  }

  isPresent() {
    return this.oldFile.isPresent() || this.newFile.isPresent() || this.patch.isPresent();
  }

  isBinary() {
    return this.binary;
  }

  getRenderStatus() {
    return this.patch.getRenderStatus();
  }

  getOldFile() {
    return this.oldFile;
  }

  getNewFile() {
    return this.newFile;
  }

  getRawContentPatch() {
    if (!this.rawPatches) {
      throw new Error("FilePatch was not parsed with {perserveOriginal: true}");
    }

    return this.rawPatches.content;
  }

  getPatch() {
    return this.patch;
  }

  getMarker() {
    return this.getPatch().getMarker();
  }

  getStartRange() {
    return this.getPatch().getStartRange();
  }

  getOldPath() {
    return this.getOldFile().getPath();
  }

  getNewPath() {
    return this.getNewFile().getPath();
  }

  getOldMode() {
    return this.getOldFile().getMode();
  }

  getNewMode() {
    return this.getNewFile().getMode();
  }

  getOldSymlink() {
    return this.getOldFile().getSymlink();
  }

  getNewSymlink() {
    return this.getNewFile().getSymlink();
  }

  getFirstChangeRange() {
    return this.getPatch().getFirstChangeRange();
  }

  getMaxLineNumberWidth() {
    return this.getPatch().getMaxLineNumberWidth();
  }

  containsRow(row) {
    return this.getPatch().containsRow(row);
  }

  didChangeExecutableMode() {
    if (!this.oldFile.isPresent() || !this.newFile.isPresent()) {
      return false;
    }

    return (
      (this.oldFile.isExecutable() && !this.newFile.isExecutable()) ||
      (!this.oldFile.isExecutable() && this.newFile.isExecutable())
    );
  }

  hasSymlink() {
    return Boolean(this.getOldFile().getSymlink() || this.getNewFile().getSymlink());
  }

  hasTypechange() {
    if (!this.oldFile.isPresent() || !this.newFile.isPresent()) {
      return false;
    }

    return (
      (this.oldFile.isSymlink() && !this.newFile.isSymlink()) ||
      (!this.oldFile.isSymlink() && this.newFile.isSymlink())
    );
  }

  getPath() {
    return this.getOldPath() || this.getNewPath();
  }

  getKey() {
    return patchKey(this.getPath(), this.stagingStatus);
  }

  getStatus() {
    return this.getPatch().getStatus();
  }

  getHunks() {
    return this.getPatch().getHunks();
  }

  getHunkSummaries() {
    return this.getPatch().getHunkSummaries();
  }

  updateMarkers(map) {
    return this.patch.updateMarkers(map);
  }

  triggerCollapseIn(patchBuffer, { before, after }) {
    if (!this.patch.getRenderStatus().isVisible()) {
      return false;
    }

    const oldPatch = this.patch;
    const oldRange = oldPatch.getRange().copy();
    const insertionPosition = oldRange.start;
    const exclude = new Set([...before, ...after]);
    const { patchBuffer: subPatchBuffer, markerMap } = patchBuffer.extractPatchBuffer(oldRange, {
      exclude,
    });
    oldPatch.destroyMarkers();
    oldPatch.updateMarkers(markerMap);

    // Delete the separating newline after the collapsing patch, if any.
    if (!oldRange.isEmpty()) {
      if (insertionPosition.row === patchBuffer.getBuffer().getLastRow())
        patchBuffer.deleteLastNewline();
      else patchBuffer.getBuffer().deleteRow(insertionPosition.row);
    }

    const patchMarker = patchBuffer.markPosition(Patch.layerName, insertionPosition, {
      invalidate: "never",
      exclusive: true,
    });
    this.patch = Patch.createHiddenPatch(
      patchMarker,
      COLLAPSED,
      () => {
        return { patch: oldPatch.clone(), patchBuffer: subPatchBuffer };
      },
      subPatchBuffer,
      oldPatch.getHunkSummaries(),
    );

    this.didChangeRenderStatus();
    return true;
  }

  triggerExpandIn(patchBuffer, { before, after }) {
    if (this.patch.getRenderStatus().isVisible()) {
      return false;
    }

    const hiddenPatch = this.patch;
    const { patch: nextPatch, patchBuffer: subPatchBuffer } = hiddenPatch.show();
    try {
      const atStart = this.patch.getInsertionPoint().isEqual([0, 0]);
      const atEnd = this.patch
        .getInsertionPoint()
        .isEqual(patchBuffer.getBuffer().getEndPosition());
      const willHaveContent = !subPatchBuffer.getBuffer().isEmpty();

      // The expanding patch's insertion point is just after the unmarked newline that separates adjacent visible
      // patches:
      // <p0> '\n' * <p1> '\n' <p2>
      //
      // If it's to become the first (visible) patch, its insertion point is at [0, 0]:
      // * <p0> '\n' <p1> '\n' <p2>
      //
      // If it's to become the final (visible) patch, its insertion point is at the buffer end:
      // <p0> '\n' <p1> '\n' <p2> *
      //
      // Insert a newline *before* the expanding patch if we're inserting at the buffer's end, but the buffer is non-empty
      // (so it isn't also the end of the buffer). Insert a newline *after* the expanding patch when inserting anywhere
      // but the buffer's end.

      if (willHaveContent && atEnd && !atStart) {
        const beforeNewline = [];
        const afterNewline = after.slice();

        for (const marker of before) {
          if (marker.getRange().isEmpty()) {
            afterNewline.push(marker);
          } else {
            beforeNewline.push(marker);
          }
        }

        patchBuffer
          .createInserterAt(this.patch.getInsertionPoint())
          .keepBefore(beforeNewline)
          .keepAfter(afterNewline)
          .insert("\n")
          .apply();
      }

      patchBuffer
        .createInserterAt(this.patch.getInsertionPoint())
        .keepBefore(before)
        .keepAfter(after)
        .insertPatchBuffer(subPatchBuffer, { callback: (map) => nextPatch.updateMarkers(map) })
        .insert(!atEnd ? "\n" : "")
        .apply();

      hiddenPatch.destroyMarkers();
      this.patch = nextPatch;
      hiddenPatch.dispose();
      this.didChangeRenderStatus();
      return true;
    } finally {
      subPatchBuffer.dispose();
    }
  }

  didChangeRenderStatus() {
    return this.emitter.emit("change-render-status", this);
  }

  onDidChangeRenderStatus(callback) {
    return this.emitter.on("change-render-status", callback);
  }

  clone(opts = {}) {
    return new this.constructor(
      opts.oldFile !== undefined ? opts.oldFile : this.oldFile,
      opts.newFile !== undefined ? opts.newFile : this.newFile,
      opts.patch !== undefined ? opts.patch : this.patch.clone(),
      opts.rawPatches !== undefined ? opts.rawPatches : this.rawPatches,
      {
        binary: opts.binary !== undefined ? opts.binary : this.binary,
        stagingStatus: this.stagingStatus,
      },
    );
  }

  getStartingMarkers() {
    return this.patch.getStartingMarkers();
  }

  getEndingMarkers() {
    return this.patch.getEndingMarkers();
  }

  buildStagePatchForLines(originalBuffer, nextPatchBuffer, selectedLineSet) {
    let newFile = this.getNewFile();
    if (this.getStatus() === "deleted") {
      if (
        this.patch.getChangedLineCount() === selectedLineSet.size &&
        Array.from(selectedLineSet, (row) => this.patch.containsRow(row)).every(Boolean)
      ) {
        // Whole file deletion staged.
        newFile = nullFile;
      } else {
        // Partial file deletion, which becomes a modification.
        newFile = this.getOldFile();
      }
    }

    const patch = this.patch.buildStagePatchForLines(
      originalBuffer,
      nextPatchBuffer,
      selectedLineSet,
    );
    return this.clone({ newFile, patch });
  }

  buildUnstagePatchForLines(originalBuffer, nextPatchBuffer, selectedLineSet) {
    const nonNullFile = this.getNewFile().isPresent() ? this.getNewFile() : this.getOldFile();
    let oldFile = this.getNewFile();
    let newFile = nonNullFile;

    if (this.getStatus() === "added") {
      if (
        selectedLineSet.size === this.patch.getChangedLineCount() &&
        Array.from(selectedLineSet, (row) => this.patch.containsRow(row)).every(Boolean)
      ) {
        // Ensure that newFile is null if the patch is an addition because we're deleting the entire file from the
        // index. If a symlink was deleted and replaced by a non-symlink file, we don't want the symlink entry to muck
        // up the patch.
        oldFile = nonNullFile;
        newFile = nullFile;
      }
    } else if (this.getStatus() === "deleted") {
      if (
        selectedLineSet.size === this.patch.getChangedLineCount() &&
        Array.from(selectedLineSet, (row) => this.patch.containsRow(row)).every(Boolean)
      ) {
        oldFile = nullFile;
        newFile = nonNullFile;
      }
    }

    const patch = this.patch.buildUnstagePatchForLines(
      originalBuffer,
      nextPatchBuffer,
      selectedLineSet,
    );
    return this.clone({ oldFile, newFile, patch });
  }

  getDiffText(buffer) {
    if (!this.isPresent() || this.isBinary()) return null;
    if (this.getRenderStatus().isVisible()) {
      if (this.hasSymlink() || this.hasTypechange()) return this.toStringIn(buffer);
      const header = this.getHeaderString({ wholeFile: true });
      assertPatchLength(header.length + this.patch.getTextLengthIn(buffer) + 1);
      const text = header + this.patch.toStringIn(buffer);
      return text.endsWith("\n") ? text : text + "\n";
    }
    if (!this.getRenderStatus().isExpandable()) return null;

    // A folded or deferred file owns a separate snapshot. Read it without
    // inserting its lines into the shared editor or moving the selection.
    const { patch, patchBuffer } = this.getPatch().show();
    const file = this.clone({ patch });
    try {
      return file.getDiffText(patchBuffer.getBuffer());
    } finally {
      file.dispose();
      patchBuffer.dispose();
    }
  }

  toStringIn(buffer) {
    assertPatchLength(this.getTextLengthIn(buffer));
    return this.toTextSourceIn(buffer).toString();
  }

  getTextLengthIn(buffer) {
    return this.buildTextIn(buffer, true);
  }

  toTextSourceIn(buffer) {
    assertPatchLength(this.getTextLengthIn(buffer));
    return this.buildTextIn(buffer);
  }

  buildTextIn(buffer, lengthsOnly = false) {
    if (!this.isPresent()) {
      return lengthsOnly ? 0 : textSource();
    }

    if (this.hasTypechange()) {
      const left = this.clone({
        newFile: nullFile,
        patch: this.getOldSymlink()
          ? this.getPatch().clone({ status: "deleted" })
          : this.getPatch().clone(),
      });

      const right = this.clone({
        oldFile: nullFile,
        patch: this.getNewSymlink()
          ? this.getPatch().clone({ status: "added" })
          : this.getPatch().clone(),
      });

      try {
        return lengthsOnly
          ? left.getTextLengthIn(buffer) + right.getTextLengthIn(buffer)
          : joinSources([left.toTextSourceIn(buffer), right.toTextSourceIn(buffer)]);
      } finally {
        left.dispose();
        right.dispose();
      }
    } else if (this.getStatus() === "added" && this.getNewFile().isSymlink()) {
      const symlinkPath = this.getNewSymlink();
      const text =
        this.getHeaderString() + `@@ -0,0 +1 @@\n+${symlinkPath}\n\\ No newline at end of file\n`;
      return lengthsOnly ? text.length : textSource(text);
    } else if (this.getStatus() === "deleted" && this.getOldFile().isSymlink()) {
      const symlinkPath = this.getOldSymlink();
      const text =
        this.getHeaderString() + `@@ -1 +0,0 @@\n-${symlinkPath}\n\\ No newline at end of file\n`;
      return lengthsOnly ? text.length : textSource(text);
    } else {
      return lengthsOnly
        ? this.getHeaderString().length + this.getPatch().getTextLengthIn(buffer)
        : joinSources([this.getHeaderString(), this.getPatch().toTextSourceIn(buffer)]);
    }
  }

  /*
   * Construct a String containing diagnostic information about the internal state of this FilePatch.
   */
  /* istanbul ignore next */
  inspect(opts = {}) {
    const options = {
      indent: 0,
      ...opts,
    };

    let indentation = "";
    for (let i = 0; i < options.indent; i++) {
      indentation += " ";
    }

    let inspectString = `${indentation}(FilePatch `;
    if (this.getOldPath() !== this.getNewPath()) {
      inspectString += `oldPath=${this.getOldPath()} newPath=${this.getNewPath()}`;
    } else {
      inspectString += `path=${this.getPath()}`;
    }
    inspectString += "\n";

    inspectString += this.patch.inspect({ indent: options.indent + 2 });

    inspectString += `${indentation})\n`;
    return inspectString;
  }

  getHeaderString({ wholeFile = false } = {}) {
    const fromPath = this.getOldPath() || this.getNewPath();
    const toPath = this.getNewPath() || this.getOldPath();
    let header = `diff --git a/${toGitPathSep(fromPath)} b/${toGitPathSep(toPath)}`;
    header += "\n";
    if (this.getStatus() === "added") {
      header += `new file mode ${this.getNewMode()}`;
      header += "\n";
    } else if (this.getStatus() === "deleted") {
      header += `deleted file mode ${this.getOldMode()}`;
      header += "\n";
    }
    // Line actions must leave unrelated file metadata untouched.
    if (wholeFile) {
      if (this.didChangeExecutableMode())
        header += `old mode ${this.getOldMode()}\nnew mode ${this.getNewMode()}\n`;
      if (this.getStatus() === "renamed")
        header += `rename from ${toGitPathSep(fromPath)}\nrename to ${toGitPathSep(toPath)}\n`;
      if (!this.getHunks().length) return header;
    }
    header += this.getOldPath() ? `--- a/${toGitPathSep(this.getOldPath())}` : "--- /dev/null";
    header += "\n";
    header += this.getNewPath() ? `+++ b/${toGitPathSep(this.getNewPath())}` : "+++ /dev/null";
    header += "\n";
    return header;
  }
}
