import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import "../../lib/index.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Repository from "../../lib/models/repository.js";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import AsyncQueue from "../../lib/async-queue.js";
import yardstick from "../../lib/yardstick.js";

const ticks = async () => {
  for (let index = 0; index < 30; index++) await Promise.resolve();
};

describe("Git panel audit data boundaries", () => {
  let scratch, temporaryRoot, coreRepository, repository, strategy;
  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    temporaryRoot = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, "git-audit-data-")));
    coreRepository = await lumine.repositories.initialize(scratch, { initialBranch: "main" });
    repository = new Repository(scratch);
    await repository.getLoadPromise();
    strategy = new GitShellOutStrategy(scratch);
  });
  afterEach(async () => {
    strategy?.destroy();
    repository?.destroy();
    if (coreRepository) await lumine.repositories.forget(coreRepository);
    const relative = path.relative(temporaryRoot, scratch);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Unsafe scratch cleanup target");
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  for (const [label, contents, expected] of [
    ["indentation and trailing blanks", "  first  \n\n", ["+  first  ", "+"]],
    ["blank-only file", "\n\n", ["+", "+"]],
    ["unterminated whitespace", "  value  ", ["+  value  ", "\\ No newline at end of file"]],
    ["ordinary line", "value\n", ["+value"]],
    ["CRLF indentation", "  value  \r\n\r\n", ["+  value  ", "+"]],
  ]) {
    it(`preserves ${label} in an actual untracked-file diff`, async () => {
      await fs.writeFile(path.join(scratch, "new.txt"), contents);
      await coreRepository.refreshStatusSnapshot();
      const diffs = await strategy.getDiffsForFilePath("new.txt");
      assert.equal(diffs.length, 1);
      assert.deepEqual(diffs[0].hunks[0].lines, expected);
      assert.equal(
        diffs[0].hunks[0].newLineCount,
        contents.endsWith("\n") ? expected.length : expected.length - 1,
      );
    });
  }

  it("keeps a real __proto__ file visible in working-tree status", async () => {
    await fs.writeFile(path.join(scratch, "__proto__"), "owned content\n");
    await fs.writeFile(path.join(scratch, "ordinary.txt"), "ordinary content\n");
    await coreRepository.refreshStatusSnapshot();
    repository.refresh();
    const statuses = await repository.getStatusesForChangedFiles();
    assert.equal(statuses.unstagedFiles["ordinary.txt"], "added");
    assert.ok(Object.keys(statuses.unstagedFiles).includes("__proto__"));
    assert.equal(Object.hasOwn(statuses.unstagedFiles, "__proto__"), true);
    assert.equal(statuses.unstagedFiles.__proto__, "added");
  });

  it("retains undo history after actually discarding a __proto__ file", async () => {
    await fs.writeFile(path.join(scratch, "__proto__"), "owned content\n");
    await repository.storeBeforeAndAfterBlobs(
      ["__proto__"],
      () => true,
      (runDiscard) => repository.discardWorkDirChangesForPaths(["__proto__"], runDiscard),
    );
    await assert.rejects(fs.access(path.join(scratch, "__proto__")));
    const snapshots = repository.getLastHistorySnapshots();
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.filePath, "__proto__");
    assert.equal(typeof snapshots[0]?.beforeSha, "string");
  });

  for (const name of ["__proto__", "constructor", "toString"]) {
    it(`stores real partial-file history for ${name}`, async () => {
      const file = path.join(scratch, name);
      await fs.writeFile(file, "before\n");
      await repository.storeBeforeAndAfterBlobs(
        [name],
        () => true,
        (runDiscard) => runDiscard(() => fs.writeFile(file, "after\n")),
        name,
      );
      const snapshot = repository.getLastHistorySnapshots(name);
      assert.equal(snapshot?.filePath, name);
      assert.equal(typeof snapshot?.beforeSha, "string");
      assert.equal(typeof snapshot?.afterSha, "string");
      assert.notEqual(snapshot?.beforeSha, snapshot?.afterSha);
      assert.equal(await fs.readFile(file, "utf8"), "after\n");
    });
  }

  it("keeps an actual empty untracked file free of invented content lines", async () => {
    await fs.writeFile(path.join(scratch, "empty.txt"), "");
    await coreRepository.refreshStatusSnapshot();
    const diffs = await strategy.getDiffsForFilePath("empty.txt");
    assert.equal(diffs.length, 1);
    assert.deepEqual(diffs[0].hunks, []);
  });

  it("settles queued and later operations on disposal while allowing the running job to finish", async () => {
    const queue = new AsyncQueue();
    let release;
    const running = queue.push(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    let queuedOutcome = "pending",
      laterOutcome = "pending",
      queuedRuns = 0;
    const queued = queue
      .push(() => {
        queuedRuns++;
      })
      .then(
        () => {
          queuedOutcome = "resolved";
        },
        (error) => {
          queuedOutcome = error.code;
        },
      );
    queue.dispose();
    const later = queue
      .push(() => {
        queuedRuns++;
      })
      .then(
        () => {
          laterOutcome = "resolved";
        },
        (error) => {
          laterOutcome = error.code;
        },
      );
    await ticks();
    release("accepted job");
    assert.equal(await running, "accepted job");
    await ticks();
    assert.equal(queuedOutcome, "ABORT_ERR");
    assert.equal(laterOutcome, "ABORT_ERR");
    assert.ok(queuedRuns === 0);
    // Consume the cancellation promises without awaiting a broken original forever.
    queued.catch(() => {});
    later.catch(() => {});
  });

  it("does not overflow the stack when a performance series reaches 100 marks", async (t) => {
    lumine.config.set("git-panel.performanceToConsole", true);
    lumine.config.set("git-panel.performanceToDirectory", "");
    lumine.config.set("git-panel.performanceToProfile", false);
    t.mock.method(console, "log", () => {});
    try {
      yardstick.begin("audit-mark-limit");
      assert.doesNotThrow(() => {
        for (let index = 0; index < 120; index++)
          yardstick.mark("audit-mark-limit", `mark-${index}`);
        yardstick.finish("audit-mark-limit");
      });
    } finally {
      await yardstick.flush();
      lumine.config.set("git-panel.performanceToConsole", false);
    }
  });

  it("allows an accepted task to dispose its queue synchronously", async () => {
    const queue = new AsyncQueue();
    const accepted = queue.push(() => {
      queue.dispose();
      return "accepted result";
    });
    await assert.deepEqual(await accepted, "accepted result");
  });

  it("does not execute a task twice when it synchronously queues another task", async () => {
    const queue = new AsyncQueue({ parallelism: 2 });
    let calls = 0,
      followup;
    const accepted = queue.push(() => {
      calls++;
      if (calls === 1) followup = queue.push(() => "followup");
      return "first";
    });
    assert.equal(await accepted, "first");
    assert.equal(await followup, "followup");
    assert.equal(calls, 1);
    queue.dispose();
  });
});
