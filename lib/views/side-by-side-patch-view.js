import { CompositeDisposable, Disposable, Range, Point, TextBuffer } from "lumine";
import cx from "classnames";
import { View, h } from "../etch/view.js";
import { hasImagePatch } from "../image-patch.js";
import RefHolder from "../models/ref-holder.js";
import { NBSP_CHARACTER, blankLabel } from "../helpers.js";
import SideBySideWrapAlignment from "../models/side-by-side-wrap-alignment.js";
import buildSideBySidePatch from "../models/patch/side-by-side.js";
import LumineTextEditor from "../lumine/lumine-text-editor.js";
import Gutter from "../lumine/gutter.js";
import Marker from "../lumine/marker.js";
import Decoration from "../lumine/decoration.js";
import MarkerLayer from "../lumine/marker-layer.js";
import revealBlock from "./reveal-block.js";
import PatchHeaderLayout, { scrollHeaderPort } from "./patch-header-layout.js";
import { extendGutterSelection, selectedTextRange, toggleRowRanges } from "./patch-selection.js";

const SIDES = ["old", "new"];

// Only the projection and gutter configuration affect the native columns.
// Selection markers and interactive headers are updated independently.
class ProjectedColumn extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  update(props, children) {
    if (
      this.props.projection === props.projection &&
      this.props.compact === props.compact &&
      this.props.showIcons === props.showIcons
    )
      return Promise.resolve();
    return super.update(props, children);
  }

  render() {
    return this.props.view.renderSide(this.props.side);
  }
}

// Both editors use aligned display rows. All public selection methods speak the
// original patch's buffer coordinates, which staging and discard depend on.
export default class SideBySidePatchView extends View {
  constructor(props, children) {
    super(props, children);
    this.projection = buildSideBySidePatch(props.multiFilePatch);
    this.projectionGeneration = 0;
    this.projectedLayers = { old: new Set(), new: new Set() };
    this.renderVersion = props.multiFilePatch.renderVersion;
    this.buffers = {
      old: new TextBuffer({ text: this.projection.oldSource, checkpointHistoryOnly: true }),
      new: new TextBuffer({ text: this.projection.newSource, checkpointHistoryOnly: true }),
    };
    this.editors = { old: new RefHolder(), new: new RefHolder() };
    this.canLinkScroll =
      typeof customElements.get("lumine-text-editor")?.prototype.linkScroll === "function";
    // Native gutters own measured width and reflow state. Keep their callbacks
    // stable across selection and repository-observer renders so a new closure
    // does not destroy and recreate an otherwise unchanged gutter.
    this.sideCallbacks = Object.fromEntries(
      SIDES.map((side) => [
        side,
        {
          lineNumberLabel: ({ bufferRow, softWrapped }) => {
            const number = this.projection.rows[bufferRow]?.[`${side}LineNumber`];
            return number == null ? NBSP_CHARACTER : softWrapped ? "•" : String(number);
          },
          mouseDown: (event) => this.didMouseDownOnLineNumber(side, event),
          mouseMove: (event) => this.didMouseMoveOnLineNumber(side, event),
          projectedLayer: (layer) => this.rememberLayer(side, layer),
          selection: () => this.didChangeSelection(side),
          selectionRange: (event) => this.didChangeSelection(side, event),
        },
      ]),
    );
    this.headersByBlock = new WeakMap();
    this.headerLayout = new PatchHeaderLayout();
    this.sharedHeaderRecords = new Map();
    this.sharedHeaders = [];
    this.nextSharedHeaderId = 0;
    this.subs = new CompositeDisposable();
    this.suppressSelections = true;
    this.activeSide = props.initialActiveSide === "old" ? "old" : "new";
    this.canonicalRanges = (props.initialRanges || []).map((range) => Range.fromObject(range));
    this.initialize();
  }

  didMount() {
    this.observeSharedHeaders();
    this.wrapAlignment = new SideBySideWrapAlignment(this);
    const before = this.editors.old.get().getElement();
    const after = this.editors.new.get().getElement();
    if (this.canLinkScroll) {
      this.scrollLink = before.linkScroll(after, {
        horizontal: true,
        isEnabled: () => this.canSync(),
      });
      this.subs.add(this.scrollLink);
    }
    for (const side of SIDES) {
      const editor = this.editors[side].get();
      const element = editor.getElement();
      const focus = () => {
        this.activeSide = side;
      };
      // Only the fallback animator needs capture. A blocking listener on
      // the native path would make Chromium wait for every wheel pulse.
      let native;
      const wheel = (event) => this.didMouseWheel(side, event, native);
      const bindWheel = () => {
        const passive = !!element.getComponent().nativeScroll;
        if (native === passive) return;
        if (native !== undefined) element.removeEventListener("wheel", wheel, true);
        native = passive;
        element.addEventListener("wheel", wheel, { capture: true, passive });
      };
      element.addEventListener("focusin", focus);
      bindWheel();
      this.subs.add(
        new Disposable(() => element.removeEventListener("focusin", focus)),
        element.onDidLayoutVisibleLines(bindWheel),
        new Disposable(() => element.removeEventListener("wheel", wheel, true)),
        editor.onDidRequestAutoscroll(() => this.releasePatchViewport()),
      );
      if (!this.scrollLink) {
        // Earlier Core revisions provide only one-shot synchronization.
        const follower = side === "old" ? after : before;
        const top = { vertical: true, horizontal: false },
          left = { vertical: false, horizontal: true };
        const sync = (axes) => {
          if (this.canSync()) follower.syncScrollFrom(element, axes);
        };
        this.subs.add(
          element.onDidChangeScrollTop(() => sync(top)),
          element.onDidChangeScrollLeft(() => sync(left)),
        );
      }
      if (side === "old") this.subs.add(lumine.textEditors.add(editor, { role: "viewer" }));
    }
    const releaseAnchors = () => {
      this.releaseInitialScrollAnchor();
      this.releasePatchViewport();
    };
    for (const event of ["mousedown", "keydown"]) {
      this.element.addEventListener(event, releaseAnchors, true);
      this.subs.add(
        new Disposable(() => this.element.removeEventListener(event, releaseAnchors, true)),
      );
    }
    this.props.refEditor.setter(this.editors.new.get());
    this.setCanonicalSelectionRanges(this.canonicalRanges, { autoscroll: false, notify: false });
    this.restoreCanonicalScrollAnchor(this.props.initialScrollAnchor);
    this.suppressSelections = false;
  }

