/** @babel */
import { CompositeDisposable } from "lumine";

const SIDES = ["old", "new"];

// Native screen rows remain the source of truth for wrapping and selection.
// Only the shorter side of a buffer row needs an extra block after its text.
export default class SideBySideWrapAlignment {
  constructor(view) {
    this.view = view;
    this.editors = SIDES.map((side) => view.editors[side].get());
    this.padding = SIDES.map(() => new Map());
    this.blocksByElement = new WeakMap();
    this.subs = new CompositeDisposable();
    this.bindObservers();
    for (const editor of this.editors) {
      this.subs.add(
        editor.onDidChangeSoftWrapped((wrapped) => {
          for (const other of this.editors)
            if (other !== editor && other.isSoftWrapped() !== wrapped)
              other.setSoftWrapped(wrapped);
          this.schedule(true);
        }),
        editor.displayLayer.onDidReset(() => this.schedule(true)),
        editor.displayLayer.onDidChange(() => this.schedule(true)),
        editor.getElement().onDidAttach(() => {
          this.bindObservers();
          this.schedule();
        }),
        editor.onDidChangeSelectionBufferRange(() => this.scheduleSelectionSync()),
        editor.onDidAddSelection(() => this.scheduleSelectionSync()),
        editor.onDidRemoveSelection(() => this.scheduleSelectionSync()),
      );
    }
    // The editor factory first applies its scoped settings after activation.
    // Set the diff's initial preference after that pass, then leave runtime
    // wrapping under the native command's control instead of a wrapper prop.
    void lumine.packages.getActivatePromise().then(() => {
      if (this.disposed) return;
      for (const editor of this.editors)
        editor.setSoftWrapped(this.view.props.initialSoftWrapped ?? true);
      this.schedule();
    });
    this.schedule();
  }

