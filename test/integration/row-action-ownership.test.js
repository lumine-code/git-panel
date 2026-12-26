const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requireCurrent = require("node:module").createRequire(__filename);
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execute = promisify(execFile);

async function removeFixture(root, directory) {
  const relative = path.relative(root, directory);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw Error("Unsafe cleanup");
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

describe("Patch row action snapshot ownership", () => {
  let root, directory, repositories, adapters, patches, view, service;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    root = await fs.realpath(os.tmpdir());
    directory = await fs.realpath(await fs.mkdtemp(path.join(root, "patch-row-owners-")));
    repositories = [];
    adapters = [];
    patches = [];
    service = requireCurrent("../../lib/index").provideDiff();
    for (const name of ["a", "b"]) {
      const cwd = path.join(directory, name);
      await fs.mkdir(cwd);
      const repository = await lumine.repositories.initialize(cwd, { initialBranch: "main" });
      repositories.push(repository);
      // Match the current Git Panel consumer's patch-to-string/index mapping,
      // while sending the write through actual Core repository operations.
      adapters.push({
        getWorkingDirectoryPath: () => cwd,
        applyPatchToIndex: (patch) =>
          repository.getOperations().applyPatch(patch.toString(), { index: true }),
      });
      await fs.writeFile(path.join(cwd, `${name}.txt`), "before\n");
      await execute("git", ["add", "--", `${name}.txt`], { cwd, windowsHide: true });
      await fs.writeFile(path.join(cwd, `${name}.txt`), "after\n");
      patches.push(service.buildPatch(await repository.getDiff({ paths: [`${name}.txt`] })));
    }
    const loadedView = requireCurrent("../../lib/views/changes-view");
    const ChangesView = loadedView.default || loadedView;
    view = new ChangesView({
      multiFilePatch: patches[0],
      repository: adapters[0],
      stagingStatus: "unstaged",
      title: "Owned source A",
      readOnly: false,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
      discardLines: t.mock.fn(async () => {}),
      surface: () => {},
    });
    globalThis.attachToDOM(view.element);
  });
  afterEach(async () => {
    await view?.destroy();
    for (const patch of patches) patch.dispose();
    for (const repository of repositories) await lumine.repositories.forget(repository);
    await removeFixture(root, directory);
  });
  for (const action of ["toggleRows", "discardRows"]) {
    it(`does not retarget ${action} after its real selection update awaits`, async (t) => {
      const controller = view.refPatchController.get();
      const selected = controller.selectedRowsChanged.bind(controller);
      let release, entered;
      const arrival = new Promise((resolve) => (entered = resolve));
      const held = new Promise((resolve) => (release = resolve));
      t.mock.method(controller, "selectedRowsChanged", async (...args) => {
        await selected(...args);
        entered();
        await held;
      });
      const index = t.mock.method(adapters[1], "applyPatchToIndex");
      const actionResult = controller[action](new Set([1]), "line");
      try {
        await arrival;
        await view.update({
          ...view.props,
          multiFilePatch: patches[1],
          repository: adapters[1],
          title: "New source B",
        });
      } finally {
        release();
        await actionResult;
      }
      assert.equal(index.mock.callCount(), 0);
      assert.equal(view.props.discardLines.mock.callCount(), 0);
      const text = (
        await execute("git", ["show", ":b.txt"], {
          cwd: path.join(directory, "b"),
          windowsHide: true,
        })
      ).stdout;
      assert.equal(text, "before\n");
    });
  }
  it("keeps foreign performance entries when the actual native view is destroyed", async () => {
    const name = "owned-test-other-package-mark";
    performance.mark(name);
    performance.measure(`${name}-measure`, name);
    try {
      await view.destroy();
      assert.equal(performance.getEntriesByName(name).length, 1);
      assert.equal(performance.getEntriesByName(`${name}-measure`).length, 1);
    } finally {
      performance.clearMarks(name);
      performance.clearMeasures(`${name}-measure`);
    }
  });
  it("finishes an accepted native index job without waiting for a replacement patch refresh", async (t) => {
    const controller = view.refPatchController.get();
    const apply = adapters[0].applyPatchToIndex;
    let release, entered;
    const arrival = new Promise((resolve) => (entered = resolve));
    const held = new Promise((resolve) => (release = resolve));
    t.mock.method(adapters[0], "applyPatchToIndex", async (patch) => {
      entered();
      await held;
      return apply(patch);
    });
    const action = controller.toggleRows(new Set([1]), "line");
    try {
      await arrival;
      await view.update({ ...view.props, multiFilePatch: patches[1], repository: adapters[1] });
    } finally {
      release();
      await action;
    }
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(controller.stagingOperationInProgress, false);
    const read = async (name) =>
      (
        await execute("git", ["show", `:${name}.txt`], {
          cwd: path.join(directory, name),
          windowsHide: true,
        })
      ).stdout;
    assert.equal(await read("a"), "before\nafter\n");
    assert.equal(await read("b"), "before\n");
  });
});

