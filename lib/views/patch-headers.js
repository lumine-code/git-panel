/** @babel */
/** @jsx h */
import { h, Fragment } from "../etch/view.js";
import cx from "classnames";
import { DEFERRED } from "../models/patch/patch.js";
import File from "../models/patch/file.js";
import FilePatchHeaderView from "./file-patch-header-view.js";
import FilePatchMetaView from "./file-patch-meta-view.js";
import ImagePatchView from "./image-patch-view.js";
import { hasImagePatch } from "../image-patch.js";
import HunkHeaderView from "./hunk-header-view.js";

const executableText = {
  [File.modes.NORMAL]: "non executable",
  [File.modes.EXECUTABLE]: "executable",
};

export function renderFileBlock(view, file) {
  const status = file.getRenderStatus();
  return (
    <Fragment>
      {renderFileHeader(view, file)}
      {status.isVisible() && renderSymlinkChangeMeta(view, file)}
      {status.isVisible() && renderExecutableModeChangeMeta(view, file)}
      {status.isVisible() && renderImagePatch(view, file)}
      {status === DEFERRED && (
        <div className="git-panel-FilePatchView-message git-panel-DeferredDiff">
          Large diff
          <button
            type="button"
            className="git-panel-FilePatchView-showDiffButton"
            onClick={() => view.changePatchRenderStatus(file, true)}
          >
            Load Diff
          </button>
        </div>
      )}
      {!status.isVisible() && !status.isExpandable() && (
        <p className="git-panel-FilePatchView-message icon icon-warning">
          This diff is unavailable.
        </p>
      )}
    </Fragment>
  );
}

export function renderSelectionActions(view) {
  const { selectedRows, selectedStagingStatus, readOnly, surfaceKind, copyRows } = view.props;
  const count = selectedRows.size;
  const verb = selectedStagingStatus === "staged" ? "Unstage" : "Stage";
  return (
    <div className="git-panel-SelectionActions native-key-bindings">
      <span>
        {count} lines in {view.rowsByHunk.size} hunks
      </span>
      {!readOnly && surfaceKind !== "commit" && (
        <button
          type="button"
          className="btn"
          disabled={!selectedStagingStatus || view.props.canChangeSelectedRows?.() === false}
          onClick={view.didConfirm}
        >
          {selectedStagingStatus ? verb + " " + count + " Lines" : "Mixed Selection"}
        </button>
      )}
      <button
        type="button"
        className="btn git-panel-copySelected"
        onClick={() => copyRows(selectedRows)}
      >
        Copy as Diff
      </button>
    </div>
  );
}

function renderImagePatch(view, filePatch) {
  if (
    hasImagePatch(filePatch) &&
    view.props.document &&
    view.props.repository?.readFileAtEndpoint
  ) {
    return (
      <ImagePatchView
        filePatch={filePatch}
        document={view.props.document}
        repository={view.props.repository}
        commit={view.props.commit}
        layout={view.state.diffView}
      />
    );
  }
  return filePatch.isBinary() ? (
    <p className="git-panel-FilePatchView-message icon icon-info">Binary file changed</p>
  ) : null;
}

function renderFileHeader(view, filePatch) {
  return (
    <FilePatchHeaderView
      surfaceKind={view.props.surfaceKind}
      readOnly={view.props.readOnly}
      relPath={filePatch.getPath()}
      newPath={filePatch.getStatus() === "renamed" ? filePatch.getNewPath() : null}
      stagingStatus={filePatch.stagingStatus ?? view.props.stagingStatus}
      isPartiallyStaged={view.props.isPartiallyStaged}
      hasUndoHistory={view.props.hasUndoHistory}
      remove={
        view.props.surfaceKind === "selection" &&
        view.props.summary?.count > 1 &&
        view.props.removePatch
          ? () => view.removeFile(filePatch)
          : null
      }
      undoLastDiscard={() => view.undoLastDiscardFromButton(filePatch)}
      diveIntoMirrorPatch={() => view.props.diveIntoMirrorPatch(filePatch)}
      openFile={() => view.didOpenFile({ selectedFilePatch: filePatch, single: true })}
      toggleFile={() => view.props.toggleFile(filePatch)}
      isCollapsed={!filePatch.getRenderStatus().isVisible()}
      triggerCollapse={() => view.changePatchRenderStatus(filePatch, false)}
      triggerExpand={() => view.changePatchRenderStatus(filePatch, true)}
    />
  );
}

