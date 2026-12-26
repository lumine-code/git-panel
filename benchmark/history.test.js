import { it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import RecentCommitsView from "../lib/views/recent-commits-view.js";

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

it("measures history page appends independently of Git I/O", { timeout: 30000 }, async () => {
  const stylesheet = lumine.themes.requireStylesheet(
    path.join(import.meta.dirname, "../styles/main.css"),
  );
  const commits = Array.from({ length: 1000 }, (_, index) => ({
    getSha: () => String(index),
    getMessageSubject: () => "Change " + index,
    getFullMessage: () => "Change " + index,
    getAuthorDate: () => 1700000000,
    getAuthor: () => ({ getEmail: () => "dev@example.com", getAvatarUrl: () => null }),
    getCoAuthors: () => [],
  }));
  const view = new RecentCommitsView({
    repository: {},
    commands: lumine.commands,
    commits: commits.slice(0, 15),
  });
  try {
    view.element.style.cssText = "height:300px;width:400px;overflow:auto";
    globalThis.attachToDOM(view.element);
    for (const count of [15, 150, 450, 900]) {
      const samples = [];
      for (let page = 0; page <= 6; page++) {
        const next = commits.slice(0, count + page * 15);
        await frame();
        const start = performance.now();
        const update = view.update({ ...view.props, commits: next });
        lumine.views.performDocumentUpdate();
        view.element.getBoundingClientRect();
        if (page) samples.push(performance.now() - start);
        await update;
      }
      const mounted = view.element.querySelectorAll("[data-commit-sha]").length;
      assert.ok(mounted > 0 && mounted < 40);
      samples.sort((a, b) => a - b);
      console.log(
        "GIT_HISTORY=" + JSON.stringify({ count, mounted, p50: samples[2], max: samples.at(-1) }),
      );
    }
  } finally {
    await view.destroy();
    stylesheet.dispose();
  }
});