  captureCanonicalScrollAnchor() {
    const side = this.activeSide;
    let anchor = this.editors[side].get().getElement().captureScrollAnchor({ anchorTop: true });
    if (!anchor || anchor.type !== "row") return anchor;
    const entry = this.projection.rows[anchor.bufferPosition.row];
    let patchRow = entry?.[`${side}Row`];
    let anchorSide = side;
    // A placeholder has no source coordinate. The other column supplies the
    // visible wrapped text rather than treating that blank row as patch row 0.
    if (patchRow == null || this.viewportStartsInWrapPadding(side, anchor.bufferPosition.row)) {
      const other = side === "old" ? "new" : "old";
      const otherAnchor = this.editors[other]
        .get()
        .getElement()
        .captureScrollAnchor({ anchorTop: true });
      const otherEntry = this.projection.rows[otherAnchor?.bufferPosition?.row];
      if (otherAnchor?.type === "row" && otherEntry?.[`${other}Row`] != null) {
        anchor = otherAnchor;
        patchRow = otherEntry[`${other}Row`];
        anchorSide = other;
      } else {
        patchRow = entry?.filePatch.getStartRange().start.row;
      }
    }
    if (patchRow == null) return null;
    return {
      ...anchor,
      bufferPosition: new Point(patchRow, anchor.bufferPosition.column),
      side: anchorSide,
    };
  }

  restoreCanonicalScrollAnchor(anchor) {
    this.releaseInitialScrollAnchor();
    if (!anchor) return;
    if (anchor.type !== "row") {
      this.initialScrollAnchor = {
        handle: this.editors.new.get().getElement().holdScrollAnchor(anchor),
      };
      return;
    }
    const position = anchor.bufferPosition;
    let row = this.projection.patchRowToDisplayRow.get(position.row);
    if (row === undefined) {
      // A collapsed or metadata-only file still has a header anchor even
      // though it contributes no selectable text to the patch buffer.
      const filePatch = this.props.multiFilePatch.getFilePatchAt(position.row);
      row = this.projection.fileRanges.get(filePatch)?.[0];
    }
    if (row === undefined) return;
    const entry = this.projection.rows[row];
    const preferred = anchor.side || this.activeSide;
    const side =
      entry[`${preferred}Row`] === position.row
        ? preferred
        : SIDES.find((candidate) => entry[`${candidate}Row`] === position.row) || preferred;
    this.activeSide = side;
    const editor = this.editors[side].get();
    const mappedAnchor = {
      ...anchor,
      bufferPosition: editor.clipBufferPosition([row, position.column]),
    };
    const leftColumn = this.props.initialScrollLeftColumn || 0;
    this.initialScrollAnchor = {
      handle: editor.getElement().holdScrollAnchor(mappedAnchor),
      leftColumn,
    };
    for (const candidate of SIDES)
      this.editors[candidate].get().getElement().getComponent().setScrollLeftColumn(leftColumn);
  }

  viewportStartsInWrapPadding(side, row) {
    const padding = this.wrapAlignment?.padding[SIDES.indexOf(side)];
    if (!padding) return false;
    const top = this.editors[side]
      .get()
      .getElement()
      .getComponent()
      .refs.scrollContainer.getBoundingClientRect().top;
    for (const candidate of [row, row - 1]) {
      const element = padding.get(candidate)?.element;
      if (!element?.isConnected) continue;
      const rect = element.getBoundingClientRect();
      if (rect.height > 0 && rect.top <= top && top < rect.bottom) return true;
    }
    return false;
  }

  restoreInitialScrollAnchor() {
    const pending = this.initialScrollAnchor;
    if (!pending || this.destroyed) return;
    // Geometry can settle after the first native paint. Keep the inherited
    // content anchor authoritative only until native scrolling releases it.
    if (!pending.handle.restore()) {
      if (this.initialScrollAnchor === pending) this.releaseInitialScrollAnchor();
      return;
    }
    if (pending.leftColumn == null) return;
    // Scoped wrapping is applied asynchronously by the native editor factory.
    // Re-apply the remembered horizontal column after that measurement pass.
    for (const side of SIDES)
      this.editors[side].get().getElement().getComponent().setScrollLeftColumn(pending.leftColumn);
  }

  releaseInitialScrollAnchor() {
    const pending = this.initialScrollAnchor;
    if (!pending) return;
    this.initialScrollAnchor = null;
    pending.handle.dispose();
  }

