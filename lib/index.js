const { CompositeDisposable, Disposable, ServiceSelection, filterPatch } = require("lumine");
const { registerRevealFile } = require("./reveal-file");
const registerGlobalCommands = require("./bootstrap-commands");
const TabTracker = require("./controllers/tab-tracker");
const { createGitDockItem, GIT_TAB_URI } = require("./items/git-dock-item");
let packageOptions;
let pack;
let activation;

const DOCK_STARTUP_ERROR = "Unable to load the Git tab.";

function markDockStartupFailed(owner, error) {
  owner.error = error;
  if (activation !== owner) return;
  owner.gitTabTracker.getItem()?.showLoadingError?.(DOCK_STARTUP_ERROR);
}

function createDockItem(owner, options) {
  const item = createGitDockItem({
    ...options,
    loading: !pack?.activated || !pack.startupComplete,
  });
  if (owner?.error) item.showLoadingError(DOCK_STARTUP_ERROR);
  return item;
}

function createPackageOptions() {
  return {
    workspace: lumine.workspace,
    project: lumine.project,
    repositories: lumine.repositories,
    commands: lumine.commands,
    notificationManager: lumine.notifications,
    tooltips: lumine.tooltips,
    styles: lumine.styles,
    keymaps: lumine.keymaps,
    grammars: lumine.grammars,
    config: lumine.config,
    deserializers: lumine.deserializers,

    confirm: lumine.window.confirm.bind(lumine.window),
    getInitialPaths: lumine.window.getInitialPaths.bind(lumine.window),

    configDirPath: lumine.getConfigDirPath(),
  };
}

function ensurePackage() {
  if (!pack) {
    require("@lumine-code/etch").setScheduler(lumine.views);
    const gitPackageModule = require("./git-package");
    const GitPackage = gitPackageModule.default || gitPackageModule;
    pack = new GitPackage(packageOptions || createPackageOptions());
  }
  const owner = activation;
  if (owner?.error) throw owner.error;
  if (owner && !owner.starting && !pack.activated) {
    owner.starting = true;
    try {
      pack.activate({ ...owner.context, entryPointsRegistered: true });
      for (const edge of owner.busySignalEdges) {
        const runtime = pack.consumeBusySignal(edge.service);
        if (activation === owner && owner.busySignalEdges.has(edge)) edge.runtime = runtime;
        else runtime.dispose();
      }
    } catch (error) {
      markDockStartupFailed(owner, error);
      void pack
        .deactivate({ preserveFailedDockItems: true })
        .catch((cleanupError) => console.error(cleanupError));
      throw error;
    } finally {
      owner.starting = false;
    }
  }
  if (owner && activation !== owner) throw new Error("Git panel activation was cancelled");
  return pack;
}

function scheduleDockStartup(owner, item) {
  if (owner.dockStartup || owner.error || (pack?.activated && pack.startupComplete)) return;
  const pending = (owner.dockStartup = new CompositeDisposable());
  owner.subscriptions.add(pending);
  const clear = () => {
    if (owner.dockStartup === pending) owner.dockStartup = null;
    owner.subscriptions.remove(pending);
    pending.dispose();
  };
  pending.add(
    item.onDidDestroy(clear),
    lumine.views.afterNextPaint(() => {
      clear();
      if (
        activation !== owner ||
        owner.context.signal?.aborted ||
        item.isDestroyed() ||
        !lumine.workspace.paneForItem(item)
      ) {
        return;
      }
      try {
        ensurePackage().startRendering({ immediate: true });
      } catch (error) {
        if (activation === owner && !owner.context.signal?.aborted) {
          markDockStartupFailed(owner, error);
          if (pack?.activated)
            void pack
              .deactivate({ preserveFailedDockItems: true })
              .catch((cleanupError) => console.error(cleanupError));
          lumine.notifications.addError(DOCK_STARTUP_ERROR, {
            detail: error?.message ?? String(error),
            dismissable: true,
          });
        }
      }
    }),
  );
}

// Expose the synchronous API without loading the diff reader or any view
// until a consumer asks for an actual patch.
const diffService = {
  filterDiff: filterPatch,
  parseDiff: (rawPatch) => require("./parse-diff").parseDiff(rawPatch),
  buildFilePatch: (...args) => require("./models/patch").buildFilePatch(...args),
  buildMultiFilePatch: (...args) => require("./models/patch").buildMultiFilePatch(...args),
  buildPatchURI: (document) => require("./diff-service").buildPatchURI(document),
  buildPatch: (snapshot, options) =>
    require("./diff-service").buildPatch(diffService, snapshot, options),
  get ChangesView() {
    const component = require("./views/changes-view");
    return component.default || component;
  },
};

