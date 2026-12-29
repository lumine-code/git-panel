/** @babel */
/** @jsx h */
import { View, h } from "../etch/view.js";
import { resolveQuery } from "../helpers.js";
import { LargeRepoError } from "../git-errors.js";

import { nullCommit } from "../models/commit.js";
import { nullBranch } from "../models/branch.js";
import ObserveModel from "../views/observe-model.js";
import GitTabController from "../controllers/git-tab-controller.js";

const RECENT_COMMITS_PAGE_SIZE = 15;
const DISPLAY_STATUS_OPTIONS = Object.freeze({
  awaitPendingRefresh: false,
  confirmWorktreeChanges: true,
  reportErrors: true,
});

const DEFAULT_REPO_DATA = {
  repository: null,
  username: "",
  email: "",
  lastCommit: nullCommit,
  recentCommits: [],
  hasMoreRecentCommits: false,
  isMerging: false,
  isRebasing: false,
  hasUndoHistory: false,
  currentBranch: nullBranch,
  unstagedChanges: [],
  stagedChanges: [],
  mergeConflicts: [],
  workingDirectoryPath: null,
  mergeMessage: null,
  fetchInProgress: true,
};

export default class GitTabContainer extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  // The root survives closing the dock item. Reuse its last complete snapshot
  // for the first render, then let the new observer refresh it normally.
  lastData = this.props.repositoryDataCache?.get(this.props.repository) ?? null;

  recentCommitsRequest = null;
  switching = false;
  failedRepository = null;

  state = {
    extraRecentCommits: [],
    hasMoreExtraRecentCommits: null,
    recentCommitsBaseSha: null,
    recentCommitsLoading: false,
    recentCommitsRepository: this.props.repository,
  };

  static deriveState(props, state) {
    if (props.repository !== state.recentCommitsRepository) {
      return {
        extraRecentCommits: [],
        hasMoreExtraRecentCommits: null,
        recentCommitsBaseSha: null,
        recentCommitsLoading: false,
        recentCommitsRepository: props.repository,
      };
    }

    return null;
  }

  fetchData = (repository) => {
    if (repository.getTrustCandidate?.()) {
      return Promise.resolve({
        ...DEFAULT_REPO_DATA,
        repository,
        workingDirectoryPath: repository.getWorkingDirectoryPath(),
        fetchInProgress: false,
      });
    }

    // Capture this before any reads settle. Repository is a mutable state
    // machine, so a fetch started in Loading may finish after it has become
    // Present; publishing that provisional data as complete briefly triggers
    // UI that depends on missing values, such as the identity editor.
    const fetchInProgress = repository.showGitTabLoading();
    const recentCommits = repository.getRecentCommits({ max: RECENT_COMMITS_PAGE_SIZE + 1 });

    return resolveQuery({
      repository,
      username: repository.getConfig("user.name").then((n) => n || ""),
      email: repository.getConfig("user.email").then((n) => n || ""),
      lastCommit: repository.getLastCommit(),
      recentCommits: recentCommits.then((commits) => {
        // A status update usually reads the same cached page. Preserve its
        // identity so the history viewport can keep its index and scroll.
        const previous = this.lastData?.recentCommits;
        if (
          this.lastData?.repository === repository &&
          previous?.length === Math.min(commits.length, RECENT_COMMITS_PAGE_SIZE) &&
          previous.every((commit, i) => commit === commits[i])
        )
          return previous;
        return commits.slice(0, RECENT_COMMITS_PAGE_SIZE);
      }),
      hasMoreRecentCommits: recentCommits.then(
        (commits) => commits.length > RECENT_COMMITS_PAGE_SIZE,
      ),
      isMerging: repository.isMerging(),
      isRebasing: repository.isRebasing(),
      hasUndoHistory: repository.hasDiscardHistory(),
      currentBranch: repository.getCurrentBranch(DISPLAY_STATUS_OPTIONS),
      unstagedChanges: repository.getUnstagedChanges(DISPLAY_STATUS_OPTIONS, this.props.sortPaths),
      stagedChanges: repository.getStagedChanges(DISPLAY_STATUS_OPTIONS, this.props.sortPaths),
      mergeConflicts: repository.getMergeConflicts(DISPLAY_STATUS_OPTIONS),
      workingDirectoryPath: repository.getWorkingDirectoryPath(),
      mergeMessage: async (query) => {
        const isMerging = await query.isMerging;
        return isMerging ? repository.getMergeMessage() : null;
      },
      fetchInProgress,
    });
  };

  // Discovery can resolve a provisional read before the first real status
  // arrives. Leave the observer without an accepted snapshot in that case,
  // so an error in the subsequent read still reaches onLoadError.
  fetchSnapshot = async (repository) => {
    try {
      const data = await this.fetchData(repository);
      return data.fetchInProgress ? null : data;
    } catch (error) {
      if (!(error instanceof LargeRepoError)) throw error;
      return {
        ...DEFAULT_REPO_DATA,
        repository,
        workingDirectoryPath: repository.getWorkingDirectoryPath(),
        fetchInProgress: false,
        tooLarge: true,
      };
    }
  };

  onLoadError = () => {
    this.switching = false;
    this.lastData = null;
    this.failedRepository = this.props.repository;
    this.props.repositoryDataCache?.delete(this.failedRepository);
    this.invalidate();
  };

  render() {
    const initialData =
      this.lastData?.repository === this.props.repository &&
      !repositoryIsDestroyed(this.props.repository)
        ? this.lastData
        : null;

    return h(
      "span",
      { style: { display: "contents" } },
      <ObserveModel
        model={this.props.repository}
        fetchParams={[this.props.sortPaths]}
        fetchData={this.fetchSnapshot}
        onLoadError={this.onLoadError}
        initialData={initialData}
        refreshInitialData
      >
        {(data) => {
          let dataProps = DEFAULT_REPO_DATA;
          if (this.failedRepository !== this.props.repository) this.failedRepository = null;
          if (this.lastData && repositoryIsDestroyed(this.lastData.repository)) {
            this.lastData = null;
            this.switching = false;
          }

          if (
            data &&
            data.repository === this.props.repository &&
            !data.fetchInProgress &&
            !repositoryIsDestroyed(data.repository) &&
            !data.repository.showGitTabLoading?.()
          ) {
            this.switching = false;
            this.failedRepository = null;
            this.lastData = data;
            dataProps = data;
            this.props.repositoryDataCache?.set(data.repository, data);
          } else if (this.failedRepository) {
            return (
              <p className="text-error" attributes={{ role: "status" }}>
                Unable to load repository.
              </p>
            );
          } else if (
            this.lastData &&
            (this.switching ||
              this.lastData.repository !== this.props.repository ||
              this.props.repository.showGitTabLoading?.())
          ) {
            dataProps = this.lastData;
            this.switching = true;
          } else if (data === null && this.lastData) {
            this.props.repositoryDataCache?.delete(this.lastData.repository);
            this.lastData = null;
          }

          const recentCommitProps = this.getRecentCommitProps(dataProps);

          return (
            <GitTabController
              {...dataProps}
              {...this.props}
              fetchInProgress={Boolean(
                this.props.startupContextPending || dataProps.fetchInProgress,
              )}
              recentCommits={recentCommitProps.recentCommits}
              hasMoreRecentCommits={recentCommitProps.hasMoreRecentCommits}
              repository={dataProps.repository || this.props.repository}
              repositorySnapshot={dataProps}
              isSwitchingRepository={this.switching}
              repositoryDrift={this.props.repository !== dataProps.repository}
              loadMoreRecentCommits={this.loadMoreRecentCommits}
            />
          );
        }}
      </ObserveModel>,
    );
  }

  getRecentCommitProps(dataProps) {
    const baseSha = getFirstCommitSha(dataProps.recentCommits);
    const useExtraCommits =
      dataProps.repository === this.state.recentCommitsRepository &&
      baseSha === this.state.recentCommitsBaseSha;

    const first = dataProps.recentCommits;
    const extra = useExtraCommits ? this.state.extraRecentCommits : null;
    const previous = this.recentCommitPage;
    const recentCommits = !extra?.length
      ? first
      : previous?.first === first && previous.extra === extra
        ? previous.commits
        : first.concat(extra);
    const hasMoreRecentCommits =
      useExtraCommits && this.state.hasMoreExtraRecentCommits !== null
        ? this.state.hasMoreExtraRecentCommits
        : dataProps.hasMoreRecentCommits;

    this.recentCommitPage = {
      repository: dataProps.repository,
      baseSha,
      first,
      extra,
      commits: recentCommits,
      count: recentCommits.length,
      hasMore: hasMoreRecentCommits,
    };

    return { recentCommits, hasMoreRecentCommits };
  }

  loadMoreRecentCommits = () => {
    const page = this.recentCommitPage;
    if (!page || !page.repository || !page.hasMore || repositoryIsDestroyed(page.repository)) {
      return Promise.resolve();
    }

    const currentRequest = this.recentCommitsRequest;
    if (
      currentRequest?.page.repository === page.repository &&
      currentRequest.page.baseSha === page.baseSha &&
      currentRequest.page.count === page.count
    ) {
      return currentRequest.promise;
    }

    if (this.state.recentCommitsLoading) {
      return Promise.resolve();
    }

    const request = { page };
    request.promise = Promise.resolve().then(() => this.loadRecentCommitPage(request));
    this.recentCommitsRequest = request;
    this.updateState({ recentCommitsLoading: true });
    return request.promise;
  };

  async loadRecentCommitPage(request) {
    const { page } = request;
    try {
      let commits;
      try {
        commits = await page.repository.getRecentCommits({
          max: RECENT_COMMITS_PAGE_SIZE + 1,
          skip: page.count,
          ref: page.baseSha,
        });
      } catch {
        return;
      }

      const extraRecentCommits = commits.slice(0, RECENT_COMMITS_PAGE_SIZE);
      const hasMoreExtraRecentCommits = commits.length > RECENT_COMMITS_PAGE_SIZE;

      await this.updateState((state) => {
        const currentPage = this.recentCommitPage;
        if (
          this.recentCommitsRequest !== request ||
          page.repository !== state.recentCommitsRepository ||
          page.repository !== currentPage?.repository ||
          page.baseSha !== currentPage.baseSha ||
          page.count !== currentPage.count
        ) {
          return null;
        }

        const previousExtraRecentCommits =
          page.baseSha === state.recentCommitsBaseSha ? state.extraRecentCommits : [];

        return {
          extraRecentCommits: previousExtraRecentCommits.concat(extraRecentCommits),
          hasMoreExtraRecentCommits,
          recentCommitsBaseSha: page.baseSha,
        };
      });
    } finally {
      // A response from a previous repository must not unlock a newer request.
      if (this.recentCommitsRequest === request) {
        this.recentCommitsRequest = null;
        await this.updateState({ recentCommitsLoading: false });
      }
    }
  }
}

function repositoryIsDestroyed(repository) {
  return !repository || (repository.isDestroyed && repository.isDestroyed());
}

function getFirstCommitSha(commits) {
  const [commit] = commits;
  return commit ? commit.getSha() : null;
}
