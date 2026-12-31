import { ListViewport } from "lumine";
import { PureView, View, h } from "../etch/view.js";
import Author from "../models/author.js";

let nextId = 0;

class AuthorOption extends PureView {
  constructor(props) {
    super(props);
    this.initialize();
  }

  rebind(author, index) {
    this.update(this.props.picker.optionProps(author, index));
  }

  isCurrent() {
    const { picker, author, index } = this.props;
    return (
      !this.destroyed &&
      !picker.destroyed &&
      picker.state.open &&
      this.element.parentElement === picker.refs.menu &&
      picker.viewport?.elementAt(index) === this.element &&
      picker.getOptions()[index] === author
    );
  }

  hover = (event) => {
    const { picker, index } = this.props;
    if (
      event.pointerType === "touch" ||
      index === picker.state.focused ||
      !this.isCurrent() ||
      picker.refs.menu.hasAttribute("data-scroll-hover-muted")
    )
      return;
    picker.requestReveal = false;
    picker.updateState({ focused: index });
  };

  click = () => {
    if (this.isCurrent()) this.props.picker.selectAuthor(this.props.author);
  };

  render() {
    const { picker, author, index, count, focused, renderOption } = this.props;
    return h(
      "div",
      {
        id: `${picker.menuId}-${index}`,
        attributes: {
          role: "option",
          "aria-selected": String(focused),
          "aria-posinset": String(index + 1),
          "aria-setsize": String(count),
        },
        className: `Select__option${focused ? " Select__option--is-focused" : ""}`,
        onMouseDown: (event) => event.preventDefault(),
        on: { pointermove: this.hover },
        onClick: this.click,
      },
      renderOption?.(author) || author.getFullName() || "Add new author",
    );
  }
}

/** Native multi-author picker. Search and keyboard movement update this view alone. */
export default class CoAuthorSelect extends View {
  static defaultProps = { options: [], value: [], placeholder: "Co-Authors" };

  constructor(props, children) {
    super(props, children);
    this.state = { search: "", open: false, focused: 0 };
    this.menuId = `git-panel-co-author-${++nextId}`;
    this.initialize();
  }

  deriveState() {
    // A history refresh can insert authors above a pending keyboard choice.
    // Preserve the choice by email, including when Git returned new objects.
    const before = this.filtered;
    if (!this.state.open || before?.search !== this.state.search) return;
    const options = this.getOptions();
    if (before.options === options) return;
    const author = before.options[this.state.focused];
    const index =
      author && !author.isNew()
        ? options.findIndex((option) => option.getEmail() === author.getEmail())
        : -1;
    const focused = index < 0 ? Math.min(this.state.focused, options.length - 1) : index;
    if (focused !== this.state.focused) this.state = { ...this.state, focused };
  }

  getOptions() {
    const { options: authors, value } = this.props;
    const { search } = this.state;
    const cached = this.filtered;
    if (cached && cached.authors === authors && cached.value === value && cached.search === search)
      return cached.options;
    const selected = new Set((value || []).map((author) => author.getEmail()));
    const query = search.toLowerCase();
    const options = authors.filter((author) => {
      const email = author.getEmail();
      return (
        !selected.has(email) &&
        (!query ||
          author.getFullName()?.toLowerCase().includes(query) ||
          email?.toLowerCase().includes(query) ||
          author.getLogin()?.toLowerCase().includes(query))
      );
    });
    options.push(Author.createNew("Add new author", search));
    this.filtered = { authors, value, search, options };
    return options;
  }

  focusedIndex() {
    return Math.min(this.state.focused, this.getOptions().length - 1);
  }

  getFocusedAuthor() {
    return this.getOptions()[this.focusedIndex()];
  }

  selectAuthor = (author) => {
    const value = this.props.value || [];
    this.updateState({ search: "", open: false, focused: 0 });
    this.props.onChange?.([...value, author]);
  };

  removeAuthor = (author) => {
    this.props.onChange?.((this.props.value || []).filter((selected) => selected !== author));
  };

  inputChanged = (event) => {
    this.requestReveal = true;
    this.updateState({ search: event.target.value, focused: 0, open: true });
  };

