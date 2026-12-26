/** @babel */
import { nameToEmoji } from "gemoji";

// Keep aliases from emojilib 2 that can still appear in older commit messages.
const legacyNames = {
  beetle: "lady_beetle",
  billed_hat: "billed_cap",
  blonde_man: "blond_haired_person",
  breastfeeding: "breast_feeding",
  brick: "bricks",
  cold: "cold_face",
  cricket: "cricket_game",
  email: "envelope",
  grasshopper: "cricket",
  hot: "hot_face",
  labcoat: "lab_coat",
  leafy_greens: "leafy_green",
  love_you: "love_you_gesture",
  man_elf: "elf_man",
  man_fairy: "fairy_man",
  man_genie: "genie_man",
  man_in_lotus_position: "lotus_position_man",
  man_in_steamy_room: "sauna_man",
  man_superhero: "superhero_man",
  man_supervillain: "supervillain_man",
  man_vampire: "vampire_man",
  man_zombie: "zombie_man",
  monocle: "monocle_face",
  palms_up: "palms_up_together",
  partying: "partying_face",
  pleading: "pleading_face",
  shushing: "shushing_face",
  sorceress: "mage_woman",
  steak: "cut_of_meat",
  symbols_over_mouth: "cursing_face",
  toilet_paper: "roll_of_paper",
  vomiting: "vomiting_face",
  wizard: "mage_man",
  woman_elf: "elf_woman",
  woman_fairy: "fairy_woman",
  woman_genie: "genie_woman",
  woman_in_lotus_position: "lotus_position_woman",
  woman_in_steamy_room: "sauna_woman",
  woman_superhero: "superhero_woman",
  woman_supervillain: "supervillain_woman",
  woman_vampire: "vampire_woman",
  woman_zombie: "zombie_woman",
  woozy: "woozy_face",
  zany: "zany_face",
};

export function emojify(text) {
  return text.replace(/:([\w+-]+):/g, (token, alias) => {
    const name = Object.hasOwn(legacyNames, alias) ? legacyNames[alias] : alias;
    return Object.hasOwn(nameToEmoji, name) ? nameToEmoji[name] : token;
  });
}
