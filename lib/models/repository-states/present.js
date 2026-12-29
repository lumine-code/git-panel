import path from "path";
import { setImmediate } from "node:timers/promises";
import { Emitter } from "lumine";
import fs from "fs/promises";
import { textSource } from "../../text-source.js";
import { hasMessageContent, MAX_COMMIT_UNITS } from "../../commit-message-source.js";

import State from "./state.js";
import { Keys } from "./cache/keys.js";

import { LargeRepoError } from "../../git-errors.js";
import { FOCUS } from "../workspace-change-observer.js";
import {
  buildFilePatchModel,
  buildMultiFilePatch,
  buildSelectionPatch,
  DEFAULT_OPTIONS,
} from "../patch/builder.js";
import DiscardHistory from "../discard-history.js";
import Branch, { nullBranch } from "../branch.js";
import Author from "../author.js";
import BranchSet from "../branch-set.js";
import RemoteSet from "../remote-set.js";
import Commit, { nullCommit } from "../commit.js";
import OperationStates from "../operation-states.js";
import { settleFileOperations, toNativePathSep } from "../../helpers.js";
import {
  metadataDirectories,
  relativeMetadataPath,
  isRefPath,
  isPublishedReftablePath,
} from "../repository-metadata.js";

/**
 * State used when the working directory contains a valid git repository and can be interacted with. Performs
 * actual git operations, caching the results, and broadcasts `onDidUpdate` events when write actions are
 * performed.
 */
export default class Present extends State {
  constructor(repository, history) {
    super(repository);

    this.cache = new Cache();

    this.discardHistory = new DiscardHistory(
      this.createBlob.bind(this),
      this.expandBlobToFile.bind(this),
      this.mergeFile.bind(this),
      this.workdir(),
      { maxHistoryLength: 60 },
    );

    this.operationStates = new OperationStates({
      getOperations: () => this.repository.git.repositoryLease?.repository.getOperations(),
    });

    this.commitMessage = "";
    this.commitMessageTemplate = null;
    this.fetchInitialMessage().catch((e) => {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    });

    /* istanbul ignore else */
    if (history) {
      this.discardHistory.updateHistory(history);
    }
  }

  setCommitMessage(message, { suppressUpdate } = { suppressUpdate: false }) {
    this.commitMessage = message;
    if (!suppressUpdate) {
      this.didUpdate();
    }
  }

  setCommitMessageTemplate(template) {
    this.commitMessageTemplate = template;
  }

  async fetchInitialMessage() {
    const mergeMessage = await this.repository.getMergeMessage();
    const template = await this.fetchCommitMessageTemplate();
    if (template) {
      this.commitMessageTemplate = template;
    }
    if (mergeMessage) {
      this.setCommitMessage(mergeMessage);
    } else if (template) {
      this.setCommitMessage(template);
    }
  }

  getCommitMessage() {
    return this.getCommitMessageSnapshot().toString();
  }

  getCommitMessageSnapshot() {
    return textSource(this.commitMessage);
  }

  fetchCommitMessageTemplate() {
    return this.git().fetchCommitMessageTemplate();
  }

  getOperationStates() {
    return this.operationStates;
  }

  isPresent() {
    return true;
  }

  destroy() {
    this.cache.destroy();
    super.destroy();
  }

  showStatusBarTiles() {
    return true;
  }

  isPublishable() {
    return true;
  }

  acceptInvalidation(spec, { globally } = {}) {
    this.cache.invalidate(spec());
    this.didUpdate();
    if (globally) {
      this.didGloballyInvalidate(spec);
    }
  }

