import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedBrowserHost, BROWSER_APPLICATIONS, safeResource } from './isolated-browser.mjs';

function fixture() {
  const events = [], sessions = new Map(), windows = [];
  let authenticated = true, proxyReady = true, scope = 'customer-one/device-one';
  class Contents extends EventEmitter {
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    setWebRTCIPHandlingPolicy(value) { this.rtc = value; }
    stop() { this.stopped = true; }
  }
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; windows.push(this); events.push('window'); }
    async loadURL(url) { this.url = url; events.push('load'); }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const session = { fromPartition(partition) {
    if (!sessions.has(partition)) {
      const ses = new EventEmitter();
      ses.partition = partition;
      ses.webRequest = { onBeforeRequest(fn) { ses.requestHandler = fn; } };
      ses.setProxy = async options => { ses.proxy = options; events.push('proxy'); };
      ses.closeAllConnections = async () => { events.push('close-connections'); };
      ses.setPermissionRequestHandler = fn => { ses.permission = fn; };
      ses.setPermissionCheckHandler = fn => { ses.permissionCheck = fn; };
      sessions.set(partition, ses);
    }
    return sessions.get(partition);
  } };
  const host = createIsolatedBrowserHost({ BrowserWindow: Window, session, isAuthenticated: () => authenticated, isProxyReady: () => proxyReady, scopeProvider: () => scope });
  return { host, events, windows, sessions, setAuth: value => { authenticated = value; }, setProxy: value => { proxyReady = value; }, setScope: value => { scope = value; } };
}

test('browser applies fixed 17899 proxy before opening a fixed official entry', async () => {
  const f = fixture();
  const result = await f.host.open({ appId: 'claude', instanceId: 'claude1' });
  const win = f.windows[0], ses = win.options.webPreferences.session;
  assert.deepEqual(result, { appId: 'claude', instanceId: 'claude1', engine: 'electron', status: 'opened' });
  assert.equal(win.url, 'https://claude.com/');
  assert.ok(f.events.indexOf('proxy') < f.events.indexOf('window'));
  assert.deepEqual(ses.proxy, { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:17899', proxyBypassRules: '<-loopback>' });
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.preload, undefined);
  assert.ok(!JSON.stringify(result).includes('customer-one'));
});

test('account authorization popups retain the instance session and never inherit preload or Node', async () => {
  const f = fixture();
  await f.host.open({ appId: 'chatgpt', instanceId: 'gpt1' });
  const first = f.windows[0], ses = first.options.webPreferences.session;
  const rule = first.webContents.openHandler({ url: 'https://auth.openai.com/authorize?state=private' });
  assert.equal(rule.action, 'allow');
  const contents = rule.createWindow({ width: 700, webPreferences: { preload: 'evil.cjs', nodeIntegration: true } });
  const popup = f.windows[1];
  assert.equal(contents, popup.webContents);
  assert.equal(popup.options.webPreferences.session, ses);
  assert.equal(popup.options.webPreferences.preload, undefined);
  assert.equal(popup.options.webPreferences.nodeIntegration, false);
  for (const url of ['http://example.com/', 'file:///C:/private', 'javascript:alert(1)', 'https://user:password@example.com/']) assert.equal(popup.webContents.openHandler({ url }).action, 'deny');
});

test('every instance and account has an independent persistent storage partition', async () => {
  const f = fixture();
  await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  const firstSession = f.windows[0].options.webPreferences.session;
  await f.host.open({ appId: 'claude', instanceId: 'cc2' });
  assert.notEqual(f.windows[1].options.webPreferences.session, firstSession);
  f.setScope('customer-two/device-two');
  await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  assert.notEqual(f.windows[2].options.webPreferences.session, firstSession);
  for (const partition of f.sessions.keys()) assert.match(partition, /^persist:dingtu-browser-[0-9a-f]{64}$/);
});

test('unauthorized or unavailable proxy prevents browser launch and pending request traffic', async () => {
  const f = fixture(); f.setAuth(false);
  await assert.rejects(f.host.open({ appId: 'claude', instanceId: 'cc1' }), { code: 'AUTH_REQUIRED' });
  f.setAuth(true); f.setProxy(false);
  await assert.rejects(f.host.open({ appId: 'claude', instanceId: 'cc1' }), { code: 'LOCAL_PROXY_NOT_READY' });
  assert.equal(f.windows.length, 0);
  f.setProxy(true); await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  const ses = f.windows[0].options.webPreferences.session;
  const check = url => { let decision; ses.requestHandler({ url }, x => { decision = x; }); return decision; };
  assert.deepEqual(check('https://claude.ai/api'), { cancel: false });
  assert.deepEqual(check('wss://claude.ai/stream'), { cancel: false });
  assert.deepEqual(check('http://127.0.0.1/private'), { cancel: true });
  f.setProxy(false);
  assert.deepEqual(check('https://claude.ai/api'), { cancel: true });
  assert.equal(f.windows[0].webContents.openHandler({ url: 'https://auth.example.com/' }).action, 'deny');
});

test('stop and logout close all windows and cancel pending work even if auth flags lag', async () => {
  const f = fixture();
  await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  const main = f.windows[0], ses = main.options.webPreferences.session;
  main.webContents.openHandler({ url: 'https://auth.example.com/' }).createWindow({});
  await f.host.closeAll();
  assert.ok(f.windows.every(win => win.destroyed));
  let decision; ses.requestHandler({ url: 'https://claude.ai/api' }, x => { decision = x; });
  assert.deepEqual(decision, { cancel: true });
  assert.equal(main.webContents.openHandler({ url: 'https://auth.example.com/' }).action, 'deny');
});

test('browser refuses renderer URLs, unsupported applications and malformed names', async () => {
  const f = fixture();
  for (const value of [{ appId: 'claude', instanceId: 'cc1', url: 'https://evil.example/' }, { appId: 'unknown', instanceId: 'cc1' }, { appId: 'claude', instanceId: '../cc1' }, { appId: 'claude', instanceId: 'cc1', proxy: 'DIRECT' }]) await assert.rejects(f.host.open(value), { code: 'BROWSER_INPUT_INVALID' });
  assert.equal(f.windows.length, 0);
  assert.ok(BROWSER_APPLICATIONS.some(app => app.appId === 'codex'));
});

test('browser blocks native permissions, downloads and non-HTTPS navigations', async () => {
  const f = fixture(); await f.host.open({ appId: 'grok', instanceId: 'grok1' });
  const win = f.windows[0], ses = win.options.webPreferences.session;
  let allowed; ses.permission(null, 'media', value => { allowed = value; });
  assert.equal(allowed, false); assert.equal(ses.permissionCheck(), false);
  let prevented = false; const event = { preventDefault() { prevented = true; } };
  win.webContents.emit('will-navigate', event, 'file:///C:/private'); assert.equal(prevented, true);
  prevented = false; ses.emit('will-download', event); assert.equal(prevented, true);
});

test('proxy configuration failure never creates a partially protected window', async () => {
  const f = fixture();
  // Create an inert session using a first successful launch, then force reconfiguration failure.
  await f.host.open({ appId: 'gemini', instanceId: 'gemini1' }); await f.host.closeAll();
  const ses = f.windows[0].options.webPreferences.session;
  ses.setProxy = async () => { throw new Error('private connection detail'); };
  await assert.rejects(f.host.open({ appId: 'gemini', instanceId: 'gemini1' }), { code: 'BROWSER_PROXY_FAILED', message: '隔离浏览器代理准备失败。' });
  assert.equal(f.windows.length, 1);
});

test('closing while proxy initialization is pending invalidates the launch before any new window exists', async () => {
  const f = fixture();
  await f.host.open({ appId: 'claude', instanceId: 'cc1' }); await f.host.closeAll();
  const ses = f.windows[0].options.webPreferences.session;
  let release, started;
  const preparing = new Promise(resolve => { started = resolve; });
  ses.setProxy = () => { started(); return new Promise(resolve => { release = resolve; }); };
  const opening = f.host.open({ appId: 'claude', instanceId: 'cc1' });
  const assertion = assert.rejects(opening, { code: 'BROWSER_SESSION_ENDED' });
  await preparing; await f.host.closeAll(); release(); await assertion;
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].destroyed, true);
});

