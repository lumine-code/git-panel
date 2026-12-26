import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import path from "path";
import { Disposable, Range } from "lumine";
import PatchView from "../../lib/views/patch-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function diff(filePath, oldValue, newValue) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: 3,
        newStartLine: 1,
        newLineCount: 3,
        heading: "",
        lines: [" before", `-${oldValue}`, `+${newValue}`, " after"],
      },
    ],
  };
}

describe("commit detail diff layout", () => {
  let view;
  let patch;
  let container;
  let stylesheet;

  beforeEach(async (t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 400px;";
    globalThis.attachToDOM(container);
    patch = buildMultiFilePatch(
      [diff("first.txt", "first old", "first new"), diff("second.txt", "second old", "second new")],
      { largeDiffThreshold: Infinity },
    );
    const author = {
      getEmail: () => "author@example.com",
      getAvatarUrl: () => null,
    };
    view = new PatchView({
      document: PatchDocument.commit(import.meta.dirname, "1234567890"),
      multiFilePatch: patch,
      surfaceKind: "commit",
      readOnly: true,
      commit: {
        getMessageSubject: () => "Update both files",
        getMessageBody: () => "",
        getAuthorName: () => "Author",
        getAuthorDate: () => 1,
        getAuthor: () => author,
        getCoAuthors: () => [],
        getSha: () => "1234567890",
        getMultiFileDiff: () => patch,
        isBodyLong: () => false,
      },
      currentRemote: { isGithubRepo: () => false },
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      surface: () => {},
    });
    container.appendChild(view.element);
    await flushViews(async () => {});
    t.mock.method(controller(), "setDiffView");
    await renderEditors();
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    patch?.dispose();
    patch = null;
    container.remove();
    stylesheet.dispose();
  });

  function controller() {
    return view.refPatchController.get();
  }

  function patchView() {
    return controller().refView.get();
  }

  function button(mode) {
    return view.element.querySelector(`[data-diff-view="${mode}"]`);
  }

  function selectedRanges() {
    return patchView()
      .getCanonicalSelectionRanges()
      .map((range) => range.serialize());
  }

  async function renderEditors() {
    await flushViews(async () => {});
    const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
    const updates = elements.map((element) => element.getNextUpdatePromise());
    for (const element of elements) element.getComponent().scheduleUpdate();
    await Promise.all(updates);
  }

  async function clickLayout(mode) {
    await flushViews(() => {
      button(mode).click();
      return controller().setDiffView.mock.calls.at(-1).result;
    });
    await flushViews(async () => {});
    await renderEditors();
  }

  function expectActiveLayout(mode) {
    for (const candidate of ["unified", "side-by-side"]) {
      assert.equal(button(candidate).classList.contains("selected"), candidate === mode);
      assert.equal(button(candidate).classList.contains("active"), false);
      assert.equal(button(candidate).getAttribute("aria-pressed"), String(candidate === mode));
    }
  }

  function expectOneHeaderToggle() {
    const header = view.element.querySelector(
      ".git-panel-CommitDetailView-header.native-key-bindings",
    );
    const toggles = view.element.querySelectorAll(".git-panel-DiffViewToggle");
    assert.equal(toggles.length, 1);
    assert.equal(header.contains(toggles[0]), true);
    assert.ok(
      view.element.querySelectorAll(".git-panel-FilePatchView-header [data-diff-view]").length ===
        0,
    );
  }

  it("defaults to unified with one accessible layout toggle in the commit header", () => {
    assert.equal(controller().getDiffView(), "unified");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
    assert.equal(view.element.querySelectorAll(".git-panel-FilePatchView-header").length, 2);
    expectOneHeaderToggle();
    const toggle = view.element.querySelector(".git-panel-DiffViewToggle");
    assert.equal(toggle.getAttribute("role"), "group");
    assert.equal(toggle.getAttribute("aria-label"), "Diff view");
    assert.equal(button("unified").textContent, "Unified");
    assert.equal(button("side-by-side").textContent, "Side by Side");
    expectActiveLayout("unified");
  });

  it("switches the complete multiple-file diff and updates the commit header in both directions", async () => {
    await clickLayout("side-by-side");
    assert.ok(
      controller().setDiffView.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["side-by-side"]),
      ),
    );
    assert.equal(controller().getDiffView(), "side-by-side");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 2);
    const pair = patchView().refSideBySide.get();
    assert.ok(pair.editors.old.get().getText().includes("first old"));
    assert.ok(pair.editors.old.get().getText().includes("second old"));
    assert.ok(pair.editors.new.get().getText().includes("first new"));
    assert.ok(pair.editors.new.get().getText().includes("second new"));
    expectOneHeaderToggle();
    expectActiveLayout("side-by-side");

    await clickLayout("unified");
    assert.ok(
      controller().setDiffView.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["unified"]),
      ),
    );
    assert.equal(controller().getDiffView(), "unified");
    assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
    assert.equal(patchView().refEditor.get().getBuffer(), patch.getBuffer());
    expectOneHeaderToggle();
    expectActiveLayout("unified");
  });

  it("guards mouse presses and preserves the selected patch rows and editor focus while switching", async (t) => {
    const editor = patchView().refEditor.get();
    editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
    editor.getElement().focus();
    await flushViews(async () => {});
    const expectedRanges = selectedRanges();
    const expectedRows = Array.from(controller().state.selectedRows);
    const mouseDown = t.mock.fn();
    view.element.addEventListener("mousedown", mouseDown);
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button("side-by-side").dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(mouseDown.mock.callCount(), 0);
    assert.equal(editor.getElement().contains(document.activeElement), true);
    assert.deepEqual(selectedRanges(), expectedRanges);

    await clickLayout("side-by-side");
    assert.deepEqual(selectedRanges(), expectedRanges);
    assert.deepEqual(Array.from(controller().state.selectedRows), expectedRows);
    const oldEditor = patchView().refSideBySide.get().editors.old.get();
    assert.equal(oldEditor.getElement().contains(document.activeElement), true);
    await clickLayout("unified");
    assert.deepEqual(selectedRanges(), expectedRanges);
    assert.deepEqual(Array.from(controller().state.selectedRows), expectedRows);
    assert.equal(patchView().refEditor.get().getElement().contains(document.activeElement), true);
  });

  it("keeps keyboard focus in the header when a focused layout button activates", async () => {
    button("side-by-side").focus();
    await clickLayout("side-by-side");
    assert.equal(document.activeElement, button("side-by-side"));
    expectActiveLayout("side-by-side");
    button("unified").focus();
    await clickLayout("unified");
    assert.equal(document.activeElement, button("unified"));
    expectActiveLayout("unified");
  });
});
