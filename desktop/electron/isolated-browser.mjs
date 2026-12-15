import { spawn as defaultSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { LOCAL_PROXY, isAllowedDingtuProxyUrl } from './runtime-contract.mjs';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';
import { buildCleanChromeUserAgent, isGoogleAuthUrl, isNonPublicLocalUrl } from './oauth-browser-window.mjs';
import {
  WEB_LOGIN_TARGETS,
  buildWebSessionProfileScript,
  cookieMatchesOrigins,
  detectAuthorizedWebSession,
  extractAuthTokenFromRequestHeaders,
  httpRequestWithProxy,
  isUnauthenticatedLoginUrl,
  normalizeMetaMuseViewerId,
  probeMetaMuseWithFetch,
} from './oauth-account-flow.mjs';
import { buildIsolatedChromeAppLaunchSpec, findSystemChromiumBrowser } from './external-oauth-browser.mjs';

export const BROWSER_APPLICATIONS = Object.freeze([
  { appId: 'claude', name: 'Claude', officialUrl: 'https://claude.com/' },
  { appId: 'chatgpt', name: 'ChatGPT', officialUrl: 'https://chatgpt.com/' },
  { appId: 'codex', name: 'Codex', officialUrl: 'https://chatgpt.com/codex' },
  { appId: 'grok', name: 'Grok', officialUrl: 'https://grok.com/' },
  { appId: 'gemini', name: 'Gemini', officialUrl: 'https://gemini.google.com/' },
  { appId: 'metamuse', name: 'Meta Muse', officialUrl: 'https://muse.ai/', defaultAppShell: true },
  { appId: 'manus', name: 'Manus', officialUrl: 'https://manus.im/', defaultAppShell: true },
  { appId: 'antigravity', name: 'Antigravity', officialUrl: 'https://antigravity.google/' },
  { appId: 'copilot', name: 'GitHub Copilot', officialUrl: 'https://github.com/features/copilot' },
  { appId: 'windsurf', name: 'Windsurf', officialUrl: 'https://windsurf.com/' },
  { appId: 'kiro', name: 'Kiro', officialUrl: 'https://kiro.dev/' },
  { appId: 'cursor', name: 'Cursor', officialUrl: 'https://cursor.com/' },
].map(Object.freeze));

export const ALLOWED_BROWSER_APP_IDS = Object.freeze(BROWSER_APPLICATIONS.map(app => app.appId));

const entries = new Map(BROWSER_APPLICATIONS.map(app => [app.appId, app]));
const fail = (code, message) => Object.assign(new Error(message), { code });
const inputError = () => fail('BROWSER_INPUT_INVALID', '隔离浏览器参数无效。');
const safeHttps = raw => {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !isNonPublicLocalUrl(raw);
  } catch {
    return false;
  }
};
export const safeResource = raw => {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const trimmed = raw.trim();
    const url = new URL(trimmed);
    if (url.protocol === 'data:') return true;
    if (url.protocol === 'blob:') {
      const inner = trimmed.slice('blob:'.length);
      return safeHttps(inner);
    }
    return ['https:', 'wss:'].includes(url.protocol) && !url.username && !url.password && !isNonPublicLocalUrl(trimmed);
  } catch {
    return false;
  }
};
const ALLOWED_BROWSER_ENGINES = new Set(['electron', 'chrome_app']);
const ownNetworkProxyConfig = Object.freeze({ mode: 'system' });

function buildSafeTunnelProxyConfig(proxyUrl = LOCAL_PROXY.http) {
  const candidate = typeof proxyUrl === 'string' && proxyUrl.trim() ? proxyUrl.trim() : LOCAL_PROXY.http;
  if (!isAllowedDingtuProxyUrl(candidate)) {
    throw fail('LOCAL_PROXY_NOT_READY', '隔离浏览器代理地址不在允许的定途本机监听端口范围内。');
  }
  return Object.freeze({
    mode: 'fixed_servers',
    proxyRules: new URL(candidate).origin,
    proxyBypassRules: '<-loopback>',
  });
}

/** Each authenticated account/device + app + alias owns a persistent Electron
 * Session. Its OAuth windows use that same session and proxy policy. No cookies,
 * auth URLs, provider tokens, or upstream data are returned to the app renderer.
 * scopeProvider must synchronously return an opaque account/device scope.
 */
