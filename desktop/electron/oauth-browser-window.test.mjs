import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCleanChromeUserAgent,
  createInAppAuthBrowser,
  isAllowedAuthNavigation,
  isGoogleAuthUrl,
} from './oauth-browser-window.mjs';

function createMockElectron({
  ua = 'Mozilla/5.0 Chrome/137.0.0.0 Electron/37.10.3 dingtu-desktop/0.2.0 定途/0.2.0 Safari/537.36',
  cookies = [],
  pageProfile = null,
} = {}) {
  const sessions = new Map();
  const windows = [];

  class MockBrowserWindow {
    constructor(options) {
      this.options = options;
      this.destroyed = false;
      this.minimized = false;
      this.focusedCount = 0;
      this.shownCount = 0;
      this.restoredCount = 0;
      this.listeners = new Map();
      this.closedCount = 0;
      this.loadedUrls = [];
      this.currentUrl = 'about:blank';
      this.pageProfile = pageProfile;
      const wcListeners = new Map();
      this.webContents = {
        userAgent: ua,
        webrtcPolicy: null,
        windowOpenHandler: null,
        cdpCalls: [],
        getURL: () => this.currentUrl,
        executeJavaScript: async () => (typeof this.pageProfile === 'function' ? this.pageProfile() : this.pageProfile),
        debugger: {
          attached: false,
          isAttached: () => this.webContents.debugger.attached,
          attach: () => { this.webContents.debugger.attached = true; },
          detach: () => { this.webContents.debugger.attached = false; },
          sendCommand: async (method, params) => { this.webContents.cdpCalls.push({ method, params }); return {}; },
        },
        setUserAgent: v => { this.webContents.userAgent = v; },
        setWebRTCIPHandlingPolicy: v => { this.webContents.webrtcPolicy = v; },
        setWindowOpenHandler: fn => { this.webContents.windowOpenHandler = fn; },
        on: (ev, fn) => {
          const arr = wcListeners.get(ev) || [];
          arr.push(fn);
          wcListeners.set(ev, arr);
        },
        emit: (ev, ...args) => {
          for (const fn of (wcListeners.get(ev) || [])) fn(...args);
        },
      };
      windows.push(this);
    }
    on(ev, fn) {
      const arr = this.listeners.get(ev) || [];
      arr.push(fn);
      this.listeners.set(ev, arr);
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; this.restoredCount += 1; }
    show() { this.shownCount += 1; }
    focus() { this.focusedCount += 1; }
    async loadURL(url) { this.currentUrl = url; this.loadedUrls.push(url); }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.closedCount += 1;
      for (const fn of (this.listeners.get('closed') || [])) fn();
    }
  }

  const session = {
    fromPartition(partition) {
      let existing = sessions.get(partition);
      if (!existing) {
        const ev = new Map();
        existing = {
          partition,
          userAgent: ua,
          proxyCalls: [],
          closedConnections: 0,
          clearedStorage: 0,
          permRequest: null,
          permCheck: null,
          cookies: { get: async () => cookies },
          getUserAgent: () => existing.userAgent,
          setUserAgent: v => { existing.userAgent = v; },
          setProxy: async cfg => { existing.proxyCalls.push(cfg); },
          closeAllConnections: async () => { existing.closedConnections += 1; },
          clearStorageData: async () => { existing.clearedStorage += 1; },
          setPermissionRequestHandler: fn => { existing.permRequest = fn; },
          setPermissionCheckHandler: fn => { existing.permCheck = fn; },
          webRequest: {
            onBeforeRequest: fn => { existing.beforeRequest = fn; },
            onBeforeSendHeaders: fn => { existing.beforeSendHeaders = fn; },
          },
          on: (name, fn) => { ev.set(name, fn); },
        };
        sessions.set(partition, existing);
      }
      return existing;
    },
  };

  return { BrowserWindow: MockBrowserWindow, session, sessions, windows };
}

