// Keep the Shift anchor independent of the selected rows. Toggling a row can
// leave the anchor outside the selection, and adjacent clicks need not form a range.
export default class ListSelection {
  constructor({
    items = [],
    indices = items.length ? [0] : [],
    head = indices.at(-1),
    anchor = head,
  } = {}) {
    this.items = items;
    this.indices = indices;
    this.head = head;
    this.anchor = anchor;
  }

  setItems(items, idForItem = (item) => item, previousId = idForItem) {
    if (this.items.length === 0) return new ListSelection({ items });
    // Only selected positions and the (possibly deselected) Shift anchor
    // matter. Changes elsewhere cannot move them if their IDs still match.
    const retained = (index) =>
      index == null ||
      (index < items.length && idForItem(items[index]) === previousId(this.items[index]));
    if (retained(this.head) && retained(this.anchor) && this.indices.every(retained)) {
      return new ListSelection({ ...this, items });
    }

    // Rebuild in display order. New rows inside a range were never selected.
    const selected = new Set(this.indices.map((index) => previousId(this.items[index])));
    const indices = [];
    const headId = this.head == null ? null : previousId(this.items[this.head]);
    const anchorId = this.anchor == null ? null : previousId(this.items[this.anchor]);
    let head, anchor;
    for (const [index, item] of items.entries()) {
      const id = idForItem(item);
      if (selected.has(id)) indices.push(index);
      if (id === headId) head = index;
      if (id === anchorId) anchor = index;
    }

    if (items.length && selected.size && !indices.length) {
      // Staging removed the entire selection. Keep the nearest remaining row.
      return new ListSelection({ items, indices: [Math.min(this.indices[0], items.length - 1)] });
    }
    return new ListSelection({ items, indices, head, anchor });
  }

  getItems() {
    return this.items;
  }

  getSelectedItems() {
    return new Set(this.indices.map((index) => this.items[index]));
  }

  getSelectedCount() {
    return this.indices.length;
  }

  getHeadItem() {
    return this.items[this.head] ?? null;
  }

  getTailIndex() {
    return this.anchor;
  }

  selectItem(item, preserveTail = false) {
    return this.selectIndex(this.items.indexOf(item), preserveTail);
  }

  selectIndex(index, preserveTail = false) {
    if (index < 0 || index >= this.items.length) return this;
    if (preserveTail) return this.selectRangeToIndex(index);
    if (this.head === index && this.anchor === index && this.indices.length === 1) return this;
    return new ListSelection({ items: this.items, indices: [index] });
  }

  addOrSubtractSelection(item) {
    const anchor = this.items.indexOf(item);
    if (anchor < 0) return this;
    const indices = this.indices.slice();
    const position = indices.findIndex((index) => index >= anchor);
    const removing = indices[position] === anchor;
    if (removing) indices.splice(position, 1);
    else indices.splice(position < 0 ? indices.length : position, 0, anchor);
    const head = removing ? (this.head === anchor ? indices.at(-1) : this.head) : anchor;
    return new ListSelection({ items: this.items, indices, head, anchor });
  }

  selectRangeToItem(item, additive = false) {
    return this.selectRangeToIndex(this.items.indexOf(item), additive);
  }

  selectRangeToIndex(head, additive = false) {
    if (head < 0 || head >= this.items.length) return this;
    const anchor = this.anchor ?? head;
    const start = Math.min(head, anchor);
    const end = Math.max(head, anchor);
    const indices = additive ? this.indices.filter((index) => index < start) : [];
    for (let index = start; index <= end; index++) indices.push(index);
    if (additive) {
      for (const index of this.indices) if (index > end) indices.push(index);
    }
    return new ListSelection({ items: this.items, indices, head, anchor });
  }

  selectAllItems() {
    if (!this.items.length) return this;
    return new ListSelection({
      items: this.items,
      indices: Array.from(this.items.keys()),
      head: this.head ?? 0,
      anchor: this.anchor ?? 0,
    });
  }

  selectFirstItem(preserveTail) {
    return this.selectIndex(0, preserveTail);
  }

  selectLastItem(preserveTail) {
    return this.selectIndex(this.items.length - 1, preserveTail);
  }

  // Like the tree, continue from the selected end furthest from the anchor.
  keyboardIndex() {
    if (!this.indices.length) return -1;
    const first = this.indices[0];
    const last = this.indices.at(-1);
    return this.anchor - first >= last - this.anchor ? first : last;
  }

  move(delta, preserveTail) {
    const index = this.keyboardIndex();
    if (index < 0) return delta > 0 ? this.selectFirstItem() : this.selectLastItem();
    return this.selectIndex(index + delta, preserveTail);
  }
}
