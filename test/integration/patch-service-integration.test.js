import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createRequire } from "node:module";
import path from "path";
import PatchView from "../../lib/views/patch-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import RefHolder from "../../lib/models/ref-holder.js";
import { buildMultiFilePatch } from "../../lib/models/patch/index.js";

const require = createRequire(import.meta.url);

describe("patch renderer service integration", () => {
  it("publishes the renderer from Git Panel without exposing its module graph", async () => {
    const provider = await lumine.packages.startPackage("git-panel");
    const service = provider.mainModule.provideDiff();
    assert.equal(lumine.packages.serviceHub.hasProvider("git-panel.diff", "^1.0.0"), true);
    const loadedView = require("../../lib/views/changes-view");
    assert.equal(service.ChangesView, loadedView.default || loadedView);
    assert.equal(service.models, undefined);
    assert.equal(service.views, undefined);
  });
  it("builds every patch pane URI from a public document descriptor", async (t) => {
    const provider = await lumine.packages.startPackage("git-panel");
    const service = provider.mainModule.provideDiff();
    const renderer = t.mock.getter(service, "ChangesView", () => {
      throw new Error("URI creation loaded the renderer");
    });
    for (const descriptor of [
      {
        kind: "file",
        workingDirectory: import.meta.dirname,
        relPath: path.join("nested", "a %2F.txt"),
        stagingStatus: "unstaged",
      },
      { kind: "staged-all", workingDirectory: import.meta.dirname },
      { kind: "commit", workingDirectory: import.meta.dirname, sha: "abc" },
    ]) {
      const document = PatchDocument.fromURI(service.buildPatchURI(descriptor));
      assert.equal(document.kind, descriptor.kind);
      assert.equal(document.workingDirectory, descriptor.workingDirectory);
      if (descriptor.kind === "file") {
        assert.equal(document.relPath, descriptor.relPath);
        assert.equal(document.stagingStatus, "unstaged");
      } else if (descriptor.kind === "commit") assert.equal(document.sha, "abc");
      else assert.equal(document.stagingStatus, "staged");
    }
    assert.throws(
      () => service.buildPatchURI({ kind: "commit", workingDirectory: import.meta.dirname }),
      TypeError,
    );
    assert.equal(service.models, undefined);
    assert.equal(service.views, undefined);
    assert.equal(renderer.mock.callCount(), 0);
  });
  it("mounts the shared provider through the panel's native view factory", async () => {
    const patch = buildMultiFilePatch([]);
    const holder = new RefHolder();
    const view = new PatchView({
      multiFilePatch: patch,
      document: PatchDocument.file(import.meta.dirname, "example.txt", "unstaged"),
      title: "Unstaged Changes",
      stagingStatus: "unstaged",
      surfaceKind: "file",
      readOnly: false,
      surface: () => {},
      refPatchController: holder,
      workspace: lumine.workspace,
      commands: lumine.commands,
      config: lumine.config,
      keymaps: lumine.keymaps,
      tooltips: lumine.tooltips,
    });
    try {
      assert.equal(view.element.matches(".git-panel-ChangesView"), true);
      assert.notEqual(holder.getOr(null), null);
    } finally {
      await view.destroy();
      patch.dispose();
    }
  });
});
