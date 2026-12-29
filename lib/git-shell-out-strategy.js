/** @babel */
import path from "path";
import os from "os";
import fs from "fs/promises";
import readFileBounded, { MAX_DIFF_BYTES } from "./read-file-bounded.js";
export { parseDiff } from "./parse-diff.js";

// Adapt core's structured diff file records to the path and status conventions
// used by git-panel's patch model. Hunks and lines remain structured objects;
// the patch builder consumes them directly, avoiding a raw-patch round trip.
function panelDiffsFromStructuredFiles(files) {
  return files.map((file) => ({
    ...file,
    // The legacy parser classified a one-record type change as modified. The
    // old/new modes still let FilePatch identify and serialize the type change.
    status: file.status === "typechange" ? "modified" : file.status,
    oldPath: file.oldPath == null ? null : toNativePathSep(file.oldPath),
    newPath: file.newPath == null ? null : toNativePathSep(file.newPath),
  }));
}
// Derive the `%(upstream:remotename)`/`%(upstream:remoteref)` fields git
// for-each-ref would emit from a fully-qualified tracking ref such as
// `refs/remotes/origin/main` → `{ remoteName: "origin", remoteRef: "refs/heads/main" }`.
function splitRemoteRef(ref) {
  const match = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref || "");
  if (!match) {
    return { remoteName: "", remoteRef: "" };
  }
  return { remoteName: match[1], remoteRef: `refs/heads/${match[2]}` };
}

// Core publishes immutable snapshots. Keep the matching entry (including
// an empty result for a detached or unborn HEAD) without retaining old refs.
const headBranches = new WeakMap();
function getHeadBranches(snapshot) {
  let branches = headBranches.get(snapshot);
  if (!branches) {
    const head = snapshot.branches.findLast((entry) => entry.isHead);
    branches = head ? [head] : [];
    headBranches.set(snapshot, branches);
  }
  return branches;
}

import AsyncQueue from "./async-queue.js";

import {
  extractCoAuthorsAndRawCommitMessage,
  fileExists,
  isFileExecutable,
  isFileSymlink,
  isBinary,
  mapWithConcurrency,
  toNativePathSep,
  toGitPathSep,
  LINE_ENDING_REGEX,
  CO_AUTHOR_REGEX,
} from "./helpers.js";
import GitTimingsView from "./views/git-timings-view.js";
import File from "./models/patch/file.js";
import Author from "./models/author.js";
import { LargeRepoError, MAX_STATUS_ENTRY_COUNT } from "./git-errors.js";

export { LargeRepoError };

// Stay below Windows' command-line limit with room for Git's flags and quoting.
const PATH_ARGUMENT_LIMIT = 12000;

// Core's default diff budget is 10 MiB. The panel opens complete file and
// commit diffs, so allow the same 256 MiB already used for core blob reads.

const DISABLE_COLOR_FLAGS = ["branch", "diff", "showBranch", "status", "ui"].reduce((acc, type) => {
  acc.unshift("-c", `color.${type}=false`);
  return acc;
}, []);

/**
 * Expand config path name per
 * https://git-scm.com/docs/git-config#git-config-pathname
 * this regex attempts to get the specified user's home directory
 * Ex: on Mac ~kuychaco/ is expanded to the specified user’s home directory (/Users/kuychaco)
 * Regex translation:
 * ^~ line starts with tilde
 * ([^\\\\/]*)[\\\\/] captures non-slash characters before first slash
 */
const EXPAND_TILDE_REGEX = new RegExp("^~([^\\\\/]*)[\\\\/]");

export default class GitShellOutStrategy {
  static defaultExecArgs = {
    stdin: null,
    writeOperation: false,
  };

  constructor(workingDir, options = {}) {
    this.workingDir = workingDir;
    if (options.queue) {
      this.commandQueue = options.queue;
    } else {
      const parallelism = options.parallelism || Math.max(3, os.cpus().length);
      this.commandQueue = new AsyncQueue({ parallelism });
    }

    this.workerManager = options.workerManager;
    this.destroyed = false;
    this.repositoryLease = null;
    this.coreRepositoryPromise = null;
    this.pendingStatusRefresh = null;
    this.displayStatus = null;
    this.pendingRefsRefresh = null;
    this.resolvedCommonGitDirectory = null;
  }

  observeStatusChange(
    refresh = this.getCoreRepository().then((repository) =>
      repository?.refreshStatusSnapshot({ debounce: true }),
    ),
  ) {
    this.pendingStatusRefresh = refresh;
    refresh
      .finally(() => {
        if (this.pendingStatusRefresh === refresh) this.pendingStatusRefresh = null;
      })
      .catch(() => {});
  }

  observeRefsChange() {
    const refresh = this.getCoreRepository().then((repository) =>
      repository?.refreshRefsSnapshot({ debounce: true }),
    );
    this.pendingRefsRefresh = refresh;
    refresh
      .finally(() => {
        if (this.pendingRefsRefresh === refresh) this.pendingRefsRefresh = null;
      })
      .catch(() => {});
  }

