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

    assert.deepEqual(
      loading.transitionTo.mock.calls.map((call) => call.arguments),
      [["Empty"]],
    );
    assert.equal(transition.mock.callCount(), 0);
    assert.equal(repository.isDestroyed(), true);
  });
});
