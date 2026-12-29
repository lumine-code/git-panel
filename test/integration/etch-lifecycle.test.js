import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { createRequire } from "node:module";
import path from "path";
import { TextBuffer } from "lumine";

const require = createRequire(import.meta.url);

describe("git-panel native Etch lifecycle", () => {
  let View, h, Editor, Commands, Command, RefHolder, MarkerLayer, Marker, Decoration;
  let container;
  const ownedViews = new Set();
  const ownedEditors = new Set();
  const suppliedBuffers = new Set();

  function moduleDefault(modulePath) {
    const loaded = require(modulePath);
    return loaded.default || loaded;
  }

  async function settle() {
    await globalThis.flushMicrotasks();
    lumine.views.updateDocument(() => {});
    await lumine.views.getNextUpdatePromise();
    await globalThis.flushMicrotasks();
  }

  function own(view) {
    ownedViews.add(view);
    container.appendChild(view.element);
    return view;
  }

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    ({ View, h } = require("../../lib/etch/view"));
    Editor = moduleDefault("../../lib/lumine/lumine-text-editor");
    ({ default: Commands, Command } = require("../../lib/lumine/commands"));
    RefHolder = moduleDefault("../../lib/models/ref-holder");
    MarkerLayer = moduleDefault("../../lib/lumine/marker-layer");
    Marker = moduleDefault("../../lib/lumine/marker");
    Decoration = moduleDefault("../../lib/lumine/decoration");
    container = document.createElement("div");
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    for (const view of ownedViews) await view.destroy();
    ownedViews.clear();
    for (const editor of ownedEditors) if (!editor.isDestroyed()) editor.destroy();
    ownedEditors.clear();
    for (const buffer of suppliedBuffers) if (!buffer.isDestroyed()) buffer.release();
    suppliedBuffers.clear();
    await settle();
    container.remove();
  });

  it("coalesces 500 state changes into one scheduled DOM update", async () => {
    let renders = 0;
    class Counter extends View {
      constructor() {
        super();
        this.state = { value: 0 };
        this.initialize();
      }
      render() {
        renders++;
        return h("output", null, this.state.value);
      }
    }
    const counter = own(new Counter());
    const completions = [];
    for (let value = 1; value <= 500; value++) completions.push(counter.updateState({ value }));
    assert.equal(renders, 1);
    assert.equal(counter.element.textContent, "0");
    await settle();
    await Promise.all(completions);
    assert.equal(renders, 2);
    assert.equal(counter.element.textContent, "500");
  });

  it("skips equal props in pure views while preserving children, state and queued callbacks", async (t) => {
    const { PureView } = require("../../lib/etch/view");
    const completed = t.mock.fn();
    let renders = 0;
    class Label extends PureView {
      static defaultProps = { prefix: "A" };
      render() {
        renders++;
        return h("div", null, this.props.prefix, this.state.value, this.props.children);
      }
    }
    const view = own(new Label().initialize());
    await view.update({ prefix: "A" }, []);
    assert.equal(renders, 1);
    const pending = view.updateState({ value: "B" }, completed);
    await view.update({});
    assert.equal(completed.mock.callCount(), 1);
    await pending;
    assert.equal(view.element.textContent, "AB");
    await view.update({}, ["C"]);
    assert.equal(view.element.textContent, "ABC");
    await view.update({ prefix: "D" });
    assert.equal(view.element.textContent, "DB");
    await view.update({});
    assert.equal(view.element.textContent, "AB");
    const before = renders;
    await view.invalidate();
    assert.equal(renders, before + 1);
  });

  it("discards queued writes, reads and callbacks and destroys children once", async (t) => {
    let child,
      childDestructions = 0,
      reads = 0,
      renders = 0;
    const callbacks = t.mock.fn();
    const childRef = new RefHolder();
    const buttonRef = new RefHolder();
    class Child extends View {
      constructor(props, children) {
        super(props, children);
        this.initialize();
      }
      render() {
        return h("span", { ref: "content" }, "child");
      }
      willDestroy() {
        childDestructions++;
      }
    }
    class Parent extends View {
      constructor() {
        super();
        this.initialize();
      }
      render() {
        renders++;
        return h(
          "div",
          null,
          h("button", { ref: buttonRef.setter }),
          h(Child, {
            ref: (value) => {
              child = value || child;
              childRef.setter(value);
            },
          }),
        );
      }
      readAfterUpdate() {
        reads++;
      }
    }
    const parent = own(new Parent());
    parent.updateSync();
    const queued = parent.updateState({ value: "pending" }, callbacks);
    const beforeDestroy = renders;
    await parent.destroy();
    await parent.destroy();
    await parent.updateState({ value: "too late" }, callbacks);
    await settle();
    await queued;
    assert.equal(renders, beforeDestroy);
    assert.equal(reads, 0);
    assert.equal(callbacks.mock.callCount(), 0);
    assert.equal(childDestructions, 1);
    assert.equal(child.destroyed, true);
    assert.equal(parent.element.isConnected, false);
    assert.equal(parent.virtualNode, null);
    assert.equal(child.refs.content, undefined);
    assert.equal(childRef.isEmpty(), true);
    assert.equal(buttonRef.isEmpty(), true);
  });

  it("disposes commands and clears refs after a mounted owner is destroyed", async (t) => {
    const target = new RefHolder();
    const invoked = t.mock.fn();
    class Owner extends View {
      constructor() {
        super();
        this.initialize();
      }
      render() {
        return h(
          "div",
          { ref: target.setter },
          h(
            Commands,
            { registry: lumine.commands, target },
            h(Command, { command: "git-panel:etch-lifecycle-action", callback: invoked }),
          ),
        );
      }
    }
    const owner = own(new Owner());
    const element = target.get();
    await lumine.commands.dispatch(element, "git-panel:etch-lifecycle-action");
    assert.equal(invoked.mock.callCount(), 1);
    await owner.destroy();
    assert.equal(target.isEmpty(), true);
    assert.equal(
      lumine.commands
        .findCommands({ target: element })
        .some(({ name }) => name === "git-panel:etch-lifecycle-action"),
      false,
    );
    await lumine.commands.dispatch(element, "git-panel:etch-lifecycle-action");
    assert.equal(invoked.mock.callCount(), 1);
  });

  it("releases an owned buffer once and preserves a supplied owner's retain across repeated mounts", async (t) => {
    const owned = own(new Editor());
    const ownBuffer = owned.getModel().getBuffer();
    const releaseOwned = t.mock.method(ownBuffer, "release");
    await owned.destroy();
    await owned.destroy();
    assert.equal(releaseOwned.mock.callCount(), 1);
    assert.equal(ownBuffer.isDestroyed(), true);

    const buffer = new TextBuffer("supplied content").retain();
    suppliedBuffers.add(buffer);
    const retained = t.mock.method(buffer, "retain");
    const released = t.mock.method(buffer, "release");
    for (let index = 0; index < 20; index++) {
      const modelRef = new RefHolder();
      const view = own(new Editor({ buffer, refModel: modelRef }));
      assert.equal(view.getModel().getBuffer(), buffer);
      assert.equal(modelRef.get(), view.getModel());
      view.invalidate();
      await view.destroy();
      await view.destroy();
      assert.equal(modelRef.isEmpty(), true);
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(buffer.getText(), "supplied content");
    }
    await settle();
    assert.equal(retained.mock.callCount(), 20);
    assert.equal(released.mock.callCount(), 20);
    assert.equal(buffer.isRetained(), true);
  });

  it("moves owned marker resources to the new editor without retaining the old layer", async () => {
    const first = lumine.workspace.buildTextEditor();
    const second = lumine.workspace.buildTextEditor();
    ownedEditors.add(first);
    ownedEditors.add(second);
    first.setText("first file");
    second.setText("second file");
    let layer;
    const children = [
      h(
        Marker,
        {
          bufferRange: [
            [0, 0],
            [0, 3],
          ],
        },
        h(Decoration, { type: "highlight", className: "etch-lifecycle-highlight" }),
      ),
    ];
    const layerView = own(
      new MarkerLayer(
        {
          editor: first,
          handleLayer: (value) => {
            layer = value;
          },
        },
        children,
      ),
    );
    const oldLayer = layer;
    assert.equal(oldLayer.getMarkerCount(), 1);
    assert.equal(first.getDecorations({ class: "etch-lifecycle-highlight" }).length, 1);
    await layerView.update(
      {
        editor: second,
        handleLayer: (value) => {
          layer = value;
        },
      },
      children,
    );
    await settle();
    assert.equal(oldLayer.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 1);
    assert.equal(first.getDecorations({ class: "etch-lifecycle-highlight" }).length, 0);
    assert.equal(second.getDecorations({ class: "etch-lifecycle-highlight" }).length, 1);
    await layerView.destroy();
    assert.equal(second.getDecorations({ class: "etch-lifecycle-highlight" }).length, 0);
  });

  it("unwinds already-created editors when a later child fails to initialize", (t) => {
    const buildEditor = t.mock.method(lumine.workspace, "buildTextEditor");
    const editorRef = new RefHolder();
    class Failure extends View {
      constructor(props, children) {
        super(props, children);
        this.initialize();
      }
      render() {
        throw new Error("intentional native child failure");
      }
    }
    class Owner extends View {
      constructor() {
        super();
        this.initialize();
      }
      render() {
        return h("div", null, h(Editor, { ref: editorRef.setter }), h(Failure));
      }
    }
    assert.throws(
      () => new Owner(),
      (error) => error instanceof Error && error.message === "intentional native child failure",
    );
    const editor = buildEditor.mock.calls.at(-1).result;
    assert.equal(editor.isDestroyed(), true);
    assert.equal(editor.getBuffer().isDestroyed(), true);
    assert.equal(editorRef.isEmpty(), true);
  });

  it("rejects a failed native render while healthy peers update and a later render recovers", async (t) => {
    const error = new Error("intentional native update failure");
    const reported = t.mock.method(console, "error", () => {});
    const callback = t.mock.fn();
    class Renderer extends View {
      constructor() {
        super();
        this.state = { fail: false, value: "before" };
        this.initialize();
      }
      render() {
        if (this.state.fail) throw error;
        return h("output", null, this.state.value);
      }
    }
    const broken = own(new Renderer());
    const healthy = own(new Renderer());
    const rejection = assert.rejects(
      broken.updateState({ fail: true }, callback),
      (reason) => reason === error,
    );
    const successful = healthy.updateState({ value: "healthy" });
    await settle();
    await rejection;
    await successful;
    assert.equal(healthy.element.textContent, "healthy");
    assert.equal(broken.element.textContent, "before");
    assert.deepEqual(globalThis.callArgs(reported), [["Native panel update failed", error]]);
    assert.equal(callback.mock.callCount(), 0);
    await broken.updateState({ fail: false, value: "recovered" });
    await settle();
    assert.equal(broken.element.textContent, "recovered");
    assert.equal(callback.mock.callCount(), 0);
  });

  it("rejects a failed native read hook while unrelated reads finish and later updates recover", async (t) => {
    const error = new Error("intentional native read failure");
    const reported = t.mock.method(console, "error", () => {});
    let healthyReads = 0;
    class Reader extends View {
      constructor() {
        super();
        this.state = { fail: false, value: "before" };
        this.initialize();
      }
      render() {
        return h("output", null, this.state.value);
      }
      readAfterUpdate() {
        if (this.state.fail) throw error;
        healthyReads++;
      }
    }
    const broken = own(new Reader());
    const healthy = own(new Reader());
    const rejection = assert.rejects(
      broken.updateState({ fail: true }),
      (reason) => reason === error,
    );
    const success = healthy.updateState({ value: "healthy" });
    await settle();
    await rejection;
    await success;
    assert.equal(healthyReads, 1);
    assert.deepEqual(globalThis.callArgs(reported), [["Native panel update failed", error]]);
    await broken.updateState({ fail: false, value: "recovered" });
    await settle();
    assert.equal(broken.element.textContent, "recovered");
    assert.equal(healthyReads, 2);
  });

  it("opens, closes and unloads fresh native pane generations repeatedly", async () => {
    const packagePath = path.join(import.meta.dirname, "../..");
    const uri = "lumine-git://dock-item/git";
    const workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    const generations = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      if (lumine.packages.isPackageLoaded("git-panel"))
        await lumine.packages.unloadPackage("git-panel");
      await lumine.packages.startPackage(packagePath);
      await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");
      await settle();
      const pane = lumine.workspace.paneForURI(uri);
      assert.notEqual(pane, null);
      const host = pane.itemForURI(uri);
      const view = await host.whenHydrated();
      assert.equal(view.destroyed, false);
      assert.equal(view.element.isConnected, true);
      assert.equal(generations.includes(view.constructor), false);
      generations.push(view.constructor);
      await pane.destroyItem(host, true);
      assert.equal(host.isDestroyed(), true);
      assert.equal(view.destroyed, true);
      await lumine.commands.dispatch(workspaceElement, "git-panel:toggle-focus");
      await settle();
      const replacement = lumine.workspace.paneForURI(uri).itemForURI(uri);
      const replacementView = await replacement.whenHydrated();
      assert.notEqual(replacement, host);
      await lumine.packages.unloadPackage("git-panel");
      assert.equal(replacement.isDestroyed(), true);
      assert.equal(replacementView.destroyed, true);
      assert.equal(lumine.workspace.paneForURI(uri), undefined);
    }
  });
});
