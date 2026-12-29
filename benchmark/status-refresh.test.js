import { it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Emitter } from "lumine";
import GitTabContainer from "../lib/containers/git-tab-container.js";
import Author, { nullAuthor } from "../lib/models/author.js";
import Branch from "../lib/models/branch.js";
import { nullCommit } from "../lib/models/commit.js";
import ResolutionProgress from "../lib/models/conflicts/resolution-progress.js";
import { nullOperationStates } from "../lib/models/operation-states.js";
import { flushViews } from "../test/helpers/etch.js";

// Keep Git I/O out of the samples. Match the repository cache's stable lists
// and fresh branch objects. Include the real dock controls and command registry.
it("refreshes the same status in a workspace with 200 repositories", async (t) => {
  const updates = new Emitter();
  const workdir = path.resolve("synthetic");
  const repositories = Array.from({ length: 200 }, (_, i) => ({
    getWorkingDirectory: () => path.join(workdir, "project-" + i),
  }));
  const authors = Array.from(
    { length: 5000 },
    (_, i) => new Author(i + "@test.invalid", "Author " + i),
  );
  const commits = Array.from({ length: 15 }, (_, i) => ({
    getSha: () => String(i),
    getAuthor: () => nullAuthor,
    getAuthorDate: () => 1700000000,
    getCoAuthors: () => [],
    getMessageSubject: () => "Change " + i,
    getFullMessage: () => "Change " + i,
  }));
  const files = Array.from({ length: 1000 }, (_, i) => ({
    filePath: "src/file-" + i + ".js",
    status: "modified",
  }));
  const empty = [];
  const workdirs = t.mock.method(lumine.repositories, "getRepositories", () => repositories);
  const repository = {
    isTooLarge: () => false,
    hasDirectory: () => true,
    getWorkingDirectoryPath: () => workdir,
    getGitDirectoryPath: () => path.join(workdir, ".git"),
    showGitTabLoading: () => false,
    showGitTabInit: () => false,
    isPresent: () => true,
    isDestroyed: () => false,
    getCommitter: async () => nullAuthor,
    onDidUpdate: t.mock.fn((callback) => updates.on("update", callback)),
    getCommitMessage: () => "",
    setCommitMessage() {},
    getOperationStates: () => nullOperationStates,
    getConfig: async () => "Name",
    getAuthors: t.mock.fn(async () => authors),
    getRecentCommits: async () => commits,
    getLastCommit: async () => nullCommit,
    getCurrentBranch: async () => new Branch("master"),
    isMerging: async () => false,
    isRebasing: async () => false,
    hasDiscardHistory: () => false,
    getUnstagedChanges: t.mock.fn(async () => files),
    getStagedChanges: async () => empty,
    getMergeConflicts: async () => empty,
  };
  const stylesheet = lumine.themes.requireStylesheet(
    path.join(import.meta.dirname, "../styles/main.css"),
  );
  const view = new GitTabContainer({
    repository,
    commands: lumine.commands,
    workspace: lumine.workspace,
    config: lumine.config,
    grammars: lumine.grammars,
    tooltips: lumine.tooltips,
    notificationManager: lumine.notifications,
    project: lumine.project,
    resolutionProgress: new ResolutionProgress(),
  });
  const container = document.createElement("div");
  container.style.cssText = "height:650px;width:400px;display:flex";
  container.append(view.element);
  globalThis.attachToDOM(container);
  let labelMutations = 0;
  const observer = new MutationObserver((records) => {
    labelMutations += records.length;
  });
  t.after(() => {
    observer.disconnect();
    view.destroy();
    updates.dispose();
    container.remove();
    stylesheet.dispose();
  });
  await flushViews(async () => {});
  const label = container.querySelector(".select-box-label");
  const editor = container.querySelector("lumine-text-editor");
  assert.ok(label && editor, "The repository and commit controls should be mounted");
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const samples = [];
  const commands = t.mock.method(lumine.commands, "add");
  const counters = {
    commands,
    workdirs,
    subscriptions: repository.onDidUpdate,
    authorReads: repository.getAuthors,
    statusReads: repository.getUnstagedChanges,
  };
  for (let i = -6; i < 30; i++) {
    await frame();
    if (i === 0) {
      for (const fn of Object.values(counters)) fn.mock.resetCalls();
      observer.observe(label, { childList: true });
    }
    const start = performance.now();
    updates.emit("update");
    // Include secondary updates scheduled by a control after its parent.
    for (let pass = 0; pass < 3; pass++) {
      await globalThis.flushMicrotasks(18);
      lumine.views.performDocumentUpdate();
    }
    label.getBoundingClientRect();
    if (i >= 0) samples.push(performance.now() - start);
    assert.ok(
      container.querySelector("lumine-text-editor") === editor,
      "The draft must stay mounted",
    );
  }
  await frame();
  samples.sort((a, b) => a - b);
  const counts = Object.fromEntries(
    Object.entries(counters).map(([name, fn]) => [name, fn.mock.callCount()]),
  );
  assert.equal(counts.statusReads, samples.length);
  console.log(
    "GIT_STATUS_REFRESH=" +
      JSON.stringify({
        samples: samples.length,
        p50: samples[14],
        p95: samples[28],
        max: samples.at(-1),
        labelMutations,
        ...counts,
      }),
  );
});
