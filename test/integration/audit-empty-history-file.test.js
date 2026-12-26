import { describe, it } from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import DiscardHistory from "../../lib/models/discard-history.js";

async function removeOwnedScratch(temporaryRoot, scratch) {
  const relative = path.relative(temporaryRoot, scratch);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("Unsafe scratch cleanup target");
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

describe("Discard history private empty merge base", () => {
  it("preserves an unrelated existing temporary file while supplying an empty merge base", async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    const temporaryRoot = await fs.realpath(os.tmpdir());
    const scratch = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "empty-history-")));
    const sentinel = path.join(temporaryRoot, "empty-file.txt");
    // The isolated runner seeds this owned TEMP file before loading production.
    // This spec never seeds it after the import, which would hide the overwrite.
    try {
      await fs.writeFile(path.join(scratch, "exists.txt"), "current bytes\n");
      const before = path.join(scratch, "before.txt");
      await fs.writeFile(before, "discarded bytes\n");
      let mergeBase;
      const history = new DiscardHistory(
        async () => "controlled-current-sha",
        async (file) => file,
        async (_file, base) => {
          mergeBase = base;
          assert.equal(await fs.readFile(base, "utf8"), "");
          return { conflict: false };
        },
        scratch,
      );
      await history.mergeFiles([
        {
          filePath: "exists.txt",
          theirsPath: before,
          commonBasePath: null,
          resultPath: path.join(scratch, "result.txt"),
        },
      ]);
      if (process.env.LUMINE_GIT_PANEL_TEST_SENTINEL === "1")
        assert.equal(await fs.readFile(sentinel, "utf8"), "Owned audit sentinel.\n");
      assert.notEqual(mergeBase, sentinel);
      const baseRelative = path.relative(scratch, mergeBase);
      assert.equal(
        baseRelative === ".." ||
          baseRelative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(baseRelative),
        false,
      );
    } finally {
      await removeOwnedScratch(temporaryRoot, scratch);
    }
  });
});