const entry = {
  provideBackgroundTips() {
    return {
      packageName: "git-panel",
      tips: [
        "You can stage and commit without leaving the editor using {{ 'git-panel:toggle-focus' | keystroke }}",
      ],
    };
  },

  initialize() {
    packageOptions = createPackageOptions();
  },

  activate(context) {
    context.signal?.throwIfAborted();
    const owner = (activation = {
      context,
      busySignalEdges: new Set(),
      subscriptions: new CompositeDisposable(),
      gitTabTracker: new TabTracker("git", {
        uri: GIT_TAB_URI,
        getWorkspace: () => lumine.workspace,
        createItem: () => createDockItem(owner),
      }),
    });
    owner.subscriptions.add(
      registerRevealFile(lumine.commands, () => owner.treeViewSelection?.current),
      registerGlobalCommands(lumine.commands, ensurePackage, () => owner.gitTabTracker),
      lumine.workspace.addOpener((uri) => {
        if (uri === GIT_TAB_URI) return createDockItem(owner, { uri });
      }),
      lumine.workspace.onDidAddPaneItem(({ item }) => {
        if (item.getURI?.() === GIT_TAB_URI) scheduleDockStartup(owner, item);
      }),
    );
    if (pack) ensurePackage();
    const restored = owner.gitTabTracker.getItem();
    if (restored) scheduleDockStartup(owner, restored);
    if (!restored && lumine.config.get("git-panel.openGitTabOnStart")) {
      void lumine.window
        .whenLoaded()
        .then(() => {
          if (activation !== owner || context.signal?.aborted || owner.gitTabTracker.isRendered())
            return;
          return owner.gitTabTracker.ensureRendered({ signal: context.signal });
        })
        .catch((error) => {
          if (activation === owner && !context.signal?.aborted)
            lumine.notifications.addError("Unable to open the Git tab.", { detail: error.message });
        });
    }
  },

  deactivate() {
    const owner = activation;
    activation = null;
    owner?.subscriptions.dispose();
    if (pack) return pack.deactivate();
    const item = owner?.gitTabTracker.getItem();
    if (item) return lumine.workspace.paneForItem(item)?.destroyItem(item, true);
  },

  createDockItemStub(options) {
    return createDockItem(activation, options);
  },

  provideGitPanel() {
    const owner = activation;
    return {
      async openGitTab() {
        if (!owner || activation !== owner) throw new Error("Git panel is inactive");
        owner.context.signal?.throwIfAborted();
        return owner.gitTabTracker.toggleFocus();
      },
    };
  },

  consumeTreeViewSelection(service, delivery) {
    const owner = activation;
    if (!owner || typeof service?.revealPath !== "function") return new Disposable();
    if (!owner.treeViewSelection) {
      owner.treeViewSelection = new ServiceSelection();
      owner.subscriptions.add(owner.treeViewSelection);
    }
    const edge = owner.treeViewSelection.add(service, delivery);
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      edge.dispose();
      if (activation === owner) lumine.commands.invalidateAvailability();
    });
  },

  consumeRepositorySetup(service) {
    const owner = activation;
    if (!owner) return new Disposable();
    const runtime = require("./repository-setup").consumeRepositorySetup(service);
    const lease = new Disposable(() => {
      owner.subscriptions.remove(lease);
      runtime.dispose();
    });
    owner.subscriptions.add(lease);
    return lease;
  },

  provideDiff() {
    return diffService;
  },
  provideNavigationAdapter() {
    return require("./navigation-adapter");
  },
  consumeCommitLinks(service) {
    return require("./commit-links").consumeCommitLinks(service);
  },

  consumeBusySignal(busySignal) {
    const owner = activation;
    if (!owner) return new Disposable();
    const edge = { service: busySignal, runtime: null };
    owner.busySignalEdges.add(edge);
    if (pack?.activated) edge.runtime = pack.consumeBusySignal(busySignal);
    const lease = new Disposable(() => {
      owner.subscriptions.remove(lease);
      owner.busySignalEdges.delete(edge);
      edge.runtime?.dispose();
      edge.runtime = null;
    });
    owner.subscriptions.add(lease);
    return lease;
  },

  // These two go to a holder module, not the package instance: the commit box
  // may be built before or after the linter or autocomplete connects, and
  // neither side should force the other to exist first.
  consumeLinterEditors(register) {
    return require("./editor-services").consumeLinterEditors(register);
  },

  consumeAutocompleteWatchEditor(watchEditor) {
    return require("./editor-services").consumeAutocompleteWatchEditor(watchEditor);
  },
  consumeScrollmapWidget(Widget) {
    return require("./scrollmap-widget").consumeScrollmapWidget(Widget);
  },
};

module.exports = new Proxy(entry, {
  get(target, name) {
    if (Reflect.has(target, name)) {
      return target[name];
    }
    if (
      typeof name === "symbol" ||
      [
        "__esModule",
        "default",
        "then",
        "config",
        "activateConfig",
        "deactivateConfig",
        "prepareToSerialize",
        "serialize",
        "restoreState",
        "serializeSessionState",
        "restoreSessionState",
      ].includes(name)
    )
      return undefined;

    const packageInstance = ensurePackage();
    if (Reflect.has(packageInstance, name)) {
      let item = packageInstance[name];
      if (typeof item === "function") {
        item = item.bind(packageInstance);
      }
      return item;
    } else {
      return target[name];
    }
  },
});
