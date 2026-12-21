import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentInstanceHost, resolveDefaultElectronUserDataDirs, seedSecondaryIdeStateDb } from './agent-instance-host.mjs';
import { createExitPoolScheduler } from './exit-pool-scheduler.mjs';

function child() { const listeners = {}; return { pid: 77, once(event, fn) { listeners[event] = fn; }, emit(event, ...args) { listeners[event]?.(...args); } }; }

test('a stopping instance cannot be restarted or removed before its process exits', () => {
  const process = child(); process.kill = () => true;
  let launches = 0;
  const host = createAgentInstanceHost({ platform: 'linux', launcher: { plan: () => ({}), launch: () => { launches++; return process; } }, isAuthenticated: () => true, isProxyReady: () => true });
  host.create({ alias: 'cc1', appId: 'claude-code' });
  host.start('cc1'); process.emit('spawn');
  assert.equal(host.stop('cc1').status, 'stopping');
  assert.throws(() => host.start('cc1'), { code: 'AGENT_ALREADY_RUNNING' });
  assert.throws(() => host.remove('cc1'), { code: 'AGENT_ACTIVE' });
  assert.equal(launches, 1);
  process.emit('exit', 0, null);
  assert.equal(host.remove('cc1'), true);
});

test('instance host creates named profiles and starts only by alias after auth and proxy checks', () => {
  const processes = []; const launcher = { plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'immediate', command: app.template.launch.argv[0], args: [], envKeys: ['HTTP_PROXY'] }), launch: app => { const p = child(); processes.push({ app, p }); return p; } };
  const host = createAgentInstanceHost({ platform: 'linux', launcher, isAuthenticated: () => true, isProxyReady: () => true });
  assert.deepEqual(host.list(), []);
  const profile = host.create({ alias: 'cc1', appId: 'claude-code', credentialSlotIds: [] });
  assert.equal(profile.id, 'cc1');
  assert.throws(() => host.start('unknown'), { code: 'AGENT_INSTANCE_NOT_FOUND' });
  const started = host.start('cc1');
  assert.deepEqual(started, { id: 'cc1', appId: 'claude-code', status: 'starting', activation: 'immediate', pid: 77, error: null });
  assert.equal(processes.length, 1);
  processes[0].p.emit('spawn'); assert.equal(host.status('cc1').status, 'running');
  assert.throws(() => host.start('cc1'), { code: 'AGENT_ALREADY_RUNNING' });
});

test('instance host inspects the selected app before creating an instance', async () => {
  const launcher = {
    plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'immediate', command: app.template.launch.argv[0] }),
    detect: async () => ({ status: 'installed', path: 'C:\\Apps\\Claude\\claude.exe', command: 'claude' }),
    launch: () => child(),
  };
  const host = createAgentInstanceHost({ platform: 'windows', launcher, isAuthenticated: () => false, isProxyReady: () => false });
  const result = await host.inspect('claude-code');
  assert.deepEqual(result, { appId: 'claude-code', status: 'installed', activation: 'immediate', path: 'C:\\Apps\\Claude\\claude.exe', command: 'claude' });
});

test('instance host refuses launch without auth or local proxy and never accepts caller command data', () => {
  const launcher = { plan: () => ({}), launch: () => { throw new Error('must not launch'); } };
  const unauthenticated = createAgentInstanceHost({ platform: 'linux', launcher, isAuthenticated: () => false, isProxyReady: () => true });
  unauthenticated.create({ alias: 'cc1', appId: 'claude-code' });
  assert.throws(() => unauthenticated.start('cc1'), { code: 'AUTH_REQUIRED' });
  const noProxy = createAgentInstanceHost({ platform: 'linux', launcher, isAuthenticated: () => true, isProxyReady: () => false });
  noProxy.create({ alias: 'cc1', appId: 'claude-code' });
  assert.throws(() => noProxy.start('cc1'), { code: 'LOCAL_PROXY_NOT_READY' });
  assert.throws(() => noProxy.create({ alias: 'cc2', appId: 'claude-code', command: 'powershell', path: 'C:\\evil' }), { code: 'PROFILE_INPUT_NOT_ALLOWED' });
});

