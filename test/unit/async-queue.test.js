"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { default: AsyncQueue } = require("../../lib/async-queue.js");

// Ported from pulsar-edit/github test/async-queue.test.js.
function enqueue(queue, parallel = true) {
  const started = Promise.withResolvers();
  const task = Promise.withResolvers();
  const item = { running: false, started: started.promise, ...task };
  item.result = queue.push(
    () => {
      item.running = true;
      started.resolve();
      return task.promise;
    },
    { parallel },
  );
  return item;
}

describe("AsyncQueue", () => {
  it("runs items in parallel up to the set max", async () => {
    const queue = new AsyncQueue({ parallelism: 3 });
    const tasks = Array.from({ length: 5 }, () => enqueue(queue));
    const [first, second, third, fourth, fifth] = tasks;
    const running = () => tasks.map((item) => item.running);
    assert.deepEqual(running(), [true, true, true, false, false]);

    let secondSettled = false;
    const rejected = assert.rejects(second.result, /task 2/).then(() => {
      secondSettled = true;
    });
    first.resolve("task 1");
    assert.equal(await first.result, "task 1");
    await fourth.started;
    assert.equal(secondSettled, false);
    assert.equal(fifth.running, false);

    second.reject(new Error("task 2"));
    await rejected;
    await fifth.started;
    assert.equal(fifth.running, true);

    for (const task of [third, fourth, fifth]) task.resolve();
    await Promise.all([third.result, fourth.result, fifth.result]);
  });

  it("runs non-parallelizable tasks serially", async () => {
    const queue = new AsyncQueue({ parallelism: 3 });
    const tasks = [true, true, false, false, true, true].map((parallel) =>
      enqueue(queue, parallel),
    );
    const [first, second, third, fourth, fifth, sixth] = tasks;
    assert.deepEqual(
      tasks.map((item) => item.running),
      [true, true, false, false, false, false],
    );

    first.resolve();
    await first.result;
    assert.equal(third.running, false);
    assert.equal(fourth.running, false);

    second.resolve();
    await third.started;
    assert.equal(fourth.running, false);
    third.resolve();
    await fourth.started;
    assert.equal(fifth.running, false);

    fourth.resolve();
    await fifth.started;
    assert.equal(sixth.running, true);
    fifth.resolve();
    sixth.resolve();
    await Promise.all(tasks.map((item) => item.result));
  });

  it("continues to work when tasks throw synchronous errors", async () => {
    const queue = new AsyncQueue({ parallelism: 1 });
    const first = queue.push(() => {
      throw new Error("error thrown from task 1");
    });
    const second = queue.push(() => Promise.resolve(2));
    await assert.rejects(first, /error thrown from task 1/);
    assert.equal(await second, 2);
  });
});
