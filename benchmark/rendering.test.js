import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "../lib/index.js";
import path from "path";
import StagingView from "../lib/views/staging-view.js";

const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(3));
};
const elapsed = (start) => Number(process.hrtime.bigint() - start) / 1e6;

describe("Git panel rendering performance", () => {
  for (const count of [100, 1000]) {
    it(
      `measures mounting and selection commits for ${count} changed files`,
      { timeout: 30000 },
      async () => {
        const stylesheet = lumine.themes.requireStylesheet(
          path.join(import.meta.dirname, "..", "styles", "main.css"),
        );
        const container = document.createElement("div");
        container.style.cssText = "width:400px;height:600px;overflow:auto";
        globalThis.attachToDOM(container);
        const props = {
          workspace: lumine.workspace,
          commands: lumine.commands,
          workingDirectoryPath: "C:\\benchmark-repo",
          unstagedChanges: Array.from({ length: count }, (_, index) => ({
            filePath: `src/file-${index}.txt`,
            status: "modified",
          })),
          stagedChanges: [],
          mergeConflicts: [],
          hasUndoHistory: false,
        };
        const mounts = [];
        const selections = [];
        try {
          for (let cycle = 0; cycle < 31; cycle++) {
            const start = process.hrtime.bigint();
            const view = new StagingView(props);
            container.appendChild(view.element);
            lumine.views.performDocumentUpdate();
            if (cycle) mounts.push(elapsed(start));
            // Staging keeps every file in the model and mounts a window of
            // rows for large lists. Validate both outside the timed regions.
            const { viewport } = view.lists.get("unstaged");
            assert.deepEqual(viewport.items, props.unstagedChanges);
            const rows = container.querySelectorAll(".git-panel-FilePatchListView-item");
            assert.equal(rows.length, viewport.mounted.size);
            if (count === 100) assert.equal(rows.length, count);
            else assert.ok(rows.length > 0 && rows.length < count);
            for (let move = 0; move < 60; move++) {
              const started = process.hrtime.bigint();
              const updated = view.selectNext();
              lumine.views.performDocumentUpdate();
              await updated;
              if (cycle) selections.push(elapsed(started));
            }
            await view.selectLast();
            lumine.views.performDocumentUpdate();
            assert.deepEqual(view.getSelectedItemFilePaths(), [
              props.unstagedChanges.at(-1).filePath,
            ]);
            assert.ok(viewport.mounted.get(count - 1).element.classList.contains("is-selected"));
            await view.destroy();
            lumine.views.performDocumentUpdate();
            assert.ok(container.children.length === 0);
          }
          console.log(
            "LUMINE_PERFORMANCE=" +
              JSON.stringify({
                renderer: "etch",
                scenario: "staging",
                count,
                mount: { p50: percentile(mounts, 0.5), p95: percentile(mounts, 0.95) },
                selectionCommit: {
                  p50: percentile(selections, 0.5),
                  p95: percentile(selections, 0.95),
                },
                samples: { mount: mounts.length, selection: selections.length },
                editorsAfterDestroy: container.querySelectorAll("lumine-text-editor").length,
              }),
          );
        } finally {
          container.remove();
          stylesheet.dispose();
        }
      },
    );
  }
});
