/** @babel */
import path from "path";
import fs from "fs/promises";

import { PartialFileDiscardHistory, WholeFileDiscardHistory } from "./discard-history-stores.js";

import { getTempDir, settleFileOperations } from "../helpers.js";

function sourceChanged(filePath) {
  return Object.assign(
    new Error(`The working copy of "${filePath}" changed during the operation.`),
    {
      code: "ERR_GIT_BLOB_SOURCE_CHANGED",
    },
  );
}

export default class DiscardHistory {
  constructor(createBlob, expandBlobToFile, mergeFile, workdirPath, { maxHistoryLength } = {}) {
    this.createBlob = createBlob;
    this.expandBlobToFile = expandBlobToFile;
    this.mergeFile = mergeFile;
    this.workdirPath = workdirPath;
    this.partialFileHistory = new PartialFileDiscardHistory(maxHistoryLength);
    this.wholeFileHistory = new WholeFileDiscardHistory(maxHistoryLength);
  }

  getLastSnapshots(partialDiscardFilePath = null) {
    if (partialDiscardFilePath) {
      return this.partialFileHistory.getLastSnapshotsForPath(partialDiscardFilePath);
    } else {
      return this.wholeFileHistory.getLastSnapshots();
    }
  }

  getHistory(partialDiscardFilePath = null) {
    if (partialDiscardFilePath) {
      return this.partialFileHistory.getHistoryForPath(partialDiscardFilePath);
    } else {
      return this.wholeFileHistory.getHistory();
    }
  }

  hasHistory(partialDiscardFilePath = null) {
    const history = this.getHistory(partialDiscardFilePath);
    return history.length > 0;
  }

  popHistory(partialDiscardFilePath = null) {
    if (partialDiscardFilePath) {
      return this.partialFileHistory.popHistoryForPath(partialDiscardFilePath);
    } else {
      return this.wholeFileHistory.popHistory();
    }
  }

  clearHistory(partialDiscardFilePath = null) {
    if (partialDiscardFilePath) {
      this.partialFileHistory.clearHistoryForPath(partialDiscardFilePath);
    } else {
      this.wholeFileHistory.clearHistory();
    }
  }

  updateHistory(history) {
    this.partialFileHistory.setHistory(history.partialFileHistory || {});
    this.wholeFileHistory.setHistory(history.wholeFileHistory || []);
  }

  async createHistoryBlob() {
    const histories = {
      wholeFileHistory: this.wholeFileHistory.getHistory(),
      partialFileHistory: this.partialFileHistory.getHistory(),
    };
    const historySha = await this.createBlob({ stdin: JSON.stringify(histories) });
    return historySha;
  }

