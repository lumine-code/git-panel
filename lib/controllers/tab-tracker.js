module.exports = class TabTracker {
  constructor(name, { getWorkspace, uri, createItem }) {
    this.toggle = this.toggle.bind(this);
    this.toggleFocus = this.toggleFocus.bind(this);
    this.ensureVisible = this.ensureVisible.bind(this);
    this.name = name;

    this.getWorkspace = getWorkspace;
    this.uri = uri;
    this.createItem = createItem;
  }

  toggle() {
    const item = this.ensureCorrectLocation();
    return item ? this.getWorkspace().toggleDockItem(item) : this.reveal(item);
  }

  toggleFocus() {
    const existing = this.getItem();
    if (this.hasFocus(existing)) {
      this.getWorkspace().getCenter().getActivePane().activate();
      return;
    }
    const item = this.reveal(this.ensureCorrectLocation(existing), { focus: true });
    if (item && this.hasFocus(item)) this.focus(item);
  }

  ensureVisible() {
    const item = this.ensureCorrectLocation();
    if (this.isVisible(item)) return false;
    return Boolean(this.reveal(item));
  }

  ensureRendered({ signal } = {}) {
    return this.getWorkspace()
      .open(this.uri, {
        searchAllPanes: true,
        activateItem: false,
        activatePane: false,
        signal,
      })
      .then((item) => {
        this.ensureCorrectLocation(item);
        return item;
      });
  }

  reveal(existing, options) {
    const workspace = this.getWorkspace();
    if (existing) return workspace.showDockItem(existing, options);

    const item = this.createItem();
    try {
      return workspace.showDockItem(item, options);
    } finally {
      if (!workspace.paneForItem(item)) item.destroy();
    }
  }

  ensureCorrectLocation(item = this.getItem()) {
    const workspace = this.getWorkspace();
    const pane = item ? workspace.paneForItem(item) : null;
    const allowedLocations = item?.getAllowedLocations?.();
    const currentLocation = pane?.getContainer?.().getLocation?.();
    if (!pane || !Array.isArray(allowedLocations) || allowedLocations.includes(currentLocation)) {
      return item;
    }

    const desiredLocation = item.getDefaultLocation?.();
    const container = workspace
      .getPaneContainers?.()
      ?.find((candidate) => candidate.getLocation?.() === desiredLocation);
    const destination = container?.getActivePane?.();
    if (destination && destination !== pane) {
      pane.moveItemToPane(item, destination);
    }
    return item;
  }

  focus(item) {
    const component = item.getHydratedView?.();
    if (component?.restoreFocus) {
      return component.restoreFocus();
    }

    // A cold command can reveal the host before its view is constructed. Focusing
    // the host element is safe and prevents the first dispatch from throwing;
    // PaneItem attaches the real component on the next render.
    item.getElement?.()?.focus?.();
  }

  getItem() {
    return this.getWorkspace().getPaneItemForURI(this.uri) ?? null;
  }

  getComponent() {
    return this.getItem()?.getHydratedView?.() ?? null;
  }

  isRendered() {
    return Boolean(this.getItem());
  }

  isVisible(item = this.getItem()) {
    if (!item) return false;
    const workspace = this.getWorkspace();
    if (workspace.paneForItem(item)?.getActiveItem() !== item) return false;
    const container = workspace.paneContainerForItem(item);
    return container === workspace.getCenter() || Boolean(container?.isVisible());
  }

  hasFocus(item = this.getItem()) {
    const root = item?.getElement?.();
    return root && root.contains(root.ownerDocument.activeElement);
  }
};
