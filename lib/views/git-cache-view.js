/** @babel */
/** @jsx h */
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
      <ObserveModel model={this.props.repository} fetchData={this.fetchRepositoryData}>
        {(cache) => (
          <ObserveModel model={cache} fetchData={this.fetchCacheData}>
            {this.renderCache}
          </ObserveModel>
        )}
      </ObserveModel>,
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

    return (
      <div className="git-panel-CacheView" attributes={{ "data-scroll-wheel": "" }}>
        <header>
          <h1>Cache contents</h1>
          <p>
            <span className="badge">{rows.length}</span> cached items
          </p>
        </header>
        <main>
          <p className="git-panel-CacheView-Controls">
            <span className="git-panel-CacheView-Order">
              order
              <SelectBox
                ariaLabel="Cache order"
                onDidChange={this.didSelectItem}
                value={this.state.order}
                items={orders.map((order) => ({ value: order, label: order }))}
              />
            </span>
            <span className="git-panel-CacheView-Clear">
              <button className="btn icon icon-trashcan" onClick={this.clearCache}>
                Clear
              </button>
            </span>
          </p>
          <table>
            <thead>
              <tr>
                <td className="git-panel-CacheView-Key">key</td>
                <td className="git-panel-CacheView-Age">age</td>
                <td className="git-panel-CacheView-Hits">hits</td>
                <td className="git-panel-CacheView-Content">content</td>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="git-panel-CacheView-Row">
                  <td className="git-panel-CacheView-Key">
                    <button className="btn" onClick={() => this.didClickKey(row.key)}>
                      {row.key}
                    </button>
                  </td>
                  <td className="git-panel-CacheView-Age">{this.formatAge(row.age)}</td>
                  <td className="git-panel-CacheView-Hits">{row.hits}</td>
                  <td className="git-panel-CacheView-Content">
                    <code>{row.content}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </main>
      </div>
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