  /*
   * Resolve the Lumine repository for this working directory through lumine.repositories and hold a
   * lease on it so the registry keeps it alive while this strategy reads from it and delegates
   * operations to it.
   */
  getCoreRepository() {
    // The environment drops its registry when the window closes or reloads, and
    // a reload does not deactivate packages first, so reads still in flight can
    // outlive it. Treat a missing registry like a destroyed strategy: every
    // caller here already handles "no repository".
    const registry = this.destroyed ? null : globalThis.lumine?.repositories;
    if (!registry) return Promise.resolve(null);

    const lease = this.repositoryLease;
    if (lease) {
      if (!lease.repository.isDestroyed()) {
        return Promise.resolve(lease.repository);
      }
      lease.dispose();
      this.repositoryLease = null;
    }

    if (!this.coreRepositoryPromise) {
      this.coreRepositoryPromise = registry
        .add(this.workingDir, { persist: false })
        .then((acquired) => {
          this.coreRepositoryPromise = null;
          if (!acquired) {
            return null;
          }
          if (this.destroyed) {
            acquired.dispose();
            return null;
          }
          if (this.repositoryLease) {
            this.repositoryLease.dispose();
          }
          this.repositoryLease = acquired;
          return acquired.repository;
        })
        .catch((error) => {
          this.coreRepositoryPromise = null;
          throw error;
        });
    }
    return this.coreRepositoryPromise;
  }

  async getRepositoryOperations() {
    const repository = await this.getCoreRepository();
    return repository ? repository.getOperations() : null;
  }

  // Core owns snapshot freshness and coalescing; a panel observer only requests a refresh.
  async getRefsSnapshot() {
    const repository = await this.getCoreRepository();
    if (!repository) return null;
    return this.pendingRefsRefresh || repository.ensureRefsSnapshot();
  }

  // The base endpoint for a staged diff: HEAD normally, or an algorithm-neutral
  // empty tree before the first commit.
  async stagedBaseEndpoint(repository) {
    const status = repository.getStatusSnapshot();
    const head = status.initialized ? status.head : (await repository.ensureStatusSnapshot()).head;
    return !head || head.unborn ? { type: "empty" } : { type: "commit", revision: "HEAD" };
  }

  /*
   * Run a repository write operation through the lumine.repositories facade. The registry serializes
   * operations per repository and refreshes Lumine's own status, refs, and index caches before the
   * returned promise resolves, so every other consumer of this repository observes the change.
   */
  runRepositoryOperation(operationName, invoke, options = {}) {
    const { writeOperation } = options;
    const formattedOperation = `git ${operationName} in ${this.workingDir}`;
    const timingMarker = GitTimingsView.generateMarker(`git ${operationName}`);
    timingMarker.mark("queued");

    return this.commandQueue.push(
      async () => {
        timingMarker.mark("prepare");
        const operations = await this.getRepositoryOperations();
        if (!operations) {
          const error = new Error(
            `${formattedOperation} failed: the directory does not belong to a Git repository`,
          );
          error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
          error.command = formattedOperation;
          throw error;
        }

        // Credentials, safe.directory, GIT_TERMINAL_PROMPT and the git binary
        // are all owned by the core operation provider and its auth broker, so
        // the panel passes no environment of its own.
        timingMarker.mark("execute");
        try {
          return await invoke(operations, {});
        } finally {
          timingMarker.finalize();
        }
      },
      { parallel: !writeOperation },
    );
  }

  // Execute a git command through the core worker and read its stdout. Used for
  // repository creation/discovery (init/clone/rev-parse), effective config
  // reads and global config writes outside a worktree, and by specs.
  // Repository-backed data reads use typed core APIs. Color is disabled here
  // because the raw exec path does not apply the worker's color config.
  async exec(args, options = GitShellOutStrategy.defaultExecArgs) {
    const { stdin, writeOperation } = options;
    const formattedArgs = `git ${args.join(" ")} in ${this.workingDir}`;
    const timingMarker = GitTimingsView.generateMarker(`git ${args.join(" ")}`);
    timingMarker.mark("queued");

    args.unshift(...DISABLE_COLOR_FLAGS);

    return this.commandQueue.push(
      async () => {
        timingMarker.mark("prepare");
        const opts = {};
        if (stdin) {
          opts.stdin = stdin;
          opts.stdinEncoding = "utf8";
        }

        timingMarker.mark("execute");
        let result;
        try {
          result = await lumine.repositories.executeGit(args, this.workingDir, opts);
        } finally {
          timingMarker.finalize();
        }

        const { stdout, stderr, exitCode } = result;
        if (exitCode !== 0) {
          const error = new Error(
            `${formattedArgs} exited with code ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`,
          );
          error.code = "ERR_GIT_COMMAND_FAILED";
          error.exitCode = exitCode;
          error.stderr = stderr;
          error.stdout = stdout;
          error.command = formattedArgs;
          throw error;
        }
        return stdout;
      },
      { parallel: !writeOperation },
    );
  }

