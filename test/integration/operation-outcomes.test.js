import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import createPipelineManager from "../../lib/get-repo-pipeline-manager.js";
import OperationStates from "../../lib/models/operation-states.js";

describe("shared Git operation outcomes", () => {
  it("reports queued operations from another surface's shared workflow", () => {
    let pending = [
      { name: "workflow:commit", status: "queued" },
      { name: "workflow:push", status: "running" },
    ];
    const states = new OperationStates({
      getOperations: () => ({ getPendingOperations: () => pending }),
    });
    assert.equal(states.isCommitInProgress(), true);
    assert.equal(states.isPushInProgress(), true);
    assert.equal(states.isFetchInProgress(), false);
    pending = [];
    assert.equal(states.isCommitInProgress(), false);
    assert.equal(states.isPushInProgress(), false);
  });
  it("preserves the core operation error and all of its diagnostics", async (t) => {
    const strategy = new GitShellOutStrategy("/repository");
    const failure = Object.assign(new Error("Commit refused"), {
      code: "ERR_GIT_COMMIT",
      exitCode: 1,
      stderr: "hook refused",
      stdout: "hook output",
      outcome: "unknown",
    });
    const getRepositoryOperationsResult = {
      commit: () => Promise.reject(failure),
    };
    t.mock.method(strategy, "getRepositoryOperations", async () => getRepositoryOperationsResult);
    t.mock.method(strategy, "fetchCommitMessageTemplate", async () => null);
    t.mock.method(strategy, "getConfig", async () => null);
    try {
      await assert.rejects(
        strategy.commit("Message", {}),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(failure),
      );
      assert.equal(failure.code, "ERR_GIT_COMMIT");
      assert.equal(failure.exitCode, 1);
      assert.equal(failure.stderr, "hook refused");
      assert.equal(failure.stdErr, undefined);
    } finally {
      strategy.destroy();
    }
  });
  for (const [code, warnings] of [
    ["ERR_GIT_OPERATION_CANCELLED", 0],
    ["ERR_GIT_OPERATION_BLOCKED", 1],
  ]) {
    it(`reports ${code} without describing an unstarted action as a failed push`, async (t) => {
      const notifications = {
        addWarning: t.mock.fn(),
        addError: t.mock.fn(),
      };
      const manager = createPipelineManager({
        notificationManager: notifications,
        workspace: lumine.workspace,
      });
      const refusal = Object.assign(new Error("The operation was not started."), {
        code,
        outcome: "not-started",
      });
      const pipeline = manager.getPipeline(manager.actionKeys.PUSH);
      await assert.rejects(
        pipeline.run(() => Promise.reject(refusal), {}),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(refusal),
      );
      assert.equal(notifications.addError.mock.callCount(), 0);
      assert.equal(notifications.addWarning.mock.callCount(), warnings);
      if (warnings)
        assert.deepEqual(
          notifications.addWarning.mock.calls.map((call) => call.arguments),
          [
            [
              "Git push could not start",
              {
                detail: refusal.message,
                dismissable: true,
              },
            ],
          ],
        );
    });
  }
});
