import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import fs from "fs/promises";
import { Emitter } from "lumine";
import PatchItem from "../../lib/items/patch-item.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";
import GitRootController from "../../lib/controllers/git-root-controller.js";

describe("native changed-file readiness and navigation", () => {
  let item, patch, emitter, readPatch, release;
  afterEach(async () => {
    await item?.destroy();
    patch?.getBuffer().destroy();
    emitter?.dispose();
  });

  function createItem(t, { loading = false, ready = Promise.resolve() } = {}) {
    emitter = new Emitter();
    patch = buildFilePatch([
      {
        oldPath: "example.txt",
        newPath: "example.txt",
        status: "modified",
        oldMode: "100644",
        newMode: "100644",
        hunks: [
          {
            oldStartLine: 10,
            oldLineCount: 3,
            newStartLine: 10,
            newLineCount: 3,
            heading: "",
            lines: [" keep", "-before", "+after", " end"],
          },
        ],
      },
    ]);
    readPatch = t.mock.fn(
      ((value) => () => {
        return Promise.resolve(value);
      })(patch),
    );
    release = t.mock.fn();
    const repository = {
      isLoading: () => loading,
      onDidUpdate: (callback) => emitter.on("did-update", callback),
      getFilePatchForPath: readPatch,
      isPartiallyStaged: () => false,
      hasDiscardHistory: () => false,
    };
    item = new PatchItem({
      workdirContextPool: {
        retain: () => ({
          context: { getRepository: () => repository },
          ready,
          dispose: release,
        }),
        onDidChangePoolContexts: () => ({ dispose() {} }),
      },
      document: PatchDocument.file("C:\\native-changed-file-spec", "example.txt", "unstaged"),
      workspace: lumine.workspace,
      commands: lumine.commands,
      keymaps: lumine.keymaps,
      config: lumine.config,
      tooltips: lumine.tooltips,
    });
    globalThis.attachToDOM(item.element);
    return item;
  }

  it("resolves only after the patch view exists and navigates the source line", async (t) => {
    createItem(t);
    await flushViews(async () => {});
    const controller = await item.getPatchLoadedPromise();
    assert.equal(controller, item.refPatchController.get());
    const editor = item.refEditor.get();
    item.goToDiffLine(11);
    assert.equal(editor.getCursorBufferPosition().row, 2);
    item.focus();
    assert.equal(editor.getElement().contains(document.activeElement), true);
    item.goToDiffLine(100);
    assert.equal(editor.getCursorBufferPosition().row, 3);
  });

  it("settles readiness with null when closed while the repository is loading", async (t) => {
    createItem(t, { loading: true });
    const readiness = item.getPatchLoadedPromise();
    await item.destroy();
    assert.equal(await readiness, null);
    await flushViews(async () => {});
    assert.equal(item.destroyed, true);
  });

  it("waits for fresh snapshots before reading and releases its own observation", async (t) => {
    let resume;
    createItem(t, { ready: new Promise((resolve) => (resume = resolve)) });
    await flushViews(async () => {});
    assert.equal(readPatch.mock.callCount(), 0);
    assert.equal(item.refPatchController.isEmpty(), true);
    resume();
    await flushViews(async () => {});
    assert.notEqual(await item.getPatchLoadedPromise(), null);
    assert.ok(readPatch.mock.callCount() > 0);
    await item.destroy();
    await item.destroy();
    assert.equal(release.mock.callCount(), 1);
  });

  it("does not mount readers when a closed pane's resume finishes later", async (t) => {
    let resume;
    createItem(t, { ready: new Promise((resolve) => (resume = resolve)) });
    await item.destroy();
    resume();
    await flushViews(async () => {});
    assert.equal(await item.getPatchLoadedPromise(), null);
    assert.equal(readPatch.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 1);
  });

  it("emits one destroy event and releases one observation when a listener destroys it again", async (t) => {
    createItem(t);
    await flushViews(() => {});
    const didDestroy = t.mock.fn(() => item.destroy());
    item.onDidDestroy(didDestroy);
    await item.destroy();
    await item.destroy();
    assert.equal(didDestroy.mock.callCount(), 1);
    assert.equal(release.mock.callCount(), 1);
    assert.equal(item.destroyed, true);
  });
});

