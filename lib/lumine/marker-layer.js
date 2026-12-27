/** @babel */
import { Disposable } from "lumine";
import View, { h } from "../etch/view.js";
import { holder, bindChildren } from "../etch/ownership.js";
import RefHolder from "../models/ref-holder.js";
import { extractProps } from "../helpers.js";

export default class MarkerLayer extends View {
  static defaultProps = { handleLayer() {}, handleID() {} };
  constructor(props, children) {
    super(props, children);
    this.editorHolder = holder(this.props.editor);
    this.layerHolder = new RefHolder();
    this.editorSub = new Disposable();
    this.ownedLayer = null;
    this.initialize();
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      bindChildren(this.props.children, {
        editor: this.editorHolder,
        layer: this.layerHolder,
        decorable: this.layerHolder,
        decorateMethod: "decorateMarkerLayer",
      }),
    );
  }

  update(props, children) {
    if (props.editor !== this.props.editor) this.editorHolder = holder(props.editor);
    return super.update(props, children);
  }

  didMount() {
    this.observeEditor();
  }
  didUpdate(previous) {
    if (
      ["editor", "external", "maintainHistory", "persistent"].some(
        (key) => previous[key] !== this.props[key],
      )
    )
      this.observeEditor();
    else if (previous.bufferRanges !== this.props.bufferRanges)
      this.editorHolder.map((editor) => this.replaceRanges(editor));
  }

  // Decorations shared by every range only need one layer. Avoid a separate
  // component and change subscription for every run in a large selection.
  replaceRanges(editor) {
    const layer = this.ownedLayer;
    if (!layer || layer.isDestroyed() || editor.isDestroyed()) return;
    // A layer decoration only needs display wrappers for visible ranges.
    // Place the complete set on its buffer layer, then let each viewport
    // resolve its own markers on demand.
    const buffer = editor.getBuffer();
    const markers = buffer.getMarkerLayer(layer.id);
    buffer.batchMarkerLayerUpdates(() => {
      const ranges = this.props.bufferRanges ?? [];
      if (this.props.lineRuns && ranges.length && markers.getMarkerCount()) {
        // Each style has at most one run starting on a row. A refresh may
        // move surviving runs, so match their post-edit positions, not IDs
        // assigned by the incoming Git patch.
        const byRow = new Map();
        for (const marker of markers.getMarkers()) {
          const row = marker.getStartPosition().row;
          if (byRow.has(row)) marker.destroy();
          else byRow.set(row, marker);
        }
        for (const range of ranges) {
          const clipped = buffer.clipRange(range);
          const marker = byRow.get(clipped.start.row);
          if (marker) {
            byRow.delete(clipped.start.row);
            if (!marker.getRange().isEqual(clipped)) marker.setRange(clipped);
          } else markers.markRange(clipped, { invalidate: "never" });
        }
        for (const marker of byRow.values()) marker.destroy();
        return;
      }

      markers.clear();
      for (const range of ranges) markers.markRange(range, { invalidate: "never" });
    });
  }

  observeEditor() {
    this.editorSub.dispose();
    this.clearLayer();
    this.editorHolder = holder(this.props.editor);
    this.editorSub = this.editorHolder.observe((editor) => {
      if (this.destroyed || editor.isDestroyed()) return;
      this.clearLayer();
      let layer;
      if (this.props.external) {
        layer = editor.getMarkerLayer(this.props.external.id);
        if (
          !layer ||
          (layer !== this.props.external && layer.bufferMarkerLayer !== this.props.external)
        )
          return;
      } else {
        layer = editor.addMarkerLayer(
          extractProps(this.props, { maintainHistory: true, persistent: true }),
        );
        this.ownedLayer = layer;
        if (this.props.bufferRanges) this.replaceRanges(editor);
      }
      this.layerHolder.setter(layer);
      this.props.handleLayer(layer);
      this.props.handleID(layer.id);
    });
  }

  clearLayer() {
    if (this.ownedLayer && !this.ownedLayer.isDestroyed()) this.ownedLayer.destroy();
    this.ownedLayer = null;
    this.layerHolder.setter(null);
  }

  willDestroy() {
    this.editorSub.dispose();
    this.clearLayer();
    this.props.handleLayer(undefined);
    this.props.handleID(undefined);
  }
}
