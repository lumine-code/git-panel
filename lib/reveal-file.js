const { Disposable } = require("lumine");

// Register the command before the Git UI loads. Each mounted list resolves
// its own target, including a context click within a multi-selection.
const lists = new WeakMap();

function bindStagingView(element, view) {
  lists.set(element, view);
  return new Disposable(() => lists.delete(element));
}

function registerRevealFile(commands, getTree) {
  return commands.add(".git-panel-StagingView", {
    "git-panel:reveal-file": {
      description: "Show the file in the project tree without opening it.",
      isAvailable: ({ target, currentTarget }) =>
        Boolean(getTree() && lists.get(currentTarget)?.getRevealPath(target)),
      async didDispatch({ target, currentTarget }) {
        const view = lists.get(currentTarget);
        const file = view?.getRevealPath(target);
        const tree = getTree();
        if (!tree || !file) return;
        const notifications = view.props.notificationManager ?? lumine.notifications;
        try {
          const result = await tree.revealPath(file, { show: true, navigation: true });
          if (view.destroyed || tree !== getTree()) return;
          if (result === "excluded")
            notifications.addInfo("The project tree hides this file.", { detail: file });
          if (result === "not-found")
            notifications.addInfo("File not found in the project tree.", { detail: file });
        } catch (error) {
          if (!view.destroyed && tree === getTree())
            notifications.addError("Unable to reveal file in the project tree.", {
              detail: error.message,
            });
        }
      },
    },
  });
}

module.exports = { bindStagingView, registerRevealFile };
