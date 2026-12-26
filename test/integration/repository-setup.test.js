const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  consumeRepositorySetup,
  getRepositorySetup,
  onDidChangeRepositorySetup,
} = require("../../lib/repository-setup");

describe("Git Panel repository setup provider edges", () => {
  const leases = [];
  afterEach(() => {
    for (const lease of leases.splice(0).reverse()) lease.dispose();
  });

  function consume(service) {
    const lease = consumeRepositorySetup(service);
    leases.push(lease);
    return lease;
  }

  it("publishes provider changes and removes only the retired edge", (t) => {
    const changed = t.mock.fn();
    leases.push(onDidChangeRepositorySetup(changed));
    const first = { openInitializeDialog() {}, openCloneDialog() {} };
    const replacement = { openInitializeDialog() {}, openCloneDialog() {} };
    const firstLease = consume(first);
    assert.equal(getRepositorySetup(), first);
    const replacementLease = consume(replacement);
    assert.equal(getRepositorySetup(), replacement);
    firstLease.dispose();
    assert.equal(getRepositorySetup(), replacement);
    assert.equal(changed.mock.callCount(), 2);
    replacementLease.dispose();
    assert.equal(getRepositorySetup(), null);
    assert.equal(changed.mock.callCount(), 3);
  });

  it("restores a still connected provider and retains duplicate connections independently", () => {
    const provider = { openInitializeDialog() {}, openCloneDialog() {} };
    const first = consume(provider);
    const second = consume(provider);
    first.dispose();
    assert.equal(getRepositorySetup(), provider);
    const replacement = consume({ openInitializeDialog() {}, openCloneDialog() {} });
    replacement.dispose();
    assert.equal(getRepositorySetup(), provider);
    second.dispose();
    assert.equal(getRepositorySetup(), null);
  });

  it("does not contribute legacy setup commands to application menus", () => {
    const menu = require("../../menus/main.json");
    const commands = [];
    const visit = (items) => {
      for (const item of items) {
        if (item.command) commands.push(item.command);
        if (item.submenu) visit(item.submenu);
      }
    };
    visit(menu.menu);
    assert.ok(!commands.includes("git-panel:initialize"));
    assert.ok(!commands.includes("git-panel:clone"));
  });
});
