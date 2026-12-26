import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import ContextMenuInterceptor from "../../lib/context-menu-interceptor.js";

describe("patch context-menu capture across documents", () => {
  let view;
  afterEach(async () => {
    view?.destroy();
    await lumine.workspace.discardEditorWindows();
  });
  it("intercepts a local auxiliary event and retires the listener with its view", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    t.mock.method(lumine.contextMenu, "showForEvent", () => {});
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const callback = t.mock.fn();
    view = new ContextMenuInterceptor({ onWillShowContextMenu: callback }, []);
    extra.getElement().appendChild(view.element);
    const element = view.element;
    const MouseEvent = extra.getDOMWindow().MouseEvent;
    element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    assert.equal(callback.mock.callCount(), 1);
    view.destroy();
    view = null;
    element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    assert.equal(callback.mock.callCount(), 1);
  });
});