test('default main instance launches with native profile while secondary enterprise instances isolate user-data-dir', () => {
  const launched = [];
  const launcher = {
    plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0], args: [], envKeys: ['HTTP_PROXY'] }),
    launch: () => { throw new Error('expected launchWithSafeContext'); },
    launchWithSafeContext: (app, augmentation) => {
      launched.push({ appId: app.id, augmentation });
      const p = child();
      p.kill = () => true;
      return p;
    },
  };
  const host = createAgentInstanceHost({
    platform: 'windows',
    launcher,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    scopeProvider: () => 'device-scope-abc',
    profileRootDir: 'C:\\Users\\Demo\\AppData\\Roaming\\dingtu',
  });
  host.create({ alias: 'main', appId: 'antigravity', credentialSlotIds: [] });
  host.start('main');
  host.create({ alias: 'cursor-2', appId: 'cursor', credentialSlotIds: [] });
  host.start('cursor-2');

  assert.equal(launched.length, 2);
  assert.equal(launched[0].appId, 'antigravity');
  assert.equal(launched[0].augmentation.envPatch.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(launched[0].augmentation.envPatch.no_proxy, '127.0.0.1,localhost,::1');
  assert.equal(launched[0].augmentation.extraArgs.some(a => a.startsWith('--user-data-dir=')), false);
  assert.equal(launched[0].augmentation.extraArgs.includes('--proxy-server=http://127.0.0.1:17899'), true);

  assert.equal(launched[1].appId, 'cursor');
  assert.equal(launched[1].augmentation.extraArgs.some(a => a.startsWith('--user-data-dir=') && a.includes('workbench-profiles')), true);

  host.create({ alias: 'codex-desktop-main', appId: 'codex-desktop', credentialSlotIds: [] });
  host.start('codex-desktop-main');
  assert.equal(launched[2].appId, 'codex-desktop');
  assert.equal(launched[2].augmentation.extraArgs.some(a => a.startsWith('--user-data-dir=')), false);
  const stopped = host.stopAllForApp('codex');
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].status, 'stopping');
});

test('shellActivated MSIX launches allow re-activation cleanly without spurious AGENT_ALREADY_RUNNING', () => {
  let launchCount = 0;
  const host = createAgentInstanceHost({
    platform: 'windows',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
      launch: () => child(),
      launchWithSafeContext: () => {
        launchCount += 1;
        const p = child();
        p.spawnfile = 'explorer.exe';
        p.dingtuShellActivated = true;
        return p;
      },
    },
  });
  host.create({ alias: 'codex-desktop-main', appId: 'codex-desktop', credentialSlotIds: [] });
  const first = host.start('codex-desktop-main');
  assert.equal(first.status, 'starting');
  const second = host.start('codex-desktop-main');
  assert.equal(second.status, 'starting');
  assert.equal(launchCount, 2);
  const stopped = host.stop('codex-desktop-main');
  assert.equal(stopped.status, 'stopped');
});

test('forceClearApp resets stuck stopping records after OS process termination so relaunch succeeds on first click', () => {
  const proc = child();
  proc.kill = () => true;
  let launches = 0;
  const host = createAgentInstanceHost({
    platform: 'windows',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
      launch: () => { launches += 1; return proc; },
    },
  });
  host.create({ alias: 'antigravity-main', appId: 'antigravity' });
  host.start('antigravity-main');
  proc.emit('spawn');
  assert.equal(host.stopAllForApp('antigravity')[0].status, 'stopping');
  assert.throws(() => host.start('antigravity-main'), { code: 'AGENT_ALREADY_RUNNING' });
  assert.equal(host.forceClearApp('antigravity'), 1);
  assert.equal(host.start('antigravity-main').status, 'starting');
  assert.equal(launches, 2);
});

