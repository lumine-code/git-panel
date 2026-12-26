import { describe, it } from "node:test";
import assert from "node:assert/strict";

import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";

describe("authoritative core remotes", () => {
  it("returns plain remote records from the shared refs snapshot", async (t) => {
    const strategy = new GitShellOutStrategy("/repository");
    const remotes = [
      {
        name: "origin",
        fetchUrl: "ssh://git@example.invalid/team/repo.git",
        pushUrl: "https://example.invalid/team/repo.git",
      },
    ];
    const repository = {
      ensureRefsSnapshot: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ remotes }),
      ),
    };
    const getCoreRepositoryResult = repository;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult);
    const execute = t.mock.method(strategy, "exec", () => {});
    try {
      assert.equal(await strategy.getRemotes(), remotes);
      assert.equal(repository.ensureRefsSnapshot.mock.callCount(), 1);
      assert.equal(execute.mock.callCount(), 0);
    } finally {
      strategy.destroy();
    }
  });
  it("awaits the core refresh triggered by a filesystem refs change", async (t) => {
    const strategy = new GitShellOutStrategy("/repository");
    let finish;
    const snapshot = {
      remotes: [{ name: "origin", fetchUrl: "https://example.invalid/fresh.git" }],
    };
    const repository = {
      ensureRefsSnapshot: t.mock.fn(),
      refreshRefsSnapshot: t.mock.fn(
        ((value) => () => {
          return value;
        })(new Promise((resolve) => (finish = resolve))),
      ),
    };
    const getCoreRepositoryResult2 = repository;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult2);
    try {
      strategy.observeRefsChange();
      const reading = strategy.getRemotes();
      await Promise.resolve();
      assert.equal(repository.refreshRefsSnapshot.mock.callCount(), 1);
      assert.equal(repository.ensureRefsSnapshot.mock.callCount(), 0);
      finish(snapshot);
      assert.equal(await reading, snapshot.remotes);
    } finally {
      strategy.destroy();
    }
  });
});
