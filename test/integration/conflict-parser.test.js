import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";

import Conflict from "../../lib/models/conflicts/conflict.js";
import { ConflictParser } from "../../lib/models/conflicts/parser/index.js";
import { EditorAdapter } from "../../lib/models/conflicts/parser/adapter.js";
import { textSource } from "../../lib/text-source.js";
import Repository, { hasMergeMarkers } from "../../lib/models/repository.js";

describe("scanning a file for merge markers", () => {
  const CHUNK_SIZE = 64 * 1024;
  let workingDirectory;
  let repository;

  beforeEach(() => {
    workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-markers-"));
    repository = Object.create(Repository.prototype);
    repository.getWorkingDirectoryPath = () => workingDirectory;
  });

  afterEach(() => {
    fs.rmSync(workingDirectory, { recursive: true, force: true, maxRetries: 5 });
  });

  function write(name, contents) {
    fs.writeFileSync(path.join(workingDirectory, name), contents);
    return name;
  }

  it("finds a marker at the start of the file", async () => {
    const file = write("first.txt", "<<<<<<< HEAD\nours\n");
    assert.equal(await repository.pathHasMergeMarkers(file), true);
  });

  it("ignores a file with no markers", async () => {
    const file = write("plain.txt", "hello\nworld\n");
    assert.equal(await repository.pathHasMergeMarkers(file), false);
  });

  it("ignores an angle-bracket run that is not a marker", async () => {
    assert.equal(await repository.pathHasMergeMarkers(write("short.txt", "<<<<<< nope\n")), false);
    assert.equal(await repository.pathHasMergeMarkers(write("bare.txt", "<<<<<<<\n")), false);
    assert.equal(
      await repository.pathHasMergeMarkers(write("mid.txt", "x <<<<<<< HEAD y\n")),
      false,
    );
  });

  it("finds a marker split across a read boundary", async () => {
    const file = write("split.txt", `${"z".repeat(CHUNK_SIZE - 5)}\n<<<<<<< HEAD\nours\n`);
    assert.equal(await repository.pathHasMergeMarkers(file), true);
  });

  it("finds a marker after a line longer than the carried remainder", async () => {
    const file = write("longline.txt", `${"q".repeat(200000)}\n<<<<<<< HEAD\nours\n`);
    assert.equal(await repository.pathHasMergeMarkers(file), true);
  });

  it("finds a marker following multi-byte text that spans a read boundary", async () => {
    const file = write("utf8.txt", `${"é".repeat(CHUNK_SIZE)}\n<<<<<<< HEAD\nours\n`);
    assert.equal(await repository.pathHasMergeMarkers(file), true);
  });

  it("reads no further than the scan limit for a binary file", async () => {
    // The bytes after the header would match if they were ever decoded, so a
    // pass here is evidence the scan stopped at the NUL rather than that the
    // file happens to be marker-free.
    const file = write(
      "binary.bin",
      Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.from("\n<<<<<<< HEAD\nours\n", "utf8")]),
    );
    assert.equal(await repository.pathHasMergeMarkers(file), false);
  });

  it("resolves false for a missing path", async () => {
    assert.equal(await repository.pathHasMergeMarkers("absent.txt"), false);
  });

  it("resolves false for a directory, which is how a submodule presents", async () => {
    fs.mkdirSync(path.join(workingDirectory, "submodule"));
    assert.equal(await repository.pathHasMergeMarkers("submodule"), false);
  });

  it("scans a file far larger than V8's string limit without reading it whole", async () => {
    // A whole-file read of this path used to throw ERR_STRING_TOO_LONG, and on
    // a real working directory it exhausted the renderer heap first.
    const file = path.join(workingDirectory, "huge.bin");
    const handle = fs.openSync(file, "w");
    try {
      fs.writeSync(handle, Buffer.from([0, 0, 0, 0]));
      fs.ftruncateSync(handle, 600 * 1024 * 1024);
    } finally {
      fs.closeSync(handle);
    }

    const before = process.memoryUsage().heapUsed;
    assert.equal(await repository.pathHasMergeMarkers("huge.bin"), false);
    assert.ok(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024);
  });
});

function marker(character, size = 7) {
  return character.repeat(size);
}

function conflictText(size = 7, ours = "ours", theirs = "theirs") {
  return [
    `${marker("<", size)} current branch`,
    ours,
    marker("=", size),
    theirs,
    `${marker(">", size)} incoming branch with spaces`,
    "",
  ].join("\n");
}

