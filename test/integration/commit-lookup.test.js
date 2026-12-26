import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { nullCommit } from "../../lib/models/commit.js";
import Present from "../../lib/models/repository-states/present.js";
import { openCommitDetailItem } from "../../lib/views/open-commit-dialog.js";

describe("commit lookup", () => {
  it("represents an unknown revision as an absent commit", async () => {
    const state = Object.create(Present.prototype);
    state.cache = { getOrSet: (_key, load) => load() };
    state.git = () => ({ getCommits: () => Promise.resolve([]) });

    assert.equal(await state.getCommit("missing"), nullCommit);
  });

  it("rejects an unknown revision before opening a commit item", async (t) => {
    const repository = {
      getCommit: () => Promise.resolve(nullCommit),
    };
    const workspace = { open: t.mock.fn() };
    let error = null;

    try {
      await openCommitDetailItem("missing", { workspace, repository });
    } catch (caught) {
      error = caught;
    }

    assert.equal(error?.userMessage, "There is no commit associated with that reference.");
    assert.equal(workspace.open.mock.callCount(), 0);
  });
});