  invalidateCacheAfterFilesystemChange(events) {
    // A rename changes the source and the destination. Keeping the old path's
    // cached patch would still show modified contents after the file vanished.
    const paths = new Set(
      events.flatMap((event) =>
        event.special ? [event.special] : [event.path, event.oldPath].filter(Boolean),
      ),
    );
    const keys = new Set();
    const gitDirectories = metadataDirectories(this.repository);
    let refsChanged = false;
    for (const fullPath of paths) {
      if (fullPath === FOCUS) {
        keys.add(Keys.conflictFileStatuses);
        refsChanged = true;
        for (const key of Keys.headOperationKeys()) keys.add(key);
        keys.add(Keys.remotes);
        keys.add(Keys.config.all);
        for (const k of Keys.filePatch.eachWithOpts({ staged: false })) {
          keys.add(k);
        }
        continue;
      }

      const relativeGitPath = relativeMetadataPath(gitDirectories, fullPath);
      const withinGitDirectory = relativeGitPath !== null;
      const underGitPath = (...segments) => {
        const prefix = path.join(...segments);
        return relativeGitPath === prefix || relativeGitPath?.startsWith(`${prefix}${path.sep}`);
      };
      if (underGitPath("refs") && !isRefPath(relativeGitPath)) continue;

      if (isPublishedReftablePath(relativeGitPath)) {
        refsChanged = true;
        for (const key of Keys.headOperationKeys()) keys.add(key);
        keys.add(Keys.remotes);
        continue;
      }

      if (relativeGitPath === "index") {
        keys.add(Keys.stagedChanges);
        keys.add(Keys.filePatch.all);
        keys.add(Keys.index.all);
        keys.add(Keys.statusBundle);
        continue;
      }

      if (relativeGitPath === "MERGE_HEAD") {
        keys.add(Keys.statusBundle);
        continue;
      }

      if (relativeGitPath === "HEAD") {
        refsChanged = true;
        keys.add(Keys.branches);
        keys.add(Keys.lastCommit);
        keys.add(Keys.recentCommits.all);
        keys.add(Keys.statusBundle);
        keys.add(Keys.headDescription);
        keys.add(Keys.authors);
        continue;
      }

      if (underGitPath("refs", "heads") || relativeGitPath === "packed-refs") {
        refsChanged = true;
        keys.add(Keys.branches);
        keys.add(Keys.lastCommit);
        keys.add(Keys.recentCommits.all);
        keys.add(Keys.statusBundle);
        keys.add(Keys.headDescription);
        keys.add(Keys.authors);
        continue;
      }

      if (underGitPath("refs", "remotes")) {
        refsChanged = true;
        keys.add(Keys.remotes);
        keys.add(Keys.statusBundle);
        keys.add(Keys.headDescription);
        continue;
      }

      if (relativeGitPath === "config" || relativeGitPath === "config.worktree") {
        refsChanged = true;
        for (const key of Keys.diffKeys()) keys.add(key);
        keys.add(Keys.remotes);
        keys.add(Keys.branches);
        keys.add(Keys.headDescription);
        keys.add(Keys.config.all);
        // `git submodule add/deinit/update --init` all write .git/config.
        keys.add(Keys.submodules);
        keys.add(Keys.statusBundle);
        continue;
      }

      if (underGitPath("refs")) {
        refsChanged = true;
        keys.add(Keys.headDescription);
        continue;
      }

      // Everything else inside the Git directory — reflog appends (logs/HEAD),
      // ORIG_HEAD, COMMIT_EDITMSG — is not a watched cache
      // signal. Without this guard a reflog append fell through below and
      // minted a bogus working-directory filePatch key plus a status-bundle
      // invalidation on every ref move.
      if (withinGitDirectory) {
        continue;
      }

      // File change within the working directory
      const relativePath = path.relative(this.workdir(), fullPath);
      if (
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
      ) {
        continue;
      }
      this.addWorktreePathInvalidations(relativePath, keys);
    }

    /* istanbul ignore else */
    if (keys.size > 0) {
      if (refsChanged) this.git().observeRefsChange?.();
      if (keys.has(Keys.statusBundle)) {
        // Disk moved without going through lumine.repositories, so core's status snapshot may
        // predate it and the next bundle has to pay for a `git status` of its own.
        this.observeStatusChange();
      }
      this.cache.invalidate(Array.from(keys));
      this.didUpdate();
    }
  }

  addWorktreePathInvalidations(relativePath, keys) {
    for (const key of Keys.filePatch.eachWithFileOpts([relativePath], [{ staged: false }])) {
      keys.add(key);
    }
    if (this.statusProjection?.conflictPathKeys.has(conflictPathKey(relativePath))) {
      // Saving a resolved file can leave the porcelain entry unchanged until staging.
      keys.add(Keys.conflictFileStatuses);
    }
    keys.add(Keys.statusBundle);
  }

  observeWorktreeUpdates(paths, statusRefresh) {
    this.git().observeStatusChange(statusRefresh);
    const keys = new Set();
    for (const relativePath of paths) this.addWorktreePathInvalidations(relativePath, keys);
    this.cache.invalidate(Array.from(keys));
    this.didUpdate();
  }

  isCommitMessageClean() {
    const source = this.getCommitMessageSnapshot();
    if (source.length > MAX_COMMIT_UNITS) return false;
    if (!hasMessageContent(source, { comments: false })) {
      return true;
    } else if (this.commitMessageTemplate) {
      return source.equals(textSource(this.commitMessageTemplate));
    }
    return false;
  }

  async updateCommitMessageAfterFileSystemChange(events) {
    const gitDirectories = metadataDirectories(this.repository);
    for (let i = 0; i < events.length; i++) {
      const event = events[i];

      if (!event.path) {
        continue;
      }

      const relativeGitPath = relativeMetadataPath(gitDirectories, event.path);
      if (relativeGitPath === "MERGE_HEAD") {
        if (event.action === "created") {
          if (this.isCommitMessageClean()) {
            this.setCommitMessage(await this.repository.getMergeMessage());
          }
        } else if (event.action === "deleted") {
          this.setCommitMessage(this.commitMessageTemplate || "");
        }
      }

      if (relativeGitPath === "config" || relativeGitPath === "config.worktree") {
        // this won't catch changes made to the template file itself...
        const template = await this.fetchCommitMessageTemplate();
        // Discard history and identity edits write .git/config too, so only
        // touch the commit box when the template actually changed and the box
        // holds nothing the user typed (the MERGE_HEAD guard above).
        if (this.commitMessageTemplate !== template && this.isCommitMessageClean()) {
          this.setCommitMessage(template || "");
        }
        this.setCommitMessageTemplate(template);
      }
    }
  }

