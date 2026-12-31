import { View, h } from "../etch/view.js";
import { imageMimeType, imageEndpoints } from "../image-patch.js";

const sides = ["old", "new"];
const titles = { old: "Old", new: "New" };

// Each mounted preview owns its reads and Blob URLs. A refreshed patch always
// reads again, including image changes whose empty text diff stays identical.
export default class ImagePatchView extends View {
  static defaultProps = { layout: "unified" };

  constructor(props) {
    super(props);
    this.urls = new Set();
    this.state = { position: 50, ...this.initialSides() };
    this.initialize();
  }

  initialSides() {
    const initial = (file) => ({
      status: !file.isPresent() ? "absent" : imageMimeType(file) ? "loading" : "unsupported",
    });
    return { old: initial(this.file("old")), new: initial(this.file("new")) };
  }

  file(side) {
    return side === "old" ? this.props.filePatch.getOldFile() : this.props.filePatch.getNewFile();
  }

  didMount() {
    this.windowParticipant = lumine.views.addWindowParticipant(this.element, this);
    this.loading = this.load(this.state);
  }

  prepareWindowChange() {
    this.stopDragging();
  }

  // Scale both columns against the same bounds, even for unlike aspect ratios.
  // Container units resolve against the space left after captions and padding.
  fit(width, height) {
    const { old, new: current } = this.state;
    const maxWidth = Math.max(old.width ?? 0, current.width ?? 0);
    const maxHeight = Math.max(old.height ?? 0, current.height ?? 0);
    return {
      width: `min(${width}px, ${(100 * width) / maxWidth}cqw, ${(100 * width) / maxHeight}cqh)`,
      aspectRatio: `${width} / ${height}`,
    };
  }

  update(props) {
    if (this.destroyed) return Promise.resolve();
    if (props.layout !== this.props.layout) this.stopDragging();
    const changed =
      props.filePatch !== this.props.filePatch ||
      props.repository !== this.props.repository ||
      props.document !== this.props.document ||
      props.commit !== this.props.commit;
    let next;
    if (changed) {
      this.rememberPrevious();
      const position = this.state.position;
      const preservePosition =
        props.document === this.props.document &&
        props.repository === this.props.repository &&
        props.filePatch.getOldPath() === this.props.filePatch.getOldPath() &&
        props.filePatch.getNewPath() === this.props.filePatch.getNewPath();
      const sameSource =
        preservePosition &&
        props.commit === this.props.commit &&
        props.filePatch.stagingStatus === this.props.filePatch.stagingStatus;
      this.props = this.resolveProps(props);
      next = this.initialSides();
      const retain =
        sameSource &&
        sides.every((side) =>
          next[side].status === "loading"
            ? this.state[side].status === "ready"
            : this.state[side].status === next[side].status,
        );
      this.release(retain);
      if (!retain) this.state = { position: preservePosition ? position : 50, ...next };
    }
    const update = super.update(props);
    if (changed && !this.destroyed) this.loading = this.load(next);
    return update;
  }

  async load(next) {
    const request = (this.request = new AbortController());
    const endpoints = imageEndpoints(this.props.document, this.props.commit, this.props.filePatch);
    // Publish a pair together so the first decode never produces a temporary
    // single-image layout or a different scale from the final comparison.
    const [old, current] = await Promise.all(
      sides.map((side) =>
        next[side].status === "loading"
          ? this.readImage(this.file(side), endpoints[side].endpoint, request.signal)
          : next[side],
      ),
    );
    if (request.signal.aborted) return;
    const previous = sides.map((side) => this.state[side].url);
    await this.updateState({ old, new: current });
    for (const url of previous) {
      if (url && this.urls.delete(url)) URL.revokeObjectURL(url);
    }
  }

  async readImage(file, endpoint, signal) {
    let url;
    try {
      const contents = await this.props.repository.readFileAtEndpoint(file.getPath(), endpoint, {
        signal,
      });
      if (signal.aborted) return;
      if (contents === null) return { status: "unavailable" };
      url = URL.createObjectURL(new Blob([contents], { type: imageMimeType(file) }));
      this.urls.add(url);
      const image = new Image();
      image.src = url;
      await image.decode();
      return {
        status: "ready",
        url,
        width: image.naturalWidth,
        height: image.naturalHeight,
      };
    } catch {
      if (url && this.urls.delete(url)) URL.revokeObjectURL(url);
      return { status: "error" };
    }
  }

