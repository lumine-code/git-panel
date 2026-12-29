import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createViewModel } from "../helpers/etch.js";
import path from "path";

import GitRootController from "../../lib/controllers/git-root-controller.js";
import PatchDocument from "../../lib/models/patch-document.js";

describe("GitRootController unsaved changes", () => {
  it("checks only requested paths and protects edits in any view of the same file", (t) => {
    const directory = path.resolve("worktree");
    const dirty = { getFileState: () => "modified" };
    const clean = { getFileState: () => "unmodified" };
    const lookup = t.mock.fn(globalThis.mockResult.sequence([[dirty, clean], []]));
    const controller = Object.create(GitRootController.prototype);
    controller.props = { workspace: { getTextEditorsForPath: lookup } };
    assert.deepEqual(controller.getUnsavedFiles(["dirty.txt", "closed.txt"], directory), [
      "dirty.txt",
    ]);
    assert.deepEqual(globalThis.callArgs(lookup), [
      [path.join(directory, "dirty.txt"), { exact: true }],
      [path.join(directory, "closed.txt"), { exact: true }],
    ]);
  });
});

describe("GitRootController conflict recounting", () => {
  function buildRecountController(t) {
    const controller = Object.create(GitRootController.prototype);
    controller.props = {
      resolutionProgress: {
        reportDiskMarkerCount: t.mock.fn(),
      },
      notificationManager: { addError: t.mock.fn() },
    };
    return controller;
  }

  it("settles with the persisted marker count", async (t) => {
    const controller = buildRecountController(t);
    const filePath = path.join(import.meta.dirname, "git-root-controller.test.js");

    const count = await controller.refreshResolutionProgress(filePath);

    assert.equal(count, 0);
    globalThis.assertCalledWith(
      controller.props.resolutionProgress.reportDiskMarkerCount,
      filePath,
      0,
    );
  });

  it("does not publish a retired conflict read or report cancellation as an error", async (t) => {
    const controller = buildRecountController(t);
    const filePath = path.join(import.meta.dirname, "git-root-controller.test.js");
    const scan = new AbortController();
    const pending = controller.refreshResolutionProgress(filePath, scan.signal);
    scan.abort();
    assert.equal(await pending, null);
    assert.equal(controller.resolutionProgressRefreshes.size, 0);
    assert.equal(controller.props.resolutionProgress.reportDiskMarkerCount.mock.callCount(), 0);
    assert.equal(controller.props.notificationManager.addError.mock.callCount(), 0);
  });

  it("settles safely when a formerly conflicted file has disappeared", async (t) => {
    const controller = buildRecountController(t);
    const filePath = path.join(import.meta.dirname, "missing-conflict-file.txt");

    const count = await controller.refreshResolutionProgress(filePath);

    assert.equal(count, 0);
    globalThis.assertCalledWith(
      controller.props.resolutionProgress.reportDiskMarkerCount,
      filePath,
      0,
    );
    assert.equal(controller.props.notificationManager.addError.mock.callCount(), 0);
  });
});

describe("GitRootController patch source navigation", () => {
  const directory = path.join(import.meta.dirname, "source-repository");
  const documents = [
    PatchDocument.file(directory, "nested.txt", "staged"),
    PatchDocument.staged(directory),
    PatchDocument.commit(directory, "abc"),
  ];
  for (const document of documents) {
    it(`selects the ${document.kind} document's repository before revealing its panel location`, async (t) => {
      let finish;
      let selectedDirectory = "another-repository";
      const gate = new Promise((resolve) => {
        finish = resolve;
      });
      const events = [];
      const tab = {
        focusAndSelectStagingItem: t.mock.fn(() => events.push("file")),
        focusAndSelectCommitPreviewButton: t.mock.fn(() => events.push("staged-all")),
        focusAndSelectRecentCommit: t.mock.fn(() => events.push("commit")),
      };
      const tracker = {
        ensureVisible: t.mock.fn(async () => {
          assert.equal(selectedDirectory, directory);
          events.push("visible");
        }),
        getComponent: t.mock.fn(() => {
          assert.equal(events[events.length - 1], "visible");
          return tab;
        }),
      };
      const selectRepository = t.mock.fn(async (chosen) => {
        events.push("selecting");
        await gate;
        selectedDirectory = chosen;
        events.push("selected");
      });
      const controller = createViewModel(GitRootController, {
        repository: {
          isDestroyed: () => true,
          getWorkingDirectoryPath: () => "another-repository",
        },
        selectRepository,
        gitTabTracker: tracker,
      });
      try {
        const navigation = controller.surfaceDocument(document);
        assert.deepEqual(globalThis.callArgs(selectRepository), [[directory]]);
        assert.equal(tracker.ensureVisible.mock.callCount(), 0);
        assert.equal(tracker.getComponent.mock.callCount(), 0);
        finish();
        await navigation;
        assert.deepEqual(events, ["selecting", "selected", "visible", document.kind]);
        if (document.kind === "file")
          assert.deepEqual(globalThis.callArgs(tab.focusAndSelectStagingItem), [
            ["nested.txt", "staged"],
          ]);
        else if (document.kind === "staged-all")
          assert.deepEqual(globalThis.callArgs(tab.focusAndSelectCommitPreviewButton), [[]]);
        else assert.deepEqual(globalThis.callArgs(tab.focusAndSelectRecentCommit), [[]]);
      } finally {
        finish();
        await controller.destroy();
      }
    });
  }
});