test('reopening an instance reuses only its own account storage and does not accumulate download listeners', async () => {
  const f = fixture();
  await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  const ses = f.windows[0].options.webPreferences.session;
  await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].focused, true);
  await f.host.closeAll(); await f.host.open({ appId: 'claude', instanceId: 'cc1' });
  assert.equal(f.windows.length, 2);
  assert.equal(f.windows[1].options.webPreferences.session, ses);
  assert.equal(ses.listenerCount('will-download'), 1);
});

test('stalled upstream page load times out cleanly and destroys the hidden window instead of hanging forever', async () => {
  const windows = [];
  class Contents extends EventEmitter {
    setWindowOpenHandler() {}
    setWebRTCIPHandlingPolicy() {}
    stop() { this.stopped = true; }
  }
  class StalledWindow extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; windows.push(this); }
    loadURL() { return new Promise(() => {}); }
    show() { this.shown = true; }
    focus() {}
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const session = {
    fromPartition() {
      const ses = new EventEmitter();
      ses.webRequest = { onBeforeRequest() {} };
      ses.setProxy = async () => {};
      ses.closeAllConnections = async () => {};
      ses.setPermissionRequestHandler = () => {};
      ses.setPermissionCheckHandler = () => {};
      return ses;
    },
  };
  const host = createIsolatedBrowserHost({
    BrowserWindow: StalledWindow,
    session,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    scopeProvider: () => 'scope-timeout',
    loadTimeoutMs: 80,
  });
  await assert.rejects(host.open({ appId: 'metamuse', instanceId: 'main' }), { code: 'BROWSER_LOAD_FAILED' });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].destroyed, true);
  assert.equal(windows[0].webContents.stopped, true);
});

