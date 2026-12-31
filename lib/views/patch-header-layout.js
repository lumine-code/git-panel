// The editor replaces its rendered block set when it projects decorations.
// While scrolling the same tiles, the spacers move together. Reuse their
// measured positions and follow the painted offset, including pixel rounding.
export default class PatchHeaderLayout {
  constructor() {
    this.positions = new Map();
  }

  observe(element, measure) {
    return element.onDidLayoutVisibleLines(() => {
      const component = element.getComponent();
      if (this.blocks === component.renderedBlockDecorationElements) {
        this.position(component);
        return;
      }
      // Collapse multiple native layout passes into one read before paint.
      if (this.pending) return;
      const pending = (this.pending = {});
      queueMicrotask(() => {
        if (this.pending !== pending) return;
        this.pending = null;
        measure();
      });
    });
  }

  measure(component, top, height, getHeader) {
    this.pending = null;
    this.blocks = component.renderedBlockDecorationElements;
    this.height = height;
    const positions = new Map();
    for (const block of this.blocks) {
      const header = getHeader(block);
      if (!header?.element || !header.spacer?.isConnected) continue;
      // Offscreen measurements can temporarily connect a spacer outside the tiles.
      if (!component.refs.lineTiles.contains(header.spacer)) continue;
      positions.set(header.element, {
        top: header.spacer.getBoundingClientRect().top - top,
        height: header.height,
      });
    }
    for (const element of this.positions.keys())
      if (!positions.has(element)) element.style.visibility = "hidden";
    this.positions = positions;
    this.measuredTop = component.renderedScrollTop;
    this.offset = null;
    this.position(component);
  }

  position(component) {
    // Both layouts bind their header surface to Chromium's vertical timeline.
    const native = Boolean(component.nativeScroll);
    const offset = native ? 0 : this.measuredTop - component.renderedScrollTop;
    if (offset === this.offset) return;
    this.offset = offset;
    for (const [element, position] of this.positions) {
      const top = position.top + offset;
      // Native motion can bring the reserve into view before the scroll
      // event. The outer clip, not the last notified viewport, hides it.
      const visible = native || (top < this.height && top + position.height > 0);
      const visibility = visible ? "visible" : "hidden";
      if (element.style.visibility !== visibility) element.style.visibility = visibility;
      if (visible && position.displayedTop !== top) {
        element.style.transform = `translateY(${top}px)`;
        position.displayedTop = top;
      }
    }
  }

  clear() {
    this.pending = null;
    this.blocks = null;
    this.positions.clear();
  }
}

// A header can cross a stationary pointer between two native wheel events.
// Chromium may already have sent scrollend for the first one. Keep using
// physical pixels (the port accounts for gain) until the editor takes over.
export function scrollHeaderPort(component, event) {
  const native = component.nativeScroll;
  if (
    !native ||
    native.wheelTimer != null ||
    event.deltaMode ||
    !event.deltaY ||
    event.deltaX ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return false;
  // An instant DOM write can replace a pending compositor step. Let Core
  // transfer the remaining distance to its animator on the same column.
  // A preceding header pulse may already have passed the last native target.
  if (
    native.atWheelTarget &&
    native.hasNativeInput() &&
    (native.targetTop - component.getScrollTop()) * event.deltaY > 0 &&
    !native.atWheelTarget()
  )
    return false;
  const { port } = native;
  const top = port.scrollTop;
  port.scrollBy({ top: event.deltaY, behavior: "instant" });
  if (port.scrollTop === top) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  return true;
}
