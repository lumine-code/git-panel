import { createRequire } from "node:module";
import { setImmediate as yieldForInput } from "node:timers/promises";
import { CompositeDisposable, Disposable, Emitter } from "lumine";

import path from "path";
import fs from "fs/promises";

import { autobind, toNativePathSep } from "./helpers.js";
import WorkdirCache from "./models/workdir-cache.js";
import WorkdirContext from "./models/workdir-context.js";
import WorkdirContextPool from "./models/workdir-context-pool.js";
import Repository from "./models/repository.js";
import StyleCalculator from "./models/style-calculator.js";
import PaneItemHost from "./items/pane-item-host.js";
import Switchboard from "./switchboard.js";
import TabTracker from "./controllers/tab-tracker.js";
import yardstick from "./yardstick.js";
import getRepoPipelineManager from "./get-repo-pipeline-manager.js";
import { getRepositoryWorkingDirectory, resolveRepositoryForPath } from "./repository-api.js";
import createPanelService from "./panel-service.js";
import repositorySetup from "./repository-setup.js";
import gitDockItem from "./items/git-dock-item.js";

import registerGlobalCommands from "./bootstrap-commands.js";

const require = import.meta.require ?? createRequire(import.meta.url);
const { createGitDockItem, GIT_TAB_URI } = gitDockItem;

const CENTER_ONLY = Object.freeze(["center"]);

let RootController;
let h;
let mount;
let GitTimingsView;
let ContextMenuInterceptor;

function ensureEtchRenderer() {
  if (!h) {
    ({ h, mount } = require("./etch/view"));
    const rootControllerModule = require("./controllers/root-controller");
    RootController = rootControllerModule.default || rootControllerModule;
  }
}

function getGitTimingsView() {
  if (!GitTimingsView) {
    const gitTimingsViewModule = require("./views/git-timings-view");
    GitTimingsView = gitTimingsViewModule.default || gitTimingsViewModule;
  }
  return GitTimingsView;
}

function disposeContextMenuInterceptor() {
  if (!ContextMenuInterceptor) {
    try {
      const contextMenuInterceptorModule = require("./context-menu-interceptor");
      ContextMenuInterceptor = contextMenuInterceptorModule.default || contextMenuInterceptorModule;
    } catch (_error) {
      return;
    }
  }
  ContextMenuInterceptor.dispose();
}

export default class GitPackage {
  // Load the view groups on separate turns. Staging and the diff viewer
  // both need to be loaded before the user selects the first changed file.
  static async prepareDock(current) {
    for (const load of [
      () => require("./views/open-commit-dialog"),
      () => require("./views/multi-file-patch-view"),
      () => require("./items/patch-item"),
      () => require("./controllers/root-controller"),
      () => require("./views/git-tab-view"),
      () => require("./items/git-tab-item"),
    ]) {
      await yieldForInput();
      if (!current()) return;
      load();
    }
    await yieldForInput();
  }

  constructor({
    workspace,
    project,
    repositories,
    commands,
    notificationManager,
    tooltips,
    styles,
    grammars,
    keymaps,
    config,
    deserializers,
    confirm,
    getInitialPaths,
    configDirPath,
    renderFn,
  }) {
    autobind(
      this,
      "createGitTimingsView",
      "createGitTimingsPaneItem",
      "createGitPaneItem",
      "createDockItemStub",
      "createPatchPaneItem",
      "createGitCachePaneItem",
      "destroyGitTabItem",
      "getRepositoryForWorkdir",
      "scheduleActiveContextUpdate",
    );

    this.workspace = workspace;
    this.project = project;
    if (!repositories) {
      throw new Error("git-panel requires the lumine.repositories API");
    }
    this.repositories = repositories;
    this.commands = commands;
    this.deserializers = deserializers;
    this.notificationManager = notificationManager;
    this.tooltips = tooltips;
    this.config = config;
    this.styles = styles;
    this.grammars = grammars;
    this.keymaps = keymaps;

    this.styleCalculator = new StyleCalculator(this.styles, this.config);
    this.confirm = confirm;
    this.activated = false;

    this.initialContextCriteria = {
      projectPathCount: this.project.getPaths().length,
      initPathCount: getInitialPaths().length,
    };

    this.pipelineManager = getRepoPipelineManager({ confirm, notificationManager, workspace });

    this.activeContextUpdatePromise = null;
    this.pendingActiveContextOptions = null;
    this.guessedContext = WorkdirContext.guess(this.initialContextCriteria, this.pipelineManager);
    this.activeContext = this.guessedContext;
    this.activeObservation = null;
    this.pendingActiveObservations = new Set();
    this.startupContextPending = true;
    this.startupComplete = false;
    this.pendingRenderCallbacks = [];
    this.resetRepositoryWorkdirs();
    this.workdirCache = new WorkdirCache(this.repositories);
    this.contextPool = new WorkdirContextPool({
      window,
      workspace,
      pipelineManager: this.pipelineManager,
      confirmRepositoryTrust: this.confirmRepositoryTrust,
      getRepositoryDirectories: () =>
        this.repositories.getRepositories().map(getRepositoryWorkingDirectory).filter(Boolean),
    });

    this.switchboard = new Switchboard();
    this.emitter = new Emitter();

    this._roots = new WeakMap();
    this.renderFn =
      renderFn ||
      ((component, node, callback) => {
        let root = this._roots.get(node);
        if (!root) {
          root = mount(component, node);
          this._roots.set(node, root);
        } else {
          root.update(component);
        }
        if (callback) {
          callback();
        }
      });

    this.activationDisposed = false;
    this.initializeActivationSubscriptions();
  }

