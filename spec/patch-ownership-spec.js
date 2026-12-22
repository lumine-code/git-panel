/** @babel */
import PatchBuffer from "../lib/models/patch/patch-buffer.js";
import { buildMultiFilePatch, buildFilePatch } from "../lib/models/patch/index.js";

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

  it("releases the construction owner once while a consumer lease keeps a model valid", () => {
    const model = own(buildMultiFilePatch([diff()]));
    const buffer = model.getBuffer();
    expect(buffer.refcount).toBe(1);
    const lease = model.retain();
    leases.push(lease);
    model.dispose();
    model.dispose();
    expect(model.isDisposed()).toBe(false);
    expect(buffer.isDestroyed()).toBe(false);
    expect(model.getFilePatches().length).toBe(1);
    lease.dispose();
    lease.dispose();
    expect(model.isDisposed()).toBe(true);
    expect(buffer.isDestroyed()).toBe(true);
  });

  it("preserves an editor retain when the last model owner is released", () => {
    const model = own(buildMultiFilePatch([diff()]));
    const buffer = model.getBuffer();
    const editor = lumine.workspace.buildTextEditor({ buffer });
    try {
      expect(buffer.refcount).toBe(2);
      model.dispose();
      expect(buffer.refcount).toBe(1);
      expect(buffer.isDestroyed()).toBe(false);
      expect(editor.getText()).toContain("before token");
    } finally {
      editor.destroy();
    }
    expect(buffer.isDestroyed()).toBe(true);
  });

  it("releases adopted source buffers and keeps the reusable target until the final snapshot", () => {
    const previous = own(buildMultiFilePatch([diff()]));
    const target = previous.getPatchBuffer();
    const next = own(buildMultiFilePatch([diff("example.txt", "before token", "latest token")]));
    const source = next.getBuffer();
    next.adoptBuffer(target);
    expect(source.isDestroyed()).toBe(true);
    expect(target.getBuffer().refcount).toBe(2);
    previous.dispose();
    expect(target.getBuffer().isDestroyed()).toBe(false);
    expect(next.toString()).toContain("latest token");
    next.dispose();
    expect(target.getBuffer().isDestroyed()).toBe(true);
  });

  it("publishes one marker-layer update per adoption while keeping exact word ranges", () => {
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
    const didUpdate = jasmine.createSpy("adopted word layer");
    expect(additions.length).toBeGreaterThan(0);
    const subscription = target.getLayer("word-addition").onDidUpdate(didUpdate);
    try {
      next.adoptBuffer(target);
      expect(didUpdate).toHaveBeenCalledTimes(1);
      expect(
        next
          .getWordAdditionLayer()
          .getMarkers()
          .map((marker) => marker.getRange()),
      ).toEqual(additions);
    } finally {
      subscription.dispose();
    }
  });

  it("replaces a large disjoint block in one edit and preserves markers on both sides", () => {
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
    const align = spyOn(buffer, "setTextViaDiff").and.callThrough();
    const changes = [];
    leases.push(buffer.onDidChangeText((event) => changes.push(...event.changes)));
    current.adopt(next);
    expect(align).not.toHaveBeenCalled();
    expect(changes).toHaveSize(1);
    expect(buffer.getText()).toBe(next.getBuffer().getText());
    expect(prefix.getRange().serialize()).toEqual([
      [0, 0],
      [0, 6],
    ]);
    expect(suffix.getRange().serialize()).toEqual([
      [701, 0],
      [701, 6],
    ]);
  });

  it("keeps the normal alignment when a large replacement shares interior lines", () => {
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
    const align = spyOn(buffer, "setTextViaDiff").and.callThrough();
    current.adopt(next);
    expect(align).toHaveBeenCalledTimes(1);
    expect(buffer.getText()).toBe(next.getBuffer().getText());
    expect(middle.getRange().serialize()).toEqual([
      [200, 0],
      [200, 4],
    ]);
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
      expect(next.getBuffer()).toBe(buffer);
      expect(buffer.getText()).toBe("prefix line\nbefore token\nlatest token\nsuffix line");
      expect(prefix.getRange().serialize()).toEqual([
        [0, 0],
        [0, 6],
      ]);
      expect(suffix.getRange().serialize()).toEqual([
        [3, 0],
        [3, 6],
      ]);
      expect(changes.length).toBeGreaterThan(0);
      expect(changes.every((change) => change.oldRange.start.row === 2)).toBe(true);
      expect(changes.every((change) => change.oldRange.end.row === 2)).toBe(true);
    } finally {
      subscription.dispose();
      prefix.destroy();
      suffix.destroy();
    }
  });

  it("does not change the live text buffer when an identical snapshot is adopted", () => {
    const original = own(buildMultiFilePatch([diff()]));
    const next = own(buildMultiFilePatch([diff()]));
    const didChange = jasmine.createSpy("live text changed");
    const subscription = original.getBuffer().onDidChangeText(didChange);
    try {
      next.adoptBuffer(original.getPatchBuffer());
      expect(next.getBuffer()).toBe(original.getBuffer());
      expect(didChange).not.toHaveBeenCalled();
      expect(next.toString()).toContain("after token");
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
      expect(buffer.getText()).toBe(expectedText);
      expect(suffixMarker.getRange().serialize()).toEqual([
        [2, 0],
        [2, 6],
      ]);
      expect(changes.length).toBeGreaterThan(0);
      expect(changes.every((change) => change.oldRange.start.row >= 2)).toBe(true);
      expect(changes.every((change) => change.oldRange.end.row <= 102)).toBe(true);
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
    expect(subset.getBuffer()).not.toBe(source.getBuffer());
    expect(ranges(source.getWordAdditionLayer())).toEqual(oldWordRanges);
    const target = new PatchBuffer();
    buffers.push(target);
    sibling.adoptBuffer(target);
    expect(source.getFilePatches().map((file) => file.getMarker())).toEqual(sourceMarkers);
    expect(sourceMarkers.every((marker) => !marker.isDestroyed())).toBe(true);
    expect(ranges(source.getWordAdditionLayer())).toEqual(oldWordRanges);
    subset.dispose();
    sibling.dispose();
    expect(source.getBuffer().isDestroyed()).toBe(false);
  });

  it("releases expansion and collapsed buffers through repeated hide/show and final disposal", () => {
    const allocated = [];
    const originalAcquire = PatchBuffer.prototype.acquire;
    spyOn(PatchBuffer.prototype, "acquire").and.callFake(function () {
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
    expect(allocated.every((buffer) => buffer.isDestroyed())).toBe(true);
  });

  it("releases builder buffers when malformed input or a deferred expansion fails", () => {
    const disposed = [];
    const originalDispose = PatchBuffer.prototype.dispose;
    spyOn(PatchBuffer.prototype, "dispose").and.callFake(function () {
      disposed.push(this.getBuffer());
      return originalDispose.call(this);
    });
    expect(() => buildFilePatch([diff(), diff(), diff()])).toThrow();
    expect(disposed.every((buffer) => buffer.isDestroyed())).toBe(true);
    const malformed = diff();
    malformed.hunks[0].lines = ["?invalid"];
    const model = own(buildMultiFilePatch([malformed], { largeDiffThreshold: 0 }));
    const before = disposed.length;
    expect(() => model.expandFilePatch(model.getFilePatches()[0])).toThrow();
    expect(disposed.slice(before).every((buffer) => buffer.isDestroyed())).toBe(true);
  });
});
