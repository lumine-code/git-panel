import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";
import PaneItemHost from "../../lib/items/pane-item-host.js";

function createView(t) {
  const emitter = new Emitter();
  let destroyed = false;

  return {
    getTitle: () => "Hydrated title",
    getIconName: () => "hydrated-icon",
    serialize: () => ({ deserializer: "Hydrated", value: 1 }),
    customAction: () => "done",
    onDidChangeTitle: (callback) => emitter.on("did-change-title", callback),
    onDidChangeIcon: (callback) => emitter.on("did-change-icon", callback),
    onDidDestroy: (callback) => emitter.on("did-destroy", callback),
    onDidTerminatePendingState: (callback) => emitter.on("did-terminate-pending-state", callback),
    terminatePendingState: t.mock.fn(() => emitter.emit("did-terminate-pending-state")),
    emitTitleChange: () => emitter.emit("did-change-title"),
    destroy: t.mock.fn(() => {
      if (!destroyed) {
        destroyed = true;
        emitter.emit("did-destroy");
        emitter.dispose();
      }
    }),
  };
}

describe("Git PaneItemHost", () => {
  it("publishes a resolved URI once during hydration and keeps it for direct retargeting", (t) => {
    const host = PaneItemHost.create("example", { uri: "example://restored" });
    const changed = t.mock.fn();
    const title = t.mock.fn();
    const icon = t.mock.fn();
    host.onDidChangeURI(changed);
    host.onDidChangeTitle(title);
    host.onDidChangeIcon(icon);
    try {
      host.hydrate({ ...createView(t), getURI: () => "example://resolved" });
      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [
          [
            {
              oldURI: "example://restored",
              newURI: "example://resolved",
            },
          ],
        ],
      );
      assert.equal(title.mock.callCount(), 1);
      assert.equal(icon.mock.callCount(), 1);
      host.setURI("example://next");
      assert.equal(host.getURI(), "example://next");
      assert.equal(host.getPaneItemRevision(), 2);
    } finally {
      host.destroy();
    }
  });

  it("copies current view state and forwards cancellation without requiring hydration", (t) => {
    const copies = [];
    const factory = t.mock.fn(({ uri, deserialized }) => {
      const copy = PaneItemHost.create("example", { uri, hydrationProps: deserialized });
      copies.push(copy);
      return copy;
    });
    const host = PaneItemHost.create("example", {
      uri: "example://a",
      hydrationProps: { selectedTab: 0 },
      copyFactory: factory,
    });
    const cold = host.copy();
    assert.equal(host.copy, host.copy);
    assert.partialDeepStrictEqual(cold.getHydrationProps(), { selectedTab: 0 });
    host.hydrate({ ...createView(t), captureCopyState: () => ({ selectedTab: 3 }) });
    assert.equal(host.customAction, host.customAction);
    assert.deepEqual(host.copy().getHydrationProps(), { selectedTab: 3 });
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => host.copy({ signal: controller.signal }));
    assert.equal(factory.mock.callCount(), 2);
    host.setURI("example://b");
    host.setURI("example://a");
    assert.equal(host.getPaneItemRevision(), 2);
    host.destroy();
    assert.throws(() => host.copy());
    for (const copy of copies) copy.destroy();
  });

  it("declares singleton policy before any renderer is constructed", () => {
    const host = PaneItemHost.create("example", { copyable: false });
    assert.equal(host.canCopy(), false);
    assert.equal(host.copy(), null);
    host.destroy();
  });

  it("releases a captured copy snapshot when its provider rejects construction", (t) => {
    const copySnapshot = { dispose: t.mock.fn() };
    const host = PaneItemHost.create("example", {
      copyFactory: () => {
        throw new DOMException("Provider was unloaded", "AbortError");
      },
    });
    host.hydrate({ ...createView(t), captureCopyState: () => ({ copySnapshot }) });
    assert.throws(() => host.copy());
    assert.equal(copySnapshot.dispose.mock.callCount(), 1);
    host.destroy();
  });

  it("provides its pane contract and fallback serialization before hydration", () => {
    const host = PaneItemHost.create("example", {
      classPrefix: "git-panel",
      uri: "example://one",
      title: "Example",
      iconName: "file",
      defaultLocation: "right",
      allowedLocations: ["right", "left"],
      serializeFallback: () => ({ deserializer: "Example", uri: "example://one" }),
    });

    assert.equal(host.getURI(), "example://one");
    assert.equal(host.getTitle(), "Example");
    assert.equal(host.getIconName(), "file");
    assert.equal(host.getDefaultLocation(), "right");
    assert.deepEqual(host.getAllowedLocations(), ["right", "left"]);
    assert.equal(host.isHydrated(), false);
    assert.deepEqual(host.serialize(), { deserializer: "Example", uri: "example://one" });

    host.destroy();
  });

  it("hydrates once, resolves readiness, delegates view methods, and forwards metadata events", async (t) => {
    const host = PaneItemHost.create("example", {
      title: "Fallback",
      serializeFallback: () => ({ deserializer: "Example" }),
    });
    const view = createView(t);
    const titleChanged = t.mock.fn();
    host.onDidChangeTitle(titleChanged);

    assert.equal(host.hydrate(view), true);
    assert.equal(await host.whenHydrated(), view);
    assert.equal(host.getHydratedView(), view);
    assert.equal(host.customAction(), "done");
    assert.equal(host.getTitle(), "Hydrated title");
    assert.equal(host.getIconName(), "hydrated-icon");
    assert.deepEqual(host.serialize(), { deserializer: "Hydrated", value: 1 });

    const pendingTerminated = t.mock.fn();
    host.onDidTerminatePendingState(pendingTerminated);
    host.terminatePendingState();
    assert.equal(pendingTerminated.mock.callCount(), 1);
    assert.equal(view.terminatePendingState.mock.callCount(), 1);

    view.emitTitleChange();
    assert.ok(titleChanged.mock.callCount() > 0);
    assert.equal(host.hydrate(view), false);

    host.destroy();
  });

  it("rejects a different second view and destroys a view supplied after destroy", async (t) => {
    const host = PaneItemHost.create("example", {
      serializeFallback: () => ({ deserializer: "Example" }),
    });
    const firstView = createView(t);
    const secondView = createView(t);

    host.hydrate(firstView);
    assert.throws(() => host.hydrate(secondView));
    host.destroy();
    assert.equal(firstView.destroy.mock.callCount(), 1);
    assert.equal(host.hydrate(secondView), false);
    assert.equal(secondView.destroy.mock.callCount(), 1);
    assert.equal(host.isDestroyed(), true);
  });

  it("resolves pending readiness with null and emits destruction once", async (t) => {
    const host = PaneItemHost.create("example");
    const destroyed = t.mock.fn();
    host.onDidDestroy(destroyed);

    host.destroy();
    host.destroy();

    assert.equal(await host.whenHydrated(), null);
    assert.equal(destroyed.mock.callCount(), 1);
  });

  it("propagates destruction initiated by the hydrated view", (t) => {
    const host = PaneItemHost.create("example");
    const view = createView(t);
    const destroyed = t.mock.fn();
    host.onDidDestroy(destroyed);

    host.hydrate(view);
    view.destroy();

    assert.equal(host.isDestroyed(), true);
    assert.equal(host.getHydratedView(), null);
    assert.equal(destroyed.mock.callCount(), 1);
  });
});
