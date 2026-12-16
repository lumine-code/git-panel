/** @babel */
import path from "path";
import { URIPattern, nonURIMatch } from "../lumine/uri-pattern-core.js";

const pattern = new URIPattern("lumine-git://patch/{kind}/{target...}?workdir={workingDirectory}");
const isText = (value) => typeof value === "string" && value.length > 0 && !value.includes("\0");
const validStatus = (status) => status === "unstaged" || status === "staged";

// Project paths and repository paths can use different separators on Windows.
export function sameWorkingDirectory(a, b) {
  return isText(a) && isText(b) && (a === b || path.relative(a, b) === "");
}

export function patchKey(relPath, stagingStatus) {
  return stagingStatus ? stagingStatus + ":" + relPath : relPath;
}

export function summarizeChanges(files, defaultStatus) {
  const paths = new Set();
  let staged = 0,
    unstaged = 0;
  for (const file of files) {
    if (!file.isPresent()) continue;
    paths.add(file.getPath());
    const status = file.stagingStatus ?? defaultStatus;
    if (status === "staged") staged++;
    if (status === "unstaged") unstaged++;
  }
  return { files: paths.size, staged, unstaged, count: staged + unstaged };
}

function selectionEntries(entries) {
  if (!Array.isArray(entries) || entries.length < 2)
    throw new TypeError("Select at least two patches");
  const seen = new Set();
  return Object.freeze(
    entries.map(({ relPath, stagingStatus }) => {
      if (!isText(relPath) || !validStatus(stagingStatus))
        throw new TypeError("Invalid selected patch");
      const normalized = path.normalize(relPath);
      const key = patchKey(normalized, stagingStatus);
      if (
        path.isAbsolute(normalized) ||
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith(".." + path.sep) ||
        seen.has(key)
      )
        throw new TypeError("Invalid or duplicate selected path");
      seen.add(key);
      return Object.freeze({ relPath: normalized, stagingStatus });
    }),
  );
}

// A patch's source is independent of the pane and renderer displaying it.
export default class PatchDocument {
  static file(workingDirectory, relPath, stagingStatus) {
    return new this({ kind: "file", workingDirectory, relPath, stagingStatus });
  }

  static staged(workingDirectory) {
    return new this({ kind: "staged-all", workingDirectory, stagingStatus: "staged" });
  }

  static selection(workingDirectory, entries) {
    return new this({ kind: "selection", workingDirectory, entries });
  }

  static commit(workingDirectory, sha) {
    return new this({ kind: "commit", workingDirectory, sha });
  }

  static fromURI(uri) {
    const match = pattern.matches(uri);
    return match.ok() ? this.fromParams(match.getParams()) : null;
  }

  static fromParams({ kind, target, workingDirectory } = {}) {
    if (!isText(workingDirectory) || !Array.isArray(target) || !target.every(isText)) return null;
    if (kind === "file" && target.length === 2 && validStatus(target[0]))
      return this.file(workingDirectory, path.join(...target.slice(1)), target[0]);
    if (kind === "selection" && target.length >= 4 && target.length % 2 === 0) {
      const entries = [];
      for (let i = 0; i < target.length; i += 2)
        entries.push({ stagingStatus: target[i], relPath: target[i + 1] });
      try {
        return this.selection(workingDirectory, entries);
      } catch {
        return null;
      }
    }
    if (kind === "staged-all" && target.length === 0) return this.staged(workingDirectory);
    if (kind === "commit" && target.length === 1) return this.commit(workingDirectory, target[0]);
    return null;
  }

  static uriPattern = {
    matches(uri) {
      const document = PatchDocument.fromURI(uri);
      return document
        ? {
            ok: () => true,
            getURI: () => uri,
            getParams: () => ({ document }),
          }
        : nonURIMatch;
    },
  };

