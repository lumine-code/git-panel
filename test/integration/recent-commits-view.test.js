import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import CommitView from "../../lib/views/commit-view.js";
import RecentCommitsView, { RecentCommitView } from "../../lib/views/recent-commits-view.js";
import { flushViews } from "../helpers/etch.js";

function makeCommit(sha) {
  return {
    getSha: () => sha,
    getMessageSubject: () => `Subject ${sha}`,
    getFullMessage: () => `Subject ${sha}`,
    getAuthorDate: () => 1700000000,
    getAuthor: () => ({ getEmail: () => "author@example.com", getAvatarUrl: () => null }),
    getCoAuthors: () => [],
  };
}

describe("recent commit history interactions", () => {
  let view, commits, clipboard, checkout, openCommit, selectCommit, undoLastCommit;

  beforeEach(async (t) => {
    // Load the avatar route and its row geometry before the list measures a commit.
    lumine.packages.loadPackage("git-panel");
    const sheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    t.after(() => sheet.dispose());
    commits = ["first", "second", "third"].map(makeCommit);
    clipboard = { write: t.mock.fn() };
    checkout = t.mock.fn();
    openCommit = t.mock.fn();
    undoLastCommit = t.mock.fn();
    selectCommit = t.mock.fn((sha) => view.update({ ...view.props, selectedCommitSha: sha }));
    view = new RecentCommitsView({
      repository: {},
      commits,
      commands: lumine.commands,
      clipboard,
      checkout,
      openCommit,
      selectCommit,
      undoLastCommit,
      selectedCommitSha: "second",
      selectNextCommit: t.mock.fn(),
      selectPreviousCommit: t.mock.fn(),
      selectFirstCommit: t.mock.fn(),
      selectLastCommit: t.mock.fn(),
    });
    globalThis.attachToDOM(view.element);
    await flushViews(async () => {});
  });

  it("hands keyboard focus to history and back across the commit controls", async () => {
    const form = Object.create(CommitView.prototype);
    form.state = { showCoAuthorInput: false };
    const history = await form.advanceFocusFrom(CommitView.focus.EDITOR);
    assert.equal(history, RecentCommitsView.firstFocus);
    assert.equal(await view.retreatFocusFrom(history), CommitView.lastFocus);
    form.state.showCoAuthorInput = true;
    const coAuthor = await form.advanceFocusFrom(CommitView.focus.EDITOR);
    assert.equal(coAuthor, CommitView.focus.COAUTHOR_INPUT);
    assert.equal(await form.advanceFocusFrom(coAuthor), history);
  });

  afterEach(async () => {
    await view.destroy();
  });

  function messageFor(sha) {
    return view.element.querySelector(`[data-commit-sha="${sha}"] .git-panel-RecentCommit-message`);
  }

  function mouse(target, type, button) {
    const event = new MouseEvent(type, { button, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  it("opens a clicked row as a pending preview without moving keyboard focus", () => {
    mouse(messageFor("third"), "click", 0);

    assert.deepEqual(globalThis.callArgs(openCommit), [[{ sha: "third", preserveFocus: true }]]);
  });

  it("opens a valid keyboard selection and supports the first and last row commands", () => {
    view.element.focus();
    lumine.commands.dispatch(view.element, "core:confirm");
    lumine.commands.dispatch(view.element, "core:move-to-top");
    lumine.commands.dispatch(view.element, "core:move-to-bottom");

    assert.deepEqual(globalThis.callArgs(openCommit), [[{ sha: "second", preserveFocus: false }]]);
    assert.equal(view.props.selectFirstCommit.mock.callCount(), 1);
    assert.equal(view.props.selectLastCommit.mock.callCount(), 1);
  });

  it("reveals navigation even when the controller keeps the same commit selected", (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.props.selectNextCommit.mock.callCount(), 1);
    globalThis.assertCalledWith(reveal, view.element);
    reveal.mock.resetCalls();
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    assert.equal(reveal.mock.callCount(), 0);
  });

  for (const command of ["core:confirm", "git-panel:dive"]) {
    it(`signals accepted ${command} once without changing the history scroll offset`, (t) => {
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const before = view.element.scrollTop;
      lumine.commands.dispatch(view.element, command);
      assert.deepEqual(globalThis.callArgs(openCommit), [
        [{ sha: "second", preserveFocus: false }],
      ]);
      assert.equal(view.element.scrollTop, before);
      assert.deepEqual(globalThis.callArgs(reveal), [[view.element]]);
    });
  }

  it("reports accepted navigation before the opener replaces the selected history state", async (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    openCommit.mock.mockImplementation(() => {
      assert.deepEqual(globalThis.callArgs(reveal), [[view.element]]);
      return view.update({ ...view.props, selectedCommitSha: "" });
    });

    await lumine.commands.dispatch(view.element, "git-panel:dive");

    assert.deepEqual(globalThis.callArgs(openCommit), [[{ sha: "second", preserveFocus: false }]]);
    assert.deepEqual(globalThis.callArgs(reveal), [[view.element]]);
  });

  it("makes copy and checkout commands available at the focused history root", () => {
    view.element.focus();
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-subject");
    lumine.commands.dispatch(view.element, "git-panel:checkout-to-commit");

    assert.deepEqual(globalThis.callArgs(clipboard.write), [["second"], ["Subject second"]]);
    assert.deepEqual(globalThis.callArgs(checkout), [["second"]]);
  });

  it("acts on the command's target row when it differs from the keyboard selection", () => {
    const target = messageFor("third");
    lumine.commands.dispatch(target, "git-panel:copy-commit-sha");
    lumine.commands.dispatch(target, "git-panel:copy-commit-subject");
    lumine.commands.dispatch(target, "git-panel:checkout-to-commit");

    assert.deepEqual(globalThis.callArgs(clipboard.write), [["third"], ["Subject third"]]);
    assert.deepEqual(globalThis.callArgs(checkout), [["third"]]);
    assert.equal(view.props.selectedCommitSha, "second");
  });

  it("ignores empty and stale selections for opening, copying and checkout", async (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    for (const selectedCommitSha of ["", "missing"]) {
      await flushViews(() => view.update({ ...view.props, selectedCommitSha }));
      for (const command of [
        "core:confirm",
        "git-panel:dive",
        "git-panel:copy-commit-sha",
        "git-panel:copy-commit-subject",
        "git-panel:checkout-to-commit",
      ]) {
        lumine.commands.dispatch(view.element, command);
      }
      assert.equal(reveal.mock.callCount(), 0);
    }

    assert.equal(openCommit.mock.callCount(), 0);
    assert.equal(clipboard.write.mock.callCount(), 0);
    assert.equal(checkout.mock.callCount(), 0);
  });

  it("selects and focuses a right-clicked row while leaving its context menu enabled", async () => {
    const event = mouse(messageFor("third"), "mousedown", 2);
    await flushViews(async () => {});

    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(globalThis.callArgs(selectCommit), [["third"]]);
    assert.equal(document.activeElement, view.element);
    assert.equal(messageFor("third").closest("li").classList.contains("is-selected"), true);
    assert.equal(openCommit.mock.callCount(), 0);
  });

  it("selects a middle-clicked row without opening its commit", async () => {
    const target = messageFor("third");
    const event = mouse(target, "mousedown", 1);
    mouse(target, "click", 1);
    await flushViews(async () => {});

    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(globalThis.callArgs(selectCommit), [["third"]]);
    assert.equal(document.activeElement, view.element);
    assert.equal(openCommit.mock.callCount(), 0);
  });

  it("moves only the selection without registering commands or rerendering commit details", async (t) => {
    const commands = {
      add: t.mock.fn((...args) => lumine.commands.add(...args)),
      invalidateAvailability: t.mock.fn(),
    };
    await flushViews(() => view.update({ ...view.props, commands }));
    commands.add.mock.resetCalls();
    const render = t.mock.method(RecentCommitView.prototype, "render");
    await flushViews(() => selectCommit("first"));
    const selected = () => view.element.querySelector(".is-selected")?.dataset.commitSha;
    assert.equal(selected(), "first");
    assert.equal(messageFor("second").closest("li").classList.contains("is-selected"), false);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(commands.add.mock.callCount(), 0);
    assert.ok(commands.invalidateAvailability.mock.callCount() > 0);
    await flushViews(() =>
      view.update({ ...view.props, commits: [makeCommit("new"), ...commits] }),
    );
    assert.equal(selected(), "first");
    assert.equal(messageFor("first").closest("li").classList.contains("most-recent"), false);
    await flushViews(() => view.update({ ...view.props, commands: null }));
    assert.equal(lumine.commands.canDispatch(view.element, "git-panel:copy-commit-sha"), false);
    await flushViews(() => view.update({ ...view.props, commands, selectedCommitSha: "third" }));
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    assert.deepEqual(globalThis.callArgs(clipboard.write), [["third"]]);
  });

  it("keeps Undo mouse interactions separate from row selection and opening", () => {
    const button = view.element.querySelector(".git-panel-RecentCommit-undoButton");
    for (const buttonNumber of [0, 1, 2]) mouse(button, "mousedown", buttonNumber);
    mouse(button, "click", 0);

    assert.deepEqual(globalThis.callArgs(undoLastCommit), [[]]);
    assert.equal(selectCommit.mock.callCount(), 0);
    assert.equal(openCommit.mock.callCount(), 0);
  });

  it("leaves Enter on the Undo button to its native button activation", (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    const button = view.element.querySelector(".git-panel-RecentCommit-undoButton");
    button.focus();
    lumine.commands.dispatch(button, "core:confirm");

    assert.equal(openCommit.mock.callCount(), 0);
    assert.equal(undoLastCommit.mock.callCount(), 0);
    const abortKeyBinding = t.mock.fn();
    view.confirmSelectedCommit({ target: button, abortKeyBinding });
    assert.equal(abortKeyBinding.mock.callCount(), 1);
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("windows older commits and reveals selection only on navigation", async () => {
    view.element.style.cssText = "width:400px;height:120px;overflow:auto";
    const history = Array.from({ length: 1000 }, (_, i) => makeCommit(String(i)));
    await flushViews(() =>
      view.update({ ...view.props, commits: history, selectedCommitSha: "0" }),
    );
    const first = messageFor("0");
    assert.ok(first);
    assert.ok(view.element.querySelectorAll("[data-commit-sha]").length < 40);
    assert.equal(messageFor("900"), null);

    await flushViews(() => view.update({ ...view.props, selectedCommitSha: "900" }));
    const selected = messageFor("900").closest("li");
    assert.ok(selected.classList.contains("is-selected"));
    await selected.querySelector(".git-panel-RecentCommit-avatar img").decode();
    assert.ok(view.element.scrollTop > 0);
    assert.equal(first.isConnected, false);
    const previousTop = view.element.scrollTop;
    await flushViews(() =>
      view.update({ ...view.props, commits: [...history, makeCommit("older")] }),
    );
    assert.equal(messageFor("900").closest("li"), selected);
    assert.equal(view.element.scrollTop, previousTop);

    view.element.scrollTop = 0;
    view.element.dispatchEvent(new Event("scroll"));
    assert.equal(messageFor("900"), null);
    assert.ok(messageFor("0"));
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    assert.deepEqual(globalThis.callArgs(clipboard.write), [["900"]]);
    await flushViews(() => view.update({ ...view.props, commits: [] }));
    assert.equal(view.viewport, null);
    assert.equal(view.element.querySelector("[data-commit-sha]"), null);
    await flushViews(() => view.update({ ...view.props, commits }));
    assert.ok(messageFor("first"));
  });

  for (const loading of [false, true]) {
    it(`starts a repository switched behind a dock tab at its latest commit${loading ? " after loading" : ""}`, async (t) => {
      const port = view.element;
      port.style.cssText = "width:400px;height:120px;overflow:auto";
      const history = (prefix, length) => Array.from({ length }, (_, i) => makeCommit(prefix + i));
      const publish = (next) => flushViews(() => view.update({ ...view.props, ...next }));
      await publish({ commits: history("a", 60), selectedCommitSha: "a0" });
      port.scrollTop = 850;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(port.scrollTop, 850);
      port.style.display = "none";
      assert.equal(port.clientHeight, 0);
      const repository = {};
      if (loading) await publish({ repository, commits: [], selectedCommitSha: null });
      const loadMore = t.mock.fn(async () => false);
      await publish({
        repository,
        commits: history("b", 15),
        selectedCommitSha: "b0",
        hasMoreCommits: true,
        loadMoreCommits: loadMore,
      });
      port.style.removeProperty("display");
      if (loading) port.dispatchEvent(new Event("scroll"));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      assert.equal(port.scrollTop, 0);
      assert.equal(loadMore.mock.callCount(), 0, "ignore the old repository's scroll");
      assert.ok(messageFor("b0")?.closest("li").classList.contains("is-selected"));
      assert.ok(!port.querySelector('[data-commit-sha^="a"]'));
      port.scrollTop = 115;
      port.dispatchEvent(new Event("scroll"));
      await new Promise(requestAnimationFrame);
      assert.equal(port.scrollTop, 115);
      port.scrollTop = port.scrollHeight;
      port.dispatchEvent(new Event("scroll"));
      assert.equal(loadMore.mock.callCount(), 1);
    });
  }

  it("respects a new scroll made before the first resize of the replacement history", async () => {
    const port = view.element;
    port.style.cssText = "width:400px;height:120px;overflow:auto";
    const history = Array.from({ length: 60 }, (_, i) => makeCommit(String(i)));
    await flushViews(() =>
      view.update({ ...view.props, commits: history, selectedCommitSha: "0" }),
    );
    port.scrollTop = 850;
    port.dispatchEvent(new Event("scroll"));
    port.style.display = "none";
    assert.equal(port.clientHeight, 0);
    await flushViews(() => view.update({ ...view.props, repository: {} }));
    port.style.removeProperty("display");
    port.dispatchEvent(new PointerEvent("pointerdown", { buttons: 1 }));
    assert.equal(port.scrollTop, 0);
    port.scrollTop = 115;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(port.scrollTop, 115);
  });

  it("returns to the selected first commit on Home after manually scrolling elsewhere", async () => {
    view.element.style.cssText = "width:400px;height:120px;overflow:auto";
    const history = Array.from({ length: 1000 }, (_, i) => makeCommit(String(i)));
    await flushViews(() =>
      view.update({ ...view.props, commits: history, selectedCommitSha: "0" }),
    );
    view.element.scrollTop = 5000;
    view.element.dispatchEvent(new Event("scroll"));
    assert.equal(messageFor("0"), null);
    await flushViews(() => lumine.commands.dispatch(view.element, "core:move-to-top"));
    assert.ok(messageFor("0")?.closest("li").classList.contains("is-selected"));
    assert.ok(view.element.scrollTop < 50);
  });

  it("rebinds replacement data at the same SHA without keeping the old click target", async () => {
    const replacement = { ...makeCommit("third"), getMessageSubject: () => "Updated" };
    const before = messageFor("third");
    await flushViews(() =>
      view.update({ ...view.props, commits: [commits[0], commits[1], replacement] }),
    );
    assert.equal(messageFor("third"), before);
    assert.equal(before.textContent, "Updated");
    lumine.commands.dispatch(before, "git-panel:copy-commit-subject");
    assert.deepEqual(globalThis.callArgs(clipboard.write), [["Updated"]]);
  });

  describe("loading older history", () => {
    const scrollEnd = { currentTarget: { scrollHeight: 500, scrollTop: 400, clientHeight: 100 } };
    let loadMore;

    beforeEach(async (t) => {
      loadMore = t.mock.fn(async () => false);
      await flushViews(() =>
        view.update({ ...view.props, hasMoreCommits: true, loadMoreCommits: loadMore }),
      );
    });

    it("does not mistake a hidden scrollport for the end of history", async () => {
      view.element.style.display = "none";
      await view.loadMoreCommitsAtScrollEnd({ currentTarget: view.element });
      assert.equal(loadMore.mock.callCount(), 0);
    });

    it("releases a declined request so a later scroll can retry unchanged history", async () => {
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 1);

      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 2);
    });

    it("releases a failed request without automatically retrying it", async () => {
      const error = new Error("Cannot load history");
      const mockFailure = error;
      loadMore.mock.mockImplementation(() => Promise.reject(mockFailure));

      await assert.rejects(
        view.loadMoreCommitsAtScrollEnd(scrollEnd),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(error),
      );
      await globalThis.flushMicrotasks();
      assert.equal(loadMore.mock.callCount(), 1);

      loadMore.mock.mockImplementation(async () => false);
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 2);
    });

    it("prevents overlapping requests until the current load and render finish", async () => {
      const loading = Promise.withResolvers();
      const mockResult = loading.promise;
      loadMore.mock.mockImplementation(() => mockResult);
      const pending = view.loadMoreCommitsAtScrollEnd(scrollEnd);

      await flushViews(() =>
        view.update({ ...view.props, commits: [...commits, makeCommit("older")] }),
      );
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 1);

      loading.resolve();
      await pending;
      loadMore.mock.mockImplementation(async () => false);
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 2);
    });

    it("does not let an old repository's completion unlock the new repository's request", async () => {
      const previousLoading = Promise.withResolvers();
      const currentLoading = Promise.withResolvers();
      loadMore.mock.mockImplementation(
        globalThis.mockResult.sequence([previousLoading.promise, currentLoading.promise]),
      );
      const previous = view.loadMoreCommitsAtScrollEnd(scrollEnd);

      await flushViews(() => view.update({ ...view.props, repository: {} }));
      const current = view.loadMoreCommitsAtScrollEnd(scrollEnd);
      previousLoading.resolve();
      await previous;
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 2);

      currentLoading.resolve();
      await current;
      loadMore.mock.mockImplementation(async () => false);
      await view.loadMoreCommitsAtScrollEnd(scrollEnd);
      assert.equal(loadMore.mock.callCount(), 3);
    });
  });
});
