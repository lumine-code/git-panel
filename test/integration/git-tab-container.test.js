import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createViewModel } from "../helpers/etch.js";

import GitTabContainer from "../../lib/containers/git-tab-container.js";

describe("GitTabContainer repository data", () => {
  function renderData(container, data) {
    const observer = container.render().children[0];
    return observer.props.children(data === undefined ? observer.props.initialData : data).props;
  }

  function snapshot(repository) {
    return {
      repository,
      fetchInProgress: false,
      recentCommits: [],
      hasMoreRecentCommits: false,
      unstagedChanges: [{ filePath: "changed.txt" }],
    };
  }

  it("waits for the first snapshot even when the repository model is already loaded", () => {
    const repository = { isDestroyed: () => false };
    const container = createViewModel(GitTabContainer, { repository });

    const props = renderData(container, null);

    assert.equal(props.repository, repository);
    assert.equal(props.fetchInProgress, true);
    assert.deepEqual(props.unstagedChanges, []);
    assert.equal(renderData(container, snapshot(repository)).fetchInProgress, false);
  });

  it("keeps a complete snapshot behind the workspace restoration gate", async () => {
    const repository = { isDestroyed: () => false };
    const container = createViewModel(GitTabContainer, {
      repository,
      startupContextPending: true,
    });
    const data = snapshot(repository);

    assert.equal(renderData(container, data).fetchInProgress, true);
    await container.update({ repository, startupContextPending: false });
    assert.equal(renderData(container, data).fetchInProgress, false);
  });

  it("reuses a complete snapshot when the dock item is recreated and accepts fresh data", async () => {
    const repository = { isDestroyed: () => false };
    const repositoryDataCache = new WeakMap();
    const original = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    const data = snapshot(repository);
    renderData(original, data);
    await original.destroy();

    const reopened = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    const cached = renderData(reopened);

    assert.equal(cached.repository, repository);
    assert.equal(cached.fetchInProgress, false);
    assert.equal(cached.unstagedChanges, data.unstagedChanges);
    assert.equal(cached.isSwitchingRepository, false);
    const fresh = { ...data, unstagedChanges: [] };
    assert.deepEqual(renderData(reopened, fresh).unstagedChanges, []);
    assert.equal(repositoryDataCache.get(repository), fresh);
  });

  it("discards the cached snapshot when its observer invalidates the current repository", () => {
    const repository = { isDestroyed: () => false };
    const repositoryDataCache = new WeakMap([[repository, snapshot(repository)]]);
    const container = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    assert.equal(renderData(container).fetchInProgress, false);

    const invalidated = renderData(container, null);

    assert.equal(invalidated.fetchInProgress, true);
    assert.deepEqual(invalidated.unstagedChanges, []);
    assert.equal(container.lastData, null);
    assert.equal(repositoryDataCache.has(repository), false);
  });

  it("does not reuse a provisional snapshot when the dock item is recreated", () => {
    const repository = { isDestroyed: () => false };
    const repositoryDataCache = new WeakMap();
    const original = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    renderData(original, { ...snapshot(repository), fetchInProgress: true });

    const reopened = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    assert.equal(renderData(reopened, null).fetchInProgress, true);
    assert.equal(repositoryDataCache.has(repository), false);
  });

  it("does not use a cached snapshot for a different or destroyed repository", () => {
    let destroyed = false;
    const previous = { isDestroyed: () => destroyed };
    const repository = { isDestroyed: () => false };
    const repositoryDataCache = new WeakMap([[previous, snapshot(previous)]]);
    const different = createViewModel(GitTabContainer, { repository, repositoryDataCache });
    assert.equal(renderData(different, null).fetchInProgress, true);

    destroyed = true;
    const reopened = createViewModel(GitTabContainer, {
      repository: previous,
      repositoryDataCache,
    });
    assert.equal(renderData(reopened, null).fetchInProgress, true);
    assert.equal(reopened.lastData, null);
  });

  it("discards an observer snapshot from the destroyed startup guess", async () => {
    let destroyed = false;
    const guess = { isDestroyed: () => destroyed };
    const repository = { isDestroyed: () => false };
    const container = createViewModel(GitTabContainer, { repository: guess });
    const guessData = snapshot(guess);
    renderData(container, guessData);

    destroyed = true;
    await container.update({ repository });
    const props = renderData(container, guessData);

    assert.equal(props.repository, repository);
    assert.equal(props.fetchInProgress, true);
    assert.deepEqual(props.unstagedChanges, []);
    assert.equal(props.isSwitchingRepository, false);
    assert.equal(container.lastData, null);
  });

  it("retains an accepted repository snapshot while the next repository loads", async () => {
    const previous = { isDestroyed: () => false };
    const repository = { isDestroyed: () => false };
    const container = createViewModel(GitTabContainer, { repository: previous });
    const previousData = snapshot(previous);
    renderData(container, previousData);
    await container.update({ repository });

    for (const data of [previousData, null]) {
      const props = renderData(container, data);
      assert.equal(props.repository, previous);
      assert.equal(props.unstagedChanges, previousData.unstagedChanges);
      assert.equal(props.fetchInProgress, false);
      assert.equal(props.isSwitchingRepository, true);
    }

    const props = renderData(container, snapshot(repository));
    assert.equal(props.repository, repository);
    assert.equal(props.isSwitchingRepository, false);
  });

  it("keeps a snapshot started during Loading marked as in progress", async () => {
    let loading = true;
    let finishIdentityRead;
    const identity = new Promise((resolve) => (finishIdentityRead = resolve));
    const repository = {
      showGitTabLoading: () => loading,
      getRecentCommits: () => Promise.resolve([]),
      getConfig: () => identity,
      getLastCommit: () => Promise.resolve(null),
      isMerging: () => Promise.resolve(false),
      isRebasing: () => Promise.resolve(false),
      hasDiscardHistory: () => false,
      getCurrentBranch: () => Promise.resolve(null),
      getUnstagedChanges: () => Promise.resolve([]),
      getStagedChanges: () => Promise.resolve([]),
      getMergeConflicts: () => Promise.resolve([]),
      getWorkingDirectoryPath: () => "C:\\workdir",
    };
    const container = createViewModel(GitTabContainer, { repository });

    const dataPromise = container.fetchData(repository);
    loading = false;
    finishIdentityRead("Configured identity");

    const data = await dataPromise;
    assert.equal(data.fetchInProgress, true);
    assert.equal(data.username, "Configured identity");
    assert.equal(data.email, "Configured identity");
  });
});

