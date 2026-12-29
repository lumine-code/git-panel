import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createViewModel } from "../helpers/etch.js";

import path from "path";

import GitTabController, { pathsForStageAll } from "../../lib/controllers/git-tab-controller.js";

it("bounds conflict reads, skips local rerenders and drops a retired queue", async (t) => {
  const pending = Promise.withResolvers();
  const read = t.mock.fn(() => pending.promise);
  const controller = createViewModel(GitTabController, {
    repository: null,
    config: lumine.config,
    workingDirectoryPath: path.resolve("merge"),
    mergeConflicts: Array.from({ length: 100 }, (_, i) => ({ filePath: String(i) })),
    repositorySnapshot: {},
    resolutionProgress: { retainPaths() {} },
    refreshResolutionProgress: read,
  });
  t.after(() => controller.destroy());
  const first = controller.refreshResolutionProgress();
  const batch = read.mock.callCount();
  assert.ok(batch > 0 && batch <= 16);
  const signal = read.mock.calls[0].arguments[1];
  controller.didUpdate(controller.props);
  assert.equal(read.mock.callCount(), batch);
  const previous = controller.props;
  controller.props = { ...previous, repositorySnapshot: {} };
  controller.didUpdate(previous);
  assert.equal(signal.aborted, true);
  assert.equal(read.mock.callCount(), batch * 2);
  const replacement = read.mock.calls.at(-1).arguments[1];
  await controller.destroy();
  assert.equal(replacement.aborted, true);
  pending.resolve();
  await first;
  assert.equal(read.mock.callCount(), batch * 2);
});

describe("GitTabController identity editor state", () => {
  const repository = {
    isPresent: () => true,
  };

  const propsWith = (overrides = {}) => ({
    fetchInProgress: false,
    repository,
    repositoryDrift: false,
    username: "Author",
    email: "author@example.com",
    ...overrides,
  });

  it("automatically opens while a loaded identity is incomplete", () => {
    const nextState = GitTabController.deriveState(propsWith({ email: "" }), {
      editingIdentity: false,
      manuallyEditingIdentity: false,
    });

    assert.equal(nextState.editingIdentity, true);
  });

  it("closes an automatic prompt when a later read finds a complete identity", () => {
    const nextState = GitTabController.deriveState(propsWith(), {
      editingIdentity: true,
      manuallyEditingIdentity: false,
    });

    assert.equal(nextState.editingIdentity, false);
  });

  it("does not open automatically for provisional loading data", () => {
    const nextState = GitTabController.deriveState(
      propsWith({ email: "", fetchInProgress: true }),
      {
        editingIdentity: false,
        manuallyEditingIdentity: false,
      },
    );

    assert.equal(nextState.editingIdentity, false);
  });

  it("preserves an identity editor that was opened manually", () => {
    const nextState = GitTabController.deriveState(propsWith(), {
      editingIdentity: true,
      manuallyEditingIdentity: true,
    });

    assert.equal(nextState, null);
  });

  function identityController(t) {
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository: {
        setConfig: t.mock.fn(async () => {}),
        unsetConfig: t.mock.fn(async () => {}),
      },
      notificationManager: { addError: t.mock.fn() },
    };
    controller.closeIdentityEditor = t.mock.fn();
    return controller;
  }

  it("closes the form only after both identity values have been saved", async (t) => {
    const controller = identityController(t);
    let finishEmail;
    controller.props.repository.setConfig.mock.mockImplementation((key) =>
      key === "user.email" ? new Promise((resolve) => (finishEmail = resolve)) : Promise.resolve(),
    );

    const saving = controller.setIdentity({ global: true }, propsWith());
    await Promise.resolve();
    assert.equal(controller.closeIdentityEditor.mock.callCount(), 0);
    finishEmail();
    await saving;

    assert.deepEqual(globalThis.callArgs(controller.props.repository.setConfig), [
      ["user.name", "Author", { global: true }],
      ["user.email", "author@example.com", { global: true }],
    ]);
    assert.equal(controller.closeIdentityEditor.mock.callCount(), 1);
    assert.equal(controller.props.notificationManager.addError.mock.callCount(), 0);
  });

  for (const failedKey of ["user.name", "user.email"]) {
    it(`keeps the form open and reports a failed ${failedKey} write so it can be retried`, async (t) => {
      const controller = identityController(t);
      controller.props.repository.setConfig.mock.mockImplementation((key) =>
        key === failedKey ? Promise.reject(new Error("Permission denied")) : Promise.resolve(),
      );

      await assert.doesNotReject(controller.setIdentity({ global: true }, propsWith()));

      assert.equal(controller.closeIdentityEditor.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(controller.props.notificationManager.addError), [
        ["Unable to save Git identity", { detail: "Permission denied", persistent: true }],
      ]);

      controller.props.repository.setConfig.mock.mockImplementation(async () => {});
      await controller.setIdentity({ global: true }, propsWith());
      assert.equal(controller.closeIdentityEditor.mock.callCount(), 1);
    });
  }
});

