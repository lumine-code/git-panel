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
    this.directory = owner.props.workingDirectoryPath;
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
    const directory = this.owner.props.workingDirectoryPath;
    const changedDirectory = this.directory !== directory;
    this.directory = directory;
    if (!changedDirectory && items === this.viewport.items) {
      // File rows keep stable handlers. Conflict rows also depend on
      // resolution progress, which can change independently of Git status.
      for (const [index, entry] of this.viewport.mounted) {
        const item = items[index];
        if (this.kind === "conflicts" || previous.has(item) !== selected.has(item))
          entry.rebind(item);
      }
    } else {
      this.navigation.interrupt();
      // ListViewport anchors a surviving first visible row. A reordered
      // selection should follow only if the user was still looking at it.
      const cursor = this.owner.state.selection.cursors[this.kind];
      const follow =
        !changedDirectory && selected.has(cursor) && this.movedVisibleCursor(cursor, items);
      this.viewport.setItems(items, { preserve: !changedDirectory });
      if (follow) this.viewport.reveal(this.viewport.indexOf(cursor));
    }
  }

  movedVisibleCursor(cursor, items) {
    const index = this.viewport.indexOf(cursor);
    if (index < 0 || items[index]?.filePath === cursor.filePath) return false;
    const row = this.viewport.elementAt(index);
    if (!row?.classList.contains("is-selected")) return false;
    const rect = row.getBoundingClientRect();
    const port = this.element.getBoundingClientRect();
    return rect.height > 0 && rect.top >= port.top - 1 && rect.bottom <= port.bottom + 1;
  }

  propsFor(item) {
    const { owner, kind } = this;
    const shared = {
      registerItemElement: owner.registerItemElement,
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
    const syncSelection = (row) =>
      view.element.classList.toggle("is-selected", this.selected.has(row));
    syncSelection(item);
    return {
      element: view.element,
      rebind: (next) => {
        if (view.props.filePatch === next) return syncSelection(next);
        const replacement = this.propsFor(next);
        if (view.props.mergeConflict === next) {
          const before = view.props.resolutionStatus;
          const after = replacement.resolutionStatus;
          if (
            before.ready === after.ready &&
            before.reason === after.reason &&
            before.remaining === after.remaining
          )
            return syncSelection(next);
        }
        if (props.ref !== replacement.ref) {
          props.ref(null);
          replacement.ref(view);
        }
        props = replacement;
        transaction(() => view.update(props));
        syncSelection(next);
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
