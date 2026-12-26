import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { emojify } from "../../lib/commit-emoji.js";

describe("Git Panel commit message emoji", () => {
  it("recognizes current GitHub names, signed aliases, and legacy names", () => {
    assert.equal(emojify(":melting_face: :+1: :-1: :partying: :palms_up:"), "🫠 👍 👎 🥳 🤲");
  });

  it("keeps historical meanings for existing commit messages", () => {
    assert.equal(emojify(":beetle: :cricket: :email: :grasshopper:"), "🐞 🏏 ✉️ 🦗");
  });

  it("leaves unknown names, inherited object properties, and plain text intact", () => {
    const text = "Keep :not_an_emoji: :constructor: :toString: :__proto__: and 🧪";
    assert.equal(emojify(text), text);
  });
});
