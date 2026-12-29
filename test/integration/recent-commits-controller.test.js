import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import path from "path";

import RecentCommitsController from "../../lib/controllers/recent-commits-controller.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { createViewModel } from "../helpers/etch.js";

describe("recent commit selection and preview opening", () => {
  let controller, repository, workspace, subscription, destroySubscription;

  const commits = ["first", "second", "third"].map((sha) => ({ getSha: () => sha }));
  const workdir = path.join(import.meta.dirname, "fixtures", "repository");

  beforeEach((t) => {
    subscription = { dispose: t.mock.fn() };
    destroySubscription = { dispose: t.mock.fn() };
    repository = { getWorkingDirectoryPath: () => workdir };
    workspace = {
      onDidChangeActivePaneItem: t.mock.fn(globalThis.mockResult.value(subscription)),
      onDidDestroyPaneItem: t.mock.fn(globalThis.mockResult.value(destroySubscription)),
      getActivePaneItem: t.mock.fn(() => null),
      open: t.mock.fn(globalThis.mockResult.resolve({})),
    };
    controller = createViewModel(RecentCommitsController, {
      repository,
      workspace,
      commits,
      hasMoreCommits: false,
    });
    t.mock.method(controller, "setFocus", () => true);
  });

  afterEach(() => controller.destroy());

  it("navigates and opens a deep selection without scanning the loaded history", async (t) => {
    const history = Array.from({ length: 5000 }, (_, i) => ({ getSha: () => String(i) }));
    const read = t.mock.method(history[2000], "getSha");
    await controller.update({ ...controller.props, commits: history });
    await controller.selectCommit("4200");
    read.mock.resetCalls();
    await controller.selectNextCommit();
    assert.equal(controller.state.selectedCommitSha, "4201");
    await controller.selectPreviousCommit();
    assert.equal(controller.getSelectedCommitIndex(), 4200);
    await controller.openCommit({ sha: "4200", preserveFocus: false });
    assert.equal(workspace.open.mock.callCount(), 1);
    assert.equal(read.mock.callCount(), 0);

    await controller.update({ ...controller.props, commits: history.slice(1) });
    assert.equal(controller.getSelectedCommitIndex(), 4199);
    await controller.update({ ...controller.props, commits: history.slice(0, 100) });
    assert.equal(controller.getSelectedCommitIndex(), -1);
  });

  it("selects the clicked commit before its pending preview finishes opening", async () => {
    const opening = Promise.withResolvers();
    const mockResult = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult);
    await controller.selectCommit("first");

    const pendingOpen = controller.openCommit({ sha: "second", preserveFocus: true });

    assert.equal(controller.state.selectedCommitSha, "second");
    assert.equal(controller.setFocus.mock.callCount(), 0);
    opening.resolve({});
    await pendingOpen;

    assert.deepEqual(globalThis.callArgs(workspace.open), [
      [PatchDocument.commit(workdir, "second").getURI(), { pending: true, activatePane: false }],
    ]);
    assert.deepEqual(globalThis.callArgs(controller.setFocus), [
      [RecentCommitsController.focus.RECENT_COMMIT],
    ]);
    assert.equal(controller.state.selectedCommitSha, "second");
  });

  it("keeps the diff's focus when opening the selected commit from the keyboard", async () => {
    await controller.openCommit({ sha: "second", preserveFocus: false });

    assert.equal(controller.state.selectedCommitSha, "second");
    assert.deepEqual(globalThis.callArgs(workspace.open), [
      [PatchDocument.commit(workdir, "second").getURI(), { pending: true, activatePane: true }],
    ]);
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not restore focus when the user selected another commit while opening", async () => {
    const opening = Promise.withResolvers();
    const mockResult2 = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult2);
    const pendingOpen = controller.openCommit({ sha: "first", preserveFocus: true });

    await controller.selectCommit("third");
    opening.resolve({});
    await pendingOpen;

    assert.equal(controller.state.selectedCommitSha, "third");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not steal focus from an unrelated control when a preview finishes opening", async () => {
    const opening = Promise.withResolvers();
    const mockResult3 = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult3);
    const button = document.createElement("button");
    globalThis.attachToDOM(button);
    const pendingOpen = controller.openCommit({ sha: "first", preserveFocus: true });

    try {
      button.focus();
      assert.equal(document.activeElement, button);
      opening.resolve({});
      await pendingOpen;

      assert.equal(controller.state.selectedCommitSha, "first");
      assert.equal(document.activeElement, button);
      assert.equal(controller.setFocus.mock.callCount(), 0);
    } finally {
      button.remove();
    }
  });

  it("ignores an earlier open completion after a newer preview has opened", async () => {
    const opening = Promise.withResolvers();
    workspace.open.mock.mockImplementation(
      globalThis.mockResult.sequence([opening.promise, Promise.resolve({})]),
    );
    const previousOpen = controller.openCommit({ sha: "first", preserveFocus: true });

    await controller.openCommit({ sha: "second", preserveFocus: true });
    controller.setFocus.mock.resetCalls();
    opening.resolve({});
    await previousOpen;

    assert.equal(controller.state.selectedCommitSha, "second");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("ignores an earlier completion even when both preview requests name the same commit", async () => {
    const opening = Promise.withResolvers();
    workspace.open.mock.mockImplementation(
      globalThis.mockResult.sequence([opening.promise, Promise.resolve({})]),
    );
    const previousOpen = controller.openCommit({ sha: "first", preserveFocus: true });

    await controller.openCommit({ sha: "first", preserveFocus: true });
    controller.setFocus.mock.resetCalls();
    opening.resolve({});
    await previousOpen;

    assert.equal(controller.state.selectedCommitSha, "first");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not restore focus to another repository when a previous open completes", async () => {
    const opening = Promise.withResolvers();
    const mockResult4 = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult4);
    const pendingOpen = controller.openCommit({ sha: "first", preserveFocus: true });
    const nextRepository = { getWorkingDirectoryPath: () => path.join(workdir, "other") };

    await controller.update({ ...controller.props, repository: nextRepository });
    opening.resolve({});
    await pendingOpen;

    assert.equal(controller.state.selectedCommitSha, "");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not restore focus after a refresh removes the opening commit", async () => {
    const opening = Promise.withResolvers();
    const mockResult5 = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult5);
    const pendingOpen = controller.openCommit({ sha: "second", preserveFocus: true });

    await controller.update({ ...controller.props, commits: [commits[0], commits[2]] });
    opening.resolve({});
    await pendingOpen;

    assert.equal(controller.state.selectedCommitSha, "");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not restore focus after the history controller is destroyed", async () => {
    const opening = Promise.withResolvers();
    const mockResult6 = opening.promise;
    workspace.open.mock.mockImplementation(() => mockResult6);
    const pendingOpen = controller.openCommit({ sha: "first", preserveFocus: true });

    await controller.destroy();
    opening.resolve({});
    await pendingOpen;

    assert.equal(controller.setFocus.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(subscription.dispose), [[]]);
    assert.deepEqual(globalThis.callArgs(destroySubscription.dispose), [[]]);
  });

  it("does not restore history focus when the workspace declines the preview", async () => {
    const mockResult7 = undefined;
    workspace.open.mock.mockImplementation(async () => mockResult7);

    await controller.openCommit({ sha: "second", preserveFocus: true });

    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not restore history focus when opening the preview fails", async () => {
    const error = new Error("Cannot open commit preview");
    const mockFailure = error;
    workspace.open.mock.mockImplementation(() => Promise.reject(mockFailure));

    await assert.rejects(
      controller.openCommit({ sha: "second", preserveFocus: true }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );

    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("does not open an empty or unavailable commit selection", async () => {
    for (const sha of ["", null, undefined, "missing"]) {
      await controller.openCommit({ sha, preserveFocus: false });
    }

    assert.equal(workspace.open.mock.callCount(), 0);
    assert.equal(controller.state.selectedCommitSha, "");
    assert.equal(controller.setFocus.mock.callCount(), 0);
  });

  it("clears the old selection when the repository changes", async () => {
    await controller.selectCommit("second");
    const nextRepository = { getWorkingDirectoryPath: () => path.join(workdir, "other") };

    await controller.update({ ...controller.props, repository: nextRepository });

    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("clears a selection removed from the refreshed commit history", async () => {
    await controller.selectCommit("second");

    await controller.update({ ...controller.props, commits: [commits[0], commits[2]] });

    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("retains the selection when a refresh replaces commit objects with the same hashes", async () => {
    await controller.selectCommit("second");

    await controller.update({
      ...controller.props,
      commits: commits.map((commit) => ({ getSha: () => commit.getSha() })),
    });

    assert.equal(controller.state.selectedCommitSha, "second");
  });

  it("selects a matching commit when its diff pane is activated manually", async () => {
    const mockResult8 = {
      getURI: () => PatchDocument.commit(workdir, "second").getURI(),
    };
    workspace.getActivePaneItem.mock.mockImplementation(() => mockResult8);

    await controller.updateSelectedCommit();

    assert.equal(controller.state.selectedCommitSha, "second");
  });

  it("clears the visible selection when an active commit is outside the loaded history", async () => {
    await controller.selectCommit("second");
    const mockResult9 = {
      getURI: () => PatchDocument.commit(workdir, "older").getURI(),
    };
    workspace.getActivePaneItem.mock.mockImplementation(() => mockResult9);

    await controller.updateSelectedCommit();

    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("clears a closed selected commit even when the dock remains active", async () => {
    await controller.selectCommit("second");
    const mockResult10 = { getURI: () => "lumine-git://dock-item/git" };
    workspace.getActivePaneItem.mock.mockImplementation(() => mockResult10);
    const destroyedItem = workspace.onDidDestroyPaneItem.mock.calls.at(-1).arguments[0];

    await destroyedItem({
      item: { getURI: () => PatchDocument.commit(workdir, "second").getURI() },
      index: 0,
      pane: {},
    });

    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("keeps selection when an unrelated pane item closes", async () => {
    await controller.selectCommit("second");
    for (const item of [
      {},
      { getURI: () => "file:///unrelated.txt" },
      { getURI: () => PatchDocument.file(workdir, "file.txt", "unstaged").getURI() },
      { getURI: () => PatchDocument.commit(workdir, "first").getURI() },
      { getURI: () => PatchDocument.commit(path.join(workdir, "other"), "second").getURI() },
    ]) {
      await controller.clearDestroyedCommit({ item, index: 0, pane: {} });
      assert.equal(controller.state.selectedCommitSha, "second");
    }
  });

  it("keeps the history selection when focus returns to the dock or another repository", async () => {
    await controller.selectCommit("second");
    for (const item of [
      null,
      { getURI: () => "lumine-git://dock-item/git" },
      { getURI: () => PatchDocument.commit(path.join(workdir, "other"), "third").getURI() },
    ]) {
      const mockResult11 = item;
      workspace.getActivePaneItem.mock.mockImplementation(() => mockResult11);
      await controller.updateSelectedCommit();
      assert.equal(controller.state.selectedCommitSha, "second");
    }
  });

  it("selects the first appended commit when moving down past the loaded history", async (t) => {
    const loading = Promise.withResolvers();
    const mockResult12 = loading.promise;
    const loadMoreCommits = t.mock.fn(() => mockResult12);
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");

    const move = controller.selectNextCommit();

    assert.deepEqual(globalThis.callArgs(loadMoreCommits), [[]]);
    assert.equal(controller.state.selectedCommitSha, "third");
    await controller.update({
      ...controller.props,
      commits: [...commits, { getSha: () => "fourth" }, { getSha: () => "fifth" }],
    });
    loading.resolve();
    await move;

    assert.equal(controller.state.selectedCommitSha, "fourth");
  });

  it("does not replace a newer selection when keyboard paging finishes", async (t) => {
    const loading = Promise.withResolvers();
    const mockResult13 = loading.promise;
    const loadMoreCommits = t.mock.fn(() => mockResult13);
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");
    const move = controller.selectNextCommit();

    await controller.selectCommit("first");
    await controller.update({
      ...controller.props,
      commits: [...commits, { getSha: () => "fourth" }],
    });
    loading.resolve();
    await move;

    assert.equal(controller.state.selectedCommitSha, "first");
  });

  it("moves past the selected commit when new history is prepended during paging", async (t) => {
    const loading = Promise.withResolvers();
    const mockResult14 = loading.promise;
    const loadMoreCommits = t.mock.fn(() => mockResult14);
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");
    const move = controller.selectNextCommit();

    await controller.update({
      ...controller.props,
      commits: [{ getSha: () => "new-head" }, ...commits, { getSha: () => "fourth" }],
    });
    loading.resolve();
    await move;

    assert.equal(controller.state.selectedCommitSha, "fourth");
  });

  it("loads only one page while repeated down commands wait at the last row", async (t) => {
    const loading = Promise.withResolvers();
    const mockResult15 = loading.promise;
    const loadMoreCommits = t.mock.fn(() => mockResult15);
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");

    const firstMove = controller.selectNextCommit();
    await controller.selectNextCommit();
    await controller.selectNextCommit();

    assert.deepEqual(globalThis.callArgs(loadMoreCommits), [[]]);
    await controller.update({
      ...controller.props,
      commits: [...commits, { getSha: () => "fourth" }],
    });
    loading.resolve();
    await firstMove;

    assert.equal(controller.state.selectedCommitSha, "fourth");
  });

  it("keeps the replacement repository's selection when a previous page finishes", async (t) => {
    const loading = Promise.withResolvers();
    const mockResult16 = loading.promise;
    const loadMoreCommits = t.mock.fn(() => mockResult16);
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");
    const previousMove = controller.selectNextCommit();

    await controller.update({
      ...controller.props,
      repository: { getWorkingDirectoryPath: () => path.join(workdir, "other") },
      commits: [...commits, { getSha: () => "fourth" }],
    });
    await controller.selectCommit("second");
    loading.resolve();
    await previousMove;

    assert.equal(controller.state.selectedCommitSha, "second");
  });

  it("allows the new repository to page while an old repository request remains pending", async (t) => {
    const previousLoading = Promise.withResolvers();
    const nextLoading = Promise.withResolvers();
    const loadMoreCommits = t.mock.fn(
      globalThis.mockResult.sequence([previousLoading.promise, nextLoading.promise]),
    );
    await controller.update({ ...controller.props, hasMoreCommits: true, loadMoreCommits });
    await controller.selectCommit("third");
    const previousMove = controller.selectNextCommit();

    await controller.update({
      ...controller.props,
      repository: { getWorkingDirectoryPath: () => path.join(workdir, "other") },
    });
    await controller.selectCommit("third");
    const nextMove = controller.selectNextCommit();

    assert.equal(loadMoreCommits.mock.callCount(), 2);
    previousLoading.resolve();
    await previousMove;
    await controller.selectNextCommit();
    assert.equal(loadMoreCommits.mock.callCount(), 2);
    await controller.update({
      ...controller.props,
      commits: [...commits, { getSha: () => "fourth" }],
    });
    nextLoading.resolve();
    await nextMove;

    assert.equal(controller.state.selectedCommitSha, "fourth");
  });

  it("moves to the first and last loaded commits without opening a preview", async () => {
    await controller.selectCommit("second");

    await controller.selectFirstCommit();
    assert.equal(controller.state.selectedCommitSha, "first");
    await controller.selectLastCommit();
    assert.equal(controller.state.selectedCommitSha, "third");
    assert.equal(workspace.open.mock.callCount(), 0);
  });

  it("keeps the last commit selected when no more history exists", async (t) => {
    const loadMoreCommits = t.mock.fn();
    await controller.update({ ...controller.props, loadMoreCommits });
    await controller.selectCommit("third");

    await controller.selectNextCommit();

    assert.equal(controller.state.selectedCommitSha, "third");
    assert.equal(loadMoreCommits.mock.callCount(), 0);
  });
});

describe("recent commit selection when real pane items close", () => {
  let controller, centerPane, initialItems, initialPanes;
  const workdir = path.join(import.meta.dirname, "fixtures", "repository");
  const commits = ["first", "second"].map((sha) => ({ getSha: () => sha }));

  beforeEach(() => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    initialItems = new Set(lumine.workspace.getPaneItems());
    initialPanes = new Set(lumine.workspace.getPanes());
    centerPane = lumine.workspace.getCenter().getActivePane();
    controller = createViewModel(RecentCommitsController, {
      repository: { getWorkingDirectoryPath: () => workdir },
      workspace: lumine.workspace,
      commits,
      hasMoreCommits: false,
    });
  });

  afterEach(async () => {
    await controller.destroy();
    for (const item of lumine.workspace.getPaneItems()) {
      if (!initialItems.has(item)) await lumine.workspace.paneForItem(item)?.destroyItem(item);
    }
    for (const pane of lumine.workspace.getPanes()) {
      if (!initialPanes.has(pane)) pane.destroy();
    }
  });

  function commitItem(sha) {
    return {
      element: document.createElement("div"),
      getURI: () => PatchDocument.commit(workdir, sha).getURI(),
      getTitle: () => `Commit ${sha}`,
      getAllowedLocations: () => ["center"],
    };
  }

  it("clears a closed center preview while its Git dock remains active", async () => {
    const dock = lumine.workspace.getRightDock();
    const dockPane = dock.getActivePane();
    const dockItem = {
      element: document.createElement("div"),
      getURI: () => "lumine-git://dock-item/git",
      getTitle: () => "Git",
      getAllowedLocations: () => ["right"],
    };
    dockPane.activateItem(dockItem);
    dock.show();
    dockPane.activate();
    const item = commitItem("second");
    centerPane.activateItem(item);
    await controller.selectCommit("second");
    assert.equal(lumine.workspace.getActivePaneItem(), dockItem);

    await centerPane.destroyItem(item);

    assert.equal(lumine.workspace.getActivePaneItem(), dockItem);
    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("clears the selection when closing the last active center commit", async () => {
    const item = commitItem("second");
    centerPane.activateItem(item);
    centerPane.activate();
    assert.equal(controller.state.selectedCommitSha, "second");

    await centerPane.destroyItem(item);

    assert.equal(lumine.workspace.getCenter().getActivePaneItem(), undefined);
    assert.equal(controller.state.selectedCommitSha, "");
  });

  it("selects the surviving commit after closing replaces the active center item", async () => {
    const survivingItem = commitItem("first");
    const closingItem = commitItem("second");
    centerPane.activateItem(survivingItem);
    centerPane.activateItem(closingItem);
    centerPane.activate();
    assert.equal(controller.state.selectedCommitSha, "second");

    await centerPane.destroyItem(closingItem);

    assert.equal(lumine.workspace.getActivePaneItem(), survivingItem);
    assert.equal(controller.state.selectedCommitSha, "first");
  });
});
