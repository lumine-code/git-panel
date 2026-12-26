/** @babel */
/** @jsx h */
import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import path from "node:path";
import { Emitter } from "lumine";
import { h, flushViews, createViewHost, createViewModel } from "../helpers/etch.js";

import RepositoryConflictController from "../../lib/controllers/repository-conflict-controller.js";
import ResolutionProgress from "../../lib/models/conflicts/resolution-progress.js";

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

  function makeRepository(t, directory) {
    const emitter = new Emitter();
    emitters.push(emitter);
    const unsubscribe = t.mock.fn();
    return {
      getWorkingDirectoryPath: () => directory,
      getMergeConflicts: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([conflict]),
      ),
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

  it("looks up each distinct conflict once without scanning every editor", async (t) => {
    const repository = makeRepository(t, path.resolve("repository"));
    const mockResult = [...Array(200).fill(conflict), { filePath: "other.txt" }];
    repository.getMergeConflicts.mock.mockImplementation(async () => mockResult);
    const mockResult2 = [];
    const lookup = t.mock.fn(() => mockResult2);
    const controller = createViewModel(RepositoryConflictController, {
      repository,
      workspace: { getTextEditorsForPath: lookup },
      config: lumine.config,
    });
    controller.renderWithData(await controller.fetchData(repository));
    assert.equal(lookup.mock.callCount(), 2);
    await controller.destroy();
  });

  it("refreshes only affected paths and retires the original conflict after a rename", async (t) => {
    const directory = path.resolve("repository-a");
    const repository = makeRepository(t, directory);
    const editor = openEditor(directory);
    const original = editor.getPath();
    const addLayer = t.mock.method(editor, "addMarkerLayer");
    const release = t.mock.method(progress, "clearBuffer");
    await select(repository);
    const layer = addLayer.mock.calls.at(-1).result;
    const render = t.mock.method(RepositoryConflictController.prototype, "renderWithData");
    await flushViews(async () => {
      const unrelated = openEditor(path.resolve("repository-b"));
      unrelated.getBuffer().setPath(path.resolve("repository-b", "unrelated.txt"));
      unrelated.destroy();
    });
    assert.equal(render.mock.callCount(), 0);

    await flushViews(async () => editor.getBuffer().setPath(path.join(directory, "moved.txt")));
    assert.equal(layer.isDestroyed(), true);
    assert.ok(release.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [original])));
    await flushViews(async () => editor.getBuffer().setPath(original));
    assert.equal(addLayer.mock.callCount(), 2);
    assert.equal(addLayer.mock.calls.at(-1).result.isDestroyed(), false);
  });

  it("only mounts conflict controls from the selected repository's accepted paths", async (t) => {
    const editorA = openEditor(path.resolve("repository-a"));
    const editorB = openEditor(path.resolve("repository-b"));
    const repositoryA = makeRepository(t, path.dirname(editorA.getPath()));
    const repositoryB = makeRepository(t, path.dirname(editorB.getPath()));
    const delayedB = Promise.withResolvers();
    const mockResult3 = delayedB.promise;
    repositoryB.getMergeConflicts.mock.mockImplementation(() => mockResult3);
    const addLayerA = t.mock.method(editorA, "addMarkerLayer");
    const addLayerB = t.mock.method(editorB, "addMarkerLayer");

    await select(repositoryA);
    assert.equal(addLayerA.mock.callCount(), 1);
    const layerA = addLayerA.mock.calls.at(-1).result;
    assert.ok(layerA.getMarkerCount() > 0);
    assert.equal(addLayerB.mock.callCount(), 0);

    await select(repositoryB);
    assert.equal(layerA.isDestroyed(), true);
    assert.equal(repositoryA.unsubscribe.mock.callCount(), 1);
    assert.equal(addLayerB.mock.callCount(), 0);
    await flushViews(async () => delayedB.resolve([]));
    assert.equal(addLayerB.mock.callCount(), 0);

    await flushViews(async () => {
      const mockResult4 = [conflict];
      repositoryB.getMergeConflicts.mock.mockImplementation(async () => mockResult4);
      repositoryB.didUpdate();
    });
    assert.equal(addLayerB.mock.callCount(), 1);
    const layerB = addLayerB.mock.calls.at(-1).result;
    assert.ok(layerB.getMarkerCount() > 0);

    await flushViews(async () => root.destroy());
    assert.equal(layerB.isDestroyed(), true);
    assert.equal(repositoryB.unsubscribe.mock.callCount(), 1);
  });

  it("renders no conflict controls for a repository without a working directory", async (t) => {
    const editor = openEditor(path.resolve("repository-a"));
    const repositoryA = makeRepository(t, path.dirname(editor.getPath()));
    const repositoryB = makeRepository(t, null);
    const addLayer = t.mock.method(editor, "addMarkerLayer");
    const consoleError = t.mock.method(console, "error", () => {});
    await select(repositoryA);
    assert.equal(addLayer.mock.callCount(), 1);
    const layer = addLayer.mock.calls.at(-1).result;

    await select(repositoryB);
    assert.equal(layer.isDestroyed(), true);
    assert.equal(addLayer.mock.callCount(), 1);
    assert.equal(repositoryB.getMergeConflicts.mock.callCount(), 0);
    assert.equal(consoleError.mock.callCount(), 0);
  });

  it("discards delayed results from an earlier selection of the same repository", async (t) => {
    const editorA = openEditor(path.resolve("repository-a"));
    const editorB = openEditor(path.resolve("repository-b"));
    const repositoryA = makeRepository(t, path.dirname(editorA.getPath()));
    const repositoryB = makeRepository(t, path.dirname(editorB.getPath()));
    const earlierA = Promise.withResolvers();
    const delayedB = Promise.withResolvers();
    const currentA = Promise.withResolvers();
    repositoryA.getMergeConflicts.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([earlierA.promise, currentA.promise]),
    );
    const mockResult5 = delayedB.promise;
    repositoryB.getMergeConflicts.mock.mockImplementation(() => mockResult5);
    const addLayerA = t.mock.method(editorA, "addMarkerLayer");
    const addLayerB = t.mock.method(editorB, "addMarkerLayer");
    const consoleError = t.mock.method(console, "error", () => {});

    await select(repositoryA);
    await select(repositoryB);
    await select(repositoryA);
    assert.equal(repositoryA.getMergeConflicts.mock.callCount(), 2);
    assert.equal(repositoryB.getMergeConflicts.mock.callCount(), 1);

    await flushViews(async () => {
      earlierA.resolve([conflict]);
      delayedB.reject(new Error("Inactive repository read failed"));
    });
    assert.equal(addLayerA.mock.callCount(), 0);
    assert.equal(addLayerB.mock.callCount(), 0);
    assert.equal(consoleError.mock.callCount(), 0);

    await flushViews(async () => currentA.resolve([conflict]));
    assert.equal(addLayerA.mock.callCount(), 1);
    assert.equal(addLayerB.mock.callCount(), 0);
  });
});