  bindObservers() {
    if (this.disposed) return;
    const window = this.editors[0].getElement().ownerDocument.defaultView;
    if (this.observerWindow === window) return;
    this.selectionObserver?.disconnect();
    this.resizeObserver?.disconnect();
    this.observerWindow = window;
    const selection = new window.MutationObserver((records) => {
      if (this.selectionObserver !== selection || this.disposed) return;
      for (const { target } of records) {
        const block = this.blocksByElement.get(target);
        if (block) this.syncGutterSelection(block);
      }
    });
    this.selectionObserver = selection;
    const resize = new window.ResizeObserver(() => {
      if (this.disposed || this.resizeObserver !== resize) return;
      // Both columns must have adopted the new width before we compare
      // screen rows. Observer order can change when a pane moves windows.
      for (const editor of this.editors) {
        if (editor.isDestroyed()) return;
        const component = editor.getElement().getComponent();
        if (component.attached) component.didResize();
      }
      this.pending?.dispose();
      this.pending = null;
      this.synchronize();
    });
    this.resizeObserver = resize;
    for (const editor of this.editors) {
      const element = editor.getElement();
      resize.observe(element);
      selection.observe(element, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-block-decoration-selected"],
      });
      resize.observe(element.getComponent().refs.normalWidthCharacterSpan.parentNode);
    }
  }

  schedule(geometryChanged = false) {
    if (geometryChanged) this.geometryPending = true;
    if (this.pending || this.disposed) return;
    // Edits and wrap toggles still coalesce. A resize consumes this work
    // before paint instead of leaving a second reconciliation queued.
    this.pending = lumine.views.updateDocument(() => {
      this.pending = null;
      if (!this.disposed) this.synchronize();
    });
  }

  measurePadding(components) {
    const desired = [new Map(), new Map()];
    const heights = components.map((component) => component.getLineHeight());
    const counts = this.editors.map((editor) => editor.getLineCount());
    const screenCounts = this.editors.map((editor) => editor.getScreenLineCount());
    // Without folds, an equal number of screen and buffer rows means that
    // none of the lines wrapped. Still reconcile to remove any old padding.
    if (
      heights[0] === heights[1] &&
      this.editors.every(
        (editor, index) =>
          counts[index] === screenCounts[index] && editor.displayLayer.hasStableUnfoldedRows(),
      )
    )
      return desired;

    const starts = this.editors.map((editor) => editor.screenRowForBufferRow(0));
    const rowCount = Math.min(...counts);
    for (let row = 0; row < rowCount; row++) {
      let difference = 0;
      for (let i = 0; i < this.editors.length; i++) {
        const end =
          row + 1 === counts[i] ? screenCounts[i] : this.editors[i].screenRowForBufferRow(row + 1);
        difference += (end - starts[i]) * heights[i] * (i === 0 ? 1 : -1);
        starts[i] = end;
      }
      if (difference < 0) desired[0].set(row, -difference);
      else if (difference > 0) desired[1].set(row, difference);
    }
    return desired;
  }

  scheduleSelectionSync() {
    if (this.selectionPending || this.disposed || !this.padding.some((rows) => rows.size)) return;
    this.selectionPending = true;
    lumine.views.updateDocument(() => {
      this.selectionPending = false;
      if (this.disposed || this.view.destroyed) return;
      for (let index = 0; index < this.editors.length; index++) {
        const editor = this.editors[index];
        if (editor.isDestroyed() || !this.padding[index].size) continue;
        editor.getElement().getComponent().updateSync();
        for (const block of this.padding[index].values()) this.syncGutterSelection(block);
      }
    });
  }

  synchronize() {
    if (this.disposed || this.view.destroyed || this.editors.some((editor) => editor.isDestroyed()))
      return;
    const components = this.editors.map((editor) => editor.getElement().getComponent());
    if (components.some((component) => !component.hasInitialMeasurements)) return;
    const geometryChanged = this.geometryPending;
    this.geometryPending = false;
    const desired = this.measurePadding(components);
    const previousSynchronization = this.view.synchronizingScroll;
    this.view.synchronizingScroll = true;
    try {
      let changed = false;
      for (let index = 0; index < SIDES.length; index++)
        changed = this.reconcile(index, desired[index]) || changed;
      if (!changed && !geometryChanged && !this.view.patchViewportRestoration) return;
      // Measure both sets of blocks before sharing an offset. Otherwise a
      // native scroll anchor can observe one side's intermediate content height.
      for (const component of components) component.updateSync();
      for (let index = 0; index < SIDES.length; index++)
        for (const [row, block] of this.padding[index]) this.styleGutterPadding(index, row, block);
      this.view.restoreInitialScrollAnchor?.();
      this.view.restorePatchViewport();
      const leaderIndex = SIDES.indexOf(this.view.activeSide);
      const top = components[leaderIndex].getScrollTop();
      for (const component of components) {
        component.setScrollTop(top);
        component.updateScrollAnimationFrame({ horizontal: false, vertical: true });
      }
      this.view.synchronizeSharedHeaders(this.view.activeSide);
      this.view.schedulePatchViewportRelease();
    } finally {
      this.view.synchronizingScroll = previousSynchronization;
    }
  }

  reconcile(index, desired) {
    const editor = this.editors[index];
    const component = editor.getElement().getComponent();
    const padding = this.padding[index];
    let changed = false;
    for (const [row, block] of padding) {
      const height = desired.get(row);
      if (height === undefined) {
        block.decoration.destroy();
        block.gutterDecoration.destroy();
        block.marker.destroy();
        padding.delete(row);
        changed = true;
        continue;
      }
      // Buffer replacements may move a surviving marker; retain its identity
      // and attach it to the end of the current row's last wrapped screen line.
      const position = block.marker.getHeadBufferPosition();
      const column = editor.getBuffer().lineLengthForRow(row);
      if (position.row !== row || position.column !== column) {
        block.marker.setHeadBufferPosition([row, column]);
        changed = true;
      }
      if (block.height !== height) {
        block.height = height;
        block.element.style.height = `${height}px`;
        component.invalidateBlockDecorationDimensions(block.decoration);
        changed = true;
      }
      this.stylePadding(index, row, block.element);
      this.styleGutterPadding(index, row, block);
      desired.delete(row);
    }
    for (const [row, height] of desired) {
      const element = document.createElement("div");
      this.stylePadding(index, row, element);
      element.style.height = `${height}px`;
      element.setAttribute("aria-hidden", "true");
      const marker = editor.markBufferPosition([row, editor.getBuffer().lineLengthForRow(row)], {
        invalidate: "never",
      });
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        heightDependsOnWidth: false,
        position: "after",
        item: element,
      });
      const gutterItem = document.createElement("div");
      gutterItem.className = "git-panel-SideBySidePatchView-gutterPaddingItem";
      const gutterFill = document.createElement("div");
      gutterItem.appendChild(gutterFill);
      const gutterDecoration = editor.decorateMarker(marker, {
        type: "gutter",
        gutterName: `${SIDES[index]}-wrap-padding`,
        item: gutterItem,
      });
      // This empty block's exact height is owned here and every height change
      // is explicitly invalidated above. Automatic native resize observation
      // would only track its attachment/virtualization, not useful geometry.
      component.blockDecorationResizeObserver.unobserve(element);
      const block = {
        element,
        marker,
        decoration,
        height,
        gutterDecoration,
        gutterItem,
        gutterFill,
      };
      this.blocksByElement.set(element, block);
      this.styleGutterPadding(index, row, block);
      padding.set(row, block);
      changed = true;
    }
    return changed;
  }

  stylePadding(index, row, element) {
    const entry = this.view.projection.rows[row];
    const side = SIDES[index];
    const other = SIDES[1 - index];
    const classes = ["git-panel-SideBySidePatchView-wrapPadding"];
    if (entry?.[`${side}Row`] === null && entry[`${other}Row`] !== null) {
      classes.push("git-panel-SideBySidePatchView-placeholder");
    } else if (entry?.[`${side}Type`] === "added" || entry?.[`${side}Type`] === "deleted") {
      classes.push(`git-panel-FilePatchView-line--${entry[`${side}Type`]}`);
    }
    element.className = classes.join(" ");
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pending?.dispose();
    this.pending = null;
    this.resizeObserver.disconnect();
    this.selectionObserver.disconnect();
    this.subs.dispose();
    for (const padding of this.padding) {
      for (const block of padding.values()) {
        block.decoration.destroy();
        block.gutterDecoration.destroy();
        block.marker.destroy();
      }
      padding.clear();
    }
  }

  styleGutterPadding(index, row, block) {
    const component = this.editors[index].getElement().getComponent();
    this.stylePadding(index, row, block.gutterFill);
    block.gutterFill.classList.add("git-panel-SideBySidePatchView-gutterPadding");
    block.gutterFill.style.top = `${component.getLineHeight()}px`;
    block.gutterFill.style.width = `${component.getGutterContainerWidth()}px`;
    this.syncGutterSelection(block);
  }

  syncGutterSelection(block) {
    block.gutterFill.toggleAttribute(
      "data-block-decoration-selected",
      block.element.hasAttribute("data-block-decoration-selected"),
    );
  }
}