test('buildCleanChromeUserAgent and isAllowedAuthNavigation enforce Chrome UA and loopback-only HTTP', () => {
  const clean = buildCleanChromeUserAgent('Mozilla/5.0 dingtu-desktop/0.2.0 Electron/37.10.3 定途/0.2.0 Chrome/137.0.0.0 Safari/537.36');
  assert.doesNotMatch(clean, /Electron|dingtu-desktop|定途/);
  assert.match(clean, /Chrome\/137\.0\.0\.0/);
  assert.match(buildCleanChromeUserAgent(''), /Chrome\//);

  assert.equal(isAllowedAuthNavigation('https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isAllowedAuthNavigation('http://127.0.0.1:1455/auth/callback', ['http://127.0.0.1:1455']), true);
  assert.equal(isAllowedAuthNavigation('http://127.0.0.1:9999/auth/callback', ['http://127.0.0.1:1455']), false);
  assert.equal(isAllowedAuthNavigation('http://example.com/login', ['http://127.0.0.1:1455']), false);
  assert.equal(isAllowedAuthNavigation('file:///C:/Windows/win.ini'), false);
  assert.equal(isAllowedAuthNavigation('javascript:alert(1)'), false);
  assert.equal(isAllowedAuthNavigation('https://user:pass@accounts.google.com/'), false);
});

test('openOAuthWindow isolates sessions, sets 17899 proxy with loopback bypass, guards popups, and cleans up', async () => {
  const env = createMockElectron();
  let mode = 'safe_tunnel';
  let proxyReady = true;
  let userClosedCount = 0;

  const browser = createInAppAuthBrowser({
    BrowserWindow: env.BrowserWindow,
    session: env.session,
    environmentModeProvider: () => mode,
    proxyReadyProvider: () => proxyReady,
    exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' }),
  });

  await assert.rejects(
    () => browser.openOAuthWindow({ url: 'http://127.0.0.1:5555/callback', allowedLoopbackOrigins: [] }),
    { code: 'BROWSER_URL_NOT_ALLOWED' },
  );

  const handle = await browser.openOAuthWindow({
    appId: 'codex',
    url: 'https://auth.openai.com/oauth/authorize',
    title: 'Codex OAuth 授权',
    allowedLoopbackOrigins: ['http://localhost:1455', 'http://127.0.0.1:1455'],
    useSafeTunnelProxy: true,
    onClosed: () => { userClosedCount += 1; },
  });
  assert.equal(handle.ok, true);
  assert.equal(env.windows.length, 1);

  const win = env.windows[0];
  const ses = [...env.sessions.values()][0];
  assert.equal(ses.partition.startsWith('persist:'), false);
  assert.deepEqual(ses.proxyCalls[0], {
    mode: 'fixed_servers',
    proxyRules: 'http://127.0.0.1:17899',
    proxyBypassRules: '127.0.0.1;localhost;[::1]',
  });
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.doesNotMatch(win.webContents.userAgent, /Electron|dingtu-desktop/);

  // Navigation guard permits allowed loopback & HTTPS, blocks non-allowlisted HTTP/file
  let blockedFile = false;
  win.webContents.emit('will-navigate', { preventDefault: () => { blockedFile = true; } }, 'file:///tmp/secret');
  assert.equal(blockedFile, true);

  let blockedLoopback = false;
  win.webContents.emit('will-redirect', { preventDefault: () => { blockedLoopback = true; } }, 'http://127.0.0.1:1455/auth/callback?code=abc');
  assert.equal(blockedLoopback, false);

  // webRequest port-scan guard allows allowlisted 1455 callback while blocking 7890/17899/LAN
  let dec;
  ses.beforeRequest({ url: 'http://127.0.0.1:1455/auth/callback?code=ok' }, x => { dec = x; });
  assert.deepEqual(dec, { cancel: false });
  ses.beforeRequest({ url: 'http://127.0.0.1:7890/' }, x => { dec = x; });
  assert.deepEqual(dec, { cancel: true });
  ses.beforeRequest({ url: 'https://192.168.1.1/' }, x => { dec = x; });
  assert.deepEqual(dec, { cancel: true });

  // Popup handler keeps SSO popups in-app using the same session
  assert.equal(win.webContents.windowOpenHandler({ url: 'file:///bad' }).action, 'deny');
  const popupDecision = win.webContents.windowOpenHandler({ url: 'https://accounts.google.com/o/oauth2' });
  assert.equal(popupDecision.action, 'allow');
  const childWc = popupDecision.createWindow({ width: 400, height: 500 });
  assert.ok(childWc);
  assert.equal(env.windows.length, 2);

  // Programmatic close() closes main & child windows, clears ephemeral storage, and does not invoke onClosed
  handle.close();
  assert.equal(env.windows[0].destroyed, true);
  assert.equal(env.windows[1].destroyed, true);
  assert.equal(ses.clearedStorage, 1);
  assert.equal(userClosedCount, 0);

  // Direct mode (proxyPolicy:'direct' or legacy useSafeTunnelProxy:false for Dingtu desktop PKCE login)
  // bypasses Windows/macOS system proxy (e.g. Clash 7897), plus user close triggers onClosed
  const authHandle = await browser.openOAuthWindow({
    appId: 'dingtu-auth',
    url: 'https://dingtu.noyapi.cn/api/v1/client/authorize',
    allowedLoopbackOrigins: ['http://127.0.0.1:49100'],
    proxyPolicy: 'direct',
    onClosed: () => { userClosedCount += 1; },
  });
  const authSes = [...env.sessions.values()][1];
  assert.deepEqual(authSes.proxyCalls[0], { mode: 'direct' });
  env.windows[2].close();
  assert.equal(userClosedCount, 1);
  authHandle.close();

  // Fail-closed in tunnel policy when proxyReady is false (never silently falls back to system proxy)
  proxyReady = false;
  await assert.rejects(
    () => browser.openOAuthWindow({
      appId: 'codex',
      url: 'https://auth.openai.com/oauth/authorize',
      proxyPolicy: 'tunnel',
    }),
    { code: 'LOCAL_PROXY_NOT_READY' },
  );
  await assert.rejects(
    () => browser.openWebLoginWindow({
      appId: 'claude',
      url: 'https://claude.ai/login',
      origins: ['https://claude.ai'],
      cookieNames: ['sessionKey'],
    }),
    { code: 'LOCAL_PROXY_NOT_READY' },
  );
  proxyReady = true;
});

test('openWebLoginWindow enforces HTTPS-only guard and captures matching session cookie', async () => {
  const env = createMockElectron({
    cookies: [{ domain: '.cursor.com', name: 'WorkosCursorSessionToken', value: 'user_1%3A%3Atok' }],
  });
  const browser = createInAppAuthBrowser({
    BrowserWindow: env.BrowserWindow,
    session: env.session,
    environmentModeProvider: () => 'own_network',
    proxyReadyProvider: () => false,
  });

  let captured = null;
  const handle = await browser.openWebLoginWindow({
    appId: 'cursor',
    url: 'https://authenticator.cursor.sh/',
    origins: ['https://cursor.com'],
    cookieNames: ['WorkosCursorSessionToken'],
    onCaptured: async payload => { captured = payload; },
  });
  env.windows[0].webContents.emit('did-finish-load');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(captured?.cookieName, 'WorkosCursorSessionToken');
  assert.equal(captured?.cookieValue, 'user_1%3A%3Atok');
  handle.close();
});

test('isGoogleAuthUrl recognizes Google auth hosts and webRequest permits safe data:/blob:https:// resources', async () => {
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.google.com.evil.test/login'), false);

  const env = createMockElectron();
  const browser = createInAppAuthBrowser({
    BrowserWindow: env.BrowserWindow,
    session: env.session,
    environmentModeProvider: () => 'safe_tunnel',
    proxyReadyProvider: () => true,
  });

  const handle = await browser.openOAuthWindow({
    appId: 'antigravity',
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    allowedLoopbackOrigins: ['http://127.0.0.1:49200'],
    useSafeTunnelProxy: true,
  });
  await new Promise(r => setTimeout(r, 20));
  const ses = [...env.sessions.values()][0];

  // Verify Google auth requests skip Sec-CH-UA* & Accept-Language header mutation while scrubbing clean UA
  let googleReqHeaders = null;
  ses.beforeSendHeaders({
    url: 'https://accounts.google.com/v3/signin/identifier',
    requestHeaders: { 'Accept-Language': 'en-GB', 'sec-ch-ua': '"Google Chrome";v="137"' },
  }, res => { googleReqHeaders = res.requestHeaders; });
  assert.equal(googleReqHeaders['Accept-Language'], 'en-GB');
  assert.equal(googleReqHeaders['sec-ch-ua'], '"Google Chrome";v="137"');
  assert.equal(googleReqHeaders['Sec-CH-UA'], undefined);
  assert.doesNotMatch(googleReqHeaders['User-Agent'], /Electron|dingtu-desktop/);

  let dec;
  ses.beforeRequest({ url: 'data:image/svg+xml;base64,PHN2Zz4=' }, r => { dec = r; });
  assert.deepEqual(dec, { cancel: false });
  ses.beforeRequest({ url: 'blob:https://accounts.google.com/worker-1' }, r => { dec = r; });
  assert.deepEqual(dec, { cancel: false });
  ses.beforeRequest({ url: 'blob:https://127.0.0.1:7890/worker-1' }, r => { dec = r; });
  assert.deepEqual(dec, { cancel: true });

  handle.close();
});

test('openWebLoginWindow captures metamuse/manus via Bearer header & SPA pageAuth with zero cookies and exposes focus() + captureNow()', async () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify({ email: 'manus-spa@example.com' })).toString('base64url') + '.sig1234567890abcdef';

  // 1. Manus captured purely via passive Authorization: Bearer observation while preserving hardened Sec-CH-UA headers
  const env1 = createMockElectron({ cookies: [] });
  const browser1 = createInAppAuthBrowser({
    BrowserWindow: env1.BrowserWindow,
    session: env1.session,
    environmentModeProvider: () => 'safe_tunnel',
    proxyReadyProvider: () => true,
    exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' }),
  });

  let captured1 = null;
  const handle1 = await browser1.openWebLoginWindow({
    appId: 'manus',
    url: 'https://manus.im/login',
    origins: ['https://manus.im', 'https://api.manus.im'],
    cookieNames: ['sessionUid'],
    onCaptured: async payload => { captured1 = payload; },
  });
  const win1 = env1.windows[0];
  const ses1 = [...env1.sessions.values()][0];

  // Focus handle restores minimized window and focuses it
  win1.minimized = true;
  assert.equal(handle1.focus(), true);
  assert.equal(win1.restoredCount, 1);
  assert.equal(win1.focusedCount, 1);

  // Manual captureNow while still on /login fails honestly
  const earlyCap = await handle1.captureNow();
  assert.equal(earlyCap.captured, false);
  assert.match(earlyCap.message, /登录页/);

  // SPA navigates to /app and sends Authorization: Bearer cleanly
  win1.currentUrl = 'https://manus.im/app';
  let modifiedHeaders = null;
  ses1.beforeSendHeaders(
    { url: 'https://api.manus.im/v1/user/me', requestHeaders: { Authorization: `Bearer ${jwt}`, 'sec-ch-ua': '"Electron";v="37"' } },
    res => { modifiedHeaders = res.requestHeaders; },
  );
  assert.equal(modifiedHeaders?.Authorization, `Bearer ${jwt}`);

  win1.webContents.emit('did-navigate-in-page');
  await new Promise(r => setTimeout(r, 25));
  assert.equal(captured1?.accessToken, jwt);
  assert.equal(captured1?.authSource, 'bearer_header');
  assert.equal(captured1?.email, 'manus-spa@example.com');
  handle1.close();

  // 2. Meta Muse captured via SPA did-navigate-in-page + localStorage pageAuth with zero cookies + manual captureNow
  let profileReady = false;
  const env2 = createMockElectron({
    cookies: [],
    pageProfile: () => (profileReady ? { accessToken: jwt, email: 'muse-spa@example.com', storageSeed: { muse_token: jwt }, hasStorageAuth: true } : null),
  });
  const browser2 = createInAppAuthBrowser({
    BrowserWindow: env2.BrowserWindow,
    session: env2.session,
    environmentModeProvider: () => 'own_network',
    proxyReadyProvider: () => false,
  });
  let captured2 = null;
  const handle2 = await browser2.openWebLoginWindow({
    appId: 'metamuse',
    url: 'https://muse.ai/',
    origins: ['https://muse.ai', 'https://muse.meta.com'],
    cookieNames: ['abra_sess'],
    onCaptured: async payload => { captured2 = payload; },
  });
  env2.windows[0].currentUrl = 'https://muse.ai/workspace';
  profileReady = true;
  const manualCap2 = await handle2.captureNow();
  assert.equal(manualCap2.captured, true);
  assert.equal(captured2?.authSource, 'page_storage');
  assert.equal(captured2?.accessToken, jwt);
  assert.deepEqual(captured2?.localStorageSeed, { muse_token: jwt });
  handle2.close();
});

test('createInAppAuthBrowser tracks activeCount, closes all open windows on closeAll(), and aborts in-flight setup with AUTHORIZATION_CANCELLED', async () => {
  const env = createMockElectron();
  const browser = createInAppAuthBrowser({
    BrowserWindow: env.BrowserWindow,
    session: env.session,
    environmentModeProvider: () => 'own_network',
    proxyReadyProvider: () => false,
  });

  const h1 = await browser.openOAuthWindow({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1',
    proxyPolicy: 'direct',
  });
  const h2 = await browser.openWebLoginWindow({
    appId: 'manus',
    url: 'https://manus.im/',
    origins: ['https://manus.im'],
  });
  assert.equal(browser.activeCount(), 2);
  assert.ok(h1.ok && h2.ok);

  browser.closeAll();
  assert.equal(browser.activeCount(), 0);
  assert.equal(env.windows.every(w => w.isDestroyed()), true);

  // Mid-await barrier: calling closeAll() while createHardenedSession/setProxy is suspended rejects with AUTHORIZATION_CANCELLED
  let resumeProxy;
  let clearedCount = 0;
  const slowSession = {
    fromPartition(p) {
      const base = env.session.fromPartition(p);
      return {
        ...base,
        setProxy: () => new Promise(r => { resumeProxy = r; }),
        clearStorageData: async () => { clearedCount += 1; },
      };
    },
  };
  const slowBrowser = createInAppAuthBrowser({
    BrowserWindow: env.BrowserWindow,
    session: slowSession,
    environmentModeProvider: () => 'own_network',
  });
  const pendingOpen = slowBrowser.openOAuthWindow({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=2',
    proxyPolicy: 'direct',
  });
  await new Promise(r => setImmediate(r));
  slowBrowser.closeAll();
  resumeProxy();
  await assert.rejects(pendingOpen, err => err?.code === 'AUTHORIZATION_CANCELLED');
  assert.equal(slowBrowser.activeCount(), 0);
  assert.equal(clearedCount, 1);
});
