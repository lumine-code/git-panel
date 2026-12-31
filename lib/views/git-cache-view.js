import { View, h } from "../etch/view.js";
import { inspect } from "util";

import ObserveModel from "./observe-model.js";
import SelectBox from "./select-box.js";
import { autobind } from "../helpers.js";

const sortOrders = {
  "by key": (a, b) => a.key.localeCompare(b.key),
  "oldest first": (a, b) => b.age - a.age,
  "newest first": (a, b) => a.age - b.age,
  "most hits": (a, b) => b.hits - a.hits,
  "fewest hits": (a, b) => a.hits - b.hits,
};

export default class GitCacheView extends View {
  static uriPattern = "lumine-git://debug/cache";

  static buildURI() {
    return this.uriPattern;
  }

  constructor(props, children) {
    super(props, children);
    autobind(
      this,
      "fetchRepositoryData",
      "fetchCacheData",
      "renderCache",
      "didSelectItem",
      "clearCache",
    );

    this.state = {
      order: Object.hasOwn(sortOrders, props.order) ? props.order : "by key",
    };

    this.initialize();
  }

  getURI() {
    return "lumine-git://debug/cache";
  }

  getTitle() {
    return "Git Panel Cache View";
  }

  getAllowedLocations() {
    return ["center"];
  }

  serialize() {
    return null;
  }

  captureCopyState() {
    return { order: this.state.order };
  }

  focus() {
    this.element.querySelector("button, input, select")?.focus();
  }

  fetchRepositoryData(repository) {
    return repository.getCache();
  }

  fetchCacheData(cache) {
    const cached = {};
    const promises = [];
    const now = performance.now();

    for (const [key, value] of cache) {
      cached[key] = {
        hits: value.hits,
        age: now - value.createdAt,
      };

      promises.push(
        value.promise
          .then(
            (payload) => inspect(payload, { depth: 3, breakLength: 30 }),
            (err) => `${err.message}\n${err.stack}`,
          )
          .then((resolved) => {
            cached[key].value = resolved;
          }),
      );
    }

    return Promise.all(promises).then(() => cached);
  }

  render() {
    return h(
      "span",
      { style: { display: "contents" } },
      h(
        ObserveModel,
        { model: this.props.repository, fetchData: this.fetchRepositoryData },
        (cache) =>
          h(ObserveModel, { model: cache, fetchData: this.fetchCacheData }, this.renderCache),
      ),
    );
  }

  renderCache(contents) {
    const rows = Object.keys(contents || {}).map((key) => {
      return {
        key,
        age: contents[key].age,
        hits: contents[key].hits,
        content: contents[key].value,
      };
    });

    rows.sort(sortOrders[this.state.order]);

    const orders = Object.keys(sortOrders);

    return h(
      "div",
      { className: "git-panel-CacheView", attributes: { "data-scroll-wheel": "" } },
      h(
        "header",
        null,
        h("h1", null, "Cache contents"),
        h("p", null, h("span", { className: "badge" }, rows.length), " cached items"),
      ),
      h(
        "main",
        null,
        h(
          "p",
          { className: "git-panel-CacheView-Controls" },
          h(
            "span",
            { className: "git-panel-CacheView-Order" },
            "order",
            h(SelectBox, {
              ariaLabel: "Cache order",
              onDidChange: this.didSelectItem,
              value: this.state.order,
              items: orders.map((order) => ({ value: order, label: order })),
            }),
          ),
          h(
            "span",
            { className: "git-panel-CacheView-Clear" },
            h("button", { className: "btn icon icon-trashcan", onClick: this.clearCache }, "Clear"),
          ),
        ),
        h(
          "table",
          null,
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("td", { className: "git-panel-CacheView-Key" }, "key"),
              h("td", { className: "git-panel-CacheView-Age" }, "age"),
              h("td", { className: "git-panel-CacheView-Hits" }, "hits"),
              h("td", { className: "git-panel-CacheView-Content" }, "content"),
            ),
          ),
          h(
            "tbody",
            null,
            rows.map((row) =>
              h(
                "tr",
                { key: row.key, className: "git-panel-CacheView-Row" },
                h(
                  "td",
                  { className: "git-panel-CacheView-Key" },
                  h(
                    "button",
                    { className: "btn", onClick: () => this.didClickKey(row.key) },
                    row.key,
                  ),
                ),
                h("td", { className: "git-panel-CacheView-Age" }, this.formatAge(row.age)),
                h("td", { className: "git-panel-CacheView-Hits" }, row.hits),
                h("td", { className: "git-panel-CacheView-Content" }, h("code", null, row.content)),
              ),
            ),
          ),
        ),
      ),
    );
  }

  formatAge(ageMs) {
    let remaining = ageMs;
    const parts = [];

    if (remaining > 3600000) {
      const hours = Math.floor(remaining / 3600000);
      parts.push(`${hours}h`);
      remaining -= 3600000 * hours;
    }

    if (remaining > 60000) {
      const minutes = Math.floor(remaining / 60000);
      parts.push(`${minutes}m`);
      remaining -= 60000 * minutes;
    }

    if (remaining > 1000) {
      const seconds = Math.floor(remaining / 1000);
      parts.push(`${seconds}s`);
      remaining -= 1000 * seconds;
    }

    parts.push(`${Math.floor(remaining)}ms`);

    return parts.slice(parts.length - 2).join(" ");
  }

  didSelectItem({ value }) {
    this.updateState({ order: value });
  }

  didClickKey(key) {
    const cache = this.props.repository.getCache();
    if (!cache) {
      return;
    }

    cache.removePrimary(key);
  }

  clearCache() {
    const cache = this.props.repository.getCache();
    if (!cache) {
      return;
    }

    cache.clear();
  }
}
