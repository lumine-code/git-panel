import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import FilePatchHeaderView from "../../lib/views/file-patch-header-view.js";

describe("file patch headers", () => {
  let view;

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  it("uses one fold button for the arrow, path, status and remaining title space", (t) => {
    const collapse = t.mock.fn();
    const open = t.mock.fn();
    const stage = t.mock.fn();
    const copy = t.mock.fn();
    const discard = t.mock.fn();
    const remove = t.mock.fn();
    view = new FilePatchHeaderView({
      surfaceKind: "selection",
      relPath: "src/example.txt",
      stagingStatus: "unstaged",
      triggerCollapse: collapse,
      openFile: open,
      toggleFile: stage,
      copyFile: copy,
      discardFile: discard,
      remove,
    });
    globalThis.attachToDOM(view.element);
    const button = view.element.querySelector("button[aria-expanded=true]");
    const actions = [...view.element.querySelectorAll(".git-panel-DiffHeaderButton")];
    assert.deepEqual(
      actions.map((action) => action.getAttribute("aria-label")),
      ["Remove from Diff", "Jump to File", "Stage File", "Copy Diff", "Discard File"],
    );
    const icons = ["x", "code", "move-down", "clippy", "trashcan"];
    for (const [index, action] of actions.entries()) {
      assert.equal(action.textContent, "");
      assert.equal(action.title, action.getAttribute("aria-label"));
      assert.equal(action.classList.contains("icon-" + icons[index]), true);
    }
    for (const part of [
      "FilePatchView-collapseButtonIcon",
      "FilePatchHeaderView-basename",
      "FilePatchHeaderView-directory",
      "FilePatchHeaderView-stage",
      "FilePatchView-title",
    ]) {
      const target = view.element.querySelector(".git-panel-" + part);
      assert.equal(target.closest("button"), button);
      target.click();
    }
    for (const action of actions) action.click();
    assert.equal(collapse.mock.callCount(), 5);
    for (const action of [open, stage, copy, discard, remove])
      assert.equal(action.mock.callCount(), 1);
  });

  for (const itemType of ["file", "commit"]) {
    it(`keeps layout controls out of the ${itemType} file header`, () => {
      view = new FilePatchHeaderView({
        surfaceKind: itemType,
        relPath: "example.txt",
        stagingStatus: "unstaged",
      });
      globalThis.attachToDOM(view.element);
      assert.equal(view.element.querySelector("[data-diff-view]"), null);
      assert.equal(
        Boolean(view.element.querySelector("button[aria-expanded]")),
        itemType === "commit",
      );
      assert.ok(
        view.element
          .querySelector(".git-panel-FilePatchView-title")
          .textContent.includes("example.txt"),
      );
      assert.equal(
        view.element.querySelectorAll(".git-panel-FilePatchHeaderView-button").length,
        itemType === "file" ? 4 : 0,
      );
    });
  }
});
