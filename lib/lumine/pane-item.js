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
    const { workspace } = this.props;
    // Mounting one restored host can add or remove a second tab. Listen
    // first and let openItems deduplicate overlapping deliveries.
    this.subscriptions.add(
      workspace.onDidDestroyPaneItem(({ item }) => {
        const open = this.openItems.get(item);
        if (!open) return;
        this.openItems.delete(item);
        open.dispose();
      }),
    );
    this.subscriptions.add(workspace.onDidAddPaneItem(({ item }) => this.adoptItem(item, true)));
    for (const item of workspace.getPaneItems()) {
      this.adoptItem(item, true);
      if (this.destroyed) return;
    }
    const opener = workspace.addOpener(this.opener, {
      canReusePendingItem: this.canReusePendingItem,
      reusePendingItem: this.reusePendingItem,
    });
    if (this.destroyed) opener.dispose();
    else this.subscriptions.add(opener);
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
  opener = (uri) => {
    if (this.destroyed) return;
    const match = this.uriPattern.matches(uri);
    if (!match.ok()) return;
    const item = this.createPaneItem(match);
    this.adoptItem(item);
    return item;
  };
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
      // A hidden preview cannot show progress. Let the workspace present a new host.
      this.props.workspace.paneForItem(item)?.getActiveItem() === item &&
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
      showLoading: open.showLoading,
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
  adoptItem(item, fromWorkspace = false) {
    if (
      this.destroyed ||
      typeof item?.getHydrationState !== "function" ||
      item.getHydrationState() !== "pending" ||
      this.openItems.has(item) ||
      (fromWorkspace && !this.props.workspace.paneForItem(item))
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
      if (this.disposed || this.loadingRequest) return;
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
  showLoading = () => {
    // Keep one indicator across replacements so a newer target inherits the delay.
    if (!this.progress) {
      this.progress = this.domNode.ownerDocument.createElement("span");
      this.progress.className = "dock-refresh-progress";
      this.progress.setAttribute("aria-hidden", "true");
      this.domNode.append(this.progress);
    }
    const alreadyBusy = Boolean(this.loadingRequest);
    const request = (this.loadingRequest = {});
    if (!alreadyBusy) {
      this.domNode.setAttribute("aria-busy", "true");
      if (this.domNode.contains(this.domNode.ownerDocument.activeElement)) this.domNode.focus();
      this.view.element.inert = true;
    }
    return () =>
      queueMicrotask(() => {
        if (this.disposed || this.loadingRequest !== request) return;
        this.loadingRequest = null;
        this.domNode.setAttribute("aria-busy", "false");
        this.view.element.inert = false;
        if (this.domNode.ownerDocument.activeElement === this.domNode) this.onFocus();
      });
  };
  update(renderView) {
    if (this.disposed || this.paneItem.isDestroyed()) return;
    const node = renderView({
      paneItem: this.paneItem,
      itemHolder: this.itemHolder,
      deserialized: this.paneItem.getHydrationProps(),
      params: this.match.getParams(),
      uri: this.match.getURI(),
    });
    if (this.disposed || this.paneItem.isDestroyed()) return;
    transaction(() => {
      if (this.view) return this.view.update(node);
      const view = mount(node, this.domNode);
      if (this.disposed || this.paneItem.isDestroyed()) view.destroy();
      else this.view = view;
    });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.progress?.remove();
    this.loadingRequest = null;
    this.domNode.removeAttribute("aria-busy");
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
