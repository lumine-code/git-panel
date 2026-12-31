import { describe, beforeEach, it } from "node:test";
import assert from "node:assert/strict";

import { createRequire } from "node:module";

const requireCurrent = createRequire(import.meta.url);

describe("Repository state lifecycle", () => {
  let Repository;
  let State;

  beforeEach(() => {
    Repository = requireCurrent("../../lib/models/repository.js").default;
    State = requireCurrent("../../lib/models/repository-states/state.js").default;
  });

  it("does not resolve a target constructor for a state that has been replaced", async (t) => {
    const repository = { state: {}, transition: t.mock.fn() };
    const state = new State(repository);

    await state.transitionTo("UnregisteredState");

    assert.equal(repository.transition.mock.callCount(), 0);
  });

  it("reports failed discovery and retries only on new demand for the directory", async (t) => {
    const { createRepoSym } = requireCurrent("../../lib/models/workdir-context.js");
    const Pool = requireCurrent("../../lib/models/workdir-context-pool.js").default;
    const failure = new Error("Cannot read repository metadata");
    const directory = "/unavailable-repository";
    const destroy = t.mock.fn();
    let attempts = 0;
    const pool = new Pool({
      [createRepoSym]: () =>
        new Repository(directory, {
          resolveDotGitDir: async () => {
            if (++attempts === 1) throw failure;
            return null;
          },
          destroy,
        }),
    });
    t.after(() => pool.clear());
    const first = pool.add(directory).getRepository();
    const load = first.getLoadPromise();
    assert.ok(pool.add(directory).getRepository() === first, "share the pending discovery");
    await assert.rejects(load, (error) => error === failure);
    await assert.rejects(first.getLoadPromise(), (error) => error === failure);
    assert.equal(attempts, 1);
    const handle = pool.retain(directory);
    t.after(() => handle.dispose());
    await handle.ready;
    const replacement = handle.context.getRepository();
    assert.ok(replacement !== first, "a new repository owns the retry");
    assert.ok(replacement.isEmpty());
    assert.ok(first.isDestroyed());
    assert.equal(destroy.mock.callCount(), 1);
    assert.equal(attempts, 2);
  });

  it("settles a load failure for every observer, including a late history reader", async (t) => {
    const failure = new Error("Cannot read history");
    const repository = new Repository("/history", {
      resolveDotGitDir: async () => "/history/.git",
      getConfig: async () => {
        throw failure;
      },
    });
    t.after(() => repository.destroy());
    const load = repository.getLoadPromise();
    await assert.rejects(load, (error) => error === failure);
    await assert.rejects(repository.getLoadPromise(), (error) => error === failure);
  });

  it("does not resume a loading transition after the repository was destroyed", async (t) => {
    let finishDiscovery;
    const discovery = new Promise((resolve) => (finishDiscovery = resolve));
    const repository = new Repository("/moving-repository", {
      resolveDotGitDir: () => discovery,
    });
    const loading = repository.state;
    repository.destroy();
    const transition = t.mock.method(repository, "transition");
    // Capture the resumed transition to await it without relying on timers or
    // the load promise, which has already settled as the repository vanished.
    let completedTransition;
    t.mock.method(loading, "transitionTo", (...args) => {
      completedTransition = State.prototype.transitionTo.call(loading, ...args);
      return completedTransition;
    });

    finishDiscovery(null);
    await discovery;
    await completedTransition;

    assert.deepEqual(globalThis.callArgs(loading.transitionTo), [["Empty"]]);
    assert.equal(transition.mock.callCount(), 0);
    assert.equal(repository.isDestroyed(), true);
  });
});
