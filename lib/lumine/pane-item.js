/** @babel */
import { CompositeDisposable } from "lumine";
import View, { h, mount, transaction } from "../etch/view.js";
import { URIPattern, nonURIMatch } from "./uri-pattern-core.js";
import RefHolder from "../models/ref-holder.js";

// Workspace hosts own identity; this registration owns their native views.
export default class PaneItem extends View {
  constructor(props, children) {
    super(props, children);
    this.uriPattern = this.createURIPattern(this.props.uriPattern);
    this.subscriptions = new CompositeDisposable();
    this.openItems = new Map();
    this.initialize();
  }
  render() {
    return h("span", { hidden: true });
  }
  didMount() {
    for (const item of this.props.workspace.getPaneItems()) this.adoptItem(item);
    this.subscriptions.add(
      this.props.workspace.onDidAddPaneItem(({ item }) => this.adoptItem(item)),
      this.props.workspace.onDidDestroyPaneItem(({ item }) => {
        const open = this.openItems.get(item);
        if (!open) return;
        this.openItems.delete(item);
        open.dispose();
      }),
      this.props.workspace.addOpener(this.opener, {
        canReusePendingItem: this.canReusePendingItem,
        reusePendingItem: this.reusePendingItem,
      }),
    );
  }
  didUpdate(previous) {
    if (previous.uriPattern !== this.props.uriPattern)
      this.uriPattern = this.createURIPattern(this.props.uriPattern);
    for (const open of this.openItems.values()) open.update(this.props.children);
  }
  createURIPattern(pattern) {
    return typeof pattern === "string" ? new URIPattern(pattern) : pattern;
  }
  createPaneItem(match, deserialized = {}) {
    if (typeof this.props.createPaneItem !== "function")
      throw new Error("PaneItem requires a createPaneItem factory.");
    const item = this.props.createPaneItem({
      uri: match.getURI(),
      params: match.getParams(),
      deserialized,
    });
    if (!item || typeof item.getHydrationState !== "function")
      throw new Error("PaneItem factory must return a PaneItemHost.");
    return item;
  }
  opener = (uri, options = {}) => {
    if (this.destroyed) return;
    const match = this.uriPattern.matches(uri);
    if (!match.ok()) return;
    const item = this.createPaneItem(match);
    this.adoptItem(item);
    const view = item.getHydratedView();
    if (view?.prepareToOpen) return this.prepareToOpen(item, view, options);
    return item;
  };
  async prepareToOpen(item, view, options) {
    // Let the workspace keep its current document and outline while the new
    // item prepares offscreen. A newer preview in the same pane wins.
    const pane = options.pane ?? this.props.workspace.getCenter().getActivePane();
    // Keep an explicitly backgrounded host available for copy or restoration
    // in an empty pane. Otherwise retain the current view until the handoff.
    if (!pane || (options.activateItem === false && !pane.getActiveItem())) return item;
    const preview = options.pending && options.activateItem !== false && !options.split;
    const cancel = () => item.destroy();
    const subscriptions = new CompositeDisposable(pane.onWillDestroy(cancel));
    if (preview) {
      this.previews ??= new WeakMap();
      this.previews.get(pane)?.destroy();
      this.previews.set(pane, item);
      subscriptions.add(pane.onDidChangeActiveItem(cancel));
    }
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (options.signal?.aborted) cancel();
      if (!item.isDestroyed()) await view.prepareToOpen();
      return item.isDestroyed() ? undefined : item;
    } catch (error) {
      item.destroy();
      throw error;
    } finally {
      if (preview && this.previews.get(pane) === item) this.previews.delete(pane);
      options.signal?.removeEventListener("abort", cancel);
      subscriptions.dispose();
    }
  }
  canReusePendingItem = (item, uri) => {
    const open = this.openItems.get(item);
    const match = this.uriPattern.matches(uri);
    const view = item.getHydratedView?.();
    return Boolean(
      !this.destroyed &&
      open &&
      !open.disposed &&
      !item.isDestroyed() &&
      match.ok() &&
      view &&
      this.props.canReusePendingItem?.(view, match.getParams()),
    );
  };
  reusePendingItem = async (item, uri, _options, { signal }) => {
    if (!this.canReusePendingItem(item, uri)) return false;
    const open = this.openItems.get(item);
    const match = this.uriPattern.matches(uri);
    const accepted = await this.props.reusePendingItem(item.getHydratedView(), match.getParams(), {
      signal,
    });
    if (accepted === false) return false;
    try {
      signal.throwIfAborted();
      if (this.destroyed || open.disposed || item.isDestroyed())
        throw new DOMException("Patch view was closed", "AbortError");
      transaction(() => {
        if (typeof accepted === "function") accepted();
        open.match = match;
        open.update(this.props.children);
        item.setURI(uri);
      });
      return true;
    } finally {
      accepted?.dispose?.();
    }
  };
  adoptItem(item) {
    if (
      this.destroyed ||
      typeof item?.getHydrationState !== "function" ||
      item.getHydrationState() !== "pending" ||
      this.openItems.has(item)
    )
      return;
    const match = item.getURI ? this.uriPattern.matches(item.getURI()) : nonURIMatch;
    if (!match.ok() || !item.getElement?.()) return;
    const open = new OpenItem(match, item, this.props.className);
    this.openItems.set(item, open);
    // A view can extend its own document without going through the opener.
    // Keep subsequent parent renders bound to the host's current identity.
    open.uriSubscription = item.onDidChangeURI?.(({ newURI }) => {
      if (open.match.getURI() === newURI) return;
      const next = this.uriPattern.matches(newURI);
      if (next.ok()) open.match = next;
    });
    open.destroySubscription = item.onDidDestroy(() => {
      this.openItems.delete(item);
      open.dispose();
    });
    item.setCopyFactory(({ uri, deserialized, signal }) => {
      signal?.throwIfAborted();
      if (this.destroyed || item.isDestroyed())
        throw new DOMException("Pane item provider was unloaded", "AbortError");
      const copy = this.createPaneItem(this.uriPattern.matches(uri), deserialized);
      this.adoptItem(copy);
      return copy;
    });
    open.update(this.props.children);
  }
  willDestroy() {
    this.subscriptions.dispose();
    for (const open of this.openItems.values()) open.dispose();
    this.openItems.clear();
  }
}

