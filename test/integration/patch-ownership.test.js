import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import PatchBuffer from "../../lib/models/patch/patch-buffer.js";
import { buildMultiFilePatch, buildFilePatch } from "../../lib/models/patch/index.js";

function diff(filePath = "example.txt", oldText = "before token", newText = "after token") {
  return {
    oldPath: filePath,
    newPath: filePath,
    status: "modified",
    oldMode: "100644",
    newMode: "100644",
    hunks: [
      {
        oldStartLine: 1,
        oldLineCount: 1,
        newStartLine: 1,
        newLineCount: 1,
        heading: "",
        lines: ["-" + oldText, "+" + newText],
      },
    ],
  };
}

describe("native patch ownership", () => {
  const models = [];
  const buffers = [];
  const leases = [];
  afterEach(() => {
    while (leases.length) leases.pop().dispose();
    while (models.length) models.pop().dispose();
    while (buffers.length) buffers.pop().dispose();
  });
  const own = (model) => {
    models.push(model);
    return model;
  };
  const ranges = (layer) =>
    layer.getMarkers().map((marker) => {
      const range = marker.getRange();
      return [
        [range.start.row, range.start.column],
        [range.end.row, range.end.column],
      ];
    });

  function fragmented(version = "before", indices = [100], count = 200) {
    const change = diff();
    const [hunk] = change.hunks;
    hunk.oldLineCount = hunk.newLineCount = count * 2;
    hunk.lines = Array.from({ length: count }, (_, i) => [
      ` context ${i}`,
      `-original value ${i}`,
      `+updated value ${i} ${indices.includes(i) ? version : "before"}`,
    ]).flat();
    return own(buildFilePatch([change]));
  }

  it("preserves matching native layers and maps new descriptors after a local change", (t) => {
    const prior = fragmented();
    const next = fragmented("after");
    const buffer = prior.getBuffer();
    const cached = next.getBuffer();
    const anchor = buffer.markRange([
      [300, 1],
      [300, 6],
    ]);
    const untouched = prior.getDeletionLayer().getMarkers();
    const expected = ranges(next.getAdditionLayer());
    const create = t.mock.method(prior.getDeletionLayer(), "markRange");
    next.adoptBuffer(prior.getPatchBuffer());
    assert.equal(next.getBuffer(), buffer);
    assert.ok(cached.isDestroyed());
    assert.equal(buffer.lineForRow(302), "updated value 100 after");
    assert.deepEqual(ranges(next.getAdditionLayer()), expected);
    assert.ok(anchor.isValid());
    assert.deepEqual(anchor.getRange().serialize(), [
      [300, 1],
      [300, 6],
    ]);
    assert.equal(create.mock.callCount(), 0);
    const deletions = next
      .getHunkAt(0)
      .getRegions()
      .filter((region) => region.isDeletion());
    assert.equal(deletions.length, untouched.length);
    for (let i = 0; i < deletions.length; i++) assert.equal(deletions[i].getMarker(), untouched[i]);
  });

  for (const count of [63, 64]) {
    it(`checks the layer size for a local edit in a patch with ${count} regions per side`, () => {
      const prior = fragmented("before", [24], count);
      const next = fragmented("after", [24], count);
      const previous = prior.getDeletionLayer().getMarkers()[24];
      const expected = ranges(next.getAdditionLayer());
      next.adoptBuffer(prior.getPatchBuffer());
      assert.equal(previous.isDestroyed(), count < 64);
      assert.deepEqual(ranges(next.getAdditionLayer()), expected);
      assert.equal(next.getBuffer().lineForRow(74), "updated value 24 after");
      assert.equal(
        next.getHunkAt(0).getRegions()[73].getMarker(),
        next.getDeletionLayer().getMarkers()[24],
      );
    });
  }

  it("rebuilds custom-tracked layers before editing a smaller patch", (t) => {
    const prior = fragmented("before", [24], 64);
    const next = fragmented("after", [24], 64);
    const additions = prior.getAdditionLayer();
    const previous = additions.getMarkers()[24];
    const track = t.mock.fn((ranges) => ranges);
    additions.setRangeTracker(track);
    const expected = ranges(next.getAdditionLayer());
    next.adoptBuffer(prior.getPatchBuffer());
    assert.ok(previous.isDestroyed());
    assert.equal(track.mock.callCount(), 0);
    assert.equal(additions.getRangeTracker(), track);
    assert.deepEqual(ranges(additions), expected);
  });

  it("replaces a layer if the incoming marker properties differ despite identical text", (t) => {
    const prior = fragmented();
    const next = fragmented();
    const align = t.mock.method(prior.getBuffer(), "setTextViaDiff");
    const previous = prior.getDeletionLayer().getMarkers()[3];
    next.getDeletionLayer().getMarkers()[3].setProperties({ revision: 2 });
    next.adoptBuffer(prior.getPatchBuffer());
    assert.equal(align.mock.callCount(), 0);
    const current = next.getDeletionLayer().getMarkers()[3];
    assert.ok(previous.isDestroyed());
    assert.equal(current.getProperties().revision, 2);
    assert.equal(next.getHunkAt(0).getRegions()[10].getMarker(), current);
  });

  it("clears the patch layers before dispersed edits while retaining editor anchors", () => {
    const prior = fragmented();
    const next = fragmented("after", [5, 180]);
    const buffer = prior.getBuffer();
    const patchLayer = prior.getDeletionLayer();
    const anchor = buffer.markRange([
      [300, 1],
      [300, 6],
    ]);
    let rowsAtEdit;
    leases.push(
      buffer.onWillChange(() => {
        rowsAtEdit = patchLayer.getMarkerCount();
      }),
    );
    next.adoptBuffer(prior.getPatchBuffer());
    assert.equal(rowsAtEdit, 0);
    assert.equal(patchLayer.getMarkerCount(), 200);
    assert.ok(anchor.isValid());
    assert.deepEqual(anchor.getRange().serialize(), [
      [300, 1],
      [300, 6],
    ]);
    assert.equal(buffer.lineForRow(17), "updated value 5 after");
    assert.equal(buffer.lineForRow(542), "updated value 180 after");
  });

  it("releases the construction owner once while a consumer lease keeps a model valid", () => {
    const model = own(buildMultiFilePatch([diff()]));
    const buffer = model.getBuffer();
    assert.equal(buffer.refcount, 1);
    const lease = model.retain();
    leases.push(lease);
    model.dispose();
    model.dispose();
    assert.equal(model.isDisposed(), false);
    assert.equal(buffer.isDestroyed(), false);
    assert.equal(model.getFilePatches().length, 1);
    lease.dispose();
    lease.dispose();
    assert.equal(model.isDisposed(), true);
    assert.equal(buffer.isDestroyed(), true);
  });

  it("detaches a pending adoption before folding, leaving the cache and other views untouched", () => {
    const source = own(buildMultiFilePatch([diff(), diff("second.txt")]));
    const text = source.getBuffer().getText();
    const stats = source.getWordDiffStats();
    const pending = own(source.clone({ forAdoption: true }));
    const original = source.getFilePatches()[0];
    const file = pending.getFilePatches()[0];
    assert.equal(pending.getBuffer(), source.getBuffer());
    assert.notEqual(file, original);
    assert.equal(source.getWordDiffStats(), stats);
    pending.collapseFilePatch(file);
    assert.notEqual(pending.getBuffer(), source.getBuffer());
    assert.equal(file.getRenderStatus().isVisible(), false);
    assert.equal(original.getRenderStatus().isVisible(), true);
    assert.equal(source.getBuffer().getText(), text);
    pending.expandFilePatch(file);
    assert.equal(pending.getBuffer().getText(), text);
    assert.notEqual(file.getMarker(), original.getMarker());
    pending.dispose();
    assert.equal(source.getBuffer().refcount, 1);
  });

  it("preserves an editor retain when the last model owner is released", () => {
    const model = own(buildMultiFilePatch([diff()]));
    const buffer = model.getBuffer();
    const editor = lumine.workspace.buildTextEditor({ buffer });
    try {
      assert.equal(buffer.refcount, 2);
      model.dispose();
      assert.equal(buffer.refcount, 1);
      assert.equal(buffer.isDestroyed(), false);
      assert.ok(editor.getText().includes("before token"));
    } finally {
      editor.destroy();
    }
    assert.equal(buffer.isDestroyed(), true);
  });

  it("releases adopted source buffers and keeps the reusable target until the final snapshot", () => {
    const previous = own(buildMultiFilePatch([diff()]));
    const target = previous.getPatchBuffer();
    const next = own(buildMultiFilePatch([diff("example.txt", "before token", "latest token")]));
    const source = next.getBuffer();
    next.adoptBuffer(target);
    assert.equal(source.isDestroyed(), true);
    assert.equal(target.getBuffer().refcount, 2);
    previous.dispose();
    assert.equal(target.getBuffer().isDestroyed(), false);
    assert.ok(next.toString().includes("latest token"));
    next.dispose();
    assert.equal(target.getBuffer().isDestroyed(), true);
  });

  it("publishes one marker-layer update per adoption while keeping exact word ranges", (t) => {
    const original = own(
      buildMultiFilePatch(Array.from({ length: 20 }, (_, index) => diff(`file-${index}.txt`))),
    );
    const next = own(
      buildMultiFilePatch(
        Array.from({ length: 20 }, (_, index) =>
          diff(`file-${index}.txt`, "color red", "color green"),
        ),
      ),
    );
    const target = original.getPatchBuffer();
    const additions = next
      .getWordAdditionLayer()
      .getMarkers()
      .map((marker) => marker.getRange());
    const didUpdate = t.mock.fn();
    assert.ok(additions.length > 0);
    const subscription = target.getLayer("word-addition").onDidUpdate(didUpdate);
    try {
      next.adoptBuffer(target);
      assert.equal(didUpdate.mock.callCount(), 1);
      assert.deepEqual(
        next
          .getWordAdditionLayer()
          .getMarkers()
          .map((marker) => marker.getRange()),
        additions,
      );
    } finally {
      subscription.dispose();
    }
  });

  it("replaces a large disjoint block in one edit and preserves markers on both sides", (t) => {
    const current = new PatchBuffer();
    const next = new PatchBuffer();
    buffers.push(current, next);
    const text = (size, version) =>
      [
        "prefix",
        ...Array.from({ length: size }, (_, i) => `row ${i} = ${version};`),
        "suffix",
      ].join("\n");
    const buffer = current.getBuffer();
    buffer.setText(text(600, "before"));
    next.getBuffer().setText(text(700, "after"));
    const prefix = buffer.markRange([
      [0, 0],
      [0, 6],
    ]);
    const suffix = buffer.markRange([
      [601, 0],
      [601, 6],
    ]);
    const align = t.mock.method(buffer, "setTextViaDiff");
    const changes = [];
    leases.push(buffer.onDidChangeText((event) => changes.push(...event.changes)));
    current.adopt(next);
    assert.equal(align.mock.callCount(), 0);
    assert.equal(changes.length, 1);
    assert.equal(buffer.getText(), next.getBuffer().getText());
    assert.deepEqual(prefix.getRange().serialize(), [
      [0, 0],
      [0, 6],
    ]);
    assert.deepEqual(suffix.getRange().serialize(), [
      [701, 0],
      [701, 6],
    ]);
  });

  it("keeps the normal alignment when a large replacement shares interior lines", (t) => {
    const current = new PatchBuffer();
    const next = new PatchBuffer();
    buffers.push(current, next);
    const buffer = current.getBuffer();
    const lines = Array.from({ length: 600 }, (_, i) => `row ${i}`);
    buffer.setText(lines.join("\n"));
    lines[0] = "changed first";
    lines[599] = "changed last";
    next.getBuffer().setText(lines.join("\n"));
    const middle = buffer.markRange([
      [200, 0],
      [200, 4],
    ]);
    const align = t.mock.method(buffer, "setTextViaDiff");
    current.adopt(next);
    assert.equal(align.mock.callCount(), 1);
    assert.equal(buffer.getText(), next.getBuffer().getText());
    assert.deepEqual(middle.getRange().serialize(), [
      [200, 0],
      [200, 4],
    ]);
  });

  function denseRefresh(ending, change = () => {}) {
    const current = new PatchBuffer();
    const next = new PatchBuffer();
    buffers.push(current, next);
    const lines = (version) =>
      Array.from({ length: 80 }, (_, file) => [
        "context",
        ...Array.from({ length: 8 }, (_, row) => `file ${file} row ${row} ${version}`),
      ]).flat();
    const before = lines("old");
    const after = lines("new value");
    change(before, after);
    const buffer = current.getBuffer();
    buffer.setText(before.join(ending));
    next.getBuffer().setText(after.join(ending));
    return { current, next, buffer };
  }

  for (const ending of ["\n", "\r\n"]) {
    it(`batches dense rewrites around unchanged ${ending.length === 1 ? "LF" : "CRLF"} context`, (t) => {
      const { current, next, buffer } = denseRefresh(ending);
      const before = buffer.getText();
      const anchor = buffer.markRange(
        [
          [360, 1],
          [360, 5],
        ],
        { reversed: true },
      );
      const batch = t.mock.method(buffer, "setTextInIndependentRanges");
      const published = [];
      leases.push(buffer.onDidChangeText(() => published.push(buffer.getText())));
      current.adopt(next);
      assert.equal(batch.mock.callCount(), 1);
      assert.equal(batch.mock.calls[0].arguments[0].length, 80);
      assert.deepEqual(published, [next.getBuffer().getText()]);
      assert.deepEqual(anchor.getRange().serialize(), [
        [360, 1],
        [360, 5],
      ]);
      assert.ok(anchor.isValid() && anchor.isReversed());
      buffer.undo();
      assert.equal(buffer.getText(), before);
      buffer.redo();
      assert.equal(buffer.getText(), next.getBuffer().getText());
    });
  }

  it("falls back to normal alignment for moved lines and changed context endings", (t) => {
    for (const change of [
      (before, after) => {
        after[400] = before[55];
      },
      (_before, after) => {
        after[360] += "\r";
      },
      (_before, after) => {
        after[359] += "\r";
      },
    ]) {
      const { current, next, buffer } = denseRefresh("\n", change);
      const align = t.mock.method(buffer, "setTextViaDiff");
      current.adopt(next);
      assert.equal(align.mock.callCount(), 1);
      assert.equal(buffer.getText(), next.getBuffer().getText());
    }
  });

  it("updates only changed text while preserving markers on untouched rows", () => {
    const originalDiff = diff();
    originalDiff.hunks[0].lines = [" prefix line", "-before token", "+after token", " suffix line"];
    originalDiff.hunks[0].oldLineCount = originalDiff.hunks[0].newLineCount = 3;
    const nextDiff = {
      ...originalDiff,
      hunks: [{ ...originalDiff.hunks[0], lines: [...originalDiff.hunks[0].lines] }],
    };
    nextDiff.hunks[0].lines[2] = "+latest token";
    const original = own(buildMultiFilePatch([originalDiff]));
    const next = own(buildMultiFilePatch([nextDiff]));
    const buffer = original.getBuffer();
    const prefix = buffer.markRange(
      [
        [0, 0],
        [0, 6],
      ],
      { invalidate: "never" },
    );
    const suffix = buffer.markRange(
      [
        [3, 0],
        [3, 6],
      ],
      { invalidate: "never" },
    );
    const changes = [];
    const subscription = buffer.onDidChangeText((event) => changes.push(...event.changes));
    try {
      next.adoptBuffer(original.getPatchBuffer());
      assert.equal(next.getBuffer(), buffer);
      assert.equal(buffer.getText(), "prefix line\nbefore token\nlatest token\nsuffix line");
      assert.deepEqual(prefix.getRange().serialize(), [
        [0, 0],
        [0, 6],
      ]);
      assert.deepEqual(suffix.getRange().serialize(), [
        [3, 0],
        [3, 6],
      ]);
      assert.ok(changes.length > 0);
      assert.equal(
        changes.every((change) => change.oldRange.start.row === 2),
        true,
      );
      assert.equal(
        changes.every((change) => change.oldRange.end.row === 2),
        true,
      );
    } finally {
      subscription.dispose();
      prefix.destroy();
      suffix.destroy();
    }
  });

  it("does not change the live text buffer when an identical snapshot is adopted", (t) => {
    const original = own(buildMultiFilePatch([diff()]));
    const next = own(buildMultiFilePatch([diff()]));
    const didChange = t.mock.fn();
    const subscription = original.getBuffer().onDidChangeText(didChange);
    try {
      next.adoptBuffer(original.getPatchBuffer());
      assert.equal(next.getBuffer(), original.getBuffer());
      assert.equal(didChange.mock.callCount(), 0);
      assert.ok(next.toString().includes("after token"));
    } finally {
      subscription.dispose();
    }
  });

  it("preserves untouched rows when removing a hunk exceeds the native diff bound", () => {
    const makeHunk = (start, lines) => ({
      oldStartLine: start,
      newStartLine: start,
      oldLineCount: lines.filter((line) => !line.startsWith("+")).length,
      newLineCount: lines.filter((line) => !line.startsWith("-")).length,
      heading: "",
      lines,
    });
    const prefix = makeHunk(1, ["-prefix before", "+prefix after"]);
    const removed = makeHunk(
      20,
      Array.from({ length: 100 }, (_, index) => `+${index} ${"deleted content ".repeat(8)}`),
    );
    const suffix = makeHunk(200, ["-suffix before", "+suffix after"]);
    const original = own(buildMultiFilePatch([{ ...diff(), hunks: [prefix, removed, suffix] }]));
    const next = own(buildMultiFilePatch([{ ...diff(), hunks: [prefix, suffix] }]));
    const buffer = original.getBuffer();
    const expectedText = next.getBuffer().getText();
    const suffixMarker = buffer.markRange(
      [
        [102, 0],
        [102, 6],
      ],
      { invalidate: "never" },
    );
    const changes = [];
    const subscription = buffer.onDidChangeText((event) => changes.push(...event.changes));
    try {
      next.adoptBuffer(original.getPatchBuffer());
      assert.equal(buffer.getText(), expectedText);
      assert.deepEqual(suffixMarker.getRange().serialize(), [
        [2, 0],
        [2, 6],
      ]);
      assert.ok(changes.length > 0);
      assert.equal(
        changes.every((change) => change.oldRange.start.row >= 2),
        true,
      );
      assert.equal(
        changes.every((change) => change.oldRange.end.row <= 102),
        true,
      );
    } finally {
      subscription.dispose();
      suffixMarker.destroy();
    }
  });

  it("forks clone buffers and markers so subset highlighting and adoption cannot change the source", () => {
    const source = own(buildMultiFilePatch([diff("a.txt"), diff("b.txt", "old red", "new green")]));
    const oldWordRanges = ranges(source.getWordAdditionLayer());
    const sourceMarkers = source.getFilePatches().map((file) => file.getMarker());
    const subset = own(source.clone({ filePatches: [source.getFilePatches()[0]] }));
    const sibling = own(source.clone());
    assert.notEqual(subset.getBuffer(), source.getBuffer());
    assert.deepEqual(ranges(source.getWordAdditionLayer()), oldWordRanges);
    const target = new PatchBuffer();
    buffers.push(target);
    sibling.adoptBuffer(target);
    assert.deepEqual(
      source.getFilePatches().map((file) => file.getMarker()),
      sourceMarkers,
    );
    assert.equal(
      sourceMarkers.every((marker) => !marker.isDestroyed()),
      true,
    );
    assert.deepEqual(ranges(source.getWordAdditionLayer()), oldWordRanges);
    subset.dispose();
    sibling.dispose();
    assert.equal(source.getBuffer().isDestroyed(), false);
  });

  it("releases expansion and collapsed buffers through repeated hide/show and final disposal", (t) => {
    const allocated = [];
    const originalAcquire = PatchBuffer.prototype.acquire;
    t.mock.method(PatchBuffer.prototype, "acquire", function () {
      allocated.push(this.getBuffer());
      return originalAcquire.call(this);
    });
    const model = own(buildMultiFilePatch([diff()], { largeDiffThreshold: 0 }));
    const file = model.getFilePatches()[0];
    for (let iteration = 0; iteration < 20; iteration++) {
      model.expandFilePatch(file);
      model.collapseFilePatch(file);
    }
    model.dispose();
    assert.equal(
      allocated.every((buffer) => buffer.isDestroyed()),
      true,
    );
  });

  it("releases builder buffers when malformed input or a deferred expansion fails", (t) => {
    const disposed = [];
    const originalDispose = PatchBuffer.prototype.dispose;
    t.mock.method(PatchBuffer.prototype, "dispose", function () {
      disposed.push(this.getBuffer());
      return originalDispose.call(this);
    });
    assert.throws(() => buildFilePatch([diff(), diff(), diff()]));
    assert.equal(
      disposed.every((buffer) => buffer.isDestroyed()),
      true,
    );
    const malformed = diff();
    malformed.hunks[0].lines = ["?invalid"];
    const model = own(buildMultiFilePatch([malformed], { largeDiffThreshold: 0 }));
    const before = disposed.length;
    assert.throws(() => model.expandFilePatch(model.getFilePatches()[0]));
    assert.equal(
      disposed.slice(before).every((buffer) => buffer.isDestroyed()),
      true,
    );
  });
});
