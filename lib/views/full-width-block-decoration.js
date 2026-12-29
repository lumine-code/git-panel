/** @babel */
/** @jsx h */
import { CompositeDisposable, Disposable } from "lumine";
import { View, h, mount } from "../etch/view.js";
import Decoration from "../lumine/decoration.js";
import { holder } from "../etch/ownership.js";

// Native block items are clipped to the text viewport. Keep their exact
// reservation there, while rendering interactive controls over the full editor.
export class FullWidthBlockOverlay {
  constructor(layerHolder) {
    this.records = new Set();
    this.recordsByElement = new WeakMap();
    this.visibleTops = new Map();
    this.subs = new CompositeDisposable();
    this.editorSubs = new CompositeDisposable();
    this.layerHolder = layerHolder;
    this.surface = document.createElement("div");
    this.surface.className = "git-panel-FullWidthBlockSurface";
    this.bindObservers();
    this.subs.add(
      layerHolder.observe((layer) => {
        layer.append(this.surface);
        if (this.editor) this.setEditor(this.editor);
        this.scheduleMeasure();
      }),
    );
  }

  setEditor(editor) {
    if (this.editor !== editor) this.releaseViewport();
    this.editorSubs.dispose();
    this.editorSubs = new CompositeDisposable();
    this.paintObserver.disconnect();
    if (this.observedElement) this.resizeObserver.unobserve(this.observedElement);
    this.observedElement = null;
    this.editor = editor;
    this.bindObservers();
    if (!editor || !this.layerHolder.getOr(null)) return;
    const element = editor.getElement();
    this.observedElement = element;
    this.resizeObserver.observe(element);
    this.paintObserver.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    this.editorSubs.add(
      element.bindVerticalScrollLayer(this.surface),
      element.onDidAttach(() => {
        this.bindObservers();
        // The native editor has just painted its first tiles. Reserve header
        // space before the first frame can show the bare lines underneath.
        queueMicrotask(() => {
          if (!this.disposed && this.editor === editor) this.measure();
        });
      }),
      element.onDidChangeScrollTop(() => this.synchronize()),
      element.onDidChangeScrollLeft(() => this.synchronize()),
      editor.onDidDestroy(() => {
        this.paintObserver.disconnect();
        this.resizeObserver.unobserve(element);
        if (this.editor === editor) this.editor = null;
      }),
    );
    const releaseViewport = () => this.releaseViewport();
    for (const event of ["wheel", "mousedown", "keydown"]) {
      element.addEventListener(event, releaseViewport, { capture: true, passive: true });
      this.editorSubs.add(
        new Disposable(() => element.removeEventListener(event, releaseViewport, true)),
      );
    }
    this.scheduleMeasure();
  }

