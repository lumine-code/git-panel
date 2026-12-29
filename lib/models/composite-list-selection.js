import { patchKey } from "./patch-document.js";
import ListSelection from "./list-selection.js";

// The file sections share one ordered selection. Conflicts have their own
// commands and cannot be part of a range of file patches.
function indexRows(listsByKey, idForItem) {
  const sections = new Map(listsByKey);
  const changes = [];
  const keys = new Map();
  for (const [key, items] of sections) {
    for (const item of items) {
      keys.set(item, key);
      if (key !== "conflicts") changes.push(item);
    }
  }
  return {
    sections,
    changes,
    conflicts: sections.get("conflicts") ?? [],
    keys,
    id: (item) => patchKey(idForItem(item), keys.get(item)),
  };
}

export default class CompositeListSelection {
  constructor({
    listsByKey,
    idForItem = (item) => item.filePath,
    rows = indexRows(listsByKey, idForItem),
    changes = new ListSelection({ items: rows.changes }),
    conflicts = new ListSelection({ items: rows.conflicts }),
    activeKey = listsByKey.find(([, items]) => items.length)?.[0] ?? listsByKey[0][0],
    cursors = {},
    editorPair = false,
    updateBox = {},
  }) {
    this.idForItem = idForItem;
    this.rows = rows;
    this.changes = changes;
    this.conflicts = conflicts;
    this.activeKey = activeKey;
    // Two rows selected by following one editor should move together on
    // tab changes. A manually selected pair of the same rows must stay put.
    this.editorPair = editorPair && activeKey !== "conflicts" && changes.getSelectedCount() === 2;
    // Keep an independent scroll position for each paged section.
    const head = this.getHeadItem();
    this.cursors = head ? { ...cursors, [activeKey]: head } : cursors;
    // Every snapshot shares the pending staging operation's completion signal.
    this.updateBox = updateBox;
  }

  updateLists(listsByKey, { reset = false } = {}) {
    if (!listsByKey.length) return this;
    this.finishUpdate();
    if (reset) return new CompositeListSelection({ listsByKey, idForItem: this.idForItem });
    const rows = indexRows(listsByKey, this.idForItem);
    const changes = this.changes.setItems(rows.changes, rows.id, this.rows.id);
    const conflicts = this.conflicts.setItems(rows.conflicts, rows.id, this.rows.id);
    const cursors = {};
    for (const [key, items] of rows.sections) {
      const cursor = this.cursors[key];
      if (cursor) {
        const id = this.idForItem(cursor);
        cursors[key] = items.find((item) => this.idForItem(item) === id);
      }
    }
    const fallbackKey = rows.sections.get(this.activeKey)?.length
      ? this.activeKey
      : (listsByKey.find(([, items]) => items.length)?.[0] ?? listsByKey[0][0]);
    const current = fallbackKey === "conflicts" ? conflicts : changes;
    const activeKey = rows.keys.get(current.getHeadItem()) ?? fallbackKey;
    return new CompositeListSelection({ ...this, rows, changes, conflicts, activeKey, cursors });
  }

  getNextUpdatePromise() {
    return new Promise((resolve) => {
      this.updateBox.resolve = resolve;
    });
  }

  finishUpdate() {
    this.updateBox.resolve?.();
    this.updateBox.resolve = null;
  }

  getActiveListKey() {
    return this.activeKey;
  }

  getActiveListItems() {
    return this.getListItems(this.activeKey);
  }

  getListItems(key) {
    return this.rows.sections.get(key);
  }

  selectionForKey(key) {
    return key === "conflicts" ? this.conflicts : this.changes;
  }

  getActiveSelection() {
    return this.selectionForKey(this.activeKey);
  }

  getHeadItem() {
    return this.getActiveSelection().getHeadItem();
  }

  getSelectedItems() {
    return this.getActiveSelection().getSelectedItems();
  }

  getSelectedCount() {
    return this.getActiveSelection().getSelectedCount();
  }

  hasManualMultiSelection() {
    return this.getSelectedCount() > 1 && !this.editorPair;
  }

  // Selection indices are in display order, so testing both ends is enough
  // even when a command's availability is checked for thousands of files.
  getSingleListKey() {
    const { items, indices } = this.getActiveSelection();
    if (!indices.length) return null;
    const first = this.listKeyForItem(items[indices[0]]);
    return first === this.listKeyForItem(items[indices.at(-1)]) ? first : null;
  }

  listKeyForItem(item) {
    return this.rows.keys.get(item);
  }

  findItem(predicate) {
    for (const [key, items] of this.rows.sections) {
      const found = items.find((item) => predicate(item, key));
      if (found) return found;
    }
    return null;
  }

  withSelection(selection, key = this.activeKey) {
    const activeKey = this.listKeyForItem(selection.getHeadItem()) ?? key;
    const group = activeKey === "conflicts" ? "conflicts" : "changes";
    if (this[group] === selection && activeKey === this.activeKey) return this;
    return new CompositeListSelection({
      ...this,
      [group]: selection,
      activeKey,
      editorPair: false,
    });
  }

  activateListKey(key) {
    const items = this.rows.sections.get(key);
    if (!items?.length || key === this.activeKey) return this;
    return this.selectItem(this.cursors[key] ?? items[0]);
  }

  activateNextSelection() {
    const keys = [...this.rows.sections.keys()];
    const key = keys
      .slice(keys.indexOf(this.activeKey) + 1)
      .find((key) => this.rows.sections.get(key).length);
    return this.activateListKey(key);
  }

