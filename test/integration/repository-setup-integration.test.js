const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requireCurrent = require("node:module").createRequire(__filename);
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

describe("Git Panel repository setup service integration", () => {
  let main, directory, editor, temporaryRoot;
  beforeEach(async (t) => {
    t.mock.method(lumine.window, "whenLoaded", async () => 0);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    temporaryRoot = await fs.realpath(os.tmpdir());
    directory = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "git-panel-setup-")));
    const filePath = path.join(directory, "example.txt");
    await fs.writeFile(filePath, "Repository setup integration.\n");
    lumine.project.setPaths([directory]);
    lumine.repositories.setActiveRepository(null);
    editor = await lumine.workspace.open(filePath);
    main = (await lumine.packages.startPackage("git-panel")).mainModule;
    await lumine.packages.startPackage("git-center");
    await main.provideGitPanel().openGitTab();
    await conditionPromise(() => document.querySelectorAll(".no-repository button").length === 2);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-panel");
    await lumine.packages.deactivatePackage("git-center");
    editor?.destroy();
    const repository = lumine.repositories.getForPath(directory);
    if (repository) await lumine.repositories.forget(repository);
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = await fs.realpath(directory);
    const relative = path.relative(temporaryRoot, resolved);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Fixture cleanup escaped its owned temporary root.");
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    editor = directory = temporaryRoot = null;
  });

  it("updates the mounted panel when the provider withdraws and returns", async () => {
    const buttons = Array.from(document.querySelectorAll(".no-repository button"));
    assert.equal(
      buttons.every((button) => !button.disabled),
      true,
    );
    await lumine.packages.deactivatePackage("git-center");
    await conditionPromise(() => buttons.every((button) => button.disabled));
    await lumine.packages.startPackage("git-center");
    await conditionPromise(() => buttons.every((button) => !button.disabled));
  });

  it("recognizes initialization through Git Center and invalidates cached non-Git paths", async (t) => {
    const { getRepositorySetup } = requireCurrent("../../lib/repository-setup");
    const setup = getRepositorySetup();
    const initialize = t.mock.method(setup, "openInitializeDialog");
    main.workdirCache.known.set(directory, null);
    const invalidate = t.mock.method(main.workdirCache, "invalidate");
    document.querySelector(".no-repository button").click();
    await conditionPromise(() => document.querySelector(".git-center-repository-dialog"));
    const form = document.querySelector(".git-center-repository-dialog");
    assert.equal(form.getModel().getValues().destinationPath, directory);
    await lumine.commands.dispatch(form, "core:confirm");
    // On failure the dialog stays open for a retry. Surface its error
    // instead of waiting indefinitely for a user to resolve the form.
    const error = () => form.querySelector(".git-center-repository-dialog-status.text-error");
    await conditionPromise(() => !form.isConnected || error(), "repository setup to finish");
    assert.ok(!error(), error()?.textContent);
    const repository = await initialize.mock.calls.at(-1).result;
    assert.equal(path.normalize(repository.getWorkingDirectory()), path.normalize(directory));
    assert.ok(invalidate.mock.callCount() > 0);
    assert.notEqual(main.workdirCache.known.get(directory), null);
    await conditionPromise(() => main.getActiveRepository().isPresent());
    assert.equal(
      path.normalize(main.getActiveRepository().getWorkingDirectoryPath()),
      path.normalize(directory),
    );
    await conditionPromise(() => !document.querySelector(".no-repository"));
  });
});
