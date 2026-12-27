import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import path from "node:path";
import { Emitter } from "lumine";
import { normalEditorScheduling, paintOpportunity } from "./helpers/pipeline.js";

// Run explicitly in the Lumine test renderer with this package's checkout.
// Exercise the same mounted editor for sparse and dense repository refreshes.
const require = createRequire(import.meta.url);
const pairs = 2400;
const samples = 5;
const middle = pairs / 2;
const name = "example.txt";
const targetRow = 3 * middle + 2;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

function updatedLine(index, version) {
  return `const item_${index} = new_${index}_${version};`;
}

function fixture(version, sparse = false) {
  const lines = [];
  for (let i = 0; i < pairs; i++) {
    lines.push(
      { kind: "context", text: `// context ${i}` },
      { kind: "deleted", text: `const item_${i} = old_${i};` },
      { kind: "added", text: updatedLine(i, sparse && i !== middle ? version - 1 : version) },
    );
  }
  return {
    oldPath: name,
    newPath: name,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [{ oldStart: 1, newStart: 1, oldLines: 2 * pairs, newLines: 2 * pairs, lines }],
  };
}

test("publish alternating changes in an open Git diff", { timeout: 120000 }, async (t) => {
  const checkout = path.resolve(import.meta.dirname, "..");
  await lumine.packages.activatePackage("language-text");
  if (lumine.packages.isPackageLoaded("git-panel"))
    await lumine.packages.unloadPackage("git-panel");
  const pack = lumine.packages.loadPackage(checkout);
  let result;
  try {
    assert.equal(realpathSync(pack.path), realpathSync(checkout));
    await lumine.packages.activatePackage(pack.name);
    result = await measure(checkout, t);
  } finally {
    await lumine.packages.unloadPackage(pack.name);
  }
  console.log("LUMINE_PERF=" + JSON.stringify(result));
});

async function measure(checkout, t) {
  const Present = require("../lib/models/repository-states/present.js").default;
  const PatchContainer = require("../lib/containers/patch-container.js").default;
  const PatchDocument = require("../lib/models/patch-document.js").default;

  const restore = normalEditorScheduling();
  const events = new Emitter();
  const host = document.createElement("div");
  host.style.cssText = "display:flex;width:950px;height:340px;overflow:auto";
  globalThis.attachToDOM(host);
  let snapshot = fixture(0),
    ready,
    view,
    model,
    anchor;
  // Only the Git read is synthetic. The repository cache builds the model
  // with the normal single-file limit and bounded intraline highlighting.
  const repository = {
    emitter: events,
    getWorkingDirectoryPath: () => checkout,
    getMergeMessage: async () => null,
    git: {
      fetchCommitMessageTemplate: async () => null,
      getDiffsForFilePath: async () => [snapshot],
    },
    isLoading: () => false,
    onDidUpdate: (callback) => events.on("did-update", callback),
    getFilePatchForPath: async (...args) => {
      const result = await model.getFilePatchForPath(...args);
      ready = performance.now();
      return result;
    },
    isPartiallyStaged: () => false,
    hasDiscardHistory: () => false,
  };
  try {
    model = new Present(repository);
    repository.state = model;
    view = new PatchContainer({
      repository,
      document: PatchDocument.file(checkout, name, "unstaged"),
      surface: () => {},
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
    });
    host.appendChild(view.element);
    lumine.views.performDocumentUpdate();
    const observer = view.refObserveModel.get().modelObserver;
    await observer.getLastModelDataRefreshPromise();
    await paintOpportunity();
    const element = host.querySelector("lumine-text-editor");
    assert.equal(element.isUpdatedSynchronously(), false);
    const editor = element.getModel();
    const buffer = editor.getBuffer();
    assert.equal(buffer.getLineCount(), pairs * 3);
    anchor = buffer.markRange([
      [targetRow - 2, 0],
      [targetRow - 2, 5],
    ]);
    editor.setCursorBufferPosition([targetRow - 2, 1], { autoscroll: false });
    element.setScrollTop(editor.getLineHeightInPixels() * (targetRow - 5));
    await paintOpportunity();
    const top = element.getScrollTop();
    assert.ok(top > 0);
    const metrics = { maxFrameGapMs: 0 };
    const runs = { sparse: [], dense: [] };
    // Repository construction precedes publication. Measure just the live
    // editor's text replacement within publication, excluding the new model.
    const setTextViaDiff = buffer.setTextViaDiff;
    let diff = 0;
    const timed = t.mock.method(buffer, "setTextViaDiff", function (...args) {
      const start = performance.now();
      try {
        return setTextViaDiff.apply(this, args);
      } finally {
        diff += performance.now() - start;
      }
    });
    let version = 0;
    for (let trial = 0; trial < samples; trial++) {
      for (const kind of ["sparse", "dense"]) {
        snapshot = fixture(++version, kind === "sparse");
        const previous = view.lastMultiFilePatch;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        diff = 0;
        const start = performance.now();
        let last = start,
          frame;
        const tick = () => {
          const time = performance.now();
          metrics.maxFrameGapMs = Math.max(metrics.maxFrameGapMs, time - last);
          last = time;
          frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        try {
          model.cache.clear();
          events.emit("did-update");
          assert.equal(view.lastMultiFilePatch, previous);
          assert.equal(buffer.lineForRow(targetRow), updatedLine(middle, version - 1));
          await observer.getLastModelDataRefreshPromise();
          // Publication is complete before the browser updates the visible lines.
          const publish = performance.now() - ready;
          const updated = element.getNextUpdatePromise();
          element.getComponent().scheduleUpdate();
          await updated;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const elapsed = performance.now() - start;
          runs[kind].push({ model: ready - start, diff, publish, elapsed });
        } finally {
          cancelAnimationFrame(frame);
          timed.mock.resetCalls();
        }
        assert.equal(editor.getBuffer(), buffer);
        assert.notEqual(view.lastMultiFilePatch, previous);
        assert.equal(view.lastMultiFilePatch.getBuffer(), buffer);
        assert.ok(anchor.isValid());
        assert.equal(anchor.getStartPosition().row, targetRow - 2);
        assert.equal(buffer.lineForRow(targetRow), updatedLine(middle, version));
        assert.equal(buffer.lineForRow(2), updatedLine(0, version - (kind === "sparse" ? 1 : 0)));
        assert.ok(Math.abs(element.getScrollTop() - top) < 1);
        assert.ok(
          element
            .querySelector(`.lines .line[data-screen-row="${targetRow}"]`)
            .textContent.includes(updatedLine(middle, version)),
        );
      }
    }
    for (const [kind, rows] of Object.entries(runs)) {
      metrics[kind + "ModelMs"] = median(rows.map((sample) => sample.model));
      metrics[kind + "SetTextViaDiffMs"] = median(rows.map((sample) => sample.diff));
      metrics[kind + "PublishMs"] = median(rows.map((sample) => sample.publish));
      metrics[kind + "FrameMs"] = median(rows.map((sample) => sample.elapsed));
    }
    for (const [key, value] of Object.entries(metrics)) {
      assert.ok(Number.isFinite(value) && value >= 0);
      metrics[key] = Number(value.toFixed(3));
    }
    return {
      scenario: "git-patch",
      metrics,
      parameters: { pairs, samples, layout: "unified" },
      runs,
    };
  } finally {
    try {
      anchor?.destroy();
      await view?.destroy();
    } finally {
      model?.cache.destroy();
      events.dispose();
      host.remove();
      restore();
    }
  }
}