describe("Working-directory row action ownership", () => {
  let root, directory, core, repository, owner, patch, index;
  const git = async (...args) =>
    (await execute("git", args, { cwd: directory, windowsHide: true })).stdout;
  const read = (file) => fs.readFile(path.join(directory, file), "utf8");
  const write = (file, contents) => fs.writeFile(path.join(directory, file), contents);

  beforeEach(
    async (t) => {
      for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
        t.mock.method(lumine.shell, name, async () => {});
      root = await fs.realpath(os.tmpdir());
      directory = await fs.realpath(await fs.mkdtemp(path.join(root, "patch-row-discard-")));
      core = await lumine.repositories.initialize(directory, { initialBranch: "main" });
      await git("config", "core.autocrlf", "false");
      await Promise.all([write("a.txt", "before\n"), write("second.txt", "keep\n")]);
      await git("add", "--", "a.txt", "second.txt");
      await Promise.all([
        write("a.txt", "after\n"),
        write("second.txt", "keep\nremove\nretain\n"),
        write("untouched.txt", "leave alone\n"),
      ]);
      await core.refreshStatusSnapshot();
      const { default: Repository } = requireCurrent("../../lib/models/repository");
      const { default: GitRootController } = requireCurrent(
        "../../lib/controllers/git-root-controller",
      );
      const { createViewModel } = requireCurrent("../helpers/etch");
      repository = new Repository(directory);
      owner = createViewModel(GitRootController, {
        repository,
        workspace: lumine.workspace,
        busySignal: null,
        gitTabTracker: { ensureVisible() {} },
        notificationManager: lumine.notifications,
        confirm: async () => 0,
      });
      await repository.getLoadPromise();
      patch = await repository.getSelectedChangesPatch([
        { relPath: "a.txt", stagingStatus: "staged" },
        { relPath: "a.txt", stagingStatus: "unstaged" },
        { relPath: "second.txt", stagingStatus: "unstaged" },
        { relPath: "untouched.txt", stagingStatus: "unstaged" },
      ]);
      index = await git("ls-files", "--stage");
    },
    { timeout: 15000 },
  );

  afterEach(async () => {
    await owner?.destroy();
    patch?.dispose();
    repository?.destroy();
    if (core) await lumine.repositories.forget(core);
    if (directory) await removeFixture(root, directory);
  });

  it("discards unstaged rows across files and restores them together without changing the index", async (t) => {
    const [staged, first, second] = patch.getFilePatches();
    const row = (file) => file.getHunks()[0].getChanges()[0].getBufferRows()[0];
    const rows = new Set([...first.getHunks()[0].getBufferRows(), row(second)]);
    const apply = t.mock.method(repository, "applyPatchToWorkdir");
    const originalEnsureNoUnsavedFiles = owner.ensureNoUnsavedFiles;
    const check = t.mock.method(owner, "ensureNoUnsavedFiles", () => false);
    await owner.discardLines(patch, new Set([...rows, row(staged)]));
    assert.equal(check.mock.callCount(), 0);
    await owner.discardLines(patch, rows);
    assert.deepEqual(check.mock.calls.at(-1).arguments[0], ["a.txt", "second.txt"]);
    assert.equal(apply.mock.callCount(), 0);
    check.mock.mockImplementation(originalEnsureNoUnsavedFiles);
    await owner.discardLines(patch, rows);
    assert.equal(apply.mock.callCount(), 1);
    assert.equal(await read("a.txt"), "before\n");
    assert.equal(await read("second.txt"), "keep\nretain\n");
    assert.equal(await read("untouched.txt"), "leave alone\n");
    assert.equal(await git("ls-files", "--stage"), index);
    assert.deepEqual(
      repository
        .getLastHistorySnapshots()
        .map((entry) => entry.filePath)
        .sort(),
      ["a.txt", "second.txt"],
    );
    await owner.undoLastDiscard();
    assert.equal(await read("a.txt"), "after\n");
    assert.equal(await read("second.txt"), "keep\nremove\nretain\n");
    assert.equal(await git("ls-files", "--stage"), index);
    assert.deepEqual(repository.getLastHistorySnapshots(), []);
  });
});