  resetRepositoryWorkdirs() {
    this.lumineRepositoryWorkdirs = new WeakMap();
    for (const lumineRepository of this.repositories.getRepositories()) {
      const workdir = getRepositoryWorkingDirectory(lumineRepository);
      if (workdir) {
        this.lumineRepositoryWorkdirs.set(lumineRepository, workdir);
      }
    }
  }

  initializeActivationSubscriptions() {
    this.activationGeneration = {};
    this.pendingRepositoryTrust = null;
    this.busySelection = null;
    // Handle events from all resident contexts.
    this.subscriptions = new CompositeDisposable(
      repositorySetup.onDidChangeRepositorySetup(() => this.scheduleRerender()),
      this.contextPool.onDidUpdateRepository((context) => {
        this.switchboard.didUpdateRepository(context.getRepository());
      }),
      this.contextPool.onDidChangeRepositoryState((context) => {
        if (context === this.activeContext) {
          this.rerender();
        }
      }),
      this.contextPool.onDidDestroyRepository((context) => {
        if (context === this.activeContext) {
          this.scheduleActiveContextUpdate();
        }
      }),
      { dispose: disposeContextMenuInterceptor },
    );

    this.setupYardstick();
  }

  restoreActivationState() {
    this.emitter = new Emitter();
    this.guessedContext = WorkdirContext.guess(this.initialContextCriteria, this.pipelineManager);
    this.activeContext = this.guessedContext;
    this.activeObservation = null;
    this.pendingActiveObservations = new Set();
    this.activeContextUpdatePromise = null;
    this.pendingActiveContextOptions = null;
    this.startupContextPending = true;
    this.startupComplete = false;
    this.pendingRenderCallbacks = [];
    this.controllerReadyPromise = null;
    this.controller = null;
    this.gitTabPaneItem = null;
    this.resetRepositoryWorkdirs();
    this.initializeActivationSubscriptions();
    this.activationDisposed = false;
  }

  setupYardstick() {
    const stagingSeries = ["stageLine", "stageHunk", "unstageLine", "unstageHunk"];

    this.subscriptions.add(
      // Staging and unstaging operations
      this.switchboard.onDidBeginStageOperation((payload) => {
        if (payload.stage && payload.line) {
          yardstick.begin("stageLine");
        } else if (payload.stage && payload.hunk) {
          yardstick.begin("stageHunk");
        } else if (payload.stage && payload.file) {
          yardstick.begin("stageFile");
        } else if (payload.stage && payload.mode) {
          yardstick.begin("stageMode");
        } else if (payload.stage && payload.symlink) {
          yardstick.begin("stageSymlink");
        } else if (payload.unstage && payload.line) {
          yardstick.begin("unstageLine");
        } else if (payload.unstage && payload.hunk) {
          yardstick.begin("unstageHunk");
        } else if (payload.unstage && payload.file) {
          yardstick.begin("unstageFile");
        } else if (payload.unstage && payload.mode) {
          yardstick.begin("unstageMode");
        } else if (payload.unstage && payload.symlink) {
          yardstick.begin("unstageSymlink");
        }
      }),
      this.switchboard.onDidUpdateRepository(() => {
        yardstick.mark(stagingSeries, "update-repository");
      }),
      this.switchboard.onDidFinishRender((context) => {
        if (context === "RootController.showFilePatchForPath") {
          yardstick.finish(stagingSeries);
        }
      }),

      // Active context changes
      this.switchboard.onDidScheduleActiveContextUpdate(() => {
        yardstick.begin("activeContextChange");
      }),
      this.switchboard.onDidBeginActiveContextUpdate(() => {
        yardstick.mark("activeContextChange", "queue-wait");
      }),
      this.switchboard.onDidFinishContextChangeRender(() => {
        yardstick.mark("activeContextChange", "render");
      }),
      this.switchboard.onDidFinishActiveContextUpdate(() => {
        yardstick.finish("activeContextChange");
      }),
    );
  }

