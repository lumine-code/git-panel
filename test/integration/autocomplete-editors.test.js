import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import {
  consumeAutocompleteWatchEditor,
  addAutocompleteEditor,
} from "../../lib/autocomplete-editors.js";

// The commit box is not a pane item, so autocomplete never watches it on its
// own; this holder hands it over through the `autocomplete.watch-editor`
// service. Editors and the service arrive in either order, and each side can
// go away first.
describe("lib/autocomplete-editors", () => {
  let registrations;
  let serviceDisposable;

  const watch = (editor, labels) => {
    const entry = { editor, labels, disposed: false };
    registrations.push(entry);
    return {
      dispose() {
        entry.disposed = true;
      },
    };
  };

  const buildEditor = () => lumine.workspace.buildTextEditor();

  beforeEach(() => {
    registrations = [];
    serviceDisposable = null;
  });

  afterEach(() => {
    serviceDisposable?.dispose();
  });

  it("watches an editor added after the service connected", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watch);
    const editor = buildEditor();

    const added = addAutocompleteEditor(editor);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    assert.ok(registrations[0].labels.includes("default"));
    added.dispose();
    assert.equal(registrations[0].disposed, true);
    editor.destroy();
  });

  it("replays an editor added before the service connected", () => {
    const editor = buildEditor();
    const added = addAutocompleteEditor(editor);
    assert.deepEqual(registrations, []);

    serviceDisposable = consumeAutocompleteWatchEditor(watch);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    added.dispose();
    editor.destroy();
  });

  it("drops its registrations when the service goes away, and replays on return", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watch);
    const editor = buildEditor();
    const added = addAutocompleteEditor(editor);

    serviceDisposable.dispose();
    assert.equal(registrations[0].disposed, true);

    serviceDisposable = consumeAutocompleteWatchEditor(watch);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[1].editor, editor);
    assert.equal(registrations[1].disposed, false);

    added.dispose();
    editor.destroy();
  });
});