describe("conflict parsing", () => {
  beforeEach(async () => {
    const language = await lumine.packages.activatePackage("language-text");
    await language.resourceLoadPromise;
  });

  it("discovers custom-width conflicts in an editor buffer", () => {
    const editor = lumine.workspace.buildTextEditor();
    const layer = editor.addMarkerLayer({ persistent: false });
    try {
      editor.setText(conflictText(11));

      const conflicts = Conflict.allFromEditor(editor, layer, false);

      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].getSides().length, 2);
      assert.equal(conflicts[0].getSeparator().isModified(), false);
    } finally {
      layer.destroy();
      editor.destroy();
    }
  });

  it("truncates long banner labels without splitting a UTF-16 pair or reading whole rows", (t) => {
    const editor = lumine.workspace.buildTextEditor();
    const layer = editor.addMarkerLayer({ persistent: false });
    const prefix = "a".repeat(255);
    const exact = "b".repeat(254) + "😀";
    try {
      editor.setText(
        [
          `${marker("<", 11)} ${prefix}😀${"x".repeat(100000)}`,
          "ours",
          marker("=", 11),
          "theirs",
          `${marker(">", 11)} ${exact}`,
        ].join("\r\n"),
      );
      const buffer = editor.getBuffer();
      const wholeRow = t.mock.method(buffer, "lineForRow");
      const wholeFile = t.mock.method(buffer, "getText");
      const [conflict] = Conflict.allFromEditor(editor, layer, false);
      const [ours, theirs] = conflict.getSides();
      assert.equal(ours.banner.description, prefix + "…");
      assert.equal(theirs.banner.description, exact);
      assert.equal(ours.isBannerModified(), false);
      assert.equal(wholeRow.mock.callCount(), 0);
      assert.equal(wholeFile.mock.callCount(), 0);
    } finally {
      layer.destroy();
      editor.destroy();
    }
  });

  it("parses editor conflicts with Git's configured marker width", (t) => {
    const source = textSource(conflictText(12).trimEnd().replaceAll("\n", "\r\n"));
    const visitor = {
      visitOurSide: t.mock.fn(),
      visitBaseSide: t.mock.fn(),
      visitSeparator: t.mock.fn(),
      visitTheirSide: t.mock.fn(),
    };

    const result = new ConflictParser(new EditorAdapter(source, 0), visitor, false, 12).parse();

    assert.equal(result.wasSuccessful(), true);
    assert.ok(visitor.visitOurSide.mock.callCount() > 0);
    assert.ok(visitor.visitTheirSide.mock.callCount() > 0);
  });

  it("scans long conflict bodies from one snapshot and stops at a final separator", (t) => {
    const source = textSource("<<<<<<< HEAD\n" + "ordinary body row\n".repeat(10000) + "=======");
    const buffer = {
      getTextSnapshot: t.mock.fn(
        ((value) => () => {
          return value;
        })(source),
      ),
    };
    const editor = { getBuffer: () => buffer };
    assert.deepEqual(Conflict.allFromEditor(editor, null, false), []);
    assert.equal(buffer.getTextSnapshot.mock.callCount(), 1);
  });

  it("counts conflicts independently of stream chunk boundaries", async () => {
    const first = conflictText(7, "a".repeat(70000), "first theirs");
    const second = conflictText(15, "second ours", "second theirs");
    const combined = `prefix\n${first}middle\n${second}suffix\n`;
    const chunks = [combined.slice(0, 50000), combined.slice(50000, 70040), combined.slice(70040)];

    assert.equal(await Conflict.countFromStream(Readable.from(chunks)), 2);
  });

  it("treats Unicode separators in Git labels as label text", async () => {
    const text = "<<<<<<< branch\u2028name\nours\n=======\ntheirs\n>>>>>>> branch\u2029other\n";
    assert.equal(await Conflict.countFromStream(Readable.from([text])), 1);
  });

  it("counts a criss-cross conflict once while validating its nested base conflict", async () => {
    const text = [
      `${marker("<")} ours`,
      "outer ours",
      `${marker("|")} base`,
      `${marker("<")} nested ours`,
      "nested ours",
      marker("="),
      "nested theirs",
      `${marker(">")} nested theirs`,
      marker("="),
      "outer theirs",
      `${marker(">")} theirs`,
      "",
    ].join("\n");

    assert.equal(await Conflict.countFromStream(Readable.from([text])), 1);
  });

  it("does not count incomplete or width-mismatched marker sets", async () => {
    const text = [
      `${marker("<", 10)} ours`,
      "ours",
      marker("=", 9),
      "theirs",
      `${marker(">", 10)} theirs`,
      "",
    ].join("\n");

    assert.ok((await Conflict.countFromStream(Readable.from([text]))) === 0);
  });

  it("detects custom-width markers and labels containing spaces before staging", () => {
    assert.equal(hasMergeMarkers(conflictText(14)), true);
    assert.equal(hasMergeMarkers("<<<<<< not a Git marker\n"), false);
  });
});