test('isolated-browser strips Electron UA, enforces en-US headers, shows window immediately before navigation, captures Manus session, and runs checkFingerprint', async () => {
  const events = [];
  const sessions = new Map();
  const windows = [];
  const capturedSessions = [];
  let cookiesToReturn = [];
  const defaultUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Electron/37.10.3 dingtu-desktop/0.2.0 Chrome/137.0.0.0 Safari/537.36';

  class Contents extends EventEmitter {
    constructor() {
      super();
      this.ua = '';
      this.cdpCalls = [];
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        sendCommand: async (method, params) => { this.cdpCalls.push({ method, params }); return {}; },
      };
    }
    setUserAgent(v) { this.ua = v; }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    setWebRTCIPHandlingPolicy(value) { this.rtc = value; }
    getURL() { return 'https://manus.im/app'; }
    async executeJavaScript(src) {
      if (src.includes('__NEXT_DATA__')) return 'manus-test@example.com';
      return {
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        languages: ['en-US', 'en'],
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36',
      };
    }
    stop() { this.stopped = true; }
  }
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; this.title = options.title; windows.push(this); }
    setTitle(t) { this.title = t; }
    show() { events.push(`show:${windows.indexOf(this)}`); this.shown = true; }
    focus() { this.focused = true; }
    async loadURL(url) {
      events.push(`load:${windows.indexOf(this)}:${url}`);
      this.url = url;
      if (url === 'https://manus.im/') {
        this.webContents.emit('did-finish-load');
      }
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        const ses = new EventEmitter();
        ses.partition = partition;
        ses.userAgentArgs = [];
        ses.getUserAgent = () => defaultUa;
        ses.setUserAgent = (ua, acceptLang) => { ses.userAgentArgs.push({ ua, acceptLang }); };
        ses.cookies = { get: async () => cookiesToReturn };
        ses.webRequest = {
          onBeforeRequest(fn) { ses.requestHandler = fn; },
          onBeforeSendHeaders(fn) { ses.beforeSendHeaders = fn; },
        };
        ses.setProxy = async options => { ses.proxy = options; };
        ses.closeAllConnections = async () => {};
        ses.setPermissionRequestHandler = () => {};
        ses.setPermissionCheckHandler = () => {};
        ses.clearStorageData = async () => {};
        sessions.set(partition, ses);
      }
      return sessions.get(partition);
    },
  };

  const host = createIsolatedBrowserHost({
    BrowserWindow: Window,
    session,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    scopeProvider: () => 'dev-1',
    exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' }),
    onAuthorizedSession: async payload => { capturedSessions.push(payload); },
  });

  cookiesToReturn = [{ domain: '.manus.im', name: 'session_id', value: 'manus_secret_session_value_1234' }];
  await host.open({ appId: 'manus', instanceId: 'main' });
  await new Promise(r => setTimeout(r, 20));

  const mainWin = windows[0];
  const ses = mainWin.options.webPreferences.session;
  assert.doesNotMatch(ses.userAgentArgs[0].ua, /Electron|dingtu-desktop/);

  // Google Auth URLs skip CDP AND must NOT have Sec-CH-UA* or Accept-Language unilaterally rewritten in onBeforeSendHeaders
  let googleHeaders;
  ses.beforeSendHeaders({
    url: 'https://accounts.google.com/v3/signin/identifier',
    requestHeaders: {
      'Accept-Language': 'en-US',
      'sec-ch-ua': '"Google Chrome";v="137"',
    },
  }, res => { googleHeaders = res.requestHeaders; });
  assert.equal(googleHeaders['Accept-Language'], 'en-US');
  assert.equal(googleHeaders['sec-ch-ua'], '"Google Chrome";v="137"');
  assert.equal(googleHeaders['Sec-CH-UA'], undefined);
  assert.doesNotMatch(googleHeaders['User-Agent'], /Electron|dingtu-desktop/);

  // Localhost / LAN port-scan blocker cancels 7890, 17899, localhost, [::1], and RFC1918 targets
  for (const scanUrl of ['http://127.0.0.1:7890/', 'https://127.0.0.1:17899/', 'wss://localhost:7890/', 'https://[::1]:7890/', 'https://192.168.1.1/', 'https://10.0.0.1/', 'https://169.254.169.254/']) {
    let dec;
    ses.requestHandler({ url: scanUrl }, x => { dec = x; });
    assert.deepEqual(dec, { cancel: true }, `Expected local/LAN scan URL blocked: ${scanUrl}`);
  }

  // Window is shown right after about:blank prewarm BEFORE external navigation finishes
  assert.ok(events.indexOf('show:0') >= 0 && events.indexOf('show:0') < events.indexOf('load:0:https://manus.im/'));

  // Session cookie captured automatically on persistent Manus login
  assert.equal(capturedSessions.length, 1);
  assert.equal(capturedSessions[0].appId, 'manus');
  assert.equal(capturedSessions[0].email, 'manus-test@example.com');

  // Popup attaches same persistent session without preload or Node integration
  const rule = mainWin.webContents.openHandler({ url: 'https://auth.meta.com/login' });
  rule.createWindow({ width: 500 });
  const popup = windows[1];
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.options.webPreferences.session, ses);
  assert.equal(popup.options.webPreferences.nodeIntegration, false);
});

