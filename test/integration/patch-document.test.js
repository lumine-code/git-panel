import { describe, it } from "node:test";
import assert from "node:assert/strict";

import path from "path";
import PatchDocument from "../../lib/models/patch-document.js";

describe("patch document identity", () => {
  it("round-trips every source kind through the same URI matcher", () => {
    const workdir = path.join(import.meta.dirname, "zażółć + percent%2Fproject");
    const documents = [
      PatchDocument.file(workdir, path.join("nested", "a %2F + ż.txt"), "unstaged"),
      PatchDocument.file(workdir, "staged.txt", "staged"),
      PatchDocument.selection(workdir, [
        { relPath: path.join("nested", "a %2F + ż.txt"), stagingStatus: "unstaged" },
        { relPath: path.join("nested", "a %2F + ż.txt"), stagingStatus: "staged" },
      ]),
      PatchDocument.staged(workdir),
      PatchDocument.commit(workdir, "feature/a%2F+ż"),
    ];
    for (const document of documents) {
      const uri = document.getURI();
      assert.deepEqual(PatchDocument.fromURI(uri), document);
      const match = PatchDocument.uriPattern.matches(uri);
      assert.equal(match.ok(), true);
      assert.equal(match.getURI(), uri);
      assert.deepEqual(match.getParams(), { document });
      assert.equal(Object.isFrozen(document), true);
    }
  });

  it("derives titles, permissions and stage from the current source", () => {
    const file = PatchDocument.file(import.meta.dirname, "a.txt", "unstaged");
    const staged = PatchDocument.staged(import.meta.dirname);
    const commit = PatchDocument.commit(import.meta.dirname, "abc");
    assert.equal(file.getTitle(), "Unstaged Changes: a.txt");
    assert.equal(staged.getTitle(), "Staged Changes");
    assert.equal(commit.getTitle(), "Commit: abc");
    assert.equal(file.getStagingStatus(), "unstaged");
    assert.equal(staged.getStagingStatus(), "staged");
    assert.equal(commit.getStagingStatus(), null);
    assert.equal(file.isReadOnly(), false);
    assert.equal(staged.isReadOnly(), false);
    assert.equal(commit.isReadOnly(), true);
  });

  it("appends only new entries from the same worktree and keeps opposite sides distinct", () => {
    const first = PatchDocument.file("repo", "a.txt", "unstaged");
    const incoming = PatchDocument.selection("repo", [
      { relPath: "a.txt", stagingStatus: "unstaged" },
      { relPath: "a.txt", stagingStatus: "staged" },
      { relPath: "b.txt", stagingStatus: "staged" },
    ]);
    assert.deepEqual(first.append(incoming), incoming);
    assert.equal(incoming.append(first), incoming);
    assert.equal(first.append(PatchDocument.file("other", "x.txt", "staged")), first);
    const commit = PatchDocument.commit("repo", "abc");
    assert.equal(commit.append(incoming), commit);
    const all = PatchDocument.staged("repo");
    const displayed = [{ isPresent: () => true, getPath: () => "b.txt" }];
    assert.deepEqual(all.append(first, displayed).entries, [
      { relPath: "b.txt", stagingStatus: "staged" },
      { relPath: "a.txt", stagingStatus: "unstaged" },
    ]);
  });

  it("gives forward-slash and native nested paths the same canonical identity", () => {
    for (const stage of ["staged", "unstaged"]) {
      const forwardSlash = PatchDocument.file(import.meta.dirname, "nested/a.txt", stage);
      const nativePath = PatchDocument.file(
        import.meta.dirname,
        path.join("nested", "a.txt"),
        stage,
      );
      assert.equal(forwardSlash.relPath, path.join("nested", "a.txt"));
      assert.deepEqual(forwardSlash, nativePath);
      assert.equal(forwardSlash.getURI(), nativePath.getURI());
      assert.deepEqual(PatchDocument.fromURI(forwardSlash.getURI()), forwardSlash);
    }
  });

  it("rejects incomplete and unknown patch document URIs", () => {
    for (const uri of [
      "lumine-git://patch/file/unstaged?workdir=repo",
      "lumine-git://patch/file/unknown/a.txt?workdir=repo",
      "lumine-git://patch/file/unstaged/nested/a.txt?workdir=repo",
      "lumine-git://patch/selection/staged/a?workdir=repo",
      "lumine-git://patch/selection/staged/a/staged/a?workdir=repo",
      "lumine-git://patch/selection/unknown/a/staged/a?workdir=repo",
      "lumine-git://patch/selection/unstaged/..%2Fa/staged/b?workdir=repo",
      "lumine-git://patch/commit?workdir=repo",
      "lumine-git://patch/commit/abc/extra?workdir=repo",
      "lumine-git://patch/staged-all/extra?workdir=repo",
      "lumine-git://patch/unknown?workdir=repo",
      "lumine-git://patch/file/unstaged/a.txt",
      "lumine-git://patch/file/unstaged/a.txt?workdir=",
      "lumine-git://file-patch/a.txt?workdir=repo&stagingStatus=unstaged",
      "lumine-git://commit-preview?workdir=repo",
      "lumine-git://commit-detail?workdir=repo&sha=abc",
    ]) {
      assert.equal(PatchDocument.fromURI(uri), null, uri);
      assert.equal(PatchDocument.uriPattern.matches(uri).ok(), false, uri);
    }
  });

  it("rejects invalid source descriptors at construction", () => {
    for (const create of [
      () => PatchDocument.file("", "a.txt", "unstaged"),
      () => PatchDocument.file(import.meta.dirname, "", "staged"),
      () => PatchDocument.file(import.meta.dirname, "a.txt", "unknown"),
      () => PatchDocument.commit(import.meta.dirname, ""),
      () => new PatchDocument({ kind: "unknown", workingDirectory: import.meta.dirname }),
      () =>
        new PatchDocument({
          kind: "commit",
          workingDirectory: import.meta.dirname,
          sha: "abc",
          relPath: "a.txt",
        }),
    ])
      assert.throws(create, TypeError);
  });
});
