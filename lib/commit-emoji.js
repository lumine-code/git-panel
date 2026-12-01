/** @babel */
import emoji from "emojilib";

export function emojify(text) {
  return text.replace(/:([\w+-]+):/g, (token, alias) => {
    if (!Object.hasOwn(emoji.lib, alias)) return token;
    return emoji.lib[alias].char || token;
  });
}
