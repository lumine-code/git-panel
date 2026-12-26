/** @babel */
import { emojify } from "../lib/commit-emoji.js";

describe("Git Panel commit message emoji", () => {
  it("recognizes current GitHub names, signed aliases, and legacy names", () => {
    expect(emojify(":melting_face: :+1: :-1: :partying: :palms_up:")).toBe("🫠 👍 👎 🥳 🤲");
  });

  it("keeps historical meanings for existing commit messages", () => {
    expect(emojify(":beetle: :cricket: :email: :grasshopper:")).toBe("🐞 🏏 ✉️ 🦗");
  });

  it("leaves unknown names, inherited object properties, and plain text intact", () => {
    const text = "Keep :not_an_emoji: :constructor: :toString: :__proto__: and 🧪";
    expect(emojify(text)).toBe(text);
  });
});
