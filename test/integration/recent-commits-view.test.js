import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import RecentCommitsView from "../../lib/views/recent-commits-view.js";
import { flushViews } from "../helpers/etch.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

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

    assert.deepEqual(
      openCommit.mock.calls.map((call) => call.arguments),
      [[{ sha: "third", preserveFocus: true }]],
    );
  });

  it("opens a valid keyboard selection and supports the first and last row commands", () => {
    view.element.focus();
    lumine.commands.dispatch(view.element, "core:confirm");
    lumine.commands.dispatch(view.element, "core:move-to-top");
    lumine.commands.dispatch(view.element, "core:move-to-bottom");

    assert.deepEqual(
      openCommit.mock.calls.map((call) => call.arguments),
      [[{ sha: "second", preserveFocus: false }]],
    );
    assert.equal(view.props.selectFirstCommit.mock.callCount(), 1);
    assert.equal(view.props.selectLastCommit.mock.callCount(), 1);
  });

  it("reveals navigation even when the controller keeps the same commit selected", (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    lumine.commands.dispatch(view.element, "core:move-down");
    assert.equal(view.props.selectNextCommit.mock.callCount(), 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        reveal.mock.calls,
        [view.element],
      ),
    );
    reveal.mock.resetCalls();
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    assert.equal(reveal.mock.callCount(), 0);
  });

  for (const command of ["core:confirm", "git-panel:dive"]) {
    it(`signals accepted ${command} once without changing the history scroll offset`, (t) => {
      const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
      const before = view.element.scrollTop;
      lumine.commands.dispatch(view.element, command);
      assert.deepEqual(
        openCommit.mock.calls.map((call) => call.arguments),
        [[{ sha: "second", preserveFocus: false }]],
      );
      assert.equal(view.element.scrollTop, before);
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[view.element]],
      );
    });
  }

  it("reports accepted navigation before the opener replaces the selected history state", async (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    openCommit.mock.mockImplementation(() => {
      assert.deepEqual(
        reveal.mock.calls.map((call) => call.arguments),
        [[view.element]],
      );
      return view.update({ ...view.props, selectedCommitSha: "" });
    });

    await lumine.commands.dispatch(view.element, "git-panel:dive");

    assert.deepEqual(
      openCommit.mock.calls.map((call) => call.arguments),
      [[{ sha: "second", preserveFocus: false }]],
    );
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[view.element]],
    );
  });

  it("makes copy and checkout commands available at the focused history root", () => {
    view.element.focus();
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-sha");
    lumine.commands.dispatch(view.element, "git-panel:copy-commit-subject");
    lumine.commands.dispatch(view.element, "git-panel:checkout-to-commit");

    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [["second"], ["Subject second"]],
    );
    assert.deepEqual(
      checkout.mock.calls.map((call) => call.arguments),
      [["second"]],
    );
  });

  it("acts on the command's target row when it differs from the keyboard selection", () => {
    const target = messageFor("third");
    lumine.commands.dispatch(target, "git-panel:copy-commit-sha");
    lumine.commands.dispatch(target, "git-panel:copy-commit-subject");
    lumine.commands.dispatch(target, "git-panel:checkout-to-commit");

    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [["third"], ["Subject third"]],
    );
    assert.deepEqual(
      checkout.mock.calls.map((call) => call.arguments),
      [["third"]],
    );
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
    assert.deepEqual(
      selectCommit.mock.calls.map((call) => call.arguments),
      [["third"]],
    );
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
    assert.deepEqual(
      selectCommit.mock.calls.map((call) => call.arguments),
      [["third"]],
    );
    assert.equal(document.activeElement, view.element);
    assert.equal(openCommit.mock.callCount(), 0);
  });

  it("keeps Undo mouse interactions separate from row selection and opening", () => {
    const button = view.element.querySelector(".git-panel-RecentCommit-undoButton");
    for (const buttonNumber of [0, 1, 2]) mouse(button, "mousedown", buttonNumber);
    mouse(button, "click", 0);

    assert.deepEqual(
      undoLastCommit.mock.calls.map((call) => call.arguments),
      [[]],
    );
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

  describe("loading older history", () => {
    const scrollEnd = { currentTarget: { scrollHeight: 500, scrollTop: 400, clientHeight: 100 } };
    let loadMore;

    beforeEach(async (t) => {
      loadMore = t.mock.fn(async () => false);
      await flushViews(() =>
        view.update({ ...view.props, hasMoreCommits: true, loadMoreCommits: loadMore }),
      );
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
      const loading = deferred();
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
      const previousLoading = deferred();
      const currentLoading = deferred();
      loadMore.mock.mockImplementation(
        (
          (values) => () =>
            values.shift()
        )([previousLoading.promise, currentLoading.promise]),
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
