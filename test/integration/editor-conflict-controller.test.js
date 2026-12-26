import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { createViewModel } from "../helpers/etch.js";

import EditorConflictController from "../../lib/controllers/editor-conflict-controller.js";
import { BASE } from "../../lib/models/conflicts/source.js";
import { TextBuffer } from "lumine";

class TestPoint {
  constructor(value) {
    this.value = value;
  }

  compare(other) {
    return this.value - other.value;
  }

  isLessThan(other) {
    return this.compare(other) < 0;
  }
}

describe("EditorConflictController", () => {
  it("clears conflict analysis for None and resumes when a grammar returns", async (t) => {
    const pkg = await lumine.packages.activatePackage("language-text");
    await pkg.resourceLoadPromise;
    const editor = lumine.workspace.buildTextEditor();
    const grammar = lumine.grammars.grammarForId("text.plain");
    editor.setGrammar(grammar);
    editor.setText("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n");
    const resolutionProgress = {
      reportBufferMarkerCount: t.mock.fn(),
      clearBuffer: t.mock.fn(),
    };
    const controller = createViewModel(EditorConflictController, {
      editor,
      isRebase: false,
      resolutionProgress,
      refreshResolutionProgress() {},
    });
    controller.updateState = (state) => {
      Object.assign(controller.state, state);
      controller.updateMarkerCount();
    };
    controller.didMount();
    try {
      assert.equal(controller.state.conflicts.size, 1);
      const scan = t.mock.method(editor.getBuffer(), "getTextSnapshotInRange");
      resolutionProgress.reportBufferMarkerCount.mock.resetCalls();
      editor.setGrammar(lumine.grammars.nullGrammar);
      assert.ok(controller.state.conflicts.size === 0);
      assert.ok(controller.layer.getMarkerCount() === 0);
      assert.ok(resolutionProgress.clearBuffer.mock.callCount() > 0);
      assert.equal(resolutionProgress.reportBufferMarkerCount.mock.callCount(), 0);
      assert.equal(scan.mock.callCount(), 0);
      editor.setGrammar(grammar);
      assert.ok(scan.mock.callCount() > 0);
      assert.equal(controller.state.conflicts.size, 1);
    } finally {
      controller.willDestroy();
      editor.destroy();
    }
  });

  it("owns a private marker layer and scopes commands to its editor element", (t) => {
    const layer = {
      clear: t.mock.fn(),
      destroy: t.mock.fn(),
    };
    const element = document.createElement("lumine-text-editor");
    const buffer = new TextBuffer();
    const editor = {
      addMarkerLayer: t.mock.fn(
        ((value) => () => {
          return value;
        })(layer),
      ),
      getElement: () => element,
      getBuffer: () => buffer,
      getPath: () => "conflicted.txt",
      getFileState: () => "unmodified",
    };
    const resolutionProgress = {
      reportBufferMarkerCount: t.mock.fn(),
      clearBuffer: t.mock.fn(),
    };
    const refreshResolutionProgress = t.mock.fn();

    const controller = createViewModel(EditorConflictController, {
      editor,
      isRebase: false,
      resolutionProgress,
      refreshResolutionProgress,
    });

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        editor.addMarkerLayer.mock.calls,
        [
          {
            maintainHistory: true,
            persistent: false,
          },
        ],
      ),
    );
    assert.equal(controller.commandTarget, element);

    controller.willDestroy();
    buffer.destroy();
    assert.ok(layer.destroy.mock.callCount() > 0);
    assert.ok(
      resolutionProgress.clearBuffer.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["conflicted.txt"]),
      ),
    );
  });

  it("finds a conflict when the cursor is exactly at its starting position", () => {
    const start = new TestPoint(10);
    const end = new TestPoint(20);
    const side = {};
    const conflict = {
      getRange: () => ({ start, end }),
      includesPoint: (point) => point.compare(start) >= 0 && point.compare(end) < 0,
      getSideContaining: () => side,
    };
    const controller = Object.create(EditorConflictController.prototype);
    controller.props = {
      editor: { getCursorBufferPositions: () => [new TestPoint(10)] },
    };
    controller.state = { conflicts: new Set([conflict]) };

    assert.deepEqual(controller.getCurrentConflicts(), [{ conflict, sides: new Set([side]) }]);
  });

  it("ignores a base resolution command when the conflict has no base side", (t) => {
    const controller = Object.create(EditorConflictController.prototype);
    controller.props = { editor: { transact: t.mock.fn() } };
    const conflict = { getSide: () => undefined };

    assert.equal(controller.resolveAsSequence(conflict, [BASE]), false);
    assert.equal(controller.props.editor.transact.mock.callCount(), 0);
  });

  it("keeps dismissed conflicts in the unresolved marker count", (t) => {
    const conflict = { isResolved: () => false };
    const reportBufferMarkerCount = t.mock.fn();
    const controller = Object.create(EditorConflictController.prototype);
    controller.props = {
      editor: { getPath: () => "conflicted.txt", getFileState: () => "unmodified" },
      resolutionProgress: { reportBufferMarkerCount },
    };
    controller.state = {
      conflicts: new Set([conflict]),
      dismissedConflicts: new Set(),
    };
    controller.updateState = (updater) => {
      controller.state = { ...controller.state, ...updater(controller.state) };
    };

    controller.dismissConflicts([conflict]);
    controller.updateMarkerCount();

    assert.equal(controller.state.dismissedConflicts.has(conflict), true);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        reportBufferMarkerCount.mock.calls,
        [
          "conflicted.txt",
          1,
          {
            modified: false,
          },
        ],
      ),
    );
  });
});