  async resolveDotGitDir() {
    this.resolvedCommonGitDirectory = null;
    try {
      await fs.stat(this.workingDir); // fails if folder doesn't exist
      const repository = await this.getCoreRepository();
      if (repository) {
        this.resolvedCommonGitDirectory = toNativePathSep(repository.getCommonDirectory());
      }
      return repository ? toNativePathSep(repository.getPath()) : null;
    } catch (e) {
      return null;
    }
  }

  async resolveCommonGitDir() {
    if (!this.resolvedCommonGitDirectory) await this.resolveDotGitDir();
    return this.resolvedCommonGitDirectory;
  }

  init() {
    return this.exec(["init", this.workingDir]);
  }

  /**
   * Staging/Unstaging files and patches and committing
   */
  stageFiles(paths) {
    if (paths.length === 0) {
      return Promise.resolve(null);
    }
    const gitPaths = paths.map(toGitPathSep);
    return this.runRepositoryOperation(
      "add",
      (operations, options) => operations.stageFiles(gitPaths, options),
      { writeOperation: true },
    );
  }

  async fetchCommitMessageTemplate() {
    let templatePath = await this.getConfig("commit.template");
    if (!templatePath) {
      return null;
    }

    const homeDir = os.homedir();

    templatePath = templatePath.trim().replace(EXPAND_TILDE_REGEX, (_, user) => {
      // if no user is specified, fall back to using the home directory.
      return `${user ? path.join(path.dirname(homeDir), user) : homeDir}/`;
    });
    templatePath = toNativePathSep(templatePath);

    if (!path.isAbsolute(templatePath)) {
      templatePath = path.join(this.workingDir, templatePath);
    }

    if (!(await fileExists(templatePath))) {
      throw new Error(`Invalid commit template path set in Git config: ${templatePath}`);
    }
    return await readFileBounded(templatePath, { encoding: "utf8", maxBytes: 32 * 1024 * 1024 });
  }

  unstageFiles(paths, commit = "HEAD") {
    if (paths.length === 0) {
      return Promise.resolve(null);
    }
    const gitPaths = paths.map(toGitPathSep);
    return this.runRepositoryOperation(
      "reset",
      (operations, options) =>
        // Omitting the reference for HEAD lets the facade unstage in an unborn
        // repository, where there is no HEAD to reset against.
        operations.unstageFiles(
          gitPaths,
          commit === "HEAD" ? options : { ...options, reference: commit },
        ),
      { writeOperation: true },
    );
  }

  stageFileModeChange(filename, newMode) {
    return this.runRepositoryOperation(
      "update-index",
      (operations, options) => operations.stageFileModeChange(filename, newMode, options),
      { writeOperation: true },
    );
  }

  stageFileSymlinkChange(filename) {
    return this.runRepositoryOperation(
      "rm",
      (operations, options) => operations.stageFileSymlinkChange(filename, options),
      { writeOperation: true },
    );
  }

  applyPatch(patch, { index } = {}) {
    return this.runRepositoryOperation(
      "apply",
      (operations, options) => operations.applyPatch(patch, { ...options, index }),
      { writeOperation: true },
    );
  }

  async commit(rawMessage, { allowEmpty, amend, coAuthors, verbatim } = {}) {
    let msg;

    // if amending and no new message is passed, use last commit's message. Ensure that we don't
    // mangle it in the process.
    if (amend && rawMessage.length === 0) {
      const { unbornRef, messageBody, messageSubject } = await this.getHeadCommit();
      if (unbornRef) {
        msg = rawMessage;
      } else {
        msg = `${messageSubject}\n\n${messageBody}`.trim();
        verbatim = true;
      }
    } else {
      msg = rawMessage;
    }

    // if commit template is used, strip commented lines from commit
    // to be consistent with command line git.
    const template = await this.fetchCommitMessageTemplate();
    if (template) {
      // respecting the comment character from user settings or fall back to # as default.
      // https://git-scm.com/docs/git-config#git-config-corecommentChar
      let commentChar = await this.getConfig("core.commentChar");
      if (!commentChar) {
        commentChar = "#";
      }
      msg = msg
        .split("\n")
        .filter((line) => !line.startsWith(commentChar))
        .join("\n");
    }

    // Determine the cleanup mode.
    let cleanup;
    if (!verbatim) {
      const configured = await this.getConfig("commit.cleanup");
      cleanup = configured && configured !== "default" ? configured : "strip";
    }

    // add co-author commit trailers if necessary
    if (coAuthors && coAuthors.length > 0) {
      msg = await this.addCoAuthorsToMessage(msg, coAuthors);
    }

    const message = `${msg.trim()}\n`;

    return this.runRepositoryOperation(
      "commit",
      (operations, options) =>
        operations.commit(message, { ...options, amend, allowEmpty, verbatim, cleanup }),
      { writeOperation: true },
    );
  }

