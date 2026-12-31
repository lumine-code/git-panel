import { h } from "../etch/view.js";
import Commands, { Command } from "../lumine/commands.js";

export default function renderPatchCommands(view) {
  if (view.props.readOnly || view.props.surfaceKind === "commit") {
    return h(
      Commands,
      { registry: view.props.commands, target: view.refRoot },
      h(Command, {
        command: "git-panel:select-next-hunk",
        description: "Move the selection to the next hunk of the diff.",
        callback: view.selectNextHunk,
      }),
      h(Command, {
        command: "git-panel:select-previous-hunk",
        description: "Move the selection to the previous hunk of the diff.",
        callback: view.selectPreviousHunk,
      }),
      h(Command, {
        command: "git-panel:toggle-patch-selection-mode",
        description: "Select by hunk instead of by line, or back again.",
        callback: view.didToggleSelectionMode,
      }),
    );
  }

  let stageModeCommand = null;
  let stageSymlinkCommand = null;

  // Both pairs are written out rather than picked with a ternary on the name
  // alone: the description belongs beside the name it explains, and a name
  // built from a variable is one neither a reader nor the command check can
  // find.
  const activeStatus =
    view.props.surfaceKind === "selection"
      ? view.props.selectedStagingStatus
      : view.props.stagingStatus;
  if (activeStatus && view.props.multiFilePatch.didAnyChangeExecutableMode()) {
    stageModeCommand =
      activeStatus === "unstaged"
        ? h(Command, {
            command: "git-panel:stage-file-mode-change",
            description: "Stage the change to the file's permission bits alone.",
            callback: view.didToggleModeChange,
          })
        : h(Command, {
            command: "git-panel:unstage-file-mode-change",
            description: "Unstage the change to the file's permission bits alone.",
            callback: view.didToggleModeChange,
          });
  }

  if (activeStatus && view.props.multiFilePatch.anyHaveTypechange()) {
    stageSymlinkCommand =
      activeStatus === "unstaged"
        ? h(Command, {
            command: "git-panel:stage-symlink-change",
            description: "Stage the change between a symlink and a real file.",
            callback: view.didToggleSymlinkChange,
          })
        : h(Command, {
            command: "git-panel:unstage-symlink-change",
            description: "Unstage the change between a symlink and a real file.",
            callback: view.didToggleSymlinkChange,
          });
  }

  return h(
    Commands,
    { registry: view.props.commands, target: view.refRoot },
    h(Command, {
      command: "git-panel:select-next-hunk",
      description: "Move the selection to the next hunk of the diff.",
      callback: view.selectNextHunk,
    }),
    h(Command, {
      command: "git-panel:select-previous-hunk",
      description: "Move the selection to the previous hunk of the diff.",
      callback: view.selectPreviousHunk,
    }),
    h(Command, {
      command: "core:confirm",
      isAvailable: () =>
        view.props.canChangeSelectedRows
          ? view.props.canChangeSelectedRows()
          : Boolean(view.props.selectedRows?.size),
      callback: view.didConfirm,
    }),
    h(Command, {
      command: "core:undo",
      isAvailable: () =>
        view.props.canUndoLastDiscard?.() ??
        Boolean(view.props.hasUndoHistory && view.props.surfaceKind === "file"),
      callback: view.undoLastDiscardFromCoreUndo,
    }),
    h(Command, {
      command: "git-panel:discard-selected-lines",
      isAvailable: () =>
        view.props.canDiscardSelectedRows
          ? view.props.canDiscardSelectedRows()
          : Boolean(view.props.stagingStatus === "unstaged" && view.props.selectedRows?.size),
      description: "Throw away just the lines selected in this diff.",
      callback: view.discardSelectionFromCommand,
    }),
    h(Command, {
      command: "git-panel:jump-to-file",
      description: "Open the real file at the line the diff is showing.",
      callback: view.didOpenFile,
    }),
    h(Command, {
      command: "git-panel:jump-to-file-in-next-pane",
      description: "Open the source in the next pane, splitting right if needed.",
      callback: view.didOpenFileInNextPane,
    }),
    h(Command, {
      command: "git-panel:toggle-patch-selection-mode",
      description: "Select by hunk instead of by line, or back again.",
      callback: view.didToggleSelectionMode,
    }),
    stageModeCommand,
    stageSymlinkCommand,
    /* istanbul ignore next */ lumine.window.isDevMode() &&
      h(Command, {
        command: "git-panel:inspect-patch",
        callback: () => {
          console.log(
            view.props.multiFilePatch.getPatchBuffer().inspect({ layerNames: ["patch", "hunk"] }),
          );
        },
      }),
    /* istanbul ignore next */ lumine.window.isDevMode() &&
      h(Command, {
        command: "git-panel:inspect-regions",
        callback: () => {
          console.log(
            view.props.multiFilePatch
              .getPatchBuffer()
              .inspect({ layerNames: ["unchanged", "deletion", "addition", "nonewline"] }),
          );
        },
      }),
    /* istanbul ignore next */ lumine.window.isDevMode() &&
      h(Command, {
        command: "git-panel:inspect-mfp",
        callback: () => {
          console.log(view.props.multiFilePatch.inspect());
        },
      }),
  );
}