  bindObservers() {
    if (this.disposed) return;
    const element = this.editor?.getElement();
    const window =
      element?.ownerDocument?.defaultView ??
      this.layerHolder.getOr(null)?.ownerDocument?.defaultView ??
      globalThis.window;
    if (this.observerWindow === window) return;
    this.resizeObserver?.disconnect();
    this.paintObserver?.disconnect();
    this.observerWindow = window;
    const resize = new window.ResizeObserver(() => {
      if (this.resizeObserver === resize) this.scheduleMeasure();
    });
    const paint = new window.MutationObserver(() => {
      if (this.paintObserver === paint) this.synchronize();
    });
    this.resizeObserver = resize;
    this.paintObserver = paint;
    for (const record of this.records) resize.observe(record.content);
    if (element && this.layerHolder.getOr(null)) {
      this.observedElement = element;
      resize.observe(element);
      paint.observe(element, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["style"],
      });
    }
  }

  register(record) {
    const element = record.decoration.domNode;
    this.records.add(record);
    this.recordsByElement.set(element, record);
    record.content.style.visibility = "hidden";
    this.surface.append(record.content);
    this.resizeObserver.observe(record.content);
    this.scheduleMeasure();
    return new Disposable(() => {
      this.records.delete(record);
      this.recordsByElement.delete(element);
      this.visibleTops.delete(record);
      this.resizeObserver.unobserve(record.content);
      record.content.remove();
    });
  }

  scheduleMeasure() {
    if (this.pending || this.disposed) return;
    this.pending = true;
    lumine.views.updateDocument(() => {
      this.pending = false;
      if (!this.disposed) this.measure();
    });
  }

  preserveViewport(top, left) {
    if (!this.editor || this.editor.isDestroyed()) return;
    this.releaseViewport();
    const element = this.editor.getElement();
    // Row zero is the stable pixel origin before any header blocks. Keep this
    // temporary anchor until the replacement headers have been measured.
    const anchor = { type: "row", bufferPosition: [0, 0], offset: -top };
    this.viewportRestoration = { handle: element.holdScrollAnchor(anchor), left };
    this.scheduleMeasure();
  }

  releaseViewport() {
    const restoration = this.viewportRestoration;
    this.viewportRestoration = null;
    restoration?.handle.dispose();
  }

  measure() {
    const editor = this.editor;
    const layer = this.layerHolder.getOr(null);
    if (!editor || editor.isDestroyed() || !layer?.isConnected) return;
    const element = editor.getElement();
    // A hidden tab reports zero for every header. Keep its reservations
    // and scroll anchor until the visible editor can be measured again.
    if (!this.sizeLayer()) return;
    const component = element.getComponent();
    const records = Array.from(this.records, (record) => ({
      record,
      point: holder(record.props.decorable).getOr(null)?.getStartBufferPosition(),
    }));
    records.sort(({ record: a, point: ap }, { record: b, point: bp }) => {
      return (
        (ap?.row || 0) - (bp?.row || 0) ||
        (ap?.column || 0) - (bp?.column || 0) ||
        Number(a.props.position === "after") - Number(b.props.position === "after") ||
        (a.props.order || 0) - (b.props.order || 0)
      );
    });
    // Finish adjusting margins before measuring any header. Writing spacer
    // heights between reads would force repeated layout on large patches.
    for (const [index, { record, point }] of records.entries()) {
      const previous = records[index - 1];
      const adjacent =
        point &&
        previous?.point &&
        point.isEqual(previous.point) &&
        (record.props.position || "before") === (previous.record.props.position || "before");
      record.content.classList.toggle(
        "git-panel-FilePatchView-controlBlock--adjacent",
        Boolean(adjacent),
      );
      const decoration = record.decoration?.decorationHolder.getOr(null);
      if (decoration !== record.nativeDecoration) {
        record.nativeDecoration = decoration;
        if (decoration)
          component.blockDecorationResizeObserver.unobserve(record.decoration.domNode);
      }
    }
    const heights = records.map(({ record }) => record.content.getBoundingClientRect().height);
    let changed = false;
    for (const [index, { record }] of records.entries()) {
      const height = heights[index];
      if (!record.spacer || !record.nativeDecoration || record.height === height) continue;
      record.height = height;
      record.spacer.style.height = `${height}px`;
      component.invalidateBlockDecorationDimensions(record.nativeDecoration);
      changed = true;
    }
    if (changed || this.viewportRestoration) {
      component.updateSync();
      const restoration = this.viewportRestoration;
      const restoresViewport = restoration?.handle.restore() ?? false;
      if (restoresViewport || element.restoreLayoutScrollAnchor()) {
        if (restoresViewport) component.setScrollLeft(restoration.left);
        component.updateScrollAnimationFrame({ horizontal: restoresViewport, vertical: true });
      }
      if (this.viewportRestoration === restoration) this.releaseViewport();
    }
    this.synchronize();
  }

  sizeLayer() {
    const layer = this.layerHolder.getOr(null);
    const element = this.editor?.getElement();
    if (!element || !layer?.parentElement) return false;
    // A visible flex child can have zero height until its headers reserve
    // space. Only a missing layout box means that the tab was hidden.
    const rect = element.getClientRects()[0];
    if (!rect) return false;
    const area = layer.parentElement.getBoundingClientRect();
    layer.style.left = `${rect.left - area.left}px`;
    layer.style.right = `${area.right - rect.right + element.getVerticalScrollbarWidth()}px`;
    layer.style.height = `${element.getHeight() - element.getHorizontalScrollbarHeight()}px`;
    return true;
  }

  synchronize() {
    const layer = this.layerHolder.getOr(null);
    const editor = this.editor;
    if (this.disposed || !layer?.isConnected || !editor || editor.isDestroyed()) return;
    if (!this.sizeLayer()) return;
    // Both rectangles include the same compositor translation. Keep every
    // mounted header ready, including those just outside the visible clip.
    const area = this.surface.getBoundingClientRect();
    const component = editor.getElement().getComponent();
    const tiles = component.refs.lineTiles;
    const visible = new Map();
    // Blocks being measured may be connected outside the live line tiles.
    for (const element of component.renderedBlockDecorationElements) {
      const record = this.recordsByElement.get(element);
      const spacer = record?.spacer;
      if (!spacer?.isConnected || !tiles.contains(spacer)) continue;
      const top = spacer.getBoundingClientRect().top - area.top;
      if (top < area.height && top + (record.height || 0) > 0) visible.set(record, top);
    }

    // Read every position before updating the overlay.
    for (const record of this.visibleTops.keys()) {
      if (!visible.has(record)) record.content.style.visibility = "hidden";
    }
    for (const [record, top] of visible) {
      if (!this.visibleTops.has(record)) record.content.style.visibility = "visible";
      if (this.visibleTops.get(record) !== top)
        record.content.style.transform = `translateY(${top}px)`;
    }
    this.visibleTops = visible;
  }

  dispose() {
    this.disposed = true;
    this.releaseViewport();
    this.subs.dispose();
    this.editorSubs.dispose();
    this.resizeObserver.disconnect();
    this.paintObserver.disconnect();
    this.records.clear();
    this.visibleTops.clear();
    this.surface.remove();
    this.editor = null;
  }
}

