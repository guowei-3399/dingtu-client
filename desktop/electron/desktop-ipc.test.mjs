import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DESKTOP_CHANNEL, registerDesktopIpc } from './desktop-ipc.mjs';
import { createEnvironmentModeController } from './environment-mode.mjs';
import { createAgentInstanceHost } from './agent-instance-host.mjs';
import { sanitizeAuthAudit } from './auth-audit.mjs';

function harness() {
  const handlers = new Map(); const mainFrame = { url: 'https://noyapi.cn/assistant/' }; const webContents = { mainFrame, getURL: () => mainFrame.url, isDestroyed: () => false }; const win = { webContents, isDestroyed: () => false }; const calls = [];
  const ipcMain = { handle(channel, fn) { handlers.set(channel, fn); }, removeHandler(channel) { handlers.delete(channel); } };
  const host = { async login() { calls.push('login'); return { status: 'authenticated', platform: 'linux', device: null }; }, cancelLogin() { calls.push('cancel'); }, async logout() { calls.push('logout'); return { status: 'signed_out', platform: 'linux', device: null }; }, snapshot() { return { status: 'authenticated', platform: 'linux', device: null }; }, async read(kind, args) { calls.push(['read', kind, args]); return kind === 'catalog' ? { data_source: 'real', catalogRevision: 1, generatedAt: '2026-10-28T00:00:00.000Z', checksum: 'a'.repeat(64), platform: args.platform, apps: [] } : { data_source: 'real', kind }; } };
  return { handlers, ipcMain, getWindow: () => win, webContents, host, calls, event: () => ({ sender: webContents, senderFrame: mainFrame }) };
}

test('IPC preserves entitlement rejection without exposing its raw server message', async () => {
  const h=harness();h.host.login=async()=>{throw Object.assign(new Error('Cookie secret'),{status:401,code:'ACCOUNT_DISABLED',requestId:'req_fixture'});};
  registerDesktopIpc({...h,portalUrl:'https://noyapi.cn/assistant/'});
  const result=await h.handlers.get(DESKTOP_CHANNEL)(h.event(),{operation:'auth.login'});
  assert.equal(result.error.code,'ACCOUNT_DISABLED');
  assert.equal(result.error.request_id,'req_fixture');
  assert.match(result.error.message,/未开通|尚未开通/);
  assert.doesNotMatch(JSON.stringify(result),/Cookie|secret/);
});

test('reauthorization closes old browser connections and stops the proxy before login', async () => {
  const h=harness(),order=[];
  h.host.login=async()=>{order.push('login');return{status:'authenticated',platform:'linux',device:null};};
  registerDesktopIpc({...h,portalUrl:'https://noyapi.cn/assistant/',browser:{closeAll:async()=>order.push('browser-close')},proxy:{stop:()=>order.push('proxy-stop')}});
  assert.equal((await h.handlers.get(DESKTOP_CHANNEL)(h.event(),{operation:'auth.login'})).ok,true);
  assert.deepEqual(order,['browser-close','proxy-stop','login']);
});

test('only authenticated fixed browser app ids can reach the main-owned browser host', async () => {
  const h=harness(),calls=[];let authenticated=true;
  h.host.snapshot=()=>({status:authenticated?'authenticated':'signed_out',platform:'linux',device:null});
  const browser={open:async args=>{calls.push(args);},closeAll:()=>calls.push('close')};
  registerDesktopIpc({...h,portalUrl:'https://noyapi.cn/assistant/',browser});
  const invoke=h.handlers.get(DESKTOP_CHANNEL);
  assert.equal((await invoke(h.event(),{operation:'browser.open',appId:'claude',instanceId:'cc1'})).ok,true);
  assert.deepEqual(calls,[{appId:'claude',instanceId:'cc1'}]);
  assert.equal((await invoke(h.event(),{operation:'browser.open',appId:'claude',instanceId:'cc1',url:'https://evil.test'})).ok,false);
  authenticated=false;
  assert.equal((await invoke(h.event(),{operation:'browser.open',appId:'claude',instanceId:'cc2'})).error.code,'AUTH_REQUIRED');
  assert.equal(calls.length,1);
  await invoke(h.event(),{operation:'auth.logout'});
  assert.ok(calls.includes('close'));
});

test('desktop IPC exposes only fixed auth/read operations and validates the sender after await', async () => {
  const h = harness(), dispose = registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host });
  assert.equal(typeof dispose, 'function'); assert.equal(h.handlers.has(DESKTOP_CHANNEL), true);
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  h.event().senderFrame.url = 'https://noyapi.cn/assistant/#connection';
  assert.deepEqual(await invoke(h.event(), { operation: 'auth.status' }), { ok: true, value: { status: 'authenticated', platform: 'linux', device: null } });
  assert.deepEqual(await invoke(h.event(), { operation: 'read', kind: 'catalog', args: { platform: 'linux' } }), { ok: true, value: { data_source: 'real', catalogRevision: 1, generatedAt: '2026-10-28T00:00:00.000Z', checksum: 'a'.repeat(64), platform: 'linux', apps: [] } });
  assert.deepEqual(h.calls.at(-1), ['read', 'catalog', { platform: 'linux' }]);
  const bad = await invoke(h.event(), { operation: 'read', kind: 'tunnelConfig', args: { token: 'secret' } }); assert.equal(bad.ok, false); assert.equal(bad.error.code, 'READ_NOT_ALLOWED'); assert.doesNotMatch(JSON.stringify(bad), /secret/);
  const foreign = { ...h.event(), sender: {}, senderFrame: h.event().senderFrame }; const denied = await invoke(foreign, { operation: 'auth.status' }); assert.equal(denied.ok, false); assert.equal(denied.error.code, 'IPC_SENDER_INVALID');
  dispose(); assert.equal(h.handlers.has(DESKTOP_CHANNEL), false);
});

test('desktop IPC refuses navigation/query frames and never forwards unknown messages', async () => {
  const h = harness(); registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host }); const invoke = h.handlers.get(DESKTOP_CHANNEL);
  for (const frame of [{ url: 'https://evil.example/assistant/' }, { url: 'https://noyapi.cn/assistant/?token=secret' }]) { const result = await invoke({ ...h.event(), senderFrame: frame }, { operation: 'auth.status' }); assert.equal(result.ok, false); assert.equal(result.error.code, 'IPC_SENDER_INVALID'); assert.doesNotMatch(JSON.stringify(result), /secret/); }
  const unknown = await invoke(h.event(), { operation: 'shell', args: { command: 'powershell', token: 'secret' } }); assert.equal(unknown.ok, false); assert.equal(unknown.error.code, 'IPC_MESSAGE_INVALID'); assert.doesNotMatch(JSON.stringify(unknown), /secret|powershell/);
});

test('desktop IPC accepts the packaged file renderer and a configured hosted assistant frame', async () => {
  const h = harness();
  const dispose = registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: ['file:///D:/apps/定途/resources/app.asar/index.html', 'https://dingtu.noyapi.cn/assistant/'], host: h.host });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const hostedEvent = h.event();
  hostedEvent.senderFrame = { url: 'https://dingtu.noyapi.cn/assistant/#settings', parent: null };
  const hosted = await invoke(hostedEvent, { operation: 'auth.status' });
  assert.equal(hosted.ok, true);
  const fileEvent = h.event();
  fileEvent.senderFrame = { url: 'file:///D:/apps/定途/resources/app.asar/index.html#connection', parent: null };
  const file = await invoke(fileEvent, { operation: 'auth.status' });
  assert.equal(file.ok, true);
  const foreignContents = { ...h.event(), sender: { id: 20 }, senderFrame: { url: 'https://dingtu.noyapi.cn/assistant/', parent: null } };
  const denied = await invoke(foreignContents, { operation: 'auth.status' });
  assert.equal(denied.error.code, 'IPC_SENDER_INVALID');
  dispose();
});

test('desktop IPC accepts Chromium uppercasing the drive letter in Windows portable builds', async () => {
  const h = harness();
  h.event().senderFrame.url = 'file:///D:/Users/Administrator/AppData/Local/Temp/portable/resources/app.asar/index.html#settings';
  registerDesktopIpc({ ...h, portalUrl: ['file:///d:/Users/Administrator/AppData/Local/Temp/portable/resources/app.asar/index.html', 'https://dingtu.noyapi.cn/assistant/'] });
  const result = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'auth.status' });
  assert.equal(result.ok, process.platform === 'win32');
});

test('desktop IPC rejects alternate file hosts, schemes and empty query strings', async () => {
  const h = harness();
  const renderer = 'file:///D:/apps/portable/resources/app.asar/index.html';
  registerDesktopIpc({ ...h, portalUrl: [renderer] });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  for (const url of [renderer.replace('file:///', 'file://foreign/'), renderer.replace('file://', 'data:'), `${renderer}?#settings`]) {
    h.event().senderFrame.url = url;
    assert.equal((await invoke(h.event(), { operation: 'auth.status' })).error?.code, 'IPC_SENDER_INVALID', url);
  }
});

test('desktop IPC accepts the current main-frame URL during a local renderer navigation', async () => {
  const h = harness();
  const localUrl = 'file:///D:/apps/定途/resources/app.asar/index.html';
  h.webContents.mainFrame = { url: 'about:blank' };
  h.webContents.getURL = () => `${localUrl}#connection`;
  const dispose = registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: [localUrl, 'https://dingtu.noyapi.cn/assistant/'], host: h.host });
  const result = await h.handlers.get(DESKTOP_CHANNEL)({ ...h.event(), senderFrame: h.webContents.mainFrame }, { operation: 'auth.status' });
  assert.deepEqual(result, { ok: true, value: { status: 'authenticated', platform: 'linux', device: null } });
  dispose();
});

test('desktop IPC still rejects a child frame even when the main page is allowed', async () => {
  const h = harness();
  const localUrl = 'file:///D:/apps/定途/resources/app.asar/index.html';
  h.webContents.mainFrame = { url: `${localUrl}#connection` };
  h.webContents.getURL = () => `${localUrl}#connection`;
  const child = { url: `${localUrl}#connection`, parent: h.webContents.mainFrame };
  const dispose = registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: [localUrl, 'https://dingtu.noyapi.cn/assistant/'], host: h.host });
  const result = await h.handlers.get(DESKTOP_CHANNEL)({ ...h.event(), senderFrame: child }, { operation: 'auth.status' });
  assert.equal(result.error.code, 'IPC_SENDER_INVALID');
  dispose();
});

test('desktop IPC preserves only a bounded 401 marker for an expired device session', async () => {
  const h = harness();
  h.host.read = async () => { const error = Object.assign(new Error('Bearer secret should not escape'), { code: 'AUTH_REQUIRED', status: 401, requestId: 'req-123' }); throw error; };
  registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host });
  const result = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'read', kind: 'me', args: {} });
  assert.deepEqual(result, { ok: false, error: { code: 'AUTH_REQUIRED', message: '请先完成桌面登录。', status: 401, request_id: 'req-123' } });
  assert.doesNotMatch(JSON.stringify(result), /Bearer|secret/);
});

test('desktop IPC preserves actionable contract errors instead of collapsing them into a generic desktop failure', async () => {
  const h = harness();
  h.host.read = async () => { throw Object.assign(new Error('upstream details'), { code: 'PRODUCTION_MAPPING_NOT_READY', requestId: 'req_mapping' }); };
  registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host });
  const result = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'read', kind: 'overview', args: {} });
  assert.deepEqual(result, { ok: false, error: { code: 'PRODUCTION_MAPPING_NOT_READY', message: '生产绑定尚未准备完成，请联系运营确认。', request_id: 'req_mapping' } });
  assert.doesNotMatch(JSON.stringify(result), /upstream details/);
});

