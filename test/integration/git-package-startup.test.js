import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import GitPackage from "../../lib/git-package.js";

async function until(predicate, maxTicks = 10000) {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("timed out waiting for condition");
}

describe("GitPackage startup repository selection", () => {
  function scheduleStartup(t, packageInstance) {
    let startup;
    t.mock.method(global, "setImmediate", (callback) => {
      startup = Promise.resolve().then(callback);
      return 1;
    });
    GitPackage.prototype.scheduleStartupActiveContextUpdate.call(packageInstance);
    return startup;
  }

  function observationSwitch(t) {
    let resume;
    const nextContext = { getWorkingDirectory: () => "next-repository" };
    const previousContext = { getWorkingDirectory: () => "previous-repository" };
    const previous = { context: previousContext, dispose: t.mock.fn() };
    const next = {
      context: nextContext,
      ready: new Promise((resolve) => (resume = resolve)),
      dispose: t.mock.fn(),
    };
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      activeContext: previousContext,
      activeObservation: previous,
      pendingActiveObservations: new Set(),
      contextPool: {
        retain: t.mock.fn(
          ((value) => () => {
            return value;
          })(next),
        ),
      },
      scheduleRerender: t.mock.fn(),
      switchboard: { didFinishActiveContextUpdate: t.mock.fn() },
      emitter: { emit: t.mock.fn() },
    };
    return { packageInstance, previous, next, nextContext, resume };
  }

  it("keeps the selected model observed until its replacement is ready", async (t) => {
    const { packageInstance, previous, next, nextContext, resume } = observationSwitch(t);
    const change = GitPackage.prototype.setActiveContext.call(packageInstance, nextContext);
    assert.equal(packageInstance.activeContext, previous.context);
    assert.equal(previous.dispose.mock.callCount(), 0);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 0);
    resume();
    await change;
    assert.equal(packageInstance.activeContext, nextContext);
    assert.equal(packageInstance.activeObservation, next);
    assert.equal(previous.dispose.mock.callCount(), 1);
    assert.ok(packageInstance.pendingActiveObservations.size === 0);
  });

  it("releases a pending selection if its activation ends during resume", async (t) => {
    const { packageInstance, previous, next, nextContext, resume } = observationSwitch(t);
    const change = GitPackage.prototype.setActiveContext.call(packageInstance, nextContext);
    packageInstance.activationGeneration = null;
    packageInstance.activationDisposed = true;
    resume();
    await change;
    assert.equal(packageInstance.activeContext, previous.context);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 0);
    assert.equal(next.dispose.mock.callCount(), 1);
    assert.ok(packageInstance.pendingActiveObservations.size === 0);
  });

  it("registers cold global commands without waiting for the view root", async (t) => {
    let commands;
    const packageInstance = {
      gitTabTracker: {
        toggle: t.mock.fn(),
        toggleFocus: t.mock.fn(),
      },
      commands: {
        add: t.mock.fn((_selector, entries) => {
          commands = entries;
          return { dispose() {} };
        }),
      },
      subscriptions: { add: t.mock.fn() },
      ensureRootController: t.mock.fn(),
      invokeGitController: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      ),
    };

    GitPackage.prototype.registerGlobalCommands.call(packageInstance);
    await commands["git-panel:toggle-focus"]();

    assert.equal(packageInstance.commands.add.mock.calls[0].arguments[0], "lumine-workspace");
    assert.equal(commands["git-panel:clone"], undefined);
    assert.equal(commands["git-panel:initialize"], undefined);
    assert.ok(packageInstance.gitTabTracker.toggleFocus.mock.callCount() > 0);
    assert.equal(packageInstance.ensureRootController.mock.callCount(), 0);
    assert.equal(packageInstance.invokeGitController.mock.callCount(), 0);
  });

  it("coalesces a burst of active-context updates to the latest trailing request", async (t) => {
    let finishFirstUpdate;
    const firstUpdate = new Promise((resolve) => (finishFirstUpdate = resolve));
    const packageInstance = {
      switchboard: { didScheduleActiveContextUpdate: t.mock.fn() },
      pendingActiveContextOptions: null,
      activeContextUpdatePromise: null,
      updateActiveContext: t.mock.fn(
        (
          (values) => () =>
            values.shift()
        )([firstUpdate, Promise.resolve()]),
      ),
      runActiveContextUpdates: GitPackage.prototype.runActiveContextUpdates,
    };

    const first = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance, {
      usePath: "C:\\first",
    });
    const second = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance, {
      usePath: "C:\\second",
    });
    const third = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance, {
      usePath: "C:\\latest",
    });
    const discoveryUpdate = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance);

    assert.equal(first, second);
    assert.equal(second, third);
    assert.equal(third, discoveryUpdate);
    assert.equal(packageInstance.updateActiveContext.mock.callCount(), 1);

    finishFirstUpdate();
    await first;

    assert.equal(packageInstance.updateActiveContext.mock.callCount(), 2);
    assert.deepEqual(packageInstance.updateActiveContext.mock.calls[1].arguments, [
      { usePath: "C:\\latest" },
    ]);
    assert.equal(packageInstance.activeContextUpdatePromise, null);
  });

  it("reports a failed refresh and preserves the rejection for awaited callers", async (t) => {
    const error = new Error("metadata watch failed");
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      switchboard: { didScheduleActiveContextUpdate() {} },
      notificationManager: { addWarning: t.mock.fn() },
      updateActiveContext: t.mock.fn(
        ((value) => () => {
          return Promise.reject(value);
        })(error),
      ),
      runActiveContextUpdates: GitPackage.prototype.runActiveContextUpdates,
    };
    const refresh = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance);
    await assert.rejects(
      refresh,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.deepEqual(
      packageInstance.notificationManager.addWarning.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to refresh the active Git repository.",
          { detail: error.message, dismissable: true },
        ],
      ],
    );
    assert.equal(packageInstance.activeContextUpdatePromise, null);
  });

  it("materializes contexts only for project roots and the active repository", async (t) => {
    const rootPath = "C:\\workspace";
    const activeWorkdir = "C:\\workspace\\active";
    const activeLumineRepository = { getWorkingDirectory: () => activeWorkdir };
    const rootContext = { getRepository: () => ({ isPresent: () => false }) };
    const activeContext = { getRepository: () => ({ isPresent: () => true }) };
    const contexts = new Map([
      [rootPath, rootContext],
      [activeWorkdir, activeContext],
    ]);
    const contextPool = {
      add: t.mock.fn((workdir) => contexts.get(workdir)),
      getContext: (workdir) => contexts.get(workdir),
    };
    const packageInstance = {
      project: {
        getPaths: () => [rootPath],
        getDirectories: () => [
          {
            contains: (candidate) => candidate.startsWith(rootPath),
            getPath: () => rootPath,
          },
        ],
      },
      repositories: {
        getForPath: (candidate) => (candidate === activeWorkdir ? activeLumineRepository : null),
        resolveForPath: () => Promise.resolve(null),
        getActiveRepositoryContext: () => ({
          repository: activeLumineRepository,
          workingDirectory: activeWorkdir,
        }),
        getRepositories: t.mock.fn(),
      },
      workdirCache: { find: () => Promise.resolve(null) },
      contextPool,
      startupContextPending: false,
      activeContext,
    };

    const next = await GitPackage.prototype.getNextContext.call(packageInstance);

    assert.equal(next, activeContext);
    assert.deepEqual(
      contextPool.add.mock.calls.map((call) => call.arguments),
      [[rootPath], [activeWorkdir]],
    );
    assert.equal(packageInstance.repositories.getRepositories.mock.callCount(), 0);
  });

  it("keeps the startup gate closed until the core context update settles", async (t) => {
    let finishUpdate;
    const packageInstance = {
      activationGeneration: {},
      activated: true,
      workspace: { isDestroyed: () => false },
      repositories: {
        setActiveRepositoryForPath: t.mock.fn(
          ((value) => () => {
            return value;
          })(Promise.resolve()),
        ),
      },
      scheduleActiveContextUpdate: t.mock.fn(
        ((value) => () => {
          return value;
        })(new Promise((resolve) => (finishUpdate = resolve))),
      ),
      scheduleRerender: t.mock.fn(),
      startupContextPending: true,
    };
    const whenLoadedResult = Promise.resolve();
    t.mock.method(lumine.window, "whenLoaded", () => whenLoadedResult);

    const startup = scheduleStartup(t, packageInstance);

    await until(() => packageInstance.scheduleActiveContextUpdate.mock.callCount() > 0);
    assert.equal(packageInstance.startupContextPending, true);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 0);
    assert.ok(
      packageInstance.scheduleActiveContextUpdate.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, []),
      ),
    );
    assert.equal(packageInstance.repositories.setActiveRepositoryForPath.mock.callCount(), 0);

    finishUpdate();
    await startup;
    assert.equal(packageInstance.startupContextPending, false);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 1);
  });

  it("waits for workspace restoration before resolving the startup context", async (t) => {
    let finishWindowLoad;
    const packageInstance = {
      activationGeneration: {},
      activated: true,
      workspace: { isDestroyed: () => false },
      scheduleActiveContextUpdate: t.mock.fn(async () => {}),
      scheduleRerender: t.mock.fn(),
      startupContextPending: true,
    };
    const whenLoadedResult2 = new Promise((resolve) => (finishWindowLoad = resolve));
    t.mock.method(lumine.window, "whenLoaded", () => whenLoadedResult2);

    const startup = scheduleStartup(t, packageInstance);
    await until(() => lumine.window.whenLoaded.mock.callCount() > 0);

    assert.equal(packageInstance.scheduleActiveContextUpdate.mock.callCount(), 0);
    assert.equal(packageInstance.startupContextPending, true);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 0);

    finishWindowLoad();
    await startup;

    assert.deepEqual(
      packageInstance.scheduleActiveContextUpdate.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.equal(packageInstance.startupContextPending, false);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 1);
  });

  it("does not release a newer activation's startup gate when window restoration finishes", async (t) => {
    let finishWindowLoad;
    const packageInstance = {
      activationGeneration: {},
      activated: true,
      workspace: { isDestroyed: () => false },
      scheduleActiveContextUpdate: t.mock.fn(),
      scheduleRerender: t.mock.fn(),
      startupContextPending: true,
    };
    const whenLoadedResult3 = new Promise((resolve) => (finishWindowLoad = resolve));
    t.mock.method(lumine.window, "whenLoaded", () => whenLoadedResult3);

    const startup = scheduleStartup(t, packageInstance);
    await until(() => lumine.window.whenLoaded.mock.callCount() > 0);
    packageInstance.activationGeneration = {};
    finishWindowLoad();
    await startup;

    assert.equal(packageInstance.scheduleActiveContextUpdate.mock.callCount(), 0);
    assert.equal(packageInstance.startupContextPending, true);
    assert.equal(packageInstance.scheduleRerender.mock.callCount(), 0);
  });

  it("selects a genuinely non-Git project while the startup view is loading", async (t) => {
    const rootPath = "C:\\workspace";
    const emptyContext = { getRepository: () => ({ isPresent: () => false }) };
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      project: {
        getPaths: () => [rootPath],
        getDirectories: () => [{ contains: () => true, getPath: () => rootPath }],
      },
      repositories: {
        getForPath: () => null,
        resolveForPath: () => Promise.resolve(null),
        getActiveRepositoryContext: () => ({ repository: null, workingDirectory: rootPath }),
      },
      workdirCache: { find: () => Promise.resolve(null) },
      contextPool: {
        add: t.mock.fn(),
        getContext: () => emptyContext,
      },
      startupContextPending: true,
      activeContext: { getRepository: () => ({ isUndetermined: () => true }) },
    };

    const next = await GitPackage.prototype.getNextContext.call(packageInstance);

    assert.equal(next, emptyContext);
  });

  it("settles an empty workspace instead of retaining the initial loading guess", async () => {
    const guessedContext = { getRepository: () => ({ isUndetermined: () => true }) };
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      project: { getPaths: () => [] },
      repositories: {
        getActiveRepositoryContext: () => ({ repository: null, workingDirectory: null }),
      },
      startupContextPending: true,
      activeContext: guessedContext,
    };

    const next = await GitPackage.prototype.getNextContext.call(packageInstance);

    assert.notEqual(next, guessedContext);
    assert.equal(next.getRepository().isAbsent(), true);
  });

  it("does not create contexts when path discovery finishes after deactivation", async (t) => {
    let finishDiscovery;
    const discovery = new Promise((resolve) => (finishDiscovery = resolve));
    const workdir = "C:\\moving-repository";
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      project: { getPaths: () => [workdir] },
      repositories: {
        getForPath: () => null,
        resolveForPath: () => discovery,
        getActiveRepositoryContext: () => ({ repository: null, workingDirectory: null }),
      },
      contextPool: { add: t.mock.fn() },
    };
    const next = GitPackage.prototype.getNextContext.call(packageInstance);
    packageInstance.activationGeneration = null;
    packageInstance.activationDisposed = true;

    finishDiscovery({ getWorkingDirectory: () => workdir });

    assert.equal(await next, null);
    assert.equal(packageInstance.contextPool.add.mock.callCount(), 0);
  });

  it("does not install a context resolved by a previous activation", async (t) => {
    let finishContext;
    const context = new Promise((resolve) => (finishContext = resolve));
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      workspace: { isDestroyed: () => false },
      switchboard: { didBeginActiveContextUpdate: t.mock.fn() },
      getNextContext: () => context,
      setActiveContext: t.mock.fn(),
    };
    const update = GitPackage.prototype.updateActiveContext.call(packageInstance, {});
    packageInstance.activationGeneration = {};
    finishContext({ repository: "previous activation" });

    await update;

    assert.equal(packageInstance.setActiveContext.mock.callCount(), 0);
  });

  it("does not clear the next activation's update promise when an old update finishes", async (t) => {
    let finishPrevious;
    let finishCurrent;
    const previous = new Promise((resolve) => (finishPrevious = resolve));
    const current = new Promise((resolve) => (finishCurrent = resolve));
    const packageInstance = {
      activationGeneration: {},
      activationDisposed: false,
      switchboard: { didScheduleActiveContextUpdate: t.mock.fn() },
      pendingActiveContextOptions: null,
      activeContextUpdatePromise: null,
      updateActiveContext: t.mock.fn(
        (
          (values) => () =>
            values.shift()
        )([previous, current]),
      ),
      runActiveContextUpdates: GitPackage.prototype.runActiveContextUpdates,
    };
    const previousUpdate = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance);
    packageInstance.activationGeneration = {};
    packageInstance.activeContextUpdatePromise = null;
    const currentUpdate = GitPackage.prototype.scheduleActiveContextUpdate.call(packageInstance);

    finishPrevious();
    await previousUpdate;

    assert.equal(packageInstance.activeContextUpdatePromise, currentUpdate);

    finishCurrent();
    await currentUpdate;

    assert.equal(packageInstance.activeContextUpdatePromise, null);
  });
});