  async storeBeforeAndAfterBlobs(filePaths, isSafe, prepareDiscard, partialDiscardFilePath = null) {
    const paths = partialDiscardFilePath ? [partialDiscardFilePath] : [...new Set(filePaths)];
    if (paths.length === 0) return null;
    const before = await settleFileOperations(paths.map((filePath) => this.captureFile(filePath)));
    let started = false;
    const failures = [];
    try {
      await prepareDiscard(async (mutate) => {
        if (!(await isSafe())) return;
        await this.verifySources(before);
        started = true;
        return mutate();
      });
    } catch (error) {
      if (!started) throw error;
      failures.push(error);
    }
    if (!started) return null;

    // Checkout may write some paths before reporting a failure. Recover the undo
    // entry for each path whose before and after contents are known.
    const after = await Promise.allSettled(
      before.map(async ({ filePath, sha: beforeSha }) => {
        const snapshot = await this.captureFile(filePath);
        await this.verifySources([snapshot]);
        return [filePath, { beforeSha, afterSha: snapshot.sha }];
      }),
    );
    const restorableEntries = [];
    for (const result of after) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      } else {
        const [, { beforeSha, afterSha }] = result.value;
        if (beforeSha !== afterSha) restorableEntries.push(result.value);
      }
    }
    if (restorableEntries.length === 0) return { snapshots: null, failures };
    if (partialDiscardFilePath) {
      const [[filePath, snapshots]] = restorableEntries;
      this.partialFileHistory.addHistory(filePath, snapshots);
      return { snapshots, failures };
    }

    const snapshots = Object.fromEntries(restorableEntries);
    this.wholeFileHistory.addHistory(snapshots);
    return { snapshots, failures };
  }

  async sourceVersion(filePath) {
    try {
      const { dev, ino, mode, size, mtimeNs, ctimeNs } = await fs.lstat(
        path.join(this.workdirPath, filePath),
        { bigint: true },
      );
      return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
    } catch (cause) {
      if (cause.code === "ENOENT") return null;
      throw Object.assign(new Error(`Unable to inspect "${filePath}".`, { cause }), {
        code: "ERR_GIT_BLOB_SOURCE_UNREADABLE",
      });
    }
  }

  async captureFile(filePath) {
    const version = await this.sourceVersion(filePath);
    const sha = await this.createBlob({ filePath });
    if ((version === null) !== (sha === null)) throw sourceChanged(filePath);
    return { filePath, version, sha };
  }

  async verifySources(sources) {
    await settleFileOperations(
      sources.map(async ({ filePath, version }) => {
        if ((await this.sourceVersion(filePath)) !== version) throw sourceChanged(filePath);
      }),
    );
  }

  async restoreLastDiscardInTempFiles(isSafe, partialDiscardFilePath = null) {
    let lastDiscardSnapshots = this.getLastSnapshots(partialDiscardFilePath);
    if (partialDiscardFilePath) {
      lastDiscardSnapshots = lastDiscardSnapshots ? [lastDiscardSnapshots] : [];
    }
    if (!lastDiscardSnapshots.length || !(await isSafe())) return null;
    const tempFolderPath = await getTempDir({ prefix: "git-panel-discard-history-" });
    const dispose = () => fs.rm(tempFolderPath, { recursive: true, force: true });
    try {
      const tempFolderPaths = await this.expandBlobsToFilesInTempFolder(
        lastDiscardSnapshots,
        tempFolderPath,
      );
      const results = await this.mergeFiles(tempFolderPaths);
      return { results, verifySources: () => this.verifySources(results), dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  async expandBlobsToFilesInTempFolder(snapshots, tempFolderPath) {
    const pathPromises = snapshots.map(async ({ filePath, beforeSha, afterSha }, index) => {
      const dir = path.join(tempFolderPath, String(index));
      const name = path.basename(filePath);
      await fs.mkdir(dir, { recursive: true });
      const [theirsPath, commonBasePath] = await settleFileOperations([
        !beforeSha
          ? null
          : this.expandBlobToFile(path.join(dir, `${name}-before-discard`), beforeSha),
        !afterSha ? null : this.expandBlobToFile(path.join(dir, `${name}-after-discard`), afterSha),
      ]);
      const resultPath = path.join(dir, `~${name}-merge-result`);
      return {
        filePath,
        commonBasePath,
        theirsPath,
        resultPath,
        theirsSha: beforeSha,
        commonBaseSha: afterSha,
      };
    });
    return await settleFileOperations(pathPromises);
  }

  async mergeFiles(filePaths) {
    const mergeFilePromises = filePaths.map(async (filePathInfo) => {
      const { filePath, commonBasePath, theirsPath, resultPath, theirsSha, commonBaseSha } =
        filePathInfo;
      const { sha: currentSha, version } = await this.captureFile(filePath);
      let mergeResult;
      if (theirsPath && currentSha === commonBaseSha) {
        mergeResult = { filePath, resultPath: theirsPath, conflict: false };
      } else if (theirsPath && commonBasePath) {
        mergeResult = await this.mergeFile(filePath, commonBasePath, theirsPath, resultPath);
      } else if (!theirsPath && commonBasePath) {
        if (currentSha === null) {
          // The file restored by Discard has already been removed.
          mergeResult = { filePath, resultPath: null, conflict: false };
        } else if (currentSha === commonBaseSha) {
          // no changes since discard, mark file to be deleted
          mergeResult = { filePath, resultPath: null, deleted: true, conflict: false };
        } else {
          // changes since discard result in conflict
          await fs.cp(path.join(this.workdirPath, filePath), resultPath);
          mergeResult = { filePath, resultPath, conflict: true };
        }
      } else if (theirsPath && !commonBasePath) {
        const emptyBaseDirectory = await getTempDir({
          dir: path.dirname(resultPath),
          prefix: "empty-base-",
        });
        const emptyFilePath = path.join(emptyBaseDirectory, "base");
        await fs.writeFile(emptyFilePath, "", { flag: "wx" });
        mergeResult = await this.mergeFile(filePath, emptyFilePath, theirsPath, resultPath);
      } else {
        throw new Error(
          "One of the following must be defined - theirsPath:" +
            `${theirsPath} or commonBasePath: ${commonBasePath}`,
        );
      }
      return { ...mergeResult, theirsSha, commonBaseSha, currentSha, version };
    });
    return await settleFileOperations(mergeFilePromises);
  }
}
