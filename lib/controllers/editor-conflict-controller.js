/** @babel */
/** @jsx h */
import { CompositeDisposable } from "lumine";
import { View, h } from "../etch/view.js";

import Commands, { Command } from "../lumine/commands.js";
import Conflict from "../models/conflicts/conflict.js";
import ConflictController from "./conflict-controller.js";
import { OURS, THEIRS, BASE } from "../models/conflicts/source.js";
import { autobind } from "../helpers.js";
import { joinSources } from "../text-source.js";

/**
 * Render a `ConflictController` for each conflict marker within an open TextEditor.
 */
export default class EditorConflictController extends View {
  constructor(props, children) {
    super(props, children);
    autobind(this, "resolveAsCurrent", "revertConflictModifications", "dismissCurrent");

    this.layer = props.editor.addMarkerLayer({
      maintainHistory: true,
      persistent: false,
    });
    this.commandTarget = props.editor.getElement();
    this.conflictGeneration = 0;
    this.parsingConflicts = this.needsAsyncParsing();

    this.state = {
      conflicts: new Set(
        this.parsingConflicts
          ? []
          : Conflict.allFromEditor(props.editor, this.layer, props.isRebase),
      ),
      dismissedConflicts: new Set(),
    };

    this.subscriptions = new CompositeDisposable();

    this.updateMarkerCount();

    this.initialize();
  }

  didMount() {
    const buffer = this.props.editor.getBuffer();

    this.subscriptions.add(
      this.props.editor.onDidDestroy(() => this.releaseBufferProgress()),
      this.props.editor.onDidChangeGrammar(() => this.reparseConflicts()),
      buffer.onDidReload(() => {
        if (this.props.editor.getGrammar() !== lumine.grammars.nullGrammar) this.reparseConflicts();
      }),
      buffer.onDidStopChanging(() => {
        if (this.props.editor.getGrammar() !== lumine.grammars.nullGrammar) this.reparseConflicts();
      }),
      buffer.onDidSave(() => {
        if (this.props.editor.getGrammar() === lumine.grammars.nullGrammar) return;
        if (this.props.filePath && this.props.editor.getPath() !== this.props.filePath) return;
        this.props.resolutionProgress.markResolutionSelected(this.props.editor.getPath());
        this.reparseConflicts();
        this.props.refreshResolutionProgress(this.props.editor.getPath());
      }),
    );

    if (this.parsingConflicts) this.reparseConflicts();
    else this.scrollToFirstConflict();
  }

  render() {
    this.updateMarkerCount();

    return (
      <div>
        {this.state.conflicts.size > 0 && (
          <Commands registry={this.props.commands} target={this.commandTarget}>
            <Command
              command="git-panel:resolve-as-ours"
              isAvailable={() => !this.props.editor.isReadOnly()}
              callback={this.getResolverUsing([OURS])}
            />
            <Command
              command="git-panel:resolve-as-theirs"
              isAvailable={() => !this.props.editor.isReadOnly()}
              callback={this.getResolverUsing([THEIRS])}
            />
            <Command
              command="git-panel:resolve-as-base"
              isAvailable={() => !this.props.editor.isReadOnly()}
              callback={this.getResolverUsing([BASE])}
            />
            <Command
              command="git-panel:resolve-as-ours-then-theirs"
              isAvailable={() => !this.props.editor.isReadOnly()}
              callback={this.getResolverUsing([OURS, THEIRS])}
            />
            <Command
              command="git-panel:resolve-as-theirs-then-ours"
              isAvailable={() => !this.props.editor.isReadOnly()}
              callback={this.getResolverUsing([THEIRS, OURS])}
            />
            <Command
              command="git-panel:resolve-as-current"
              isAvailable={() => !this.props.editor.isReadOnly()}
              description="Resolve this conflict by keeping the side the cursor is in."
              callback={this.resolveAsCurrent}
            />
            <Command
              command="git-panel:revert-conflict-modifications"
              isAvailable={() => !this.props.editor.isReadOnly()}
              description="Put the conflict markers back as Git wrote them."
              description="Put the conflict markers back as Git wrote them."
              callback={this.revertConflictModifications}
            />
            <Command command="git-panel:dismiss-conflict" callback={this.dismissCurrent} />
          </Commands>
        )}
        {Array.from(this.state.conflicts)
          .filter((conflict) => !this.state.dismissedConflicts.has(conflict))
          .map((conflict) => (
            <ConflictController
              key={conflict.getKey()}
              editor={this.props.editor}
              conflict={conflict}
              resolveAsSequence={(sources) => this.resolveAsSequence(conflict, sources)}
              dismiss={() => this.dismissConflicts([conflict])}
            />
          ))}
      </div>
    );
  }

