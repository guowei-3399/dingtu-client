import crypto from 'node:crypto';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';
import { LOCAL_PROXY, isAllowedDingtuProxyUrl } from './runtime-contract.mjs';
import {
  buildWebSessionProfileScript,
  cookieMatchesOrigins,
  detectAuthorizedWebSession,
  extractAuthTokenFromRequestHeaders,
  isUnauthenticatedLoginUrl,
} from './oauth-account-flow.mjs';

const DEFAULT_CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'oauth2.googleapis.com',
  'gds.google.com',
]);
const fail = (code, message) => Object.assign(new Error(message), { code });

export function isGoogleAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return GOOGLE_AUTH_HOSTS.has(host) || host.endsWith('.accounts.google.com');
  } catch {
    return false;
  }
}

/**
 * Strip Electron/app tokens from the Chromium User-Agent so upstream IdPs
 * (Google, OpenAI, GitHub, AWS Builder ID) accept standard browser navigation.
 */
export function buildCleanChromeUserAgent(rawUa) {
  if (typeof rawUa !== 'string' || !rawUa.trim()) return DEFAULT_CHROME_UA;
  const cleaned = rawUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*dingtu-desktop\/[^\s]+/gi, '')
    .replace(/\s*定途\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || DEFAULT_CHROME_UA;
}

function normalizeLoopbackOrigins(allowedLoopbackOrigins) {
  const result = new Set();
  if (!allowedLoopbackOrigins) return result;
  for (const item of allowedLoopbackOrigins) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try {
      const parsed = new URL(item.trim());
      if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        result.add(parsed.origin.toLowerCase());
      }
    } catch {}
  }
  return result;
}

function isLocalOrPrivateIpv4Host(rawHost) {
  const parts = rawHost.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isNonPublicLocalUrl(rawUrl, allowedLoopbackOrigins = []) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return true;
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return true; }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLocal = LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || isLocalOrPrivateIpv4Host(host);
  if (!isLocal) return false;
  if (parsed.protocol === 'http:') {
    const allowedSet = allowedLoopbackOrigins instanceof Set ? allowedLoopbackOrigins : normalizeLoopbackOrigins(allowedLoopbackOrigins);
    if (allowedSet.has(parsed.origin.toLowerCase())) return false;
  }
  return true;
}

/**
 * Permit HTTPS public URLs and explicitly allowlisted loopback HTTP redirect origins without embedded credentials.
 */
export function isAllowedAuthNavigation(rawUrl, allowedLoopbackOrigins = []) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') {
    return !isNonPublicLocalUrl(rawUrl, []);
  }
  if (parsed.protocol !== 'http:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const allowedSet = allowedLoopbackOrigins instanceof Set
    ? allowedLoopbackOrigins
    : normalizeLoopbackOrigins(allowedLoopbackOrigins);
  return allowedSet.has(parsed.origin.toLowerCase());
}

/**
 * Manage ephemeral in-app Electron BrowserWindows for basic OAuth & Web Login connectivity.
 */
