/** @babel */
/** @jsx h */
import { describe, beforeEach, it } from "node:test";
import assert from "node:assert/strict";

import { h, flushViews, createViewHost, cloneVNode, childrenOf, View } from "../helpers/etch.js";
import { buildFilePatch } from "../../lib/models/patch/index.js";
import MultiFilePatchView from "../../lib/views/multi-file-patch-view.js";
import LumineTextEditor from "../../lib/lumine/lumine-text-editor.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { useDeterministicWordDiffClock } from "../helpers/word-diff-clock.js";

function buildReplacement(oldText, newText, options) {
  return buildFilePatch(
    [
      {
        oldPath: "example.tex",
        newPath: "example.tex",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        hunks: [
          {
            oldStartLine: 1,
            oldLineCount: 1,
            newStartLine: 1,
            newLineCount: 1,
            heading: "",
            lines: [
              { kind: "deleted", text: oldText },
              { kind: "added", text: newText },
            ],
          },
        ],
      },
    ],
    options,
  );
}

function renderWordLayers(multiFilePatch) {
  const view = Object.create(MultiFilePatchView.prototype);
  view.props = { multiFilePatch };
  return childrenOf(view.renderWordDiffDecorations());
}

function rangesFromBufferLayer(layer) {
  return layer.getMarkers().map((marker) => marker.getRange().serialize());
}

function rangesFromDisplayLayer(layer) {
  return layer.getMarkers().map((marker) => marker.getBufferRange().serialize());
}

function expectWordMarkerOptions(layer) {
  for (const marker of layer.getMarkers()) {
    assert.equal(marker.getInvalidationStrategy(), "never");
    assert.equal(marker.isExclusive(), true);
  }
}

class WordDiffEditor extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  render() {
    const { multiFilePatch, refDeletionLayer, refAdditionLayer } = this.props;
    const view = Object.create(MultiFilePatchView.prototype);
    view.props = { multiFilePatch };
    const [deletionDecoration, additionDecoration] = childrenOf(view.renderWordDiffDecorations());

    return (
      <LumineTextEditor buffer={multiFilePatch.getBuffer()} readOnly={true} softWrapped={true}>
        {deletionDecoration &&
          cloneVNode(deletionDecoration, { handleLayer: refDeletionLayer.setter })}
        {additionDecoration &&
          cloneVNode(additionDecoration, { handleLayer: refAdditionLayer.setter })}
      </LumineTextEditor>
    );
  }
}

