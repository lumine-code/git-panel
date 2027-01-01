"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { it, describe, beforeEach, afterEach } = require("node:test");
const gitURI = "lumine-git://dock-item/git";

describe("Git Panel URIs before the dock has opened", () => {
  let provider, repository;
  const workspace = () => lumine.workspace;
  const lookup = (uri) => workspace().getPaneItemForURI(uri);

  beforeEach(async (t) => {
    t.mock.method(lumine.window, "whenLoaded", async () => 0);
    globalThis.attachToDOM(lumine.views.getView(workspace()));
    if (lumine.packages.isPackageLoaded("git-panel"))
      await lumine.packages.unloadPackage("git-panel", { serialize: false });
    provider = await lumine.packages.startPackage(path.join(__dirname, "../.."));
  });
  afterEach(async () => {
    await lumine.packages.unloadPackage("git-panel", { serialize: false });
    if (repository) {
      lumine.project.setPaths([]);
      await lumine.repositories.forget(repository);
      repository = null;
    }
  });
  for (const [part, kind] of [
    ["cache", "git-cache-view"],
    ["timings", "git-timings-view"],
  ]) {
    it("opens and reuses the " + part + " report from a cold URI", async () => {
      const uri = "lumine-git://debug/" + part;
      const item = await workspace().open(uri);
      assert.equal(item?.kind, kind);
      await globalThis.waitForFrames(() => item.isHydrated(), {
        description: "first " + part + " report",
      });
      assert.ok(lookup(uri) === item, "the original host is still mounted");
      assert.ok((await workspace().open(uri)) === item, "a second open reuses the report");
      assert.ok(!lookup(gitURI), "opening a report does not open the dock");
      await lumine.packages.deactivatePackage("git-panel");
      assert.ok(item.isDestroyed(), "deactivation closes the early report");
      assert.ok(!lookup(uri));
    });
  }
  it("opens a public patch URI directly, then reuses its pending view", async () => {
    const folder = await fs.realpath(globalThis.createTempDirectory("cold-diff-"));
    repository = await lumine.repositories.initialize(folder, { initialBranch: "main" });
    const first = "first #% file.txt",
      second = "next file.txt";
    for (const name of [first, second])
      await fs.writeFile(path.join(folder, name), "content of " + name + "\n");
    await repository.getOperations().stageFiles([first, second]);
    lumine.project.setPaths([folder]);
    lumine.repositories.setActiveRepository(repository);
    const service = provider.mainModule.provideDiff();
    const uri = (relPath) =>
      service.buildPatchURI({
        kind: "file",
        workingDirectory: folder,
        stagingStatus: "staged",
        relPath,
      });
    const item = await workspace().open(uri(first), { pending: true });
    assert.equal(item?.kind, "git-patch");
    const hasText = (name) =>
      item
        .getHydratedView()
        ?.refEditor.getOr(null)
        ?.getText()
        .includes("content of " + name);
    await globalThis.conditionPromise(() => hasText(first), "the first displayed patch", 15000);
    const next = await workspace().open(uri(second), { pending: true });
    assert.ok(next === item, "the first host supports ordinary pending-item reuse");
    await globalThis.conditionPromise(() => hasText(second), "the replacement patch");
    assert.equal(item.getURI(), uri(second));
    assert.ok(!lookup(gitURI), "showing a patch does not open the dock");
  });
  it("declines malformed patches and unrelated URIs without activating the renderer", async (t) => {
    const current = require("node:module").createRequire(__filename)("../../lib/git-package");
    const activated = t.mock.method((current.default || current).prototype, "activate");
    const sample = await workspace().open();
    const urls = [
      "lumine-git://patch/unknown?workdir=example",
      "lumine-git://debug/other",
      "lumine-github://unrelated",
    ];
    const other = workspace().addOpener((value) => (urls.includes(value) ? sample : null));
    t.after(() => other.dispose());
    for (const value of urls)
      assert.ok((await workspace().open(value)) === sample, "the next opener handled " + value);
    assert.equal(activated.mock.callCount(), 0);
  });
});