class OpenItem {
  constructor(match, paneItem, className) {
    this.match = match;
    this.paneItem = paneItem;
    this.domNode = paneItem.getElement();
    this.domNode.tabIndex = -1;
    if (className) this.domNode.classList.add(className);
    this.itemHolder = new RefHolder();
    this.disposed = false;
    this.onFocus = () => {
      if (this.disposed) return;
      if (
        this.lastFocus?.isConnected &&
        this.domNode.contains(this.lastFocus) &&
        !this.lastFocus.closest("[hidden]")
      )
        this.lastFocus.focus();
      else this.itemHolder.getOr(null)?.focus?.();
    };
    this.onFocusIn = (event) => {
      if (event.target !== this.domNode) this.lastFocus = event.target;
    };
    this.domNode.addEventListener("focus", this.onFocus);
    this.domNode.addEventListener("focusin", this.onFocusIn);
    this.hydrationSubscription = this.itemHolder.observe((view) => {
      if (this.disposed || paneItem.isDestroyed()) {
        view.destroy?.();
        return;
      }
      if (paneItem.hydrate(view) && this.domNode.ownerDocument.activeElement === this.domNode) {
        this.onFocus();
      }
    });
  }
  update(renderView) {
    if (this.disposed || this.paneItem.isDestroyed()) return;
    const node = renderView({
      paneItem: this.paneItem,
      itemHolder: this.itemHolder,
      deserialized: this.paneItem.getHydrationProps(),
      params: this.match.getParams(),
      uri: this.match.getURI(),
    });
    transaction(() => {
      if (this.view) this.view.update(node);
      else this.view = mount(node, this.domNode);
    });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.destroySubscription?.dispose();
    this.uriSubscription?.dispose();
    this.hydrationSubscription.dispose();
    this.domNode.removeEventListener("focus", this.onFocus);
    this.domNode.removeEventListener("focusin", this.onFocusIn);
    this.view?.destroy();
    this.itemHolder.setter(null);
    this.paneItem.setCopyFactory(null);
    this.paneItem.destroy();
  }
}
