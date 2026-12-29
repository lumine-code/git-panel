import { describe, it } from "node:test";
import assert from "node:assert/strict";

import CommitController from "../../lib/controllers/commit-controller.js";
import { textSource } from "../../lib/text-source.js";
import path from "node:path";
import fs from "node:fs/promises";
import { Disposable, TextBuffer } from "lumine";
import { createViewModel } from "../helpers/etch.js";

describe("CommitController existing editor activation", () => {
  function prepare(t) {
    let close, add;
    const repository = {
      getGitDirectoryPath: () => path.resolve("private-git-directory"),
      getCommitMessage: () => "initial draft",
      isPresent: () => true,
      setCommitMessage: t.mock.fn(),
    };
    const workspace = {
      onDidDestroyPaneItem(callback) {
        close = callback;
        return new Disposable();
      },
      onDidAddTextEditor(callback) {
        add = callback;
        return new Disposable();
      },
      getTextEditorsForPath: () => [],
      open: t.mock.fn(async () => null),
    };
    const controller = createViewModel(CommitController, {
      workspace,
      repository,
      grammars: lumine.grammars,
    });
    t.after(() => controller.destroy());
    controller.didMount();
    const item = { getPath: () => controller.getCommitMessagePath(), setGrammar: () => {} };
    return {
      controller,
      workspace,
      close: () => close({ item }),
      add: () => add({ textEditor: item }),
    };
  }

  it("preserves typing in the commit box during a delayed read of its expanded editor", async (t) => {
    const { controller, close } = prepare(t);
    const disk = Promise.withResolvers();
    t.mock.method(TextBuffer, "load", () => disk.promise);
    const pending = close();
    controller.commitMessageBuffer.setText("newer draft");
    const old = new TextBuffer({ text: "earlier draft" });
    disk.resolve(old);
    await pending;
    assert.equal(old.isDestroyed(), true);
    assert.equal(controller.commitMessageBuffer.getText(), "newer draft");
  });

  for (const olderFirst of [true, false]) {
    it(`keeps the most recently closed editor's draft when the older read finishes ${olderFirst ? "first" : "last"}`, async (t) => {
      const { controller, close, add } = prepare(t);
      const first = Promise.withResolvers(),
        second = Promise.withResolvers();
      t.mock.method(
        TextBuffer,
        "load",
        globalThis.mockResult.sequence([first.promise, second.promise]),
      );
      const older = close();
      add();
      const newer = close();
      if (olderFirst) {
        first.resolve(new TextBuffer({ text: "earlier draft" }));
        await older;
        assert.equal(controller.commitMessageBuffer.getText(), "initial draft");
      }
      second.resolve(new TextBuffer({ text: "latest draft" }));
      await newer;
      if (!olderFirst) {
        first.resolve(new TextBuffer({ text: "earlier draft" }));
        await older;
      }
      assert.equal(controller.commitMessageBuffer.getText(), "latest draft");
    });
  }

  it("does not open a different repository's file after writing the original draft", async (t) => {
    const { controller, workspace } = prepare(t);
    const disk = Promise.withResolvers();
    const write = t.mock.method(fs, "writeFile", () => disk.promise);
    const opening = controller.openCommitMessageEditor(textSource("first draft"));
    assert.equal(write.mock.callCount(), 1);
    await controller.update({
      ...controller.props,
      repository: {
        ...controller.props.repository,
        getGitDirectoryPath: () => path.resolve("other-git-directory"),
      },
    });
    disk.resolve();
    await opening;
    assert.equal(workspace.open.mock.callCount(), 0);
  });

  it("reads only the first expanded message from the worktree's private Git directory", (t) => {
    const gitDirectory = path.resolve("main", ".git", "worktrees", "second");
    const editor = { getBuffer: () => ({ getTextSnapshot: () => textSource("expanded") }) };
    const mockResult = [editor, {}];
    const lookup = t.mock.fn(() => mockResult);
    const controller = Object.create(CommitController.prototype);
    controller.props = {
      workspace: { getTextEditorsForPath: lookup },
      repository: { isPresent: () => true, getGitDirectoryPath: () => gitDirectory },
      commit: t.mock.fn(),
    };
    controller.commit("collapsed");
    assert.deepEqual(globalThis.callArgs(lookup), [
      [
        path.join(gitDirectory, "LUMINE_COMMIT_EDITMSG"),
        {
          exact: true,
        },
      ],
    ]);
    assert.deepEqual(globalThis.callArgs(controller.props.commit), [
      [
        "expanded",
        {
          amend: false,
          coAuthors: [],
          verbatim: false,
        },
      ],
    ]);
  });

  it("routes the expanded commit editor through the workspace", async (t) => {
    const editor = { getPath: () => "COMMIT_EDITMSG" };
    const workspace = {
      open: t.mock.fn(globalThis.mockResult.value(Promise.resolve(editor))),
    };
    const controller = Object.create(CommitController.prototype);
    controller.props = { workspace };
    controller.getCommitMessageEditors = () => [editor];

    await controller.activateCommitMessageEditor();

    globalThis.assertCalledWith(workspace.open, editor, { searchAllPanes: true });
  });
});
