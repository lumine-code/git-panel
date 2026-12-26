/** @babel */
import path from "path";
import { ListViewport } from "lumine";
import FilePatchListItemView from "./file-patch-list-item-view.js";
import MergeConflictListItemView from "./merge-conflict-list-item-view.js";
import { transaction } from "../etch/view.js";

// The selection model owns all files, including unmounted paths. Each list
// owns one scrollport and the view handles for its current window.
export default class StagingList {
  constructor({ owner, kind, items, selected }) {
    this.owner = owner;
    this.kind = kind;
    const port = (this.element = document.createElement("div"));
    port.className =
      "git-panel-StagingView-list git-panel-FilePatchListView git-panel-StagingView-" +
      (kind === "conflicts" ? "merge" : kind);
    this.viewport = new ListViewport(port, port, {
      estimate: kind === "conflicts" ? 48 : 26,
      key: (item) => item.filePath,
      mount: (item) => this.mount(item),
    });
    this.navigation = lumine.scrollbars.createPageScroller(port, {
      wheel: true,
      onScroll: this.viewport.refresh,
    });
    owner.lists.set(kind, this);
    owner.listRefs.get(kind).setter(port);
    this.update({ items, selected });
  }

  update({ items, selected }) {
    const previous = this.selected;
    this.selected = selected;
    if (items === this.viewport.items) {
      // File rows keep stable handlers. Conflict rows also depend on
      // resolution progress, which can change independently of Git status.
      for (const [index, entry] of this.viewport.mounted) {
        const item = items[index];
        if (this.kind === "conflicts" || previous.has(item) !== selected.has(item))
          entry.rebind(item);
      }
    } else {
      this.navigation.interrupt();
      this.viewport.setItems(items);
    }
  }

  propsFor(item) {
    const { owner, kind } = this;
    const shared = {
      registerItemElement: owner.registerItemElement,
      selected: this.selected.has(item),
      ...owner.getItemHandlers(item, kind !== "conflicts"),
    };
    if (kind !== "conflicts") return { ...shared, filePatch: item };
    const { resolutionProgress, workingDirectoryPath } = owner.props;
    return {
      ...shared,
      mergeConflict: item,
      resolutionStatus: resolutionProgress.getStatus(
        path.join(workingDirectoryPath, item.filePath),
      ),
    };
  }

  mount(item) {
    const Component = this.kind === "conflicts" ? MergeConflictListItemView : FilePatchListItemView;
    let props = this.propsFor(item);
    const view = new Component(props);
    props.ref(view);
    return {
      element: view.element,
      rebind: (next) => {
        const replacement = this.propsFor(next);
        if (props.ref !== replacement.ref) {
          props.ref(null);
          replacement.ref(view);
        }
        props = replacement;
        transaction(() => view.update(props));
      },
      destroy: () => {
        props.ref(null);
        this.owner.itemsByElement.delete(view.element);
        view.destroy();
      },
    };
  }

  reveal(item) {
    this.navigation.interrupt();
    this.viewport.reveal(this.viewport.indexOf(item));
  }

  destroy() {
    this.navigation.dispose();
    this.viewport.dispose();
    this.owner.lists.delete(this.kind);
    this.owner.listRefs.get(this.kind).setter(null);
    this.element.remove();
  }
}
