import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";
import WorkdirObservation from "../../lib/models/workdir-observation.js";

describe("pane observation ownership", () => {
  let emitter, observations;
  beforeEach(() => {
    emitter = new Emitter();
    observations = [];
  });
  afterEach(() => {
    for (const observation of observations) observation.dispose();
    emitter.dispose();
  });

  function fixture(t) {
    let finish;
    const lease = {
      context: { getRepository: () => ({ name: "first" }) },
      ready: new Promise((resolve) => (finish = resolve)),
      dispose: t.mock.fn(),
    };
    const pool = {
      retain: t.mock.fn(
        ((value) => () => {
          return value;
        })(lease),
      ),
      onDidChangePoolContexts: (callback) => emitter.on("change", callback),
    };
    const didChange = t.mock.fn();
    const observation = new WorkdirObservation(didChange);
    observations.push(observation);
    return { lease, pool, observation, didChange, finish };
  }

  it("keeps the model hidden until ready and reuses a pane's handle across renders", async (t) => {
    const { pool, observation, finish } = fixture(t);
    assert.equal(observation.getRepository(pool, "repo"), null);
    finish();
    await Promise.resolve();
    assert.equal(observation.getRepository(pool, "repo").name, "first");
    observation.getRepository(pool, "repo");
    assert.deepEqual(
      pool.retain.mock.calls.map((call) => call.arguments),
      [["repo"]],
    );
  });

  it("waits for a replacement and ignores the superseded context's completion", async (t) => {
    const { pool, lease, observation, finish } = fixture(t);
    observation.getRepository(pool, "repo");
    let finishReplacement;
    lease.context = { getRepository: () => ({ name: "replacement" }) };
    lease.ready = new Promise((resolve) => (finishReplacement = resolve));
    emitter.emit("change");
    finish();
    await Promise.resolve();
    assert.equal(observation.getRepository(pool, "repo"), null);
    finishReplacement();
    await Promise.resolve();
    assert.equal(observation.getRepository(pool, "repo").name, "replacement");
    assert.equal(pool.retain.mock.callCount(), 1);
  });

  it("releases the old directory and cancels its pending callback when props change", async (t) => {
    const { pool, lease, observation, didChange, finish } = fixture(t);
    observation.getRepository(pool, "first");
    const second = {
      context: { getRepository: () => ({ name: "second" }) },
      ready: Promise.resolve(),
      dispose: t.mock.fn(),
    };
    const mockResult = second;
    pool.retain.mock.mockImplementation(() => mockResult);
    observation.getRepository(pool, "second");
    await Promise.resolve();
    didChange.mock.resetCalls();
    finish();
    await Promise.resolve();
    assert.equal(lease.dispose.mock.callCount(), 1);
    assert.equal(didChange.mock.callCount(), 0);
    assert.equal(observation.getRepository(pool, "second").name, "second");
    observation.dispose();
    assert.equal(second.dispose.mock.callCount(), 1);
  });
});
