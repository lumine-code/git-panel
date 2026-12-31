import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { isCloseTo } from "../helpers/is-close-to.js";
import { enableScrollMotion } from "../helpers/scroll-motion.js";

import path from "path";
import { Disposable } from "lumine";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";
import { flushViews } from "../helpers/etch.js";

function file(name, count = 90, mode = "100644") {
  const hunk = (start, amount) => ({
    oldStartLine: start,
    newStartLine: start,
    oldLineCount: amount + 2,
    newLineCount: amount + 2,
    heading: `section ${start}`,
    lines: [
      " before",
      "-removed",
      "+inserted",
      ...Array.from({ length: amount }, (_, i) => ` context ${i} ${"wide words ".repeat(30)}`),
    ],
  });
  return {
    oldPath: name,
    newPath: name,
    oldMode: "100644",
    newMode: mode,
    status: "modified",
    hunks: [hunk(1, count), hunk(500, 20)],
  };
}

describe("full-width diff controls", () => {
  let view;
  let patch;
  let container;
  let stylesheet;

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText = "display: flex; width: 920px; height: 360px;";
    globalThis.attachToDOM(container);
  });

  afterEach(async () => {
    await view?.destroy();
    patch?.dispose();
    container.remove();
    stylesheet.dispose();
  });

  async function paint() {
    for (let pass = 0; pass < 4; pass++) {
      await flushViews(async () => {});
      const elements = Array.from(view.element.querySelectorAll("lumine-text-editor"));
      const promises = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(promises);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await globalThis.flushMicrotasks();
    }
  }

  async function mount(
    t,
    mode,
    {
      readOnly = false,
      surfaceKind = "commit",
      diffs = [file("first.txt"), file("second.txt", 50)],
      options = {},
    } = {},
  ) {
    patch = buildMultiFilePatch(diffs, { largeDiffThreshold: Infinity, ...options });
    view = new MultiFilePatchView({
      multiFilePatch: patch,
      surfaceKind,
      readOnly,
      stagingStatus: "unstaged",
      initialDiffView: mode,
      workspace: lumine.workspace,
      config: lumine.config,
      commands: lumine.commands,
      keymaps: lumine.keymaps,
      tooltips: { add: () => new Disposable(), addComposite: () => new Disposable() },
      selectedRows: new Set(),
      selectionMode: "hunk",
      selectedRowsChanged: () => {},
      toggleRows: t.mock.fn(async () => {}),
      toggleFile: t.mock.fn(async () => {}),
      discardRows: t.mock.fn(async () => {}),
      openFile: () => {},
      diveIntoMirrorPatch: () => {},
      undoLastDiscard: () => {},
      surface: () => {},
    });
    container.appendChild(view.element);
    await paint();
  }

  function editors() {
    return Array.from(view.element.querySelectorAll("lumine-text-editor"));
  }

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`reserves Ctrl-click for the macOS context gesture in full-width controls (${platform})`, async (t) => {
      await mount(t, "unified");
      const target = document.createElement("div");
      target.className = "git-panel-HunkHeaderView";
      records()[0].element.appendChild(target);
      const focus = t.mock.method(view.refEditor.get().getElement(), "focus", () => {});
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { ...descriptor, value: platform });
      try {
        const event = new MouseEvent("mousedown", {
          button: 0,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        target.dispatchEvent(event);
        assert.equal(event.defaultPrevented, platform !== "darwin");
        assert.equal(focus.mock.callCount(), platform === "darwin" ? 0 : 1);
      } finally {
        Object.defineProperty(process, "platform", descriptor);
      }
    });
  }

  function records() {
    return view.state.diffView === "unified"
      ? Array.from(view.fullWidthHeaders.records, (record) => ({
          ...record,
          element: record.content,
          nativeSpacer: record.spacer,
        }))
      : view.refSideBySide
          .get()
          .sharedHeaders.map((record) => ({ ...record, nativeSpacer: record.spacers.old }));
  }

  function assertEdges() {
    const elements = editors();
    const left = elements[0].getBoundingClientRect().left;
    const right =
      elements.at(-1).getBoundingClientRect().right - elements.at(-1).getVerticalScrollbarWidth();
    for (const header of view.element.querySelectorAll(
      ".git-panel-FilePatchView-header, .git-panel-HunkHeaderView",
    )) {
      const style = getComputedStyle(header);
      const rect = header.getBoundingClientRect();
      assert.equal(style.marginLeft, style.marginRight);
      assert.ok(parseFloat(style.marginLeft) > 0);
      assert.equal(style.borderLeftStyle, "solid");
      assert.equal(style.borderRightStyle, "solid");
      assert.ok(isCloseTo(rect.left - parseFloat(style.marginLeft), left, 0));
      assert.ok(isCloseTo(rect.right + parseFloat(style.marginRight), right, 0));
    }
    for (const record of records()) {
      assert.ok(record.height > 0);
      if (record.nativeSpacer?.isConnected)
        assert.ok(isCloseTo(record.nativeSpacer.getBoundingClientRect().height, record.height, 0));
      if (record.element.style.visibility === "visible")
        assert.ok(
          isCloseTo(
            record.element.getBoundingClientRect().top,
            record.nativeSpacer.getBoundingClientRect().top,
            0,
          ),
        );
    }
  }

  it("keeps a native gesture on the editor as a unified header crosses the pointer", async (t) => {
    enableScrollMotion(t);
    container.classList.add("item-views");
    await mount(t, "unified");
    const [element] = editors();
    element.getModel().update({ wheelScrollMultiplier: 0.5 });
    await paint();
    const component = element.getComponent();
    const port = component.refs.clientContainer;
    const target = records()[0].element;
    const apply = t.mock.method(component, "applyWheelScroll");
    const wheel = (deltaY, cancelable = true) => {
      const event = new WheelEvent("wheel", { bubbles: true, deltaY, cancelable });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    port.scrollTop = 20;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(component.nativeScroll.verticalActive);
    assert.equal(wheel(80, false), false);
    assert.equal(port.scrollTop, 20);
    assert.equal(wheel(80), true);
    assert.equal(port.scrollTop, 100);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 50);
    assert.equal(wheel(-80), true);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(element.getScrollTop(), 10);
    assert.equal(apply.mock.callCount(), 0);
    port.dispatchEvent(new Event("scrollend"));
    await paint();
    assertEdges();
  });

  it("continues a wheel sequence across a shared header after an immediate scrollend", async (t) => {
    enableScrollMotion(t);
    container.classList.add("item-views");
    await mount(t, "side-by-side");
    const [before, after] = editors();
    if (!before.linkScroll) {
      assert.ok(editors().every((element) => !element.getComponent().nativeScroll));
      return;
    }
    for (const element of editors()) element.getModel().update({ wheelScrollMultiplier: 0.5 });
    await paint();
    const port = before.getComponent().nativeScroll.port;
    const target = records()[0].element;
    // Let the patch see the source column, then simulate Chromium's
    // default action without invoking the editor's synthetic wheel fallback.
    port.addEventListener("wheel", (event) => event.stopPropagation(), { once: true });
    port.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 20 }));
    port.scrollTop = 20;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    assert.equal(after.getScrollTop(), 10);
    const wheel = (deltaY, cancelable = true) => {
      const event = new WheelEvent("wheel", { bubbles: true, deltaY, cancelable });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    assert.equal(wheel(80, false), false);
    assert.equal(port.scrollTop, 20);
    for (const [delta, top] of [
      [80, 100],
      [-60, 40],
    ]) {
      assert.equal(wheel(delta), true);
      assert.equal(port.scrollTop, top);
      port.dispatchEvent(new Event("scroll"));
      port.dispatchEvent(new Event("scrollend"));
      assert.equal(before.getScrollTop(), top / 2);
      assert.equal(after.getScrollTop(), top / 2);
    }
    // Two header pulses can take the viewport past a completed native step.
    const component = before.getComponent();
    component.nativeScroll.rememberWheel(0, 2, false);
    port.scrollTop = 42;
    port.dispatchEvent(new Event("scroll"));
    port.dispatchEvent(new Event("scrollend"));
    for (const top of [50, 60]) {
      assert.equal(wheel(top - port.scrollTop), true);
      assert.equal(port.scrollTop, top);
      port.dispatchEvent(new Event("scroll"));
      port.dispatchEvent(new Event("scrollend"));
    }
    // Keep an unpainted step when Chromium is still behind the target.
    component.nativeScroll.rememberWheel(0, 100, false);
    assert.equal(wheel(40), true);
    assert.equal(component.scrollAnimator.targetScrollTop, 100);
    component.scrollAnimator.finish();
    assert.equal(before.getScrollTop(), 100);
    assert.equal(after.getScrollTop(), 100);
    // The pointer crosses to After while Before owns a glide. A shared
    // header then takes the next impulse before either pane paints.
    assert.equal(wheel(200), true);
    component.scrollAnimator.advance(16);
    const turn = before.getScrollTop();
    assert.ok(turn > 100 && turn < 200);
    const otherPort = after.getComponent().nativeScroll.port;
    otherPort.addEventListener("wheel", (event) => event.stopPropagation(), { once: true });
    otherPort.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    assert.equal(wheel(-80), true);
    component.scrollAnimator.finish();
    assert.ok(before.getScrollTop() < turn);
    assert.equal(before.getScrollTop(), after.getScrollTop());
    await paint();
    assertEdges();
  });

  for (const mode of ["unified", "side-by-side"]) {
    it(`excludes the moving ${mode} header surface from scrollbar discovery`, async (t) => {
      await mount(t, mode);
      const surface = records()[0].element.closest(".git-panel-FullWidthBlockSurface");
      assert.equal(surface.parentElement.dataset.scrollbar, "none");
    });

    it(`moves ${mode} headers with text while native scroll notifications are delayed`, async (t) => {
      enableScrollMotion(t);
      container.classList.add("item-views");
      const diff = file("reserve.txt");
      diff.hunks = Array.from({ length: 30 }, (_, index) => ({
        oldStartLine: 10 * index + 1,
        newStartLine: 10 * index + 1,
        oldLineCount: 1,
        newLineCount: 1,
        heading: `section ${index}`,
        lines: [`-old ${index}`, `+new ${index}`],
      }));
      await mount(t, mode, { diffs: [diff] });
      const element = editors().at(-1);
      if (mode === "side-by-side" && !element.linkScroll) {
        element.setScrollTop(48);
        await paint();
        assert.equal(editors()[0].getScrollTop(), 48);
        assertEdges();
        return;
      }
      // Keep the logical offset distinct from the native scroll position.
      for (const editor of editors()) editor.getModel().update({ wheelScrollMultiplier: 0.5 });
      await paint();
      const component = element.getComponent();
      const port = component.refs.clientContainer;
      assert.ok(component.nativeScroll);
      const hunk = records().find(
        (record) =>
          record.element.querySelector(".git-panel-HunkHeaderView") &&
          record.nativeSpacer?.isConnected,
      );
      const top = () => hunk.element.getBoundingClientRect().top;
      const initial = top();
      const bottom = element.getBoundingClientRect().bottom;
      const below = records().find(
        (record) =>
          record.nativeSpacer?.isConnected &&
          record.nativeSpacer.getBoundingClientRect().top > bottom,
      );
      assert.ok(below, "A reserved header starts below the viewport");
      const travel = Math.ceil(below.nativeSpacer.getBoundingClientRect().top - bottom) + 32;
      const hold = (event) => event.stopImmediatePropagation();
      port.addEventListener("scrollend", hold, true);
      port.scrollTop = 2;
      port.dispatchEvent(new Event("scroll"));
      port.addEventListener("scroll", hold, true);
      try {
        port.scrollTop = travel * 2;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        assert.equal(element.getScrollTop(), 1);
        assert.ok(top() < initial - 10);
        assert.ok(Math.abs(top() - hunk.nativeSpacer.getBoundingClientRect().top) < 1);
        if (mode === "side-by-side") {
          assert.ok(Math.abs(top() - hunk.spacers.new.getBoundingClientRect().top) < 1);
          assert.equal(editors()[0].getScrollTop(), 1);
        }
        assert.equal(below.element.style.visibility, "visible");
        const revealed = below.element.getBoundingClientRect().top;
        assert.ok(revealed < bottom);
        assert.ok(Math.abs(revealed - below.nativeSpacer.getBoundingClientRect().top) < 1);
      } finally {
        port.removeEventListener("scroll", hold, true);
        port.removeEventListener("scrollend", hold, true);
      }
      port.dispatchEvent(new Event("scroll"));
      port.dispatchEvent(new Event("scrollend"));
      await paint();
      assertEdges();
      for (const editor of editors()) editor.getModel().update({ nativeScrolling: false });
      await paint();
      assertEdges();
    });

    it(`tracks ${mode} headers on retained tiles without remeasuring spacers`, async (t) => {
      await mount(t, mode);
      const elements = editors();
      for (const element of elements) element.setUpdatedSynchronously(false);
      await paint();
      const first = records()[0];
      const rect = first.nativeSpacer.getBoundingClientRect.bind(first.nativeSpacer);
      const read = t.mock.method(first.nativeSpacer, "getBoundingClientRect");
      const components = elements.map((element) => element.getComponent());
      const initialTop = first.element.getBoundingClientRect().top;
      for (const [index, top] of [2, 7, 3, 0].entries()) {
        const leader = components[index % components.length];
        leader.setScrollTop(top);
        leader.updateScrollAnimationFrame({ vertical: true, horizontal: false });
        await globalThis.flushMicrotasks();
        assert.ok(isCloseTo(first.element.getBoundingClientRect().top, rect().top, 0));
        assert.ok(isCloseTo(initialTop - first.element.getBoundingClientRect().top, top, 0));
        assert.equal(first.element.style.visibility, "visible");
      }
      assert.equal(read.mock.callCount(), 0);
    });

    it(`keeps ${mode} spacer heights and scroll positions when switching tabs`, async (t) => {
      await mount(t, mode);
      const active = editors().at(-1);
      active.setScrollTop(1200);
      await paint();
      const top = active.getScrollTop();
      const heights = records().map((record) => record.height);
      assert.ok(heights.every((height) => height > 0));
      const read = t.mock.method(records()[0].element, "getBoundingClientRect");
      container.style.display = "none";
      await globalThis.waitForFrames(() => !active.isVisible());
      if (mode === "unified") view.fullWidthHeaders.measure();
      else view.refSideBySide.get().measureSharedHeaders();
      assert.deepEqual(
        records().map((record) => record.height),
        heights,
      );
      assert.equal(read.mock.callCount(), 0);
      container.style.display = "flex";
      await paint();
      assert.deepEqual(
        records().map((record) => record.height),
        heights,
      );
      assert.equal(active.getScrollTop(), top);
      assertEdges();
    });

    it(`renders each ${mode} file and hunk control once over the gutters and keeps reserved heights`, async (t) => {
      await mount(t, mode);
      assert.equal(view.element.querySelectorAll(".git-panel-FilePatchView-header").length, 2);
      assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 4);
      for (const element of editors()) {
        assert.equal(element.querySelector(".git-panel-FilePatchView-header"), null);
        assert.equal(element.querySelector(".git-panel-HunkHeaderView"), null);
      }
      assertEdges();
      const secondHunk = patch.getFilePatches()[0].getHunks()[1];
      const control = view.element.querySelectorAll(".git-panel-HunkHeaderView")[1];
      const event = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
      control.querySelector(".git-panel-HunkHeaderView-title").dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(
        view
          .getCanonicalSelectionRanges()
          .some((range) => range.intersectsWith(secondHunk.getRange())),
        true,
      );
    });

    it(`keeps ${mode} controls fixed horizontally and follows virtualized files on scroll and resize`, async (t) => {
      await mount(t, mode);
      for (const element of editors()) element.getModel().setSoftWrapped(false);
      await paint();
      const first = records()[0];
      const beforeLeft = first.element.getBoundingClientRect().left;
      editors().at(-1).setScrollLeft(180);
      await paint();
      assert.ok(isCloseTo(first.element.getBoundingClientRect().left, beforeLeft, 0));
      assertEdges();
      const secondFile = records().find((record) =>
        record.element
          .querySelector(".git-panel-FilePatchView-title")
          ?.textContent.includes("second.txt"),
      );
      editors().at(-1).setScrollTop(1600);
      await paint();
      assert.equal(first.element.style.visibility, "hidden");
      const nativePosition = secondFile.nativeSpacer.getBoundingClientRect().top;
      assert.equal(Number.isFinite(nativePosition), true);
      container.style.width = "640px";
      await paint();
      assertEdges();
      editors().at(-1).setScrollTop(0);
      await paint();
      assert.equal(first.element.style.visibility, "visible");
    });

    it(`explains a deferred single-file diff and loads its hunks in ${mode}`, async (t) => {
      await mount(t, mode, {
        surfaceKind: "file",
        diffs: [file("large.txt", 20)],
        options: { largeDiffThreshold: 10 },
      });
      const notice = view.element.querySelector(".git-panel-FilePatchView-load");
      assert.ok(notice.textContent.includes("too large"));
      const buttons = view.element.querySelectorAll(".git-panel-FilePatchView-showDiffButton");
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0].textContent, "Load Diff");
      assert.ok(buttons[0].getBoundingClientRect().height > 0);
      await flushViews(() => buttons[0].click());
      await paint();
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-load"), null);
      assert.equal(view.element.querySelectorAll(".git-panel-HunkHeaderView").length, 2);
    });

    it(`keeps ${mode} collapsed gates and executable metadata full-width through loading`, async (t) => {
      const metadata = file("mode.txt", 0, "100755");
      metadata.hunks = [];
      await mount(t, mode, {
        diffs: [file("large.txt", 20), metadata],
        options: { largeDiffThreshold: 10 },
      });
      assert.equal(
        view.element.querySelectorAll(".git-panel-FilePatchView-showDiffButton").length,
        1,
      );
      assertEdges();
      const load = view.element.querySelector(".git-panel-FilePatchView-showDiffButton");
      assert.notEqual(load.closest(".git-panel-FilePatchView-header"), null);
      assert.ok(load.title.includes("large file"));
      assert.equal(view.element.querySelector(".git-panel-DeferredDiff"), null);
      await flushViews(() => load.click());
      await paint();
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-showDiffButton"), null);
      assert.ok(
        view.element
          .querySelector(".git-panel-FilePatchView-meta")
          .textContent.includes("File changed mode"),
      );
      assertEdges();
      const collapse = view.element.querySelector(".git-panel-FilePatchView-collapseButton");
      await flushViews(() => collapse.click());
      await paint();
      assert.equal(view.element.querySelector(".git-panel-FilePatchView-showDiffButton"), null);
      assert.equal(collapse.getAttribute("aria-expanded"), "false");
      assertEdges();
    });
  }

  it(
    "limits scroll synchronization to rendered blocks in a thousand-hunk patch",
    { timeout: 30000 },
    async (t) => {
      const diff = file("many-sections.txt");
      diff.hunks = Array.from({ length: 1000 }, (_, index) => ({
        oldStartLine: 10 * index + 1,
        newStartLine: 10 * index + 1,
        oldLineCount: 3,
        newLineCount: 3,
        heading: `section ${index}`,
        lines: [" before", `-old ${index}`, `+new ${index}`, " after"],
      }));
      await mount(t, "unified", { readOnly: true, diffs: [diff] });
      const overlay = view.fullWidthHeaders;
      const [editor] = editors();
      const component = editor.getComponent();
      const hunks = patch.getFilePatches()[0].getHunks();
      const first = view.hunkHeaderDecorations.get(hunks[0]);
      const distant = view.hunkHeaderDecorations.get(hunks[950]);
      assert.equal(overlay.records.size, 1001);
      assert.equal(first.content.style.visibility, "visible");
      assert.equal(distant.content.style.visibility, "hidden");

      const row = editor
        .getModel()
        .screenPositionForBufferPosition(hunks[950].getRange().start).row;
      editor.setScrollTop(component.pixelPositionBeforeBlocksForRow(row) - 10);
      await paint();
      assert.equal(first.content.style.visibility, "hidden");
      assert.equal(distant.content.style.visibility, "visible");
      assert.ok(
        isCloseTo(
          distant.content.getBoundingClientRect().top,
          distant.spacer.getBoundingClientRect().top,
          0,
        ),
      );

      // Measurements still visit the entire set, but a scroll must not.
      const scan = t.mock.fn(() => overlay.records.values());
      overlay.records[Symbol.iterator] = scan;
      try {
        overlay.synchronize();
      } finally {
        delete overlay.records[Symbol.iterator];
      }
      assert.equal(scan.mock.callCount(), 0);

      editor.setScrollTop(0);
      await paint();
      assert.equal(first.content.style.visibility, "visible");
      assert.equal(distant.content.style.visibility, "hidden");
    },
  );

  it("releases all portal controls and observers when the viewer or layout closes", async (t) => {
    await mount(t, "unified", { readOnly: true });
    const overlay = view.fullWidthHeaders;
    const previous = Array.from(overlay.records);
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await paint();
    assert.equal(overlay.records.size, 0);
    for (const record of previous) assert.equal(record.content.isConnected, false);
    await flushViews(() => view.didChangeDiffView("unified"));
    await paint();
    const current = Array.from(overlay.records);
    await view.destroy();
    assert.equal(overlay.disposed, true);
    assert.equal(overlay.records.size, 0);
    for (const record of current) assert.equal(record.content.isConnected, false);
  });

  function appearance(selector) {
    const properties = [
      "fontFamily",
      "fontSize",
      "fontWeight",
      "lineHeight",
      "color",
      "backgroundColor",
      "borderTopWidth",
      "borderTopColor",
      "borderRadius",
      "boxSizing",
      "marginTop",
      "marginRight",
      "marginBottom",
      "marginLeft",
      "paddingTop",
      "paddingRight",
      "paddingBottom",
      "paddingLeft",
      "display",
      "alignItems",
      "flexWrap",
      "flexShrink",
      "minHeight",
      "whiteSpace",
      "overflow",
      "textOverflow",
    ];
    return Array.from(view.element.querySelectorAll(selector), (element) => {
      const style = getComputedStyle(element);
      return {
        ...Object.fromEntries(properties.map((property) => [property, style[property]])),
        height: element.getBoundingClientRect().height,
      };
    });
  }

  for (const [name, options] of [
    ["read-only", { readOnly: true }],
    ["editable", { surfaceKind: "file" }],
  ]) {
    it(`uses identical ${name} header typography, dimensions, insets and controls in both layouts`, async (t) => {
      await mount(t, "unified", {
        ...options,
        diffs: [file(`long-directory/${"long-name-".repeat(18)}.txt`, 30)],
      });
      const selectors = [
        ".git-panel-FilePatchView-header",
        ".git-panel-FilePatchView-title",
        ".git-panel-FilePatchHeaderView-button",
        ".git-panel-HunkHeaderView",
        ".git-panel-HunkHeaderView-title",
        ".git-panel-HunkHeaderView-stageButton",
        ".git-panel-HunkHeaderView-copyButton",
        ".git-panel-HunkHeaderView-discardButton",
      ];
      for (const width of [920, 460]) {
        container.style.width = `${width}px`;
        await paint();
        const unified = selectors.map(appearance);
        await flushViews(() => view.didChangeDiffView("side-by-side"));
        await paint();
        assertEdges();
        assert.deepEqual(selectors.map(appearance), unified);
        if (name === "editable") {
          const stage = view.element.querySelector(".git-panel-HunkHeaderView-stageButton");
          await flushViews(() => stage.click());
          assert.equal(view.props.toggleRows.mock.callCount(), width === 920 ? 1 : 2);
        }
        await flushViews(() => view.didChangeDiffView("unified"));
        await paint();
        assertEdges();
      }
    });
  }

  it("uses the same metadata and collapsed-gate typography even when native editor fonts differ", async (t) => {
    const metadata = file("mode.txt", 0, "100755");
    metadata.hunks = [];
    await mount(t, "unified", {
      diffs: [file("large.txt", 30), metadata],
      options: { largeDiffThreshold: 10 },
    });
    const selectors = [
      ".git-panel-FilePatchView-header",
      ".git-panel-FilePatchView-message",
      ".git-panel-FilePatchView-showDiffButton",
      ".git-panel-FilePatchView-meta",
      ".git-panel-FilePatchView-metaContainer",
      ".git-panel-FilePatchView-metaHeader",
    ];
    editors()[0].style.fontFamily = "serif";
    editors()[0].style.fontSize = "28px";
    editors()[0].style.lineHeight = "2";
    await paint();
    const unified = selectors.map(appearance);
    await flushViews(() => view.didChangeDiffView("side-by-side"));
    await paint();
    assert.deepEqual(selectors.map(appearance), unified);
    assertEdges();
  });
});
