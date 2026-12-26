const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, fork } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const cleanGitEnvironment = (env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));

describe("Git Panel repository trust", () => {
  let GitHost, main, workspace, scratch, temporaryRoot, hostConfigPath, originalConfig;
  let projectPath, childPath, otherPath, childFile, confirmation;
  const blocked = () => document.querySelector(".untrusted-repository");

  async function removeFixture() {
    if (!scratch) return;
    const resolved = await fs.realpath(scratch);
    const relative = path.relative(temporaryRoot, resolved);
    if (
      !relative ||
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    ) {
      throw new Error("Fixture cleanup escaped its owned temporary root.");
    }
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  beforeEach(
    async (t) => {
      workspace = lumine.workspace;
      t.mock.method(lumine.window, "whenLoaded", async () => 0);
      confirmation = t.mock.method(lumine.window, "confirm", async () => 0);
      globalThis.attachToDOM(lumine.views.getView(workspace));

      temporaryRoot = await fs.realpath(os.tmpdir());
      scratch = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "git-panel-trust-")));
      projectPath = path.join(scratch, "parent");
      childPath = path.join(projectPath, "shared repository");
      otherPath = path.join(projectPath, "other repository");
      childFile = path.join(childPath, "example.txt");
      hostConfigPath = path.join(scratch, "worker.gitconfig");
      const gitEnv = {
        ...cleanGitEnvironment(process.env),
        GIT_CONFIG_GLOBAL: hostConfigPath,
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const git = (...args) => execFileSync("git", args, { cwd: scratch, env: gitEnv });
      git("init", "--quiet", projectPath);
      git("init", "--quiet", childPath);
      git("init", "--quiet", otherPath);
      git("config", "--file", hostConfigPath, "user.name", "Lumine Specs");
      git("config", "--file", hostConfigPath, "user.email", "specs@lumine.invalid");
      git("config", "--file", hostConfigPath, "safe.directory", projectPath.replaceAll("\\", "/"));
      originalConfig = await fs.readFile(hostConfigPath, "utf8");
      await fs.writeFile(childFile, "Uncommitted changes.\n");

      GitHost = require(
        path.join(lumine.application.getResourcePath(), "src", "git/host/git-host"),
      );
      GitHost.reset();
      GitHost.setForkModeForTesting(true);
      GitHost.setChildFactoryForTesting((modulePath, argv, options) =>
        fork(modulePath, argv, {
          ...options,
          env: {
            ...cleanGitEnvironment(options.env),
            GIT_CONFIG_GLOBAL: hostConfigPath,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
          },
        }),
      );

      lumine.project.setPaths([projectPath]);
      await lumine.repositories.resolveForPath(projectPath);
      await workspace.open(childFile);
      await conditionPromise(
        () => lumine.repositories.getActiveRepositoryContext().untrustedGitRepository,
        "ownership reported for the focused repository",
        12000,
      );
      main = (await lumine.packages.startPackage("git-panel")).mainModule;
      await main.provideGitPanel().openGitTab();
      await conditionPromise(blocked, "the Git Panel's untrusted repository state", 12000);
    },
    { timeout: 20000 },
  );

  afterEach(
    async () => {
      try {
        await lumine.packages.deactivatePackage("git-panel");
        for (const editor of workspace.getTextEditors()) editor.destroy();
        lumine.project.setPaths([]);
        for (const workdir of [otherPath, childPath, projectPath]) {
          const repository = lumine.repositories.getForPath(workdir);
          if (repository) await lumine.repositories.forget(repository);
        }
        await lumine.fileWatchClient.settlePendingTeardown();
      } finally {
        GitHost?.reset();
        GitHost?.setChildFactoryForTesting(null);
        GitHost?.setForkModeForTesting(null);
        await removeFixture();
      }
    },
    { timeout: 20000 },
  );

  it(
    "keeps a focused nested checkout blocked on cancellation and trusts only the displayed checkout on approval",
    { timeout: 20000 },
    async (t) => {
      const indicatedPath = childPath.replaceAll("\\", "/");
      const trust = t.mock.method(lumine.repositories, "trustGitRepository");
      const context = lumine.repositories.getActiveRepositoryContext();
      assert.equal(context.repository, null);
      assert.equal(context.untrustedGitRepository?.startPath, childFile);
      assert.ok(blocked().textContent.includes(indicatedPath));
      assert.equal(document.querySelector(".no-repository"), null);
      assert.equal(main.getActiveRepository().isPresent(), false);

      blocked().querySelector("button").click();
      await conditionPromise(
        () => confirmation.mock.callCount() > 0 && !blocked()?.querySelector("button")?.disabled,
        "cancellation to close the confirmation and restore the trust action",
        12000,
      );
      assert.equal(confirmation.mock.callCount(), 1);
      const [dialog] = confirmation.mock.calls.at(-1).arguments;
      assert.equal(dialog.detail.split("\n")[0], indicatedPath);
      assert.deepEqual(dialog.buttons, ["Cancel", "Trust Repository"]);
      assert.equal(dialog.defaultId, 0);
      assert.equal(dialog.cancelId, 0);
      assert.equal(trust.mock.callCount(), 0);
      assert.notEqual(blocked(), null);
      assert.equal(
        (await lumine.repositories.discoverGitRepository(childFile)).status,
        "untrusted",
      );

      confirmation.mock.mockImplementation(async () => 1);
      blocked().querySelector("button").click();
      await conditionPromise(
        () => main.getActiveRepository().isPresent() && !blocked(),
        "the Git Panel to show the repository after approval",
        12000,
      );
      assert.equal(trust.mock.callCount(), 1);
      const [startPath, repositoryPath, { trustToken }] = trust.mock.calls.at(-1).arguments;
      assert.equal(startPath, childFile);
      assert.equal(repositoryPath, indicatedPath);
      assert.equal(trustToken, context.untrustedGitRepository.trustToken);
      assert.equal(path.normalize(main.getActiveRepository().getWorkingDirectoryPath()), childPath);
      assert.equal(
        (await lumine.repositories.discoverGitRepository(otherPath)).status,
        "untrusted",
      );
      assert.equal(await fs.readFile(hostConfigPath, "utf8"), originalConfig);

      // The worker retains the grant while the panel loads a new package generation.
      const previousMain = main;
      await lumine.packages.unloadPackage("git-panel", { serialize: false });
      main = (await lumine.packages.startPackage("git-panel")).mainModule;
      assert.notEqual(main, previousMain);
      await main.provideGitPanel().openGitTab();
      await conditionPromise(
        () => main.getActiveRepository()?.isPresent(),
        "the reloaded Git Panel to load the approved repository",
        12000,
      );
      assert.equal(path.normalize(main.getActiveRepository().getWorkingDirectoryPath()), childPath);
      assert.equal(blocked(), null);
    },
  );
});
