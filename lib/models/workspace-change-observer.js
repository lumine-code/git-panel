/** @babel */
import path from "path";
import { CompositeDisposable, Disposable, Emitter, watchDirectory } from "lumine";

import EventLogger from "./event-logger.js";
import {
  containsPath,
  metadataDirectories,
  relativeMetadataPath,
  isWatchedMetadataPath,
} from "./repository-metadata.js";

export const FOCUS = Symbol("focus");

export default class WorkspaceChangeObserver {
  constructor(window, workspace, repository) {
    this.window = window;
    this.repository = repository;
    this.workspace = workspace;
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.metadataSubscriptions = new CompositeDisposable();
    this.disposables.add(this.metadataSubscriptions);
    this.logger = new EventLogger("workspace watcher");
    this.started = false;
    this.destroyed = false;
  }

  start() {
    this.startPromise ??= this.startWatching();
    return this.startPromise;
  }

  async startWatching() {
    if (this.destroyed) return this;
    const focusHandler = () => {
      if (this.repository) {
        this.logger.showFocusEvent();
        this.didChange([{ special: FOCUS }]);
      }
    };
    this.disposables.add(
      this.workspace.observeTextEditorBuffers((buffer) => this.observeBuffer(buffer)),
    );
    this.window.addEventListener("focus", focusHandler);
    this.disposables.add(
      new Disposable(() => this.window.removeEventListener("focus", focusHandler)),
    );
    await this.watchActiveRepositoryGitDirectory();
    this.started = !this.destroyed;
    return this;
  }

  async destroy() {
    this.started = false;
    this.destroyed = true;
    this.emitter.dispose();
    this.disposables.dispose();
    await this.stopCurrentFileWatcher();
  }

  isStarted() {
    return this.started;
  }

  didChange(payload) {
    this.emitter.emit("did-change", payload);
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  onDidInvalidate(callback) {
    return this.emitter.on("did-invalidate", callback);
  }

  getRepository() {
    return this.repository;
  }

  async watchActiveRepositoryGitDirectory() {
    const repository = this.getRepository();
    const gitDirectoryPath = repository.getGitDirectoryPath();
    const gitDirectories = metadataDirectories(repository);
    const relativeGitPath = (eventPath) => relativeMetadataPath(gitDirectories, eventPath);

    const eventPaths = (event) => {
      const ps = [event.path];
      if (event.oldPath) {
        ps.push(event.oldPath);
      }
      return ps;
    };

    const acceptEvent = (event) => {
      return eventPaths(event).some((eventPath) => {
        const relativePath = relativeGitPath(eventPath);
        return isWatchedMetadataPath(relativePath);
      });
    };

    const roots = gitDirectories.filter(
      (directory) =>
        !gitDirectories.some((other) => other !== directory && containsPath(other, directory)),
    );
    this.currentFileWatchers = [];
    try {
      for (const directory of roots) {
        const watcher = watchDirectory(directory, { recursive: true });
        this.currentFileWatchers.push(watcher);
        this.currentFileWatcher ??= watcher;
        this.metadataSubscriptions.add(
          watcher,
          watcher.onDidChange((events) => {
            const filteredEvents = events.filter(acceptEvent);

            if (filteredEvents.length) {
              this.logger.showEvents(filteredEvents);
              this.didChange(filteredEvents);
            }
          }),
          watcher.onDidInvalidate(() => {
            if (this.destroyed) return;
            this.emitter.emit("did-invalidate");
          }),
        );

        this.metadataSubscriptions.add(
          watcher.onDidError((error) => {
            const workingDirectory = repository.getWorkingDirectoryPath();

            console.warn(`Error in WorkspaceChangeObserver in ${workingDirectory}:`, error);
          }),
        );
      }
      await Promise.all(this.currentFileWatchers.map((watcher) => watcher.ready));
    } catch (error) {
      await this.stopCurrentFileWatcher();
      throw error;
    }

    this.logger.showStarted(gitDirectoryPath, "workspace emulated");
  }

  stopCurrentFileWatcher() {
    if (this.currentFileWatchers?.length) {
      const watchers = this.currentFileWatchers;
      this.metadataSubscriptions.dispose();
      this.currentFileWatchers = [];
      this.currentFileWatcher = null;
      this.logger.showStopped();
      return Promise.all(watchers.map((watcher) => watcher.closed));
    }
    return Promise.resolve();
  }

  activeRepositoryContainsPath(filePath) {
    const repository = this.getRepository();
    if (filePath && repository) {
      const relativePath = path.relative(repository.getWorkingDirectoryPath(), filePath);
      return (
        relativePath !== ".." &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
      );
    } else {
      return false;
    }
  }

  observeBuffer(buffer) {
    let lastPath = buffer.getPath();
    const didChange = () => {
      if (this.destroyed || this.workspace.isDestroyed?.()) return;
      const oldPath = lastPath;
      const currentPath = buffer.getPath();
      lastPath = currentPath;
      const renamed = currentPath !== oldPath;
      const affectsRepository =
        this.activeRepositoryContainsPath(currentPath) ||
        (renamed && this.activeRepositoryContainsPath(oldPath));
      if (!affectsRepository) return;
      const events = renamed
        ? [{ action: "renamed", path: currentPath, oldPath }]
        : [{ action: "modified", path: currentPath }];
      // The path logger expects a destination even when the file became untitled.
      if (currentPath) this.logger.showEvents(events);
      this.didChange(events);
    };

    return new CompositeDisposable(
      buffer.onDidSave(didChange),
      buffer.onDidReload(didChange),
      // The final editor can close while another consumer retains the buffer.
      // A repository teardown also disposes this lease, but is silent.
      new Disposable(didChange),
    );
  }
}