  didLoadImage(side, url, event) {
    if (this.destroyed || this.state[side].url !== url) return;
    const image = event.target;
    if (
      this.state[side].width === image.naturalWidth &&
      this.state[side].height === image.naturalHeight
    )
      return;
    this.updateState({
      [side]: { ...this.state[side], width: image.naturalWidth, height: image.naturalHeight },
    });
  }

  didFailImage(side, url) {
    if (this.destroyed || this.state[side].url !== url) return;
    this.stopDragging();
    URL.revokeObjectURL(url);
    this.urls.delete(url);
    this.updateState({ [side]: { status: "error" } });
  }

  renderCaption(side, comparison = false) {
    const { document, commit, filePatch, layout } = this.props;
    const { label } = imageEndpoints(document, commit, filePatch)[side];
    const { width, height } = this.state[side];
    const right = side === "new" && (comparison || layout === "side-by-side");
    const title =
      comparison && width > 0
        ? h(
            "button",
            {
              type: "button",
              className: "git-panel-ImagePatchView-showVersion",
              title: right ? "Show the new image" : "Show the old image",
              onClick: () => this.setPosition(right ? 0 : 100),
            },
            titles[side],
          )
        : h("strong", null, titles[side]);
    const source = h("span", null, right ? `${label} ` : ` ${label}`);
    const dimensions =
      width > 0 &&
      h(
        "span",
        { className: "git-panel-ImagePatchView-dimensions" },
        right ? `${width} × ${height} · ` : ` · ${width} × ${height}`,
      );
    return h(
      "span",
      { className: "git-panel-ImagePatchView-caption" },
      right ? [dimensions, source, title] : [title, source, dimensions],
    );
  }

  renderSide(side) {
    const state = this.state[side];
    return h(
      "figure",
      { className: "git-panel-ImagePatchView-side", dataset: { side } },
      h("figcaption", null, this.renderCaption(side)),
      h(
        "div",
        {
          className: "git-panel-ImagePatchView-preview",
          attributes: { "aria-live": "polite", "aria-busy": String(state.status === "loading") },
        },
        state.status === "ready"
          ? h("img", {
              key: state.url,
              src: state.url,
              alt: `${titles[side]}: ${this.file(side).getPath()}`,
              draggable: false,
              style: this.fit(state.width, state.height),
              onLoad: (event) => this.didLoadImage(side, state.url, event),
              onError: () => this.didFailImage(side, state.url),
            })
          : state.status !== "loading" && h("p", null, this.statusMessage(side)),
      ),
    );
  }

  setPosition(position) {
    this.updateState({ position: Math.max(0, Math.min(100, position)) });
  }

  moveFromPointer(event) {
    const bounds = this.refs.stage.getBoundingClientRect();
    if (bounds.width > 0) this.setPosition((100 * (event.clientX - bounds.left)) / bounds.width);
  }

