import { describe, it } from "node:test";
import assert from "node:assert/strict";

// Ported from pulsar-edit/github test/async-queue.test.js. The
// upstream `assert.async.*` polling assertions become an inline `until` helper.
import { autobind } from "../../lib/helpers.js";
import AsyncQueue from "../../lib/async-queue.js";

// AsyncQueue schedules purely through promise chains, so yielding the microtask
// queue lets it make progress.
async function until(predicate, maxTicks = 10000) {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("timed out waiting for condition");
}

class Task {
  constructor(name, error) {
    autobind(this, "run", "finish");

    this.name = name;
    this.error = error;
    this.started = false;
    this.finished = false;
  }

  run() {
    this.started = true;
    this.finished = false;
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  finish() {
    this.finished = true;
    if (this.error) {
      this.reject(new Error(this.name));
    } else {
      this.resolve(this.name);
    }
  }
}

describe("AsyncQueue", () => {
  it("runs items in parallel up to the set max", async () => {
    const queue = new AsyncQueue({ parallelism: 3 });

    const tasks = [
      new Task("task 1"),
      new Task("task 2", true),
      new Task("task 3"),
      new Task("task 4"),
      new Task("task 5"),
    ];
    const results = [false, false, false, false, false];
    const errors = [false, false, false, false, false];

    const p0 = queue.push(() => tasks[0].run());
    const p1 = queue.push(() => tasks[1].run());
    queue.push(() => tasks[2].run());
    queue.push(() => tasks[3].run());
    queue.push(() => tasks[4].run());

    p0.then((value) => (results[0] = value)).catch((err) => (errors[0] = err));
    p1.then((value) => (results[1] = value)).catch((err) => (errors[1] = err));

    assert.equal(tasks[0].started, true);
    assert.equal(tasks[1].started, true);
    assert.equal(tasks[2].started, true);
    assert.equal(tasks[3].started, false);
    assert.equal(tasks[4].started, false);

    assert.equal(results[0], false);

    tasks[0].finish();
    assert.equal(tasks[0].finished, true);
    await until(() => results[0] === "task 1");
    assert.equal(tasks[1].finished, false);
    assert.equal(results[1], false);

    assert.equal(tasks[3].started, true);
    assert.equal(tasks[4].started, false);

    tasks[1].finish();
    assert.equal(tasks[1].finished, true);
    assert.equal(tasks[2].finished, false);
    await until(() => errors[1] && errors[1].message === "task 2");

    assert.equal(tasks[4].started, true);
  });

  it("runs non-parallelizable tasks serially", async () => {
    const queue = new AsyncQueue({ parallelism: 3 });

    const tasks = [
      new Task("task 1"),
      new Task("task 2"),
      new Task("task 3"),
      new Task("task 4"),
      new Task("task 5"),
      new Task("task 6"),
    ];

    const p0 = queue.push(() => tasks[0].run());
    const p1 = queue.push(() => tasks[1].run());
    const p2 = queue.push(() => tasks[2].run(), { parallel: false });
    const p3 = queue.push(() => tasks[3].run(), { parallel: false });
    queue.push(() => tasks[4].run());
    queue.push(() => tasks[5].run());

    assert.equal(tasks[0].started, true);
    assert.equal(tasks[1].started, true);
    assert.equal(tasks[2].started, false); // not parallelizable!!
    assert.equal(tasks[3].started, false);
    assert.equal(tasks[4].started, false);
    assert.equal(tasks[5].started, false);

    tasks[0].finish();
    await p0;
    assert.equal(tasks[2].started, false); // still can't be started
    assert.equal(tasks[3].started, false);

    tasks[1].finish();
    await p1;
    await until(() => tasks[2].started);
    assert.equal(tasks[3].started, false); // still can't be started

    tasks[2].finish();
    await p2;
    await until(() => tasks[3].started);
    assert.equal(tasks[4].started, false); // 3 is non-parallelizable so 4 can't start

    tasks[3].finish();
    await p3;
    await until(() => tasks[4].started); // both can start since they are parallelizable
    assert.equal(tasks[5].started, true);
  });

  it("continues to work when tasks throw synchronous errors", async () => {
    const queue = new AsyncQueue({ parallelism: 1 });

    const p1 = queue.push(() => {
      throw new Error("error thrown from task 1");
    });
    const p2 = queue.push(() => new Promise((res) => res(2)));

    let threw = false;
    try {
      await p1;
    } catch (err) {
      threw = true;
    }
    assert.equal(threw, true);
    assert.equal(await p2, 2);
  });
});
