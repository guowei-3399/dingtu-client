import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';
import fsSync from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';
import { isAllowedAuthNavigation } from './oauth-browser-window.mjs';
import { LOCAL_PROXY, isAllowedDingtuProxyUrl } from './runtime-contract.mjs';
import { isDingtuProxyEnvValue } from './safe-environment.mjs';

const execFileAsync = promisify(defaultExecFile);
const fail = (code, message) => Object.assign(new Error(message), { code });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export const MANAGED_SESSION_META_FILE = '.dingtu-browser-session.json';
const ALLOWED_PROXY_SERVER = LOCAL_PROXY.http;
const CHROMIUM_PROCESS_NAME_PATTERN = /(chrome|msedge|chromium|brave)/i;

function resolveAllowedProxyServer(proxyUrl = null) {
  if (!proxyUrl || (typeof proxyUrl === 'string' && !proxyUrl.trim())) return ALLOWED_PROXY_SERVER;
  if (!isAllowedDingtuProxyUrl(proxyUrl)) {
    throw fail('LOCAL_PROXY_NOT_READY', '代理地址不在允许的定途本机监听端口范围内，已拒绝启动浏览器。');
  }
  return new URL(proxyUrl.trim()).origin;
}

export const STRIP_PROXY_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'WS_PROXY',
  'WSS_PROXY',
  'NODE_USE_ENV_PROXY',
]);

const FULL_STRIP_PROXY_KEY_SET = new Set(STRIP_PROXY_ENV_KEYS.map(key => key.toLowerCase()));
const URL_PROXY_KEY_SET = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ws_proxy',
  'wss_proxy',
]);

function extractSafeAuditHostname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function buildSanitizedBrowserEnv(baseEnv, { proxied = false } = {}) {
  const env = { ...(baseEnv || {}) };
  delete env.ELECTRON_RUN_AS_NODE;
  if (proxied) {
    for (const key of Object.keys(env)) {
      if (FULL_STRIP_PROXY_KEY_SET.has(key.toLowerCase())) {
        delete env[key];
      }
    }
  } else {
    for (const [key, value] of Object.entries(env)) {
      if (!URL_PROXY_KEY_SET.has(key.toLowerCase())) continue;
      if (typeof value === 'string' && isDingtuProxyEnvValue(value)) {
        delete env[key];
      }
    }
  }
  return env;
}

