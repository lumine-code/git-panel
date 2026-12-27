const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

describe("git-panel lazy bootstrap", () => {
  it("publishes commands and connects services before loading its runtime", () => {
    const root = path.resolve(__dirname, "../..");
    const runtimeApi = path.join(lumine.application.getResourcePath(), "exports", "lumine.js");
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
      const assert = require('node:assert/strict');
      const Module = require('node:module');
      const api = require(${JSON.stringify(runtimeApi)});
      let runtimeLoads = 0, activations = 0, invocations = 0, connected = null, retireOnConnect = false;
      let busySelection;
      class Runtime {
        activate(context) {
          assert.equal(context.entryPointsRegistered, true);
          busySelection = context.busySelection;
          this.activated = true;
          activations++;
        }
        scheduleRerender() {}
        consumeGitPanel() { return new api.Disposable(); }
        consumeDiff(service) {
          connected = service;
          if (retireOnConnect) main.deactivate();
          return new api.Disposable(() => { if (connected === service) connected = null; });
        }
        invokeGitController() { invocations++; }
        invokeRootController() { invocations++; }
        deactivate() { this.activated = false; return Promise.resolve(); }
      }
      const originalLoad = Module._load;
      Module._load = function(request, ...args) {
        if(request === 'lumine') return api;
        if(request === './git-package') { runtimeLoads++; return Runtime; }
        if(request === '@lumine-code/etch') return {setScheduler() {}};
        if(request === './diff-service') throw new Error('Diff reader loaded before first use');
        return originalLoad.call(this, request, ...args);
      };
      let commands, stagingCommands, registrations = 0;
      global.lumine = {
        views: {}, config: {get: () => false},
        repositories: { getActiveRepositoryContext: () => ({workingDirectory: 'current', pinned: true}) },
        window: {confirm() {}, getInitialPaths() {}},
        getConfigDirPath: () => '/unused',
        commands: {add(selector, entries) {
          if (selector === ".git-panel-StagingView") stagingCommands = entries;
          else {
            assert.equal(selector, "lumine-workspace");
            commands = entries;
          }
          registrations++;
          return new api.Disposable(() => registrations--);
        }},
        workspace: {
          addOpener() {return new api.Disposable();},
          onDidAddPaneItem() {return new api.Disposable();},
          getPaneItemForURI() {return undefined;},
        },
      };
      const main = require(${JSON.stringify(path.join(root, "lib/index.js"))});
      assert.equal(main.__esModule, undefined);
      assert.equal(main.then, undefined);
      assert.equal(main.config, undefined);
      assert.equal(main.restoreState, undefined);
      main.initialize();
      main.activate({});
      const service = main.provideGitPanel(); const lease = main.consumeBusySignal({ marker: true });
      const setup = { openInitializeDialog() {}, openCloneDialog() {} };
      const setupLease = main.consumeRepositorySetup(setup);
      const setupProviders = require(${JSON.stringify(path.join(root, "lib/repository-setup.js"))});
      assert.equal(setupProviders.getRepositorySetup(), setup);
      assert.deepEqual(Object.keys(service), ['openGitTab']);
      assert.equal(commands['git-panel:initialize'], undefined);
      assert.equal(commands['git-panel:clone'], undefined);
      assert.equal(runtimeLoads, 0);
      assert.equal(registrations, 2);
      assert.equal(typeof stagingCommands['git-panel:reveal-file'].didDispatch, 'function');
      assert.equal(commands['git-panel:reveal-file'], undefined);
      assert.equal(main.serialize, undefined);
      const diff = main.provideDiff();
      assert.equal(typeof diff.buildPatch, 'function');
      assert.equal(typeof diff.buildPatchURI, 'function');
      assert.equal(main.provideDiff(), diff);
      const fromPackage = Module.createRequire(${JSON.stringify(path.join(root, "lib/index.js"))});
      assert.equal(require.cache[fromPackage.resolve('./items/pane-item-host')], undefined);
      assert.equal(require.cache[fromPackage.resolve('./items/dock-item-location')], undefined);
      assert.equal(commands['git-panel:toggle-commit-preview'].description.length > 0, true);
      const provider = main.busySignal;
      assert.equal(provider.marker, true);
      assert.equal(runtimeLoads, 0);
      commands['git-panel:toggle-commit-preview'].didDispatch();
      assert.equal(runtimeLoads, 1);
      assert.equal(activations, 1);
      assert.equal(invocations, 1);
      assert.equal(busySelection.current, provider);
      const replace = main.consumeBusySignal({ marker: "new" });
      assert.equal(busySelection.current.marker, "new");
      replace.dispose();
      assert.equal(busySelection.current, provider);
      lease.dispose();
      assert.equal(busySelection.current, undefined);
      assert.equal(registrations, 2);
      
      (async () => {
        await main.deactivate();
        assert.equal(setupProviders.getRepositorySetup(), null);
        assert.equal(registrations, 0);
        main.activate({});
        const replacement = { openInitializeDialog() {}, openCloneDialog() {} };
        const replacementLease = main.consumeRepositorySetup(replacement);
        setupLease.dispose();
        assert.equal(setupProviders.getRepositorySetup(), replacement);
        assert.equal(runtimeLoads, 1);
        assert.equal(activations, 2);
        await main.deactivate();
        replacementLease.dispose();
        assert.equal(setupProviders.getRepositorySetup(), null);
        assert.equal(registrations, 0);
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 20000,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});