  addCoAuthorsToMessage(message, coAuthors = []) {
    const trimmed = message.trim();
    if (!coAuthors.length) {
      return `${trimmed}\n`;
    }

    const trailers = coAuthors.map((author) => `Co-Authored-By: ${author.name} <${author.email}>`);
    if (!trimmed) {
      return `${trailers.join("\n")}\n`;
    }

    // Append to an existing trailer block, otherwise separate it from the body
    // with a blank line, mirroring `git interpret-trailers`.
    const lines = trimmed.split("\n");
    const endsWithTrailer = /^[\w-]+:\s/.test(lines[lines.length - 1]);
    return `${trimmed}${endsWithTrailer ? "\n" : "\n\n"}${trailers.join("\n")}\n`;
  }

  /**
   * File Status and Diffs
   */
  async getStatusSnapshot({ awaitPendingRefresh = true, confirmWorktreeChanges = false } = {}) {
    const repository = await this.getCoreRepository();
    if (!repository) {
      const error = new Error(
        `git status in ${this.workingDir} failed: the directory does not belong to a Git repository`,
      );
      error.code = "ERR_GIT_REPOSITORY_UNAVAILABLE";
      error.command = `git status in ${this.workingDir}`;
      throw error;
    }

    // A mounted view can display the status core already published while a
    // later watcher request is pending. Explicit reads still await that request.
    let snapshot = await ((awaitPendingRefresh && this.pendingStatusRefresh) ||
      repository.ensureStatusSnapshot());

    if (confirmWorktreeChanges && snapshot.counts.total <= MAX_STATUS_ENTRY_COUNT) {
      snapshot = await this.confirmWorktreeChanges(repository, snapshot);
    }

    if (snapshot.counts.total > MAX_STATUS_ENTRY_COUNT) {
      throw new LargeRepoError();
    }

    return snapshot;
  }

  // A writer can truncate or remove a file before writing the same bytes
  // back. Share one fresh Git read across all lists and any watcher events in
  // the debounce window. Already visible files need no extra read.
  confirmWorktreeChanges(repository, snapshot) {
    const previous = this.displayStatus;
    if (previous?.snapshot === snapshot) return previous.result;
    const paths = modifiedOrDeletedPaths(snapshot);
    const current = { snapshot, paths, result: snapshot };
    this.displayStatus = current;
    if (paths.size && (!previous || !paths.isSubsetOf(previous.paths))) {
      current.result = repository.refreshStatusSnapshot({ debounce: true }).then(
        (fresh) => {
          if (fresh !== snapshot) {
            // Only paths present in both reads are confirmed. A different
            // file may have started changing during this check.
            current.paths = paths.intersection(modifiedOrDeletedPaths(fresh));
          }
          return fresh;
        },
        // A failed check cannot establish that a reported change is clean.
        () => snapshot,
      );
    }
    return current.result;
  }

  // Resolve the core getDiff endpoint pair for a "staged"/"target"/worktree diff.
  async diffEndpoints(repository, { staged, target } = {}) {
    if (staged) {
      return {
        from: await this.stagedBaseEndpoint(repository),
        to: { type: "index" },
      };
    }
    if (target) {
      return { from: { type: "commit", revision: target }, to: { type: "worktree" } };
    }
    return { from: { type: "index" }, to: { type: "worktree" } };
  }

  async getConflictFileStatuses(paths, headOid) {
    if (!paths.length || !headOid) return {};
    const repository = await this.getCoreRepository();
    if (!repository) return {};

    const statuses = Object.create(null);
    const readBatch = async (batch) => {
      const { files } = await repository.getDiff({
        from: { type: "commit", revision: headOid },
        to: { type: "worktree" },
        paths: batch,
        detectRenames: false,
        format: "name-status",
      });
      for (const { path: filePath, status } of files) {
        statuses[toNativePathSep(filePath)] = status === "typechange" ? "modified" : status;
      }
    };

    await readPathBatches(paths, readBatch);
    return { ...statuses };
  }

  async getUntrackedFiles(paths) {
    const repository = await this.getCoreRepository();
    if (!repository) {
      return [];
    }
    const current = repository.getStatusSnapshot();
    const snapshot = current.initialized ? current : await repository.ensureStatusSnapshot();
    const allUntracked = () =>
      snapshot.files
        .filter((entry) => entry.kind === "untracked" && !entry.ignored)
        .map((entry) => toNativePathSep(entry.path));
    if (paths) {
      // The Windows index folds case even on a case-sensitive directory.
      // Resolve collisions against Git's exact names once per selection.
      let exact;
      return paths.filter((filePath) => {
        const entry = repository.getStatusEntry(filePath);
        if (!entry) return false;
        if (toNativePathSep(entry.path) !== filePath) {
          exact ??= new Set(allUntracked());
          return exact.has(filePath);
        }
        return entry.kind === "untracked" && !entry.ignored;
      });
    }
    return allUntracked();
  }

  async getDiffsForFilePath(filePath, { staged, baseCommit } = {}) {
    const byPath = await this.getDiffsForPaths([filePath], { staged, baseCommit });
    return byPath.get(filePath);
  }

