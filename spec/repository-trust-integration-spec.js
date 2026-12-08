/* global conditionPromise */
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

  beforeEach(async () => {
    jasmine.useRealClock();
    workspace = lumine.workspace;
    spyOn(lumine.window, "whenLoaded").and.resolveTo(0);
    confirmation = spyOn(lumine.window, "confirm").and.resolveTo(0);
    jasmine.attachToDOM(lumine.views.getView(workspace));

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

    GitHost = require(path.join(lumine.application.getResourcePath(), "src", "git-host"));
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
  }, 20000);

  afterEach(async () => {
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
  }, 20000);

  it("keeps a focused nested checkout blocked on cancellation and trusts only the displayed checkout on approval", async () => {
    const indicatedPath = childPath.replaceAll("\\", "/");
    const trust = spyOn(lumine.repositories, "trustGitRepository").and.callThrough();
    const context = lumine.repositories.getActiveRepositoryContext();
    expect(context.repository).toBeNull();
    expect(context.untrustedGitRepository?.startPath).toBe(childFile);
    expect(blocked().textContent).toContain(indicatedPath);
    expect(document.querySelector(".no-repository")).toBeNull();
    expect(main.getActiveRepository().isPresent()).toBe(false);

    blocked().querySelector("button").click();
    await conditionPromise(
      () => confirmation.calls.any() && !blocked()?.querySelector("button")?.disabled,
      "cancellation to close the confirmation and restore the trust action",
      12000,
    );
    expect(confirmation).toHaveBeenCalledTimes(1);
    const [dialog] = confirmation.calls.mostRecent().args;
    expect(dialog.detail.split("\n")[0]).toBe(indicatedPath);
    expect(dialog.buttons).toEqual(["Cancel", "Trust Repository"]);
    expect(dialog.defaultId).toBe(0);
    expect(dialog.cancelId).toBe(0);
    expect(trust).not.toHaveBeenCalled();
    expect(blocked()).not.toBeNull();
    expect((await lumine.repositories.discoverGitRepository(childFile)).status).toBe("untrusted");

    confirmation.and.resolveTo(1);
    blocked().querySelector("button").click();
    await conditionPromise(
      () => main.getActiveRepository().isPresent() && !blocked(),
      "the Git Panel to show the repository after approval",
      12000,
    );
    expect(trust).toHaveBeenCalledTimes(1);
    const [startPath, repositoryPath, { trustToken }] = trust.calls.mostRecent().args;
    expect(startPath).toBe(childFile);
    expect(repositoryPath).toBe(indicatedPath);
    expect(trustToken).toBe(context.untrustedGitRepository.trustToken);
    expect(path.normalize(main.getActiveRepository().getWorkingDirectoryPath())).toBe(childPath);
    expect((await lumine.repositories.discoverGitRepository(otherPath)).status).toBe("untrusted");
    expect(await fs.readFile(hostConfigPath, "utf8")).toBe(originalConfig);

    // The worker retains the grant while the panel loads a new package generation.
    const previousMain = main;
    await lumine.packages.unloadPackage("git-panel", { serialize: false });
    main = (await lumine.packages.startPackage("git-panel")).mainModule;
    expect(main).not.toBe(previousMain);
    await main.provideGitPanel().openGitTab();
    await conditionPromise(
      () => main.getActiveRepository()?.isPresent(),
      "the reloaded Git Panel to load the approved repository",
      12000,
    );
    expect(path.normalize(main.getActiveRepository().getWorkingDirectoryPath())).toBe(childPath);
    expect(blocked()).toBeNull();
  }, 20000);
});
