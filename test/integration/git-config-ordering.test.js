import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe("Git configuration operation ordering", () => {
  let strategy, core, operations, gates, work;

  beforeEach((t) => {
    strategy = new GitShellOutStrategy(path.resolve("controlled-config-repository"), {
      parallelism: 2,
    });
    core = { getConfigValueAsync: t.mock.fn() };
    operations = { setConfig: t.mock.fn() };
    const getCoreRepositoryResult = core;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult);
    const getRepositoryOperationsResult = operations;
    t.mock.method(strategy, "getRepositoryOperations", async () => getRepositoryOperationsResult);
    gates = [];
    work = [];
  });

  afterEach(async () => {
    for (const gate of gates) gate.resolve();
    await Promise.allSettled(work);
    strategy.destroy();
  });

  it("reads configuration only after an accepted configuration write has finished", async () => {
    const entered = deferred(),
      release = deferred();
    gates.push(release);
    let value = "previous author";
    operations.setConfig.mock.mockImplementation(async (_key, next) => {
      entered.resolve();
      await release.promise;
      value = next;
    });
    core.getConfigValueAsync.mock.mockImplementation(async () => value);
    const writing = strategy.setConfig("user.name", "accepted author");
    work.push(writing);
    await entered.promise;

    const reading = strategy.getConfig("user.name");
    work.push(reading);
    await nextTurn();
    assert.equal(core.getConfigValueAsync.mock.callCount(), 0);
    release.resolve();

    await writing;
    assert.equal(await reading, "accepted author");
  });

  it("keeps configuration reads parallel and waits for both before rewriting their file", async () => {
    const entered = deferred(),
      release = deferred();
    gates.push(release);
    let reads = 0;
    core.getConfigValueAsync.mock.mockImplementation(async (key) => {
      if (++reads === 2) entered.resolve();
      await release.promise;
      return key;
    });
    operations.setConfig.mock.mockImplementation(async () => {});
    const reading = Promise.all([
      strategy.getConfig("user.name"),
      strategy.getConfig("user.email"),
    ]);
    work.push(reading);
    await entered.promise;

    const writing = strategy.setConfig("user.name", "next author");
    work.push(writing);
    await nextTurn();
    assert.equal(operations.setConfig.mock.callCount(), 0);
    release.resolve();

    assert.deepEqual(await reading, ["user.name", "user.email"]);
    await writing;
    assert.deepEqual(
      operations.setConfig.mock.calls.map((call) => call.arguments),
      [
        [
          "user.name",
          "next author",
          {
            replaceAll: undefined,
            global: undefined,
          },
        ],
      ],
    );
  });

  it("cancels a queued configuration read on disposal without calling the retired repository", async () => {
    const entered = deferred(),
      release = deferred();
    gates.push(release);
    operations.setConfig.mock.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    const writing = strategy.setConfig("user.name", "accepted author");
    work.push(writing);
    await entered.promise;
    const reading = strategy.getConfig("user.name").then(
      () => "unexpected read",
      (error) => error.code,
    );
    work.push(reading);
    await nextTurn();

    strategy.destroy();
    assert.equal(await reading, "ABORT_ERR");
    assert.equal(core.getConfigValueAsync.mock.callCount(), 0);
    release.resolve();
    await writing;
  });

  it("finishes compound commit configuration reads before entering the exclusive commit turn", async (t) => {
    strategy.commandQueue.parallelism = 1;
    core.getConfigValueAsync.mock.mockImplementation(
      async (key) =>
        ({
          "commit.template": __filename,
          "core.commentChar": "#",
          "commit.cleanup": "strip",
        })[key],
    );
    operations.commit = t.mock.fn(async () => "committed");
    const committing = strategy.commit("accepted message\n# ignored template comment");
    work.push(committing);

    assert.equal(await committing, "committed");
    assert.deepEqual(
      core.getConfigValueAsync.mock.calls.map((call) => call.arguments),
      [["commit.template"], ["core.commentChar"], ["commit.cleanup"]],
    );
    assert.deepEqual(
      operations.commit.mock.calls.map((call) => call.arguments),
      [
        [
          "accepted message\n",
          {
            amend: undefined,
            allowEmpty: undefined,
            verbatim: undefined,
            cleanup: "strip",
          },
        ],
      ],
    );
  });
});