test('instance host ensure idempotently reuses same-app profiles and syncs relayId while rejecting cross-app conflicts and preserving strict create', () => {
  let launches = 0;
  const resolvedRelays = [];
  const host = createAgentInstanceHost({
    platform: 'windows',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    relayResolver: id => {
      resolvedRelays.push(id);
      return { id, protocol: 'openai', baseUrl: `https://${id}.example.test/v1` };
    },
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
      launch: () => { launches += 1; const p = child(); p.kill = () => true; return p; },
    },
  });

  const p1 = host.ensure({ alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [], relayId: 'relay-us-1' });
  assert.equal(p1.id, 'antigravity-main');
  assert.equal(p1.relayId, 'relay-us-1');

  // Repeat ensure for the same appId succeeds idempotently and updates relayId
  const p2 = host.ensure({ alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [], relayId: 'relay-jp-2' });
  assert.equal(p2.id, 'antigravity-main');
  assert.equal(p2.relayId, 'relay-jp-2');
  assert.equal(host.list().length, 1);

  // Strict create MUST still throw PROFILE_ALIAS_CONFLICT on duplicate alias (same or cross app)
  assert.throws(() => host.create({ alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [] }), { code: 'PROFILE_ALIAS_CONFLICT' });
  assert.throws(() => host.create({ alias: 'antigravity-main', appId: 'cursor', credentialSlotIds: [] }), { code: 'PROFILE_ALIAS_CONFLICT' });

  // Cross-app ensure MUST strictly throw PROFILE_ALIAS_CONFLICT and never overwrite existing appId
  assert.throws(() => host.ensure({ alias: 'antigravity-main', appId: 'codex-desktop', credentialSlotIds: [] }), { code: 'PROFILE_ALIAS_CONFLICT' });
  assert.equal(host.list()[0].appId, 'antigravity');
  assert.equal(host.list()[0].relayId, 'relay-jp-2');

  // Starting the ensured profile resolves the updated relayId cleanly
  assert.equal(host.start('antigravity-main').status, 'starting');
  assert.equal(launches, 1);
  assert.deepEqual(resolvedRelays, ['relay-jp-2']);
});

test('instance host forwards synchronous extraArgs and invokes onInstanceExit on termination', () => {
  const seenExtraArgs = [];
  const exited = [];
  let spawnedProc = null;
  const host = createAgentInstanceHost({
    platform: 'windows',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    onInstanceExit: info => exited.push(info),
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
      launch: () => child(),
      launchWithSafeContext: (app, aug) => {
        seenExtraArgs.push(aug?.extraArgs || []);
        spawnedProc = child();
        spawnedProc.kill = () => true;
        return spawnedProc;
      },
    },
  });
  host.create({ alias: 'ag-cap', appId: 'antigravity' });
  const rec = host.start('ag-cap', {
    extraArgs: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=45678'],
  });
  assert.equal(rec.status, 'starting');
  assert.deepEqual(seenExtraArgs[0].slice(-2), ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=45678']);
  spawnedProc.emit('exit', 0, null);
  assert.deepEqual(exited, [{ id: 'ag-cap', appId: 'antigravity', shellActivated: false, exitCode: 0 }]);
});

