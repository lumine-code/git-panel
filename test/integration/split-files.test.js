/** @babel */
/** @jsx h */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { h, flushViews, createViewHost, createViewModel } from "../helpers/etch.js";

import GitRootController from "../../lib/controllers/git-root-controller.js";
import CompositeListSelection from "../../lib/models/composite-list-selection.js";
import StagingView from "../../lib/views/staging-view.js";
import menu from "../../menus/main.json" with { type: "json" };

describe("splitting selected changed files", () => {
  function buildController(workspace = lumine.workspace, repositoryPath = import.meta.dirname) {
    const controller = Object.create(GitRootController.prototype);
    controller.props = {
      workspace,
      repository: { getWorkingDirectoryPath: () => repositoryPath },
    };
    return controller;
  }

  describe("StagingView selection", () => {
    for (const listKey of ["unstaged", "staged", "conflicts"]) {
      it(`opens the selected ${listKey} files with the requested direction`, async (t) => {
        const items = [{ filePath: "first.txt" }, { filePath: "second.txt" }];
        const view = Object.create(StagingView.prototype);
        view.state = {
          selection: new CompositeListSelection({
            listsByKey: [
              ["unstaged", listKey === "unstaged" ? items : []],
              ["staged", listKey === "staged" ? items : []],
              ["conflicts", listKey === "conflicts" ? items : []],
            ],
            idForItem: (item) => item.filePath,
          }).selectAllItems(),
        };
        view.props = { openFiles: t.mock.fn(async () => {}) };

        await view.splitFile("left");

        assert.deepEqual(
          view.props.openFiles.mock.calls.map((call) => call.arguments),
          [[["first.txt", "second.txt"], undefined, { split: "left" }]],
        );
      });
    }

    it("dispatches each file-list context action through its local command registration", async (t) => {
      const container = document.createElement("div");
      globalThis.attachToDOM(container);
      const root = createViewHost(container);
      const mockResult = [];
      const openFiles = t.mock.fn(async () => mockResult);
      const view = createViewModel(StagingView, {
        commands: lumine.commands,
        workspace: lumine.workspace,
        workingDirectoryPath: import.meta.dirname,
        unstagedChanges: [{ filePath: "selected.txt" }],
        stagedChanges: [],
        mergeConflicts: [],
        openFiles,
      });
      const menuRegistration = lumine.contextMenu.add(menu["context-menu"]);

      try {
        await flushViews(async () =>
          root.update(
            <div className="git-panel-StagingView">
              <div className="git-panel-FilePatchListView-item" />
              {view.renderCommands()}
            </div>,
          ),
        );
        const row = container.querySelector(".git-panel-FilePatchListView-item");
        const template = lumine.contextMenu.templateForElement(row);
        const outsideCommands = lumine.commands.findCommands({ target: container });

        for (const direction of ["up", "down", "left", "right"]) {
          const command = `git-panel:split-${direction}`;
          const action = template.find((entry) => entry.command === command);
          assert.notEqual(action, undefined);
          assert.equal(
            outsideCommands.some((entry) => entry.name === command),
            false,
          );

          await lumine.commands.dispatch(row, action.command);

          assert.deepEqual(openFiles.mock.calls.at(-1).arguments, [
            ["selected.txt"],
            undefined,
            { split: direction },
          ]);
        }
        assert.equal(openFiles.mock.callCount(), 4);
      } finally {
        menuRegistration.dispose();
        await flushViews(async () => root.destroy());
        view.willDestroy();
        container.remove();
      }
    });
  });

  describe("workspace panes", () => {
    let controller, anchorPane, anchorEditor, initialPanes, initialItems, previousPendingSetting;

    beforeEach(async () => {
      initialPanes = new Set(lumine.workspace.getPanes());
      initialItems = new Set(lumine.workspace.getPaneItems());
      previousPendingSetting = lumine.config.get("core.allowPendingPaneItems");
      lumine.config.set("core.allowPendingPaneItems", true);
      anchorPane = lumine.workspace.getCenter().getActivePane();
      anchorEditor = await lumine.workspace.open(
        path.join(import.meta.dirname, "git-root-controller.test.js"),
        {
          pane: anchorPane,
        },
      );
      controller = buildController();
    });

    afterEach(async () => {
      for (const item of lumine.workspace.getPaneItems()) {
        if (!initialItems.has(item)) {
          await lumine.workspace.paneForItem(item)?.destroyItem(item);
        }
      }
      for (const pane of lumine.workspace.getPanes()) {
        if (!initialPanes.has(pane)) pane.destroy();
      }
      lumine.config.set("core.allowPendingPaneItems", previousPendingSetting);
    });

    for (const direction of ["up", "down", "left", "right"]) {
      it(`opens a single file in a pending pane ${direction} of the editor`, async () => {
        const paneCount = lumine.workspace.getCenter().getPanes().length;

        const [editor] = await controller.openFiles(
          ["primary-click-selection.test.js"],
          undefined,
          {
            split: direction,
          },
        );

        const splitPane = lumine.workspace.paneForItem(editor);
        assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount + 1);
        assert.notEqual(splitPane, anchorPane);
        assert.equal(splitPane.getContainer().getLocation(), "center");
        assert.equal(splitPane.getPendingItem(), editor);
        assert.ok(anchorPane.getItems().includes(anchorEditor));
        const axis = splitPane.getParent();
        assert.equal(
          axis.orientation,
          ["up", "down"].includes(direction) ? "vertical" : "horizontal",
        );
        const splitIndex = axis.children.indexOf(splitPane);
        const anchorIndex = axis.children.indexOf(anchorPane);
        assert.equal(splitIndex - anchorIndex, ["up", "left"].includes(direction) ? -1 : 1);
      });
    }

    it("opens every selected file in one split and keeps all of them permanent", async () => {
      const filePaths = ["primary-click-selection.test.js", "middle-click-selection.test.js"];
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      const editors = await controller.openFiles(filePaths, undefined, { split: "right" });

      const splitPane = lumine.workspace.paneForItem(editors[0]);
      assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount + 1);
      assert.deepEqual(splitPane.getItems(), editors);
      assert.deepEqual(
        editors.map((editor) => path.basename(editor.getPath())),
        filePaths,
      );
      assert.equal(splitPane.getPendingItem(), null);
      assert.ok(anchorPane.getItems().includes(anchorEditor));
    });

    it("splits the center editor when a dock pane has focus", async () => {
      const dock = lumine.workspace.getRightDock();
      const dockPane = dock.getActivePane();
      const item = { element: document.createElement("div"), getAllowedLocations: () => ["right"] };
      dockPane.addItem(item);
      dock.show();
      dockPane.activate();
      assert.equal(lumine.workspace.getActivePane(), dockPane);
      const dockPaneCount = dock.getPanes().length;

      const [editor] = await controller.openFiles(["primary-click-selection.test.js"], undefined, {
        split: "down",
      });

      const splitPane = lumine.workspace.paneForItem(editor);
      assert.equal(splitPane.getContainer().getLocation(), "center");
      assert.deepEqual(splitPane.getParent().children, [anchorPane, splitPane]);
      assert.equal(dock.getPanes().length, dockPaneCount);
      assert.ok(dockPane.getItems().includes(item));
    });

    it("opens another editor in the split when the file already exists in the anchor", async () => {
      const [editor] = await controller.openFiles(["git-root-controller.test.js"], undefined, {
        split: "right",
      });

      assert.notEqual(editor, anchorEditor);
      assert.equal(editor.getBuffer(), anchorEditor.getBuffer());
      assert.notEqual(lumine.workspace.paneForItem(editor), anchorPane);
      assert.ok(anchorPane.getItems().includes(anchorEditor));
    });

    it("keeps normal file opening in the existing pane", async () => {
      const paneCount = lumine.workspace.getCenter().getPanes().length;

      const [editor] = await controller.openFiles(["primary-click-selection.test.js"]);

      assert.equal(lumine.workspace.paneForItem(editor), anchorPane);
      assert.equal(lumine.workspace.getCenter().getPanes().length, paneCount);
      assert.equal(anchorPane.getPendingItem(), editor);
    });
  });

  describe("unavailable files", () => {
    it("does not open or split a pane for an empty selection", async (t) => {
      const workspace = {
        open: t.mock.fn(),
        getCenter: t.mock.fn(),
      };
      const controller = buildController(workspace);

      assert.deepEqual(await controller.openFiles([], undefined, { split: "right" }), []);
      assert.equal(workspace.open.mock.callCount(), 0);
      assert.equal(workspace.getCenter.mock.callCount(), 0);
    });

    it("does not open subsequent files if the first open is declined", async (t) => {
      const workspace = {
        open: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(undefined),
        ),
        getCenter: () => ({ getActivePane: () => ({}) }),
        paneForItem: t.mock.fn(),
      };
      const controller = buildController(workspace);

      await controller.openFiles(["first.txt", "second.txt"], undefined, { split: "right" });

      assert.equal(workspace.open.mock.callCount(), 1);
      assert.equal(workspace.paneForItem.mock.callCount(), 0);
    });
  });
});
