const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { provideDiff } = require("../../lib/index");

describe("native patch rendering service", () => {
  it("builds structured snapshots without parsing or reading a repository", (t) => {
    const service = provideDiff();
    const parse = t.mock.method(service, "parseDiff");
    const execute = t.mock.method(lumine.repositories, "executeGit", () => {});
    const patch = service.buildPatch({
      files: [
        {
          status: "modified",
          oldPath: "example.txt",
          newPath: "example.txt",
          oldMode: "100644",
          newMode: "100644",
          hunks: [
            {
              oldStartLine: 1,
              oldLineCount: 1,
              newStartLine: 1,
              newLineCount: 1,
              heading: "",
              lines: [
                { kind: "deleted", text: "before" },
                { kind: "added", text: "after" },
              ],
            },
          ],
        },
      ],
      rawPatch: "This raw representation must never be parsed.",
    });
    try {
      assert.ok(patch.toString().includes("-before\n+after"));
      assert.equal(parse.mock.callCount(), 0);
      assert.equal(execute.mock.callCount(), 0);
    } finally {
      patch.dispose();
    }
  });
  it("builds raw external snapshots without opening the Git panel", () => {
    const service = provideDiff();
    const rawPatch =
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n";
    const patch = service.buildPatch({ rawPatch });
    try {
      assert.equal(patch.getFilePatches()[0].getPath(), "a.txt");
      assert.ok(patch.toString().includes("-before\n+after"));
    } finally {
      patch.dispose();
    }
  });
});
