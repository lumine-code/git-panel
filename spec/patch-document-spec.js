/** @babel */
import path from "path";
import PatchDocument from "../lib/models/patch-document.js";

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
      expect(PatchDocument.fromURI(uri)).toEqual(document);
      const match = PatchDocument.uriPattern.matches(uri);
      expect(match.ok()).toBe(true);
      expect(match.getURI()).toBe(uri);
      expect(match.getParams()).toEqual({ document });
      expect(Object.isFrozen(document)).toBe(true);
    }
  });

  it("derives titles, permissions and stage from the current source", () => {
    const file = PatchDocument.file(import.meta.dirname, "a.txt", "unstaged");
    const staged = PatchDocument.staged(import.meta.dirname);
    const commit = PatchDocument.commit(import.meta.dirname, "abc");
    expect(file.getTitle()).toBe("Unstaged Changes: a.txt");
    expect(staged.getTitle()).toBe("Staged Changes");
    expect(commit.getTitle()).toBe("Commit: abc");
    expect(file.getStagingStatus()).toBe("unstaged");
    expect(staged.getStagingStatus()).toBe("staged");
    expect(commit.getStagingStatus()).toBeNull();
    expect(file.isReadOnly()).toBe(false);
    expect(staged.isReadOnly()).toBe(false);
    expect(commit.isReadOnly()).toBe(true);
  });

  it("appends only new entries from the same worktree and keeps opposite sides distinct", () => {
    const first = PatchDocument.file("repo", "a.txt", "unstaged");
    const incoming = PatchDocument.selection("repo", [
      { relPath: "a.txt", stagingStatus: "unstaged" },
      { relPath: "a.txt", stagingStatus: "staged" },
      { relPath: "b.txt", stagingStatus: "staged" },
    ]);
    expect(first.append(incoming)).toEqual(incoming);
    expect(incoming.append(first)).toBe(incoming);
    expect(first.append(PatchDocument.file("other", "x.txt", "staged"))).toBe(first);
    const commit = PatchDocument.commit("repo", "abc");
    expect(commit.append(incoming)).toBe(commit);
    const all = PatchDocument.staged("repo");
    const displayed = [{ isPresent: () => true, getPath: () => "b.txt" }];
    expect(all.append(first, displayed).entries).toEqual([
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
      expect(forwardSlash.relPath).toBe(path.join("nested", "a.txt"));
      expect(forwardSlash).toEqual(nativePath);
      expect(forwardSlash.getURI()).toBe(nativePath.getURI());
      expect(PatchDocument.fromURI(forwardSlash.getURI())).toEqual(forwardSlash);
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
      expect(PatchDocument.fromURI(uri)).withContext(uri).toBeNull();
      expect(PatchDocument.uriPattern.matches(uri).ok()).withContext(uri).toBe(false);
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
      expect(create).toThrowError(TypeError);
  });
});