  registerGlobalCommands() {
    this.subscriptions.add(registerGlobalCommands(this.commands, () => this));
  }

  registerDockItemOpener() {
    this.subscriptions.add(
      this.workspace.addOpener((uri) => {
        if (uri !== GIT_TAB_URI) return undefined;
        return this.createGitPaneItem({ uri });
      }),
    );
  }

  async ensureRootController() {
    const generation = this.activationGeneration;
    if (!this.activated || generation !== this.activationGeneration)
      throw new Error("Git panel activation was cancelled");
    if (this.controller?.gitController) {
      return Promise.resolve({ root: this.controller, git: this.controller.gitController });
    }
    // Native view construction completes synchronously, including its refs.
    this.startupComplete = true;
    this.rerender();
    return this.controller?.gitController
      ? Promise.resolve({ root: this.controller, git: this.controller.gitController })
      : Promise.reject(new Error("Git panel root did not mount"));
  }

  invokeGitController(method, ...args) {
    return this.ensureRootController().then(({ git }) => git[method](...args));
  }

  activate({ signal, entryPointsRegistered = false, busySelection, getSortPaths } = {}) {
    signal?.throwIfAborted();
    if (this.activationDisposed) {
      this.restoreActivationState();
    }

    this.busySelection = busySelection;
    this.getSortPaths = getSortPaths;
    this.startOpenGitTab = this.config.get("git-panel.openGitTabOnStart");
    this.gitTabTracker = new TabTracker("git", {
      uri: GIT_TAB_URI,
      getWorkspace: () => this.workspace,
      createItem: () => this.createGitPaneItem({ uri: GIT_TAB_URI }),
    });
    if (!entryPointsRegistered) {
      this.registerDockItemOpener();
      this.registerGlobalCommands();
    }

    const hasSelectedFiles = (event) => {
      return !!event.target.closest(".git-panel-FilePatchListView").querySelector(".is-selected");
    };

    this.subscriptions.add(
      this.repositories.onDidChangeActiveRepository(this.handleActiveRepositoryChange),
      this.project.onDidChangePaths(this.handleProjectPathsChange),
      this.repositories.onDidAddRepository((lumineRepo) => {
        const workdir = getRepositoryWorkingDirectory(lumineRepo);
        this.workdirCache.invalidate();
        if (workdir && this.contextPool.has(workdir)) {
          this.lumineRepositoryWorkdirs.set(lumineRepo, workdir);
          this.contextPool.reconcileRepositoryAdded(workdir);
        } else if (workdir) {
          this.lumineRepositoryWorkdirs.set(lumineRepo, workdir);
        }
        this.scheduleActiveContextUpdate();
      }),
      this.repositories.onDidRemoveRepository((lumineRepo) => {
        const workdir = this.lumineRepositoryWorkdirs.get(lumineRepo);
        this.lumineRepositoryWorkdirs.delete(lumineRepo);
        this.workdirCache.invalidate();
        if (workdir && this.contextPool.has(workdir)) {
          this.contextPool.replace(workdir);
        }
        this.scheduleActiveContextUpdate();
      }),
      this.styleCalculator.startWatching(
        "git-panel-styles",
        ["editor.fontSize", "editor.fontFamily", "editor.lineHeight", "editor.tabLength"],
        (config) => `
          .git-panel-HunkView-line {
            font-family: ${config.get("editor.fontFamily")};
            line-height: ${config.get("editor.lineHeight")};
            tab-size: ${config.get("editor.tabLength")}
          }
        `,
      ),
      lumine.contextMenu.add({
        ".git-panel-UnstagedChanges .git-panel-FilePatchListView": [
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Stage Files",
            command: "core:confirm",
            beforeGroupContaining: ["git-panel:jump-to-file"],
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Discard Changes",
            command: "git-panel:discard-changes-in-selected-files",
            shouldDisplay: hasSelectedFiles,
          },
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
        ],
        ".git-panel-StagedChanges .git-panel-FilePatchListView": [
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Unstage Files",
            command: "core:confirm",
            beforeGroupContaining: ["git-panel:jump-to-file"],
            shouldDisplay: hasSelectedFiles,
          },
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
        ],
        ".git-panel-MergeConflictPaths .git-panel-FilePatchListView": [
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Stage Files",
            command: "core:confirm",
            beforeGroupContaining: ["git-panel:jump-to-file"],
            shouldDisplay: hasSelectedFiles,
          },
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Resolve File as Ours",
            command: "git-panel:resolve-file-as-ours",
            shouldDisplay: hasSelectedFiles,
          },
          {
            label: "Resolve File as Theirs",
            command: "git-panel:resolve-file-as-theirs",
            shouldDisplay: hasSelectedFiles,
          },
          {
            type: "separator",
            shouldDisplay: hasSelectedFiles,
          },
        ],
      }),
    );

    this.activated = true;

    const generation = this.activationGeneration;
    const isGitTab = (item) => item?.getURI?.() === GIT_TAB_URI;
    const adoptGitTab = (item) => {
      if (!isGitTab(item)) return;
      this.trackGitPaneItem(item);
      if (!entryPointsRegistered) this.startRendering();
    };
    this.subscriptions.add(this.workspace.onDidAddPaneItem(({ item }) => adoptGitTab(item)));
    const restoredGitTab = this.workspace.getPaneItemForURI(GIT_TAB_URI);
    if (restoredGitTab) adoptGitTab(restoredGitTab);

    const windowLoaded = lumine.window.whenLoaded();
    if (!entryPointsRegistered && this.startOpenGitTab) {
      this.startRendering();
    } else if (!restoredGitTab) {
      windowLoaded.then(() => {
        if (!this.activated || this.activationGeneration !== generation || this.startupComplete)
          return;
        const schedule = globalThis.requestIdleCallback || ((callback) => setTimeout(callback, 0));
        this.startupRenderHandle = schedule(
          () => {
            this.startupRenderHandle = null;
            if (
              this.activationGeneration === generation &&
              (!entryPointsRegistered || !this.gitTabTracker.isRendered())
            ) {
              this.startRendering();
            }
          },
          { timeout: 2000 },
        );
      });
    }

    if (!entryPointsRegistered && this.startOpenGitTab) {
      void windowLoaded
        .then(() => {
          if (
            !this.activated ||
            this.activationGeneration !== generation ||
            signal?.aborted ||
            this.gitTabTracker.isRendered()
          )
            return;
          return this.gitTabTracker.ensureRendered({ signal });
        })
        .catch((error) => {
          if (this.activated && this.activationGeneration === generation && !signal?.aborted)
            this.notificationManager.addError("Unable to open the Git tab.", {
              detail: error.message,
            });
        });
    }

    this.scheduleStartupActiveContextUpdate();
    this.scheduleRerender();
  }

  startRendering({ immediate = false } = {}) {
    if (!this.activated || this.startupComplete) return;
    this.startupComplete = true;
    if (immediate) this.rerender();
    else this.scheduleRerender();
  }

  handleActiveRepositoryChange = () => {
    if (!this.activated) {
      return;
    }
    this.scheduleActiveContextUpdate();
    // The pinned state may change without the repository changing; the lock
    // control still has to re-render.
    this.scheduleRerender();
  };

  handleProjectPathsChange = () => {
    this.scheduleActiveContextUpdate();
  };

  scheduleRerender(callback) {
    if (callback) {
      this.pendingRenderCallbacks.push(callback);
    }
    if (!this.startupComplete) {
      return;
    }
    if (this.renderScheduled) {
      return;
    }

    this.renderScheduled = true;

    const schedule = typeof setImmediate === "function" ? setImmediate : setTimeout;
    schedule(() => {
      this.renderScheduled = false;
      const callbacks = this.pendingRenderCallbacks;
      this.pendingRenderCallbacks = [];
      if (!this.activated || this.workspace.isDestroyed()) {
        return;
      }
      this.rerender(() => {
        callbacks.forEach((cb) => cb());
      });
    }, 0);
  }

  scheduleStartupActiveContextUpdate() {
    const generation = this.activationGeneration;
    const schedule = typeof setImmediate === "function" ? setImmediate : setTimeout;
    schedule(async () => {
      if (
        generation !== this.activationGeneration ||
        !this.activated ||
        this.workspace.isDestroyed()
      ) {
        return;
      }
      // Workspace restoration can change the active item and project roots
      // after package activation. Keep one loading view until restoration and
      // the resulting repository observation have both settled.
      try {
        await lumine.window.whenLoaded();
        if (
          generation !== this.activationGeneration ||
          !this.activated ||
          this.workspace.isDestroyed()
        ) {
          return;
        }
        await this.scheduleActiveContextUpdate();
      } finally {
        if (generation === this.activationGeneration) {
          this.startupContextPending = false;
          this.scheduleRerender();
        }
      }
    }, 0);
  }

  rerender(callback) {
    if (this.workspace.isDestroyed()) {
      return;
    }

    if (!this.activated) {
      return;
    }

    ensureEtchRenderer();

    if (!this.element) {
      this.element = document.createElement("div");
      this.subscriptions.add(
        new Disposable(() => {
          const root = this._roots.get(this.element);
          if (root) {
            root.destroy();
            this._roots.delete(this.element);
          }
          delete this.element;
        }),
      );
    }

    this.renderFn(
      h(RootController, {
        ref: (c) => {
          this.controller = c;
        },
        workspace: this.workspace,
        deserializers: this.deserializers,
        commands: this.commands,
        notificationManager: this.notificationManager,
        tooltips: this.tooltips,
        grammars: this.grammars,
        keymaps: this.keymaps,
        config: this.config,
        project: this.project,
        repositories: this.repositories,
        confirm: this.confirm,
        workdirContextPool: this.contextPool,
        repository: this.getActiveRepository(),
        startupContextPending: this.startupContextPending,
        resolutionProgress: this.getActiveResolutionProgress(),
        busySignal: this.busySignal,
        sortPaths: this.getSortPaths?.(),
        repositorySetup: repositorySetup.getRepositorySetup(),
        switchboard: this.switchboard,
        gitTabTracker: this.gitTabTracker,
        createGitPaneItem: this.createGitPaneItem,
        createPatchPaneItem: this.createPatchPaneItem,
        selectRepository: this.selectRepository,
        createGitTimingsPaneItem: this.createGitTimingsPaneItem,
        createGitCachePaneItem: this.createGitCachePaneItem,
        currentWorkDir: this.getActiveWorkdir(),
      }),
      this.element,
      callback,
    );
  }

  async deactivate({ preserveFailedDockItems = false } = {}) {
    this.activated = false;
    this.busySelection = null;
    this.getSortPaths = null;
    this.activationDisposed = true;
    this.activationGeneration = null;
    this.pendingActiveContextOptions = null;
    this.activeContextUpdatePromise = null;
    this.pendingRepositoryTrust?.abort();
    if (this.startupRenderHandle != null) {
      if (globalThis.cancelIdleCallback) {
        cancelIdleCallback(this.startupRenderHandle);
      } else {
        clearTimeout(this.startupRenderHandle);
      }
      this.startupRenderHandle = null;
    }

    this.activeObservation?.dispose();
    this.activeObservation = null;
    for (const observation of this.pendingActiveObservations) observation.dispose();
    this.pendingActiveObservations.clear();

    // Destroy pane items before disposing their view owners.
    const items = this.workspace.getPaneItems().filter((item) => {
      const uri = item.getURI && item.getURI();
      return (
        uri === GIT_TAB_URI ||
        uri?.startsWith("lumine-git://patch/") ||
        uri === "lumine-git://debug/timings" ||
        uri === "lumine-git://debug/cache"
      );
    });
    for (const item of items) {
      if (preserveFailedDockItems && item.getHydrationState?.() === "failed") continue;
      const pane = this.workspace.paneForItem(item);
      if (pane) {
        // Dock items are permanent outside the center pane; force teardown so
        // an update cannot leave the old generation visible and hydrated.
        await pane.destroyItem(item, true);
      }
    }

    this.subscriptions.dispose();
    this.emitter.dispose();
    this.contextPool.clear();
    if (this.guessedContext) {
      this.guessedContext.destroy();
      this.guessedContext = null;
    }
    this.controller = null;
    this.controllerReadyPromise = null;
    await yardstick.flush();
  }

  get busySignal() {
    return this.busySelection?.current ?? null;
  }

  createGitTimingsView(options) {
    return GitPackage.prototype.createGitTimingsPaneItem.call(this, options);
  }

  createGitTimingsPaneItem({ uri = null, deserialized = {} } = {}) {
    const TimingsView = getGitTimingsView();
    const itemURI = uri || TimingsView.buildURI();
    return PaneItemHost.create("git-timings-view", {
      classPrefix: "git-panel",
      title: "Git Panel Timings View",
      uri: itemURI,
      hydrationProps: deserialized,
      allowedLocations: CENTER_ONLY,
      serializeFallback: () => ({ deserializer: "GitTimingsView" }),
      copyable: false,
      singletonKey: "git-panel:timings",
    });
  }

  createGitPaneItem(options) {
    const item = createGitDockItem({ ...options, loading: !this.startupComplete });
    this.trackGitPaneItem(item);
    if (this.controller) this.scheduleRerender();
    return item;
  }

  trackGitPaneItem(item) {
    if (!this.gitTabPaneItem) {
      this.gitTabPaneItem = item;
      item.onDidDestroy(() => {
        if (this.gitTabPaneItem === item) this.gitTabPaneItem = null;
      });
    }
  }

  createDockItemStub(options) {
    return GitPackage.prototype.createGitPaneItem.call(this, options);
  }

  createPatchPaneItem({ uri, deserialized = {} } = {}) {
    const documentModule = require("./models/patch-document");
    const PatchDocument = documentModule.default || documentModule;
    const document = PatchDocument.fromURI(uri);
    if (!document) throw new Error(`Invalid Git patch URI: ${uri}`);
    const item = PaneItemHost.create("git-patch", {
      classPrefix: "git-panel",
      title: document.getTitle(),
      iconName: document.getIconName(),
      loadingMessage: "Loading diff…",
      loadingIcon: "git-panel-logo",
      uri,
      hydrationProps: deserialized,
      allowedLocations: CENTER_ONLY,
      serializeFallback: () => ({ deserializer: "PatchPaneItem", uri }),
      copyFactory: (options) =>
        GitPackage.prototype.copyPaneItemHost.call(this, "createPatchPaneItem", options),
    });
    if (this.controller) this.scheduleRerender();
    return item;
  }

  selectRepository = async (directory) => {
    await this.repositories.setActiveRepositoryForPath(directory, {
      pin: this.repositories.isActiveRepositoryPinned(),
    });
    await this.scheduleActiveContextUpdate({ usePath: directory, waitForRepository: true });
    if (this.activated) this.rerender();
  };

  confirmRepositoryTrust = async (repository) => {
    const candidate = repository.getTrustCandidate();
    if (
      !candidate?.trustToken ||
      repository !== this.getActiveRepository() ||
      this.pendingRepositoryTrust
    )
      return;

    const controller = new AbortController();
    this.pendingRepositoryTrust = controller;
    const { signal } = controller;
    const { startPath, repositoryPath, displayPath, trustToken } = candidate;
    const refreshSelection = () => {
      const active = this.repositories.getActiveRepositoryContext()?.untrustedGitRepository;
      if (active?.startPath === startPath) this.repositories.setActiveRepository(null);
      return this.scheduleActiveContextUpdate();
    };
    try {
      const choice = await this.confirm({
        type: "warning",
        message: "Trust this Git repository?",
        detail: `${displayPath}\n\nGit reports a different owner. Trusting this directory lets Git use the repository's configuration. Trust lasts for this window.`,
        buttons: ["Cancel", "Trust Repository"],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice !== 1 || signal.aborted || repository !== this.getActiveRepository()) return;

      await this.repositories.trustGitRepository(startPath, repositoryPath, { trustToken, signal });
      if (signal.aborted) return;
      this.workdirCache.invalidate();
      await this.repositories.resolveForPath(startPath);
      if (!signal.aborted) await refreshSelection();
    } catch (error) {
      if (signal.aborted) return;
      this.workdirCache.invalidate();
      refreshSelection();
      this.notificationManager.addError("Unable to trust Git repository", {
        detail: error.message,
        persistent: true,
      });
    } finally {
      if (this.pendingRepositoryTrust === controller) this.pendingRepositoryTrust = null;
    }
  };

  createGitCachePaneItem({ uri, deserialized = {} } = {}) {
    return PaneItemHost.create("git-cache-view", {
      classPrefix: "git-panel",
      title: "Git Panel Cache View",
      uri,
      hydrationProps: deserialized,
      allowedLocations: CENTER_ONLY,
      serializeFallback: () => null,
      copyable: false,
      singletonKey: "git-panel:cache",
    });
  }

  copyPaneItemHost(factory, options) {
    options.signal?.throwIfAborted();
    if (this.activationDisposed || this.activated === false)
      throw new DOMException("Git Panel was unloaded", "AbortError");
    return GitPackage.prototype[factory].call(this, options);
  }

  destroyGitTabItem() {
    if (this.gitTabPaneItem) {
      this.gitTabPaneItem.destroy();
      this.gitTabPaneItem = null;
      if (this.controller) {
        this.scheduleRerender();
      }
    }
  }

  getRepositoryForWorkdir(projectPath) {
    const loadingGuessRepo = Repository.loadingGuess({ pipelineManager: this.pipelineManager });
    return this.guessedContext
      ? loadingGuessRepo
      : this.contextPool.add(projectPath).getRepository();
  }

  getActiveWorkdir() {
    return this.activeContext.getWorkingDirectory();
  }

  getActiveRepository() {
    return this.activeContext.getRepository();
  }

  getActiveResolutionProgress() {
    return this.activeContext.getResolutionProgress();
  }

  getContextPool() {
    return this.contextPool;
  }

  getSwitchboard() {
    return this.switchboard;
  }

  isContextLocked() {
    return this.repositories.isActiveRepositoryPinned();
  }

  async openGitTab() {
    return this.gitTabTracker.toggleFocus();
  }

  onDidUpdate(cb) {
    return this.emitter.on("did-update", cb);
  }

  // Navigation is separate from the lazily loaded `git-panel.diff` renderer.
  provideGitPanel() {
    return createPanelService(this);
  }

  scheduleActiveContextUpdate(options = {}) {
    if (this.activationDisposed) {
      return Promise.resolve();
    }
    this.switchboard.didScheduleActiveContextUpdate();
    // Repository discovery emits a generic update for every adopted worktree.
    // Collapse those into the pending update without allowing a later generic
    // event to erase an explicit repository selection.
    this.pendingActiveContextOptions = {
      ...this.pendingActiveContextOptions,
      ...options,
    };
    if (!this.activeContextUpdatePromise) {
      this.activeContextUpdatePromise = this.runActiveContextUpdates();
      // Event listeners may schedule without awaiting the result. The original
      // promise still rejects for callers that need to handle the failure.
      this.activeContextUpdatePromise.catch(() => {});
    }
    return this.activeContextUpdatePromise;
  }

  async runActiveContextUpdates() {
    const generation = this.activationGeneration;
    try {
      while (
        generation === this.activationGeneration &&
        !this.activationDisposed &&
        this.pendingActiveContextOptions
      ) {
        const options = this.pendingActiveContextOptions;
        this.pendingActiveContextOptions = null;
        await this.updateActiveContext(options);
      }
    } catch (error) {
      if (generation === this.activationGeneration && !this.activationDisposed) {
        this.notificationManager.addWarning("Unable to refresh the active Git repository.", {
          detail: error.message,
          persistent: true,
        });
      }
      throw error;
    } finally {
      if (generation === this.activationGeneration) {
        this.activeContextUpdatePromise = null;
      }
    }
  }

  async getNextContext(usePath = null, { waitForRepository = false } = {}) {
    const generation = this.activationGeneration;
    const workdirForNonGitPath = async (sourcePath) => {
      const containingRoot = this.project
        .getDirectories()
        .find((root) => root.contains(sourcePath));
      if (containingRoot) {
        return containingRoot.getPath();
      } else {
        let stat;
        try {
          stat = await fs.stat(sourcePath);
        } catch (_e) {
          return null;
        }
        return stat.isDirectory() ? sourcePath : path.dirname(sourcePath);
      }
    };

    const discoveredWorkdir = (sourcePath, discovery) => {
      if (discovery?.status === "untrusted") {
        return {
          directory: toNativePathSep(discovery.workingDirectoryPath || discovery.repositoryPath),
          trustCandidate: Object.freeze({ ...discovery, startPath: sourcePath }),
        };
      }
      return discovery?.workingDirectoryPath
        ? { directory: toNativePathSep(discovery.workingDirectoryPath) }
        : null;
    };

    const workdirForPath = async (sourcePath) => {
      const lumineRepository = await resolveRepositoryForPath(this.repositories, sourcePath);
      const registeredWorkdir = getRepositoryWorkingDirectory(lumineRepository);
      if (registeredWorkdir) return { directory: registeredWorkdir };

      const discovery = await this.workdirCache.find(sourcePath);
      return (
        discoveredWorkdir(sourcePath, discovery) || {
          directory: await workdirForNonGitPath(sourcePath),
        }
      );
    };

    const ensureContext = ({ directory, trustCandidate } = {}) => {
      if (!directory) return null;
      const existing = this.contextPool
        .getContext(directory)
        ?.getRepository()
        .getTrustCandidate?.();
      if (
        existing?.trustToken !== trustCandidate?.trustToken ||
        existing?.startPath !== trustCandidate?.startPath
      ) {
        const options = trustCandidate ? { trustCandidate } : {};
        return this.contextPool.replace(directory, options);
      }
      return this.contextPool.add(directory);
    };

    const candidatePaths = new Set(this.project.getPaths());

    // The window's active repository context is owned by lumine.repositories; the
    // panel only mirrors it into a context. A context without a repository
    // still carries the focused directory, so the panel follows the active
    // editor out of every repository and can offer to initialize or clone
    // there instead of jumping to an unrelated repository.
    const activeRepositoryContext = this.repositories.getActiveRepositoryContext
      ? this.repositories.getActiveRepositoryContext()
      : {
          repository: this.repositories.getActiveRepository(),
          workingDirectory: null,
        };
    const activeWorkdir =
      getRepositoryWorkingDirectory(activeRepositoryContext.repository) ||
      activeRepositoryContext.workingDirectory ||
      null;
    const activeUntrusted = activeRepositoryContext.untrustedGitRepository;
    const firstProjectPath = this.project.getPaths()[0];
    if (activeWorkdir) {
      candidatePaths.add(activeWorkdir);
    }

    const discovered = new Map(
      await Promise.all(
        Array.from(candidatePaths, async (candidatePath) => [
          candidatePath,
          candidatePath === activeWorkdir && activeUntrusted
            ? discoveredWorkdir(activeUntrusted.startPath, activeUntrusted)
            : await workdirForPath(candidatePath),
        ]),
      ),
    );

    // Path discovery can outlive deactivation. It must not create repositories
    // in the context pool that teardown has already cleared, or use constructors
    // whose module generation has since been unloaded.
    if (generation !== this.activationGeneration || this.activationDisposed) {
      return null;
    }

    // Prefer the active candidate if a project path is an alias for the same
    // repository. Its start path is the one the worker must revalidate.
    const byDirectory = new Map();
    for (const [sourcePath, candidate] of discovered) {
      if (!byDirectory.has(candidate.directory) || sourcePath === activeWorkdir) {
        byDirectory.set(candidate.directory, candidate);
      }
    }
    for (const candidate of byDirectory.values()) ensureContext(candidate);

    if (usePath) {
      const candidate = discovered.get(usePath) || (await workdirForPath(usePath));

      if (generation !== this.activationGeneration || this.activationDisposed) {
        return null;
      }

      const stateContext = ensureContext(candidate);
      if (stateContext?.isPresent()) {
        if (waitForRepository) {
          await stateContext.getRepository().getLoadPromise();
        }
        return stateContext;
      }
    }

    const activeDirectory = discovered.get(activeWorkdir)?.directory;
    if (activeDirectory) {
      return this.contextPool.getContext(activeDirectory);
    }

    const firstProjectDirectory = discovered.get(firstProjectPath)?.directory;
    if (firstProjectDirectory) {
      return this.contextPool.getContext(firstProjectDirectory);
    }

    if (this.project.getPaths().length === 0) {
      return WorkdirContext.absent({ pipelineManager: this.pipelineManager });
    }

    return this.activeContext;
  }

  async setActiveContext(nextActiveContext) {
    const generation = this.activationGeneration;
    const directory = nextActiveContext.getWorkingDirectory();
    let observation = null;
    if (directory) {
      observation =
        this.activeObservation?.context === nextActiveContext
          ? this.activeObservation
          : this.contextPool.retain(directory);
      this.pendingActiveObservations.add(observation);
      try {
        // The cached model may have been idle while files or refs changed.
        // Do not expose it to mounted readers before the resume handshake.
        let ready;
        do {
          ready = observation.ready;
          await ready;
        } while (
          ready !== observation.ready &&
          generation === this.activationGeneration &&
          !this.activationDisposed
        );
      } catch (error) {
        if (observation !== this.activeObservation) observation.dispose();
        throw error;
      } finally {
        this.pendingActiveObservations.delete(observation);
      }
      nextActiveContext = observation.context;
    }
    if (generation !== this.activationGeneration || this.activationDisposed) {
      if (observation !== this.activeObservation) observation?.dispose();
      return;
    }
    const previousObservation = this.activeObservation;
    this.activeObservation = observation;
    if (previousObservation !== observation) previousObservation?.dispose();
    if (nextActiveContext !== this.activeContext) {
      if (this.activeContext === this.guessedContext) {
        this.guessedContext.destroy();
        this.guessedContext = null;
      }
      this.activeContext = nextActiveContext;

      this.scheduleRerender(() => {
        this.switchboard.didFinishContextChangeRender();
        this.switchboard.didFinishActiveContextUpdate();
      });
      this.emitter.emit("did-update");
    } else {
      this.switchboard.didFinishActiveContextUpdate();
    }
  }

  async updateActiveContext(options) {
    const generation = this.activationGeneration;
    if (this.activationDisposed || this.workspace.isDestroyed()) {
      return;
    }

    this.switchboard.didBeginActiveContextUpdate();

    const nextActiveContext = await this.getNextContext(options.usePath, options);
    if (nextActiveContext && generation === this.activationGeneration && !this.activationDisposed) {
      await this.setActiveContext(nextActiveContext);
    }
  }
}
