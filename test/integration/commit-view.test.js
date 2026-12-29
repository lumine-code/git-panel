/** @babel */
/** @jsx h */
import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { createRequire } from "node:module";
import path from "path";

import { h, flushViews, createViewHost } from "../helpers/etch.js";
import { Disposable, TextBuffer } from "lumine";

import CommitView from "../../lib/views/commit-view.js";

const require = createRequire(import.meta.url);

describe("the commit view controls", () => {
  let container, root, messageBuffer, tooltipManager, config, currentBranch;

  beforeEach((t) => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createViewHost(container);
    messageBuffer = new TextBuffer();
    const disposable = () => ({ dispose() {} });
    tooltipManager = {
      add: t.mock.fn(disposable),
      addComposite: t.mock.fn(disposable),
    };
    config = {
      get: () => false,
      onDidChange: () => new Disposable(),
    };
    currentBranch = {
      getName: () => "main",
      isDetached: () => false,
      isPresent: () => true,
    };
  });

  afterEach(async () => {
    await flushViews(async () => root.destroy());
    messageBuffer.destroy();
    container.remove();
  });

  async function renderCommitView(overrides = {}) {
    await flushViews(async () => {
      root.update(
        <CommitView
          workspace={lumine.workspace}
          commands={lumine.commands}
          tooltips={tooltipManager}
          config={config}
          stagedChangesExist={false}
          mergeConflictsExist={false}
          prepareToCommit={() => Promise.resolve(true)}
          commit={() => Promise.resolve()}
          abortMerge={() => {}}
          maximumCharacterLimit={72}
          messageBuffer={messageBuffer}
          isMerging={false}
          isCommitting={false}
          lastCommit={{ isPresent: () => true }}
          currentBranch={currentBranch}
          toggleExpandedCommitMessageEditor={() => {}}
          deactivateCommitBox={false}
          userStore={{}}
          {...overrides}
          selectedCoAuthors={[]}
          updateSelectedCoAuthors={() => {}}
        />,
      );
    });
  }

  it("uses cached message validity during availability queries and observes edits", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    messageBuffer.setText("message");
    await renderCommitView({ stagedChangesExist: true });
    const read = t.mock.method(messageBuffer, "getText");
    const target = lumine.workspace.getElement();
    for (let i = 0; i < 5; i++)
      assert.equal(lumine.commands.canDispatch(target, "git-panel:commit"), true);
    assert.equal(read.mock.callCount(), 0);
    messageBuffer.setText("# comment only");
    assert.equal(lumine.commands.canDispatch(target, "git-panel:commit"), false);
  });

  it("invalidates global commit availability only when its Boolean result changes", async (t) => {
    messageBuffer.setText("first");
    await renderCommitView({ stagedChangesExist: true });
    const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
    messageBuffer.setText("second valid message");
    assert.equal(invalidate.mock.callCount(), 0);
    messageBuffer.setText("# comment");
    assert.equal(invalidate.mock.callCount(), 1);
  });

  it("allows a first commit while refusing to amend an unborn HEAD", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    messageBuffer.setText("first commit");
    await renderCommitView({
      stagedChangesExist: true,
      lastCommit: { isPresent: () => true, isUnbornRef: () => true },
    });
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "git-panel:commit"),
      true,
    );
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "git-panel:amend-last-commit"),
      false,
    );
  });

  it("keeps the character count immediately before the expand button in the message toolbar", async () => {
    await renderCommitView();

    const editor = container.querySelector(".git-panel-CommitView-editor");
    const controls = editor.querySelector(".git-panel-CommitView-editorControls");
    const messageEditor = editor.querySelector("lumine-text-editor");
    const characterCount = controls.querySelector(".git-panel-CommitView-remaining-characters");
    const expandButton = controls.querySelector(".git-panel-CommitView-expandButton");
    const bar = container.querySelector(".git-panel-CommitView-bar");

    assert.ok(messageEditor.classList.contains("git-panel-CommitView-messageEditor"));
    assert.equal(characterCount.nextElementSibling, expandButton);
    assert.equal(bar.querySelector(".git-panel-CommitView-remaining-characters"), null);
    const visibleControls = [...bar.children].filter((element) => !element.hidden);
    assert.equal(visibleControls.at(-1), bar.querySelector(".git-panel-CommitView-commit"));
  });

  it("leaves the commit controls untouched while moving within a message line", async () => {
    messageBuffer.setText("message");
    await renderCommitView();
    const editor = container.querySelector("lumine-text-editor").getModel();
    const label = container.querySelector(".git-panel-CommitView-remaining-characters");
    const commit = container.querySelector(".git-panel-CommitView-commit");
    const observer = new MutationObserver(() => {});
    try {
      observer.observe(label, { childList: true, attributes: true });
      observer.observe(commit, { attributes: true, attributeFilter: ["disabled"] });
      for (let column = 1; column < 6; column++) editor.setCursorBufferPosition([0, column]);
      assert.equal(observer.takeRecords().length, 0);
      messageBuffer.append("!");
      assert.equal(label.textContent, "64");
    } finally {
      observer.disconnect();
    }
  });

  it("shows the hard-wrap control when a message gains a body and hides it when cleared", async () => {
    await renderCommitView();
    const button = container.querySelector(".git-panel-CommitView-hardwrap");
    assert.equal(button.children.length, 0);

    await flushViews(() => messageBuffer.setText("Subject\n\nMessage body."));
    assert.notEqual(button.querySelector("svg"), null);

    await flushViews(() => messageBuffer.setText(""));
    assert.equal(button.children.length, 0);
  });

  it("does not scroll an empty commit editor past the end", async () => {
    const previousScrollPastEnd = lumine.config.get("editor.scrollPastEnd");
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    container.style.width = "400px";
    container.style.setProperty("--editor-line-height", "24px");

    try {
      lumine.config.set("editor.scrollPastEnd", true);
      await renderCommitView();

      const messageEditor = container.querySelector(".git-panel-CommitView-messageEditor");
      const editorComponent = messageEditor.getComponent();
      const verticalScrollbar = messageEditor.querySelector(".vertical-scrollbar");
      await globalThis.waitForFrames(() => editorComponent.hasInitialMeasurements, {
        description: "commit editor measurements",
      });

      assert.equal(messageEditor.getModel().getScrollPastEnd(), false);
      assert.equal(messageEditor.getMaxScrollTop(), 0);
      assert.equal(editorComponent.canScrollVertically(), false);
      assert.equal(getComputedStyle(verticalScrollbar).visibility, "hidden");
    } finally {
      lumine.config.set("editor.scrollPastEnd", previousScrollPastEnd);
      await globalThis.flushMicrotasks();
      stylesheet.dispose();
    }
  });

  it("targets the message editor and commit button with their own context menus", () => {
    const menu = require("../../menus/main.json")["context-menu"];
    assert.deepEqual(
      menu[".git-panel-CommitView-messageEditor"].map((item) => item.command).filter(Boolean),
      ["git-panel:toggle-expanded-commit-message-editor"],
    );
    assert.deepEqual(
      menu[".git-panel-CommitView-commit"].map((item) => item.command).filter(Boolean),
      ["git-panel:commit", "git-panel:amend-last-commit"],
    );
  });
});
