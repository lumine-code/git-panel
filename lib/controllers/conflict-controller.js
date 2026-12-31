import { View, h } from "../etch/view.js";
import { CompositeDisposable } from "lumine";

import { autobind, showContextMenu } from "../helpers.js";
import { OURS, BASE, THEIRS } from "../models/conflicts/source.js";
import Decoration from "../lumine/decoration.js";
import Octicon from "../lumine/octicon.js";

export default class ConflictController extends View {
  static defaultProps = {
    resolveAsSequence: (sources) => {},
    dismiss: () => {},
  };

  constructor(props, children) {
    super(props, children);
    autobind(this, "showResolveMenu");

    this.state = {
      chosenSide: this.props.conflict.getChosenSide(),
    };

    this.commandSubs = new CompositeDisposable();

    this.initialize();
  }

  willDestroy() {
    this.commandSubs.dispose();
  }

  resolveAsSequence(sources) {
    if (this.props.editor?.isReadOnly?.()) return false;
    this.props.resolveAsSequence(sources);

    this.updateState({
      chosenSide: this.props.conflict.getChosenSide(),
    });
  }

  revert(side) {
    side.isModified() && side.revert();
    side.isBannerModified() && side.revertBanner();
  }

  showResolveMenu(event) {
    event.preventDefault();

    this.commandSubs.dispose();
    this.commandSubs = new CompositeDisposable();
    const target = event.target;

    const commands = {
      "git-panel:resolve-as-ours": {
        description: "Resolve this conflict by keeping the side already here.",
        didDispatch: () => this.resolveAsSequence([OURS]),
      },
      "git-panel:resolve-as-base": {
        description: "Resolve this conflict by keeping the common ancestor's text.",
        didDispatch: () => this.resolveAsSequence([BASE]),
      },
      "git-panel:resolve-as-theirs": {
        description: "Resolve this conflict by keeping the side being merged in.",
        didDispatch: () => this.resolveAsSequence([THEIRS]),
      },
      "git-panel:resolve-as-ours-then-theirs": {
        description: "Keep both sides of this conflict, ours written first.",
        didDispatch: () => this.resolveAsSequence([OURS, THEIRS]),
      },
      "git-panel:resolve-as-theirs-then-ours": {
        description: "Keep both sides of this conflict, theirs written first.",
        didDispatch: () => this.resolveAsSequence([THEIRS, OURS]),
      },
      "git-panel:dismiss-conflict": {
        description: "Hide this conflict's banner without resolving anything.",
        didDispatch: () => this.props.dismiss(),
      },
    };
    for (const [name, command] of Object.entries(commands)) {
      if (name !== "git-panel:dismiss-conflict")
        command.isAvailable = () => !this.props.editor?.isReadOnly?.();
      const dispatch = command.didDispatch;
      command.didDispatch = (event) => {
        event.stopPropagation();
        return dispatch(event);
      };
    }
    commands["git-panel:resolve-as-base"].isAvailable = () =>
      !this.props.editor?.isReadOnly?.() && Boolean(this.props.conflict.getSide(BASE));
    this.commandSubs.add(lumine.commands.add(target, commands));

    const template = [
      { label: "Resolve as Ours", command: "git-panel:resolve-as-ours" },
      ...(this.props.conflict.getSide(BASE)
        ? [{ label: "Resolve as Base", command: "git-panel:resolve-as-base" }]
        : []),
      { label: "Resolve as Theirs", command: "git-panel:resolve-as-theirs" },
      { type: "separator" },
      { label: "Resolve as Ours Then Theirs", command: "git-panel:resolve-as-ours-then-theirs" },
      { label: "Resolve as Theirs Then Ours", command: "git-panel:resolve-as-theirs-then-ours" },
      { type: "separator" },
      { label: "Dismiss Conflict Banner", command: "git-panel:dismiss-conflict" },
    ];

    showContextMenu(target, template);
  }

  render() {
    if (!this.state.chosenSide) {
      const ours = this.props.conflict.getSide(OURS);
      const base = this.props.conflict.getSide(BASE);
      const theirs = this.props.conflict.getSide(THEIRS);

      return h(
        "div",
        null,
        this.renderSide(ours),
        base && this.renderSide(base),
        h(Decoration, {
          key: this.props.conflict.getSeparator().getMarker().id,
          editor: this.props.editor,
          decorable: this.props.conflict.getSeparator().getMarker(),
          type: "line",
          className: "git-panel-ConflictSeparator",
        }),
        this.renderSide(theirs),
      );
    } else if (!this.state.chosenSide.isEmpty()) {
      return h(
        "span",
        { style: { display: "contents" } },
        h(Decoration, {
          editor: this.props.editor,
          decorable: this.state.chosenSide.getMarker(),
          type: "line",
          className: "git-panel-ResolvedLines",
        }),
      );
    } else {
      return h("span", { style: { display: "contents" } }, null);
    }
  }

  renderSide(side) {
    const source = side.getSource();

    return h(
      "div",
      null,
      h(Decoration, {
        key: side.banner.marker.id,
        editor: this.props.editor,
        decorable: side.getBannerMarker(),
        type: "line",
        className: side.getBannerCSSClass(),
      }),
      side.isBannerModified() ||
        h(Decoration, {
          key: "banner-modified-" + side.banner.marker.id,
          editor: this.props.editor,
          decorable: side.getBannerMarker(),
          type: "line",
          className: "git-panel-ConflictUnmodifiedBanner",
        }),
      h(Decoration, {
        key: side.marker.id,
        editor: this.props.editor,
        decorable: side.getMarker(),
        type: "line",
        className: side.getLineCSSClass(),
      }),
      h(
        Decoration,
        {
          key: "block-" + side.marker.id,
          editor: this.props.editor,
          decorable: side.getBlockMarker(),
          type: "block",
          position: side.getBlockPosition(),
        },
        h(
          "div",
          { className: side.getBlockCSSClasses() },
          h(
            "span",
            { className: "git-panel-ResolutionControls" },
            h(
              "button",
              {
                className: "btn btn-sm inline-block",
                onClick: () => this.resolveAsSequence([source]),
              },
              "Use me",
            ),
            (side.isModified() || side.isBannerModified()) &&
              h(
                "button",
                { className: "btn btn-sm inline-block", onClick: () => this.revert(side) },
                "Revert",
              ),
            h(Octicon, {
              icon: "ellipses",
              className: "inline-block",
              onClick: this.showResolveMenu,
            }),
          ),
          h("span", { className: "git-panel-SideDescription" }, source.toUIString()),
        ),
      ),
    );
  }
}
