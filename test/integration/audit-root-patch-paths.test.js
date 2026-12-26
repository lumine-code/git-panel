const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execute = promisify(execFile);

describe("Patch rendering of actual Git file names", () => {
  let directory, temporaryRoot, repository;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    temporaryRoot = await fs.realpath(os.tmpdir());
    directory = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "patch-paths-")));
    repository = await lumine.repositories.initialize(directory, { initialBranch: "main" });
  });
  afterEach(async () => {
    if (repository) await lumine.repositories.forget(repository);
    const relative = path.relative(temporaryRoot, directory);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw Error("Unsafe scratch target");
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const name of ["ordinary.txt", "__proto__", "constructor", "toString"]) {
    it(`renders ${name} from a real Core structured diff`, async () => {
      const file = path.join(directory, name);
      await fs.writeFile(file, "before\n");
      await execute("git", ["add", "--", name], { cwd: directory, windowsHide: true });
      await fs.writeFile(file, "after\n");
      const snapshot = await repository.getDiff({ paths: [name] });
      assert.equal(snapshot.files.length, 1);
      assert.equal(snapshot.files[0].newPath, name);
      const service = require("../../lib/index").provideDiff();
      const patch = service.buildPatch(snapshot);
      try {
        assert.equal(patch.getFilePatches()[0].getPath(), name);
        assert.ok(patch.toString().includes("-before\n+after"));
      } finally {
        patch.dispose();
      }
    });
  }
});
