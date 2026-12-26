import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { ListViewport } from "lumine";
import { createViewModel } from "../helpers/etch.js";

import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import StagingView from "../../lib/views/staging-view.js";

const disposable = () => ({ dispose() {} });

function selectionFor(listKey, headItem) {
  return {
    getActiveListKey: () => listKey,
    listKeyForItem: () => listKey,
    getHeadItem: () => headItem,
  };
}

function populatedProps() {
  return {
    workingDirectoryPath: "C:\\repo",
    unstagedChanges: [{ filePath: "a.txt" }],
    stagedChanges: [],
    mergeConflicts: [],
  };
}

function buildPatchView(t, selectionMode) {
  const callbacks = {};
  const multiFilePatch = {
    getBufferRowForDiffPosition: t.mock.fn(() => 12),
    getMaxSelectionIndex: t.mock.fn(() => 3),
  };
  const view = createViewModel(MultiFilePatchView, {
    multiFilePatch,
    onWillUpdatePatch(callback) {
      callbacks.willUpdate = callback;
      return disposable();
    },
    onDidUpdatePatch(callback) {
      callbacks.didUpdate = callback;
      return disposable();
    },
    selectedRows: new Set([7]),
    selectionMode,
  });
  const element = {
    getComponent: () => component,
    getScrollLeft: t.mock.fn(() => 25),
    getScrollTop: t.mock.fn(() => 125),
    setScrollLeft: t.mock.fn(),
    setScrollTop: t.mock.fn(),
  };
  const component = { setScrollAnchor: t.mock.fn() };
  const editor = {
    getElement: () => element,
    scrollToBufferPosition: t.mock.fn(),
    setCursorBufferPosition: t.mock.fn(),
    setSelectedBufferRange: t.mock.fn(),
    setSelectedBufferRanges: t.mock.fn(),
    isSoftWrapped: () => true,
    isDestroyed: () => false,
  };
  view.refEditor.setter(editor);
  t.mock.method(view, "didChangeSelectedRows", () => {});

  return { callbacks, editor, element, multiFilePatch, view };
}