  observeFilesystemChange(events) {
    this.invalidateCacheAfterFilesystemChange(events);
    this.updateCommitMessageAfterFileSystemChange(events).catch((e) => {
      if (lumine.config.get("git-panel.debug")) {
        console.error(e);
      }
    });
  }

  observeStatusChange() {
    this.git().observeStatusChange();
  }

  refresh() {
    // A blanket refresh is asked for precisely when the caller cannot say what changed.
    this.observeStatusChange();
    this.git().observeRefsChange?.();
    this.cache.clear();
    this.didUpdate();
  }

  init() {
    return super.init().catch((e) => {
      e.stderr = "This directory already contains a git repository";
      return Promise.reject(e);
    });
  }

  clone() {
    return super.clone().catch((e) => {
      e.stderr = "This directory already contains a git repository";
      return Promise.reject(e);
    });
  }

  // Git operations ////////////////////////////////////////////////////////////////////////////////////////////////////

  // Staging and unstaging

  stageFiles(paths) {
    return this.invalidate(
      () => Keys.cacheOperationKeys(paths),
      () => this.git().stageFiles(paths),
    );
  }

  unstageFiles(paths) {
    return this.invalidate(
      () => Keys.cacheOperationKeys(paths),
      () => this.git().unstageFiles(paths),
    );
  }

  stageFilesFromParentCommit(paths) {
    return this.invalidate(
      () => Keys.cacheOperationKeys(paths),
      () => this.git().unstageFiles(paths, "HEAD~"),
    );
  }

  stageFileModeChange(filePath, fileMode) {
    return this.invalidate(
      () => Keys.cacheOperationKeys([filePath]),
      () => this.git().stageFileModeChange(filePath, fileMode),
    );
  }

  stageFileSymlinkChange(filePath) {
    return this.invalidate(
      () => Keys.cacheOperationKeys([filePath]),
      () => this.git().stageFileSymlinkChange(filePath),
    );
  }

  applyPatchToIndex(multiFilePatch) {
    return this.invalidate(
      () => Keys.cacheOperationKeys(Array.from(multiFilePatch.getPathSet())),
      () => {
        const patchStr = multiFilePatch.toString();
        return this.git().applyPatch(patchStr, { index: true });
      },
    );
  }

  applyPatchToWorkdir(multiFilePatch) {
    return this.invalidate(
      () => Keys.workdirOperationKeys(Array.from(multiFilePatch.getPathSet())),
      () => {
        const patchStr = multiFilePatch.toString();
        return this.git().applyPatch(patchStr);
      },
    );
  }

  // Committing

  commit(message, options) {
    return this.invalidate(
      Keys.headOperationKeys,

      () =>
        this.executePipelineAction(
          "COMMIT",
          async (message, options = {}) => {
            const coAuthors = options.coAuthors;
            const opts = !coAuthors
              ? options
              : {
                  ...options,
                  coAuthors: coAuthors.map((author) => {
                    return { email: author.getEmail(), name: author.getFullName() };
                  }),
                };

            await this.git().commit(message, opts);
          },
          message,
          options,
        ),
    );
  }

  // Merging

  merge(branchName) {
    return this.invalidate(
      () => [...Keys.headOperationKeys(), Keys.index.all, Keys.headDescription],
      () => this.git().merge(branchName),
    );
  }

  abortMerge() {
    return this.invalidate(
      () => [Keys.statusBundle, Keys.stagedChanges, Keys.filePatch.all, Keys.index.all],
      async () => {
        await this.git().abortMerge();
        this.setCommitMessage(this.commitMessageTemplate || "");
      },
    );
  }

  checkoutSide(side, paths) {
    return this.git().checkoutSide(side, paths);
  }

  mergeFile(oursPath, commonBasePath, theirsPath, resultPath) {
    return this.git().mergeFile(oursPath, commonBasePath, theirsPath, resultPath);
  }

  writeMergeConflictToIndex(filePath, commonBaseSha, oursSha, theirsSha) {
    return this.invalidate(
      () => [
        Keys.statusBundle,
        Keys.stagedChanges,
        ...Keys.filePatch.eachWithFileOpts([filePath], [{ staged: false }, { staged: true }]),
        Keys.index.oneWith(filePath),
      ],
      () => this.git().writeMergeConflictToIndex(filePath, commonBaseSha, oursSha, theirsSha),
    );
  }

  // Checkout

  checkout(revision, options = {}) {
    return this.invalidate(
      () => [
        Keys.stagedChanges,
        Keys.lastCommit,
        Keys.recentCommits.all,
        Keys.authors,
        Keys.statusBundle,
        Keys.index.all,
        ...Keys.filePatch.eachWithOpts({ staged: true }),
        Keys.filePatch.allAgainstNonHead,
        Keys.headDescription,
        Keys.branches,
      ],

      () =>
        this.executePipelineAction(
          "CHECKOUT",
          (revision, options) => {
            return this.git().checkout(revision, options);
          },
          revision,
          options,
        ),
    );
  }

