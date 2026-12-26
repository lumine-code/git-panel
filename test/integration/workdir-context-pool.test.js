import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import WorkdirContextPool from "../../lib/models/workdir-context-pool.js";

describe("WorkdirContextPool", () => {
  const workdir = "C:\\workdir";

  function contextWithRepositoryState({ empty = false, destroyed = false } = {}) {
    const repository = {
      isEmpty: () => empty,
      isDestroyed: () => destroyed,
    };
    return {
      getRepository: () => repository,
    };
  }

  it("keeps a resident context when repository registration races with loading", (t) => {
    const pool = new WorkdirContextPool();
    const context = contextWithRepositoryState();
    pool.contexts.set(workdir, context);
    t.mock.method(pool, "replace", () => {});

    assert.equal(pool.reconcileRepositoryAdded(workdir), context);
    assert.equal(pool.replace.mock.callCount(), 0);
  });

  it("replaces a context that had definitively resolved as empty", (t) => {
    const pool = new WorkdirContextPool();
    pool.contexts.set(workdir, contextWithRepositoryState({ empty: true }));
    const replacement = contextWithRepositoryState();
    const replaceResult = replacement;
    t.mock.method(pool, "replace", () => replaceResult);

    assert.equal(pool.reconcileRepositoryAdded(workdir), replacement);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        pool.replace.mock.calls,
        [workdir, {}, false],
      ),
    );
  });

  it("replaces a destroyed context", (t) => {
    const pool = new WorkdirContextPool();
    pool.contexts.set(workdir, contextWithRepositoryState({ destroyed: true }));
    const replacement = contextWithRepositoryState();
    const replaceResult2 = replacement;
    t.mock.method(pool, "replace", () => replaceResult2);

    assert.equal(pool.reconcileRepositoryAdded(workdir), replacement);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        pool.replace.mock.calls,
        [workdir, {}, false],
      ),
    );
  });
});
