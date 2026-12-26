import { describe, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";

import ResolutionProgress, { keyForPath } from "../../lib/models/conflicts/resolution-progress.js";

describe("ResolutionProgress", () => {
  it("requires persisted and open-buffer contents to be marker-free", () => {
    const progress = new ResolutionProgress();
    const filePath = "C:\\repo\\conflicted.txt";

    progress.reportDiskMarkerCount(filePath, 1);
    progress.reportBufferMarkerCount(filePath, 0, { modified: true });
    assert.deepEqual(progress.getStatus(filePath), {
      ready: false,
      remaining: 1,
      reason: "conflicts",
    });

    progress.reportDiskMarkerCount(filePath, 0);
    assert.deepEqual(progress.getStatus(filePath), {
      ready: false,
      remaining: 0,
      reason: "unsaved",
    });

    progress.reportBufferMarkerCount(filePath, 0, { modified: false });
    assert.equal(progress.isStagingReady(filePath), true);
  });

  it("falls back to persisted state when an editor closes", () => {
    const progress = new ResolutionProgress();
    const filePath = "C:\\repo\\conflicted.txt";
    progress.reportDiskMarkerCount(filePath, 0);
    progress.reportBufferMarkerCount(filePath, 2, { modified: true });

    progress.clearBuffer(filePath);

    assert.deepEqual(progress.getStatus(filePath), { ready: true, remaining: 0, reason: "ready" });
  });

  it("requires an explicit choice for marker-free conflicts", () => {
    const progress = new ResolutionProgress();
    const filePath = "binary.dat";
    progress.reportDiskMarkerCount(filePath, 0);

    assert.deepEqual(progress.getStatus(filePath), {
      ready: false,
      remaining: 0,
      reason: "choice",
    });

    progress.markResolutionSelected(filePath);
    assert.deepEqual(progress.getStatus(filePath), { ready: true, remaining: 0, reason: "ready" });
  });

  it("prunes paths that are no longer unmerged", () => {
    const progress = new ResolutionProgress();
    progress.reportDiskMarkerCount("old.txt", 0);
    progress.reportDiskMarkerCount("current.txt", 1);

    progress.retainPaths(["current.txt"]);

    assert.equal(progress.getStatus("old.txt").reason, "calculating");
    assert.equal(progress.getRemaining("current.txt"), 1);
  });

  it("uses case-insensitive normalized path identity on Windows", () => {
    const mixed = keyForPath(path.join("repo", "folder", "..", "FILE.txt"));
    const canonical = keyForPath(path.join("repo", "FILE.txt"));
    assert.equal(mixed, canonical);
    if (process.platform === "win32") {
      assert.equal(keyForPath("C:\\REPO\\FILE.txt"), keyForPath("c:\\repo\\file.txt"));
    }
  });
});
