const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Emitter } = require("lumine");

function displayed(section, selected = false) {
  const selector = ".git-panel-StagingView-" + section + (selected ? " .is-selected" : "");
  return Array.from(
    document.querySelectorAll(selector + " .git-panel-FilePatchListView-path"),
    (element) => element.textContent,
  );
}

it("reorders both change lists in place when sorting connects, changes and disconnects", async (t) => {
  t.mock.method(lumine.window, "whenLoaded", async () => 0);
  globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
  const root = await globalThis.createTempDirectory("git-panel-order-");
  const repository = await lumine.repositories.initialize(root, { initialBranch: "main" });
  const events = new Emitter();
  let lease, editor;
  t.after(async () => {
    lease?.dispose();
    events.dispose();
    await lumine.packages.deactivatePackage("git-panel");
    editor?.destroy();
    lumine.project.setPaths([]);
    await lumine.repositories.forget(repository);
  });
  const staged = ["index.txt", path.join("src", "i10"), path.join("src", "i2")];
  const unstaged = ["other.txt", path.join("src", "u10"), path.join("src", "u2")];
  // A fresh Git profile shows the identity form instead of the change lists.
  const operations = repository.getOperations();
  await operations.setConfig("user.name", "Git Panel Specs");
  await operations.setConfig("user.email", "changes@lumine.invalid");
  await fs.mkdir(path.join(root, "src"));
  for (const file of [...staged, ...unstaged]) await fs.writeFile(path.join(root, file), "new\n");
  await operations.stageFiles(staged);
  lumine.project.setPaths([root]);
  lumine.repositories.setActiveRepository(repository);
  editor = await lumine.workspace.open(path.join(root, unstaged[0]));
  const main = (await lumine.packages.startPackage("git-panel")).mainModule;
  await main.provideGitPanel().openGitTab();

  async function checkOrder(indices) {
    const expected = (list) => indices.map((i) => list[i]);
    await globalThis.conditionPromise(
      () =>
        ["unstaged", "staged"].every(
          (key) =>
            displayed(key).join("|") === expected(key === "staged" ? staged : unstaged).join("|"),
        ),
      "both change lists adopt the current order",
    );
    assert.deepEqual(displayed("unstaged"), expected(unstaged));
    assert.deepEqual(displayed("staged"), expected(staged));
    assert.deepEqual(displayed("unstaged", true), [unstaged[0]]);
  }
  await checkOrder([0, 1, 2]);
  let reverse = true;
  lease = lumine.packages.serviceHub.provide("tree-view.sorting", "1.0.0", {
    sortPaths: async (paths) => {
      const sorted = paths.toSorted();
      return reverse ? sorted.reverse() : [sorted[1], sorted[2], sorted[0]];
    },
    onDidChange: (callback) => events.on("change", callback),
  });
  await checkOrder([2, 1, 0]);
  reverse = false;
  events.emit("change");
  await checkOrder([1, 2, 0]);
  lease.dispose();
  await checkOrder([0, 1, 2]);
});
