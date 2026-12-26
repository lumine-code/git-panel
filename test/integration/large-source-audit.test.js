import { describe, beforeEach, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import { TextBuffer, Range } from "lumine";
import { Readable } from "node:stream";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { constants } from "node:buffer";
import { createViewModel } from "../helpers/etch.js";
import { textSource, joinSources } from "../../lib/text-source.js";
import Conflict from "../../lib/models/conflicts/conflict.js";
import Repository from "../../lib/models/repository.js";
import EditorConflictController from "../../lib/controllers/editor-conflict-controller.js";
import { OURS, THEIRS } from "../../lib/models/conflicts/source.js";
import PatchBuffer from "../../lib/models/patch/patch-buffer.js";
import { Addition } from "../../lib/models/patch/region.js";
import buildSideBySidePatch from "../../lib/models/patch/side-by-side.js";
import readFileBounded from "../../lib/read-file-bounded.js";
import { commitText, hasMessageContent } from "../../lib/commit-message-source.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";

function giantSource() {
  let source = textSource("x".repeat(32768));
  while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
  return source;
}

describe("large source Git operations", () => {
  beforeEach(async () => {
    await (
      await lumine.packages.activatePackage("language-text")
    ).resourceLoadPromise;
  });

  it("resolves and undoes giant conflict sides without requesting their strings", async (testContext) => {
    const large = giantSource(),
      ours = joinSources([large, "\r\n"]),
      theirs = textSource("😀e\u0301\r\n");
    const original = joinSources([
      "<<<<<<< HEAD\r\n",
      ours,
      "=======\r\n",
      theirs,
      ">>>>>>> other\r\n",
    ]);
    lumine.config.set("editor.tabType", "soft");
    const buffer = new TextBuffer({ text: original });
    const editor = lumine.workspace.buildTextEditor({ buffer, softTabs: true });
    editor.setGrammar(lumine.grammars.grammarForId("text.plain"));
    testContext.mock.method(buffer, "getText", () => {
      throw new Error("Whole buffer read");
    });
    testContext.mock.method(editor, "getTextInBufferRange", () => {
      throw new Error("Whole conflict side read");
    });
    testContext.mock.method(editor, "lineTextForBufferRow", () => {
      throw new Error("Whole conflict line read");
    });
    const controller = createViewModel(EditorConflictController, {
      editor,
      isRebase: false,
      resolutionProgress: { reportBufferMarkerCount() {}, clearBuffer() {} },
      refreshResolutionProgress() {},
    });
    controller.updateState = (update) => {
      Object.assign(
        controller.state,
        typeof update === "function" ? update(controller.state) : update,
      );
      controller.updateMarkerCount();
    };
    controller.didMount();
    try {
      await controller.parsePromise;
      assert.equal(controller.state.conflicts.size, 1);
      const conflict = [...controller.state.conflicts][0];
      assert.equal(conflict.getSide(OURS).isModified(), false);
      assert.equal(controller.resolveAsSequence(conflict, [OURS, THEIRS]), true);
      assert.equal(buffer.getTextSnapshot().equals(joinSources([ours, theirs])), true);
      editor.undo();
      assert.equal(buffer.getTextSnapshot().equals(original), true);
      await controller.reparseConflicts();
      assert.equal(controller.state.conflicts.size, 1);
    } finally {
      controller.willDestroy();
      editor.destroy();
    }
  });

  it("adopts and projects a giant patch row with shared roots", (testContext) => {
    const source = giantSource(),
      original = new PatchBuffer(),
      target = new PatchBuffer();
    original.getBuffer().setTextInRange(original.getBuffer().getRange(), source);
    testContext.mock.method(original.getBuffer(), "getText", () => {
      throw new Error("Whole patch read");
    });
    try {
      target.adopt(original);
      assert.equal(target.getBuffer().getTextSnapshot().equals(source), true);
      const extracted = target.createSubBuffer(new Range([0, 0], [0, source.length])).patchBuffer;
      try {
        assert.equal(extracted.getBuffer().getTextSnapshot().equals(source), true);
      } finally {
        extracted.dispose();
      }
      const region = {
        getRange: () => new Range([0, 0], [0, source.length]),
        isDeletion: () => false,
        isAddition: () => false,
        isNoNewline: () => false,
        isUnchanged: () => true,
      };
      const hunk = { getOldStartRow: () => 0, getNewStartRow: () => 0, getRegions: () => [region] };
      const file = { getRenderStatus: () => ({ isVisible: () => true }), getHunks: () => [hunk] };
      const projection = buildSideBySidePatch({
        getBuffer: () => target.getBuffer(),
        getFilePatches: () => [file],
      });
      assert.equal(projection.oldSource.equals(source), true);
      assert.equal(projection.newSource.equals(source), true);
    } finally {
      original.dispose();
      target.dispose();
    }
  });

  it("cancels obsolete cooperative conflict analysis without publishing its markers", async (testContext) => {
    lumine.config.set("editor.tabType", "soft");
    const editor = lumine.workspace.buildTextEditor();
    editor.setGrammar(lumine.grammars.grammarForId("text.plain"));
    editor.setText("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n" + "\n".repeat(200000));
    const createdLayers = [];
    const addLayer = editor.addMarkerLayer.bind(editor);
    testContext.mock.method(editor, "addMarkerLayer", (...args) => {
      const layer = addLayer(...args);
      createdLayers.push(layer);
      return layer;
    });
    const controller = createViewModel(EditorConflictController, {
      editor,
      isRebase: false,
      resolutionProgress: { reportBufferMarkerCount() {}, clearBuffer() {} },
      refreshResolutionProgress() {},
    });
    controller.updateState = (update) =>
      Object.assign(
        controller.state,
        typeof update === "function" ? update(controller.state) : update,
      );
    controller.didMount();
    const pending = controller.parsePromise;
    try {
      editor.setText("new source without conflicts\n");
      controller.reparseConflicts();
      await pending;
      assert.equal(controller.state.conflicts.size, 0);
      assert.equal(controller.layer.getMarkerCount(), 0);
      assert.deepEqual(
        createdLayers.filter((layer) => !layer.isDestroyed()),
        [controller.layer],
      );
    } finally {
      controller.willDestroy();
      editor.destroy();
    }
  });

  it("rejects an oversized string patch before reading source chunks", (testContext) => {
    const source = giantSource(),
      buffer = new TextBuffer({ text: source });
    const region = new Addition({ getRange: () => new Range([0, 0], [0, source.length]) });
    const chunks = testContext.mock.method(Object.getPrototypeOf(source), "chunks", () => {
      throw new Error("Must preflight before formatting");
    });
    try {
      assert.throws(
        () => region.toStringIn(buffer),
        (error) => error instanceof Error && /Git transport budget/.test(error.message),
      );
      assert.equal(chunks.mock.callCount(), 0);
    } finally {
      buffer.destroy();
    }
  });

  it("builds a selected-hunk model without materializing a giant source row", (testContext) => {
    const source = giantSource();
    const patch = buildMultiFilePatch([
      {
        status: "modified",
        oldPath: "file.txt",
        newPath: "file.txt",
        oldMode: "100644",
        newMode: "100644",
        hunks: [
          {
            oldStartLine: 1,
            oldLineCount: 1,
            newStartLine: 1,
            newLineCount: 1,
            heading: "",
            lines: ["-old", "+new"],
          },
        ],
      },
    ]);
    let staged;
    try {
      patch.getBuffer().setTextInRange(
        [
          [0, 0],
          [0, 3],
        ],
        source,
      );
      testContext.mock.method(patch.getBuffer(), "getTextInRange", () => {
        throw new Error("Whole selected-hunk text");
      });
      staged = patch.getStagePatchForLines(new Set([0, 1]));
      assert.equal(staged.getBuffer().lineLengthForRow(0), source.length);
      assert.throws(
        () => staged.toString(),
        (error) => error instanceof Error && /Git transport budget/.test(error.message),
      );
    } finally {
      staged?.dispose();
      patch.dispose();
    }
  });

  it("measures and serializes symbolic-link patch bytes without changing the legacy patch", () => {
    const patch = buildMultiFilePatch([
      {
        status: "added",
        oldPath: null,
        newPath: "link",
        oldMode: null,
        newMode: "120000",
        hunks: [
          {
            oldStartLine: 0,
            oldLineCount: 0,
            newStartLine: 1,
            newLineCount: 1,
            heading: "",
            lines: ["+target", "\\ No newline at end of file"],
          },
        ],
      },
    ]);
    try {
      const file = patch.getFilePatches()[0],
        text = file.toStringIn(patch.getBuffer());
      assert.equal(file.getTextLengthIn(patch.getBuffer()), text.length);
      assert.ok(text.includes("new file mode 120000"));
      assert.ok(text.includes("+target\n\\ No newline at end of file\n"));
      assert.equal(patch.toString(), text + "\n");
    } finally {
      patch.dispose();
    }
  });

  it("counts a conflict whose single body line exceeds the native string limit", async () => {
    const chunk = "x".repeat(32768),
      repetitions = Math.ceil((constants.MAX_STRING_LENGTH + 1) / chunk.length);
    const chunks = async function* () {
      yield "<<<<<<< HEAD\r\n";
      for (let index = 0; index < repetitions; index++) yield chunk;
      yield "\r\n=======\r\ntheirs\r\n>>>>>>> branch";
    };
    assert.equal(await Conflict.countFromStream(Readable.from(chunks())), 1);
  });

  it("retains huge commit drafts while refusing string protocol materialization", () => {
    const source = giantSource();
    assert.equal(hasMessageContent(source), false);
    assert.throws(
      () => commitText(source),
      (error) => error instanceof Error && /commit messages exceed/i.test(error.message),
    );
    assert.equal(hasMessageContent(textSource("# comment\r\n\t😀\r\n")), true);
    assert.equal(hasMessageContent(textSource("# comment\r\n \t\r\n")), false);
  });
});

describe("bounded Git file reads", () => {
  let directory, root;
  beforeEach(async () => {
    root = await fs.realpath(os.tmpdir());
    directory = await fs.realpath(await fs.mkdtemp(path.join(root, "git-source-budget-")));
  });
  afterEach(async () => {
    const relative = path.relative(root, await fs.realpath(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe scratch path");
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  it("finds unresolved markers beyond the old eight-megabyte scan limit", async () => {
    const filePath = path.join(directory, "conflict.txt");
    await fs.writeFile(filePath, "x".repeat(9 * 1024 * 1024) + "\n<<<<<<< HEAD\n");
    const repository = Object.create(Repository.prototype);
    repository.getWorkingDirectoryPath = () => directory;
    assert.equal(await repository.pathHasMergeMarkers("conflict.txt"), true);
  });

  it("checks file size before read and detects growth beyond a captured stat", async (testContext) => {
    const filePath = path.join(directory, "input.txt");
    await fs.writeFile(filePath, "😀\r\n".repeat(20));
    await assert.rejects(readFileBounded(filePath, { maxBytes: 32 }), {
      code: "ERR_GIT_DIFF_TOO_LARGE",
    });
    const open = fs.open.bind(fs);
    testContext.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      const statResult = { size: 0 };
      testContext.mock.method(handle, "stat", async () => statResult);
      return handle;
    });
    await assert.rejects(readFileBounded(filePath, { maxBytes: 32 }), {
      code: "ERR_GIT_DIFF_TOO_LARGE",
    });
    assert.equal(
      await readFileBounded(filePath, { maxBytes: 1024, encoding: "utf8" }),
      "😀\r\n".repeat(20),
    );
  });
});
