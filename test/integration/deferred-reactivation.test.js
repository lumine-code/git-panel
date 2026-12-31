const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const requireCurrent = require("node:module").createRequire(__filename);
const path = require("path");
const { Disposable } = require("lumine");

const PACKAGE_NAME = "git-panel";
const PACKAGE_PATH = path.join(__dirname, "../..");
const COMMAND_NAME = "git-panel:show-cache-diagnostics";
const GIT_TAB_URI = "lumine-git://dock-item/git";

describe("git-panel reactivation", () => {
  let invokeGitController, activateRuntime;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.deactivatePackage(PACKAGE_NAME);
    }
    await lumine.packages.startPackage(PACKAGE_PATH);
    const gitPackageModule = requireCurrent("../../lib/git-package");
    const GitPackage = gitPackageModule.default || gitPackageModule;
    invokeGitController = t.mock.method(
      GitPackage.prototype,
      "invokeGitController",
      async () => {},
    );
    activateRuntime = t.mock.method(GitPackage.prototype, "activate");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.deactivatePackage(PACKAGE_NAME);
    }
  });

  const hasWorkspaceCommand = () =>
    lumine.commands
      .findCommands({ target: lumine.views.getView(lumine.workspace) })
      .some(({ name }) => name === COMMAND_NAME);

  it("uses only the current tree selection provider without starting the Git runtime", async (t) => {
    const main = lumine.packages.getActivePackage(PACKAGE_NAME).mainModule;
    const { bindStagingView } = requireCurrent("../../lib/reveal-file");
    const list = document.createElement("div");
    list.className = "git-panel-StagingView";
    globalThis.attachToDOM(list);
    const file = path.join(__dirname, "nested", "sample file.txt");
    const binding = bindStagingView(list, { getRevealPath: () => file, props: {} });
    const previous = {
      revealPath: t.mock.fn(async () => "revealed"),
    };
    const latest = {
      revealPath: t.mock.fn(async () => "cancelled"),
    };
    const first = main.consumeTreeViewSelection(previous);
    const second = main.consumeTreeViewSelection(latest);
    try {
      await lumine.commands.dispatch(list, "git-panel:reveal-file");
      assert.deepEqual(globalThis.callArgs(latest.revealPath), [
        [file, { show: true, navigation: true }],
      ]);
      assert.equal(previous.revealPath.mock.callCount(), 0);
      second.dispose();
      await lumine.commands.dispatch(list, "git-panel:reveal-file");
      assert.deepEqual(globalThis.callArgs(previous.revealPath), [
        [file, { show: true, navigation: true }],
      ]);
      assert.equal(activateRuntime.mock.callCount(), 0);
      await lumine.packages.deactivatePackage(PACKAGE_NAME);
      assert.equal(lumine.commands.canDispatch(list, "git-panel:reveal-file"), false);
    } finally {
      second.dispose();
      first.dispose();
      binding.dispose();
    }
  });

  it("re-registers the exact cold-command handler after deactivate and start", async () => {
    const workspaceElement = lumine.views.getView(lumine.workspace);

    await lumine.commands.dispatch(workspaceElement, COMMAND_NAME);
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(hasWorkspaceCommand(), true);
    assert.deepEqual(globalThis.callArgs(invokeGitController), [["showCacheDiagnostics"]]);

    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "loaded");
    assert.equal(hasWorkspaceCommand(), false);

    await lumine.packages.startPackage(PACKAGE_NAME);
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");

    await lumine.commands.dispatch(workspaceElement, COMMAND_NAME);
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(hasWorkspaceCommand(), true);
    assert.equal(invokeGitController.mock.callCount(), 2);
  });

  it("opens the Git dock item on the first cold focus command", async () => {
    const workspaceElement = lumine.views.getView(lumine.workspace);
    const uri = GIT_TAB_URI;

    await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");

    const pane = lumine.workspace.paneForURI(uri);
    assert.notEqual(pane, null);
    assert.equal(pane.getContainer().getLocation(), "right");
    assert.equal(lumine.workspace.getActivePane(), pane);

    const item = pane.itemForURI(uri);
    assert.equal(typeof item.getHydrationState, "function");
    assert.equal(item.getURI(), uri);
    assert.partialDeepStrictEqual(item.serialize(), { deserializer: "GitDockItem" });

    await assert.rejects(
      lumine.workspace.movePaneItem(item, {
        targetPane: lumine.workspace.getCenter().getActivePane(),
      }),
      { code: "ITEM_LOCATION" },
    );

    await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");
    assert.equal(lumine.workspace.paneForURI(uri).getContainer().getLocation(), "right");
    assert.equal(lumine.workspace.paneForURI(uri).itemForURI(uri), item);
  });

  it("can open diagnostics before mounting the Git tab and rebind the tab after reload", async () => {
    invokeGitController.mock.restore();
    const workspace = lumine.workspace;
    const workspaceElement = workspace.getElement();
    const cacheUri = "lumine-git://debug/cache";
    await lumine.commands.dispatch(workspaceElement, COMMAND_NAME);
    await globalThis.waitForFrames(() => workspace.getPaneItemForURI(cacheUri)?.isHydrated(), {
      description: "the cache report to open on its own",
    });
    const report = workspace.getPaneItemForURI(cacheUri);
    assert.ok(!workspace.getPaneItemForURI(GIT_TAB_URI));
    const show = async () => {
      await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");
      await globalThis.waitForFrames(() => workspace.getPaneItemForURI(GIT_TAB_URI)?.isHydrated(), {
        description: "the requested Git tab to finish loading",
      });
      const tab = workspace.getPaneItemForURI(GIT_TAB_URI);
      assert.ok(workspace.getActivePaneItem() === tab, "Git is the active tab");
      return tab;
    };
    const first = await show();
    assert.ok(workspace.getPaneItemForURI(cacheUri) === report, "the report stays open");
    await lumine.packages.unloadPackage(PACKAGE_NAME, { serialize: false });
    assert.ok(first.isDestroyed() && report.isDestroyed());
    await lumine.packages.startPackage(PACKAGE_PATH);
    const second = await show();
    assert.ok(first !== second, "a new package owns the new Git tab");
  });

  it("reveals the loading host before starting and hydrates that same item", async (t) => {
    let paint;
    t.mock.method(lumine.views, "afterNextPaint", (callback) => {
      paint = callback;
      return new Disposable();
    });
    const workspaceElement = lumine.views.getView(lumine.workspace);
    lumine.commands.dispatch(workspaceElement, "git-panel:toggle-git-tab");
    const dock = lumine.workspace.getRightDock();
    const item = dock.getActivePaneItem();
    assert.equal(dock.isVisible(), true);
    assert.equal(item.getURI(), GIT_TAB_URI);
    const loading = item.getElement().querySelector("[role=status]");
    assert.equal(loading.textContent, "Loading repository…");
    const delay = loading
      .getAnimations()
      .find((animation) => animation.animationName === "lumine-loading-delay");
    assert.ok(delay);
    delay.pause();
    delay.currentTime = 100;
    assert.equal(getComputedStyle(loading).opacity, "0");
    delay.finish();
    assert.equal(getComputedStyle(loading).opacity, "1");
    assert.equal(activateRuntime.mock.callCount(), 0);

    paint();
    assert.ok(await item.whenHydrated());
    assert.equal(activateRuntime.mock.callCount(), 1);
    assert.equal(dock.getActivePaneItem(), item);
  });

  it("replaces a failed deferred renderer with an error in the same Git tab", async (t) => {
    let paint;
    const schedule = t.mock.method(lumine.views, "afterNextPaint", (callback) => {
      paint = callback;
      return new Disposable();
    });
    const { default: GitPackage } = requireCurrent("../../lib/git-package");
    t.mock.method(GitPackage.prototype, "rerender", () => {
      throw new Error("Git renderer failed");
    });
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const workspaceElement = lumine.views.getView(lumine.workspace);
    const command = "git-panel:toggle-git-tab";
    await lumine.commands.dispatch(workspaceElement, command);
    const dock = lumine.workspace.getRightDock();
    const item = dock.getActivePaneItem();

    paint();
    assert.equal(await item.whenHydrated(), null);
    assert.equal(dock.getActivePaneItem(), item);
    assert.equal(item.getElement().querySelector(".dock-loading"), null);
    assert.equal(
      item.getElement().querySelector("[role=status]").textContent,
      "Unable to load the Git tab.",
    );
    assert.deepEqual(globalThis.callArgs(notify), [
      [
        "Unable to load the Git tab.",
        {
          detail: "Git renderer failed",
          persistent: true,
        },
      ],
    ]);

    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    await lumine.commands.dispatch(workspaceElement, command);
    const reopened = dock.getActivePaneItem();
    assert.equal(await reopened.whenHydrated(), null);
    assert.equal(
      reopened.getElement().querySelector("[role=status]").textContent,
      "Unable to load the Git tab.",
    );
    assert.equal(schedule.mock.callCount(), 1);
  });

  it("cancels the paint job when the tab closes before Git starts", async (t) => {
    const cancel = t.mock.fn();
    const afterNextPaintResult = new Disposable(cancel);
    t.mock.method(lumine.views, "afterNextPaint", () => afterNextPaintResult);
    const workspaceElement = lumine.views.getView(lumine.workspace);
    lumine.commands.dispatch(workspaceElement, "git-panel:toggle-git-tab");
    const pane = lumine.workspace.paneForURI(GIT_TAB_URI);
    const item = pane.itemForURI(GIT_TAB_URI);
    await pane.destroyItem(item, true);

    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(activateRuntime.mock.callCount(), 0);
    assert.equal(await item.whenHydrated(), null);
  });

  it("retires a closed tab between loads and starts only the replacement", async (t) => {
    let paint;
    t.mock.method(lumine.views, "afterNextPaint", (callback) => {
      paint = callback;
      return new Disposable();
    });
    const target = lumine.workspace.getElement();
    await lumine.commands.dispatch(target, "git-panel:toggle-git-tab");
    const pane = lumine.workspace.paneForURI(GIT_TAB_URI);
    const first = pane.itemForURI(GIT_TAB_URI);
    const start = paint();
    assert.equal(activateRuntime.mock.callCount(), 0);
    await pane.destroyItem(first, true);
    await start;
    assert.ok((await first.whenHydrated()) === null, "never mounts the retired view");
    assert.equal(activateRuntime.mock.callCount(), 0);

    await lumine.commands.dispatch(target, "git-panel:toggle-focus");
    const second = lumine.workspace.getPaneItemForURI(GIT_TAB_URI);
    assert.ok(second && second !== first, "opens a new Git tab");
    await paint();
    assert.ok(await second.whenHydrated());
    assert.equal(activateRuntime.mock.callCount(), 1);
  });

  it("keeps the configured startup tab in its dock without taking focus", async (t) => {
    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    const startupSetting = "git-panel.openGitTabOnStart";
    const previousSetting = lumine.config.get(startupSetting);
    const editor = await lumine.workspace.open();
    const focused = document.activeElement;
    t.mock.method(lumine.window, "whenLoaded", async () => 0);
    lumine.config.set(startupSetting, true);
    try {
      await lumine.packages.startPackage(PACKAGE_PATH);
      await globalThis.conditionPromise(() => lumine.workspace.paneForURI(GIT_TAB_URI));
      const pane = lumine.workspace.paneForURI(GIT_TAB_URI);
      const item = pane.itemForURI(GIT_TAB_URI);
      assert.ok(await item.whenHydrated());
      assert.equal(pane.getContainer().getLocation(), "right");
      assert.equal(lumine.workspace.getRightDock().isVisible(), false);
      assert.equal(document.activeElement, focused);
    } finally {
      lumine.config.set(startupSetting, previousSetting);
      editor.destroy();
    }
  });
});
