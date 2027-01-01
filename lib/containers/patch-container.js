import { View, h, transaction } from "../etch/view.js";
import { CompositeDisposable, Emitter } from "lumine";

import { autobind, resolveQuery } from "../helpers.js";
import RefHolder from "../models/ref-holder.js";
import ObserveModel from "../views/observe-model.js";
import PatchView from "../views/patch-view.js";
import { patchKey, summarizeChanges } from "../models/patch-document.js";
import PatchCopySnapshot from "../models/patch-copy-snapshot.js";

const superseded = () => new DOMException("Git patch was superseded", "AbortError");

// All patch documents own their snapshots and reuse the same native buffer.
export default class PatchContainer extends View {
  constructor(props, children) {
    super(props, children);
    autobind(this, "fetchData", "prepareData", "renderWithData");
    this.emitter = new Emitter();
    this.sub = new CompositeDisposable();
    this.refObserveModel = new RefHolder();
    this.preparedSnapshots = new WeakMap();
    this.patchBuffer = null;
    this.lastMultiFilePatch = null;
    this.lastSource = null;
    this.ownedSnapshot = null;
    this.state = { renderStatusOverrides: {} };
    if (props.copySnapshot) {
      const accepted = props.copySnapshot.take();
      this.ownedSnapshot = accepted.snapshot;
      this.lastSource = accepted.snapshot.owner;
      this.patchBuffer = accepted.snapshot.patch.getPatchBuffer();
      this.initialData = this.lastData = accepted.data;
    }
    this.initialize();
  }

  getRenderStatusOverrides() {
    const overrides = { ...this.state.renderStatusOverrides };
    for (const file of this.lastMultiFilePatch?.getFilePatches() || []) {
      if (!file.isPresent()) continue;
      const status = file.getRenderStatus();
      if (status.isVisible() || status.isExpandable()) overrides[file.getKey()] = status;
    }
    return overrides;
  }

  async fetchData(repository, navigationDocument) {
    const document = navigationDocument || this.props.document;
    const builder = {};
    if (!navigationDocument) builder.renderStatusOverrides = this.getRenderStatusOverrides();
    if (this.props.largeDiffThreshold !== undefined)
      builder.largeDiffThreshold = this.props.largeDiffThreshold;

    const common = {
      commit: null,
      currentBranch: null,
      currentRemote: null,
      isCommitPushed: false,
      isPartiallyStaged: false,
      hasUndoHistory: false,
    };
    if (document.kind === "file") {
      return {
        ...common,
        ...(await resolveQuery({
          multiFilePatch: repository.getFilePatchForPath(document.relPath, {
            staged: document.stagingStatus === "staged",
            builder,
          }),
          isPartiallyStaged: repository.isPartiallyStaged(document.relPath),
          hasUndoHistory: repository.hasDiscardHistory(document.relPath),
        })),
      };
    }
    if (document.kind === "selection") {
      return {
        ...common,
        multiFilePatch: await repository.getSelectedChangesPatch(document.entries, { builder }),
      };
    }
    if (document.kind === "staged-all") {
      return {
        ...common,
        multiFilePatch: await repository.getStagedChangesPatch({ builder }),
      };
    }
    const data = await resolveQuery({
      commit: repository.getCommit(document.sha),
      currentBranch: repository.getCurrentBranch(),
      currentRemote: async (query) =>
        repository.getRemoteForBranch((await query.currentBranch).getName()),
      isCommitPushed: repository.isCommitPushed(document.sha),
    });
    return {
      ...common,
      ...data,
      multiFilePatch: data.commit.isPresent() ? data.commit.getMultiFileDiff() : null,
    };
  }

