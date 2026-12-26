const { beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requireCurrent = require("node:module").createRequire(__filename);
beforeEach((t) => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    t.mock.method(lumine.shell, method, async () => {});
  t.mock.method(lumine.application, "openWindow", async () => {});
});

describe("Git timings selected File import", () => {
  let view, input, handler, restored, errors;

  beforeEach(async (t) => {
    if (lumine.packages.isPackageLoaded("git-panel"))
      await lumine.packages.unloadPackage("git-panel");
    await lumine.packages.activatePackage("git-panel");
    const loaded = requireCurrent("../../lib/views/git-timings-view");
    const GitTimingsView = loaded.default || loaded;
    restored = t.mock.method(GitTimingsView, "restoreGroup");
    handler = t.mock.method(GitTimingsView.prototype, "handleImportClick");
    errors = t.mock.method(lumine.notifications, "addError");
    view = new GitTimingsView();
    globalThis.attachToDOM(view.element);
    t.mock.method(HTMLInputElement.prototype, "click", function () {
      input = this;
      document.body.append(input);
    });
  });

  afterEach(async () => {
    input?.remove();
    await view?.destroy();
    if (lumine.packages.isPackageLoaded("git-panel"))
      await lumine.packages.unloadPackage("git-panel");
    await lumine.fileWatchClient.settlePendingTeardown();
    view = input = null;
  });

  function clickImport() {
    view.element.querySelector("button").click();
    assert.equal(input.type, "file");
    return handler.mock.calls.at(-1).result;
  }

  it("imports the selected browser File's contents without a legacy path", async () => {
    const data = [
      { label: "Owned selected timing", end: 20, markers: [{ name: "owned task", start: 10 }] },
    ];
    const selected = new File([JSON.stringify(data)], "timings.json", { type: "application/json" });
    const transfer = new DataTransfer();
    transfer.items.add(selected);
    const imported = clickImport();
    input.files = transfer.files;
    assert.equal(input.files[0], selected);
    assert.equal(input.files[0].path, undefined);
    input.dispatchEvent(new Event("change"));
    await imported;
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(restored.mock.callCount(), 1);
    assert.deepEqual(restored.mock.calls.at(-1)?.arguments[0][0].serialize(), data[0]);
    await conditionPromise(() => view.element.textContent.includes("Owned selected timing"));
    assert.ok(view.element.textContent.includes("Owned selected timing"));
  });

  it("keeps cancellation free of imports and errors", async () => {
    const imported = clickImport();
    input.dispatchEvent(new Event("cancel"));
    await imported;
    assert.equal(restored.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
  });

  it("reports an invalid selected file with its literal name in the details", async () => {
    const selected = new File(["invalid json"], "[timings]_sample_`name`.json");
    const transfer = new DataTransfer();
    transfer.items.add(selected);
    const imported = clickImport();
    input.files = transfer.files;
    input.dispatchEvent(new Event("change"));
    await imported;

    const [message, options] = errors.mock.calls.at(-1).arguments;
    assert.equal(message, "Could not import Git timings");
    assert.ok(options.detail.includes(`File: ${selected.name}\n\n`));
    assert.equal(options.description, undefined);
    assert.equal(restored.mock.callCount(), 0);
  });
});