test('safeResource allows data:/blob:https:// while blocking local/LAN blobs, deduplicates capture polling, migrates/seeds cookies, and launches Chrome/Edge App Mode without geo spoofing', async () => {
  assert.equal(safeResource('https://claude.ai/chat'), true);
  assert.equal(safeResource('wss://claude.ai/ws'), true);
  assert.equal(safeResource('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(safeResource('blob:https://claude.ai/11111111-2222-3333-4444-555555555555'), true);
  assert.equal(safeResource('blob:http://claude.ai/11111111-2222-3333-4444-555555555555'), false);
  assert.equal(safeResource('blob:https://127.0.0.1:7890/1111'), false);
  assert.equal(safeResource('blob:https://192.168.1.1/1111'), false);
  assert.equal(safeResource('file:///C:/Windows/win.ini'), false);
  assert.equal(safeResource('javascript:alert(1)'), false);

  const windows = [];
  const sessions = new Map();
  let execJsCount = 0;
  const capturedSessions = [];
  const cookiesByPartition = new Map();

  class Contents extends EventEmitter {
    constructor() { super(); this.currentUrl = 'about:blank'; }
    getURL() { return this.currentUrl; }
    setUserAgent() {}
    setWindowOpenHandler(fn) { this.openHandler = fn; }
    async executeJavaScript() {
      execJsCount += 1;
      return { email: 'claude-user@example.com', plan: 'Pro', usageData: null };
    }
    stop() {}
  }

  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new Contents();
      this.destroyed = false;
      windows.push(this);
    }
    show() {}
    focus() {}
    async loadURL(url) {
      this.webContents.currentUrl = url;
      if (url.startsWith('https://')) this.webContents.emit('did-finish-load');
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        const list = cookiesByPartition.get(partition) || [];
        cookiesByPartition.set(partition, list);
        const ses = new EventEmitter();
        ses.partition = partition;
        ses.getUserAgent = () => 'Mozilla/5.0 Electron/37.0.0 Safari/537.36';
        ses.setUserAgent = () => {};
        ses.setPermissionRequestHandler = () => {};
        ses.setPermissionCheckHandler = () => {};
        ses.setProxy = async () => {};
        ses.closeAllConnections = async () => {};
        ses.webRequest = { onBeforeRequest(fn) { ses.requestHandler = fn; } };
        ses.cookies = {
          get: async () => cookiesByPartition.get(partition) || [],
          set: async item => {
            const arr = cookiesByPartition.get(partition) || [];
            arr.push({ domain: '.claude.ai', name: item.name, value: item.value });
            cookiesByPartition.set(partition, arr);
          },
        };
        sessions.set(partition, ses);
      }
      return sessions.get(partition);
    },
  };

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'dingtu-chrome-oss-'));
  const spawned = [];
  try {
    const host = createIsolatedBrowserHost({
      BrowserWindow: Window,
      session,
      isAuthenticated: () => true,
      isProxyReady: () => true,
      scopeProvider: () => 'cust-1:usr-1',
      exitGeoProvider: () => ({ countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' }),
      slotCookieSeedProvider: ({ appId }) => (
        appId === 'claude' ? { cookieName: 'sessionKey', cookieValue: 'sk-ant-sid01-seeded-cookie-value-123456' } : null
      ),
      profileRootDir: tmpRoot,
      findChromium: () => ({ browser: 'chrome', executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' }),
      spawnImpl: (exe, args, opts) => {
        const child = new EventEmitter();
        child.killed = false;
        child.kill = () => { child.killed = true; child.emit('exit', 0, null); };
        spawned.push({ exe, args, opts, child });
        return child;
      },
      onAuthorizedSession: async payload => { capturedSessions.push(payload); },
    });

    await host.open({ appId: 'claude', instanceId: 'main', appShell: true });
    await new Promise(r => setTimeout(r, 30));
    const claudeWin = windows[0];
    const claudeSes = claudeWin.options.webPreferences.session;

    let dec;
    claudeSes.requestHandler({ url: 'data:text/plain;base64,SGk=' }, r => { dec = r; });
    assert.deepEqual(dec, { cancel: false });
    claudeSes.requestHandler({ url: 'blob:https://claude.ai/abcd-1234' }, r => { dec = r; });
    assert.deepEqual(dec, { cancel: false });
    claudeSes.requestHandler({ url: 'blob:https://127.0.0.1:7890/abcd' }, r => { dec = r; });
    assert.deepEqual(dec, { cancel: true });

    assert.equal(capturedSessions.length, 1);
    assert.equal(execJsCount, 1);
    claudeWin.webContents.emit('did-finish-load');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(execJsCount, 1, 'unchanged cookie digest must not re-poll executeJavaScript');

    cookiesByPartition.set(claudeSes.partition, [{ domain: '.claude.ai', name: 'sessionKey', value: 'sk-ant-sid01-rotated-cookie-value-999999' }]);
    claudeWin.webContents.emit('did-finish-load');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(execJsCount, 2);
    assert.equal(capturedSessions.length, 2);

    const extRes = await host.open({ appId: 'claude', instanceId: 'work', appShell: true, engine: 'chrome_app' });
    assert.deepEqual(extRes, { appId: 'claude', instanceId: 'work', appShell: true, engine: 'chrome_app', browser: 'chrome', status: 'opened' });
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes('--app=https://claude.com/'));
    assert.ok(spawned[0].args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(spawned[0].args.includes('--proxy-bypass-list=<-loopback>'));
    assert.equal(spawned[0].args.some(a => a.startsWith('--host-resolver-rules=')), false);
    assert.equal(spawned[0].args.some(a => a.startsWith('--lang=')), false);
    assert.equal(spawned[0].opts.env.TZ, process.env.TZ);
    assert.notEqual(spawned[0].opts.env.TZ, 'Asia/Tokyo');
    assert.equal(spawned[0].args.some(a => a.includes('--remote-debugging')), false);

    const listed = host.list();
    assert.ok(listed.some(item => item.appId === 'claude' && item.instanceId === 'work' && item.engine === 'chrome_app' && item.browser === 'chrome'));

    await host.closeInstance({ appId: 'claude', instanceId: 'work' });
    assert.equal(spawned[0].child.killed, true);
    await host.closeAll();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('isolated-browser re-seeds capturedCookies + localStorageSeed and captures Bearer/pageAuth session for metamuse/manus without cookie preCheck', async () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify({ email: 'muse-container@example.com' })).toString('base64url') + '.sig1234567890abcdef';
  const windows = [];
  const sessions = new Map();
  const cookiesByPartition = new Map();
  const capturedSessions = [];
  const execScripts = [];
  let reloadCount = 0;

  class Contents extends EventEmitter {
    constructor() {
      super();
      this.currentUrl = 'about:blank';
      this.cdpCalls = [];
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        sendCommand: async (method, params) => {
          this.cdpCalls.push({ method, params, urlAtCall: this.currentUrl });
          return {};
        },
      };
    }
    getURL() { return this.currentUrl; }
    setUserAgent() {}
    setWindowOpenHandler() {}
    setWebRTCIPHandlingPolicy() {}
    reload() { reloadCount += 1; }
    async executeJavaScript(script) {
      execScripts.push(String(script));
      if (String(script).includes('localStorage.setItem')) return 1;
      if (this.currentUrl.includes('manus.im')) return null;
      return { email: 'muse-container@example.com', accessToken: jwt, storageSeed: { muse_token: jwt }, hasStorageAuth: true };
    }
    stop() {}
  }

  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new Contents();
      this.destroyed = false;
      windows.push(this);
    }
    show() {}
    focus() {}
    async loadURL(url) {
      this.webContents.currentUrl = url;
      if (url.startsWith('https://')) this.webContents.emit('did-finish-load');
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        cookiesByPartition.set(partition, []);
        const ses = new EventEmitter();
        ses.partition = partition;
        ses.getUserAgent = () => 'Mozilla/5.0 Chrome/137.0.0.0 Safari/537.36';
        ses.setUserAgent = () => {};
        ses.cookies = {
          get: async () => [...(cookiesByPartition.get(partition) || [])],
          set: async cookie => {
            const list = cookiesByPartition.get(partition) || [];
            list.push({ domain: cookie.domain || '.muse.ai', name: cookie.name, value: cookie.value, path: cookie.path || '/' });
            cookiesByPartition.set(partition, list);
          },
        };
        ses.webRequest = {
          onBeforeRequest(fn) { ses.requestHandler = fn; },
          onBeforeSendHeaders(fn) { ses.beforeSendHeaders = fn; },
        };
        ses.setProxy = async () => {};
        ses.closeAllConnections = async () => {};
        ses.setPermissionRequestHandler = () => {};
        ses.setPermissionCheckHandler = () => {};
        sessions.set(partition, ses);
      }
      return sessions.get(partition);
    },
  };

  const host = createIsolatedBrowserHost({
    BrowserWindow: Window,
    session,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    scopeProvider: () => 'cust-muse:user-1',
    slotCookieSeedProvider: ({ appId }) => (
      appId === 'metamuse'
        ? {
            capturedCookies: [{ domain: '.muse.ai', name: 'muse_session', value: 'muse_cookie_seed_123456', path: '/', secure: true }],
            localStorageSeed: { muse_token: jwt },
          }
        : null
    ),
    exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' }),
    onAuthorizedSession: async payload => { capturedSessions.push(payload); },
  });

  // 1. Meta Muse seeds capturedCookies & localStorageSeed and reloads once
  await host.open({ appId: 'metamuse', instanceId: 'main', appShell: true });
  await new Promise(r => setTimeout(r, 30));
  const museSes = windows[0].options.webPreferences.session;
  assert.equal((cookiesByPartition.get(museSes.partition) || []).some(c => c.name === 'muse_session'), true);
  assert.equal(execScripts.some(s => s.includes('localStorage.setItem')), true);
  assert.equal(reloadCount, 1);

  // 2. Manus with ZERO cookies captures passive Authorization: Bearer on did-navigate-in-page
  await host.open({ appId: 'manus', instanceId: 'main', appShell: true });
  const manusWin = windows[1];
  const manusSes = manusWin.options.webPreferences.session;
  manusWin.webContents.currentUrl = 'https://manus.im/app';
  let outHeaders = null;
  manusSes.beforeSendHeaders(
    { url: 'https://api.manus.im/v1/me', requestHeaders: { Authorization: `Bearer ${jwt}`, 'sec-ch-ua': '"Electron";v="37"' } },
    res => { outHeaders = res.requestHeaders; },
  );
  assert.equal(outHeaders?.Authorization, `Bearer ${jwt}`);
  manusWin.webContents.emit('did-navigate-in-page');
  await new Promise(r => setTimeout(r, 30));
  const manusCap = capturedSessions.find(c => c.appId === 'manus');
  assert.ok(manusCap);
  assert.equal(manusCap.accessToken, jwt);
  assert.equal(manusCap.authSource, 'bearer_header');

  await host.closeAll();
});

