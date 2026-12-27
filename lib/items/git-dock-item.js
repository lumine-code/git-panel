const GIT_TAB_URI = "lumine-git://dock-item/git";

function createGitDockItem({ uri = GIT_TAB_URI, deserialized = {}, loading = true } = {}) {
  if (uri !== GIT_TAB_URI) throw new Error(`Invalid Git pane item URI: ${uri}`);

  const PaneItemHost = require("./pane-item-host");
  const { location, allowedLocations } = require("./dock-item-location");
  return PaneItemHost.create("git", {
    title: "Git",
    iconName: "git-panel-logo",
    loadingMessage: loading ? "Loading repository…" : null,
    defaultLocation: location,
    allowedLocations,
    uri,
    hydrationProps: deserialized,
    serializeFallback: () => ({ deserializer: "GitDockItem", uri }),
    copyable: false,
    singletonKey: "git-panel:git",
  });
}

module.exports = { createGitDockItem, GIT_TAB_URI };
