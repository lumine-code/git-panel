const path = require("path");

module.exports = {
  buildPatchURI(document) {
    const documentModule = require("./models/patch-document");
    const PatchDocument = documentModule.default || documentModule;
    return new PatchDocument({
      ...document,
      stagingStatus: document.kind === "staged-all" ? "staged" : document.stagingStatus,
    }).getURI();
  },
  buildPatch(service, snapshot, options = {}) {
    if (snapshot.files) {
      return service.buildMultiFilePatch(
        snapshot.files.map((file) => ({
          ...file,
          status: file.status === "typechange" ? "modified" : file.status,
          oldPath: file.oldPath == null ? null : path.normalize(file.oldPath),
          newPath: file.newPath == null ? null : path.normalize(file.newPath),
        })),
        options,
      );
    }
    const { filtered, removed } = service.filterDiff(snapshot.rawPatch || "");
    return service.buildMultiFilePatch(
      service.parseDiff(filtered).map((file) => ({
        ...file,
        oldPath: file.oldPath == null ? null : path.normalize(file.oldPath),
        newPath: file.newPath == null ? null : path.normalize(file.newPath),
      })),
      { ...options, preserveOriginal: true, removed },
    );
  },
};
