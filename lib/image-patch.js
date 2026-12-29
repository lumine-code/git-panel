import path from "node:path";

const imageTypes = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".avif", "image/avif"],
]);

export function imageMimeTypeForPath(filePath) {
  return imageTypes.get(path.extname(filePath).toLowerCase()) || null;
}

export function imageMimeType(file) {
  if (!file.isPresent() || !file.isRegularFile() || !file.getPath()) return null;
  return imageMimeTypeForPath(file.getPath());
}

export function hasImagePatch(filePatch) {
  return Boolean(imageMimeType(filePatch.getOldFile()) || imageMimeType(filePatch.getNewFile()));
}

export function imageEndpoints(document, commit, filePatch) {
  if (document.kind === "commit") {
    const revision = commit?.getSha() || document.sha;
    return {
      old: { endpoint: { type: "commit", revision: `${revision}^1` }, label: "Parent" },
      new: { endpoint: { type: "commit", revision }, label: "Commit" },
    };
  }
  if ((filePatch?.stagingStatus ?? document.stagingStatus) === "staged") {
    return {
      old: { endpoint: { type: "commit", revision: "HEAD" }, label: "HEAD" },
      new: { endpoint: { type: "index" }, label: "Index" },
    };
  }
  return {
    old: { endpoint: { type: "index" }, label: "Index" },
    new: { endpoint: { type: "worktree" }, label: "Working Tree" },
  };
}
