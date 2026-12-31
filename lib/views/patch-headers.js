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
import { preserveHeaderActionFocus } from "./patch-selection.js";

const executableText = {
  [File.modes.NORMAL]: "non executable",
  [File.modes.EXECUTABLE]: "executable",
};

export function renderFileBlock(view, file) {
  const status = file.getRenderStatus();
  return (
    <Fragment>
      {renderFileHeader(view, file)}
      {view.props.surfaceKind === "file" && status.isExpandable() && (
        <div className="git-panel-FilePatchView-load">
          {status === DEFERRED && <span>This diff is too large to display automatically.</span>}
          <button
            type="button"
            className="btn git-panel-FilePatchView-showDiffButton"
            onMouseDown={(event) => preserveHeaderActionFocus(event, "button")}
            onClick={() => view.changePatchRenderStatus(file, true)}
          >
            Load Diff
          </button>
        </div>
      )}
      {status.isVisible() && renderSymlinkChangeMeta(view, file)}
      {status.isVisible() && renderExecutableModeChangeMeta(view, file)}
      {status.isVisible() && renderImagePatch(view, file)}
      {!status.isVisible() && !status.isExpandable() && (
        <p className="git-panel-FilePatchView-message icon icon-warning">
          This diff is unavailable.
        </p>
      )}
    </Fragment>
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
  const status = filePatch.getRenderStatus();
  const available = status.isVisible() || status.isExpandable();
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
      copyFile={
        available && !filePatch.isBinary() && view.props.copyFile
          ? () => view.props.copyFile(filePatch)
          : null
      }
      discardFile={
        available && view.props.discardFile ? () => view.props.discardFile(filePatch) : null
      }
      deferred={status === DEFERRED && view.props.surfaceKind !== "file"}
      isCollapsed={!status.isVisible()}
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
  // Read the current selection on every click, including when a drag
  // changes its endpoints without changing the set of highlighted headers.
  const selected = () => view.hunksWithSelection.has(hunk);
  const actionState = () => {
    const mode = selected() ? view.props.selectionMode : null;
    const multiple = Boolean(mode) && view.hunksWithSelection.size > 1;
    return {
      mode,
      multiple,
      mixed:
        multiple && view.props.surfaceKind === "selection" && !view.props.selectedStagingStatus,
      busy: Boolean(mode && view.props.isRowActionBusy?.()),
    };
  };
  const stagingStatus =
    view.props.multiFilePatch.getFilePatchAt(hunk.getRange().start.row)?.stagingStatus ??
    view.props.stagingStatus;
  const { hunkHeaders } = view;
  return (
    <HunkHeaderView
      ref={(header) => hunkHeaders.set(hunk, header)}
      hunk={hunk}
      actionState={actionState}
      stagingStatus={stagingStatus}
      tooltips={view.props.tooltips}
      toggleSelection={() => view.toggleHunkSelection(hunk, selected())}
      discardSelection={() => view.discardHunkSelection(hunk, selected())}
      copySelection={() => view.copyHunkSelection(hunk, selected())}
      mouseDown={view.didMouseDownOnHeader}
      surfaceKind={view.props.surfaceKind}
      readOnly={view.props.readOnly}
    />
  );
}