describe("GitTabContainer history pagination", () => {
  function commit(sha) {
    return { getSha: () => sha };
  }

  function page(repository, prefix) {
    return {
      repository,
      recentCommits: Array.from({ length: 15 }, (_, index) => commit(`${prefix}-${index}`)),
      hasMoreRecentCommits: true,
    };
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  it("anchors each older page to the displayed history instead of a moving HEAD", async (t) => {
    const commits = Array.from({ length: 16 }, (_, index) => commit(`older-${index}`));
    const repository = {
      getRecentCommits: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })(commits),
      ),
    };
    const container = createViewModel(GitTabContainer, { repository });
    const data = page(repository, "head");
    container.getRecentCommitProps(data);

    await container.loadMoreRecentCommits();

    assert.deepEqual(
      repository.getRecentCommits.mock.calls.map((call) => call.arguments),
      [
        [
          {
            max: 16,
            skip: 15,
            ref: "head-0",
          },
        ],
      ],
    );
    const result = container.getRecentCommitProps(data);
    assert.deepEqual(result.recentCommits, data.recentCommits.concat(commits.slice(0, 15)));
    assert.equal(result.hasMoreRecentCommits, true);
    assert.equal(container.state.recentCommitsLoading, false);
  });

  it("allows a failed page to be retried at the same history position", async (t) => {
    const failedRead = deferred();
    const repository = {
      getRecentCommits: t.mock.fn(
        ((value) => () => {
          return value;
        })(failedRead.promise),
      ),
    };
    const container = createViewModel(GitTabContainer, { repository });
    const data = page(repository, "head");
    container.getRecentCommitProps(data);

    const failedLoad = container.loadMoreRecentCommits();
    assert.equal(container.state.recentCommitsLoading, true);
    failedRead.reject(new Error("Temporary history read failure"));
    await failedLoad;
    assert.equal(container.state.recentCommitsLoading, false);

    const mockResult = [commit("older")];
    repository.getRecentCommits.mock.mockImplementation(async () => mockResult);
    await container.loadMoreRecentCommits();

    assert.equal(repository.getRecentCommits.mock.callCount(), 2);
    assert.equal(container.getRecentCommitProps(data).recentCommits.at(-1).getSha(), "older");
    assert.equal(container.state.recentCommitsLoading, false);
  });

  it("lets concurrent callers wait for the same page to reach the rendered history", async (t) => {
    const read = deferred();
    const repository = {
      getRecentCommits: t.mock.fn(
        ((value) => () => {
          return value;
        })(read.promise),
      ),
    };
    const container = createViewModel(GitTabContainer, { repository });
    const data = page(repository, "head");
    container.getRecentCommitProps(data);
    const updateState = container.updateState.bind(container);
    container.updateState = async (...args) => {
      await updateState(...args);
      container.getRecentCommitProps(data);
    };

    const scrollLoad = container.loadMoreRecentCommits();
    const keyboardLoad = container.loadMoreRecentCommits();
    assert.equal(keyboardLoad, scrollLoad);
    await Promise.resolve();
    assert.equal(repository.getRecentCommits.mock.callCount(), 1);

    const renderedCounts = [];
    scrollLoad.then(() => renderedCounts.push(container.recentCommitPage.count));
    keyboardLoad.then(() => renderedCounts.push(container.recentCommitPage.count));
    read.resolve([commit("older")]);
    await Promise.all([scrollLoad, keyboardLoad]);

    assert.deepEqual(renderedCounts, [16, 16]);
    assert.equal(container.state.recentCommitsLoading, false);
  });

  it("keeps a new repository's page locked when an old repository finishes", async (t) => {
    for (const oldReadFails of [false, true]) {
      const oldRead = deferred();
      const newRead = deferred();
      const oldRepository = {
        getRecentCommits: t.mock.fn(
          ((value) => () => {
            return value;
          })(oldRead.promise),
        ),
      };
      const newRepository = {
        getRecentCommits: t.mock.fn(
          ((value) => () => {
            return value;
          })(newRead.promise),
        ),
      };
      const container = createViewModel(GitTabContainer, { repository: oldRepository });
      container.getRecentCommitProps(page(oldRepository, "old-head"));
      const oldLoad = container.loadMoreRecentCommits();

      await container.update({ repository: newRepository });
      const newData = page(newRepository, "new-head");
      container.getRecentCommitProps(newData);
      const newLoad = container.loadMoreRecentCommits();
      if (oldReadFails) {
        oldRead.reject(new Error("Previous repository is unavailable"));
      } else {
        oldRead.resolve([commit("old-commit")]);
      }
      await oldLoad;

      assert.equal(container.state.recentCommitsLoading, true);
      assert.deepEqual(container.state.extraRecentCommits, []);
      const repeatedNewLoad = container.loadMoreRecentCommits();
      assert.equal(repeatedNewLoad, newLoad);
      assert.equal(newRepository.getRecentCommits.mock.callCount(), 1);

      newRead.resolve([commit("new-commit")]);
      await Promise.all([newLoad, repeatedNewLoad]);
      assert.equal(
        container.getRecentCommitProps(newData).recentCommits.at(-1).getSha(),
        "new-commit",
      );
      assert.equal(container.state.recentCommitsLoading, false);
    }
  });

  it("discards an older page when the displayed history changes while it loads", async (t) => {
    const read = deferred();
    const repository = {
      getRecentCommits: t.mock.fn(
        ((value) => () => {
          return value;
        })(read.promise),
      ),
    };
    const container = createViewModel(GitTabContainer, { repository });
    container.getRecentCommitProps(page(repository, "old-head"));
    const load = container.loadMoreRecentCommits();

    const newData = page(repository, "new-head");
    container.getRecentCommitProps(newData);
    read.resolve([commit("old-commit")]);
    await load;

    assert.deepEqual(container.state.extraRecentCommits, []);
    assert.equal(container.state.recentCommitsLoading, false);
    assert.deepEqual(container.getRecentCommitProps(newData).recentCommits, newData.recentCommits);
    const mockResult2 = [commit("new-commit")];
    repository.getRecentCommits.mock.mockImplementation(async () => mockResult2);
    await container.loadMoreRecentCommits();
    assert.deepEqual(repository.getRecentCommits.mock.calls.at(-1).arguments[0], {
      max: 16,
      skip: 15,
      ref: "new-head-0",
    });
  });
});
