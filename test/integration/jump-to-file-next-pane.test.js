/** @babel */
/** @jsx h */
import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import openInNextPane from "../../lib/open-in-next-pane.js";
import GitRootController from "../../lib/controllers/git-root-controller.js";
import ChangesView from "../../lib/views/changes-view.js";
import PaneItemHost from "../../lib/items/pane-item-host.js";
import StagingView from "../../lib/views/staging-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { h, flushViews, createViewHost, createViewModel } from "../helpers/etch.js";

describe("jumping to a file in the next pane", () => {
  let anchorPane, anchorEditor, initialPanes, initialItems, view, patch, stylesheet, paneItem;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    initialPanes = new Set(lumine.workspace.getPanes());
    initialItems = new Set(lumine.workspace.getPaneItems());
    anchorPane = lumine.workspace.getCenter().getActivePane();
    anchorEditor = await lumine.workspace.open(
      path.join(import.meta.dirname, "patch-selection.test.js"),
      {
        pane: anchorPane,
        pending: false,
      },
    );
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    patch?.dispose();
    patch = null;
    stylesheet?.dispose();
    stylesheet = null;
    for (const item of lumine.workspace.getPaneItems()) {
      if (!initialItems.has(item)) await lumine.workspace.paneForItem(item)?.destroyItem(item);
    }
    for (const pane of lumine.workspace.getPanes()) {
      if (!initialPanes.has(pane)) pane.destroy();
    }
  });

  function opener(name = "copy-diff.test.js") {
    return (options) =>
      lumine.workspace.open(path.join(import.meta.dirname, name), { ...options, pending: false });
  }

  function panes() {
    return lumine.workspace.getCenter().getPanes();
  }

  it("uses the next center pane in order, even when a third pane is active", async () => {
    const next = anchorPane.splitRight();
    const last = next.splitRight();
    last.activate();
    await flushViews(() => {});
    assert.deepEqual(panes(), [anchorPane, next, last]);
    assert.equal(anchorEditor.getElement().closest("lumine-pane")?.getModel(), anchorPane);

    await openInNextPane(lumine.workspace, [opener()], anchorEditor.getElement());

    const opened = next.getItems().find((item) => item.getPath?.().endsWith("copy-diff.test.js"));
    assert.notEqual(opened, undefined);
    assert.deepEqual(last.getItems(), []);
    assert.deepEqual(panes(), [anchorPane, next, last]);
  });

  it("wraps from the last center pane to the first", async () => {
    const middle = anchorPane.splitRight();
    const last = middle.splitRight();
    await openInNextPane(lumine.workspace, [opener()], last.getElement());

    assert.equal(
      anchorPane.getItems().some((item) => item.getPath?.().endsWith("copy-diff.test.js")),
      true,
    );
    assert.deepEqual(panes(), [anchorPane, middle, last]);
  });

  it("creates a right-hand copy when the file already exists in the sole source pane", async () => {
    assert.deepEqual(panes(), [anchorPane]);
    await openInNextPane(
      lumine.workspace,
      [opener("patch-selection.test.js")],
      anchorEditor.getElement(),
    );

    assert.equal(panes().length, 2);
    const next = panes()[1];
    const opened = next.getActiveItem();
    assert.notEqual(opened, anchorEditor);
    assert.equal(opened.getBuffer(), anchorEditor.getBuffer());
    assert.ok(anchorPane.getItems().includes(anchorEditor));
    assert.equal(next.getParent().orientation, "horizontal");
    assert.deepEqual(next.getParent().children, [anchorPane, next]);
  });

  it("uses the active center pane when the dispatch source is in a dock", async () => {
    const next = anchorPane.splitRight();
    anchorPane.activate();
    const dock = lumine.workspace.getRightDock();
    const dockPane = dock.getActivePane();
    const item = { element: document.createElement("div"), getAllowedLocations: () => ["right"] };
    dockPane.addItem(item);
    dock.show();
    dockPane.activate();
    const dockPanes = dock.getPanes().slice();
    assert.equal(lumine.workspace.getActivePane(), dockPane);

    await openInNextPane(lumine.workspace, [opener()], item.element);

    assert.equal(
      next.getItems().some((entry) => entry.getPath?.().endsWith("copy-diff.test.js")),
      true,
    );
    assert.deepEqual(panes(), [anchorPane, next]);
    assert.deepEqual(dock.getPanes(), dockPanes);
    assert.ok(dockPane.getItems().includes(item));
  });

  it("opens a batch sequentially into one new pane", async () => {
    const names = ["copy-diff.test.js", "split-files.test.js"];
    await openInNextPane(lumine.workspace, names.map(opener), anchorEditor.getElement());

    assert.equal(panes().length, 2);
    assert.deepEqual(
      panes()[1]
        .getItems()
        .map((item) => path.basename(item.getPath())),
      names,
    );
    assert.deepEqual(anchorPane.getItems(), [anchorEditor]);
  });

  it("does not create an empty pane or continue a batch when the first open is declined", async (t) => {
    const mockResult = undefined;
    const decline = t.mock.fn(async () => mockResult);
    const later = t.mock.fn(opener());

    await openInNextPane(lumine.workspace, [decline, later], anchorEditor.getElement());

    assert.deepEqual(
      decline.mock.calls.map((call) => call.arguments),
      [[{ pane: anchorPane, split: "right" }]],
    );
    assert.equal(later.mock.callCount(), 0);
    assert.deepEqual(panes(), [anchorPane]);
  });

  it("does not redirect the rest of a batch when its destination closes", async (t) => {
    const next = anchorPane.splitRight();
    const first = async (options) => {
      const item = await opener()(options);
      next.destroy();
      return item;
    };
    const second = t.mock.fn();

    assert.deepEqual(
      await openInNextPane(lumine.workspace, [first, second], anchorEditor.getElement()),
      [],
    );
    assert.equal(second.mock.callCount(), 0);
    assert.ok(anchorPane.getItems().includes(anchorEditor));
  });

  it("does not resolve a destination for an empty selection", async (t) => {
    const workspace = { getCenter: t.mock.fn() };

    assert.deepEqual(await openInNextPane(workspace, []), []);

    assert.equal(workspace.getCenter.mock.callCount(), 0);
  });

  it("opens a selected file-list batch permanently in the existing next pane", async () => {
    const next = anchorPane.splitRight();
    anchorPane.activate();
    const filePaths = ["copy-diff.test.js", "split-files.test.js"];
    const controller = Object.create(GitRootController.prototype);
    controller.props = {
      workspace: lumine.workspace,
      repository: { getWorkingDirectoryPath: () => import.meta.dirname },
    };
    const staging = createViewModel(StagingView, {
      commands: lumine.commands,
      workspace: lumine.workspace,
      workingDirectoryPath: import.meta.dirname,
      unstagedChanges: filePaths.map((filePath) => ({ filePath })),
      stagedChanges: [],
      mergeConflicts: [],
      openFiles: controller.openFiles.bind(controller),
    });
    staging.state.selection = staging.state.selection.selectAllItems();
    const container = document.createElement("div");
    globalThis.attachToDOM(container);
    const root = createViewHost(container);
    try {
      await flushViews(() =>
        root.update(
          <div className="git-panel-StagingView">
            <div className="git-panel-FilePatchListView-item" />
            {staging.renderCommands()}
          </div>,
        ),
      );
      await lumine.commands.dispatch(
        container.querySelector(".git-panel-FilePatchListView-item"),
        "git-panel:jump-to-file-in-next-pane",
      );
      await flushViews(() => {});

      assert.deepEqual(panes(), [anchorPane, next]);
      assert.deepEqual(
        next.getItems().map((item) => path.basename(item.getPath())),
        filePaths,
      );
      assert.equal(next.getPendingItem(), null);
      assert.deepEqual(anchorPane.getItems(), [anchorEditor]);
    } finally {
      await flushViews(() => root.destroy());
      staging.willDestroy();
      container.remove();
    }
  });

  async function mount(t, layout) {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    patch = buildMultiFilePatch([
      {
        oldPath: "patch-selection.test.js",
        newPath: "patch-selection.test.js",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        hunks: [
          {
            oldStartLine: 9,
            oldLineCount: 3,
            newStartLine: 21,
            newLineCount: 3,
            heading: "",
            lines: [" before", "-old value", "+new value", " after"],
          },
        ],
      },
    ]);
    view = new ChangesView({
      title: "Changes",
      multiFilePatch: patch,
      stagingStatus: "unstaged",
      surfaceKind: "file",
      readOnly: false,
      initialDiffView: layout,
      clipboard: { write: t.mock.fn(async () => {}) },
      repository: { getWorkingDirectoryPath: () => import.meta.dirname },
      discardLines: t.mock.fn(async () => {}),
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
      surface: () => {},
    });
    paneItem = PaneItemHost.create("jump-test", { title: "Changes", singleton: true });
    paneItem.getElement().appendChild(view.element);
    paneItem.hydrate(view);
    anchorPane.addItem(paneItem);
    anchorPane.activateItem(paneItem);
    await flushViews(() => {});
    await flushViews(() => {});
    return view.refPatchController.get().refView.get();
  }

  for (const layout of ["unified", "side-by-side"]) {
    for (const side of ["new", "old"]) {
      it(`dispatches from a ${layout} ${side} line and retains its source-file position`, async (t) => {
        const patchView = await mount(t, layout);
        const canonicalRow = side === "new" ? 2 : 1;
        const pair = layout === "side-by-side" ? patchView.refSideBySide.get() : null;
        const sourceEditor = pair ? pair.editors[side].get() : patchView.refEditor.get();
        const row = pair ? pair.projection.patchRowToDisplayRow.get(canonicalRow) : canonicalRow;
        await flushViews(() => {
          sourceEditor.setCursorBufferPosition([row, 3], { autoscroll: false });
          sourceEditor.getElement().focus();
        });

        await lumine.commands.dispatch(
          sourceEditor.getElement(),
          "git-panel:jump-to-file-in-next-pane",
        );
        await flushViews(() => {});

        assert.equal(panes().length, 2);
        const opened = panes()[1].getActiveItem();
        assert.notEqual(opened, anchorEditor);
        assert.equal(opened.getPath(), anchorEditor.getPath());
        assert.deepEqual(opened.getCursorBufferPosition().toArray(), [21, side === "new" ? 3 : 0]);
        assert.equal(anchorPane.getActiveItem(), paneItem);
      });
    }
  }
});
