const { Disposable } = require("lumine");

// Both services follow the commit editor. An editor or its provider may
// arrive first, and removing the latest provider restores the previous one.
function editorService(connect) {
  const editors = new Map();
  const providers = new Set();
  let current;

  function selectProvider() {
    const next = [...providers].at(-1)?.service;
    if (current === next) return;
    current = next;
    for (const [editor, subscription] of editors) {
      subscription?.dispose();
      editors.set(editor, current ? connect(current, editor) : null);
    }
  }

  return {
    consume(service) {
      const edge = { service };
      providers.add(edge);
      selectProvider();
      return new Disposable(() => {
        providers.delete(edge);
        selectProvider();
      });
    },
    add(editor) {
      editors.set(editor, current ? connect(current, editor) : null);
      return new Disposable(() => {
        editors.get(editor)?.dispose();
        editors.delete(editor);
      });
    },
  };
}

const labels = ["default", "git-panel-commit-message"];
const autocomplete = editorService((watch, editor) => watch(editor, labels));
const linter = editorService((register, editor) => register(editor));

exports.consumeAutocompleteWatchEditor = autocomplete.consume;
exports.addAutocompleteEditor = autocomplete.add;
exports.consumeLinterEditors = linter.consume;
exports.addLinterEditor = linter.add;