  checkoutPathsAtRevision(paths, revision = "HEAD") {
    return this.invalidate(
      () => [
        Keys.statusBundle,
        Keys.stagedChanges,
        ...paths.map((fileName) => Keys.index.oneWith(fileName)),
        ...Keys.filePatch.eachWithFileOpts(paths, [{ staged: true }]),
        ...Keys.filePatch.eachNonHeadWithFiles(paths),
      ],
      () => this.git().checkoutFiles(paths, revision),
    );
  }

  // Reset

  undoLastCommit() {
    return this.invalidate(
      () => [
        Keys.stagedChanges,
        Keys.lastCommit,
        Keys.recentCommits.all,
        Keys.authors,
        Keys.statusBundle,
        Keys.index.all,
        ...Keys.filePatch.eachWithOpts({ staged: true }),
        Keys.headDescription,
      ],
      async () => {
        try {
          await this.git().reset("soft", "HEAD~");
        } catch (e) {
          if (/unknown revision/.test(e.stderr)) {
            // Initial commit
            await this.git().deleteRef("HEAD");
          } else {
            throw e;
          }
        }
      },
    );
  }

  // Remote interactions

  fetch(branchName, options = {}) {
    return this.invalidate(
      () => [Keys.statusBundle, Keys.headDescription],

      () =>
        this.executePipelineAction(
          "FETCH",
          async (branchName) => {
            let finalRemoteName = options.remoteName;
            if (!finalRemoteName) {
              const remote = await this.getRemoteForBranch(branchName);
              if (!remote) {
                return null;
              }
              finalRemoteName = remote.name;
            }
            return this.git().fetch(finalRemoteName, branchName);
          },
          branchName,
        ),
    );
  }

  pull(branchName, options = {}) {
    return this.invalidate(
      () => [...Keys.headOperationKeys(), Keys.index.all, Keys.headDescription, Keys.branches],

      () =>
        this.executePipelineAction(
          "PULL",
          async (branchName) => {
            let finalRemoteName = options.remoteName;
            if (!finalRemoteName) {
              const remote = await this.getRemoteForBranch(branchName);
              if (!remote) {
                return null;
              }
              finalRemoteName = remote.name;
            }
            return this.git().pull(finalRemoteName, branchName, options);
          },
          branchName,
        ),
    );
  }

  push(branchName, options = {}) {
    return this.invalidate(
      () => {
        const keys = [Keys.statusBundle, Keys.headDescription];

        if (options.setUpstream) {
          keys.push(Keys.branches);
          keys.push(...Keys.config.eachWithSetting(`branch.${branchName}.remote`));
        }

        return keys;
      },

      () =>
        this.executePipelineAction(
          "PUSH",
          async (branchName, options) => {
            const remote = options.remote || (await this.getRemoteForBranch(branchName));
            return this.git().push(remote?.name || "origin", branchName, options);
          },
          branchName,
          options,
        ),
    );
  }

  // Configuration

  setConfig(setting, value, options = {}) {
    return this.invalidate(
      () => Keys.config.eachWithSetting(setting),
      () => this.git().setConfig(setting, value, options),
      { globally: options.global },
    );
  }

  unsetConfig(setting) {
    return this.invalidate(
      () => Keys.config.eachWithSetting(setting),
      () => this.git().unsetConfig(setting),
    );
  }

  // Direct blob interactions

  createBlob(options) {
    return this.git().createBlob(options);
  }

  expandBlobToFile(absFilePath, sha) {
    return this.git().expandBlobToFile(absFilePath, sha);
  }

  // Discard history

  createDiscardHistoryBlob() {
    return this.discardHistory.createHistoryBlob();
  }

  async updateDiscardHistory() {
    const history = await this.loadHistoryPayload();
    this.discardHistory.updateHistory(history);
  }

