import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { Emitter } from "lumine";

import Repository from "../../lib/models/repository.js";
import ModelObserver from "../../lib/models/model-observer.js";

function repositoryWithBundle(t, bundle = {}) {
  const fixture = {
    bundle: { unstagedFiles: {}, stagedFiles: {}, mergeConflictFiles: {}, ...bundle },
    repository: Object.create(Repository.prototype),
  };
  fixture.repository.getStatusBundle = t.mock.fn(async () => {
    // Each read has the same object allocation pattern as a fresh status snapshot.
    return structuredClone(fixture.bundle);
  });
  return fixture;
}

const conflict = () => ({ ours: "modified", theirs: "added", file: "modified" });

describe("changed file list stability", () => {
  const lists = [
    { method: "getUnstagedChanges", field: "unstagedFiles", status: () => "modified" },
    { method: "getStagedChanges", field: "stagedFiles", status: () => "added" },
    { method: "getMergeConflicts", field: "mergeConflictFiles", status: conflict },
  ];

  for (const { method, field, status } of lists) {
    it(`reuses ${field} when a new bundle describes the same rows`, async (t) => {
      const { repository } = repositoryWithBundle(t, { [field]: { "file.txt": status() } });

      const initial = await repository[method]();
      const next = await repository[method]();

      assert.equal(repository.getStatusBundle.mock.callCount(), 2);
      assert.equal(next, initial);
      assert.equal(next[0], initial[0]);
    });

    it(`replaces ${field} when a file is renamed or removed`, async (t) => {
      const fixture = repositoryWithBundle(t, { [field]: { "before.txt": status() } });
      const initial = await fixture.repository[method]();

      fixture.bundle[field] = { "after.txt": status() };
      const renamed = await fixture.repository[method]();
      assert.notEqual(renamed, initial);
      assert.deepEqual(
        renamed.map(({ filePath }) => filePath),
        ["after.txt"],
      );

      fixture.bundle[field] = {};
      const removed = await fixture.repository[method]();
      assert.notEqual(removed, renamed);
      assert.deepEqual(removed, []);
      assert.equal(await fixture.repository[method](), removed);
    });

    it(`keeps ${field} caches independent between repositories`, async (t) => {
      const first = repositoryWithBundle(t, { [field]: { "file.txt": status() } });
      const second = repositoryWithBundle(t, { [field]: { "file.txt": status() } });
      const firstRows = await first.repository[method]();
      const secondRows = await second.repository[method]();

      assert.notEqual(secondRows, firstRows);
      assert.deepEqual(secondRows, firstRows);
      first.bundle[field] = {};
      await first.repository[method]();
      assert.equal(await second.repository[method](), secondRows);
    });
  }

  for (const { method, field } of lists.slice(0, 2)) {
    it(`reuses the order of ${field} until paths or the sorting policy change`, async (t) => {
      const { repository } = repositoryWithBundle(t);
      const files = { "a.txt": "modified", "z.txt": "added" };
      let bundle = { [field]: files };
      repository.getStatusBundle.mock.mockImplementation(async () => bundle);
      const reverse = t.mock.fn(async (paths) => paths.toSorted().reverse());
      const read = () => repository[method](undefined, reverse);
      const first = await read();
      assert.equal(first[0].filePath, "z.txt");
      assert.equal(await read(), first);
      bundle = { [field]: { "z.txt": "added", "a.txt": "deleted" } };
      const next = await read();
      assert.equal(next[0], first[0]);
      assert.equal(next[1].status, "deleted");
      assert.equal(reverse.mock.callCount(), 1);
      bundle = { [field]: { "b.txt": "added", "a.txt": "deleted" } };
      assert.equal((await read())[0].filePath, "b.txt");
      assert.equal(reverse.mock.callCount(), 2);
      assert.equal((await repository[method]())[0].filePath, "a.txt");
    });

    it(`replaces ${field} when an existing row changes status`, async (t) => {
      const fixture = repositoryWithBundle(t, { [field]: { "file.txt": "modified" } });
      const initial = await fixture.repository[method]();

      fixture.bundle[field]["file.txt"] = "deleted";
      const next = await fixture.repository[method]();

      assert.notEqual(next, initial);
      assert.deepEqual(next, [{ filePath: "file.txt", status: "deleted" }]);
      assert.deepEqual(initial, [{ filePath: "file.txt", status: "modified" }]);
    });

    it(`preserves alphabetical ${field} ordering across different insertion orders`, async (t) => {
      const fixture = repositoryWithBundle(t, {
        [field]: { "z.txt": "modified", "a.txt": "added" },
      });
      const initial = await fixture.repository[method]();
      assert.deepEqual(
        initial.map(({ filePath }) => filePath),
        ["a.txt", "z.txt"],
      );

      fixture.bundle[field] = { "a.txt": "added", "z.txt": "modified" };
      assert.equal(await fixture.repository[method](), initial);
    });
  }

  for (const field of ["ours", "theirs", "file"]) {
    it(`replaces a conflict list when its ${field} status changes`, async (t) => {
      const fixture = repositoryWithBundle(t, { mergeConflictFiles: { "file.txt": conflict() } });
      const initial = await fixture.repository.getMergeConflicts();
      const previous = structuredClone(initial);

      fixture.bundle.mergeConflictFiles["file.txt"][field] = "deleted";
      const next = await fixture.repository.getMergeConflicts();

      assert.notEqual(next, initial);
      assert.equal(next[0].status[field], "deleted");
      assert.deepEqual(initial, previous);
      assert.equal(await fixture.repository.getMergeConflicts(), next);
    });
  }

  it("preserves the conflict bundle's row ordering", async (t) => {
    const fixture = repositoryWithBundle(t, {
      mergeConflictFiles: { "z.txt": conflict(), "a.txt": conflict() },
    });
    const initial = await fixture.repository.getMergeConflicts();
    assert.deepEqual(
      initial.map(({ filePath }) => filePath),
      ["z.txt", "a.txt"],
    );

    fixture.bundle.mergeConflictFiles = { "a.txt": conflict(), "z.txt": conflict() };
    const reordered = await fixture.repository.getMergeConflicts();
    assert.notEqual(reordered, initial);
    assert.deepEqual(
      reordered.map(({ filePath }) => filePath),
      ["a.txt", "z.txt"],
    );
  });

  it("enumerates an accepted projection once and replaces only changed rows on refresh", async (t) => {
    const { repository } = repositoryWithBundle(t);
    const before = { "z.txt": "modified", "a.txt": "added" };
    const ownKeys = t.mock.fn(Reflect.ownKeys);
    let unstagedFiles = new Proxy(before, { ownKeys });
    repository.getStatusBundle.mock.mockImplementation(async () => ({ unstagedFiles }));
    const initial = await repository.getUnstagedChanges();
    assert.equal(await repository.getUnstagedChanges(), initial);
    assert.equal(ownKeys.mock.callCount(), 1);
    assert.equal(repository.getStatusBundle.mock.callCount(), 2);
    unstagedFiles = { ...before, "z.txt": "deleted" };
    const refreshed = await repository.getUnstagedChanges();
    assert.equal(refreshed[0], initial[0]);
    assert.notEqual(refreshed[1], initial[1]);
    assert.equal(refreshed[1].status, "deleted");
    assert.equal(initial[1].status, "modified");
    assert.deepEqual(
      (await repository.getChangedFileList("unstagedFiles", false)).map((row) => row.filePath),
      ["z.txt", "a.txt"],
    );
  });

  it("keeps the three lists independent in one repository", async (t) => {
    const fixture = repositoryWithBundle(t, {
      unstagedFiles: { "file.txt": "modified" },
      stagedFiles: { "file.txt": "added" },
      mergeConflictFiles: { "file.txt": conflict() },
    });
    const initial = await Promise.all(lists.map(({ method }) => fixture.repository[method]()));
    assert.notEqual(initial[0], initial[1]);
    assert.notEqual(initial[1], initial[2]);

    fixture.bundle.unstagedFiles["file.txt"] = "deleted";
    const next = await Promise.all(lists.map(({ method }) => fixture.repository[method]()));
    assert.notEqual(next[0], initial[0]);
    assert.equal(next[1], initial[1]);
    assert.equal(next[2], initial[2]);
  });

  it("retains the displayed lists through a generic model update", async (t) => {
    const { repository } = repositoryWithBundle(t, {
      unstagedFiles: { "worktree.txt": "modified" },
      stagedFiles: { "index.txt": "added" },
      mergeConflictFiles: { "conflict.txt": conflict() },
    });
    const emitter = new Emitter();
    repository.isDestroyed = () => false;
    repository.onDidUpdate = (callback) => emitter.on("update", callback);
    const observer = new ModelObserver({
      fetchData: async (model) => Promise.all(lists.map(({ method }) => model[method]())),
    });
    try {
      await observer.setActiveModel(repository);
      const initial = observer.getActiveModelData();

      emitter.emit("update");
      await observer.getLastModelDataRefreshPromise();
      const next = observer.getActiveModelData();

      for (let index = 0; index < lists.length; index++) assert.equal(next[index], initial[index]);
    } finally {
      observer.destroy();
      emitter.dispose();
    }
  });
});