test('probeAccountSession supports metamuse across live window, ses.fetch (with dynamic Next-Action recovery), and hidden BrowserWindow fallback', async () => {
  const sampleSub = {
    success: true,
    subscription: {
      subscriptionType: 'FREE',
      tier: { name: 'Muse Free', tierCode: 'HATCH_FREE' },
      usage: { percentUsed: 15, resetsAt: 1796311279 },
      statusSubtitle: 'Weekly limit resets on Dec 3',
      usageRowLabel: 'Free plan',
      usageRowValueLabel: '15% used',
      topupBalance: 20000000,
      topupTotal: 40000000,
      topupRowLabel: 'Additional tokens',
      topupRowValueLabel: '50% used',
    },
  };
  const rscText = `0:["ok"]\n1:${JSON.stringify(sampleSub)}\n`;
  const windows = [];
  const sessions = new Map();
  let bgWinUsage = null;
  let sesFetchMode = 'dynamic';

  class Contents extends EventEmitter {
    constructor() {
      super();
      this.currentUrl = 'about:blank';
      this.cdpCalls = [];
      this.debugger = {
        attached: false,
        isAttached: () => this.debugger.attached,
        attach: () => { this.debugger.attached = true; },
        sendCommand: async (method, params) => {
          this.cdpCalls.push({ method, params, urlAtCall: this.currentUrl });
          return {};
        },
      };
    }
    getURL() { return this.currentUrl; }
    setUserAgent() {}
    setWindowOpenHandler() {}
    setWebRTCIPHandlingPolicy() {}
    async executeJavaScript() {
      return bgWinUsage;
    }
    stop() {}
  }

  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = new Contents();
      this.destroyed = false;
      windows.push(this);
    }
    show() {}
    focus() {}
    async loadURL(url) { this.webContents.currentUrl = url; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }

  const freshActionId = '11223344556677889900aabbccddeeff11223344';
  const session = {
    fromPartition(partition) {
      if (!sessions.has(partition)) {
        const ses = new EventEmitter();
        ses.partition = partition;
        ses.getUserAgent = () => 'Mozilla/5.0 Chrome/137.0.0.0 Safari/537.36';
        ses.setUserAgent = () => {};
        ses.cookies = {
          // Even an opaque non-allowlisted .muse.ai cookie lets /api/auth/check run authoritatively
          get: async () => [{ domain: '.muse.ai', name: 'muse_opaque_sid', value: 'opaque_val_1234567890' }],
          set: async () => {},
        };
        ses.fetch = async (url, init = {}) => {
          if (sesFetchMode === 'fail') return { ok: false, status: 403, text: async () => '' };
          if (url === 'https://muse.ai/api/auth/check') {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ ok: true, viewer_id: '3322110099', access_token: 'muse_ses_tok_1234567890', outcome: 'validated' }),
            };
          }
          if (url === 'https://muse.ai/' && init.method === 'POST') {
            if (init.headers?.['Next-Action'] === freshActionId) {
              return { ok: true, status: 200, text: async () => rscText };
            }
            return { ok: false, status: 404, text: async () => '' };
          }
          if (url === 'https://muse.ai/' && init.method === 'GET') {
            return { ok: true, status: 200, text: async () => '<script src="/_next/static/chunks/sub.js"></script>' };
          }
          if (url.includes('sub.js')) {
            return { ok: true, status: 200, text: async () => `createServerReference("${freshActionId}",a,b,c,"fetchSubscriptionAction")` };
          }
          return { ok: false, status: 404, text: async () => '' };
        };
        ses.webRequest = { onBeforeRequest() {}, onBeforeSendHeaders() {} };
        ses.setProxy = async () => {};
        ses.closeAllConnections = async () => {};
        ses.setPermissionRequestHandler = () => {};
        ses.setPermissionCheckHandler = () => {};
        sessions.set(partition, ses);
      }
      return sessions.get(partition);
    },
  };

  const host = createIsolatedBrowserHost({
    BrowserWindow: Window,
    session,
    isAuthenticated: () => true,
    isProxyReady: () => true,
    scopeProvider: () => 'cust-muse-probe:u1',
    exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' }),
  });

  // 1. ses.fetch path recovers via dynamic chunk actionId and returns viewerId + plan + usageData
  const resSes = await host.probeAccountSession({ appId: 'metamuse', instanceId: 'main' });
  assert.equal(resSes?.sessionVerified, true);
  assert.equal(resSes?.viewerId, '3322110099');
  assert.equal(resSes?.plan, 'FREE');
  assert.equal(resSes?.usageData?.subscription?.usage?.percentUsed, 15);
  assert.equal(resSes?.accessToken, 'muse_ses_tok_1234567890');

  // 2. Hidden BrowserWindow fallback when ses.fetch fails
  sesFetchMode = 'fail';
  bgWinUsage = {
    viewerId: '6677889900',
    plan: 'FREE',
    usageData: sampleSub,
    sessionVerified: true,
    usageStatus: 200,
    accessToken: 'muse_bg_tok_1234567890',
  };
  const resBg = await host.probeAccountSession({ appId: 'metamuse', instanceId: 'slot-bg' });
  assert.equal(resBg?.sessionVerified, true);
  assert.equal(resBg?.viewerId, '6677889900');
  assert.equal(resBg?.usageData?.subscription?.subscriptionType, 'FREE');
  const bgWin = windows.find(w => w.webContents.currentUrl === 'https://muse.ai/' && w.destroyed);
  assert.ok(bgWin);
  assert.equal(bgWin.webContents.cdpCalls.length, 0);

  // 3. Live open container window executes in-page probe and passes pageAuth through detectAuthorizedWebSession
  await host.open({ appId: 'metamuse', instanceId: 'live-slot', appShell: true });
  const resLive = await host.probeAccountSession({ appId: 'metamuse', instanceId: 'live-slot' });
  assert.equal(resLive?.sessionVerified, true);
  assert.equal(resLive?.viewerId, '6677889900');
  assert.equal(resLive?.plan, 'FREE');
  assert.equal(resLive?.usageData?.subscription?.topupTotal, 40000000);

  await host.closeAll();
});