  handleKey(keyCode, event) {
    let handled = true;
    if ([38, 40, 33, 34, 35, 36].includes(keyCode)) {
      const options = this.getOptions();
      const delta = keyCode === 38 ? -1 : keyCode === 40 ? 1 : keyCode === 33 ? -10 : 10;
      const focused =
        keyCode === 36
          ? 0
          : keyCode === 35
            ? options.length - 1
            : Math.max(
                0,
                Math.min(options.length - 1, this.focusedIndex() + (this.state.open ? delta : 0)),
              );
      this.requestReveal = true;
      this.updateState({ open: true, focused });
    } else if ((keyCode === 13 || keyCode === 9) && this.state.open) {
      this.selectAuthor(this.getFocusedAuthor());
    } else if (keyCode === 27 && this.state.open) {
      this.updateState({ open: false });
    } else if (keyCode === 8 && !this.state.search && this.props.value?.length) {
      this.removeAuthor(this.props.value[this.props.value.length - 1]);
    } else {
      handled = false;
    }
    if (handled) {
      event?.preventDefault?.();
      event?.stopPropagation?.();
    } else {
      event?.abortKeyBinding?.();
    }
    return handled;
  }

  keyDown = (event) => this.handleKey(event.keyCode || event.which, event);

  blur = (event) => {
    if (!this.element.contains(event.relatedTarget)) this.updateState({ open: false });
  };

  focus() {
    this.refs.input?.focus();
  }

  optionProps(author, index) {
    return {
      picker: this,
      author,
      index,
      count: this.getOptions().length,
      focused: this.activeIndex === index,
      renderOption: this.props.renderOption,
    };
  }

  didUpdate(previous, previousState) {
    if (!this.state.open) return this.disposeMenu();
    const { menu } = this.refs;
    const options = this.getOptions();
    const lastIndex = this.activeIndex;
    this.activeIndex = this.focusedIndex();
    // Keep the active descendant in the DOM during manual scrolling. Only an
    // explicit navigation or query should move the viewport to the selection.
    const reveal = this.requestReveal;
    this.requestReveal = false;
    if (reveal) lumine.scrollbars.interrupt(menu);
    this.viewport ??= new ListViewport(menu, menu, {
      key: (author) => author.getEmail(),
      estimate: 28,
      threshold: 100,
      pinned: () => [this.viewport.items[this.activeIndex]?.getEmail()],
      mount: (author, index) => new AuthorOption(this.optionProps(author, index)),
    });
    if (this.viewport.items !== options || previous.renderOption !== this.props.renderOption) {
      this.viewport.setItems(options, { preserve: previousState.search === this.state.search });
    } else if (lastIndex !== this.activeIndex) {
      for (const index of [lastIndex, this.activeIndex])
        this.viewport.mounted.get(index)?.rebind(options[index], index);
    }
    this.refs.focused = reveal
      ? this.viewport.reveal(this.activeIndex)
      : this.viewport.ensure(this.activeIndex);
  }

  disposeMenu() {
    this.viewport?.dispose();
    this.viewport = null;
    this.filtered = null;
    this.refs.focused = null;
    this.requestReveal = false;
  }

  willDestroy() {
    this.disposeMenu();
  }

  render() {
    return h(
      "div",
      { className: this.props.className, on: { focusout: this.blur } },
      h(
        "div",
        { className: "Select__control" },
        h(
          "div",
          { className: "Select__value-container" },
          (this.props.value || []).map((author) =>
            h(
              "span",
              { key: author.getEmail(), className: "Select__multi-value" },
              this.props.renderValue?.(author) || author.getFullName() || author.getEmail(),
              h(
                "button",
                {
                  className: "Select__multi-value__remove",
                  type: "button",
                  attributes: {
                    "aria-label": `Remove ${author.getFullName() || author.getEmail()}`,
                  },
                  onClick: () => this.removeAuthor(author),
                },
                "×",
              ),
            ),
          ),
          h(
            "span",
            { className: "Select__input-container" },
            h("input", {
              ref: "input",
              type: "text",
              value: this.state.search,
              placeholder: this.props.placeholder,
              tabIndex: this.props.tabIndex,
              attributes: {
                role: "combobox",
                "aria-label": "Co-authors",
                "aria-autocomplete": "list",
                "aria-expanded": this.state.open ? "true" : "false",
                "aria-controls": this.menuId,
                ...(this.state.open
                  ? { "aria-activedescendant": `${this.menuId}-${this.focusedIndex()}` }
                  : {}),
              },
              onInput: this.inputChanged,
              onKeyDown: this.keyDown,
            }),
          ),
        ),
      ),
      this.state.open &&
        h("div", {
          ref: "menu",
          id: this.menuId,
          className: "Select__menu",
          attributes: { "data-scroll-wheel": "" },
          role: "listbox",
        }),
    );
  }
}
