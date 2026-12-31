/** @babel */
/** @jsx h */
import { View, h, Fragment, transaction } from "../etch/view.js";
import cx from "classnames";
import { randomUUID } from "node:crypto";
import { Range } from "lumine";
import { CompositeDisposable, Disposable, Emitter } from "lumine";

import { autobind, NBSP_CHARACTER, blankLabel } from "../helpers.js";

import LumineTextEditor from "../lumine/lumine-text-editor.js";
import Marker from "../lumine/marker.js";
import MarkerLayer from "../lumine/marker-layer.js";
import Decoration from "../lumine/decoration.js";
import Gutter from "../lumine/gutter.js";
import {
  handleSelectionEvent,
  selectedChangeRows,
  selectedTextRange,
  extendGutterSelection,
  selectedChangeHunks,
  rememberRanges,
  survivingRanges,
} from "./patch-selection.js";
import renderPatchCommands from "./patch-commands.js";
import { renderFileBlock, renderHunkHeader } from "./patch-headers.js";
import RefHolder from "../models/ref-holder.js";
import SideBySidePatchView from "./side-by-side-patch-view.js";
import FullWidthBlockDecoration, { FullWidthBlockOverlay } from "./full-width-block-decoration.js";
import { captureFile, finishFold, restoreFile } from "./patch-viewport.js";
import * as navigation from "./patch-navigation.js";
import { addPatchScrollmap } from "../scrollmap-widget.js";
import openInNextPane from "../open-in-next-pane.js";

// Selection markers have their own lifetime inside the native editor. Dragging
// a selection must not reconcile every file, header and word decoration.
class SelectionDecorations extends View {
  constructor(props, children) {
    super(props, children);
    this.initialize();
  }

  render() {
    return <span hidden={true}>{this.props.renderMarkers()}</span>;
  }
}

function samePatchProps(previous, next) {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (["children", "selectedRows", "selectionMode", "hasMultipleFileSelections"].includes(key))
      continue;
    if (previous[key] !== next[key]) return false;
  }
  return true;
}

// A selected hunk may span hundreds of thousands of rows. Resolve the
// containing marker once, then jump past it without materializing the rows.
function selectedModels(ranges, modelAt) {
  const selected = new Set();
  for (const range of ranges) {
    for (let row = range.start.row; row <= range.end.row; row++) {
      const model = modelAt(row);
      if (!model) continue;
      selected.add(model);
      row = model.getMarker().getRange().end.row;
    }
  }
  return selected;
}

