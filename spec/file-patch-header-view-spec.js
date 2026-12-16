/** @babel */
import FilePatchHeaderView from "../lib/views/file-patch-header-view.js";

describe("file patch headers", () => {
  let view;

  afterEach(async () => {
    await view?.destroy();
    view = null;
  });

  it("uses one fold button for the arrow, path, status and remaining title space", () => {
    const collapse = jasmine.createSpy("collapse");
    const open = jasmine.createSpy("open");
    const stage = jasmine.createSpy("stage");
    const copy = jasmine.createSpy("copy");
    const discard = jasmine.createSpy("discard");
    const remove = jasmine.createSpy("remove");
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
    jasmine.attachToDOM(view.element);
    const button = view.element.querySelector("button[aria-expanded=true]");
    const actions = [...view.element.querySelectorAll(".git-panel-DiffHeaderButton")];
    expect(actions.map((action) => action.getAttribute("aria-label"))).toEqual([
      "Remove from Diff",
      "Jump to File",
      "Stage File",
      "Copy Diff",
      "Discard File",
    ]);
    const icons = ["x", "code", "move-down", "clippy", "trashcan"];
    for (const [index, action] of actions.entries()) {
      expect(action.textContent).toBe("");
      expect(action.title).toBe(action.getAttribute("aria-label"));
      expect(action.classList.contains("icon-" + icons[index])).toBeTrue();
    }
    for (const part of [
      "FilePatchView-collapseButtonIcon",
      "FilePatchHeaderView-basename",
      "FilePatchHeaderView-directory",
      "FilePatchHeaderView-stage",
      "FilePatchView-title",
    ]) {
      const target = view.element.querySelector(".git-panel-" + part);
      expect(target.closest("button")).toBe(button);
      target.click();
    }
    for (const action of actions) action.click();
    expect(collapse).toHaveBeenCalledTimes(5);
    for (const action of [open, stage, copy, discard, remove])
      expect(action).toHaveBeenCalledTimes(1);
  });

  for (const itemType of ["file", "commit"]) {
    it(`keeps layout controls out of the ${itemType} file header`, () => {
      view = new FilePatchHeaderView({
        surfaceKind: itemType,
        relPath: "example.txt",
        stagingStatus: "unstaged",
      });
      jasmine.attachToDOM(view.element);
      expect(view.element.querySelector("[data-diff-view]")).toBeNull();
      expect(Boolean(view.element.querySelector("button[aria-expanded]"))).toBe(
        itemType === "commit",
      );
      expect(view.element.querySelector(".git-panel-FilePatchView-title").textContent).toContain(
        "example.txt",
      );
      expect(view.element.querySelectorAll(".git-panel-FilePatchHeaderView-button").length).toBe(
        itemType === "file" ? 4 : 0,
      );
    });
  }
});
