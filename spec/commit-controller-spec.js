/** @babel */

import CommitController from "../lib/controllers/commit-controller.js";
import { textSource } from "../lib/text-source.js";
import path from "node:path";

describe("CommitController existing editor activation", () => {
  it("reads only the first expanded message from the worktree's private Git directory", () => {
    const gitDirectory = path.resolve("main", ".git", "worktrees", "second");
    const editor = { getBuffer: () => ({ getTextSnapshot: () => textSource("expanded") }) };
    const lookup = jasmine.createSpy("lookup").and.returnValue([editor, {}]);
    const controller = Object.create(CommitController.prototype);
    controller.props = {
      workspace: { getTextEditorsForPath: lookup },
      repository: { isPresent: () => true, getGitDirectoryPath: () => gitDirectory },
      commit: jasmine.createSpy("commit"),
    };
    controller.commit("collapsed");
    expect(lookup).toHaveBeenCalledOnceWith(path.join(gitDirectory, "LUMINE_COMMIT_EDITMSG"), {
      exact: true,
    });
    expect(controller.props.commit).toHaveBeenCalledOnceWith("expanded", {
      amend: false,
      coAuthors: [],
      verbatim: false,
    });
  });

  it("routes the expanded commit editor through the workspace", async () => {
    const editor = { getPath: () => "COMMIT_EDITMSG" };
    const workspace = {
      open: jasmine.createSpy("open").and.returnValue(Promise.resolve(editor)),
    };
    const controller = Object.create(CommitController.prototype);
    controller.props = { workspace };
    controller.getCommitMessageEditors = () => [editor];

    await controller.activateCommitMessageEditor();

    expect(workspace.open).toHaveBeenCalledWith(editor, { searchAllPanes: true });
  });
});
