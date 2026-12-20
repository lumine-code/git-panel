/** @babel */
const requireCurrent = require("node:module").createRequire(__filename);
const path = require("path");
const { Disposable } = require("lumine");

const PACKAGE_NAME = "git-panel";
const PACKAGE_PATH = path.join(__dirname, "..");
const COMMAND_NAME = "git-panel:show-cache-diagnostics";
const GIT_TAB_URI = "lumine-git://dock-item/git";

describe("git-panel reactivation", () => {
  let invokeGitController, activateRuntime;

  beforeEach(async () => {
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.deactivatePackage(PACKAGE_NAME);
    }
    await lumine.packages.startPackage(PACKAGE_PATH);
    const gitPackageModule = requireCurrent("../lib/git-package");
    const GitPackage = gitPackageModule.default || gitPackageModule;
    invokeGitController = spyOn(GitPackage.prototype, "invokeGitController").and.resolveTo();
    activateRuntime = spyOn(GitPackage.prototype, "activate").and.callThrough();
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

  it("uses only the current tree selection provider without starting the Git runtime", async () => {
    const main = lumine.packages.getActivePackage(PACKAGE_NAME).mainModule;
    const { bindStagingView } = requireCurrent("../lib/reveal-file");
    const list = document.createElement("div");
    list.className = "git-panel-StagingView";
    jasmine.attachToDOM(list);
    const file = path.join(__dirname, "nested", "sample file.txt");
    const binding = bindStagingView(list, { getRevealPath: () => file, props: {} });
    const previous = { revealPath: jasmine.createSpy("previous tree").and.resolveTo("revealed") };
    const latest = { revealPath: jasmine.createSpy("latest tree").and.resolveTo("cancelled") };
    const first = main.consumeTreeViewSelection(previous);
    const second = main.consumeTreeViewSelection(latest);
    try {
      await lumine.commands.dispatch(list, "git-panel:reveal-file");
      expect(latest.revealPath).toHaveBeenCalledOnceWith(file, { show: true, navigation: true });
      expect(previous.revealPath).not.toHaveBeenCalled();
      second.dispose();
      await lumine.commands.dispatch(list, "git-panel:reveal-file");
      expect(previous.revealPath).toHaveBeenCalledOnceWith(file, { show: true, navigation: true });
      expect(activateRuntime).not.toHaveBeenCalled();
      await lumine.packages.deactivatePackage(PACKAGE_NAME);
      expect(lumine.commands.canDispatch(list, "git-panel:reveal-file")).toBeFalse();
    } finally {
      second.dispose();
      first.dispose();
      binding.dispose();
    }
  });

  it("re-registers the exact cold-command handler after deactivate and start", async () => {
    const workspaceElement = lumine.views.getView(lumine.workspace);

    await lumine.commands.dispatch(workspaceElement, COMMAND_NAME);
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");
    expect(hasWorkspaceCommand()).toBe(true);
    expect(invokeGitController).toHaveBeenCalledOnceWith("showCacheDiagnostics");

    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("loaded");
    expect(hasWorkspaceCommand()).toBe(false);

    await lumine.packages.startPackage(PACKAGE_NAME);
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");

    await lumine.commands.dispatch(workspaceElement, COMMAND_NAME);
    expect(lumine.packages.getPackageLifecycleState(PACKAGE_NAME)).toBe("active");
    expect(hasWorkspaceCommand()).toBe(true);
    expect(invokeGitController).toHaveBeenCalledTimes(2);
  });

  it("opens the Git dock item on the first cold focus command", async () => {
    const workspaceElement = lumine.views.getView(lumine.workspace);
    const uri = GIT_TAB_URI;

    await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");

    const pane = lumine.workspace.paneForURI(uri);
    expect(pane).not.toBeNull();
    expect(pane.getContainer().getLocation()).toBe("right");
    expect(lumine.workspace.getActivePane()).toBe(pane);

    const item = pane.itemForURI(uri);
    expect(item.getHydrationState).toEqual(jasmine.any(Function));
    expect(item.getURI()).toBe(uri);
    expect(item.serialize()).toEqual(jasmine.objectContaining({ deserializer: "GitDockItem" }));

    await expectAsync(
      lumine.workspace.movePaneItem(item, {
        targetPane: lumine.workspace.getCenter().getActivePane(),
      }),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ITEM_LOCATION" }));

    await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");
    expect(lumine.workspace.paneForURI(uri).getContainer().getLocation()).toBe("right");
    expect(lumine.workspace.paneForURI(uri).itemForURI(uri)).toBe(item);
  });

  it("reveals the loading host before starting and hydrates that same item", async () => {
    let paint;
    spyOn(lumine.views, "afterNextPaint").and.callFake((callback) => {
      paint = callback;
      return new Disposable();
    });
    const workspaceElement = lumine.views.getView(lumine.workspace);
    lumine.commands.dispatch(workspaceElement, "git-panel:toggle-git-tab");
    const dock = lumine.workspace.getRightDock();
    const item = dock.getActivePaneItem();
    expect(dock.isVisible()).toBeTrue();
    expect(item.getURI()).toBe(GIT_TAB_URI);
    const loading = item.getElement().querySelector("[role=status]");
    expect(loading.textContent).toBe("Loading repository…");
    expect(getComputedStyle(loading).animationName).toBe("none");
    expect(getComputedStyle(loading).opacity).toBe("1");
    expect(activateRuntime).not.toHaveBeenCalled();

    paint();
    expect(await item.whenHydrated()).toBeTruthy();
    expect(activateRuntime).toHaveBeenCalledTimes(1);
    expect(dock.getActivePaneItem()).toBe(item);
  });

  it("replaces a failed deferred renderer with an error in the same Git tab", async () => {
    let paint;
    const schedule = spyOn(lumine.views, "afterNextPaint").and.callFake((callback) => {
      paint = callback;
      return new Disposable();
    });
    const { default: GitPackage } = requireCurrent("../lib/git-package");
    spyOn(GitPackage.prototype, "rerender").and.throwError("Git renderer failed");
    const notify = spyOn(lumine.notifications, "addError");
    const workspaceElement = lumine.views.getView(lumine.workspace);
    const command = "git-panel:toggle-git-tab";
    await lumine.commands.dispatch(workspaceElement, command);
    const dock = lumine.workspace.getRightDock();
    const item = dock.getActivePaneItem();

    paint();
    expect(await item.whenHydrated()).toBeNull();
    expect(dock.getActivePaneItem()).toBe(item);
    expect(item.getElement().querySelector(".dock-loading")).toBeNull();
    expect(item.getElement().querySelector("[role=status]").textContent).toBe(
      "Unable to load the Git tab.",
    );
    expect(notify).toHaveBeenCalledOnceWith("Unable to load the Git tab.", {
      detail: "Git renderer failed",
      dismissable: true,
    });

    await lumine.workspace.paneForItem(item).destroyItem(item, true);
    await lumine.commands.dispatch(workspaceElement, command);
    const reopened = dock.getActivePaneItem();
    expect(await reopened.whenHydrated()).toBeNull();
    expect(reopened.getElement().querySelector("[role=status]").textContent).toBe(
      "Unable to load the Git tab.",
    );
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("cancels the paint job when the tab closes before Git starts", async () => {
    const cancel = jasmine.createSpy("cancel deferred Git activation");
    spyOn(lumine.views, "afterNextPaint").and.returnValue(new Disposable(cancel));
    const workspaceElement = lumine.views.getView(lumine.workspace);
    lumine.commands.dispatch(workspaceElement, "git-panel:toggle-git-tab");
    const pane = lumine.workspace.paneForURI(GIT_TAB_URI);
    const item = pane.itemForURI(GIT_TAB_URI);
    await pane.destroyItem(item, true);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(activateRuntime).not.toHaveBeenCalled();
    expect(await item.whenHydrated()).toBeNull();
  });

  it("keeps the configured startup tab in its dock without taking focus", async () => {
    await lumine.packages.deactivatePackage(PACKAGE_NAME);
    const startupSetting = "git-panel.openGitTabOnStart";
    const previousSetting = lumine.config.get(startupSetting);
    const editor = await lumine.workspace.open();
    const focused = document.activeElement;
    spyOn(lumine.window, "whenLoaded").and.resolveTo(0);
    lumine.config.set(startupSetting, true);
    try {
      await lumine.packages.startPackage(PACKAGE_PATH);
      await globalThis.conditionPromise(() => lumine.workspace.paneForURI(GIT_TAB_URI));
      const pane = lumine.workspace.paneForURI(GIT_TAB_URI);
      const item = pane.itemForURI(GIT_TAB_URI);
      expect(await item.whenHydrated()).toBeTruthy();
      expect(pane.getContainer().getLocation()).toBe("right");
      expect(lumine.workspace.getRightDock().isVisible()).toBeFalse();
      expect(document.activeElement).toBe(focused);
    } finally {
      lumine.config.set(startupSetting, previousSetting);
      editor.destroy();
    }
  });
});
