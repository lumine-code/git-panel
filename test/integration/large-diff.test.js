import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import fs from "fs";
import os from "os";
import path from "path";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";
import StagingView from "../../lib/views/staging-view.js";

async function removeFixture(workingDirectory, temporaryRoot) {
  const resolved = fs.realpathSync.native(workingDirectory);
  const relative = path.relative(temporaryRoot, resolved);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("Fixture cleanup escaped its owned temporary root.");
  await fs.promises.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

describe("large Git diffs", () => {
  it("keeps conflict metadata requests bounded when many paths are conflicted", async (t) => {
    const strategy = new GitShellOutStrategy(process.cwd());
    const paths = Array.from({ length: 150 }, (_, index) => index + "-" + "x".repeat(175) + ".txt");
    const getDiff = t.mock.fn(async ({ paths: batch }) => ({
      files: batch.map((filePath) => ({ path: filePath, status: "modified" })),
    }));
    const getCoreRepositoryResult = { getDiff };
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult);

    try {
      const statuses = await strategy.getConflictFileStatuses(paths, "a".repeat(40));
      const requests = getDiff.mock.calls.map((call) => call.arguments).map(([request]) => request);
      assert.ok(requests.length > 1);
      assert.equal(
        requests.every((request) => request.format === "name-status"),
        true,
      );
      assert.deepEqual(
        requests.flatMap((request) => request.paths),
        paths,
      );
      assert.deepEqual(Object.keys(statuses), paths);
    } finally {
      strategy.destroy();
    }
  });

  it("requests the panel's larger budget for file, staged and commit diffs", async (t) => {
    const repository = {
      getDiff: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ files: [] }),
      ),
      getStatusSnapshot: () => ({ initialized: true, head: { unborn: false } }),
      getCommits: async () => ({
        commits: [
          {
            sha: "a".repeat(40),
            parents: [],
            subject: "Large addition",
            body: "",
            author: { name: "Author", email: "author@example.com", date: new Date(0) },
          },
        ],
      }),
    };
    const strategy = new GitShellOutStrategy(process.cwd());
    const getCoreRepositoryResult2 = repository;
    t.mock.method(strategy, "getCoreRepository", async () => getCoreRepositoryResult2);

    try {
      await strategy.getDiffsForFilePath("large.txt", { staged: true });
      await strategy.getStagedChangesPatch();
      await strategy.getCommits({ includePatch: true });

      assert.equal(repository.getDiff.mock.callCount(), 3);
      for (const [options] of repository.getDiff.mock.calls.map((call) => call.arguments)) {
        assert.equal(options.maxBytes, 256 * 1024 * 1024);
        assert.equal(options.format, "structured");
      }
    } finally {
      strategy.destroy();
    }
  });

  it("reads a real tracked diff larger than the core's default 10 MiB budget", async () => {
    const temporaryRoot = fs.realpathSync.native(os.tmpdir());
    const workingDirectory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "git-panel-large-diff-")),
    );
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });
    const strategy = new GitShellOutStrategy(workingDirectory);

    try {
      const filePath = path.join(workingDirectory, "large.txt");
      fs.writeFileSync(filePath, "before\n");
      await strategy.stageFiles(["large.txt"]);
      // Long ordinary lines keep the fixture above 10 MiB without allocating
      // hundreds of thousands of patch objects just to exercise the byte cap.
      const line = "x".repeat(2047) + "\n";
      const lineCount = 5500;
      fs.writeFileSync(filePath, line.repeat(lineCount));

      await assert.rejects(repository.getDiff({ paths: ["large.txt"] }), {
        code: "ERR_GIT_DIFF_TOO_LARGE",
      });
      const diffs = await strategy.getDiffsForFilePath("large.txt", { staged: false });
      assert.equal(((item) => item.size ?? item.length ?? Object.keys(item).length)(diffs), 1);
      const added = diffs[0].hunks.flatMap((hunk) =>
        hunk.lines.filter((entry) => entry.kind === "added"),
      );
      assert.equal(
        ((item) => item.size ?? item.length ?? Object.keys(item).length)(added),
        lineCount,
      );
      assert.equal(added[0].text, line.trimEnd());
      assert.equal(added.at(-1).text, line.trimEnd());
    } finally {
      strategy.destroy();
      lumine.repositories.forget(repository);
      await removeFixture(workingDirectory, temporaryRoot);
    }
  });

  for (const code of ["ERR_GIT_DIFF_TOO_LARGE", "ERR_GIT_HOST_RESULT_TOO_LARGE"]) {
    it(`reports ${code} when opening a pending diff`, async (t) => {
      const error = Object.assign(new Error("Git diff exceeds the output limit"), { code });
      const notificationManager = { addError: t.mock.fn() };
      const view = {
        showPatchDocument: StagingView.prototype.showPatchDocument,
        props: {
          workingDirectoryPath: "example-repository",
          workspace: {
            open: t.mock.fn(
              ((value) => () => {
                return Promise.reject(value);
              })(error),
            ),
          },
          notificationManager,
        },
      };

      await StagingView.prototype.showFilePatchItem.call(view, "large.txt", "unstaged");

      assert.deepEqual(
        notificationManager.addError.mock.calls.map((call) => call.arguments),
        [
          [
            "Unable to display Git diff",
            {
              detail: error.message,
              dismissable: true,
            },
          ],
        ],
      );
    });
  }

  it("preserves other errors from opening a pending diff", async (t) => {
    const error = new Error("Repository read failed");
    const notificationManager = { addError: t.mock.fn() };
    const view = {
      showPatchDocument: StagingView.prototype.showPatchDocument,
      props: {
        workingDirectoryPath: "example-repository",
        workspace: {
          open: t.mock.fn(
            ((value) => () => {
              return Promise.reject(value);
            })(error),
          ),
        },
        notificationManager,
      },
    };

    await assert.rejects(
      StagingView.prototype.showFilePatchItem.call(view, "large.txt", "unstaged"),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    assert.equal(notificationManager.addError.mock.callCount(), 0);
  });
});
