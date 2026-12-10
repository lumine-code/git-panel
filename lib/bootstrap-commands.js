const {
  canPreviewCommit,
  captureFileDiffRequest,
  fileChanges,
  hasHistory,
  hasPatchItems,
} = require("./command-availability");

module.exports = function registerGlobalCommands(
  commands,
  getPackage,
  getTabTracker = () => getPackage().gitTabTracker,
) {
  const viewFileChanges = (method, event) => {
    const request = captureFileDiffRequest(event, lumine.workspace, lumine.repositories);
    return getPackage().invokeGitController(method, event, request);
  };
  return commands.add("lumine-workspace", {
    "git-panel:toggle-git-tab": () => getTabTracker().toggle(),
    "git-panel:toggle-focus": () => getTabTracker().toggleFocus(),
    "git-panel:toggle-commit-preview": {
      description: "Show what the staged changes would commit as, before committing.",
      isAvailable: canPreviewCommit,
      didDispatch: () => getPackage().invokeGitController("toggleCommitPreviewItem"),
    },
    "git-panel:show-waterfall-diagnostics": {
      description: "Open a timing report of the Git calls this window has made.",
      didDispatch: () => getPackage().invokeGitController("showWaterfallDiagnostics"),
    },
    "git-panel:show-cache-diagnostics": {
      description: "Report what the Git cache is holding and what it has missed.",
      didDispatch: () => getPackage().invokeGitController("showCacheDiagnostics"),
    },
    "git-panel:open-commit": {
      description: "Open a commit by the hash you type, and show what it changed.",
      isAvailable: hasHistory,
      didDispatch: () => getPackage().invokeGitController("openCommitDialog"),
    },
    "git-panel:view-unstaged-changes-for-current-file": {
      description: "Open the diff of what this file has that is not yet staged.",
      isAvailable: (event) => fileChanges("unstaged", event),
      didDispatch: (event) => viewFileChanges("viewUnstagedChangesForCurrentFile", event),
    },
    "git-panel:view-staged-changes-for-current-file": {
      description: "Open the diff of what this file has already staged.",
      isAvailable: (event) => fileChanges("staged", event),
      didDispatch: (event) => viewFileChanges("viewStagedChangesForCurrentFile", event),
    },
    "git-panel:close-all-diff-views": {
      description: "Close every diff tab this package has opened.",
      isAvailable: () => hasPatchItems(),
      didDispatch: () => getPackage().invokeGitController("destroyPatchPaneItems"),
    },
    "git-panel:close-empty-diff-views": {
      description: "Close the diff tabs whose file no longer has changes.",
      isAvailable: () => hasPatchItems({ empty: true }),
      didDispatch: () => getPackage().invokeGitController("destroyEmptyPatchPaneItems"),
    },
  });
};
