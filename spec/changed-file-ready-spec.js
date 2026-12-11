/** @babel */
import path from "path";
import fs from "fs/promises";
import { Emitter } from "lumine";
import PatchItem from "../lib/items/patch-item.js";
import PatchDocument from "../lib/models/patch-document.js";
import { buildFilePatch } from "../lib/models/patch/index.js";
import { flushViews } from "./helpers/etch.js";
import GitRootController from "../lib/controllers/git-root-controller.js";

describe("native changed-file readiness and navigation", () => {
  let item, patch, emitter, readPatch, release;
  afterEach(async () => {
    await item?.destroy();
    patch?.getBuffer().destroy();
    emitter?.dispose();
  });

  function createItem({ loading = false, ready = Promise.resolve() } = {}) {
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
    readPatch = jasmine.createSpy("read patch").and.resolveTo(patch);
    release = jasmine.createSpy("release observation");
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
    jasmine.attachToDOM(item.element);
    return item;
  }

  it("resolves only after the patch view exists and navigates the source line", async () => {
    createItem();
    await flushViews(async () => {});
    const controller = await item.getPatchLoadedPromise();
    expect(controller).toBe(item.refPatchController.get());
    const editor = item.refEditor.get();
    item.goToDiffLine(11);
    expect(editor.getCursorBufferPosition().row).toBe(2);
    item.focus();
    expect(editor.getElement().contains(document.activeElement)).toBe(true);
    item.goToDiffLine(100);
    expect(editor.getCursorBufferPosition().row).toBe(3);
  });

  it("settles readiness with null when closed while the repository is loading", async () => {
    createItem({ loading: true });
    const readiness = item.getPatchLoadedPromise();
    await item.destroy();
    expect(await readiness).toBeNull();
    await flushViews(async () => {});
    expect(item.destroyed).toBe(true);
  });

  it("waits for fresh snapshots before reading and releases its own observation", async () => {
    let resume;
    createItem({ ready: new Promise((resolve) => (resume = resolve)) });
    await flushViews(async () => {});
    expect(readPatch).not.toHaveBeenCalled();
    expect(item.refPatchController.isEmpty()).toBe(true);
    resume();
    await flushViews(async () => {});
    expect(await item.getPatchLoadedPromise()).not.toBeNull();
    expect(readPatch).toHaveBeenCalled();
    await item.destroy();
    await item.destroy();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not mount readers when a closed pane's resume finishes later", async () => {
    let resume;
    createItem({ ready: new Promise((resolve) => (resume = resolve)) });
    await item.destroy();
    resume();
    await flushViews(async () => {});
    expect(await item.getPatchLoadedPromise()).toBeNull();
    expect(readPatch).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("emits one destroy event and releases one observation when a listener destroys it again", async () => {
    createItem();
    await flushViews(() => {});
    const didDestroy = jasmine.createSpy("destroy event").and.callFake(() => item.destroy());
    item.onDidDestroy(didDestroy);
    await item.destroy();
    await item.destroy();
    expect(didDestroy).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(item.destroyed).toBe(true);
  });
});

describe("current-file diff command guards", () => {
  function fileCommand({ split = "none" } = {}) {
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
      activateItem: jasmine.createSpy("activate opened diff").and.callFake((item) => {
        activeItem = item;
      }),
    };
    const editor = {
      getPath: () => import.meta.filename,
      getCursorBufferPosition: jasmine.createSpy("source cursor").and.returnValue({ row: 4 }),
    };
    activeItem = editor;
    const coreRepository = {
      getWorkingDirectory: () => workingDirectory,
      posixRelativePath: () => "selected.js",
    };
    const event = { target: document.createElement("div"), context: { documentPane: pane } };
    const getContext = jasmine
      .createSpy("resolve dispatch context")
      .and.returnValue({ editor, path: editor.getPath(), repository: coreRepository });
    const patchView = {
      getPatchLoadedPromise: jasmine.createSpy("wait for patch").and.resolveTo(),
      goToDiffLine: jasmine.createSpy("navigate"),
      focus: jasmine.createSpy("focus"),
    };
    const item = { whenHydrated: async () => patchView };
    const open = jasmine.createSpy("open targeted diff").and.resolveTo(item);
    const workspace = {
      open,
      getFocusedWindow: jasmine.createSpy("focused presentation").and.returnValue({}),
      paneForItem: (candidate) => (candidate === item || candidate === editor ? pane : null),
    };
    controller.quietlySelectItem = jasmine.createSpy("select in pinned panel");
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

  it("opens the dispatch target's file repository while another repository is pinned", async () => {
    const { controller, event, getContext, open, pane, patchView, workingDirectory } =
      fileCommand();
    await controller.viewChangesForCurrentFile("unstaged", event);
    expect(getContext).toHaveBeenCalledOnceWith(event, { scope: "file" });
    expect(open.calls.mostRecent().args[0]).toBe(
      PatchDocument.file(workingDirectory, "selected.js", "unstaged").getURI(),
    );
    expect(open.calls.mostRecent().args[1].pane).toBe(pane);
    expect(controller.quietlySelectItem).not.toHaveBeenCalled();
    expect(patchView.goToDiffLine).toHaveBeenCalledOnceWith(5);
    expect(patchView.focus).toHaveBeenCalledTimes(1);
  });

  it("keeps the original pane and source line after resolving the path in a different presentation", async () => {
    const { controller, editor, event, open, pane, patchView, workspace } = fileCommand();
    const realpath = Promise.withResolvers();
    spyOn(fs, "realpath").and.returnValue(realpath.promise);
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    editor.getCursorBufferPosition.and.returnValue({ row: 19 });
    workspace.getFocusedWindow.and.returnValue({});
    realpath.resolve(import.meta.filename);
    await navigation;

    expect(open).toHaveBeenCalledTimes(1);
    const [, options] = open.calls.mostRecent().args;
    expect(options.pane).toBe(pane);
    expect(options.activatePane).toBeFalse();
    expect(options.activateItem).toBeFalse();
    expect(pane.activateItem).not.toHaveBeenCalled();
    expect(patchView.goToDiffLine).toHaveBeenCalledOnceWith(5);
    expect(patchView.focus).not.toHaveBeenCalled();
  });

  it("does not replace a newer pending editor in the original pane after resolving the source path", async () => {
    const { controller, event, open, pane, patchView, workspace } = fileCommand();
    const pathRead = Promise.withResolvers();
    spyOn(fs, "realpath").and.returnValue(pathRead.promise);
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    const newer = { getURI: () => "unrelated-preview" };
    pane.setPendingItem(newer);
    workspace.getFocusedWindow.and.returnValue({});

    pathRead.resolve(import.meta.filename);
    await navigation;

    expect(open).not.toHaveBeenCalled();
    expect(pane.getPendingItem()).toBe(newer);
    expect(patchView.focus).not.toHaveBeenCalled();
  });

  it("cancels the native open if an unrelated pending editor appears before it resolves", async () => {
    const { controller, event, item, open, pane, patchView, pendingEvents } = fileCommand();
    const entered = Promise.withResolvers();
    const opening = Promise.withResolvers();
    open.and.callFake((_uri, { signal }) => {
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
      expect(signal.aborted).toBe(true);

      opening.resolve(item);
      await navigation;

      expect(pane.getPendingItem()).toBe(newer);
      expect(pendingEvents.listenerCountForEventName("pending")).toBe(0);
      expect(patchView.goToDiffLine).not.toHaveBeenCalled();
      expect(patchView.focus).not.toHaveBeenCalled();
    } finally {
      opening.resolve();
      await Promise.allSettled([navigation]);
    }
  });

  it("allows the focused diff command to replace its own source preview", async () => {
    const { controller, editor, event, open, pane, patchView } = fileCommand();
    pane.setPendingItem(editor);

    await controller.viewChangesForCurrentFile("unstaged", event);

    expect(open).toHaveBeenCalledTimes(1);
    expect(patchView.goToDiffLine).toHaveBeenCalledOnceWith(5);
    expect(patchView.focus).toHaveBeenCalledTimes(1);
  });

  it("retires an older same-pane command and passes a requested split to the workspace", async () => {
    const { controller, editor, event, open, pane, patchView, workingDirectory } = fileCommand({
      split: "down",
    });
    const olderPath = Promise.withResolvers();
    spyOn(fs, "realpath").and.returnValues(
      olderPath.promise,
      Promise.resolve(import.meta.filename),
    );
    const older = controller.viewChangesForCurrentFile("unstaged", event);
    editor.getCursorBufferPosition.and.returnValue({ row: 8 });
    await controller.viewChangesForCurrentFile("staged", event);
    olderPath.resolve(import.meta.filename);
    await older;

    expect(open).toHaveBeenCalledTimes(1);
    const [uri, options] = open.calls.mostRecent().args;
    expect(uri).toBe(PatchDocument.file(workingDirectory, "selected.js", "staged").getURI());
    expect(options.pane).toBe(pane);
    expect(options.split).toBe("down");
    expect(options.pending).toBeTrue();
    expect(options.signal?.aborted).toBeFalse();
    expect(patchView.goToDiffLine).toHaveBeenCalledOnceWith(9);
  });

  it("drops late cursor and focus changes when the opened presentation loses focus during patch loading", async () => {
    const { controller, event, pane, patchView, workspace } = fileCommand();
    const loading = Promise.withResolvers();
    const ready = Promise.withResolvers();
    patchView.getPatchLoadedPromise.and.callFake(() => {
      loading.resolve();
      return ready.promise;
    });
    const navigation = controller.viewChangesForCurrentFile("unstaged", event);
    await loading.promise;
    expect(pane.activateItem).toHaveBeenCalledTimes(1);
    workspace.getFocusedWindow.and.returnValue({});
    ready.resolve();
    await navigation;

    expect(patchView.goToDiffLine).not.toHaveBeenCalled();
    expect(patchView.focus).not.toHaveBeenCalled();
    expect(controller.quietlySelectItem).not.toHaveBeenCalled();
  });
  it("handles a workspace without an active editor and explains unsaved files", async () => {
    let editor = null;
    const controller = Object.create(GitRootController.prototype);
    const warning = jasmine.createSpy("unsaved file warning");
    controller.props = {
      workspace: { getActiveTextEditor: () => editor },
      repositories: {
        getCommandContext: () => ({ editor, path: editor?.getPath() ?? null, repository: null }),
      },
      notificationManager: { addWarning: warning },
    };
    await controller.viewChangesForCurrentFile("unstaged");
    expect(warning).not.toHaveBeenCalled();
    editor = { getPath: () => null };
    await controller.viewChangesForCurrentFile("unstaged");
    expect(warning).toHaveBeenCalledOnceWith("Save the file before viewing its Git changes.");
  });

  it("uses the connected setup provider before retrying the current-file diff", async () => {
    const controller = Object.create(GitRootController.prototype);
    const projectPath = "example-project";
    let options;
    const notification = { dismiss: jasmine.createSpy("dismiss explanation") };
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
        openInitializeDialog: jasmine.createSpy("initialize repository").and.resolveTo({
          getWorkingDirectory: () => projectPath,
        }),
      },
    };
    await controller.viewChangesForCurrentFile("unstaged");
    const retry = spyOn(controller, "viewChangesForCurrentFile").and.resolveTo();
    await options.buttons[0].onDidClick();
    expect(controller.props.repositorySetup.openInitializeDialog).toHaveBeenCalledOnceWith({
      event: undefined,
      directoryPath: projectPath,
    });
    expect(retry).toHaveBeenCalledTimes(1);
    const [stagingStatus, event, request] = retry.calls.mostRecent().args;
    expect(stagingStatus).toBe("unstaged");
    expect(event).toBeUndefined();
    expect(request.path).toBe(import.meta.filename);
    expect(request.repository.getWorkingDirectory()).toBe(projectPath);
    expect(request.signal?.aborted).toBeFalse();
    expect(notification.dismiss).toHaveBeenCalled();
  });

  it("does not retry a cancelled setup and omits it without a connected provider", async () => {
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
    expect(options.buttons).toEqual([]);

    controller.props.repositorySetup = { openInitializeDialog: async () => null };
    await controller.viewChangesForCurrentFile("unstaged");
    const retry = spyOn(controller, "viewChangesForCurrentFile");
    await options.buttons[0].onDidClick();
    expect(retry).not.toHaveBeenCalled();
  });
});
