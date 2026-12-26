"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  getRepositoryWorkingDirectory,
  resolveRepositoryForDirectory,
  resolveRepositoryForPath,
} = require("../../lib/repository-api.js");

describe("repository-api", () => {
  it("reads a repository working directory through the Lumine API", () => {
    const repository = { getWorkingDirectory: () => "/worktree" };
    assert.equal(getRepositoryWorkingDirectory(repository), "/worktree");
    assert.equal(getRepositoryWorkingDirectory(null), null);
  });

  it("handles a repository that has already been destroyed", () => {
    const repository = {
      getWorkingDirectory: () => {
        throw new Error("Repository has been destroyed");
      },
    };

    assert.equal(getRepositoryWorkingDirectory(repository), null);
  });

  it("uses an already registered repository for a path", async () => {
    const repository = {};
    const repositories = {
      getForPath: () => repository,
      resolveForPath: () => {
        throw new Error("should not resolve a cached repository");
      },
    };

    assert.equal(await resolveRepositoryForPath(repositories, "/worktree/file.js"), repository);
  });

  it("resolves an unknown path through the registry", async () => {
    const repository = {};
    const repositories = {
      getForPath: () => null,
      resolveForPath: async () => repository,
    };

    assert.equal(await resolveRepositoryForPath(repositories, "/worktree/file.js"), repository);
  });

  it("resolves a directory through the registry", async () => {
    const repository = {};
    const directory = { getPath: () => "/worktree" };
    const repositories = {
      getForPath: () => null,
      resolveDirectory: async (candidate) => {
        assert.equal(candidate, directory);
        return repository;
      },
    };

    assert.equal(await resolveRepositoryForDirectory(repositories, directory), repository);
  });
});
