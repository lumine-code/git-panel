/** @babel */
/** @jsx h */
import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { h, flushViews, createViewHost } from "../helpers/etch.js";
import OpenCommitDialog from "../../lib/views/open-commit-dialog.js";
import path from "node:path";
import { ipcRenderer } from "electron";

describe("Git commit dialog presentation", () => {
  let host, root, view, request, bindings;

  beforeEach((t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    host = document.createElement("div");
    document.body.append(host);
    root = createViewHost(host);
    bindings = lumine.keymaps.add(
      "git-dialog-presentation-spec",
      lumine.keymaps.readKeymap(path.join(import.meta.dirname, "../../keymaps/main.json")),
    );
    request = {
      accept: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(undefined),
      ),
      cancel: t.mock.fn(),
    };
  });

  afterEach(async () => {
    await flushViews(async () => root.destroy());
    host.remove();
    bindings.dispose();
  });

  function render(inProgress = false, error = null) {
    return flushViews(async () =>
      root.update(
        <OpenCommitDialog
          ref={(instance) => (view = instance)}
          workspace={lumine.workspace}
          commands={lumine.commands}
          request={request}
          inProgress={inProgress}
          error={error}
        />,
      ),
    );
  }

  it("keeps the focused draft through busy and failed states and orders Cancel before Open", async () => {
    await render();
    await flushViews(async () => view.ref.setText("refs/heads/main"));
    const form = document.querySelector(".git-panel-Dialog");
    const input = form.querySelector("lumine-text-editor[mini]");
    const editor = input.getModel();
    const [cancel, accept] = form.querySelectorAll(".dialog-actions button");
    assert.equal(form.getAttribute("role"), "dialog");
    assert.equal(form.getAttribute("aria-label"), "Open Commit");
    assert.equal(input.getAttribute("aria-label"), "Commit SHA or ref");
    assert.equal(form.closest("lumine-panel").classList.contains("dialog-panel"), true);
    assert.equal(cancel.textContent, "Cancel");
    assert.equal(accept.textContent, "Open commit");
    assert.equal(getComputedStyle(cancel.parentElement).flexDirection, "row");
    input.focus();
    await lumine.commands.dispatch(input, "core:focus-next");
    assert.equal(document.activeElement, cancel);
    await lumine.commands.dispatch(cancel, "core:focus-previous");
    assert.equal(input.hasFocus(), true);

    await render(true);
    assert.equal(form.querySelector("lumine-text-editor"), input);
    assert.equal(editor.isReadOnly(), true);
    assert.equal(input.hasFocus(), true);
    assert.equal(accept.disabled, true);
    assert.equal(cancel.disabled, true);
    assert.equal(lumine.commands.canDispatch(input, "core:cancel"), false);
    await lumine.commands.dispatch(input, "core:cancel");
    assert.equal(request.cancel.mock.callCount(), 0);
    await lumine.commands.dispatch(input, "core:confirm");
    assert.equal(request.accept.mock.callCount(), 0);

    await render(false, new Error("Revision is unavailable"));
    assert.equal(editor.isReadOnly(), false);
    assert.equal(editor.getText(), "refs/heads/main");
    assert.ok(form.querySelector(".dialog-status").textContent.includes("Revision is unavailable"));
    assert.equal(accept.disabled, false);
    await lumine.commands.dispatch(input, "core:confirm");
    assert.deepEqual(
      request.accept.mock.calls.map((call) => call.arguments),
      [["refs/heads/main"]],
    );
    await flushViews(async () => root.destroy());
    assert.equal(editor.isDestroyed(), true);
  });

  globalThis.itWithDocumentFocus(
    "moves between the mini and Cancel with real Tab and Shift-Tab",
    async () => {
      await render();
      const form = document.querySelector(".git-panel-Dialog");
      const input = form.querySelector("lumine-text-editor[mini]");
      input.focus();
      for (const type of ["keyDown", "keyUp"])
        await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode: "Tab" });
      await flushViews(async () => {});
      assert.equal(document.activeElement, form.querySelector(".dialog-actions button"));
      for (const type of ["keyDown", "keyUp"])
        await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
          type,
          keyCode: "Tab",
          modifiers: ["shift"],
        });
      await flushViews(async () => {});
      assert.equal(input.hasFocus(), true);
    },
  );

  it("dismisses an idle outside click but keeps a pending operation visible", async () => {
    await render(true);
    const form = document.querySelector(".git-panel-Dialog");
    const panel = lumine.workspace
      .getModalPanels()
      .find((item) => item.getElement().contains(form));
    const outside = document.createElement("button");
    document.body.append(outside);
    const clickOutside = async () => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    };
    try {
      await clickOutside();
      assert.equal(panel.isVisible(), true);
      assert.equal(request.cancel.mock.callCount(), 0);
      await render(false);
      await clickOutside();
      assert.equal(panel.isVisible(), false);
      assert.equal(request.cancel.mock.callCount(), 1);
    } finally {
      outside.remove();
    }
  });
});
