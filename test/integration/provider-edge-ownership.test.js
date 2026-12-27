const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const requireCurrent = require("node:module").createRequire(__filename);
const { Disposable } = require("lumine");
describe("Git Panel independent service edges", () => {
  let main, leases, editors, registrations;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    main = (await lumine.packages.activatePackage("git-panel")).mainModule;
    leases = [];
    editors = [];
    registrations = [];
  });
  afterEach(async () => {
    for (const registration of registrations) registration.dispose();
    for (const lease of leases) lease.dispose();
    for (const editor of editors) editor.destroy();
    await lumine.packages.deactivatePackage("git-panel");
  });
  it("uses the surviving busy provider while another consumer is retiring", () => {
    const hub = new lumine.packages.serviceHub.constructor();
    const previous = {};
    const latest = {};
    let observed;
    try {
      hub.consume(
        "busy-signal",
        "^1",
        (service) =>
          new Disposable(() => {
            if (service === latest) observed = main.busySignal;
          }),
      );
      hub.consume("busy-signal", "^1", main.consumeBusySignal.bind(main));
      hub.provide("busy-signal", "1.0.0", previous);
      hub.provide("busy-signal", "1.0.0", latest).dispose();
      assert.equal(observed, previous);
    } finally {
      hub.clear();
    }
  });

  for (const service of ["autocomplete.watch-editor", "linter.editors", "busy-signal"]) {
    function offer(t) {
      const disposed = t.mock.fn();
      const factory = t.mock.fn(() => new Disposable(disposed));
      const provider = {
        add: t.mock.fn(),
        remove: t.mock.fn(),
        dispose: disposed,
      };
      const api =
        service === "busy-signal"
          ? {
              create: t.mock.fn(() => provider),
            }
          : factory;
      const lease = lumine.packages.serviceHub.provide(service, "1.0.0", api);
      leases.push(lease);
      return { api, provider, disposed, lease };
    }
    for (const withdrawal of ["older", "newer", "none"]) {
      it(`uses a remaining ${service} provider after ${withdrawal} withdraws`, async (t) => {
        const older = offer(t),
          newer = offer(t);
        if (withdrawal !== "none") (withdrawal === "older" ? older : newer).lease.dispose();
        const expected = withdrawal === "newer" ? older : newer;
        if (service === "busy-signal") {
          const { withBusyMessage } = requireCurrent("../../lib/helpers");
          await withBusyMessage(main.busySignal, "owned operation", async () => {});
          assert.equal(expected.api.create.mock.callCount(), 1);
          globalThis.assertCalledWith(expected.provider.add, "owned operation");
          assert.equal(expected.provider.dispose.mock.callCount(), 1);
        } else {
          const editor = lumine.workspace.buildTextEditor({ mini: true });
          editors.push(editor);
          if (service === "autocomplete.watch-editor")
            registrations.push(
              requireCurrent("../../lib/editor-services").addAutocompleteEditor(editor),
            );
          else
            registrations.push(requireCurrent("../../lib/editor-services").addLinterEditor(editor));
          assert.ok(expected.api.mock.callCount() > 0);
          assert.equal(expected.api.mock.calls.at(-1)?.arguments[0], editor);
          assert.equal(expected.disposed.mock.callCount(), 0);
        }
      });
    }
  }
});
