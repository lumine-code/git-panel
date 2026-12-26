"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { default: CompositeListSelection } = require("../../lib/models/composite-list-selection.js");

describe("CompositeListSelection", () => {
  function buildSelection() {
    return new CompositeListSelection({
      listsByKey: [
        ["unstaged", [{ filePath: "a.txt" }, { filePath: "b.txt" }]],
        ["staged", []],
      ],
      idForItem: (item) => item.filePath,
    });
  }

  it("follows a path in both sections, conflicts or neither without a mounted viewport", () => {
    const unstaged = [{ filePath: "a" }, { filePath: "shared" }];
    const staged = [{ filePath: "shared" }, { filePath: "b" }];
    const conflicts = [{ filePath: "c" }];
    const initial = new CompositeListSelection({
      listsByKey: [
        ["unstaged", unstaged],
        ["staged", staged],
        ["conflicts", conflicts],
      ],
    });
    const pair = initial.selectItem(staged[0]).selectEditorFile("shared");
    assert.deepEqual([...pair.getSelectedItems()], [unstaged[1], staged[0]]);
    assert.equal(pair.getActiveListKey(), "staged");
    assert.equal(pair.selectEditorFile("shared"), pair);
    const conflict = pair.selectEditorFile("c");
    assert.equal(conflict.getActiveListKey(), "conflicts");
    assert.equal(conflict.getHeadItem(), conflicts[0]);
    assert.equal(conflict.selectEditorFile("b").getHeadItem(), staged[1]);
    assert.equal(conflict.selectEditorFile("clean").getSelectedCount(), 0);
  });

  it("resolves the update promise through copies made before the promise existed", async () => {
    const original = buildSelection();

    // The staging view routinely replaces its selection with copies — a
    // selection change, a workspace sync. A copy created before
    // getNextUpdatePromise() was called must still resolve that promise when
    // it processes the next list update; losing it left the staging guard
    // stuck and every further click swallowed.
    const copyMadeEarlier = original.selectNextItem();

    let resolved = false;
    const updatePromise = original.getNextUpdatePromise().then(() => {
      resolved = true;
    });

    copyMadeEarlier.updateLists([
      ["unstaged", [{ filePath: "b.txt" }]],
      ["staged", [{ filePath: "a.txt" }]],
    ]);

    await updatePromise;
    assert.equal(resolved, true);
  });

  it("resolves the update promise when a later copy processes the update", async () => {
    const original = buildSelection();

    let resolved = false;
    const updatePromise = original.getNextUpdatePromise().then(() => {
      resolved = true;
    });
    const laterCopy = original.selectNextItem();

    laterCopy.updateLists([
      ["unstaged", [{ filePath: "a.txt" }]],
      ["staged", [{ filePath: "b.txt" }]],
    ]);

    await updatePromise;
    assert.equal(resolved, true);
  });
});