export function createIsolatedBrowserHost({
  BrowserWindow,
  session,
  isAuthenticated = () => false,
  isProxyReady = () => false,
  scopeProvider = () => null,
  legacyScopesProvider = () => [],
  slotCookieSeedProvider = null,
  profileRootDir = null,
  defaultEngineProvider = () => 'electron',
  findChromium = findSystemChromiumBrowser,
  spawnImpl = defaultSpawn,
  environmentModeProvider = () => 'safe_tunnel',
  exitRouteResolver = null,
  onAuthorizedSession = null,
  loadTimeoutMs = 12_000,
} = {}) {
  if (typeof BrowserWindow !== 'function' || typeof session?.fromPartition !== 'function'
    || typeof isAuthenticated !== 'function' || typeof isProxyReady !== 'function'
    || typeof scopeProvider !== 'function' || typeof environmentModeProvider !== 'function'
    || !Number.isSafeInteger(loadTimeoutMs) || loadTimeoutMs < 50 || loadTimeoutMs > 120_000) throw fail('BROWSER_CONFIGURATION_INVALID', '隔离浏览器配置无效。');
  const records = new Map();
  const chromeAppRecords = new Map();
  const downloadProtected = new WeakSet();
  const sessionBearerObservers = new WeakMap();
  const headerHookAttached = new WeakSet();
  let epoch = 0, currentScope = null, closeBarrier = Promise.resolve();

  function currentMode() {
    return environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
  }
  function applySessionIdentity(ses) {
    const rawUa = typeof ses.getUserAgent === 'function' ? ses.getUserAgent() : '';
    const cleanUa = buildCleanChromeUserAgent(rawUa);
    if (typeof ses.setUserAgent === 'function') {
      ses.setUserAgent(cleanUa);
    }
    if (!headerHookAttached.has(ses) && typeof ses.webRequest?.onBeforeSendHeaders === 'function') {
      headerHookAttached.add(ses);
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...(details.requestHeaders || {}) };
        headers['User-Agent'] = cleanUa;
        const observer = sessionBearerObservers.get(ses);
        if (typeof observer === 'function') {
          try { observer(details.url, headers); } catch {}
        }
        callback({ requestHeaders: headers });
      });
    }
    return { cleanUa };
  }
  function requireScope(expectedMode = currentMode()) {
    if (isAuthenticated() !== true) throw fail('AUTH_REQUIRED', '请先完成定途授权。');
    if (isTunnelEnvironmentMode(expectedMode) && isProxyReady() !== true) {
      throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 代理尚未就绪。');
    }
    const scope = scopeProvider();
    if (typeof scope !== 'string' || !scope || scope.length > 512 || /[\u0000-\u001f\u007f]/.test(scope)) throw fail('AUTH_REQUIRED', '当前账号范围尚未就绪。');
    return scope;
  }
  function active(record) {
    try {
      return record.valid && record.epoch === epoch
        && currentMode() === record.mode
        && requireScope(record.mode) === record.scope;
    } catch {
      return false;
    }
  }
  function assertActive(record) {
    if (!active(record)) throw fail('BROWSER_SESSION_ENDED', '隔离浏览器会话已结束。');
  }
  function webPreferences(ses) {
    return { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      preload: undefined, additionalArguments: [], plugins: false, experimentalFeatures: false };
  }
  function protectWindow(win, record) {
    record.windows.add(win);
    const { cleanUa } = applySessionIdentity(record.ses);
    win.webContents.setUserAgent?.(cleanUa);
    const checkNavigation = (event, raw) => {
      if (!active(record) || !safeHttps(raw)) event.preventDefault();
    };
    win.webContents.on('will-navigate', checkNavigation);
    win.webContents.on('will-redirect', checkNavigation);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (!active(record) || (!safeHttps(url) && url !== 'about:blank') || record.windows.size >= 8) return { action: 'deny' };
      return {
        action: 'allow', outlivesOpener: false,
        overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: webPreferences(record.ses) },
        createWindow(options) {
          assertActive(record);
          const child = new BrowserWindow({ ...options, autoHideMenuBar: true, webPreferences: webPreferences(record.ses) });
          protectWindow(child, record);
          return child.webContents;
        },
      };
    });
    win.on('closed', () => { record.windows.delete(win); if (record.main === win) record.main = null; });
  }
  function configureSession(record) {
    const ses = record.ses;
    applySessionIdentity(ses);
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    if (!downloadProtected.has(ses)) {
      ses.on('will-download', event => event.preventDefault());
      downloadProtected.add(ses);
    }
    ses.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !active(record) || !safeResource(details.url) });
    });
    const targetProxy = isTunnelEnvironmentMode(record.mode)
      ? buildSafeTunnelProxyConfig(record.proxyUrl || LOCAL_PROXY.http)
      : ownNetworkProxyConfig;
    return (async () => {
      try {
        await ses.setProxy({ ...targetProxy });
        await ses.closeAllConnections();
      } catch (err) {
        record.valid = false;
        if (err?.code === 'LOCAL_PROXY_NOT_READY') throw err;
        throw fail('BROWSER_PROXY_FAILED', '隔离浏览器代理准备失败。');
      }
      assertActive(record);
    })();
  }
  async function clearSessionPartitionState(ses, targetHosts = null) {
    if (!ses) return;
    const expandedHosts = Array.isArray(targetHosts) && targetHosts.length > 0
      ? new Set(targetHosts.map(h => String(h || '').toLowerCase()).filter(Boolean))
      : null;
    if (expandedHosts && (expandedHosts.has('claude.ai') || expandedHosts.has('claude.com'))) {
      expandedHosts.add('claude.ai');
      expandedHosts.add('claude.com');
      expandedHosts.add('anthropic.com');
    }
    const hostList = expandedHosts ? [...expandedHosts] : null;
    try { await ses.clearStorageData?.(); } catch {}
    if (hostList) {
      for (const h of hostList) {
        try {
          await ses.clearStorageData?.({
            origin: `https://${h}`,
            storages: ['cookies', 'localstorage', 'indexdb', 'websql', 'serviceworkers', 'cachestorage', 'filesystem'],
          });
        } catch {}
      }
    }
    try { await ses.clearCache?.(); } catch {}
    try { await ses.clearAuthCache?.(); } catch {}
    if (typeof ses?.cookies?.get === 'function' && typeof ses?.cookies?.remove === 'function') {
      try {
        const currentCookies = await ses.cookies.get({});
        for (const c of Array.isArray(currentCookies) ? currentCookies : []) {
          if (!c?.name) continue;
          const cleanHost = String(c.domain || '').replace(/^\./, '').toLowerCase();
          if (hostList && hostList.length > 0 && cleanHost) {
            const matched = hostList.some(h => cleanHost === h || h.endsWith(`.${cleanHost}`) || cleanHost.endsWith(`.${h}`));
            if (!matched) continue;
          }
          const host = cleanHost || hostList?.[0] || 'claude.ai';
          const scheme = c.secure === false ? 'http' : 'https';
          const cPath = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
          try { await ses.cookies.remove(`${scheme}://${host}${cPath}`, c.name); } catch {}
        }
      } catch {}
    }
    try { await ses.flushStorageData?.(); } catch {}
  }

  function hasSeedCookies(seed) {
    if (!seed || typeof seed !== 'object') return false;
    return Boolean(
      (Array.isArray(seed.capturedCookies) && seed.capturedCookies.length > 0)
      || (typeof seed.cookieHeader === 'string' && seed.cookieHeader.trim())
      || (seed.cookieName && typeof seed.cookieValue === 'string' && seed.cookieValue.trim()),
    );
  }

  function cookiesConflictWithSeed(existingCookies = [], seed = null, detectedExisting = null) {
    if (!Array.isArray(existingCookies) || existingCookies.length === 0 || !hasSeedCookies(seed)) return false;
    const expectedMap = new Map();
    if (Array.isArray(seed.capturedCookies)) {
      for (const c of seed.capturedCookies) {
        if (c?.name && typeof c.value === 'string' && c.value) {
          expectedMap.set(c.name, c.value);
        }
      }
    }
    if (seed.cookieName && typeof seed.cookieValue === 'string' && seed.cookieValue) {
      expectedMap.set(seed.cookieName, seed.cookieValue);
    }
    if (typeof seed.cookieHeader === 'string' && seed.cookieHeader.trim()) {
      for (const part of seed.cookieHeader.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const n = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (n && v && !expectedMap.has(n)) expectedMap.set(n, v);
      }
    }
    if (expectedMap.size === 0) return false;
    for (const c of existingCookies) {
      if (!c?.name || typeof c.value !== 'string') continue;
      if (expectedMap.has(c.name) && expectedMap.get(c.name) !== c.value) {
        return true;
      }
    }
    if (detectedExisting?.cookieName && expectedMap.has(detectedExisting.cookieName)) {
      return expectedMap.get(detectedExisting.cookieName) !== detectedExisting.cookieValue;
    }
    return false;
  }

  async function migrateOrSeedSessionCookies(ses, { appId, partitionSlot, scope, officialUrl, hasOpenWindow = false }) {
    const normalizedApp = appId === 'gemini' ? 'gemini-web' : appId;
    const targetOrigins = WEB_LOGIN_TARGETS[normalizedApp]?.origins || (officialUrl ? [new URL(officialUrl).origin] : []);
    const targetHosts = targetOrigins.map(o => { try { return new URL(o).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean);
    const seedResult = { seededCookies: false, localStorageSeed: null, targetOrigins, targetHosts };
    if (typeof ses?.cookies?.get !== 'function' || typeof ses?.cookies?.set !== 'function') return seedResult;
    try {
      const existing = await ses.cookies.get({});
      const detectedExisting = detectAuthorizedWebSession({ appId, cookies: existing });
      let alreadyHasSessionCookie = Boolean(detectedExisting);

      const matchesTargetHost = domain => {
        const clean = String(domain || '').replace(/^\./, '').toLowerCase();
        if (!clean) return false;
        return targetHosts.some(h => clean === h || h.endsWith(`.${clean}`) || clean.endsWith(`.${h}`));
      };

      const rawSeedRes = typeof slotCookieSeedProvider === 'function'
        ? await Promise.resolve(slotCookieSeedProvider({ appId, alias: partitionSlot })).catch(() => null)
        : null;
      const slotState = rawSeedRes && typeof rawSeedRes === 'object' ? (rawSeedRes.slotState || null) : null;
      const seed = (rawSeedRes && typeof rawSeedRes === 'object' && Object.prototype.hasOwnProperty.call(rawSeedRes, 'seed'))
        ? rawSeedRes.seed
        : rawSeedRes;

      if (slotState === 'empty_registered' && !hasOpenWindow) {
        if (existing.length > 0) {
          await clearSessionPartitionState(ses, targetHosts);
        }
        return seedResult;
      }

      if (alreadyHasSessionCookie && hasSeedCookies(seed) && cookiesConflictWithSeed(existing, seed, detectedExisting)) {
        await clearSessionPartitionState(ses, targetHosts);
        alreadyHasSessionCookie = false;
      }

      // 1. One-time migration from legacy device-scoped partitions belonging to this same Dingtu user
      if (!alreadyHasSessionCookie && !hasSeedCookies(seed) && slotState !== 'empty_registered') {
        const legacyScopes = typeof legacyScopesProvider === 'function'
          ? (Array.isArray(legacyScopesProvider()) ? legacyScopesProvider() : [])
          : [];
        for (const legacyScope of legacyScopes) {
          if (!legacyScope || legacyScope === scope) continue;
          try {
            const legacyHash = createHash('sha256').update(JSON.stringify([legacyScope, appId, partitionSlot])).digest('hex');
            const legacySes = session.fromPartition('persist:dingtu-browser-' + legacyHash);
            if (typeof legacySes?.cookies?.get !== 'function') continue;
            const legacyCookies = await legacySes.cookies.get({});
            if (!detectAuthorizedWebSession({ appId, cookies: legacyCookies })) continue;
            let copied = 0;
            for (const c of legacyCookies) {
              if (!c?.name || typeof c.value !== 'string' || !matchesTargetHost(c.domain)) continue;
              const host = String(c.domain).replace(/^\./, '');
              const cookieUrl = `https://${host}${c.path && c.path.startsWith('/') ? c.path : '/'}`;
              try {
                await ses.cookies.set({
                  url: cookieUrl,
                  name: c.name,
                  value: c.value,
                  ...(String(c.domain).startsWith('.') ? { domain: c.domain } : {}),
                  path: c.path || '/',
                  secure: c.secure !== false,
                  httpOnly: Boolean(c.httpOnly),
                  ...(Number.isFinite(c.expirationDate) ? { expirationDate: c.expirationDate } : {}),
                  ...(c.sameSite ? { sameSite: c.sameSite } : {}),
                });
                copied += 1;
              } catch {}
            }
            if (copied > 0) {
              seedResult.seededCookies = true;
              return seedResult;
            }
          } catch {}
        }
      }

      // 2. Seed from encrypted DPAPI workbench-accounts vault if slot holds cookies
      if (seed) {
        const primaryOrigin = targetOrigins[0] || (officialUrl ? new URL(officialUrl).origin : null);
        if (seed?.localStorageSeed && typeof seed.localStorageSeed === 'object' && Object.keys(seed.localStorageSeed).length > 0) {
          seedResult.localStorageSeed = seed.localStorageSeed;
        }
        if (!alreadyHasSessionCookie && seed && primaryOrigin) {
          let seeded = 0;
          if (Array.isArray(seed.capturedCookies) && seed.capturedCookies.length > 0) {
            for (const c of seed.capturedCookies) {
              if (!c?.name || typeof c.value !== 'string') continue;
              const rawDomain = typeof c.domain === 'string' && c.domain.trim() ? c.domain.trim() : '';
              if (rawDomain && !matchesTargetHost(rawDomain)) continue;
              const host = rawDomain ? rawDomain.replace(/^\./, '') : new URL(primaryOrigin).hostname;
              const cookiePath = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
              const cookieUrl = `https://${host}${cookiePath}`;
              try {
                await ses.cookies.set({
                  url: cookieUrl,
                  name: c.name,
                  value: c.value,
                  ...(!c.name.startsWith('__Host-') && rawDomain.startsWith('.') ? { domain: rawDomain } : {}),
                  path: cookiePath,
                  secure: c.secure !== false,
                  httpOnly: Boolean(c.httpOnly),
                  ...(Number.isFinite(c.expirationDate) ? { expirationDate: c.expirationDate } : {}),
                  ...(typeof c.sameSite === 'string' && c.sameSite ? { sameSite: c.sameSite } : {}),
                });
                seeded += 1;
              } catch {
                try {
                  await ses.cookies.set({ url: `${primaryOrigin}/`, name: c.name, value: c.value, path: '/', secure: true });
                  seeded += 1;
                } catch {}
              }
            }
          }
          if (seeded === 0) {
            const pairs = [];
            if (typeof seed.cookieHeader === 'string' && seed.cookieHeader.trim()) {
              for (const part of seed.cookieHeader.split(';')) {
                const eq = part.indexOf('=');
                if (eq <= 0) continue;
                const name = part.slice(0, eq).trim();
                const value = part.slice(eq + 1).trim();
                if (name && value) pairs.push([name, value]);
              }
            }
            if (seed.cookieName && seed.cookieValue && !pairs.some(([n]) => n === seed.cookieName)) {
              pairs.unshift([seed.cookieName, seed.cookieValue]);
            }
            const primaryHost = new URL(primaryOrigin).hostname;
            for (const [name, value] of pairs) {
              try {
                await ses.cookies.set({
                  url: `${primaryOrigin}/`,
                  name,
                  value,
                  domain: name.startsWith('__Host-') ? undefined : `.${primaryHost.replace(/^www\./, '')}`,
                  path: '/',
                  secure: true,
                  httpOnly: true,
                });
                seeded += 1;
              } catch {
                try {
                  await ses.cookies.set({ url: `${primaryOrigin}/`, name, value, path: '/', secure: true });
                  seeded += 1;
                } catch {}
              }
            }
          }
          if (seeded > 0) seedResult.seededCookies = true;
        }
      }
    } catch {}
    return seedResult;
  }
  function cleanupRecordObservers(record) {
    if (!record) return;
    if (record.captureCleanups instanceof Set) {
      for (const fn of [...record.captureCleanups]) {
        try { fn(); } catch {}
      }
      record.captureCleanups.clear();
    }
    try { sessionBearerObservers.delete(record.ses); } catch {}
  }

  function normalizePartitionSlot(rawSlot, appId) {
    const clean = typeof rawSlot === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(rawSlot) ? rawSlot : 'main';
    return (clean === 'default' || clean === `${appId}-main` || clean === `${appId}-default`) ? 'main' : clean;
  }
  async function closeAll() {
    ++epoch;
    const pending = [];
    for (const record of records.values()) {
      record.valid = false;
      cleanupRecordObservers(record);
      for (const win of [...record.windows]) { try { win.webContents.stop(); win.destroy(); } catch {} }
      try { pending.push(record.ses.closeAllConnections()); } catch {}
    }
    records.clear();
    for (const ext of chromeAppRecords.values()) {
      ext.valid = false;
      try { if (ext.child && !ext.exited) ext.child.kill(); } catch {}
    }
    chromeAppRecords.clear();
    currentScope = null;
    const previous = closeBarrier;
    closeBarrier = Promise.allSettled([previous, ...pending]).then(() => {});
    await closeBarrier;
  }
  async function closeInstance(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['appId', 'instanceId'].includes(key))
      || !entries.has(input.appId)
      || typeof input.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.instanceId)) throw inputError();
    let closed = false;
    for (const [key, record] of records.entries()) {
      if (record.appId === input.appId && record.instanceId === input.instanceId) {
        record.valid = false;
        cleanupRecordObservers(record);
        records.delete(key);
        for (const win of [...record.windows]) { try { win.webContents.stop(); win.destroy(); } catch {} }
        try { await record.ses.closeAllConnections(); } catch {}
        closed = true;
      }
    }
    for (const [key, ext] of chromeAppRecords.entries()) {
      if (ext.appId === input.appId && ext.instanceId === input.instanceId) {
        ext.valid = false;
        chromeAppRecords.delete(key);
        try { if (ext.child && !ext.exited) ext.child.kill(); } catch {}
        closed = true;
      }
    }
    return { appId: input.appId, instanceId: input.instanceId, status: closed ? 'closed' : 'not_found' };
  }

  async function purgeSlot({ appId, accountSlot, extraSlots = [] } = {}) {
    const rawApp = appId === 'gemini-web' ? 'gemini' : appId;
    if (typeof rawApp !== 'string' || !entries.has(rawApp)) {
      return { purged: false, reason: 'UNSUPPORTED_APP' };
    }
    const candidateSlots = [accountSlot, ...(Array.isArray(extraSlots) ? extraSlots : [])]
      .filter(s => typeof s === 'string' && s.trim())
      .map(s => s.trim());
    const targetSlots = new Set(candidateSlots.map(s => normalizePartitionSlot(s, rawApp)));
    if (targetSlots.size === 0) {
      return { purged: false, reason: 'NO_SLOTS' };
    }
    for (const [key, record] of [...records.entries()]) {
      if (record.appId !== rawApp) continue;
      const recSlot = record.partitionSlot || normalizePartitionSlot(record.instanceId, rawApp);
      if (!targetSlots.has(recSlot) && !candidateSlots.includes(record.instanceId)) continue;
      record.valid = false;
      cleanupRecordObservers(record);
      records.delete(key);
      for (const win of [...record.windows]) {
        try { win.webContents?.stop?.(); win.destroy?.(); } catch {}
      }
      try { await record.ses?.closeAllConnections?.(); } catch {}
    }
    for (const [key, ext] of [...chromeAppRecords.entries()]) {
      if (ext.appId !== rawApp) continue;
      const extSlot = ext.partitionSlot || normalizePartitionSlot(ext.instanceId, rawApp);
      if (!targetSlots.has(extSlot) && !candidateSlots.includes(ext.instanceId)) continue;
      ext.valid = false;
      chromeAppRecords.delete(key);
      try { if (ext.child && !ext.exited) ext.child.kill(); } catch {}
    }
    const scopes = new Set();
    try {
      const cur = scopeProvider?.();
      if (typeof cur === 'string' && cur.trim()) scopes.add(cur.trim());
    } catch {}
    if (typeof legacyScopesProvider === 'function') {
      try {
        const legacyList = legacyScopesProvider();
        for (const ls of Array.isArray(legacyList) ? legacyList : []) {
          if (typeof ls === 'string' && ls.trim()) scopes.add(ls.trim());
        }
      } catch {}
    }
    const trimmedRoot = typeof profileRootDir === 'string' && profileRootDir.trim() ? profileRootDir.trim() : null;
    for (const s of scopes) {
      for (const slot of targetSlots) {
        const partitionHash = createHash('sha256').update(JSON.stringify([s, rawApp, slot])).digest('hex');
        const partitionName = 'dingtu-browser-' + partitionHash;
        try {
          const ses = session.fromPartition('persist:' + partitionName);
          await clearSessionPartitionState(ses);
        } catch {}
        if (trimmedRoot) {
          try { rmSync(path.join(trimmedRoot, 'Partitions', partitionName), { recursive: true, force: true }); } catch {}
          try { rmSync(path.join(trimmedRoot, 'chrome-app-profiles', partitionHash.slice(0, 32)), { recursive: true, force: true }); } catch {}
        }
      }
    }
    return { purged: true, appId: rawApp, slots: [...targetSlots] };
  }
  function list() {
    const items = [];
    for (const record of records.values()) {
      if (!record.valid || !record.main || record.main.isDestroyed()) continue;
      items.push({
        appId: record.appId,
        name: record.appName,
        instanceId: record.instanceId,
        appShell: record.appShell,
        engine: 'electron',
        mode: record.mode,
        status: 'opened',
      });
    }
    for (const ext of chromeAppRecords.values()) {
      if (!ext.valid || ext.exited) continue;
      items.push({
        appId: ext.appId,
        name: ext.appName,
        instanceId: ext.instanceId,
        appShell: true,
        engine: 'chrome_app',
        browser: ext.browser,
        mode: ext.mode,
        status: 'opened',
      });
    }
    return Object.freeze(items);
  }
  async function open(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['appId', 'instanceId', 'accountSlot', 'appShell', 'engine', 'proxyUrl', 'exitGeo'].includes(key))
      || !entries.has(input.appId) || typeof input.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.instanceId)
      || (input.accountSlot !== undefined && (typeof input.accountSlot !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.accountSlot)))
      || (input.appShell !== undefined && typeof input.appShell !== 'boolean')
      || (input.engine !== undefined && !ALLOWED_BROWSER_ENGINES.has(input.engine))) throw inputError();
    const mode = currentMode();
    const scope = requireScope(mode);
    if (currentScope !== null && currentScope !== scope) await closeAll();
    const startedEpoch = epoch;
    await closeBarrier;
    if (startedEpoch !== epoch || currentMode() !== mode || requireScope(mode) !== scope) throw fail('BROWSER_SESSION_ENDED', '隔离浏览器会话已结束。');
    currentScope = scope;
    const entry = entries.get(input.appId);
    const appShell = input.appShell !== undefined ? input.appShell : Boolean(entry.defaultAppShell);
    const configuredDefault = typeof defaultEngineProvider === 'function' ? defaultEngineProvider() : 'electron';
    const effectiveEngine = input.engine || (ALLOWED_BROWSER_ENGINES.has(configuredDefault) ? configuredDefault : 'electron');
    // Canonicalize default aliases so 'default', 'main', and '<appId>-main'
    // share the exact same persistent login partition.
    const partitionSlot = normalizePartitionSlot(input.accountSlot || input.instanceId, input.appId);
    const resolvedRoute = (input.proxyUrl === undefined && typeof exitRouteResolver === 'function')
      ? await Promise.resolve(exitRouteResolver({ appId: input.appId, instanceId: input.instanceId, alias: partitionSlot }))
      : null;
    const tunnelActive = isTunnelEnvironmentMode(mode);
    const targetProxyUrl = tunnelActive
      ? (input.proxyUrl || resolvedRoute?.proxyUrl || LOCAL_PROXY.http)
      : null;
    if (tunnelActive && targetProxyUrl && !isAllowedDingtuProxyUrl(targetProxyUrl)) {
      throw fail('LOCAL_PROXY_NOT_READY', '隔离浏览器代理地址不在允许的定途本机监听端口范围内。');
    }
    const targetExitGeo = null;
    const partitionHash = createHash('sha256').update(JSON.stringify([scope, input.appId, partitionSlot])).digest('hex');

    if (effectiveEngine === 'chrome_app') {
      const extKey = `${mode}:${partitionHash}`;
      const existingExt = chromeAppRecords.get(extKey);
      if (existingExt && existingExt.valid && !existingExt.exited && existingExt.proxyUrl === targetProxyUrl) {
        return {
          appId: input.appId,
          instanceId: input.instanceId,
          engine: 'chrome_app',
          browser: existingExt.browser,
          ...(input.appShell !== undefined ? { appShell } : {}),
          status: 'opened',
        };
      }
      if (existingExt && existingExt.valid && !existingExt.exited && existingExt.proxyUrl !== targetProxyUrl) {
        try { existingExt.child?.kill?.(); } catch {}
        existingExt.valid = false;
        chromeAppRecords.delete(extKey);
      }
      if (records.size + chromeAppRecords.size >= 16) throw fail('BROWSER_LIMIT_REACHED', '打开的隔离浏览器实例已达到上限。');
      const detected = findChromium();
      if (!detected) {
        throw fail('BROWSER_OPEN_FAILED', '未在本机检测到 Chrome 或 Edge 浏览器，请安装 Chrome/Edge 或改用内置安全容器。');
      }
      const rootDir = (typeof profileRootDir === 'string' && profileRootDir.trim())
        ? profileRootDir.trim()
        : path.join(process.env.LOCALAPPDATA || process.env.TMPDIR || process.cwd(), 'dingtu-chrome-profiles');
      const userDataDir = path.join(rootDir, 'chrome-app-profiles', partitionHash.slice(0, 32));
      try { mkdirSync(userDataDir, { recursive: true }); } catch {}
      const launchSpec = buildIsolatedChromeAppLaunchSpec({
        url: entry.officialUrl,
        userDataDir,
        environmentMode: mode,
        proxyReady: isProxyReady() === true,
        proxyUrl: targetProxyUrl,
      });
      let child;
      try {
        child = spawnImpl(detected.executablePath, [...launchSpec.args], {
          shell: false,
          windowsHide: false,
          stdio: 'ignore',
          env: launchSpec.env,
        });
      } catch {
        throw fail('BROWSER_OPEN_FAILED', '无法启动隔离 Chrome/Edge 应用窗口。');
      }
      const extRecord = {
        scope,
        epoch,
        mode,
        appId: input.appId,
        appName: entry.name,
        instanceId: input.instanceId,
        partitionSlot,
        browser: detected.browser,
        userDataDir,
        proxyUrl: targetProxyUrl,
        child,
        valid: true,
        exited: false,
      };
      chromeAppRecords.set(extKey, extRecord);
      child?.once?.('exit', () => {
        extRecord.exited = true;
        extRecord.valid = false;
        if (chromeAppRecords.get(extKey) === extRecord) chromeAppRecords.delete(extKey);
      });
      child?.once?.('error', () => {
        extRecord.exited = true;
        extRecord.valid = false;
        if (chromeAppRecords.get(extKey) === extRecord) chromeAppRecords.delete(extKey);
      });
      return {
        appId: input.appId,
        instanceId: input.instanceId,
        engine: 'chrome_app',
        browser: detected.browser,
        ...(input.appShell !== undefined ? { appShell } : {}),
        status: 'opened',
      };
    }

    const recordKey = `${mode}:${partitionHash}`;
    let record = records.get(recordKey);
    if (!record) {
      if (records.size + chromeAppRecords.size >= 16) throw fail('BROWSER_LIMIT_REACHED', '打开的隔离浏览器实例已达到上限。');
      const partitionName = 'dingtu-browser-' + partitionHash;
      record = {
        scope, epoch, mode, appId: input.appId, appName: entry.name, instanceId: input.instanceId, partitionSlot, appShell,
        proxyUrl: targetProxyUrl, exitGeo: targetExitGeo,
        valid: true, ses: session.fromPartition('persist:' + partitionName),
        windows: new Set(), captureCleanups: new Set(), main: null, pending: null,
        lastCapturedDigest: null, lastProbedCookieDigest: null, lastProfileCaptured: false, lastProbedUrl: null,
        observedBearerToken: null, pendingLocalStorageSeed: null, localStorageSeedApplied: false,
      };
      records.set(recordKey, record);
      record.ready = configureSession(record);
    } else if (record.proxyUrl !== targetProxyUrl || Boolean(targetExitGeo) !== Boolean(record.exitGeo)
      || (targetExitGeo && record.exitGeo && (targetExitGeo.timezone !== record.exitGeo.timezone || targetExitGeo.locale !== record.exitGeo.locale))) {
      record.proxyUrl = targetProxyUrl;
      record.exitGeo = targetExitGeo;
      record.ready = configureSession(record);
    }
    try { await record.ready; } catch (error) { if (records.get(recordKey) === record) records.delete(recordKey); throw error; }
    assertActive(record);
    const hasOpenWindow = Boolean(record.main && !record.main.isDestroyed?.());
    const seedInfo = await migrateOrSeedSessionCookies(record.ses, {
      appId: input.appId,
      partitionSlot,
      scope,
      officialUrl: entry.officialUrl,
      hasOpenWindow,
    });
    if (seedInfo?.localStorageSeed && !record.localStorageSeedApplied) {
      record.pendingLocalStorageSeed = {
        entries: seedInfo.localStorageSeed,
        targetHosts: seedInfo.targetHosts || [],
      };
    }
    assertActive(record);
    applySessionIdentity(record.ses);
    const result = {
      appId: input.appId,
      instanceId: input.instanceId,
      ...(input.appShell !== undefined ? { appShell } : {}),
      engine: 'electron',
      status: 'opened',
    };
    if (record.pending) { await record.pending; assertActive(record); return result; }
    if (record.main && !record.main.isDestroyed()) { record.main.show(); record.main.focus(); return result; }
    const titlePrefix = mode === 'own_network'
      ? '定途 [自有网络]'
      : (appShell ? '定途容器' : '定途');
    const steadyTitle = `${titlePrefix} · ${entry.name} · ${input.instanceId}`;
    const loadingTitle = `${titlePrefix} · ${entry.name}（正在加载…）`;
    const win = new BrowserWindow({
      width: appShell ? 1280 : 1200,
      height: appShell ? 880 : 860,
      minWidth: 640,
      minHeight: 480,
      show: false,
      autoHideMenuBar: appShell,
      title: steadyTitle,
      webPreferences: webPreferences(record.ses),
    });
    function loadWithDeadline(targetUrl, timeoutMs = loadTimeoutMs) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let committed = false;
        let timer = null;
        const cleanup = () => {
          if (timer !== null) { clearTimeout(timer); timer = null; }
          win.webContents.removeListener?.('dom-ready', onDomReady);
          win.webContents.removeListener?.('did-navigate', onCommit);
        };
        const finishOk = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const finishErr = err => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const onCommit = () => {
          committed = true;
          if (!win.isDestroyed?.()) win.setTitle?.(steadyTitle);
        };
        const onDomReady = () => {
          if (!win.isDestroyed?.()) win.setTitle?.(steadyTitle);
          finishOk();
        };
        win.webContents.once?.('did-navigate', onCommit);
        win.webContents.once?.('dom-ready', onDomReady);
        timer = setTimeout(() => {
          if (committed) finishOk();
          else finishErr(fail('BROWSER_LOAD_FAILED', '容器连接目标站点超时。'));
        }, timeoutMs);
        Promise.resolve().then(() => win.loadURL(targetUrl)).then(finishOk, finishErr);
      });
    }
    async function applyPendingLocalStorageSeed(targetWin) {
      const pendingSeed = record.pendingLocalStorageSeed;
      if (!pendingSeed || record.localStorageSeedApplied || targetWin.isDestroyed?.() || !active(record)) return;
      if (typeof targetWin.webContents?.executeJavaScript !== 'function') return;
      const currentUrl = typeof targetWin.webContents?.getURL === 'function' ? targetWin.webContents.getURL() : '';
      let host = '';
      try { host = new URL(currentUrl).hostname.toLowerCase(); } catch { host = ''; }
      if (!host || !cookieMatchesOrigins(host, pendingSeed.targetHosts || [])) return;
      record.localStorageSeedApplied = true;
      record.pendingLocalStorageSeed = null;
      const entriesJson = JSON.stringify(pendingSeed.entries);
      try {
        const seededCount = await targetWin.webContents.executeJavaScript(`(() => {
          try {
            const entries = ${entriesJson};
            let written = 0;
            for (const [k, v] of Object.entries(entries)) {
              if (typeof k !== 'string' || typeof v !== 'string') continue;
              if (localStorage.getItem(k) === null) {
                localStorage.setItem(k, v);
                written += 1;
              }
            }
            return written;
          } catch { return 0; }
        })()`, true);
        if (seededCount > 0 && !targetWin.isDestroyed?.() && typeof targetWin.webContents?.reload === 'function') {
          targetWin.webContents.reload();
        }
      } catch {}
    }

    function attachSessionCaptureObserver(targetWin) {
      const webCaptureApps = new Set(['manus', 'metamuse', 'chatgpt', 'claude', 'grok', 'gemini']);
      if (typeof onAuthorizedSession !== 'function' || !webCaptureApps.has(record.appId) || typeof record.ses?.cookies?.get !== 'function') {
        return;
      }
      const normalizedCaptureApp = record.appId === 'gemini' ? 'gemini-web' : record.appId;
      const captureOrigins = WEB_LOGIN_TARGETS[normalizedCaptureApp]?.origins || [];
      const captureHosts = captureOrigins
        .map(o => { try { return new URL(o).hostname.toLowerCase(); } catch { return ''; } })
        .filter(Boolean);
      const urlOnCaptureHost = rawUrl => {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
        try {
          const h = new URL(rawUrl.trim()).hostname.toLowerCase();
          return captureHosts.length ? cookieMatchesOrigins(h, captureHosts) : true;
        } catch {
          return false;
        }
      };

      sessionBearerObservers.set(record.ses, (reqUrl, reqHeaders) => {
        if (!active(record) || !urlOnCaptureHost(reqUrl)) return;
        const tok = extractAuthTokenFromRequestHeaders(reqHeaders);
        if (tok) record.observedBearerToken = tok;
      });

      let captureTimer = null;
      let probing = false;
      const probe = async ({ fromNavigation = false } = {}) => {
        if (probing || !active(record) || targetWin.isDestroyed?.()) return;
        probing = true;
        try {
          if (record.pendingLocalStorageSeed && !record.localStorageSeedApplied) {
            await applyPendingLocalStorageSeed(targetWin);
          }
          const allCookies = await record.ses.cookies.get({});
          const currentUrl = typeof targetWin.webContents?.getURL === 'function' ? targetWin.webContents.getURL() : '';
          const onLoginPage = isUnauthenticatedLoginUrl(currentUrl);
          const onTargetHost = !currentUrl || urlOnCaptureHost(currentUrl);
          const observedBearerToken = record.observedBearerToken || null;
          const preCheck = detectAuthorizedWebSession({
            appId: record.appId,
            cookies: allCookies,
            currentUrl,
            observedBearerToken,
          });
          if (!preCheck && !observedBearerToken && (onLoginPage || !onTargetHost)) return;
          // Avoid injecting profile JS / fetching `/api/bootstrap` & `/usage` every 3s once this
          // session digest has already been probed & captured. Only re-probe when digest changes
          // or when an explicit navigation occurs while profile metadata is still incomplete.
          const preDigest = preCheck?.digest || null;
          const sameCookie = Boolean(preDigest && preDigest === record.lastProbedCookieDigest);
          if (sameCookie) {
            if (record.lastProfileCaptured) return;
            if (!fromNavigation || currentUrl === record.lastProbedUrl) return;
          }
          if (preDigest) record.lastProbedCookieDigest = preDigest;
          record.lastProbedUrl = currentUrl;
          let profile = null;
          if (onTargetHost && typeof targetWin.webContents?.executeJavaScript === 'function' && currentUrl && !currentUrl.startsWith('about:')) {
            try {
              const probeTimeoutMs = record.appId === 'metamuse' ? 4500 : 1800;
              profile = await Promise.race([
                targetWin.webContents.executeJavaScript(buildWebSessionProfileScript(record.appId), true),
                new Promise(r => setTimeout(() => r(null), probeTimeoutMs)),
              ]);
            } catch {}
          }
          const rawProfile = profile && typeof profile === 'object' ? profile : null;
          const profileEmail = typeof profile === 'string' ? profile.trim() : (rawProfile?.email || null);
          const detected = detectAuthorizedWebSession({
            appId: record.appId,
            cookies: allCookies,
            currentUrl,
            pageEmail: profileEmail || null,
            observedBearerToken,
            pageAuth: rawProfile,
          });
          if (!detected) return;
          const resolvedViewerId = detected.viewerId || normalizeMetaMuseViewerId(rawProfile?.viewerId) || null;
          record.lastProbedCookieDigest = detected.digest;
          if (record.appId === 'metamuse') {
            if (rawProfile?.usageData) record.lastProfileCaptured = true;
          } else if (profileEmail || rawProfile?.usageData || rawProfile?.sessionVerified || detected.accessToken) {
            record.lastProfileCaptured = true;
          }
          const captureKey = `${detected.digest}:${detected.email || ''}:${resolvedViewerId || ''}:${rawProfile?.plan || ''}:${rawProfile?.usageData ? '1' : '0'}`;
          if (captureKey === record.lastCapturedDigest) return;
          record.lastCapturedDigest = captureKey;
          const localStorageSeed = rawProfile?.storageSeed && typeof rawProfile.storageSeed === 'object' && Object.keys(rawProfile.storageSeed).length
            ? rawProfile.storageSeed
            : null;
          const capturedCookies = Array.isArray(detected.capturedCookies) ? detected.capturedCookies : [];
          await onAuthorizedSession({
            appId: detected.appId,
            alias: partitionSlot,
            email: detected.email || profileEmail || null,
            viewerId: resolvedViewerId,
            label: detected.email || profileEmail || detected.label,
            plan: rawProfile?.plan || null,
            usageData: rawProfile?.usageData || null,
            cookieName: detected.cookieName,
            cookieValue: detected.cookieValue,
            cookieHeader: detected.cookieHeader,
            accessToken: detected.accessToken || rawProfile?.accessToken || null,
            refreshToken: rawProfile?.refreshToken || null,
            capturedCookies,
            localStorageSeed,
            authSource: detected.authSource || 'cookie',
            extraMeta: {
              cookieHeader: detected.cookieHeader,
              ...(resolvedViewerId ? { viewerId: resolvedViewerId } : {}),
              ...(capturedCookies.length ? { capturedCookies } : {}),
              ...(localStorageSeed ? { localStorageSeed } : {}),
              authSource: detected.authSource || 'cookie',
              capturedFrom: 'isolated-container',
            },
          });
        } catch {} finally {
          probing = false;
        }
      };
      const onNav = () => { void probe({ fromNavigation: true }); };
      targetWin.webContents.on?.('did-navigate', onNav);
      targetWin.webContents.on?.('did-finish-load', onNav);
      targetWin.webContents.on?.('did-navigate-in-page', onNav);
      captureTimer = setInterval(() => { void probe({ fromNavigation: false }); }, 3000);
      captureTimer.unref?.();
      const cleanupObserver = () => {
        if (captureTimer) { clearInterval(captureTimer); captureTimer = null; }
        targetWin.webContents?.removeListener?.('did-navigate', onNav);
        targetWin.webContents?.removeListener?.('did-finish-load', onNav);
        targetWin.webContents?.removeListener?.('did-navigate-in-page', onNav);
      };
      record.captureCleanups?.add?.(cleanupObserver);
      targetWin.on?.('closed', () => {
        record.captureCleanups?.delete?.(cleanupObserver);
        cleanupObserver();
      });
    }
    record.main = win; protectWindow(win, record);
    attachSessionCaptureObserver(win);
    record.pending = (async () => {
      try {
        if (!win.isDestroyed?.()) {
          win.setTitle?.(loadingTitle);
          win.show();
          win.focus?.();
        }
        await loadWithDeadline(entry.officialUrl, loadTimeoutMs); assertActive(record);
        await applyPendingLocalStorageSeed(win);
        if (!win.isDestroyed?.()) win.setTitle?.(steadyTitle);
      } catch (error) {
        try { win.webContents.stop(); win.destroy(); } catch {}
        if (error?.code === 'BROWSER_SESSION_ENDED') throw error;
        throw fail('BROWSER_LOAD_FAILED', '隔离浏览器加载失败，请检查定途连接。');
      }
    })();
    try { await record.pending; } finally { record.pending = null; }
    return result;
  }

  async function probeAccountSession(input = {}) {
    const rawApp = input?.appId === 'gemini-web' ? 'gemini' : input?.appId;
    if (!rawApp || !entries.has(rawApp)) return null;
    let scope;
    const mode = currentMode();
    try {
      scope = requireScope(mode);
    } catch {
      return null;
    }
    const rawInstanceId = typeof input?.instanceId === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(input.instanceId)
      ? input.instanceId
      : 'main';
    const partitionSlot = (
      rawInstanceId === 'default'
      || rawInstanceId === `${rawApp}-main`
      || rawInstanceId === `${rawApp}-default`
    ) ? 'main' : rawInstanceId;
    const partitionHash = createHash('sha256').update(JSON.stringify([scope, rawApp, partitionSlot])).digest('hex');
    const recordKey = `${mode}:${partitionHash}`;
    const openRecord = records.get(recordKey);

    if (openRecord?.valid && openRecord.main && !openRecord.main.isDestroyed() && typeof openRecord.main.webContents?.executeJavaScript === 'function') {
      try {
        const allCookies = typeof openRecord.ses?.cookies?.get === 'function' ? await openRecord.ses.cookies.get({}) : [];
        const currentUrl = typeof openRecord.main.webContents.getURL === 'function' ? openRecord.main.webContents.getURL() : '';
        const liveProbeTimeoutMs = rawApp === 'metamuse' ? 4500 : 2200;
        const profile = await Promise.race([
          openRecord.main.webContents.executeJavaScript(buildWebSessionProfileScript(rawApp), true),
          new Promise(r => setTimeout(() => r(null), liveProbeTimeoutMs)),
        ]);
        const safeProfile = profile && typeof profile === 'object' ? profile : null;
        const detected = detectAuthorizedWebSession({
          appId: rawApp,
          cookies: allCookies,
          currentUrl,
          pageEmail: safeProfile?.email || null,
          observedBearerToken: openRecord.observedBearerToken || null,
          pageAuth: safeProfile,
        });
        const resolvedViewerId = normalizeMetaMuseViewerId(safeProfile?.viewerId || detected?.viewerId || null);
        if (safeProfile?.email || resolvedViewerId || safeProfile?.usageData || safeProfile?.sessionVerified || detected) {
          return {
            email: safeProfile?.email || detected?.email || null,
            viewerId: resolvedViewerId,
            plan: safeProfile?.plan || null,
            usageData: safeProfile?.usageData || null,
            sessionVerified: Boolean(safeProfile?.sessionVerified || safeProfile?.email || resolvedViewerId || safeProfile?.usageData),
            usageStatus: Number(safeProfile?.usageStatus) || 0,
            accessToken: safeProfile?.accessToken || detected?.accessToken || null,
            cookieName: detected?.cookieName || null,
            cookieValue: detected?.cookieValue || null,
            cookieHeader: detected?.cookieHeader || null,
            capturedCookies: Array.isArray(detected?.capturedCookies) ? detected.capturedCookies : [],
          };
        }
      } catch {}
    }

    const ses = openRecord?.ses || session.fromPartition('persist:dingtu-browser-' + partitionHash);
    if (typeof ses?.cookies?.get !== 'function') return null;
    const { cleanUa } = applySessionIdentity(ses);
    try {
      const targetProxy = isTunnelEnvironmentMode(mode) ? buildSafeTunnelProxyConfig(LOCAL_PROXY.http) : ownNetworkProxyConfig;
      await ses.setProxy?.({ ...targetProxy });
    } catch {}

    const allCookies = await ses.cookies.get({}).catch(() => []);
    const detected = detectAuthorizedWebSession({ appId: rawApp, cookies: allCookies });
    const hasMetaMuseCookies = rawApp === 'metamuse'
      && allCookies.some(c => c && c.name && c.value && cookieMatchesOrigins(c.domain, WEB_LOGIN_TARGETS.metamuse.origins));
    if (!detected && !hasMetaMuseCookies) return null;

    let email = detected?.email || null;
    let viewerId = detected?.viewerId || null;
    let accessToken = detected?.accessToken || null;
    let plan = null;
    let usageData = null;
    let sessionVerified = false;
    let usageStatus = 0;

    if (typeof ses.fetch === 'function') {
      const sesJson = async url => {
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), 4000);
          const r = await ses.fetch(url, {
            method: 'GET',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'User-Agent': cleanUa,
              Referer: rawApp === 'claude' ? 'https://claude.ai/chats' : 'https://chatgpt.com/',
            },
            signal: ctl.signal,
          });
          clearTimeout(t);
          const data = r.ok ? await r.json().catch(() => null) : null;
          return { ok: r.ok, status: r.status, data };
        } catch {
          return { ok: false, status: 0, data: null };
        }
      };

      if (rawApp === 'claude') {
        const bootRes = await sesJson('https://claude.ai/api/bootstrap');
        const boot = bootRes.data;
        if (bootRes.ok && boot) sessionVerified = true;
        const acct = boot?.account || boot?.user || null;
        if (!email && typeof (acct?.email_address || acct?.email) === 'string') {
          email = (acct.email_address || acct.email).trim() || null;
        }
        let orgs = Array.isArray(acct?.memberships)
          ? acct.memberships.map(m => m?.organization).filter(Boolean)
          : (Array.isArray(boot?.organizations) ? boot.organizations : null);
        if (!orgs || !orgs.length) {
          const orgRes = await sesJson('https://claude.ai/api/organizations');
          if (orgRes.ok && Array.isArray(orgRes.data)) {
            sessionVerified = true;
            orgs = orgRes.data;
          }
        }
        if (Array.isArray(orgs) && orgs.length) {
          const org = orgs[0];
          const orgId = org?.uuid || org?.id;
          const tierRaw = String(org?.rate_limit_tier || (Array.isArray(org?.capabilities) ? org.capabilities.join(' ') : '')).toUpperCase();
          if (tierRaw.includes('MAX')) plan = 'MAX';
          else if (tierRaw.includes('PRO')) plan = 'PRO';
          else if (tierRaw.includes('TEAM') || tierRaw.includes('ENTERPRISE')) plan = 'TEAM';
          else if (tierRaw) plan = 'FREE';
          if (orgId) {
            const uRes = await sesJson(`https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/usage`);
            usageStatus = uRes.status;
            if (uRes.ok && uRes.data) usageData = uRes.data;
          }
        }
      } else if (rawApp === 'chatgpt') {
        const [meRes, whamRes] = await Promise.all([
          sesJson('https://chatgpt.com/backend-api/me'),
          sesJson('https://chatgpt.com/backend-api/wham/usage'),
        ]);
        if (meRes.ok || whamRes.ok) sessionVerified = true;
        usageStatus = whamRes.status;
        if (!email && typeof meRes.data?.email === 'string') email = meRes.data.email.trim() || null;
        if (whamRes.ok && whamRes.data && typeof whamRes.data === 'object') {
          usageData = whamRes.data;
          if (typeof whamRes.data.plan_type === 'string' && whamRes.data.plan_type.trim()) plan = whamRes.data.plan_type.trim().toUpperCase().slice(0, 32);
        }
      } else if (rawApp === 'metamuse') {
        const museRes = await probeMetaMuseWithFetch({
          fetchFn: (url, opts) => ses.fetch(url, opts),
          cleanUa,
        });
        if (museRes.sessionVerified) sessionVerified = true;
        if (museRes.viewerId) viewerId = museRes.viewerId;
        if (museRes.accessToken) accessToken = museRes.accessToken;
        if (museRes.plan) plan = museRes.plan;
        if (museRes.usageData) usageData = museRes.usageData;
        if (museRes.usageStatus) usageStatus = museRes.usageStatus;
      }
    }

    // 3. Hidden offscreen BrowserWindow fallback on the same persistent partition if Cloudflare challenged direct ses.fetch
    const needsHiddenFallback = (
      ((rawApp === 'claude' || rawApp === 'chatgpt') && (!email || (!usageData && usageStatus !== 200)))
      || (rawApp === 'metamuse' && (!viewerId || !usageData))
    );
    if (needsHiddenFallback) {
      let bgWin = null;
      try {
        bgWin = new BrowserWindow({
          width: 900,
          height: 680,
          show: false,
          webPreferences: webPreferences(ses),
        });
        bgWin.webContents.setUserAgent?.(cleanUa);
        const targetProbeUrl = rawApp === 'claude'
          ? 'https://claude.ai/chats'
          : rawApp === 'chatgpt'
            ? 'https://chatgpt.com/'
            : 'https://muse.ai/';
        await Promise.race([
          bgWin.loadURL(targetProbeUrl),
          new Promise(r => setTimeout(r, 6000)),
        ]).catch(() => {});
        await new Promise(r => setTimeout(r, 350));
        if (typeof bgWin.webContents?.executeJavaScript === 'function') {
          const profile = await Promise.race([
            bgWin.webContents.executeJavaScript(buildWebSessionProfileScript(rawApp), true),
            new Promise(r => setTimeout(() => r(null), rawApp === 'metamuse' ? 4500 : 3000)),
          ]);
          if (profile?.email) email = profile.email;
          if (profile?.viewerId) viewerId = normalizeMetaMuseViewerId(profile.viewerId) || viewerId;
          if (profile?.accessToken) accessToken = profile.accessToken;
          if (profile?.plan) plan = profile.plan;
          if (profile?.usageData) usageData = profile.usageData;
          if (profile?.sessionVerified) sessionVerified = true;
          if (profile?.usageStatus) usageStatus = profile.usageStatus;
        }
      } catch {} finally {
        try { if (bgWin && !bgWin.isDestroyed?.()) bgWin.destroy(); } catch {}
      }
    }

    if (!detected && !sessionVerified && !viewerId && !usageData) return null;

    const museCookieHeader = detected?.cookieHeader || (
      hasMetaMuseCookies
        ? allCookies.filter(c => c && c.name && c.value && cookieMatchesOrigins(c.domain, WEB_LOGIN_TARGETS.metamuse.origins)).map(c => `${c.name}=${c.value}`).join('; ')
        : null
    );
    return {
      email,
      viewerId,
      plan,
      usageData,
      sessionVerified: Boolean(sessionVerified || email || viewerId || usageData),
      usageStatus,
      accessToken,
      cookieName: detected?.cookieName || null,
      cookieValue: detected?.cookieValue || null,
      cookieHeader: museCookieHeader || null,
      capturedCookies: Array.isArray(detected?.capturedCookies) ? detected.capturedCookies : [],
    };
  }

  return Object.freeze({ open, list, closeInstance, closeAll, purgeSlot, probeAccountSession });
}
