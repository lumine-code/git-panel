import { describe, beforeEach, afterEach, it } from "node:test";
import assert from "node:assert/strict";

import fs from "fs";
import os from "os";
import path from "path";
import GitShellOutStrategy from "../../lib/git-shell-out-strategy.js";

describe("Git configuration scope", () => {
  let scratch;
  let configPath;
  let strategy;
  let discover;
  let executeGit;

  beforeEach((t) => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "git-panel-global-config-"));
    configPath = path.join(scratch, "global.gitconfig");
    strategy = new GitShellOutStrategy(path.parse(scratch).root);
    discover = t.mock.method(lumine.repositories, "add", async () => null);
    const originalExecuteGit = lumine.repositories.executeGit.bind(lumine.repositories);
    executeGit = t.mock.method(
      lumine.repositories,
      "executeGit",
      (args, workingDirectory, options) =>
        originalExecuteGit(args, workingDirectory, {
          ...options,
          // Give each real Git invocation its own global config. Changing the
          // renderer environment would not isolate the existing Git worker.
          env: {
            ...options?.env,
            GIT_CONFIG_GLOBAL: configPath,
            GIT_CONFIG_NOSYSTEM: "1",
          },
        }),
    );
  });

  afterEach(() => {
    strategy.destroy();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it("writes a global identity outside a repository", async () => {
    await strategy.setConfig("user.name", "Global Author", { global: true });
    await strategy.setConfig("user.email", "author@example.invalid", { global: true });

    assert.equal(discover.mock.callCount(), 0);
    assert.equal(await strategy.getConfig("user.name"), "Global Author");
    assert.equal(await strategy.getConfig("user.email"), "author@example.invalid");
    assert.ok(fs.readFileSync(configPath, "utf8").includes("Global Author"));
  });

  it("replaces all global values when requested", async () => {
    fs.writeFileSync(configPath, "[user]\n\tname = First Author\n\tname = Second Author\n");

    await strategy.setConfig("user.name", "Replacement Author", {
      global: true,
      replaceAll: true,
    });

    assert.equal(await strategy.getConfig("user.name"), "Replacement Author");
    const config = fs.readFileSync(configPath, "utf8");
    assert.ok(!config.includes("First Author"));
    assert.ok(!config.includes("Second Author"));
  });

  it("still requires a repository for local configuration", async () => {
    await assert.rejects(
      strategy.setConfig("user.name", "Local Author"),
      (error) =>
        error instanceof Error &&
        /the directory does not belong to a Git repository/.test(error.message),
    );

    assert.equal(executeGit.mock.callCount(), 0);
    assert.equal(fs.existsSync(configPath), false);
  });
});