  didPointerDown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    this.dragPointerId = event.pointerId;
    this.dragElement = event.currentTarget;
    this.dragElement.setPointerCapture(event.pointerId);
    this.moveFromPointer(event);
  };

  didPointerMove = (event) => {
    if (this.dragPointerId !== event.pointerId) return;
    event.preventDefault();
    this.moveFromPointer(event);
  };

  didPointerUp = (event) => {
    if (this.dragPointerId === event.pointerId) this.stopDragging();
  };

  stopDragging() {
    if (this.dragElement?.hasPointerCapture(this.dragPointerId))
      this.dragElement.releasePointerCapture(this.dragPointerId);
    this.dragPointerId = null;
    this.dragElement = null;
  }

  didKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 10 : 1;
    const positions = {
      ArrowLeft: this.state.position - step,
      ArrowDown: this.state.position - step,
      ArrowRight: this.state.position + step,
      ArrowUp: this.state.position + step,
      PageDown: this.state.position - 10,
      PageUp: this.state.position + 10,
      Home: 0,
      End: 100,
    };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    this.setPosition(positions[event.key]);
  };

  didMouseDown = (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    this.setPosition(this.state.position === 100 ? 0 : 100);
  };

  renderComparisonImage(side, width, height) {
    const state = this.state[side];
    return h("img", {
      key: state.url,
      src: state.url,
      alt: `${titles[side]}: ${this.file(side).getPath()}`,
      draggable: false,
      style: {
        width: `${(100 * state.width) / width}%`,
        height: `${(100 * state.height) / height}%`,
      },
      onError: () => this.didFailImage(side, state.url),
    });
  }

  renderComparison() {
    const ready = sides.every((side) => this.state[side].status === "ready");
    const width = Math.max(this.state.old.width, this.state.new.width);
    const height = Math.max(this.state.old.height, this.state.new.height);
    return h(
      "div",
      { className: "git-panel-ImagePatchView-comparison" },
      h(
        "div",
        { className: "git-panel-ImagePatchView-captions" },
        sides.map((side) => this.renderCaption(side, true)),
      ),
      h(
        "div",
        {
          className: "git-panel-ImagePatchView-viewport",
          attributes: { "aria-busy": String(!ready) },
        },
        ready &&
          h(
            "div",
            {
              className: "git-panel-ImagePatchView-stage",
              ref: "stage",
              style: this.fit(width, height),
              onMouseDown: this.didMouseDown,
              on: {
                auxclick: (event) => {
                  if (event.button === 1) event.preventDefault();
                },
              },
              title: "Drag the divider to compare. Middle-click to switch Old and New.",
            },
            h(
              "div",
              { className: "git-panel-ImagePatchView-newLayer", dataset: { side: "new" } },
              this.renderComparisonImage("new", width, height),
            ),
            h(
              "div",
              {
                className: "git-panel-ImagePatchView-oldLayer",
                dataset: { side: "old" },
                style: { clipPath: `inset(0 ${100 - this.state.position}% 0 0)` },
              },
              this.renderComparisonImage("old", width, height),
            ),
            h("div", {
              className: "git-panel-ImagePatchView-divider",
              style: { left: `${this.state.position}%` },
              attributes: {
                role: "slider",
                tabindex: "0",
                "aria-label": "Old and new image boundary",
                "aria-orientation": "horizontal",
                "aria-valuemin": "0",
                "aria-valuemax": "100",
                "aria-valuenow": String(Math.round(this.state.position)),
                "aria-valuetext": `${Math.round(this.state.position)}% old, ${100 - Math.round(this.state.position)}% new`,
              },
              on: {
                pointerdown: this.didPointerDown,
                pointermove: this.didPointerMove,
                pointerup: this.didPointerUp,
                pointercancel: this.didPointerUp,
                lostpointercapture: this.didPointerUp,
              },
              onKeyDown: this.didKeyDown,
            }),
          ),
      ),
    );
  }

  render() {
    if (this.props.layout !== "side-by-side") {
      const previewable = (side) => ["ready", "loading"].includes(this.state[side].status);
      return h(
        "div",
        { className: "git-panel-ImagePatchView git-panel-ImagePatchView--unified" },
        sides.every(previewable)
          ? this.renderComparison()
          : sides.map((side) =>
              previewable(side)
                ? this.renderSide(side)
                : h(
                    "p",
                    { className: "git-panel-ImagePatchView-status", dataset: { side } },
                    titles[side],
                    ": ",
                    this.statusMessage(side),
                  ),
            ),
      );
    }
    return h(
      "div",
      { className: "git-panel-ImagePatchView" },
      sides.map((side) => this.renderSide(side)),
    );
  }

  statusMessage(side) {
    return {
      absent: "File absent in this version",
      unsupported: "This version is not a supported image",
      unavailable: "Image unavailable",
      error: "Unable to preview image",
    }[this.state[side].status];
  }

  release(retain = false) {
    this.stopDragging();
    this.request?.abort();
    for (const url of this.urls) {
      if (retain && sides.some((side) => this.state[side].url === url)) continue;
      URL.revokeObjectURL(url);
      this.urls.delete(url);
    }
  }

  willDestroy() {
    this.release();
    this.windowParticipant?.dispose();
  }
}
