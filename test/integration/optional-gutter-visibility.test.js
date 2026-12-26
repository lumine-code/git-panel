import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import Gutter from "../../lib/lumine/gutter.js";
import Decoration from "../../lib/lumine/decoration.js";
import { h } from "../../lib/etch/view.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { flushViews } from "../helpers/etch.js";

describe("optional native gutter visibility", () => {
  const editors = [];
  const views = [];
  let container;

  beforeEach(() => {
    container = document.createElement("div");
    container.style.cssText = "width: 600px; height: 180px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    while (views.length) await views.pop().destroy();
    while (editors.length) editors.pop().destroy();
    await flushViews(async () => {});
    container.remove();
  });

  function editor(attach = true) {
    const model = lumine.workspace.buildTextEditor();
    model.setText(Array.from({ length: 200 }, (_, row) => `row ${row}`).join("\n"));
    const element = model.getElement();
    element.style.cssText = "width: 600px; height: 180px;";
    element.setUpdatedSynchronously(false);
    if (attach) container.appendChild(element);
    editors.push(model);
    return model;
  }

  function gutter(model, props = {}) {
    const resource = new Gutter({
      editor: model,
      name: "optional-comments",
      type: "decorated",
      hideWhenEmpty: true,
      ...props,
    });
    container.appendChild(resource.element);
    views.push(resource);
    return resource;
  }

  function decoration(model, row, props = {}) {
    return model.decorateMarker(model.markBufferPosition([row, 0]), {
      type: "gutter",
      gutterName: "optional-comments",
      item: document.createElement("button"),
      ...props,
    });
  }

  async function paint(model) {
    await flushViews(async () => {});
    const element = model.getElement();
    const pending = element.getNextUpdatePromise();
    element.getComponent().scheduleUpdate();
    await pending;
  }

  function scans(spy, name = "optional-comments") {
    return spy.mock.calls
      .map((call) => call.arguments)
      .filter(([properties]) => properties?.gutterName === name).length;
  }

  it("batches mounting decorations and ignores line-number items in the global inventory", async (t) => {
    const model = editor(false);
    const inventory = t.mock.method(model, "getDecorations");
    const resource = gutter(model);
    for (let index = 0; index < 400; index++)
      decoration(model, index % 200, { type: "line-number" });
    await globalThis.flushMicrotasks();
    assert.equal(scans(inventory), 1);
    assert.equal(resource.gutter.isVisible(), false);
  });

  it("retains an off-screen comment column while scrolling and hides it when the item disappears", async () => {
    const model = editor();
    const resource = gutter(model);
    await paint(model);
    assert.equal(resource.gutter.isVisible(), false);
    const comment = decoration(model, 199);
    await paint(model);
    assert.equal(resource.gutter.isVisible(), true);
    const width = resource.gutter.getElement().getBoundingClientRect().width;
    assert.ok(width > 0);
    model.getElement().scrollToBottom();
    await paint(model);
    assert.equal(resource.gutter.isVisible(), true);
    assert.equal(resource.gutter.getElement().getBoundingClientRect().width, width);
    model.getElement().setScrollTop(0);
    await paint(model);
    assert.equal(resource.gutter.isVisible(), true);
    comment.destroy();
    await paint(model);
    assert.equal(resource.gutter.isVisible(), false);
    assert.ok(resource.gutter.getElement().getBoundingClientRect().width === 0);
  });

  it("reacts to decoration type and gutter-name changes without accepting line-number subtypes", async () => {
    const model = editor(false);
    const resource = gutter(model);
    const item = document.createElement("button");
    const comment = decoration(model, 150, { item });
    await globalThis.flushMicrotasks();
    assert.equal(resource.gutter.isVisible(), true);
    comment.setProperties({ type: "line-number", gutterName: "optional-comments", item });
    await globalThis.flushMicrotasks();
    assert.equal(resource.gutter.isVisible(), false);
    comment.setProperties({ type: "gutter", gutterName: "another-gutter", item });
    await globalThis.flushMicrotasks();
    assert.equal(resource.gutter.isVisible(), false);
    comment.setProperties({ type: "gutter", gutterName: "optional-comments", item });
    await globalThis.flushMicrotasks();
    assert.equal(resource.gutter.isVisible(), true);
  });

  it("disposes old editor callbacks and skips stale queued scans when its provider changes", async (t) => {
    const first = editor(false);
    const second = editor(false);
    const editorRef = RefHolder.on(first);
    const resource = gutter(editorRef);
    await globalThis.flushMicrotasks();
    const firstInventory = t.mock.method(first, "getDecorations");
    decoration(first, 1);
    editorRef.setter(second);
    await globalThis.flushMicrotasks();
    assert.ok(scans(firstInventory) === 0);
    assert.equal(first.gutterWithName("optional-comments"), null);
    assert.equal(resource.gutter, second.gutterWithName("optional-comments"));
    assert.equal(resource.gutter.isVisible(), false);
    decoration(first, 2);
    await globalThis.flushMicrotasks();
    assert.ok(scans(firstInventory) === 0);
    assert.equal(resource.gutter.isVisible(), false);
  });

  it("does not scan or recreate a gutter after destruction with a visibility check queued", async (t) => {
    const model = editor(false);
    const resource = gutter(model);
    await globalThis.flushMicrotasks();
    const inventory = t.mock.method(model, "getDecorations");
    decoration(model, 5);
    await resource.destroy();
    await globalThis.flushMicrotasks();
    assert.ok(scans(inventory) === 0);
    assert.equal(model.gutterWithName("optional-comments"), null);
  });

  it("honors explicit visibility while leaving normal gutters visible without items", async () => {
    const model = editor(false);
    const hidden = gutter(model, { visible: false });
    decoration(model, 5);
    await globalThis.flushMicrotasks();
    assert.equal(hidden.gutter.isVisible(), false);
    const normal = gutter(model, { name: "ordinary", hideWhenEmpty: false });
    assert.equal(normal.gutter.isVisible(), true);
  });

  it("switches a class-only gutter decoration to real content and back without retaining its item", async () => {
    const model = editor();
    const resource = gutter(model);
    const marker = model.markBufferPosition([1, 0]);
    const background = new Decoration({
      editor: model,
      decorable: marker,
      type: "gutter",
      gutterName: "optional-comments",
      classOnly: true,
      className: "selection-background",
    });
    views.push(background);
    container.appendChild(background.element);
    await paint(model);
    assert.equal(background.domNode, null);
    assert.equal(background.decorationHolder.get().getProperties().item, null);
    assert.equal(resource.gutter.isVisible(), false);
    await background.update({ ...background.props, classOnly: false }, [
      h("button", null, "Comment"),
    ]);
    await paint(model);
    assert.notEqual(background.domNode, null);
    assert.equal(resource.gutter.isVisible(), true);
    await background.update({ ...background.props, classOnly: true });
    await paint(model);
    assert.equal(background.domNode, null);
    assert.equal(background.decorationHolder.get().getProperties().item, null);
    assert.equal(resource.gutter.isVisible(), false);
  });
});
