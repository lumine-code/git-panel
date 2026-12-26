/** @babel */
/** @jsx h */
import { View, h, transaction } from "../etch/view.js";
import { CompositeDisposable, Disposable, Emitter } from "lumine";
import PatchContainer from "../containers/patch-container.js";
import PatchDocument from "../models/patch-document.js";
import RefHolder from "../models/ref-holder.js";
import WorkdirObservation from "../models/workdir-observation.js";

// A pane owns one patch surface. Its document determines data and actions,
// while pending navigation keeps the native renderer and layout alive.
export default class PatchItem extends View {
  constructor(props, children) {
    super(props, children);
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.hasTerminatedPendingState = false;
    this.refEditor = new RefHolder();
    this.refPatchController = new RefHolder();
    this.refContainer = new RefHolder();
    this.patchLoadedPromise = new Promise((resolve) => {
      this.resolvePatchLoaded = resolve;
    });
    this.subscriptions.add(
      this.refPatchController.observe((controller) => this.resolvePatchLoaded(controller)),
      this.refEditor.observe((editor) => {
        if (!editor.isAlive()) return;
        this.emitter.emit("did-change-embedded-text-editor", editor);
        const registration = lumine.textEditors.add(editor, { role: "viewer" });
        editor.onDidDestroy(() => registration.dispose());
      }),
    );
    this.observation = this.createObservation();
    this.initialize();
  }

  createObservation() {
    const observation = new WorkdirObservation(() => {
      if (this.observation === observation) this.invalidate();
    });
    return observation;
  }

  getDocument() {
    return this.props.document;
  }