test('seedSecondaryIdeStateDb clones state.vscdb while stripping auth, account, and telemetry keys', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-seed-vscdb-'));
  try {
    const appDataDir = path.join(tmp, 'appdata');
    const sourceGlobal = path.join(appDataDir, 'Cursor', 'User', 'globalStorage');
    const profileDir = path.join(tmp, 'profile-cursor-2');
    mkdirSync(sourceGlobal, { recursive: true });
    const sourceDbPath = path.join(sourceGlobal, 'state.vscdb');
    const srcDb = new DatabaseSync(sourceDbPath);
    srcDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    const ins = srcDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
    ins.run('workbench.colorTheme', 'Default Dark Modern');
    ins.run('cursorAuth/accessToken', 'secret-cursor-jwt');
    ins.run('cursorAuth/cachedEmail', 'main@dingtu.test');
    ins.run('antigravityAuthStatus', '{"token":"secret"}');
    ins.run('telemetry.machineId', 'a'.repeat(64));
    ins.run('telemetry.macMachineId', 'b'.repeat(64));
    ins.run('telemetry.devDeviceId', '11111111-1111-4111-8111-111111111111');
    ins.run('telemetry.sqmId', '{11111111-1111-4111-8111-111111111111}');
    ins.run('storage.serviceMachineId', 'main-machine-id');
    ins.run('secret://github.auth', 'gho_secret');
    srcDb.close();

    const ok = seedSecondaryIdeStateDb('cursor', profileDir, 'windows', appDataDir);
    assert.equal(ok, true);
    const clonedDbPath = path.join(profileDir, 'User', 'globalStorage', 'state.vscdb');
    assert.equal(existsSync(clonedDbPath), true);

    const dstDb = new DatabaseSync(clonedDbPath, { open: true, readOnly: true });
    const rows = dstDb.prepare('SELECT key, value FROM ItemTable').all();
    dstDb.close();
    const map = new Map(rows.map(r => [r.key, String(r.value)]));
    assert.equal(map.get('workbench.colorTheme'), 'Default Dark Modern');
    assert.equal(map.has('cursorAuth/accessToken'), false);
    assert.equal(map.has('cursorAuth/cachedEmail'), false);
    assert.equal(map.has('antigravityAuthStatus'), false);
    assert.equal(map.has('telemetry.machineId'), false);
    assert.equal(map.has('telemetry.macMachineId'), false);
    assert.equal(map.has('telemetry.devDeviceId'), false);
    assert.equal(map.has('telemetry.sqmId'), false);
    assert.equal(map.has('storage.serviceMachineId'), false);
    assert.equal(map.has('secret://github.auth'), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('agent-instance-host resolves default Electron & MSIX userDataDirs and launches isolated profile without geo spoofing', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-agent-geo-'));
  try {
    const appData = path.join(tmp, 'AppData', 'Roaming');
    const localAppData = path.join(tmp, 'AppData', 'Local');
    const msixCodexDir = path.join(localAppData, 'Packages', 'OpenAI.Codex_1.0_x64__pzs8', 'LocalCache', 'Roaming', 'Codex');
    const agDir = path.join(appData, 'Antigravity');
    mkdirSync(msixCodexDir, { recursive: true });
    mkdirSync(agDir, { recursive: true });

    const codexDirs = resolveDefaultElectronUserDataDirs('codex-desktop', {
      platform: 'windows',
      homeDir: tmp,
      appDataDir: appData,
      localAppDataDir: localAppData,
    });
    assert.deepEqual(codexDirs, [msixCodexDir]);
    assert.deepEqual(resolveDefaultElectronUserDataDirs('antigravity', {
      platform: 'windows',
      homeDir: tmp,
      appDataDir: appData,
      localAppDataDir: localAppData,
    }), [agDir]);

    const launched = [];
    const host = createAgentInstanceHost({
      platform: 'linux',
      profileRootDir: path.join(tmp, 'profiles'),
      scopeProvider: () => 'scope-geo-1',
      isAuthenticated: () => true,
      isProxyReady: () => true,
      environmentModeProvider: () => 'safe_tunnel',
      launcher: {
        plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
        launch: () => child(),
        launchWithSafeContext: (app, aug) => {
          launched.push({ app, aug });
          return child();
        },
      },
    });
    host.create({ alias: 'ag-oss', appId: 'antigravity' });
    host.start('ag-oss');
    assert.equal(launched.length, 1);
    const userDataArg = launched[0].aug.extraArgs.find(a => a.startsWith('--user-data-dir='));
    assert.ok(userDataArg);
    assert.equal(launched[0].aug.envPatch.TZ, undefined);
    assert.equal(launched[0].aug.envPatch.LANGUAGE, undefined);
    assert.equal(launched[0].aug.envPatch.LC_MESSAGES, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.56 §45.4 agent-instance-host injects per-account synchronous exitRouteResolver proxy & geo into launched env', () => {
  const launched = [];
  const resolveCalls = [];
  const host = createAgentInstanceHost({
    platform: 'linux',
    scopeProvider: () => 'scope-v156',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    exitRouteResolver: ({ appId, accountId }) => {
      resolveCalls.push({ appId, accountId });
      return {
        mode: 'multi_exit',
        proxyUrl: 'http://127.0.0.1:17902',
        exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' },
      };
    },
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'immediate', command: app.template.launch.argv[0] }),
      launch: () => child(),
      launchWithSafeContext: (app, aug) => {
        launched.push({ app, aug });
        return child();
      },
    },
  });

  host.create({ alias: 'cx-jp', appId: 'codex-cli' });
  host.start('cx-jp');
  assert.equal(resolveCalls.length, 1);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].aug.envPatch.HTTP_PROXY, 'http://127.0.0.1:17902');
  assert.equal(launched[0].aug.envPatch.HTTPS_PROXY, 'http://127.0.0.1:17902');
  assert.equal(launched[0].aug.envPatch.ALL_PROXY, 'socks5h://127.0.0.1:17902');
  assert.equal(launched[0].aug.envPatch.TZ, undefined);
  assert.equal(launched[0].aug.envPatch.LANG, undefined);

  // v1.57 P0-3 & P2-3: launchOptions.accountId and proxyLabel forward cleanly into resolver & augmentation
  const routeCalls = [];
  const hostWithLabel = createAgentInstanceHost({
    platform: 'linux',
    scopeProvider: () => 'scope-v157',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    exitRouteResolver: opts => {
      routeCalls.push(opts);
      return {
        mode: 'multi_exit',
        proxyUrl: 'http://127.0.0.1:17902',
        proxyLabel: 'JP-Tokyo',
        exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' },
      };
    },
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'immediate', command: app.template.launch.argv[0] }),
      launch: () => child(),
      launchWithSafeContext: (app, aug) => {
        launched.push({ app, aug });
        return child();
      },
    },
  });
  hostWithLabel.create({ alias: 'codex-cli-main', appId: 'codex-cli' });
  hostWithLabel.start('codex-cli-main', { accountId: 'team-jp' });
  assert.equal(routeCalls[0].accountId, 'team-jp');
  assert.equal(launched.at(-1).aug.proxyLabel, 'JP-Tokyo');
});

