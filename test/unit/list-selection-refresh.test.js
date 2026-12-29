"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { default: ListSelection } = require("../../lib/models/list-selection.js");
const { default: CompositeListSelection } = require("../../lib/models/composite-list-selection.js");

describe("changed-file selection across list refreshes", () => {
  const idForItem = (item) => item.filePath;
  const rows = (...names) => names.map((name) => ({ filePath: `${name}.txt` }));
  const selectedPaths = (selection) => Array.from(selection.getSelectedItems(), idForItem).sort();

  it("uses known positions for keyboard navigation across long lists and conflict boundaries", (t) => {
    const files = Array.from({ length: 30000 }, (_, i) => ({ filePath: "file-" + i }));
    const conflicts = rows("conflict");
    const selection = new CompositeListSelection({
      listsByKey: [
        ["unstaged", files],
        ["staged", []],
        ["conflicts", conflicts],
      ],
    });
    const scan = t.mock.fn(Array.prototype.indexOf);
    selection.rows.changes.indexOf = scan;
    const last = selection.selectLastItem();
    assert.equal(last.getHeadItem(), files.at(-1));
    const extended = last.selectPreviousItem(true);
    assert.equal(extended.getHeadItem(), files.at(-2));
    assert.equal(extended.getSelectedCount(), 2);
    const conflict = last.selectNextItem();
    assert.equal(conflict.getHeadItem(), conflicts[0]);
    assert.equal(conflict.selectPreviousItem().getHeadItem(), files.at(-1));
    assert.equal(last.selectFirstItem().getHeadItem(), files[0]);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("retains a reversed range and its Shift anchor when refreshed rows replace the originals", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .selectItem(original[4])
      .selectRangeToItem(original[1]);
    const refreshed = rows("a", "b", "c", "d", "e");
    const updated = selection.setItems(refreshed, idForItem);

    assert.deepEqual(selectedPaths(updated), ["b.txt", "c.txt", "d.txt", "e.txt"]);
    assert.equal(updated.getSelectedCount(), 4);
    assert.equal(updated.getHeadItem(), refreshed[1]);
    assert.equal(updated.getItems()[updated.getTailIndex()], refreshed[4]);
    assert.equal(
      Array.from(updated.getSelectedItems()).every((item) => refreshed.includes(item)),
      true,
    );
    assert.deepEqual(selectedPaths(updated.selectRangeToItem(refreshed[0])), [
      "a.txt",
      "b.txt",
      "c.txt",
      "d.txt",
      "e.txt",
    ]);
  });

  it("retains disconnected selections and an explicitly deselected row", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .addOrSubtractSelection(original[2])
      .addOrSubtractSelection(original[4])
      .addOrSubtractSelection(original[2]);
    const refreshed = rows("a", "b", "c", "d", "e", "f");
    const updated = selection.setItems(refreshed, idForItem);

    assert.deepEqual(selectedPaths(updated), ["a.txt", "e.txt"]);
    assert.equal(updated.getSelectedCount(), 2);
    assert.equal(updated.getHeadItem(), refreshed[4]);
  });

  it("preserves selected identities through inserted rows and reordered files", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .selectItem(original[1])
      .selectRangeToItem(original[3]);
    const refreshed = rows("d", "inserted", "b", "a", "c", "e");
    const updated = selection.setItems(refreshed, idForItem);

    assert.deepEqual(selectedPaths(updated), ["b.txt", "c.txt", "d.txt"]);
    assert.equal(updated.getSelectedCount(), 3);
    assert.equal(updated.getHeadItem(), refreshed[0]);
    assert.equal(updated.getItems()[updated.getTailIndex()], refreshed[2]);
  });

  it("retains the surviving selected rows when the selection head disappears", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .selectItem(original[1])
      .selectRangeToItem(original[3]);
    const refreshed = rows("a", "b", "c", "e");
    const updated = selection.setItems(refreshed, idForItem);

    assert.deepEqual(selectedPaths(updated), ["b.txt", "c.txt"]);
    assert.equal(updated.getSelectedCount(), 2);
    assert.equal(updated.getHeadItem(), refreshed[2]);
  });

  it("keeps an explicitly empty selection when rows are refreshed or inserted", () => {
    const original = rows("a", "b");
    const selection = new ListSelection({ items: original }).addOrSubtractSelection(original[0]);
    const refreshed = selection.setItems(rows("a", "b"), idForItem);
    const extended = refreshed.setItems(rows("a", "b", "c"), idForItem);

    assert.deepEqual(selectedPaths(refreshed), []);
    assert.equal(refreshed.getHeadItem(), null);
    assert.deepEqual(selectedPaths(extended), []);
    assert.equal(extended.getSelectedCount(), 0);
  });

  it("selects the first row when an initially empty list becomes populated", () => {
    const refreshed = rows("a", "b");
    const updated = new ListSelection().setItems(refreshed, idForItem);

    assert.deepEqual(Array.from(updated.getSelectedItems()), [refreshed[0]]);
    assert.equal(updated.getHeadItem(), refreshed[0]);
  });

  it("checks only retained positions and remaps a deselected Shift anchor when it moves", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .addOrSubtractSelection(original[3])
      .addOrSubtractSelection(original[3]);
    const refreshed = rows("a", "b", "new", "d", "e", "f");
    const retained = selection.setItems(refreshed, (item) => {
      assert.ok(item.filePath === "a.txt" || item.filePath === "d.txt");
      return item.filePath;
    });
    const shifted = retained.setItems(rows("a", "b", "d", "new"), idForItem);
    assert.equal(shifted.getTailIndex(), 2);
    assert.deepEqual(selectedPaths(shifted), ["a.txt"]);
  });

  it("falls back to the nearest remaining row when every selected file disappears", () => {
    const original = rows("a", "b", "c", "d", "e");
    const selection = new ListSelection({ items: original })
      .selectItem(original[2])
      .selectRangeToItem(original[3]);
    const refreshed = rows("x", "y");
    const updated = selection.setItems(refreshed, idForItem);

    assert.deepEqual(Array.from(updated.getSelectedItems()), [refreshed[1]]);
    assert.equal(updated.getHeadItem(), refreshed[1]);
    assert.equal(updated.getSelectedCount(), 1);
  });

  it("switches away from an emptied active list after refreshing the composite selection", () => {
    const unstaged = rows("a", "b");
    const staged = rows("c");
    const selection = new CompositeListSelection({
      listsByKey: [
        ["unstaged", unstaged],
        ["staged", staged],
        ["conflicts", []],
      ],
      idForItem,
    }).selectAllItems();
    const refreshedStaged = rows("c", "d");
    const updated = selection.updateLists([
      ["unstaged", []],
      ["staged", refreshedStaged],
      ["conflicts", []],
    ]);

    assert.equal(updated.getActiveListKey(), "staged");
    assert.deepEqual(Array.from(updated.getSelectedItems()), [refreshedStaged[0]]);
    assert.equal(updated.activateListKey("unstaged"), updated);
  });

  it("tracks both patches of a partially staged path independently across refreshes", () => {
    const unstaged = rows("a", "shared", "b");
    const staged = rows("shared", "c");
    const selection = new CompositeListSelection({
      listsByKey: [
        ["unstaged", unstaged],
        ["staged", staged],
      ],
      idForItem,
    })
      .selectItem(unstaged[1])
      .selectRangeToItem(staged[0]);
    const refreshedUnstaged = rows("a", "shared", "b");
    const refreshedStaged = rows("shared", "c");
    const updated = selection.updateLists([
      ["unstaged", refreshedUnstaged],
      ["staged", refreshedStaged],
    ]);

    assert.equal(updated.getActiveListKey(), "staged");
    assert.deepEqual(
      [...updated.getSelectedItems()],
      [...refreshedUnstaged.slice(1), refreshedStaged[0]],
    );
    assert.equal(updated.getHeadItem(), refreshedStaged[0]);
    assert.equal(updated.getSingleListKey(), null);
    const onlyStaged = updated.updateLists([
      ["unstaged", rows("a")],
      ["staged", refreshedStaged],
    ]);
    assert.deepEqual([...onlyStaged.getSelectedItems()], [refreshedStaged[0]]);
    assert.equal(onlyStaged.getSingleListKey(), "staged");
  });
});
