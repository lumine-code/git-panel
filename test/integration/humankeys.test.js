const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { humanizeKeystroke } = require("../../lib/lumine/humankeys");

describe("humanizeKeystroke", () => {
  it("treats letter case insensitively and requires explicit shift", () => {
    assert.equal(humanizeKeystroke("ctrl-N", "linux"), "Ctrl+N");
    assert.equal(humanizeKeystroke("ctrl-shift-N", "linux"), "Ctrl+Shift+N");
  });
});