test('desktop IPC controls only named instances and projects agent state without command or credential fields', async () => {
  const h = harness();
  const calls = [];
  h.host.agent = {
    list: async () => [{ profileId: 'cc1', status: 'stopped', pid: null, activation: 'immediate', command: 'secret', credentialRef: 'secret' }],
    start: async id => { calls.push(['start', id]); return { profileId: id, status: 'running', pid: 42, activation: 'immediate', command: 'claude', token: 'secret' }; },
    stop: async id => { calls.push(['stop', id]); return { profileId: id, status: 'stopped', pid: null, activation: 'immediate' }; },
  };
  registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  assert.deepEqual(await invoke(h.event(), { operation: 'agent.list' }), { ok: true, value: { profiles: [{ profileId: 'cc1', status: 'stopped', pid: null, activation: 'immediate', error: null }] } });
  assert.deepEqual(await invoke(h.event(), { operation: 'agent.start', instanceId: 'cc1' }), { ok: true, value: { profileId: 'cc1', status: 'running', pid: 42, activation: 'immediate', error: null } });
  assert.deepEqual(await invoke(h.event(), { operation: 'agent.stop', instanceId: 'cc1' }), { ok: true, value: { profileId: 'cc1', status: 'stopped', pid: null, activation: 'immediate', error: null } });
  assert.deepEqual(calls, [['start', 'cc1'], ['stop', 'cc1']]);
  for (const message of [
    { operation: 'agent.start', instanceId: 'cc 1' },
    { operation: 'agent.start', instanceId: 'cc1', command: 'powershell' },
    { operation: 'agent.start', instanceId: 'cc1', proxy: 'http://evil.example' },
    { operation: 'agent.start', instanceId: 'cc1', token: 'secret' },
  ]) {
    const result = await invoke(h.event(), message);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'IPC_MESSAGE_INVALID');
    assert.doesNotMatch(JSON.stringify(result), /powershell|evil|secret/);
  }
});

test('desktop IPC exposes a redacted local environment inspection before app launch', async () => {
  const h = harness();
  h.host.snapshot = () => ({ status: 'signed_out', platform: 'windows', device: null });
  registerDesktopIpc({ ...h, portalUrl: 'https://noyapi.cn/assistant/', agents: {
    inspect: async appId => ({ appId, status: 'installed', activation: 'restart-required', path: 'C:\\Apps\\Claude\\Claude.exe', command: 'Claude.exe', env: { ANTHROPIC_API_KEY: 'secret' } }),
  } });
  const result = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'agent.inspect', appId: 'claude-desktop' });
  assert.deepEqual(result, { ok: true, value: { appId: 'claude-desktop', status: 'installed', activation: 'restart-required', path: 'C:\\Apps\\Claude\\Claude.exe', command: 'Claude.exe' } });
  assert.doesNotMatch(JSON.stringify(result), /secret|ANTHROPIC/);
});

test('desktop IPC rejects agent control when the host has no agent supervisor', async () => {
  const h = harness(); registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host });
  const result = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'agent.start', instanceId: 'cc1' });
  assert.deepEqual(result, { ok: false, error: { code: 'AGENT_CONTROL_UNAVAILABLE', message: '应用实例控制暂不可用。', request_id: null } });
});

test('desktop IPC exposes only projected local proxy lifecycle state and requires auth to start', async () => {
  const h = harness(); const calls = [];
  const proxy = { status: () => ({ state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }), async start() { calls.push('start'); return { state: 'running', host: '127.0.0.1', port: 17899, lastExit: null, config: 'secret' }; }, stop() { calls.push('stop'); return { state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }; } };
  registerDesktopIpc({ ipcMain: h.ipcMain, getWindow: h.getWindow, portalUrl: 'https://noyapi.cn/assistant/', host: h.host, proxy });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  assert.deepEqual(await invoke(h.event(), { operation: 'proxy.status' }), { ok: true, value: { state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null } });
  assert.deepEqual(await invoke(h.event(), { operation: 'proxy.start' }), { ok: true, value: { state: 'running', host: '127.0.0.1', port: 17899, lastExit: null } });
  assert.deepEqual(await invoke(h.event(), { operation: 'proxy.stop' }), { ok: true, value: { state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null } });
  assert.deepEqual(calls, ['start', 'stop']);
});

