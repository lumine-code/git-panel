import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import PatchDocument from "../../lib/models/patch-document.js";
import StagingView from "../../lib/views/staging-view.js";
import { flushViews } from "../helpers/etch.js";

describe("staging selection across asynchronous refreshes", () => {
  const workingDirectoryPath = path.join(import.meta.dirname, "staging-selection-refresh-spec");
  let view;
  let activeItem;

  beforeEach((t) => {
    // didMount() must finish before a test introduces a pending workspace sync.
    activeItem = t.mock.method(lumine.workspace.getCenter(), "getActivePaneItem", () => null);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  function changesFor(...filePaths) {
    return filePaths.map((filePath) => ({ filePath, status: "modified" }));
  }

  async function createView(t, stagedChanges = []) {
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
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
    t.mock.method(view, "showFilePatchItem", () => {});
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

  function pendingWorkspaceItem(t) {
    let resolve;
    const hydrated = new Promise((resolveHydrated) => {
      resolve = resolveHydrated;
    });
    const item = {
      whenHydrated: t.mock.fn(() => hydrated),
    };
    const mockResult = item;
    activeItem.mock.mockImplementation(() => mockResult);
    return { item, resolve };
  }

  it("tracks removal of one side of a file without dropping a newer manual selection", async (t) => {
    const staged = changesFor("b.txt");
    const changes = await createView(t, staged);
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
    const mockResult2 = { whenHydrated: async () => item };
    activeItem.mock.mockImplementation(() => mockResult2);
    await flushViews(() => view.syncWithWorkspace());
    assert.equal(view.state.selection.getSelectedCount(), 3);
    const initial = document;
    document = PatchDocument.selection(directory, entries.slice(1));
    await flushViews(() => view.syncWithWorkspace(initial.getURI()));
    assert.deepEqual(selectedPaths(), ["b.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["b.txt"]);
    const pair = document;
    document = PatchDocument.file(directory, "b.txt", "staged");
    await flushViews(() => view.syncWithWorkspace(pair.getURI()));
    assert.deepEqual(selectedPaths(), []);
    assert.deepEqual(selectedPaths("staged"), ["b.txt"]);
    await click(changes[4], process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true });
    await flushViews(() => view.syncWithWorkspace(pair.getURI()));
    assert.deepEqual(selectedPaths(), ["e.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["b.txt"]);
  });

  it("follows center editors and path changes without moving focus or opening a diff", async (t) => {
    activeItem.mock?.restore();
    globalThis.attachToDOM(lumine.workspace.getElement());
    await createView(t, changesFor("staged.txt"));
    const pane = lumine.workspace.getCenter().getActivePane();
    const first = await lumine.workspace.open();
    await flushViews(() => first.getBuffer().setPath(path.join(workingDirectoryPath, "c.txt")));
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    const second = await lumine.workspace.open();
    await flushViews(() =>
      second.getBuffer().setPath(path.join(workingDirectoryPath, "staged.txt")),
    );
    assert.deepEqual(selectedPaths("staged"), ["staged.txt"]);
    await flushViews(() => pane.activateItem(first));
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.equal(first.getElement().contains(document.activeElement), true);
    await flushViews(() => second.getBuffer().setPath(path.join(workingDirectoryPath, "d.txt")));
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("follows the remaining editor and clears the row when the last editor closes", async (t) => {
    activeItem.mock?.restore();
    globalThis.attachToDOM(lumine.workspace.getElement());
    await createView(t, changesFor("staged.txt"));
    const pane = lumine.workspace.getCenter().getActivePane();
    assert.equal(view.state.selection.getSelectedCount(), 0);
    const first = await lumine.workspace.open();
    await flushViews(() =>
      first.getBuffer().setPath(path.join(workingDirectoryPath, "staged.txt")),
    );
    const second = await lumine.workspace.open();
    await flushViews(() => second.getBuffer().setPath(path.join(workingDirectoryPath, "b.txt")));
    assert.deepEqual(selectedPaths(), ["b.txt"]);
    await flushViews(() => pane.destroyItem(second));
    assert.deepEqual(selectedPaths("staged"), ["staged.txt"]);
    await flushViews(() => pane.destroyItem(first));
    assert.ok(!pane.getActiveItem());
    assert.equal(view.element.querySelectorAll(".is-selected").length, 0);
    await refreshLists();
    assert.equal(view.state.selection.getSelectedCount(), 0);
    assert.equal(view.canShowSelection(), false);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("follows both sides of one file through refresh, tab switches and closing", async (t) => {
    const file = { getPath: () => path.join(workingDirectoryPath, "c.txt") };
    const mockResult3 = file;
    activeItem.mock.mockImplementation(() => mockResult3);
    await createView(t, changesFor("c.txt", "other.txt"));
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["c.txt"]);
    assert.equal(view.state.selection.getSingleListKey(), null);
    assert.deepEqual(view.selectedDocument().entries, [
      { relPath: "c.txt", stagingStatus: "unstaged" },
      { relPath: "c.txt", stagingStatus: "staged" },
    ]);
    await refreshLists();
    const mockResult4 = { getPath: () => path.join(workingDirectoryPath, "other.txt") };
    activeItem.mock.mockImplementation(() => mockResult4);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(selectedPaths(), []);
    assert.deepEqual(selectedPaths("staged"), ["other.txt"]);
    await flushViews(() => view.quietlySelectItem("c.txt", "staged"));
    const mockResult5 = file;
    activeItem.mock.mockImplementation(() => mockResult5);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["c.txt"]);
    assert.equal(view.state.selection.getActiveListKey(), "staged");
    activeItem.mock.mockImplementation(() => null);
    await flushViews(() => view.syncWithWorkspace());
    assert.equal(view.state.selection.getSelectedCount(), 0);
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("tracks the second side appearing and disappearing while the editor stays active", async (t) => {
    const mockResult6 = { getPath: () => path.join(workingDirectoryPath, "c.txt") };
    activeItem.mock.mockImplementation(() => mockResult6);
    await createView(t);
    await refreshLists({ stagedChanges: changesFor("c.txt") });
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["c.txt"]);
    await refreshLists({ stagedChanges: [] });
    assert.deepEqual(selectedPaths(), ["c.txt"]);
    assert.deepEqual(selectedPaths("staged"), []);
    await refreshLists({ stagedChanges: changesFor("c.txt") });
    await refreshLists({ unstagedChanges: changesFor("b.txt") });
    assert.deepEqual(selectedPaths(), []);
    assert.deepEqual(selectedPaths("staged"), ["c.txt"]);
    await refreshLists({ unstagedChanges: changesFor("c.txt") });
    const mockResult7 = { getPath: () => path.join(workingDirectoryPath, "clean.txt") };
    activeItem.mock.mockImplementation(() => mockResult7);
    await flushViews(() => view.syncWithWorkspace());
    assert.equal(view.state.selection.getSelectedCount(), 0);
  });

  it("preserves a manually selected pair for the same path", async (t) => {
    const staged = changesFor("b.txt");
    const changes = await createView(t, staged);
    await click(changes[1]);
    await click(staged[0], process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true });
    await refreshLists();
    const mockResult8 = { getPath: () => path.join(workingDirectoryPath, "e.txt") };
    activeItem.mock.mockImplementation(() => mockResult8);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(selectedPaths(), ["b.txt"]);
    assert.deepEqual(selectedPaths("staged"), ["b.txt"]);
  });

  it("reveals both matching rows when they are on different pages", async (t) => {
    await createView(t);
    const files = Array.from({ length: 1010 }, (_, i) => `row-${i}.txt`);
    await refreshLists({
      unstagedChanges: changesFor(...files),
      stagedChanges: changesFor(...files.slice().reverse()),
    });
    for (const key of ["unstaged", "staged"]) {
      view.listRefs.get(key).get().style.cssText = "height:140px;width:300px;overflow:auto";
    }
    for (const file of [files[1007], files[2], files[550]]) {
      const mockResult9 = { getPath: () => path.join(workingDirectoryPath, file) };
      activeItem.mock.mockImplementation(() => mockResult9);
      await flushViews(() => view.syncWithWorkspace());
      for (const key of ["unstaged", "staged"]) {
        assert.deepEqual(selectedPaths(key), [file]);
        const list = view.listRefs.get(key).get();
        const row = list.querySelector(".is-selected").getBoundingClientRect();
        const viewport = list.getBoundingClientRect();
        assert.ok(row.top >= viewport.top - 1);
        assert.ok(row.bottom <= viewport.bottom + 1);
      }
    }
  });

  it("keeps background selections current and reveals only the final editor before paint", async (t) => {
    const workspace = lumine.workspace;
    const host = workspace.getElement();
    host.style.cssText = "position:fixed;left:0;top:0;width:900px;height:680px";
    globalThis.attachToDOM(host);
    const panel = (id) => {
      const item = document.createElement("div");
      item.getURI = () => "staging-sample://" + id;
      item.getDefaultLocation = () => "right";
      item.getAllowedLocations = () => ["right"];
      item.copy = () => panel(id);
      return item;
    };
    const dockItem = panel("git");
    const other = panel("other");
    workspace.showDockItem(dockItem);
    const pane = workspace.paneForItem(dockItem);
    const files = Array.from({ length: 1000 }, (_, i) => `row-${i}.txt`);
    view = new StagingView({
      workspace,
      dockItem,
      commands: lumine.commands,
      workingDirectoryPath,
      unstagedChanges: changesFor(...files),
      stagedChanges: [],
    });
    dockItem.appendChild(view.element);
    const { viewport, element: list } = view.lists.get("unstaged");
    list.style.cssText = "height:150px;flex:none;width:240px;overflow:auto";
    await flushViews(async () => {});
    assert.equal(list.clientHeight, 150);
    const follow = (index) => view.followEditor(path.join(workingDirectoryPath, files[index]));
    const reveal = t.mock.method(viewport, "reveal");
    const mount = t.mock.method(viewport, "mount");
    const check = (index) => {
      assert.deepEqual(selectedPaths(), [files[index]]);
      const rect = viewport.elementAt(index).getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      assert.ok(
        rect.height > 0 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1,
        "Current editor row must already be visible",
      );
    };

    pane.activateItem(other);
    const revealBar = t.mock.method(lumine.scrollbars, "reveal");
    follow(0);
    view.selectFirst();
    follow(999);
    view.selectLast();
    assert.equal(revealBar.mock.callCount(), 0);
    revealBar.mock.restore();
    follow(350);
    follow(900);
    assert.deepEqual(view.getSelectedItemFilePaths(), [files[900]]);
    assert.equal(reveal.mock.callCount(), 0);
    assert.equal(mount.mock.callCount(), 0);
    pane.activateItem(dockItem);
    follow(650);
    check(650);
    await Promise.resolve();
    check(650);
    assert.deepEqual(globalThis.callArgs(reveal), [[650]]);

    const dock = workspace.getRightDock();
    dock.hide();
    follow(800);
    follow(250);
    dock.show();
    await Promise.resolve();
    check(250);
    await new Promise(requestAnimationFrame);
    check(250);
    assert.deepEqual(globalThis.callArgs(reveal), [[650], [250]]);

    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    pane.activateItem(other);
    pane.activateItem(dockItem);
    await Promise.resolve();
    assert.equal(list.scrollTop, 0, "A dock toggle must respect manual scrolling");
    assert.deepEqual(globalThis.callArgs(reveal), [[650], [250]]);
    pane.activateItem(other);
    follow(900);
    pane.activateItem(dockItem);
    await view.destroy();
    assert.equal(reveal.mock.callCount(), 2, "Unloading cancels pending reveals");
  });

  it("keeps a manual range when a different editor becomes active", async (t) => {
    const changes = await createView(t);
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    const mockResult10 = { getPath: () => path.join(workingDirectoryPath, "e.txt") };
    activeItem.mock.mockImplementation(() => mockResult10);
    await flushViews(() => view.syncWithWorkspace());
    await refreshLists();
    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);
    activeItem.mock.mockImplementation(() => null);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);
  });

  it("uses the viewport path indexes when switching files beyond both mounted windows", async (t) => {
    await createView(t);
    const files = Array.from({ length: 1200 }, (_, i) => `row-${i}.txt`);
    const unstagedChanges = changesFor(...files);
    const stagedChanges = changesFor(...files.slice(1));
    let reads = 0;
    for (const list of [unstagedChanges, stagedChanges]) {
      const { filePath } = list[600];
      Object.defineProperty(list[600], "filePath", {
        get() {
          reads++;
          return filePath;
        },
      });
    }
    await flushViews(() => view.update({ ...view.props, unstagedChanges, stagedChanges }));
    reads = 0;
    const file = files.at(-1);
    await flushViews(() => view.followEditor(path.join(workingDirectoryPath, file)));
    assert.deepEqual(selectedPaths(), [file]);
    assert.deepEqual(selectedPaths("staged"), [file]);
    await flushViews(() => view.quietlySelectItem(file, "staged"));
    assert.deepEqual(selectedPaths(), []);
    assert.deepEqual(selectedPaths("staged"), [file]);
    await flushViews(() => view.followEditor(path.join(workingDirectoryPath, "clean.txt")));
    assert.equal(view.state.selection.getSelectedCount(), 0);
    const document = PatchDocument.selection(workingDirectoryPath, [
      { relPath: file, stagingStatus: "staged" },
      { relPath: "gone.txt", stagingStatus: "staged" },
      { relPath: file, stagingStatus: "unstaged" },
    ]);
    const item = {
      whenHydrated: async () => ({
        getWorkingDirectory: () => workingDirectoryPath,
        getDocument: () => document,
      }),
    };
    activeItem.mock.mockImplementation(() => item);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(
      [...view.state.selection.getSelectedItems()],
      [unstagedChanges.at(-1), stagedChanges.at(-1)],
    );
    assert.equal(reads, 0);
  });

  it("follows a new row before a pending status update rebinds the viewport", async (t) => {
    await createView(t, changesFor("old.txt"));
    const stagedChanges = changesFor("inserted.txt", "old.txt");
    const update = view.update({ ...view.props, stagedChanges });
    const follow = view.followEditor(path.join(workingDirectoryPath, "inserted.txt"));
    await flushViews(() => Promise.all([update, follow]));
    assert.deepEqual(selectedPaths("staged"), ["inserted.txt"]);
    assert.equal(view.state.selection.getHeadItem(), stagedChanges[0]);
  });

  it("only scrolls the active editor's row into view when needed, including across pages", async (t) => {
    await createView(t);
    const files = Array.from({ length: 1010 }, (_, i) => `row-${i}.txt`);
    await refreshLists({ unstagedChanges: changesFor(...files) });
    const list = view.listRefs.get("unstaged").get();
    list.style.cssText = "height:140px;width:300px;overflow:auto";
    const activate = (index) => {
      const mockResult11 = { getPath: () => path.join(workingDirectoryPath, files[index]) };
      activeItem.mock.mockImplementation(() => mockResult11);
      return flushViews(() => view.syncWithWorkspace());
    };
    await activate(1);
    assert.equal(list.scrollTop, 0);
    await activate(995);
    const offset = list.scrollTop;
    assert.ok(offset > 0);
    await activate(994);
    assert.equal(list.scrollTop, offset);
    await activate(1001);
    assert.deepEqual(selectedPaths(), [files[1001]]);
    const row = list.querySelector(".is-selected").getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    // Chromium rounds the scroll offset to a physical pixel.
    assert.ok(row.top >= viewport.top - 1);
    assert.ok(row.bottom <= viewport.bottom + 1);
  });

  it("follows a newly changed file across the index and ignores unrelated status refreshes", async (t) => {
    const relative = path.join("folder", "new.txt");
    const mockResult12 = { getPath: () => path.join(workingDirectoryPath, relative) };
    activeItem.mock.mockImplementation(() => mockResult12);
    await createView(t);
    assert.equal(view.state.selection.getSelectedCount(), 0);
    await refreshLists({ unstagedChanges: changesFor("a.txt", "b.txt", relative) });
    assert.equal(view.state.selection.getHeadItem().filePath, relative);
    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt"),
      stagedChanges: changesFor(relative),
    });
    assert.equal(view.state.selection.getActiveListKey(), "staged");
    await flushViews(() => view.quietlySelectItem("b.txt", "unstaged"));
    await refreshLists();
    assert.deepEqual(selectedPaths(), ["b.txt"]);
  });

  it("clears either section for a clean editor and resumes selection on the next change", async (t) => {
    await createView(t, changesFor("staged.txt"));
    for (const [file, side] of [
      ["c.txt", "unstaged"],
      ["staged.txt", "staged"],
    ]) {
      await flushViews(() => view.quietlySelectItem(file, side));
      const mockResult13 = { getPath: () => path.join(workingDirectoryPath, "clean.txt") };
      activeItem.mock.mockImplementation(() => mockResult13);
      await flushViews(() => view.syncWithWorkspace());
      assert.equal(view.element.querySelectorAll(".is-selected").length, 0);
      assert.equal(view.state.selection.getHeadItem(), null);
      assert.equal(view.canShowSelection(), false);
      await refreshLists();
      assert.equal(view.state.selection.getSelectedCount(), 0);
      const mockResult14 = { getPath: () => path.join(workingDirectoryPath, file) };
      activeItem.mock.mockImplementation(() => mockResult14);
      await flushViews(() => view.syncWithWorkspace());
      assert.deepEqual(selectedPaths(side), [file]);
    }
    assert.equal(view.showFilePatchItem.mock.callCount(), 0);
  });

  it("clears the active file when its last change disappears without revealing another row", async (t) => {
    const mockResult15 = { getPath: () => path.join(workingDirectoryPath, "b.txt") };
    activeItem.mock.mockImplementation(() => mockResult15);
    await createView(t);
    assert.deepEqual(selectedPaths(), ["b.txt"]);
    const reveal = t.mock.method(view, "revealItem");
    await refreshLists({ unstagedChanges: changesFor("a.txt", "c.txt") });
    assert.deepEqual(selectedPaths(), []);
    assert.equal(reveal.mock.callCount(), 0);
    await flushViews(() => view.selectNext());
    assert.deepEqual(selectedPaths(), ["a.txt"]);
    await refreshLists();
    assert.deepEqual(selectedPaths(), ["a.txt"]);
  });

  it("leaves selection alone for external and untitled editors", async (t) => {
    await createView(t);
    await flushViews(() => view.quietlySelectItem("d.txt", "unstaged"));
    for (const location of [path.join(workingDirectoryPath + "-other", "b.txt"), undefined]) {
      const mockResult16 = { getPath: () => location };
      activeItem.mock.mockImplementation(() => mockResult16);
      await flushViews(() => view.syncWithWorkspace());
      assert.deepEqual(selectedPaths(), ["d.txt"]);
    }
  });

  it("keeps a shift-click range selected when status returns fresh row objects", async (t) => {
    const changes = await createView(t);
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);

    const refreshed = await refreshLists();

    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);
    assert.equal(view.state.selection.getHeadItem(), refreshed.unstagedChanges[3]);
    assert.equal(view.state.selection.getSelectedCount(), 3);
  });

  it("retains the range anchor and head through repeated refreshes", async (t) => {
    const changes = await createView(t);
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    await refreshLists();
    const refreshed = await refreshLists();
    assert.equal(view.state.selection.getHeadItem(), refreshed.unstagedChanges[3]);

    await click(refreshed.unstagedChanges[4], { shiftKey: true });

    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt", "e.txt"]);
    assert.equal(view.state.selection.getHeadItem(), refreshed.unstagedChanges[4]);
  });

  it("preserves disconnected primary-modifier selections and subsequent removal", async (t) => {
    const changes = await createView(t);
    const primaryModifier = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
    await click(changes[1]);
    await click(changes[4], primaryModifier);
    assert.deepEqual(selectedPaths(), ["b.txt", "e.txt"]);

    const refreshed = await refreshLists();
    assert.deepEqual(selectedPaths(), ["b.txt", "e.txt"]);
    assert.equal(view.state.selection.getHeadItem(), refreshed.unstagedChanges[4]);

    await click(refreshed.unstagedChanges[4], primaryModifier);
    await refreshLists();
    assert.deepEqual(selectedPaths(), ["b.txt"]);
  });

  it("keeps surviving selected files without selecting inserted replacement rows", async (t) => {
    const changes = await createView(t);
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });

    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt", "inserted.txt", "d.txt", "e.txt"),
    });
    assert.deepEqual(selectedPaths(), ["b.txt", "d.txt"]);

    await refreshLists({
      unstagedChanges: changesFor("a.txt", "b.txt", "inserted.txt", "replacement.txt", "e.txt"),
    });
    assert.deepEqual(selectedPaths(), ["b.txt"]);
  });

  it("preserves a range across lists when staged and unstaged paths overlap", async (t) => {
    const staged = changesFor("a.txt", "b.txt", "c.txt", "d.txt");
    const unstaged = await createView(t, staged);
    await click(unstaged[1]);
    await click(unstaged[3], { shiftKey: true });
    await click(staged[1], { shiftKey: true });

    await refreshLists();
    assert.equal(view.state.selection.getActiveListKey(), "staged");
    assert.deepEqual(selectedPaths("staged"), ["a.txt", "b.txt"]);
    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt", "e.txt"]);
    const mockResult17 = { whenHydrated: () => Promise.resolve(patchItem("b.txt")) };
    activeItem.mock.mockImplementation(() => mockResult17);
    await flushViews(() => view.syncWithWorkspace());
    assert.equal(view.state.selection.getSelectedCount(), 6);
    await click(view.props.unstagedChanges[2], { shiftKey: true });
    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt"]);
    assert.deepEqual(selectedPaths("staged"), []);
    await click(view.props.stagedChanges[1], { shiftKey: true });
    assert.deepEqual(selectedPaths("staged"), ["a.txt", "b.txt"]);
  });

  it("ignores workspace hydration that completes after a newer shift-click selection", async (t) => {
    const changes = await createView(t);
    const pending = pendingWorkspaceItem(t);
    const sync = view.syncWithWorkspace();
    assert.ok(pending.item.whenHydrated.mock.callCount() > 0);

    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    await flushViews(() => {
      pending.resolve(patchItem("a.txt"));
      return sync;
    });

    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);
    assert.equal(view.state.selection.getHeadItem(), changes[3]);
  });

  it("ignores hydration from a pane item that is no longer active", async (t) => {
    await createView(t);
    const pending = pendingWorkspaceItem(t);
    const staleSync = view.syncWithWorkspace();
    const current = {
      whenHydrated: () => Promise.resolve(patchItem("a.txt")),
    };
    const mockResult18 = current;
    activeItem.mock.mockImplementation(() => mockResult18);
    await flushViews(() => view.syncWithWorkspace());
    assert.deepEqual(selectedPaths(), ["a.txt"]);

    await flushViews(() => {
      pending.resolve(patchItem("b.txt"));
      return staleSync;
    });

    assert.deepEqual(selectedPaths(), ["a.txt"]);
  });

  it("keeps the range when a pending diff activates after the user extends its selection", async (t) => {
    const changes = await createView(t);
    await click(changes[1]);
    await click(changes[3], { shiftKey: true });
    const mockResult19 = { whenHydrated: () => Promise.resolve(patchItem("b.txt")) };
    activeItem.mock.mockImplementation(() => mockResult19);

    await flushViews(() => view.syncWithWorkspace());

    assert.deepEqual(selectedPaths(), ["b.txt", "c.txt", "d.txt"]);
    assert.equal(view.state.selection.getHeadItem(), changes[3]);
  });

  it("ignores hydration after switching the staging view to another working directory", async (t) => {
    await createView(t);
    const pending = pendingWorkspaceItem(t);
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

    assert.deepEqual(selectedPaths(), ["a.txt"]);
  });

  it("does not select a hydrated workspace item after the staging view is destroyed", async (t) => {
    await createView(t);
    const pending = pendingWorkspaceItem(t);
    const sync = view.syncWithWorkspace();
    const quietlySelectItem = t.mock.method(view, "quietlySelectItem");
    const destroyedView = view;
    await view.destroy();
    view = null;

    await flushViews(() => {
      pending.resolve(patchItem("b.txt"));
      return sync;
    });

    assert.equal(quietlySelectItem.mock.callCount(), 0);
    assert.equal(destroyedView.destroyed, true);
    assert.equal(destroyedView.element.isConnected, false);
  });
});