function renderExecutableModeChangeMeta(view, filePatch) {
  if (!filePatch.didChangeExecutableMode()) {
    return null;
  }

  const oldMode = filePatch.getOldMode();
  const newMode = filePatch.getNewMode();

  const attrs =
    (filePatch.stagingStatus ?? view.props.stagingStatus) === "unstaged"
      ? {
          actionIcon: "icon-move-down",
          actionText: "Stage Mode Change",
        }
      : {
          actionIcon: "icon-move-up",
          actionText: "Unstage Mode Change",
        };

  return (
    <FilePatchMetaView
      title="Mode change"
      actionIcon={attrs.actionIcon}
      actionText={attrs.actionText}
      surfaceKind={view.props.surfaceKind}
      readOnly={view.props.readOnly}
      action={() => view.props.toggleModeChange(filePatch)}
    >
      <Fragment>
        File changed mode
        <span className="git-panel-FilePatchView-metaDiff git-panel-FilePatchView-metaDiff--removed">
          from {executableText[oldMode]} <code>{oldMode}</code>
        </span>
        <span className="git-panel-FilePatchView-metaDiff git-panel-FilePatchView-metaDiff--added">
          to {executableText[newMode]} <code>{newMode}</code>
        </span>
      </Fragment>
    </FilePatchMetaView>
  );
}

function renderSymlinkChangeMeta(view, filePatch) {
  if (!filePatch.hasSymlink()) {
    return null;
  }

  let detail;
  let title;
  const oldSymlink = filePatch.getOldSymlink();
  const newSymlink = filePatch.getNewSymlink();
  if (oldSymlink && newSymlink) {
    detail = (
      <Fragment>
        Symlink changed
        <span
          className={cx(
            "git-panel-FilePatchView-metaDiff",
            "git-panel-FilePatchView-metaDiff--fullWidth",
            "git-panel-FilePatchView-metaDiff--removed",
          )}
        >
          from <code>{oldSymlink}</code>
        </span>
        <span
          className={cx(
            "git-panel-FilePatchView-metaDiff",
            "git-panel-FilePatchView-metaDiff--fullWidth",
            "git-panel-FilePatchView-metaDiff--added",
          )}
        >
          to <code>{newSymlink}</code>
        </span>
        .
      </Fragment>
    );
    title = "Symlink changed";
  } else if (oldSymlink && !newSymlink) {
    detail = (
      <Fragment>
        Symlink
        <span className="git-panel-FilePatchView-metaDiff git-panel-FilePatchView-metaDiff--removed">
          to <code>{oldSymlink}</code>
        </span>
        deleted.
      </Fragment>
    );
    title = "Symlink deleted";
  } else {
    detail = (
      <Fragment>
        Symlink
        <span className="git-panel-FilePatchView-metaDiff git-panel-FilePatchView-metaDiff--added">
          to <code>{newSymlink}</code>
        </span>
        created.
      </Fragment>
    );
    title = "Symlink created";
  }

  const attrs =
    (filePatch.stagingStatus ?? view.props.stagingStatus) === "unstaged"
      ? {
          actionIcon: "icon-move-down",
          actionText: "Stage Symlink Change",
        }
      : {
          actionIcon: "icon-move-up",
          actionText: "Unstage Symlink Change",
        };

  return (
    <FilePatchMetaView
      title={title}
      actionIcon={attrs.actionIcon}
      actionText={attrs.actionText}
      surfaceKind={view.props.surfaceKind}
      readOnly={view.props.readOnly}
      action={() => view.props.toggleSymlinkChange(filePatch)}
    >
      <Fragment>{detail}</Fragment>
    </FilePatchMetaView>
  );
}

export function renderHunkHeader(view, hunk) {
  const localRows = view.rowsByHunk.get(hunk);
  const containsSelection = view.props.selectionMode === "line" && Boolean(localRows);
  const isSelected = view.props.selectionMode === "hunk" && Boolean(localRows);
  const suffix = containsSelection
    ? localRows.size + (localRows.size === 1 ? " Line" : " Lines")
    : "Hunk";
  const stagingStatus =
    view.props.multiFilePatch.getFilePatchAt(hunk.getRange().start.row)?.stagingStatus ??
    view.props.stagingStatus;
  const verb = stagingStatus === "unstaged" ? "Stage" : "Unstage";
  return (
    <HunkHeaderView
      refTarget={view.refEditorElement}
      hunk={hunk}
      isSelected={isSelected}
      stagingStatus={stagingStatus}
      selectionMode={view.props.selectionMode}
      toggleSelectionLabel={`${verb} ${suffix}`}
      discardSelectionLabel={`Discard ${suffix}`}
      copySelectionLabel={containsSelection ? `Copy ${suffix} as Diff` : "Copy Hunk Diff"}
      tooltips={view.props.tooltips}
      keymaps={view.props.keymaps}
      toggleSelection={() => view.toggleHunkSelection(hunk, containsSelection)}
      discardSelection={() => view.discardHunkSelection(hunk, containsSelection)}
      copySelection={() => view.copyHunkSelection(hunk, containsSelection)}
      mouseDown={view.didMouseDownOnHeader}
      surfaceKind={view.props.surfaceKind}
      readOnly={view.props.readOnly}
    />
  );
}
