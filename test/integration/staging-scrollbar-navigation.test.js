import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import StagingView from "../../lib/views/staging-view.js";
import { flushViews } from "../helpers/etch.js";

describe("staging list scrollbar navigation", () => {
  let view;

  beforeEach((t) => {
    t.mock.method(lumine.workspace.getCenter(), "getActivePaneItem", () => null);
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  async function createView(empty = false) {
    view = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: "C:\\staging-scrollbar-spec",
      unstagedChanges: empty ? [] : [{ filePath: "working.txt", status: "modified" }],
      stagedChanges: empty ? [] : [{ filePath: "staged.txt", status: "modified" }],
      mergeConflicts: [],
      hasUndoHistory: false,
    });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
  }

  function dispatch(command) {
    return lumine.commands.dispatch(view.refRoot.getOr(null), command);
  }

  it("signals the new active scrollport once per list command, including either boundary", async (t) => {
    await createView();
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const steps = [
      ["git-panel:activate-next-list", "staged"],
      ["git-panel:activate-next-list", "staged"],
      ["git-panel:activate-previous-list", "unstaged"],
      ["git-panel:activate-previous-list", "unstaged"],
    ];

    for (const [command, key] of steps) {
      reveal.mock.resetCalls();
      dispatch(command);
      assert.equal(view.state.selection.getActiveListKey(), key);
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[view.listRefs.get(key).getOr(null)]],
      );
      await flushViews(async () => {});
      assert.equal(reveal.mock.callCount(), 1);
    }
  });

  it("signals the new list immediately when a previous render is still pending", async (t) => {
    await createView();
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    view.invalidate();

    dispatch("git-panel:activate-next-list");

    assert.equal(view.state.selection.getActiveListKey(), "staged");
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[view.listRefs.get("staged").getOr(null)]],
    );
    await flushViews(async () => {});
    assert.equal(reveal.mock.callCount(), 1);
  });

  it("keeps refreshes, programmatic selection and scroll notifications quiet", async (t) => {
    await createView();
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    await flushViews(() =>
      view.update({
        ...view.props,
        stagedChanges: view.props.stagedChanges.map((change) => ({ ...change })),
      }),
    );
    await flushViews(() =>
      view.updateState({ selection: view.state.selection.activateListKey("staged") }),
    );
    const port = view.listRefs.get("staged").getOr(null);
    port.scrollTop = 10;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new WheelEvent("wheel", { deltaY: 10, bubbles: true }));
    await flushViews(async () => {});

    assert.equal(reveal.mock.callCount(), 0);
  });

  it("does not signal an empty or destroyed view", async (t) => {
    await createView(true);
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    dispatch("git-panel:activate-next-list");
    dispatch("git-panel:activate-previous-list");
    assert.equal(reveal.mock.callCount(), 0);

    await view.destroy();
    view.activateNextList();
    view.activatePreviousList();
    assert.equal(reveal.mock.callCount(), 0);
    view = null;
  });
});
