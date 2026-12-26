import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import { ipcRenderer } from "electron";
import CoAuthorSelect from "../../lib/views/co-author-select.js";
import CoAuthorForm from "../../lib/views/co-author-form.js";
import GitIdentityView from "../../lib/views/git-identity-view.js";
import CommitView from "../../lib/views/commit-view.js";
import Author from "../../lib/models/author.js";
import { flushViews } from "../helpers/etch.js";

describe("the native co-author picker", () => {
  let picker;
  const authors = [
    new Author("ada@example.com", "Ada Lovelace"),
    new Author("grace@example.com", "Grace Hopper"),
  ];

  afterEach(async () => {
    await picker?.destroy();
    picker = null;
  });

  function createPicker(options = {}) {
    picker = new CoAuthorSelect({ options: authors, value: [], ...options });
    globalThis.attachToDOM(picker.element);
    return picker;
  }

  it("filters by name and email, selects with the keyboard, and removes the last chip", async (t) => {
    const onChange = t.mock.fn();
    createPicker({ onChange });
    const input = picker.element.querySelector("input");
    input.value = "grace@";
    await flushViews(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    assert.deepEqual(
      picker.getOptions().map((author) => author.getEmail()),
      ["grace@example.com", "Add new author"],
    );
    assert.equal(input.getAttribute("role"), "combobox");
    assert.equal(input.getAttribute("aria-expanded"), "true");
    await flushViews(() => picker.handleKey(13));
    assert.deepEqual(
      onChange.mock.calls.map((call) => call.arguments),
      [[[authors[1]]]],
    );
    await flushViews(() => picker.update({ options: authors, value: [authors[1]], onChange }));
    await flushViews(() => picker.handleKey(8));
    assert.deepEqual(onChange.mock.calls.at(-1).arguments[0], []);
  });

  it("passes the typed new author's name to the author form", async (t) => {
    const onChange = t.mock.fn();
    createPicker({ onChange });
    await flushViews(() => picker.updateState({ search: "New Person", open: true, focused: 0 }));
    assert.equal(picker.getOptions().length, 1);
    await flushViews(() => picker.handleKey(13));
    const [author] = onChange.mock.calls.at(-1).arguments[0];
    assert.equal(author.isNew(), true);
    assert.equal(author.getFullName(), "New Person");
  });

  it("opens a scrollable author menu without resizing the commit controls", async () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const options = Array.from(
      { length: 80 },
      (_, index) => new Author(`author-${index}@example.com`, `Author ${index}`),
    );
    createPicker({ className: "git-panel-CommitView-coAuthorEditor", options });
    picker.element.style.width = "300px";
    const closedHeight = picker.element.getBoundingClientRect().height;
    try {
      await flushViews(() => picker.updateState({ open: true }));
      const menu = picker.element.querySelector('[role="listbox"]');
      assert.equal(picker.element.getBoundingClientRect().height, closedHeight);
      assert.ok(menu.clientHeight > 0);
      assert.ok(menu.scrollHeight > menu.clientHeight);
      await flushViews(() => picker.handleKey(35));
      assert.ok(menu.scrollTop > 0);
      assert.equal(picker.refs.input.getAttribute("aria-activedescendant"), picker.refs.focused.id);
    } finally {
      stylesheet.dispose();
    }
  });

  it("routes the focused author to the exclusion command and releases unused keys", async (t) => {
    const config = { get: () => "previous@example.com", set: t.mock.fn() };
    const commit = Object.create(CommitView.prototype);
    commit.props = { config };
    createPicker({
      onFocusedAuthor: (author) => {
        commit.focusedCoAuthor = author;
      },
    });
    await flushViews(() => picker.handleKey(40));
    await flushViews(() => picker.handleKey(40));
    commit.excludeCoAuthor();
    assert.deepEqual(
      config.set.mock.calls.map((call) => call.arguments),
      [["git-panel.excludedUsers", "previous@example.com, grace@example.com"]],
    );
    await flushViews(() => picker.handleKey(27));
    const event = { abortKeyBinding: t.mock.fn() };
    assert.equal(picker.handleKey(46, event), false);
    assert.ok(event.abortKeyBinding.mock.callCount() > 0);
  });

  it("preserves the input, keyboard choice and manual scroll through a native wheel gesture", async (t) => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const options = Array.from(
      { length: 80 },
      (_, i) => new Author(`author-${i}@example.com`, `Author ${i}`),
    );
    const onChange = t.mock.fn();
    const onFocusedAuthor = t.mock.fn();
    const send = (event) => ipcRenderer.invoke("lumine:window", "sendInputEvent", event);
    const wait = (test) => globalThis.waitForFrames(test, { frames: 30 });
    createPicker({
      className: "git-panel-CommitView-coAuthorEditor native-key-bindings",
      options,
      onChange,
      onFocusedAuthor,
    });
    picker.element.style.cssText = "position:fixed;left:40px;top:70vh;width:300px;z-index:100";
    try {
      picker.focus();
      await flushViews(() => picker.handleKey(40));
      const { input } = picker.refs;
      const menu = picker.element.querySelector('[role="listbox"]');
      const rect = menu.children[3].getBoundingClientRect();
      const point = { x: Math.round(rect.left + 32), y: Math.round(rect.top + rect.height / 2) };
      await send({ type: "mouseMove", ...point });
      await wait(() => picker.state.focused === 3);
      await flushViews(() => picker.handleKey(40));
      assert.equal(picker.getFocusedAuthor(), options[4]);
      onFocusedAuthor.mock.resetCalls();
      const wheel = t.mock.fn();
      menu.addEventListener("wheel", wheel, { once: true });
      await send({ type: "mouseWheel", ...point, deltaX: 0, deltaY: -180 });
      let previous = 0;
      let settled = 0;
      await wait(() => {
        const top = menu.scrollTop;
        settled = top > 0 && top === previous ? settled + 1 : 0;
        previous = top;
        return settled >= 3;
      });
      assert.equal(wheel.mock.calls.at(-1).arguments[0].isTrusted, true);
      assert.equal(menu.hasAttribute("data-scroll-hover-muted"), true);
      const offset = menu.scrollTop;
      await flushViews(() => picker.invalidate());
      assert.equal(menu.scrollTop, offset);
      assert.equal(document.activeElement, input);
      assert.equal(input.getAttribute("aria-activedescendant"), menu.children[4].id);
      assert.equal(menu.children[4].getAttribute("aria-selected"), "true");
      assert.equal(onFocusedAuthor.mock.callCount(), 0);
      await send({ type: "keyDown", keyCode: "Enter" });
      await send({ type: "keyUp", keyCode: "Enter" });
      await wait(() => onChange.mock.callCount() > 0);
      assert.deepEqual(
        onChange.mock.calls.map((call) => call.arguments),
        [[[options[4]]]],
      );
      assert.equal(document.activeElement, input);
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
      stylesheet.dispose();
    }
  });

  it("resumes hover on pointer movement without revealing a row and keeps clicks independent", async (t) => {
    const onChange = t.mock.fn();
    createPicker({ onChange });
    await flushViews(() => picker.handleKey(40));
    const menu = picker.element.querySelector('[role="listbox"]');
    const option = menu.children[1];
    const reveal = t.mock.method(option, "scrollIntoView", () => {});
    const move = (pointerType) =>
      option.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerType,
          bubbles: true,
          clientX: 20,
          clientY: 40,
        }),
      );
    menu.setAttribute("data-scroll-hover-muted", "");
    option.dispatchEvent(new MouseEvent("mouseenter"));
    move("mouse");
    assert.equal(picker.getFocusedAuthor(), authors[0]);
    menu.removeAttribute("data-scroll-hover-muted");
    move("touch");
    assert.equal(picker.getFocusedAuthor(), authors[0]);
    await flushViews(() => move("mouse"));
    assert.equal(picker.getFocusedAuthor(), authors[1]);
    assert.equal(reveal.mock.callCount(), 0);
    menu.setAttribute("data-scroll-hover-muted", "");
    menu.children[0].click();
    assert.deepEqual(
      onChange.mock.calls.map((call) => call.arguments),
      [[[authors[0]]]],
    );
  });

  it("submits a co-author from the email editor and rejects an invalid draft", async (t) => {
    const onSubmit = t.mock.fn();
    const form = new CoAuthorForm({ name: "Author", commands: lumine.commands, onSubmit });
    globalThis.attachToDOM(form.element);
    try {
      const email = form.dialog.getFieldEditor("email");
      await lumine.commands.dispatch(email.getElement(), "core:confirm");
      assert.equal(onSubmit.mock.callCount(), 0);
      email.setText("author@example.com");
      await lumine.commands.dispatch(email.getElement(), "core:confirm");
      assert.equal(onSubmit.mock.calls.at(0).arguments[0].getEmail(), "author@example.com");
    } finally {
      await form.destroy();
    }
  });

  it("keeps global identity writes behind the explicit global button", async (t) => {
    const setLocal = t.mock.fn(async () => {});
    const setGlobal = t.mock.fn(async () => {});
    const form = new GitIdentityView({
      username: "A",
      email: "a@example.com",
      setLocal,
      setGlobal,
      canWriteLocal: true,
    });
    globalThis.attachToDOM(form.element);
    try {
      form.dialog.confirm();
      await flushViews(() => {});
      assert.deepEqual(
        setLocal.mock.calls.map((call) => call.arguments),
        [[{ username: "A", email: "a@example.com" }]],
      );
      assert.equal(setGlobal.mock.callCount(), 0);
      form.element.querySelector('[aria-label="Use for all repositories"]').click();
      assert.equal(setGlobal.mock.callCount(), 1);
    } finally {
      await form.destroy();
    }
  });

  it("keeps valid form state consistent when an email becomes invalid again", async () => {
    const form = new CoAuthorForm({ name: "New Person", commands: lumine.commands });
    globalThis.attachToDOM(form.element);
    try {
      const input = form.dialog.getFieldEditor("email");
      await flushViews(() => input.setText("person@example.com"));
      assert.equal(form.state.submitDisabled, false);
      await flushViews(() => input.setText("invalid"));
      assert.equal(form.state.submitDisabled, true);
      assert.equal(form.element.querySelector(".btn-primary").disabled, true);
    } finally {
      await form.destroy();
    }
  });
});
