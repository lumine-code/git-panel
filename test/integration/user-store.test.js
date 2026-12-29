import { it } from "node:test";
import assert from "node:assert/strict";
import { Disposable, Emitter } from "lumine";
import UserStore from "../../lib/models/user-store.js";
import Author from "../../lib/models/author.js";

function setup(t, history) {
  const committer = new Author("self@example.test", "Self");
  function repository(getAuthors) {
    const emitter = new Emitter();
    t.after(() => emitter.dispose());
    return {
      getAuthors: t.mock.fn(getAuthors),
      getCommitter: async () => committer,
      onDidUpdate: (callback) => emitter.on("change", callback),
      refresh: () => emitter.emit("change"),
    };
  }
  const initial = repository(history);
  let exclude;
  const config = {
    observe(key, callback) {
      exclude = callback;
      callback("");
      return new Disposable();
    },
  };
  const store = new UserStore({ repository: initial, config });
  t.after(() => store.dispose());
  const settled = () => store.repositoryObserver.getLastModelDataRefreshPromise();
  return { store, initial, repository, exclude, settled };
}

it("ignores late co-author history after closing the picker or changing repositories", async (t) => {
  const slow = Promise.withResolvers();
  const { store, initial, repository, settled } = setup(t, () => slow.promise);
  const stale = new Author("stale@example.test", "Stale");
  const current = new Author("current@example.test", "Current");
  assert.equal(initial.getAuthors.mock.callCount(), 0);
  const first = store.onDidUpdate(() => assert.fail("Closed picker received authors"));
  const old = settled();
  first.dispose();
  initial.refresh();
  assert.equal(initial.getAuthors.mock.callCount(), 1);
  const next = Promise.withResolvers();
  initial.getAuthors.mock.mockImplementation(() => next.promise);
  const changes = [];
  const second = store.onDidUpdate((authors) => changes.push(authors));
  const previous = settled();
  store.setRepository(repository(async () => [current]));
  await settled();
  slow.resolve([stale]);
  next.resolve([stale]);
  await Promise.all([old, previous]);
  assert.deepEqual(changes, [[current]]);
  second.dispose();
});

it("publishes the current authors once per change and preserves Git order", async (t) => {
  const first = new Author("z@example.test", "Z");
  const second = new Author("a@example.test", "A");
  const extra = new Author("manual@example.test", "Manual");
  let authors = [first, second, first, new Author("self@example.test", "Myself")];
  const { store, initial, exclude, settled } = setup(t, async () => authors);
  const changed = t.mock.fn();
  const picker = store.onDidUpdate(changed);
  const another = store.onDidUpdate(() => {});
  await settled();
  assert.deepEqual(store.getUsers(), [first, second]);
  assert.equal(initial.getAuthors.mock.callCount(), 1);
  another.dispose();
  initial.refresh();
  await settled();
  assert.equal(changed.mock.callCount(), 1);
  store.addUsers([extra]);
  assert.deepEqual(store.getUsers(), [first, second, extra]);
  exclude(second.getEmail());
  assert.deepEqual(store.getUsers(), [first, extra]);
  authors = [second];
  initial.refresh();
  await settled();
  assert.deepEqual(store.getUsers(), [extra]);
  assert.equal(changed.mock.callCount(), 4);
  picker.dispose();
});
