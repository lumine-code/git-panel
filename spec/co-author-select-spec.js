/** @babel */
import path from "path";
import { ipcRenderer } from "electron";
import CoAuthorSelect from "../lib/views/co-author-select.js";
import CoAuthorForm from "../lib/views/co-author-form.js";
import GitIdentityView from "../lib/views/git-identity-view.js";
import CommitView from "../lib/views/commit-view.js";
import Author from "../lib/models/author.js";
import { flushViews } from "./helpers/etch.js";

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
    jasmine.attachToDOM(picker.element);
    return picker;
  }

  it("filters by name and email, selects with the keyboard, and removes the last chip", async () => {
    const onChange = jasmine.createSpy("selected authors");
    createPicker({ onChange });
    const input = picker.element.querySelector("input");
    input.value = "grace@";
    await flushViews(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    expect(picker.getOptions().map((author) => author.getEmail())).toEqual([
      "grace@example.com",
      "Add new author",
    ]);
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    await flushViews(() => picker.handleKey(13));
    expect(onChange).toHaveBeenCalledOnceWith([authors[1]]);
    await flushViews(() => picker.update({ options: authors, value: [authors[1]], onChange }));
    await flushViews(() => picker.handleKey(8));
    expect(onChange.calls.mostRecent().args[0]).toEqual([]);
  });

  it("passes the typed new author's name to the author form", async () => {
    const onChange = jasmine.createSpy("new author");
    createPicker({ onChange });
    await flushViews(() => picker.updateState({ search: "New Person", open: true, focused: 0 }));
    expect(picker.getOptions().length).toBe(1);
    await flushViews(() => picker.handleKey(13));
    const [author] = onChange.calls.mostRecent().args[0];
    expect(author.isNew()).toBe(true);
    expect(author.getFullName()).toBe("New Person");
  });

  it("opens a scrollable author menu without resizing the commit controls", async () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "..", "styles", "main.css"),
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
      expect(picker.element.getBoundingClientRect().height).toBe(closedHeight);
      expect(menu.clientHeight).toBeGreaterThan(0);
      expect(menu.scrollHeight).toBeGreaterThan(menu.clientHeight);
      await flushViews(() => picker.handleKey(35));
      expect(menu.scrollTop).toBeGreaterThan(0);
      expect(picker.refs.input.getAttribute("aria-activedescendant")).toBe(picker.refs.focused.id);
    } finally {
      stylesheet.dispose();
    }
  });

  it("routes the focused author to the exclusion command and releases unused keys", async () => {
    const config = { get: () => "previous@example.com", set: jasmine.createSpy("exclude user") };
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
    expect(config.set).toHaveBeenCalledOnceWith(
      "git-panel.excludedUsers",
      "previous@example.com, grace@example.com",
    );
    await flushViews(() => picker.handleKey(27));
    const event = { abortKeyBinding: jasmine.createSpy("allow native input") };
    expect(picker.handleKey(46, event)).toBe(false);
    expect(event.abortKeyBinding).toHaveBeenCalled();
  });

  it("preserves the input, keyboard choice and manual scroll through a native wheel gesture", async () => {
    jasmine.useRealClock();
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "..", "styles", "main.css"),
    );
    const options = Array.from(
      { length: 80 },
      (_, i) => new Author(`author-${i}@example.com`, `Author ${i}`),
    );
    const onChange = jasmine.createSpy("select");
    const onFocusedAuthor = jasmine.createSpy("focus");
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
      expect(picker.getFocusedAuthor()).toBe(options[4]);
      onFocusedAuthor.calls.reset();
      const wheel = jasmine.createSpy("native wheel");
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
      expect(wheel.calls.mostRecent().args[0].isTrusted).toBeTrue();
      expect(menu.hasAttribute("data-scroll-hover-muted")).toBeTrue();
      const offset = menu.scrollTop;
      await flushViews(() => picker.invalidate());
      expect(menu.scrollTop).toBe(offset);
      expect(document.activeElement).toBe(input);
      expect(input.getAttribute("aria-activedescendant")).toBe(menu.children[4].id);
      expect(menu.children[4].getAttribute("aria-selected")).toBe("true");
      expect(onFocusedAuthor).not.toHaveBeenCalled();
      await send({ type: "keyDown", keyCode: "Enter" });
      await send({ type: "keyUp", keyCode: "Enter" });
      await wait(() => onChange.calls.any());
      expect(onChange).toHaveBeenCalledOnceWith([options[4]]);
      expect(document.activeElement).toBe(input);
    } finally {
      await send({ type: "mouseMove", x: 1, y: 1 });
      stylesheet.dispose();
    }
  });

  it("resumes hover on pointer movement without revealing a row and keeps clicks independent", async () => {
    const onChange = jasmine.createSpy("select");
    createPicker({ onChange });
    await flushViews(() => picker.handleKey(40));
    const menu = picker.element.querySelector('[role="listbox"]');
    const option = menu.children[1];
    const reveal = spyOn(option, "scrollIntoView");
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
    expect(picker.getFocusedAuthor()).toBe(authors[0]);
    menu.removeAttribute("data-scroll-hover-muted");
    move("touch");
    expect(picker.getFocusedAuthor()).toBe(authors[0]);
    await flushViews(() => move("mouse"));
    expect(picker.getFocusedAuthor()).toBe(authors[1]);
    expect(reveal).not.toHaveBeenCalled();
    menu.setAttribute("data-scroll-hover-muted", "");
    menu.children[0].click();
    expect(onChange).toHaveBeenCalledOnceWith([authors[0]]);
  });

  it("submits a co-author from the email editor and rejects an invalid draft", async () => {
    const onSubmit = jasmine.createSpy("submit");
    const form = new CoAuthorForm({ name: "Author", commands: lumine.commands, onSubmit });
    jasmine.attachToDOM(form.element);
    try {
      const email = form.dialog.getFieldEditor("email");
      await lumine.commands.dispatch(email.getElement(), "core:confirm");
      expect(onSubmit).not.toHaveBeenCalled();
      email.setText("author@example.com");
      await lumine.commands.dispatch(email.getElement(), "core:confirm");
      expect(onSubmit.calls.first().args[0].getEmail()).toBe("author@example.com");
    } finally {
      await form.destroy();
    }
  });

  it("keeps global identity writes behind the explicit global button", async () => {
    const setLocal = jasmine.createSpy("local").and.resolveTo();
    const setGlobal = jasmine.createSpy("global").and.resolveTo();
    const form = new GitIdentityView({
      username: "A",
      email: "a@example.com",
      setLocal,
      setGlobal,
      canWriteLocal: true,
    });
    jasmine.attachToDOM(form.element);
    try {
      form.dialog.confirm();
      await flushViews(() => {});
      expect(setLocal).toHaveBeenCalledOnceWith({ username: "A", email: "a@example.com" });
      expect(setGlobal).not.toHaveBeenCalled();
      form.element.querySelector('[aria-label="Use for all repositories"]').click();
      expect(setGlobal).toHaveBeenCalledTimes(1);
    } finally {
      await form.destroy();
    }
  });

  it("keeps valid form state consistent when an email becomes invalid again", async () => {
    const form = new CoAuthorForm({ name: "New Person", commands: lumine.commands });
    jasmine.attachToDOM(form.element);
    try {
      const input = form.dialog.getFieldEditor("email");
      await flushViews(() => input.setText("person@example.com"));
      expect(form.state.submitDisabled).toBe(false);
      await flushViews(() => input.setText("invalid"));
      expect(form.state.submitDisabled).toBe(true);
      expect(form.element.querySelector(".btn-primary").disabled).toBe(true);
    } finally {
      await form.destroy();
    }
  });
});