  cloneSnapshot(data) {
    const source = data.commit?.isPresent() ? data.commit : data.multiFilePatch;
    if (!source || source.isDisposed()) throw superseded();
    const forAdoption =
      this.patchBuffer &&
      source === data.multiFilePatch &&
      source.getPatchBuffer() !== this.patchBuffer;
    const owner = source.clone({ forAdoption: Boolean(forAdoption), forDisplay: true });
    try {
      const commit = data.commit?.isPresent() ? owner : null;
      const patch = commit ? commit.getMultiFileDiff() : owner;
      return { source, owner, commit, patch, transferred: false, disposed: false };
    } catch (error) {
      owner.dispose();
      throw error;
    }
  }

  prepareNavigationData(data) {
    const snapshot = this.cloneSnapshot(data);
    const preparedData = {
      ...data,
      commit: snapshot.commit,
      multiFilePatch: snapshot.patch,
    };
    this.preparedSnapshots.set(preparedData, snapshot);
    return {
      data: preparedData,
      dispose: () => {
        if (snapshot.transferred || snapshot.disposed) return;
        snapshot.disposed = true;
        this.preparedSnapshots.delete(preparedData);
        snapshot.owner.dispose();
      },
    };
  }

  replaceDocument(document, repository, prepared, { edit = false } = {}) {
    const snapshot = this.preparedSnapshots.get(prepared.data);
    if (
      this.destroyed ||
      !snapshot ||
      snapshot.disposed ||
      snapshot.transferred ||
      snapshot.source.isDisposed() ||
      snapshot.patch.isDisposed()
    )
      throw superseded();
    return transaction(() => {
      this.rememberPrevious();
      if (!edit || document.kind === "file") {
        this.state = { renderStatusOverrides: {} };
      } else if (this.props.document.kind !== "selection" && document.kind === "selection") {
        // Single-file and all-staged views key their fold state by path alone.
        const status = this.props.document.stagingStatus;
        const overrides = Object.entries(this.getRenderStatusOverrides());
        this.state = {
          renderStatusOverrides: Object.fromEntries(
            overrides.map(([path, value]) => [patchKey(path, status), value]),
          ),
        };
      }
      this.props = this.resolveProps({ ...this.props, document, repository });
      this.replacingDocument = !edit;
      try {
        // Bind the new repository with its accepted snapshot in one publication.
        this.refObserveModel.get().replaceModelData(prepared.data, repository);
        return this.invalidate();
      } finally {
        this.replacingDocument = false;
      }
    });
  }

  prepareData(data) {
    if (!data.multiFilePatch) return;
    const staged = this.preparedSnapshots.get(data);
    const source = data.commit?.isPresent() ? data.commit : data.multiFilePatch;
    if (!staged && source.isDisposed()) throw superseded();
    if (
      !staged &&
      this.ownedSnapshot &&
      (source === this.lastSource || source === this.ownedSnapshot.owner)
    ) {
      data.commit = this.ownedSnapshot.commit;
      data.multiFilePatch = this.ownedSnapshot.patch;
      this.lastData = data;
      return;
    }
    const snapshot = staged || this.cloneSnapshot(data);
    if (snapshot.disposed || snapshot.patch.isDisposed()) throw superseded();
    try {
      if (!this.replacingDocument) {
        const overrides = this.getRenderStatusOverrides();
        const expand = [],
          collapse = [];
        for (const file of snapshot.patch.getFilePatches()) {
          const desired = overrides[file.getKey()];
          if (!desired || !file.isPresent()) continue;
          if (desired.isVisible() && file.getRenderStatus().isExpandable()) expand.push(file);
          else if (!desired.isVisible() && file.getRenderStatus().isVisible()) collapse.push(file);
        }
        if (collapse.length) snapshot.patch.setFilesExpanded(collapse, false);
        if (expand.length) snapshot.patch.setFilesExpanded(expand, true);
      }
      this.adoptPatchBuffer(snapshot.patch);
    } catch (error) {
      snapshot.disposed = true;
      this.preparedSnapshots.delete(data);
      snapshot.owner.dispose();
      throw error;
    }
    const previous = this.ownedSnapshot;
    snapshot.transferred = true;
    this.preparedSnapshots.delete(data);
    this.ownedSnapshot = snapshot;
    this.lastSource = snapshot.source;
    data.commit = snapshot.commit;
    data.multiFilePatch = snapshot.patch;
    this.lastData = data;
    if (previous) queueMicrotask(() => previous.owner.dispose());
  }