export function createInAppAuthBrowser({
  BrowserWindow,
  session,
  getParentWindow = () => null,
  environmentModeProvider = () => 'safe_tunnel',
  proxyReadyProvider = () => false,
  iconPath = null,
} = {}) {
  if (typeof BrowserWindow !== 'function' || typeof session?.fromPartition !== 'function') {
    throw fail('BROWSER_CONFIGURATION_INVALID', '内置授权浏览器配置无效。');
  }

  const activeHandles = new Set();
  let closeEpoch = 0;

  function resolveProxyPolicy({ proxyPolicy, useSafeTunnelProxy }) {
    if (proxyPolicy !== undefined && proxyPolicy !== null) {
      if (!['tunnel', 'direct', 'system'].includes(proxyPolicy)) {
        throw fail('BROWSER_CONFIGURATION_INVALID', '内置授权窗口代理策略无效。');
      }
      return proxyPolicy;
    }
    if (useSafeTunnelProxy === false) return 'direct';
    return isTunnelEnvironmentMode(environmentModeProvider()) ? 'tunnel' : 'system';
  }

  async function createBasicSession({
    appId = 'oauth',
    partitionPrefix = 'dingtu-oauth',
    proxyPolicy = undefined,
    useSafeTunnelProxy = undefined,
    proxyUrl = null,
    exitGeo: exitGeoOverride = null,
    allowedLoopbackOrigins = [],
    onObserveRequestHeaders = null,
  } = {}) {
    const resolvedPolicy = resolveProxyPolicy({ proxyPolicy, useSafeTunnelProxy });
    if (resolvedPolicy === 'tunnel' && proxyReadyProvider() !== true) {
      throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 安全代理尚未就绪，请先开启定途连接后再打开登录窗口。');
    }
    const safeApp = String(appId || 'oauth').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'oauth';
    const partition = `${partitionPrefix}-${safeApp}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const authSession = session.fromPartition(partition);
    const cleanUa = buildCleanChromeUserAgent(authSession.getUserAgent?.());
    const loopbackSet = allowedLoopbackOrigins instanceof Set
      ? allowedLoopbackOrigins
      : normalizeLoopbackOrigins(allowedLoopbackOrigins);

    const proxied = resolvedPolicy === 'tunnel' && proxyReadyProvider() === true;
    const effectiveProxyRules = proxied
      ? (proxyUrl && isAllowedDingtuProxyUrl(proxyUrl)
        ? new URL(proxyUrl.trim()).origin
        : (proxyUrl ? (() => { throw fail('LOCAL_PROXY_NOT_READY', '内置授权窗口代理端口不受信任。'); })() : LOCAL_PROXY.http))
      : null;

    authSession.setUserAgent?.(cleanUa);
    authSession.setPermissionRequestHandler?.((_wc, _perm, callback) => callback(false));
    authSession.setPermissionCheckHandler?.(() => false);
    authSession.on?.('will-download', event => event.preventDefault());
    authSession.webRequest?.onBeforeRequest?.((details, callback) => {
      const raw = typeof details?.url === 'string' ? details.url.trim() : '';
      if (raw.startsWith('data:')) { callback({ cancel: false }); return; }
      if (raw.startsWith('blob:')) {
        const inner = raw.slice('blob:'.length);
        callback({ cancel: !inner.startsWith('https://') || isNonPublicLocalUrl(inner, []) });
        return;
      }
      callback({ cancel: isNonPublicLocalUrl(raw, loopbackSet) });
    });
    authSession.webRequest?.onBeforeSendHeaders?.((details, callback) => {
      const headers = { ...(details.requestHeaders || {}) };
      headers['User-Agent'] = cleanUa;
      if (typeof onObserveRequestHeaders === 'function') {
        try { onObserveRequestHeaders(details.url, headers); } catch {}
      }
      callback({ requestHeaders: headers });
    });

    if (resolvedPolicy === 'tunnel') {
      await authSession.setProxy?.({
        mode: 'fixed_servers',
        proxyRules: effectiveProxyRules || LOCAL_PROXY.http,
        proxyBypassRules: '127.0.0.1;localhost;[::1]',
      });
    } else if (resolvedPolicy === 'direct') {
      await authSession.setProxy?.({ mode: 'direct' });
    } else {
      await authSession.setProxy?.({ mode: 'system' });
    }
    await authSession.closeAllConnections?.();

    const webPreferences = {
      session: authSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      preload: undefined,
      additionalArguments: [],
      plugins: false,
      experimentalFeatures: false,
    };

    return { authSession, cleanUa, proxied, webPreferences };
  }

  function attachWindowGuards(targetWin, { cleanUa, loopbackSet, childWindows, webPreferences }) {
    const wc = targetWin?.webContents;
    if (!wc) return;
    wc.setUserAgent?.(cleanUa);

    const blockDisallowed = (event, rawUrl) => {
      if (!isAllowedAuthNavigation(rawUrl, loopbackSet)) event.preventDefault();
    };
    wc.on?.('will-navigate', blockDisallowed);
    wc.on?.('will-redirect', blockDisallowed);

    wc.setWindowOpenHandler?.(({ url: popupUrl }) => {
      const allowedBlank = popupUrl === 'about:blank' || !popupUrl;
      if ((!allowedBlank && !isAllowedAuthNavigation(popupUrl, loopbackSet)) || childWindows.size >= 6) {
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          width: 540,
          height: 720,
          autoHideMenuBar: true,
          ...(iconPath ? { icon: iconPath } : {}),
          webPreferences,
        },
        createWindow(options) {
          const childWin = new BrowserWindow({
            ...options,
            autoHideMenuBar: true,
            ...(iconPath ? { icon: iconPath } : {}),
            webPreferences,
          });
          childWindows.add(childWin);
          childWin.on?.('closed', () => childWindows.delete(childWin));
          attachWindowGuards(childWin, { cleanUa, loopbackSet, childWindows, webPreferences });
          return childWin.webContents;
        },
      };
    });
  }

  function resolveParentWindow() {
    try {
      const candidate = getParentWindow();
      return candidate && !candidate.isDestroyed?.() ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  async function openOAuthWindow({
    appId = 'oauth',
    url,
    title = 'OAuth 授权登录',
    allowedLoopbackOrigins = [],
    proxyPolicy = undefined,
    useSafeTunnelProxy = undefined,
    proxyUrl = null,
    exitGeo: exitGeoOverride = null,
    onClosed = null,
  } = {}) {
    const loopbackSet = normalizeLoopbackOrigins(allowedLoopbackOrigins);
    if (!isAllowedAuthNavigation(url, loopbackSet)) {
      throw fail('BROWSER_URL_NOT_ALLOWED', '该内置授权地址不被允许。');
    }

    const startedEpoch = closeEpoch;
    const { authSession, cleanUa, webPreferences } = await createBasicSession({
      appId,
      partitionPrefix: 'dingtu-oauth',
      proxyPolicy,
      useSafeTunnelProxy,
      proxyUrl,
      exitGeo: exitGeoOverride,
      allowedLoopbackOrigins: loopbackSet,
    });
    if (startedEpoch !== closeEpoch) {
      authSession.clearStorageData?.().catch(() => {});
      throw fail('AUTHORIZATION_CANCELLED', '内置授权窗口已随环境切换关闭。');
    }
    const parent = resolveParentWindow();
    const win = new BrowserWindow({
      width: 560,
      height: 760,
      title,
      autoHideMenuBar: true,
      ...(iconPath ? { icon: iconPath } : {}),
      ...(parent ? { parent } : {}),
      webPreferences,
    });

    const childWindows = new Set();
    let closedByCaller = false;
    let cleanedUp = false;
    let handleRecord = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (handleRecord) activeHandles.delete(handleRecord);
      for (const cw of [...childWindows]) {
        try { if (!cw.isDestroyed?.()) cw.close(); } catch {}
      }
      childWindows.clear();
      authSession.clearStorageData?.().catch(() => {});
    };

    const closeHandle = () => {
      closedByCaller = true;
      if (handleRecord) activeHandles.delete(handleRecord);
      if (!win.isDestroyed?.()) {
        try { win.close(); } catch { try { win.destroy?.(); } catch {} }
      } else {
        cleanup();
      }
    };
    handleRecord = { close: closeHandle, win };
    activeHandles.add(handleRecord);

    attachWindowGuards(win, { cleanUa, loopbackSet, childWindows, webPreferences });

    win.on?.('closed', () => {
      const userClosed = !closedByCaller;
      cleanup();
      if (userClosed) {
        try { onClosed?.(); } catch {}
      }
    });

    try {
      await win.loadURL(url);
    } catch (err) {
      if (err?.code !== 'ERR_ABORTED' && err?.errno !== -3) {
        closedByCaller = true;
        try { if (!win.isDestroyed?.()) win.close(); } catch {}
        cleanup();
        throw fail('AUTH_BROWSER_OPEN_FAILED', '无法加载内置授权页面。');
      }
    }

    if (startedEpoch !== closeEpoch) {
      closeHandle();
      throw fail('AUTHORIZATION_CANCELLED', '内置授权窗口已随环境切换关闭。');
    }

    return Object.freeze({
      ok: true,
      close: closeHandle,
    });
  }

  async function openWebLoginWindow({
    appId,
    url,
    origins = [],
    cookieNames = [],
    proxyUrl = null,
    exitGeo: exitGeoOverride = null,
    onCaptured,
    onClosed,
  } = {}) {
    const loopbackSet = new Set();
    if (!isAllowedAuthNavigation(url, loopbackSet)) {
      throw fail('BROWSER_URL_NOT_ALLOWED', '该内置登录地址不被允许。');
    }

    const effectiveOrigins = Array.isArray(origins) && origins.length ? origins : [new URL(url).origin];
    const originHosts = effectiveOrigins
      .map(o => { try { return new URL(o).hostname.toLowerCase(); } catch { return ''; } })
      .filter(Boolean);
    const urlMatchesTargetOrigin = rawUrl => {
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
      try {
        const h = new URL(rawUrl.trim()).hostname.toLowerCase();
        return cookieMatchesOrigins(h, originHosts);
      } catch {
        return false;
      }
    };

    let observedBearerToken = null;
    const startedEpoch = closeEpoch;
    const { authSession, cleanUa, webPreferences } = await createBasicSession({
      appId,
      partitionPrefix: 'dingtu-weblogin',
      proxyPolicy: isTunnelEnvironmentMode(environmentModeProvider()) ? 'tunnel' : 'system',
      proxyUrl,
      exitGeo: exitGeoOverride,
      onObserveRequestHeaders: (reqUrl, reqHeaders) => {
        if (!urlMatchesTargetOrigin(reqUrl)) return;
        const tok = extractAuthTokenFromRequestHeaders(reqHeaders);
        if (tok) observedBearerToken = tok;
      },
    });
    if (startedEpoch !== closeEpoch) {
      authSession.clearStorageData?.().catch(() => {});
      throw fail('AUTHORIZATION_CANCELLED', '内置登录窗口已随环境切换关闭。');
    }
    const parent = resolveParentWindow();
    const win = new BrowserWindow({
      width: 540,
      height: 760,
      title: `登录 ${appId || '应用'}`,
      autoHideMenuBar: true,
      ...(iconPath ? { icon: iconPath } : {}),
      ...(parent ? { parent } : {}),
      webPreferences,
    });

    const childWindows = new Set();
    let finished = false;
    let probing = false;
    let timer = null;
    let handleRecord = null;

    const cleanup = () => {
      observedBearerToken = null;
      if (handleRecord) activeHandles.delete(handleRecord);
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      for (const cw of [...childWindows]) {
        try { if (!cw.isDestroyed?.()) cw.close(); } catch {}
      }
      childWindows.clear();
      authSession.clearStorageData?.().catch(() => {});
    };

    const closeHandle = () => {
      finished = true;
      cleanup();
      if (!win.isDestroyed?.()) {
        try { win.close(); } catch { try { win.destroy?.(); } catch {} }
      }
    };
    handleRecord = { close: closeHandle, win };
    activeHandles.add(handleRecord);

    attachWindowGuards(win, { cleanUa, loopbackSet, childWindows, webPreferences });

    const checkCookies = async ({ manualConfirm = false } = {}) => {
      if (finished) return { captured: true };
      if (win.isDestroyed?.()) {
        return { captured: false, message: '内置登录窗口已关闭，请重新发起授权。' };
      }
      if (probing) {
        if (!manualConfirm) return { captured: false };
        for (let i = 0; i < 20 && probing && !finished; i += 1) {
          await new Promise(r => setTimeout(r, 100));
        }
        if (finished) return { captured: true };
        if (win.isDestroyed?.()) return { captured: false, message: '内置登录窗口已关闭，请重新发起授权。' };
        if (probing) return { captured: false, message: '正在探测当前会话，请稍候片刻重试。' };
      }
      probing = true;
      try {
        const allCookies = await authSession.cookies.get({});
        const currentUrl = typeof win.webContents?.getURL === 'function' ? win.webContents.getURL() : url;
        const onLoginPage = isUnauthenticatedLoginUrl(currentUrl);
        const onTargetHost = urlMatchesTargetOrigin(currentUrl);
        const preCheck = detectAuthorizedWebSession({
          appId,
          cookies: allCookies,
          currentUrl,
          origins: effectiveOrigins,
          cookieNames,
          observedBearerToken,
        });
        if (!manualConfirm && onLoginPage && !preCheck && !observedBearerToken) {
          return { captured: false };
        }
        if (!manualConfirm && !onTargetHost && !preCheck && !observedBearerToken) {
          return { captured: false };
        }
        let profile = null;
        if (onTargetHost && typeof win.webContents?.executeJavaScript === 'function') {
          try {
            const probeTimeoutMs = appId === 'metamuse' ? 4500 : 1800;
            profile = await Promise.race([
              win.webContents.executeJavaScript(buildWebSessionProfileScript(appId), true),
              new Promise(r => setTimeout(() => r(null), probeTimeoutMs)),
            ]);
          } catch {}
        }
        const safeProfile = profile && typeof profile === 'object' ? profile : null;
        const detected = detectAuthorizedWebSession({
          appId,
          cookies: allCookies,
          currentUrl,
          pageEmail: safeProfile?.email || null,
          origins: effectiveOrigins,
          cookieNames,
          observedBearerToken,
          pageAuth: safeProfile,
          manualConfirm,
        });
        if (!detected) {
          if (manualConfirm) {
            return {
              captured: false,
              message: onLoginPage
                ? '当前仍停留在登录页面，请先在内置登录窗口完成登录并进入主页后再点击捕获。'
                : !onTargetHost
                  ? '当前页面尚未跳转回目标官网，请完成登录后回到官网主页再点击捕获。'
                  : '暂未检测到有效的登录凭据（Cookie / Token），请确认已登录成功并刷新页面后重试。',
            };
          }
          return { captured: false };
        }
        finished = true;
        if (timer) { clearInterval(timer); timer = null; }
        const localStorageSeed = safeProfile?.storageSeed && typeof safeProfile.storageSeed === 'object' && Object.keys(safeProfile.storageSeed).length
          ? safeProfile.storageSeed
          : null;
        const capturedCookies = Array.isArray(detected.capturedCookies) ? detected.capturedCookies : [];
        const resolvedAccessToken = detected.accessToken || safeProfile?.accessToken || null;
        const resolvedViewerId = detected.viewerId || safeProfile?.viewerId || null;
        await onCaptured?.({
          cookieName: detected.cookieName,
          cookieValue: detected.cookieValue,
          accessToken: resolvedAccessToken,
          refreshToken: safeProfile?.refreshToken || null,
          email: detected.email || safeProfile?.email || null,
          viewerId: resolvedViewerId,
          label: detected.email || safeProfile?.email || detected.label,
          plan: safeProfile?.plan || null,
          usageData: safeProfile?.usageData || null,
          capturedCookies,
          localStorageSeed,
          authSource: detected.authSource || 'cookie',
          extraMeta: {
            cookieHeader: detected.cookieHeader,
            ...(resolvedViewerId ? { viewerId: resolvedViewerId } : {}),
            ...(capturedCookies.length ? { capturedCookies } : {}),
            ...(localStorageSeed ? { localStorageSeed } : {}),
            authSource: detected.authSource || 'cookie',
          },
        });
        if (!win.isDestroyed?.()) win.close();
        return { captured: true };
      } catch {
        return manualConfirm
          ? { captured: false, message: '捕获会话时发生异常，请刷新内置登录窗口后重试。' }
          : { captured: false };
      } finally {
        probing = false;
      }
    };

    const onNavCheck = () => { void checkCookies(); };
    timer = setInterval(onNavCheck, 1500);
    timer.unref?.();
    win.webContents?.on?.('did-finish-load', onNavCheck);
    win.webContents?.on?.('did-navigate', onNavCheck);
    win.webContents?.on?.('did-navigate-in-page', onNavCheck);
    win.webContents?.on?.('did-frame-finish-load', onNavCheck);

    win.on?.('closed', () => {
      cleanup();
      if (!finished) {
        finished = true;
        try { onClosed?.(); } catch {}
      }
    });

    try {
      await win.loadURL(url);
    } catch (err) {
      if (err?.code !== 'ERR_ABORTED' && err?.errno !== -3) {
        finished = true;
        try { if (!win.isDestroyed?.()) win.close(); } catch {}
        cleanup();
        throw fail('AUTH_BROWSER_OPEN_FAILED', '无法加载内置登录页面。');
      }
    }

    if (startedEpoch !== closeEpoch) {
      closeHandle();
      throw fail('AUTHORIZATION_CANCELLED', '内置登录窗口已随环境切换关闭。');
    }

    return Object.freeze({
      ok: true,
      close: closeHandle,
      focus: () => {
        if (win.isDestroyed?.()) return false;
        try {
          if (win.isMinimized?.()) win.restore?.();
          win.show?.();
          win.focus?.();
          return true;
        } catch {
          return false;
        }
      },
      captureNow: () => checkCookies({ manualConfirm: true }),
    });
  }

  function closeAll() {
    closeEpoch += 1;
    const handles = [...activeHandles];
    activeHandles.clear();
    for (const handle of handles) {
      try { handle.close(); } catch {}
    }
  }

  return Object.freeze({
    openOAuthWindow,
    openWebLoginWindow,
    closeAll,
    activeCount: () => activeHandles.size,
  });
}