  constructor({
    kind,
    workingDirectory,
    relPath = null,
    stagingStatus = null,
    sha = null,
    entries = null,
  }) {
    if (!isText(workingDirectory)) throw new TypeError("A patch requires a working directory");
    if (kind === "file") {
      if (!isText(relPath) || !validStatus(stagingStatus) || sha !== null)
        throw new TypeError("A file patch requires a path and staging status");
    } else if (kind === "selection") {
      if (relPath !== null || sha !== null) throw new TypeError("Invalid patch selection");
      this.entries = selectionEntries(entries);
      const first = this.entries[0].stagingStatus;
      stagingStatus = this.entries.every((entry) => entry.stagingStatus === first) ? first : null;
    } else if (kind === "staged-all") {
      if (relPath !== null || sha !== null || stagingStatus !== "staged")
        throw new TypeError("A staged patch contains all staged changes");
    } else if (kind === "commit") {
      if (!isText(sha) || relPath !== null || stagingStatus !== null)
        throw new TypeError("A commit patch requires a revision");
    } else {
      throw new TypeError("Unknown patch document kind");
    }
    this.kind = kind;
    this.workingDirectory = workingDirectory;
    this.relPath = relPath === null ? null : path.normalize(relPath);
    this.stagingStatus = stagingStatus;
    this.sha = sha;
    this.uri = this.buildURI();
    Object.freeze(this);
  }

  getURI() {
    return this.uri;
  }

  buildURI() {
    if (this.kind === "selection") {
      const target = this.entries
        .map(({ relPath, stagingStatus }) => stagingStatus + "/" + encodeURIComponent(relPath))
        .join("/");
      return `lumine-git://patch/selection/${target}?workdir=${encodeURIComponent(this.workingDirectory)}`;
    }
    const target =
      this.kind === "file"
        ? `/${this.stagingStatus}/${encodeURIComponent(this.relPath)}`
        : this.kind === "commit"
          ? `/${encodeURIComponent(this.sha)}`
          : "";
    return `lumine-git://patch/${this.kind}${target}?workdir=${encodeURIComponent(this.workingDirectory)}`;
  }

  getTitle() {
    if (this.kind === "selection") return "Selected Changes";
    if (this.kind === "commit") return `Commit: ${this.sha}`;
    const status = this.stagingStatus === "staged" ? "Staged" : "Unstaged";
    return this.kind === "file" ? `${status} Changes: ${this.relPath}` : "Staged Changes";
  }

  getIconName() {
    return this.kind === "commit" ? "git-commit" : this.kind === "staged-all" ? "tasklist" : null;
  }

  getStagingStatus() {
    return this.stagingStatus;
  }

  append(incoming, displayed = []) {
    if (
      this.kind === "commit" ||
      incoming.workingDirectory !== this.workingDirectory ||
      !["file", "selection"].includes(incoming.kind)
    )
      return this;
    const current =
      this.kind === "staged-all"
        ? displayed
            .filter((file) => file.isPresent())
            .map((file) => ({ relPath: file.getPath(), stagingStatus: "staged" }))
        : (this.entries ?? [this]);
    const keys = new Set(
      current.map(({ relPath, stagingStatus }) => patchKey(relPath, stagingStatus)),
    );
    const added = (incoming.entries ?? [incoming]).filter(
      ({ relPath, stagingStatus }) => !keys.has(patchKey(relPath, stagingStatus)),
    );
    if (!added.length) return this;
    if (!current.length) return incoming;
    return PatchDocument.selection(this.workingDirectory, [...current, ...added]);
  }

  without(key, displayed) {
    if (this.kind !== "selection") return this;
    const remaining = this.entries.filter(
      ({ relPath, stagingStatus }) => patchKey(relPath, stagingStatus) !== key,
    );
    if (remaining.length === this.entries.length) return this;
    const visible = displayed.filter((file) => file.isPresent() && file.getKey() !== key);
    if (!visible.length) return this;
    if (visible.length === 1)
      return PatchDocument.file(
        this.workingDirectory,
        visible[0].getPath(),
        visible[0].stagingStatus,
      );
    return PatchDocument.selection(this.workingDirectory, remaining);
  }

  isReadOnly() {
    return this.kind === "commit";
  }
}