  getTitle() {
    const document = this.pendingNavigation?.preview ?? this.getDocument();
    if (document.kind === "selection" && this.summaryURI === document.getURI())
      return this.summaryTitle;
    return document.getTitle();
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  onSummaryChanged = (document, summary) => {
    if (!summary || document.kind !== "selection") return;
    const uri = document.getURI();
    const title = "Selected Changes (" + summary.files + ")";
    const changed = this.summaryTitle !== title;
    this.summaryURI = uri;
    this.summaryTitle = title;
    if (changed && this.getDocument().getURI() === uri) this.emitter.emit("did-change-title");
  };

  getIconName() {
    return this.getDocument().getIconName();
  }

  getAllowedLocations() {
    return ["center"];
  }

  terminatePendingState() {
    if (this.hasTerminatedPendingState) return;
    this.hasTerminatedPendingState = true;
    this.pendingNavigation?.controller.abort();
    this.emitter.emit("did-terminate-pending-state");
  }

  onDidTerminatePendingState(callback) {
    return this.emitter.on("did-terminate-pending-state", callback);
  }

  canReusePendingItem(document) {
    return !this.hasTerminatedPendingState && this.canNavigate(document);
  }

  canNavigate(document) {
    return Boolean(
      document instanceof PatchDocument &&
      !this.destroyed &&
      !this.refContainer.isEmpty() &&
      !this.refPatchController.isEmpty(),
    );
  }

  reusePendingItem(document, { signal, showLoading }) {
    this.editQueue = null;
    return this.prepareNavigation(document, { signal, showLoading });
  }

  async prepareNavigation(document, { signal, showLoading, edit = false }) {
    const canNavigate = () =>
      edit ? this.canNavigate(document) : this.canReusePendingItem(document);
    if (!canNavigate()) return false;
    signal?.throwIfAborted();
    this.pendingNavigation?.controller.abort();
    const controller = new AbortController();
    const request = { controller, preview: edit ? null : document };
    this.pendingNavigation = request;
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const container = this.refContainer.get();
    const pool = this.props.workdirContextPool;
    const previousObservation = this.observation;
    const replaceObservation =
      previousObservation.pool !== pool ||
      previousObservation.directory !== document.workingDirectory;
    const observation = replaceObservation ? this.createObservation() : previousObservation;
    let prepared;
    let repositorySubscription;
    let repositoryRevision = 0;
    let preparedRevision;
    let committed = false;
    let hideLoading;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      repositorySubscription?.dispose();
      if (replaceObservation && !committed) observation.dispose();
      prepared?.dispose();
      if (this.pendingNavigation !== request) return;
      this.pendingNavigation = null;
      hideLoading?.();
      if (request.preview && !this.destroyed) {
        if (!committed) this.emitter.emit("did-change-title");
        this.emitter.emit("did-change-preview");
      }
    };
    controller.signal.addEventListener("abort", cleanup, { once: true });
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      if (
        this.pendingNavigation !== request ||
        !canNavigate() ||
        this.refContainer.getOr(null) !== container ||
        this.props.workdirContextPool !== pool ||
        this.observation !== previousObservation
      )
        throw new DOMException("Patch navigation was superseded", "AbortError");
    };
    try {
      hideLoading = showLoading?.(
        document.relPath ? `Loading diff for ${document.relPath}…` : "Loading diff…",
      );
      if (request.preview) {
        this.emitter.emit("did-change-title");
        this.emitter.emit("did-change-preview");
      }
      const repository = await withAbort(
        observation.getReadyRepository(pool, document.workingDirectory),
        controller.signal,
      );
      assertCurrent();
      repositorySubscription = repository.onDidUpdate(() => repositoryRevision++);
      while (!prepared) {
        const revision = repositoryRevision;
        let data;
        try {
          data = await withAbort(container.fetchData(repository, document), controller.signal);
        } catch (error) {
          // A cache eviction can reject the read before it returns a stale
          // snapshot. Retry only after an update to this same repository.
          if (error?.code !== "ABORT_ERR" || revision === repositoryRevision) throw error;
        }
        assertCurrent();
        if (
          repository.isDestroyed?.() ||
          observation.getRepository(pool, document.workingDirectory) !== repository
        )
          throw new DOMException("Git repository was replaced", "AbortError");
        if (revision !== repositoryRevision) continue;
        prepared = container.prepareNavigationData(data);
        preparedRevision = revision;
      }
      const commit = () => {
        assertCurrent();
        if (
          observation.getRepository(pool, document.workingDirectory) !== repository ||
          repository.isDestroyed?.() ||
          repositoryRevision !== preparedRevision
        )
          throw new DOMException("Git repository was replaced", "AbortError");
        this.observation = observation;
        try {
          container.replaceDocument(document, repository, prepared, { edit });
          this.update({ ...this.props, document });
          committed = true;
          if (replaceObservation) previousObservation.dispose();
        } catch (error) {
          this.observation = previousObservation;
          throw error;
        }
      };
      commit.dispose = cleanup;
      return commit;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  appendPatches = (incoming, pane) =>
    this.editDocument(pane, (current, files) => current.append(incoming, files));

  removePatch = (key) => {
    const pane = this.props.workspace
      .getPanes()
      .find((candidate) => candidate.getActiveItem()?.getHydratedView?.() === this);
    if (!pane) return;
    return this.editDocument(pane, (current, files) => current.without(key, files));
  };

  editDocument(pane, transform) {
    // Consecutive drops build on the preceding addition, but must never
    // follow a preview that navigated to a different document meanwhile.
    const queue = (this.editQueue ??= { pending: Promise.resolve() });
    const work = queue.pending
      .then(() => {
        if (this.editQueue === queue && !this.destroyed) return this.applyEdit(pane, transform);
      })
      .catch((error) => {
        if (error.name !== "AbortError" && !this.destroyed)
          lumine.notifications.addError("Unable to update Git diff", {
            detail: error.message,
            dismissable: true,
          });
      });
    queue.pending = work;
    return work.finally(() => {
      if (this.editQueue === queue && queue.pending === work) this.editQueue = null;
    });
  }

  async applyEdit(pane, transform) {
    if (pane.isDestroyed()) return;
    const item = pane.getActiveItem();
    const current = this.getDocument();
    if (!this.canNavigate(current) || item?.getHydratedView?.() !== this) return;
    const next = transform(
      current,
      this.refPatchController.get().props.multiFilePatch.getFilePatches(),
    );
    if (next === current) return;
    const uri = next.getURI();
    const existing = pane.itemForURI(uri);
    if (existing) {
      pane.activateItem(existing);
      // Removing an entry may leave a file that's already open in this pane.
      // Reuse it and retire only the superseded selection.
      if (current.kind === "selection" && (next.entries?.length ?? 1) < current.entries.length) {
        if (pane.getPendingItem() === existing) pane.clearPendingItem();
        await pane.destroyItem(item);
      }
      return;
    }
    const commit = await this.prepareNavigation(next, { edit: true });
    if (!commit) return;
    try {
      if (pane.isDestroyed() || pane.getActiveItem() !== item || item.getURI() !== current.getURI())
        return;
      transaction(() => {
        commit();
        item.setURI(uri);
        if (pane.getPendingItem() === item) pane.clearPendingItem();
      });
    } finally {
      commit.dispose();
    }
  }

  render() {
    const document = this.getDocument();
    const repository = this.observation.getRepository(
      this.props.workdirContextPool,
      document.workingDirectory,
    );
    if (this.observation.error) {
      this.onLoadError();
      return <div>{this.observation.error.message}</div>;
    }
    if (!repository) return <span hidden={true} />;
    return (
      <PatchContainer
        {...this.props}
        ref={this.refContainer.setter}
        repository={repository}
        onLoadError={this.onLoadError}
        destroy={this.destroy}
        refEditor={this.refEditor}
        refPatchController={this.refPatchController}
        surface={this.surface}
        appendPatches={this.appendPatches}
        removePatch={this.removePatch}
        onSummaryChanged={this.onSummaryChanged}
        openMirrorPatch={this.openMirrorPatch}
      />
    );
  }

  surface = () => this.props.surfaceDocument?.(this.getDocument());

  openMirrorPatch = (relPath, stagingStatus) => {
    const document = PatchDocument.file(this.getWorkingDirectory(), relPath, stagingStatus);
    return this.props.workspace.open(document.getURI(), { pending: true });
  };

  destroy = () => super.destroy();

  willDestroy() {
    this.editQueue = null;
    this.pendingNavigation?.controller.abort();
    this.observation.dispose();
    this.resolvePatchLoaded(null);
    this.subscriptions.dispose();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  observeEmbeddedTextEditor(callback) {
    this.refEditor.map((editor) => editor.isAlive() && callback(editor));
    return this.emitter.on("did-change-embedded-text-editor", callback);
  }

  getPatchLoadedPromise() {
    if (!this.refPatchController.isEmpty()) return Promise.resolve(this.refPatchController.get());
    return this.patchLoadedPromise;
  }

  onLoadError = () => {
    if (this.initialLoadFailed || !this.refPatchController.isEmpty()) return;
    this.initialLoadFailed = true;
    this.resolvePatchLoaded(null);
    this.emitter.emit("did-fail-initial-load");
  };

  observeNavigationHeaders(callback) {
    let observation;
    const observe = () => {
      observation?.dispose();
      const controller = this.refPatchController.getOr(null);
      if (this.pendingNavigation?.preview || !controller) {
        observation = null;
        callback([], { loading: !this.initialLoadFailed, synchronous: true });
        return;
      }
      let initial = true;
      observation = controller.observeNavigationHeaders((headers, options) => {
        callback(headers, initial ? { loading: false, synchronous: true } : options);
        initial = false;
      });
    };
    if (this.refPatchController.isEmpty()) observe();
    return new CompositeDisposable(
      this.refPatchController.observe(observe),
      this.emitter.on("did-change-preview", observe),
      this.emitter.on("did-fail-initial-load", observe),
      new Disposable(() => observation?.dispose()),
    );
  }

  navigateToNavigationHeader(header, options) {
    if (this.pendingNavigation?.preview) return;
    return this.refPatchController.getOr(null)?.navigateToNavigationHeader(header, options);
  }

  goToDiffLine(lineNumber) {
    if (!this.destroyed && !this.pendingNavigation?.preview)
      this.refPatchController.map((controller) => controller.goToSourceLine(lineNumber));
  }

  focus() {
    if (!this.destroyed) this.refPatchController.getOr(null)?.focus();
  }

  captureCopyState() {
    const controller = this.refPatchController.getOr(null);
    return {
      presentationState: controller?.capturePresentationState() ?? this.props.presentationState,
      copySnapshot:
        this.refContainer.getOr(null)?.captureCopySnapshot() ??
        (!this.props.copySnapshot?.transferred ? this.props.copySnapshot?.clone() : null) ??
        null,
    };
  }

  serialize() {
    return { deserializer: "PatchPaneItem", uri: this.getDocument().getURI() };
  }

  getWorkingDirectory() {
    return this.getDocument().workingDirectory;
  }

  getStagingStatus() {
    return this.getDocument().getStagingStatus();
  }

  getFilePath() {
    return this.getDocument().relPath;
  }

  getSha() {
    return this.getDocument().sha;
  }

  isPatchItem() {
    return true;
  }

  isFilePatchItem() {
    return this.getDocument().kind === "file";
  }

  isEmpty() {
    const patch = this.refPatchController.getOr(null)?.props.multiFilePatch;
    return Boolean(patch && !patch.anyPresent());
  }
}

function withAbort(value, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(value)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}