test('agent-instance-host integrates with real exit-pool-scheduler in multi-exit mode and starts codex-cli + codex-desktop without SAFE_ENV_GEO_INVALID', () => {
  const scheduler = createExitPoolScheduler();
  scheduler.updateExitPool([
      {
        allocationId: '11111111-1111-4111-8111-111111111101',
        lineId: 'line-us-1',
        outboundTag: 'noya-exit-1',
        localPort: 17901,
        role: 'primary',
        isDefault: true,
        priority: 1,
        countryCode: 'US',
        regionLabel: 'Los Angeles',
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        egressIpMasked: '203.0.113.*',
        egressRelayRegion: 'us-lax-relay',
        health: 'healthy',
      },
      {
        allocationId: '22222222-2222-4222-8222-222222222201',
        lineId: 'line-jp-2',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'primary',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        egressRelayRegion: 'jp-tyo-relay',
        health: 'healthy',
      },
    ], {
    bindingRevision: 1,
    configRevision: 'cfg-1',
    stopped: false,
  });

  const launches = [];
  const host = createAgentInstanceHost({
    platform: 'windows',
    scopeProvider: () => 'scope-multi-codex',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    exitRouteResolver: ({ appId, accountId }) => scheduler.resolveAccountExitRoute({
      provider: appId,
      account: { id: accountId || 'acct-1', boundAllocationId: '11111111-1111-4111-8111-111111111101' },
    }),
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'immediate', command: app.template.launch.argv[0] }),
      launch: () => child(),
      launchWithSafeContext: (app, aug) => {
        launches.push({ appId: app.id, aug });
        return child();
      },
    },
  });

  host.create({ alias: 'cx-cli-1', appId: 'codex-cli' });
  host.create({ alias: 'cx-desk-1', appId: 'codex-desktop' });
  assert.doesNotThrow(() => host.start('cx-cli-1', { accountId: 'acct-1' }));
  assert.doesNotThrow(() => host.start('cx-desk-1', { accountId: 'acct-1' }));
  assert.equal(launches.length, 2);
  assert.equal(launches[0].aug.envPatch.TZ, undefined);
  assert.equal(launches[0].aug.envPatch.HTTP_PROXY, 'http://127.0.0.1:17901');
  assert.equal(launches[1].aug.envPatch.TZ, undefined);
  assert.equal(launches[1].aug.extraArgs.includes('--proxy-server=http://127.0.0.1:17901'), true);
});