  async getDiffsForPaths(paths, { staged, baseCommit } = {}) {
    const byPath = new Map(paths.map((path) => [path, []]));
    if (!paths.length) return byPath;
    const repository = await this.getCoreRepository();
    if (!repository) return byPath;

    let from, to;
    if (baseCommit) {
      from = { type: "commit", revision: baseCommit };
      to = staged ? { type: "index" } : { type: "worktree" };
    } else {
      ({ from, to } = await this.diffEndpoints(repository, { staged }));
    }

    await readPathBatches(paths, async (batch) => {
      const { files } = await repository.getDiff({
        from,
        to,
        paths: batch,
        maxBytes: MAX_DIFF_BYTES,
        detectRenames: false,
        diffFilter: "u",
        format: "structured",
      });
      for (const diff of panelDiffsFromStructuredFiles(files)) {
        if (diff.status !== "unmerged") byPath.get(diff.oldPath ?? diff.newPath)?.push(diff);
      }
    });

    if (!staged) {
      const untracked = await this.getUntrackedFiles(paths);
      await mapWithConcurrency(untracked, 4, async (filePath) => {
        try {
          const absPath = path.join(this.workingDir, filePath);
          const symlink = await isFileSymlink(absPath);
          const contents = symlink
            ? await fs.readlink(absPath)
            : await readFileBounded(absPath, { encoding: "utf8" });
          const binary = !symlink && isBinary(contents);
          let mode;
          if (symlink) {
            mode = File.modes.SYMLINK;
          } else if (await isFileExecutable(absPath)) {
            mode = File.modes.EXECUTABLE;
          } else {
            mode = File.modes.NORMAL;
          }

          byPath
            .get(filePath)
            .push(buildAddedFilePatch(filePath, binary ? null : contents, mode, binary));
        } catch (error) {
          // The cached status entry can outlive the file, including between the
          // metadata and content reads. Omit its addition until the next refresh.
          if (error.code !== "ENOENT") throw error;
        }
      });
    }
    for (const [filePath, rawDiffs] of byPath)
      if (rawDiffs.length > 2) {
        throw new Error(
          `Expected between 0 and 2 diffs for ${filePath} but got ${rawDiffs.length}`,
        );
      }
    return byPath;
  }

  async getStagedChangesPatch() {
    const repository = await this.getCoreRepository();
    if (!repository) {
      return [];
    }
    const { files } = await repository.getDiff({
      from: await this.stagedBaseEndpoint(repository),
      to: { type: "index" },
      maxBytes: MAX_DIFF_BYTES,
      detectRenames: false,
      diffFilter: "u",
      format: "structured",
    });

    return panelDiffsFromStructuredFiles(files);
  }

  /**
   * Miscellaneous getters
   */
  async getCommit(ref) {
    const [commit] = await this.getCommits({ max: 1, ref, includeUnborn: true });
    return commit;
  }

  async getHeadCommit() {
    const [headCommit] = await this.getCommits({ max: 1, ref: "HEAD", includeUnborn: true });
    return headCommit;
  }

  async getCommits(options = {}) {
    const { max, ref, skip, includeUnborn, includePatch } = {
      max: 1,
      ref: "HEAD",
      skip: 0,
      includeUnborn: false,
      includePatch: false,
      ...options,
    };

    const unborn = () => (includeUnborn ? [{ sha: "", message: "", unbornRef: true }] : []);

    const repository = await this.getCoreRepository();
    if (!repository) {
      return unborn();
    }

    // Core represents both an unborn repository and an unknown revision as an
    // empty history page. Consult HEAD only when the caller needs the legacy
    // unborn sentinel so an invalid ref is not mislabeled as an unborn branch.
    const { commits: records } = await repository.getCommits({
      revision: ref,
      limit: max,
      cursor: skip > 0 ? { revision: ref, skip } : null,
    });

    if (records.length === 0) {
      if (!includeUnborn) return [];
      const current = repository.getStatusSnapshot();
      const status = current.initialized ? current : await repository.ensureStatusSnapshot();
      return status.head?.unborn ? unborn() : [];
    }

    return Promise.all(
      records.map(async (record) => {
        const { message: messageBody, coAuthors } = extractCoAuthorsAndRawCommitMessage(
          record.body,
        );

        let patch = [];
        if (includePatch) {
          // The commit's own change set: diff its first parent against it, or
          // an algorithm-neutral empty endpoint for a root commit.
          const from = record.parents.length
            ? { type: "commit", revision: record.parents[0] }
            : { type: "empty" };
          const { files } = await repository.getDiff({
            from,
            to: { type: "commit", revision: record.sha },
            maxBytes: MAX_DIFF_BYTES,
            detectRenames: false,
            format: "structured",
          });
          patch = panelDiffsFromStructuredFiles(files);
        }

        return {
          sha: record.sha,
          author: new Author(record.author.email, record.author.name),
          authorDate: Math.floor(record.author.date.getTime() / 1000),
          messageSubject: record.subject,
          messageBody,
          coAuthors,
          unbornRef: false,
          patch,
        };
      }),
    );
  }

