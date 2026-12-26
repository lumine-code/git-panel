import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";

describe("untracked-file diff races", () => {
  let temporaryRoot, scratch, repository, strategy;

  beforeEach(async () => {
    temporaryRoot = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "git-untracked-race-")));
    repository = await lumine.repositories.initialize(scratch, { initialBranch: "main" });
    strategy = new GitShellOutStrategy(scratch);
  });

  afterEach(async () => {
    strategy?.destroy();
    if (repository) await lumine.repositories.forget(repository);
    if (scratch) {
      const resolved = await fs.realpath(scratch);
      const relative = path.relative(temporaryRoot, resolved);
      if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        throw new Error("Fixture cleanup escaped its owned temporary root.");
      await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    scratch = repository = strategy = null;
  });

  async function cacheUntrackedFile(t, { symlink = false } = {}) {
    const absolutePath = path.join(scratch, "new.txt");
    if (symlink) {
      await fs.symlink("missing-target", absolutePath, "file");
    } else {
      await fs.writeFile(absolutePath, "original\n");
    }
    await repository.refreshStatusSnapshot();
    const files = await strategy.getUntrackedFiles();
    assert.ok(files.includes("new.txt"));
    // Keep the status entry stable while the real file disappears below.
    const getUntrackedFilesResult = files;
    t.mock.method(strategy, "getUntrackedFiles", async () => getUntrackedFilesResult);
    return absolutePath;
  }

  it("omits a deleted cached path and reads its replacement on the next refresh", async (t) => {
    const absolutePath = await cacheUntrackedFile(t);
    await fs.unlink(absolutePath);

    assert.deepEqual(await strategy.getDiffsForFilePath("new.txt"), []);

    await fs.writeFile(absolutePath, "replacement\n");
    const diffs = await strategy.getDiffsForFilePath("new.txt");
    assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(diffs), 1);
    assert.deepEqual(diffs[0].hunks[0].lines, ["+replacement"]);
  });

  for (const [method, label, symlink] of [
    ["open", "opening its contents", false],
    ["stat", "reading its executable mode", false],
    ["readlink", "reading its link text", true],
  ]) {
    it(`omits a path deleted before ${label}`, async (t) => {
      const absolutePath = await cacheUntrackedFile(t, { symlink });
      const original = fs[method];
      let deleted = false;
      t.mock.method(fs, method, async (filePath, ...args) => {
        if (filePath === absolutePath && !deleted) {
          deleted = true;
          await fs.unlink(absolutePath);
        }
        return original(filePath, ...args);
      });

      assert.deepEqual(await strategy.getDiffsForFilePath("new.txt"), []);
      assert.equal(deleted, true);
    });
  }

  it("reports filesystem failures other than a missing untracked file", async (t) => {
    const absolutePath = await cacheUntrackedFile(t);
    const error = Object.assign(new Error("Access denied"), { code: "EACCES" });
    const lstat = fs.lstat;
    t.mock.method(fs, "lstat", (filePath, ...args) =>
      filePath === absolutePath ? Promise.reject(error) : lstat(filePath, ...args),
    );

    await assert.rejects(
      strategy.getDiffsForFilePath("new.txt"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });

  it("reports a missing path from the Git API instead of treating it as an untracked-file race", async (t) => {
    await cacheUntrackedFile(t);
    const error = Object.assign(new Error("Git metadata missing"), { code: "ENOENT" });
    const getDiffFailure = error;
    t.mock.method(repository, "getDiff", () => Promise.reject(getDiffFailure));

    await assert.rejects(
      strategy.getDiffsForFilePath("new.txt"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });
});