  adoptPatchBuffer(multiFilePatch) {
    const nextBuffer = multiFilePatch.getPatchBuffer();
    if (this.patchBuffer === null) {
      this.patchBuffer = nextBuffer;
    } else if (nextBuffer !== this.patchBuffer) {
      const reset = Boolean(this.replacingDocument);
      const owner = this.ownedSnapshot;
      // Callbacks can dispose this container or accept a replacement
      // before this delivery returns. Retire only the older snapshot.
      const checkCurrent = () => {
        if (this.destroyed || this.ownedSnapshot !== owner) throw superseded();
      };
      this.emitter.emit("will-update-patch", { reset, nextPatch: multiFilePatch });
      checkCurrent();
      multiFilePatch.adoptBuffer(this.patchBuffer);
      checkCurrent();
      this.emitter.emit("did-update-patch", { multiFilePatch, reset });
      checkCurrent();
    }
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      h(
        ObserveModel,
        {
          ref: this.refObserveModel.setter,
          model: this.props.repository,
          fetchData: this.fetchData,
          onLoadError: this.onLoadError,
          prepareData: this.prepareData,
          synchronousUpdates: true,
          initialData: this.initialData,
        },
        this.renderWithData,
      ),
    );
  }

  onLoadError = (error) => {
    if (!this.destroyed) this.updateState({ loadError: error }, this.props.onLoadError);
  };

  renderWithData(data) {
    const patch = data?.multiFilePatch ?? null;
    if (patch !== this.lastMultiFilePatch) {
      this.sub.dispose();
      this.sub = new CompositeDisposable(
        ...(patch?.getFilePatches() || []).map((file) =>
          file.onDidChangeRenderStatus(() => {
            this.state.renderStatusOverrides[file.getKey()] = file.getRenderStatus();
          }),
        ),
      );
      this.lastMultiFilePatch = patch;
      this.summary =
        patch && summarizeChanges(patch.getFilePatches(), this.props.document.stagingStatus);
      this.props.onSummaryChanged?.(this.props.document, this.summary);
    }
    if (!patch && this.state.loadError)
      return h("div", { className: "text-error" }, this.state.loadError.message);
    if (this.props.repository.isLoading() || !data) return h("span", { hidden: true });
    if (!patch) {
      this.props.onLoadError?.();
      return h("div", { className: "text-error" }, "This diff is unavailable.");
    }
    const document = this.props.document;
    return h(PatchView, {
      ...this.props,
      ...data,
      document,
      summary: this.summary,
      relPath: document.relPath,
      stagingStatus: document.getStagingStatus(),
      readOnly: document.isReadOnly(),
      surfaceKind: document.kind === "staged-all" ? undefined : document.kind,
      title:
        document.kind === "selection"
          ? document.getTitle()
          : document.stagingStatus === "unstaged"
            ? "Unstaged Changes"
            : "Staged Changes",
      onWillUpdatePatch: this.onWillUpdatePatch,
      onDidUpdatePatch: this.onDidUpdatePatch,
    });
  }

  onWillUpdatePatch = (callback) => this.emitter.on("will-update-patch", callback);

  captureCopySnapshot() {
    return this.lastData && this.ownedSnapshot ? new PatchCopySnapshot(this.lastData) : null;
  }

  onDidUpdatePatch = (callback) =>
    this.emitter.on("did-update-patch", ({ multiFilePatch, reset }) =>
      reset ? callback(multiFilePatch, { reset }) : callback(multiFilePatch),
    );

  willDestroy() {
    this.sub.dispose();
    this.emitter.dispose();
    this.ownedSnapshot?.owner.dispose();
    this.ownedSnapshot = null;
  }
}