  async getAuthors(options = {}) {
    const { max, ref } = { max: 1, ref: "HEAD", ...options };

    const repository = await this.getCoreRepository();
    if (!repository) {
      return {};
    }

    // An unborn or unknown revision resolves to an empty page.
    const { commits } = await repository.getCommits({ revision: ref, limit: max });

    const authors = {};
    for (const commit of commits) {
      // Co-authors are trailers in the commit body.
      for (const line of String(commit.body).split("\n")) {
        const match = line.match(CO_AUTHOR_REGEX);
        if (match) {
          authors[match[2]] = match[1];
        }
      }
      authors[commit.author.email] = commit.author.name;
      authors[commit.committer.email] = commit.committer.name;
    }
    return authors;
  }

  async readFileFromIndex(filePath) {
    const repository = await this.getCoreRepository();
    return repository ? repository.getIndexFile(filePath) : null;
  }

  async readFileAtEndpoint(filePath, endpoint, { signal } = {}) {
    signal?.throwIfAborted();
    if (endpoint?.type === "empty" || filePath == null) return null;
    const absolutePath = path.resolve(this.workingDir, filePath);
    const relativePath = path.relative(this.workingDir, absolutePath);
    assertFileInsideDirectory(this.workingDir, absolutePath);

    if (endpoint?.type === "worktree") {
      try {
        const [root, parent] = await Promise.all([
          fs.realpath(this.workingDir),
          fs.realpath(path.dirname(absolutePath)),
        ]);
        signal?.throwIfAborted();
        assertFileInsideDirectory(root, path.join(parent, path.basename(absolutePath)));
        const stat = await fs.lstat(absolutePath);
        signal?.throwIfAborted();
        // Git stores a link's own bytes. Following it would show the target,
        // including when a regular-file patch outlives a worktree type change.
        const contents = stat.isSymbolicLink()
          ? await fs.readlink(absolutePath, { encoding: "buffer" })
          : await readFileBounded(absolutePath, { signal });
        if (stat.isSymbolicLink() && process.platform === "win32") {
          // Windows readlink returns native separators; Git stores forward
          // slashes. Normalize their bytes without decoding the link text.
          for (let index = 0; index < contents.length; index++) {
            if (contents[index] === 0x5c) contents[index] = 0x2f;
          }
        }
        signal?.throwIfAborted();
        return contents;
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code === "ENOENT") return null;
        throw error;
      }
    }

    if (endpoint?.type !== "commit" && endpoint?.type !== "index") {
      throw new TypeError(`Unsupported file endpoint: ${endpoint?.type}`);
    }

