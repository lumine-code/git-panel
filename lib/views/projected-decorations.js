/** @babel */
import { View, h } from "../etch/view.js";

// Keep native markers individually addressable by the editor without mounting
// a component and subscriptions for every line, gutter and word decoration.
export default class ProjectedDecorations extends View {
  constructor(props, children) {
    super(props, children);
    this.entries = [];
    this.initialize();
  }

  render() {
    return h("span", { hidden: true });
  }

  didMount() {
    this.observeEditor();
  }

  didUpdate(previous) {
    if (previous.editor !== this.props.editor) this.observeEditor();
    else this.updateMarkers();
  }

  observeEditor() {
    this.subscription?.dispose();
    this.clear();
    this.subscription = this.props.editor.observe((editor) => {
      if (this.destroyed || editor.isDestroyed()) return;
      this.clear();
      this.editor = editor;
      this.updateMarkers();
    });
  }

  updateMarkers() {
    const { editor, entries } = this;
    if (!editor || editor.isDestroyed()) return;
    const { ranges, side, showIcons, words } = this.props;
    editor.getBuffer().batchMarkerLayerUpdates(() => {
      while (entries.length > ranges.length) entries.pop().marker.destroy();
      for (let i = 0; i < ranges.length; i++) {
        const { range, className, id } = ranges[i];
        const current = entries[i];
        if (
          current &&
          !current.marker.isDestroyed() &&
          current.id === id &&
          current.className === className &&
          current.showIcons === showIcons
        ) {
          current.marker.setBufferRange(range);
          continue;
        }
        // The editor releases a marker's decorations when it is destroyed.
        current?.marker.destroy();
        const marker = editor.markBufferRange(range, { invalidate: "never" });
        entries[i] = { marker, className, id, showIcons };
        if (words) {
          editor.decorateMarker(marker, { type: "highlight", class: className });
        } else {
          const options = { class: className, omitEmptyLastRow: false };
          editor.decorateMarker(marker, { ...options, type: "line" });
          editor.decorateMarker(marker, {
            ...options,
            type: "line-number",
            gutterName: `${side}-line-numbers`,
          });
          if (showIcons)
            editor.decorateMarker(marker, {
              ...options,
              type: "line-number",
              gutterName: "diff-icons",
            });
        }
      }
    });
  }

  clear() {
    for (const { marker } of this.entries) marker.destroy();
    this.entries = [];
    this.editor = null;
  }

  willDestroy() {
    this.subscription?.dispose();
    this.clear();
  }
}
