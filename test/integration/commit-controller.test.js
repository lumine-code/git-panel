import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import CommitController from "../../lib/controllers/commit-controller.js";
import { textSource } from "../../lib/text-source.js";
import path from "node:path";

describe("CommitController existing editor activation", () => {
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
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [
        [
          path.join(gitDirectory, "LUMINE_COMMIT_EDITMSG"),
          {
            exact: true,
          },
        ],
      ],
    );
    assert.deepEqual(
      controller.props.commit.mock.calls.map((call) => call.arguments),
      [
        [
          "expanded",
          {
            amend: false,
            coAuthors: [],
            verbatim: false,
          },
        ],
      ],
    );
  });

  it("routes the expanded commit editor through the workspace", async (t) => {
    const editor = { getPath: () => "COMMIT_EDITMSG" };
    const workspace = {
      open: t.mock.fn(
        ((value) => () => {
          return value;
        })(Promise.resolve(editor)),
      ),
    };
    const controller = Object.create(CommitController.prototype);
    controller.props = { workspace };
    controller.getCommitMessageEditors = () => [editor];

    await controller.activateCommitMessageEditor();

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        workspace.open.mock.calls,
        [editor, { searchAllPanes: true }],
      ),
    );
  });
});