    const repository = await this.getCoreRepository();
    signal?.throwIfAborted();
    if (!repository) return null;
    return endpoint.type === "commit"
      ? repository.getFileAtRevision(relativePath, endpoint.revision, {
          encoding: "buffer",
          signal,
        })
      : repository.getIndexFile(relativePath, { encoding: "buffer", signal });
  }

  /**
   * Merge
   */
  merge(branchName) {
    return this.runRepositoryOperation(
      "merge",
      (operations, options) => operations.merge(branchName, options),
      { writeOperation: true },
    );
  }

  isMerging(dotGitDir) {
    return fileExists(path.join(dotGitDir, "MERGE_HEAD")).catch(() => false);
  }

  abortMerge() {
    return this.runRepositoryOperation(
      "merge",
      (operations, options) => operations.abortMerge(options),
      { writeOperation: true },
    );
  }

  checkoutSide(side, paths) {
    if (paths.length === 0) {
      return Promise.resolve();
    }

    const gitPaths = paths.map(toGitPathSep);
    return this.runRepositoryOperation(
      "checkout",
      (operations, options) => operations.checkoutSide(side, gitPaths, options),
      { writeOperation: true },
    );
  }

  /**
   * Rebase
   */
  async isRebasing(dotGitDir) {
    const results = await Promise.all([
      fileExists(path.join(dotGitDir, "rebase-merge")),
      fileExists(path.join(dotGitDir, "rebase-apply")),
    ]);
    return results.some((r) => r);
  }

  /**
   * Remote interactions
   */
  clone(remoteUrl, options = {}) {
    // Clone through the registry so it runs in the worker with the core auth
    // broker's credential environment, matching fetch/pull/push.
    return lumine.repositories.clone(remoteUrl, this.workingDir, {
      noLocal: options.noLocal,
      bare: options.bare,
      recursive: options.recursive,
      sourceRemoteName: options.sourceRemoteName,
    });
  }

  fetch(remoteName, branchName) {
    return this.runRepositoryOperation(
      "fetch",
      (operations, options) => operations.fetch(remoteName, branchName, options),
      { writeOperation: true },
    );
  }

  pull(remoteName, branchName, options = {}) {
    return this.runRepositoryOperation(
      "pull",
      (operations, executionOptions) =>
        operations.pull(remoteName, branchName, {
          ...executionOptions,
          refSpec: options.refSpec,
          ffOnly: options.ffOnly,
        }),
      { writeOperation: true },
    );
  }

  push(remoteName, branchName, options = {}) {
    return this.runRepositoryOperation(
      "push",
      (operations, executionOptions) =>
        operations.push(remoteName || "origin", `refs/heads/${branchName}`, {
          ...executionOptions,
          refSpec: options.refSpec,
          setUpstream: options.setUpstream,
          force: options.force,
        }),
      { writeOperation: true },
    );
  }

  /**
   * Undo Operations
   */
  reset(type, revision = "HEAD") {
    const validTypes = ["soft"];
    if (!validTypes.includes(type)) {
      throw new Error(`Invalid type ${type}. Must be one of: ${validTypes.join(", ")}`);
    }
    return this.runRepositoryOperation(
      "reset",
      (operations, options) => operations.reset(type, revision, options),
      { writeOperation: true },
    );
  }

  deleteRef(ref) {
    return this.runRepositoryOperation(
      "update-ref",
      (operations, options) => operations.deleteRef(ref, options),
      { writeOperation: true },
    );
  }

  /**
   * Branches
   */
  checkout(branchName, options = {}) {
    return this.runRepositoryOperation(
      "checkout",
      (operations, executionOptions) =>
        operations.checkout(branchName, {
          ...executionOptions,
          createNew: options.createNew,
          startPoint: options.startPoint,
          track: options.startPoint ? options.track : undefined,
        }),
      { writeOperation: true },
    );
  }

  async getBranches({ headOnly = false } = {}) {
    const snapshot = await this.getRefsSnapshot();
    if (!snapshot) {
      return [];
    }
    const branches = headOnly ? getHeadBranches(snapshot) : snapshot.branches;
    return branches.map((entry) => {
      const branch = { name: entry.name, sha: entry.oid, head: entry.isHead };
      if (entry.upstream) {
        const { remoteName, remoteRef } = splitRemoteRef(entry.upstream.ref);
        branch.upstream = { trackingRef: entry.upstream.ref, remoteName, remoteRef };
      }
      // Push tracking falls back to the upstream's remote when unset, matching
      // git's `%(push)` (empty while `%(push:remote*)` defaults to the upstream).
      if (entry.push) {
        const { remoteName, remoteRef } = splitRemoteRef(entry.push.ref);
        branch.push = { trackingRef: entry.push.ref, remoteName, remoteRef };
      } else if (entry.upstream) {
        const { remoteName, remoteRef } = splitRemoteRef(entry.upstream.ref);
        branch.push = { trackingRef: "", remoteName, remoteRef };
      }
      return branch;
    });
  }

  async getBranchesWithCommit(sha, option = {}) {
    const repository = await this.getCoreRepository();
    return repository ? repository.getBranchesContaining(sha, option) : [];
  }

  checkoutFiles(paths, revision) {
    if (paths.length === 0) {
      return null;
    }
    const gitPaths = paths.map(toGitPathSep);
    return this.runRepositoryOperation(
      "checkout",
      (operations, options) => operations.checkoutFiles(gitPaths, revision, options),
      { writeOperation: true },
    );
  }

  async getSubmodulePaths() {
    const repository = await this.getCoreRepository();
    if (!repository) {
      return [];
    }
    return (await repository.getSubmodulePaths()).map(toNativePathSep);
  }

  updateSubmodules(paths) {
    if (paths.length === 0) {
      return null;
    }
    const gitPaths = paths.map(toGitPathSep);
    return this.runRepositoryOperation(
      "submodule",
      (operations, options) => operations.updateSubmodules(gitPaths, options),
      { writeOperation: true },
    );
  }

  async describeHead() {
    const repository = await this.getCoreRepository();
    return repository ? repository.getDescription() : "";
  }

  async getConfig(option) {
    const repository = await this.getCoreRepository();
    if (repository) {
      // Config is rewritten by exclusive operations in this queue. Keep its
      // typed reads in the same ordering domain so Windows cannot open the
      // config file while one of those writes is replacing it.
      const value = await this.commandQueue.push(() => repository.getConfigValueAsync(option), {
        parallel: true,
      });
      return value == null ? null : value.trim();
    }

    // Loading and absent Repository states intentionally read effective
    // global/system config from a filesystem root. There is no core Repository
    // to lease there, but `git config` itself does not require a worktree.
    try {
      const value = await this.exec(["config", "-z", "--get", option]);
      return value.replace(/\0$/, "").trim();
    } catch (error) {
      if (error.exitCode === 1) {
        return null;
      }
      throw error;
    }
  }

  setConfig(option, value, { replaceAll, global } = {}) {
    if (global) {
      // Global identity also works before a repository is open. It belongs to
      // the user account, so it cannot require a repository lease.
      const args = ["config", "--global"];
      if (replaceAll) args.push("--replace-all");
      args.push(option, String(value));
      return this.exec(args, { writeOperation: true });
    }

    return this.runRepositoryOperation(
      "config",
      (operations, options) =>
        operations.setConfig(option, value, { ...options, replaceAll, global }),
      { writeOperation: true },
    );
  }

  unsetConfig(option) {
    return this.runRepositoryOperation(
      "config",
      (operations, options) => operations.unsetConfig(option, options),
      { writeOperation: true },
    );
  }

  async getRemotes() {
    const snapshot = await this.getRefsSnapshot();
    return snapshot?.remotes || [];
  }

  addRemote(name, url) {
    return this.runRepositoryOperation(
      "remote",
      (operations, options) => operations.addRemote(name, url, options),
      { writeOperation: true },
    );
  }

  // Not a writeOperation: hash-object only adds loose objects, invisible to
  // every panel read, and the core registry still serializes actual execution
  // per repository. Keeping blob creation parallel-friendly lets the discard
  // machinery batch its snapshots instead of draining the whole queue.
  async createBlob({ filePath, stdin } = {}) {
    if (!filePath && stdin == null) {
      throw new Error("Must supply file path or stdin");
    }
    try {
      return await this.runRepositoryOperation("hash-object", (operations, options) =>
        operations.createBlob({ ...options, filePath, stdin }),
      );
    } catch (error) {
      if (filePath && error.code === "ERR_GIT_BLOB_SOURCE_MISSING") return null;
      throw error;
    }
  }

  expandBlobToFile(absFilePath, sha) {
    return this.runRepositoryOperation("cat-file", (operations, options) =>
      operations.expandBlobToFile(absFilePath, sha, options),
    );
  }

  async getBlobContents(sha) {
    const repository = await this.getCoreRepository();
    return repository ? repository.getBlob(sha) : null;
  }

  async mergeFile(oursPath, commonBasePath, theirsPath, resultPath) {
    // The facade resolves a relative resultPath against the repository working directory for
    // consistency with the other arguments, and returns the merge-file exit code.
    const exitCode = await this.runRepositoryOperation("merge-file", (operations, options) =>
      operations.mergeFile(oursPath, commonBasePath, theirsPath, resultPath, {
        ...options,
        labels: ["current", "after discard", "before discard"],
      }),
    );

    return { filePath: oursPath, resultPath, conflict: exitCode === 1 };
  }

  async writeMergeConflictToIndex(filePath, commonBaseSha, oursSha, theirsSha) {
    const gitFilePath = toGitPathSep(filePath);
    const fileMode = await this.getFileMode(filePath);
    return this.runRepositoryOperation(
      "update-index",
      (operations, options) =>
        operations.writeMergeConflictToIndex(gitFilePath, commonBaseSha, oursSha, theirsSha, {
          ...options,
          mode: fileMode,
        }),
      { writeOperation: true },
    );
  }

  async getFileMode(filePath) {
    const repository = await this.getCoreRepository();
    if (repository) {
      const mode = await repository.getFileMode(filePath);
      if (mode) {
        return mode;
      }
    }
    // Untracked path: fall back to the working-tree mode.
    const absolutePath = path.join(this.workingDir, filePath);
    if (await isFileSymlink(absolutePath)) {
      return File.modes.SYMLINK;
    }
    if (await isFileExecutable(absolutePath)) {
      return File.modes.EXECUTABLE;
    }
    return File.modes.NORMAL;
  }

  destroy() {
    this.destroyed = true;
    this.displayStatus = null;
    if (this.repositoryLease) {
      this.repositoryLease.dispose();
      this.repositoryLease = null;
    }
    this.commandQueue.dispose();
  }
}

