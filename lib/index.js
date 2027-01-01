const { CompositeDisposable, Disposable, ServiceSelection, filterPatch } = require("lumine");
const { registerRevealFile } = require("./reveal-file");
const registerGlobalCommands = require("./bootstrap-commands");
const TabTracker = require("./controllers/tab-tracker");
const { createGitDockItem, GIT_TAB_URI } = require("./items/git-dock-item");
let packageOptions;
let GitPackage;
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

// Services, recently closed items and extensions can open a URI before
// any Git command. Once the root is mounted its PaneItem registrations
// own these routes, including replacement of a pending patch.
function openBeforeMount(uri) {
  if (
    pack?.controller?.gitController ||
    typeof uri !== "string" ||
    !uri.startsWith("lumine-git://")
  )
    return;
  let factory;
  if (uri === "lumine-git://debug/cache") factory = "createGitCachePaneItem";
  else if (uri === "lumine-git://debug/timings") factory = "createGitTimingsPaneItem";
  else if (uri.startsWith("lumine-git://patch/")) {
    const module = require("./models/patch-document");
    if (!(module.default || module).fromURI(uri)) return;
    factory = "createPatchPaneItem";
  } else return;
  const runtime = ensurePackage();
  const item = runtime[factory]({ uri });
  runtime.startRendering();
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

function loadPackageClass() {
  if (!GitPackage) {
    require("@lumine-code/etch").setScheduler(lumine.views);
    const gitPackageModule = require("./git-package");
    GitPackage = gitPackageModule.default || gitPackageModule;
  }
  return GitPackage;
}

function ensurePackage() {
  if (!pack) {
    const Package = loadPackageClass();
    pack = new Package(packageOptions || createPackageOptions());
  }
  const owner = activation;
  if (owner?.error) throw owner.error;
  if (owner && !owner.starting && !pack.activated) {
    owner.starting = true;
    try {
      pack.activate({
        ...owner.context,
        entryPointsRegistered: true,
        busySelection: owner.busySelection,
        getSortPaths: () => owner.sortPaths,
      });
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
  const current = () =>
    activation === owner &&
    owner.dockStartup === pending &&
    !owner.context.signal?.aborted &&
    !item.isDestroyed() &&
    Boolean(lumine.workspace.paneForItem(item));
  const clear = () => {
    if (owner.dockStartup === pending) owner.dockStartup = null;
    owner.subscriptions.remove(pending);
    pending.dispose();
  };
  pending.add(
    item.onDidDestroy(clear),
    lumine.views.afterNextPaint(async () => {
      try {
        if (!current()) return;
        // A direct command may start the package between two view imports.
        if (!pack) await loadPackageClass().prepareDock(() => !pack && current());
        if (current()) ensurePackage().startRendering({ immediate: true });
      } catch (error) {
        if (activation === owner && !owner.context.signal?.aborted) {
          markDockStartupFailed(owner, error);
          if (pack?.activated)
            void pack
              .deactivate({ preserveFailedDockItems: true })
              .catch((cleanupError) => console.error(cleanupError));
          lumine.notifications.addError(DOCK_STARTUP_ERROR, {
            detail: error?.message ?? String(error),
            persistent: true,
          });
        }
      } finally {
        clear();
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
      sorting: new ServiceSelection({
        onDidChange(service) {
          owner.sortingSubscription?.dispose();
          const refresh = () => {
            // A new function identifies a new ordering, even for the same
            // provider and Git snapshot. Read the live provider at use time.
            owner.sortPaths = service
              ? (paths) => owner.sorting.current?.sortPaths(paths) ?? paths.sort()
              : undefined;
            if (activation === owner && pack?.activated) pack.scheduleRerender();
          };
          owner.sortingSubscription = service?.onDidChange(refresh);
          refresh();
        },
      }),
      busySelection: new ServiceSelection({
        onDidChange() {
          if (activation === owner && pack?.activated) pack.scheduleRerender();
        },
      }),
      subscriptions: new CompositeDisposable(),
      gitTabTracker: new TabTracker("git", {
        uri: GIT_TAB_URI,
        getWorkspace: () => lumine.workspace,
        createItem: () => createDockItem(owner),
      }),
    });
    this.consumeBusySignal = owner.busySelection.add.bind(owner.busySelection);
    owner.subscriptions.add(
      owner.sorting,
      new Disposable(() => owner.sortingSubscription?.dispose()),
      owner.busySelection,
      registerRevealFile(lumine.commands, () => owner.treeViewSelection?.current),
      registerGlobalCommands(lumine.commands, ensurePackage, () => owner.gitTabTracker),
      lumine.workspace.addOpener((uri) => {
        if (uri === GIT_TAB_URI) return createDockItem(owner, { uri });
        return openBeforeMount(uri);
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

  consumeTreeViewSorting(service, delivery) {
    return activation?.sorting.add(service, delivery) ?? new Disposable();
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

  get busySignal() {
    return activation?.busySelection.current ?? null;
  },

  consumeBusySignal() {
    return new Disposable();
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