describe("scroll behavior", () => {
  describe("StagingView", () => {
    function transition(t, from, to, before, after) {
      const currentItem = { filePath: after };
      const props = populatedProps();
      const view = Object.create(StagingView.prototype);
      view.props = props;
      view.state = { selection: selectionFor(to, currentItem) };
      const reveal = t.mock.fn();
      view.lists = new Map([[to, { reveal, element: document.createElement("div") }]]);
      view.didUpdate(props, { selection: selectionFor(from, { filePath: before }) });
      return { reveal, currentItem };
    }

    it("does not reveal the same logical item again after a list refresh", (t) => {
      assert.equal(
        transition(t, "unstaged", "unstaged", "same.txt", "same.txt").reveal.mock.callCount(),
        0,
      );
    });

    it("reveals a newly selected item in the owning window", (t) => {
      const { reveal, currentItem } = transition(
        t,
        "unstaged",
        "unstaged",
        "before.txt",
        "after.txt",
      );
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[currentItem]],
      );
    });

    it("reveals the same file when selection moves to a different staging list", (t) => {
      const { reveal, currentItem } = transition(t, "unstaged", "staged", "same.txt", "same.txt");
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[currentItem]],
      );
    });

    it("reveals a distant row at the nearest edge without browser scrollIntoView helpers", (t) => {
      const port = document.createElement("div");
      port.style.cssText = "height:100px;width:220px;overflow:auto";
      globalThis.attachToDOM(port);
      const viewport = new ListViewport(port, port, {
        estimate: 20,
        mount() {
          const row = document.createElement("div");
          row.style.height = "20px";
          row.scrollIntoViewIfNeeded = undefined;
          row.scrollIntoView = t.mock.fn();
          return row;
        },
      });
      try {
        viewport.setItems(Array.from({ length: 2000 }, (_, i) => i));
        const row = viewport.reveal(1000);
        assert.equal(port.scrollTop, 19920);
        assert.equal(row.scrollIntoView.mock.callCount(), 0);
        viewport.reveal(999);
        assert.equal(port.scrollTop, 19920);
        viewport.reveal(3);
        assert.equal(port.scrollTop, 60);
      } finally {
        viewport.dispose();
        port.remove();
      }
    });
  });

  describe("MultiFilePatchView", () => {
    const views = [];

    afterEach(() => {
      while (views.length > 0) {
        const view = views.pop();
        view.fullWidthHeaders.dispose();
        view.subs.dispose();
      }
    });

    it("restores a line selection without overriding the saved viewport", (t) => {
      const { callbacks, editor, element, multiFilePatch, view } = buildPatchView(t, "line");
      views.push(view);
      const nextRange = [
        [8, 0],
        [8, Infinity],
      ];
      const nextPatch = {
        getBuffer: () => ({ isEmpty: () => false }),
        getSelectionRangeForIndex: t.mock.fn(
          ((value) => () => {
            return value;
          })(nextRange),
        ),
      };

      callbacks.willUpdate();
      callbacks.didUpdate(nextPatch);

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          multiFilePatch.getMaxSelectionIndex.mock.calls,
          [view.props.selectedRows],
        ),
      );
      assert.deepEqual(
        editor.setSelectedBufferRange.mock.calls.map((call) => call.arguments),
        [
          [
            nextRange,
            {
              autoscroll: false,
            },
          ],
        ],
      );
      assert.deepEqual(
        element.setScrollTop.mock.calls.map((call) => call.arguments),
        [[125]],
      );
      assert.deepEqual(
        element.setScrollLeft.mock.calls.map((call) => call.arguments),
        [[25]],
      );
    });

    it("restores a hunk selection without overriding the saved viewport", (t) => {
      const { callbacks, editor, view } = buildPatchView(t, "hunk");
      views.push(view);
      const nextRange = [
        [8, 0],
        [8, Infinity],
      ];
      const hunkRange = [
        [7, 0],
        [9, 0],
      ];
      const hunk = { getRange: () => hunkRange };
      const nextPatch = {
        getBuffer: () => ({ isEmpty: () => false }),
        getHunkAt: t.mock.fn(
          ((value) => () => {
            return value;
          })(hunk),
        ),
        getSelectionRangeForIndex: t.mock.fn(
          ((value) => () => {
            return value;
          })(nextRange),
        ),
      };

      callbacks.willUpdate();
      callbacks.didUpdate(nextPatch);

      assert.deepEqual(
        editor.setSelectedBufferRanges.mock.calls.map((call) => call.arguments),
        [
          [
            [hunkRange],
            {
              autoscroll: false,
            },
          ],
        ],
      );
    });

    it("resets the viewport when a refresh collapses all diff content", (t) => {
      const { callbacks, element, view } = buildPatchView(t, "hunk");
      views.push(view);
      const nextPatch = {
        getBuffer: () => ({ isEmpty: () => true }),
        getHunkAt: t.mock.fn(() => undefined),
        getSelectionRangeForIndex: t.mock.fn(
          ((value) => () => {
            return value;
          })([
            [0, 0],
            [0, 0],
          ]),
        ),
      };

      callbacks.willUpdate();
      callbacks.didUpdate(nextPatch);

      assert.deepEqual(
        element.setScrollTop.mock.calls.map((call) => call.arguments),
        [[0]],
      );
      assert.deepEqual(
        element.setScrollLeft.mock.calls.map((call) => call.arguments),
        [[0]],
      );
    });

    it("waits for refreshed patch props before synchronizing selected rows", (t) => {
      const { callbacks, view } = buildPatchView(t, "line");
      views.push(view);
      const previousProps = view.props;
      const nextPatch = {
        getBuffer: () => ({ isEmpty: () => false }),
        getSelectionRangeForIndex: t.mock.fn(
          ((value) => () => {
            return value;
          })([
            [8, 0],
            [8, Infinity],
          ]),
        ),
      };

      callbacks.willUpdate();
      callbacks.didUpdate(nextPatch);

      assert.equal(view.didChangeSelectedRows.mock.callCount(), 0);

      view.didUpdate(previousProps);
      assert.equal(view.didChangeSelectedRows.mock.callCount(), 0);
      assert.equal(view.nextSelectionMode, "line");

      const unrelatedProps = { ...previousProps, multiFilePatch: {} };
      view.props = unrelatedProps;
      view.didUpdate(previousProps);
      assert.equal(view.didChangeSelectedRows.mock.callCount(), 0);
      assert.equal(view.nextSelectionMode, "line");

      view.props = { ...unrelatedProps, multiFilePatch: nextPatch };
      view.didUpdate(unrelatedProps);

      assert.equal(view.didChangeSelectedRows.mock.callCount(), 1);
      assert.equal(view.nextSelectionMode, null);
      assert.equal(view.pendingViewport, null);
    });

    it("keeps an explicit zone scroll authoritative when jumping to a file", (t) => {
      const { editor, multiFilePatch, view } = buildPatchView(t, "hunk");
      views.push(view);

      const order = [];
      editor.setCursorBufferPosition.mock.mockImplementation(() => order.push("cursor"));
      editor.scrollToBufferPosition.mock.mockImplementation(() => order.push("scroll"));
      view.scrollToFile({ changedFilePath: "file.txt", changedFilePosition: 4 });

      assert.deepEqual(
        multiFilePatch.getBufferRowForDiffPosition.mock.calls.map((call) => call.arguments),
        [["file.txt", 4]],
      );
      assert.deepEqual(
        editor.setCursorBufferPosition.mock.calls.map((call) => call.arguments),
        [[{ row: 12, column: 0 }, { autoscroll: false }]],
      );
      assert.deepEqual(
        editor.scrollToBufferPosition.mock.calls.map((call) => call.arguments),
        [[{ row: 12, column: 0 }, { mode: "zone" }]],
      );
      assert.deepEqual(order, ["cursor", "scroll"]);
    });

    it("reveals hunk selection once using its requested navigation mode", (t) => {
      const { view } = buildPatchView(t, "hunk");
      views.push(view);
      const editor = lumine.workspace.buildTextEditor();
      editor.setText(Array.from({ length: 100 }, (_, index) => `row ${index}`).join("\n"));
      view.refEditor.setter(editor);
      const range = [
        [4, 0],
        [80, 0],
      ];
      const requested = t.mock.fn();
      const subscription = editor.onDidRequestAutoscroll(requested);
      try {
        for (const reversed of [false, true]) {
          requested.mock.resetCalls();
          view.setCanonicalSelectionRanges([range], { mode: "zone", reversed });
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), range);
          assert.equal(requested.mock.callCount(), 1);
          const request = requested.mock.calls.at(-1).arguments[0];
          assert.deepEqual(request.screenRange, editor.getLastSelection().getScreenRange());
          assert.deepEqual(request.options.mode, editor.getScrollZone());
          assert.equal(request.options.reversed, reversed);
        }
      } finally {
        subscription.dispose();
        editor.destroy();
      }
    });
  });
});
