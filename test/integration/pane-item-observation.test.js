import { describe, it } from "node:test";
import assert from "node:assert/strict";
import View, { h } from "../../lib/etch/view.js";
import PaneItem from "../../lib/lumine/pane-item.js";
import PaneItemHost from "../../lib/items/pane-item-host.js";

describe("Pane item observation during restoration", () => {
  const uriPattern = "obs-test://view/{id}";
  const create = (id) => PaneItemHost.create("fixture", { uri: "obs-test://view/" + id });

  it("adopts another host added while rendering the initial view exactly once", async () => {
    const { workspace } = lumine;
    const pane = workspace.getCenter().getActivePane();
    const first = create("first");
    const second = create("second");
    const rendered = [];
    pane.addItem(first);
    const registration = new PaneItem({
      workspace,
      uriPattern,
      children({ paneItem, params }) {
        rendered.push(params.id);
        if (paneItem === first) pane.addItem(second);
        return h("span", {}, params.id);
      },
    });
    try {
      assert.deepEqual(rendered, ["first", "second"]);
      assert.equal(second.getElement().textContent, "second");
      assert.equal(registration.openItems.size, 2);
    } finally {
      await registration.destroy();
      first.destroy();
      second.destroy();
    }
  });

  it("skips a detached host until it is actually added again", async () => {
    const { workspace } = lumine;
    const pane = workspace.getCenter().getActivePane();
    const first = create("first");
    const second = create("second");
    const rendered = [];
    pane.activateItem(first);
    pane.addItem(second);
    const registration = new PaneItem({
      workspace,
      uriPattern,
      children({ paneItem, params }) {
        rendered.push(params.id);
        if (paneItem === first) pane.removeItem(second, false);
        return h("span", {}, params.id);
      },
    });
    try {
      assert.deepEqual(rendered, ["first"]);
      pane.addItem(second);
      assert.deepEqual(rendered, ["first", "second"]);
    } finally {
      await registration.destroy();
      first.destroy();
      second.destroy();
    }
  });

  it("releases both listeners when its owner is retired during replay", async (t) => {
    const { workspace } = lumine;
    const first = create("first");
    workspace.getCenter().getActivePane().addItem(first);
    const additions = t.mock.method(workspace, "onDidAddPaneItem");
    const removals = t.mock.method(workspace, "onDidDestroyPaneItem");
    const opener = t.mock.method(workspace, "addOpener");
    class RetiringRegistration extends PaneItem {
      adoptItem(item) {
        if (item === first) this.destroy();
      }
    }
    const registration = new RetiringRegistration({ workspace, uriPattern });
    try {
      assert.equal(registration.destroyed, true);
      assert.equal(opener.mock.callCount(), 0);
      for (const observe of [additions, removals]) {
        assert.equal(observe.mock.callCount(), 1);
        assert.equal(observe.mock.calls[0].result.disposed, true);
      }
    } finally {
      await registration.destroy();
      first.destroy();
      for (const call of opener.mock.calls) call.result?.dispose();
    }
  });

  it("destroys the late view if mounting it closes the restored tab", async (t) => {
    const { workspace } = lumine;
    const host = create("closing");
    workspace.getCenter().getActivePane().addItem(host);
    const released = t.mock.fn();
    class ClosingView extends View {
      constructor(props) {
        super(props);
        this.initialize();
      }
      render() {
        return h("span", {}, "closing");
      }
      didMount() {
        host.destroy();
      }
      willDestroy() {
        released();
      }
    }
    const registration = new PaneItem({
      workspace,
      uriPattern,
      children: () => h(ClosingView, {}),
    });
    try {
      assert.equal(host.isDestroyed(), true);
      assert.equal(registration.openItems.size, 0);
      assert.equal(released.mock.callCount(), 1);
      assert.equal(host.getElement().childElementCount, 0);
    } finally {
      await registration.destroy();
      host.destroy();
    }
  });
});
