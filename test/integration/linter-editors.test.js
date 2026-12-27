import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { consumeLinterEditors, addLinterEditor } from "../../lib/editor-services.js";

// The commit box is not a pane item, so the linter never discovers it on its
// own; this holder hands it over through the `linter.editors` service. Editors
// and the service arrive in either order, and each side can go away first.
describe("commit editor linting", () => {
  let registrations;
  let serviceDisposable;

  const register = (editor) => {
    const entry = { editor, disposed: false };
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

  it("registers an editor added after the service connected", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();

    const added = addLinterEditor(editor);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    added.dispose();
    assert.equal(registrations[0].disposed, true);
    editor.destroy();
  });

  it("replays an editor added before the service connected", () => {
    const editor = buildEditor();
    const added = addLinterEditor(editor);
    assert.deepEqual(registrations, []);

    serviceDisposable = consumeLinterEditors(register);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    added.dispose();
    editor.destroy();
  });

  it("drops its registrations when the service goes away, and replays on return", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();
    const added = addLinterEditor(editor);

    serviceDisposable.dispose();
    assert.equal(registrations[0].disposed, true);

    serviceDisposable = consumeLinterEditors(register);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[1].editor, editor);
    assert.equal(registrations[1].disposed, false);

    added.dispose();
    editor.destroy();
  });
});