  willDestroy() {
    this.conflictGeneration++;
    this.parseAbort?.abort();
    this.subscriptions.dispose();
    this.releaseBufferProgress();
    this.layer.destroy();
  }

  didUpdate(prevProps) {
    if (prevProps.isRebase !== this.props.isRebase) {
      this.reparseConflicts();
    }
  }

  /*
   * Return an Array containing `Conflict` objects whose marked regions include any cursor position in the current
   * `TextEditor` and the `Sides` that contain a cursor within each.
   *
   * This method is written to have linear complexity with respect to the number of cursors and the number of
   * conflicts, to gracefully handle files with large numbers of both.
   */
  getCurrentConflicts() {
    const cursorPositions = this.props.editor.getCursorBufferPositions();
    cursorPositions.sort((a, b) => a.compare(b));
    const cursorIterator = cursorPositions[Symbol.iterator]();

    const conflictIterator = this.state.conflicts.keys();

    let currentCursor = cursorIterator.next();
    let currentConflict = conflictIterator.next();
    const activeConflicts = [];

    while (!currentCursor.done && !currentConflict.done) {
      // Advance currentCursor to the first cursor beyond the earliest conflict.
      const earliestConflictPosition = currentConflict.value.getRange().start;
      while (!currentCursor.done && currentCursor.value.isLessThan(earliestConflictPosition)) {
        currentCursor = cursorIterator.next();
      }

      // Advance currentConflict until the first conflict that begins at a position after the current cursor.
      // Compare each to the current cursor, and add it to activeConflicts if it contains it.
      while (
        !currentConflict.done &&
        !currentCursor.done &&
        currentConflict.value.getRange().start.compare(currentCursor.value) <= 0
      ) {
        if (currentConflict.value.includesPoint(currentCursor.value)) {
          // Hit; determine which sides of this conflict contain cursors.
          const conflict = currentConflict.value;
          const endPosition = conflict.getRange().end;
          const sides = new Set();
          while (!currentCursor.done && currentCursor.value.isLessThan(endPosition)) {
            const side = conflict.getSideContaining(currentCursor.value);
            if (side) {
              sides.add(side);
            }
            currentCursor = cursorIterator.next();
          }

          activeConflicts.push({ conflict, sides });
        }

        currentConflict = conflictIterator.next();
      }
    }

    return activeConflicts;
  }

  getResolverUsing(sequence) {
    return () => {
      this.getCurrentConflicts().forEach((match) =>
        this.resolveAsSequence(match.conflict, sequence),
      );
    };
  }

  resolveAsCurrent() {
    this.getCurrentConflicts().forEach((match) => {
      if (match.sides.size === 1) {
        const side = match.sides.keys().next().value;
        this.resolveAs(match.conflict, side.getSource());
      }
    });
  }

  revertConflictModifications() {
    if (this.props.editor.isReadOnly?.()) return false;
    this.getCurrentConflicts().forEach((match) => {
      match.sides.forEach((side) => {
        side.isModified() && side.revert();
        side.isBannerModified() && side.revertBanner();
      });
    });
  }

  dismissCurrent() {
    this.dismissConflicts(this.getCurrentConflicts().map((match) => match.conflict));
  }

  dismissConflicts(conflicts) {
    this.updateState((prevState) => {
      const dismissedConflicts = new Set(prevState.dismissedConflicts);
      conflicts.forEach((conflict) => dismissedConflicts.add(conflict));
      return { dismissedConflicts };
    });
  }

  resolveAsSequence(conflict, sources) {
    if (this.props.editor.isReadOnly?.()) return false;
    const [firstSide, ...restOfSides] = sources
      .map((source) => conflict.getSide(source))
      .filter((side) => side);

    if (!firstSide) {
      return false;
    }

    const textToAppend = joinSources(restOfSides.map((side) => side.getTextSnapshot()));

    this.props.editor.transact(() => {
      // Append text from all but the first Side to the first Side. Adjust the following DisplayMarker so that only that
      // Side's marker includes the appended text, not the next one.
      const appendedRange = firstSide.appendText(textToAppend);
      const nextMarker = conflict.markerAfter(firstSide.getPosition());
      if (nextMarker) {
        nextMarker.setTailBufferPosition(appendedRange.end);
      }

      this.innerResolveAs(conflict, firstSide.getSource());
    });
    return true;
  }

