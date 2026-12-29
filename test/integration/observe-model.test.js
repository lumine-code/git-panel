import { describe, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import { h, flushViews } from "../helpers/etch.js";
import { Disposable } from "lumine";
import ObserveModel from "../../lib/views/observe-model.js";

describe("ObserveModel publication", () => {
  let view;
  afterEach(() => view?.destroy());

  it("starts just one read when the model and its parameters change together", async (t) => {
    const first = { onDidUpdate: () => new Disposable() };
    const second = { onDidUpdate: () => new Disposable() };
    const fetchData = t.mock.fn(async (_model, value) => value);
    const props = {
      model: first,
      fetchParams: ["first"],
      fetchData,
      children: (value) => h("span", {}, value),
    };
    view = new ObserveModel(props);
    await flushViews(() => view.update({ ...props, model: second, fetchParams: ["second"] }));
    await flushViews(async () => {});
    assert.deepEqual(globalThis.callArgs(fetchData), [
      [first, "first"],
      [second, "second"],
    ]);
    assert.equal(view.element.textContent, "second");
  });

  it("publishes the prepared model and matching DOM in one synchronous update", (t) => {
    const order = [];
    const data = { value: 42 };
    const prepareData = t.mock.fn(() => order.push("prepare"));
    view = new ObserveModel({
      model: null,
      fetchData: () => null,
      prepareData,
      synchronousUpdates: true,
      children: (snapshot) => {
        if (snapshot) order.push("render");
        return h("span", {}, snapshot ? snapshot.value : "empty");
      },
    });
    const getActiveModelDataResult = data;
    t.mock.method(view.modelObserver, "getActiveModelData", () => getActiveModelDataResult);
    view.publishModelData();
    assert.deepEqual(globalThis.callArgs(prepareData), [[data]]);
    assert.equal(view.element.textContent, "42");
    assert.deepEqual(order, ["prepare", "render"]);
  });

  it("does not prepare the initial empty model state", async (t) => {
    const prepareData = t.mock.fn();
    view = new ObserveModel({
      model: null,
      fetchData: () => null,
      prepareData,
      synchronousUpdates: true,
      children: (snapshot) => h("span", {}, snapshot === null ? "empty" : "populated"),
    });
    t.mock.method(view.modelObserver, "getActiveModelData", () => null);
    await flushViews(() => view.publishModelData());
    assert.equal(prepareData.mock.callCount(), 0);
    assert.equal(view.element.textContent, "empty");
  });

  it("refreshes seeded data on mount only when requested", async (t) => {
    const model = { onDidUpdate: () => new Disposable() };
    const initialData = { value: "cached" };
    const mockResult = { value: "fresh" };
    const fetchData = t.mock.fn(async () => mockResult);
    const props = {
      model,
      initialData,
      fetchData,
      children: (snapshot) => h("span", {}, snapshot ? snapshot.value : "empty"),
    };
    view = new ObserveModel(props);
    assert.equal(view.element.textContent, "cached");
    assert.equal(fetchData.mock.callCount(), 0);
    await view.destroy();

    view = new ObserveModel({ ...props, refreshInitialData: true });
    assert.equal(view.element.textContent, "cached");
    assert.deepEqual(globalThis.callArgs(fetchData), [[model]]);
    await flushViews(async () => {});
    assert.equal(view.element.textContent, "fresh");
  });

  it("ignores model publication after destruction", (t) => {
    const prepareData = t.mock.fn();
    view = new ObserveModel({
      model: null,
      fetchData: () => null,
      prepareData,
      synchronousUpdates: true,
      children: () => h("span", {}, "initial"),
    });
    const getActiveModelDataResult2 = { value: 42 };
    t.mock.method(view.modelObserver, "getActiveModelData", () => getActiveModelDataResult2);
    view.destroy();
    view.publishModelData();
    assert.equal(prepareData.mock.callCount(), 0);
  });
});
