import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { buildFilePatch, buildMultiFilePatch } from "../../lib/models/patch/index.js";

const execute = promisify(execFile);

function own(t, patch) {
  t.after(() => patch.dispose());
  return patch;
}

function change(name, ending) {
  return {
    oldPath: name,
    newPath: name,
    oldMode: "100644",
    newMode: "100644",
    status: "modified",
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: "deleted", text: "before" + ending },
          { kind: "added", text: "after" + ending },
          { kind: "context", text: "same" + ending },
        ],
      },
    ],
  };
}

test("preserves CRLF at file boundaries through folds and snapshot adoption", (t) => {
  const patch = own(
    t,
    buildMultiFilePatch([change("a.txt", "\r"), change("b.txt", ""), change("c.txt", "\r")]),
  );
  const text = patch.toString();
  assert.equal(patch.getBuffer().getLineCount(), 9);
  assert.ok(text.includes("-before\r\n+after\r\n same\r\ndiff --git a/b.txt"));
  assert.ok(text.includes("-before\n+after\n same\ndiff --git a/c.txt"));
  assert.ok(text.endsWith("-before\r\n+after\r\n same\r\n"));
  const copy = own(t, patch.clone());
  const current = own(t, buildMultiFilePatch([change("a.txt", "")]));
  copy.adoptBuffer(current.getPatchBuffer());
  for (const file of copy.getFilePatches()) {
    copy.collapseFilePatch(file);
    copy.expandFilePatch(file);
    assert.equal(copy.toString(), text);
    assert.equal(copy.getBuffer().getLineCount(), 9);
  }
  assert.equal(patch.toString(), text);
});

test("applies and reverses selected lines in Git with mixed endings, literal CR and no final newline", async (t) => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "git-panel-endings-")));
  const git = async (...args) => (await execute("git", args, { cwd, windowsHide: true })).stdout;
  const name = "example.txt";
  const file = path.join(cwd, name);
  const original = "keep\r\nold\r\ncontext\rdata\nold tail";
  const target = "keep\r\nnew\r\ncontext\rdata\nnew tail";
  let repository;
  t.after(async () => {
    if (repository) lumine.repositories.forget(repository);
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  repository = await lumine.repositories.initialize(cwd, { initialBranch: "main" });
  await git("config", "core.autocrlf", "false");
  await fs.writeFile(file, original);
  await git("add", "--", name);
  await fs.writeFile(file, target);
  const { files } = await repository.getDiff({
    from: { type: "index" },
    to: { type: "worktree" },
    paths: [name],
    format: "structured",
  });
  const patch = own(t, buildFilePatch(files));
  const hunk = patch.getHunkAt(0);
  assert.equal(hunk.getRange().getRowCount(), 8);
  assert.equal(hunk.getNewRowAt(3), 3);
  assert.equal(hunk.getOldRowAt(4), 4);
  const apply = async (model, expected) => {
    await fs.writeFile(path.join(cwd, "change.patch"), model.toString());
    await git("apply", "--cached", "change.patch");
    assert.equal(await git("show", ":" + name), expected);
  };
  const rows = new Set([1, 2]);
  const partial = own(t, patch.getStagePatchForLines(rows));
  await apply(partial, original.replace("old\r", "new\r"));
  await git("apply", "--cached", "-R", "change.patch");
  assert.equal(await git("show", ":" + name), original);
  await apply(patch, target);
  const undo = own(t, patch.getUnstagePatchForLines(rows));
  await apply(undo, target.replace("new\r", "old\r"));
  assert.equal(await fs.readFile(file, "utf8"), target);
});