function modifiedOrDeletedPaths(snapshot) {
  const paths = new Set();
  if (snapshot.counts.unstaged === 0 || snapshot.counts.total > MAX_STATUS_ENTRY_COUNT)
    return paths;
  for (const file of snapshot.files) {
    if (
      (file.worktreeStatus === "M" || file.worktreeStatus === "D") &&
      !file.ignored &&
      !file.conflicted &&
      !file.submodule.isSubmodule
    ) {
      paths.add(file.path);
    }
  }
  return paths;
}

function assertFileInsideDirectory(directory, filePath) {
  const relative = path.relative(directory, filePath);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new TypeError("A file endpoint requires a path inside the repository.");
  }
}

async function readPathBatches(paths, readBatch) {
  let batch = [];
  let units = 0;
  for (const filePath of paths) {
    const gitPath = toGitPathSep(filePath);
    const argumentUnits = gitPath.length + 3;
    if (batch.length && units + argumentUnits > PATH_ARGUMENT_LIMIT) {
      await readBatch(batch);
      batch = [];
      units = 0;
    }
    batch.push(gitPath);
    units += argumentUnits;
  }
  if (batch.length) await readBatch(batch);
}

function buildAddedFilePatch(filePath, contents, mode, binary = false) {
  const hunks = [];
  if (contents) {
    let noNewLine;
    let lines;
    noNewLine = contents[contents.length - 1] !== "\n";
    const contentLines = contents.split(mode === File.modes.SYMLINK ? "\n" : LINE_ENDING_REGEX);
    if (!noNewLine) contentLines.pop();
    lines = contentLines.map((line) => `+${line}`);
    if (noNewLine) {
      lines.push("\\ No newline at end of file");
    }
    hunks.push({
      lines,
      oldStartLine: 0,
      oldLineCount: 0,
      newStartLine: 1,
      heading: "",
      newLineCount: noNewLine ? lines.length - 1 : lines.length,
    });
  }
  return {
    oldPath: null,
    newPath: toNativePathSep(filePath),
    oldMode: null,
    newMode: mode,
    status: "added",
    binary,
    hunks,
  };
}
