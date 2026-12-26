const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const availability = require("../../lib/command-availability");
const registerGlobalCommands = require("../../lib/bootstrap-commands");

describe("Git Panel command availability", () => {
  let repository, status, entry, items, context, commands, loadRuntime;
  let originalCommandContext;
  beforeEach((t) => {
    repository = null;
    status = { initialized: true, head: null, counts: { staged: 0 } };
    items = [];
    context = { repository: null, editor: null, path: null };
    t.mock.method(lumine.repositories, "getActiveRepository", () => repository);
    originalCommandContext = lumine.repositories.getCommandContext;
    t.mock.method(lumine.repositories, "getCommandContext", () => context);
    t.mock.method(lumine.workspace, "getPaneItems", () => items);
    t.mock.method(lumine.workspace, "getPaneItemForURI", (uri) =>
      items.find((item) => item.getURI?.() === uri),
    );
    loadRuntime = t.mock.fn();
    registerGlobalCommands(
      {
        add(_selector, entries) {
          commands = entries;
        },
      },
      loadRuntime,
    );
  });
  afterEach(() => {
    lumine.repositories.getActiveRepository.mock?.restore();
    lumine.repositories.getCommandContext.mock?.restore();
    lumine.workspace.getPaneItems.mock?.restore();
    lumine.workspace.getPaneItemForURI.mock?.restore();
  });

  function registerRepository() {
    repository = {
      isDestroyed: () => false,
      getWorkingDirectory: () => "/project",
      getStatusSnapshot: () => status,
      getStatusEntry: () => entry,
    };
  }

  it("omits repository setup commands and disables operations without a repository", () => {
    assert.equal(commands["git-panel:initialize"], undefined);
    assert.equal(commands["git-panel:clone"], undefined);
    assert.equal(commands["git-panel:open-commit"].isAvailable({}), false);
    assert.equal(commands["git-panel:toggle-commit-preview"].isAvailable({}), false);
    assert.equal(commands["git-panel:close-all-diff-views"].isAvailable({}), false);
    assert.equal(loadRuntime.mock.callCount(), 0);
  });

  it("checks committed history and staged changes without loading the panel", () => {
    registerRepository();
    assert.equal(availability.hasHistory(), false);
    status.head = { oid: "commit" };
    assert.equal(availability.hasHistory(), true);
    assert.equal(availability.canPreviewCommit(), false);
    status.counts.staged = 1;
    assert.equal(availability.canPreviewCommit(), true);
    assert.equal(loadRuntime.mock.callCount(), 0);
  });

  it("allows closing existing patch views independently of active repository state", () => {
    items = [
      {
        getURI: () => "lumine-git://patch/staged-all?workdir=%2Fproject",
        isPatchItem: () => true,
        isEmpty: () => true,
      },
    ];
    assert.equal(availability.hasPatchItems(), true);
    assert.equal(availability.hasPatchItems({ empty: true }), true);
    assert.equal(availability.canPreviewCommit(), false);
    registerRepository();
    assert.equal(availability.canPreviewCommit(), true);
    repository.getWorkingDirectory = () => "/another-project";
    assert.equal(availability.canPreviewCommit(), false);
    items = [
      { getURI: () => "lumine-git://patch/file?workdir=%2Fproject", getHydratedView: () => null },
    ];
    assert.equal(availability.hasPatchItems(), false);
  });

  it("only looks up an exact preview when the stage is empty", () => {
    registerRepository();
    repository.getWorkingDirectory = () => "/project with # and %";
    const uri = "lumine-git://patch/staged-all?workdir=%2Fproject%20with%20%23%20and%20%25";
    items = [{ getURI: () => uri, getHydratedView: () => null }];
    status.counts.staged = 1;
    assert.equal(availability.canPreviewCommit(), true);
    assert.equal(lumine.workspace.getPaneItemForURI.mock.callCount(), 0);
    status.counts.staged = 0;
    assert.equal(availability.canPreviewCommit(), true);
    assert.deepEqual(
      lumine.workspace.getPaneItemForURI.mock.calls.map((call) => call.arguments),
      [[uri]],
    );
    assert.equal(lumine.workspace.getPaneItems.mock.callCount(), 0);
    assert.equal(loadRuntime.mock.callCount(), 0);
  });

  it("recognizes patch views without reading unrelated item URIs", (t) => {
    const getURI = t.mock.fn();
    items = [
      { getURI },
      { getHydratedView: () => ({ isPatchItem: () => true, isEmpty: () => false }) },
    ];
    assert.equal(availability.hasPatchItems(), true);
    assert.equal(availability.hasPatchItems({ empty: true }), false);
    assert.equal(getURI.mock.callCount(), 0);
  });

  it("requires the requested staged or unstaged state of the saved file", () => {
    registerRepository();
    context = { repository, editor: { isDestroyed: () => false }, path: "/project/file" };
    entry = { staged: false, unstaged: true };
    assert.equal(availability.fileChanges("unstaged", {}), true);
    assert.equal(availability.fileChanges("staged", {}), false);
    context.path = null;
    assert.equal(availability.fileChanges("unstaged", {}), false);
  });

  it("captures the file line and pane at dispatch before invoking the lazy controller", (t) => {
    const pane = {};
    const editor = { getPath: () => "/project/file", getCursorBufferPosition: () => ({ row: 9 }) };
    context = { repository, editor, path: editor.getPath() };
    const invoke = t.mock.fn();
    const mockResult = { invokeGitController: invoke };
    loadRuntime.mock.mockImplementation(() => mockResult);
    const event = { context: { documentPane: pane } };
    commands["git-panel:view-unstaged-changes-for-current-file"].didDispatch(event);

    assert.equal(invoke.mock.callCount(), 1);
    const [method, sourceEvent, request] = invoke.mock.calls.at(-1).arguments;
    assert.equal(method, "viewUnstagedChangesForCurrentFile");
    assert.equal(sourceEvent, event);
    assert.equal(request.editor, editor);
    assert.equal(request.pane, pane);
    assert.equal(request.path, editor.getPath());
    assert.equal(request.line, 10);
    assert.equal(request.signal?.aborted, false);
  });

  it("uses the same Core-selected backing file for notebook availability and diff requests", (t) => {
    registerRepository();
    entry = { unstaged: true };
    const pane = {};
    const notebook = {};
    const file = "/project/book.ipynb";
    const fileEditor = { getPath: () => file };
    const embeddedEditor = { getPath: () => "/project/cell.py" };
    const event = {
      target: { closest: () => ({ getModel: () => embeddedEditor }) },
      context: { documentPane: pane, documentItem: notebook, fileEditor, embeddedEditor },
    };
    const resolveForPath = t.mock.method(lumine.repositories, "getForPath", (candidate) =>
      candidate === file ? repository : null,
    );
    lumine.repositories.getCommandContext.mock.mockImplementation(originalCommandContext);

    assert.equal(availability.fileChanges("unstaged", event), true);
    const request = availability.captureFileDiffRequest(
      event,
      lumine.workspace,
      lumine.repositories,
    );
    assert.equal(request.editor, fileEditor);
    assert.equal(request.repository, repository);
    assert.equal(request.path, file);
    assert.equal(request.pane, pane);
    assert.equal(request.sourceItem, notebook);
    assert.deepEqual(
      lumine.repositories.getCommandContext.mock.calls.map((call) => call.arguments),
      [
        [event, { scope: "file" }],
        [event, { scope: "file" }],
      ],
    );
    assert.deepEqual(
      resolveForPath.mock.calls.map((call) => call.arguments),
      [[file], [file]],
    );

    const withoutBackingFile = { ...event, context: { embeddedEditor } };
    assert.equal(availability.fileChanges("unstaged", withoutBackingFile), false);
    assert.equal(
      availability.captureFileDiffRequest(
        withoutBackingFile,
        lumine.workspace,
        lumine.repositories,
      ),
      null,
    );
  });
});