describe("word diff decorations", () => {
  beforeEach(() => useDeterministicWordDiffClock());

  it("preserves each side's columns when unchanged words have different spacing", () => {
    const patch = buildReplacement("foo    bar old", "foo bar new");
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), [
      [
        [0, 11],
        [0, 14],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, 8],
        [1, 11],
      ],
    ]);
  });

  it("accounts for leading and trailing whitespace without highlighting pure indentation changes", () => {
    const patch = buildReplacement("   foo old   ", " foo new ");
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), [
      [
        [0, 7],
        [0, 13],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, 5],
        [1, 9],
      ],
    ]);
  });

  it("uses UTF-16 columns after an emoji and unequal tab or space runs", () => {
    const patch = buildReplacement("😀\tfoo = 1;", "😀  foo = 2;");
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), [
      [
        [0, 9],
        [0, 10],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, 10],
        [1, 11],
      ],
    ]);
  });

  it("keeps whitespace-only replacements out of the inline marker layers", () => {
    for (const [oldText, newText] of [
      ["  foo\tbar  ", "foo  bar"],
      ["   ", "\t"],
    ]) {
      const patch = buildReplacement(oldText, newText);
      assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), []);
      assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), []);
    }
  });

  it("highlights only the changed digits", () => {
    const oldText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.946$";
    const newText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.950$";
    const patch = buildReplacement(oldText, newText);
    const [deletedDecoration, addedDecoration] = renderWordLayers(patch);
    const deletedLayer = patch.getWordDeletionLayer();
    const addedLayer = patch.getWordAdditionLayer();

    assert.deepEqual(rangesFromBufferLayer(deletedLayer), [
      [
        [0, 51],
        [0, 54],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(addedLayer), [
      [
        [1, 51],
        [1, 54],
      ],
    ]);
    assert.equal(deletedDecoration.props.external, deletedLayer);
    assert.equal(addedDecoration.props.external, addedLayer);
  });

  it("highlights an appended suffix only on the added line", () => {
    const oldText = "\\par\\addvspace{\\medskipamount} PN-EN~15528~\\cite{pn-en_15528:2015}";
    const newText = `${oldText} + Id-16-A1 v2.0~\\cite{rym_kol_id16_a1-2.0}`;
    const patch = buildReplacement(oldText, newText);
    const [deletedDecoration, addedDecoration] = renderWordLayers(patch);

    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), []);
    // diffWords used to assign the appended space to the unchanged prefix.
    // Its actual column belongs to the added suffix on this side.
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, oldText.length],
        [1, 109],
      ],
    ]);
    assert.equal(deletedDecoration.props.external, patch.getWordDeletionLayer());
    assert.equal(addedDecoration.props.external, patch.getWordAdditionLayer());
  });

  it("populates word markers on a derived staging patch", () => {
    const oldText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.946$";
    const newText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.950$";
    const patch = buildReplacement(oldText, newText);
    const [hunk] = patch.getFilePatches()[0].getHunks();
    const stagePatch = patch.getStagePatchForHunk(hunk);

    assert.deepEqual(rangesFromBufferLayer(stagePatch.getWordDeletionLayer()), [
      [
        [0, 51],
        [0, 54],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(stagePatch.getWordAdditionLayer()), [
      [
        [1, 51],
        [1, 54],
      ],
    ]);
  });

  it("moves word markers with a collapsed file patch", () => {
    const oldText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.946$";
    const newText = "$\\displaystyle {\\eta}=\\dfrac{{J}_{Ed}}{{f}_{yd}}=0.950$";
    const patch = buildReplacement(oldText, newText, { largeDiffThreshold: 0 });
    const [filePatch] = patch.getFilePatches();

    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), []);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), []);

    patch.expandFilePatch(filePatch);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), [
      [
        [0, 51],
        [0, 54],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, 51],
        [1, 54],
      ],
    ]);
    expectWordMarkerOptions(patch.getWordDeletionLayer());
    expectWordMarkerOptions(patch.getWordAdditionLayer());

    patch.collapseFilePatch(filePatch);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), []);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), []);

    patch.expandFilePatch(filePatch);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordDeletionLayer()), [
      [
        [0, 51],
        [0, 54],
      ],
    ]);
    assert.deepEqual(rangesFromBufferLayer(patch.getWordAdditionLayer()), [
      [
        [1, 51],
        [1, 54],
      ],
    ]);
    expectWordMarkerOptions(patch.getWordDeletionLayer());
    expectWordMarkerOptions(patch.getWordAdditionLayer());
  });

  it("updates mounted word markers when a reused patch buffer is refreshed", async () => {
    const oldText =
      "$\\displaystyle {{\\alpha}}_{ult}=\\dfrac{246.7\\,\\mathrm{MPa}}{81.7\\,\\mathrm{MPa}}=3.020$";
    const initialPatch = buildReplacement(oldText, oldText);
    const intermediatePatch = buildReplacement(oldText, oldText.replace("\\dfrac", "\\tfrac"));
    const nextPatch = buildReplacement(
      oldText,
      "$\\displaystyle {{\\alpha}}_{ult}=\\dfrac{246.7\\,\\mathrm{MPa}}{70.4\\,\\mathrm{MPa}}=3.506$",
    );
    for (const patch of [intermediatePatch, nextPatch]) {
      assert.equal(patch.getWordDiffStats().detailedPairs, 1);
      assert.ok(patch.getWordDiffStats().omittedPairs === 0);
    }
    const container = document.createElement("div");
    const root = createViewHost(container);
    const refDeletionLayer = new RefHolder();
    const refAdditionLayer = new RefHolder();
    const retainedBuffers = [
      initialPatch.getBuffer(),
      intermediatePatch.getBuffer(),
      nextPatch.getBuffer(),
    ];
    document.body.appendChild(container);

    try {
      await flushViews(async () => {
        root.update(
          <WordDiffEditor
            multiFilePatch={initialPatch}
            refDeletionLayer={refDeletionLayer}
            refAdditionLayer={refAdditionLayer}
          />,
        );
      });

      const deletionLayer = refDeletionLayer.get();
      const additionLayer = refAdditionLayer.get();
      assert.equal(deletionLayer.id, initialPatch.getWordDeletionLayer().id);
      assert.equal(additionLayer.id, initialPatch.getWordAdditionLayer().id);
      assert.deepEqual(rangesFromDisplayLayer(deletionLayer), []);
      assert.deepEqual(rangesFromDisplayLayer(additionLayer), []);

      await flushViews(async () => {
        intermediatePatch.adoptBuffer(initialPatch.getPatchBuffer());
      });

      assert.deepEqual(rangesFromDisplayLayer(deletionLayer), [
        [
          [0, 33],
          [0, 38],
        ],
      ]);
      assert.deepEqual(rangesFromDisplayLayer(additionLayer), [
        [
          [1, 33],
          [1, 38],
        ],
      ]);

      await flushViews(async () => {
        nextPatch.adoptBuffer(initialPatch.getPatchBuffer());
      });

      expectWordMarkerOptions(nextPatch.getWordDeletionLayer());
      expectWordMarkerOptions(nextPatch.getWordAdditionLayer());

      assert.deepEqual(rangesFromDisplayLayer(deletionLayer), [
        [
          [0, 60],
          [0, 62],
        ],
        [
          [0, 63],
          [0, 64],
        ],
        [
          [0, 82],
          [0, 85],
        ],
      ]);
      assert.deepEqual(rangesFromDisplayLayer(additionLayer), [
        [
          [1, 60],
          [1, 62],
        ],
        [
          [1, 63],
          [1, 64],
        ],
        [
          [1, 82],
          [1, 85],
        ],
      ]);
    } finally {
      await flushViews(async () => root.destroy());
      container.remove();
      retainedBuffers.forEach((buffer) => buffer.release());
    }
  });
});
