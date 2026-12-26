const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const requireCurrent = require("node:module").createRequire(__filename);
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

describe("untracked symbolic-link diffs through Core", () => {
  let scratch, scratchParent, coreRepository, strategy;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(
        lumine.shell,
        method,
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );
    const openWindowResult = Promise.resolve();
    t.mock.method(lumine.application, "openWindow", () => openWindowResult);
    await lumine.packages.activatePackage("git-panel");
    const pack = lumine.packages.getActivePackage("git-panel");
    const loaded = requireCurrent(path.join(pack.path, "lib/git-shell-out-strategy"));
    const Strategy = loaded.default || loaded;
    scratchParent = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(scratchParent, "git-symlink-diffs-")));
    coreRepository = await lumine.repositories.initialize(scratch, { initialBranch: "main" });
    strategy = new Strategy(scratch);
  });

  afterEach(async () => {
    strategy?.destroy();
    if (coreRepository) lumine.repositories.forget(coreRepository);
    await lumine.packages.deactivatePackage("git-panel");
    if (scratch) {
      const resolved = await fs.realpath(scratch);
      const relative = path.relative(scratchParent, resolved);
      if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        throw new Error("Fixture cleanup escaped its owned temporary root.");
      await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    scratch = coreRepository = strategy = null;
  });

  async function diff(filePath) {
    await coreRepository.refreshStatusSnapshot();
    const changes = await strategy.getDiffsForFilePath(filePath);
    assert.equal(changes.length, 1);
    return changes[0];
  }

  it("shows the exact relative link text even when its target is empty or executable", async () => {
    await fs.writeFile(path.join(scratch, "empty-target"), "");
    await fs.chmod(path.join(scratch, "empty-target"), 0o755);
    await fs.symlink("empty-target", path.join(scratch, "relative-link"), "file");
    const change = await diff("relative-link");
    assert.equal(change.newMode, "120000");
    assert.equal(change.hunks.length, 1);
    assert.equal(change.hunks[0].newLineCount, 1);
    assert.deepEqual(change.hunks[0].lines, ["+empty-target", "\\ No newline at end of file"]);
    await strategy.stageFiles(["relative-link"]);
    assert.equal(await coreRepository.getIndexFile("relative-link"), "empty-target");
  });

  it("shows a dangling link without opening its nonexistent target", async () => {
    await fs.symlink("missing-target", path.join(scratch, "dangling-link"), "file");
    const change = await diff("dangling-link");
    assert.equal(change.newMode, "120000");
    assert.equal(change.hunks[0].newLineCount, 1);
    assert.deepEqual(change.hunks[0].lines, ["+missing-target", "\\ No newline at end of file"]);
    assert.equal(await fs.readlink(path.join(scratch, "dangling-link")), "missing-target");
  });

  it("keeps ordinary empty and text-file diff contents", async () => {
    await fs.writeFile(path.join(scratch, "empty.txt"), "");
    await fs.writeFile(path.join(scratch, "text.txt"), "first\nsecond");
    const empty = await diff("empty.txt");
    assert.deepEqual(empty.hunks, []);
    assert.notEqual(empty.newMode, "120000");
    const text = await diff("text.txt");
    assert.equal(text.hunks[0].newLineCount, 2);
    assert.deepEqual(text.hunks[0].lines, ["+first", "+second", "\\ No newline at end of file"]);
  });
});