export default class FullWidthBlockDecoration extends View {
  constructor(props, children) {
    super(props, children);
    this.content = document.createElement("div");
    this.content.className = "git-panel-FilePatchView-controlBlock git-panel-FullWidthBlock";
    this.contentView = mount(this.props.children, this.content);
    this.content.addEventListener("wheel", this.didMouseWheel, { passive: false });
    this.content.addEventListener("mousedown", () => this.props.portal.releaseViewport(), true);
    this.content.addEventListener("mousedown", (event) => {
      if (
        event.target.closest(".git-panel-HunkHeaderView") &&
        event.button === 0 &&
        !(event.ctrlKey && process.platform === "darwin")
      ) {
        event.preventDefault();
        holder(this.props.editor).getOr(null)?.getElement().focus();
      }
    });
    this.initialize();
  }

  render() {
    return (
      <Decoration
        {...this.props}
        heightDependsOnWidth={false}
        children={undefined}
        ref={(decoration) => (this.decoration = decoration)}
      >
        <div
          ref={(spacer) => (this.spacer = spacer)}
          style={{ height: `${this.height || 0}px` }}
          attributes={{ "aria-hidden": "true" }}
        />
      </Decoration>
    );
  }

  didMount() {
    this.registration = this.props.portal.register(this);
  }

  didUpdate() {
    this.contentView.update(this.props.children);
    this.props.portal.scheduleMeasure();
  }

  didMouseWheel = (event) => {
    this.props.portal.releaseViewport();
    // The compositor has already consumed non-cancelable wheel pulses.
    if (event.defaultPrevented || !event.cancelable) return;
    const editor = holder(this.props.editor).getOr(null);
    if (!editor || editor.isDestroyed()) return;
    const component = editor.getElement().getComponent();
    // A header can cross a stationary pointer mid-gesture. Continue on
    // the same native timeline instead of starting a competing glide.
    // Its physical scroll range already accounts for the editor gain.
    const native = component.nativeScroll;
    if (
      native?.verticalActive &&
      !event.deltaMode &&
      event.deltaY &&
      !event.deltaX &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const { port } = native;
      const top = port.scrollTop;
      port.scrollBy({ top: event.deltaY, behavior: "instant" });
      if (port.scrollTop !== top) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
    const { x, y, direct, distanceScale } = component.normalizedWheelDeltas(event);
    if (component.applyWheelScroll(x, y, event.timeStamp, direct, distanceScale)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  willDestroy() {
    this.registration?.dispose();
    this.contentView.destroy();
    this.content.remove();
  }
}
