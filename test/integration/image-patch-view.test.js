import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { isCloseTo } from "../helpers/is-close-to.js";

import ImagePatchView from "../../lib/views/image-patch-view.js";
import PatchDocument from "../../lib/models/patch-document.js";
import { buildFilePatch } from "../../lib/models/patch/index.js";
import { hasImagePatch } from "../../lib/image-patch.js";
import { flushViews } from "../helpers/etch.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=",
  "base64",
);

describe("old and new image previews", () => {
  let view, repository, createURL, revokeURL;
  const patches = [];
  const workdir = import.meta.dirname;

  function file(overrides = {}) {
    const patch = buildFilePatch([
      {
        oldPath: "image.png",
        newPath: "image.png",
        oldMode: "100644",
        newMode: "100644",
        status: "modified",
        binary: true,
        hunks: [],
        ...overrides,
      },
    ]);
    patches.push(patch);
    return patch.getFilePatches()[0];
  }

  function mount(
    filePatch = file(),
    document = PatchDocument.file(workdir, "image.png", "unstaged"),
    extra = {},
  ) {
    view = new ImagePatchView({
      repository,
      filePatch,
      document,
      layout: "side-by-side",
      ...extra,
    });
    globalThis.attachToDOM(view.element);
    return flushViews(() => view.loading);
  }

  beforeEach((t) => {
    repository = {
      readFileAtEndpoint: t.mock.fn(globalThis.mockResult.resolve(png)),
    };
    createURL = t.mock.method(URL, "createObjectURL");
    revokeURL = t.mock.method(URL, "revokeObjectURL");
  });

  afterEach(async () => {
    await view?.destroy();
    view = null;
    while (patches.length) patches.pop().dispose();
  });

  function endpoints() {
    return globalThis
      .callArgs(repository.readFileAtEndpoint)
      .map(([name, endpoint]) => [name, endpoint]);
  }

  it("fits image heights in the same resize delivery as the preview width", async (t) => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(import.meta.dirname, "../..", "styles", "main.css"),
    );
    t.after(() => stylesheet.dispose());
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 300;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve));
    const mockResult = Buffer.from(await blob.arrayBuffer());
    repository.readFileAtEndpoint.mock.mockImplementation(async () => mockResult);
    await mount();
    view.element.style.height = "400px";
    const image = view.element.querySelector("img");
    const previews = view.element.querySelectorAll(".git-panel-ImagePatchView-preview");
    for (const width of [400, 200, 400]) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const height = await new Promise((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve(image.getBoundingClientRect().height);
        });
        observer.observe(view.element);
        for (const preview of previews)
          preview.style.cssText = `width:${width}px; padding:0; border:0;`;
        view.element.style.width = 2 * width + "px";
      });
      assert.ok(isCloseTo(height, width / 4, 1));
    }
  });

  it("reads unstaged images from the index and worktree and decodes both actual PNGs", async () => {
    await mount();
    assert.deepEqual(endpoints(), [
      ["image.png", { type: "index" }],
      ["image.png", { type: "worktree" }],
    ]);
    const images = Array.from(view.element.querySelectorAll("img"));
    assert.equal(images.length, 2);
    await Promise.all(images.map((image) => image.decode()));
    await flushViews(async () => {});
    for (const image of images) {
      assert.equal(image.naturalWidth, 1);
      assert.equal(image.naturalHeight, 1);
    }
    assert.ok(view.element.textContent.includes("1 × 1"));
    assert.ok(view.element.querySelector('[data-side="old"]').textContent.includes("Index"));
    assert.ok(view.element.querySelector('[data-side="new"]').textContent.includes("Working Tree"));
  });

  it("reads staged images from HEAD and the index without using the worktree", async () => {
    await mount(file(), PatchDocument.staged(workdir));
    assert.deepEqual(endpoints(), [
      ["image.png", { type: "commit", revision: "HEAD" }],
      ["image.png", { type: "index" }],
    ]);
  });

  it("uses the resolved commit and its first parent instead of a moving revision alias", async () => {
    await mount(file(), PatchDocument.commit(workdir, "HEAD"), {
      commit: { getSha: () => "abc123" },
    });
    assert.deepEqual(endpoints(), [
      ["image.png", { type: "commit", revision: "abc123^1" }],
      ["image.png", { type: "commit", revision: "abc123" }],
    ]);
  });

  it("does not read an absent old file for a root commit or unborn staged addition", async () => {
    for (const document of [
      PatchDocument.commit(workdir, "abc123"),
      PatchDocument.staged(workdir),
    ]) {
      repository.readFileAtEndpoint.mock.resetCalls();
      await mount(file({ oldPath: null, oldMode: null, status: "added" }), document);
      assert.equal(repository.readFileAtEndpoint.mock.callCount(), 1);
      assert.ok(
        view.element.querySelector('[data-side="old"]').textContent.includes("File absent"),
      );
      assert.equal(view.element.querySelectorAll("img").length, 1);
      await view.destroy();
    }
  });

  it("shows only the old image for deletions", async () => {
    await mount(file({ newPath: null, newMode: null, status: "deleted" }));
    assert.deepEqual(endpoints(), [["image.png", { type: "index" }]]);
    assert.ok(view.element.querySelector('[data-side="new"]').textContent.includes("File absent"));
  });

  it("reads each rename path and handles uppercase image extensions", async () => {
    await mount(file({ oldPath: "before.PNG", newPath: "after.JPG", status: "renamed" }));
    assert.deepEqual(endpoints(), [
      ["before.PNG", { type: "index" }],
      ["after.JPG", { type: "worktree" }],
    ]);
    assert.equal(createURL.mock.calls[0].arguments[0].type, "image/png");
    assert.equal(createURL.mock.calls[1].arguments[0].type, "image/jpeg");
  });

  it("skips symlink contents and non-image sides of a type or extension change", async () => {
    const link = file({ oldMode: "120000", oldPath: "outside.png" });
    assert.equal(hasImagePatch(link), true);
    await mount(link);
    assert.deepEqual(endpoints(), [["image.png", { type: "worktree" }]]);
    assert.ok(
      view.element.querySelector('[data-side="old"]').textContent.includes("not a supported image"),
    );
    assert.equal(hasImagePatch(file({ oldMode: "160000", newMode: "120000" })), false);
    assert.equal(hasImagePatch(file({ oldPath: "file.txt", newPath: "file.pdf" })), false);
  });

  it("refreshes a changed image even when its text diff remains empty and revokes old URLs", async () => {
    await mount();
    const previousURLs = Array.from(view.urls);
    const previousSignal = repository.readFileAtEndpoint.mock.calls.at(0).arguments[2].signal;
    const nextFile = file();
    await flushViews(() => view.update({ ...view.props, filePatch: nextFile }));
    await flushViews(() => view.loading);
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 4);
    assert.equal(previousSignal.aborted, true);
    for (const url of previousURLs) globalThis.assertCalledWith(revokeURL, url);
    assert.equal(
      Array.from(view.urls).some((url) => previousURLs.includes(url)),
      false,
    );
  });

  it("discards a partly decoded refresh without revoking the visible pair", async () => {
    await mount();
    const visible = Array.from(view.urls);
    const pending = Promise.withResolvers();
    repository.readFileAtEndpoint.mock.mockImplementation((_name, endpoint) =>
      endpoint.type === "index" ? Promise.resolve(png) : pending.promise,
    );
    await flushViews(() => view.update({ ...view.props, filePatch: file() }));
    const retired = view.loading;
    const temporary = Array.from(view.urls).find((url) => !visible.includes(url));
    assert.ok(temporary);
    assert.equal(revokeURL.mock.callCount(), 0);

    const latest = Promise.withResolvers();
    repository.readFileAtEndpoint.mock.mockImplementation(() => latest.promise);
    await flushViews(() => view.update({ ...view.props, filePatch: file() }));
    globalThis.assertCalledWith(revokeURL, temporary);
    pending.resolve(png);
    await retired;
    assert.deepEqual(Array.from(view.urls), visible);
    assert.equal(revokeURL.mock.callCount(), 1);
    latest.resolve(png);
    await flushViews(() => view.loading);
    for (const url of visible) globalThis.assertCalledWith(revokeURL, url);
    assert.equal(view.urls.size, 2);
    assert.equal(revokeURL.mock.callCount(), 3);
  });

  it("ignores late reads after a document and repository replacement", async (t) => {
    const complete = [];
    repository.readFileAtEndpoint.mock.mockImplementation(
      () => new Promise((resolve) => complete.push(resolve)),
    );
    view = new ImagePatchView({
      repository,
      filePatch: file(),
      document: PatchDocument.file(workdir, "image.png", "unstaged"),
    });
    const previousLoad = view.loading;
    const previousSignal = repository.readFileAtEndpoint.mock.calls.at(0).arguments[2].signal;
    const replacement = {
      readFileAtEndpoint: t.mock.fn(globalThis.mockResult.resolve(png)),
    };
    await flushViews(() =>
      view.update({
        repository: replacement,
        filePatch: file(),
        document: PatchDocument.staged(workdir),
      }),
    );
    await flushViews(() => view.loading);
    assert.equal(previousSignal.aborted, true);
    for (const resolve of complete) resolve(png);
    await previousLoad;
    assert.equal(createURL.mock.callCount(), 2);
    assert.equal(view.element.querySelectorAll("img").length, 2);
  });

  it("aborts pending reads on destruction and never allocates URLs for late results", async () => {
    const complete = [];
    repository.readFileAtEndpoint.mock.mockImplementation(
      () => new Promise((resolve) => complete.push(resolve)),
    );
    view = new ImagePatchView({
      repository,
      filePatch: file(),
      document: PatchDocument.file(workdir, "image.png", "unstaged"),
    });
    const signal = repository.readFileAtEndpoint.mock.calls.at(0).arguments[2].signal;
    const loading = view.loading;
    await view.destroy();
    for (const resolve of complete) resolve(png);
    await loading;
    assert.equal(signal.aborted, true);
    assert.equal(createURL.mock.callCount(), 0);
  });

  it("keeps the available side visible when the other read fails or disappears", async () => {
    repository.readFileAtEndpoint.mock.mockImplementation((name, endpoint) =>
      endpoint.type === "index" ? Promise.reject(new Error("Read failed")) : Promise.resolve(png),
    );
    await mount();
    assert.ok(
      view.element
        .querySelector('[data-side="old"]')
        .textContent.includes("Unable to preview image"),
    );
    assert.equal(view.element.querySelectorAll("img").length, 1);
    repository.readFileAtEndpoint.mock.mockImplementation((name, endpoint) =>
      Promise.resolve(endpoint.type === "index" ? null : png),
    );
    await flushViews(() => view.update({ ...view.props, filePatch: file() }));
    await flushViews(() => view.loading);
    assert.ok(
      view.element.querySelector('[data-side="old"]').textContent.includes("Image unavailable"),
    );
    assert.equal(view.element.querySelectorAll("img").length, 1);
  });

  it("handles decode failures and releases all successful URLs when closed", async () => {
    await mount();
    const [oldURL, newURL] = Array.from(view.urls);
    const oldImage = view.element.querySelector('[data-side="old"] img');
    await flushViews(() => oldImage.dispatchEvent(new Event("error")));
    globalThis.assertCalledWith(revokeURL, oldURL);
    assert.ok(
      view.element
        .querySelector('[data-side="old"]')
        .textContent.includes("Unable to preview image"),
    );
    await view.destroy();
    globalThis.assertCalledWith(revokeURL, newURL);
    assert.equal(view.urls.size, 0);
  });

  it("uses one image stage with a focusable, labelled divider in unified", async () => {
    await mount(file(), undefined, { layout: "unified" });
    assert.equal(view.element.querySelectorAll("figure").length, 0);
    assert.equal(view.element.querySelectorAll(".git-panel-ImagePatchView-stage").length, 1);
    assert.equal(view.element.querySelectorAll("img").length, 2);
    const slider = view.element.querySelector('[role="slider"]');
    assert.equal(slider.getAttribute("aria-label"), "Old and new image boundary");
    assert.deepEqual(
      [
        slider.getAttribute("aria-valuemin"),
        slider.getAttribute("aria-valuemax"),
        slider.getAttribute("aria-valuenow"),
        slider.getAttribute("tabindex"),
      ],
      ["0", "100", "50", "0"],
    );
    assert.equal(view.element.querySelector('input[type="range"]'), null);
    const oldLayer = view.element.querySelector(".git-panel-ImagePatchView-oldLayer");
    assert.equal(oldLayer.style.clipPath, "inset(0px 50% 0px 0px)");
    for (const [key, position] of [
      ["Home", 0],
      ["PageUp", 10],
      ["End", 100],
    ]) {
      await flushViews(() =>
        slider.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        ),
      );
      assert.equal(view.state.position, position);
      assert.equal(
        slider.getAttribute("aria-valuetext"),
        `${position}% old, ${100 - position}% new`,
      );
      assert.equal(oldLayer.style.clipPath, `inset(0px ${100 - position}% 0px 0px)`);
      assert.equal(
        view.element.querySelector(".git-panel-ImagePatchView-divider").style.left,
        `${position}%`,
      );
    }
    await flushViews(() => view.setPosition(49.5));
    assert.equal(slider.getAttribute("aria-valuetext"), "50% old, 50% new");
  });

  it("can change layouts while preserving decoded bytes and the chosen boundary", async () => {
    await mount(file(), undefined, { layout: "unified" });
    const urls = Array.from(view.urls);
    await flushViews(() => view.setPosition(30));
    await flushViews(() => view.update({ ...view.props, layout: "side-by-side" }));
    assert.equal(view.element.querySelectorAll("figure").length, 2);
    assert.equal(view.element.querySelector('[role="slider"]'), null);
    await flushViews(() => view.update({ ...view.props, layout: "unified" }));
    assert.equal(view.element.querySelector('[role="slider"]').getAttribute("aria-valuenow"), "30");
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 2);
    assert.deepEqual(Array.from(view.urls), urls);
  });

  it("preserves the chosen unified boundary when the same image refreshes", async () => {
    await mount(file(), undefined, { layout: "unified" });
    await flushViews(() => view.setPosition(73));
    await flushViews(() => view.update({ ...view.props, filePatch: file() }));
    await flushViews(() => view.loading);
    assert.equal(view.element.querySelector('[role="slider"]').getAttribute("aria-valuenow"), "73");
    assert.equal(repository.readFileAtEndpoint.mock.callCount(), 4);
  });

  it("releases captured dragging when a layout update removes the divider", async (t) => {
    await mount(file(), undefined, { layout: "unified" });
    const handle = view.element.querySelector('[role="slider"]');
    const bounds = view.element
      .querySelector(".git-panel-ImagePatchView-stage")
      .getBoundingClientRect();
    let captured = false;
    t.mock.method(handle, "setPointerCapture", () => {
      captured = true;
    });
    t.mock.method(handle, "hasPointerCapture", () => captured);
    const release = t.mock.method(handle, "releasePointerCapture", () => {
      captured = false;
    });
    await flushViews(() =>
      handle.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 4,
          button: 0,
          clientX: bounds.left + bounds.width / 2,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.equal(captured, true);
    await flushViews(() => view.update({ ...view.props, layout: "side-by-side" }));
    globalThis.assertCalledWith(release, 4);
    assert.equal(view.dragPointerId, null);
    await flushViews(() => view.update({ ...view.props, layout: "unified" }));
    const nextHandle = view.element.querySelector('[role="slider"]');
    await flushViews(() =>
      nextHandle.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 4, clientX: bounds.right, bubbles: true }),
      ),
    );
    assert.equal(view.state.position, 50);
  });

  it("shows the single existing image for unified additions and deletions", async () => {
    for (const overrides of [
      { oldPath: null, oldMode: null, status: "added" },
      { newPath: null, newMode: null, status: "deleted" },
    ]) {
      await mount(file(overrides), undefined, { layout: "unified" });
      assert.equal(view.element.querySelectorAll("img").length, 1);
      assert.equal(view.element.querySelectorAll("figure").length, 1);
      assert.equal(view.element.querySelector('[role="slider"]'), null);
      assert.ok(view.element.textContent.includes("File absent in this version"));
      await view.destroy();
    }
  });

  it("releases a corrupt image's URL before showing the available unified side", async () => {
    repository.readFileAtEndpoint.mock.mockImplementation((name, endpoint) =>
      Promise.resolve(endpoint.type === "index" ? Buffer.from("not a valid PNG") : png),
    );
    await mount(file(), undefined, { layout: "unified" });
    assert.equal(view.element.querySelector('[role="slider"]'), null);
    assert.equal(view.element.querySelectorAll("img").length, 1);
    assert.ok(view.element.textContent.includes("Old: Unable to preview image"));
    assert.equal(view.urls.size, 1);
    assert.equal(revokeURL.mock.callCount(), 1);
  });
});
