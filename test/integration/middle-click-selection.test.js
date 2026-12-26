import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import StagingView from "../../lib/views/staging-view.js";
import RecentCommitsView, { RecentCommitView } from "../../lib/views/recent-commits-view.js";

describe("middle-click list selection", () => {
  it("selects unstaged and staged items without starting the normal mouse action", async (t) => {
    for (const listKey of ["unstaged", "staged"]) {
      const item = { filePath: `${listKey}.txt` };
      const nextSelection = {};
      const selection = {
        listKeyForItem: t.mock.fn(
          ((value) => () => {
            return value;
          })(listKey),
        ),
        selectItem: t.mock.fn(
          ((value) => () => {
            return value;
          })(nextSelection),
        ),
      };
      const focus = t.mock.fn();
      const view = Object.assign(Object.create(StagingView.prototype), {
        state: { selection },
        refRoot: {
          map(callback) {
            callback({ focus });
          },
        },
        updateState(update, callback) {
          this.state = { ...this.state, ...update(this.state) };
          callback?.();
          return Promise.resolve();
        },
      });
      const event = {
        button: 1,
        ctrlKey: false,
        preventDefault: t.mock.fn(),
        stopPropagation: t.mock.fn(),
      };

      await view.mousedownOnItem(event, item);

      assert.ok(event.preventDefault.mock.callCount() > 0);
      assert.ok(event.stopPropagation.mock.callCount() > 0);
      assert.ok(
        selection.selectItem.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [item])),
      );
      assert.equal(view.state.selection, nextSelection);
      assert.equal(view.rowPress, null);
      assert.ok(focus.mock.callCount() > 0);
    }
  });

  it("selects and focuses a recent commit without opening it", (t) => {
    const view = Object.create(RecentCommitsView.prototype);
    const selectCommit = t.mock.fn();
    view.props = { selectCommit };
    view.setFocus = t.mock.fn();
    const commit = { getSha: () => "abc123" };
    const event = {
      button: 1,
      preventDefault: t.mock.fn(),
      stopPropagation: t.mock.fn(),
    };

    view.mousedownOnCommit(event, commit);

    assert.ok(event.preventDefault.mock.callCount() > 0);
    assert.ok(event.stopPropagation.mock.callCount() > 0);
    assert.ok(
      selectCommit.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["abc123"])),
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        view.setFocus.mock.calls,
        [RecentCommitsView.focus.RECENT_COMMIT],
      ),
    );
  });

  it("only opens a recent commit from a primary click", (t) => {
    const openCommit = t.mock.fn();
    const view = { props: { openCommit } };
    const middleClick = {
      button: 1,
      preventDefault: t.mock.fn(),
      stopPropagation: t.mock.fn(),
    };

    RecentCommitView.prototype.clickCommit.call(view, middleClick);
    assert.equal(openCommit.mock.callCount(), 0);

    RecentCommitView.prototype.clickCommit.call(view, { button: 0 });
    assert.ok(openCommit.mock.callCount() > 0);
  });
});
