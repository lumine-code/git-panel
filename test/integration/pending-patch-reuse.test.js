import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import { isCloseTo } from "../helpers/is-close-to.js";

import { createRequire } from "node:module";
import path from "path";
import { Emitter } from "lumine";
import GitPackage from "../../lib/git-package.js";
import PatchItem from "../../lib/items/patch-item.js";
import PatchDocument from "../../lib/models/patch-document.js";
import Commit from "../../lib/models/commit.js";
import PaneItem from "../../lib/lumine/pane-item.js";
import {
  buildFilePatch,
  buildMultiFilePatch,
  buildSelectionPatch,
} from "../../lib/models/patch/index.js";
import StagingView from "../../lib/views/staging-view.js";
import { h, flushViews } from "../helpers/etch.js";

const require = createRequire(import.meta.url);

const navigationAdapter = require("../../lib/navigation-adapter");

describe("pending patch pane item reuse", () => {
  let registration, emitter, repository, pool, pane, factory, readPatch;
  let patches, deferredReads, openedPromises, stylesheet, repositories, leases, commits;
  let surfaceDocument, readyGates;
  const workingDirectory = path.join(import.meta.dirname, "pending-patch-workdir");

  const uriFor = (relPath, stagingStatus = "unstaged", workdir = workingDirectory) =>
    PatchDocument.file(workdir, relPath, stagingStatus).getURI();

  const readKey = (relPath, staged, workdir = workingDirectory) =>
    `${workdir === workingDirectory ? "" : `${workdir}|`}${staged ? "staged" : "unstaged"}:${relPath}`;

  function patchFor(relPath, staged = false, workdir = workingDirectory) {
    const key = readKey(relPath, staged, workdir);
    if (!patches.has(key)) {
      patches.set(
        key,
        buildFilePatch([
          {
            oldPath: relPath,
            newPath: relPath,
            status: "modified",
            oldMode: "100644",
            newMode: "100644",
            hunks: [
              {
                oldStartLine: 1,
                oldLineCount: 2,
                newStartLine: 1,
                newLineCount: 2,
                heading: "",
                lines: [" keep", `-before ${key}`, `+after ${key}`],
              },
            ],
          },
        ]),
      );
    }
    return patches.get(key);
  }

  function deferRead(relPath, staged = false, workdir = workingDirectory) {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const gate = { promise, resolve, reject, relPath, staged, workdir };
    deferredReads.set(readKey(relPath, staged, workdir), gate);
    return gate;
  }

  function multiPatchFor(workdir) {
    const key = `${workdir}|staged-all`;
    if (!patches.has(key)) {
      const source = patchFor("all-one.txt", true, workdir);
      const other = patchFor("all-two.txt", true, workdir);
      const raw = [source, other].map((patch) => {
        const file = patch.getFilePatches()[0];
        const relPath = file.getPath();
        return {
          oldPath: relPath,
          newPath: relPath,
          status: "modified",
          oldMode: "100644",
          newMode: "100644",
          hunks: [
            {
              oldStartLine: 1,
              oldLineCount: 2,
              newStartLine: 1,
              newLineCount: 2,
              heading: "",
              lines: [
                " keep",
                `-before all ${workdir}:${relPath}`,
                `+after all ${workdir}:${relPath}`,
              ],
            },
          ],
        };
      });
      patches.set(key, buildMultiFilePatch(raw));
    }
    return patches.get(key);
  }

  function commitFor(workdir, sha) {
    const key = `${workdir}|commit:${sha}`;
    if (!commits.has(key)) {
      const commit = new Commit({
        sha,
        author: {
          getEmail: () => "author@example.com",
          getFullName: () => "Author",
          getAvatarUrl: () => null,
        },
        authorDate: 1,
        messageSubject: `Subject ${sha}`,
        messageBody: "",
      });
      commit.setMultiFileDiff(multiPatchFor(workdir).clone());
      commits.set(key, commit);
    }
    return commits.get(key);
  }

  function repositoryFor(t, workdir) {
    if (repositories.has(workdir)) return repositories.get(workdir);
    const events = workdir === workingDirectory ? emitter : new Emitter();
    const next = {
      events,
      isLoading: () => false,
      getWorkingDirectoryPath: () => workdir,
      onDidUpdate: (callback) => events.on("did-update", callback),
      getFilePatchForPath:
        workdir === workingDirectory
          ? readPatch
          : t.mock.fn(
              (relPath, { staged }) =>
                deferredReads.get(readKey(relPath, staged, workdir))?.promise ??
                patchFor(relPath, staged, workdir),
            ),
      getSelectedChangesPatch(entries) {
        const key = JSON.stringify(entries);
        if (!patches.has(key)) {
          patches.set(
            key,
            buildSelectionPatch(
              entries.map(({ relPath, stagingStatus }) => ({
                stagingStatus,
                diffs: [
                  {
                    oldPath: relPath,
                    newPath: relPath,
                    oldMode: "100644",
                    newMode: "100644",
                    status: "modified",
                    hunks: [
                      {
                        oldStartLine: 1,
                        oldLineCount: 1,
                        newStartLine: 1,
                        newLineCount: 1,
                        heading: "",
                        lines: ["-before " + stagingStatus, "+after " + stagingStatus],
                      },
                    ],
                  },
                ],
              })),
            ),
          );
        }
        return patches.get(key);
      },
      getStagedChangesPatch: t.mock.fn(() => multiPatchFor(workdir)),
      getCommit: t.mock.fn((sha) => commitFor(workdir, sha)),
      getCurrentBranch: () => ({ getName: () => "main" }),
      getRemoteForBranch: () => ({ isGithubRepo: () => false }),
      isCommitPushed: () => false,
      isPartiallyStaged: () => false,
      hasDiscardHistory: () => false,
      applyPatchToIndex: t.mock.fn(async () => {}),
      stageFiles: t.mock.fn(async () => {}),
      unstageFiles: t.mock.fn(async () => {}),
    };
    repositories.set(workdir, next);
    return next;
  }

  function longPatchFor(relPath) {
    const key = readKey(relPath, false);
    const patch = buildFilePatch(
      [
        {
          oldPath: relPath,
          newPath: relPath,
          status: "modified",
          oldMode: "100644",
          newMode: "100644",
          hunks: [0, 1].map((section) => ({
            oldStartLine: section * 200 + 1,
            oldLineCount: 60,
            newStartLine: section * 200 + 1,
            newLineCount: 60,
            heading: `section ${section}`,
            lines: Array.from({ length: 60 }, (_, row) => [
              `-before ${key} ${section}:${row} ${"long before words ".repeat(12)}`,
              `+after ${key} ${section}:${row} ${"long after words ".repeat(12)}`,
            ]).flat(),
          })),
        },
      ],
      { largeDiffThreshold: Infinity },
    );
    patches.set(key, patch);
    return patch;
  }

  function open(uri, options = {}) {
    const promise = lumine.workspace.open(uri, { pending: true, ...options });
    openedPromises.push(promise);
    promise.catch(() => {});
    return promise;
  }

  async function waitForRead(relPath, staged = false) {
    for (let tick = 0; tick < 10000; tick++) {
      if (
        globalThis
          .callArgs(readPatch)
          .some(([readPath, options]) => readPath === relPath && options.staged === staged)
      )
        return;
      await Promise.resolve();
    }
    throw new Error(`The pending preview did not request ${readKey(relPath, staged)}`);
  }

  async function initialItem(relPath = "one.txt") {
    const item = await open(uriFor(relPath));
    await flushViews(() => {});
    await item.getPatchLoadedPromise();
    return item;
  }

  async function settleEditors(item) {
    for (let pass = 0; pass < 4; pass++) {
      await flushViews(() => {});
      const elements = Array.from(item.getElement().querySelectorAll("lumine-text-editor"));
      const updates = elements.map((element) => element.getNextUpdatePromise());
      for (const element of elements) element.getComponent().scheduleUpdate();
      await Promise.all(updates);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }

  beforeEach((t) => {
    lumine.config.set("core.allowPendingPaneItems", true);
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    pane = lumine.workspace.getCenter().getActivePane();
    emitter = new Emitter();
    patches = new Map();
    deferredReads = new Map();
    repositories = new Map();
    leases = [];
    commits = new Map();
    readyGates = new Map();
    surfaceDocument = t.mock.fn();
    openedPromises = [];
    stylesheet = null;
    readPatch = t.mock.fn((relPath, { staged }) => {
      return deferredReads.get(readKey(relPath, staged))?.promise ?? patchFor(relPath, staged);
    });
    repository = repositoryFor(t, workingDirectory);
    pool = {
      retain: t.mock.fn((directory) => {
        const lease = {
          directory,
          context: { getRepository: () => repositoryFor(t, directory) },
          ready: readyGates.get(directory)?.promise ?? Promise.resolve(),
          dispose: t.mock.fn(),
        };
        leases.push(lease);
        return lease;
      }),
      onDidChangePoolContexts: () => ({ dispose() {} }),
    };
    factory = t.mock.fn((options) =>
      GitPackage.prototype.createPatchPaneItem.call({ controller: null }, options),
    );
    registration = new PaneItem({
      workspace: lumine.workspace,
      uriPattern: PatchDocument.uriPattern,
      createPaneItem: factory,
      canReusePendingItem: (view, { document }) => view.canReusePendingItem(document),
      reusePendingItem: (view, { document }, options) => view.reusePendingItem(document, options),
      children: ({ itemHolder, params, deserialized }) =>
        h(PatchItem, {
          ref: itemHolder.setter,
          workdirContextPool: pool,
          document: params.document,
          ...deserialized,
          workspace: lumine.workspace,
          commands: lumine.commands,
          keymaps: lumine.keymaps,
          config: lumine.config,
          tooltips: lumine.tooltips,
          surfaceDocument,
        }),
    });
  });

  afterEach(async () => {
    for (const gate of deferredReads.values())
      gate.resolve(patchFor(gate.relPath, gate.staged, gate.workdir));
    for (const gate of readyGates.values()) gate.resolve();
    await Promise.allSettled(openedPromises);
    await registration?.destroy();
    for (const patch of patches.values()) patch.dispose();
    for (const commit of commits.values()) commit.dispose();
    for (const repo of repositories.values()) repo.events.dispose();
    stylesheet?.dispose();
  });

  it("opens a multi-selection from both commands in the same reusable preview", async () => {
    const shared = "both.txt";
    const staging = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: workingDirectory,
      unstagedChanges: [{ filePath: shared, status: "modified" }],
      stagedChanges: [{ filePath: shared, status: "modified" }],
    });
    globalThis.attachToDOM(staging.element);
    try {
      const item = await initialItem();
      const root = staging.refRoot.get();
      root.focus();
      await staging.selectAll();
      for (const command of ["git-panel:show-diff-view", "git-panel:focus-diff-view"]) {
        assert.equal(lumine.commands.canDispatch(root, command), true);
        await lumine.commands.dispatch(root, command);
        await flushViews(() => {});
        assert.deepEqual(pane.getItems(), [item]);
        assert.equal(pane.getPendingItem(), item);
        assert.equal(item.getURI(), staging.selectedDocument().getURI());
        assert.equal(item.getHydratedView().getDocument().kind, "selection");
        if (command === "git-panel:show-diff-view") assert.equal(document.activeElement, root);
        else
          assert.equal(
            item.getHydratedView().refEditor.get().getElement().contains(document.activeElement),
            true,
          );
      }
      const controller = item.getHydratedView().refPatchController.get();
      const [working, indexed] = controller.props.multiFilePatch.getFilePatches();
      const view = controller.refView.get();
      await view.changePatchRenderStatus(working, false);
      assert.equal(working.getRenderStatus().isVisible(), false);
      assert.equal(indexed.getRenderStatus().isVisible(), true);
      const rows = new Set(indexed.getHunks()[0].getBufferRows());
      assert.equal(controller.statusForRows(rows), "staged");
      const copy = item.copy();
      try {
        await flushViews(() => {});
        assert.equal(copy.getURI(), item.getURI());
        const files = copy
          .getHydratedView()
          .refPatchController.get()
          .props.multiFilePatch.getFilePatches();
        assert.deepEqual(
          files.map((file) => file.stagingStatus),
          ["unstaged", "staged"],
        );
        assert.deepEqual(
          files.map((file) => file.getRenderStatus().isVisible()),
          [false, true],
        );
      } finally {
        copy.destroy();
      }
      const applied = [];
      repository.applyPatchToIndex.mock.mockImplementation(async (patch) =>
        applied.push(patch.toString()),
      );
      await controller.toggleRows(rows, "hunk");
      assert.equal(applied.length, 1);
      assert.ok(applied[0].includes("+before staged"));
      assert.ok(applied[0].includes("-after staged"));
      assert.equal(await open(uriFor("again.txt")), item);
    } finally {
      await staging.destroy();
    }
  });

  it("extends the same tab on its header, including the layout buttons, without splitting", async (t) => {
    const item = await initialItem("one.txt");
    const patch = item.getHydratedView();
    const controller = patch.refPatchController.get();
    const buffer = controller.props.multiFilePatch.getBuffer();
    const staging = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: workingDirectory,
      unstagedChanges: ["one.txt", "two.txt"].map((filePath) => ({ filePath, status: "modified" })),
      stagedChanges: [{ filePath: "one.txt", status: "modified" }],
    });
    globalThis.attachToDOM(staging.element);
    const header = item.getElement().querySelector(".git-panel-ChangesView-header");
    const changed = t.mock.fn();
    item.onDidChangeURI(changed);
    async function drop(change, target) {
      const row = staging.listElementsByItem.get(change);
      const options = {
        bubbles: true,
        cancelable: true,
        dataTransfer: new DataTransfer(),
        clientY: 1,
      };
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      row.dispatchEvent(new DragEvent("dragstart", options));
      target.dispatchEvent(new DragEvent("dragover", options));
      assert.equal(header.classList.contains("is-drop-target"), true);
      assert.equal(lumine.workspaceDrops.overlay.classList.contains("visible"), false);
      target.dispatchEvent(new DragEvent("drop", options));
      row.dispatchEvent(new DragEvent("dragend", options));
      await flushViews(() => patch.editQueue?.pending);
      assert.equal(header.classList.contains("is-drop-target"), false);
    }

    try {
      const [one, two] = staging.props.unstagedChanges;
      const [indexed] = staging.props.stagedChanges;
      await drop(one, header);
      assert.equal(changed.mock.callCount(), 0);
      assert.equal(pane.getPendingItem(), item);
      // Other file drags keep the ordinary pane drop target, even on the bar.
      const transfer = new DataTransfer();
      lumine.workspaceDrops.write(transfer, {
        kind: "paths",
        source: { windowId: lumine.window.getId() },
        items: [{ type: "file", path: uriFor("other.txt") }],
      });
      header.dispatchEvent(
        new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
      assert.equal(header.classList.contains("is-drop-target"), false);
      assert.equal(lumine.workspaceDrops.overlay.classList.contains("visible"), true);
      header.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: transfer }));
      await drop(two, header.querySelector("h3"));
      assert.ok(!pane.getPendingItem());
      assert.ok(!pane.itemForURI(uriFor("one.txt")));
      assert.equal(changed.mock.callCount(), 1);
      const view = controller.refView.get();
      const first = controller.props.multiFilePatch.getFilePatches()[0];
      await view.changePatchRenderStatus(first, false);
      await controller.setDiffView("side-by-side");
      await settleEditors(item);
      await staging.selectAll();
      await drop(indexed, header.querySelector("button"));
      await flushViews(() => registration.update({ ...registration.props }));
      assert.equal(changed.mock.callCount(), 2);
      assert.equal(item.getURI(), staging.selectedDocument().getURI());
      assert.equal(item.serialize().uri, item.getURI());
      assert.equal(item.getTitle(), "Selected Changes (2)");
      assert.equal(pane.itemForURI(item.getURI()), item);
      assert.deepEqual(pane.getItems(), [item]);
      assert.deepEqual(pane.getContainer().getPanes(), [pane]);
      assert.equal(patch.refPatchController.get(), controller);
      assert.equal(controller.props.multiFilePatch.getBuffer(), buffer);
      assert.equal(controller.getDiffView(), "side-by-side");
      assert.deepEqual(
        controller.props.multiFilePatch
          .getFilePatches()
          .map((file) => file.getRenderStatus().isVisible()),
        [false, true, true],
      );
      assert.equal(repository.stageFiles.mock.callCount(), 0);
      assert.equal(repository.unstageFiles.mock.callCount(), 0);
    } finally {
      await staging.destroy();
    }
  });

  it("updates the file and side counts on refresh while the selection URI remains stable", async (t) => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const entries = [
      { relPath: "one.txt", stagingStatus: "unstaged" },
      { relPath: "two.txt", stagingStatus: "unstaged" },
      { relPath: "one.txt", stagingStatus: "staged" },
    ];
    const uri = PatchDocument.selection(workingDirectory, entries).getURI();
    const get = repository.getSelectedChangesPatch.bind(repository);
    let active = entries;
    t.mock.method(repository, "getSelectedChangesPatch", () => get(active));
    const item = await open(uri);
    await item.getPatchLoadedPromise();
    const counter = () =>
      item.getElement().querySelector(".git-panel-ChangesView-counts").textContent;
    assert.equal(item.getTitle(), "Selected Changes (2)");
    assert.ok(counter().includes("1 Staged"));
    const counts = item.getElement().querySelector(".git-panel-ChangesView-counts");
    assert.equal(getComputedStyle(counts.firstElementChild, "::before").content, "none");
    assert.equal(getComputedStyle(counts.lastElementChild, "::before").content, '"·"');
    const titles = t.mock.fn();
    item.onDidChangeTitle(titles);
    for (const remaining of [entries.slice(0, 2), entries.slice(0, 1), [], entries]) {
      active = remaining;
      emitter.emit("did-update");
      await flushViews(() => {});
      const count = new Set(active.map((entry) => entry.relPath)).size;
      assert.equal(item.getTitle(), "Selected Changes (" + count + ")");
      assert.ok(counter().includes((active.includes(entries[2]) ? "1" : "0") + " Staged"));
      assert.equal(item.getURI(), uri);
      assert.equal(item.serialize().uri, uri);
    }
    assert.equal(titles.mock.callCount(), 3);
  });

  it("removes one path and status at a time without touching Git and returns to a file", async () => {
    const selection = PatchDocument.selection(workingDirectory, [
      { relPath: "one.txt", stagingStatus: "unstaged" },
      { relPath: "two.txt", stagingStatus: "unstaged" },
      { relPath: "one.txt", stagingStatus: "staged" },
    ]);
    const item = await open(selection.getURI());
    await item.getPatchLoadedPromise();
    const patch = item.getHydratedView();
    const controller = patch.refPatchController.get();
    const buttons = () => item.getElement().querySelectorAll(".git-panel-removePatch");
    const counts = () =>
      item.getElement().querySelector(".git-panel-ChangesView-counts").textContent;
    assert.ok(counts().includes("2 Unstaged"));
    assert.ok(counts().includes("1 Staged"));
    assert.equal(buttons().length, 3);
    buttons()[0].click();
    await flushViews(() => patch.editQueue?.pending);
    assert.deepEqual(patch.getDocument().entries, selection.entries.slice(1));
    assert.ok(counts().includes("1 Unstaged"));
    assert.equal(buttons().length, 2);
    await controller.setDiffView("side-by-side");
    await settleEditors(item);
    buttons()[0].click();
    await flushViews(() => patch.editQueue?.pending);
    assert.deepEqual(pane.getItems(), [item]);
    assert.equal(item.serialize().uri, uriFor("one.txt", "staged"));
    assert.equal(controller.getDiffView(), "side-by-side");
    assert.equal(buttons().length, 0);
    assert.equal(repository.stageFiles.mock.callCount(), 0);
    assert.equal(repository.unstageFiles.mock.callCount(), 0);
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
  });

  it("reuses a remaining file already open in the same pane when removing an entry", async () => {
    const single = await open(uriFor("one.txt"), { pending: false });
    await single.getPatchLoadedPromise();
    const selection = PatchDocument.selection(workingDirectory, [
      { relPath: "one.txt", stagingStatus: "unstaged" },
      { relPath: "two.txt", stagingStatus: "staged" },
    ]);
    const combined = await open(selection.getURI(), { pending: false });
    await combined.getPatchLoadedPromise();
    await combined.getHydratedView().removePatch("staged:two.txt");
    assert.equal(pane.getActiveItem(), single);
    assert.deepEqual(pane.getItems(), [single]);
    assert.equal(combined.isDestroyed(), true);
  });

  it("queues additions to a permanent tab and keeps the previous diff on failure", async (t) => {
    const item = await initialItem();
    item.terminatePendingState();
    const view = item.getHydratedView();
    const add = (name) =>
      view.appendPatches(PatchDocument.file(workingDirectory, name, "staged"), pane);
    const warning = t.mock.method(lumine.notifications, "addError", () => {});
    const read = repository.getSelectedChangesPatch.bind(repository);
    t.mock.method(repository, "getSelectedChangesPatch", async (entries) => {
      if (entries.some((entry) => entry.relPath === "broken.txt"))
        throw new Error("Cannot read changes");
      return read(entries);
    });
    await Promise.all([add("two.txt"), add("three.txt")]);
    assert.deepEqual(
      view.getDocument().entries.map((entry) => entry.relPath),
      ["one.txt", "two.txt", "three.txt"],
    );
    const uri = item.getURI();
    const patch = view.refPatchController.get().props.multiFilePatch;
    await add("broken.txt");
    assert.equal(warning.mock.callCount(), 1);
    assert.equal(item.getURI(), uri);
    assert.equal(view.refPatchController.get().props.multiFilePatch, patch);
    await add("four.txt");
    assert.equal(view.getDocument().entries.length, 4);
    assert.deepEqual(pane.getItems(), [item]);
  });

  it("drops a permanent combined diff into a single adjacent split", async (t) => {
    const shared = path.join("nested", "a #1.txt");
    const staging = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: workingDirectory,
      unstagedChanges: [{ filePath: shared, status: "modified" }],
      stagedChanges: [shared, "two.txt"].map((filePath) => ({ filePath, status: "modified" })),
    });
    globalThis.attachToDOM(staging.element);
    const destination = pane.getElement().querySelector(":scope > .item-views");
    const getBoundingClientRectResult = {
      left: 0,
      top: 0,
      width: 120,
      height: 90,
    };
    t.mock.method(destination, "getBoundingClientRect", () => getBoundingClientRectResult);
    async function drop(item, clientX, expectedURI) {
      const row = staging.listElementsByItem.get(item);
      assert.equal(row.draggable, true);
      const dataTransfer = new DataTransfer();
      const options = { bubbles: true, cancelable: true, dataTransfer, clientX, clientY: 45 };
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      assert.equal(row.dispatchEvent(new DragEvent("dragstart", options)), true);
      assert.equal(destination.dispatchEvent(new DragEvent("dragover", options)), false);
      assert.equal(destination.dispatchEvent(new DragEvent("drop", options)), false);
      row.dispatchEvent(new DragEvent("dragend", options));
      await globalThis.conditionPromise(
        () => lumine.workspace.getActivePaneItem()?.getURI?.() === expectedURI,
        "the dropped patch to become active",
      );
      await flushViews(() => {});
    }

    try {
      await drop(staging.props.unstagedChanges[0], 60, uriFor(shared));
      const unstaged = pane.getActiveItem();
      await unstaged.getPatchLoadedPromise();
      assert.equal(unstaged.getHydratedView().getStagingStatus(), "unstaged");
      assert.ok(!pane.getPendingItem());

      await staging.selectAll();
      const selection = PatchDocument.selection(workingDirectory, [
        { relPath: shared, stagingStatus: "unstaged" },
        { relPath: shared, stagingStatus: "staged" },
        { relPath: "two.txt", stagingStatus: "staged" },
      ]);
      await drop(staging.props.unstagedChanges[0], 110, selection.getURI());
      const split = lumine.workspace.getCenter().getActivePane();
      assert.notEqual(split, pane);
      assert.equal(pane.getContainer().getPanes().length, 2);
      assert.deepEqual(pane.getItems(), [unstaged]);
      assert.ok(!split.getPendingItem());
      assert.deepEqual(
        split.getItems().map((item) => item.getURI()),
        [selection.getURI()],
      );
      const combined = split.getActiveItem();
      await combined.getPatchLoadedPromise();
      assert.equal(combined.serialize().uri, selection.getURI());
      const controller = combined.getHydratedView().refPatchController.get();
      const files = controller.props.multiFilePatch.getFilePatches();
      assert.deepEqual(
        files.map((file) => file.getKey()),
        ["unstaged:" + shared, "staged:" + shared, "staged:two.txt"],
      );
      const view = controller.refView.get();
      for (const layout of ["unified", "side-by-side"]) {
        await controller.setDiffView(layout);
        await settleEditors(combined);
        const headers = [
          ...combined.getElement().querySelectorAll(".git-panel-FilePatchView-header"),
        ];
        assert.deepEqual(
          headers.map(
            (header) => header.querySelector(".git-panel-FilePatchHeaderView-stage").textContent,
          ),
          ["Unstaged", "Staged", "Staged"],
        );
        assert.equal(headers[0].querySelector(".icon-move-down").title, "Stage File");
        assert.equal(headers[1].querySelector(".icon-move-up").title, "Unstage File");
        for (const header of headers) {
          for (const action of header.querySelectorAll(".git-panel-DiffHeaderButton")) {
            assert.equal(action.textContent, "");
            assert.ok(action.getAttribute("aria-label"));
          }
        }
        assert.equal(new Set(view.getNavigationHeaders().map((header) => header.id)).size, 3);
      }
      const rows = new Set(files.flatMap((file) => file.getHunks()[0].getBufferRows()));
      await controller.toggleRows(rows, "line");
      await flushViews(() => {});
      const headers = combined.getElement().querySelectorAll(".git-panel-HunkHeaderView");
      assert.equal(headers.length, 3);
      for (const header of headers) {
        assert.equal(header.querySelector(".git-panel-HunkHeaderView-stageButton").disabled, true);
        assert.equal(
          header.querySelector(".git-panel-HunkHeaderView-discardButton").disabled,
          true,
        );
        assert.equal(header.querySelector(".git-panel-HunkHeaderView-copyButton").disabled, false);
      }
      assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
      assert.equal(
        controller.statusForRows(new Set(files[0].getHunks()[0].getBufferRows())),
        "unstaged",
      );
      assert.equal(
        controller.statusForRows(new Set(files[1].getHunks()[0].getBufferRows())),
        "staged",
      );
      await controller.toggleFile(files[1]);
      assert.deepEqual(globalThis.callArgs(repository.unstageFiles), [[[shared]]]);
      assert.equal(repository.stageFiles.mock.callCount(), 0);
      assert.equal(staging.state.selection.getSelectedCount(), 3);
    } finally {
      await staging.destroy();
    }
  });

  it("keeps the host, view and editor while publishing the new path, stage and URI", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const buffer = editor.getBuffer();
    const nextPath = path.join("nested", "two.txt");
    const nextURI = uriFor(nextPath, "staged");
    const changedURI = t.mock.fn();
    const changedTitle = t.mock.fn();
    item.onDidChangeURI(changedURI);
    item.onDidChangeTitle(changedTitle);

    assert.equal(await open(nextURI), item);
    await flushViews(() => {});

    assert.equal(factory.mock.callCount(), 1);
    assert.equal(item.getHydratedView(), view);
    assert.equal(view.refEditor.get(), editor);
    assert.equal(editor.getBuffer(), buffer);
    assert.ok(editor.getText().includes(`after staged:${nextPath}`));
    assert.equal(view.getFilePath(), nextPath);
    assert.equal(view.getStagingStatus(), "staged");
    assert.equal(item.getURI(), nextURI);
    assert.equal(item.getTitle(), `Staged Changes: ${nextPath}`);
    assert.deepEqual(item.serialize(), { deserializer: "PatchPaneItem", uri: nextURI });
    assert.equal(changedURI.mock.callCount(), 1);
    assert.equal(changedTitle.mock.callCount(), 2);
    assert.equal(pane.itemForURI(nextURI), item);
    assert.ok(!pane.itemForURI(uriFor("one.txt")));
    assert.equal(lumine.workspace.getPaneItemForURI(nextURI), item);
    assert.equal(lumine.workspace.getPaneItemForURI(uriFor("one.txt")), undefined);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(pool.retain.mock.callCount(), 1);

    await flushViews(() => registration.update({ ...registration.props }));
    assert.equal(view.getFilePath(), nextPath);
    const copy = item.copy();
    await flushViews(() => {});
    assert.equal(copy.getURI(), nextURI);
    assert.equal(copy.serialize().uri, nextURI);
    assert.equal(copy.getHydratedView().getFilePath(), nextPath);
    assert.equal(copy.getHydratedView().getStagingStatus(), "staged");
  });

  it("replaces the observed navigation outline across file, staged-all and commit pending previews", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const buffer = editor.getBuffer();
    const updates = [];
    const subscription = navigationAdapter.observeHeaders(item, (headers, options) => {
      assert.deepEqual(options, {
        instant: true,
        loading: headers.length === 0,
        synchronous: true,
      });
      updates.push(headers);
    });
    try {
      assert.equal(navigationAdapter.handlesItem(item), true);
      assert.deepEqual(
        updates.at(-1).map((file) => file.text),
        ["one.txt"],
      );
      assert.deepEqual(
        updates.at(-1)[0].children.map((chunk) => chunk.text),
        ["@@ -1,2 +1,2 @@"],
      );
      const stale = updates.at(-1)[0].children[0];
      const commit = commitFor(workingDirectory, "navigation-commit");
      commit.setMultiFileDiff(patchFor("committed.txt").clone());
      const documents = [
        [PatchDocument.staged(workingDirectory), ["all-one.txt", "all-two.txt"]],
        [PatchDocument.commit(workingDirectory, "navigation-commit"), ["committed.txt"]],
      ];
      for (const [document, files] of documents) {
        assert.equal(await open(document.getURI()), item);
        await settleEditors(item);
        assert.equal(item.getHydratedView(), view);
        assert.equal(view.refEditor.get(), editor);
        assert.equal(editor.getBuffer(), buffer);
        const outline = updates.at(-1);
        assert.deepEqual(
          outline.map((file) => file.text),
          files,
        );
        assert.equal(
          outline.every((file) => file.children.length === 1),
          true,
        );
        assert.equal(
          outline.every((file) => file.id.includes(document.getURI())),
          true,
        );
        const ranges = editor.getSelectedBufferRanges();
        const updateCount = updates.length;
        await navigationAdapter.navigateTo(item, stale, { focus: false });
        assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
        assert.equal(updates.length, updateCount);
      }
    } finally {
      subscription.dispose();
    }
  });

  it("refreshes observed chunks from the repository and ignores a saved header from the old snapshot", async () => {
    const source = longPatchFor("navigation.txt");
    const item = await initialItem("navigation.txt");
    const editor = item.getHydratedView().refEditor.get();
    const updates = [];
    const subscription = navigationAdapter.observeHeaders(item, (headers) => updates.push(headers));
    try {
      const initial = updates.at(-1)[0];
      assert.equal(initial.children.length, 2);
      assert.ok(initial.children[1].text.includes("section 1"));
      const stale = initial.children[1];
      const refreshed = source.getStagePatchForHunk(source.getFilePatches()[0].getHunks()[0]);
      patches.set(readKey("navigation.txt", false), refreshed);
      source.dispose();
      readPatch.mock.resetCalls();
      emitter.emit("did-update");
      await waitForRead("navigation.txt");
      await settleEditors(item);

      assert.equal(item.getHydratedView().refEditor.get(), editor);
      const outline = updates.at(-1);
      assert.deepEqual(
        outline.map((file) => file.text),
        ["navigation.txt"],
      );
      assert.equal(outline[0].children.length, 1);
      assert.ok(outline[0].children[0].text.includes("section 0"));
      assert.notEqual(outline[0].patch, initial.patch);
      assert.ok(!editor.getText().includes("navigation.txt 1:"));
      const ranges = editor.getSelectedBufferRanges();
      const updateCount = updates.length;
      await navigationAdapter.navigateTo(item, stale, { focus: false });
      assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
      assert.equal(updates.length, updateCount);
    } finally {
      subscription.dispose();
    }
  });

  it("stops adapter updates after unsubscribe and after the observed pane host closes", async (t) => {
    const item = await initialItem();
    const unsubscribed = t.mock.fn();
    const stopped = navigationAdapter.observeHeaders(item, unsubscribed);
    assert.ok(unsubscribed.mock.callCount() > 0);
    stopped.dispose();
    const stoppedCount = unsubscribed.mock.callCount();
    assert.equal(await open(uriFor("two.txt")), item);
    await settleEditors(item);
    assert.equal(unsubscribed.mock.callCount(), stoppedCount);

    const active = t.mock.fn();
    const subscription = navigationAdapter.observeHeaders(item, active);
    try {
      const stale = active.mock.calls.at(-1).arguments[0][0].children[0];
      assert.equal(await open(PatchDocument.staged(workingDirectory).getURI()), item);
      await settleEditors(item);
      assert.deepEqual(
        active.mock.calls.at(-1).arguments[0].map((file) => file.text),
        ["all-one.txt", "all-two.txt"],
      );
      await pane.destroyItem(item);
      const closedCount = active.mock.callCount();
      emitter.emit("did-update");
      await flushViews(() => {});
      await navigationAdapter.navigateTo(item, stale, { focus: false });
      assert.equal(item.isDestroyed(), true);
      assert.equal(active.mock.callCount(), closedCount);
      assert.equal(unsubscribed.mock.callCount(), stoppedCount);
    } finally {
      subscription.dispose();
    }
  });

  it("copies the displayed snapshot and remembers the comparison column without sharing native buffers", async () => {
    const item = await initialItem();
    const source = item.getHydratedView();
    const controller = source.refPatchController.get();
    await controller.setDiffView("side-by-side");
    await settleEditors(item);
    const pair = controller.refView.get().refSideBySide.get();
    pair.activeSide = "old";
    pair.setCanonicalSelectionRanges(
      [
        [
          [1, 0],
          [1, 2],
        ],
      ],
      { autoscroll: false },
    );
    pair.focus();
    const presentation = controller.capturePresentationState();
    const originalBuffer = source.refContainer.get().lastMultiFilePatch.getBuffer();
    const copy = item.copy();
    const nextPane = pane.splitRight({ activate: false });
    nextPane.addItem(copy);
    await settleEditors(copy);
    const copyView = copy.getHydratedView();
    const copyController = copyView.refPatchController.get();
    const copiedPair = copyController.refView.get().refSideBySide.get();
    assert.equal(copyController.getDiffView(), "side-by-side");
    assert.equal(copiedPair.activeSide, "old");
    assert.deepEqual(
      copyController.capturePresentationState().selectionRanges,
      presentation.selectionRanges,
    );
    assert.notEqual(copyView.refContainer.get().lastMultiFilePatch.getBuffer(), originalBuffer);
    assert.equal(
      copyView.refContainer.get().lastMultiFilePatch.getBuffer().getText(),
      originalBuffer.getText(),
    );
    copy.focus();
    assert.equal(copiedPair.editors.old.get().getElement().contains(document.activeElement), true);
    await nextPane.destroyItem(copy, true);
    assert.equal(originalBuffer.isDestroyed(), false);
  });

  it("releases a staged copy and its registration even when it was never inserted", async () => {
    const item = await initialItem();
    const count = registration.openItems.size;
    const copy = item.copy();
    await flushViews(() => {});
    const buffer = copy.getHydratedView().refContainer.get().lastMultiFilePatch.getBuffer();
    assert.equal(registration.openItems.size, count + 1);
    await copy.destroy();
    await flushViews(() => {});
    assert.equal(registration.openItems.size, count);
    assert.equal(buffer.isDestroyed(), true);
    assert.equal(item.isDestroyed(), false);
  });

  it("uses the workspace copy and move API while preserving the source renderer and focus", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    pane.activateItem(item);
    item.getElement().focus();
    const focused = document.activeElement;
    const copied = await lumine.workspace.copyPaneItem(item, {
      splitDirection: "right",
      activatePane: false,
    });
    await settleEditors(copied.item);
    assert.equal(item.getHydratedView(), view);
    assert.equal(view.refEditor.get(), editor);
    assert.equal(copied.item.getURI(), item.getURI());
    assert.notEqual(copied.item, item);
    assert.equal(document.activeElement, focused);
    const moved = await lumine.workspace.movePaneItem(item, {
      targetPane: copied.pane,
      activatePane: false,
    });
    assert.equal(moved.item, item);
    assert.equal(item.getHydratedView(), view);
    assert.equal(view.refEditor.get(), editor);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(lumine.workspace.paneForItem(item), copied.pane);
  });

  it("opens a staged preview immediately and publishes its outline when ready", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("Original document");
    const gate = Promise.withResolvers();
    const mockResult = gate.promise;
    repository.getStagedChangesPatch.mock.mockImplementation(() => mockResult);
    const opening = open(PatchDocument.staged(workingDirectory).getURI());
    try {
      await globalThis.conditionPromise(
        () => repository.getStagedChangesPatch.mock.callCount() > 0,
        "staged preview read",
      );
      const preview = pane.getActiveItem();
      assert.equal(preview.getURI(), PatchDocument.staged(workingDirectory).getURI());
      assert.ok(preview.getElement().querySelector(".dock-loading"));
    } finally {
      gate.resolve(multiPatchFor(workingDirectory));
    }
    const item = await opening;
    await item.getPatchLoadedPromise();
    assert.equal(pane.getActiveItem(), item);
    assert.equal(pane.getElement().querySelector(".git-panel-openProgress"), null);
    assert.equal(item.getElement().querySelector(".git-panel-Loader, .dock-loading"), null);
    assert.equal(item.getElement().querySelectorAll(".git-panel-FilePatchView-header").length, 2);
    const outline = t.mock.fn();
    const subscription = navigationAdapter.observeHeaders(item, outline);
    assert.equal(outline.mock.callCount(), 1);
    assert.equal(outline.mock.calls.at(0).arguments[0].length, 2);
    subscription.dispose();
  });

  it("reserves the active restored diff immediately and delays its loading indicator", async () => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const gate = deferRead("restored.txt");
    const item = factory({ deserializer: "PatchPaneItem", uri: uriFor("restored.txt") });
    const loading = item.getElement().querySelector(".dock-loading");
    assert.notEqual(loading, null);
    pane.addItem(item);
    pane.activateItem(item);
    await globalThis.conditionPromise(() => readPatch.mock.callCount() > 0, "restored diff read");
    assert.equal(item.isHydrated(), true);
    assert.equal(loading.isConnected, true);
    const delay = loading
      .getAnimations()
      .find((animation) => animation.animationName === "lumine-loading-delay");
    assert.ok(delay);
    delay.pause();
    delay.currentTime = 100;
    assert.equal(getComputedStyle(loading).opacity, "0");
    delay.finish();
    assert.equal(getComputedStyle(loading).opacity, "1");
    assert.notEqual(getComputedStyle(loading).display, "none");
    await lumine.workspace.open();
    assert.equal(getComputedStyle(loading).display, "none");
    pane.activateItem(item);
    gate.resolve(patchFor("restored.txt"));
    await item.getPatchLoadedPromise();
    await settleEditors(item);
    assert.equal(item.getElement().querySelector(".dock-loading"), null);
    assert.notEqual(item.getElement().querySelector(".git-panel-FilePatchView-header"), null);
  });

  it("shows a clicked file immediately when the pending diff is hidden and keeps list focus", async () => {
    const editor = await lumine.workspace.open();
    const previous = await initialItem();
    pane.activateItem(editor);
    assert.equal(pane.getPendingItem(), previous);
    const file = { filePath: "clicked.txt", status: "modified" };
    const gate = deferRead(file.filePath, true);
    const staging = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: workingDirectory,
      unstagedChanges: [],
      stagedChanges: [file],
    });
    globalThis.attachToDOM(staging.element);
    try {
      const root = staging.refRoot.get();
      root.focus();
      const row = staging.listElementsByItem.get(file);
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      row.click();
      await globalThis.conditionPromise(
        () => globalThis.callArgs(readPatch).some(([name]) => name === file.filePath),
        "clicked file read",
      );
      const item = pane.getActiveItem();
      assert.equal(item.getURI(), uriFor(file.filePath, "staged"));
      assert.ok(item.getElement().querySelector(".dock-loading"));
      assert.equal(document.activeElement, root);
      gate.resolve(patchFor(file.filePath, true));
      await item.getPatchLoadedPromise();
      assert.equal(item.getElement().querySelector(".dock-loading"), null);
      assert.ok(item.refEditor.get().getText().includes("staged:clicked.txt"));
      assert.equal(document.activeElement, root);
    } finally {
      await staging.destroy();
    }
  });

  it("shows a file preview in an empty pane before Git responds and hands focus to the diff", async () => {
    const gate = deferRead("initial.txt");
    const opening = open(uriFor("initial.txt"));
    await globalThis.conditionPromise(() => readPatch.mock.callCount() > 0, "initial diff read");
    const item = pane.getActiveItem();
    assert.equal(item?.getURI(), uriFor("initial.txt"));
    assert.equal(item.getTitle(), "Unstaged Changes: initial.txt");
    assert.equal(item.getElement().querySelector("[role=status]").textContent, "Loading diff…");
    assert.equal(await opening, item);
    gate.resolve(patchFor("initial.txt"));
    await item.getPatchLoadedPromise();
    assert.equal(item.getElement().querySelector(".dock-loading"), null);
    assert.ok(item.getElement().querySelector(".git-panel-FilePatchView-header"));
    assert.ok(item.refEditor.get().getElement().contains(document.activeElement));
  });

  it("replaces a still-loading preview immediately when another file wins", async () => {
    await lumine.workspace.open();
    const slow = deferRead("slow.txt");
    const opening = open(uriFor("slow.txt"));
    await globalThis.conditionPromise(() => readPatch.mock.callCount() > 0, "first file read");
    const first = pane.getActiveItem();
    assert.equal(first.getURI(), uriFor("slow.txt"));
    assert.equal(await opening, first);
    const next = await open(uriFor("new.txt"));
    assert.equal(first.isDestroyed(), true);
    slow.resolve(patchFor("slow.txt"));
    await flushViews(() => {});
    assert.equal(pane.getActiveItem(), next);
    assert.equal(next.getURI(), uriFor("new.txt"));
    assert.equal(pane.getElement().querySelector(".git-panel-openProgress"), null);
  });

  it("replaces the loading screen with an initial read error", async (t) => {
    await lumine.workspace.open();
    t.mock.method(console, "error", () => {});
    const mockFailure = new Error("Failed diff read");
    readPatch.mock.mockImplementation(() => Promise.reject(mockFailure));
    const item = await open(uriFor("broken.txt"));
    assert.equal(pane.getElement().querySelector(".git-panel-openProgress"), null);
    assert.equal(await item.getPatchLoadedPromise(), null);
    assert.equal(item.getElement().querySelector(".dock-loading"), null);
    assert.ok(item.getElement().textContent.includes("Failed diff read"));
  });

  it("does not reactivate the preview when the user switches tabs during a read", async () => {
    const first = await lumine.workspace.open();
    await lumine.workspace.open();
    const gate = deferRead("waiting.txt");
    const opening = open(uriFor("waiting.txt"));
    await globalThis.conditionPromise(() => readPatch.mock.callCount() > 0, "delayed file read");
    pane.activateItem(first);
    gate.resolve(patchFor("waiting.txt"));
    const preview = await opening;
    await preview.getPatchLoadedPromise();
    await flushViews(() => {});
    assert.equal(pane.getActiveItem(), first);
    assert.equal(pane.getElement().querySelector(".git-panel-openProgress"), null);
  });

  it("copies a loading document without waiting or moving focus when its renderer arrives", async () => {
    const gate = deferRead("loading.txt");
    const item = await open(uriFor("loading.txt"), { activateItem: false });
    const copy = item.copy();
    const button = document.createElement("button");
    globalThis.attachToDOM(button);
    button.focus();
    gate.resolve(patchFor("loading.txt"));
    await flushViews(() => {});
    await copy.getPatchLoadedPromise();
    assert.equal(copy.getURI(), item.getURI());
    assert.notEqual(copy.getElement(), item.getElement());
    assert.equal(document.activeElement, button);
    await copy.destroy();
  });

  it("keeps a fast replacement visible but inactive and never paints a loader", async () => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const item = await initialItem();
    const editor = item.getHydratedView().refEditor.get();
    const original = editor.getText();
    const gate = deferRead("fast.txt");
    const opening = open(uriFor("fast.txt"));
    await waitForRead("fast.txt");
    const progress = item.getElement().querySelector(".dock-refresh-progress");
    assert.equal(getComputedStyle(progress).opacity, "0");
    assert.ok(editor.getElement().closest("[inert]"));
    assert.equal(editor.getText(), original);
    assert.ok(editor.getElement().checkVisibility({ opacityProperty: true }));
    gate.resolve(patchFor("fast.txt"));
    assert.equal(await opening, item);
    assert.equal(item.getElement().getAttribute("aria-busy"), "false");
    assert.equal(getComputedStyle(progress).opacity, "0");
    assert.equal(editor.getElement().closest("[inert]"), null);
    assert.equal(item.getHydratedView().refEditor.get(), editor);
    assert.ok(editor.getText().includes("fast.txt"));
  });

  it("keeps the diff readable when returning to its tab during a replacement", async () => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const other = await lumine.workspace.open();
    const item = await initialItem();
    const root = item.getElement();
    const editor = item.getHydratedView().refEditor.get();
    const gate = deferRead("waiting.txt");
    const opening = open(uriFor("waiting.txt"));
    await waitForRead("waiting.txt");
    const progress = root.querySelector(".dock-refresh-progress");
    pane.activateItem(other);
    assert.equal(progress.checkVisibility(), false);
    pane.activateItem(item);
    assert.equal(root.getAttribute("aria-busy"), "true");
    assert.equal(root.querySelector(".dock-loading"), null);
    assert.ok(editor.getElement().checkVisibility({ opacityProperty: true }));
    assert.ok(editor.getText().includes("one.txt"));
    gate.resolve(patchFor("waiting.txt"));
    assert.equal(await opening, item);
    assert.ok(editor.getText().includes("waiting.txt"));
    assert.equal(root.getAttribute("aria-busy"), "false");
    assert.equal(editor.getElement().closest("[inert]"), null);
  });

  it("keeps a later keyboard selection when a pending preview activates", async () => {
    const staging = new StagingView({
      workspace: lumine.workspace,
      commands: lumine.commands,
      workingDirectoryPath: workingDirectory,
      unstagedChanges: ["one.txt", "two.txt", "three.txt"].map((filePath) => ({
        filePath,
        status: "modified",
      })),
      stagedChanges: [],
    });
    globalThis.attachToDOM(staging.element);
    try {
      const item = await initialItem();
      const root = staging.refRoot.get();
      root.focus();
      await staging.quietlySelectItem("one.txt", "unstaged");
      const second = deferRead("two.txt");
      await lumine.commands.dispatch(root, "core:move-down");
      const opening = lumine.commands.dispatch(root, "git-panel:show-diff-view");
      await waitForRead("two.txt");
      await lumine.commands.dispatch(root, "core:move-down");
      assert.equal(staging.selectedDocument().getURI(), uriFor("three.txt"));
      second.resolve(patchFor("two.txt"));
      await opening;
      await flushViews(() => {});
      assert.equal(item.getURI(), uriFor("two.txt"));
      assert.equal(staging.selectedDocument().getURI(), uriFor("three.txt"));
      assert.equal(document.activeElement, root);
      await lumine.commands.dispatch(root, "git-panel:show-diff-view");
      assert.equal(item.getURI(), uriFor("three.txt"));
    } finally {
      await staging.destroy();
    }
  });

  it("keeps unchanged text anchored while resetting a preview to another file", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const container = view.refContainer.get();
    const buffer = view.refEditor.get().getBuffer();
    const layer = buffer.addMarkerLayer({ maintainHistory: true });
    const range = [
      [0, 1],
      [0, 3],
    ];
    const marker = layer.markRange(range, { invalidate: "overlap" });
    const checkpoint = buffer.createCheckpoint();
    const events = [];
    const subscriptions = [
      container.onWillUpdatePatch(({ reset }) => events.push(reset ? "reset" : "refresh")),
      buffer.onWillChange(() => events.push("before text")),
      buffer.onDidChangeText(() => events.push("after text")),
      container.onDidUpdatePatch(() => events.push("published")),
    ];
    try {
      assert.equal(await open(uriFor("two.txt")), item);
      assert.equal(view.refEditor.get().getBuffer(), buffer);
      assert.deepEqual(events, ["reset", "before text", "after text", "published"]);
      assert.ok(marker.isValid());
      assert.deepEqual(marker.getRange().serialize(), range);
      const changes = buffer.getChangesSinceCheckpoint(checkpoint);
      assert.ok(changes.length > 0);
      assert.ok(changes.every(({ oldRange }) => oldRange.start.row > 0));
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      layer.destroy();
    }
  });

  it("retries an evicted preview only while its navigation is current", async () => {
    const item = await initialItem();
    const editor = item.getHydratedView().refEditor.get();
    const pending = deferRead("two.txt");
    const opening = open(uriFor("two.txt"));
    await waitForRead("two.txt");
    emitter.emit("did-update");
    deferredReads.delete(readKey("two.txt"));
    pending.reject(
      Object.assign(new Error("superseded"), { name: "AbortError", code: "ABORT_ERR" }),
    );
    assert.equal(await opening, item);
    assert.equal(item.getHydratedView().refEditor.get(), editor);
    assert.ok(editor.getText().includes("after unstaged:two.txt"));
    assert.equal(item.getURI(), uriFor("two.txt"));
    assert.equal(globalThis.callArgs(readPatch).filter(([file]) => file === "two.txt").length, 2);
  });

  it("keeps the previous patch visible during a slow refresh and lets the newest selection win", async () => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const originalText = editor.getText();
    const header = item.getElement().querySelector(".git-panel-FilePatchView-header");
    // Editor block decorations set their own visibility independently of the editor.
    header.style.visibility = "visible";
    const visible = (element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    assert.ok(visible(header));
    let outline;
    const subscription = navigationAdapter.observeHeaders(item, (headers, options) => {
      outline = { headers, loading: options.loading };
    });
    const previous = deferRead("two.txt");
    const latest = deferRead("three.txt");
    const previousOpen = open(uriFor("two.txt"));
    await waitForRead("two.txt");
    const oldCursor = editor.getCursorBufferPosition();
    view.goToDiffLine(oldCursor.row === 0 ? 2 : 1);
    assert.deepEqual(editor.getCursorBufferPosition(), oldCursor);
    const root = item.getElement();
    const progress = root.querySelector(":scope > .dock-refresh-progress");
    assert.equal(progress.getAttribute("aria-hidden"), "true");
    assert.equal(root.getAttribute("aria-busy"), "true");
    assert.equal(root.querySelector(".dock-loading"), null);
    assert.ok(editor.getElement().closest("[inert]"));
    const changes = root.querySelector(".git-panel-ChangesView");
    assert.equal(getComputedStyle(changes).animationName, "none");
    for (const transition of progress.getAnimations()) transition.finish();
    assert.ok(visible(progress));
    assert.ok(visible(header));
    assert.ok(visible(editor.getElement()));
    assert.equal(item.getTitle(), "Unstaged Changes: two.txt");
    assert.deepEqual(outline, { headers: [], loading: true });

    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(editor.getText(), originalText);
    assert.equal(view.refEditor.get(), editor);

    const latestOpen = open(uriFor("three.txt"));
    await waitForRead("three.txt");
    assert.equal(root.querySelectorAll(".dock-refresh-progress").length, 1);
    assert.equal(root.querySelector(".dock-refresh-progress"), progress);
    assert.ok(visible(progress));
    assert.equal(item.getTitle(), "Unstaged Changes: three.txt");
    assert.deepEqual(outline, { headers: [], loading: true });
    latest.resolve(patchFor("three.txt"));
    assert.equal(await latestOpen, item);
    previous.resolve(patchFor("two.txt"));
    assert.equal(await previousOpen, undefined);
    await flushViews(() => {});

    assert.equal(root.getAttribute("aria-busy"), "false");
    assert.equal(root.querySelector(".dock-refresh-progress"), progress);
    assert.equal(editor.getElement().closest("[inert]"), null);
    assert.ok(visible(editor.getElement()));
    assert.equal(outline.headers[0].text, "three.txt");
    subscription.dispose();
    assert.equal(item.getURI(), uriFor("three.txt"));
    assert.equal(view.getFilePath(), "three.txt");
    assert.equal(view.refEditor.get(), editor);
    assert.ok(editor.getText().includes("after unstaged:three.txt"));
    assert.ok(!editor.getText().includes("after unstaged:two.txt"));
    assert.equal(factory.mock.callCount(), 1);
  });

  it("clears an initial commit host's icon when its document becomes a file patch", async (t) => {
    const item = await open(PatchDocument.commit(workingDirectory, "initial-commit").getURI());
    await flushViews(() => {});
    await item.getPatchLoadedPromise();
    assert.equal(item.getIconName(), "git-commit");
    const changedIcon = t.mock.fn();
    item.onDidChangeIcon(changedIcon);
    assert.equal(await open(uriFor("one.txt")), item);
    await flushViews(() => {});
    assert.equal(item.getIconName(), null);
    assert.equal(changedIcon.mock.callCount(), 1);
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(factory.mock.callCount(), 1);
  });

  for (const layout of ["unified", "side-by-side"]) {
    it(`resets selection and scroll while retaining ${layout} editors and the chosen layout`, async () => {
      stylesheet = lumine.themes.requireStylesheet(
        path.join(import.meta.dirname, "../..", "styles", "main.css"),
      );
      longPatchFor("deep-one.txt");
      longPatchFor("deep-two.txt");
      const item = await initialItem("deep-one.txt");
      item.getElement().style.cssText = "display: flex; width: 760px; height: 340px;";
      const view = item.getHydratedView();
      const controller = view.refPatchController.get();
      const initialPatchView = controller.refView.get();
      // Set the view-owned wrapping preference before scoped initialization
      // and native measurements, so both columns start with a horizontal range.
      initialPatchView.layoutViewportPreferences = {
        unified: { softWrapped: false, leftColumn: 0 },
        "side-by-side": { softWrapped: false, leftColumn: 0 },
      };
      await flushViews(() => initialPatchView.invalidate());
      await flushViews(() => controller.setDiffView(layout));
      const patchView = controller.refView.get();
      const pair = patchView.refSideBySide.getOr(null);
      const editors = pair
        ? [pair.editors.old.get(), pair.editors.new.get()]
        : [view.refEditor.get()];
      await settleEditors(item);
      for (const editor of editors) assert.equal(editor.isSoftWrapped(), false);
      pair?.releaseInitialScrollAnchor();
      const secondHunk = controller.props.multiFilePatch.getFilePatches()[0].getHunks()[1];
      patchView.setCanonicalSelectionRanges([secondHunk.getRange()], { autoscroll: false });
      await settleEditors(item);
      // Manual fixture scrolling represents input taking over after selection.
      // Release the passive selection/layout anchors as a real gesture does.
      pair?.releasePatchViewport();
      patchView.fullWidthHeaders.releaseViewport();
      const canonicalRow = secondHunk.getRange().start.row;
      const row = pair ? pair.projection.patchRowToDisplayRow.get(canonicalRow) : canonicalRow;
      for (const editor of editors) {
        const element = editor.getElement();
        element.getComponent().scrollAnimator.cancel();
        element.setScrollTop(element.getComponent().pixelPositionBeforeBlocksForRow(row) + 7);
        element.setScrollLeft(180);
      }
      await settleEditors(item);
      const previous = editors.map((editor) => ({
        editor,
        element: editor.getElement(),
        buffer: editor.getBuffer(),
      }));
      for (const { element } of previous) {
        assert.ok(element.getScrollTop() > 0, `${layout} vertical fixture offset`);
        assert.ok(element.getScrollLeft() > 0, `${layout} horizontal fixture offset`);
      }
      assert.ok(Math.min(...controller.state.selectedRows) > 0);

      assert.equal(await open(uriFor("deep-two.txt")), item);
      await settleEditors(item);

      assert.equal(item.getHydratedView(), view);
      assert.equal(view.refPatchController.get(), controller);
      assert.equal(controller.refView.get(), patchView);
      assert.equal(controller.getDiffView(), layout);
      const currentPair = patchView.refSideBySide.getOr(null);
      assert.equal(currentPair, pair);
      const currentEditors = currentPair
        ? [currentPair.editors.old.get(), currentPair.editors.new.get()]
        : [view.refEditor.get()];
      currentEditors.forEach((editor, index) => {
        assert.equal(editor, previous[index].editor);
        assert.equal(editor.getElement(), previous[index].element);
        assert.equal(editor.getBuffer(), previous[index].buffer);
        assert.ok(isCloseTo(editor.getElement().getScrollTop(), 0, 0));
        assert.ok(isCloseTo(editor.getElement().getScrollLeft(), 0, 0));
        assert.ok(editor.getText().includes("unstaged:deep-two.txt"));
      });
      const firstHunk = controller.props.multiFilePatch.getFilePatches()[0].getHunks()[0];
      assert.deepEqual(patchView.getCanonicalSelectionRanges(), [firstHunk.getRange()]);
      assert.equal(controller.state.selectionMode, "hunk");
      assert.equal(factory.mock.callCount(), 1);
    });
  }

  it("does not inherit the previous document's collapsed render status", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const currentPatch = view.refPatchController.get().props.multiFilePatch;
    currentPatch.collapseFilePatch(currentPatch.getFilePatches()[0]);
    await flushViews(() => {});
    assert.equal(currentPatch.getFilePatches()[0].getRenderStatus().isVisible(), false);

    assert.equal(await open(uriFor("two.txt")), item);
    await flushViews(() => {});

    const nextPatch = view.refPatchController.get().props.multiFilePatch;
    assert.equal(nextPatch.getFilePatches()[0].getRenderStatus().isVisible(), true);
    assert.equal(nextPatch.getFilePatches()[0].getHunks().length, 1);
    assert.equal(readPatch.mock.calls.at(-1).arguments[1].builder.renderStatusOverrides, undefined);
  });

  it("retains the previous patch and pending state when the replacement read fails", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const originalText = editor.getText();
    let outline;
    const subscription = navigationAdapter.observeHeaders(item, (headers) => (outline = headers));
    const failed = deferRead("two.txt");
    const nextOpen = open(uriFor("two.txt"));
    await waitForRead("two.txt");
    assert.deepEqual(outline, []);
    const error = new Error("Unable to read replacement patch");
    failed.reject(error);

    await assert.rejects(
      nextOpen,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    await flushViews(() => {});
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(view.refEditor.get(), editor);
    assert.equal(editor.getText(), originalText);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(item.isDestroyed(), false);
    assert.equal(item.getTitle(), "Unstaged Changes: one.txt");
    assert.equal(outline[0].text, "one.txt");
    subscription.dispose();
    assert.equal(item.getElement().getAttribute("aria-busy"), "false");
    assert.equal(editor.getElement().closest("[inert]"), null);
    assert.equal(factory.mock.callCount(), 1);
  });

  it("cancels a disposed replacement patch without modifying the displayed document", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const originalText = editor.getText();
    const disposedPatch = patchFor("two.txt");
    disposedPatch.dispose();

    assert.equal(await open(uriFor("two.txt")), undefined);
    await flushViews(() => {});

    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(editor.getText(), originalText);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(factory.mock.callCount(), 1);
  });

  it("preserves the previous document when cloning the replacement patch fails", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const originalText = editor.getText();
    const target = patchFor("two.txt");
    const error = new Error("Unable to clone replacement patch");
    const cloneFailure = error;
    t.mock.method(target, "clone", () => {
      throw typeof cloneFailure === "string" ? new Error(cloneFailure) : cloneFailure;
    });

    await assert.rejects(
      open(uriFor("two.txt")),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    await flushViews(() => {});

    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(item.getTitle(), "Unstaged Changes: one.txt");
    assert.equal(item.serialize().uri, uriFor("one.txt"));
    assert.equal(view.refEditor.get(), editor);
    assert.equal(editor.getText(), originalText);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(factory.mock.callCount(), 1);
  });

  it("rejects an already cloned replacement whose cached source is disposed before adoption", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const container = view.refContainer.get();
    const target = patchFor("two.txt");
    const prepare = container.prepareNavigationData.bind(container);
    let candidateBuffer;
    t.mock.method(container, "prepareNavigationData", (data) => {
      const prepared = prepare(data);
      candidateBuffer = prepared.data.multiFilePatch.getBuffer();
      target.dispose();
      return prepared;
    });
    assert.equal(await open(uriFor("two.txt")), undefined);
    await flushViews(() => {});
    assert.equal(candidateBuffer.isDestroyed(), true);
    assert.ok(view.refEditor.get().getText().includes("unstaged:one.txt"));
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(pane.getPendingItem(), item);
  });

  it("ignores an earlier repository refresh after committing another preview", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const refresh = deferRead("one.txt");
    readPatch.mock.resetCalls();
    emitter.emit("did-update");
    await waitForRead("one.txt");

    assert.equal(await open(uriFor("two.txt")), item);
    refresh.resolve(patchFor("one.txt"));
    await flushViews(() => {});

    assert.equal(item.getURI(), uriFor("two.txt"));
    assert.equal(view.getFilePath(), "two.txt");
    assert.equal(view.refEditor.get(), editor);
    assert.ok(editor.getText().includes("after unstaged:two.txt"));
    assert.ok(!editor.getText().includes("after unstaged:one.txt"));
  });

  it("cancels a replacement when the current preview becomes permanent", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const originalText = editor.getText();
    const next = deferRead("two.txt");
    const nextOpen = open(uriFor("two.txt"));
    await waitForRead("two.txt");

    assert.equal(await open(uriFor("one.txt"), { pending: false }), item);
    next.resolve(patchFor("two.txt"));
    assert.equal(await nextOpen, undefined);
    await flushViews(() => {});
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getFilePath(), "one.txt");
    assert.equal(editor.getText(), originalText);
    assert.equal(pane.getPendingItem(), null);
  });

  it("does not adopt a replacement after the preview has been closed", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const next = deferRead("two.txt");
    const nextOpen = open(uriFor("two.txt"));
    await waitForRead("two.txt");

    await pane.destroyItem(item);
    next.resolve(patchFor("two.txt"));
    assert.equal(await nextOpen, undefined);
    await flushViews(() => {});
    assert.equal(item.isDestroyed(), true);
    assert.equal(view.getFilePath(), "one.txt");
    assert.ok(!lumine.workspace.getPaneItems().includes(item));
    assert.equal(factory.mock.callCount(), 1);
  });

  it("constructs a separate item for a permanent open", async () => {
    const item = await initialItem();
    const next = await open(uriFor("two.txt"), { pending: false });
    await flushViews(() => {});

    assert.notEqual(next, item);
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(item.isDestroyed(), true);
    assert.equal(pane.getPendingItem(), null);
    assert.equal(factory.mock.callCount(), 2);
  });

  it("reuses the pending preview for another working directory and transfers its observation", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const editor = view.refEditor.get();
    const oldLease = leases[0];
    const otherWorkdir = path.join(import.meta.dirname, "another-pending-patch-workdir");
    const nextURI = uriFor("two.txt", "unstaged", otherWorkdir);
    const next = await open(nextURI);
    await flushViews(() => {});

    assert.equal(next, item);
    assert.equal(item.isDestroyed(), false);
    assert.equal(next.getURI(), nextURI);
    assert.equal(next.getHydratedView(), view);
    assert.equal(view.getWorkingDirectory(), otherWorkdir);
    assert.equal(view.refEditor.get(), editor);
    assert.equal(view.refPatchController.get().props.repository, repositoryFor(t, otherWorkdir));
    assert.equal(pane.getPendingItem(), next);
    assert.equal(factory.mock.callCount(), 1);
    assert.equal(pool.retain.mock.callCount(), 2);
    assert.equal(oldLease.dispose.mock.callCount(), 1);
    assert.equal(leases[1].dispose.mock.callCount(), 0);
    await pane.destroyItem(item);
    assert.equal(leases[1].dispose.mock.callCount(), 1);
  });

  for (const layout of ["unified", "side-by-side"]) {
    it(`shares ${layout} editors, buffers and layout across every patch document and repository`, async (t) => {
      const item = await initialItem();
      const view = item.getHydratedView();
      const controller = view.refPatchController.get();
      await flushViews(() => controller.setDiffView(layout));
      await settleEditors(item);
      const patchView = controller.refView.get();
      const pair = patchView.refSideBySide.getOr(null);
      const editors = pair
        ? [pair.editors.old.get(), pair.editors.new.get()]
        : [view.refEditor.get()];
      const buffers = editors.map((editor) => editor.getBuffer());
      const otherWorkdir = path.join(import.meta.dirname, "shared-patch-second-repo");
      const emptyWorkdir = path.join(import.meta.dirname, "shared-patch-empty-repo");
      patches.set(`${emptyWorkdir}|staged-all`, buildMultiFilePatch([]));
      const documents = [
        PatchDocument.file(workingDirectory, "one.txt", "staged"),
        PatchDocument.staged(workingDirectory),
        PatchDocument.commit(workingDirectory, "first-commit"),
        PatchDocument.staged(emptyWorkdir),
        PatchDocument.commit(emptyWorkdir, "empty-commit"),
        PatchDocument.commit(otherWorkdir, "second-commit"),
        PatchDocument.staged(otherWorkdir),
        PatchDocument.file(otherWorkdir, "other.txt", "unstaged"),
        PatchDocument.file(workingDirectory, "back.txt", "unstaged"),
      ];
      for (const document of documents) {
        assert.equal(await open(document.getURI()), item);
        await settleEditors(item);
        assert.equal(item.getHydratedView(), view);
        assert.deepEqual(view.getDocument(), document);
        assert.equal(view.refPatchController.get(), controller);
        assert.equal(controller.refView.get(), patchView);
        assert.equal(controller.getDiffView(), layout);
        assert.equal(patchView.refSideBySide.getOr(null), pair);
        const current = pair
          ? [pair.editors.old.get(), pair.editors.new.get()]
          : [view.refEditor.get()];
        current.forEach((editor, index) => {
          assert.equal(editor, editors[index]);
          assert.equal(editor.getBuffer(), buffers[index]);
        });
        assert.equal(controller.props.repository, repositoryFor(t, document.workingDirectory));
        assert.equal(controller.props.readOnly, document.kind === "commit");
        if (document.workingDirectory === emptyWorkdir) {
          assert.deepEqual(controller.props.multiFilePatch.getFilePatches(), []);
          assert.equal(
            current.every((editor) => editor.getText() === ""),
            true,
          );
        }
        assert.equal(item.getURI(), document.getURI());
        assert.equal(item.getTitle(), document.getTitle());
        assert.equal(item.getIconName(), document.getIconName());
        assert.deepEqual(item.serialize(), {
          deserializer: "PatchPaneItem",
          uri: document.getURI(),
        });
        const copy = item.copy();
        await flushViews(() => {});
        assert.equal(copy.getURI(), document.getURI());
        assert.deepEqual(copy.serialize(), item.serialize());
        assert.deepEqual(copy.getHydratedView().getDocument(), document);
        await copy.destroy();
      }
      assert.equal(factory.mock.callCount(), 1 + documents.length);
      assert.equal(pane.getPendingItem(), item);
    });
  }

  it("updates headers and write permissions when moving from commit history to staged and unstaged changes", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const controller = view.refPatchController.get();
    assert.equal(
      await open(PatchDocument.commit(workingDirectory, "readonly-commit").getURI()),
      item,
    );
    await flushViews(() => {});
    assert.ok(item.getElement().textContent.includes("Subject readonly-commit"));
    assert.equal(controller.props.readOnly, true);
    const file = controller.props.multiFilePatch.getFilePatches()[0];
    await controller.toggleFile(file);
    await controller.toggleRows(new Set([2]), "line");
    lumine.commands.dispatch(view.refEditor.get().getElement(), "core:confirm");
    await flushViews(() => {});
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
    assert.equal(repository.stageFiles.mock.callCount(), 0);
    assert.equal(repository.unstageFiles.mock.callCount(), 0);

    assert.equal(await open(PatchDocument.staged(workingDirectory).getURI()), item);
    await flushViews(() => {});
    assert.ok(item.getElement().textContent.includes("Staged Changes"));
    assert.ok(!item.getElement().textContent.includes("Subject readonly-commit"));
    assert.equal(controller.props.readOnly, false);
    await controller.toggleRows(new Set([2]), "line");
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);

    const otherWorkdir = path.join(import.meta.dirname, "writable-second-repo");
    assert.equal(await open(uriFor("other.txt", "unstaged", otherWorkdir)), item);
    await flushViews(() => {});
    assert.equal(controller.props.readOnly, false);
    await controller.toggleRows(new Set([2]), "line");
    assert.equal(repositoryFor(t, otherWorkdir).applyPatchToIndex.mock.callCount(), 1);
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
  });

  it("surfaces the current source after changing document kind and repository", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const otherWorkdir = path.join(import.meta.dirname, "surface-second-repo");
    const documents = [
      PatchDocument.file(workingDirectory, "surface.txt", "staged"),
      PatchDocument.staged(otherWorkdir),
      PatchDocument.commit(otherWorkdir, "surface-commit"),
    ];
    for (const document of documents) {
      assert.equal(await open(document.getURI()), item);
      await flushViews(() => {});
      surfaceDocument.mock.resetCalls();
      lumine.commands.dispatch(view.refEditor.get().getElement(), "git-panel:surface");
      assert.deepEqual(globalThis.callArgs(surfaceDocument), [[document]]);
    }
  });

  it("targets the selected file and clears stale staging rows for a collapsed file header", async () => {
    const item = await open(PatchDocument.staged(workingDirectory).getURI());
    await flushViews(() => {});
    await item.getPatchLoadedPromise();
    await settleEditors(item);
    const controller = item.refPatchController.get();
    const diffView = controller.refView.get();
    let headers;
    const observation = item.observeNavigationHeaders((next) => (headers = next));
    try {
      await flushViews(() => item.navigateToNavigationHeader(headers[1]));
      const file = controller.props.multiFilePatch.getFilePatches()[1];
      assert.ok(controller.state.selectedRows.size > 0);
      assert.equal(
        Array.from(controller.state.selectedRows).every(
          (row) => controller.props.multiFilePatch.getFilePatchAt(row) === file,
        ),
        true,
      );
      await flushViews(() => diffView.changePatchRenderStatus(file, false));
      await settleEditors(item);
      await flushViews(() => item.navigateToNavigationHeader(headers[1]));
      assert.equal(controller.state.selectedRows.size, 0);
      assert.equal(
        document.activeElement.classList.contains("git-panel-FilePatchView-header"),
        true,
      );
      await diffView.didConfirm();
      assert.equal(repository.applyPatchToIndex.mock.callCount(), 0);
    } finally {
      observation.dispose();
    }
  });

  it("keeps the displayed repository observed while a different repository's read fails", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const oldLease = leases[0];
    const otherWorkdir = path.join(import.meta.dirname, "failed-second-repo");
    const candidate = repositoryFor(t, otherWorkdir);
    const gate = deferRead("two.txt", false, otherWorkdir);
    const pending = open(uriFor("two.txt", "unstaged", otherWorkdir));
    for (let pass = 0; pass < 1000 && !candidate.getFilePatchForPath.mock.callCount(); pass++)
      await Promise.resolve();
    assert.ok(candidate.getFilePatchForPath.mock.callCount() > 0);
    assert.equal(oldLease.dispose.mock.callCount(), 0);
    assert.equal(view.refPatchController.get().props.repository, repository);
    const error = new Error("Unable to read another repository");
    gate.reject(error);
    await assert.rejects(
      pending,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
    await flushViews(() => {});
    assert.equal(leases[1].dispose.mock.callCount(), 1);
    assert.equal(oldLease.dispose.mock.callCount(), 0);
    assert.equal(item.getURI(), uriFor("one.txt"));
    assert.equal(view.getWorkingDirectory(), workingDirectory);
    assert.equal(pane.getPendingItem(), item);
  });

  it("releases a superseded repository's candidate lease and ignores its late patch", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const otherWorkdir = path.join(import.meta.dirname, "superseded-second-repo");
    const candidate = repositoryFor(t, otherWorkdir);
    const gate = deferRead("two.txt", false, otherWorkdir);
    const previous = open(uriFor("two.txt", "unstaged", otherWorkdir));
    for (let pass = 0; pass < 1000 && !candidate.getFilePatchForPath.mock.callCount(); pass++)
      await Promise.resolve();
    assert.ok(candidate.getFilePatchForPath.mock.callCount() > 0);
    assert.equal(await open(PatchDocument.staged(workingDirectory).getURI()), item);
    gate.resolve(patchFor("two.txt", false, otherWorkdir));
    assert.equal(await previous, undefined);
    await flushViews(() => {});
    assert.equal(leases[1].dispose.mock.callCount(), 1);
    assert.equal(leases[0].dispose.mock.callCount(), 0);
    assert.deepEqual(view.getDocument(), PatchDocument.staged(workingDirectory));
    assert.ok(!view.refEditor.get().getText().includes("unstaged:two.txt"));
  });

  it("releases both leases when closed while another repository is still preparing", async (t) => {
    const item = await initialItem();
    const otherWorkdir = path.join(import.meta.dirname, "waiting-second-repo");
    let resolve;
    const promise = new Promise((finish) => {
      resolve = finish;
    });
    readyGates.set(otherWorkdir, { promise, resolve });
    const pending = open(uriFor("two.txt", "unstaged", otherWorkdir));
    for (let pass = 0; pass < 1000 && leases.length < 2; pass++) await Promise.resolve();
    assert.equal(leases.length, 2);
    assert.equal(leases[0].dispose.mock.callCount(), 0);
    assert.equal(leases[1].dispose.mock.callCount(), 0);
    await pane.destroyItem(item);
    assert.equal(await pending, undefined);
    assert.equal(leases[0].dispose.mock.callCount(), 1);
    assert.equal(leases[1].dispose.mock.callCount(), 1);
    resolve();
    await flushViews(() => {});
    assert.equal(repositoryFor(t, otherWorkdir).getFilePatchForPath.mock.callCount(), 0);
    assert.equal(item.isDestroyed(), true);
  });

  it("ignores the old repository's unfinished refresh after replacing it with another repository", async (t) => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const refresh = deferRead("one.txt");
    readPatch.mock.resetCalls();
    emitter.emit("did-update");
    await waitForRead("one.txt");
    const otherWorkdir = path.join(import.meta.dirname, "refresh-second-repo");
    assert.equal(await open(uriFor("other.txt", "unstaged", otherWorkdir)), item);
    refresh.resolve(patchFor("one.txt"));
    await flushViews(() => {});
    const editor = view.refEditor.get();
    assert.equal(view.refPatchController.get().props.repository, repositoryFor(t, otherWorkdir));
    assert.ok(editor.getText().includes("unstaged:other.txt"));
    assert.ok(!editor.getText().includes("unstaged:one.txt"));
    readPatch.mock.resetCalls();
    emitter.emit("did-update");
    await flushViews(() => {});
    assert.equal(readPatch.mock.callCount(), 0);
  });

  it("allows a new staging operation after replacement with a different document whose text is identical", async () => {
    const item = await initialItem();
    const view = item.getHydratedView();
    const controller = view.refPatchController.get();
    const source = patchFor("one.txt");
    patches.set(readKey("one.txt", true), source);
    await controller.toggleRows(new Set([2]), "line");
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
    assert.equal(controller.stagingOperationInProgress, true);
    assert.equal(await open(uriFor("one.txt", "staged")), item);
    await flushViews(() => {});
    assert.equal(
      controller.props.multiFilePatch.getBuffer().getText(),
      source.getBuffer().getText(),
    );
    await controller.toggleRows(new Set([2]), "line");
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 2);
  });

  it("keeps the latest staging operation busy when the old document's write finishes late", async () => {
    const item = await initialItem();
    await settleEditors(item);
    const view = item.getHydratedView();
    const controller = view.refPatchController.get();
    patches.set(readKey("one.txt", true), patchFor("one.txt"));
    let finishPrevious, finishCurrent;
    const previousGate = new Promise((resolve) => {
      finishPrevious = resolve;
    });
    const currentGate = new Promise((resolve) => {
      finishCurrent = resolve;
    });
    repository.applyPatchToIndex.mock.mockImplementation(
      globalThis.mockResult.sequence([previousGate, currentGate]),
    );
    const previous = controller.toggleRows();
    await flushViews(() => {});
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 1);
    assert.equal(await open(uriFor("one.txt", "staged")), item);
    await settleEditors(item);
    const current = controller.toggleRows();
    await flushViews(() => {});
    assert.equal(repository.applyPatchToIndex.mock.callCount(), 2);
    finishPrevious();
    await previous;
    await flushViews(() => {});
    assert.equal(controller.stagingOperationInProgress, true);
    finishCurrent();
    await current;
  });
});

describe("staging selection preview activation", () => {
  it("activates a pending item while preserving focus in the staging panel", async (t) => {
    const item = {};
    const pane = { activateItem: t.mock.fn() };
    const mockResult2 = item;
    const open = t.mock.fn(async () => mockResult2);
    const view = {
      showPatchDocument: StagingView.prototype.showPatchDocument,
      props: {
        workingDirectoryPath: "example-repository",
        workspace: { open, paneForItem: () => pane },
      },
    };

    await StagingView.prototype.showFilePatchItem.call(view, "example.txt", "unstaged", {
      activate: false,
      pane,
    });

    assert.deepEqual(globalThis.callArgs(open), [
      [
        PatchDocument.file("example-repository", "example.txt", "unstaged").getURI(),
        { pending: true, activatePane: false, activateItem: true, pane },
      ],
    ]);
  });
});