test('desktop IPC sanitizes missing kernel and OS secure store failures across non-Windows platforms', async () => {
  const h = harness();
  h.host.login = async () => {
    throw Object.assign(new Error('/home/user/.local/share/keyrings/login.keyring locked'), { code: 'SECURE_STORE_OPERATION_FAILED' });
  };
  const proxy = {
    status: () => ({ state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }),
    async start() {
      throw Object.assign(new Error('/opt/dingtu/resources/sing-box/linux-x64/sing-box ENOENT'), { code: 'PROXY_BINARY_UNAVAILABLE' });
    },
    stop: () => ({ state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }),
  };
  registerDesktopIpc({ ...h, portalUrl: 'https://noyapi.cn/assistant/', proxy });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const loginRes = await invoke(h.event(), { operation: 'auth.login' });
  assert.equal(loginRes.ok, false);
  assert.equal(loginRes.error.code, 'SECURE_STORE_OPERATION_FAILED');
  assert.doesNotMatch(JSON.stringify(loginRes), /keyring|\.local/);

  const proxyRes = await invoke(h.event(), { operation: 'proxy.start' });
  assert.equal(proxyRes.ok, false);
  assert.equal(proxyRes.error.code, 'PROXY_BINARY_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(proxyRes), /\/opt\/dingtu|linux-x64|ENOENT/);
});

test('desktop IPC accounts bridge allows personal multi-account import/switch while maintaining auth gate', async () => {
  const h = harness();
  let tier = 'personal';
  const calls = [];
  const stored = [{ id: 'main', appId: 'codex', label: 'a@example.com' }];
  const accounts = {
    list: async appId => ({ accounts: stored.filter(a => !appId || a.appId === appId), activeByApp: { codex: 'main' } }),
    importLocal: async input => {
      calls.push(['importLocal', input.all, input.silent, input.alias]);
      return { importedCount: 1, addedCount: 1, updatedCount: 0, skippedCount: 0, accounts: stored, activeByApp: { codex: 'main' } };
    },
    add: async input => {
      calls.push(['add', input.alias]);
      const item = { id: input.alias, appId: input.appId, label: input.label || input.alias };
      stored.push(item);
      return item;
    },
    switchAccount: async input => {
      calls.push(['switch', input.accountId]);
      return { appId: input.appId, activeAccountId: input.accountId, switchedLocalFile: true };
    },
    refreshQuota: async () => ({ accounts: stored, refreshedCount: 1 }),
    detectAll: async () => ({ apps: { codex: { status: 'installed', kind: 'env-launch', path: 'codex' } } }),
  };
  const concurrency = {
    resolveTier: async () => tier,
  };
  registerDesktopIpc({ ...h, portalUrl: 'https://noyapi.cn/assistant/', accounts, concurrency });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // Personal tier: unlocks local multi-account silent import, adding slots, and switching accounts
  const silentImp = await invoke(h.event(), { operation: 'accounts.importLocal', all: true, silent: true });
  assert.equal(silentImp.ok, true);
  assert.equal(silentImp.value.addedCount, 1);

  const personalAdd = await invoke(h.event(), { operation: 'accounts.add', appId: 'codex', alias: 'work-2', email: 'b@example.com' });
  assert.equal(personalAdd.ok, true);
  assert.equal(personalAdd.value.account.id, 'work-2');

  const personalSwitch = await invoke(h.event(), { operation: 'accounts.switch', appId: 'codex', accountId: 'work-2' });
  assert.equal(personalSwitch.ok, true);
  assert.equal(personalSwitch.value.activeAccountId, 'work-2');

  // Enterprise tier also works seamlessly
  tier = 'enterprise';
  const entAdd = await invoke(h.event(), { operation: 'accounts.add', appId: 'codex', alias: 'work-3', email: 'c@example.com' });
  assert.equal(entAdd.ok, true);
  assert.equal(entAdd.value.account.id, 'work-3');
  assert.deepEqual(calls, [['importLocal', true, true, null], ['add', 'work-2'], ['switch', 'work-2'], ['add', 'work-3']]);
});

test('desktop-ipc allows OAuth/importToken for authenticated users while keeping 2FA TOTP & detectAll accessible locally', async () => {
  const h = harness();
  let authStatus = 'anonymous';
  let tier = 'personal';
  const storedAccounts = [{ id: 'main', appId: 'antigravity', email: 'one@example.com' }];

  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: { snapshot: () => ({ status: authStatus }), read: async () => ({}), login: async () => ({}), logout: async () => ({}) },
    concurrency: { resolveTier: async () => tier },
    accounts: {
      list: async appId => ({ accounts: storedAccounts.filter(a => !appId || a.appId === appId), activeByApp: { antigravity: 'main' } }),
      detectAll: async () => ({ apps: { antigravity: { status: 'installed', kind: 'electron-launch', path: 'Antigravity.exe' } } }),
      totpList: async () => ({ saved: [], history: [] }),
      totpCompute: async ({ input }) => ({ result: { id: 'h1', name: 'Test', maskedSecret: 'JBSW••••3PXP', code: '123456', remainingSeconds: 20, period: 30, digits: 6 }, saved: [], history: [] }),
      totpSave: async ({ input, name }) => ({ entry: { id: 's1', name: name || 'Saved', code: '123456', remainingSeconds: 20 }, saved: [{ id: 's1', name: name || 'Saved' }], history: [] }),
      totpRemove: async () => ({ removedCount: 1, saved: [], history: [] }),
      totpExport: async () => ({ count: 0, jsonText: '{"entries":[]}' }),
      totpImport: async () => ({ importedCount: 1, saved: [], history: [] }),
      importToken: async args => ({ account: { id: args.alias, appId: args.appId }, accounts: storedAccounts }),
      importJson: async () => ({ importedCount: 1, accounts: storedAccounts }),
      exportJson: async () => ({ count: 1, jsonText: '{}' }),
      updateMeta: async args => ({ account: { id: args.accountId, tags: args.tags, note: args.note }, accounts: storedAccounts }),
      batchRemove: async () => ({ removedCount: 1, accounts: [] }),
    },
    oauth: {
      start: async args => ({ flowId: 'abcdef123456', appId: args.appId, alias: args.alias, mode: 'browser', status: 'pending', authUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }),
      status: async ({ flowId }) => ({ flowId, status: 'pending' }),
      submitCallback: async ({ flowId }) => ({ flowId, status: 'completed' }),
      cancel: async () => ({ cancelled: true }),
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  // TOTP & detectAll work locally before portal sign-in
  const unauthTotp = await invoke(h.event(), { operation: 'accounts.totpCompute', input: 'JBSWY3DPEHPK3PXP' });
  assert.equal(unauthTotp.ok, true);
  assert.equal(unauthTotp.value.result.code, '123456');

  const unauthDetect = await invoke(h.event(), { operation: 'accounts.detectAll' });
  assert.equal(unauthDetect.ok, true);
  assert.equal(unauthDetect.value.apps.antigravity.status, 'installed');

  // OAuth start still requires authenticated portal session
  const unauthOAuth = await invoke(h.event(), { operation: 'accounts.oauthStart', appId: 'antigravity', alias: 'main' });
  assert.equal(unauthOAuth.ok, false);
  assert.equal(unauthOAuth.error.code, 'AUTH_REQUIRED');

  authStatus = 'authenticated';
  const personalMultiToken = await invoke(h.event(), { operation: 'accounts.importToken', appId: 'antigravity', alias: 'ag-2', token: '1//0ref' });
  assert.equal(personalMultiToken.ok, true);
  assert.equal(personalMultiToken.value.account.id, 'ag-2');

  const personalOAuth = await invoke(h.event(), { operation: 'accounts.oauthStart', appId: 'antigravity', alias: 'ag-3' });
  assert.equal(personalOAuth.ok, true);
  assert.equal(personalOAuth.value.flowId, 'abcdef123456');

  const invalidTotp = await invoke(h.event(), { operation: 'accounts.totpCompute', input: '' });
  assert.equal(invalidTotp.ok, false);
  assert.equal(invalidTotp.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc routes local usage scan, wakeup scheduler, groups, settings, and totp migration ops', async () => {
  const h = harness();
  let authStatus = 'anonymous';
  let scannedArgs = null;
  let customDirs = {};
  const wakeups = [{ id: 'w1', appId: 'antigravity', name: 'Hourly', enabled: true }];
  const groups = [{ id: 'g1', name: '主力', color: '#2563eb' }];

  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: { snapshot: () => ({ status: authStatus }), read: async () => ({}), login: async () => ({}), logout: async () => ({}) },
    usageScanner: {
      scanLocalUsage: async args => {
        scannedArgs = args;
        return {
          appId: args.appId,
          dataDir: args.customDir || 'C:\\default',
          totals: { totalTokens: 1200, inputTokens: 800, thinkingTokens: 100, outputTokens: 200, cacheTokens: 100, turns: 4, sessions: 1 },
          trend: [], byModel: [], byWorkspace: [], bySessionType: [], sessions: [], filters: { models: [], workspaces: [] },
        };
      },
    },
    pickDirectory: async () => 'D:\\custom-ag',
    wakeup: {
      list: async ({ appId }) => ({ tasks: wakeups.filter(w => !appId || w.appId === appId), history: [] }),
      save: async input => ({ tasks: [...wakeups, { id: 'w2', ...input }], history: [] }),
      toggle: async ({ id, enabled }) => ({ tasks: wakeups.map(w => w.id === id ? { ...w, enabled } : w), history: [] }),
      remove: async () => ({ tasks: [], history: [] }),
      runNow: async ({ id }) => ({ result: { ok: true, id }, tasks: wakeups, history: [{ taskId: id, status: 'ok' }] }),
    },
    accounts: {
      groupsList: async () => ({ groups }),
      groupsSave: async g => ({ groups: [...groups, { id: 'g2', ...g }] }),
      groupsRemove: async () => ({ groups: [] }),
      groupsAssign: async () => ({ ok: true }),
      settingsGet: async () => ({ autoRefreshMinutes: 15, customDataDirs: customDirs }),
      settingsUpdate: async patch => {
        if (patch.customDataDir) customDirs = { ...customDirs, [patch.customDataDir.appId]: patch.customDataDir.dirPath };
        return { autoRefreshMinutes: patch.autoRefreshMinutes ?? 15, customDataDirs: customDirs };
      },
      totpMigrationPayload: async () => ({
        items: [{ name: 'GitHub', issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', period: 30, digits: 6 }],
      }),
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const pickRes = await invoke(h.event(), { operation: 'accounts.usageSetDir', appId: 'antigravity', pick: true });
  assert.equal(pickRes.ok, true);
  assert.equal(pickRes.value.dirPath, 'D:\\custom-ag');

  const scanRes = await invoke(h.event(), { operation: 'accounts.usageScan', appId: 'antigravity', range: '7d', granularity: 'day' });
  assert.equal(scanRes.ok, true);
  assert.equal(scannedArgs.customDir, 'D:\\custom-ag');
  assert.equal(scanRes.value.totals.totalTokens, 1200);

  const wakeList = await invoke(h.event(), { operation: 'accounts.wakeupList', appId: 'antigravity' });
  assert.equal(wakeList.ok, true);
  assert.equal(wakeList.value.tasks.length, 1);

  authStatus = 'authenticated';
  const grpSave = await invoke(h.event(), { operation: 'accounts.groupsSave', name: 'VIP', color: '#10b981' });
  assert.equal(grpSave.ok, true);
  assert.equal(grpSave.value.groups.length, 2);

  const migRes = await invoke(h.event(), { operation: 'accounts.totpMigrationPayload', ids: ['t1'] });
  assert.equal(migRes.ok, true);
  assert.equal(migRes.value.items[0].issuer, 'GitHub');

  // Dropped apps must be rejected
  const droppedScan = await invoke(h.event(), { operation: 'accounts.usageScan', appId: 'trae' });
  assert.equal(droppedScan.ok, false);
  assert.equal(droppedScan.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc v1.19 gates telemetry.sync & tickets.* by session and builds diagnostics strictly in main process', async () => {
  const h = harness();
  let authStatus = 'anonymous';
  const recordedEvents = [];
  const createdTickets = [];
  const tktId = 'tkt_' + 'ef012345'.repeat(4);

  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    proxy: { start: async () => ({ state: 'running', host: '127.0.0.1', port: 17899, lastExit: null }), stop: async () => ({ state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }) },
    telemetry: {
      recordEvent: ev => recordedEvents.push(ev),
      status: () => ({ lastSyncedAt: null, lastSyncStatus: 'idle', lastAcceptedBuckets: 0, lastAcceptedEvents: 0, pendingEventsCount: recordedEvents.length, lastError: null }),
      syncNow: async () => ({ lastSyncedAt: '2026-11-22T07:10:00.000Z', lastSyncStatus: 'synced', lastAcceptedBuckets: 2, lastAcceptedEvents: recordedEvents.length, pendingEventsCount: 0, lastError: null }),
      buildDiagnosticSnapshot: () => ({ appVersion: '0.2.0', platform: 'windows', environmentMode: 'safe_tunnel', proxyState: 'running', recentErrorCodes: [], recentRequestIds: [] }),
    },
    host: {
      snapshot: () => ({ status: authStatus }),
      read: async () => ({}),
      login: async () => ({}),
      logout: async () => ({}),
      createTicket: async args => {
        createdTickets.push(args);
        const ts = '2026-11-22T07:10:00.000Z';
        return {
          ticket: { ticketId: tktId, subject: args.subject, category: args.category, priority: 'normal', status: 'submitted', unreadByCustomer: false, createdAt: ts, updatedAt: ts },
          message: { messageId: 'm1', authorRole: 'customer', authorName: 'U', body: args.body, createdAt: ts },
        };
      },
      listTickets: async () => ({ data_source: 'real', tickets: [] }),
      getTicket: async id => ({
        data_source: 'real',
        ticket: { ticketId: id, subject: 'Test', category: 'connection', priority: 'normal', status: 'submitted', createdAt: '2026-11-22T07:10:00.000Z', updatedAt: '2026-11-22T07:10:00.000Z' },
        diagnosticSnapshot: null,
        messages: [],
      }),
      replyTicket: async (id, args) => ({
        ticket: { ticketId: id, subject: 'Test', category: 'connection', priority: 'normal', status: 'closed', createdAt: '2026-11-22T07:10:00.000Z', updatedAt: '2026-11-22T07:12:00.000Z' },
        message: null,
      }),
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const telStatusAnon = await invoke(h.event(), { operation: 'telemetry.status' });
  assert.equal(telStatusAnon.ok, true);

  const telSyncAnon = await invoke(h.event(), { operation: 'telemetry.sync' });
  assert.equal(telSyncAnon.ok, false);
  assert.equal(telSyncAnon.error.code, 'AUTH_REQUIRED');

  const ticketAnon = await invoke(h.event(), { operation: 'tickets.list', status: 'all' });
  assert.equal(ticketAnon.ok, false);
  assert.equal(ticketAnon.error.code, 'AUTH_REQUIRED');

  authStatus = 'authenticated';
  await invoke(h.event(), { operation: 'proxy.start' });
  assert.equal(recordedEvents.some(e => e.category === 'tunnel' && e.action === 'tunnel_started'), true);

  const telSyncAuth = await invoke(h.event(), { operation: 'telemetry.sync' });
  assert.equal(telSyncAuth.ok, true);
  assert.equal(telSyncAuth.value.lastSyncStatus, 'synced');

  const ticketRes = await invoke(h.event(), {
    operation: 'tickets.create',
    subject: '连不上节点',
    category: 'connection',
    body: '提示超时',
    includeDiagnostics: true,
  });
  assert.equal(ticketRes.ok, true);
  assert.equal(createdTickets[0].diagnosticSnapshot.appVersion, '0.2.0');

  const detRes = await invoke(h.event(), { operation: 'tickets.detail', ticketId: tktId });
  assert.equal(detRes.ok, true);

  const closeRes = await invoke(h.event(), { operation: 'tickets.reply', ticketId: tktId, action: 'close', body: '' });
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.value.ticket.status, 'closed');
});

test('desktop-ipc routes agent.closeApp, rejects removed browser.fingerprintCheck, and hydrates exitGeo from tunnelStatus', async () => {
  const h = harness();
  const calls = [];
  let hydratedGeo = null;
  const environment = {
    getMode: () => 'safe_tunnel',
    getExitGeo: () => hydratedGeo,
    updateExitGeo: ctx => { hydratedGeo = ctx; },
  };
  h.host.read = async kind => {
    calls.push(['read', kind]);
    if (kind === 'tunnelStatus') {
      return {
        status: 'running',
        desired: 'active',
        applied: 'active',
        observed: 'active',
        health: 'known',
        revoked: false,
        exitContext: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
      };
    }
    return {};
  };

  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: h.host,
    environment,
    agents: {
      list: async () => [{ profileId: 'codex-desktop-main', appId: 'codex-desktop', status: 'stopped' }],
      stopAllForApp: async appId => { calls.push(['stopAllForApp', appId]); return [{ id: 'codex-desktop-main' }]; },
    },
    processRestarter: {
      closeAppProcesses: async appId => {
        calls.push(['closeAppProcesses', appId]);
        return { appId, supported: true, closedCount: 1, forcedCount: 0, remainingCount: 0 };
      },
    },
    browser: {},
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const closeRes = await invoke(h.event(), { operation: 'agent.closeApp', appId: 'codex-desktop' });
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.value.closedCount, 1);

  const fpRes = await invoke(h.event(), { operation: 'browser.fingerprintCheck', appId: 'metamuse', instanceId: 'muse-2' });
  assert.equal(fpRes.ok, false);
  assert.equal(fpRes.error.code, 'IPC_MESSAGE_INVALID');

  const readRes = await invoke(h.event(), { operation: 'read', kind: 'tunnelStatus' });
  assert.equal(readRes.ok, true);
  assert.equal(calls.some(c => c[0] === 'read' && c[1] === 'tunnelStatus'), true);
  assert.equal(hydratedGeo?.countryCode, 'US');

  const envRes = await invoke(h.event(), { operation: 'proxy.environment' });
  assert.equal(envRes.ok, true);

  const badClose = await invoke(h.event(), { operation: 'agent.closeApp', appId: 'trae' });
  assert.equal(badClose.ok, false);
  assert.equal(badClose.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc supports safe_tunnel <-> own_network and rejects strong_tun and elevation operations', async () => {
  const h = harness();
  const env = createEnvironmentModeController({ initialMode: 'safe_tunnel' });

  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: h.host,
    environment: env,
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const env0 = await invoke(h.event(), { operation: 'proxy.environment' });
  assert.equal(env0.ok, true);
  assert.equal(env0.value.mode, 'safe_tunnel');
  assert.equal(env0.value.requiresTunnel, true);

  for (const removedOp of ['proxy.elevation.status', 'proxy.tun.relaunchElevated']) {
    const removedRes = await invoke(h.event(), { operation: removedOp });
    assert.equal(removedRes.ok, false);
    assert.equal(removedRes.error.code, 'IPC_MESSAGE_INVALID');
  }

  const denied = await invoke(h.event(), { operation: 'proxy.mode.set', mode: 'strong_tun' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'IPC_MESSAGE_INVALID');
  assert.equal(env.getMode(), 'safe_tunnel');

  const okOwn = await invoke(h.event(), { operation: 'proxy.mode.set', mode: 'own_network' });
  assert.equal(okOwn.ok, true);
  assert.equal(okOwn.value.mode, 'own_network');
  assert.equal(okOwn.value.requiresTunnel, false);

  const okSafe = await invoke(h.event(), { operation: 'proxy.mode.set', mode: 'safe_tunnel' });
  assert.equal(okSafe.ok, true);
  assert.equal(okSafe.value.mode, 'safe_tunnel');
});

test('desktop-ipc exposes actionable launch/permission error codes instead of swallowing as DESKTOP_OPERATION_FAILED', async () => {
  for (const [code, pattern] of [
    ['EPERM', /系统权限/],
    ['EACCES', /权限不足/],
    ['ENOENT', /可执行文件/],
    ['LAUNCH_FAILED', /未能启动/],
    ['AGENT_START_FAILED', /未能启动/],
    ['TEMPLATE_INVALID', /启动模板无效/],
    ['SAFE_ENV_AUGMENTATION_INVALID', /安全沙箱启动环境变量/],
  ]) {
    const h = harness();
    h.host.agent = {
      start: async () => { throw Object.assign(new Error('raw detail'), { code }); },
    };
    registerDesktopIpc({ ...h, portalUrl: 'https://noyapi.cn/assistant/' });
    const res = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'agent.start', instanceId: 'codex-desktop-main' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, code);
    assert.match(res.error.message, pattern);
    assert.notEqual(res.error.message, '桌面操作未完成。');
  }
});

test('desktop-ipc agent.closeApp preserves honest timedOut and negative/positive remainingCount', async () => {
  for (const mockRes of [
    { appId: 'codex-desktop', supported: true, closedCount: 1, forcedCount: 0, remainingCount: 2, timedOut: false },
    { appId: 'antigravity', supported: true, closedCount: 0, forcedCount: 0, remainingCount: -1, timedOut: true, error: 'PROCESS_CLOSE_TIMEOUT' },
  ]) {
    const h = harness();
    registerDesktopIpc({
      ...h,
      portalUrl: 'https://noyapi.cn/assistant/',
      processRestarter: { closeAppProcesses: async () => mockRes },
    });
    const res = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'agent.closeApp', appId: mockRes.appId });
    assert.equal(res.ok, true);
    assert.equal(res.value.remainingCount, mockRes.remainingCount);
    assert.equal(res.value.timedOut, mockRes.timedOut);
    if (mockRes.error) assert.equal(res.value.error, mockRes.error);
  }
});

test('v1.24 desktop-ipc projects allowlisted lastExitCategory, exposes PROXY_* diagnostics, and does not audit upstream INTERNAL_ERROR as ipc_operation_failed', async () => {
  const audited = [];
  const h = harness();
  let nextStatus = { state: 'failed', host: '127.0.0.1', port: 17899, lastExit: 'code:1', lastExitCategory: 'PROXY_DNS_ERROR' };
  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: {
      snapshot: () => ({ status: 'authenticated', device: { id: 'dev_1' } }),
      read: async () => { throw Object.assign(new Error('upstream 500'), { code: 'INTERNAL_ERROR', status: 500 }); },
      login: async () => ({}),
      logout: async () => ({}),
    },
    proxy: {
      status: () => nextStatus,
      start: async () => { throw Object.assign(new Error('dns failed'), { code: 'PROXY_DNS_ERROR' }); },
      stop: () => ({ state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null, lastExitCategory: null }),
    },
    onAudit: (ev, details) => audited.push({ ev, details }),
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const st1 = await invoke(h.event(), { operation: 'proxy.status' });
  assert.equal(st1.ok, true);
  assert.equal(st1.value.lastExitCategory, 'PROXY_DNS_ERROR');

  nextStatus = { state: 'failed', host: '127.0.0.1', port: 17899, lastExit: 'code:1', lastExitCategory: 'RAW_UNSAFE_LEAK' };
  const st2 = await invoke(h.event(), { operation: 'proxy.status' });
  assert.equal(st2.ok, true);
  assert.equal(st2.value.lastExitCategory, undefined);

  const startFail = await invoke(h.event(), { operation: 'proxy.start' });
  assert.equal(startFail.ok, false);
  assert.equal(startFail.error.code, 'PROXY_DNS_ERROR');
  assert.match(startFail.error.message, /DNS/);

  const readFail = await invoke(h.event(), { operation: 'read', kind: 'relays' });
  assert.equal(readFail.ok, false);
  assert.equal(readFail.error.code, 'INTERNAL_ERROR');
  assert.equal(audited.some(e => e.ev === 'ipc_operation_failed'), false);
});

test('agent.closeApp works on first click with real synchronous createAgentInstanceHost and preserves allowlisted audit codes on uncaught TypeError', async () => {
  const h = harness();
  const audited = [];
  const children = [];
  const fakeLauncher = {
    plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: 'Antigravity', args: [], envKeys: [], injection: { args: [], env: {} } }),
    detect: async () => ({ status: 'installed', path: 'C:\\Antigravity\\Antigravity.exe', command: 'Antigravity' }),
    launch: () => {
      const proc = new EventEmitter();
      proc.pid = 40000 + children.length;
      proc.kill = () => { queueMicrotask(() => proc.emit('exit', 0, null)); };
      children.push(proc);
      queueMicrotask(() => proc.emit('spawn'));
      return proc;
    },
    launchWithSafeContext() { return this.launch(); },
  };
  const realAgentHost = createAgentInstanceHost({
    platform: 'windows',
    launcher: fakeLauncher,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    scopeProvider: () => 'dev-real-sync',
  });
  assert.equal(Array.isArray(realAgentHost.list()), true, 'real createAgentInstanceHost.list() must be synchronous');

  let osProcessRunning = false;
  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: {
      snapshot: () => ({ status: 'authenticated', device: { id: 'dev-real-sync' } }),
      read: async () => { throw new TypeError('cannot read property secretPath of undefined'); },
      login: async () => ({}),
      logout: async () => ({}),
    },
    agents: realAgentHost,
    processRestarter: {
      isAppRunning: async () => ({ appId: 'antigravity', supported: true, running: osProcessRunning, count: osProcessRunning ? 2 : 0 }),
      closeAppProcesses: async appId => {
        osProcessRunning = false;
        return { appId, supported: true, closedCount: 1, forcedCount: 0, remainingCount: 0, timedOut: false };
      },
    },
    onAudit: (ev, details) => audited.push(sanitizeAuthAudit(ev, details)),
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const created = await invoke(h.event(), { operation: 'agent.create', alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [] });
  assert.equal(created.ok, true);
  const started1 = await invoke(h.event(), { operation: 'agent.start', instanceId: 'antigravity-main' });
  assert.equal(started1.ok, true);
  await new Promise(r => setTimeout(r, 10));

  const running1 = await invoke(h.event(), { operation: 'agent.isRunning', appId: 'antigravity' });
  assert.equal(running1.ok, true);
  assert.equal(running1.value.running, true);
  assert.equal(running1.value.managedRunning, true);

  // First click closeApp while antigravity-main is running must NOT throw TypeError on synchronous agent.list()
  const close1 = await invoke(h.event(), { operation: 'agent.closeApp', appId: 'antigravity' });
  assert.equal(close1.ok, true);
  assert.equal(close1.value.stoppedProfiles, 1);
  assert.equal(close1.value.remainingCount, 0);

  // Immediately restarting antigravity-main succeeds on first try
  const started2 = await invoke(h.event(), { operation: 'agent.start', instanceId: 'antigravity-main' });
  assert.equal(started2.ok, true);

  // External OS-only process probe also reports running: true
  await invoke(h.event(), { operation: 'agent.closeApp', appId: 'antigravity' });
  osProcessRunning = true;
  const runningExt = await invoke(h.event(), { operation: 'agent.isRunning', appId: 'antigravity' });
  assert.equal(runningExt.ok, true);
  assert.equal(runningExt.value.running, true);
  assert.equal(runningExt.value.managedRunning, false);
  assert.equal(runningExt.value.processCount, 2);

  // Uncaught TypeError maps to DESKTOP_OPERATION_FAILED and preserves sanitized JS_TYPE_ERROR in auth audit
  const uncaught = await invoke(h.event(), { operation: 'read', kind: 'relays' });
  assert.equal(uncaught.ok, false);
  assert.equal(uncaught.error.code, 'DESKTOP_OPERATION_FAILED');
  assert.deepEqual(audited, [{ event: 'ipc_operation_failed', code: 'JS_TYPE_ERROR' }]);
});

test('accounts.oauthCopyUrl copies trusted HTTPS OAuth URL in main process without accepting arbitrary renderer text', async () => {
  const h = harness();
  const clipboardWrites = [];
  const flows = new Map([
    ['abcdef012345', { flowId: 'abcdef012345', appId: 'antigravity', status: 'pending', authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=xyz' }],
    ['fedcba543210', { flowId: 'fedcba543210', appId: 'copilot', status: 'pending', authUrl: null, verificationUri: 'https://github.com/login/device' }],
    ['112233445566', { flowId: '112233445566', appId: 'antigravity', status: 'pending', authUrl: 'javascript:alert(1)' }],
  ]);
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    accounts: { list: async () => ({ accounts: [], activeByApp: {} }) },
    oauth: {
      status: async ({ flowId }) => {
        const f = flows.get(flowId);
        if (!f) throw Object.assign(new Error('not found'), { code: 'OAUTH_FLOW_NOT_FOUND' });
        return f;
      },
    },
    writeClipboardText: text => { clipboardWrites.push(text); },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // Antigravity PKCE URL
  const res1 = await invoke(h.event(), { operation: 'accounts.oauthCopyUrl', flowId: 'abcdef012345' });
  assert.equal(res1.ok, true);
  assert.equal(res1.value.copied, true);
  assert.equal(res1.value.url, 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=xyz');
  assert.deepEqual(clipboardWrites, ['https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=xyz']);

  // Device code verificationUri fallback
  const res2 = await invoke(h.event(), { operation: 'accounts.oauthCopyUrl', flowId: 'fedcba543210' });
  assert.equal(res2.ok, true);
  assert.equal(res2.value.copied, true);
  assert.equal(res2.value.url, 'https://github.com/login/device');

  // Non-HTTPS URL rejected
  const resBadScheme = await invoke(h.event(), { operation: 'accounts.oauthCopyUrl', flowId: '112233445566' });
  assert.equal(resBadScheme.ok, false);
  assert.equal(resBadScheme.error.code, 'OAUTH_FLOW_NOT_FOUND');

  // Extra fields / arbitrary text injection rejected by validRequest
  const resInject = await invoke(h.event(), { operation: 'accounts.oauthCopyUrl', flowId: 'abcdef012345', text: 'evil' });
  assert.equal(resInject.ok, false);
  assert.equal(resInject.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc supports browser.open engine:chrome_app, accounts.settingsUpdate webContainerEngine, and accountScope hydration', async () => {
  const h = harness();
  const openedInputs = [];
  const storedSettings = { autoRefreshMinutes: 5, webContainerEngine: 'electron', customDataDirs: {} };
  const observedReads = [];
  let hydratedNeeded = true;
  let scopeCleared = 0;

  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    host: {
      snapshot: () => ({ status: 'authenticated', user: { id: 'usr-ipc-1' }, device: { id: 'dev-ipc-1' } }),
      login: async () => ({ status: 'authenticated', device: { id: 'dev-ipc-1' } }),
      cancelLogin: () => true,
      logout: async () => ({ status: 'anonymous', device: null }),
      read: async kind => {
        if (kind === 'me') {
          return {
            user: { id: 'usr-ipc-1', email: 'u@example.test', displayName: 'Demo', customerType: 'personal', level: 'gold', memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active' },
            csrfToken: null,
            expiresAt: '2027-01-01T00:00:00.000Z',
          };
        }
        return {
          data_source: 'real',
          generatedAt: '2026-11-24T10:00:00.000Z',
          customer: { id: 'cust-ipc-1', type: 'personal', role: 'owner' },
          subscription: { status: 'known', primaryIpQuota: 1, standbyIpQuota: 0, expiresAt: '2027-01-01T00:00:00Z' },
          devices: { status: 'known', authorized: 1, online: 1, limit: 2 },
          egress: { status: 'known', binding: 'server', primaryAllocated: 1, standbyAllocated: 0 },
          identities: [],
          identitiesTotal: 0,
          identitiesTruncated: false,
          exitContext: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
        };
      },
      productionConfig: async () => ({}),
    },
    accountScope: {
      needsHydration: () => hydratedNeeded,
      observeProjectedRead: (kind, val) => {
        observedReads.push({ kind, id: val?.user?.id || val?.customer?.id });
        if (kind === 'overview') hydratedNeeded = false;
      },
      clearActiveSession: () => { scopeCleared += 1; },
    },
    browser: {
      open: async input => {
        openedInputs.push(input);
        return { ...input, engine: input.engine || 'electron', ...(input.engine === 'chrome_app' ? { browser: 'chrome' } : {}), status: 'opened' };
      },
      list: async () => [{ appId: 'claude', name: 'Claude', instanceId: 'main', appShell: true, engine: 'chrome_app', browser: 'chrome', mode: 'safe_tunnel', status: 'opened' }],
      closeAll: async () => {},
    },
    accounts: {
      settingsGet: async () => ({ ...storedSettings }),
      settingsUpdate: async patch => {
        if (patch.autoRefreshMinutes !== undefined) storedSettings.autoRefreshMinutes = patch.autoRefreshMinutes;
        if (patch.webContainerEngine !== undefined) storedSettings.webContainerEngine = patch.webContainerEngine;
        return { ...storedSettings };
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const opened = await invoke(h.event(), { operation: 'browser.open', appId: 'claude', instanceId: 'main', appShell: true, engine: 'chrome_app' });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.engine, 'chrome_app');
  assert.equal(opened.value.browser, 'chrome');
  assert.deepEqual(openedInputs[0], { appId: 'claude', instanceId: 'main', appShell: true, engine: 'chrome_app' });
  assert.ok(observedReads.some(r => r.kind === 'me' && r.id === 'usr-ipc-1'));
  assert.ok(observedReads.some(r => r.kind === 'overview' && r.id === 'cust-ipc-1'));

  const listed = await invoke(h.event(), { operation: 'browser.list' });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.instances[0].engine, 'chrome_app');
  assert.equal(listed.value.instances[0].browser, 'chrome');

  const badOpen = await invoke(h.event(), { operation: 'browser.open', appId: 'claude', instanceId: 'main', engine: 'firefox' });
  assert.equal(badOpen.ok, false);
  assert.equal(badOpen.error.code, 'IPC_MESSAGE_INVALID');

  const upd1 = await invoke(h.event(), { operation: 'accounts.settingsUpdate', webContainerEngine: 'chrome_app' });
  assert.equal(upd1.ok, true);
  assert.equal(upd1.value.webContainerEngine, 'chrome_app');

  const badUpd = await invoke(h.event(), { operation: 'accounts.settingsUpdate', webContainerEngine: 'webkit' });
  assert.equal(badUpd.ok, false);
  assert.equal(badUpd.error.code, 'IPC_MESSAGE_INVALID');

  await invoke(h.event(), { operation: 'auth.logout' });
  assert.equal(scopeCleared, 1);
});

test('portal.open only opens main-process allowlisted portal paths and rejects arbitrary URLs or insecure production bases', async () => {
  const h = harness();
  const openedUrls = [];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    portalBaseUrl: 'https://dingtu.noyapi.cn',
    production: true,
    openExternalUrl: async url => { openedUrls.push(url); },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const r1 = await invoke(h.event(), { operation: 'portal.open', target: 'recharge' });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.value, { target: 'recharge', opened: true });

  const r2 = await invoke(h.event(), { operation: 'portal.open', target: 'pricing' });
  assert.equal(r2.ok, true);
  const r3 = await invoke(h.event(), { operation: 'portal.open', target: 'console' });
  assert.equal(r3.ok, true);
  const r4 = await invoke(h.event(), { operation: 'portal.open', target: 'register' });
  assert.equal(r4.ok, true);
  const r5 = await invoke(h.event(), { operation: 'portal.open', target: 'renew' });
  assert.equal(r5.ok, true);
  const r6 = await invoke(h.event(), { operation: 'portal.open', target: 'topup' });
  assert.equal(r6.ok, true);
  assert.deepEqual(openedUrls, [
    'https://dingtu.noyapi.cn/console?tab=orders',
    'https://dingtu.noyapi.cn/pricing',
    'https://dingtu.noyapi.cn/console',
    'https://dingtu.noyapi.cn/register',
    'https://dingtu.noyapi.cn/console?tab=orders&focus=plans',
    'https://dingtu.noyapi.cn/console?tab=orders&focus=traffic_topup',
  ]);

  for (const badMsg of [
    { operation: 'portal.open', target: 'https://evil.example.test/steal' },
    { operation: 'portal.open', target: 'billing' },
    { operation: 'portal.open', target: 'recharge', url: 'https://evil.example.test/' },
    { operation: 'portal.open' },
  ]) {
    const res = await invoke(h.event(), badMsg);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'IPC_MESSAGE_INVALID');
  }
  assert.equal(openedUrls.length, 6);

  // v1.46 §40: subscriptionReason + expiresAt passthrough + non-generic copy on auth.login & proxy.start
  const hSub = harness();
  hSub.host.login = async () => {
    throw Object.assign(new Error('raw'), {
      code: 'ACCOUNT_DISABLED',
      status: 403,
      requestId: 'req_unsub_1',
      details: { subscriptionReason: 'unsubscribed', expiresAt: null, secretField: 'drop' },
    });
  };
  const proxyMock = {
    start: async () => {
      throw Object.assign(new Error('raw'), {
        code: 'SUBSCRIPTION_DISABLED',
        status: 403,
        requestId: 'req_exp_1',
        details: { subscriptionReason: 'subscription_expired', expiresAt: '2026-11-30T10:00:00.000Z' },
      });
    },
    stop: async () => {},
    status: () => ({ state: 'stopped' }),
  };
  registerDesktopIpc({ ...hSub, proxy: proxyMock, portalUrl: 'https://noyapi.cn/assistant/' });
  const subInvoke = hSub.handlers.get(DESKTOP_CHANNEL);
  const loginUnsub = await subInvoke(hSub.event(), { operation: 'auth.login' });
  assert.equal(loginUnsub.ok, false);
  assert.equal(loginUnsub.error.code, 'ACCOUNT_DISABLED');
  assert.match(loginUnsub.error.message, /尚未开通套餐/);
  assert.doesNotMatch(loginUnsub.error.message, /请联系运营确认/);
  assert.deepEqual(loginUnsub.error.details, { subscriptionReason: 'unsubscribed', expiresAt: null });

  const startExp = await subInvoke(hSub.event(), { operation: 'proxy.start' });
  assert.equal(startExp.ok, false);
  assert.equal(startExp.error.code, 'SUBSCRIPTION_DISABLED');
  assert.match(startExp.error.message, /已到期/);
  assert.deepEqual(startExp.error.details, {
    subscriptionReason: 'subscription_expired',
    expiresAt: '2026-11-30T10:00:00.000Z',
  });

  const h2 = harness();
  registerDesktopIpc({
    ...h2,
    portalUrl: 'https://noyapi.cn/assistant/',
    portalBaseUrl: 'http://127.0.0.1:4174',
    production: true,
    openExternalUrl: async () => { assert.fail('must never open http URL in production'); },
  });
  const invoke2 = h2.handlers.get(DESKTOP_CHANNEL);
  const prodHttp = await invoke2(h2.event(), { operation: 'portal.open', target: 'recharge' });
  assert.equal(prodHttp.ok, false);
  assert.equal(prodHttp.error.code, 'PORTAL_OPEN_FAILED');
});

test('v1.33/v1.34 IPC handles notifications, preferences, unauthenticated site-config/openDownload, ticket close rating, and structured revocation details', async () => {
  const h = harness();
  const openedUrls = [];
  const replyPayloads = [];
  const nid = 'ntf_' + 'e'.repeat(32);
  const tid = 'tkt_' + 'f'.repeat(32);
  let authed = false;
  registerDesktopIpc({
    ipcMain: h.ipcMain,
    getWindow: h.getWindow,
    portalUrl: 'https://noyapi.cn/assistant/',
    portalBaseUrl: 'https://dingtu.noyapi.cn',
    production: true,
    openExternalUrl: async url => { openedUrls.push(url); },
    host: {
      snapshot: () => ({ status: authed ? 'authenticated' : 'signed_out', platform: 'windows', device: authed ? { id: 'dev_1', platform: 'windows', appVersion: '0.2.3', status: 'active', createdAt: '2026-11-25T00:00:00.000Z' } : null }),
      getPublicSiteConfig: async () => ({
        data_source: 'real',
        site: { announcement: '系统升级公告', maintenance: null },
        releases: {
          minimumVersion: '0.2.3',
          platforms: [{
            platform: 'windows',
            name: 'Windows',
            available: true,
            status: 'v0.2.3',
            release: { href: '/downloads/dingtu-desktop-0.2.3-7546ac37-win-x64-portable.exe', version: '0.2.3', sha256: 'a'.repeat(64) },
          }],
        },
      }),
      listNotifications: async () => ({
        data_source: 'real',
        unreadCount: 1,
        unreadTicketCount: 1,
        nextCursor: null,
        items: [{
          notificationId: nid,
          category: 'ticket',
          eventType: 'ticket_ops_replied',
          severity: 'info',
          title: '工单已有新回复',
          body: '运维已定位问题',
          meta: { ticketId: tid },
          read: false,
          readAt: null,
          createdAt: '2026-11-25T12:00:00.000Z',
        }],
      }),
      markNotificationRead: async () => ({ ok: true, unreadCount: 0 }),
      markAllNotificationsRead: async () => ({ ok: true, markedCount: 1, unreadCount: 0 }),
      getNotificationPreferences: async () => ({
        data_source: 'real',
        preferences: { emailTicketUpdates: true, emailSubscriptionNotices: true, emailQuotaWarnings: true, emailEnterpriseNotices: true },
        lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'],
      }),
      updateNotificationPreferences: async patch => ({
        data_source: 'real',
        preferences: { emailTicketUpdates: true, emailSubscriptionNotices: true, emailQuotaWarnings: true, emailEnterpriseNotices: true, ...patch },
        lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'],
      }),
      replyTicket: async (ticketId, payload) => {
        replyPayloads.push({ ticketId, payload });
        return {
          ticket: {
            ticketId,
            subject: '测试工单',
            category: 'connection',
            priority: 'normal',
            status: payload.action === 'close' ? 'closed' : 'reopened',
            unreadByCustomer: false,
            customerConfirmedAt: payload.action === 'close' ? '2026-11-25T12:10:00.000Z' : null,
            satisfactionRating: payload.rating ?? null,
            satisfactionComment: payload.comment ?? null,
            createdAt: '2026-11-25T11:00:00.000Z',
            updatedAt: '2026-11-25T12:10:00.000Z',
          },
          message: null,
        };
      },
      read: async () => {
        throw Object.assign(new Error('revoked'), {
          status: 401,
          code: 'DEVICE_REVOKED',
          requestId: 'req_ipc_rev',
          details: { revokeReason: 'IDLE_DEVICE_EXPIRED', revokedAt: '2026-11-25T12:00:00.000Z' },
        });
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // Public site-config & verified download link work BEFORE login
  const pubRes = await invoke(h.event(), { operation: 'site.publicConfig' });
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.value.site.announcement, '系统升级公告');
  const dlRes = await invoke(h.event(), { operation: 'site.openDownload' });
  assert.equal(dlRes.ok, true);
  assert.deepEqual(openedUrls, ['https://dingtu.noyapi.cn/downloads/dingtu-desktop-0.2.3-7546ac37-win-x64-portable.exe']);

  // Notifications require session
  assert.equal((await invoke(h.event(), { operation: 'notifications.list' })).error.code, 'AUTH_REQUIRED');

  authed = true;
  const nList = await invoke(h.event(), { operation: 'notifications.list', unreadOnly: true });
  assert.equal(nList.ok, true);
  assert.equal(nList.value.unreadCount, 1);
  assert.equal(nList.value.unreadTicketCount, 1);

  assert.equal((await invoke(h.event(), { operation: 'notifications.markRead', notificationId: nid })).value.unreadCount, 0);
  assert.equal((await invoke(h.event(), { operation: 'notifications.markAllRead', category: 'ticket' })).value.markedCount, 1);
  assert.equal((await invoke(h.event(), { operation: 'notifications.preferencesGet' })).value.lockedCategories.includes('exit_ip'), true);
  assert.equal((await invoke(h.event(), { operation: 'notifications.preferencesUpdate', emailTicketUpdates: false })).value.preferences.emailTicketUpdates, false);
  // Reject lockedCategories or unknown field in preferencesUpdate
  assert.equal((await invoke(h.event(), { operation: 'notifications.preferencesUpdate', lockedCategories: [] })).error.code, 'IPC_MESSAGE_INVALID');

  // Ticket close with 5-star rating & comment, plus reject comment without rating
  const badClose = await invoke(h.event(), { operation: 'tickets.reply', ticketId: tid, action: 'close', comment: '缺少星级' });
  assert.equal(badClose.ok, false);
  assert.equal(badClose.error.code, 'IPC_MESSAGE_INVALID');
  const goodClose = await invoke(h.event(), { operation: 'tickets.reply', ticketId: tid, action: 'close', body: '', rating: 5, comment: '体验很好' });
  assert.equal(goodClose.ok, true);
  assert.equal(goodClose.value.ticket.satisfactionRating, 5);
  assert.equal(replyPayloads[0].payload.rating, 5);
  assert.equal(replyPayloads[0].payload.comment, '体验很好');

  // Structured 401 DEVICE_REVOKED details flow cleanly through safeError
  const revErr = await invoke(h.event(), { operation: 'read', kind: 'me' });
  assert.equal(revErr.ok, false);
  assert.equal(revErr.error.code, 'DEVICE_REVOKED');
  assert.deepEqual(revErr.error.details, { revokeReason: 'IDLE_DEVICE_EXPIRED', revokedAt: '2026-11-25T12:00:00.000Z' });
});

test('desktop-ipc validates and dispatches accounts.oauthCaptureNow and accounts.oauthFocusWindow', async () => {
  const h = harness();
  const calls = [];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    accounts: { list: async () => ({ accounts: [], activeByApp: {} }) },
    oauth: {
      captureNow: async ({ flowId }) => {
        calls.push(['captureNow', flowId]);
        return { captured: true, message: null, status: { flowId, appId: 'manus', mode: 'web_window', status: 'completed' } };
      },
      focusWindow: async ({ flowId }) => {
        calls.push(['focusWindow', flowId]);
        return { focused: true, status: { flowId, appId: 'manus', mode: 'web_window', status: 'pending' } };
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const fRes = await invoke(h.event(), { operation: 'accounts.oauthFocusWindow', flowId: 'abcdef123456' });
  assert.equal(fRes.ok, true);
  assert.equal(fRes.value.focused, true);

  const cRes = await invoke(h.event(), { operation: 'accounts.oauthCaptureNow', flowId: 'abcdef123456' });
  assert.equal(cRes.ok, true);
  assert.equal(cRes.value.captured, true);
  assert.deepEqual(calls, [['focusWindow', 'abcdef123456'], ['captureNow', 'abcdef123456']]);

  for (const badReq of [
    { operation: 'accounts.oauthCaptureNow', flowId: 'BAD-ID!' },
    { operation: 'accounts.oauthFocusWindow', flowId: 'short' },
    { operation: 'accounts.oauthCaptureNow', flowId: 'abcdef123456', extra: 1 },
    { operation: 'accounts.oauthFocusWindow' },
  ]) {
    const res = await invoke(h.event(), badReq);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'IPC_MESSAGE_INVALID');
  }
});

test('desktop-ipc agent.ensure reuses same-app profile with zero error telemetry while blocking cross-app collisions and strict duplicate agent.create', async () => {
  const h = harness();
  const telemetryEvents = [];
  const agents = createAgentInstanceHost({
    platform: 'windows',
    isAuthenticated: () => true,
    isProxyReady: () => true,
    launcher: {
      plan: app => ({ appId: app.id, adapter: app.template.adapter, activation: 'restart-required', command: app.template.launch.argv[0] }),
      launch: () => ({ pid: 88, kill: () => true, once() {} }),
    },
  });
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    agents,
    telemetry: {
      recordEvent: evt => telemetryEvents.push(evt),
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // First & repeated normal launches via agent.ensure on antigravity-main & codex-desktop-main succeed with ZERO error telemetry
  const e1 = await invoke(h.event(), { operation: 'agent.ensure', alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [], relayId: 'relay-1' });
  assert.equal(e1.ok, true);
  assert.equal(e1.value.profileId, 'antigravity-main');
  assert.equal(e1.value.relayId, 'relay-1');

  const e2 = await invoke(h.event(), { operation: 'agent.ensure', alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [], relayId: 'relay-2' });
  assert.equal(e2.ok, true);
  assert.equal(e2.value.profileId, 'antigravity-main');
  assert.equal(e2.value.relayId, 'relay-2');

  const c1 = await invoke(h.event(), { operation: 'agent.ensure', alias: 'codex-desktop-main', appId: 'codex-desktop', credentialSlotIds: [] });
  assert.equal(c1.ok, true);
  const c2 = await invoke(h.event(), { operation: 'agent.ensure', alias: 'codex-desktop-main', appId: 'codex-desktop', credentialSlotIds: [] });
  assert.equal(c2.ok, true);
  assert.deepEqual(telemetryEvents, [], 'Normal idempotent agent.ensure reuse must emit zero failure telemetry');

  // Strict explicit duplicate agent.create MUST reject with PROFILE_ALIAS_CONFLICT and emit structured warn (NOT error)
  const dupCreate = await invoke(h.event(), { operation: 'agent.create', alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [] });
  assert.equal(dupCreate.ok, false);
  assert.equal(dupCreate.error.code, 'PROFILE_ALIAS_CONFLICT');
  assert.equal(telemetryEvents.length, 1);
  assert.equal(telemetryEvents[0].action, 'agent_create_failed');
  assert.equal(telemetryEvents[0].status, 'warn');
  assert.equal(telemetryEvents[0].errorCode, 'PROFILE_ALIAS_CONFLICT');

  // Cross-app agent.ensure collision MUST reject with PROFILE_ALIAS_CONFLICT, leave original intact, and emit structured error
  const crossEnsure = await invoke(h.event(), { operation: 'agent.ensure', alias: 'antigravity-main', appId: 'cursor', credentialSlotIds: [] });
  assert.equal(crossEnsure.ok, false);
  assert.equal(crossEnsure.error.code, 'PROFILE_ALIAS_CONFLICT');
  assert.equal(telemetryEvents.length, 2);
  assert.equal(telemetryEvents[1].action, 'agent_ensure_failed');
  assert.equal(telemetryEvents[1].status, 'error');
  assert.equal(telemetryEvents[1].errorCode, 'PROFILE_ALIAS_CONFLICT');
  assert.equal(agents.list().find(p => p.id === 'antigravity-main').appId, 'antigravity');

  // Unexpected fields rejected
  const badEnsure = await invoke(h.event(), { operation: 'agent.ensure', alias: 'antigravity-main', appId: 'antigravity', command: 'evil' });
  assert.equal(badEnsure.ok, false);
  assert.equal(badEnsure.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc agent.ensure fallback works when injected agent stub only exposes list and create', async () => {
  const h = harness();
  const createdCalls = [];
  const stored = [{ id: 'ag-main', appId: 'antigravity', appName: 'Antigravity', status: 'ready', pid: null, activation: 'restart-required' }];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    agents: {
      list: async () => [...stored],
      create: async input => {
        createdCalls.push(input);
        const rec = { id: input.alias, appId: input.appId, appName: input.appId, status: 'ready', pid: null, activation: 'immediate' };
        stored.push(rec);
        return rec;
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // Same-app reuse must NOT invoke create
  const rSame = await invoke(h.event(), { operation: 'agent.ensure', alias: 'ag-main', appId: 'antigravity', credentialSlotIds: [] });
  assert.equal(rSame.ok, true);
  assert.equal(createdCalls.length, 0);

  // Cross-app reuse MUST fail with PROFILE_ALIAS_CONFLICT
  const rCross = await invoke(h.event(), { operation: 'agent.ensure', alias: 'ag-main', appId: 'cursor', credentialSlotIds: [] });
  assert.equal(rCross.ok, false);
  assert.equal(rCross.error.code, 'PROFILE_ALIAS_CONFLICT');
  assert.equal(createdCalls.length, 0);

  // Missing alias delegates cleanly to create
  const rNew = await invoke(h.event(), { operation: 'agent.ensure', alias: 'cursor-main', appId: 'cursor', credentialSlotIds: [] });
  assert.equal(rNew.ok, true);
  assert.equal(createdCalls.length, 1);
});

test('desktop-ipc proxy.status projects sanitized THIRD_PARTY_TUN_HIJACK hint only when present and omits unknown hints', async () => {
  const h = harness();
  let currentStatus = { state: 'running', host: '127.0.0.1', port: 17899, lastExit: null };
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    proxy: { status: () => currentStatus },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const s1 = await invoke(h.event(), { operation: 'proxy.status' });
  assert.equal(s1.ok, true);
  assert.equal('localConflictHint' in s1.value, false);

  currentStatus = {
    state: 'running',
    host: '127.0.0.1',
    port: 17899,
    lastExit: null,
    localConflictHint: { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1, rawLeak: 'secret' },
  };
  const s2 = await invoke(h.event(), { operation: 'proxy.status' });
  assert.equal(s2.ok, true);
  assert.deepEqual(s2.value.localConflictHint, { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 });
  assert.doesNotMatch(JSON.stringify(s2), /rawLeak|secret/);

  currentStatus = {
    state: 'running',
    host: '127.0.0.1',
    port: 17899,
    lastExit: null,
    localConflictHint: { code: 'ARBITRARY_UNKNOWN', clientToOriginMs: 1 },
  };
  const s3 = await invoke(h.event(), { operation: 'proxy.status' });
  assert.equal(s3.ok, true);
  assert.equal('localConflictHint' in s3.value, false);
});

test('desktop-ipc validates and dispatches accounts.openVerification and accounts.completeVerification', async () => {
  const h = harness();
  const calls = [];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    accounts: {
      openVerification: async args => {
        calls.push(['open', args]);
        return { opened: true, appId: args.appId, accountId: args.accountId, url: 'https://accounts.google.com/', proxied: true };
      },
      completeVerification: async args => {
        calls.push(['complete', args]);
        return { verified: true, syncedToLocal: true, account: { id: args.accountId, status: 'ready' } };
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const openRes = await invoke(h.event(), { operation: 'accounts.openVerification', appId: 'antigravity', accountId: 'ag-1' });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.value.opened, true);

  const openManualRes = await invoke(h.event(), {
    operation: 'accounts.openVerification',
    appId: 'antigravity',
    accountId: 'ag-1',
    manualUrl: 'https://goo.gle/antigravity-verify',
  });
  assert.equal(openManualRes.ok, true);

  const compRes = await invoke(h.event(), { operation: 'accounts.completeVerification', appId: 'antigravity', accountId: 'ag-1' });
  assert.equal(compRes.ok, true);
  assert.equal(compRes.value.verified, true);
  assert.deepEqual(calls, [
    ['open', { appId: 'antigravity', accountId: 'ag-1', manualUrl: null }],
    ['open', { appId: 'antigravity', accountId: 'ag-1', manualUrl: 'https://goo.gle/antigravity-verify' }],
    ['complete', { appId: 'antigravity', accountId: 'ag-1' }],
  ]);

  const badOpen = await invoke(h.event(), { operation: 'accounts.openVerification', appId: 'antigravity', accountId: '../bad' });
  assert.equal(badOpen.ok, false);
  assert.equal(badOpen.error.code, 'IPC_MESSAGE_INVALID');

  const badManualHttp = await invoke(h.event(), {
    operation: 'accounts.openVerification',
    appId: 'antigravity',
    accountId: 'ag-1',
    manualUrl: 'http://accounts.google.com/verify',
  });
  assert.equal(badManualHttp.ok, false);
  assert.equal(badManualHttp.error.code, 'IPC_MESSAGE_INVALID');

  const badManualCred = await invoke(h.event(), {
    operation: 'accounts.openVerification',
    appId: 'antigravity',
    accountId: 'ag-1',
    manualUrl: 'https://user:pass@accounts.google.com/verify',
  });
  assert.equal(badManualCred.ok, false);
  assert.equal(badManualCred.error.code, 'IPC_MESSAGE_INVALID');
});

test('R4 & R6-3: proxy.environment projects sanitized hostConflict and proxy.mode.set rejects strong_tun in open-source edition', async () => {
  const h = harness();
  const envCtrl = createEnvironmentModeController({ initialMode: 'safe_tunnel' });
  let tunActive = true;
  const hostNetworkTopology = {
    async probe() {
      return {
        physicalInterface: '以太网',
        physicalIpv4: '192.168.1.4',
        thirdPartyTun: { detected: tunActive, interfaces: tunActive ? ['Meta'] : [], fakeIpDetected: tunActive },
        systemProxy: { detected: true, endpoint: '127.0.0.1:7897', port: 7897, suspectedClash: true },
      };
    },
  };
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    environment: envCtrl,
    hostNetworkTopology,
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  const envRes = await invoke(h.event(), { operation: 'proxy.environment' });
  assert.equal(envRes.ok, true);
  assert.deepEqual(envRes.value.hostConflict, {
    thirdPartyTunDetected: true,
    thirdPartyTunInterfaces: ['Meta'],
    fakeIpDetected: true,
    systemProxyDetected: true,
    systemProxyEndpoint: '127.0.0.1:7897',
    suspectedClash: true,
    physicalInterfaceDetected: true,
  });

  const denied = await invoke(h.event(), { operation: 'proxy.mode.set', mode: 'strong_tun' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'IPC_MESSAGE_INVALID');

  tunActive = false;
  const ownRes = await invoke(h.event(), { operation: 'proxy.mode.set', mode: 'own_network' });
  assert.equal(ownRes.ok, true);
  assert.equal(ownRes.value.mode, 'own_network');
});

test('desktop-ipc validates accounts.exportJson 3 modes, blocks unconfirmed sensitive exports, and emits sanitized audit only', async () => {
  const h = harness();
  const exportCalls = [];
  const auditEvents = [];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    onAudit: (ev, details) => auditEvents.push({ ev, details }),
    accounts: {
      exportJson: async args => {
        exportCalls.push(args);
        if (args.mode === 'cockpit') {
          return {
            count: 1,
            skippedCount: 2,
            mode: 'cockpit',
            jsonText: JSON.stringify([{ email: 'secret-user@example.com', refresh_token: '1//0SECRET-NEVER-IN-AUDIT' }]),
          };
        }
        return {
          count: 2,
          skippedCount: 0,
          mode: args.mode,
          jsonText: JSON.stringify({
            kind: args.mode === 'credentials' ? 'dingtu-accounts-credentials' : 'dingtu-accounts-sanitized',
            accounts: [{ email: 'secret-user@example.com', refresh_token: '1//0SECRET-NEVER-IN-AUDIT' }],
          }),
        };
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // 1. Default sanitized export succeeds without confirmSensitiveExport and emits no sensitive audit event
  const sanRes = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity' });
  assert.equal(sanRes.ok, true);
  assert.equal(sanRes.value.mode, 'sanitized');
  assert.deepEqual(exportCalls[0], { appId: 'antigravity', accountIds: null, mode: 'sanitized', confirmSensitiveExport: false });
  assert.equal(auditEvents.length, 0);

  // 2. Unconfirmed credentials / cockpit modes or unknown mode are rejected with IPC_MESSAGE_INVALID
  const unconfirmedCreds = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', mode: 'credentials' });
  assert.equal(unconfirmedCreds.ok, false);
  assert.equal(unconfirmedCreds.error.code, 'IPC_MESSAGE_INVALID');

  const unconfirmedCockpit = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', mode: 'cockpit', confirmSensitiveExport: false });
  assert.equal(unconfirmedCockpit.ok, false);
  assert.equal(unconfirmedCockpit.error.code, 'IPC_MESSAGE_INVALID');

  const badMode = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', mode: 'raw-dump', confirmSensitiveExport: true });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.error.code, 'IPC_MESSAGE_INVALID');

  // 3. Confirmed credentials and cockpit exports succeed and emit strictly sanitized audit records
  const credsRes = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', mode: 'credentials', confirmSensitiveExport: true });
  assert.equal(credsRes.ok, true);
  assert.equal(credsRes.value.mode, 'credentials');

  const cockpitRes = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', accountIds: ['main'], mode: 'cockpit', confirmSensitiveExport: true });
  assert.equal(cockpitRes.ok, true);
  assert.equal(cockpitRes.value.mode, 'cockpit');
  assert.equal(cockpitRes.value.skippedCount, 2);

  assert.deepEqual(auditEvents, [
    { ev: 'account_credentials_exported', details: { appId: 'antigravity', mode: 'credentials', count: 2, skippedCount: 0 } },
    { ev: 'account_credentials_exported', details: { appId: 'antigravity', mode: 'cockpit', count: 1, skippedCount: 2 } },
  ]);
  assert.doesNotMatch(JSON.stringify(auditEvents), /secret-user|SECRET-NEVER-IN-AUDIT|main/);

  // 4. Batch IDs limit is raised cleanly to 256 while rejecting 257
  const ids256 = Array.from({ length: 256 }, (_, i) => `ag_${i}`);
  const ok256 = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', accountIds: ids256 });
  assert.equal(ok256.ok, true);
  const bad257 = await invoke(h.event(), { operation: 'accounts.exportJson', appId: 'antigravity', accountIds: [...ids256, 'ag_256'] });
  assert.equal(bad257.ok, false);
  assert.equal(bad257.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc validates antigravityComposerCapsule toggle and coordinates agent.start/stop/closeApp with composerCapsule', async () => {
  const h = harness();
  const capsuleCalls = [];
  const startCalls = [];
  let settingsState = { autoRefreshMinutes: 5, customDataDirs: {}, webContainerEngine: 'electron', antigravityComposerCapsule: false };

  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    accounts: {
      settingsGet: async () => ({ ...settingsState }),
      settingsUpdate: async patch => {
        if (typeof patch.antigravityComposerCapsule === 'boolean') {
          settingsState.antigravityComposerCapsule = patch.antigravityComposerCapsule;
        }
        return { ...settingsState };
      },
    },
    agents: {
      list: async () => [{ id: 'ag-main', appId: 'antigravity', status: 'stopped' }],
      start: async (id, opts) => {
        startCalls.push({ id, opts });
        return { id, appId: 'antigravity', status: 'starting', pid: 4321, activation: 'restart-required' };
      },
      stop: async id => ({ id, appId: 'antigravity', status: 'stopping' }),
    },
    composerCapsule: {
      prepareLaunch: async ({ appId, instanceId }) => {
        capsuleCalls.push(['prepare', appId, instanceId, settingsState.antigravityComposerCapsule]);
        return settingsState.antigravityComposerCapsule
          ? { enabled: true, port: 43123, extraArgs: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=43123'] }
          : { enabled: false, port: null, extraArgs: [] };
      },
      attach: info => { capsuleCalls.push(['attach', info.appId, info.instanceId, info.port]); },
      detach: async (id, opts) => { capsuleCalls.push(['detach', id, Boolean(opts?.disposeRemote)]); },
      setEnabled: async val => { capsuleCalls.push(['setEnabled', val]); },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // Reject non-boolean capsule toggle
  const badToggle = await invoke(h.event(), { operation: 'accounts.settingsUpdate', antigravityComposerCapsule: 'yes' });
  assert.equal(badToggle.ok, false);
  assert.equal(badToggle.error.code, 'IPC_MESSAGE_INVALID');

  // When disabled -> agent.start receives no extraArgs and no attach
  await invoke(h.event(), { operation: 'agent.start', instanceId: 'ag-main' });
  assert.deepEqual(startCalls.at(-1), { id: 'ag-main', opts: undefined });

  // Enable -> notifies composerCapsule.setEnabled(true), agent.start receives loopback flags + attach
  const enabledRes = await invoke(h.event(), { operation: 'accounts.settingsUpdate', antigravityComposerCapsule: true });
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.value.antigravityComposerCapsule, true);

  await invoke(h.event(), { operation: 'agent.start', instanceId: 'ag-main' });
  assert.deepEqual(startCalls.at(-1), {
    id: 'ag-main',
    opts: { extraArgs: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=43123'] },
  });
  await invoke(h.event(), { operation: 'agent.stop', instanceId: 'ag-main' });
  assert.ok(capsuleCalls.some(c => c[0] === 'attach' && c[3] === 43123));
  assert.ok(capsuleCalls.some(c => c[0] === 'detach' && c[1] === 'ag-main' && c[2] === true));
  assert.ok(capsuleCalls.some(c => c[0] === 'setEnabled' && c[1] === true));
});

test('desktop-ipc wires agent path management, session-deduped agent_not_installed telemetry, floatingCard ops, and accounts recycle bin', async () => {
  const h = harness();
  const telemetryEvents = [];
  const pathStoreState = { scannedAt: '2026-12-01T00:00:00.000Z', entries: {} };
  let cardState = { open: false, compact: false };
  let cardPushCount = 0;
  let capsulePushApps = [];
  let recycleItems = [
    { deletedId: 'del_0123456789abcdef', deletedAt: '2026-12-01T00:00:00.000Z', appId: 'antigravity', originalId: 'ag-old', label: 'old@dingtu.test' },
  ];
  let settingsState = { autoRefreshMinutes: 5, activeAppId: null, customDataDirs: {}, webContainerEngine: 'electron', antigravityComposerCapsule: false, codexComposerCapsule: false, floatingQuotaCard: false };
  const quotaRefreshCalls = [];
  let pickReturn = 'C:\\Custom\\Antigravity\\Antigravity.exe';

  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    telemetry: {
      recordEvent: ev => telemetryEvents.push(ev),
    },
    launchPaths: {
      list: () => ({ ...pathStoreState, entries: { ...pathStoreState.entries } }),
      setManual: (appId, filePath) => {
        pathStoreState.entries[appId] = { path: filePath, source: 'manual', updatedAt: '2026-12-01T00:01:00.000Z' };
        return pathStoreState.entries[appId];
      },
      clear: appId => {
        delete pathStoreState.entries[appId];
      },
    },
    pickExecutable: async () => pickReturn,
    agents: {
      inspect: async appId => {
        const manual = pathStoreState.entries[appId];
        if (manual?.path) {
          return {
            appId,
            status: 'installed',
            path: manual.path,
            command: manual.path,
            source: 'manual',
            activation: 'restart-required',
          };
        }
        return {
          appId,
          status: 'not-installed',
          activation: 'restart-required',
          command: appId,
        };
      },
    },
    floatingCard: {
      status: () => ({ ...cardState }),
      toggle: async visible => {
        cardState.open = typeof visible === 'boolean' ? visible : !cardState.open;
        return { ...cardState };
      },
      pushUpdate: () => { cardPushCount += 1; },
    },
    composerCapsule: {
      pushQuotaSnapshot: async appId => { capsulePushApps.push(appId); return 1; },
    },
    accounts: {
      settingsGet: async () => ({ ...settingsState }),
      settingsUpdate: async patch => {
        if (typeof patch.floatingQuotaCard === 'boolean') settingsState.floatingQuotaCard = patch.floatingQuotaCard;
        if (patch.activeAppId !== undefined) settingsState.activeAppId = patch.activeAppId;
        return { ...settingsState };
      },
      getAutoRefreshTarget: () => ({ appId: 'antigravity', accountId: 'ag-1' }),
      refreshQuota: async args => { quotaRefreshCalls.push(args); return { refreshedCount: 1 }; },
      recycleList: async () => ({ total: recycleItems.length, items: recycleItems }),
      recycleRestore: async ({ deletedId }) => {
        const idx = recycleItems.findIndex(x => x.deletedId === deletedId);
        const restored = recycleItems.splice(idx, 1)[0];
        return { restored: true, appId: restored.appId, account: { id: restored.originalId, appId: restored.appId } };
      },
      recyclePurge: async ({ deletedId, all }) => {
        const before = recycleItems.length;
        if (all) recycleItems = [];
        else recycleItems = recycleItems.filter(x => x.deletedId !== deletedId);
        return { purgedCount: before - recycleItems.length, total: recycleItems.length, items: recycleItems };
      },
    },
  });
  const invoke = h.handlers.get(DESKTOP_CHANNEL);

  // 1. agent.inspect not-installed emits agent_not_installed telemetry ONCE per appId per session with zero local paths
  const miss1 = await invoke(h.event(), { operation: 'agent.inspect', appId: 'claude-code' });
  const miss2 = await invoke(h.event(), { operation: 'agent.inspect', appId: 'claude-code' });
  assert.equal(miss1.ok, true);
  assert.equal(miss1.value.status, 'not-installed');
  assert.equal(miss2.ok, true);
  const notInstalledEvents = telemetryEvents.filter(e => e.action === 'agent_not_installed' && e.appId === 'claude-code');
  assert.equal(notInstalledEvents.length, 1);
  assert.equal(notInstalledEvents[0].errorCode, 'APP_NOT_INSTALLED');
  assert.doesNotMatch(JSON.stringify(notInstalledEvents), /C:\\|Users|Program Files|AppData/i);

  // 2. agent.pathPick (cancelled & selected), pathSet, pathsList, pathClear
  pickReturn = null;
  const pickCancel = await invoke(h.event(), { operation: 'agent.pathPick', appId: 'antigravity' });
  assert.equal(pickCancel.ok, true);
  assert.equal(pickCancel.value.cancelled, true);

  pickReturn = 'C:\\Custom\\Antigravity\\Antigravity.exe';
  const pickOk = await invoke(h.event(), { operation: 'agent.pathPick', appId: 'antigravity' });
  assert.equal(pickOk.ok, true);
  assert.equal(pickOk.value.cancelled, false);
  assert.equal(pickOk.value.entry.source, 'manual');
  assert.equal(pickOk.value.inspection.source, 'manual');

  const pathSetRes = await invoke(h.event(), { operation: 'agent.pathSet', appId: 'codex-cli', filePath: 'D:\\Tools\\codex.exe' });
  assert.equal(pathSetRes.ok, true);
  assert.equal(pathSetRes.value.entry.path, 'D:\\Tools\\codex.exe');

  const pathsListRes = await invoke(h.event(), { operation: 'agent.pathsList' });
  assert.equal(pathsListRes.ok, true);
  assert.equal(pathsListRes.value.entries['codex-cli'].path, 'D:\\Tools\\codex.exe');

  const pathClearRes = await invoke(h.event(), { operation: 'agent.pathClear', appId: 'codex-cli' });
  assert.equal(pathClearRes.ok, true);
  assert.equal(pathClearRes.value.cleared, true);
  assert.equal(pathClearRes.value.inspection.status, 'not-installed');

  // 3. floatingCard.* (status, toggle persists settingsUpdate, refresh updates card + codex capsule, focusMain focuses window)
  assert.deepEqual((await invoke(h.event(), { operation: 'floatingCard.status' })).value, { open: false, compact: false });
  const toggleOn = await invoke(h.event(), { operation: 'floatingCard.toggle', visible: true });
  assert.equal(toggleOn.ok, true);
  assert.equal(toggleOn.value.open, true);
  assert.equal(settingsState.floatingQuotaCard, true);

  const cardRefresh = await invoke(h.event(), { operation: 'floatingCard.refresh' });
  assert.equal(cardRefresh.ok, true);
  assert.deepEqual(quotaRefreshCalls, [{ appId: 'antigravity', accountId: 'ag-1' }]);
  assert.ok(cardPushCount >= 1);
  assert.ok(capsulePushApps.includes('codex-desktop'));

  const setActiveApp = await invoke(h.event(), { operation: 'accounts.settingsUpdate', activeAppId: 'codex' });
  assert.equal(setActiveApp.ok, true);
  assert.equal(setActiveApp.value.activeAppId, 'codex');
  const clearActiveApp = await invoke(h.event(), { operation: 'accounts.settingsUpdate', activeAppId: null });
  assert.equal(clearActiveApp.ok, true);
  assert.equal(clearActiveApp.value.activeAppId, null);

  const focusRes = await invoke(h.event(), { operation: 'floatingCard.focusMain' });
  assert.deepEqual(focusRes, { ok: true, value: { focused: true } });

  // 4. accounts.recycleList, recycleRestore, recyclePurge
  const recList = await invoke(h.event(), { operation: 'accounts.recycleList', appId: 'antigravity' });
  assert.equal(recList.ok, true);
  assert.equal(recList.value.items.length, 1);

  const pushBeforeRestore = cardPushCount;
  const recRestore = await invoke(h.event(), { operation: 'accounts.recycleRestore', deletedId: 'del_0123456789abcdef' });
  assert.equal(recRestore.ok, true);
  assert.equal(recRestore.value.restored, true);
  assert.ok(cardPushCount > pushBeforeRestore);

  recycleItems.push({ deletedId: 'del_fedcba9876543210', deletedAt: '2026-12-01T00:00:00.000Z', appId: 'codex', originalId: 'cx-old', label: 'cx@dingtu.test' });
  const recPurge = await invoke(h.event(), { operation: 'accounts.recyclePurge', deletedId: 'del_fedcba9876543210' });
  assert.equal(recPurge.ok, true);
  assert.equal(recPurge.value.purgedCount, 1);
  assert.equal(recPurge.value.total, 0);
});

test('v1.56 §45.4 desktop IPC handles accounts.setExitBinding, accounts.exitPoolStatus, strictExitDensityCap, and sanitized multi-exit error codes', async () => {
  const h = harness();
  const allocUuid = '11111111-1111-4111-8111-111111111111';
  const standbyUuid = '33333333-3333-4333-8333-333333333333';
  const setBindingCalls = [];
  const settingsCalls = [];
  let failMode = null;

  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    accounts: {
      setExitBinding: args => {
        setBindingCalls.push(args);
        if (failMode === 'cap') {
          const err = new Error('dense secret detail');
          err.code = 'EXIT_DENSITY_CAP_REACHED';
          throw err;
        }
        if (failMode === 'unavailable') {
          const err = new Error('unhealthy primary');
          err.code = 'PRIMARY_EXIT_UNAVAILABLE';
          throw err;
        }
        if (args.allocationId === standbyUuid) {
          const err = new Error('standby blocked');
          err.code = 'EXIT_BINDING_INVALID';
          throw err;
        }
        return { account: { id: args.accountId, boundAllocationId: args.allocationId }, poolStatus: { mode: 'multi_exit' } };
      },
      getExitPoolStatus: () => ({
        mode: 'multi_exit',
        standbyActive: false,
        strictExitDensityCap: true,
        densityThreshold: 3,
        exits: [{ allocationId: allocUuid, role: 'primary', countryCode: 'US' }],
      }),
      settingsUpdate: args => {
        settingsCalls.push(args);
        return { strictExitDensityCap: args.strictExitDensityCap === true };
      },
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const okBind = await invoke(h.event(), {
    operation: 'accounts.setExitBinding',
    appId: 'antigravity',
    accountId: 'main',
    allocationId: allocUuid,
  });
  assert.equal(okBind.ok, true);
  assert.equal(setBindingCalls[0].allocationId, allocUuid);

  const okPool = await invoke(h.event(), { operation: 'accounts.exitPoolStatus' });
  assert.equal(okPool.ok, true);
  assert.equal(okPool.value.mode, 'multi_exit');

  const okSettings = await invoke(h.event(), { operation: 'accounts.settingsUpdate', strictExitDensityCap: true });
  assert.equal(okSettings.ok, true);
  assert.equal(okSettings.value.strictExitDensityCap, true);

  // Reject invalid allocationId format in request validation
  const badFormat = await invoke(h.event(), {
    operation: 'accounts.setExitBinding',
    appId: 'antigravity',
    accountId: 'main',
    allocationId: 'not-a-uuid',
  });
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.error.code, 'IPC_MESSAGE_INVALID');

  // Expose classified error codes safely without leaking raw error strings
  failMode = 'cap';
  const capRes = await invoke(h.event(), {
    operation: 'accounts.setExitBinding',
    appId: 'antigravity',
    accountId: 'main',
    allocationId: allocUuid,
  });
  assert.equal(capRes.ok, false);
  assert.equal(capRes.error.code, 'EXIT_DENSITY_CAP_REACHED');
  assert.doesNotMatch(capRes.error.message, /dense secret detail/);

  failMode = 'unavailable';
  const unavailRes = await invoke(h.event(), {
    operation: 'accounts.setExitBinding',
    appId: 'antigravity',
    accountId: 'main',
    allocationId: allocUuid,
  });
  assert.equal(unavailRes.ok, false);
  assert.equal(unavailRes.error.code, 'PRIMARY_EXIT_UNAVAILABLE');
});

test('v1.57 P0-3 desktop IPC accepts optional accountId on agent.start and rejects invalid accountId', async () => {
  const h = harness();
  const startCalls = [];
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    agents: {
      list: () => [{ id: 'codex-cli-main', appId: 'codex-cli', status: 'stopped', activation: 'immediate', pid: null, error: null }],
      start: (instanceId, opts) => {
        startCalls.push({ instanceId, opts });
        return { id: instanceId, appId: 'codex-cli', status: 'running', activation: 'immediate', pid: 123, error: null };
      },
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const okWithAccount = await invoke(h.event(), {
    operation: 'agent.start',
    instanceId: 'codex-cli-main',
    accountId: 'work-acct',
  });
  assert.equal(okWithAccount.ok, true);
  assert.deepEqual(startCalls[0], { instanceId: 'codex-cli-main', opts: { accountId: 'work-acct' } });

  const okWithoutAccount = await invoke(h.event(), {
    operation: 'agent.start',
    instanceId: 'codex-cli-main',
  });
  assert.equal(okWithoutAccount.ok, true);
  assert.deepEqual(startCalls[1], { instanceId: 'codex-cli-main', opts: undefined });

  const badAccount = await invoke(h.event(), {
    operation: 'agent.start',
    instanceId: 'codex-cli-main',
    accountId: 'INVALID ACCOUNT!',
  });
  assert.equal(badAccount.ok, false);
  assert.equal(badAccount.error.code, 'IPC_MESSAGE_INVALID');
});

test('desktop-ipc waits for starting local proxy before accounts.openVerification', async () => {
  const h = harness();
  let statusReads = 0;
  let verifyProxyState = null;
  const proxy = {
    status: () => {
      statusReads += 1;
      return statusReads <= 2 ? { state: 'starting', port: 17899 } : { state: 'running', port: 17899 };
    },
  };
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    environment: { getMode: () => 'safe_tunnel', getExitGeo: () => ({ countryCode: 'US', regionLabel: 'Los Angeles' }) },
    proxy,
    proxyStartingWaitMs: 500,
    accounts: {
      openVerification: async () => {
        verifyProxyState = proxy.status().state;
        return { opened: true, url: 'https://accounts.google.com/verify' };
      },
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const vRes = await invoke(h.event(), { operation: 'accounts.openVerification', appId: 'antigravity', accountId: 'main' });
  assert.equal(vRes.ok, true);
  assert.equal(verifyProxyState, 'running');
});

test('desktop-ipc exposes all SAFE_ENV_* error codes with specific Chinese messages instead of DESKTOP_OPERATION_FAILED', async () => {
  const safeCodes = [
    'SAFE_ENV_GEO_INVALID',
    'SAFE_ENV_LOCALE_INVALID',
    'SAFE_ENV_TIMEZONE_INVALID',
    'SAFE_ENV_PROFILE_DIR_INVALID',
    'SAFE_ENV_SCOPE_INVALID',
    'SAFE_ENV_INSTANCE_INVALID',
    'SAFE_ENV_MODE_INVALID',
    'SAFE_ENV_RELAY_INVALID',
  ];
  for (const code of safeCodes) {
    const h = harness();
    registerDesktopIpc({
      ...h,
      portalUrl: 'https://noyapi.cn/assistant/',
      agents: {
        start: () => {
          throw Object.assign(new Error('raw validation fail'), { code });
        },
      },
    });
    const res = await h.handlers.get(DESKTOP_CHANNEL)(h.event(), { operation: 'agent.start', instanceId: 'codex-cli-main' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, code);
    assert.notEqual(res.error.message, '桌面操作未完成。');
    assert.ok(res.error.message.length > 4);
  }
});

test('v1.60 §48 desktop-ipc forwards browser.open accountSlot, awaits flushPendingPurges on account deletes, and triggers onSyncUnhealthyPool on unhealthy status reads', async () => {
  const h = harness();
  const openCalls = [];
  const syncCalls = [];
  let purgeFlushed = false;
  registerDesktopIpc({
    ...h,
    portalUrl: 'https://noyapi.cn/assistant/',
    onSyncUnhealthyPool: reason => syncCalls.push(reason),
    browser: {
      open: async args => {
        openCalls.push(args);
        return { appId: args.appId, instanceId: args.instanceId, engine: 'electron', status: 'opened' };
      },
    },
    accounts: {
      remove: () => ({ removed: true }),
      batchRemove: () => ({ removedCount: 1 }),
      recyclePurge: () => ({ purgedCount: 1 }),
      flushPendingPurges: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        purgeFlushed = true;
      },
      getExitPoolStatus: () => ({
        mode: 'multi_exit',
        standbyActive: false,
        strictExitDensityCap: false,
        densityThreshold: 3,
        exits: [{ allocationId: '11111111-1111-4111-8111-111111111111', health: 'unhealthy', failoverActive: false }],
      }),
      refreshQuota: async () => ({ accounts: [], activeByApp: {}, groups: [] }),
    },
  });

  const invoke = h.handlers.get(DESKTOP_CHANNEL);
  const openRes = await invoke(h.event(), { operation: 'browser.open', appId: 'claude', instanceId: 'claude-2', accountSlot: 'claude-3', appShell: true });
  assert.equal(openRes.ok, true);
  assert.equal(openCalls[0].accountSlot, 'claude-3');

  const rmRes = await invoke(h.event(), { operation: 'accounts.remove', appId: 'claude', accountId: 'main' });
  assert.equal(rmRes.ok, true);
  assert.equal(purgeFlushed, true, 'remove must await flushPendingPurges before resolving IPC');

  await invoke(h.event(), { operation: 'accounts.exitPoolStatus' });
  await invoke(h.event(), { operation: 'accounts.refreshQuota', appId: 'claude' });
  assert.deepEqual(syncCalls, ['manual_sync_unhealthy', 'manual_sync_unhealthy']);
});
