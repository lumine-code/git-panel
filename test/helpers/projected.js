// The renderer expands both per-marker and layer decorations before
// painting. Keep the actual marker handles so teardown remains observable.
export function projected(editor, type, className) {
  const result = [];
  const visible = editor.decorationManager.decorationPropertiesByMarkerForScreenRowRange(
    0,
    editor.getScreenLineCount(),
  );
  for (const [marker, decorations] of visible) {
    for (const properties of decorations) {
      if (
        (type == null || properties.type === type) &&
        properties.class?.split(" ").includes(className)
      )
        result.push({ marker, properties });
    }
  }
  return result;
}
