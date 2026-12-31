import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { createViewModel, flushViews } from "../helpers/etch.js";

import GitTabHeaderController from "../../lib/controllers/git-tab-header-controller.js";
import GitTabHeaderView from "../../lib/views/git-tab-header-view.js";
import Author, { nullAuthor } from "../../lib/models/author.js";

function repositoryUnavailable() {
  const error = new Error(
    "Git repository is unavailable during history: working-directory-missing",
  );
  error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
  return error;
}

describe("repository selection during background updates", () => {
  function mountHeader(t) {
    const header = new GitTabHeaderView({
      workdir: "first",
      workdirs: ["first", "second", "third"],
      committer: nullAuthor,
      handleWorkDirSelect: t.mock.fn(),
    });
    t.after(() => header.destroy());
    globalThis.attachToDOM(header.element);
    return header;
  }

  it("preserves the highlighted option in an open repository menu", async (t) => {
    const header = mountHeader(t);
    const select = header.selectRef.controller;
    await select.open();
    const menu = document.getElementById(select.element.getAttribute("aria-controls"));
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const active = document.getElementById(menu.getAttribute("aria-activedescendant"));
    assert.equal(active.textContent, "second");
    const original = select.element.querySelector(".select-box-label").firstChild;
    await flushViews(() =>
      header.update({
        ...header.props,
        workdirs: [...header.props.workdirs],
        contextLocked: true,
      }),
    );
    assert.ok(
      original === select.element.querySelector(".select-box-label").firstChild,
      "Label was replaced",
    );
    assert.ok(active.isConnected, "An unchanged popup should retain its rows");
    assert.equal(menu.getAttribute("aria-activedescendant"), active.id);
  });

  it("preserves a wheel preview through a refresh and retires it on an explicit choice", async (t) => {
    const header = mountHeader(t);
    const select = header.selectRef.controller;
    select.element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    assert.equal(select.value, "second");
    await flushViews(() => header.update({ ...header.props, contextLocked: true }));
    assert.equal(select.value, "second");
    select.setValue("third", { emit: true });
    assert.equal(header.wheelCommitTimeout, null);
    assert.deepEqual(globalThis.callArgs(header.props.handleWorkDirSelect), [["third"]]);
  });

  it("restores the active repository if a previewed folder disappears", async (t) => {
    const header = mountHeader(t);
    header.handleWheel(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
    await flushViews(() => header.update({ ...header.props, workdirs: ["first", "third"] }));
    assert.equal(header.selectRef.value, "first");
    assert.equal(header.wheelCommitTimeout, null);
    assert.equal(header.props.handleWorkDirSelect.mock.callCount(), 0);
  });

  it("does not override a newer active repository when a wheel preview expires", async (t) => {
    const header = mountHeader(t);
    const select = header.selectRef.controller;
    select.element.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
    assert.equal(select.value, "second");
    await flushViews(() => header.update({ ...header.props, workdir: "third" }));
    assert.equal(select.value, "third");
    assert.equal(header.wheelCommitTimeout, null);
    assert.equal(header.props.handleWorkDirSelect.mock.callCount(), 0);
  });

  it("drops the preview if the repository starts changing before the next render", async (t) => {
    const header = mountHeader(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    header.handleWheel(new WheelEvent("wheel", { deltaY: 120, cancelable: true }));
    const update = header.update({ ...header.props, changingWorkDir: true });
    t.mock.timers.tick(200);
    assert.equal(header.props.handleWorkDirSelect.mock.callCount(), 0);
    t.mock.timers.reset();
    await update;
    assert.equal(header.selectRef.value, "first");
  });

  it("expires partial steps and commits only the latest continuous preview", (t) => {
    const header = mountHeader(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const step = (deltaY) =>
      header.handleWheel(new WheelEvent("wheel", { deltaY, cancelable: true }));
    step(40);
    t.mock.timers.tick(200);
    step(30);
    assert.equal(header.selectRef.value, "first");
    step(30);
    assert.equal(header.selectRef.value, "second");
    t.mock.timers.tick(150);
    step(120);
    assert.equal(header.selectRef.value, "third");
    t.mock.timers.tick(150);
    step(-1);
    t.mock.timers.tick(199);
    assert.equal(header.props.handleWorkDirSelect.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.deepEqual(globalThis.callArgs(header.props.handleWorkDirSelect), [["third"]]);
    assert.equal(header.wheelCommitTimeout, null);
  });

  it("uses only unclaimed vertical input and normalizes line and page steps", (t) => {
    const header = mountHeader(t);
    const select = header.selectRef.controller;
    const parent = t.mock.fn();
    header.element.addEventListener("wheel", parent);
    const send = (options, claimed = false) => {
      const event = new WheelEvent("wheel", { cancelable: true, bubbles: true, ...options });
      if (claimed) event.preventDefault();
      select.element.dispatchEvent(event);
      return event;
    };
    assert.equal(send({ deltaX: 120 }).defaultPrevented, false);
    send({ deltaY: 120 }, true);
    assert.equal(header.wheelCommitTimeout, null);
    assert.equal(parent.mock.callCount(), 2);
    assert.equal(send({ deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: 3 }).defaultPrevented, true);
    assert.equal(select.value, "first");
    send({ deltaY: 12 });
    assert.equal(select.value, "second");
    send({ deltaY: 8 });
    send({ deltaMode: WheelEvent.DOM_DELTA_PAGE, deltaY: -1 });
    assert.equal(select.value, "first");
    assert.equal(parent.mock.callCount(), 2);
  });
});

describe("GitTabHeaderController committer refresh", () => {
  let controller;
  let previousAuthor;

  beforeEach((t) => {
    previousAuthor = new Author("previous@example.com", "Previous Author");
    controller = createViewModel(GitTabHeaderController, {
      repository: { isDestroyed: () => false, getCommitter: () => Promise.resolve(null) },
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
    controller.props.repository.getCommitter = () => Promise.reject(repositoryUnavailable());

    await controller.updateCommitter();

    assert.equal(controller.state.committer, nullAuthor);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("handles a background read aborted when its repository is destroyed", async () => {
    const error = new Error("The Git operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    controller.props.repository.getCommitter = () => Promise.reject(error);

    await controller.updateCommitter();

    assert.equal(controller.state.committer, nullAuthor);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("ignores an old repository read that completes after the replacement repository", async () => {
    const previous = Promise.withResolvers();
    const currentAuthor = new Author("current@example.com", "Current Author");
    controller.props.repository.getCommitter = () => previous.promise;
    const previousRefresh = controller.updateCommitter();

    controller.props.repository.getCommitter = () => Promise.resolve(currentAuthor);
    await controller.updateCommitter();
    previous.resolve(previousAuthor);
    await previousRefresh;

    assert.equal(controller.state.committer, currentAuthor);
    assert.equal(controller.updateState.mock.callCount(), 1);
  });

  it("does not clear a replacement avatar when the old repository read fails", async () => {
    const previous = Promise.withResolvers();
    const currentAuthor = new Author("current@example.com", "Current Author");
    controller.props.repository.getCommitter = () => previous.promise;
    const previousRefresh = controller.updateCommitter();

    controller.props.repository.getCommitter = () => Promise.resolve(currentAuthor);
    await controller.updateCommitter();
    previous.reject(repositoryUnavailable());
    await previousRefresh;

    assert.equal(controller.state.committer, currentAuthor);
    assert.equal(controller.updateState.mock.callCount(), 1);
    assert.equal(console.error.mock.callCount(), 0);
  });

  it("reports an unexpected current error without rejecting its background refresh", async () => {
    const error = new Error("Git configuration could not be read");
    controller.props.repository.getCommitter = () => {
      throw error;
    };

    await controller.updateCommitter();

    globalThis.assertCalledWith(console.error, "Unable to refresh Git committer", error);
    assert.equal(controller.state.committer, previousAuthor);
  });

  it("does not update or report errors after unmounting", async () => {
    const read = Promise.withResolvers();
    controller.props.repository.getCommitter = () => read.promise;
    const refresh = controller.updateCommitter();
    controller.willDestroy();
    read.reject(new Error("Old repository failed"));

    await refresh;

    assert.equal(controller.updateState.mock.callCount(), 0);
    assert.equal(console.error.mock.callCount(), 0);
  });
});