function dedupePaths(candidates) {
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    if (!item || typeof item.executablePath !== 'string' || !item.executablePath.trim()) continue;
    const key = process.platform === 'win32' ? item.executablePath.toLowerCase() : item.executablePath;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function normalizeDirKey(dirPath, platform = process.platform) {
  const resolved = path.resolve(String(dirPath || '').trim());
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Default best-effort check for whether an untracked Chrome/Edge process currently holds
 * the single-instance profile lock on `userDataDir`.
 * - Windows: Chromium holds an exclusive file handle on `<dir>\lockfile` while running;
 *   opening it with `r+` throws EBUSY/EPERM/EACCES when locked by a live browser.
 * - macOS / Linux: Chromium creates a `SingletonLock` symlink while running.
 */
async function defaultIsProfileDirLocked(userDataDir, { platform = process.platform, fsApi = fsPromises } = {}) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) return false;
  if (platform === 'win32') {
    const lockPath = path.join(userDataDir, 'lockfile');
    if (typeof fsApi?.open !== 'function') return false;
    let handle = null;
    try {
      handle = await fsApi.open(lockPath, 'r+');
      return false;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') return true;
      return false;
    } finally {
      try { await handle?.close?.(); } catch {}
    }
  }
  const lockPath = path.join(userDataDir, 'SingletonLock');
  if (typeof fsApi?.lstat !== 'function') return false;
  try {
    await fsApi.lstat(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate a signed system Chromium browser (Chrome first, then Edge) for RFC 8252 OAuth.
 * Never spawns Electron/WebView or attaches CDP remote debugging.
 */
export function findSystemChromiumBrowser({
  platform = process.platform,
  existsSync = fsSync.existsSync,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const candidates = [];
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push({
        browser: 'chrome',
        executablePath: path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      });
    }
    const edgeRoots = [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean);
    for (const root of edgeRoots) {
      candidates.push({
        browser: 'edge',
        executablePath: path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      });
    }
  } else if (platform === 'darwin') {
    candidates.push(
      { browser: 'chrome', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      ...(homedir ? [{ browser: 'chrome', executablePath: path.posix.join(homedir, 'Applications', 'Google Chrome.app', 'Contents/MacOS/Google Chrome') }] : []),
      { browser: 'edge', executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      ...(homedir ? [{ browser: 'edge', executablePath: path.posix.join(homedir, 'Applications', 'Microsoft Edge.app', 'Contents/MacOS/Microsoft Edge') }] : []),
    );
  } else {
    candidates.push(
      { browser: 'chrome', executablePath: '/usr/bin/google-chrome' },
      { browser: 'chrome', executablePath: '/usr/bin/google-chrome-stable' },
      { browser: 'edge', executablePath: '/usr/bin/microsoft-edge' },
      { browser: 'edge', executablePath: '/usr/bin/microsoft-edge-stable' },
      { browser: 'chromium', executablePath: '/usr/bin/chromium' },
      { browser: 'chromium', executablePath: '/usr/bin/chromium-browser' },
    );
  }

  for (const candidate of dedupePaths(candidates)) {
    try {
      if (existsSync(candidate.executablePath)) {
        return Object.freeze({ ...candidate });
      }
    } catch {}
  }
  return null;
}

/**
 * Build isolated external Chrome/Edge launch arguments and environment for RFC 8252 OAuth.
 * Guarantees zero CDP / automation flags, fail-closed proxy enforcement in tunnel modes,
 * inherited proxy env stripping, QUIC disablement, and strict HTTPS URL allowlisting.
 */
export function buildExternalOAuthLaunchSpec({
  url,
  userDataDir,
  environmentMode = 'safe_tunnel',
  proxyReady = false,
  proxyUrl = null,
  baseEnv = process.env,
} = {}) {
  if (!isAllowedAuthNavigation(url, [])) {
    throw fail('BROWSER_URL_NOT_ALLOWED', '该外部授权地址不被允许。');
  }
  if (typeof userDataDir !== 'string' || !userDataDir.trim() || /[\u0000\r\n]/.test(userDataDir)) {
    throw fail('BROWSER_OPEN_FAILED', '外部授权隔离目录无效。');
  }

  const requiresTunnel = isTunnelEnvironmentMode(environmentMode);
  if (requiresTunnel && proxyReady !== true) {
    throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 安全代理尚未就绪，请先开启定途连接后再打开隔离授权浏览器。');
  }
  const proxied = requiresTunnel && proxyReady === true;
  const effectiveProxyServer = proxied ? resolveAllowedProxyServer(proxyUrl) : null;

  const args = [
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-sync',
    '--disable-extensions',
    '--new-window',
  ];

  if (proxied) {
    args.push(
      `--proxy-server=${effectiveProxyServer}`,
      '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
      '--disable-quic',
    );
  }

  args.push(url.trim());

  const env = buildSanitizedBrowserEnv(baseEnv, { proxied });

  return Object.freeze({
    args: Object.freeze(args),
    env,
    proxied,
    proxyServer: effectiveProxyServer,
    geo: null,
  });
}

/**
 * Build isolated system Chrome/Edge App-Mode launch specification (`--app=<officialUrl>`)
 * backed by a persistent user-account-level profile directory.
 * Zero CDP / remote-debugging flags — genuine signed browser binary supporting Google OAuth & Passkeys.
 */
export function buildIsolatedChromeAppLaunchSpec({
  url,
  userDataDir,
  environmentMode = 'safe_tunnel',
  proxyReady = false,
  proxyUrl = null,
  baseEnv = process.env,
} = {}) {
  if (!isAllowedAuthNavigation(url, [])) {
    throw fail('BROWSER_URL_NOT_ALLOWED', '该隔离应用地址不被允许。');
  }
  if (typeof userDataDir !== 'string' || !userDataDir.trim() || /[\u0000\r\n]/.test(userDataDir)) {
    throw fail('BROWSER_OPEN_FAILED', '隔离应用配置目录无效。');
  }

  const requiresTunnel = isTunnelEnvironmentMode(environmentMode);
  if (requiresTunnel && proxyReady !== true) {
    throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 安全代理尚未就绪，请先开启定途连接后再打开隔离应用窗口。');
  }
  const proxied = requiresTunnel && proxyReady === true;
  const effectiveProxyServer = proxied ? resolveAllowedProxyServer(proxyUrl) : null;

  const args = [
    `--app=${url.trim()}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-sync',
  ];

  if (proxied) {
    args.push(
      `--proxy-server=${effectiveProxyServer}`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-quic',
    );
  }

  const env = buildSanitizedBrowserEnv(baseEnv, { proxied });

  return Object.freeze({
    args: Object.freeze(args),
    env,
    proxied,
    proxyServer: effectiveProxyServer,
    geo: null,
  });
}

async function removeTempDirWithRetry(fsApi, dirPath, { attempts = 5, retryDelayMs = 250 } = {}) {
  if (!dirPath || typeof fsApi?.rm !== 'function') return;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsApi.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code === 'ENOENT' || i === attempts - 1) return;
      await wait(retryDelayMs);
    }
  }
}

async function readManagedSessionMeta(fsApi, dirPath) {
  if (!dirPath || typeof fsApi?.readFile !== 'function') return null;
  try {
    const raw = await fsApi.readFile(path.join(dirPath, MANAGED_SESSION_META_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.version !== 1 || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (typeof parsed.proxied !== 'boolean') return null;
    const proxyServer = parsed.proxied
      ? (isAllowedDingtuProxyUrl(parsed.proxyServer) ? new URL(parsed.proxyServer.trim()).origin : null)
      : null;
    if (parsed.proxied && !proxyServer) return null;
    return Object.freeze({
      version: 1,
      pid: parsed.pid,
      browser: ['chrome', 'edge', 'chromium', 'brave'].includes(parsed.browser) ? parsed.browser : 'chrome',
      proxied: parsed.proxied,
      proxyServer,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
    });
  } catch {
    return null;
  }
}

async function writeManagedSessionMeta(fsApi, dirPath, meta) {
  if (!dirPath || typeof fsApi?.writeFile !== 'function') return;
  if (!Number.isInteger(meta?.pid) || meta.pid <= 0) return;
  const resolvedServer = meta.proxied
    ? (isAllowedDingtuProxyUrl(meta.proxyServer) ? new URL(meta.proxyServer.trim()).origin : ALLOWED_PROXY_SERVER)
    : null;
  const sanitized = {
    version: 1,
    pid: meta.pid,
    browser: ['chrome', 'edge', 'chromium', 'brave'].includes(meta.browser) ? meta.browser : 'chrome',
    proxied: Boolean(meta.proxied),
    proxyServer: resolvedServer,
    startedAt: typeof meta.startedAt === 'string' ? meta.startedAt : new Date().toISOString(),
  };
  try {
    await fsApi.mkdir?.(dirPath, { recursive: true });
    await fsApi.writeFile(
      path.join(dirPath, MANAGED_SESSION_META_FILE),
      JSON.stringify(sanitized),
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {}
}

async function removeManagedSessionMeta(fsApi, dirPath, expectedPid = null) {
  if (!dirPath || typeof fsApi?.rm !== 'function') return;
  if (expectedPid !== null) {
    const cur = await readManagedSessionMeta(fsApi, dirPath);
    if (cur && cur.pid !== expectedPid) return;
  }
  try {
    await fsApi.rm(path.join(dirPath, MANAGED_SESSION_META_FILE), { force: true });
  } catch {}
}

async function defaultInspectProcessAlive(pid, { platform = process.platform, execFile = execFileAsync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
  }
  try {
    if (platform === 'win32') {
      const { stdout } = await execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        shell: false,
        windowsHide: true,
        timeout: 1500,
      });
      const out = String(stdout || '').trim();
      if (!out || /no tasks are running/i.test(out)) return false;
      return out.includes(`"${pid}"`) && CHROMIUM_PROCESS_NAME_PATTERN.test(out);
    }
    const { stdout } = await execFile('ps', ['-p', String(pid), '-o', 'comm='], {
      shell: false,
      timeout: 1500,
    });
    return CHROMIUM_PROCESS_NAME_PATTERN.test(String(stdout || '').trim());
  } catch {
    return false;
  }
}

async function defaultGracefulTerminateProcess(pid, {
  platform = process.platform,
  child = null,
  execFile = execFileAsync,
  forceAfterMs = 800,
  isAlive = p => defaultInspectProcessAlive(p, { platform, execFile }),
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    if (child) {
      try { child.kill(); } catch {}
    }
    return;
  }
  const waitBudgetMs = Math.max(0, Number(forceAfterMs) || 0);
  if (platform === 'win32') {
    try {
      await execFile('taskkill', ['/PID', String(pid)], { shell: false, windowsHide: true, timeout: 1500 });
    } catch {}
    const deadline = Date.now() + waitBudgetMs;
    while (Date.now() < deadline) {
      if (!(await isAlive(pid))) return;
      await wait(50);
    }
    if (await isAlive(pid)) {
      if (child) {
        try { child.kill(); } catch {}
      }
      try {
        await execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 1500 });
      } catch {}
    }
    return;
  }
  try {
    if (child?.kill) child.kill('SIGTERM');
    else process.kill(pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + waitBudgetMs;
  while (Date.now() < deadline) {
    if (!(await isAlive(pid))) return;
    await wait(50);
  }
  if (await isAlive(pid)) {
    try {
      if (child?.kill) child.kill('SIGKILL');
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

/**
 * Launch third-party OAuth / Verify authorization in an isolated system Chrome/Edge profile
 * (RFC 8252 native-app best practice), strictly fail-closed on tunnel proxy readiness,
 * never silently degrading to system default browser, and managing persistent verify profiles
 * cleanly across single-instance handoff and proxy config transitions.
 */
export function createExternalOAuthBrowser({
  environmentModeProvider = () => 'safe_tunnel',
  proxyReadyProvider = () => false,
  systemProxyConflictProvider = () => false,
  onAudit = null,
  openExternalFallback = null,
  spawn = defaultSpawn,
  execFile = execFileAsync,
  fs = fsPromises,
  existsSync = fsSync.existsSync,
  isProfileDirLocked = null,
  inspectProcessAlive = null,
  gracefulTerminateProcess = null,
  tmpdir = () => os.tmpdir(),
  platform = process.platform,
  env = process.env,
  homedir = () => os.homedir(),
  cleanupRetryDelayMs = 250,
  closeCallbackDelayMs = 600,
  handoffProbeMs = 500,
  gracefulCloseTimeoutMs = 800,
  lockReleaseTimeoutMs = 1500,
} = {}) {
  const activeSessions = new Set();
  const activeByDir = new Map();
  let closeEpoch = 0;

  const assertOpenEpoch = expectedEpoch => {
    if (expectedEpoch !== closeEpoch) {
      throw fail('AUTHORIZATION_CANCELLED', '外部授权窗口已随网络环境切换关闭。');
    }
  };

  const emitAudit = payload => {
    if (typeof onAudit !== 'function') return;
    try { onAudit('oauth_browser_open', payload); } catch {}
  };

  function getSystemProxyConflict() {
    try { return Boolean(systemProxyConflictProvider()); } catch { return false; }
  }

  async function checkProfileLock(dirPath) {
    if (typeof isProfileDirLocked === 'function') {
      try { return Boolean(await isProfileDirLocked(dirPath)); } catch { return false; }
    }
    return defaultIsProfileDirLocked(dirPath, { platform, fsApi: fs });
  }

  async function checkProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (typeof inspectProcessAlive === 'function') {
      try { return Boolean(await inspectProcessAlive(pid)); } catch { return false; }
    }
    return defaultInspectProcessAlive(pid, { platform, execFile });
  }

  async function terminateManagedProcess(pid, { child = null, force = false } = {}) {
    if (force || !(Number.isInteger(pid) && pid > 0)) {
      if (child) {
        try { child.kill(); } catch {}
      } else if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid); } catch {}
      }
      return;
    }
    if (typeof gracefulTerminateProcess === 'function') {
      try {
        await gracefulTerminateProcess({ pid, child, forceAfterMs: gracefulCloseTimeoutMs, platform });
      } catch {
        if (child) {
          try { child.kill(); } catch {}
        }
      }
      return;
    }
    await defaultGracefulTerminateProcess(pid, {
      platform,
      child,
      execFile,
      forceAfterMs: gracefulCloseTimeoutMs,
      isAlive: p => checkProcessAlive(p),
    });
  }

  async function waitForProfileUnlock(dirPath, prevPid = null) {
    const budget = Math.max(50, Number(lockReleaseTimeoutMs) || 1500);
    const deadline = Date.now() + budget;
    while (Date.now() < deadline) {
      const locked = await checkProfileLock(dirPath);
      const alive = prevPid ? await checkProcessAlive(prevPid) : false;
      if (!locked && !alive) return true;
      await wait(50);
    }
    const locked = await checkProfileLock(dirPath);
    const alive = prevPid ? await checkProcessAlive(prevPid) : false;
    return !locked && !alive;
  }

  async function spawnIsolatedBrowserInstance({
    detected,
    url,
    userDataDir,
    isPersistent,
    isHandoffLaunch = false,
    environmentMode,
    proxyReady,
    proxyUrl = null,
    exitGeo = null,
    onClosed,
    observeHandoffMs,
    expectedCloseEpoch = closeEpoch,
  }) {
    let launchSpec;
    try {
      launchSpec = buildExternalOAuthLaunchSpec({
        url,
        userDataDir,
        environmentMode,
        proxyReady,
        proxyUrl,
        baseEnv: env,
      });
    } catch (error) {
      if (!isPersistent) {
        await removeTempDirWithRetry(fs, userDataDir, { attempts: 2, retryDelayMs: cleanupRetryDelayMs });
      }
      throw error;
    }

    if (expectedCloseEpoch !== closeEpoch) {
      if (!isPersistent) {
        await removeTempDirWithRetry(fs, userDataDir, { attempts: 2, retryDelayMs: cleanupRetryDelayMs });
      }
      throw fail('AUTHORIZATION_CANCELLED', '外部授权窗口已随网络环境切换关闭。');
    }

    let child;
    try {
      child = spawn(detected.executablePath, [...launchSpec.args], {
        shell: false,
        windowsHide: false,
        stdio: 'ignore',
        env: launchSpec.env,
      });
    } catch {
      if (!isPersistent) {
        await removeTempDirWithRetry(fs, userDataDir, { attempts: 2, retryDelayMs: cleanupRetryDelayMs });
      }
      throw fail('AUTH_BROWSER_OPEN_FAILED', '无法启动外部隔离授权浏览器，请确认本机已安装 Chrome 或 Edge 后重试。');
    }

    if (expectedCloseEpoch !== closeEpoch) {
      try { child?.kill?.(); } catch {}
      if (!isPersistent) {
        await removeTempDirWithRetry(fs, userDataDir, { attempts: 2, retryDelayMs: cleanupRetryDelayMs });
      }
      throw fail('AUTHORIZATION_CANCELLED', '外部授权窗口已随网络环境切换关闭。');
    }

    const dirKey = normalizeDirKey(userDataDir, platform);
    const pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
    const proxyServer = launchSpec.proxied ? (launchSpec.proxyServer || ALLOWED_PROXY_SERVER) : null;
    let closedByCaller = false;
    let exited = false;
    let exitedEarlyAtMs = null;
    let cleanupStarted = false;
    let closeNotifyTimer = null;
    let wakeExitObserver = null;
    let ownsTracking = !isHandoffLaunch;

    const cleanupTempAndTracking = () => {
      if (cleanupStarted) return;
      cleanupStarted = true;
      if (ownsTracking) {
        activeSessions.delete(sessionRecord);
        if (activeByDir.get(dirKey) === sessionRecord) {
          activeByDir.delete(dirKey);
        }
        if (isPersistent && pid !== null) {
          void removeManagedSessionMeta(fs, userDataDir, pid);
        }
      }
      if (!isPersistent) {
        void removeTempDirWithRetry(fs, userDataDir, { attempts: 5, retryDelayMs: cleanupRetryDelayMs });
      }
    };

    const close = ({ force = false } = {}) => {
      closedByCaller = true;
      if (closeNotifyTimer) {
        clearTimeout(closeNotifyTimer);
        closeNotifyTimer = null;
      }
      if (!exited && child) {
        if (!isPersistent || force || pid === null) {
          try { child.kill(); } catch {}
          cleanupTempAndTracking();
          return;
        }
        return terminateManagedProcess(pid, { child, force: false }).finally(() => {
          cleanupTempAndTracking();
        });
      }
      cleanupTempAndTracking();
    };

    const sessionRecord = {
      browser: detected.browser,
      executablePath: detected.executablePath,
      userDataDir,
      dirKey,
      pid,
      proxied: launchSpec.proxied,
      proxyServer,
      isPersistent,
      child,
      close,
    };
    if (ownsTracking) {
      activeSessions.add(sessionRecord);
      if (!activeByDir.has(dirKey)) {
        activeByDir.set(dirKey, sessionRecord);
      }
      if (isPersistent && pid !== null) {
        void writeManagedSessionMeta(fs, userDataDir, {
          pid,
          browser: detected.browser,
          proxied: launchSpec.proxied,
          proxyServer,
        });
      }
    }

    const startedAt = Date.now();
    child?.once?.('error', () => {
      exited = true;
      exitedEarlyAtMs = Math.max(0, Date.now() - startedAt);
      wakeExitObserver?.();
      cleanupTempAndTracking();
    });
    child?.once?.('exit', () => {
      exited = true;
      const aliveMs = Math.max(0, Date.now() - startedAt);
      exitedEarlyAtMs = aliveMs;
      wakeExitObserver?.();
      if (ownsTracking && !closedByCaller && aliveMs >= 400 && typeof onClosed === 'function') {
        closeNotifyTimer = setTimeout(() => {
          closeNotifyTimer = null;
          if (!closedByCaller) {
            try { onClosed(); } catch {}
          }
        }, closeCallbackDelayMs);
        closeNotifyTimer?.unref?.();
      }
      cleanupTempAndTracking();
    });

    if (observeHandoffMs > 0 && !exited) {
      await new Promise(resolve => {
        let timer = null;
        const finish = () => {
          wakeExitObserver = null;
          if (timer !== null) clearTimeout(timer);
          resolve();
        };
        wakeExitObserver = finish;
        timer = setTimeout(finish, observeHandoffMs);
      });
    }

    if (expectedCloseEpoch !== closeEpoch) {
      await Promise.resolve(close({ force: true })).catch(() => {});
      throw fail('AUTHORIZATION_CANCELLED', '外部授权窗口已随网络环境切换关闭。');
    }

    // If a handoff launch did not exit (meaning the previous browser had closed right before spawn),
    // promote this surviving process to be the authoritative owner of the persistent directory.
    if (isHandoffLaunch && !exited && !closedByCaller) {
      ownsTracking = true;
      activeSessions.add(sessionRecord);
      activeByDir.set(dirKey, sessionRecord);
      if (isPersistent && pid !== null) {
        await writeManagedSessionMeta(fs, userDataDir, {
          pid,
          browser: detected.browser,
          proxied: launchSpec.proxied,
          proxyServer,
        });
        if (expectedCloseEpoch !== closeEpoch) {
          await Promise.resolve(close({ force: true })).catch(() => {});
          throw fail('AUTHORIZATION_CANCELLED', '外部授权窗口已随网络环境切换关闭。');
        }
      }
    }

    const rapidHandoffExit = Boolean(
      isPersistent
      && !closedByCaller
      && exited
      && exitedEarlyAtMs !== null
      && exitedEarlyAtMs < Math.max(50, observeHandoffMs || 500),
    );

    return {
      sessionRecord,
      launchSpec,
      exited,
      rapidHandoffExit,
    };
  }

  async function openOAuthWindow({
    url,
    onClosed = null,
    persistentUserDataDir = null,
    allowSystemFallback = false,
    proxyUrl = null,
    exitGeo = null,
  } = {}) {
    const startedEpoch = closeEpoch;
    const environmentMode = environmentModeProvider() || 'safe_tunnel';
    const proxyReady = proxyReadyProvider() === true;
    const requiresTunnel = isTunnelEnvironmentMode(environmentMode);
    const systemProxyConflict = getSystemProxyConflict();
    const safeHost = extractSafeAuditHostname(url);

    if (!isAllowedAuthNavigation(url, [])) {
      emitAudit({
        environmentMode,
        proxyReady,
        proxied: false,
        fallback: false,
        systemProxyConflict,
        handedOff: false,
        handoffDetected: false,
        isolatedFallback: false,
        ...(safeHost ? { hostname: safeHost } : {}),
        code: 'BROWSER_URL_NOT_ALLOWED',
        reason: 'BROWSER_URL_NOT_ALLOWED',
      });
      throw fail('BROWSER_URL_NOT_ALLOWED', '该外部授权地址不被允许。');
    }

    if (requiresTunnel && !proxyReady) {
      emitAudit({
        environmentMode,
        proxyReady: false,
        proxied: false,
        fallback: false,
        systemProxyConflict,
        handedOff: false,
        handoffDetected: false,
        isolatedFallback: false,
        ...(safeHost ? { hostname: safeHost } : {}),
        code: 'LOCAL_PROXY_NOT_READY',
        reason: 'LOCAL_PROXY_NOT_READY',
      });
      throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 安全代理尚未就绪，请先开启定途连接后再打开隔离授权浏览器。');
    }

    const detected = findSystemChromiumBrowser({
      platform,
      existsSync,
      env,
      homedir: typeof homedir === 'function' ? homedir() : homedir,
    });

    if (!detected) {
      if (allowSystemFallback === true && !requiresTunnel && typeof openExternalFallback === 'function') {
        await openExternalFallback(url.trim());
        emitAudit({
          browser: 'system',
          environmentMode,
          proxyReady,
          proxied: false,
          fallback: true,
          systemProxyConflict,
          handedOff: false,
          handoffDetected: false,
          isolatedFallback: false,
          ...(safeHost ? { hostname: safeHost } : {}),
          reason: 'OK',
        });
        return {
          browser: 'system',
          fallback: true,
          proxied: false,
          handedOff: false,
          handoffDetected: false,
          isolatedFallback: false,
          close() {},
        };
      }
      emitAudit({
        environmentMode,
        proxyReady,
        proxied: false,
        fallback: false,
        systemProxyConflict,
        handedOff: false,
        handoffDetected: false,
        isolatedFallback: false,
        ...(safeHost ? { hostname: safeHost } : {}),
        code: 'AUTH_BROWSER_OPEN_FAILED',
        reason: 'AUTH_BROWSER_OPEN_FAILED',
      });
      throw fail(
        'AUTH_BROWSER_OPEN_FAILED',
        '未检测到 Chrome 或 Edge 浏览器；为防止泄露本机默认浏览器与第三方系统代理，已阻止降级系统默认浏览器，请安装 Chrome 或 Edge 后重试。',
      );
    }

    const requestedPersistent = typeof persistentUserDataDir === 'string'
      && persistentUserDataDir.trim().length > 0
      && !/[\u0000\r\n]/.test(persistentUserDataDir);
    const desiredProxied = requiresTunnel && proxyReady;
    const desiredProxyServer = desiredProxied ? resolveAllowedProxyServer(proxyUrl) : null;
    const baseTemp = typeof tmpdir === 'function' ? tmpdir() : tmpdir;

    if (requestedPersistent) {
      const candidateDir = persistentUserDataDir.trim();
      const candidateKey = normalizeDirKey(candidateDir, platform);
      let tracked = activeByDir.get(candidateKey) || null;
      let diskMeta = tracked ? null : await readManagedSessionMeta(fs, candidateDir);
      let diskMetaAlive = false;
      if (diskMeta) {
        diskMetaAlive = await checkProcessAlive(diskMeta.pid);
        if (!diskMetaAlive) {
          await removeManagedSessionMeta(fs, candidateDir, diskMeta.pid);
          diskMeta = null;
        }
      }

      const managedOwner = tracked
        ? {
          source: 'memory',
          pid: tracked.pid,
          proxied: tracked.proxied,
          proxyServer: tracked.proxyServer,
          session: tracked,
        }
        : (diskMetaAlive && diskMeta
          ? {
            source: 'disk',
            pid: diskMeta.pid,
            proxied: diskMeta.proxied,
            proxyServer: diskMeta.proxyServer,
            session: null,
          }
          : null);

      const managedMatchesProxy = Boolean(
        managedOwner
        && managedOwner.proxied === desiredProxied
        && managedOwner.proxyServer === desiredProxyServer,
      );
      const managedMismatchesProxy = Boolean(managedOwner && !managedMatchesProxy);

      // State A/B: Managed verify browser with identical proxy configuration is already running ->
      // issue clean single-instance handoff into the persistent profile (no blank temp fallback).
      if (managedMatchesProxy) {
        await fs.mkdir(candidateDir, { recursive: true });
        assertOpenEpoch(startedEpoch);
        const observeMs = Number.isFinite(handoffProbeMs) && handoffProbeMs > 0
          ? Math.min(350, Math.max(50, Math.round(handoffProbeMs)))
          : 250;
        const handedLaunch = await spawnIsolatedBrowserInstance({
          detected,
          url,
          userDataDir: candidateDir,
          isPersistent: true,
          isHandoffLaunch: true,
          environmentMode,
          proxyReady,
          proxyUrl: desiredProxyServer,
          exitGeo,
          onClosed,
          observeHandoffMs: observeMs,
          expectedCloseEpoch: startedEpoch,
        });
        assertOpenEpoch(startedEpoch);
        const didHandOff = Boolean(handedLaunch.exited);
        const ownerClose = didHandOff
          ? (managedOwner.session
            ? managedOwner.session.close
            : (opts = {}) => terminateManagedProcess(managedOwner.pid, { force: Boolean(opts?.force) }))
          : handedLaunch.sessionRecord.close;

        emitAudit({
          browser: detected.browser,
          environmentMode,
          proxyReady,
          proxied: handedLaunch.launchSpec.proxied,
          fallback: false,
          systemProxyConflict,
          handedOff: didHandOff,
          handoffDetected: false,
          isolatedFallback: false,
          ...(safeHost ? { hostname: safeHost } : {}),
          reason: 'OK',
        });
        return {
          browser: detected.browser,
          executablePath: detected.executablePath,
          userDataDir: candidateDir,
          fallback: false,
          proxied: handedLaunch.launchSpec.proxied,
          handedOff: didHandOff,
          handoffDetected: false,
          isolatedFallback: false,
          close: ownerClose,
        };
      }

      let useIsolatedFallback = false;
      // State C: Managed verify browser is running with DIFFERENT proxy config -> cleanly close it,
      // await lock release, and relaunch in the SAME persistentUserDataDir preserving login cookies.
      if (managedMismatchesProxy) {
        const oldPid = managedOwner.pid || null;
        if (managedOwner.session) {
          await Promise.resolve(managedOwner.session.close({ force: false })).catch(() => {});
        } else if (oldPid) {
          await terminateManagedProcess(oldPid, { force: false });
        }
        assertOpenEpoch(startedEpoch);
        const unlocked = await waitForProfileUnlock(candidateDir, oldPid);
        await removeManagedSessionMeta(fs, candidateDir, oldPid);
        assertOpenEpoch(startedEpoch);
        if (!unlocked) {
          useIsolatedFallback = true;
        }
      } else {
        // State D: No managed owner; check for untracked foreign profile lock (fail-closed redline).
        if (await checkProfileLock(candidateDir)) {
          useIsolatedFallback = true;
        }
        assertOpenEpoch(startedEpoch);
      }

      let isPersistent = !useIsolatedFallback;
      let handoffDetected = useIsolatedFallback;
      let isolatedFallback = useIsolatedFallback;
      let userDataDir;
      if (useIsolatedFallback) {
        userDataDir = await fs.mkdtemp(path.join(baseTemp, 'dingtu-oauth-iso-'));
      } else {
        userDataDir = candidateDir;
        await fs.mkdir(userDataDir, { recursive: true });
      }
      assertOpenEpoch(startedEpoch);

      const observeMs = isPersistent && Number.isFinite(handoffProbeMs) && handoffProbeMs > 0
        ? Math.min(1000, Math.max(0, Math.round(handoffProbeMs)))
        : 0;

      const first = await spawnIsolatedBrowserInstance({
        detected,
        url,
        userDataDir,
        isPersistent,
        isHandoffLaunch: false,
        environmentMode,
        proxyReady,
        proxyUrl: desiredProxyServer,
        exitGeo,
        onClosed,
        observeHandoffMs: observeMs,
        expectedCloseEpoch: startedEpoch,
      });

      // If an untracked foreign process silently absorbed the URL without holding a lock file,
      // preserve fail-closed isolated temp fallback.
      if (first.rapidHandoffExit) {
        handoffDetected = true;
        isolatedFallback = true;
        const isoDir = await fs.mkdtemp(path.join(baseTemp, 'dingtu-oauth-iso-'));
        assertOpenEpoch(startedEpoch);
        const retry = await spawnIsolatedBrowserInstance({
          detected,
          url,
          userDataDir: isoDir,
          isPersistent: false,
          isHandoffLaunch: false,
          environmentMode,
          proxyReady,
          proxyUrl: desiredProxyServer,
          exitGeo,
          onClosed,
          observeHandoffMs: 0,
          expectedCloseEpoch: startedEpoch,
        });
        emitAudit({
          browser: detected.browser,
          environmentMode,
          proxyReady,
          proxied: retry.launchSpec.proxied,
          fallback: false,
          systemProxyConflict,
          handedOff: false,
          handoffDetected: true,
          isolatedFallback: true,
          ...(safeHost ? { hostname: safeHost } : {}),
          reason: 'OK',
        });
        return {
          browser: detected.browser,
          executablePath: detected.executablePath,
          userDataDir: isoDir,
          fallback: false,
          proxied: retry.launchSpec.proxied,
          handedOff: false,
          handoffDetected: true,
          isolatedFallback: true,
          close: retry.sessionRecord.close,
        };
      }

      emitAudit({
        browser: detected.browser,
        environmentMode,
        proxyReady,
        proxied: first.launchSpec.proxied,
        fallback: false,
        systemProxyConflict,
        handedOff: false,
        handoffDetected,
        isolatedFallback,
        ...(safeHost ? { hostname: safeHost } : {}),
        reason: 'OK',
      });
      return {
        browser: detected.browser,
        executablePath: detected.executablePath,
        userDataDir,
        fallback: false,
        proxied: first.launchSpec.proxied,
        handedOff: false,
        handoffDetected,
        isolatedFallback,
        close: first.sessionRecord.close,
      };
    }

    const userDataDir = await fs.mkdtemp(path.join(baseTemp, 'dingtu-oauth-'));
    assertOpenEpoch(startedEpoch);
    const launched = await spawnIsolatedBrowserInstance({
      detected,
      url,
      userDataDir,
      isPersistent: false,
      isHandoffLaunch: false,
      environmentMode,
      proxyReady,
      proxyUrl: desiredProxyServer,
      exitGeo,
      onClosed,
      observeHandoffMs: 0,
      expectedCloseEpoch: startedEpoch,
    });
    emitAudit({
      browser: detected.browser,
      environmentMode,
      proxyReady,
      proxied: launched.launchSpec.proxied,
      fallback: false,
      systemProxyConflict,
      handedOff: false,
      handoffDetected: false,
      isolatedFallback: false,
      ...(safeHost ? { hostname: safeHost } : {}),
      reason: 'OK',
    });
    return {
      browser: detected.browser,
      executablePath: detected.executablePath,
      userDataDir,
      fallback: false,
      proxied: launched.launchSpec.proxied,
      handedOff: false,
      handoffDetected: false,
      isolatedFallback: false,
      close: launched.sessionRecord.close,
    };
  }

  async function closeAll({ force = false } = {}) {
    closeEpoch += 1;
    const sessions = [...activeSessions];
    if (!sessions.length) return;
    await Promise.allSettled(sessions.map(sessionRecord => Promise.resolve().then(() => sessionRecord.close({ force }))));
    for (const sessionRecord of sessions) {
      activeSessions.delete(sessionRecord);
      if (activeByDir.get(sessionRecord.dirKey) === sessionRecord) {
        activeByDir.delete(sessionRecord.dirKey);
      }
    }
  }

  function dispose() {
    closeEpoch += 1;
    for (const sessionRecord of [...activeSessions]) {
      try { sessionRecord.close({ force: true }); } catch {}
    }
    activeSessions.clear();
    activeByDir.clear();
  }

  return Object.freeze({
    openOAuthWindow,
    closeAll,
    dispose,
    activeCount: () => activeSessions.size,
  });
}
