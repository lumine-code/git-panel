const { CompositeDisposable, Disposable, Emitter } = require("lumine");

let nextKey = 0;

/**
 * Stable pane-item model used while its native view is being constructed.
 *
 * The workspace owns this object for its whole lifetime. The renderer supplies
 * the view that is delegated to after the pane item has been rendered.
 */
module.exports = class PaneItemHost {
  static create(kind, options = {}) {
    const host = new PaneItemHost(kind, options);
    const boundMethods = new Map();
    const bindMethod = (property, value, owner) => {
      if (typeof value !== "function") return value;
      const cached = boundMethods.get(property);
      if (cached?.value === value && cached.owner === owner) return cached.bound;
      const bound = value.bind(owner);
      boundMethods.set(property, { value, owner, bound });
      return bound;
    };
    host.onDidDestroy(() => boundMethods.clear());

    return new Proxy(host, {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) {
          const value = Reflect.get(target, property, receiver);
          return bindMethod(property, value, target);
        }

        const view = target.getHydratedView();
        if (!view || !Reflect.has(view, property)) return undefined;

        const value = view[property];
        return bindMethod(property, value, view);
      },

      set(target, property, value, receiver) {
        if (Reflect.has(target, property)) {
          return Reflect.set(target, property, value, receiver);
        }

        const view = target.getHydratedView();
        if (view && Reflect.has(view, property)) {
          view[property] = value;
          return true;
        }

        return Reflect.set(target, property, value, receiver);
      },

      has(target, property) {
        const view = target.getHydratedView();
        return Reflect.has(target, property) || (view != null && Reflect.has(view, property));
      },
    });
  }

  constructor(kind, options = {}) {
    this.kind = kind;
    this.key = ++nextKey;
    this.uri = options.uri || "";
    this.fallbackTitle = options.title || null;
    this.fallbackIconName = options.iconName || null;
    this.defaultLocation = options.defaultLocation || "center";
    this.allowedLocations = Object.freeze(
      Array.from(options.allowedLocations || [this.defaultLocation]),
    );
    this.hydrationProps = options.hydrationProps || {};
    this.serializeFallback = options.serializeFallback;
    this.copyFactory = options.copyFactory || null;
    this.copyable = options.copyable !== false;
    this.singletonKey = options.singletonKey ?? null;
    this.revision = 0;

    this.element = document.createElement("div");
    const classPrefix = options.classPrefix || "git-panel";
    this.element.classList.add(`${classPrefix}-PaneItemHost-${kind}`);
    if (options.loadingMessage) {
      this.element.tabIndex = -1;
      this.loadingIcon = options.loadingIcon ?? this.fallbackIconName;
      this.loadingView = this.createLoadingView(options.loadingMessage);
      this.element.append(this.loadingView);
    }

    this.emitter = new Emitter();
    this.viewSubscriptions = new CompositeDisposable();
    this.embeddedObservers = new Set();
    this.pendingStateTerminated = false;
    this.state = "pending";
    this.view = null;
    this.hydrationPromise = new Promise((resolve) => {
      this.resolveHydration = resolve;
    });
  }

  getHydrationState() {
    return this.state;
  }

  isHydrated() {
    return this.state === "hydrated";
  }

  isDestroyed() {
    return this.state === "destroyed";
  }

  createLoadingView(message) {
    return lumine.views.createDockLoadingView({ icon: this.loadingIcon, message });
  }

  showLoadingError(message) {
    if (this.state !== "pending" || !this.loadingView) return;
    const status = this.element.ownerDocument.createElement("p");
    status.className = "text-error";
    status.setAttribute("role", "status");
    status.textContent = message;
    this.loadingView.replaceWith(status);
    this.loadingView = null;
    this.state = "failed";
    this.resolveHydration(null);
  }

  hydrate(view) {
    if (!view) throw new TypeError("PaneItemHost.hydrate requires a native view");

    if (this.state === "destroyed" || this.state === "failed") {
      view.destroy?.();
      return false;
    }

    if (this.state === "hydrated") {
      if (view === this.view) return false;
      throw new Error(`Pane item '${this.kind}' was hydrated more than once`);
    }

    this.view = view;
    if (this.loadingView) {
      const loading = this.loadingView;
      this.loadingView = null;
      const ready = view.getPatchLoadedPromise?.();
      if (ready) {
        ready.then(() => {
          loading.remove();
          if (!this.isDestroyed() && this.element.ownerDocument.activeElement === this.element)
            view.focus();
        });
      } else {
        loading.remove();
      }
    }
    this.state = "hydrated";
    this.resolveHydration(view);
    this.subscribeToView(view);
    // The mounted view may already have resolved a different URI from the
    // serialized host. Publish that handoff before exposing the ready view.
    this.setURI(view.getURI?.() ?? this.uri, { notifyMetadata: false });
    if (this.isDestroyed()) return false;
    this.emitter.emit("did-hydrate", view);
    this.emitter.emit("did-change-title");
    this.emitter.emit("did-change-icon");
    return true;
  }

  subscribeToView(view) {
    if (typeof view.onDidChangeURI === "function") {
      this.addViewSubscription(view.onDidChangeURI(() => this.setURI(view.getURI())));
    }
    if (typeof view.onDidChangeTitle === "function") {
      this.addViewSubscription(
        view.onDidChangeTitle((...args) => this.emitter.emit("did-change-title", ...args)),
      );
    }

    if (typeof view.onDidChangeIcon === "function") {
      this.addViewSubscription(
        view.onDidChangeIcon((...args) => this.emitter.emit("did-change-icon", ...args)),
      );
    }

    if (typeof view.onDidDestroy === "function") {
      this.addViewSubscription(view.onDidDestroy(() => this.destroyFromView()));
    }

    if (typeof view.onDidTerminatePendingState === "function") {
      this.addViewSubscription(
        view.onDidTerminatePendingState(() => this.didTerminatePendingState()),
      );
    }

    for (const observer of this.embeddedObservers) {
      observer.subscription = this.observeViewEmbeddedTextEditor(view, observer.callback);
    }
  }

  addViewSubscription(subscription) {
    if (subscription && typeof subscription.dispose === "function") {
      this.viewSubscriptions.add(subscription);
    }
  }

  observeViewEmbeddedTextEditor(view, callback) {
    if (typeof view.observeEmbeddedTextEditor !== "function") return null;
    const subscription = view.observeEmbeddedTextEditor(callback);
    return subscription && typeof subscription.dispose === "function" ? subscription : null;
  }

  getHydratedView() {
    return this.state === "hydrated" ? this.view : null;
  }

  whenHydrated() {
    return this.hydrationPromise;
  }

  // Compatibility aliases for package integrations that still use the old
  // terminology while they migrate to getHydratedView()/whenHydrated().
  getRealItem() {
    return this.getHydratedView();
  }

  getRealItemPromise() {
    return this.whenHydrated();
  }

  getHydrationProps() {
    return this.hydrationProps;
  }

  setCopyFactory(copyFactory) {
    this.copyFactory = copyFactory;
  }

  canCopy() {
    return this.copyable;
  }

  getSingletonKey() {
    return this.singletonKey;
  }

  getPaneItemRevision() {
    return this.revision + (this.view?.getPaneItemRevision?.() || 0);
  }

  captureCopyState() {
    return (
      this.view?.captureCopyState?.() ?? {
        ...this.hydrationProps,
        copySnapshot: this.hydrationProps.copySnapshot?.clone(),
      }
    );
  }

  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.isDestroyed()) throw new DOMException("Pane item was closed", "AbortError");
    if (!this.copyable) return null;
    if (!this.copyFactory) throw new Error("This pane item has no copy factory");
    const deserialized = this.captureCopyState();
    try {
      return this.copyFactory({ uri: this.getURI(), deserialized, signal });
    } catch (error) {
      deserialized.copySnapshot?.dispose();
      throw error;
    }
  }

  getElement() {
    return this.element;
  }

  getURI() {
    return this.uri;
  }

  setURI(uri, { notifyMetadata = true } = {}) {
    if (this.isDestroyed() || uri === this.uri) return;
    const oldURI = this.uri;
    this.uri = uri;
    this.revision++;
    this.emitter.emit("did-change-uri", { oldURI, newURI: uri });
    if (!notifyMetadata || this.isDestroyed()) return;
    this.emitter.emit("did-change-title");
    this.emitter.emit("did-change-icon");
  }

  onDidChangeURI(callback) {
    return this.emitter.on("did-change-uri", callback);
  }

  getTitle() {
    return this.view?.getTitle?.() ?? this.fallbackTitle;
  }

  getIconName() {
    return typeof this.view?.getIconName === "function"
      ? this.view.getIconName()
      : this.fallbackIconName;
  }

  getDefaultLocation() {
    return this.defaultLocation;
  }

  getAllowedLocations() {
    return this.allowedLocations;
  }

  getPreferredWidth() {
    return this.view?.getPreferredWidth?.();
  }

  getPreferredHeight() {
    return this.view?.getPreferredHeight?.();
  }

  serialize() {
    if (this.view && typeof this.view.serialize === "function") {
      return this.view.serialize();
    }

    if (typeof this.serializeFallback === "function") {
      return this.serializeFallback();
    }

    return this.serializeFallback ?? null;
  }

  observeEmbeddedTextEditor(callback) {
    if (this.isDestroyed()) return new Disposable();

    const observer = { callback, subscription: null };
    this.embeddedObservers.add(observer);
    if (this.view) {
      observer.subscription = this.observeViewEmbeddedTextEditor(this.view, callback);
    }

    return new Disposable(() => {
      this.embeddedObservers.delete(observer);
      observer.subscription?.dispose();
    });
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  onDidChangeIcon(callback) {
    return this.emitter.on("did-change-icon", callback);
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidTerminatePendingState(callback) {
    return this.emitter.on("did-terminate-pending-state", callback);
  }

  terminatePendingState() {
    if (this.pendingStateTerminated) return;
    this.didTerminatePendingState();
    this.view?.terminatePendingState?.();
  }

  didTerminatePendingState() {
    if (this.pendingStateTerminated) return;
    this.pendingStateTerminated = true;
    this.emitter.emit("did-terminate-pending-state");
  }

  destroyFromView() {
    if (this.state === "destroyed") return;

    this.state = "destroyed";
    this.hydrationProps.copySnapshot?.dispose();
    this.viewSubscriptions.dispose();
    for (const observer of this.embeddedObservers) observer.subscription?.dispose();
    this.embeddedObservers.clear();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    this.view = null;
  }

  destroy() {
    if (this.state === "destroyed") return;

    const view = this.view;
    this.state = "destroyed";
    this.hydrationProps.copySnapshot?.dispose();
    this.viewSubscriptions.dispose();
    for (const observer of this.embeddedObservers) observer.subscription?.dispose();
    this.embeddedObservers.clear();
    if (!view) this.resolveHydration(null);
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
    this.view = null;
    view?.destroy?.();
  }
};
