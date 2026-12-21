/** @babel */
import path from "path";
import ResolutionProgress from "../lib/models/conflicts/resolution-progress.js";
import StagingView from "../lib/views/staging-view.js";
import FilePatchListItemView from "../lib/views/file-patch-list-item-view.js";
import { flushViews } from "./helpers/etch.js";

describe("native staging list updates", () => {
  let view;
  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  async function createView(count = 50, overrides = {}) {
    const changes = Array.from({ length: count }, (_, index) => ({
      filePath: `file-${index}.txt`,
      status: "modified",
    }));
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: "C:\\native-staging-spec",
      unstagedChanges: changes,
      stagedChanges: [],
      mergeConflicts: [],
      hasUndoHistory: false,
      ...overrides,
    });
    // The standalone fixture has no dock flexbox constraining the scrollport.
    for (const port of view.element.querySelectorAll(".git-panel-StagingView-list"))
      port.style.cssText = "height:160px;width:300px;overflow:auto";
    jasmine.attachToDOM(view.element);
    await flushViews(async () => {});
    return changes;
  }

  it("selects both lists with the platform Select All shortcut from either side", async () => {
    const staged = { filePath: "file-0.txt", status: "modified" };
    const unstaged = await createView(2, { stagedChanges: [staged] });
    const bindings = lumine.keymaps.add(
      "git-staging-select-all-spec",
      lumine.keymaps.readKeymap(path.join(import.meta.dirname, "../keymaps/main.json")),
    );
    try {
      const list = view.refRoot.get();
      list.focus();
      for (const side of ["unstaged", "staged"]) {
        await flushViews(() => view.quietlySelectItem(staged.filePath, side));
        expect(view.state.selection.getSelectedCount()).toBe(1);
        const key = lumine.keymaps.constructor.buildKeydownEvent("a", {
          target: list,
          ctrl: process.platform !== "darwin",
          cmd: process.platform === "darwin",
        });
        await flushViews(() => lumine.keymaps.handleKeyboardEvent(key));
        expect(key.defaultPrevented).toBeTrue();
        expect(view.state.selection.getSelectedItems()).toEqual(new Set([...unstaged, staged]));
        expect(view.state.selection.getActiveListKey()).toBe(side);
      }
    } finally {
      bindings.dispose();
    }
  });

  it("keeps the preview button unselected when its tab becomes active", async () => {
    await createView(0, { stagedChanges: [{ filePath: "a.txt", status: "modified" }] });
    const button = view.refCommitPreviewButton.get();
    await flushViews(() => view.updateState({ commitPreviewActive: true }));
    expect(button.classList.contains("selected")).toBeFalse();
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.title).toBe("Hide all staged changes");
    await flushViews(() => view.updateState({ commitPreviewActive: false }));
    expect(button.title).toBe("See all staged changes");
  });

  it("chooses a specific section from an empty or mixed selection while general focus preserves it", async () => {
    await createView(2, { stagedChanges: [{ filePath: "file-0.txt", status: "modified" }] });
    await flushViews(() => view.updateState({ selection: view.state.selection.clearSelection() }));
    view.setFocus(StagingView.focus.UNSTAGED);
    expect(view.state.selection.getSingleListKey()).toBe("unstaged");
    await view.selectAll();
    view.setFocus(StagingView.focus.STAGING);
    expect(view.state.selection.getSelectedCount()).toBe(3);
    view.setFocus(StagingView.focus.UNSTAGED);
    expect(view.state.selection.getSelectedCount()).toBe(1);
    expect(view.state.selection.getSingleListKey()).toBe("unstaged");
    view.setFocus(StagingView.focus.STAGED);
    expect(view.state.selection.getSingleListKey()).toBe("staged");
    expect(view.hasFocus()).toBeTrue();
  });

  it("keeps the selected file past 1000 through both unrelated and same-list refreshes", async () => {
    const stage = jasmine.createSpy("stage").and.resolveTo();
    const changes = await createView(1001, { attemptFileStageOperation: stage });
    const list = view.listRefs.get("unstaged").get();
    const footer = () => view.element.querySelector(".git-panel-StagingView-summary");
    const selected = () =>
      list.querySelector(".is-selected .git-panel-FilePatchListView-path")?.textContent;
    expect(list.childElementCount).toBeLessThan(80);
    expect(footer().textContent).toContain("1001 files");
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-bottom"));
    expect(selected()).toBe(changes[1000].filePath);
    expect(view.getSelectedItemFilePaths()).toEqual([changes[1000].filePath]);
    expect(footer().textContent).toContain("1 selected");
    expect(list.childElementCount).toBeLessThan(80);
    expect(view.listElementsByItem.get(changes[0])).toBeUndefined();
    await flushViews(() => view.update({ ...view.props, stagedChanges: [{ ...changes[0] }] }));
    expect(view.state.selection.getHeadItem()).toBe(changes[1000]);
    const refreshed = changes.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    expect(selected()).toBe(changes[1000].filePath);
    expect(view.state.selection.getHeadItem()).toBe(refreshed[1000]);
    await flushViews(() => lumine.commands.dispatch(list, "core:confirm"));
    expect(stage).toHaveBeenCalledOnceWith([changes[1000].filePath], "unstaged");
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-top"));
    expect(selected()).toBe(changes[0].filePath);
    await flushViews(() => view.quietlySelectItem(changes[1000].filePath, "unstaged"));
    expect(selected()).toBe(changes[1000].filePath);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-to-top"));
    expect(view.getSelectedItemFilePaths()).toEqual([changes[0].filePath]);
  });

  it("reveals the newly selected row when crossing the former page boundary in either direction", async () => {
    const changes = await createView(2000);
    const list = view.listRefs.get("unstaged").get();
    list.style.cssText = "height:160px;width:300px;overflow:auto";
    await flushViews(() => view.quietlySelectItem(changes[999].filePath, "unstaged"));
    expect(list.scrollTop).toBeGreaterThan(0);
    await flushViews(() => lumine.commands.dispatch(list, "core:move-down"));
    expect(view.getSelectedItemFilePaths()).toEqual([changes[1000].filePath]);
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(list.querySelector(".is-selected").getBoundingClientRect().bottom).toBeLessThanOrEqual(
      list.getBoundingClientRect().bottom + 1,
    );
    await flushViews(() => lumine.commands.dispatch(list, "core:move-up"));
    expect(view.getSelectedItemFilePaths()).toEqual([changes[999].filePath]);
    expect(list.scrollTop).toBeGreaterThan(0);
    const updated = [{ filePath: "a.txt", status: "added" }, ...changes];
    await flushViews(() => view.update({ ...view.props, unstagedChanges: updated }));
    expect(view.getSelectedItemFilePaths()).toEqual([changes[999].filePath]);
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(list.querySelector(".is-selected").getBoundingClientRect().bottom).toBeLessThanOrEqual(
      list.getBoundingClientRect().bottom + 1,
    );
  });

  it("discloses offscreen selections and only discards the active unstaged selection", async () => {
    const show = spyOn(lumine.contextMenu, "show");
    const discard = jasmine.createSpy("discard").and.resolveTo();
    const changes = await createView(1000, {
      stagedChanges: [{ filePath: "staged.txt", status: "added" }],
      discardWorkDirChangesForPaths: discard,
    });
    const list = view.listRefs.get("unstaged").get();
    const menu = view.element.querySelector('[aria-label="More staging actions"]');
    const footer = () => view.element.querySelector(".git-panel-StagingView-summary");
    expect(footer().textContent).toContain("1000 files");
    await flushViews(() => view.quietlySelectItem(changes.at(-1).filePath, "unstaged"));
    const expanded = [{ filePath: "a.txt", status: "added" }, ...changes];
    await flushViews(() => view.update({ ...view.props, unstagedChanges: expanded }));
    expect(view.state.selection.getHeadItem()).toBe(changes[999]);
    expect(list.querySelector(".is-selected").textContent).toContain(changes[999].filePath);
    await flushViews(() => lumine.commands.dispatch(list, "core:select-up"));
    expect(footer().textContent).toContain("2 selected");
    await flushViews(() => view.selectNext());
    await flushViews(() => lumine.commands.dispatch(list, "core:select-all"));
    expect(footer().textContent).toContain("1001 selected");
    const refreshed = expanded.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    expect(footer().textContent).toContain("1001 selected");
    expect(view.state.selection.getSelectedCount()).toBe(1002);
    menu.click();
    expect(lumine.commands.canDispatch(menu, "git-panel:discard-selected")).toBeFalse();
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    expect(discard).not.toHaveBeenCalled();
    await flushViews(() =>
      view.updateState({
        selection: view.state.selection.addOrSubtractSelection(view.props.stagedChanges[0]),
      }),
    );
    menu.click();
    expect(show).toHaveBeenCalled();
    expect(show.calls.mostRecent().args[1][0].label).toContain("1001 Selected Files");
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    expect(discard).toHaveBeenCalledOnceWith(refreshed.map((item) => item.filePath));
    await flushViews(() => view.activateList("staged"));
    expect(lumine.commands.canDispatch(menu, "git-panel:discard-selected")).toBeFalse();
    menu.click();
    expect(lumine.commands.canDispatch(menu, "git-panel:discard-selected")).toBeFalse();
    await lumine.commands.dispatch(menu, "git-panel:discard-selected");
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("counts conflicts and checks readiness beyond the first window", async () => {
    const directory = import.meta.dirname;
    const progress = new ResolutionProgress();
    const conflicts = Array.from({ length: 1001 }, (_, index) => {
      const filePath = `conflict-${index}.txt`;
      const fullPath = path.join(directory, filePath);
      progress.reportDiskMarkerCount(fullPath, index === 1000 ? 1 : 0);
      if (index !== 1000) progress.markResolutionSelected(fullPath);
      return { filePath, status: { file: "modified", ours: "modified", theirs: "added" } };
    });
    const resolveAsOurs = jasmine.createSpy("resolve all");
    const stage = jasmine.createSpy("stage conflicts");
    spyOn(lumine.contextMenu, "show");
    await createView(0, {
      workingDirectoryPath: directory,
      resolutionProgress: progress,
      mergeConflicts: conflicts,
      resolveAsOurs,
      attemptFileStageOperation: stage,
    });
    const group = view.element.querySelector(".git-panel-MergeConflictPaths");
    const stageAll = group.querySelector(".git-panel-StagingView-headerButton");
    expect(group.textContent).toContain("1001 files");
    expect(stageAll.disabled).toBeTrue();
    const resolve = group.querySelector(".git-panel-StagingView-bulkResolveButton");
    resolve.click();
    expect(lumine.commands.canDispatch(resolve, "git-panel:resolve-all-as-ours")).toBeTrue();
    const refreshed = conflicts.map((item) => ({ ...item }));
    await flushViews(() => view.update({ ...view.props, mergeConflicts: refreshed }));
    expect(lumine.commands.canDispatch(resolve, "git-panel:resolve-all-as-ours")).toBeFalse();
    await lumine.commands.dispatch(resolve, "git-panel:resolve-all-as-ours");
    expect(resolveAsOurs).not.toHaveBeenCalled();
    await flushViews(() =>
      progress.reportDiskMarkerCount(path.join(directory, conflicts[1000].filePath), 0),
    );
    expect(stageAll.disabled).toBeFalse();
    stageAll.click();
    expect(stage).toHaveBeenCalledOnceWith(
      conflicts.map((item) => item.filePath),
      "unstaged",
    );
  });

  it("keeps every row's DOM identity and renders only changed selections", async () => {
    await createView();
    const before = Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"));
    const render = spyOn(FilePatchListItemView.prototype, "render").and.callThrough();
    const renderList = spyOn(view, "render").and.callThrough();
    await flushViews(() => view.selectNext());
    expect(render.calls.count()).toBeLessThanOrEqual(2);
    expect(Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"))).toEqual(
      before,
    );
    expect(
      view.element.querySelectorAll(".git-panel-FilePatchListView-item.is-selected").length,
    ).toBe(1);
    expect(renderList).not.toHaveBeenCalled();
    render.calls.reset();
    await flushViews(() => view.selectNext());
    expect(render.calls.count()).toBe(2);
  });

  it("reveals the active staging list for navigation at its boundary", async () => {
    await createView(1);
    await flushViews(() => view.selectFirst());
    const reveal = spyOn(lumine.scrollbars, "reveal");
    await flushViews(() => view.selectPrevious());
    const list = view.listRefs.get(view.state.selection.getActiveListKey()).getOr(null);
    expect(list?.classList.contains("git-panel-StagingView-list")).toBe(true);
    expect(reveal).toHaveBeenCalledWith(list);
    reveal.calls.reset();
    view.element.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
    expect(reveal).not.toHaveBeenCalled();
  });

  it("tracks refreshed row objects without replacing their keyed DOM", async () => {
    const changes = await createView(2);
    const oldRows = Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"));
    const refreshed = changes.map((change) => ({ ...change }));
    await flushViews(() => view.update({ ...view.props, unstagedChanges: refreshed }));
    expect(Array.from(view.element.querySelectorAll(".git-panel-FilePatchListView-item"))).toEqual(
      oldRows,
    );
    expect(view.listElementsByItem.get(refreshed[0])).toBe(oldRows[0]);
    expect(view.listElementsByItem.get(refreshed[1])).toBe(oldRows[1]);
  });

  it("settles a selection update when its view is destroyed before the frame", async () => {
    await createView(2);
    const pending = view.selectNext();
    await view.destroy();
    await flushViews(() => pending);
    expect(view.destroyed).toBe(true);
    expect(view.element.isConnected).toBe(false);
  });

  it("selects a native context-menu event without a synthetic event API", async () => {
    const changes = await createView(2);
    const row = view.listElementsByItem.get(changes[1]);
    const event = {
      target: row,
      type: "contextmenu",
      shiftKey: false,
      stopPropagation: jasmine.createSpy("stop native context menu"),
    };
    await flushViews(() => view.contextMenuOnItem(event, changes[1]));
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(view.state.selection.getHeadItem()).toBe(changes[1]);
    await view.destroy();
  });

  it("replays only the latest context menu and cancels pending work on destruction", async () => {
    const changes = await createView(3);
    const contextMenu = (index) =>
      view.contextMenuOnItem(
        {
          target: view.listElementsByItem.get(changes[index]),
          type: "contextmenu",
          clientX: index,
          stopPropagation() {},
        },
        changes[index],
      );
    const menu = jasmine.createSpy("list context menu");
    view.listElementsByItem.get(changes[1]).parentNode.addEventListener("contextmenu", menu);
    await contextMenu(1);
    await contextMenu(2);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(menu).toHaveBeenCalledTimes(1);
    expect(menu.calls.first().args[0].clientX).toBe(2);
    await contextMenu(1);
    expect(view.contextMenuFrame.pending).toBeTrue();
    await view.destroy();
    expect(view.contextMenuFrame.pending).toBeFalse();
  });
});
