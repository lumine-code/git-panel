/** @babel */
import path from "node:path";
import PatchDocument from "../lib/models/patch-document.js";
import StagingView from "../lib/views/staging-view.js";
import { flushViews } from "./helpers/etch.js";

describe("staging selection across asynchronous refreshes", () => {
  const workingDirectoryPath = path.join(import.meta.dirname, "staging-selection-refresh-spec");
  let view;
  let activeItem;

  beforeEach(() => {
    // didMount() must finish before a test introduces a pending workspace sync.
    activeItem = spyOn(lumine.workspace.getCenter(), "getActivePaneItem").and.returnValue(null);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  function changesFor(...filePaths) {
    return filePaths.map((filePath) => ({ filePath, status: "modified" }));
  }

  async function createView(stagedChanges = []) {
    const unstagedChanges = changesFor("a.txt", "b.txt", "c.txt", "d.txt", "e.txt");
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath,
      unstagedChanges,
      stagedChanges,
      mergeConflicts: [],
      hasUndoHistory: false,
    });
    jasmine.attachToDOM(view.element);
    await flushViews(async () => {});
    spyOn(view, "showFilePatchItem");
    return unstagedChanges;
  }

  async function click(item, modifiers = {}) {
    const row = view.listElementsByItem.get(item);
    await flushViews(() => {
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ...modifiers }));
      row.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, ...modifiers }));
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, ...modifiers }));
    });
  }

  function selectedPaths(listKey = "unstaged") {
    return Array.from(
      view.element.querySelectorAll(
        `.git-panel-StagingView-${listKey} .is-selected .git-panel-FilePatchListView-path`,
      ),
      (element) => element.textContent,
    );
  }

  async function refreshLists(lists = {}) {
    const unstagedChanges = lists.unstagedChanges ?? view.props.unstagedChanges;
    const stagedChanges = lists.stagedChanges ?? view.props.stagedChanges;
    const refreshed = {
      unstagedChanges: unstagedChanges.map((change) => ({ ...change })),
      stagedChanges: stagedChanges.map((change) => ({ ...change })),
    };
    await flushViews(() => view.update({ ...view.props, ...refreshed }));
    return refreshed;
  }

  function patchItem(filePath, stagingStatus = "unstaged") {
    return {
      isFilePatchItem: () => true,
      getWorkingDirectory: () => workingDirectoryPath,
      getFilePath: () => filePath,
      getStagingStatus: () => stagingStatus,
    };
  }

  function pendingWorkspaceItem() {
    let resolve;
    const hydrated = new Promise((resolveHydrated) => {
      resolve = resolveHydrated;
    });
    const item = { whenHydrated: jasmine.createSpy("whenHydrated").and.returnValue(hydrated) };
    activeItem.and.returnValue(item);
    return { item, resolve };
  }

  it("tracks removal of one side of a file without dropping a newer manual selection", async () => {
    const staged = changesFor("b.txt");
    const changes = await createView(staged);
    const directory = workingDirectoryPath.replaceAll("\\", "/") + "/";
    const entries = [
      { relPath: "a.txt", stagingStatus: "unstaged" },
      { relPath: "b.txt", stagingStatus: "unstaged" },
      { relPath: "b.txt", stagingStatus: "staged" },
    ];
    let document = PatchDocument.selection(directory, entries);
    const item = {
      getWorkingDirectory: () => directory,
      getDocument: () => document,
      isFilePatchItem: () => document.kind === "file",
      getFilePath: () => document.relPath,
      getStagingStatus: () => document.stagingStatus,
    };
    activeItem.and.returnValue({ whenHydrated: async () => item });
    await flushViews(() => view.syncWithWorkspace());
    expect(view.state.selection.getSelectedCount()).toBe(3);
    const initial = document;
    document = PatchDocument.selection(directory, entries.slice(1));
    await flushViews(() => view.syncWithWorkspace(initial.getURI()));
    expect(selectedPaths()).toEqual(["b.txt"]);
    expect(selectedPaths("staged")).toEqual(["b.txt"]);
    const pair = document;
    document = PatchDocument.file(directory, "b.txt", "staged");
    await flushViews(() => view.syncWithWorkspace(pair.getURI()));
    expect(selectedPaths()).toEqual([]);
    expect(selectedPaths("staged")).toEqual(["b.txt"]);
    await click(changes[4], process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true });
    await flushViews(() => view.syncWithWorkspace(pair.getURI()));
    expect(selectedPaths()).toEqual(["e.txt"]);
    expect(selectedPaths("staged")).toEqual(["b.txt"]);
  });

  it("follows center editors and path changes without moving focus or opening a diff", async () => {
    activeItem.and.callThrough();
    jasmine.attachToDOM(lumine.workspace.getElement());
    await createView(changesFor("staged.txt"));
    const pane = lumine.workspace.getCenter().getActivePane();
    const first = await lumine.workspace.open();
    await flushViews(() => first.getBuffer().setPath(path.join(workingDirectoryPath, "c.txt")));
    expect(selectedPaths()).toEqual(["c.txt"]);
    const second = await lumine.workspace.open();
    await flushViews(() =>
      second.getBuffer().setPath(path.join(workingDirectoryPath, "staged.txt")),
    );
    expect(selectedPaths("staged")).toEqual(["staged.txt"]);
    await flushViews(() => pane.activateItem(first));
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(first.getElement().contains(document.activeElement)).toBeTrue();
    await flushViews(() => second.getBuffer().setPath(path.join(workingDirectoryPath, "d.txt")));
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("follows the remaining editor and clears the row when the last editor closes", async () => {
    activeItem.and.callThrough();
    jasmine.attachToDOM(lumine.workspace.getElement());
    await createView(changesFor("staged.txt"));
    const pane = lumine.workspace.getCenter().getActivePane();
    expect(view.state.selection.getSelectedCount()).toBe(0);
    const first = await lumine.workspace.open();
    await flushViews(() =>
      first.getBuffer().setPath(path.join(workingDirectoryPath, "staged.txt")),
    );
    const second = await lumine.workspace.open();
    await flushViews(() => second.getBuffer().setPath(path.join(workingDirectoryPath, "b.txt")));
    expect(selectedPaths()).toEqual(["b.txt"]);
    await flushViews(() => pane.destroyItem(second));
    expect(selectedPaths("staged")).toEqual(["staged.txt"]);
    await flushViews(() => pane.destroyItem(first));
    expect(pane.getActiveItem()).toBeFalsy();
    expect(view.element.querySelectorAll(".is-selected")).toHaveSize(0);
    await refreshLists();
    expect(view.state.selection.getSelectedCount()).toBe(0);
    expect(view.canShowSelection()).toBeFalse();
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("follows both sides of one file through refresh, tab switches and closing", async () => {
    const file = { getPath: () => path.join(workingDirectoryPath, "c.txt") };
    activeItem.and.returnValue(file);
    await createView(changesFor("c.txt", "other.txt"));
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(selectedPaths("staged")).toEqual(["c.txt"]);
    expect(view.state.selection.getSingleListKey()).toBeNull();
    expect(view.selectedDocument().entries).toEqual([
      { relPath: "c.txt", stagingStatus: "unstaged" },
      { relPath: "c.txt", stagingStatus: "staged" },
    ]);
    await refreshLists();
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "other.txt") });
    await flushViews(() => view.syncWithWorkspace());
    expect(selectedPaths()).toEqual([]);
    expect(selectedPaths("staged")).toEqual(["other.txt"]);
    await flushViews(() => view.quietlySelectItem("c.txt", "staged"));
    activeItem.and.returnValue(file);
    await flushViews(() => view.syncWithWorkspace());
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(selectedPaths("staged")).toEqual(["c.txt"]);
    expect(view.state.selection.getActiveListKey()).toBe("staged");
    activeItem.and.returnValue(null);
    await flushViews(() => view.syncWithWorkspace());
    expect(view.state.selection.getSelectedCount()).toBe(0);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("tracks the second side appearing and disappearing while the editor stays active", async () => {
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "c.txt") });
    await createView();
    await refreshLists({ stagedChanges: changesFor("c.txt") });
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(selectedPaths("staged")).toEqual(["c.txt"]);
    await refreshLists({ stagedChanges: [] });
    expect(selectedPaths()).toEqual(["c.txt"]);
    expect(selectedPaths("staged")).toEqual([]);
    await refreshLists({ stagedChanges: changesFor("c.txt") });
    await refreshLists({ unstagedChanges: changesFor("b.txt") });
    expect(selectedPaths()).toEqual([]);
    expect(selectedPaths("staged")).toEqual(["c.txt"]);
    await refreshLists({ unstagedChanges: changesFor("c.txt") });
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "clean.txt") });
    await flushViews(() => view.syncWithWorkspace());
    expect(view.state.selection.getSelectedCount()).toBe(0);
  });

  it("preserves a manually selected pair for the same path", async () => {
    const staged = changesFor("b.txt");
    const changes = await createView(staged);
    await click(changes[1]);
    await click(staged[0], process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true });
    await refreshLists();
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "e.txt") });
    await flushViews(() => view.syncWithWorkspace());
    expect(selectedPaths()).toEqual(["b.txt"]);
    expect(selectedPaths("staged")).toEqual(["b.txt"]);
  });

  it("reveals both matching rows when they are on different pages", async () => {
    await createView();
    const files = Array.from({ length: 1010 }, (_, i) => `row-${i}.txt`);
    await refreshLists({
      unstagedChanges: changesFor(...files),
      stagedChanges: changesFor(...files.slice().reverse()),
    });
    for (const key of ["unstaged", "staged"]) {
      view.listRefs.get(key).get().style.cssText = "height:140px;width:300px;overflow:auto";
    }
    for (const file of [files[1007], files[2], files[550]]) {
      activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, file) });
      await flushViews(() => view.syncWithWorkspace());
      for (const key of ["unstaged", "staged"]) {
        expect(selectedPaths(key)).toEqual([file]);
        const list = view.listRefs.get(key).get();
        const row = list.querySelector(".is-selected").getBoundingClientRect();
        const viewport = list.getBoundingClientRect();
        expect(row.top).toBeGreaterThanOrEqual(viewport.top - 1);
        expect(row.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
      }
    }
  });

  it("keeps a manual range when a different editor becomes active", async () => {
    const changes = await createView();
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "e.txt") });
    await flushViews(() => view.syncWithWorkspace());
    await refreshLists();
    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);
    activeItem.and.returnValue(null);
    await flushViews(() => view.syncWithWorkspace());
    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);
  });

  it("only scrolls the active editor's row into view when needed, including across pages", async () => {
    await createView();
    const files = Array.from({ length: 1010 }, (_, i) => `row-${i}.txt`);
    await refreshLists({ unstagedChanges: changesFor(...files) });
    const list = view.listRefs.get("unstaged").get();
    list.style.cssText = "height:140px;width:300px;overflow:auto";
    const activate = (index) => {
      activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, files[index]) });
      return flushViews(() => view.syncWithWorkspace());
    };
    await activate(1);
    expect(list.scrollTop).toBe(0);
    await activate(995);
    const offset = list.scrollTop;
    expect(offset).toBeGreaterThan(0);
    await activate(994);
    expect(list.scrollTop).toBe(offset);
    await activate(1001);
    expect(selectedPaths()).toEqual([files[1001]]);
    const row = list.querySelector(".is-selected").getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    // Chromium rounds the scroll offset to a physical pixel.
    expect(row.top).toBeGreaterThanOrEqual(viewport.top - 1);
    expect(row.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
  });

  it("follows a newly changed file across the index and ignores unrelated status refreshes", async () => {
    const relative = path.join("folder", "new.txt");
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, relative) });
    await createView();
    expect(view.state.selection.getSelectedCount()).toBe(0);
    await refreshLists({ unstagedChanges: changesFor("a.txt", "b.txt", relative) });
    expect(view.state.selection.getHeadItem().filePath).toBe(relative);
    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt"),
      stagedChanges: changesFor(relative),
    });
    expect(view.state.selection.getActiveListKey()).toBe("staged");
    await flushViews(() => view.quietlySelectItem("b.txt", "unstaged"));
    await refreshLists();
    expect(selectedPaths()).toEqual(["b.txt"]);
  });

  it("clears either section for a clean editor and resumes selection on the next change", async () => {
    await createView(changesFor("staged.txt"));
    for (const [file, side] of [
      ["c.txt", "unstaged"],
      ["staged.txt", "staged"],
    ]) {
      await flushViews(() => view.quietlySelectItem(file, side));
      activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "clean.txt") });
      await flushViews(() => view.syncWithWorkspace());
      expect(view.element.querySelectorAll(".is-selected")).toHaveSize(0);
      expect(view.state.selection.getHeadItem()).toBeNull();
      expect(view.canShowSelection()).toBeFalse();
      await refreshLists();
      expect(view.state.selection.getSelectedCount()).toBe(0);
      activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, file) });
      await flushViews(() => view.syncWithWorkspace());
      expect(selectedPaths(side)).toEqual([file]);
    }
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("clears the active file when its last change disappears without revealing another row", async () => {
    activeItem.and.returnValue({ getPath: () => path.join(workingDirectoryPath, "b.txt") });
    await createView();
    expect(selectedPaths()).toEqual(["b.txt"]);
    const reveal = spyOn(view, "revealItem").and.callThrough();
    await refreshLists({ unstagedChanges: changesFor("a.txt", "c.txt") });
    expect(selectedPaths()).toEqual([]);
    expect(reveal).not.toHaveBeenCalled();
    await flushViews(() => view.selectNext());
    expect(selectedPaths()).toEqual(["a.txt"]);
    await refreshLists();
    expect(selectedPaths()).toEqual(["a.txt"]);
  });

  it("leaves selection alone for external and untitled editors", async () => {
    await createView();
    await flushViews(() => view.quietlySelectItem("d.txt", "unstaged"));
    for (const location of [path.join(workingDirectoryPath + "-other", "b.txt"), undefined]) {
      activeItem.and.returnValue({ getPath: () => location });
      await flushViews(() => view.syncWithWorkspace());
      expect(selectedPaths()).toEqual(["d.txt"]);
    }
  });

  it("keeps a shift-click range selected when status returns fresh row objects", async () => {
    const changes = await createView();
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);

    const refreshed = await refreshLists();

    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(view.state.selection.getHeadItem()).toBe(refreshed.unstagedChanges[3]);
    expect(view.state.selection.getSelectedCount()).toBe(3);
  });

  it("retains the range anchor and head through repeated refreshes", async () => {
    const changes = await createView();
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    await refreshLists();
    const refreshed = await refreshLists();
    expect(view.state.selection.getHeadItem()).toBe(refreshed.unstagedChanges[3]);

    await click(refreshed.unstagedChanges[4], { shiftKey: true });

    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt", "e.txt"]);
    expect(view.state.selection.getHeadItem()).toBe(refreshed.unstagedChanges[4]);
  });

  it("preserves disconnected primary-modifier selections and subsequent removal", async () => {
    const changes = await createView();
    const primaryModifier = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
    await click(changes[1]);
    await click(changes[4], primaryModifier);
    expect(selectedPaths()).toEqual(["b.txt", "e.txt"]);

    const refreshed = await refreshLists();
    expect(selectedPaths()).toEqual(["b.txt", "e.txt"]);
    expect(view.state.selection.getHeadItem()).toBe(refreshed.unstagedChanges[4]);

    await click(refreshed.unstagedChanges[4], primaryModifier);
    await refreshLists();
    expect(selectedPaths()).toEqual(["b.txt"]);
  });

  it("keeps surviving selected files without selecting inserted replacement rows", async () => {
    const changes = await createView();
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });

    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt", "inserted.txt", "d.txt", "e.txt"),
    });
    expect(selectedPaths()).toEqual(["b.txt", "d.txt"]);

    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt", "inserted.txt", "replacement.txt", "e.txt"),
    });
    expect(selectedPaths()).toEqual(["b.txt"]);
  });

  it("preserves a range across lists when staged and unstaged paths overlap", async () => {
    const staged = changesFor("a.txt", "b.txt", "c.txt", "d.txt");
    const unstaged = await createView(staged);
    await click(unstaged[1]);
    await click(unstaged[3], { shiftKey: true });
    await click(staged[1], { shiftKey: true });

    await refreshLists();
    expect(view.state.selection.getActiveListKey()).toBe("staged");
    expect(selectedPaths("staged")).toEqual(["a.txt", "b.txt"]);
    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt", "e.txt"]);
    activeItem.and.returnValue({ whenHydrated: () => Promise.resolve(patchItem("b.txt")) });
    await flushViews(() => view.syncWithWorkspace());
    expect(view.state.selection.getSelectedCount()).toBe(6);
    await click(view.props.unstagedChanges[2], { shiftKey: true });
    expect(selectedPaths()).toEqual(["b.txt", "c.txt"]);
    expect(selectedPaths("staged")).toEqual([]);
    await click(view.props.stagedChanges[1], { shiftKey: true });
    expect(selectedPaths("staged")).toEqual(["a.txt", "b.txt"]);
  });

  it("ignores workspace hydration that completes after a newer shift-click selection", async () => {
    const changes = await createView();
    const pending = pendingWorkspaceItem();
    const sync = view.syncWithWorkspace();
    expect(pending.item.whenHydrated).toHaveBeenCalled();

    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    await flushViews(() => {
      pending.resolve(patchItem("a.txt"));
      return sync;
    });

    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(view.state.selection.getHeadItem()).toBe(changes[3]);
  });

  it("ignores hydration from a pane item that is no longer active", async () => {
    await createView();
    const pending = pendingWorkspaceItem();
    const staleSync = view.syncWithWorkspace();
    const current = {
      whenHydrated: () => Promise.resolve(patchItem("a.txt")),
    };
    activeItem.and.returnValue(current);
    await flushViews(() => view.syncWithWorkspace());
    expect(selectedPaths()).toEqual(["a.txt"]);

    await flushViews(() => {
      pending.resolve(patchItem("b.txt"));
      return staleSync;
    });

    expect(selectedPaths()).toEqual(["a.txt"]);
  });

  it("keeps the range when a pending diff activates after the user extends its selection", async () => {
    const changes = await createView();
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    activeItem.and.returnValue({ whenHydrated: () => Promise.resolve(patchItem("b.txt")) });

    await flushViews(() => view.syncWithWorkspace());

    expect(selectedPaths()).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(view.state.selection.getHeadItem()).toBe(changes[3]);
  });

  it("ignores hydration after switching the staging view to another working directory", async () => {
    await createView();
    const pending = pendingWorkspaceItem();
    const sync = view.syncWithWorkspace();
    await flushViews(() =>
      view.update({
        ...view.props,
        workingDirectoryPath: `${workingDirectoryPath}-other`,
      }),
    );
    await flushViews(() => {
      pending.resolve(patchItem("b.txt"));
      return sync;
    });

    expect(selectedPaths()).toEqual(["a.txt"]);
  });

  it("does not select a hydrated workspace item after the staging view is destroyed", async () => {
    await createView();
    const pending = pendingWorkspaceItem();
    const sync = view.syncWithWorkspace();
    const quietlySelectItem = spyOn(view, "quietlySelectItem").and.callThrough();
    const destroyedView = view;
    await view.destroy();
    view = null;

    await flushViews(() => {
      pending.resolve(patchItem("b.txt"));
      return sync;
    });

    expect(quietlySelectItem).not.toHaveBeenCalled();
    expect(destroyedView.destroyed).toBe(true);
    expect(destroyedView.element.isConnected).toBe(false);
  });
});