  didMouseWheel(side, event, passive = false) {
    if (event.defaultPrevented || (!event.deltaX && !event.deltaY)) return;
    // Capture keeps both columns on one clock, but runs before a nested
    // control can claim its wheel. Leave its event and our anchors alone.
    const owner = event.currentTarget;
    const control = event.target?.closest?.(
      "lumine-text-editor, lumine-overlay, .lumine-scrollport, [data-scroll-wheel], " +
        "input:not([type=checkbox],[type=radio]), textarea, select, " +
        '[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]',
    );
    if (control && control !== owner && owner?.contains(control)) return;
    // Blocks can own a custom wheel handler without registering a scrollport.
    // Keep our passive header spacers on the normal patch path.
    const blocks = owner?.getComponent?.()?.blockDecorationElements;
    if (blocks?.size) {
      for (let node = event.target; node && node !== owner; node = node.parentElement) {
        if (blocks.has(node) && !this.headersByBlock.has(node)) return;
      }
    }
    this.releaseInitialScrollAnchor();
    this.releasePatchViewport();
    if (passive) {
      this.lastWheelSide = side;
      return;
    }
    if (!event.cancelable) return;
    const components = SIDES.map((entry) => this.editors[entry].get().getElement().getComponent());
    const source = components[SIDES.indexOf(side)];
    // A header can cross the divider before the previous column's next
    // frame. Keep the gesture on the same animator after a native takeover.
    const moving =
      components.find((component) => component.nativeScroll?.verticalActive) ??
      components.find(
        (component) =>
          component.nativeScroll?.wheelTimer != null && component.scrollAnimator.isAnimating(),
      );
    if (scrollHeaderPort(moving ?? source, event)) return;
    // One animation clock for gestures on either column. The longer horizontal
    // range also lets removed lines remain reachable when After is shorter.
    const vertical = !event.deltaX && !event.shiftKey;
    const leader =
      vertical && source.nativeScroll
        ? (moving ?? source)
        : components[0].getMaxScrollLeft() > components[1].getMaxScrollLeft()
          ? components[0]
          : components[1];
    const { x, y, direct, distanceScale } = source.normalizedWheelDeltas(event);
    if (leader.applyWheelScroll(x, y, event.timeStamp, direct, distanceScale)) {
      for (const component of components)
        if (component !== leader) component.scrollAnimator.cancel();
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  canSync() {
    return (
      !this.synchronizingScroll &&
      !this.destroyed &&
      !this.patchViewportRestoration &&
      !this.wrapAlignment?.geometryPending
    );
  }

  update(props, children) {
    if (this.destroyed) return Promise.resolve();
    if (
      !this.pendingPatchUpdate?.reset &&
      props.multiFilePatch === this.props.multiFilePatch &&
      this.renderVersion === props.multiFilePatch.renderVersion
    ) {
      return super.update(props, children);
    }
    const { index, viewport, hasSelection, reset, folding, restoredRanges } =
      this.pendingPatchUpdate || this.prepareForPatchUpdate();
    this.pendingPatchUpdate = null;
    this.renderVersion = props.multiFilePatch.renderVersion;
    const generation = ++this.projectionGeneration;
    this.suppressSelections = true;
    this.projection = buildSideBySidePatch(props.multiFilePatch);
    const previousSynchronization = this.synchronizingScroll;
    this.synchronizingScroll = true;
    try {
      const empty = props.multiFilePatch.getBuffer().isEmpty();
      for (const side of SIDES) {
        const buffer = this.buffers[side];
        // No projected ranges survive a full collapse. During a partial
        // refresh, unchanged lines keep their markers and gutter anchors.
        buffer.batchMarkerLayerUpdates(() => {
          if (empty) {
            for (const layer of this.projectedLayers[side]) if (!layer.isDestroyed()) layer.clear();
          }
          buffer.setTextViaDiff(this.projection[`${side}Source`]);
        });
      }
      this.preservePatchViewport(viewport.map(([top, left]) => [empty ? 0 : top, left]));
    } finally {
      this.synchronizingScroll = previousSynchronization;
    }
    const update = super.update(props, children);
    // The fold transaction restores the exact surviving hunk ranges after
    // both columns have been rebuilt. Don't replace them with a cursor later.
    if (folding) {
      this.suppressSelections = false;
      return update;
    }
    if (restoredRanges) {
      // The parent publishes these ranges once both sides have the new patch.
      this.setCanonicalSelectionRanges(restoredRanges, { autoscroll: false, notify: false });
      this.restorePatchViewport();
      this.wrapAlignment.schedule();
      this.suppressSelections = false;
      return update;
    }
    return update.then(() => {
      if (this.destroyed || generation !== this.projectionGeneration) return;
      const range = Range.fromObject(props.multiFilePatch.getSelectionRangeForIndex(index));
      const hunks = new Set(
        range
          .getRows()
          .map((row) => props.multiFilePatch.getHunkAt(row))
          .filter(Boolean),
      );
      const firstHunk = reset
        ? props.multiFilePatch.getFilePatches().flatMap((file) => file.getHunks())[0]
        : null;
      const ranges = reset
        ? firstHunk
          ? [firstHunk.getRange()]
          : []
        : !hasSelection
          ? []
          : props.selectionMode === "hunk" && hunks.size
            ? Array.from(hunks, (hunk) => hunk.getRange())
            : [range];
      this.setCanonicalSelectionRanges(ranges, { autoscroll: false, notify: false });
      this.restorePatchViewport();
      this.wrapAlignment.schedule();
      this.suppressSelections = false;
      this.props.selectedRangesChanged(reset ? "hunk" : props.selectionMode);
    });
  }

  prepareForPatchUpdate({ reset = false, folding = false, restoredRanges } = {}) {
    this.releaseInitialScrollAnchor();
    if (reset) {
      this.draggingSide = null;
      this.releasePatchViewport();
      for (const side of SIDES)
        this.editors[side].get().getElement().getComponent().scrollAnimator.cancel();
    }
    const index =
      reset || folding || restoredRanges
        ? 0
        : this.props.multiFilePatch.getMaxSelectionIndex(this.props.getSelectedRows());
    const viewport = reset
      ? [
          [0, 0],
          [0, 0],
        ]
      : this.capturePatchViewport();
    this.pendingPatchUpdate = {
      index,
      restoredRanges,
      viewport,
      hasSelection: this.canonicalRanges.length > 0,
      reset,
      folding,
    };
    return this.pendingPatchUpdate;
  }

  capturePatchViewport() {
    return (
      this.patchViewportRestoration?.viewport ||
      SIDES.map((side) => {
        const element = this.editors[side].get().getElement();
        return [element.getScrollTop(), element.getScrollLeft()];
      })
    );
  }

  preservePatchViewport(viewport) {
    this.releasePatchViewport();
    // The pixel origin stays fixed while headers and padding are replaced.
    // Release these anchors once both columns are measured or input takes over.
    const anchors = [];
    try {
      for (const [index, side] of SIDES.entries()) {
        const element = this.editors[side].get().getElement();
        const [top, left] = viewport[index];
        const handle = element.holdScrollAnchor({
          type: "row",
          bufferPosition: [0, 0],
          offset: -top,
        });
        anchors.push({ element, handle, left });
      }
    } catch (error) {
      for (const { handle } of anchors) handle.dispose();
      throw error;
    }
    this.patchViewportRestoration = { viewport, anchors };
  }

  restorePatchViewport() {
    const restoration = this.patchViewportRestoration;
    if (!restoration || this.destroyed) return false;
    if (restoration.anchors.some(({ handle }) => !handle.isActive())) {
      this.releasePatchViewport();
      return false;
    }
    const previousSynchronization = this.synchronizingScroll;
    this.synchronizingScroll = true;
    try {
      for (const { element, handle, left } of restoration.anchors) {
        if (this.patchViewportRestoration !== restoration) return false;
        if (!handle.restore()) {
          if (this.patchViewportRestoration === restoration) this.releasePatchViewport();
          return false;
        }
        const component = element.getComponent();
        component.setScrollLeft(left);
        component.updateScrollAnimationFrame({ horizontal: true, vertical: true });
      }
    } finally {
      this.synchronizingScroll = previousSynchronization;
    }
    return true;
  }

  schedulePatchViewportRelease() {
    const restoration = this.patchViewportRestoration;
    if (!restoration || restoration.releaseScheduled) return;
    restoration.releaseScheduled = true;
    // Native measurement readers can enqueue one final render or wrap pass.
    // Check only after their writes, so no frame sees intermediate padding.
    lumine.views.readDocument(() =>
      lumine.views.updateDocument(() => {
        if (this.destroyed || this.patchViewportRestoration !== restoration) return;
        restoration.releaseScheduled = false;
        if (!this.restorePatchViewport()) return;
        if (this.headerMeasurementPending || this.wrapAlignment.geometryPending) {
          this.wrapAlignment.schedule();
          this.schedulePatchViewportRelease();
        } else {
          this.releasePatchViewport();
        }
      }),
    );
  }

  releasePatchViewport() {
    const restoration = this.patchViewportRestoration;
    this.patchViewportRestoration = null;
    if (!restoration) return;
    for (const { handle } of restoration.anchors) handle.dispose();
  }

  render() {
    if (this.headerProjection !== this.projection || this.headerCompact !== this.props.compact) {
      this.collectSharedHeaders();
      this.headerProjection = this.projection;
      this.headerCompact = this.props.compact;
    }
    const showIcons = this.props.config.get("git-panel.showDiffIconGutter");
    return h(
      "div",
      { className: "git-panel-SideBySidePatchView" },
      h(
        "div",
        { className: "git-panel-SideBySidePatchView-editors", ref: "editorArea" },
        SIDES.map((side) =>
          h(ProjectedColumn, {
            key: side,
            view: this,
            side,
            projection: this.projection,
            compact: this.props.compact,
            showIcons,
          }),
        ),
        this.props.renderSelectionMarkers(this),
        h(
          "div",
          {
            className: "git-panel-SideBySidePatchView-sharedHeaders",
            ref: "sharedHeaders",
            attributes: { "data-scrollbar": "none" },
            onWheel: (event) => this.didMouseWheel(this.lastWheelSide ?? this.activeSide, event),
          },
          h(
            "div",
            { className: "git-panel-FullWidthBlockSurface", ref: "headerSurface" },
            this.sharedHeaders.map((record, index) => this.renderSharedHeader(record, index)),
          ),
        ),
      ),
    );
  }

  renderSide(side) {
    const ref = this.editors[side];
    const callbacks = this.sideCallbacks[side];
    return h(
      "div",
      {
        className: "git-panel-SideBySidePatchView-column",
        key: side,
        attributes: { "data-diff-side": side },
      },
      h(
        LumineTextEditor,
        {
          buffer: this.buffers[side],
          refModel: ref,
          readOnly: true,
          unwrappedLineLengthLimit: Infinity,
          lineNumberGutterVisible: false,
          autoHeight: false,
          autoWidth: false,
          nativeScrolling: this.canLinkScroll,
          didAddSelection: callbacks.selection,
          didChangeSelectionRange: callbacks.selectionRange,
          didDestroySelection: callbacks.selection,
        },
        h(Gutter, { editor: ref, name: `${side}-wrap-padding`, priority: 0 }),
        h(Gutter, {
          editor: ref,
          name: `${side}-line-numbers`,
          className: side,
          priority: 1,
          type: "line-number",
          labelFn: callbacks.lineNumberLabel,
          onMouseDown: callbacks.mouseDown,
          onMouseMove: callbacks.mouseMove,
        }),
        this.props.config.get("git-panel.showDiffIconGutter") &&
          h(Gutter, {
            editor: ref,
            name: "diff-icons",
            className: "icons",
            priority: 2,
            type: "line-number",
            labelFn: blankLabel,
            onMouseDown: callbacks.mouseDown,
            onMouseMove: callbacks.mouseMove,
          }),
        this.sharedHeaders.map((record) =>
          h(
            Marker,
            {
              editor: ref,
              key: record.key,
              bufferRange: [
                [record.row, 0],
                [record.row, 0],
              ],
              invalidate: "never",
            },
            h(
              Decoration,
              {
                ref: (decoration) => {
                  record.decorations[side] = decoration;
                  if (decoration) this.headersByBlock.set(decoration.domNode, record); // Spacer dimensions are mirrored from the shared header and
                  // explicitly invalidated; virtualization changes no height.
                  if (decoration)
                    this.editors[side]
                      .get()
                      .getElement()
                      .getComponent()
                      .blockDecorationResizeObserver.unobserve(decoration.domNode);
                },
                editor: ref,
                type: "block",
                heightDependsOnWidth: false,
                position: "before",
                order: record.kind === "file" ? 0 : 0.2,
                className: "git-panel-SideBySidePatchView-headerSpacer",
              },
              h("div", {
                ref: (node) => (record.spacers[side] = node),
                style: { height: `${record.height || 0}px` },
                attributes: { "aria-hidden": "true" },
              }),
            ),
          ),
        ),
        this.renderLineDecorations(side),
        this.renderWordDecorations(side),
      ),
    );
  }

  collectSharedHeaders() {
    const records = new Map();
    const headers = [];
    const collect = (model, range, kind) => {
      const record = this.sharedHeaderRecords.get(model) || {
        model,
        kind,
        // Native markers and spacers belong to this projection's model.
        key: `header-${this.nextSharedHeaderId++}`,
        // Only the overlay follows the path to keep decoded images mounted
        // while their replacements load.
        previewKey: kind === "file" && hasImagePatch(model) ? `image-${model.getKey()}` : null,
        spacers: {},
        decorations: {},
        height: 0,
        bindElement: (node) => {
          if (record.element === node) return;
          if (record.element) this.headerResizeObserver?.unobserve(record.element);
          record.element = node;
          if (node) {
            node.style.visibility = "hidden";
            this.headerResizeObserver?.observe(node);
          }
        },
      };
      record.row = range[0];
      records.set(model, record);
      headers.push(record);
    };
    if (!this.props.compact) {
      Array.from(this.projection.fileRanges).forEach(([model, range]) =>
        collect(model, range, "file"),
      );
      Array.from(this.projection.hunkRanges).forEach(([model, range]) =>
        collect(model, range, "hunk"),
      );
    }
    for (const [model, record] of this.sharedHeaderRecords) {
      if (!records.has(model) && record.element)
        this.headerResizeObserver?.unobserve(record.element);
    }
    headers.sort((a, b) => a.row - b.row || (a.kind === "file" ? -1 : 1));
    this.sharedHeaderRecords = records;
    this.sharedHeaders = headers;
  }

  renderSharedHeader(record, index) {
    const { model, kind } = record;
    // The overlay's siblings may be many source lines apart. Only controls
    // sharing a native block anchor get unified's adjacent-block spacing.
    const previous = this.sharedHeaders[index - 1];
    const adjacent =
      previous?.row === record.row ||
      (kind === "file" && previous?.kind === "file" && !this.projection.rows[previous.row].hunk);
    return h(
      "div",
      {
        key: record.previewKey ?? record.key,
        ref: record.bindElement,
        className: cx(
          "git-panel-FilePatchView-controlBlock",
          "git-panel-SideBySidePatchView-sharedHeader",
          `git-panel-SideBySidePatchView-sharedHeader--${kind}`,
          { "git-panel-FilePatchView-controlBlock--adjacent": adjacent },
        ),
        onMouseDown: (event) => {
          if (
            kind === "hunk" &&
            event.button === 0 &&
            !(event.ctrlKey && process.platform === "darwin")
          ) {
            event.preventDefault();
            this.focus();
          }
        },
      },
      kind === "hunk" ? this.props.renderHunkHeader(model) : this.props.renderFileBlock(model),
    );
  }

  observeSharedHeaders() {
    // Both sides reserve the same blocks. Follow one column after its tiles
    // move, even when it is the follower in a synchronized scroll.
    const before = this.editors.old.get().getElement();
    this.subs.add(
      before.bindVerticalScrollLayer(this.refs.headerSurface),
      this.headerLayout.observe(before, () => this.synchronizeSharedHeaders()),
    );
    for (const side of SIDES) {
      this.subs.add(
        this.editors[side]
          .get()
          .getElement()
          .onDidAttach(() => {
            this.bindSharedHeaderObservers();
            this.measureSharedHeaders();
          }),
      );
    }
    this.bindSharedHeaderObservers();
    this.measureSharedHeaders();
  }

  bindSharedHeaderObservers() {
    if (this.destroyed) return;
    const window = this.element.ownerDocument.defaultView;
    if (this.headerObserverWindow === window) return;
    this.headerResizeObserver?.disconnect();
    this.headerObserverWindow = window;
    const resize = new window.ResizeObserver(() => {
      if (this.headerResizeObserver !== resize || this.destroyed) return;
      if (this.headerMeasurementPending) return;
      this.headerMeasurementPending = true;
      lumine.views.updateDocument(() => {
        this.headerMeasurementPending = false;
        this.measureSharedHeaders();
      });
    });
    this.headerResizeObserver = resize;
    this.headerResizeObserver.observe(this.refs.editorArea);
    for (const record of this.sharedHeaders)
      if (record.element) this.headerResizeObserver.observe(record.element);
  }

  didUpdate() {
    if (this.measuredHeaders !== this.sharedHeaders) this.measureSharedHeaders();
  }

  measureSharedHeaders() {
    // The ResizeObserver also fires when switching away from this tab.
    // Zeroing the spacers would move both editors before their next paint.
    if (this.destroyed || !this.refs.editorArea?.getClientRects().length) return;
    this.measuredHeaders = this.sharedHeaders;
    const heights = this.sharedHeaders.map((record) =>
      record.element?.isConnected ? record.element.getBoundingClientRect().height : null,
    );
    for (const [index, record] of this.sharedHeaders.entries()) {
      // Marker creation can observe a spacer after its ref callback ran. Its
      // height is owned here, including replacement decoration generations.
      for (const side of SIDES) {
        const decoration = record.decorations[side];
        if (decoration?.decorationHolder.getOr(null))
          this.editors[side]
            .get()
            .getElement()
            .getComponent()
            .blockDecorationResizeObserver.unobserve(decoration.domNode);
      }
      const height = heights[index];
      if (height === null || record.height === height) continue;
      record.height = height;
      for (const side of SIDES) {
        if (record.spacers[side]) record.spacers[side].style.height = `${height}px`;
        // Native block ResizeObservers skip detached (virtualized) blocks.
        // Invalidate both sides explicitly so later files reserve the same
        // space before they enter the rendered tiles.
        const decoration = record.decorations[side]?.decorationHolder.getOr(null);
        if (decoration)
          this.editors[side]
            .get()
            .getElement()
            .getComponent()
            .invalidateBlockDecorationDimensions(decoration);
      }
    }
    this.restoreInitialScrollAnchor();
    if (this.patchViewportRestoration) this.wrapAlignment?.schedule();
    this.synchronizeSharedHeaders();
  }

  synchronizeSharedHeaders() {
    if (this.destroyed || !this.refs.sharedHeaders || !this.refs.editorArea.isConnected) return;
    const beforeElement = this.editors.old.getOr(null)?.getElement();
    const afterElement = this.editors.new.getOr(null)?.getElement();
    if (!beforeElement || !afterElement) return;
    const areaRect = this.refs.editorArea.getClientRects()[0];
    if (!areaRect) return;
    const viewportHeight = beforeElement.getHeight() - beforeElement.getHorizontalScrollbarHeight();
    const layer = this.refs.sharedHeaders;
    // Controls cover both native gutters as well as both text columns, while
    // remaining independent of either editor's horizontal scrolling.
    layer.style.left = `${beforeElement.getBoundingClientRect().left - areaRect.left}px`;
    layer.style.right = `${afterElement.getVerticalScrollbarWidth()}px`;
    layer.style.height = `${viewportHeight}px`;
    const surface = this.refs.headerSurface.getBoundingClientRect();
    this.headerLayout.measure(
      beforeElement.getComponent(),
      surface.top,
      surface.height,
      (block) => {
        const record = this.headersByBlock.get(block);
        if (record)
          return { element: record.element, spacer: record.spacers.old, height: record.height };
      },
    );
  }

  rememberLayer(side, layer) {
    if (!layer) return;
    const owned = this.projectedLayers[side];
    if (owned.has(layer)) return;
    owned.add(layer);
    layer.onDidDestroy(() => owned.delete(layer));
  }

  renderLineDecorations(side) {
    const runs = [];
    let previous = null;
    for (let row = 0; row < this.projection.rows.length; row++) {
      const entry = this.projection.rows[row];
      const patchRow = entry[`${side}Row`];
      const otherPatchRow = entry[side === "old" ? "newRow" : "oldRow"];
      const type = entry[`${side}Type`];
      const classes = [
        type && type !== "unchanged" ? `git-panel-FilePatchView-line--${type}` : "",
        patchRow === null && otherPatchRow !== null
          ? "git-panel-SideBySidePatchView-placeholder"
          : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (!classes) {
        previous = null;
        continue;
      }
      if (previous?.classes === classes) previous.end = row;
      else {
        previous = { start: row, end: row, classes };
        runs.push(previous);
      }
    }
    return this.renderRuns(side, runs);
  }

  renderSelectionMarkers(rows) {
    return SIDES.map((side) => this.renderSelectionDecorations(side, rows));
  }

  renderSelectionDecorations(side, rows) {
    const runs = [];
    for (const patchRow of rows) {
      const row = this.projection.patchRowToDisplayRow.get(patchRow);
      if (row === undefined || this.projection.rows[row][`${side}Row`] !== patchRow) continue;
      const previous = runs.at(-1);
      if (previous && previous.end + 1 === row) previous.end = row;
      else runs.push({ start: row, end: row, classes: "git-panel-FilePatchView-line--selected" });
    }
    return this.renderRuns(side, runs);
  }

  renderRuns(side, runs) {
    // One layer per style also supplies its line numbers and optional icons.
    const byClass = new Map();
    for (const { start, end, classes } of runs) {
      let ranges = byClass.get(classes);
      if (!ranges) {
        ranges = [];
        byClass.set(classes, ranges);
      }
      ranges.push([
        [start, 0],
        [end, Infinity],
      ]);
    }
    const editor = this.editors[side];
    const showIcons = this.props.config.get("git-panel.showDiffIconGutter");
    return Array.from(byClass, ([className, ranges]) =>
      h(
        MarkerLayer,
        {
          key: side + "-" + className,
          lineRuns: true,
          editor,
          handleLayer: this.sideCallbacks[side].projectedLayer,
          bufferRanges: ranges,
        },
        h(Decoration, { editor, type: "line", className, omitEmptyLastRow: false }),
        h(Decoration, {
          editor,
          type: "line-number",
          className,
          gutterName: side + "-line-numbers",
          omitEmptyLastRow: false,
        }),
        showIcons &&
          h(Decoration, {
            editor,
            type: "line-number",
            className,
            gutterName: "diff-icons",
            omitEmptyLastRow: false,
          }),
      ),
    );
  }

  renderWordDecorations(side) {
    const layer =
      side === "old"
        ? this.props.multiFilePatch.getWordDeletionLayer()
        : this.props.multiFilePatch.getWordAdditionLayer();
    const className = `git-panel-FilePatchView-word--${side === "old" ? "deleted" : "added"}`;
    const ranges = [];
    for (const marker of layer.getMarkers()) {
      const range = marker.getRange();
      const row = this.projection.patchRowToDisplayRow.get(range.start.row);
      if (row === undefined || this.projection.rows[row][`${side}Row`] !== range.start.row)
        continue;
      ranges.push([
        [row, range.start.column],
        [row, range.end.column],
      ]);
    }
    if (!ranges.length) return null;
    const editor = this.editors[side];
    return h(
      MarkerLayer,
      {
        key: side + "-words",
        editor,
        handleLayer: this.sideCallbacks[side].projectedLayer,
        bufferRanges: ranges,
      },
      h(Decoration, { editor, type: "highlight", groupHighlights: true, className }),
    );
  }

  didChangeSelection(side, event) {
    if (this.suppressSelections || this.destroyed) return;
    if (event?.oldBufferRange?.isEqual(event.newBufferRange)) return;
    this.releaseInitialScrollAnchor();
    const editor = this.editors[side].getOr(null);
    if (!editor) return;
    this.activeSide = side;
    const ranges = [];
    for (const nativeRange of editor.getSelectedBufferRanges()) {
      const range = selectedTextRange(editor.getBuffer(), nativeRange);
      let run = null;
      for (const row of range.getRows()) {
        const patchRow = this.projection.rows[row]?.[`${side}Row`];
        if (patchRow === null || patchRow === undefined) continue;
        const start = row === range.start.row ? range.start.column : 0;
        const end = row === range.end.row ? range.end.column : Infinity;
        // A replacement may skip rows from the other side of the patch.
        // Preserve those gaps without allocating one selection per line.
        if (run && patchRow === run.end.row + 1) run.end = new Point(patchRow, end);
        else {
          run = new Range([patchRow, start], [patchRow, end]);
          ranges.push(run);
        }
      }
    }
    this.canonicalRanges = ranges;
    this.suppressSelections = true;
    try {
      const other = side === "old" ? "new" : "old";
      this.editors[other]
        .get()
        .setCursorBufferPosition(editor.getCursorBufferPosition(), { autoscroll: false });
    } finally {
      this.suppressSelections = false;
    }
    this.props.selectedRangesChanged("line");
  }

  getCanonicalSelectionRanges() {
    return this.canonicalRanges;
  }

  getCanonicalCursorPositions() {
    const side = this.activeSide;
    const positions = this.editors[side]
      .get()
      .getCursorBufferPositions()
      .flatMap((position) => {
        const row = this.projection.rows[position.row]?.[`${side}Row`];
        return row === null || row === undefined ? [] : [new Point(row, position.column)];
      });
    // A selected deletion may have no cursor in the active After column
    // (and vice versa). Keep one position for every logical range.
    const byRow = new Map(positions.map((position) => [position.row, position]));
    return this.canonicalRanges.map(
      (range) => byRow.get(range.end.row) ?? byRow.get(range.start.row) ?? range.end,
    );
  }

  setCanonicalSelectionRanges(
    rangeLikes,
    { autoscroll = true, notify = true, mode = "nearest" } = {},
  ) {
    const previousSuppression = this.suppressSelections;
    this.suppressSelections = true;
    this.canonicalRanges = rangeLikes.map((range) =>
      this.props.multiFilePatch.getBuffer().clipRange(Range.fromObject(range)),
    );
    const mappedCounts = {};
    try {
      for (const side of SIDES) {
        const mapped = [];
        for (const range of this.canonicalRanges) {
          let run = null;
          for (const patchRow of range.getRows()) {
            const row = this.projection.patchRowToDisplayRow.get(patchRow);
            if (row === undefined || this.projection.rows[row][`${side}Row`] !== patchRow) continue;
            const start = patchRow === range.start.row ? range.start.column : 0;
            const end = patchRow === range.end.row ? range.end.column : Infinity;
            if (run && row === run.end.row + 1) run.end = new Point(row, end);
            else {
              run = new Range([row, start], [row, end]);
              mapped.push(run);
            }
          }
        }
        mappedCounts[side] = mapped.length;
        this.editors[side].get().setSelectedBufferRanges(
          mapped.length
            ? mapped
            : [
                [
                  [0, 0],
                  [0, 0],
                ],
              ],
          { autoscroll: false },
        );
      }
    } finally {
      this.suppressSelections = previousSuppression;
    }
    if (!mappedCounts[this.activeSide] && mappedCounts[this.activeSide === "old" ? "new" : "old"])
      this.activeSide = this.activeSide === "old" ? "new" : "old";
    if (autoscroll && this.canonicalRanges.length)
      this.revealPatchPosition(this.canonicalRanges.at(-1).start, { mode });
    if (notify) this.props.selectedRangesChanged();
  }

  handleSelectionEvent(event, rangeLike, { add = false, autoscroll = true } = {}) {
    const range = Range.fromObject(rangeLike);
    const ranges = this.canonicalRanges.slice();
    const multiple = process.platform === "darwin" ? event.metaKey : event.ctrlKey;
    if (multiple) {
      this.setCanonicalSelectionRanges(toggleRowRanges(ranges, range), { autoscroll: false });
    } else if ((add || event.shiftKey) && ranges.length) {
      const last = ranges.pop();
      ranges.push(last.union(range));
      this.setCanonicalSelectionRanges(ranges, { autoscroll });
    } else this.setCanonicalSelectionRanges([range], { autoscroll });
  }

  didMouseDownOnLineNumber(side, event) {
    const row = this.projection.rows[event.bufferRow]?.[`${side}Row`];
    if (
      row === null ||
      row === undefined ||
      event.domEvent.button !== 0 ||
      (event.domEvent.ctrlKey && process.platform === "darwin")
    )
      return;
    const extend = event.domEvent.shiftKey && this.activeSide === side;
    this.gutterAnchor =
      extend && this.canonicalRanges.length
        ? this.editors[side].get().getLastSelection().getTailBufferPosition().row
        : event.bufferRow;
    this.activeSide = side;
    this.draggingSide = side;
    this.props.trackGutterDrag?.();
    this.lastDragRow = event.bufferRow;
    this.handleDisplaySelectionEvent(side, event.domEvent, event.bufferRow, extend);
    this.editors[side].get().getElement().focus();
    event.domEvent.preventDefault();
  }

  didMouseMoveOnLineNumber(side, event) {
    if (
      event.domEvent.buttons !== 1 ||
      this.draggingSide !== side ||
      this.lastDragRow === event.bufferRow
    )
      return;
    const row = this.projection.rows[event.bufferRow]?.[`${side}Row`];
    if (row === null || row === undefined) return;
    this.lastDragRow = event.bufferRow;
    this.handleDisplaySelectionEvent(side, event.domEvent, event.bufferRow, true);
  }

  handleDisplaySelectionEvent(side, event, row, extend = false) {
    const editor = this.editors[side].get();
    const multiple = process.platform === "darwin" ? event.metaKey : event.ctrlKey;
    if (!multiple && extend && this.canonicalRanges.length) {
      extendGutterSelection(editor, this.gutterAnchor, row, false);
    } else {
      const patchRow = this.projection.rows[row][`${side}Row`];
      const range = new Range([patchRow, 0], [patchRow, Infinity]);
      const ranges = multiple ? toggleRowRanges(this.canonicalRanges, range) : [range];
      this.setCanonicalSelectionRanges(ranges, { autoscroll: false });
    }
  }

  revealPatchPosition(position, { mode = "zone" } = {}) {
    const row = this.projection.patchRowToDisplayRow.get(position.row);
    if (row === undefined) return;
    this.editors[this.activeSide].get().scrollToBufferPosition([row, position.column], { mode });
  }

  goToPatchPosition(position) {
    this.setCanonicalSelectionRanges([new Range(position, position)], { autoscroll: false });
    this.revealPatchPosition(position);
  }

  async revealFilePatch(filePatch, isCurrent) {
    const range = this.projection.fileRanges.get(filePatch);
    if (!range) return false;
    this.releaseInitialScrollAnchor();
    this.releasePatchViewport();
    const side = this.activeSide;
    return revealBlock(
      this.editors[side].get(),
      [range[0], 0],
      () => this.sharedHeaderRecords.get(filePatch)?.spacers[side],
      isCurrent,
    );
  }

  focus() {
    if (!this.destroyed) this.editors[this.activeSide].get().getElement().focus();
  }

  willDestroy() {
    this.headerLayout.clear();
    this.releaseInitialScrollAnchor();
    this.releasePatchViewport();
    this.wrapAlignment?.dispose();
    this.headerResizeObserver?.disconnect();
    this.subs.dispose();
    for (const side of SIDES) if (!this.buffers[side].isDestroyed()) this.buffers[side].destroy();
  }
}