  async storeBeforeAndAfterBlobs(filePaths, isSafe, prepareDiscard, partialDiscardFilePath = null) {
    const result = await this.discardHistory.storeBeforeAndAfterBlobs(
      filePaths,
      isSafe,
      prepareDiscard,
      partialDiscardFilePath,
    );
    if (!result) return null;
    const { snapshots, failures } = result;
    let saveFailed = false;
    if (snapshots) {
      try {
        await this.saveDiscardHistory();
      } catch (error) {
        saveFailed = true;
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      const count = snapshots ? (partialDiscardFilePath ? 1 : Object.keys(snapshots).length) : 0;
      const suffix = saveFailed ? " in this window" : "";
      const detail = count
        ? `Undo is available for ${count} ${count === 1 ? "path" : "paths"}${suffix}.`
        : "The operation started, but no verified undo entry was recorded.";
      throw Object.assign(new AggregateError(failures, detail), {
        code: "ERR_GIT_DISCARD_INCOMPLETE",
      });
    }
    return snapshots;
  }

  restoreLastDiscardInTempFiles(isSafe, partialDiscardFilePath = null) {
    return this.discardHistory.restoreLastDiscardInTempFiles(isSafe, partialDiscardFilePath);
  }

  async popDiscardHistory(partialDiscardFilePath = null) {
    const removed = await this.discardHistory.popHistory(partialDiscardFilePath);
    if (removed) {
      await this.saveDiscardHistory();
    }
  }

  clearDiscardHistory(partialDiscardFilePath = null) {
    this.discardHistory.clearHistory(partialDiscardFilePath);
    return this.saveDiscardHistory();
  }

  // Internal helper for discards: `git submodule status` spawns per call, and
  // the submodule set only changes through .git/config writes (add, deinit,
  // update --init), which invalidate this key in the watcher above. A
  // .gitmodules-only edit stays stale until a config event or refresh —
  // acceptable for routing discards.
  getSubmodulePaths() {
    return this.cache.getOrSet(Keys.submodules, () => {
      return this.git().getSubmodulePaths();
    });
  }

  discardWorkDirChangesForPaths(paths, runDiscard = (mutate) => mutate()) {
    return this.invalidate(
      () => [
        Keys.statusBundle,
        ...Keys.filePatch.eachWithFileOpts(paths, [{ staged: false }]),
        ...Keys.filePatch.eachNonHeadWithFiles(paths),
      ],
      async () => {
        const [untrackedFiles, submodulePaths] = await Promise.all([
          this.git().getUntrackedFiles(paths),
          this.getSubmodulePaths(),
        ]);
        const untracked = new Set(untrackedFiles);
        const [filesToRemove, trackedFiles] = partition(paths, (f) => untracked.has(f));
        const [filesToUpdateAsSubmodule, filesToCheckout] = partition(trackedFiles, (f) =>
          submodulePaths.includes(f),
        );
        await runDiscard(() => {
          const actions = [
            () => this.git().checkoutFiles(filesToCheckout),
            () => this.git().updateSubmodules(filesToUpdateAsSubmodule),
            ...filesToRemove.map(
              (filePath) => () => fs.rm(path.join(this.workdir(), filePath), { force: true }),
            ),
          ];
          // Wait for every mutation, including successful siblings of a failure,
          // before letting DiscardHistory capture the resulting working copies.
          return settleFileOperations(actions.map(async (action) => action()));
        });
      },
    );
  }

  // Accessors /////////////////////////////////////////////////////////////////////////////////////////////////////////

  // Index queries

  async getStatusBundle(options) {
    try {
      const snapshot = await this.git().getStatusSnapshot(options);
      this.warnedLargeRepo = false;
      if (this.statusProjection?.snapshot !== snapshot) {
        if (this.statusProjection?.conflictPaths.length) {
          this.cache.invalidate([Keys.conflictFileStatuses]);
        }
        const bundle = this.formatStatusSnapshot(snapshot);
        const conflictPaths = Object.keys(bundle.mergeConflictFiles);
        this.statusProjection = {
          snapshot,
          bundle,
          conflictPaths,
          conflictPathKeys: new Set(conflictPaths.map(conflictPathKey)),
        };
      }
      const projection = this.statusProjection;
      if (!projection.conflictPaths.length) return projection.bundle;
      return this.cache.getOrSet(Keys.conflictFileStatuses, () =>
        this.resolveConflictFileStatuses(projection),
      );
    } catch (err) {
      if (err instanceof LargeRepoError) {
        // All three lists read the same snapshot. Notify once until the
        // repository fits again and let the tab show its dedicated limit view.
        if (!this.warnedLargeRepo && lumine.config.get("git-panel.warnLargeRepo")) {
          this.warnedLargeRepo = true;
          lumine.notifications.addHint("Git repository is large", {
            description:
              "The repository has many changed files. Some information may be incomplete.",
            detail: `Path: ${this.workdir()}`,
            persistent: true,
          });
        }
      }
      // The tab observer can retain its last accepted rows on a failed read.
      // Publishing an empty status here would clear its selection and focus.
      if (options?.reportErrors) throw err;
      return {
        branch: { aheadBehind: { ahead: null, behind: null } },
        stagedFiles: {},
        unstagedFiles: {},
        mergeConflictFiles: {},
      };
    }
  }

  async resolveConflictFileStatuses({ snapshot, bundle, conflictPaths }) {
    if (!snapshot.head?.oid) return bundle;
    try {
      const statuses = await this.git().getConflictFileStatuses(conflictPaths, snapshot.head.oid);
      const mergeConflictFiles = Object.fromEntries(
        Object.entries(bundle.mergeConflictFiles).map(([filePath, status]) => [
          filePath,
          {
            ...status,
            file: Object.hasOwn(statuses, filePath) ? statuses[filePath] : "equivalent",
          },
        ]),
      );
      return { ...bundle, mergeConflictFiles };
    } catch (error) {
      if (lumine.config.get("git-panel.debug")) console.error(error);
      return bundle;
    }
  }

  formatStatusSnapshot({ head, upstream, files }) {
    const statusMap = {
      A: "added",
      C: "added",
      M: "modified",
      D: "deleted",
      R: "added",
      U: "modified",
      T: "typechange",
    };

    const stagedFiles = Object.create(null);
    const unstagedFiles = Object.create(null);
    const mergeConflictFiles = Object.create(null);

    for (const {
      path: gitPath,
      originalPath,
      kind,
      indexStatus,
      worktreeStatus,
      ignored,
      submodule,
    } of files) {
      if (ignored) continue;
      // Ignore worktree-only dirt inside a submodule.
      if (submodule.isSubmodule && !submodule.commitChanged && indexStatus == null) continue;
      const filePath = toNativePathSep(gitPath);
      if (kind === "untracked") {
        unstagedFiles[filePath] = "added";
      } else if (kind === "unmerged") {
        if (
          indexStatus === "U" ||
          worktreeStatus === "U" ||
          (indexStatus === "A" && worktreeStatus === "A")
        ) {
          mergeConflictFiles[filePath] = {
            ours: statusMap[indexStatus],
            theirs: statusMap[worktreeStatus],
            file: "modified",
          };
        }
      } else {
        if (indexStatus === "R") stagedFiles[toNativePathSep(originalPath)] = "deleted";
        if (worktreeStatus === "R") unstagedFiles[toNativePathSep(originalPath)] = "deleted";
        if (indexStatus) stagedFiles[filePath] = statusMap[indexStatus];
        if (worktreeStatus) unstagedFiles[filePath] = statusMap[worktreeStatus];
      }
    }

    const branch = { aheadBehind: { ahead: null, behind: null } };
    if (head?.unborn) branch.oid = "(initial)";
    else if (head?.oid) branch.oid = head.oid;
    if (head?.detached) branch.head = "(detached)";
    else if (head?.name) branch.head = head.name;
    if (upstream) {
      branch.upstream = upstream.name;
      branch.aheadBehind = { ahead: upstream.ahead, behind: upstream.behind };
    }

    // Populate dictionaries without inherited setters (including __proto__).
    // Expose ordinary objects without copying every path a second time.
    for (const section of [stagedFiles, unstagedFiles, mergeConflictFiles])
      Object.setPrototypeOf(section, Object.prototype);
    return { branch, stagedFiles, unstagedFiles, mergeConflictFiles };
  }

  async getStatusesForChangedFiles() {
    const { stagedFiles, unstagedFiles, mergeConflictFiles } = await this.getStatusBundle();
    return { stagedFiles, unstagedFiles, mergeConflictFiles };
  }

  getFilePatchForPath(filePath, options) {
    const opts = {
      staged: false,
      patchBuffer: null,
      builder: {},
      ...options,
    };

    return this.cache.getOrSet(
      Keys.filePatch.oneWith(filePath, { staged: opts.staged }),
      async (assertCurrent) => {
        const diffs = await this.git().getDiffsForFilePath(filePath, { staged: opts.staged });
        // A directly opened file has the whole editor to itself. Keep the
        // smaller per-file limit for selections, all-staged and commit views.
        return publishPatch(
          opts,
          assertCurrent,
          () => buildFilePatchModel(diffs, { largeDiffThreshold: 10_000, ...opts.builder }),
          { populateWords: true },
        );
      },
    );
  }

  getDiffsForFilePath(filePath, baseCommit) {
    return this.cache.getOrSet(Keys.filePatch.oneWith(filePath, { baseCommit, raw: true }), () => {
      return this.git().getDiffsForFilePath(filePath, { baseCommit });
    });
  }

  getSelectedChangesPatch(entries, { builder } = {}) {
    return this.cache.getOrSet(Keys.filePatch.selection(entries), async (assertCurrent) => {
      const read = (status) => {
        const paths = entries
          .filter((entry) => entry.stagingStatus === status)
          .map((entry) => entry.relPath);
        return this.git().getDiffsForPaths(paths, { staged: status === "staged" });
      };
      const [unstaged, staged] = await Promise.all([read("unstaged"), read("staged")]);
      assertCurrent();
      return buildSelectionPatch(
        entries.map(({ stagingStatus, relPath }) => ({
          stagingStatus,
          diffs: (stagingStatus === "staged" ? staged : unstaged).get(relPath),
        })),
        builder,
      );
    });
  }

  getStagedChangesPatch(options) {
    const opts = {
      builder: {},
      patchBuffer: null,
      ...options,
    };

    return this.cache.getOrSet(Keys.stagedChanges, async (assertCurrent) => {
      const diffs = await this.git().getStagedChangesPatch();
      return publishPatch(opts, assertCurrent, () => buildMultiFilePatch(diffs, opts.builder));
    });
  }

  readFileFromIndex(filePath) {
    return this.cache.getOrSet(Keys.index.oneWith(filePath), () => {
      return this.git().readFileFromIndex(filePath);
    });
  }

  readFileAtEndpoint(filePath, endpoint, options) {
    return this.git().readFileAtEndpoint(filePath, endpoint, options);
  }

  // Commit access

  getLastCommit() {
    return this.cache.getOrSet(Keys.lastCommit, async () => {
      const headCommit = await this.git().getHeadCommit();
      return headCommit.unbornRef ? Commit.createUnborn() : new Commit(headCommit);
    });
  }

  getCommit(sha) {
    return this.cache.getOrSet(Keys.commitPatch.oneWith(sha), async () => {
      const [rawCommit] = await this.git().getCommits({ max: 1, ref: sha, includePatch: true });
      return rawCommit ? new Commit(rawCommit) : nullCommit;
    });
  }

  getRecentCommits(options) {
    return this.cache.getOrSet(Keys.recentCommits.oneWith(options), async () => {
      const commits = await this.git().getCommits({ ref: "HEAD", ...options });
      return commits.map((commit) => new Commit(commit));
    });
  }

  async isCommitPushed(sha) {
    const currentBranch = await this.repository.getCurrentBranch();
    const upstream = currentBranch.getPush();
    if (!upstream.isPresent()) {
      return false;
    }

    const contained = await this.git().getBranchesWithCommit(sha, {
      showLocal: false,
      showRemote: true,
      pattern: upstream.getShortRef(),
    });
    return contained.some((ref) => ref.length > 0);
  }

  // Author information

  getAuthors(options) {
    // For now we'll do the naive thing and invalidate anytime HEAD moves. This ensures that we get new authors
    // introduced by newly created commits or pulled commits.
    // This means that we are constantly re-fetching data. If performance becomes a concern we can optimize
    return this.cache.getOrSet(Keys.authors, async () => {
      const authorMap = await this.git().getAuthors(options);
      return Object.keys(authorMap).map((email) => new Author(email, authorMap[email]));
    });
  }

  // Branches

  getBranches(options) {
    return (async () => {
      const payloads = await this.git().getBranches(options);
      const branches = new BranchSet();
      for (const payload of payloads) {
        let upstream = nullBranch;
        if (payload.upstream) {
          upstream = payload.upstream.remoteName
            ? Branch.createRemoteTracking(
                payload.upstream.trackingRef,
                payload.upstream.remoteName,
                payload.upstream.remoteRef,
              )
            : new Branch(payload.upstream.trackingRef);
        }

        let push = upstream;
        if (payload.push) {
          push = payload.push.remoteName
            ? Branch.createRemoteTracking(
                payload.push.trackingRef,
                payload.push.remoteName,
                payload.push.remoteRef,
              )
            : new Branch(payload.push.trackingRef);
        }

        branches.add(new Branch(payload.name, upstream, push, payload.head, { sha: payload.sha }));
      }
      return branches;
    })();
  }

  getHeadDescription() {
    return this.cache.getOrSet(Keys.headDescription, () => {
      return this.git().describeHead();
    });
  }

  // Merging and rebasing status

  isMerging() {
    return this.git().isMerging(this.repository.getGitDirectoryPath());
  }

  isRebasing() {
    return this.git().isRebasing(this.repository.getGitDirectoryPath());
  }

  // Remotes

  getRemotes() {
    return (async () => {
      const remotesInfo = await this.git().getRemotes();
      return new RemoteSet(remotesInfo);
    })();
  }

  addRemote(name, url) {
    return this.invalidate(
      () => [
        ...Keys.config.eachWithSetting(`remote.${name}.url`),
        ...Keys.config.eachWithSetting(`remote.${name}.fetch`),
        Keys.remotes,
      ],

      () =>
        this.executePipelineAction(
          "ADDREMOTE",
          async (name, url) => {
            await this.git().addRemote(name, url);
            return (await this.getRemotes()).withName(name);
          },
          name,
          url,
        ),
    );
  }

  async getAheadCount(branchName) {
    const bundle = await this.getStatusBundle();
    return bundle.branch.aheadBehind ? bundle.branch.aheadBehind.ahead : null;
  }

  async getBehindCount(branchName) {
    const bundle = await this.getStatusBundle();
    return bundle.branch.aheadBehind ? bundle.branch.aheadBehind.behind : null;
  }

  getConfig(option, { local } = { local: false }) {
    return this.cache.getOrSet(Keys.config.oneWith(option, { local }), () => {
      return this.git().getConfig(option, { local });
    });
  }

  directGetConfig(key, options) {
    return this.getConfig(key, options);
  }

  // Direct blob access

  getBlobContents(sha) {
    return this.cache.getOrSet(Keys.blob.oneWith(sha), () => {
      return this.git().getBlobContents(sha);
    });
  }

  directGetBlobContents(sha) {
    return this.getBlobContents(sha);
  }

  // Discard history

  hasDiscardHistory(partialDiscardFilePath = null) {
    return this.discardHistory.hasHistory(partialDiscardFilePath);
  }

  getDiscardHistory(partialDiscardFilePath = null) {
    return this.discardHistory.getHistory(partialDiscardFilePath);
  }

  getLastHistorySnapshots(partialDiscardFilePath = null) {
    return this.discardHistory.getLastSnapshots(partialDiscardFilePath);
  }

  // Cache

  /* istanbul ignore next */
  getCache() {
    return this.cache;
  }

  invalidate(spec, body, options = {}) {
    return body().then(
      (result) => {
        this.acceptInvalidation(spec, options);
        return result;
      },
      (err) => {
        this.acceptInvalidation(spec, options);
        throw err;
      },
    );
  }
}

State.register(Present);

function conflictPathKey(filePath) {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function partition(array, predicate) {
  const matches = [];
  const nonmatches = [];
  array.forEach((item) => {
    if (predicate(item)) {
      matches.push(item);
    } else {
      nonmatches.push(item);
    }
  });
  return [matches, nonmatches];
}

// Resume with the renderer's input and paint scheduler when available.
const yieldWork = () => globalThis.scheduler?.yield?.() ?? setImmediate();

// An evicted read must never run a caller's callbacks or adopt its old text
// into the buffer already displaying a newer response for the same path.
async function publishPatch(opts, assertCurrent, build, { populateWords = false } = {}) {
  assertCurrent();
  const payload = opts.before?.();
  assertCurrent();
  const patch = build();
  try {
    // Let input and invalidations run between building the private model,
    // computing bounded word highlights and publishing the completed snapshot.
    // Keep callbacks and adoption of a caller's live buffer synchronous.
    const large =
      !opts.patchBuffer &&
      !opts.before &&
      !opts.after &&
      patch.getBuffer().getLineCount() > DEFAULT_OPTIONS.largeDiffThreshold;
    if (populateWords) {
      if (large) {
        await yieldWork();
        assertCurrent();
      }
      patch.populateWordDiffs();
    }
    if (large) {
      await yieldWork();
      assertCurrent();
    }
    if (opts.patchBuffer !== null) patch.adoptBuffer(opts.patchBuffer);
    opts.after?.(patch, payload);
    return patch;
  } catch (error) {
    patch.dispose();
    throw error;
  }
}

class Cache {
  constructor() {
    this.storage = new Map();
    this.byGroup = new Map();

    this.emitter = new Emitter();
  }

  getOrSet(key, operation) {
    const primary = key.getPrimary();
    const existing = this.storage.get(primary);
    if (existing !== undefined) {
      existing.hits++;
      return existing.promise;
    }

    const entry = {
      key,
      createdAt: performance.now(),
      hits: 0,
      removed: false,
      resolved: false,
      value: null,
      promise: null,
    };
    const assertCurrent = () => {
      if (!entry.removed) return;
      const error = new Error("Git cache read was superseded");
      error.name = "AbortError";
      error.code = "ABORT_ERR";
      throw error;
    };
    entry.promise = Promise.resolve(operation(assertCurrent)).then((value) => {
      entry.resolved = true;
      if (entry.removed) {
        if (disposeCacheValue(value)) assertCurrent();
        return value;
      }
      entry.value = value;
      return value;
    });
    // Eviction still rejects the caller's read; an unused background read is handled.
    entry.promise.catch(() => {});
    this.storage.set(primary, entry);

    const groups = key.getGroups();
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      let groupSet = this.byGroup.get(group);
      if (groupSet === undefined) {
        groupSet = new Set();
        this.byGroup.set(group, groupSet);
      }
      groupSet.add(key);
    }

    this.didUpdate();

    return entry.promise;
  }

  invalidate(keys) {
    for (let i = 0; i < keys.length; i++) {
      keys[i].removeFromCache(this);
    }

    if (keys.length > 0) {
      this.didUpdate();
    }
  }

  keysInGroup(group) {
    return this.byGroup.get(group) || [];
  }

  removePrimary(primary) {
    this.dropEntry(primary);
    this.didUpdate();
  }

  dropEntry(primary) {
    const entry = this.storage.get(primary);
    if (!entry) return;
    this.storage.delete(primary);
    entry.removed = true;
    // The invalidating key can be a fresh object with the same primary.
    // Unlink the actual key from every group, including the one being drained.
    for (const group of entry.key.getGroups()) {
      const members = this.byGroup.get(group);
      members.delete(entry.key);
      if (members.size === 0) this.byGroup.delete(group);
    }
    if (entry.resolved) disposeCacheValue(entry.value);
    entry.value = null;
  }

  /* istanbul ignore next */
  [Symbol.iterator]() {
    return this.storage[Symbol.iterator]();
  }

  clear() {
    for (const primary of this.storage.keys()) this.dropEntry(primary);
    this.storage.clear();
    this.byGroup.clear();
    this.didUpdate();
  }

  didUpdate() {
    this.emitter.emit("did-update");
  }

  /* istanbul ignore next */
  onDidUpdate(callback) {
    return this.emitter.on("did-update", callback);
  }

  destroy() {
    this.clear();
    this.emitter.dispose();
  }
}

function disposeCacheValue(value) {
  if (Array.isArray(value)) {
    let released = false;
    for (const item of value) released = disposeCacheValue(item) || released;
    return released;
  }
  if (typeof value?.dispose !== "function") return false;
  value.dispose();
  return true;
}
