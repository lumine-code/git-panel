import { resolveQuery } from "../helpers.js";
import { Disposable, Emitter } from "lumine";

import ModelObserver from "./model-observer.js";

const MAX_COMMITS = 5000;

export default class UserStore {
  constructor({ repository, config }) {
    this.repository = repository;
    this.emitter = new Emitter();
    this.subscribers = 0;
    this.users = [];
    this.added = new Map();
    this.repositoryObserver = new ModelObserver({
      fetchData: (r) =>
        resolveQuery({
          committer: r.getCommitter(),
          authors: r.getAuthors({ max: MAX_COMMITS }),
        }),
      didUpdate: () => this.loadUsers(),
    });
    this.configSubscription = config.observe("git-panel.excludedUsers", (value) => {
      this.excludedUsers = new Set((value || "").split(/\s*,\s*/).filter(Boolean));
      this.loadUsers();
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.repositoryObserver.destroy();
    this.configSubscription.dispose();
    this.emitter.dispose();
  }

  setRepository(repository) {
    if (this.disposed || this.repository === repository) return;
    this.repository = repository;
    this.added.clear();
    if (this.subscribers) this.repositoryObserver.setActiveModel(repository);
  }

  // Only the mounted co-author input needs history. Disengage the observer on
  // close so even an in-flight response cannot publish into a later session.
  onDidUpdate(callback) {
    if (this.disposed) return new Disposable();
    if (++this.subscribers === 1) this.repositoryObserver.setActiveModel(this.repository);
    const subscription = this.emitter.on("did-update", callback);
    return new Disposable(() => {
      subscription.dispose();
      if (--this.subscribers === 0) this.repositoryObserver.setActiveModel(null);
    });
  }

  addUsers(users) {
    if (this.disposed) return;
    for (const author of users) this.added.set(author.getEmail(), author);
    this.last = null;
    this.loadUsers();
  }

  loadUsers() {
    if (this.disposed) return;
    const data = this.repositoryObserver.getActiveModelData();
    if (!data) {
      this.last = null;
      if (this.users.length) this.publish([]);
      return;
    }
    const { authors, committer } = data;
    if (
      this.last?.authors === authors &&
      this.last.committer.matches(committer) &&
      this.last.excludedUsers === this.excludedUsers
    )
      return;

    this.last = { authors, committer, excludedUsers: this.excludedUsers };
    // A Map already preserves first appearance in Git log order. Merge manual
    // additions and apply all filters before notifying the picker once.
    const all = new Map();
    for (const author of authors) all.set(author.getEmail(), author);
    for (const [email, author] of this.added) all.set(email, author);
    const users = [];
    for (const [email, author] of all) {
      if (!author.matches(committer) && !author.isNoReply() && !this.excludedUsers.has(email))
        users.push(author);
    }
    this.publish(users);
  }

  publish(users) {
    this.users = users;
    this.emitter.emit("did-update", users);
  }

  getUsers() {
    return this.users;
  }
}
