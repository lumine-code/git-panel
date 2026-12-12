const availability = require("../lib/command-availability");
const registerGlobalCommands = require("../lib/bootstrap-commands");

describe("Git Panel command availability", () => {
  let repository, status, entry, items, context, commands, loadRuntime;
  beforeEach(() => {
    repository = null;
    status = { initialized: true, head: null, counts: { staged: 0 } };
    items = [];
    context = { repository: null, editor: null, path: null };
    spyOn(lumine.repositories, "getActiveRepository").and.callFake(() => repository);
    spyOn(lumine.repositories, "getCommandContext").and.callFake(() => context);
    spyOn(lumine.workspace, "getPaneItems").and.callFake(() => items);
    spyOn(lumine.workspace, "getPaneItemForURI").and.callFake((uri) =>
      items.find((item) => item.getURI?.() === uri),
    );
    loadRuntime = jasmine.createSpy("load cold Git runtime");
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
    lumine.repositories.getActiveRepository.and.callThrough();
    lumine.repositories.getCommandContext.and.callThrough();
    lumine.workspace.getPaneItems.and.callThrough();
    lumine.workspace.getPaneItemForURI.and.callThrough();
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
    expect(commands["git-panel:initialize"]).toBeUndefined();
    expect(commands["git-panel:clone"]).toBeUndefined();
    expect(commands["git-panel:open-commit"].isAvailable({})).toBe(false);
    expect(commands["git-panel:toggle-commit-preview"].isAvailable({})).toBe(false);
    expect(commands["git-panel:close-all-diff-views"].isAvailable({})).toBe(false);
    expect(loadRuntime).not.toHaveBeenCalled();
  });

  it("checks committed history and staged changes without loading the panel", () => {
    registerRepository();
    expect(availability.hasHistory()).toBe(false);
    status.head = { oid: "commit" };
    expect(availability.hasHistory()).toBe(true);
    expect(availability.canPreviewCommit()).toBe(false);
    status.counts.staged = 1;
    expect(availability.canPreviewCommit()).toBe(true);
    expect(loadRuntime).not.toHaveBeenCalled();
  });

  it("allows closing existing patch views independently of active repository state", () => {
    items = [
      {
        getURI: () => "lumine-git://patch/staged-all?workdir=%2Fproject",
        isPatchItem: () => true,
        isEmpty: () => true,
      },
    ];
    expect(availability.hasPatchItems()).toBe(true);
    expect(availability.hasPatchItems({ empty: true })).toBe(true);
    expect(availability.canPreviewCommit()).toBe(false);
    registerRepository();
    expect(availability.canPreviewCommit()).toBe(true);
    repository.getWorkingDirectory = () => "/another-project";
    expect(availability.canPreviewCommit()).toBe(false);
    items = [
      { getURI: () => "lumine-git://patch/file?workdir=%2Fproject", getHydratedView: () => null },
    ];
    expect(availability.hasPatchItems()).toBe(false);
  });

  it("only looks up an exact preview when the stage is empty", () => {
    registerRepository();
    repository.getWorkingDirectory = () => "/project with # and %";
    const uri = "lumine-git://patch/staged-all?workdir=%2Fproject%20with%20%23%20and%20%25";
    items = [{ getURI: () => uri, getHydratedView: () => null }];
    status.counts.staged = 1;
    expect(availability.canPreviewCommit()).toBeTrue();
    expect(lumine.workspace.getPaneItemForURI).not.toHaveBeenCalled();
    status.counts.staged = 0;
    expect(availability.canPreviewCommit()).toBeTrue();
    expect(lumine.workspace.getPaneItemForURI).toHaveBeenCalledOnceWith(uri);
    expect(lumine.workspace.getPaneItems).not.toHaveBeenCalled();
    expect(loadRuntime).not.toHaveBeenCalled();
  });

  it("recognizes patch views without reading unrelated item URIs", () => {
    const getURI = jasmine.createSpy("unrelated URI");
    items = [
      { getURI },
      { getHydratedView: () => ({ isPatchItem: () => true, isEmpty: () => false }) },
    ];
    expect(availability.hasPatchItems()).toBeTrue();
    expect(availability.hasPatchItems({ empty: true })).toBeFalse();
    expect(getURI).not.toHaveBeenCalled();
  });

  it("requires the requested staged or unstaged state of the saved file", () => {
    registerRepository();
    context = { repository, editor: { isDestroyed: () => false }, path: "/project/file" };
    entry = { staged: false, unstaged: true };
    expect(availability.fileChanges("unstaged", {})).toBe(true);
    expect(availability.fileChanges("staged", {})).toBe(false);
    context.path = null;
    expect(availability.fileChanges("unstaged", {})).toBe(false);
  });

  it("captures the file line and pane at dispatch before invoking the lazy controller", () => {
    const pane = {};
    const editor = { getPath: () => "/project/file", getCursorBufferPosition: () => ({ row: 9 }) };
    context = { repository, editor, path: editor.getPath() };
    const invoke = jasmine.createSpy("invoke lazy Git controller");
    loadRuntime.and.returnValue({ invokeGitController: invoke });
    const event = { context: { documentPane: pane } };
    commands["git-panel:view-unstaged-changes-for-current-file"].didDispatch(event);

    expect(invoke).toHaveBeenCalledTimes(1);
    const [method, sourceEvent, request] = invoke.calls.mostRecent().args;
    expect(method).toBe("viewUnstagedChangesForCurrentFile");
    expect(sourceEvent).toBe(event);
    expect(request.editor).toBe(editor);
    expect(request.pane).toBe(pane);
    expect(request.path).toBe(editor.getPath());
    expect(request.line).toBe(10);
    expect(request.signal?.aborted).toBeFalse();
  });

  it("uses the same Core-selected backing file for notebook availability and diff requests", () => {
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
    const resolveForPath = spyOn(lumine.repositories, "getForPath").and.callFake((candidate) =>
      candidate === file ? repository : null,
    );
    lumine.repositories.getCommandContext.and.callThrough();

    expect(availability.fileChanges("unstaged", event)).toBeTrue();
    const request = availability.captureFileDiffRequest(
      event,
      lumine.workspace,
      lumine.repositories,
    );
    expect(request.editor).toBe(fileEditor);
    expect(request.repository).toBe(repository);
    expect(request.path).toBe(file);
    expect(request.pane).toBe(pane);
    expect(request.sourceItem).toBe(notebook);
    expect(lumine.repositories.getCommandContext.calls.allArgs()).toEqual([
      [event, { scope: "file" }],
      [event, { scope: "file" }],
    ]);
    expect(resolveForPath.calls.allArgs()).toEqual([[file], [file]]);

    const withoutBackingFile = { ...event, context: { embeddedEditor } };
    expect(availability.fileChanges("unstaged", withoutBackingFile)).toBeFalse();
    expect(
      availability.captureFileDiffRequest(
        withoutBackingFile,
        lumine.workspace,
        lumine.repositories,
      ),
    ).toBeNull();
  });
});
