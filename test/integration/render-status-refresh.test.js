import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { createViewModel } from "../helpers/etch.js";
import PatchContainer from "../../lib/containers/patch-container.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildFilePatch, buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { COLLAPSED, DEFERRED, EXPANDED, REMOVED } from "../../lib/models/patch/patch.js";

const diff = (text = "after") => ({
  oldPath: "file.txt",
  newPath: "file.txt",
  oldMode: "100644",
  newMode: "100644",
  status: "modified",
  hunks: [
    {
      oldStartLine: 1,
      oldLineCount: 1,
      newStartLine: 1,
      newLineCount: 1,
      heading: "",
      lines: ["-before", `+${text}`],
    },
  ],
});

const filePatch = (filePath, renderStatus) => ({
  getKey: () => filePath,
  getRenderStatus: () => renderStatus,
  isPresent: () => true,
});

const multiFilePatch = (...filePatches) => ({ getFilePatches: () => filePatches });

describe("render status across patch refreshes", () => {
  const containers = [],
    sources = [];
  const own = (source) => {
    sources.push(source);
    return source;
  };
  const create = (document, props = {}) => {
    const container = createViewModel(PatchContainer, { document, ...props });
    containers.push(container);
    return container;
  };
  afterEach(() => {
    while (containers.length) containers.pop().willDestroy();
    while (sources.length) sources.pop().dispose();
  });

  it("preserves an initially expanded changed-file patch", async () => {
    let options;
    const initialPatch = own(buildFilePatch([diff()], { largeDiffThreshold: 10 }));
    const container = create(PatchDocument.file(import.meta.dirname, "file.txt", "unstaged"), {
      largeDiffThreshold: 0,
    });
    container.lastMultiFilePatch = initialPatch;
    container.patchBuffer = initialPatch.getPatchBuffer();
    const repository = {
      getFilePatchForPath: (_filePath, nextOptions) => {
        options = nextOptions;
        return own(buildFilePatch([diff()], nextOptions.builder));
      },
      hasDiscardHistory: () => false,
      isPartiallyStaged: () => false,
    };
    const result = await container.fetchData(repository);
    container.prepareData(result);
    assert.deepEqual(options.builder.renderStatusOverrides, { "file.txt": EXPANDED });
    assert.equal(options.patchBuffer, undefined);
    assert.equal(result.multiFilePatch.getFilePatches()[0].getRenderStatus(), EXPANDED);
    assert.equal(result.multiFilePatch.getBuffer().isEmpty(), false);
  });

  it("owns a cloned changed-file snapshot while keeping the cached source independent", async (t) => {
    let options;
    const source = own(buildFilePatch([diff()]));
    t.mock.method(source, "adoptBuffer");
    const repository = {
      getFilePatchForPath: (_path, nextOptions) => {
        options = nextOptions;
        return source;
      },
      hasDiscardHistory: () => false,
      isLoading: () => false,
      isPartiallyStaged: () => false,
    };
    const container = create(PatchDocument.file(import.meta.dirname, "file.txt", "unstaged"), {
      repository,
    });
    const data = await container.fetchData(repository);
    container.prepareData(data);
    container.renderWithData(data);
    assert.notEqual(data.multiFilePatch, source);
    assert.equal(container.patchBuffer, data.multiFilePatch.getPatchBuffer());
    assert.notEqual(data.multiFilePatch.getBuffer(), source.getBuffer());
    assert.equal(options.patchBuffer, undefined);
    assert.equal(source.adoptBuffer.mock.callCount(), 0);
    container.willDestroy();
    assert.equal(source.isDisposed(), false);
    assert.equal(source.getBuffer().isDestroyed(), false);
  });

  for (const name of ["onWillUpdatePatch", "onDidUpdatePatch"]) {
    for (const close of [false, true])
      it(
        "retires a patch after " + (close ? "teardown" : "a newer snapshot") + " in " + name,
        () => {
          const container = create(PatchDocument.file(import.meta.dirname, "file.txt", "unstaged"));
          const send = (text) => ({ multiFilePatch: own(buildFilePatch([diff(text)])) });
          const previous = send("accepted");
          container.prepareData(previous);
          const older = send("older");
          const next = send("latest");
          const source = older.multiFilePatch;
          const prepared = own(container.prepareNavigationData(older));
          const patch = prepared.data.multiFilePatch;
          const subscription = container[name](() => {
            subscription.dispose();
            if (close) container.willDestroy();
            else container.prepareData(next);
          });
          assert.throws(() => container.prepareData(prepared.data), { name: "AbortError" });
          assert.ok(patch.isDisposed(), "the superseded patch was not released");
          assert.ok(!source.isDisposed(), "the provider still owns its snapshot");
          if (close) assert.ok(!container.ownedSnapshot, "teardown must stay final");
          else {
            assert.ok(container.lastData === next, "the latest result must remain current");
            assert.equal(container.ownedSnapshot.patch.getBuffer().getText(), "before\nlatest");
            assert.ok(!container.ownedSnapshot.patch.isDisposed());
          }
        },
      );
  }

  it("copies the displayed snapshot after a superseded refresh", () => {
    const container = create(PatchDocument.file(import.meta.dirname, "file.txt", "unstaged"));
    const accepted = own(buildFilePatch([diff("accepted")]));
    const stale = own(buildFilePatch([diff("stale")]));
    container.prepareData({ multiFilePatch: accepted });
    stale.dispose();
    assert.throws(() => container.prepareData({ multiFilePatch: stale }), { name: "AbortError" });
    const copy = own(container.captureCopySnapshot());
    assert.equal(copy.data.multiFilePatch.getBuffer().getText(), "before\naccepted");
    assert.ok(copy.data.multiFilePatch.getPatchBuffer() !== container.patchBuffer);
    assert.equal(copy.data.multiFilePatch.getBuffer().getHistory().undoStack.length, 0);
    assert.equal(copy.data.multiFilePatch.getBuffer().getHistory().redoStack.length, 0);
  });

  it("adopts a changed-file patch only after its companion data is ready", async (t) => {
    let resolvePartialStage;
    const partialStage = new Promise((resolve) => {
      resolvePartialStage = resolve;
    });
    const initial = own(buildFilePatch([diff("current")]));
    const next = own(buildFilePatch([diff("next")]));
    const repository = {
      getFilePatchForPath: () => initial,
      hasDiscardHistory: () => false,
      isLoading: () => false,
      isPartiallyStaged: () => false,
    };
    const container = create(PatchDocument.file(import.meta.dirname, "file.txt", "unstaged"), {
      repository,
    });
    const initialData = await container.fetchData(repository);
    container.prepareData(initialData);
    container.renderWithData(initialData);
    const currentBuffer = container.patchBuffer;
    const adopt = t.mock.method(currentBuffer, "adopt");
    const willUpdate = t.mock.fn(),
      didUpdate = t.mock.fn();
    const willSub = container.onWillUpdatePatch(willUpdate),
      didSub = container.onDidUpdatePatch(didUpdate);
    repository.getFilePatchForPath = () => next;
    repository.isPartiallyStaged = () => partialStage;
    const fetch = container.fetchData(repository);
    await Promise.resolve();
    assert.ok(currentBuffer.getBuffer().getText().includes("current"));
    assert.equal(willUpdate.mock.callCount(), 0);
    resolvePartialStage(false);
    const data = await fetch;
    assert.ok(currentBuffer.getBuffer().getText().includes("current"));
    assert.equal(willUpdate.mock.callCount(), 0);
    container.prepareData(data);
    assert.equal(data.multiFilePatch.getPatchBuffer(), currentBuffer);
    assert.equal(adopt.mock.callCount(), 1);
    assert.equal(adopt.mock.calls[0].arguments[0], next.getPatchBuffer());
    assert.ok(currentBuffer.getBuffer().getText().includes("next"));
    assert.notEqual(next.getBuffer(), currentBuffer.getBuffer());
    assert.equal(willUpdate.mock.callCount(), 1);
    assert.deepEqual(globalThis.callArgs(didUpdate), [[data.multiFilePatch]]);
    willSub.dispose();
    didSub.dispose();
  });

  it("uses the live statuses from the current staged-all preview on its next refresh", async () => {
    let options;
    const container = create(PatchDocument.staged(import.meta.dirname));
    container.state.renderStatusOverrides = { "remembered.txt": COLLAPSED };
    container.lastMultiFilePatch = multiFilePatch(
      filePatch("expanded.txt", EXPANDED),
      filePatch("deferred.txt", DEFERRED),
      filePatch("removed.txt", REMOVED),
    );
    const repository = {
      getStagedChangesPatch: (nextOptions) => {
        options = nextOptions;
        return own(buildMultiFilePatch([]));
      },
    };
    const data = await container.fetchData(repository);
    container.prepareData(data);
    assert.deepEqual(options.builder.renderStatusOverrides, {
      "remembered.txt": COLLAPSED,
      "expanded.txt": EXPANDED,
      "deferred.txt": DEFERRED,
    });
  });

  it("refreshes staged-all snapshots in the live buffer without changing either cached source", async () => {
    let options;
    const initial = own(buildMultiFilePatch([diff("cached")]));
    const refreshed = own(buildMultiFilePatch([diff("refreshed")]));
    let calls = 0;
    const repository = {
      getStagedChangesPatch: (nextOptions) => {
        options = nextOptions;
        return calls++ === 0 ? initial : refreshed;
      },
      isLoading: () => false,
    };
    const container = create(PatchDocument.staged(import.meta.dirname), { repository });
    const initialData = await container.fetchData(repository);
    container.prepareData(initialData);
    container.renderWithData(initialData);
    const liveBuffer = container.patchBuffer;
    const data = await container.fetchData(repository);
    assert.equal(options.patchBuffer, undefined);
    assert.equal(data.multiFilePatch, refreshed);
    assert.ok(liveBuffer.getBuffer().getText().includes("cached"));
    container.prepareData(data);
    assert.equal(data.multiFilePatch.getPatchBuffer(), liveBuffer);
    assert.ok(liveBuffer.getBuffer().getText().includes("refreshed"));
    assert.ok(initial.getBuffer().getText().includes("cached"));
    assert.notEqual(refreshed.getBuffer(), liveBuffer.getBuffer());
  });
});
