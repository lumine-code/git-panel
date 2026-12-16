/** @babel */
import path from "path";

describe("file patch list selection styles", () => {
  for (const rowClass of [
    "git-panel-FilePatchListView-item",
    "git-panel-MergeConflictListView-item",
  ]) {
    it(`joins adjacent rounded selections on ${rowClass} rows`, () => {
      const stylesheet = lumine.themes.requireStylesheet(
        path.join(import.meta.dirname, "..", "styles", "main.css"),
      );
      const themeStyle = document.createElement("style");
      themeStyle.textContent = `
      .git-panel-FilePatchListView > .${rowClass} {
        border-radius: 6px;
      }
    `;
      document.head.appendChild(themeStyle);

      const list = document.createElement("div");
      list.classList.add("git-panel-FilePatchListView");
      const row = (selected = false) => {
        const element = document.createElement("div");
        element.classList.add(rowClass);
        if (selected) element.classList.add("is-selected");
        return element;
      };
      const first = row(true);
      const middle = row(true);
      const last = row(true);
      const isolated = row(true);
      list.append(first, middle, last, row(), isolated);
      jasmine.attachToDOM(list);

      try {
        expect(getComputedStyle(first).borderTopLeftRadius).toBe("6px");
        expect(getComputedStyle(first).borderBottomLeftRadius).toBe("0px");
        expect(getComputedStyle(middle).borderTopLeftRadius).toBe("0px");
        expect(getComputedStyle(middle).borderBottomLeftRadius).toBe("0px");
        expect(getComputedStyle(last).borderTopLeftRadius).toBe("0px");
        expect(getComputedStyle(last).borderBottomLeftRadius).toBe("6px");
        expect(getComputedStyle(isolated).borderRadius).toBe("6px");
      } finally {
        list.remove();
        themeStyle.remove();
        stylesheet.dispose();
      }
    });
  }
});