export default class MultiFilePatchView extends View {
  static defaultProps = {
    onWillUpdatePatch: () => new Disposable(),
    onDidUpdatePatch: () => new Disposable(),
    reviewCommentsLoading: false,
    reviewCommentThreads: [],
  };

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "didMouseDownOnHeader",
      "didMouseDownOnLineNumber",
      "didMouseMoveOnLineNumber",
      "didMouseUp",
      "didConfirm",
      "didToggleSelectionMode",
      "selectNextHunk",
      "selectPreviousHunk",
      "didOpenFile",
      "didChangeNativeSelection",
      "didChangeSelectionRange",
      "oldLineNumberLabel",
      "newLineNumberLabel",
    );

    this.gutterAnchor = null;
    this.lastMouseMoveLine = null;
    this.nextSelectionMode = null;
    this.refRoot = new RefHolder();
    // Etch prepares a new layout before retiring the previous one. The
    // unified gutters and decorations must never observe the After editor.
    this.unifiedEditor = new RefHolder();
    this.refEditor = new RefHolder();
    this.refEditorElement = new RefHolder();
    this.refSideBySide = new RefHolder();
    this.refSelectionDecorations = new RefHolder();
    this.hunkHeaders = new WeakMap();
    this.refFullWidthHeaders = new RefHolder();
    this.fullWidthHeaders = new FullWidthBlockOverlay(this.refFullWidthHeaders);
    const presentation = props.presentationState;
    this.state.diffView =
      (presentation?.diffView ?? this.props.initialDiffView) === "side-by-side"
        ? "side-by-side"
        : "unified";
    this.layoutSelectionRanges = presentation?.selectionRanges;
    this.layoutScrollAnchor = presentation?.scrollAnchor;
    this.layoutActiveSide = presentation?.activeSide;
    this.layoutViewportPreferences = presentation?.viewportPreferences
      ? structuredClone(presentation.viewportPreferences)
      : undefined;
    this.mounted = false;
    this.performancePrefix = `MultiFilePatchView-${randomUUID()}`;

    this.subs = new CompositeDisposable();
    this.navigationEmitter = new Emitter();
    this.fileHeaderDecorations = new WeakMap();
    this.hunkHeaderDecorations = new WeakMap();
    this.navigationRequest = 0;
    this.patchLease = this.props.multiFilePatch.retain?.();

    this.subs.add(
      this.unifiedEditor.observe(this.refEditor.setter),
      this.refEditor.observe((editor) => {
        // The shared editor ref also publishes the right column, which has
        // its own header overlay and scroll observers.
        this.fullWidthHeaders.setEditor(this.state.diffView === "unified" ? editor : null);
        this.refEditorElement.setter(editor.getElement());
        if (this.props.refEditor) {
          this.props.refEditor.setter(editor);
        }
      }),
      this.refEditorElement.observe((element) => {
        this.props.refInitialFocus && this.props.refInitialFocus.setter(element);
      }),
    );

    // Synchronously maintain the editor's scroll position and logical selection across buffer updates.
    this.suppressChanges = false;
    this.pendingSelectionPatch = null;
    let lastScrollTop = null;
    let lastScrollLeft = null;
    let lastSelectionIndex = null;
    this.subs.add(
      this.props.onWillUpdatePatch(({ reset = false, nextPatch } = {}) => {
        this.didMouseUp();
        // The last hunk can disappear while its editor owns keyboard focus.
        // Keep Escape on the diff instead of letting focus fall to the body.
        if (
          nextPatch &&
          !nextPatch.anyPresent() &&
          this.element.contains(this.element.ownerDocument.activeElement)
        )
          this.element.focus({ preventScroll: true });
        this.suppressChanges = true;
        const restoredRanges = !reset && nextPatch ? survivingRanges(this, nextPatch) : null;
        this.refreshRanges = restoredRanges;
        if (restoredRanges?.length === 0 && this.props.selectedRows.size) {
          // Keep the gap where a selection disappeared. Only an explicit
          // navigation command may select the preceding or following hunk.
          this.hunkGap = this.props.multiFilePatch
            .getFilePatches()
            .flatMap((file) => file.getHunks())
            .findIndex((hunk) => this.hunksWithSelection.has(hunk));
        }
        if (reset) {
          this.hunkGap = null;
          this.layoutSelectionRanges = undefined;
          this.layoutScrollAnchor = null;
          this.pendingViewport = null;
          this.pendingSelectionPatch = null;
          this.pendingResetPatch = null;
          lastSelectionIndex = 0;
          lastScrollTop = 0;
          lastScrollLeft = 0;
          this.fullWidthHeaders.releaseViewport();
        }
        if (this.state.diffView === "side-by-side") {
          this.refSideBySide.map((view) => view.prepareForPatchUpdate({ reset, restoredRanges }));
          return;
        }
        this.refEditor.map((editor) => {
          lastSelectionIndex =
            reset || restoredRanges
              ? 0
              : this.props.multiFilePatch.getMaxSelectionIndex(this.props.selectedRows);
          lastScrollTop = reset ? 0 : editor.getElement().getScrollTop();
          lastScrollLeft = reset ? 0 : editor.getElement().getScrollLeft();
          if (reset) editor.getElement().getComponent().scrollAnimator.cancel();
          return null;
        });
      }),
      this.props.onDidUpdatePatch((nextPatch, { reset = false } = {}) => {
        const restoredRanges = this.refreshRanges;
        this.hasFallbackCursor = restoredRanges?.length === 0;
        if (restoredRanges) this.nextSelectionMode = this.props.selectionMode;
        if (reset) this.pendingResetPatch = nextPatch;
        if (this.state.diffView === "side-by-side") {
          this.suppressChanges = false;
          this.pendingSelectionPatch = nextPatch;
          return;
        }
        const preserveViewport = !nextPatch.getBuffer().isEmpty();
        this.refEditor.map((editor) => {
          if (reset) {
            const firstHunk = nextPatch.getFilePatches().flatMap((file) => file.getHunks())[0];
            this.nextSelectionMode = "hunk";
            editor.setSelectedBufferRange(
              firstHunk?.getRange() || [
                [0, 0],
                [0, 0],
              ],
              {
                autoscroll: false,
              },
            );
          } else if (restoredRanges) {
            editor.setSelectedBufferRanges(
              restoredRanges.length ? restoredRanges : [new Range([0, 0], [0, 0])],
              { autoscroll: false },
            );
          } else if (lastSelectionIndex !== null) {
            const nextSelectionRange = nextPatch.getSelectionRangeForIndex(lastSelectionIndex);
            if (this.props.selectionMode === "line") {
              this.nextSelectionMode = "line";
              editor.setSelectedBufferRange(nextSelectionRange, { autoscroll: false });
            } else {
              const nextHunks = new Set(
                Range.fromObject(nextSelectionRange)
                  .getRows()
                  .map((row) => nextPatch.getHunkAt(row))
                  .filter(Boolean),
              );
              /* istanbul ignore next */
              const nextRanges =
                nextHunks.size > 0
                  ? Array.from(nextHunks, (hunk) => hunk.getRange())
                  : [
                      [
                        [0, 0],
                        [0, 0],
                      ],
                    ];

              this.nextSelectionMode = "hunk";
              editor.setSelectedBufferRanges(nextRanges, { autoscroll: false });
            }
          }

          /* istanbul ignore else */
          if (lastScrollTop !== null) {
            editor.getElement().setScrollTop(preserveViewport ? lastScrollTop : 0);
          }

          /* istanbul ignore else */
          if (lastScrollLeft !== null) {
            editor.getElement().setScrollLeft(preserveViewport ? lastScrollLeft : 0);
          }
          return null;
        });
        this.pendingViewport = {
          patch: nextPatch,
          top: preserveViewport ? lastScrollTop : 0,
          left: preserveViewport ? lastScrollLeft : 0,
        };
        this.suppressChanges = false;
        // Publishing selected rows renders the controller. Wait until the view has received the
        // matching MultiFilePatch so it cannot render old hunk decorations over the new buffer.
        this.pendingSelectionPatch = nextPatch;
      }),
    );

    this.initialize();
  }

  didMount() {
    this.mounted = true;
    this.syncSelectionMode();
    this.subs.add(addPatchScrollmap(this));
    this.measurePerformance("mount");

    this.subs.add(
      lumine.views.addWindowParticipant(this.element, {
        prepareWindowChange: () => this.didMouseUp(),
        didAttachToWindow: () => this.didMouseUp(),
      }),
    );
    this.refEditor.map((editor) => {
      if (this.state.diffView === "side-by-side") return null;
      if (this.props.presentationState) {
        this.setCanonicalSelectionRanges(this.layoutSelectionRanges || [], { autoscroll: false });
        const component = editor.getElement().getComponent();
        component.setScrollAnchor(this.layoutScrollAnchor);
        component.setScrollLeftColumn(this.layoutViewportPreferences?.unified?.leftColumn || 0);
        return null;
      }
      const [firstPatch] = this.props.multiFilePatch.getFilePatches();
      const [firstHunk] = firstPatch?.getHunks() || [];
      if (!firstHunk) {
        return null;
      }

      // Initial wrapping would otherwise anchor the viewport to the end of
      // the selected hunk before the file and hunk headers have a height.
      this.fullWidthHeaders.preserveViewport(0, 0);
      this.selectWithMode("hunk", () =>
        editor.setSelectedBufferRange(firstHunk.getRange(), { autoscroll: false }),
      );
      return null;
    });

    this.subs.add(
      this.props.config.onDidChange("git-panel.showDiffIconGutter", () => this.invalidate()),
    );

    const { initChangedFilePath, initChangedFilePosition } = this.props;

    /* istanbul ignore next */
    if (initChangedFilePath && initChangedFilePosition >= 0) {
      this.scrollToFile({
        changedFilePath: initChangedFilePath,
        changedFilePosition: initChangedFilePosition,
      });
    }

    /* istanbul ignore if */
    if (this.props.onOpenFilesTab) {
      this.subs.add(this.props.onOpenFilesTab(this.scrollToFile));
    }
    this.publishNavigationHeaders();
    this.navigationEmitter.emit("did-change-scrollmap-state");
  }

  update(props, children) {
    if (this.destroyed) return Promise.resolve();
    const next = this.resolveProps(props, children);
    if (
      !this.pendingPrevious &&
      !this.pendingSelectionPatch &&
      !this.folding &&
      !this.refSelectionDecorations.isEmpty() &&
      this.renderVersion === next.multiFilePatch.renderVersion &&
      samePatchProps(this.props, next)
    ) {
      const previous = this.hunksWithSelection;
      const modeChanged = this.props.selectionMode !== next.selectionMode;
      const rowsChanged = this.props.selectedRows !== next.selectedRows;
      this.props = next;
      if (!modeChanged && !rowsChanged) return Promise.resolve();
      if (modeChanged) this.syncSelectionMode();
      this.hunksWithSelection = selectedChangeHunks(next.multiFilePatch, next.selectedRows);
      const wasMultiple = previous.size > 1;
      const isMultiple = this.hunksWithSelection.size > 1;
      this.nextSelectionMode = null;
      const updates = [this.refSelectionDecorations.get().invalidate()];
      // Only affected hunks need new labels or selection styling.
      for (const hunk of new Set([...previous, ...this.hunksWithSelection])) {
        if (
          !modeChanged &&
          wasMultiple === isMultiple &&
          previous.has(hunk) === this.hunksWithSelection.has(hunk)
        )
          continue;
        const header = this.hunkHeaders.get(hunk);
        if (header) updates.push(header.invalidate());
      }
      return Promise.all(updates);
    }
    if (this.state.diffView === "unified") {
      this.refEditor.map((editor) => {
        // Selection changes render before staging updates the patch. Preserve
        // the native wrapping choice on those renders as well as refreshes.
        this.layoutViewportPreferences ||= {};
        this.layoutViewportPreferences.unified = {
          ...this.layoutViewportPreferences.unified,
          softWrapped: editor.isSoftWrapped(),
        };
        return null;
      });
    }
    if (props.multiFilePatch === this.props.multiFilePatch) return super.update(props, children);
    this.stopFolding();
    this.navigationFile = null;
    this.navigationRequest++;
    const lease = props.multiFilePatch?.retain?.();
    const previousLease = this.patchLease;
    this.patchLease = lease;
    try {
      return Promise.resolve(super.update(props, children)).finally(() => previousLease?.dispose());
    } catch (error) {
      previousLease?.dispose();
      throw error;
    }
  }

  didUpdate(prevProps) {
    this.syncSelectionMode();
    this.measurePerformance("update");

    if (prevProps.refInitialFocus !== this.props.refInitialFocus) {
      prevProps.refInitialFocus && prevProps.refInitialFocus.setter(null);
      this.props.refInitialFocus && this.refEditorElement.map(this.props.refInitialFocus.setter);
    }

    if (this.pendingSelectionPatch) {
      if (this.props.multiFilePatch === this.pendingSelectionPatch) {
        this.pendingSelectionPatch = null;
        if (this.pendingResetPatch === this.props.multiFilePatch) {
          this.pendingResetPatch = null;
          const firstHunk = this.props.multiFilePatch
            .getFilePatches()
            .flatMap((file) => file.getHunks())[0];
          this.suppressChanges = true;
          this.nextSelectionMode = "hunk";
          if (this.state.diffView === "side-by-side") {
            this.setCanonicalSelectionRanges(firstHunk ? [firstHunk.getRange()] : [], {
              autoscroll: false,
              notify: false,
            });
          } else {
            this.refEditor.map((editor) =>
              editor.setSelectedBufferRange(
                firstHunk?.getRange() || [
                  [0, 0],
                  [0, 0],
                ],
                {
                  autoscroll: false,
                },
              ),
            );
          }
          this.suppressChanges = false;
        }
        if (this.pendingViewport?.patch === this.props.multiFilePatch) {
          const { top, left } = this.pendingViewport;
          this.pendingViewport = null;
          if (top !== null) {
            this.fullWidthHeaders.preserveViewport(top, left);
            if (this.refreshRanges) this.fullWidthHeaders.measure();
          }
        }
        this.refreshRanges = null;
        if (this.hasFallbackCursor) {
          // Unified needs a native cursor even when no Git selection survived.
          this.props.selectedRowsChanged(new Set(), "hunk", false);
        } else this.didChangeSelectedRows();
        this.nextSelectionMode = null;
      }
    } else if (this.props.multiFilePatch === prevProps.multiFilePatch) {
      this.nextSelectionMode = null;
    }
    this.publishNavigationHeaders();
    this.navigationEmitter.emit("did-change-scrollmap-state");
  }

  willDestroy() {
    this.stopFolding();
    this.navigationRequest++;
    this.navigationEmitter.emit("did-change-headers", { headers: [] });
    this.navigationEmitter.dispose();
    this.fullWidthHeaders.dispose();
    this.didMouseUp();
    this.subs.dispose();
    this.patchLease?.dispose();
    this.patchLease = null;
    this.mounted = false;
    for (const action of ["mount", "update"]) {
      performance.clearMarks(`${this.performancePrefix}-${action}-start`);
      performance.clearMarks(`${this.performancePrefix}-${action}-end`);
      performance.clearMeasures(`${this.performancePrefix}-${action}`);
    }
  }

  syncSelectionMode() {
    this.refRoot
      .getOr(null)
      ?.classList.toggle("git-panel-FilePatchView--hunkMode", this.props.selectionMode === "hunk");
  }

  render() {
    this.renderVersion = this.props.multiFilePatch.renderVersion;
    this.cursorHunks = null;
    this.hunksWithSelection = selectedChangeHunks(
      this.props.multiFilePatch,
      this.props.selectedRows,
    );
    const hasPatch = this.props.multiFilePatch.anyPresent();
    const status = this.props.stagingStatus ?? this.props.selectedStagingStatus;
    const rootClass = cx(
      "git-panel-FilePatchView",
      { ["git-panel-FilePatchView--" + status]: status },
      { "git-panel-FilePatchView--mixed": this.props.surfaceKind === "selection" && !status },
      { "git-panel-FilePatchView--blank": !hasPatch },
    );
    // Both gutters request a label for every visible row on every selection
    // paint. Compute the width across all hunks only when rendering the patch.
    this.maxLineNumberWidth = this.props.multiFilePatch.getMaxLineNumberWidth();
    const lineNumberDigits = Math.max(2, this.maxLineNumberWidth);
    // Etch assigns style objects as DOM properties, which cannot set CSS custom properties.
    const rootStyle = `--git-panel-line-number-content-width: ${lineNumberDigits}ch;`;

    if (this.mounted) {
      performance.mark(`${this.performancePrefix}-update-start`);
    } else {
      performance.mark(`${this.performancePrefix}-mount-start`);
    }

    return (
      <div className={rootClass} style={rootStyle} ref={this.refRoot.setter} tabIndex={-1}>
        {this.renderCommands()}

        <main className="git-panel-FilePatchView-container">
          <div className="git-panel-FilePatchView-editor" hidden={!hasPatch}>
            {this.renderPatchEditor()}
          </div>
          {!hasPatch && this.renderEmptyPatch()}
          <div
            ref={this.refFullWidthHeaders.setter}
            className="git-panel-FullWidthBlockOverlay"
            attributes={{ "data-scrollbar": "none" }}
            hidden={this.state.diffView !== "unified" || !hasPatch}
          />
        </main>
      </div>
    );
  }

  renderCommands() {
    return renderPatchCommands(this);
  }

  renderEmptyPatch() {
    return <p className="git-panel-FilePatchView-message icon icon-info">No changes to display</p>;
  }

  renderPatchEditor() {
    if (this.state.diffView === "side-by-side") {
      return (
        <SideBySidePatchView
          key="patch-editor"
          ref={this.refSideBySide.setter}
          {...this.props}
          trackGutterDrag={() => this.trackGutterDrag()}
          refEditor={this.refEditor}
          initialRanges={this.layoutSelectionRanges}
          initialActiveSide={this.layoutActiveSide}
          initialScrollAnchor={this.layoutScrollAnchor}
          initialScrollLeftColumn={this.layoutViewportPreferences?.["side-by-side"]?.leftColumn}
          initialSoftWrapped={this.layoutViewportPreferences?.["side-by-side"]?.softWrapped ?? true}
          renderFileBlock={this.renderFileBlock}
          renderHunkHeader={this.renderHunkHeader}
          getSelectedRows={() => this.props.selectedRows}
          renderSelectionMarkers={(pair) => (
            <SelectionDecorations
              ref={this.refSelectionDecorations.setter}
              renderMarkers={() => pair.renderSelectionMarkers(this.props.selectedRows)}
            />
          )}
          selectedRangesChanged={(mode) => {
            this.hasFallbackCursor = false;
            if (mode) this.nextSelectionMode = mode;
            this.didChangeSelectedRows();
          }}
        />
      );
    }
    return (
      <LumineTextEditor
        key="patch-editor"
        workspace={this.props.workspace}
        buffer={this.props.multiFilePatch.getBuffer()}
        lineNumberGutterVisible={false}
        autoWidth={false}
        autoHeight={false}
        readOnly={true}
        softWrapped={this.layoutViewportPreferences?.unified?.softWrapped ?? true}
        didAddSelection={this.didChangeNativeSelection}
        didChangeSelectionRange={this.didChangeSelectionRange}
        didDestroySelection={this.didChangeNativeSelection}
        refModel={this.unifiedEditor}
        hideEmptiness={true}
      >
        <Gutter
          editor={this.unifiedEditor}
          name="old-line-numbers"
          priority={1}
          className="old"
          type="line-number"
          labelFn={this.oldLineNumberLabel}
          onMouseDown={this.didMouseDownOnLineNumber}
          onMouseMove={this.didMouseMoveOnLineNumber}
        />
        <Gutter
          editor={this.unifiedEditor}
          name="new-line-numbers"
          priority={2}
          className="new"
          type="line-number"
          labelFn={this.newLineNumberLabel}
          onMouseDown={this.didMouseDownOnLineNumber}
          onMouseMove={this.didMouseMoveOnLineNumber}
        />
        <Gutter
          editor={this.unifiedEditor}
          name="git-panel-comment-icon"
          priority={3}
          className="comment"
          type="decorated"
          hideWhenEmpty={true}
        />
        {this.props.config.get("git-panel.showDiffIconGutter") && (
          <Gutter
            editor={this.unifiedEditor}
            name="diff-icons"
            priority={4}
            type="line-number"
            className="icons"
            labelFn={blankLabel}
            onMouseDown={this.didMouseDownOnLineNumber}
            onMouseMove={this.didMouseMoveOnLineNumber}
          />
        )}

        {this.props.multiFilePatch.getFilePatches().map(this.renderFilePatchDecorations)}

        <SelectionDecorations
          ref={this.refSelectionDecorations.setter}
          renderMarkers={() => this.renderSelectionMarkers()}
        />

        {this.renderDecorationsOnLayer(
          this.props.multiFilePatch.getAdditionLayer(),
          "git-panel-FilePatchView-line--added",
          { gutter: true, icon: true, line: true },
        )}
        {this.renderDecorationsOnLayer(
          this.props.multiFilePatch.getDeletionLayer(),
          "git-panel-FilePatchView-line--deleted",
          { gutter: true, icon: true, line: true },
        )}
        {this.renderDecorationsOnLayer(
          this.props.multiFilePatch.getNoNewlineLayer(),
          "git-panel-FilePatchView-line--nonewline",
          { gutter: true, icon: true, line: true },
        )}

        {this.renderWordDiffDecorations()}
      </LumineTextEditor>
    );
  }

  renderFileBlock = (file) => renderFileBlock(this, file);

  renderFilePatchDecorations = (filePatch, index) => {
    if (this.props.compact) return null;
    const isEmpty = filePatch.getMarker().getRange().isEmpty();
    const buffer = this.props.multiFilePatch.getBuffer();
    const atEnd =
      !buffer.isEmpty() && filePatch.getStartRange().start.isEqual(buffer.getEndPosition());
    const position = isEmpty && atEnd ? "after" : "before";

    return (
      <Fragment key={filePatch.getKey()}>
        <Marker
          editor={this.unifiedEditor}
          invalidate="never"
          bufferRange={filePatch.getStartRange()}
        >
          <FullWidthBlockDecoration
            ref={(decoration) => this.fileHeaderDecorations.set(filePatch, decoration)}
            editor={this.unifiedEditor}
            portal={this.fullWidthHeaders}
            type="block"
            position={position}
            order={index}
            className="git-panel-FilePatchView-controlBlock"
          >
            {this.renderFileBlock(filePatch)}
          </FullWidthBlockDecoration>
        </Marker>

        {this.renderHunkHeaders(filePatch, index)}
      </Fragment>
    );
  };

  async removeFile(file) {
    this.stopFolding();
    const patch = this.props.multiFilePatch;
    const anchor = captureFile(this);
    await this.props.removePatch(file.getKey());
    if (this.destroyed || patch === this.props.multiFilePatch) return;
    await restoreFile(this, anchor, this.props.multiFilePatch);
    if (!this.destroyed) this.focus();
  }

  changePatchRenderStatus(filePatch, expanded, options) {
    const status = filePatch.getRenderStatus();
    if (expanded ? !status.isExpandable() : !status.isVisible()) return Promise.resolve();
    return this.foldFiles([filePatch], expanded, filePatch, options);
  }

  setAllExpanded(expanded) {
    const files = this.props.multiFilePatch
      .getFilePatches()
      .filter(
        (file) =>
          file.isPresent() &&
          (expanded ? file.getRenderStatus().isExpandable() : file.getRenderStatus().isVisible()),
      );
    return this.foldFiles(files, expanded);
  }

  stopFolding() {
    this.folding?.abort();
  }

  async foldFiles(files, expanded, preferred, { deferNavigation = false } = {}) {
    if (!files.length || this.folding) return;
    const patch = this.props.multiFilePatch;
    const anchor = captureFile(this, preferred);
    const restoreSelection = rememberRanges(this);
    const operation = new AbortController();
    this.folding = operation;
    const batchSize = 32;
    try {
      if (files.length > batchSize) this.props.onFoldsChanged?.(true);
      for (let i = 0; i < files.length; i += batchSize) {
        if (operation.signal.aborted || this.destroyed || this.props.multiFilePatch !== patch)
          return;
        transaction(() => {
          this.refSideBySide.getOr(null)?.prepareForPatchUpdate({ folding: true });
          const previous = this.suppressChanges;
          this.suppressChanges = true;
          try {
            patch.setFilesExpanded(files.slice(i, i + batchSize), expanded);
            this.updateSync();
            restoreSelection();
            finishFold(this, anchor);
          } finally {
            this.suppressChanges = previous;
          }
        });
        // Only large, stoppable operations yield between completed batches.
        if (i + batchSize < files.length)
          await new Promise((resolve) =>
            this.element.ownerDocument.defaultView.requestAnimationFrame(resolve),
          );
      }
    } finally {
      this.folding = null;
      if (!this.destroyed) {
        this.props.onFoldsChanged?.(false);
        if (!deferNavigation) {
          navigation.flushNavigationHeaders(this, { synchronous: true });
          this.navigationEmitter.emit("did-change-scrollmap-state");
        }
      }
    }
  }

  didChangeDiffView = async (diffView) => {
    // Coalesce requests within one turn. A superseded editor has no measured
    // viewport yet, so it cannot supply the next layout's scroll position.
    const request = Symbol();
    this.layoutRequest = request;
    await Promise.resolve();
    if (request !== this.layoutRequest || diffView === this.state.diffView || this.destroyed)
      return;
    this.didMouseUp();
    this.stopFolding();
    const pair = this.refSideBySide.getOr(null);
    const editor = pair ? pair.editors[pair.activeSide].getOr(null) : this.refEditor.getOr(null);
    const focused = this.element.contains(this.element.ownerDocument.activeElement);
    const selectionRanges = this.getCanonicalSelectionRanges();
    let scrollAnchor = pair
      ? pair.captureCanonicalScrollAnchor()
      : editor?.getElement().getComponent().captureScrollAnchor({ anchorTop: true });
    if (pair) this.layoutActiveSide = pair.activeSide;
    if (scrollAnchor?.type === "row")
      scrollAnchor = {
        ...scrollAnchor,
        side: scrollAnchor.side || this.layoutActiveSide,
      };
    this.layoutSelectionRanges = selectionRanges;
    this.layoutScrollAnchor = scrollAnchor;
    if (editor) {
      const component = editor.getElement().getComponent();
      this.layoutViewportPreferences ||= {};
      this.layoutViewportPreferences[pair ? "side-by-side" : "unified"] = {
        softWrapped: editor.isSoftWrapped(),
        leftColumn: component.getScrollLeft() / component.getBaseCharacterWidth(),
      };
    }
    // Install the selection and anchor before the new editor measures its
    // headers. Awaiting a scheduled render here paints row zero for one frame.
    this.suppressChanges = true;
    try {
      // The old layout can clear its refs after the new one has mounted.
      // Keep selection updates local to the current controls.
      this.refSelectionDecorations = new RefHolder();
      this.hunkHeaders = new WeakMap();
      transaction(() => this.updateState({ diffView }));
      this.hasFallbackCursor = !selectionRanges.length;
      if (diffView === "unified") {
        this.refEditor.map((nextEditor) => {
          nextEditor.setSelectedBufferRanges(
            selectionRanges.length ? selectionRanges : [new Range([0, 0], [0, 0])],
            { autoscroll: false },
          );
          const component = nextEditor.getElement().getComponent();
          component.setScrollAnchor(scrollAnchor);
          const leftColumn = this.layoutViewportPreferences?.unified?.leftColumn;
          // Wait for the attach-time header and wrap measurements to publish
          // the unwrapped line width, still before the browser paints.
          if (leftColumn) {
            queueMicrotask(() => {
              if (this.destroyed || this.refEditor.getOr(null) !== nextEditor) return;
              if (component.setScrollLeftColumn(leftColumn, false))
                component.updateScrollAnimationFrame({ horizontal: true, vertical: false });
            });
          }
        });
      } else {
        this.refSideBySide.getOr(null)?.wrapAlignment.synchronize();
      }
    } finally {
      this.suppressChanges = false;
    }
    if (focused) {
      if (diffView === "side-by-side") this.refSideBySide.map((view) => view.focus());
      else this.refEditor.map((nextEditor) => nextEditor.getElement().focus());
    }
    this.navigationEmitter.emit("did-change-scrollmap-state");
  };

  focus() {
    if (this.destroyed) return;
    const pair = this.refSideBySide.getOr(null);
    if (pair) pair.focus();
    else this.refEditor.getOr(null)?.getElement().focus();
    if (!this.element.contains(this.element.ownerDocument.activeElement)) this.element.focus();
  }

  capturePresentationState() {
    const pair = this.refSideBySide.getOr(null);
    const editor = pair ? pair.editors[pair.activeSide].getOr(null) : this.refEditor.getOr(null);
    const component = editor?.getElement().getComponent();
    const viewportPreferences = structuredClone(this.layoutViewportPreferences || {});
    if (editor)
      viewportPreferences[this.state.diffView] = {
        softWrapped: editor.isSoftWrapped(),
        leftColumn: component.getScrollLeft() / component.getBaseCharacterWidth(),
      };
    return {
      diffView: this.state.diffView,
      activeSide: pair?.activeSide ?? this.layoutActiveSide ?? "new",
      selectionRanges: this.getCanonicalSelectionRanges().map((range) => {
        const { start, end } = Range.fromObject(range);
        return [
          [start.row, start.column],
          [end.row, end.column],
        ];
      }),
      scrollAnchor: structuredClone(
        pair?.captureCanonicalScrollAnchor() ??
          component?.captureScrollAnchor({ anchorTop: true }) ??
          null,
      ),
      viewportPreferences,
    };
  }

  renderHunkHeaders(filePatch, orderOffset) {
    return (
      <Fragment>
        <MarkerLayer editor={this.unifiedEditor}>
          {filePatch.getHunks().map((hunk, index) => {
            const startPoint = hunk.getRange().start;
            const startRange = new Range(startPoint, startPoint);

            return (
              <Marker
                editor={this.unifiedEditor}
                key={`hunkHeader-${index}`}
                bufferRange={startRange}
                invalidate="never"
              >
                <FullWidthBlockDecoration
                  ref={(decoration) => this.hunkHeaderDecorations.set(hunk, decoration)}
                  editor={this.unifiedEditor}
                  portal={this.fullWidthHeaders}
                  type="block"
                  order={orderOffset + 0.2}
                  className="git-panel-FilePatchView-controlBlock"
                >
                  {this.renderHunkHeader(hunk)}
                </FullWidthBlockDecoration>
              </Marker>
            );
          })}
        </MarkerLayer>
      </Fragment>
    );
  }

  renderHunkHeader = (hunk) => renderHunkHeader(this, hunk);

  renderWordDiffDecorations() {
    return (
      <Fragment>
        {this.renderWordHighlights(
          this.props.multiFilePatch.getWordDeletionLayer(),
          "git-panel-FilePatchView-word--deleted",
        )}
        {this.renderWordHighlights(
          this.props.multiFilePatch.getWordAdditionLayer(),
          "git-panel-FilePatchView-word--added",
        )}
      </Fragment>
    );
  }

  renderWordHighlights(layer, className) {
    return (
      <MarkerLayer editor={this.unifiedEditor} external={layer}>
        <Decoration
          editor={this.unifiedEditor}
          type="highlight"
          groupHighlights={true}
          className={className}
        />
      </MarkerLayer>
    );
  }

  renderSelectionMarkers() {
    const ranges = [];
    for (const row of this.props.selectedRows) {
      const previous = ranges.at(-1);
      if (previous && previous.end.row + 1 === row) previous.end.row = row;
      else ranges.push(new Range([row, 0], [row, Infinity]));
    }
    if (!ranges.length) return null;
    const lineClass = "git-panel-FilePatchView-line--selected";
    return (
      <MarkerLayer editor={this.unifiedEditor} bufferRanges={ranges}>
        {this.renderDecorations(lineClass, { line: true, gutter: true, icon: true })}
      </MarkerLayer>
    );
  }

  renderDecorationsOnLayer(layer, lineClass, { line, gutter, icon }) {
    if (layer.getMarkerCount() === 0) {
      return null;
    }

    return (
      <MarkerLayer editor={this.unifiedEditor} external={layer}>
        {this.renderDecorations(lineClass, { line, gutter, icon })}
      </MarkerLayer>
    );
  }

  renderDecorations(lineClass, { line, gutter, icon }) {
    return (
      <Fragment>
        {line && (
          <Decoration
            editor={this.unifiedEditor}
            type="line"
            className={lineClass}
            omitEmptyLastRow={false}
          />
        )}
        {gutter && (
          <Fragment>
            {(gutter === true || gutter === "old") && (
              <Decoration
                editor={this.unifiedEditor}
                type="line-number"
                gutterName="old-line-numbers"
                className={lineClass}
                omitEmptyLastRow={false}
              />
            )}
            {(gutter === true || gutter === "new") && (
              <Decoration
                editor={this.unifiedEditor}
                type="line-number"
                gutterName="new-line-numbers"
                className={lineClass}
                omitEmptyLastRow={false}
              />
            )}
            {gutter === true && (
              <Decoration
                editor={this.unifiedEditor}
                type="gutter"
                classOnly={true}
                gutterName="git-panel-comment-icon"
                className={`git-panel-editorCommentGutterIcon empty ${lineClass}`}
                omitEmptyLastRow={false}
              />
            )}
          </Fragment>
        )}
        {icon && (
          <Decoration
            editor={this.unifiedEditor}
            type="line-number"
            gutterName="diff-icons"
            className={lineClass}
            omitEmptyLastRow={false}
          />
        )}
      </Fragment>
    );
  }

  undoLastDiscardFromCoreUndo = () => {
    const file =
      this.props.surfaceKind === "file" ? this.props.multiFilePatch.getFilePatches()[0] : null;
    return this.props.undoLastDiscard(file, { eventSource: { command: "core:undo" } });
  };

  undoLastDiscardFromButton = (filePatch) => {
    this.props.undoLastDiscard(filePatch, { eventSource: "button" });
  };

  discardSelectionFromCommand = () => {
    return this.props.discardRows(undefined, undefined, {
      eventSource: { command: "git-panel:discard-selected-lines" },
    });
  };

  refreshSelectedHunkActions() {
    for (const hunk of this.hunksWithSelection) this.hunkHeaders.get(hunk)?.invalidate();
  }

  getHunkActionRows(hunk, containsSelection) {
    if (containsSelection) return this.props.selectedRows;
    return new Set(
      hunk.getChanges().reduce((rows, change) => {
        for (const row of change.getBufferRows()) rows.push(row);
        return rows;
      }, []),
    );
  }

  toggleHunkSelection(hunk, containsSelection) {
    return this.props.toggleRows(
      this.getHunkActionRows(hunk, containsSelection),
      containsSelection ? this.props.selectionMode : "hunk",
      { eventSource: "button" },
    );
  }

  discardHunkSelection(hunk, containsSelection) {
    return this.props.discardRows(
      this.getHunkActionRows(hunk, containsSelection),
      containsSelection ? this.props.selectionMode : "hunk",
      { eventSource: "button" },
    );
  }

  copyHunkSelection(hunk, containsSelection) {
    return this.props.copyRows(this.getHunkActionRows(hunk, containsSelection));
  }

  didMouseDownOnHeader(event, hunk) {
    this.selectWithMode("hunk", () =>
      this.handleSelectionEvent(event, hunk.getRange(), { autoscroll: false }),
    );
  }

  didMouseDownOnLineNumber(event) {
    const line = event.bufferRow;
    if (line === undefined || isNaN(line)) {
      return;
    }

    const anchor =
      event.domEvent.shiftKey && !this.hasFallbackCursor
        ? this.refEditor.get().getLastSelection().getTailBufferPosition().row
        : line;
    if (
      this.selectWithMode("line", () =>
        this.handleSelectionEvent(event.domEvent, [
          [line, 0],
          [line, Infinity],
        ]),
      )
    ) {
      this.gutterAnchor = anchor;
      this.lastMouseMoveLine = line;
      this.trackGutterDrag();
    }
  }

  didMouseMoveOnLineNumber(event) {
    if (this.gutterAnchor === null || event.domEvent.buttons !== 1) return;

    const line = event.bufferRow;
    if (this.lastMouseMoveLine === line || line === undefined || isNaN(line)) {
      return;
    }
    this.lastMouseMoveLine = line;

    const multiple =
      process.platform === "darwin" ? event.domEvent.metaKey : event.domEvent.ctrlKey;
    this.selectWithMode("line", () =>
      multiple
        ? this.handleSelectionEvent(event.domEvent, [
            [line, 0],
            [line, Infinity],
          ])
        : extendGutterSelection(this.refEditor.get(), this.gutterAnchor, line, true),
    );
  }

  trackGutterDrag() {
    this.gutterGesture?.abort();
    const owner = this.element.ownerDocument.defaultView;
    const controller = new owner.AbortController();
    this.gutterGesture = controller;
    const options = { signal: controller.signal, capture: true, passive: true };
    owner.addEventListener("mouseup", this.didMouseUp, options);
    owner.addEventListener("pointercancel", this.didMouseUp, options);
    owner.addEventListener("blur", this.didMouseUp, { signal: controller.signal });
    owner.addEventListener(
      "mousemove",
      (event) => {
        if (!(event.buttons & 1)) this.didMouseUp();
      },
      options,
    );
  }

  didMouseUp(event) {
    if (event?.type === "mouseup" && event.button !== 0 && event.buttons & 1) return;
    this.gutterGesture?.abort();
    this.gutterGesture = null;
    this.gutterAnchor = null;
    this.lastMouseMoveLine = null;
    const pair = this.refSideBySide.getOr(null);
    if (pair) pair.draggingSide = null;
  }

  selectWithMode(mode, callback) {
    const previousMode = this.nextSelectionMode;
    const previousSuppression = this.suppressChanges;
    let result;
    this.suppressChanges = true;
    try {
      result = callback();
    } finally {
      this.suppressChanges = previousSuppression;
    }
    // Native selections may emit several events or none at all when only
    // the mode changed. Publish the completed gesture once in either case.
    this.nextSelectionMode = mode;
    try {
      if (result !== false) this.didChangeSelectedRows();
      return result;
    } finally {
      this.nextSelectionMode = previousMode;
    }
  }

  handleSelectionEvent(event, rangeLike, opts) {
    return handleSelectionEvent(this, event, rangeLike, opts);
  }

  didConfirm() {
    // Selection events update the controller before its next render reaches
    // this view. Keyboard actions use that current selection directly.
    return this.props.toggleRows();
  }

  didToggleSelectionMode() {
    const selectedHunks = this.getSelectedHunks();
    if (!selectedHunks.length) return;
    this.withSelectionMode({
      line: () => {
        const hunkRanges = selectedHunks.map((hunk) => hunk.getRange());
        this.selectWithMode("hunk", () => this.setCanonicalSelectionRanges(hunkRanges));
      },
      hunk: () => {
        let firstChangeRow = Infinity;
        for (const hunk of selectedHunks) {
          const [firstChange] = hunk.getChanges();
          /* istanbul ignore else */
          if (firstChange && firstChange.getStartBufferRow() < firstChangeRow) {
            firstChangeRow = firstChange.getStartBufferRow();
          }
        }

        if (!Number.isFinite(firstChangeRow)) return;
        this.selectWithMode("line", () =>
          this.setCanonicalSelectionRanges([
            [
              [firstChangeRow, 0],
              [firstChangeRow, Infinity],
            ],
          ]),
        );
      },
    });
  }

  didToggleModeChange = () => {
    return Promise.all(
      Array.from(this.getSelectedFilePatches())
        .filter((fp) => fp.didChangeExecutableMode())
        .map(this.props.toggleModeChange),
    );
  };

  didToggleSymlinkChange = () => {
    return Promise.all(
      Array.from(this.getSelectedFilePatches())
        .filter((fp) => fp.hasTypechange())
        .map(this.props.toggleSymlinkChange),
    );
  };

  selectNextHunk() {
    if (!this.getCanonicalSelectionRanges().length) return this.selectAdjacentHunk(1);
    const nextHunks = new Set(this.withSelectedHunks((hunk) => this.getHunkAfter(hunk) || hunk));
    const nextRanges = Array.from(nextHunks, (hunk) => hunk.getRange());
    this.selectWithMode("hunk", () =>
      this.setCanonicalSelectionRanges(nextRanges, { mode: "zone" }),
    );
  }

  selectPreviousHunk() {
    if (!this.getCanonicalSelectionRanges().length) return this.selectAdjacentHunk(-1);
    const nextHunks = new Set(this.withSelectedHunks((hunk) => this.getHunkBefore(hunk) || hunk));
    const nextRanges = Array.from(nextHunks, (hunk) => hunk.getRange());
    this.selectWithMode("hunk", () =>
      this.setCanonicalSelectionRanges(nextRanges, { mode: "zone" }),
    );
  }

  selectAdjacentHunk(direction) {
    const hunks = this.props.multiFilePatch.getFilePatches().flatMap((file) => file.getHunks());
    if (!hunks.length) return;
    const index = (this.hunkGap ?? 0) - (direction < 0 ? 1 : 0);
    const hunk = hunks[Math.max(0, Math.min(index, hunks.length - 1))];
    this.selectWithMode("hunk", () =>
      this.setCanonicalSelectionRanges([hunk.getRange()], { mode: "zone" }),
    );
  }

  didOpenFileInNextPane = () => this.didOpenFile({ nextPane: true });

  openFileEntriesInNextPane(entries) {
    return openInNextPane(
      this.props.workspace,
      entries.map(
        ([filePatch, cursors]) =>
          (options) =>
            this.props.openFile(filePatch, cursors, entries.length === 1, options),
      ),
      this.refRoot.getOr(null),
    );
  }

  didOpenFile({ selectedFilePatch, nextPane = false, single = false }) {
    selectedFilePatch ||= this.navigationFile;
    const patch = this.props.multiFilePatch;
    if (this.destroyed || patch.isDisposed()) return;
    if (
      selectedFilePatch &&
      patch.getPatchForPath(selectedFilePatch.getKey()) !== selectedFilePatch
    )
      return;
    const cursorsByFilePatch = new Map();

    this.refEditor.map(() => {
      const placedRows = new Map();

      const positions = this.getCanonicalCursorPositions();
      for (const position of positions) {
        const cursorRow = position.row;
        const hunk = this.props.multiFilePatch.getHunkAt(cursorRow);
        const filePatch = this.props.multiFilePatch.getFilePatchAt(cursorRow);
        /* istanbul ignore next */
        if (!hunk) {
          continue;
        }

        let newRow = hunk.getNewRowAt(cursorRow);
        let newColumn = position.column;
        if (newRow === null) {
          const nearestRow = hunk.getInsertionLineAt(cursorRow);
          const rows = placedRows.get(filePatch) ?? new Set();
          if (rows.has(nearestRow)) continue;
          rows.add(nearestRow);
          placedRows.set(filePatch, rows);
          newRow = nearestRow;
          newColumn = 0;
        }

        // Git line numbers are one-based, editor positions are zero-based.
        const cursor = [newRow - 1, newColumn];
        const cursors = cursorsByFilePatch.get(filePatch);
        if (cursors) cursors.push(cursor);
        else cursorsByFilePatch.set(filePatch, [cursor]);
      }

      return null;
    });

    if (single && selectedFilePatch && cursorsByFilePatch.has(selectedFilePatch))
      return this.props.openFile(
        selectedFilePatch,
        cursorsByFilePatch.get(selectedFilePatch),
        true,
      );
    const filePatchesWithCursors = new Set(cursorsByFilePatch.keys());
    if (selectedFilePatch && !filePatchesWithCursors.has(selectedFilePatch)) {
      const [firstHunk] = selectedFilePatch.getHunks();
      const cursorRow = firstHunk ? firstHunk.getNewStartRow() - 1 : /* istanbul ignore next */ 0;
      if (nextPane) return this.openFileEntriesInNextPane([[selectedFilePatch, [[cursorRow, 0]]]]);
      return this.props.openFile(selectedFilePatch, [[cursorRow, 0]], true);
    } else {
      if (nextPane) return this.openFileEntriesInNextPane(Array.from(cursorsByFilePatch));
      const pending = cursorsByFilePatch.size === 1;
      return Promise.all(
        Array.from(cursorsByFilePatch, (value) => {
          const [filePatch, cursors] = value;
          return this.props.openFile(filePatch, cursors, pending);
        }),
      );
    }
  }

  getSelectedRows() {
    return selectedChangeRows(this);
  }

  getCanonicalSelectionRanges() {
    if (this.state?.diffView === "side-by-side")
      return this.refSideBySide.map((view) => view.getCanonicalSelectionRanges()).getOr([]);
    if (this.hasFallbackCursor) return [];
    const editor = this.refEditor.getOr(null);
    if (!editor) return [];
    const buffer = editor.getBuffer();
    return editor.getSelectedBufferRanges().map((range) => selectedTextRange(buffer, range));
  }

  getCanonicalCursorPositions() {
    if (this.state.diffView === "side-by-side")
      return this.refSideBySide.getOr(null)?.getCanonicalCursorPositions() ?? [];
    if (this.hasFallbackCursor) return [];
    const editor = this.refEditor.getOr(null);
    if (!editor) return [];
    return editor.getSelections().map((selection) => {
      const head = selection.getHeadBufferPosition();
      if (head.column !== 0 || selection.isReversed() || selection.isEmpty()) return head;
      return selectedTextRange(editor.getBuffer(), selection.getBufferRange()).end;
    });
  }

  getNavigationHeaders() {
    return navigation.getNavigationHeaders(this);
  }

  observeNavigationHeaders(callback) {
    return navigation.observeNavigationHeaders(this, callback);
  }

  publishNavigationHeaders() {
    return navigation.publishNavigationHeaders(this);
  }

  navigateToNavigationHeader(header, options = {}) {
    return navigation.navigateToNavigationHeader(this, header, options);
  }

  observeScrollmapState(callback) {
    return navigation.observeScrollmapState(this, callback);
  }

  getScrollmapEditor() {
    return navigation.getScrollmapEditor(this);
  }

  getScrollmapState() {
    return navigation.getScrollmapState(this);
  }

  setCanonicalSelectionRanges(ranges, options = {}) {
    this.hasFallbackCursor = ranges.length === 0;
    if (this.state?.diffView === "side-by-side") {
      this.refSideBySide.map((view) => view.setCanonicalSelectionRanges(ranges, options));
    } else {
      this.refEditor.map((editor) => {
        // The native editor always owns a cursor. Keep its placeholder out
        // of the Git selection and publish only the final set of ranges.
        const previous = this.suppressChanges;
        this.suppressChanges = true;
        try {
          editor.setSelectedBufferRanges(ranges.length ? ranges : [new Range([0, 0], [0, 0])], {
            ...options,
            autoscroll: false,
          });
        } finally {
          this.suppressChanges = previous;
        }
        if (options.notify !== false) this.didChangeSelectedRows();
        if (options.autoscroll !== false && ranges.length) {
          const selection = editor.getLastSelection();
          editor.scrollToScreenRange(selection.getScreenRange(), {
            mode: options.mode ?? "nearest",
            reversed: selection.isReversed(),
          });
        }
      });
    }
  }

  didChangeSelectionRange(event) {
    if (!event || !event.oldBufferRange.isEqual(event.newBufferRange))
      this.didChangeNativeSelection();
  }

  didChangeNativeSelection() {
    if (this.suppressChanges) return;
    this.hasFallbackCursor = false;
    this.didChangeSelectedRows();
  }

  didChangeSelectedRows() {
    if (this.suppressChanges) {
      return;
    }
    this.hunkGap = null;
    const hadNavigationFile = Boolean(this.navigationFile);
    this.navigationFile = null;

    const nextCursorRows = this.getCanonicalCursorPositions().map((position) => position.row);
    const hasMultipleFileSelections = this.props.multiFilePatch.spansMultipleFiles(nextCursorRows);

    this.props.selectedRowsChanged(
      this.getSelectedRows(),
      this.nextSelectionMode || "line",
      hasMultipleFileSelections,
    );
    // The outline and scrollmap follow hunks, including the number of cursors
    // in each one. Changes within a hunk only affect the selection itself.
    const hunks = nextCursorRows.map((row) => this.props.multiFilePatch.getHunkAt(row));
    if (
      !hadNavigationFile &&
      this.cursorHunks?.length === hunks.length &&
      hunks.every((hunk, index) => hunk === this.cursorHunks[index])
    )
      return;
    this.cursorHunks = hunks;
    this.publishNavigationHeaders();
    this.navigationEmitter.emit("did-change-scrollmap-state");
  }

  oldLineNumberLabel({ bufferRow, softWrapped }) {
    const hunk = this.props.multiFilePatch.getHunkAt(bufferRow);
    if (hunk === undefined) {
      return this.pad("");
    }

    const oldRow = hunk.getOldRowAt(bufferRow);
    if (softWrapped) {
      return this.pad(oldRow === null ? "" : "•");
    }

    return this.pad(oldRow);
  }

  newLineNumberLabel({ bufferRow, softWrapped }) {
    const hunk = this.props.multiFilePatch.getHunkAt(bufferRow);
    if (hunk === undefined) {
      return this.pad("");
    }

    const newRow = hunk.getNewRowAt(bufferRow);
    if (softWrapped) {
      return this.pad(newRow === null ? "" : "•");
    }
    return this.pad(newRow);
  }

  /*
   * Return a Set of the Hunks that include at least one editor selection. The selection need not contain an actual
   * change row.
   */
  getSelectedHunks() {
    return this.withSelectedHunks((each) => each);
  }

  withSelectedHunks(callback) {
    const hunks = selectedModels(this.getCanonicalSelectionRanges(), (row) =>
      this.props.multiFilePatch.getHunkAt(row),
    );
    return Array.from(hunks, callback);
  }

  /*
   * Return a Set of FilePatches that include at least one editor selection. The selection need not contain an actual
   * change row.
   */
  getSelectedFilePatches() {
    return selectedModels(this.getCanonicalSelectionRanges(), (row) =>
      this.props.multiFilePatch.getFilePatchAt(row),
    );
  }

  getHunkBefore(hunk) {
    const prevRow = hunk.getRange().start.row - 1;
    return this.props.multiFilePatch.getHunkAt(prevRow);
  }

  getHunkAfter(hunk) {
    const nextRow = hunk.getRange().end.row + 1;
    return this.props.multiFilePatch.getHunkAt(nextRow);
  }

  withSelectionMode(callbacks) {
    const callback = callbacks[this.props.selectionMode];
    /* istanbul ignore if */
    if (!callback) {
      throw new Error(`Unknown selection mode: ${this.props.selectionMode}`);
    }
    return callback();
  }

  pad(num) {
    // A native paint can see the replacement buffer before the next render
    // publishes its wider gutter. Never truncate a label during that frame.
    return String(num ?? "").padStart(this.maxLineNumberWidth, NBSP_CHARACTER);
  }

  scrollToFile = ({ changedFilePath, changedFilePosition }) => {
    /* istanbul ignore next */
    this.refEditor.map((e) => {
      const row = this.props.multiFilePatch.getBufferRowForDiffPosition(
        changedFilePath,
        changedFilePosition,
      );
      if (row === null) {
        return null;
      }

      if (this.state.diffView === "side-by-side") {
        this.refSideBySide.map((view) => view.goToPatchPosition({ row, column: 0 }));
        return null;
      }

      e.setCursorBufferPosition({ row, column: 0 }, { autoscroll: false });
      e.scrollToBufferPosition({ row, column: 0 }, { mode: "zone" });
      return null;
    });
  };

  goToSourceLine(lineNumber) {
    if (this.destroyed || this.props.multiFilePatch.isDisposed()) return;
    // At an equal distance, keep the first line in display order.
    const target = Math.ceil(lineNumber - 0.5);
    if (!Number.isFinite(target)) return;
    let nearestRow = null;
    let nearestDistance = Infinity;
    files: for (const patch of this.props.multiFilePatch.getFilePatches()) {
      for (const hunk of patch.getHunks()) {
        const candidate = hunk.closestNewLine(target);
        if (!candidate) continue;
        const distance = Math.abs(candidate.line - lineNumber);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestRow = candidate.row;
          if (distance === 0) break files;
        }
      }
    }
    if (nearestRow !== null)
      this.refEditor.map((editor) => {
        if (this.state.diffView === "side-by-side") {
          this.refSideBySide.map((view) => view.goToPatchPosition({ row: nearestRow, column: 0 }));
          return;
        }
        editor.setCursorBufferPosition([nearestRow, 0], { autoscroll: false });
        editor.scrollToBufferPosition([nearestRow, 0], { mode: "zone" });
      });
  }

  measurePerformance(action) {
    /* istanbul ignore else */
    if (
      (action === "update" || action === "mount") &&
      performance.getEntriesByName(`${this.performancePrefix}-${action}-start`).length > 0
    ) {
      performance.mark(`${this.performancePrefix}-${action}-end`);
      performance.measure(
        `${this.performancePrefix}-${action}`,
        `${this.performancePrefix}-${action}-start`,
        `${this.performancePrefix}-${action}-end`,
      );
      performance.clearMarks(`${this.performancePrefix}-${action}-start`);
      performance.clearMarks(`${this.performancePrefix}-${action}-end`);
      performance.clearMeasures(`${this.performancePrefix}-${action}`);
    }
  }
}
