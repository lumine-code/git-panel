import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";
import { watchWorkspaceItem } from "../../lib/watch-workspace-item.js";

describe("watchWorkspaceItem", () => {
  it("updates URI matches when the active item changes resource", async () => {
    const emitter = new Emitter();
    let uri = "lumine-test://other";
    const item = {
      canCopy: () => false,
      element: document.createElement("div"),
      getURI: () => uri,
      onDidChangeURI: (callback) => emitter.on("uri", callback),
    };
    await lumine.workspace.open(item);
    const component = {
      state: {},
      updateState(update) {
        Object.assign(this.state, update);
      },
    };
    const watcher = watchWorkspaceItem(
      lumine.workspace,
      "lumine-test://matching",
      component,
      "open",
    );
    assert.equal(component.state.open, false);
    const oldURI = uri;
    uri = "lumine-test://matching";
    emitter.emit("uri", { oldURI, newURI: uri });
    assert.equal(component.state.open, true);
    watcher.dispose();
    uri = "lumine-test://other";
    emitter.emit("uri", { oldURI: "lumine-test://matching", newURI: uri });
    assert.equal(component.state.open, true);
    emitter.dispose();
  });

  it("subscribes to activation with an older workspace API", () => {
    const subscribe = lumine.workspace.onDidChangePaneItemURI;
    lumine.workspace.onDidChangePaneItemURI = undefined;
    try {
      const component = { state: {}, updateState() {} };
      const watcher = watchWorkspaceItem(
        lumine.workspace,
        "lumine-test://matching",
        component,
        "open",
      );
      assert.equal(component.state.open, false);
      watcher.dispose();
    } finally {
      lumine.workspace.onDidChangePaneItemURI = subscribe;
    }
  });
});