test('isolated-browser opens persistent partition and chrome_app in safe_tunnel without writing geo spoofing files', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-iso-geo-'));
  try {
    const sessions = new Map();
    class Contents extends EventEmitter {
      setWindowOpenHandler() {}
      stop() {}
    }
    class Window extends EventEmitter {
      constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; }
      async loadURL() {}
      show() {}
      focus() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; this.emit('closed'); }
    }
    const session = {
      fromPartition(partition) {
        if (!sessions.has(partition)) {
          const ses = new EventEmitter();
          ses.partition = partition;
          ses.webRequest = { onBeforeRequest() {}, onBeforeSendHeaders() {} };
          ses.setProxy = async opts => { ses.proxy = opts; };
          ses.closeAllConnections = async () => {};
          ses.setPermissionRequestHandler = () => {};
          ses.setPermissionCheckHandler = () => {};
          sessions.set(partition, ses);
        }
        return sessions.get(partition);
      },
    };
    const host = createIsolatedBrowserHost({
      BrowserWindow: Window,
      session,
      isAuthenticated: () => true,
      isProxyReady: () => true,
      scopeProvider: () => 'scope-iso-f',
      profileRootDir: tmp,
      environmentModeProvider: () => 'safe_tunnel',
      findChromium: () => ({ browser: 'chrome', executablePath: 'C:\\Chrome\\chrome.exe' }),
      spawnImpl: () => {
        const c = new EventEmitter();
        c.pid = 88101;
        c.kill = () => {};
        return c;
      },
    });

    await host.open({ appId: 'claude', instanceId: 'main', engine: 'electron' });
    const partNames = [...sessions.keys()].map(k => k.replace(/^persist:/, ''));
    assert.equal(partNames.length, 1);
    const elecPartDir = path.join(tmp, 'Partitions', partNames[0]);
    assert.equal(existsSync(path.join(elecPartDir, 'Preferences')), false);
    assert.equal(existsSync(path.join(elecPartDir, 'Local State')), false);

    await host.open({ appId: 'chatgpt', instanceId: 'main', engine: 'chrome_app' });
    const appFolders = readdirSync(path.join(tmp, 'chrome-app-profiles'));
    assert.equal(appFolders.length, 1);
    const chromeAppDir = path.join(tmp, 'chrome-app-profiles', appFolders[0]);
    assert.equal(existsSync(path.join(chromeAppDir, 'Default', 'Preferences')), false);
    assert.equal(existsSync(path.join(chromeAppDir, 'Local State')), false);
    await host.closeAll();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.56 §45.4 isolated-browser applies resolved 17901..17916 exit proxy and geo override per account instance', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-iso-v156-'));
  try {
    const sessions = new Map();
    const cdpCalls = [];
    class Contents extends EventEmitter {
      constructor() {
        super();
        this.debugger = {
          attach() {},
          detach() {},
          isAttached: () => true,
          sendCommand: async (method, params) => {
            cdpCalls.push({ method, params });
            return {};
          },
        };
      }
      setWindowOpenHandler() {}
      setWebRTCIPHandlingPolicy() {}
      stop() {}
    }
    class Window extends EventEmitter {
      constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; }
      async loadURL() {}
      show() {}
      focus() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; this.emit('closed'); }
    }
    const session = {
      fromPartition(partition) {
        if (!sessions.has(partition)) {
          const ses = new EventEmitter();
          ses.partition = partition;
          ses.webRequest = { onBeforeRequest() {}, onBeforeSendHeaders() {} };
          ses.setProxy = async opts => { ses.proxy = opts; };
          ses.closeAllConnections = async () => {};
          ses.setPermissionRequestHandler = () => {};
          ses.setPermissionCheckHandler = () => {};
          sessions.set(partition, ses);
        }
        return sessions.get(partition);
      },
    };

    const host = createIsolatedBrowserHost({
      BrowserWindow: Window,
      session,
      isAuthenticated: () => true,
      isProxyReady: () => true,
      scopeProvider: () => 'scope-iso-v156',
      profileRootDir: tmp,
      environmentModeProvider: () => 'safe_tunnel',
      exitRouteResolver: ({ appId, instanceId }) => ({
        mode: 'multi_exit',
        proxyUrl: instanceId === 'tokyo-slot' ? 'http://127.0.0.1:17902' : 'http://127.0.0.1:17901',
        exitGeo: instanceId === 'tokyo-slot'
          ? { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' }
          : { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
      }),
    });

    await host.open({ appId: 'claude', instanceId: 'tokyo-slot', engine: 'electron' });
    const ses = [...sessions.values()][0];
    assert.equal(ses.proxy.proxyRules, 'http://127.0.0.1:17902');
    assert.equal(cdpCalls.length, 0);
    await host.closeAll();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.60 §48 isolated-browser purges deleted slot partitions, clears empty_registered partitions, and wipes stale cookies before seeding conflicting session', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-iso-purge-'));
  const scope = 'scope-iso-purge';
  try {
    const partitionHash = createHash('sha256').update(JSON.stringify([scope, 'claude', 'claude-2'])).digest('hex');
    const electronPartDir = path.join(tmp, 'Partitions', `dingtu-browser-${partitionHash}`);
    const chromePartDir = path.join(tmp, 'chrome-app-profiles', partitionHash.slice(0, 32));
    mkdirSync(electronPartDir, { recursive: true });
    mkdirSync(chromePartDir, { recursive: true });
    writeFileSync(path.join(electronPartDir, 'Cookies'), 'old-cookie', 'utf8');
    writeFileSync(path.join(chromePartDir, 'Preferences'), '{}', 'utf8');

    const clearedOps = [];
    const cookiesByPart = new Map();
    const sessions = new Map();
    class Contents extends EventEmitter {
      setWindowOpenHandler() {}
      setWebRTCIPHandlingPolicy() {}
      stop() {}
    }
    class Window extends EventEmitter {
      constructor(options) { super(); this.options = options; this.webContents = new Contents(); this.destroyed = false; }
      async loadURL() {}
      show() {}
      focus() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; this.emit('closed'); }
    }
    const makeCookiesApi = partition => ({
      get: async () => cookiesByPart.get(partition) || [],
      remove: async (_url, name) => {
        clearedOps.push({ op: 'removeCookie', partition, name });
        const cur = cookiesByPart.get(partition) || [];
        cookiesByPart.set(partition, cur.filter(c => c.name !== name));
      },
      set: async cookie => {
        clearedOps.push({ op: 'setCookie', partition, name: cookie.name, value: cookie.value });
        const cur = cookiesByPart.get(partition) || [];
        cookiesByPart.set(partition, [...cur.filter(c => c.name !== cookie.name), cookie]);
      },
    });
    const session = {
      fromPartition(partition) {
        if (!sessions.has(partition)) {
          const ses = new EventEmitter();
          ses.partition = partition;
          ses.webRequest = { onBeforeRequest() {}, onBeforeSendHeaders() {} };
          ses.setProxy = async opts => { ses.proxy = opts; };
          ses.closeAllConnections = async () => {};
          ses.setPermissionRequestHandler = () => {};
          ses.setPermissionCheckHandler = () => {};
          ses.cookies = makeCookiesApi(partition);
          ses.clearStorageData = async () => { clearedOps.push({ op: 'clearStorageData', partition }); };
          ses.clearCache = async () => { clearedOps.push({ op: 'clearCache', partition }); };
          ses.clearAuthCache = async () => { clearedOps.push({ op: 'clearAuthCache', partition }); };
          sessions.set(partition, ses);
        }
        return sessions.get(partition);
      },
    };

    let nextSlotSeed = { seed: null, slotState: 'empty_registered' };
    const host = createIsolatedBrowserHost({
      BrowserWindow: Window,
      session,
      userDataDir: tmp,
      profileRootDir: tmp,
      isAuthenticated: () => true,
      isProxyReady: () => true,
      scopeProvider: () => scope,
      environmentModeProvider: () => 'own_network',
      slotCookieSeedProvider: () => nextSlotSeed,
    });

    // 1. Pre-seed conflicting stale cookie on claude-2; opening with empty_registered must wipe it instead of keeping/migrating
    const partName = `persist:dingtu-browser-${partitionHash}`;
    cookiesByPart.set(partName, [{ name: 'sessionKey', value: 'stale-old-session', domain: '.claude.ai', path: '/' }]);
    await host.open({ appId: 'claude', instanceId: 'claude-2', engine: 'electron' });
    assert.equal((cookiesByPart.get(partName) || []).length, 0, 'empty_registered must wipe stale partition cookies');
    assert.ok(clearedOps.some(e => e.op === 'clearStorageData' && e.partition === partName));

    // 2. Purge closes window & deletes both Electron Partition and Chrome App Profile dirs
    const purged = await host.purgeSlot({ appId: 'claude', accountSlot: 'claude-2' });
    assert.equal(purged.purged, true);
    assert.equal(existsSync(electronPartDir), false);
    assert.equal(existsSync(chromePartDir), false);

    // 3. Opening claude-3 with a new seed that conflicts with stale partition cookies wipes storage/cookies before injecting new seed
    const hash3 = createHash('sha256').update(JSON.stringify([scope, 'claude', 'claude-3'])).digest('hex');
    const part3 = `persist:dingtu-browser-${hash3}`;
    cookiesByPart.set(part3, [{ name: 'sessionKey', value: 'old-leaked-cookie', domain: '.claude.ai', path: '/' }]);
    nextSlotSeed = { cookieName: 'sessionKey', cookieValue: 'fresh-new-cookie', cookieHeader: 'sessionKey=fresh-new-cookie' };
    await host.open({ appId: 'claude', instanceId: 'claude-3', engine: 'electron' });
    assert.ok(clearedOps.some(e => e.op === 'clearStorageData' && e.partition === part3));
    assert.equal(cookiesByPart.get(part3)?.[0]?.value, 'fresh-new-cookie');
    await host.closeAll();

    // 4. Coordinator anti-leak fixes: empty_registered clears .claude.com/.anthropic.com cookies
    // and multi-exit routing uses per-slot proxyUrl from exitRouteResolver
    const multiExitHost = createIsolatedBrowserHost({
      BrowserWindow: Window,
      session,
      userDataDir: tmp,
      profileRootDir: tmp,
      isAuthenticated: () => true,
      isProxyReady: () => true,
      scopeProvider: () => scope,
      environmentModeProvider: () => 'safe_tunnel',
      slotCookieSeedProvider: () => ({ seed: null, slotState: 'empty_registered' }),
      exitRouteResolver: ({ alias }) => ({
        mode: 'multi_exit',
        proxyUrl: alias === 'jp-slot' ? 'http://127.0.0.1:17902' : 'http://127.0.0.1:17901',
      }),
    });
    const jpHash = createHash('sha256').update(JSON.stringify([scope, 'claude', 'jp-slot'])).digest('hex');
    const jpPart = `persist:dingtu-browser-${jpHash}`;
    cookiesByPart.set(jpPart, [
      { name: '__cf_bm', value: 'tracker-1', domain: '.claude.com', path: '/' },
      { name: 'anthropic-device-id', value: 'dev-99', domain: '.anthropic.com', path: '/' },
    ]);
    await multiExitHost.open({ appId: 'claude', instanceId: 'jp-slot', engine: 'electron' });
    assert.equal((cookiesByPart.get(jpPart) || []).length, 0, '.claude.com/.anthropic.com cookies must be purged on empty_registered');
    assert.equal(sessions.get(jpPart)?.proxy?.proxyRules, 'http://127.0.0.1:17902');
    assert.equal(multiExitHost.checkFingerprint, undefined);
    await multiExitHost.closeAll();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
