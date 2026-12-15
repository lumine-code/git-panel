/** @babel */
import StagingView from "../lib/views/staging-view.js";
import PatchDocument from "../lib/models/patch-document.js";
import { flushViews } from "./helpers/etch.js";

describe("primary-click list selection", () => {
  const items = ["a", "b", "c", "d", "e"].map((name) => ({ filePath: `${name}.txt` }));

  let view;
  beforeEach(async () => {
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: import.meta.dirname,
      unstagedChanges: items,
      stagedChanges: [{ ...items[0] }, { ...items[1] }],
      attemptFileStageOperation: jasmine.createSpy("stage"),
      discardWorkDirChangesForPaths: jasmine.createSpy("discard").and.resolveTo(),
      openFiles: jasmine.createSpy("open files"),
    });
    jasmine.attachToDOM(view.element);
    await flushViews(() => {});
    view.refRoot.get().focus();
    spyOn(view, "showFilePatchItem");
  });

  afterEach(() => view.destroy());

  function event({ shiftKey = false, primaryModifier = false } = {}) {
    return {
      button: 0,
      ctrlKey: primaryModifier && process.platform !== "darwin",
      metaKey: primaryModifier && process.platform === "darwin",
      shiftKey,
      bubbles: true,
      cancelable: true,
    };
  }

  function mouse(item, type, modifiers) {
    const row = view.listElementsByItem.get(item);
    row.dispatchEvent(new MouseEvent(type, event(modifiers)));
  }

  async function click(item, modifiers) {
    await flushViews(() => {
      for (const type of ["mousedown", "mouseup", "click"]) mouse(item, type, modifiers);
    });
  }

  function selectedItems() {
    return Array.from(view.state.selection.getSelectedItems());
  }

  function drag(row) {
    const dataTransfer = new DataTransfer();
    const options = { bubbles: true, cancelable: true, dataTransfer };
    const started = row.dispatchEvent(new DragEvent("dragstart", options));
    row.dispatchEvent(new DragEvent("dragend", options));
    return { started, descriptor: lumine.workspaceDrops.read(dataTransfer) };
  }

  it("drags the whole selection in list order and cancels without opening a preview", async () => {
    await click(items[4], { primaryModifier: true });
    await click(items[2], { primaryModifier: true });
    mouse(items[2], "mousedown", { primaryModifier: true });
    const { started, descriptor } = drag(view.listElementsByItem.get(items[2]));
    expect(started).toBeTrue();
    expect(descriptor.kind).toBe("paths");
    expect(descriptor.allowedLocations).toEqual(["center"]);
    expect(descriptor.effect).toBe("copy");
    expect(descriptor.items).toEqual(
      [items[0], items[2], items[4]].map(({ filePath }) => ({
        type: "file",
        path: PatchDocument.file(import.meta.dirname, filePath, "unstaged").getURI(),
      })),
    );
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(selectedItems()).toEqual([items[0], items[2], items[4]]);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
    expect(view.props.attemptFileStageOperation).not.toHaveBeenCalled();
    await click(items[4]);
    expect(selectedItems()).toEqual([items[4]]);
    expect(view.showFilePatchItem).toHaveBeenCalledOnceWith(items[4].filePath, "unstaged");
  });

  it("drags an unselected deleted file by its patch URI across a status refresh", async () => {
    await click(items[3], { shiftKey: true });
    const item = view.props.stagedChanges[1];
    const row = view.listElementsByItem.get(item);
    mouse(item, "mousedown");
    await flushViews(() =>
      view.update({
        ...view.props,
        stagedChanges: [{ ...item, status: "deleted" }],
      }),
    );
    const { descriptor } = drag(row);
    expect(descriptor.items).toEqual([
      {
        type: "file",
        path: PatchDocument.file(import.meta.dirname, item.filePath, "staged").getURI(),
      },
    ]);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("rejects a drag after switching repositories between press and drag start", async () => {
    await view.selectAll();
    const refreshed = view.getNextListUpdatePromise();
    const row = view.listElementsByItem.get(items[0]);
    mouse(items[0], "mousedown");
    await flushViews(() => view.update({ ...view.props, workingDirectoryPath: "other" }));
    await refreshed;
    expect(selectedItems()).toEqual([items[0]]);
    const { started, descriptor } = drag(row);
    expect(started).toBeFalse();
    expect(descriptor).toBeNull();
  });

  it("keeps conflicts outside Select All and clears the drag image when destroyed", async () => {
    const conflict = {
      filePath: "merge.txt",
      status: { file: "modified", ours: "modified", theirs: "added" },
    };
    await flushViews(() => view.update({ ...view.props, mergeConflicts: [conflict] }));
    await view.selectAll();
    expect(selectedItems()).toEqual([...items, ...view.props.stagedChanges]);
    expect(view.listElementsByItem.get(conflict).draggable).toBeFalse();
    mouse(items[0], "mousedown");
    const { descriptor } = drag(view.listElementsByItem.get(items[0]));
    expect(descriptor.items.length).toBe(7);
    const preview = view.dragImage;
    expect(preview.textContent).toContain("+2 more");
    await view.destroy();
    expect(preview.isConnected).toBeFalse();
  });

  it("selects only the clicked item", async () => {
    await click(items[2]);

    expect(selectedItems()).toEqual([items[2]]);
    expect(view.showFilePatchItem).toHaveBeenCalledOnceWith(items[2].filePath, "unstaged");
  });

  it("selects a continuous range with shift-click", async () => {
    await click(items[2], { primaryModifier: true });
    await click(items[4], { shiftKey: true });

    expect(selectedItems()).toEqual(items.slice(2));
  });

  it("adds or removes one item with ctrl-click or cmd-click", async () => {
    await click(items[2], { primaryModifier: true });
    expect(selectedItems()).toEqual([items[0], items[2]]);

    await click(items[2], { primaryModifier: true });
    expect(selectedItems()).toEqual([items[0]]);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("adds a continuous range with ctrl-shift-click or cmd-shift-click", async () => {
    await click(items[2], { primaryModifier: true });
    await click(items[4], { shiftKey: true, primaryModifier: true });

    expect(selectedItems()).toEqual([items[0], ...items.slice(2)]);
  });

  it("keeps the click anchor when neighboring rows are toggled or a range reverses", async () => {
    await click(items[1], { primaryModifier: true });
    await click(items[4], { shiftKey: true });
    expect(selectedItems()).toEqual(items.slice(1));
    await click(items[2], { shiftKey: true, primaryModifier: true });
    await click(items[0], { shiftKey: true });
    expect(selectedItems()).toEqual(items.slice(0, 2));
    await click(items[1], { primaryModifier: true });
    await click(items[3], { shiftKey: true });
    expect(selectedItems()).toEqual(items.slice(1, 4));
  });

  it("shrinks and reverses the range with Shift+Arrow across the original anchor", async () => {
    await click(items[2]);
    await click(items[4], { shiftKey: true });
    await view.selectPrevious(true);
    expect(selectedItems()).toEqual(items.slice(2, 4));
    await view.selectPrevious(true);
    await view.selectPrevious(true);
    expect(selectedItems()).toEqual(items.slice(1, 3));
  });

  it("extends the range when Shift-click crosses into the staged list", async () => {
    await click(items[4], { shiftKey: true });
    await click(view.props.stagedChanges[1], { shiftKey: true });
    expect(view.state.selection.getActiveListKey()).toBe("staged");
    expect(selectedItems()).toEqual([...items, ...view.props.stagedChanges]);
    expect(view.showFilePatchItem).not.toHaveBeenCalled();
  });

  it("extends and shrinks across the section boundary in both directions", async () => {
    await click(items[4]);
    await view.selectNext(true);
    expect(selectedItems()).toEqual([items[4], view.props.stagedChanges[0]]);
    await view.selectPrevious(true);
    expect(selectedItems()).toEqual([items[4]]);
    await click(view.props.stagedChanges[0]);
    await view.selectPrevious(true);
    expect(selectedItems()).toEqual([items[4], view.props.stagedChanges[0]]);
    await view.selectNext(true);
    expect(selectedItems()).toEqual([view.props.stagedChanges[0]]);
  });

  it("blocks mixed Git operations and opens a shared working file just once", async () => {
    const staged = view.props.stagedChanges[0];
    await click(staged);
    await click(items[0], { primaryModifier: true });
    const root = view.refRoot.get();
    expect(selectedItems()).toEqual([items[0], staged]);
    expect(view.state.selection.getActiveListKey()).toBe("unstaged");
    for (const command of ["core:confirm", "git-panel:discard-changes-in-selected-files"]) {
      expect(lumine.commands.canDispatch(root, command)).toBeFalse();
      await lumine.commands.dispatch(root, command);
    }
    await view.confirmSelectedItems();
    await view.discardChanges();
    expect(view.props.attemptFileStageOperation).not.toHaveBeenCalled();
    expect(view.props.discardWorkDirChangesForPaths).not.toHaveBeenCalled();
    await view.openFile();
    expect(view.props.openFiles).toHaveBeenCalledOnceWith(["a.txt"]);
    await click(staged, { primaryModifier: true });
    expect(lumine.commands.canDispatch(root, "core:confirm")).toBeTrue();
    expect(
      lumine.commands.canDispatch(root, "git-panel:discard-changes-in-selected-files"),
    ).toBeTrue();
    await lumine.commands.dispatch(root, "core:confirm");
    expect(view.props.attemptFileStageOperation).toHaveBeenCalledOnceWith(["a.txt"], "unstaged");
  });

  it("waits for a click before reducing a selection and preserves double-click staging", async () => {
    await click(items[3], { shiftKey: true });
    mouse(items[1], "mousedown");
    mouse(items[2], "mousemove");
    expect(selectedItems()).toEqual(items.slice(0, 4));
    mouse(items[1], "mouseup");
    mouse(items[1], "click");
    expect(selectedItems()).toEqual([items[1]]);
    expect(view.showFilePatchItem).toHaveBeenCalledOnceWith(items[1].filePath, "unstaged");
    mouse(items[1], "dblclick");
    expect(view.props.attemptFileStageOperation).toHaveBeenCalledOnceWith(["b.txt"], "unstaged");
  });
});