  activatePreviousSelection() {
    const keys = [...this.rows.sections.keys()];
    const key = keys
      .slice(0, keys.indexOf(this.activeKey))
      .findLast((key) => this.rows.sections.get(key).length);
    return this.activateListKey(key);
  }

  activateLastSelection() {
    const last = [...this.rows.sections].findLast(([, items]) => items.length);
    return this.activateListKey(last?.[0]);
  }

  selectItem(item) {
    const key = this.listKeyForItem(item);
    if (!key) return this;
    return this.withSelection(this.selectionForKey(key).selectItem(item), key);
  }

  selectEditorFile(filePath, locate) {
    const matches = (item) => this.idForItem(item) === filePath;
    if (this.editorPair && matches(this.getHeadItem())) return this;
    // Section indexes are local. File selection spans the unstaged and
    // staged sections in display order, while conflicts use their own list.
    const position = locate ?? ((_key, rows) => rows.findIndex(matches));
    let items = this.rows.changes;
    const indices = [];
    let offset = 0;
    for (const [key, section] of this.rows.sections) {
      if (key === "conflicts") continue;
      const index = position(key, section);
      if (index >= 0) indices.push(offset + index);
      offset += section.length;
    }
    if (!indices.length) {
      items = this.rows.conflicts;
      const conflict = position("conflicts", items);
      if (conflict < 0) return this.clearSelection();
      indices.push(conflict);
    }
    if (indices.length === 1) {
      if (this.getHeadItem() === items[indices[0]] && !this.editorPair) return this;
      return this.withSelection(new ListSelection({ items, indices }));
    }

    const [unstaged, staged] = indices.map((index) => items[index]);
    const head = this.getHeadItem() === staged ? indices[1] : indices[0];
    const changes = new ListSelection({ items, indices, head });
    return new CompositeListSelection({
      ...this,
      changes,
      activeKey: this.listKeyForItem(changes.getHeadItem()),
      cursors: { ...this.cursors, unstaged, staged },
      editorPair: true,
    });
  }

  addOrSubtractSelection(item) {
    const current = this.getActiveSelection();
    const key = this.listKeyForItem(item);
    if (this.selectionForKey(key) !== current) return this.selectItem(item);
    return this.withSelection(current.addOrSubtractSelection(item), key);
  }

  selectRangeToItem(item, additive = false) {
    const current = this.getActiveSelection();
    if (this.selectionForKey(this.listKeyForItem(item)) !== current) return this.selectItem(item);
    return this.withSelection(current.selectRangeToItem(item, additive));
  }

  selectAllItems() {
    return this.withSelection(this.getActiveSelection().selectAllItems());
  }

  clearSelection() {
    if (!this.getSelectedCount()) return this;
    return this.withSelection(
      new ListSelection({ items: this.getActiveSelection().items, indices: [] }),
    );
  }

  matchesPatches(entries) {
    if (this.getActiveListKey() === "conflicts" || this.getSelectedCount() !== entries.length)
      return false;
    const keys = new Set(
      entries.map(({ relPath, stagingStatus }) => patchKey(relPath, stagingStatus)),
    );
    return this.changes.indices.every((index) => keys.has(this.rows.id(this.rows.changes[index])));
  }

  selectPatches(entries, locate) {
    // Combined diffs need not be in panel order. Resolve just their paths
    // against each section, then restore display order across the index.
    let indices;
    if (locate) {
      const found = new Set();
      let offset = 0;
      for (const [key, items] of this.rows.sections) {
        if (key === "conflicts") continue;
        for (const { relPath, stagingStatus } of entries) {
          if (stagingStatus !== key) continue;
          const index = locate(key, items, relPath);
          if (index >= 0) found.add(offset + index);
        }
        offset += items.length;
      }
      indices = [...found].sort((a, b) => a - b);
    } else {
      const wanted = new Set(
        entries.map(({ relPath, stagingStatus }) => patchKey(relPath, stagingStatus)),
      );
      indices = [];
      for (const [index, item] of this.rows.changes.entries()) {
        if (wanted.has(this.rows.id(item))) indices.push(index);
      }
    }
    if (!indices.length) return this;
    return this.withSelection(
      new ListSelection({ items: this.rows.changes, indices, anchor: indices[0] }),
    );
  }

  selectFirstItem(extend) {
    return this.withSelection(this.getActiveSelection().selectFirstItem(extend));
  }

  selectLastItem(extend) {
    return this.withSelection(this.getActiveSelection().selectLastItem(extend));
  }

  selectNextItem(extend = false) {
    const current = this.getActiveSelection();
    if (
      !extend &&
      current === this.changes &&
      current.keyboardIndex() === current.items.length - 1
    ) {
      return this.rows.conflicts.length
        ? this.withSelection(this.conflicts.selectFirstItem(), "conflicts")
        : this.withSelection(current.selectLastItem());
    }
    return this.withSelection(current.move(1, extend));
  }

  selectPreviousItem(extend = false) {
    const current = this.getActiveSelection();
    if (!extend && current === this.conflicts && current.keyboardIndex() === 0) {
      return this.rows.changes.length
        ? this.withSelection(this.changes.selectLastItem())
        : this.withSelection(current.selectFirstItem());
    }
    return this.withSelection(current.move(-1, extend));
  }
}