  resolveAs(conflict, source) {
    if (this.props.editor.isReadOnly?.()) return false;
    if (!conflict.getSide(source)) {
      return false;
    }
    this.props.editor.transact(() => {
      this.innerResolveAs(conflict, source);
    });
    return true;
  }

  innerResolveAs(conflict, source) {
    conflict.resolveAs(source);

    const chosenSide = conflict.getChosenSide();
    if (!chosenSide.isBannerModified()) {
      chosenSide.deleteBanner();
    }

    const separator = conflict.getSeparator();
    if (!separator.isModified()) {
      separator.delete();
    }

    conflict.getUnchosenSides().forEach((side) => {
      side.deleteBanner();
      side.delete();
    });

    this.updateMarkerCount();
  }

  scrollToFirstConflict() {
    let firstConflict = null;
    for (const conflict of this.state.conflicts) {
      if (firstConflict == null || firstConflict.getRange().compare(conflict.getRange()) > 0) {
        firstConflict = conflict;
      }
    }

    if (firstConflict) {
      this.props.editor.scrollToBufferPosition(firstConflict.getRange().start, { mode: "zone" });
    }
  }

  reparseConflicts() {
    const generation = ++this.conflictGeneration;
    this.parseAbort?.abort();
    if (this.needsAsyncParsing()) {
      this.parsingConflicts = true;
      const editor = this.props.editor,
        source = editor.getBuffer().getTextSnapshot(),
        grammar = editor.getGrammar();
      const layer = editor.addMarkerLayer({ maintainHistory: true, persistent: false });
      this.parseAbort = new AbortController();
      const isCurrent = () =>
        generation === this.conflictGeneration &&
        !this.destroyed &&
        !editor.isDestroyed() &&
        editor.getGrammar() === grammar &&
        editor.getBuffer().getTextSnapshot() === source;
      this.parsePromise = Conflict.allFromEditorAsync(editor, layer, this.props.isRebase, {
        signal: this.parseAbort.signal,
        isCurrent,
      })
        .then((conflicts) => {
          if (!isCurrent()) return;
          const previous = this.layer;
          this.layer = layer;
          this.parsingConflicts = false;
          this.updateState({ conflicts: new Set(conflicts), dismissedConflicts: new Set() });
          previous.destroy();
        })
        .catch((error) => {
          if (error.name !== "AbortError")
            lumine.notifications.addError("Could not analyze merge conflicts", {
              detail: error.message,
              dismissable: true,
            });
        })
        .finally(() => {
          if (layer !== this.layer) layer.destroy();
        });
      return this.parsePromise;
    }
    this.parsingConflicts = false;
    this.layer.clear();
    const newConflicts = new Set(
      Conflict.allFromEditor(this.props.editor, this.layer, this.props.isRebase),
    );
    this.updateState({ conflicts: newConflicts, dismissedConflicts: new Set() });
  }

  needsAsyncParsing() {
    if (this.props.editor.getGrammar?.() === lumine.grammars.nullGrammar) return false;
    const buffer = this.props.editor.getBuffer();
    return buffer.getLength() > 8 * 1024 * 1024 || buffer.getLineCount() > 100000;
  }

  releaseBufferProgress() {
    if (this.bufferProgressReleased) return;
    this.bufferProgressReleased = true;
    // The editor may already have moved to another path when Etch retires us.
    const filePath = this.props.filePath ?? this.props.editor.getPath();
    this.props.resolutionProgress.clearBuffer(filePath);
    this.props.refreshResolutionProgress(filePath);
  }

  updateMarkerCount() {
    if (this.props.editor.getGrammar?.() === lumine.grammars.nullGrammar) {
      this.releaseBufferProgress();
      return;
    }
    if (this.parsingConflicts) return;
    this.bufferProgressReleased = false;
    this.props.resolutionProgress.reportBufferMarkerCount(
      this.props.filePath ?? this.props.editor.getPath(),
      Array.from(this.state.conflicts, (c) => !c.isResolved()).filter((b) => b).length,
      { modified: this.props.editor.getFileState() !== "unmodified" },
    );
  }
}
