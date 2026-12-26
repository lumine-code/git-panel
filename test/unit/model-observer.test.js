"use strict";

const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");

const { EventEmitter } = require("node:events");

const { default: ModelObserver } = require("../../lib/models/model-observer.js");

function sequence(...values) {
  return () => values.shift();
}

describe("ModelObserver", () => {
  let model;

  function createModel() {
    const events = new EventEmitter();
    return {
      isDestroyed: () => false,
      onDidUpdate(callback) {
        events.on("did-update", callback);
        return { dispose: () => events.off("did-update", callback) };
      },
      update: () => events.emit("did-update"),
    };
  }

  beforeEach(() => {
    model = createModel();
  });

  it("does not publish a fetch result superseded by a pending model update", async (t) => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const fetchData = t.mock.fn(sequence(first.promise, second.promise));
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData, didUpdate });

    observer.setActiveModel(model);
    didUpdate.mock.resetCalls();
    model.update();

    first.resolve("stale");
    await observer.getLastModelDataRefreshPromise();
    assert.equal(fetchData.mock.callCount(), 2);

    assert.equal(observer.getActiveModelData(), null);
    assert.equal(didUpdate.mock.callCount(), 0);

    second.resolve("fresh");
    await observer.getLastModelDataRefreshPromise();

    assert.equal(observer.getActiveModelData(), "fresh");
    assert.equal(didUpdate.mock.callCount(), 1);
    observer.destroy();
  });

  it("publishes a fetch result when no newer update is pending", async (t) => {
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({
      fetchData: () => Promise.resolve("current"),
      didUpdate,
    });

    await observer.setActiveModel(model);

    assert.equal(observer.getActiveModelData(), "current");
    assert.equal(didUpdate.mock.callCount(), 2);
    observer.destroy();
  });

  for (const error of [
    Object.assign(new Error("Git cache read was superseded"), { code: "ABORT_ERR" }),
    Object.assign(new Error("Git patch was superseded"), { name: "AbortError" }),
  ]) {
    it(`keeps the accepted snapshot while a pending refresh supersedes ${error.code || error.name}`, async (t) => {
      const superseded = Promise.withResolvers();
      const latest = Promise.withResolvers();
      const fetchData = t.mock.fn(
        sequence(Promise.resolve("accepted"), superseded.promise, latest.promise),
      );
      const didUpdate = t.mock.fn();
      const observer = new ModelObserver({ fetchData, didUpdate });
      t.mock.method(console, "error", () => {});
      await observer.setActiveModel(model);
      didUpdate.mock.resetCalls();

      model.update();
      model.update();
      superseded.reject(error);
      await observer.getLastModelDataRefreshPromise();
      assert.equal(fetchData.mock.callCount(), 3);

      assert.equal(observer.getActiveModelData(), "accepted");
      assert.equal(didUpdate.mock.callCount(), 0);
      assert.equal(console.error.mock.callCount(), 0);
      latest.resolve("latest");
      await observer.getLastModelDataRefreshPromise();
      assert.equal(observer.getActiveModelData(), "latest");
      assert.deepEqual(
        didUpdate.mock.calls.map((call) => call.arguments),
        [[model]],
      );
      observer.destroy();
    });
  }

  it("keeps accepted data for a live aborted read without starting a retry loop", async (t) => {
    const aborted = Object.assign(new Error("Read canceled"), { name: "AbortError" });
    let requested = 0;
    const fetchData = t.mock.fn(() =>
      ++requested === 1 ? Promise.resolve("accepted") : Promise.reject(aborted),
    );
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData, didUpdate });
    t.mock.method(console, "error", () => {});
    await observer.setActiveModel(model);
    didUpdate.mock.resetCalls();

    await observer.refreshModelData();

    assert.equal(observer.getActiveModelData(), "accepted");
    assert.equal(didUpdate.mock.callCount(), 0);
    assert.equal(fetchData.mock.callCount(), 2);
    assert.equal(console.error.mock.callCount(), 0);
    observer.destroy();
  });

  it("restores accepted data when preparation rejects a fetched snapshot before publication", async (t) => {
    const latest = Promise.withResolvers();
    const fetchData = t.mock.fn(
      sequence(Promise.resolve("accepted"), Promise.resolve("superseded"), latest.promise),
    );
    const published = [];
    const didUpdate = t.mock.fn(() => {
      const data = observer.getActiveModelData();
      if (data === "superseded") {
        model.update();
        throw Object.assign(new Error("Git patch was superseded"), { name: "AbortError" });
      }
      published.push(data);
    });
    const observer = new ModelObserver({ fetchData, didUpdate });
    await observer.setActiveModel(model);
    published.length = 0;
    didUpdate.mock.resetCalls();

    model.update();
    await observer.getLastModelDataRefreshPromise();
    assert.equal(fetchData.mock.callCount(), 3);

    assert.equal(observer.getActiveModelData(), "accepted");
    assert.deepEqual(published, []);
    assert.equal(didUpdate.mock.callCount(), 1);
    latest.resolve("latest");
    await observer.getLastModelDataRefreshPromise();
    assert.deepEqual(published, ["latest"]);
    observer.destroy();
  });

  it("clears obsolete data for a terminal failure even when a newer update is pending", async (t) => {
    const unavailable = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const fetchData = t.mock.fn(
      sequence(Promise.resolve("accepted"), unavailable.promise, latest.promise),
    );
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData, didUpdate });
    await observer.setActiveModel(model);
    didUpdate.mock.resetCalls();

    model.update();
    model.update();
    unavailable.reject(
      Object.assign(new Error("Repository removed"), {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        name: "AbortError",
      }),
    );
    await observer.getLastModelDataRefreshPromise();
    assert.equal(fetchData.mock.callCount(), 3);

    assert.equal(observer.getActiveModelData(), null);
    assert.deepEqual(
      didUpdate.mock.calls.map((call) => call.arguments),
      [[model]],
    );
    latest.resolve("replacement");
    await observer.getLastModelDataRefreshPromise();
    assert.equal(observer.getActiveModelData(), "replacement");
    observer.destroy();
  });

  it("does not restore a repository after the active context was cleared", async (t) => {
    const read = Promise.withResolvers();
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData: () => read.promise, didUpdate });
    const refresh = observer.setActiveModel(model);

    observer.setActiveModel(null);
    didUpdate.mock.resetCalls();
    read.resolve("removed repository");
    await refresh;

    assert.equal(observer.getActiveModel(), null);
    assert.equal(observer.getActiveModelData(), null);
    assert.equal(didUpdate.mock.callCount(), 0);
    observer.destroy();
  });

  it("keeps a replacement repository's pending refresh when an older read completes", async (t) => {
    const previous = Promise.withResolvers();
    const current = Promise.withResolvers();
    const currentModel = createModel();
    const fetchData = t.mock.fn(
      sequence(previous.promise, current.promise, Promise.resolve("fresh replacement")),
    );
    const observer = new ModelObserver({ fetchData });
    const previousRefresh = observer.setActiveModel(model);
    observer.setActiveModel(currentModel);
    currentModel.update();

    previous.resolve("old repository");
    await previousRefresh;

    assert.equal(observer.inProgress, true);
    assert.equal(observer.hasPendingUpdate(), true);
    assert.equal(fetchData.mock.callCount(), 2);
    assert.equal(observer.getActiveModelData(), null);

    current.resolve("superseded replacement");
    await observer.getLastModelDataRefreshPromise();
    assert.equal(fetchData.mock.callCount(), 3);
    await observer.getLastModelDataRefreshPromise();

    assert.equal(observer.getActiveModel(), currentModel);
    assert.equal(observer.getActiveModelData(), "fresh replacement");
    assert.equal(observer.inProgress, false);
    observer.destroy();
  });

  it("clears data when a background read finds the repository's working directory missing", async (t) => {
    const error = new Error(
      "Git repository is unavailable during history: working-directory-missing",
    );
    error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
    const fetchData = t.mock.fn();
    // Reject only when the second read starts, so the failure represents a
    // repository disappearing after its initial data was already published.
    let requested = 0;
    fetchData.mock.mockImplementation(() =>
      ++requested === 1 ? Promise.resolve("available data") : Promise.reject(error),
    );
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData, didUpdate });
    t.mock.method(console, "error", () => {});
    await observer.setActiveModel(model);
    didUpdate.mock.resetCalls();

    model.update();
    await observer.getLastModelDataRefreshPromise();

    assert.equal(observer.getActiveModelData(), null);
    assert.deepEqual(
      didUpdate.mock.calls.map((call) => call.arguments),
      [[model]],
    );
    assert.equal(console.error.mock.callCount(), 0);
    observer.destroy();
  });

  it("does not report a failure from the previous repository after switching context", async (t) => {
    const previous = Promise.withResolvers();
    const currentModel = createModel();
    const fetchData = t.mock.fn(sequence(previous.promise, Promise.resolve("current repository")));
    const observer = new ModelObserver({ fetchData });
    t.mock.method(console, "error", () => {});
    const previousRefresh = observer.setActiveModel(model);
    await observer.setActiveModel(currentModel);

    previous.reject(new Error("Old repository failed"));
    await previousRefresh;

    assert.equal(observer.getActiveModelData(), "current repository");
    assert.equal(console.error.mock.callCount(), 0);
    observer.destroy();
  });

  it("reports an unexpected current failure and keeps the last available data", async (t) => {
    const error = new Error("Git history is corrupt");
    let unavailable = false;
    const observer = new ModelObserver({
      fetchData: () => (unavailable ? Promise.reject(error) : Promise.resolve("last data")),
    });
    t.mock.method(console, "error", () => {});
    await observer.setActiveModel(model);
    unavailable = true;

    model.update();
    await observer.getLastModelDataRefreshPromise();

    assert.equal(observer.getActiveModelData(), "last data");
    assert.ok(
      console.error.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Git panel model data refresh failed", error]),
      ),
    );
    observer.destroy();
  });

  it("does not publish a result after the repository is destroyed", async (t) => {
    const read = Promise.withResolvers();
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData: () => read.promise, didUpdate });
    const refresh = observer.setActiveModel(model);
    didUpdate.mock.resetCalls();
    model.isDestroyed = () => true;
    read.resolve("destroyed repository");

    await refresh;

    assert.equal(observer.getActiveModelData(), null);
    assert.equal(didUpdate.mock.callCount(), 0);
    observer.destroy();
  });

  it("does not publish or start a queued read after the observer is destroyed", async (t) => {
    const read = Promise.withResolvers();
    const fetchData = t.mock.fn(() => read.promise);
    const didUpdate = t.mock.fn();
    const observer = new ModelObserver({ fetchData, didUpdate });
    const refresh = observer.setActiveModel(model);
    model.update();
    observer.destroy();
    didUpdate.mock.resetCalls();
    read.resolve("disposed observer");

    await refresh;
    model.update();
    observer.refreshModelData();
    observer.setActiveModel(model);

    assert.equal(observer.getActiveModelData(), null);
    assert.equal(didUpdate.mock.callCount(), 0);
    assert.equal(fetchData.mock.callCount(), 1);
    assert.equal(observer.hasPendingUpdate(), false);
  });
});
