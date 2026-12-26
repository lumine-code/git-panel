const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const requireCurrent = require("node:module").createRequire(__filename);
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

describe("Git pane URI working-directory spelling", () => {
  let scratch, scratchParent, coreRepository, pack;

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
    pack = lumine.packages.getActivePackage("git-panel");
    await pack.mainModule.ensureRootController();
    scratchParent = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(scratchParent, "git-percent-pane-")));
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-panel");
    if (coreRepository) lumine.repositories.forget(coreRepository);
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
    scratch = coreRepository = pack = null;
  });

  async function openPreview(directoryName) {
    const workdir = path.join(scratch, directoryName);
    await fs.mkdir(workdir);
    coreRepository = await lumine.repositories.initialize(workdir, { initialBranch: "main" });
    const loaded = requireCurrent(path.join(pack.path, "lib/models/patch-document"));
    const PatchDocument = loaded.default || loaded;
    const uri = PatchDocument.staged(workdir).getURI();
    const item = await lumine.workspace.open(uri, { pending: false });
    assert.equal(typeof item?.getHydrationState, "function");
    if (typeof item?.getHydrationState !== "function") return;
    const view = await item.whenHydrated();
    assert.equal(view?.getWorkingDirectory(), workdir);
    assert.equal(item.getURI(), uri);
    assert.notEqual(lumine.workspace.paneForItem(item), null);
  }

  it("opens a repository whose name contains a literal percent character", async () => {
    await openPreview("percent%project");
  });

  it("keeps literal percent-encoded text in the directory name", async () => {
    await openPreview("literal%2Fproject");
  });

  it("keeps ordinary Unicode, spaces and plus signs in a repository path", async () => {
    await openPreview("zażółć + project");
  });
});
