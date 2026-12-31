const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("git panel theme roles", () => {
  let stylesheet;
  let container;

  beforeEach(() => {
    stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    container = document.createElement("div");
    container.style.cssText =
      "--accent-indicator-color: rgb(10,20,30); --accent-background-color: rgb(40,50,60); --accent-foreground-color: rgb(230,240,250); --button-background-color-selected: rgb(100,110,120); --button-text-color-selected: rgb(200,210,220); --text-color-selected: rgb(70,80,90);";
    globalThis.attachToDOM(container);
  });

  afterEach(() => {
    container.remove();
    stylesheet.dispose();
  });

  it("stacks recent authors without contracting their flex layout", () => {
    container.style.cssText = "position:fixed;left:-500px;width:300px";
    const authors = document.createElement("span");
    authors.className = "git-panel-RecentCommit-authors";
    for (let i = 0; i < 4; i++) {
      const avatar = document.createElement("span");
      avatar.className = "git-panel-RecentCommit-avatar";
      authors.append(avatar);
    }
    container.append(authors);
    const [first, second, third, fourth] = authors.children;
    const start = first.getBoundingClientRect().left;
    assert.equal(first.offsetWidth, 16);
    assert.equal(second.offsetLeft - first.offsetLeft, 17);
    assert.equal(third.offsetLeft - first.offsetLeft, 34);
    assert.equal(second.getBoundingClientRect().left - start, 3);
    assert.equal(third.getBoundingClientRect().left - start, 6);
    assert.equal(fourth.offsetWidth, 0);
    assert.equal(getComputedStyle(authors).pointerEvents, "none");
    assert.equal(getComputedStyle(second).pointerEvents, "auto");
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    assert.equal(getComputedStyle(second).transitionProperty, reduced ? "none" : "translate");
  });

  it("keeps patch controls on UI surfaces and preview text on its syntax surface", () => {
    container.style.cssText +=
      "; --text-color: rgb(220,230,240); --text-color-highlight: rgb(230,240,250); --base-background-color: rgb(10,20,30); --panel-heading-background-color: rgb(20,30,40); --syntax-background-color: rgb(240,240,240); --syntax-text-color: rgb(30,30,30);";
    container.innerHTML =
      '<div class="git-panel-FilePatchView-header">Header</div><div class="git-panel-FilePatchView-meta">Metadata</div><div class="git-panel-ImagePatchView"><div class="git-panel-ImagePatchView-divider"></div><div class="git-panel-ImagePatchView-preview"><p>No image</p></div></div>';
    const style = (selector, pseudo) => getComputedStyle(container.querySelector(selector), pseudo);
    assert.equal(style(".git-panel-FilePatchView-header").backgroundColor, "rgb(20, 30, 40)");
    assert.equal(style(".git-panel-FilePatchView-header").color, "rgb(220, 230, 240)");
    for (const selector of [".git-panel-FilePatchView-meta", ".git-panel-ImagePatchView"]) {
      assert.equal(style(selector).backgroundColor, "rgb(10, 20, 30)");
      assert.equal(style(selector).color, "rgb(220, 230, 240)");
    }
    assert.equal(
      style(".git-panel-ImagePatchView-divider", "::after").backgroundColor,
      "rgb(10, 20, 30)",
    );
    assert.equal(style(".git-panel-ImagePatchView-preview").backgroundColor, "rgb(240, 240, 240)");
    assert.equal(style(".git-panel-ImagePatchView-preview p").color, "rgb(30, 30, 30)");
  });

  it("keeps commit overlay controls and counter subtle on their syntax surface", () => {
    container.style.cssText +=
      "; --syntax-text-color: rgb(220,230,240); --syntax-background-color: rgb(20,30,40); --text-color-subtle: rgb(90,100,110); pointer-events: none;";
    container.innerHTML =
      '<div class="git-panel-CommitView"><div class="git-panel-CommitView-editor"><button class="git-panel-CommitView-hardwrap"><svg class="hard-wrap-icons"></svg></button><button class="git-panel-CommitView-coAuthorToggle"><svg class="git-panel-CommitView-coAuthorToggleIcon"></svg></button><button class="git-panel-CommitView-expandButton">Expand</button><span class="git-panel-CommitView-remaining-characters">72</span></div></div>';
    for (const button of container.querySelectorAll("button")) {
      assert.equal(getComputedStyle(button).opacity, "1");
      assert.equal(getComputedStyle(button).color, "rgb(90, 100, 110)");
      assert.equal(getComputedStyle(button).backgroundColor, "rgb(20, 30, 40)");
    }
    assert.equal(
      getComputedStyle(container.querySelector(".hard-wrap-icons")).fill,
      "rgb(90, 100, 110)",
    );
    assert.equal(
      getComputedStyle(container.querySelector(".git-panel-CommitView-coAuthorToggleIcon")).stroke,
      "rgb(90, 100, 110)",
    );
    const counter = getComputedStyle(
      container.querySelector(".git-panel-CommitView-remaining-characters"),
    );
    assert.equal(counter.color, "rgb(90, 100, 110)");
    assert.equal(counter.backgroundColor, "rgb(20, 30, 40)");
    container.querySelector(".git-panel-CommitView-editor").classList.add("is-expanded");
    assert.equal(
      getComputedStyle(container.querySelector(".git-panel-CommitView-expandButton")).color,
      "rgb(90, 100, 110)",
    );
  });

  it("keeps conflict actions readable when their individual backgrounds change", () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    for (const [side, variable] of [
      ["Ours", "--git-panel-conflict-ours"],
      ["Theirs", "--syntax-color-renamed"],
      ["Base", "--git-panel-conflict-base"],
      ["Modified", "--syntax-color-modified"],
    ]) {
      container.innerHTML = `<lumine-text-editor><div class="git-panel-Conflict${side}Block"><button class="btn">Use changes</button></div></lumine-text-editor>`;
      const button = container.querySelector("button");
      for (const [background, foreground] of [
        ["#eeeeee", 0],
        ["#111111", 255],
      ]) {
        container.style.setProperty(variable, background);
        context.fillStyle = getComputedStyle(button).color;
        context.fillRect(0, 0, 1, 1);
        assert.deepEqual(Array.from(context.getImageData(0, 0, 1, 1).data), [
          foreground,
          foreground,
          foreground,
          255,
        ]);
      }
    }
  });

  it("colors the Git loading mark and its ring from the current theme accent", () => {
    const status = lumine.views.createDockLoadingView({
      icon: "git-panel-logo",
      message: "Loading repository…",
    });
    container.append(status);
    const spinner = status.querySelector(".dock-loading-icon > .icon");
    const mark = () => getComputedStyle(spinner, "::before");
    const ring = () => getComputedStyle(status.querySelector(".dock-loading-icon"), "::after");

    assert.ok(mark().maskImage.includes("/img/git.svg"));
    assert.equal(mark().backgroundColor, "rgb(10, 20, 30)");
    assert.equal(ring().borderTopColor, "rgb(10, 20, 30)");

    container.style.setProperty("--accent-indicator-color", "rgb(80, 100, 120)");
    assert.equal(mark().backgroundColor, "rgb(80, 100, 120)");
    assert.equal(ring().borderTopColor, "rgb(80, 100, 120)");
  });

  it("loads the Git logo through the running package's asset protocol", async () => {
    lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    const status = lumine.views.createDockLoadingView({
      icon: "git-panel-logo",
      message: "Loading repository…",
    });
    container.append(status);
    const spinner = status.querySelector(".dock-loading-icon > .icon");
    const mask = getComputedStyle(spinner, "::before").maskImage;
    const url = mask.match(/^url\("(.+)"\)$/)[1];
    const image = new Image();
    image.src = url;

    const [response] = await Promise.all([fetch(url), image.decode()]);

    assert.equal(response.ok, true);
    assert.ok(image.naturalWidth > 0);
    assert.ok(image.naturalHeight > 0);
  });

  it("keeps unfocused Git selections highlighted while hovering or opening the context menu", () => {
    container.style.setProperty("--background-color-selected", "rgb(11, 22, 33)");
    container.style.setProperty("--background-color-highlight", "rgb(44, 55, 66)");
    container.innerHTML =
      '<div class="git-panel-StagingView" tabindex="0"><div class="git-panel-StagingView-group"><div class="git-panel-FilePatchListView"><div class="git-panel-FilePatchListView-item"></div><div class="git-panel-MergeConflictListView-item"></div></div></div></div>';
    for (const row of container.querySelector(".git-panel-FilePatchListView").children) {
      for (const attr of ["data-scroll-hover", "data-context-menu-hover"]) {
        row.setAttribute(attr, "");
        assert.equal(getComputedStyle(row).backgroundColor, "rgb(44, 55, 66)");
        row.classList.add("is-selected");
        assert.equal(getComputedStyle(row).backgroundColor, "rgb(11, 22, 33)");
        row.classList.remove("is-selected");
        row.removeAttribute(attr);
      }
    }
  });

  it("keeps the active preview button neutral and focused list options accented", () => {
    container.innerHTML =
      '<button class="git-panel-StagingView-headerButton" aria-pressed="true">See all staged changes</button><div class="git-panel-RepositoryHome-owner"><div class="Select__option Select__option--is-focused">Owner</div></div>';
    const button = getComputedStyle(container.querySelector("button"));
    assert.equal(button.backgroundColor, "rgba(0, 0, 0, 0)");
    const option = getComputedStyle(container.querySelector(".Select__option"));
    assert.equal(option.color, "rgb(230, 240, 250)");
    assert.equal(option.backgroundColor, "rgb(40, 50, 60)");
  });

  it("keeps a diagnostic character counter on its syntax surface under a mixed theme pair", () => {
    container.style.setProperty("--input-background-color", "rgb(10,20,30)");
    container.style.setProperty("--syntax-background-color", "rgb(230,240,250)");
    container.style.setProperty("--text-color-warning", "rgb(180,190,200)");
    container.innerHTML =
      '<span class="git-panel-CommitView-remaining-characters is-warning">10</span>';
    const counter = getComputedStyle(container.firstElementChild);
    assert.equal(counter.color, "rgb(180, 190, 200)");
    assert.equal(counter.backgroundColor, "rgb(230, 240, 250)");
  });

  it("uses the indicator accent for focus borders and the accent pair for focused commit rows", () => {
    container.innerHTML =
      '<input><button class="git-panel-Dialog--insetButton">Focus</button><div tabindex="0" class="git-panel-RecentCommits"><div class="git-panel-RecentCommit is-selected">Commit</div></div>';
    const button = container.querySelector("button");
    container.querySelector("input").focus();
    button.focus();
    assert.equal(button.matches(":focus-visible"), true);
    assert.equal(getComputedStyle(button).borderTopColor, "rgb(10, 20, 30)");
    const commits = container.querySelector(".git-panel-RecentCommits");
    commits.focus();
    const selected = getComputedStyle(commits.firstElementChild);
    assert.equal(selected.color, "rgb(230, 240, 250)");
    assert.equal(selected.backgroundColor, "rgb(40, 50, 60)");
  });

  it("shows keyboard focus on details and radio labels without changing their selection", () => {
    container.innerHTML =
      '<input type="text"><details class="git-panel-RemoteConfiguration-details"><summary>Protocol</summary></details><label class="git-panel-RemoteConfiguration-protocolOption"><input type="radio" name="protocol" checked>HTTPS</label><label class="git-panel-Create-visibilityOption"><input type="radio" name="visibility" checked>Public</label>';
    container.querySelector('input[type="text"]').focus();
    const summary = container.querySelector("summary");
    summary.focus();
    assert.equal(summary.matches(":focus-visible"), true);
    assert.equal(getComputedStyle(summary).borderTopColor, "rgb(10, 20, 30)");
    for (const radio of container.querySelectorAll('input[type="radio"]')) {
      radio.focus();
      assert.equal(radio.matches(":focus-visible"), true);
      assert.equal(getComputedStyle(radio.parentElement).borderTopColor, "rgb(10, 20, 30)");
      assert.equal(radio.checked, true);
    }
  });

  it("colors Git metadata from Git status tokens independently of diagnostic colors", () => {
    container.style.setProperty("--text-color-added", "rgb(20,120,40)");
    container.style.setProperty("--text-color-success", "rgb(180,20,140)");
    container.style.setProperty("--background-color-success", "rgb(190,30,150)");
    container.innerHTML = '<span class="git-panel-FilePatchView-metaDiff--added">Added</span>';
    const added = container.firstElementChild;
    const before = [getComputedStyle(added).color, getComputedStyle(added).backgroundColor];
    container.style.setProperty("--text-color-success", "rgb(1,2,3)");
    container.style.setProperty("--background-color-success", "rgb(4,5,6)");
    assert.deepEqual(
      [getComputedStyle(added).color, getComputedStyle(added).backgroundColor],
      before,
    );
    container.style.setProperty("--text-color-added", "rgb(30,40,130)");
    assert.notEqual(getComputedStyle(added).color, before[0]);
    assert.notEqual(getComputedStyle(added).backgroundColor, before[1]);
  });
});