describe("current-file diff command guards", () => {
  function fileCommand(t, { split = "none" } = {}) {
    const controller = Object.create(GitRootController.prototype);
    const workingDirectory = path.dirname(import.meta.filename);
    let activeItem;
    let pendingItem;
    const pendingEvents = new Emitter();
    const pane = {
      isDestroyed: () => false,
      getActiveItem: () => activeItem,
      getPendingItem: () => pendingItem,
      setPendingItem(item) {
        pendingItem = item;
        pendingEvents.emit("pending", item);
      },
      onItemDidBecomePendingState: (callback) => pendingEvents.on("pending", callback),
      activateItem: t.mock.fn((item) => {
        activeItem = item;
      }),
    };
    const editor = {
      getPath: () => import.meta.filename,
      getCursorBufferPosition: t.mock.fn(
        ((value) => () => {
          return value;
        })({ row: 4 }),
      ),
    };
    activeItem = editor;
    const coreRepository = {
      getWorkingDirectory: () => workingDirectory,
      posixRelativePath: () => "selected.js",
    };
    const event = { target: document.createElement("div"), context: { documentPane: pane } };
    const mockResult = { editor, path: editor.getPath(), repository: coreRepository };
    const getContext = t.mock.fn(() => mockResult);
    const patchView = {
      getPatchLoadedPromise: t.mock.fn(async () => {}),
      goToDiffLine: t.mock.fn(),
      focus: t.mock.fn(),
    };
    const item = { whenHydrated: async () => patchView };
    const mockResult2 = item;
    const open = t.mock.fn(async () => mockResult2);
    const workspace = {
      open,
      getFocusedWindow: t.mock.fn(
        ((value) => () => {
          return value;
        })({}),
      ),
      paneForItem: (candidate) => (candidate === item || candidate === editor ? pane : null),
    };
    controller.quietlySelectItem = t.mock.fn();
    controller.props = {
      repositories: { getCommandContext: getContext },
      repository: { getWorkingDirectoryPath: () => "another-repository" },
      workspace,
      config: { get: () => split },
    };
    return {
      controller,
      editor,
      event,
      getContext,
      item,
      open,
      pane,
      pendingEvents,
      patchView,
      workspace,
      workingDirectory,
    };
  }

  it("opens the dispatch target's file repository while another repository is pinned", async (t) => {
    const { controller, event, getContext, open, pane, patchView, workingDirectory } =
      fileCommand(t);
    await controller.viewChangesForCurrentFile("unstaged", event);
    assert.deepEqual(
      getContext.mock.calls.map((call) => call.arguments),
      [[event, { scope: "file" }]],
    );
    assert.equal(
      open.mock.calls.at(-1).arguments[0],
      PatchDocument.file(workingDirectory, "selected.js", "unstaged").getURI(),
    );
    assert.equal(open.mock.calls.at(-1).arguments[1].pane, pane);
    assert.equal(controller.quietlySelectItem.mock.callCount(), 0);
    assert.deepEqual(
      patchView.goToDiffLine.mock.calls.map((call) => call.arguments),
      [[5]],
    );
    assert.equal(patchView.focus.mock.callCount(), 1);
  });

  it("keeps the original pane and source line after resolving the path in a different presentation", async (t) => {
    const { controller, editor, event, open, pane, patchView, workspace } = fileCommand(t);
    const realpath = Promise.withResolvers();
    const realpathResult = realpath.promise;
    t.mock.method(fs, "realpath", () => realpathResult);
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    const mockResult3 = { row: 19 };
    editor.getCursorBufferPosition.mock.mockImplementation(() => mockResult3);
    const mockResult4 = {};
    workspace.getFocusedWindow.mock.mockImplementation(() => mockResult4);
    realpath.resolve(import.meta.filename);
    await navigation;

    assert.equal(open.mock.callCount(), 1);
    const [, options] = open.mock.calls.at(-1).arguments;
    assert.equal(options.pane, pane);
    assert.equal(options.activatePane, false);
    assert.equal(options.activateItem, false);
    assert.equal(pane.activateItem.mock.callCount(), 0);
    assert.deepEqual(
      patchView.goToDiffLine.mock.calls.map((call) => call.arguments),
      [[5]],
    );
    assert.equal(patchView.focus.mock.callCount(), 0);
  });

  it("does not replace a newer pending editor in the original pane after resolving the source path", async (t) => {
    const { controller, event, open, pane, patchView, workspace } = fileCommand(t);
    const pathRead = Promise.withResolvers();
    const realpathResult2 = pathRead.promise;
    t.mock.method(fs, "realpath", () => realpathResult2);
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    const newer = { getURI: () => "unrelated-preview" };
    pane.setPendingItem(newer);
    const mockResult5 = {};
    workspace.getFocusedWindow.mock.mockImplementation(() => mockResult5);

    pathRead.resolve(import.meta.filename);
    await navigation;

    assert.equal(open.mock.callCount(), 0);
    assert.equal(pane.getPendingItem(), newer);
    assert.equal(patchView.focus.mock.callCount(), 0);
  });

  it("cancels the native open if an unrelated pending editor appears before it resolves", async (t) => {
    const { controller, event, item, open, pane, patchView, pendingEvents } = fileCommand(t);
    const entered = Promise.withResolvers();
    const opening = Promise.withResolvers();
    open.mock.mockImplementation((_uri, { signal }) => {
      entered.resolve(signal);
      return opening.promise;
    });
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    try {
      const signal = await Promise.race([
        entered.promise,
        navigation.then(() => {
          throw new Error("Diff navigation did not enter the delayed workspace open.");
        }),
      ]);
      const newer = { getURI: () => "new-preview" };
      pane.setPendingItem(newer);
      assert.equal(signal.aborted, true);

      opening.resolve(item);
      await navigation;

      assert.equal(pane.getPendingItem(), newer);
      assert.ok(pendingEvents.listenerCountForEventName("pending") === 0);
      assert.equal(patchView.goToDiffLine.mock.callCount(), 0);
      assert.equal(patchView.focus.mock.callCount(), 0);
    } finally {
      opening.resolve();
      await Promise.allSettled([navigation]);
    }
  });

  it("allows the focused diff command to replace its own source preview", async (t) => {
    const { controller, editor, event, open, pane, patchView } = fileCommand(t);
    pane.setPendingItem(editor);

    await controller.viewChangesForCurrentFile("unstaged", event);

    assert.equal(open.mock.callCount(), 1);
    assert.deepEqual(
      patchView.goToDiffLine.mock.calls.map((call) => call.arguments),
      [[5]],
    );
    assert.equal(patchView.focus.mock.callCount(), 1);
  });

  it("retires an older same-pane command and passes a requested split to the workspace", async (t) => {
    const { controller, editor, event, open, pane, patchView, workingDirectory } = fileCommand(t, {
      split: "down",
    });
    const olderPath = Promise.withResolvers();
    t.mock.method(
      fs,
      "realpath",
      (
        (values) => () =>
          values.shift()
      )([olderPath.promise, Promise.resolve(import.meta.filename)]),
    );
    const older = controller.viewChangesForCurrentFile("unstaged", event);
    const mockResult6 = { row: 8 };
    editor.getCursorBufferPosition.mock.mockImplementation(() => mockResult6);
    await controller.viewChangesForCurrentFile("staged", event);
    olderPath.resolve(import.meta.filename);
    await older;

    assert.equal(open.mock.callCount(), 1);
    const [uri, options] = open.mock.calls.at(-1).arguments;
    assert.equal(uri, PatchDocument.file(workingDirectory, "selected.js", "staged").getURI());
    assert.equal(options.pane, pane);
    assert.equal(options.split, "down");
    assert.equal(options.pending, true);
    assert.equal(options.signal?.aborted, false);
    assert.deepEqual(
      patchView.goToDiffLine.mock.calls.map((call) => call.arguments),
      [[9]],
    );
  });

  it("drops late cursor and focus changes when the opened presentation loses focus during patch loading", async (t) => {
    const { controller, event, pane, patchView, workspace } = fileCommand(t);
    const loading = Promise.withResolvers();
    const ready = Promise.withResolvers();
    patchView.getPatchLoadedPromise.mock.mockImplementation(() => {
      loading.resolve();
      return ready.promise;
    });
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    await loading.promise;
    assert.equal(pane.activateItem.mock.callCount(), 1);
    const mockResult7 = {};
    workspace.getFocusedWindow.mock.mockImplementation(() => mockResult7);
    ready.resolve();
    await navigation;

    assert.equal(patchView.goToDiffLine.mock.callCount(), 0);
    assert.equal(patchView.focus.mock.callCount(), 0);
    assert.equal(controller.quietlySelectItem.mock.callCount(), 0);
  });
  it("handles a workspace without an active editor and explains unsaved files", async (t) => {
    let editor = null;
    const controller = Object.create(GitRootController.prototype);
    const warning = t.mock.fn();
    controller.props = {
      workspace: { getActiveTextEditor: () => editor },
      repositories: {
        getCommandContext: () => ({ editor, path: editor?.getPath() ?? null, repository: null }),
      },
      notificationManager: { addWarning: warning },
    };
    await controller.viewChangesForCurrentFile("unstaged");
    assert.equal(warning.mock.callCount(), 0);
    editor = { getPath: () => null };
    await controller.viewChangesForCurrentFile("unstaged");
    assert.deepEqual(
      warning.mock.calls.map((call) => call.arguments),
      [["Save the file before viewing its Git changes."]],
    );
  });

  it("uses the connected setup provider before retrying the current-file diff", async (t) => {
    const controller = Object.create(GitRootController.prototype);
    const projectPath = "example-project";
    let options;
    const notification = { dismiss: t.mock.fn() };
    controller.props = {
      workspace: { getActiveTextEditor: () => ({ getPath: () => import.meta.filename }) },
      repositories: {
        getCommandContext: () => ({
          editor: { getPath: () => import.meta.filename },
          path: import.meta.filename,
          repository: null,
        }),
        getForPath: () => null,
        resolveForPath: async () => null,
      },
      repository: { getWorkingDirectoryPath: () => null },
      project: { relativizePath: () => [projectPath, "example.txt"] },
      notificationManager: {
        addWarning: (_message, chosen) => {
          options = chosen;
          return notification;
        },
      },
      repositorySetup: {
        openInitializeDialog: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })({
            getWorkingDirectory: () => projectPath,
          }),
        ),
      },
    };
    await controller.viewChangesForCurrentFile("unstaged");
    const retry = t.mock.method(controller, "viewChangesForCurrentFile", async () => {});
    await options.buttons[0].onDidClick();
    assert.deepEqual(
      controller.props.repositorySetup.openInitializeDialog.mock.calls.map(
        (call) => call.arguments,
      ),
      [
        [
          {
            event: undefined,
            directoryPath: projectPath,
          },
        ],
      ],
    );
    assert.equal(retry.mock.callCount(), 1);
    const [stagingStatus, event, request] = retry.mock.calls.at(-1).arguments;
    assert.equal(stagingStatus, "unstaged");
    assert.equal(event, undefined);
    assert.equal(request.path, import.meta.filename);
    assert.equal(request.repository.getWorkingDirectory(), projectPath);
    assert.equal(request.signal?.aborted, false);
    assert.ok(notification.dismiss.mock.callCount() > 0);
  });

  it("does not retry a cancelled setup and omits it without a connected provider", async (t) => {
    const controller = Object.create(GitRootController.prototype);
    let options;
    controller.props = {
      repositories: {
        getCommandContext: () => ({
          editor: { getPath: () => import.meta.filename },
          path: import.meta.filename,
          repository: null,
        }),
        getForPath: () => null,
        resolveForPath: async () => null,
      },
      project: { relativizePath: () => [path.dirname(import.meta.filename), "example.txt"] },
      notificationManager: {
        addWarning: (_message, chosen) => {
          options = chosen;
          return { dismiss() {} };
        },
      },
    };
    await controller.viewChangesForCurrentFile("unstaged");
    assert.deepEqual(options.buttons, []);

    controller.props.repositorySetup = { openInitializeDialog: async () => null };
    await controller.viewChangesForCurrentFile("unstaged");
    const retry = t.mock.method(controller, "viewChangesForCurrentFile", () => {});
    await options.buttons[0].onDidClick();
    assert.equal(retry.mock.callCount(), 0);
  });
});
