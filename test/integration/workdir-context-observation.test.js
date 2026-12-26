import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { Disposable, Emitter } from "lumine";

const requireCurrent = createRequire(import.meta.url);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("WorkdirContext observation leases", () => {
  let WorkdirContext, WorkdirContextPool, createRepoSym;
  let contexts, model, core, owner, add, observers, interests;

  const observer = (t, { ready = Promise.resolve(), closed = Promise.resolve() } = {}) => {
    const emitter = new Emitter();
    const value = {
      onDidChange: (cb) => emitter.on("change", cb),
      onDidInvalidate: (cb) => emitter.on("invalidate", cb),
      start: t.mock.fn(globalThis.mockResult.value(ready)),
      destroy: t.mock.fn(() => {
        emitter.dispose();
        return closed;
      }),
      change: (events) => emitter.emit("change", events),
    };
    observers.push(value);
    return value;
  };

  const createContext = (t, options = {}) => {
    const context = new WorkdirContext("C:/repository", {
      [createRepoSym]: () => model,
      ...options,
    });
    contexts.push(context);
    t.mock.method(context, "createChangeObserver", () => observer(t));
    return context;
  };

  beforeEach((t) => {
    contexts = [];
    // The absent repository is a singleton of the current context module.
    // Its pool, factory key and disposal must all use that same generation.
    ({ default: WorkdirContext, createRepoSym } = requireCurrent(
      "../../lib/models/workdir-context.js",
    ));
    WorkdirContextPool = requireCurrent("../../lib/models/workdir-context-pool.js").default;
    observers = [];
    interests = { status: 0, refs: 0 };
    const events = new Emitter();
    const cache = { clear: t.mock.fn() };
    model = {
      state: "present",
      isPresent: () => model.state === "present",
      isAbsent: () => model.state === "absent",
      isDestroyed: () => model.state === "destroyed",
      getLoadPromise: () => Promise.resolve(),
      getCache: () => cache,
      onDidChangeState: (cb) => events.on("state", cb),
      onDidGloballyInvalidate: (cb) => events.on("global", cb),
      acceptInvalidation: t.mock.fn(),
      refresh: t.mock.fn(),
      observeFilesystemChange: t.mock.fn(),
      destroy: t.mock.fn(() => {
        model.state = "destroyed";
        events.emit("state", {});
      }),
    };
    core = {
      onDidChangeStatusSnapshot: () => {
        interests.status++;
        return new Disposable(() => interests.status--);
      },
      onDidChangeRefsSnapshot: () => {
        interests.refs++;
        return new Disposable(() => interests.refs--);
      },
      refreshStatusSnapshot: t.mock.fn(globalThis.mockResult.resolve({})),
      refreshRefsSnapshot: t.mock.fn(globalThis.mockResult.resolve({})),
    };
    owner = { repository: core, dispose: t.mock.fn() };
    add = t.mock.method(lumine.repositories, "add", globalThis.mockResult.resolve(owner));
  });

  afterEach(async () => {
    for (const context of contexts) await context.destroy();
    WorkdirContext.destroyAbsent();
  });

  it("keeps cached models dormant until retained and suspends only after the last owner", async (t) => {
    const context = createContext(t);
    const retainedModel = context.getRepository();
    assert.equal(context.getChangeObserver(), null);
    assert.equal(add.mock.callCount(), 0);
    const first = context.retainObservation();
    const second = context.retainObservation();
    assert.equal(first.ready, second.ready);
    await first.ready;
    assert.equal(observers.length, 1);
    assert.deepEqual(interests, { status: 1, refs: 1 });
    first.dispose();
    first.dispose();
    assert.deepEqual(interests, { status: 1, refs: 1 });
    second.dispose();
    assert.deepEqual(interests, { status: 0, refs: 0 });
    assert.equal(context.getRepository(), retainedModel);
    assert.equal(retainedModel.destroy.mock.callCount(), 0);
    assert.equal(observers[0].destroy.mock.callCount(), 1);
  });

  it("waits for the previous observer to close before resuming with a new generation", async (t) => {
    const context = createContext(t);
    const started = deferred();
    const closed = deferred();
    context.createChangeObserver.mock.mockImplementation(() =>
      observers.length
        ? observer(t)
        : observer(t, { ready: started.promise, closed: closed.promise }),
    );
    const notification = t.mock.fn();
    context.onDidStartObserver(notification);
    const first = context.retainObservation();
    const firstReady = first.ready;
    await flush();
    first.dispose();
    assert.equal(await firstReady, null);
    const second = context.retainObservation();
    await flush();
    assert.equal(observers.length, 1);
    closed.resolve();
    await second.ready;
    started.resolve();
    await flush();
    assert.equal(observers.length, 2);
    assert.equal(notification.mock.callCount(), 1);
    second.dispose();
  });

  it("disposes a core add result that arrives after the last observation was released", async (t) => {
    const acquired = deferred();
    const mockResult = acquired.promise;
    add.mock.mockImplementation(() => mockResult);
    const context = createContext(t);
    const lease = context.retainObservation();
    const ready = lease.ready;
    await flush();
    assert.equal(add.mock.callCount(), 1);
    lease.dispose();
    assert.equal(await ready, null);
    acquired.resolve(owner);
    await flush();
    assert.equal(owner.dispose.mock.callCount(), 1);
    assert.deepEqual(interests, { status: 0, refs: 0 });
    assert.equal(core.refreshStatusSnapshot.mock.callCount(), 0);
  });

  it("cancels readiness and snapshot requests when destroyed during refresh", async (t) => {
    const status = deferred();
    const mockResult2 = status.promise;
    core.refreshStatusSnapshot.mock.mockImplementation(() => mockResult2);
    const context = createContext(t);
    const lease = context.retainObservation();
    const ready = lease.ready;
    await flush();
    const signal = core.refreshStatusSnapshot.mock.calls.at(-1).arguments[0].signal;
    await context.destroy();
    assert.equal(signal.aborted, true);
    assert.equal(await ready, null);
    assert.deepEqual(interests, { status: 0, refs: 0 });
    status.reject(new Error("late snapshot failure"));
    await flush();
    assert.equal(context.whenObservationReady(), context.whenObservationReady());
    assert.equal(await context.whenObservationReady(), null);
  });

  it("clears pre-handshake cache reads again only after fresh snapshots are ready", async (t) => {
    const context = createContext(t);
    const cache = model.getCache();
    const status = deferred();
    const mockResult3 = status.promise;
    core.refreshStatusSnapshot.mock.mockImplementation(() => mockResult3);
    const notification = t.mock.fn();
    context.onDidStartObserver(notification);
    const lease = context.retainObservation();
    assert.equal(cache.clear.mock.callCount(), 1);
    await flush();
    assert.equal(notification.mock.callCount(), 0);
    status.resolve({});
    await lease.ready;
    assert.equal(cache.clear.mock.callCount(), 2);
    assert.equal(notification.mock.callCount(), 1);
    lease.dispose();
  });

  it("waits for both core snapshots before reopening an observed view", async (t) => {
    const status = deferred();
    const refs = deferred();
    const mockResult4 = status.promise;
    core.refreshStatusSnapshot.mock.mockImplementation(() => mockResult4);
    const mockResult5 = refs.promise;
    core.refreshRefsSnapshot.mock.mockImplementation(() => mockResult5);
    const context = createContext(t);
    const lease = context.retainObservation();
    let ready = false;
    lease.ready.then(() => (ready = true));
    await flush();
    assert.equal(core.refreshStatusSnapshot.mock.callCount(), 1);
    assert.equal(core.refreshRefsSnapshot.mock.callCount(), 1);
    status.resolve({});
    await flush();
    assert.equal(ready, false);
    refs.resolve({});
    await lease.ready;
    assert.equal(ready, true);
    lease.dispose();
  });

  for (const state of ["empty", "absent"]) {
    it(`resolves readiness for ${state} repositories without watchers or core interests`, async (t) => {
      model.state = state;
      if (state === "absent")
        model.getLoadPromise = () => Promise.reject(new Error("absent never loads"));
      const context = createContext(t);
      const lease = context.retainObservation();
      assert.equal(await lease.ready, context);
      assert.deepEqual(observers, []);
      assert.equal(add.mock.callCount(), 0);
      lease.dispose();
    });
  }

  it("transfers pool owners on replacement and keeps absent readiness stable after clear", async (t) => {
    const pool = new WorkdirContextPool({ [createRepoSym]: () => model });
    const first = pool.add("C:/repository");
    contexts.push(first);
    t.mock.method(first, "createChangeObserver", () => observer(t));
    const lease = pool.retain("C:/repository");
    await lease.ready;
    const replacementModel = {
      ...model,
      state: "present",
      isPresent: () => true,
      isDestroyed: () => false,
      destroy: t.mock.fn(),
    };
    const next = pool.replace("C:/repository", { [createRepoSym]: () => replacementModel });
    contexts.push(next);
    t.mock.method(next, "createChangeObserver", () => observer(t));
    assert.equal(lease.context, next);
    await lease.ready;
    assert.equal(lease.context.getRepository(), replacementModel);
    assert.equal(observers.length, 2);
    assert.deepEqual(interests, { status: 1, refs: 1 });
    pool.clear();
    assert.equal(lease.context.isPresent(), false);
    assert.equal(lease.ready, lease.ready);
    lease.dispose();
  });
});