describe("GitTabController conflict staging", () => {
  it("expands Stage All to the displayed files instead of using a repository-wide pathspec", () => {
    const props = {
      unstagedChanges: [{ filePath: "a.txt" }, { filePath: "folder/b.txt" }],
      stagedChanges: [{ filePath: "staged.txt" }],
    };

    assert.deepEqual(pathsForStageAll(props, "unstaged"), ["a.txt", "folder/b.txt"]);
    assert.deepEqual(pathsForStageAll(props, "staged"), ["staged.txt"]);
  });

  it("refuses to stage an unready merge conflict", async (t) => {
    const repository = {
      pathHasMergeMarkers: t.mock.fn(globalThis.mockResult.value(Promise.resolve(false))),
      stageFiles: t.mock.fn(),
    };
    const notificationManager = { addWarning: t.mock.fn() };
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository,
      notificationManager,
      resolutionProgress: {
        getStatus: () => ({ ready: false, remaining: 1, reason: "conflicts" }),
      },
      workingDirectoryPath: "C:\\repo",
      mergeConflicts: [{ filePath: "conflicted.txt" }],
      unstagedChanges: [],
      confirm: t.mock.fn(),
    };

    await controller.stageFiles(["conflicted.txt"]);

    assert.equal(repository.stageFiles.mock.callCount(), 0);
    assert.ok(notificationManager.addWarning.mock.callCount() > 0);
    assert.equal(controller.props.confirm.mock.callCount(), 0);
  });

  it("stages a saved marker-free conflict", async (t) => {
    const repository = {
      pathHasMergeMarkers: () => Promise.resolve(false),
      stageFiles: t.mock.fn(globalThis.mockResult.value(Promise.resolve())),
    };
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository,
      notificationManager: { addWarning: t.mock.fn() },
      resolutionProgress: {
        getStatus: () => ({ ready: true, remaining: 0, reason: "ready" }),
      },
      workingDirectoryPath: "C:\\repo",
      mergeConflicts: [{ filePath: "conflicted.txt" }],
      unstagedChanges: [],
      confirm: t.mock.fn(),
    };

    await controller.stageFiles(["conflicted.txt"]);

    globalThis.assertCalledWith(repository.stageFiles, ["conflicted.txt"]);
  });

  it("requires confirmation for marker-free non-text conflicts", async (t) => {
    const repository = {
      pathHasMergeMarkers: () => Promise.resolve(false),
      stageFiles: t.mock.fn(globalThis.mockResult.value(Promise.resolve())),
    };
    const markResolutionSelected = t.mock.fn();
    const controller = Object.create(GitTabController.prototype);
    controller.props = {
      repository,
      notificationManager: { addWarning: t.mock.fn() },
      resolutionProgress: {
        getStatus: () => ({ ready: false, remaining: 0, reason: "choice" }),
        markResolutionSelected,
      },
      workingDirectoryPath: "C:\\repo",
      mergeConflicts: [{ filePath: "binary.dat" }],
      unstagedChanges: [],
      confirm: t.mock.fn(globalThis.mockResult.value(Promise.resolve(0))),
    };

    await controller.stageFiles(["binary.dat"]);

    globalThis.assertCalledWith(markResolutionSelected, path.join("C:\\repo", "binary.dat"));
    globalThis.assertCalledWith(repository.stageFiles, ["binary.dat"]);
  });
});

describe("GitTabController staging re-entry", () => {
  function nextTurn() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  // attemptFileStageOperation is a bound instance field, so it exists only on a
  // constructed controller. The constructor needs a username, an email, a
  // config and a repository; a null repository leaves UserStore's observer
  // inert, which is all this needs.
  function buildController(t, { stageFiles, listUpdate }) {
    const controller = createViewModel(GitTabController, {
      username: "",
      email: "",
      repository: null,
      config: { observe: () => ({ dispose() {} }) },
    });
    controller.refStagingView = { map: () => ({ getOr: () => listUpdate }) };
    controller.stageFiles = stageFiles;
    controller.unstageFiles = () => Promise.resolve();
    controller.props = {
      busySignal: null,
      notificationManager: { addError: t.mock.fn() },
    };
    return controller;
  }

  it("swallows a second attempt while the first is still running", async (t) => {
    let finishStaging;
    const mockResult = new Promise((resolve) => (finishStaging = resolve));
    const stageFiles = t.mock.fn(() => mockResult);
    // Already resolved: this stands in for a list refresh the staging operation
    // did not cause, which is what used to re-arm the guard early.
    const controller = buildController(t, { stageFiles, listUpdate: Promise.resolve() });

    const first = controller.attemptFileStageOperation(["a.txt"], "unstaged");
    await nextTurn();

    controller.attemptFileStageOperation(["a.txt"], "unstaged");
    controller.attemptFileStageOperation(["a.txt"], "unstaged");
    await nextTurn();
    assert.equal(stageFiles.mock.callCount(), 1);

    finishStaging();
    await first.selectionUpdatePromise;

    controller.attemptFileStageOperation(["a.txt"], "unstaged");
    assert.equal(stageFiles.mock.callCount(), 2);
  });

  it("re-arms after a failed operation, which never updates the lists", async (t) => {
    const mockResult2 = Promise.reject(new Error("index.lock exists"));
    const stageFiles = t.mock.fn(() => mockResult2);
    const controller = buildController(t, { stageFiles, listUpdate: new Promise(() => {}) });

    const { stageOperationPromise } = controller.attemptFileStageOperation(["a.txt"], "unstaged");
    await stageOperationPromise;

    assert.ok(controller.props.notificationManager.addError.mock.callCount() > 0);
    assert.equal(controller.stagingOperationInProgress, false);
  });
});
