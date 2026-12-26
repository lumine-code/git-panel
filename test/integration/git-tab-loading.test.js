import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import { Disposable } from "lumine";

import GitTabView from "../../lib/views/git-tab-view.js";
import GitTabContainer from "../../lib/containers/git-tab-container.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { nullAuthor } from "../../lib/models/author.js";
import { nullBranch } from "../../lib/models/branch.js";
import { nullCommit } from "../../lib/models/commit.js";
import { nullOperationStates } from "../../lib/models/operation-states.js";
import ResolutionProgress from "../../lib/models/conflicts/resolution-progress.js";
import { createViewModel, flushViews } from "../helpers/etch.js";

describe("Git tab initial repository loading", () => {
  let view;
  const workdir = path.join(path.parse(process.cwd()).root, "git-tab-loading-spec");

  function repository({ loading = false, absent = false } = {}) {
    return {
      isTooLarge: () => false,
      hasDirectory: () => !absent,
      getWorkingDirectoryPath: () => (absent ? null : workdir),
      getGitDirectoryPath: () => path.join(workdir, ".git"),
      showGitTabLoading: () => loading,
      showGitTabInit: () => absent,
      showGitTabInitInProgress: () => false,
      isAbsent: () => absent,
      isPresent: () => !absent,
      isDestroyed: () => false,
      getCommitter: async () => nullAuthor,
      onDidUpdate: () => new Disposable(),
      getCommitMessage: () => "",
      setCommitMessage: () => {},
      getOperationStates: () => nullOperationStates,
    };
  }

  function containerProps(getUnstagedChanges) {
    return {
      repository: {
        ...repository(),
        getConfig: async () => "Configured identity",
        getAuthors: async () => [],
        getRecentCommits: async () => [],
        getLastCommit: async () => nullCommit,
        getCurrentBranch: async () => nullBranch,
        isMerging: async () => false,
        isRebasing: async () => false,
        hasDiscardHistory: () => false,
        getUnstagedChanges,
        getStagedChanges: async () => [],
        getMergeConflicts: async () => [],
      },
      repositoryDataCache: new WeakMap(),
      commands: lumine.commands,
      workspace: lumine.workspace,
      config: lumine.config,
      grammars: lumine.grammars,
      tooltips: lumine.tooltips,
      notificationManager: lumine.notifications,
      project: lumine.project,
      resolutionProgress: new ResolutionProgress(),
    };
  }

  async function mount(t, props = {}) {
    view = new GitTabView({
      repository: repository(),
      isLoading: false,
      isSwitchingRepository: false,
      refRoot: new RefHolder(),
      refStagingView: new RefHolder(),
      commands: lumine.commands,
      workspace: lumine.workspace,
      config: lumine.config,
      grammars: lumine.grammars,
      tooltips: lumine.tooltips,
      notificationManager: lumine.notifications,
      workingDirectoryPath: workdir,
      unstagedChanges: [],
      stagedChanges: [],
      mergeConflicts: [],
      recentCommits: [],
      lastCommit: nullCommit,
      currentBranch: nullBranch,
      selectedCoAuthors: [],
      repositorySetup: {
        openInitializeDialog: t.mock.fn(),
        openCloneDialog: t.mock.fn(),
      },
      ...props,
    });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
  }

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  function expectLoading() {
    const status = view.element.querySelector(".git-panel-Git-loading");
    assert.notEqual(status, null);
    const loader = status.querySelector(".dock-loading");
    assert.equal(loader.getAttribute("role"), "status");
    assert.equal(loader.textContent, "Loading repository…");
    assert.notEqual(loader.querySelector(".dock-loading-icon"), null);
    assert.equal(view.element.getAttribute("aria-busy"), "true");
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(view.element.querySelector(".git-panel-CommitView"), null);
    assert.equal(view.element.querySelector(".no-repository"), null);
    assert.equal(view.element.classList.contains("is-no-repository"), false);
  }

  it("keeps ownership visible when the directory cannot be trusted exactly", async (t) => {
    await mount(t, {
      repository: {
        ...repository(),
        getTrustCandidate: () => ({ displayPath: workdir, trustToken: null }),
      },
    });
    const warning = view.element.querySelector(".untrusted-repository");
    assert.ok(warning.textContent.includes(workdir));
    assert.equal(warning.querySelector("button"), null);
    assert.equal(view.element.querySelector(".no-repository"), null);
  });

  it("keeps one loading body through discovery until the first repository snapshot is ready", async (t) => {
    await mount(t, { repository: repository({ loading: true }) });
    expectLoading();
    const status = view.element.querySelector(".git-panel-Git-loading");

    // Discovery can briefly expose an absent guess before it selects the real
    // repository. Neither that guess nor its unfinished snapshot is content.
    await flushViews(() =>
      view.update({ ...view.props, repository: repository({ absent: true }), isLoading: true }),
    );
    expectLoading();
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), status);

    await flushViews(() => view.update({ ...view.props, repository: repository() }));
    expectLoading();
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), status);

    let finishSnapshot;
    const snapshot = new Promise((resolve) => (finishSnapshot = resolve));
    const ready = snapshot.then((unstagedChanges) =>
      view.update({ ...view.props, isLoading: false, unstagedChanges }),
    );
    finishSnapshot([{ filePath: "ready.txt", status: "modified" }]);
    await flushViews(() => ready);

    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(view.element.querySelector(".no-repository"), null);
    assert.equal(view.element.getAttribute("aria-busy"), "false");
    assert.notEqual(view.element.querySelector(".git-panel-StagingView"), null);
    assert.notEqual(view.element.querySelector(".git-panel-CommitView"), null);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "ready.txt",
    );
  });

  it("only shows the loading status before the first completed Git tab in this package session", async (t) => {
    const gitTabStartup = { ready: false };
    await mount(t, { gitTabStartup, isLoading: true });
    expectLoading();
    await flushViews(() => view.update({ ...view.props, isLoading: false }));
    assert.notEqual(view.element.querySelector(".git-panel-StagingView"), null);
    await view.destroy();
    await mount(t, { gitTabStartup, isLoading: true });
    assert.equal(view.element.getAttribute("aria-busy"), "true");
    assert.equal(view.element.querySelector(".dock-loading"), null);
    await flushViews(() => view.update({ ...view.props, isLoading: false }));
    assert.notEqual(view.element.querySelector(".git-panel-StagingView"), null);
  });

  it("offers Create and Clone only after discovery confirms there is no repository", async (t) => {
    await mount(t, { repository: repository({ absent: true }), isLoading: true });
    expectLoading();

    await flushViews(() => view.update({ ...view.props, isLoading: false }));

    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(view.element.getAttribute("aria-busy"), "false");
    const actions = Array.from(view.element.querySelectorAll(".no-repository button"));
    assert.deepEqual(
      actions.map((button) => button.textContent.trim()),
      ["Create repository", "Clone repository"],
    );
    const events = [];
    actions.forEach((button) => button.addEventListener("click", (event) => events.push(event)));
    actions[0].click();
    actions[1].click();
    assert.deepEqual(
      view.props.repositorySetup.openInitializeDialog.mock.calls.map((call) => call.arguments),
      [
        [
          {
            event: events[0],
            directoryPath: null,
          },
        ],
      ],
    );
    assert.deepEqual(
      view.props.repositorySetup.openCloneDialog.mock.calls.map((call) => call.arguments),
      [
        [
          {
            event: events[1],
          },
        ],
      ],
    );
  });

  it("disables setup while its provider is absent and restores actions when it returns", async (t) => {
    await mount(t, { repository: repository({ absent: true }) });
    const provider = view.props.repositorySetup;
    await flushViews(() => view.update({ ...view.props, repositorySetup: null }));
    const actions = Array.from(view.element.querySelectorAll(".no-repository button"));
    assert.equal(
      actions.every((button) => button.disabled),
      true,
    );
    assert.deepEqual(view.noRepoControls(), []);
    actions[0].click();
    actions[1].click();
    assert.equal(provider.openInitializeDialog.mock.callCount(), 0);
    assert.equal(provider.openCloneDialog.mock.callCount(), 0);

    const replacement = {
      openInitializeDialog: t.mock.fn(),
      openCloneDialog: t.mock.fn(),
    };
    await flushViews(() => view.update({ ...view.props, repositorySetup: replacement }));
    assert.equal(
      actions.every((button) => !button.disabled),
      true,
    );
    actions[0].click();
    actions[1].click();
    assert.equal(replacement.openInitializeDialog.mock.callCount(), 1);
    assert.equal(replacement.openCloneDialog.mock.callCount(), 1);
    assert.equal(provider.openInitializeDialog.mock.callCount(), 0);
    assert.equal(provider.openCloneDialog.mock.callCount(), 0);
  });

  it("checks focus once in the owning document and retires the check with the tab", async (t) => {
    const owner = {
      requestAnimationFrame: t.mock.fn(() => 0),
      cancelAnimationFrame: t.mock.fn(),
    };
    const button = {};
    const root = {
      ownerDocument: { defaultView: owner, activeElement: button },
      contains: (element) => element === button,
    };
    view = createViewModel(GitTabView, { refRoot: RefHolder.on(root) });
    view.clearNoRepoSelectionOnFocusLost();
    assert.equal(owner.requestAnimationFrame.mock.callCount(), 0);
    view.state.selectedNoRepoAction = 1;
    view.clearNoRepoSelectionOnFocusLost();
    view.clearNoRepoSelectionOnFocusLost();
    assert.equal(owner.requestAnimationFrame.mock.callCount(), 1);
    owner.requestAnimationFrame.mock.calls.at(0).arguments[0]();
    assert.equal(view.state.selectedNoRepoAction, 1);

    root.ownerDocument.activeElement = null;
    view.clearNoRepoSelectionOnFocusLost();
    await view.destroy();
    assert.deepEqual(
      owner.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
      [[0]],
    );
    owner.requestAnimationFrame.mock.calls.at(-1).arguments[0]();
    assert.equal(view.state.selectedNoRepoAction, 1);
  });

  it("initializes the panel's directory rather than deriving a different active project", async (t) => {
    await mount(t, {
      repository: {
        ...repository({ absent: true }),
        isAbsent: () => false,
        getWorkingDirectoryPath: () => workdir,
      },
    });
    const event = { preventDefault: t.mock.fn() };
    await view.initializeRepo(event);
    assert.deepEqual(
      view.props.repositorySetup.openInitializeDialog.mock.calls.map((call) => call.arguments),
      [
        [
          {
            event,
            directoryPath: workdir,
          },
        ],
      ],
    );
  });

  it("reopens with the accepted content while refreshing changes made with the panel closed", async (t) => {
    let finishChanges;
    const getUnstagedChanges = t.mock.fn(() => new Promise((resolve) => (finishChanges = resolve)));
    const props = containerProps(getUnstagedChanges);
    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    assert.notEqual(view.element.querySelector(".git-panel-Git-loading"), null);

    await flushViews(() => finishChanges([{ filePath: "ready.txt", status: "modified" }]));
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    await view.destroy();

    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    assert.equal(getUnstagedChanges.mock.callCount(), 2);
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "ready.txt",
    );
    await flushViews(() => finishChanges([{ filePath: "updated.txt", status: "modified" }]));
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "updated.txt",
    );
  });

  it("removes cached actions when a reopened repository is no longer available", async (t) => {
    const mockResult = [{ filePath: "ready.txt", status: "modified" }];
    const getUnstagedChanges = t.mock.fn(async () => mockResult);
    const props = containerProps(getUnstagedChanges);
    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "ready.txt",
    );
    await view.destroy();

    let rejectRead;
    getUnstagedChanges.mock.mockImplementation(
      () => new Promise((resolve, reject) => (rejectRead = reject)),
    );
    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);

    await flushViews(() =>
      rejectRead(
        Object.assign(new Error("Working directory disappeared"), {
          code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        }),
      ),
    );
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(view.element.querySelector(".git-panel-Git").getAttribute("aria-busy"), "true");
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(view.element.querySelector(".git-panel-FilePatchListView-path"), null);
    assert.equal(props.repositoryDataCache.has(props.repository), false);
    await view.destroy();

    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    assert.notEqual(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(view.element.querySelector(".git-panel-FilePatchListView-path"), null);
  });

  globalThis.itWithDocumentFocus(
    "holds requested staging focus on the loader and restores it when changes are ready",
    async (t) => {
      await mount(t, { isLoading: true });

      assert.equal(view.setFocus(GitTabView.focus.UNSTAGED), true);
      assert.equal(document.activeElement, view.element);
      expectLoading();

      await flushViews(() =>
        view.update({
          ...view.props,
          isLoading: false,
          unstagedChanges: [{ filePath: "ready.txt", status: "modified" }],
        }),
      );

      const staging = view.element.querySelector(".git-panel-StagingView");
      assert.equal(staging.contains(document.activeElement), true);
      assert.equal(view.getFocus(document.activeElement), GitTabView.focus.UNSTAGED);
    },
  );

  globalThis.itWithDocumentFocus(
    "keeps focus outside the panel if the user leaves the loader before changes are ready",
    async (t) => {
      await mount(t, { isLoading: true });
      assert.equal(view.setFocus(GitTabView.focus.STAGING), true);
      assert.equal(document.activeElement, view.element);
      const outside = document.createElement("button");
      outside.textContent = "Outside the Git panel";
      globalThis.attachToDOM(outside);
      outside.focus();
      assert.equal(document.activeElement, outside);

      await flushViews(() =>
        view.update({
          ...view.props,
          isLoading: false,
          unstagedChanges: [{ filePath: "ready.txt", status: "modified" }],
        }),
      );

      assert.notEqual(view.element.querySelector(".git-panel-StagingView"), null);
      assert.equal(document.activeElement, outside);
      assert.equal(view.hasFocus(), false);
    },
  );

  it("preserves the accepted repository content while a replacement is being prepared", async (t) => {
    await mount(t, { unstagedChanges: [{ filePath: "current.txt", status: "modified" }] });
    const staging = view.element.querySelector(".git-panel-StagingView");
    const commit = view.element.querySelector(".git-panel-CommitView");

    await flushViews(() => view.update({ ...view.props, isSwitchingRepository: true }));

    assert.equal(view.element.getAttribute("aria-busy"), "true");
    assert.equal(view.element.querySelector(".git-panel-Git-loading"), null);
    assert.equal(view.element.querySelector(".no-repository"), null);
    assert.equal(view.element.querySelector(".git-panel-StagingView"), staging);
    assert.equal(view.element.querySelector(".git-panel-CommitView"), commit);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "current.txt",
    );

    await flushViews(() => view.update({ ...view.props, isSwitchingRepository: false }));
    assert.equal(view.element.getAttribute("aria-busy"), "false");
    assert.equal(view.element.querySelector(".git-panel-StagingView"), staging);
  });
});
