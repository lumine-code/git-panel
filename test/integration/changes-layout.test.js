import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";

import path from "path";
import { Disposable, Range } from "lumine";
import PatchView from "../../lib/views/patch-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function diff(filePath, oldValue = "old value", newValue = "new value", context = []) {
  return {
    oldPath: filePath,
    newPath: filePath,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: 3 + context.length,
        newStartLine: 1,
        newLineCount: 3 + context.length,
        heading: "",
        lines: [" before", `-${oldValue}`, `+${newValue}`, " after", ...context],
      },
    ],
  };
}

const surfaces = [
  {
    name: "unstaged file changes",
    kind: "file",
    stagingStatus: "unstaged",
    title: "Unstaged Changes",
    fileCount: 1,
  },
  {
    name: "staged file changes",
    kind: "file",
    stagingStatus: "staged",
    title: "Staged Changes",
    fileCount: 1,
  },
  {
    name: "combined staged changes",
    kind: "staged-all",
    stagingStatus: "staged",
    title: "Staged Changes",
    fileCount: 2,
  },
];

describe("changes diff layout", () => {
  let view;
  let container;
  let stylesheet;
  let refPatchController;
  let refEditor;
  let repository;
  let discardLines;
  let appliedPatches;
  const patches = [];

  beforeEach((t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 1000px; height: 400px;";
    globalThis.attachToDOM(container);
    refPatchController = new RefHolder();
    refEditor = new RefHolder();
    appliedPatches = [];
    repository = {
      getWorkingDirectoryPath: () => path.dirname(import.meta.filename),
      applyPatchToIndex: t.mock.fn(async (patch) => {
        appliedPatches.push(patch.toString());
      }),
    };
    discardLines = t.mock.fn(async () => {});
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
    container.remove();
    stylesheet.dispose();
  });

  function build(raw) {
    const patch = buildMultiFilePatch(raw, { largeDiffThreshold: Infinity });
    patches.push(patch);
    return patch;
  }

  async function mount(t, surface, raw) {
    const patch = build(
      raw || Array.from({ length: surface.fileCount }, (_, index) => diff(`file-${index + 1}.txt`)),
    );
    view = new PatchView({
      multiFilePatch: patch,
      document:
        surface.kind === "file"
          ? PatchDocument.file(
              path.dirname(import.meta.filename),
              "file-1.txt",
              surface.stagingStatus,
            )
          : PatchDocument.staged(path.dirname(import.meta.filename)),
      title: surface.title,
      stagingStatus: surface.stagingStatus,
      surfaceKind: surface.kind === "file" ? "file" : undefined,
      readOnly: false,
      repository,
      refPatchController,
      refEditor,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      surface: () => {},
      discardLines,
      undoLastDiscard: () => {},
    });
    container.appendChild(view.element);
    await renderEditors();
    t.mock.method(controller(), "setDiffView");
    return patch;
  }

  function controller() {
    return refPatchController.get();
  }

  function patchView() {
    return controller().refView.get();
  }

  function pair() {
    return patchView().refSideBySide.get();
  }

  function button(mode) {
    return view.element.querySelector(`[data-diff-view="${mode}"]`);
  }

  it("shares the measured patch width between both unified gutters", async (t) => {
    const patch = await mount(t, surfaces[2]);
    const measure = t.mock.method(patch, "getMaxLineNumberWidth");
    const row = { bufferRow: 0, softWrapped: false };
    assert.equal(patchView().oldLineNumberLabel(row).trim(), "1");
    assert.equal(patchView().newLineNumberLabel(row).trim(), "1");
    assert.equal(measure.mock.callCount(), 0);
  });

  it("opens a tall first hunk at the file header", async (t) => {
    await mount(t, surfaces[0], [diff("file-1.txt", "old", "new", Array(100).fill(" context"))]);
    assert.ok(patchView().refEditor.get().getElement().getScrollTop() === 0);
    assert.equal(controller().state.selectionMode, "hunk");
  });

  it("keeps both headers visible when the first short hunk wraps on attachment", async (t) => {
    lumine.config.set("editor.scrollPastEnd", true);
    container.style.width = "480px";
    const line = "from sample import alpha, beta, gamma, delta, epsilon, theta, kappa";
    await mount(t, surfaces[0], [diff("file-1.txt", line, line + ", omega", [" context"])]);
    const editor = patchView().refEditor.get();
    const element = editor.getElement();
    assert.ok(editor.getScreenLineCount() > editor.getLineCount());
    assert.ok(element.getMaxScrollTop() > 0);
    assert.ok(element.getScrollTop() === 0);
    for (const selector of [".git-panel-FilePatchView-header", ".git-panel-HunkHeaderView"]) {
      const header = view.element.querySelector(selector);
      assert.equal(getComputedStyle(header).visibility, "visible");
      assert.ok(header.getBoundingClientRect().top >= element.getBoundingClientRect().top);
    }
  });

  it("keeps actions grouped on the hunk and only the layout toggle in a single-file toolbar", async (t) => {
    await mount(t, surfaces[0]);
    const toolbar = view.element.querySelector(".git-panel-DiffToolbar");
    assert.deepEqual(
      [...toolbar.querySelectorAll("button")].map((button) => button.title),
      ["Unified", "Side by Side"],
    );
    const actions = view.element.querySelector(".git-panel-HunkHeaderView");
    const [stage, copy, discard] = actions.querySelectorAll("button");
    assert.equal(stage.textContent, "Stage Hunk");
    assert.equal(copy.textContent, "");
    assert.equal(discard.textContent, "");
    assert.equal(copy.getAttribute("aria-label"), "Copy Hunk Diff");
    assert.equal(discard.getAttribute("aria-label"), "Discard Hunk");
    assert.equal(stage.getBoundingClientRect().right, copy.getBoundingClientRect().left);
    assert.equal(copy.getBoundingClientRect().right, discard.getBoundingClientRect().left);
  });

  it("keeps the fold controls available when their labels collapse in a narrow pane", async (t) => {
    await mount(t, surfaces[2]);
    const buttons = [...view.element.querySelectorAll(".git-panel-DiffFolds button")];
    assert.deepEqual(
      buttons.map((button) => button.getAttribute("aria-label")),
      ["Expand All", "Collapse All"],
    );
    for (const width of [800, 700, 1000]) {
      container.style.width = width + "px";
      await renderEditors();
      for (const button of buttons) {
        assert.ok(button.getBoundingClientRect().width > 0);
        const label = button.querySelector(".git-panel-foldLabel");
        assert.equal(label.textContent, button.getAttribute("aria-label"));
        assert.equal(label.getBoundingClientRect().width > 0, width >= 820);
      }
    }
  });

  function pressToolbarButton(button) {
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    const target = button.querySelector("span") || button;
    if (target.dispatchEvent(press)) button.focus();
    assert.equal(press.defaultPrevented, true, button.title);
  }

  it(
    "can stop a long batch between frames and resume from the remaining files",
    { timeout: 30000 },
    async (t) => {
      const patch = await mount(
        t,
        surfaces[2],
        Array.from({ length: 70 }, (_, i) => diff("group-" + i + ".js")),
      );
      const run = view.collapseAll();
      await flushViews(() => {});
      const stop = view.element.querySelector(".git-panel-DiffFolds .icon-stop");
      pressToolbarButton(stop);
      stop.click();
      await run;
      await renderEditors();
      const visible = () =>
        patch.getFilePatches().filter((file) => file.getRenderStatus().isVisible()).length;
      assert.ok(visible() > 0);
      assert.ok(visible() < 70);
      await view.collapseAll();
      await renderEditors();
      assert.ok(visible() === 0);
      await view.expandAll();
      await renderEditors();
      assert.equal(visible(), 70);
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          patch
            .getBuffer()
            .getText()
            .match(/new value/g),
        ),
        70,
      );
      assert.equal(
        patch
          .getFilePatches()
          .every((file) => patch.getFilePatchAt(file.getHunks()[0].getRange().start.row) === file),
        true,
      );
    },
  );

  for (const layout of ["unified", "side-by-side"]) {
    it(`keeps focus outside the ${layout} diff while using the toolbar`, async (t) => {
      await mount(t, surfaces[2]);
      await view.setDiffView(layout);
      await renderEditors();
      const outside = document.createElement("button");
      container.appendChild(outside);
      outside.focus();
      const toolbar = view.element.querySelector(".git-panel-DiffToolbar");
      for (const icon of ["fold", "unfold"]) {
        const action = toolbar.querySelector(`.icon-${icon}`);
        assert.equal(action.disabled, false);
        pressToolbarButton(action);
        action.click();
        await renderEditors();
        assert.equal(document.activeElement, outside);
      }
      const other = layout === "unified" ? "side-by-side" : "unified";
      pressToolbarButton(button(other));
      await clickLayout(other);
      assert.equal(document.activeElement, outside);
    });

    for (const surface of surfaces.filter(({ kind }) => kind === "file")) {
      it(`keeps focus and hunk highlighting unchanged while toggling ${surface.name} in ${layout}`, async (t) => {
        const staged = surface.stagingStatus === "staged";
        const method = staged ? "unstageFiles" : "stageFiles";
        const gate = Promise.withResolvers();
        repository[method] = t.mock.fn(
          ((value) => () => {
            return value;
          })(gate.promise),
        );
        await mount(t, surface);
        await view.setDiffView(layout);
        await renderEditors();
        const action = view.element.querySelector(staged ? ".icon-move-up" : ".icon-move-down");
        const hunk = view.element.querySelector(".git-panel-HunkHeaderView");
        const outside = document.createElement("button");
        container.appendChild(outside);
        outside.focus();
        const background = getComputedStyle(hunk).backgroundColor;
        const rows = [...controller().state.selectedRows];
        try {
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          if (action.dispatchEvent(press)) action.focus();
          assert.equal(press.defaultPrevented, true);
          await flushViews(() => action.click());
          assert.deepEqual(
            repository[method].mock.calls.map((call) => call.arguments),
            [[["file-1.txt"]]],
          );
          assert.equal(document.activeElement, outside);
          assert.equal(getComputedStyle(hunk).backgroundColor, background);
          assert.deepEqual([...controller().state.selectedRows], rows);
        } finally {
          gate.resolve();
        }
      });

      it(`aligns the icon-only actions for ${surface.name} in ${layout}`, async (t) => {
        await mount(t, surface);
        await view.setDiffView(layout);
        for (const width of [1000, 360]) {
          container.style.width = width + "px";
          await renderEditors();
          const icons = (selector) =>
            [...view.element.querySelectorAll(selector + " .git-panel-DiffHeaderButton.icon")].map(
              (button) => button.getBoundingClientRect(),
            );
          const file = icons(".git-panel-FilePatchView-header");
          const hunk = icons(".git-panel-HunkHeaderView");
          assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(file), 4);
          assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(hunk), 2);
          assert.ok(file[0].width > 0);
          for (const rect of [...file, ...hunk]) assert.equal(rect.width, file[0].width);
          for (const action of ["copyButton", "discardButton"]) {
            const left = (header) =>
              view.element
                .querySelector(`.git-panel-${header}HeaderView-${action}`)
                .getBoundingClientRect().left;
            assert.ok(isCloseTo(left("Hunk"), left("FilePatch"), 1));
          }
        }
      });
    }

    it(`keeps the collapsed list visible and publishes only the final file when reopening a ${layout} diff`, async (t) => {
      const patch = await mount(
        t,
        surfaces[2],
        Array.from({ length: 5 }, (_, i) =>
          diff("file-" + i + ".js", "old", "new", Array(60).fill(" context")),
        ),
      );
      await view.setDiffView(layout);
      await renderEditors();
      const current = [];
      const observation = patchView().observeNavigationHeaders((headers) => {
        current.push(
          headers
            .flatMap((file) => [file, ...file.children])
            .filter((item) => item.currentCount)
            .map((item) => item.text),
        );
      });
      const headers = () => [...view.element.querySelectorAll(".git-panel-FilePatchView-header")];
      try {
        for (const index of [2, 0, 4]) {
          current.length = 0;
          await flushViews(() => view.collapseAll());
          await renderEditors();
          assert.ok(current.length <= 1);
          assert.equal(patch.getBuffer().isEmpty(), true);
          const all = headers();
          assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(all), 5);
          for (const header of all) assert.equal(getComputedStyle(header).visibility, "visible");
          const gap = all[1].getBoundingClientRect().top - all[0].getBoundingClientRect().bottom;
          assert.ok(gap >= 0);
          assert.ok(gap < 40);
          for (const editor of view.element.querySelectorAll("lumine-text-editor")) {
            const component = editor.getComponent();
            for (const block of editor.getModel().getDecorations({ type: "block" })) {
              assert.ok(component.heightsByBlockDecoration.get(block) > 0);
            }
          }
          current.length = 0;
          const header = all[index];
          const top = header.getBoundingClientRect().top;
          header.querySelector(".git-panel-FilePatchView-collapseButton").click();
          assert.equal(
            header.querySelector("[aria-expanded]").getAttribute("aria-expanded"),
            "true",
          );
          assert.ok(isCloseTo(header.getBoundingClientRect().top, top, 0));
          await renderEditors();
          assert.ok(isCloseTo(header.getBoundingClientRect().top, top, 0));
          assert.deepEqual(current, [["file-" + index + ".js"]]);
          assert.equal(
            ((item) => item.size ?? item.length ?? Object.keys(item).length)(headers()),
            5,
          );
          assert.equal(
            ((item) => item.size ?? item.length ?? Object.keys(item).length)(
              view.element.querySelectorAll(".git-panel-HunkHeaderView"),
            ),
            1,
          );
          assert.equal(patch.getFilePatches()[index].getRenderStatus().isVisible(), true);
          assert.ok(controller().state.selectedRows.size === 0);
        }
      } finally {
        observation.dispose();
      }
    });

    it(`keeps only visible parts of a cross-file selection when folding in ${layout}`, async (t) => {
      const patch = await mount(t, surfaces[2], [diff("a"), diff("b"), diff("c")]);
      await view.setDiffView(layout);
      await renderEditors();
      const [a, b, c] = patch.getFilePatches();
      const range = (file) => file.getHunks()[0].getRange();
      const selectedFiles = () => [...patchView().getSelectedFilePatches()];
      await flushViews(() =>
        patchView().setCanonicalSelectionRanges([new Range(range(a).start, range(c).end)], {
          autoscroll: false,
        }),
      );
      await flushViews(() => patchView().changePatchRenderStatus(b, false));
      assert.deepEqual(selectedFiles(), [a, c]);
      await flushViews(() => patchView().changePatchRenderStatus(b, true));
      assert.deepEqual(selectedFiles(), [a, c]);
      assert.deepEqual([...controller().state.selectedRows], [1, 2, 9, 10]);
      await flushViews(() => patchView().changePatchRenderStatus(a, false));
      assert.deepEqual(selectedFiles(), [c]);
      assert.deepEqual(
        patchView()
          .getNavigationHeaders()
          .map((file) => file.stackCount),
        [0, 0, 1],
      );
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          patchView()
            .getScrollmapState()
            .markers.filter((m) => m.level === 2 && m.current),
        ),
        1,
      );
      await flushViews(() => patchView().changePatchRenderStatus(c, false));
      assert.deepEqual(patchView().getCanonicalSelectionRanges(), []);
      assert.ok(controller().state.selectedRows.size === 0);
      await flushViews(() => view.expandAll());
      assert.deepEqual(patchView().getCanonicalSelectionRanges(), []);
      await flushViews(() => view.setDiffView(layout === "unified" ? "side-by-side" : "unified"));
      assert.deepEqual(patchView().getCanonicalSelectionRanges(), []);
      assert.ok(controller().state.selectedRows.size === 0);
    });

    it(`folds and unfolds the file from the full ${layout} title up to the first file action`, async (t) => {
      const patch = await mount(t, surfaces[2]);
      await view.setDiffView(layout);
      await renderEditors();
      const header = view.element.querySelector(".git-panel-FilePatchView-header");
      const toggle = header.querySelector(".git-panel-FilePatchView-collapseButton");
      const firstAction = header.querySelector(".git-panel-FilePatchHeaderView-button");
      assert.ok(
        isCloseTo(
          toggle.getBoundingClientRect().right,
          firstAction.getBoundingClientRect().left,
          1,
        ),
      );
      await flushViews(() =>
        toggle.querySelector(".git-panel-FilePatchHeaderView-basename").click(),
      );
      await renderEditors();
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(patch.getFilePatches()[1].getRenderStatus().isVisible(), true);
      await flushViews(() => toggle.querySelector(".git-panel-FilePatchView-title").click());
      await renderEditors();
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(patch.getFilePatches()[0].getRenderStatus().isVisible(), true);
    });

    it(`keeps both scroll offsets when selecting a tall ${layout} hunk from its header`, async (t) => {
      const patch = await mount(t, surfaces[2], [
        diff("first.js"),
        diff(
          "second.js",
          "old",
          "new",
          Array.from({ length: 95 }, (_, i) => " context " + i),
        ),
      ]);
      await view.setDiffView(layout);
      await renderEditors();
      const editors = [...view.element.querySelectorAll("lumine-text-editor")];
      const target = patch.getFilePatches()[1].getHunks()[0];
      const header = view.element.querySelectorAll(".git-panel-HunkHeaderView-title")[1];
      const top = header.getBoundingClientRect().top - editors[0].getBoundingClientRect().top;
      editors[0].setScrollTop(editors[0].getScrollTop() + top - 75);
      await renderEditors();
      const offsets = () =>
        editors.map((editor) => [editor.getScrollTop(), editor.getScrollLeft()]);
      const before = offsets();
      assert.ok(before[0][0] > 0);
      const primary = process.platform === "darwin" ? { metaKey: true } : { ctrlKey: true };
      for (const modifiers of [{}, { shiftKey: true }, primary]) {
        await flushViews(() =>
          patchView().setCanonicalSelectionRanges(
            [patch.getFilePatches()[0].getHunks()[0].getRange()],
            { autoscroll: false },
          ),
        );
        await renderEditors();
        await flushViews(() => {
          header.dispatchEvent(
            new MouseEvent("mousedown", {
              button: 0,
              bubbles: true,
              cancelable: true,
              ...modifiers,
            }),
          );
        });
        await renderEditors();
        assert.ok(patchView().getSelectedHunks().includes(target));
        assert.deepEqual(offsets(), before);
      }
    });

    it(`folds all files in batches without selecting the inserted text in ${layout}`, async (t) => {
      const patch = await mount(
        t,
        surfaces[2],
        Array.from({ length: 6 }, (_, i) => diff("file-" + i + ".js")),
      );
      await view.setDiffView(layout);
      await renderEditors();
      const expand = () => view.element.querySelector('[aria-label="Expand All"]');
      const collapse = () => view.element.querySelector('[aria-label="Collapse All"]');
      const controls = () => [...view.element.querySelectorAll(".git-panel-DiffToolbar button")];
      const expected = [expand(), collapse(), button("unified"), button("side-by-side")];
      assert.deepEqual(controls(), expected);
      assert.equal(expand().disabled, true);
      assert.equal(collapse().disabled, false);
      const stats = t.mock.method(patch, "refreshWordDiffStats");
      const target = patchView().getScrollmapEditor().getElement();
      assert.equal(lumine.commands.canDispatch(target, "git-panel:collapse-all"), true);
      await lumine.commands.dispatch(target, "git-panel:collapse-all");
      await renderEditors();
      assert.equal(stats.mock.callCount(), 1);
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          view.element.querySelectorAll(".git-panel-FilePatchView-header"),
        ),
        6,
      );
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          view.element.querySelectorAll(".git-panel-HunkHeaderView"),
        ),
        0,
      );
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-showDiffButton"), null);
      assert.equal(expand().disabled, false);
      assert.equal(collapse().disabled, true);
      assert.equal(controller().canChangeSelectedRows(), false);
      assert.equal(view.canCopySelection(), false);
      expand().click();
      await renderEditors();
      await renderEditors();
      assert.equal(
        patch.getFilePatches().every((file) => file.getHunks().length === 1),
        true,
      );
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(
          view.element.querySelectorAll(".git-panel-HunkHeaderView"),
        ),
        6,
      );
      assert.deepEqual(controls(), expected);
      assert.ok(controller().state.selectedRows.size === 0);
      assert.equal(stats.mock.callCount(), 2);
      assert.equal(lumine.commands.canDispatch(target, "git-panel:expand-all"), false);
    });

    it(`scrolls file headers out of view while keeping the toolbar in place in ${layout}`, async (t) => {
      const lines = Array.from({ length: 120 }, (_, i) => " context " + i);
      await mount(
        t,
        surfaces[2],
        ["a.js", "b.js"].map((path) => diff(path, "old", "new", lines)),
      );
      await view.setDiffView(layout);
      await renderEditors();
      const editor = patchView().getScrollmapEditor().getElement();
      editor.setScrollTop(0);
      await renderEditors();
      const toolbar = view.element.querySelector(".git-panel-ChangesView-header");
      const toolbarTop = toolbar.getBoundingClientRect().top;
      const headers = () => [...view.element.querySelectorAll(".git-panel-FilePatchView-header")];
      const visible = () =>
        headers().filter((header) => {
          const rect = header.getBoundingClientRect();
          const viewport = editor.getBoundingClientRect();
          return (
            getComputedStyle(header).visibility === "visible" &&
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom
          );
        });
      assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(visible()), 1);
      const firstTop = visible()[0].getBoundingClientRect().top;
      editor.setScrollTop(20);
      await renderEditors();
      assert.ok(isCloseTo(visible()[0].getBoundingClientRect().top, firstTop - 20, 0));
      for (const top of [810, editor.getMaxScrollTop()]) {
        editor.setScrollTop(top);
        await renderEditors();
        assert.equal(
          ((item) => item.size ?? item.length ?? Object.keys(item).length)(visible()),
          0,
        );
        assert.equal(toolbar.getBoundingClientRect().top, toolbarTop);
      }
      editor.setScrollTop(0);
      await renderEditors();
      assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(visible()), 1);
      assert.ok(visible()[0].textContent.includes("a.js"));
    });
  }

  async function renderEditors() {
    for (let pass = 0; pass < 3; pass++) {
      await flushViews(async () => {});
      const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
    }
  }

  async function clickLayout(mode) {
    await flushViews(() => {
      button(mode).click();
      return controller().setDiffView.mock.calls.at(-1).result;
    });
    await renderEditors();
  }

  function expectHeader(surface, mode) {
    const header = view.element.querySelector(".git-panel-ChangesView-header.native-key-bindings");
    const toggles = view.element.querySelectorAll(".git-panel-DiffViewToggle");
    assert.equal(toggles.length, 1);
    assert.equal(header.contains(toggles[0]), true);
    assert.equal(header.querySelector(".git-panel-ChangesView-title").textContent, surface.title);
    assert.ok(
      view.element.querySelectorAll(".git-panel-FilePatchView-header [data-diff-view]").length ===
        0,
    );
    for (const candidate of ["unified", "side-by-side"]) {
      assert.equal(button(candidate).classList.contains("btn"), true);
      assert.equal(button(candidate).classList.contains("selected"), candidate === mode);
      assert.equal(button(candidate).getAttribute("aria-pressed"), String(candidate === mode));
    }
  }

  function selectedRanges() {
    return patchView()
      .getCanonicalSelectionRanges()
      .map((range) => range.serialize());
  }

  it("paints Unified at the restored position on the first frame after Side by Side", async (t) => {
    await mount(
      t,
      surfaces[2],
      Array.from({ length: 6 }, (_, index) =>
        diff(`file-${index}.js`, "old", "new", Array(12).fill(" wrapped context".repeat(6))),
      ),
    );
    await clickLayout("side-by-side");
    const side = pair().editors.new.get().getElement();
    side.focus();
    side.setScrollTop(1200);
    await renderEditors();
    assert.ok(side.getScrollTop() > 0);
    const ranges = selectedRanges();
    button("unified").click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expectHeader(surfaces[2], "unified");
    const editor = patchView().refEditor.get().getElement();
    const frame = () => ({
      top: editor.getComponent().renderedScrollTop,
      ranges: selectedRanges(),
      headers: [...view.element.querySelectorAll(".git-panel-FilePatchView-header")]
        .filter((header) => getComputedStyle(header).visibility === "visible")
        .map((header) => [header.textContent, header.getBoundingClientRect().top]),
    });
    const first = frame();
    assert.ok(first.top > 0);
    assert.deepEqual(first.ranges, ranges);
    assert.equal(editor.contains(document.activeElement), true);
    await renderEditors();
    assert.deepEqual(frame(), first);
  });

  for (const surface of surfaces) {
    describe(surface.name, () => {
      it("defaults to unified and switches the whole patch through one header toggle", async (t) => {
        const patch = await mount(t, surface);
        assert.equal(controller().getDiffView(), "unified");
        assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
        expectHeader(surface, "unified");

        await clickLayout("side-by-side");
        assert.equal(controller().getDiffView(), "side-by-side");
        assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 2);
        assert.equal(pair().projection.fileRanges.size, surface.fileCount);
        assert.ok(pair().editors.old.get().getText().includes("old value"));
        assert.ok(pair().editors.new.get().getText().includes("new value"));
        expectHeader(surface, "side-by-side");
        assert.equal(patchView().fullWidthHeaders.observedElement, null);

        await clickLayout("unified");
        assert.equal(
          patchView().fullWidthHeaders.observedElement,
          patchView().refEditor.get().getElement(),
        );
        assert.equal(controller().getDiffView(), "unified");
        assert.equal(view.element.querySelectorAll("lumine-text-editor").length, 1);
        assert.equal(patchView().refEditor.get().getBuffer(), patch.getBuffer());
        expectHeader(surface, "unified");
      });

      it("preserves canonical selected rows and editor focus while changing layouts", async (t) => {
        await mount(t, surface);
        const editor = patchView().refEditor.get();
        editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
        editor.getElement().focus();
        await flushViews(async () => {});
        const ranges = selectedRanges();
        const rows = Array.from(controller().state.selectedRows);
        const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        button("side-by-side").dispatchEvent(mouseDown);
        assert.equal(mouseDown.defaultPrevented, true);
        assert.equal(editor.getElement().contains(document.activeElement), true);

        await clickLayout("side-by-side");
        assert.deepEqual(selectedRanges(), ranges);
        assert.deepEqual(Array.from(controller().state.selectedRows), rows);
        assert.equal(pair().editors.old.get().getElement().contains(document.activeElement), true);
        await clickLayout("unified");
        assert.deepEqual(selectedRanges(), ranges);
        assert.deepEqual(Array.from(controller().state.selectedRows), rows);
        assert.equal(
          patchView().refEditor.get().getElement().contains(document.activeElement),
          true,
        );
      });

      it("keeps side-by-side selected after a refreshed patch arrives", async (t) => {
        await mount(t, surface);
        await clickLayout("side-by-side");
        const originalController = controller();
        const refreshed = build(
          Array.from({ length: surface.fileCount }, (_, index) =>
            diff(`file-${index + 1}.txt`, "previous content", "refreshed content"),
          ),
        );
        await flushViews(() => view.update({ ...view.props, multiFilePatch: refreshed }));
        await renderEditors();
        assert.equal(controller(), originalController);
        assert.equal(controller().getDiffView(), "side-by-side");
        assert.ok(pair().editors.old.get().getText().includes("previous content"));
        assert.ok(pair().editors.new.get().getText().includes("refreshed content"));
        expectHeader(surface, "side-by-side");
      });

      it("applies the chosen side's canonical line through the repository staging handler", async (t) => {
        const patch = await mount(t, surface);
        await clickLayout("side-by-side");
        const editor = pair().editors.new.get();
        editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
        await flushViews(async () => {});
        assert.deepEqual(Array.from(controller().state.selectedRows), [2]);
        const selectedPatch =
          surface.stagingStatus === "unstaged"
            ? patch.getStagePatchForLines(new Set([2]))
            : patch.getUnstagePatchForLines(new Set([2]));
        patches.push(selectedPatch);
        const expectedPatch = selectedPatch.toString();
        lumine.commands.dispatch(editor.getElement(), "core:confirm");
        await flushViews(async () => {});
        assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
        assert.deepEqual(appliedPatches, [expectedPatch]);
      });
    });
  }

  it("forwards the loaded patch controller and editor for changed-file navigation", async (t) => {
    const loaded = refPatchController.getPromise();
    await mount(t, surfaces[0]);
    assert.equal(await loaded, controller());
    controller().goToSourceLine(2);
    assert.equal(refEditor.get(), patchView().refEditor.get());
    assert.equal(refEditor.get().getCursorBufferPosition().row, 2);
    await clickLayout("side-by-side");
    controller().goToSourceLine(2);
    assert.equal(refEditor.get(), pair().editors.new.get());
    assert.equal(refEditor.get().getCursorBufferPosition().row, 1);
  });

  it("transfers the external controller reference and clears it when the changes view closes", async (t) => {
    await mount(t, surfaces[0]);
    const originalHolder = refPatchController;
    const currentController = controller();
    const replacementHolder = new RefHolder();
    await flushViews(() => view.update({ ...view.props, refPatchController: replacementHolder }));
    assert.equal(originalHolder.getOr(null), null);
    assert.equal(replacementHolder.get(), currentController);
    await view.destroy();
    assert.equal(replacementHolder.getOr(null), null);
  });

  it("discards only the selected canonical line in unstaged side-by-side changes", async (t) => {
    const patch = await mount(t, surfaces[0]);
    await clickLayout("side-by-side");
    const editor = pair().editors.new.get();
    editor.setSelectedBufferRange(new Range([1, 0], [1, Infinity]), { autoscroll: false });
    await flushViews(async () => {});
    lumine.commands.dispatch(editor.getElement(), "git-panel:discard-selected-lines");
    await flushViews(async () => {});
    assert.deepEqual(
      discardLines.mock.calls.map((call) => call.arguments),
      [[patch, new Set([2]), repository]],
    );
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
  });

  it("keeps keyboard focus on the combined staged changes header buttons", async (t) => {
    await mount(t, surfaces[2]);
    for (const mode of ["side-by-side", "unified"]) {
      button(mode).focus();
      await clickLayout(mode);
      assert.equal(document.activeElement, button(mode));
      expectHeader(surfaces[2], mode);
    }
  });

  it("unstages selections from both files in the combined side-by-side view", async (t) => {
    const patch = await mount(t, surfaces[2]);
    await clickLayout("side-by-side");
    const editor = pair().editors.new.get();
    editor.setSelectedBufferRanges(
      [new Range([1, 0], [1, Infinity]), new Range([4, 0], [4, Infinity])],
      { autoscroll: false },
    );
    await flushViews(async () => {});
    assert.deepEqual(Array.from(controller().state.selectedRows), [2, 6]);
    assert.equal(controller().state.hasMultipleFileSelections, true);
    const selectedPatch = patch.getUnstagePatchForLines(new Set([2, 6]));
    patches.push(selectedPatch);
    const expectedPatch = selectedPatch.toString();
    lumine.commands.dispatch(editor.getElement(), "core:confirm");
    await flushViews(async () => {});
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
    assert.deepEqual(appliedPatches, [expectedPatch]);
    assert.ok(appliedPatches[0].includes("file-1.txt"));
    assert.ok(appliedPatches[0].includes("file-2.txt"));
  });

  it("uses shared headers, wrapping, and one right scrollbar for combined staged changes", async (t) => {
    container.style.width = "700px";
    await mount(t, surfaces[2], [
      diff(
        "first.txt",
        "old words ".repeat(45),
        "new words ".repeat(15),
        Array.from({ length: 80 }, (_, index) => ` context ${index}`),
      ),
      diff("second.txt"),
    ]);
    await clickLayout("side-by-side");
    const oldEditor = pair().editors.old.get();
    const newEditor = pair().editors.new.get();
    const oldElement = oldEditor.getElement();
    const newElement = newEditor.getElement();
    assert.equal(pair().sharedHeaders.filter((record) => record.kind === "file").length, 2);
    assert.equal(pair().sharedHeaders.filter((record) => record.kind === "hunk").length, 2);
    for (const element of [oldElement, newElement]) {
      assert.equal(element.querySelector(".git-panel-FilePatchView-header"), null);
      assert.equal(element.querySelector(".git-panel-HunkHeaderView"), null);
    }
    for (const editor of [oldEditor, newEditor]) {
      assert.equal(editor.isSoftWrapped(), true);
      assert.ok(editor.getScreenLineCount() > editor.getLineCount());
    }
    for (let row = 0; row < pair().projection.rows.length; row++) {
      assert.ok(
        isCloseTo(
          oldElement.pixelPositionForBufferPosition([row, 0]).top,
          newElement.pixelPositionForBufferPosition([row, 0]).top,
          0,
        ),
      );
    }
    const visibleScrollbars = Array.from(
      view.element.querySelectorAll(".vertical-scrollbar"),
    ).filter((scrollbar) => getComputedStyle(scrollbar).visibility !== "hidden");
    assert.deepEqual(visibleScrollbars, [newElement.querySelector(".vertical-scrollbar")]);
    assert.ok(newElement.getMaxScrollTop() > 200);
    oldElement.setScrollTop(150);
    await renderEditors();
    assert.equal(newElement.getScrollTop(), 150);
    assert.equal(oldElement.getScrollTop(), 150);
    expectHeader(surfaces[2], "side-by-side");
  });
});
