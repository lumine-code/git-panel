import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import { Disposable, Emitter } from "lumine";

import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import Repository from "../../lib/models/repository.js";
import Present from "../../lib/models/repository-states/present.js";
import GitTabView from "../../lib/views/git-tab-view.js";
import GitTabContainer from "../../lib/containers/git-tab-container.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { nullAuthor } from "../../lib/models/author.js";
import Branch, { nullBranch } from "../../lib/models/branch.js";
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

  function nextRepository(t, name, read) {
    const updates = new Emitter();
    t.after(() => updates.dispose());
    const model = containerProps(read).repository;
    model.getWorkingDirectoryPath = () => path.join(workdir, name);
    model.onDidUpdate = (callback) => updates.on("update", callback);
    return { model, refresh: () => updates.emit("update") };
  }

  async function mountReady() {
    const props = containerProps(async () => [{ filePath: "current.txt", status: "modified" }]);
    view = new GitTabContainer(props);
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "current.txt",
    );
    return props;
  }

  it("keeps unchanged controls and command registrations across status updates", async (t) => {
    const files = [{ filePath: "current.txt", status: "modified" }];
    const source = nextRepository(t, "same", async () => files);
    const { model } = source;
    const empty = [];
    model.getStagedChanges = model.getMergeConflicts = async () => empty;
    let branch = "first";
    model.getCurrentBranch = async () => new Branch(branch);
    const authors = t.mock.method(model, "getAuthors");
    const controllerRef = new RefHolder();
    view = new GitTabContainer({ ...containerProps(), repository: model, controllerRef });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    const tab = controllerRef.get().refView.get();
    const history = tab.refRecentCommitsController.get();
    const commit = tab.refCommitController.get().refCommitView.get();
    const readAuthor = t.mock.method(model, "getCommitter");
    const subscribe = t.mock.method(model, "onDidUpdate");
    const header = t.mock.method(tab.refHeaderController.get(), "getWorkDirs");
    const renderHistory = t.mock.method(history, "render");
    const renderCommit = t.mock.method(commit, "render");
    const add = t.mock.method(lumine.commands, "add");
    await flushViews(source.refresh);
    assert.equal(readAuthor.mock.callCount(), 1);
    assert.equal(authors.mock.callCount(), 0);
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(header.mock.callCount(), 0);
    assert.equal(renderHistory.mock.callCount(), 0);
    assert.equal(renderCommit.mock.callCount(), 0);
    assert.equal(
      add.mock.calls.filter(
        ({ arguments: [, name] }) => typeof name === "string" && name.startsWith("git-panel:"),
      ).length,
      0,
    );

    branch = "second";
    await flushViews(source.refresh);
    assert.equal(
      view.element.querySelector(".git-panel-CommitView-commit").textContent,
      "Commit to second",
    );
    const toggle = view.element.querySelector(".git-panel-CommitView-coAuthorToggle");
    await flushViews(() => toggle.click());
    assert.deepEqual(globalThis.callArgs(authors), [[{ max: 5000 }]]);
    await flushViews(() => toggle.click());
    await flushViews(source.refresh);
    assert.equal(authors.mock.callCount(), 1);
  });

  it("retains a disabled staging list across discovery and publishes the next complete status in place", async (t) => {
    const props = await mountReady();
    const staging = view.element.querySelector(".git-panel-StagingView");
    const next = nextRepository(t, "next", async () => [
      { filePath: "next.txt", status: "modified" },
    ]);
    let loading = true;
    next.model.showGitTabLoading = () => loading;
    const workspace = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(workspace, "git-panel:stage-all-changes"), true);
    await flushViews(() => view.update({ ...props, repository: next.model }));
    const root = view.element.querySelector(".git-panel-Git");
    assert.equal(root.getAttribute("aria-busy"), "true");
    assert.equal(root.inert, true);
    assert.equal(lumine.commands.canDispatch(workspace, "git-panel:stage-all-changes"), false);
    assert.equal(view.element.querySelector(".git-panel-StagingView"), staging);
    assert.equal(
      staging.querySelector(".git-panel-FilePatchListView-path").textContent,
      "current.txt",
    );
    const progress = root.querySelector(":scope > .dock-refresh-progress");
    assert.equal(progress.getAttribute("aria-hidden"), "true");
    assert.equal(root.querySelector(".dock-loading"), null);
    loading = false;
    await flushViews(() => next.refresh());
    assert.equal(root.inert, false);
    assert.equal(root.getAttribute("aria-busy"), "false");
    assert.equal(root.querySelector(".dock-refresh-progress"), progress);
    assert.equal(root.querySelector(".git-panel-StagingView"), staging);
    assert.equal(
      staging.querySelector(".git-panel-FilePatchListView-path").textContent,
      "next.txt",
    );
    assert.equal(lumine.commands.canDispatch(workspace, "git-panel:stage-all-changes"), true);
  });

  it("keeps a quick switch mounted and ignores a superseded repository failure", async (t) => {
    const props = await mountReady();
    const staging = view.element.querySelector(".git-panel-StagingView");
    const slow = Promise.withResolvers();
    const previous = nextRepository(t, "previous", () => slow.promise);
    await flushViews(() => view.update({ ...props, repository: previous.model }));
    assert.equal(staging.isConnected, true);
    const latest = nextRepository(t, "latest", async () => [
      { filePath: "latest.txt", status: "added" },
    ]);
    await flushViews(() => view.update({ ...props, repository: latest.model }));
    await flushViews(() => slow.reject(new Error("superseded")));
    assert.equal(view.element.querySelector(".git-panel-StagingView"), staging);
    assert.equal(
      staging.querySelector(".git-panel-FilePatchListView-path").textContent,
      "latest.txt",
    );
    assert.equal(view.element.querySelector(".dock-loading, .text-error"), null);
    assert.equal(staging.closest("[inert]"), null);
  });

  it("keeps the active list mounted through a same-repository refresh and superseded results", async (t) => {
    const first = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const read = t.mock.fn(async () => [{ filePath: "current.txt", status: "modified" }]);
    const source = nextRepository(t, "same", read);
    view = new GitTabContainer({ ...containerProps(read), repository: source.model });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    const staging = view.element.querySelector(".git-panel-StagingView");
    const file = () => staging.querySelector(".git-panel-FilePatchListView-path").textContent;
    const replies = [first.promise, latest.promise];
    read.mock.mockImplementation(() => replies.shift());
    source.refresh();
    source.refresh();
    await flushViews(() => first.resolve([{ filePath: "obsolete.txt", status: "added" }]));
    assert.equal(file(), "current.txt");
    assert.equal(staging.closest("[inert]"), null);
    assert.equal(view.element.querySelector(".dock-loading"), null);
    await flushViews(() => latest.resolve([{ filePath: "final.txt", status: "modified" }]));
    assert.equal(view.element.querySelector(".git-panel-StagingView"), staging);
    assert.equal(file(), "final.txt");
  });

  function statusSource(t, core) {
    const source = nextRepository(t, "status");
    const strategy = Object.create(GitShellOutStrategy.prototype);
    strategy.getCoreRepository = async () => core;
    const repo = Object.create(Repository.prototype);
    repo.state = Object.create(Present.prototype);
    repo.state.git = () => strategy;
    repo.state.repository = source.model;
    for (const key of ["getUnstagedChanges", "getStagedChanges", "getMergeConflicts"])
      source.model[key] = repo[key].bind(repo);
    return source;
  }

  it("keeps the accepted file row through a failed status read and resumes updates", async (t) => {
    const snapshot = (name) => ({
      counts: { total: 1 },
      files: [{ path: name, kind: "untracked", submodule: {} }],
    });
    const ensureStatusSnapshot = t.mock.fn(async () => snapshot("current.txt"));
    const source = statusSource(t, { ensureStatusSnapshot });
    view = new GitTabContainer({ ...containerProps(), repository: source.model });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    const row = () => view.element.querySelector(".git-panel-FilePatchListView-path");
    const initial = row();
    assert.equal(initial.textContent, "current.txt");

    const failure = new Error("Status read interrupted");
    const logged = t.mock.method(console, "error", () => {});
    ensureStatusSnapshot.mock.mockImplementation(globalThis.mockResult.reject(failure));
    await flushViews(() => source.refresh());
    assert.ok(logged.mock.calls.some((call) => call.arguments.includes(failure)));
    assert.ok(row() === initial, "The last accepted row should remain mounted");
    assert.equal(view.element.querySelector(".text-error, .dock-loading"), null);

    ensureStatusSnapshot.mock.mockImplementation(async () => snapshot("recovered.txt"));
    await flushViews(() => source.refresh());
    assert.equal(row().textContent, "recovered.txt");
  });

  it("shows a first status failure instead of a clean repository and retries", async (t) => {
    const failure = new Error("Initial status unavailable");
    const logged = t.mock.method(console, "error", () => {});
    const ensureStatusSnapshot = t.mock.fn(globalThis.mockResult.reject(failure));
    const source = statusSource(t, { ensureStatusSnapshot });
    view = new GitTabContainer({ ...containerProps(), repository: source.model });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    assert.ok(logged.mock.calls.some((call) => call.arguments.includes(failure)));
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(
      view.element.querySelector("[role=status]").textContent,
      "Unable to load repository.",
    );

    ensureStatusSnapshot.mock.mockImplementation(async () => ({ counts: { total: 0 }, files: [] }));
    await flushViews(() => source.refresh());
    assert.ok(view.element.querySelector(".git-panel-StagingView"));
    assert.equal(view.element.querySelector(".text-error"), null);
  });

  it("keeps the previous rows mounted until Git confirms files being replaced", async (t) => {
    const report = { path: "report.tex", kind: "untracked", submodule: {} };
    const clean = { counts: { total: 1 }, files: [report] };
    const removed = { path: "Makefile", worktreeStatus: "D", submodule: {} };
    const modified = { path: "other.csv", worktreeStatus: "M", submodule: {} };
    let status = clean;
    const check = Promise.withResolvers();
    const refreshStatusSnapshot = t.mock.fn(() => check.promise);
    const source = statusSource(t, {
      ensureStatusSnapshot: async () => status,
      refreshStatusSnapshot,
    });
    view = new GitTabContainer({ ...containerProps(), repository: source.model });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    const rows = () => [...view.element.querySelectorAll(".git-panel-FilePatchListView-path")];
    const [initial] = rows();
    assert.equal(initial.textContent, "report.tex");
    assert.equal(refreshStatusSnapshot.mock.callCount(), 0);

    status = { counts: { total: 3 }, files: [report, removed, modified] };
    await flushViews(() => source.refresh());
    assert.equal(refreshStatusSnapshot.mock.callCount(), 1);
    assert.deepEqual(rows(), [initial]);
    status = clean;
    await flushViews(() => check.resolve(status));
    assert.deepEqual(rows(), [initial]);

    status = { counts: { total: 2 }, files: [report, removed] };
    refreshStatusSnapshot.mock.mockImplementation(async () => status);
    await flushViews(() => source.refresh());
    assert.equal(refreshStatusSnapshot.mock.callCount(), 2);
    assert.deepEqual(
      rows().map((row) => row.textContent),
      ["Makefile", "report.tex"],
    );
  });

  it("replaces stale actions with the path limit and recovers when the repository fits", async (t) => {
    const snapshot = {
      counts: { total: 50000 },
      files: [{ path: "current.txt", kind: "untracked", submodule: {} }],
    };
    let status = snapshot;
    const source = statusSource(t, { ensureStatusSnapshot: async () => status });
    const get = lumine.config.get.bind(lumine.config);
    t.mock.method(lumine.config, "get", (key, ...args) =>
      key === "git-panel.warnLargeRepo" ? true : get(key, ...args),
    );
    const hint = t.mock.method(lumine.notifications, "addHint", () => {});
    const controllerRef = new RefHolder();
    view = new GitTabContainer({ ...containerProps(), repository: source.model, controllerRef });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    const workspace = lumine.workspace.getElement();
    const canStage = () => lumine.commands.canDispatch(workspace, "git-panel:stage-all-changes");
    assert.equal(canStage(), true);
    const controller = controllerRef.get();
    const pending = controller.refStagingView.get().getNextListUpdatePromise();
    status = { counts: { total: 50001 } };
    await flushViews(() => source.refresh());
    await pending;
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(canStage(), false);
    assert.equal(await controller.prepareToCommit(), false);
    const message = view.element.querySelector(".too-many-changes");
    assert.ok(message.textContent.includes((50000).toLocaleString()));
    await flushViews(() => source.refresh());
    assert.equal(view.element.querySelector(".too-many-changes"), message);
    assert.equal(hint.mock.callCount(), 1);
    status = snapshot;
    await flushViews(() => source.refresh());
    assert.equal(view.element.querySelector(".too-many-changes"), null);
    assert.equal(canStage(), true);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "current.txt",
    );
  });

  it("retires the previous actions on a failed switch and recovers on a later update", async (t) => {
    const props = await mountReady();
    const error = new Error("Cannot read replacement");
    const logged = t.mock.method(console, "error", () => {});
    const read = t.mock.fn(async () => {
      throw error;
    });
    const next = nextRepository(t, "next", read);
    await flushViews(() => view.update({ ...props, repository: next.model }));
    assert.equal(view.element.querySelector(".git-panel-StagingView"), null);
    assert.equal(view.element.querySelector(".dock-loading"), null);
    assert.equal(
      view.element.querySelector("[role=status]").textContent,
      "Unable to load repository.",
    );
    assert.ok(logged.mock.calls.some((call) => call.arguments.includes(error)));
    read.mock.mockImplementation(async () => [{ filePath: "recovered.txt", status: "added" }]);
    await flushViews(() => next.refresh());
    assert.equal(view.element.querySelector(".text-error"), null);
    assert.equal(
      view.element.querySelector(".git-panel-FilePatchListView-path").textContent,
      "recovered.txt",
    );
  });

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
    assert.equal(view.element.querySelector(".dock-refresh-progress"), null);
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
    assert.deepEqual(globalThis.callArgs(view.props.repositorySetup.openInitializeDialog), [
      [
        {
          event: events[0],
          directoryPath: null,
        },
      ],
    ]);
    assert.deepEqual(globalThis.callArgs(view.props.repositorySetup.openCloneDialog), [
      [
        {
          event: events[1],
        },
      ],
    ]);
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
    assert.deepEqual(globalThis.callArgs(owner.cancelAnimationFrame), [[0]]);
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
    assert.deepEqual(globalThis.callArgs(view.props.repositorySetup.openInitializeDialog), [
      [
        {
          event,
          directoryPath: workdir,
        },
      ],
    ]);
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
