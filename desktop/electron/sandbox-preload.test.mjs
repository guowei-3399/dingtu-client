import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as contract from './runtime-contract.mjs';
import {
  ALLOWED_PORTAL_TARGETS,
  DESKTOP_CHANNEL,
  DESKTOP_OPERATIONS,
  DESKTOP_READ_KINDS,
  registerDesktopIpc,
} from './desktop-ipc.mjs';
import { ALLOWED_BROWSER_APP_IDS } from './isolated-browser.mjs';

const packageJson = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const preloads = packageJson.build.files.filter(file => /^preload\.(?:cjs|mjs)$/.test(file));
assert.equal(preloads.length, 1, 'the package must contain exactly one preload entry point');
const preloadSource = await readFile(new URL(preloads[0], import.meta.url), 'utf8');
const configPrefix = '--noya-desktop-config=';
const config = () => ({
  version: 1,
  platform: 'linux',
  apiBase: 'https://control.example.test/api/v1',
  localProxy: { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' },
});
const argument = value => configPrefix + encodeURIComponent(JSON.stringify(value));

// Execute the packaged artifact as Electron does in a sandbox: plain JS, a
// restricted require, and no Node built-ins, Buffer, environment, or local imports.
function executePreload(argv, { ipcInvoke = async () => ({ ok: true }) } = {}) {
  const exposed = new Map();
  const sandboxProcess = Object.freeze(Object.defineProperty({ argv: Object.freeze([...argv]) }, 'env', {
    get() { throw new Error('preload must not read process.env'); },
  }));
  vm.runInNewContext(preloadSource, {
    URL,
    process: sandboxProcess,
    require(name) {
      assert.equal(name, 'electron', `sandbox cannot load ${name}`);
      return { contextBridge: { exposeInMainWorld(key, value) {
        assert.equal(exposed.has(key), false, 'a bridge may only be exposed once');
        exposed.set(key, value);
      } }, ipcRenderer: { invoke: ipcInvoke } };
    },
  }, { filename: preloads[0], timeout: 1000 });
  return exposed;
}

test('packaged preload executes in the restricted sandbox and exposes only immutable public desktop data', async () => {
  const exposed = executePreload(['electron', '--unrelated=value', argument(config())]);
  assert.deepEqual([...exposed.keys()], ['NoyaDesktop']);
  const api = exposed.get('NoyaDesktop');
  assert.deepEqual(JSON.parse(JSON.stringify(api)), {
    isDesktop: true,
    platform: 'linux',
    apiBase: 'https://control.example.test/api/v1',
    localProxy: { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' },
    auth: { mode: 'browser-pkce' },
    proxy: {},
    agent: {},
    accounts: {},
    telemetry: {},
    tickets: {},
    notifications: {},
    site: {},
    portal: {},
    browser: {},
    floatingCard: {},
  });
  assert.equal(Object.isFrozen(api), true);
  assert.equal(Object.isFrozen(api.localProxy), true);
  assert.equal(Object.isFrozen(api.auth), true);
  assert.equal(Object.isFrozen(api.accounts), true);
  assert.equal(Object.isFrozen(api.telemetry), true);
  assert.equal(Object.isFrozen(api.tickets), true);
  assert.equal(Object.isFrozen(api.notifications), true);
  assert.equal(Object.isFrozen(api.site), true);
  assert.equal(Object.isFrozen(api.portal), true);
  assert.equal(Object.isFrozen(api.browser), true);
  assert.equal(Object.isFrozen(api.floatingCard), true);
  for (const op of ['floatingCard.status', 'floatingCard.toggle', 'floatingCard.refresh', 'floatingCard.focusMain']) {
    const fRes = await api.floatingCard.invoke(op, {});
    assert.equal(fRes.ok, true, `Expected ${op} to pass preload allowlist`);
  }
  assert.throws(() => api.floatingCard.invoke('floatingCard.eval'));
  for (const op of ['notifications.list', 'notifications.markRead', 'notifications.markAllRead', 'notifications.preferencesGet', 'notifications.preferencesUpdate']) {
    const nRes = await api.notifications.invoke(op, {});
    assert.equal(nRes.ok, true, `Expected ${op} to pass preload allowlist`);
  }
  assert.throws(() => api.notifications.invoke('notifications.deleteAll'));
  for (const op of ['site.publicConfig', 'site.openDownload']) {
    const sRes = await api.site.invoke(op, {});
    assert.equal(sRes.ok, true, `Expected ${op} to pass preload allowlist`);
  }
  assert.throws(() => api.site.invoke('site.openArbitraryUrl'));
  for (const op of [
    'accounts.list', 'accounts.importLocal', 'accounts.add', 'accounts.switch', 'accounts.refreshQuota', 'accounts.remove', 'accounts.detectAll',
    'accounts.oauthStart', 'accounts.oauthStatus', 'accounts.oauthSubmitCallback', 'accounts.oauthCancel',
    'accounts.importToken', 'accounts.importJson', 'accounts.exportJson', 'accounts.updateMeta', 'accounts.batchRemove',
    'accounts.recycleList', 'accounts.recycleRestore', 'accounts.recyclePurge',
    'accounts.totpCompute', 'accounts.totpList', 'accounts.totpSave', 'accounts.totpRemove', 'accounts.totpImport', 'accounts.totpExport',
  ]) {
    const res = await api.accounts.invoke(op, {});
    assert.equal(res.ok, true, `Expected ${op} to pass preload allowlist`);
  }
  assert.throws(() => api.accounts.invoke('accounts.exec'));
  for (const op of ['agent.adapters', 'agent.list', 'agent.inspect', 'agent.create', 'agent.ensure', 'agent.start', 'agent.stop', 'agent.remove', 'agent.closeApp', 'agent.isRunning', 'agent.pathsList', 'agent.pathPick', 'agent.pathSet', 'agent.pathClear']) {
    const aRes = await api.agent.invoke(op, {});
    assert.equal(aRes.ok, true, `Expected ${op} to pass preload allowlist`);
  }
  assert.throws(() => api.agent.invoke('agent.exec'));
  assert.throws(()=>api.browser.open('https://evil.test','browser-1'));
  assert.throws(()=>api.browser.open('claude','../escape'));
  assert.doesNotThrow(() => api.browser.open('claude', 'main', { appShell: true, engine: 'chrome_app' }));
  assert.doesNotThrow(() => api.browser.open('claude', 'main', { appShell: true, accountSlot: 'claude-2' }));
  assert.doesNotThrow(() => api.browser.open('claude', 'main', { engine: 'electron' }));
  assert.throws(() => api.browser.open('claude', 'main', { accountSlot: '../bad' }));
  assert.throws(() => api.browser.open('claude', 'main', {}));
  assert.throws(() => api.browser.open('claude', 'main', { engine: 'safari' }));
  assert.throws(() => api.browser.open('claude', 'main', { appShell: true, evil: 1 }));
  for (const target of ['recharge', 'pricing', 'console', 'register', 'renew', 'topup']) {
    const pRes = await api.portal.open(target);
    assert.equal(pRes.ok, true, `Expected portal target ${target} to pass preload allowlist`);
  }
  assert.throws(() => api.portal.open('https://evil.example.test/phish'));
  assert.throws(() => api.portal.open('admin'));
  assert.throws(() => api.portal.open(''));
  assert.throws(() => { api.localProxy.port = 7890; }, { name: 'TypeError' });
  assert.throws(() => { api.apiBase = 'https://evil.example.test'; }, { name: 'TypeError' });
});

test('preload rejects absent, duplicate, and malformed configuration rather than exposing a partial bridge', () => {
  const invalidArguments = [
    [],
    [argument(config()), argument(config())],
    [configPrefix + '%'],
    [configPrefix + encodeURIComponent('null')],
    [configPrefix + encodeURIComponent('[]')],
    [configPrefix + 'x'.repeat(16385)],
  ];
  for (const argv of invalidArguments) {
    assert.throws(() => executePreload(argv), /Invalid Noya desktop configuration/);
  }
});

test('preload rejects unexpected fields, unsafe API URLs, and inconsistent proxy endpoints', () => {
  const invalidConfigs = [
    { ...config(), accessToken: 'must-not-leak' },
    { ...config(), version: 2 },
    { ...config(), platform: 'android' },
    ...['javascript:alert(1)', 'https://user:password@control.example.test', 'https://control.example.test?token=secret', 'https://control.example.test/#token'].map(apiBase => ({ ...config(), apiBase })),
    { ...config(), localProxy: { ...config().localProxy, host: '0.0.0.0' } },
    { ...config(), localProxy: { ...config().localProxy, port: '17899' } },
    { ...config(), localProxy: { ...config().localProxy, http: 'http://evil.example.test:17899' } },
    { ...config(), localProxy: { ...config().localProxy, socks5: 'socks5://127.0.0.1:7890' } },
    { ...config(), localProxy: { ...config().localProxy, password: 'must-not-leak' } },
  ];
  for (const value of invalidConfigs) {
    assert.throws(() => executePreload([argument(value)]), /Invalid Noya desktop configuration/);
  }
});

test('main-owned preload arguments normalize configuration and discard unrelated secret input', () => {
  assert.equal(typeof contract.buildPreloadArguments, 'function');
  const args = contract.buildPreloadArguments({
    platform: 'win32', apiBase: '  https://NOYAPI.CN/api/v1/  ', production: true,
    localProxyPort: '17899', accessToken: 'secret-token', localProxy: { port: 7890 },
  });
  assert.equal(args.length, 1);
  const value = JSON.parse(decodeURIComponent(args[0].slice(configPrefix.length)));
  assert.deepEqual(value, {
    version: 1,
    platform: 'windows',
    apiBase: 'https://noyapi.cn/api/v1',
    localProxy: { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' },
  });
  assert.equal(Object.isFrozen(args), true);
  const api = executePreload(args).get('NoyaDesktop');
  assert.equal(api.platform, 'windows');
  assert.equal(api.localProxy.port, 17899);
});

test('main rejects proxy overrides, unsupported platforms, insecure production, and credential-bearing API bases', () => {
  assert.equal(typeof contract.buildPreloadArguments, 'function');
  for (const options of [
    { localProxyPort: 7890 },
    { localProxyPort: 7899 },
    { platform: 'freebsd' },
    { platform: 'toString' },
    { platform: '__proto__' },
    { platform: 'constructor' },
    { apiBase: 'http://control.example.test', production: true },
    { apiBase: 'https://user:pass@control.example.test' },
    { apiBase: 'https://control.example.test?token=secret' },
    { apiBase: 'https://control.example.test/#token' },
    { apiBase: 'file:///etc/passwd' },
  ]) {
    assert.throws(() => contract.buildPreloadArguments({ platform: 'linux', ...options }));
  }
});

test('main configuration and the real preload support every desktop platform and a same-origin development API', () => {
  assert.equal(typeof contract.buildPreloadArguments, 'function');
  for (const [platform, expected] of [['win32', 'windows'], ['darwin', 'macos'], ['linux', 'linux']]) {
    const api = executePreload(contract.buildPreloadArguments({ platform })).get('NoyaDesktop');
    assert.equal(api.platform, expected);
    assert.equal(api.apiBase, '');
  }
  const api = executePreload(contract.buildPreloadArguments({ platform: 'linux', apiBase: 'http://127.0.0.1:4174/' })).get('NoyaDesktop');
  assert.equal(api.apiBase, 'http://127.0.0.1:4174');

  // New v2 accounts ops are all allowlisted in preload.cjs
  for (const op of ['accounts.usageScan', 'accounts.usageSetDir', 'accounts.groupsList', 'accounts.groupsSave', 'accounts.groupsAssign', 'accounts.wakeupList', 'accounts.wakeupSave', 'accounts.settingsUpdate', 'accounts.totpMigrationPayload', 'accounts.oauthCopyUrl', 'accounts.oauthCaptureNow', 'accounts.oauthFocusWindow']) {
    assert.doesNotThrow(() => api.accounts.invoke(op, { appId: 'antigravity', flowId: 'abcdef123456' }).catch(() => null));
  }
  for (const op of ['telemetry.status', 'telemetry.sync']) {
    assert.doesNotThrow(() => api.telemetry.invoke(op, {}).catch(() => null));
  }
  assert.throws(() => api.telemetry.invoke('telemetry.evil', {}));
  for (const op of ['tickets.list', 'tickets.create', 'tickets.detail', 'tickets.reply']) {
    assert.doesNotThrow(() => api.tickets.invoke(op, {}).catch(() => null));
  }
  assert.throws(() => api.tickets.invoke('tickets.delete', {}));
  assert.doesNotThrow(() => api.agent.invoke('agent.closeApp', { appId: 'codex' }).catch(() => null));
  assert.doesNotThrow(() => api.agent.invoke('agent.isRunning', { appId: 'antigravity' }).catch(() => null));
  assert.equal(api.browser.fingerprintCheck, undefined);
  assert.doesNotThrow(() => api.portal.open('recharge').catch(() => null));
  for (const proxyOp of ['proxy.environment', 'proxy.mode.set']) {
    assert.doesNotThrow(() => api.proxy.invoke(proxyOp, {}).catch(() => null));
  }
  for (const removedOp of ['proxy.elevation.status', 'proxy.tun.relaunchElevated']) {
    assert.throws(() => api.proxy.invoke(removedOp, {}));
  }
  assert.throws(() => api.proxy.invoke('proxy.exec', {}));
  assert.equal(typeof api.accounts.onUpdated, 'function');
  assert.equal(typeof api.accounts.onUpdated(() => {}), 'function');
});

test('preload allowlists stay in strict 1:1 bi-directional parity with desktop-ipc operations, read kinds, portal targets, and browser apps', async () => {
  const api = executePreload(contract.buildPreloadArguments({ platform: 'win32' })).get('NoyaDesktop');
  const ipcOpSet = new Set(DESKTOP_OPERATIONS);

  // 1. Every operation registered in desktop-ipc.mjs must be callable through real sandboxed preload.cjs
  for (const op of DESKTOP_OPERATIONS) {
    if (op === 'read') {
      for (const kind of DESKTOP_READ_KINDS) {
        const res = await api.read(kind, {});
        assert.equal(res.ok, true, `preload rejected read kind ${kind}`);
      }
      continue;
    }
    if (op === 'portal.open') {
      for (const target of Object.keys(ALLOWED_PORTAL_TARGETS)) {
        const res = await api.portal.open(target);
        assert.equal(res.ok, true, `preload rejected portal target ${target}`);
      }
      continue;
    }
    if (op === 'browser.open') {
      for (const appId of ALLOWED_BROWSER_APP_IDS) {
        const res = await api.browser.open(appId, 'main');
        assert.equal(res.ok, true, `preload rejected browser.open(${appId})`);
      }
      continue;
    }
    if (op === 'browser.close') {
      for (const appId of ALLOWED_BROWSER_APP_IDS) {
        const res = await api.browser.close(appId, 'main');
        assert.equal(res.ok, true, `preload rejected browser.close(${appId})`);
      }
      continue;
    }
    if (op === 'browser.list') {
      const res = await api.browser.list();
      assert.equal(res.ok, true, 'preload rejected browser.list()');
      continue;
    }
    if (op === 'browser.fingerprintCheck') {
      const res = await api.browser.fingerprintCheck(ALLOWED_BROWSER_APP_IDS[0], 'main');
      assert.equal(res.ok, true, 'preload rejected browser.fingerprintCheck()');
      continue;
    }
    const namespace = op.split('.')[0];
    assert.equal(typeof api[namespace]?.invoke, 'function', `preload missing namespace ${namespace} for ${op}`);
    const res = await api[namespace].invoke(op, {});
    assert.equal(res.ok, true, `preload rejected desktop-ipc operation ${op}`);
  }

  // 2. Every regex-allowlisted operation declared in preload.cjs must exist in desktop-ipc.mjs (no dead/drifted entries)
  for (const match of preloadSource.matchAll(/\/\^([a-z]+)\\\.\(\?:([^)]+)\)\$\//g)) {
    const namespace = match[1];
    for (const rawSubOp of match[2].split('|')) {
      const op = `${namespace}.${rawSubOp.replaceAll('\\.', '.')}`;
      assert.equal(ipcOpSet.has(op), true, `preload allowlists unknown operation ${op} missing from desktop-ipc.mjs`);
    }
  }
});

test('every renderer NoyaDesktop invoke/read/portal call in app.js passes both real preload.cjs and desktop-ipc contract', async () => {
  const api = executePreload(contract.buildPreloadArguments({ platform: 'win32' })).get('NoyaDesktop');
  const ipcOpSet = new Set(DESKTOP_OPERATIONS);
  const readKindSet = new Set(DESKTOP_READ_KINDS);
  const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

  const invokeMatches = [...appSource.matchAll(/NoyaDesktop\??\.([a-z]+)\??\.invoke\(\s*'([^']+)'/g)];
  assert.ok(invokeMatches.length >= 20, 'expected renderer to contain NoyaDesktop.*.invoke calls');
  for (const [, ns, op] of invokeMatches) {
    assert.equal(ipcOpSet.has(op), true, `app.js invokes ${op} which is missing from desktop-ipc.mjs`);
    const res = await api[ns].invoke(op, {});
    assert.equal(res.ok, true, `app.js invoke ${ns}.invoke('${op}') was rejected by preload.cjs`);
  }

  for (const [, kind] of appSource.matchAll(/NoyaDesktop\??\.read\(\s*'([^']+)'/g)) {
    assert.equal(readKindSet.has(kind), true, `app.js read('${kind}') is missing from DESKTOP_READ_KINDS`);
    const res = await api.read(kind, {});
    assert.equal(res.ok, true, `app.js read('${kind}') was rejected by preload.cjs`);
  }

  for (const [, target] of appSource.matchAll(/NoyaDesktop\??\.portal\??\.open\(\s*'([^']+)'/g)) {
    assert.equal(Object.prototype.hasOwnProperty.call(ALLOWED_PORTAL_TARGETS, target), true, `app.js portal.open('${target}') missing from ALLOWED_PORTAL_TARGETS`);
    const res = await api.portal.open(target);
    assert.equal(res.ok, true, `app.js portal.open('${target}') was rejected by preload.cjs`);
  }
});

test('real sandboxed preload.cjs routes accounts.openVerification and accounts.completeVerification end-to-end into desktop-ipc', async () => {
  const handlers = new Map();
  const mainFrame = { url: 'file:///D:/apps/dingtu/index.html#accounts' };
  const webContents = { mainFrame, getURL: () => mainFrame.url, isDestroyed: () => false };
  const win = { webContents, isDestroyed: () => false };
  const calls = [];
  let hydratedGeo = null;
  const environment = {
    getMode: () => 'safe_tunnel',
    getExitGeo: () => hydratedGeo,
    updateExitGeo: geo => { hydratedGeo = geo; },
  };
  const host = {
    snapshot: () => ({ status: 'authenticated', platform: 'windows', device: { id: 'dev-1' } }),
    async read(kind) {
      if (kind === 'tunnelStatus') {
        return {
          status: 'running',
          desired: 'active',
          applied: 'active',
          observed: 'active',
          observedAt: '2026-11-29T00:00:00.000Z',
          configRevision: 1,
          bindingRevision: 'rev-1',
          health: 'known',
          revoked: false,
          device: null,
          exitContext: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US', regionLabel: 'US-West' },
        };
      }
      return { data_source: 'real' };
    },
  };
  const accounts = {
    async openVerification(args) {
      calls.push({ op: 'openVerification', args, exitGeo: hydratedGeo });
      return {
        opened: true,
        needsManualUrl: false,
        reason: null,
        appId: args.appId,
        accountId: args.accountId,
        url: args.manualUrl || 'https://accounts.google.com/v3/signin/verify',
        source: args.manualUrl ? 'manual' : 'cached',
        browser: 'chrome',
        proxied: true,
        fallback: false,
      };
    },
    async completeVerification(args) {
      calls.push({ op: 'completeVerification', args });
      return { verified: true, needsReauth: false, stillPending: false, syncedToLocal: true, account: { id: args.accountId, status: 'ready' }, accounts: [], activeByApp: {}, groups: [] };
    },
  };

  registerDesktopIpc({
    ipcMain: { handle(channel, fn) { handlers.set(channel, fn); }, removeHandler(channel) { handlers.delete(channel); } },
    getWindow: () => win,
    portalUrl: ['file:///D:/apps/dingtu/index.html'],
    host,
    environment,
    accounts,
  });

  const api = executePreload(contract.buildPreloadArguments({ platform: 'win32' }), {
    ipcInvoke: (channel, payload) => {
      assert.equal(channel, DESKTOP_CHANNEL);
      return handlers.get(channel)({ sender: webContents, senderFrame: mainFrame }, payload);
    },
  }).get('NoyaDesktop');

  const openRes = await api.accounts.invoke('accounts.openVerification', { appId: 'antigravity', accountId: 'ag-1' });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.value.opened, true);
  assert.equal(openRes.value.browser, 'chrome');
  assert.equal(calls[0].op, 'openVerification');
  assert.equal(calls[0].args.manualUrl, null);
  assert.equal(calls[0].exitGeo?.timezone, 'America/Los_Angeles');

  const manualRes = await api.accounts.invoke('accounts.openVerification', {
    appId: 'antigravity',
    accountId: 'ag-1',
    manualUrl: 'https://goo.gle/antigravity-verify?flow=1',
  });
  assert.equal(manualRes.ok, true);
  assert.equal(manualRes.value.source, 'manual');
  assert.equal(calls[1].args.manualUrl, 'https://goo.gle/antigravity-verify?flow=1');

  const completeRes = await api.accounts.invoke('accounts.completeVerification', { appId: 'antigravity', accountId: 'ag-1' });
  assert.equal(completeRes.ok, true);
  assert.equal(completeRes.value.verified, true);
  assert.equal(completeRes.value.syncedToLocal, true);
});
