/** @babel */
/** @jsx h */
import path from "node:path";
import { Emitter } from "lumine";
import { h, flushViews, createViewHost, createViewModel } from "./helpers/etch.js";

import RepositoryConflictController from "../lib/controllers/repository-conflict-controller.js";
import ResolutionProgress from "../lib/models/conflicts/resolution-progress.js";

const conflict = { filePath: "shared.txt" };
const conflictText = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n";

describe("RepositoryConflictController", () => {
  let host, root, editors, emitters, progress;

  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
    lumine.config.set("git-panel.graphicalConflictResolution", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createViewHost(host);
    editors = [];
    emitters = [];
    progress = new ResolutionProgress();
  });

  afterEach(async () => {
    await flushViews(async () => root?.destroy());
    host?.remove();
    editors?.forEach((editor) => editor.destroy());
    emitters?.forEach((emitter) => emitter.dispose());
  });

  function makeRepository(directory) {
    const emitter = new Emitter();
    emitters.push(emitter);
    const unsubscribe = jasmine.createSpy("unsubscribe from repository");
    return {
      getWorkingDirectoryPath: () => directory,
      getMergeConflicts: jasmine.createSpy("getMergeConflicts").and.resolveTo([conflict]),
      isRebasing: async () => false,
      onDidUpdate(callback) {
        const subscription = emitter.on("did-update", callback);
        return {
          dispose() {
            subscription.dispose();
            unsubscribe();
          },
        };
      },
      unsubscribe,
      didUpdate: () => emitter.emit("did-update"),
    };
  }

  function openEditor(directory) {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.getBuffer().setPath(path.join(directory, conflict.filePath));
    editor.setGrammar(lumine.grammars.grammarForId("text.plain"));
    editor.setText(conflictText);
    lumine.workspace.getActivePane().addItem(editor);
    return editor;
  }

  function select(repository) {
    return flushViews(async () =>
      root.update(
        <RepositoryConflictController
          repository={repository}
          workspace={lumine.workspace}
          config={lumine.config}
          commands={lumine.commands}
          resolutionProgress={progress}
        />,
      ),
    );
  }

  it("looks up each distinct conflict once without scanning every editor", async () => {
    const repository = makeRepository(path.resolve("repository"));
    repository.getMergeConflicts.and.resolveTo([
      ...Array(200).fill(conflict),
      { filePath: "other.txt" },
    ]);
    const lookup = jasmine.createSpy("lookup").and.returnValue([]);
    const controller = createViewModel(RepositoryConflictController, {
      repository,
      workspace: { getTextEditorsForPath: lookup },
      config: lumine.config,
    });
    controller.renderWithData(await controller.fetchData(repository));
    expect(lookup).toHaveBeenCalledTimes(2);
    await controller.destroy();
  });

  it("refreshes only affected paths and retires the original conflict after a rename", async () => {
    const directory = path.resolve("repository-a");
    const repository = makeRepository(directory);
    const editor = openEditor(directory);
    const original = editor.getPath();
    const addLayer = spyOn(editor, "addMarkerLayer").and.callThrough();
    const release = spyOn(progress, "clearBuffer").and.callThrough();
    await select(repository);
    const layer = addLayer.calls.mostRecent().returnValue;
    const render = spyOn(
      RepositoryConflictController.prototype,
      "renderWithData",
    ).and.callThrough();
    await flushViews(async () => {
      const unrelated = openEditor(path.resolve("repository-b"));
      unrelated.getBuffer().setPath(path.resolve("repository-b", "unrelated.txt"));
      unrelated.destroy();
    });
    expect(render).not.toHaveBeenCalled();

    await flushViews(async () => editor.getBuffer().setPath(path.join(directory, "moved.txt")));
    expect(layer.isDestroyed()).toBeTrue();
    expect(release).toHaveBeenCalledWith(original);
    await flushViews(async () => editor.getBuffer().setPath(original));
    expect(addLayer).toHaveBeenCalledTimes(2);
    expect(addLayer.calls.mostRecent().returnValue.isDestroyed()).toBeFalse();
  });

  it("only mounts conflict controls from the selected repository's accepted paths", async () => {
    const editorA = openEditor(path.resolve("repository-a"));
    const editorB = openEditor(path.resolve("repository-b"));
    const repositoryA = makeRepository(path.dirname(editorA.getPath()));
    const repositoryB = makeRepository(path.dirname(editorB.getPath()));
    const delayedB = Promise.withResolvers();
    repositoryB.getMergeConflicts.and.returnValue(delayedB.promise);
    const addLayerA = spyOn(editorA, "addMarkerLayer").and.callThrough();
    const addLayerB = spyOn(editorB, "addMarkerLayer").and.callThrough();

    await select(repositoryA);
    expect(addLayerA).toHaveBeenCalledTimes(1);
    const layerA = addLayerA.calls.mostRecent().returnValue;
    expect(layerA.getMarkerCount()).toBeGreaterThan(0);
    expect(addLayerB).not.toHaveBeenCalled();

    await select(repositoryB);
    expect(layerA.isDestroyed()).toBe(true);
    expect(repositoryA.unsubscribe).toHaveBeenCalledTimes(1);
    expect(addLayerB).not.toHaveBeenCalled();
    await flushViews(async () => delayedB.resolve([]));
    expect(addLayerB).not.toHaveBeenCalled();

    await flushViews(async () => {
      repositoryB.getMergeConflicts.and.resolveTo([conflict]);
      repositoryB.didUpdate();
    });
    expect(addLayerB).toHaveBeenCalledTimes(1);
    const layerB = addLayerB.calls.mostRecent().returnValue;
    expect(layerB.getMarkerCount()).toBeGreaterThan(0);

    await flushViews(async () => root.destroy());
    expect(layerB.isDestroyed()).toBe(true);
    expect(repositoryB.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("renders no conflict controls for a repository without a working directory", async () => {
    const editor = openEditor(path.resolve("repository-a"));
    const repositoryA = makeRepository(path.dirname(editor.getPath()));
    const repositoryB = makeRepository(null);
    const addLayer = spyOn(editor, "addMarkerLayer").and.callThrough();
    const consoleError = spyOn(console, "error");
    await select(repositoryA);
    expect(addLayer).toHaveBeenCalledTimes(1);
    const layer = addLayer.calls.mostRecent().returnValue;

    await select(repositoryB);
    expect(layer.isDestroyed()).toBe(true);
    expect(addLayer).toHaveBeenCalledTimes(1);
    expect(repositoryB.getMergeConflicts).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("discards delayed results from an earlier selection of the same repository", async () => {
    const editorA = openEditor(path.resolve("repository-a"));
    const editorB = openEditor(path.resolve("repository-b"));
    const repositoryA = makeRepository(path.dirname(editorA.getPath()));
    const repositoryB = makeRepository(path.dirname(editorB.getPath()));
    const earlierA = Promise.withResolvers();
    const delayedB = Promise.withResolvers();
    const currentA = Promise.withResolvers();
    repositoryA.getMergeConflicts.and.returnValues(earlierA.promise, currentA.promise);
    repositoryB.getMergeConflicts.and.returnValue(delayedB.promise);
    const addLayerA = spyOn(editorA, "addMarkerLayer").and.callThrough();
    const addLayerB = spyOn(editorB, "addMarkerLayer").and.callThrough();
    const consoleError = spyOn(console, "error");

    await select(repositoryA);
    await select(repositoryB);
    await select(repositoryA);
    expect(repositoryA.getMergeConflicts).toHaveBeenCalledTimes(2);
    expect(repositoryB.getMergeConflicts).toHaveBeenCalledTimes(1);

    await flushViews(async () => {
      earlierA.resolve([conflict]);
      delayedB.reject(new Error("Inactive repository read failed"));
    });
    expect(addLayerA).not.toHaveBeenCalled();
    expect(addLayerB).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();

    await flushViews(async () => currentA.resolve([conflict]));
    expect(addLayerA).toHaveBeenCalledTimes(1);
    expect(addLayerB).not.toHaveBeenCalled();
  });
});
