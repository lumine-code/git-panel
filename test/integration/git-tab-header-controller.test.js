import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { createViewModel } from "../helpers/etch.js";

import GitTabHeaderController from "../../lib/controllers/git-tab-header-controller.js";
import Author, { nullAuthor } from "../../lib/models/author.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function repositoryUnavailable() {
  const error = new Error(
    "Git repository is unavailable during history: working-directory-missing",
  );
  error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
  return error;
}

describe("GitTabHeaderController committer refresh", () => {
  let controller;
  let previousAuthor;

  beforeEach((t) => {
    previousAuthor = new Author("previous@example.com", "Previous Author");
    controller = createViewModel(GitTabHeaderController, {
      getCommitter: () => Promise.resolve(null),
    });
    controller._isMounted = true;
    controller.state.committer = previousAuthor;
    t.mock.method(controller, "updateState", (state) => {
      controller.state = { ...controller.state, ...state };
    });
    t.mock.method(console, "error", () => {});
  });

  afterEach(() => controller.willDestroy());

  it("clears the avatar and handles a working directory disappearing during a refresh", async () => {
    controller.props.getCommitter = () => Promise.reject(repositoryUnavailable());

    await controller.updateCommitter();

    assert.equal(controller.state.committer, nullAuthor);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("handles a background read aborted when its repository is destroyed", async () => {
    const error = new Error("The Git operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    controller.props.getCommitter = () => Promise.reject(error);

    await controller.updateCommitter();

    assert.equal(controller.state.committer, nullAuthor);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("ignores an old repository read that completes after the replacement repository", async () => {
    const previous = deferred();
    const currentAuthor = new Author("current@example.com", "Current Author");
    controller.props.getCommitter = () => previous.promise;
    const previousRefresh = controller.updateCommitter();

    controller.props.getCommitter = () => Promise.resolve(currentAuthor);
    await controller.updateCommitter();
    previous.resolve(previousAuthor);
    await previousRefresh;

    assert.equal(controller.state.committer, currentAuthor);
    assert.equal(controller.updateState.mock.callCount(), 1);
  });

  it("does not clear a replacement avatar when the old repository read fails", async () => {
    const previous = deferred();
    const currentAuthor = new Author("current@example.com", "Current Author");
    controller.props.getCommitter = () => previous.promise;
    const previousRefresh = controller.updateCommitter();

    controller.props.getCommitter = () => Promise.resolve(currentAuthor);
    await controller.updateCommitter();
    previous.reject(repositoryUnavailable());
    await previousRefresh;

    assert.equal(controller.state.committer, currentAuthor);
    assert.equal(controller.updateState.mock.callCount(), 1);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("reports an unexpected current error without rejecting its background refresh", async () => {
    const error = new Error("Git configuration could not be read");
    controller.props.getCommitter = () => {
      throw error;
    };

    await controller.updateCommitter();

    assert.ok(
      console.error.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Unable to refresh Git committer", error]),
      ),
    );
    assert.equal(controller.state.committer, previousAuthor);
  });

  it("does not update or report errors after unmounting", async () => {
    const read = deferred();
    controller.props.getCommitter = () => read.promise;
    const refresh = controller.updateCommitter();
    controller.willDestroy();
    read.reject(new Error("Old repository failed"));

    await refresh;

    assert.equal(controller.updateState.mock.callCount(), 0);
    assert.equal(console.error.mock.callCount(), 0);
  });
});
