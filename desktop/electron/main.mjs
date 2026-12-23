import { app, BrowserWindow, clipboard, dialog, session, ipcMain, safeStorage, powerMonitor, shell } from 'electron';
import net from 'node:net';
import path from 'node:path';
import { existsSync, openSync, writeFileSync, readFileSync, closeSync, unlinkSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildPreloadArguments,
  ensureVerifiedWindowsSingBoxRuntime,
  resolvePortalUrl,
  resolveSingBoxBinary,
} from './runtime-contract.mjs';
import { createControlClient, getServerAlignedNow, sanitizeRevokeDetails } from './control-client.mjs';
import { loadProductionTrust } from './production-trust.mjs';
import { createProductionTunnelClient } from './production-tunnel.mjs';
import { createProductionProxyController } from './production-proxy.mjs';
import { createDeviceAuthHost } from './device-auth.mjs';
import { createDeviceSessionStore } from './device-session-store.mjs';
import { createElectronDeviceSessionBackend } from './electron-device-session-store.mjs';
import { matchesDesktopUrl, registerDesktopIpc } from './desktop-ipc.mjs';
import { createAppLauncher } from './app-launcher.mjs';
import { createAppProcessRestarter } from './app-process-restarter.mjs';
import { createAgentInstanceHost } from './agent-instance-host.mjs';
import { createAntigravityComposerCapsuleController } from './app-composer-capsule.mjs';
import { createLocalProxySupervisor } from './local-proxy.mjs';
import { createAuthAuditLogger } from './auth-audit.mjs';
import { createIsolatedBrowserHost } from './isolated-browser.mjs';
import { createStableAccountScopeStore } from './safe-environment.mjs';
import { createHostNetworkTopologyDetector } from './host-network-topology.mjs';
import { createEnvironmentModeController, isTunnelEnvironmentMode } from './environment-mode.mjs';
import { createRelayDirectoryCache } from './relay-directory.mjs';
import { createConcurrencyPolicy } from './concurrency-policy.mjs';
import { computeJitteredRefreshIntervalMs, createWorkbenchAccountManager } from './workbench-accounts.mjs';
import { createOAuthAccountFlowManager } from './oauth-account-flow.mjs';
import { createInAppAuthBrowser } from './oauth-browser-window.mjs';
import { createExternalOAuthBrowser } from './external-oauth-browser.mjs';
import { createLocalUsageScanner } from './local-usage-scanner.mjs';
import { createWakeupScheduler } from './wakeup-scheduler.mjs';
import { createTelemetrySyncer, classifyProcessErrorCode } from './telemetry-sync.mjs';
import { projectClientRead } from './client-projection.mjs';
import { createAppLaunchPathStore } from './app-launch-paths.mjs';
import { listWorkbenchAgentAdapters } from './builtin-agent-adapters.mjs';
import { runMsixLaunchHelperFromArgv, getDefaultMsixJobDir } from './msix-launch-helper.mjs';
import { buildFloatingQuotaSnapshot, createFloatingQuotaCardController } from './floating-quota-card.mjs';
import { createExitPoolScheduler, createMultiExitFailoverCoordinator } from './exit-pool-scheduler.mjs';

const msixHelperResult = runMsixLaunchHelperFromArgv(process.argv);
if (msixHelperResult.handled) {
  app.exit(msixHelperResult.ok ? 0 : 1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const portalUrl = resolvePortalUrl(process.env.NOYA_PORTAL_URL || (app.isPackaged ? 'https://dingtu.noyapi.cn/assistant/' : 'http://127.0.0.1:4174/assistant/'), { production: app.isPackaged || process.env.NODE_ENV === 'production' });
const localPortalUrl = pathToFileURL(path.join(here, 'index.html')).toString();
const preloadArguments = buildPreloadArguments({
  platform: process.platform,
  apiBase: process.env.NOYA_API_BASE || '',
  localProxyPort: process.env.NOYA_LOCAL_PROXY_PORT,
  production: app.isPackaged || process.env.NODE_ENV === 'production',
});
let authHost;
let agentHost;
let localProxy;
let mainWindow = null;
let unregisterDesktopIpc = null;
let proxyController = null;
let isolatedBrowser = null;
let environmentController = null;
let relayDirectoryCache = null;
let concurrencyPolicy = null;
let accountScopeStore = null;
let workbenchAccounts = null;
let oauthFlowManager = null;
let externalOAuthBrowser = null;
let inAppAuthBrowser = null;
let localUsageScanner = null;
let wakeupScheduler = null;
let telemetrySyncer = null;
let hostNetworkTopology = null;
let composerCapsule = null;
let appLaunchPaths = null;
let floatingQuotaCard = null;
let exitPoolScheduler = null;
let multiExitCoordinator = null;
let autoRefreshWatchdogTimer = null;
let authAudit;
function stopExitRecoveryLoop() {
  try { multiExitCoordinator?.stopRecoveryLoop?.(); } catch {}
}

const userDataDir = app.getPath('userData');
const instanceLockPath = path.join(userDataDir, 'dingtu-instance.lock');
let instanceLockFd = null;
let activationServer = null;
let singleInstanceLock = msixHelperResult.handled ? false : app.requestSingleInstanceLock();
function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function readInstanceRecord() {
  try { const value = JSON.parse(readFileSync(instanceLockPath, 'utf8')); return value && Number.isInteger(value.pid) && Number.isInteger(value.port) ? value : null; } catch { return null; }
}
function pidIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function acquireInstanceFileLock() {
  mkdirSync(userDataDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { instanceLockFd = openSync(instanceLockPath, 'wx'); writeFileSync(instanceLockFd, JSON.stringify({ pid: process.pid, port: 0 })); return true; }
    catch (error) {
      if (error?.code !== 'EEXIST') return false;
      const record = readInstanceRecord();
      if (record?.pid && record.pid !== process.pid && pidIsAlive(record.pid)) return false;
      try { unlinkSync(instanceLockPath); } catch {}
    }
  }
  return false;
}
function publishActivationPort(port) {
  try { writeFileSync(instanceLockPath, JSON.stringify({ pid: process.pid, port })); } catch {}
}
async function startActivationServer() {
  await new Promise((resolve, reject) => {
    activationServer = net.createServer(socket => { socket.on('error', () => {}); socket.on('data', () => focusMainWindow()); socket.end('ok'); });
    activationServer.once('error', reject);
    activationServer.listen(0, '127.0.0.1', () => { activationServer.removeListener('error', reject); publishActivationPort(activationServer.address().port); resolve(); });
  });
}
async function activateExistingInstance() {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const record = readInstanceRecord();
    if (record?.port > 0) {
      const sent = await new Promise(resolve => { const socket = net.createConnection({ host: '127.0.0.1', port: record.port }, () => { socket.end('activate'); resolve(true); }); socket.on('error', () => resolve(false)); });
      if (sent) return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}
function releaseInstanceFileLock() {
  try { activationServer?.close(); } catch {}
  if (instanceLockFd !== null) { try { closeSync(instanceLockFd); } catch {} instanceLockFd = null; }
  try { const record = readInstanceRecord(); if (record?.pid === process.pid) unlinkSync(instanceLockPath); } catch {}
}
let instanceOwner = singleInstanceLock ? acquireInstanceFileLock() : false;
if (singleInstanceLock && instanceOwner) app.on('second-instance', focusMainWindow);

async function ensureLocksForLaunch() {
  return singleInstanceLock && instanceOwner;
}

async function createWindow() {
  const win = new BrowserWindow({
    show: false,
    width: 1300, height: 860, minWidth: 960, minHeight: 640,
    backgroundColor: '#f5f6fb',
    icon: path.join(here, 'assets/branding/dingtu-round-transparent.png'),
    webPreferences: { preload: path.join(here, 'preload.cjs'), additionalArguments: [...preloadArguments], contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true },
  });
  mainWindow = win;
  if (!globalThis.__dingtuMainCspInstalled && session?.defaultSession?.webRequest?.onHeadersReceived) {
    globalThis.__dingtuMainCspInstalled = true;
    const MAIN_WINDOW_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none';";
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      try {
        if (!details || !mainWindow || mainWindow.isDestroyed() || details.webContentsId !== mainWindow.webContents?.id) {
          callback({ cancel: false });
          return;
        }
        const nextHeaders = { ...(details.responseHeaders || {}) };
        nextHeaders['Content-Security-Policy'] = [MAIN_WINDOW_CSP];
        callback({ responseHeaders: nextHeaders });
      } catch {
        try { callback({ cancel: false }); } catch {}
      }
    });
  }
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, raw) => { if (!matchesDesktopUrl(raw, localPortalUrl)) event.preventDefault(); });
  win.webContents.on('render-process-gone', (_event, details) => {
    const code = details?.reason === 'oom' ? 'ENOMEM' : 'RENDERER_PROCESS_GONE';
    try { authAudit?.write?.('process_exception', { code }); } catch {}
    try {
      telemetrySyncer?.recordEvent?.({
        category: 'diagnostic',
        action: 'renderer_process_gone',
        stage: 'core_crash',
        status: 'error',
        severity: 'fatal',
        errorCode: code,
        retryable: true,
      });
      void telemetrySyncer?.flushFast?.().catch(() => {});
    } catch {}
  });
  if (!authHost) {
    const baseUrl = process.env.NOYA_API_BASE || new URL(portalUrl).origin;
    const backend = createElectronDeviceSessionBackend({ platform: process.platform, safeStorage,
      filePath: path.join(app.getPath('userData'), 'noya-device-session-v1.bin') });
    const store = createDeviceSessionStore({ platform: process.platform, backend, key: 'Noya/DeviceSession/v1' });
    authAudit = createAuthAuditLogger({ directory: app.getPath('logs') });
    hostNetworkTopology = createHostNetworkTopologyDetector();
    relayDirectoryCache = createRelayDirectoryCache();
    const closeAllManagedBrowsers = async () => {
      try { await Promise.resolve(oauthFlowManager?.cancelAll?.({ reason: '网络环境已切换，已取消进行中的授权。' })); } catch {}
      try { inAppAuthBrowser?.closeAll?.(); } catch {}
      try { await Promise.resolve(isolatedBrowser?.closeAll?.()); } catch {}
      try { await Promise.resolve(externalOAuthBrowser?.closeAll?.({ force: false })); } catch {}
    };
    const alignedNow = () => getServerAlignedNow();
    const formatExitProxyLabel = route => {
      if (!route || typeof route !== 'object') return null;
      const cc = typeof route.countryCode === 'string' ? route.countryCode.trim().toUpperCase() : '';
      const region = typeof route.regionLabel === 'string' ? route.regionLabel.trim() : '';
      if (cc && region) {
        const upperRegion = region.toUpperCase();
        const nextCh = upperRegion.slice(cc.length, cc.length + 1);
        if (upperRegion === cc || (upperRegion.startsWith(cc) && /^[\s\-·_:/|]/.test(nextCh))) return region;
        return `${cc}-${region}`;
      }
      return region || cc || null;
    };
    multiExitCoordinator = createMultiExitFailoverCoordinator({
      exitPoolScheduler: () => exitPoolScheduler,
      localProxy: () => localProxy,
      now: alignedNow,
    });
    const syncRelayFailoverOverrides = () => multiExitCoordinator.syncRelayFailoverOverrides();
    const handleMultiExitDataPlaneError = info => multiExitCoordinator.handleDataPlaneError(info);
    const startExitRecoveryLoop = () => multiExitCoordinator.startRecoveryLoop();
    const stopExitRecoveryLoop = () => multiExitCoordinator.stopRecoveryLoop();
    environmentController = createEnvironmentModeController({
      initialMode: 'safe_tunnel',
      stopTunnel: () => (proxyController?.stopAndWait ? proxyController.stopAndWait() : proxyController?.stop?.()),
      closeBrowsers: closeAllManagedBrowsers,
      onAudit: authAudit.write,
    });
    localProxy = createLocalProxySupervisor({
      now: alignedNow,
      onStateChange: value => {
        try { proxyController?.notifyProxyStateChange?.(value); } catch {}
        try { telemetrySyncer?.notifyProxyStateChange?.(value); } catch {}
        if (value.state === 'running') {
          syncRelayFailoverOverrides();
          startExitRecoveryLoop();
        } else {
          stopExitRecoveryLoop();
          if (isTunnelEnvironmentMode(environmentController?.getMode())) {
            void closeAllManagedBrowsers();
          }
        }
      },
      onDataPlaneError: info => {
        try { proxyController?.notifyDataPlaneError?.(info); } catch {}
        void handleMultiExitDataPlaneError(info);
      },
    });
    inAppAuthBrowser = createInAppAuthBrowser({
      BrowserWindow,
      session,
      getParentWindow: () => mainWindow,
      environmentModeProvider: () => environmentController?.getMode?.() || 'safe_tunnel',
      proxyReadyProvider: () => localProxy?.status?.().state === 'running',
      iconPath: path.join(here, 'assets/branding/dingtu-round-transparent.png'),
    });
    authHost = createDeviceAuthHost({ platform: ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]), appVersion: app.getVersion(), deviceName: '定途桌面端', store, now: alignedNow,
      createClient: options => createControlClient({ baseUrl, production: app.isPackaged || process.env.NODE_ENV === 'production', ...options }),
      openExternal: async url => {
        const allowedLoopbackOrigins = [];
        try {
          const redirectUri = new URL(url).searchParams.get('redirect_uri');
          if (redirectUri) allowedLoopbackOrigins.push(new URL(redirectUri).origin);
        } catch {}
        if (!app.isPackaged) {
          try { allowedLoopbackOrigins.push(new URL(baseUrl).origin); } catch {}
        }
        return await inAppAuthBrowser.openOAuthWindow({
          appId: 'dingtu-auth',
          url,
          title: '定途账号授权登录',
          allowedLoopbackOrigins,
          proxyPolicy: 'direct',
          onClosed: () => { void authHost?.cancelLogin?.(); },
        });
      },
      onAudit: authAudit.write,
      onTelemetryEvent: payload => { try { telemetrySyncer?.recordEvent?.(payload); } catch {} },
      onLatencySample: sample => { try { telemetrySyncer?.recordLatencySample?.(sample); } catch {} },
      onSessionInvalid: info => {
        relayDirectoryCache?.clear();
        concurrencyPolicy?.clear();
        accountScopeStore?.clearActiveSession?.();
        environmentController?.updateExitGeo(null);
        proxyController?.stop();
        telemetrySyncer?.notifyProxyStateChange?.({ state: 'stopped' });
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
          const code = typeof info?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(info.code) ? info.code : 'SESSION_INVALID';
          const details = sanitizeRevokeDetails(info?.details);
          mainWindow.webContents.send('noya:auth-invalidated', details ? { code, details } : { code });
        }
      },
      onSessionRefreshed: () => { proxyController?.notifySessionRefreshed(); telemetrySyncer?.notifySessionReady?.(); } });
    accountScopeStore = createStableAccountScopeStore({
      filePath: path.join(app.getPath('userData'), 'noya-account-scope-v1.json'),
      fallbackDeviceIdProvider: () => authHost?.snapshot?.().device?.id ?? null,
    });
    concurrencyPolicy = createConcurrencyPolicy({
      resolveCustomerType: async () => {
        const me = projectClientRead('me', await authHost.read('me', {}));
        accountScopeStore?.observeProjectedRead?.('me', me, authHost?.snapshot?.().device?.id ?? null);
        return me.user.customerType;
      },
    });
    const runtimeDir = app.isPackaged
      ? path.join(process.resourcesPath, 'sing-box')
      : path.join(here, '..', 'runtime', 'sing-box');
    const persistentRuntimeDir = path.join(userDataDir, 'runtime', 'sing-box');
    const resolveEffectiveRuntimeBinary = () => {
      if (process.platform === 'win32' && process.arch === 'x64' && app.isPackaged) {
        try {
          const ensured = ensureVerifiedWindowsSingBoxRuntime({
            bundledRuntimeDir: runtimeDir,
            persistentRuntimeDir,
            platform: process.platform,
            arch: process.arch,
          });
          if (ensured.binaryPath) return ensured.binaryPath;
        } catch {}
      }
      return resolveSingBoxBinary({ runtimeDir, platform: process.platform, arch: process.arch });
    };
    const runtimeBinary = resolveEffectiveRuntimeBinary();
    const runtimeConfig = path.join(app.getPath('userData'), 'noya-sing-box-runtime.json');
    const releaseTrust = loadProductionTrust(path.join(here, 'assets/production-trust.json'));
    exitPoolScheduler = createExitPoolScheduler({
      now: alignedNow,
      onStateChange: () => {
        syncRelayFailoverOverrides();
        try { proxyController?.refreshHeartbeatCadence?.(); } catch {}
        try {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('noya:accounts-updated', { appId: '', accountId: '' });
          }
        } catch {}
      },
      onAllExitsUnavailable: info => {
        try {
          void proxyController?.requestEmergencyFailover?.(info);
        } catch {}
      },
    });
    proxyController = createProductionProxyController({
      auth: authHost, proxy: localProxy, binary: runtimeBinary, resolveBinary: resolveEffectiveRuntimeBinary, configPath: runtimeConfig,
      serverNow: alignedNow,
      hasDegradedExitProvider: () => Boolean(exitPoolScheduler?.hasDegradedOrFailoverExit?.()),
      hasBinary: candidate => Boolean(candidate) && existsSync(candidate),
      probeNetworkTopology: opts => hostNetworkTopology.probe(opts),
      extraProcessNamesProvider: () => {
        const entries = appLaunchPaths?.list?.()?.entries;
        return entries && typeof entries === 'object' ? Object.values(entries) : [];
      },
      controlOrigin: baseUrl,
      productionOrigin: releaseTrust.origin,
      closeBrowsers: () => {
        if (isTunnelEnvironmentMode(environmentController?.getMode())) return closeAllManagedBrowsers();
        return undefined;
      },
      onAudit: authAudit.write,
      onTelemetryEvent: payload => { try { telemetrySyncer?.recordEvent?.(payload); } catch {} },
      onLatencySample: sample => { try { telemetrySyncer?.recordLatencySample?.(sample); } catch {} },
      onBindingChanged: info => {
        try {
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('noya:binding-changed', {
              previousBindingRevision: typeof info?.previousBindingRevision === 'string' ? info.previousBindingRevision : null,
              bindingRevision: typeof info?.bindingRevision === 'string' ? info.bindingRevision : null,
            });
          }
        } catch {}
      },
      onExitPoolUpdated: (pool, meta) => {
        try { exitPoolScheduler?.updateExitPool?.(pool, meta); } catch {}
        try { workbenchAccounts?.onExitPoolUpdated?.(); } catch {}
        syncRelayFailoverOverrides();
        try { proxyController?.refreshHeartbeatCadence?.(); } catch {}
      },
      onOriginResolved: info => {
        try {
          telemetrySyncer?.setActiveOrigin?.(info);
          if (!info?.isRenewal) {
            void telemetrySyncer?.runLatencyProbe?.({
              trigger: 'connect',
              originHost: info?.originHost || null,
              originIp: info?.originIp || null,
              originPort: info?.originPort || 443,
              dnsMs: info?.dnsMs ?? null,
            }).catch(() => {});
          }
        } catch {}
      },
      onQuickReprobeRequested: () => {
        try {
          void telemetrySyncer?.runLatencyProbe?.({ trigger: 'periodic' })?.catch?.(() => {});
        } catch {}
      },
      loadTransport() {
        const trustPath = path.join(here, 'assets/production-trust.json');
        const trust = loadProductionTrust(trustPath);
        return createProductionTunnelClient({ origin: trust.origin, trustedKeys: trust.keys, now: alignedNow });
      },
    });
    const helperExe = process.platform === 'win32' && !app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE
      ? process.env.PORTABLE_EXECUTABLE_FILE
      : process.execPath;
    appLaunchPaths = createAppLaunchPathStore({
      filePath: path.join(app.getPath('userData'), 'app-launch-paths.json'),
      platform: process.platform,
      onChange: () => {
        try { proxyController?.syncManagedProcesses?.(); } catch {}
      },
    });
    const launcher = createAppLauncher({
      platform: process.platform,
      pathStore: appLaunchPaths,
      helperExecPath: helperExe,
      helperAppPath: app.isPackaged ? null : (app.getAppPath?.() || here),
      msixJobDir: getDefaultMsixJobDir(),
    });
    const processRestarter = createAppProcessRestarter({ platform: process.platform });
    agentHost = createAgentInstanceHost({
      platform: ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]),
      launcher,
      isAuthenticated: () => authHost.snapshot().status === 'authenticated',
      isProxyReady: () => localProxy.status().state === 'running',
      environmentModeProvider: () => environmentController.getMode(),
      exitRouteResolver: opts => {
        const route = workbenchAccounts?.resolveAccountExitRoute?.({
          appId: opts?.appId,
          accountId: opts?.accountId || opts?.instanceId,
          assignIfMissing: true,
          strictDensity: false,
        }) || null;
        if (!route) return null;
        const proxyLabel = formatExitProxyLabel(route);
        return proxyLabel ? { ...route, proxyLabel } : route;
      },
      relayResolver: relayId => relayDirectoryCache.resolveActiveRelay(relayId),
      scopeProvider: () => accountScopeStore.resolveScope(),
      onInstanceExit: info => {
        if (info?.shellActivated === true && info?.exitCode === 0) return;
        if (info?.id && composerCapsule) {
          try { void composerCapsule.detach?.(info.id, { disposeRemote: false }); } catch {}
        }
      },
      profileRootDir: app.getPath('userData'),
    });
    isolatedBrowser = createIsolatedBrowserHost({
      BrowserWindow, session,
      isAuthenticated: () => authHost.snapshot().status === 'authenticated',
      isProxyReady: () => localProxy.status().state === 'running',
      scopeProvider: () => accountScopeStore.resolveScope(),
      legacyScopesProvider: () => accountScopeStore.resolveLegacyScopes(),
      slotCookieSeedProvider: opts => workbenchAccounts?.getSlotCookieSeed?.(opts) || null,
      profileRootDir: app.getPath('userData'),
      defaultEngineProvider: () => workbenchAccounts?.settingsGet?.()?.webContainerEngine || 'electron',
      environmentModeProvider: () => environmentController.getMode(),
      exitRouteResolver: opts => workbenchAccounts?.resolveAccountExitRoute?.({
        appId: opts?.appId,
        accountId: opts?.alias || opts?.instanceId,
        assignIfMissing: true,
        strictDensity: false,
      }) || null,
      onTelemetryEvent: payload => { try { telemetrySyncer?.recordEvent?.(payload); } catch {} },
      onLatencySample: sample => { try { telemetrySyncer?.recordLatencySample?.(sample); } catch {} },
      onAuthorizedSession: async payload => {
        if (!workbenchAccounts || typeof workbenchAccounts.upsertAuthorizedAccount !== 'function') return;
        const targetAppId = payload.appId === 'gemini' ? 'gemini-web' : payload.appId;
        const saved = await workbenchAccounts.upsertAuthorizedAccount({
          appId: targetAppId,
          alias: payload.alias || 'main',
          email: payload.email || null,
          label: payload.label || '',
          plan: payload.plan || null,
          usageData: payload.usageData || null,
          oauthToken: payload.accessToken || null,
          refreshToken: payload.refreshToken || null,
          quotaState: payload.usageData ? 'synced' : 'container_ready',
          source: 'isolated-container',
          extraMeta: {
            cookieName: payload.cookieName || null,
            sessionCookie: payload.cookieValue || null,
            ...(payload.viewerId ? { viewerId: payload.viewerId } : {}),
            ...(payload.cookieHeader ? { cookieHeader: payload.cookieHeader } : {}),
            ...(Array.isArray(payload.capturedCookies) && payload.capturedCookies.length ? { capturedCookies: payload.capturedCookies } : {}),
            ...(payload.localStorageSeed && typeof payload.localStorageSeed === 'object' ? { localStorageSeed: payload.localStorageSeed } : {}),
            ...(payload.authSource ? { authSource: payload.authSource } : {}),
            ...(payload.extraMeta || {}),
          },
        });
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('noya:accounts-updated', {
            appId: targetAppId,
            accountId: saved?.id || payload.alias || 'main',
          });
        }
      },
    });

    externalOAuthBrowser = createExternalOAuthBrowser({
      environmentModeProvider: () => environmentController.getMode(),
      proxyReadyProvider: () => localProxy.status().state === 'running',
      systemProxyConflictProvider: () => Boolean(hostNetworkTopology?.getCached?.()?.systemProxy?.detected),
      onAudit: authAudit.write,
      openExternalFallback: url => shell.openExternal(url),
    });
    const verifyProfileRootDir = path.join(app.getPath('userData'), 'verify-profiles');
    workbenchAccounts = createWorkbenchAccountManager({
      platform: ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]),
      filePath: path.join(app.getPath('userData'), 'dingtu-workbench-accounts-v1.bin'),
      safeStorage,
      launcher,
      environmentModeProvider: () => environmentController.getMode(),
      exitPoolScheduler,
      proxyUrlProvider: () => localProxy.status().state === 'running' ? 'http://127.0.0.1:17899' : null,
      webSessionProber: opts => isolatedBrowser.probeAccountSession(opts),
      openVerificationBrowser: opts => externalOAuthBrowser.openOAuthWindow(opts),
      verifyProfileRootDir,
      onPurgeAccountContainer: opts => isolatedBrowser?.purgeSlot?.(opts),
      onAudit: authAudit.write,
    });
    const buildCodexCapsuleSnapshot = () => {
      try {
        const listed = workbenchAccounts?.list?.('codex');
        const accts = Array.isArray(listed?.accounts) ? listed.accounts : [];
        const active = accts.find(a => a.isActive) || accts[0] || null;
        if (!active) return null;
        const qs = Array.isArray(active.quotas) ? active.quotas : [];
        const q5h = qs.find(q => /5h/i.test(String(q.id || '')) || /5h/i.test(String(q.label || ''))) || qs[0] || null;
        const qWk = qs.find(q => /week|7d|周/i.test(String(q.id || '')) || /week|7d|周/i.test(String(q.label || ''))) || qs[1] || null;
        return {
          label: active.email || active.label || active.id,
          plan: active.plan || null,
          pct5h: q5h?.remainingPct ?? null,
          reset5h: q5h?.resetAt || null,
          pctWeekly: qWk?.remainingPct ?? null,
          resetWeekly: qWk?.resetAt || null,
          updatedAt: active.lastCheckedAt || active.updatedAt || null,
        };
      } catch {
        return null;
      }
    };
    composerCapsule = createAntigravityComposerCapsuleController({
      isEnabledProvider: () => Boolean(workbenchAccounts?.settingsGet?.()?.antigravityComposerCapsule),
      isAppEnabledProvider: appId => {
        const st = workbenchAccounts?.settingsGet?.();
        if (appId === 'antigravity') return Boolean(st?.antigravityComposerCapsule);
        if (appId === 'codex-desktop') return Boolean(st?.codexComposerCapsule);
        return false;
      },
      environmentModeProvider: () => environmentController.getMode(),
      codexQuotaProvider: buildCodexCapsuleSnapshot,
      onAudit: authAudit.write,
    });
    const lastRelaySwitchAtByApp = new Map();
    floatingQuotaCard = createFloatingQuotaCardController({
      BrowserWindow,
      ipcMain,
      htmlPath: path.join(here, 'floating-card.html'),
      preloadPath: path.join(here, 'floating-card-preload.cjs'),
      getSnapshot: () => buildFloatingQuotaSnapshot(workbenchAccounts?.list?.() || null),
      onRefresh: async () => {
        if (authHost?.snapshot?.().status !== 'authenticated' || !workbenchAccounts?.refreshQuota) return;
        const target = workbenchAccounts.getAutoRefreshTarget?.();
        if (!target?.appId || !target?.accountId) return;
        await workbenchAccounts.refreshQuota({ appId: target.appId, accountId: target.accountId }).catch(() => null);
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('noya:accounts-updated', { appId: target.appId, accountId: target.accountId });
        }
      },
      onRelaySwitch: async ({ appId, accountId }) => {
        if (!workbenchAccounts || typeof workbenchAccounts.switchAccount !== 'function') return;
        let antigravityWasRunning = false;
        if (appId === 'antigravity' && processRestarter && typeof processRestarter.isAppRunning === 'function' && typeof processRestarter.closeAppProcesses === 'function') {
          const probe = await Promise.resolve(processRestarter.isAppRunning('antigravity')).catch(() => ({ running: false }));
          if (probe?.running) {
            antigravityWasRunning = true;
            try {
              const tracked = typeof agentHost?.list === 'function' ? agentHost.list() : [];
              for (const item of tracked) {
                if (item?.appId !== 'antigravity' || !['starting', 'running'].includes(item.status)) continue;
                try { await agentHost.stop(item.id); } catch {}
              }
            } catch {}
            const closeRes = await processRestarter.closeAppProcesses('antigravity');
            if (closeRes?.timedOut || Number(closeRes?.remainingCount ?? 0) !== 0) return;
          }
        }
        await workbenchAccounts.switchAccount({ appId, accountId });
        lastRelaySwitchAtByApp.set(appId, Date.now());
        if (antigravityWasRunning && agentHost && typeof agentHost.ensure === 'function' && typeof agentHost.start === 'function') {
          try {
            const ensured = agentHost.ensure({ alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [] });
            await Promise.resolve(agentHost.start(ensured?.id || 'antigravity-main', { accountId })).catch(() => null);
          } catch {}
        }
        telemetrySyncer?.recordEvent?.({ category: 'account_switch', action: 'account_relay_switched', appId, stage: 'account_switch', status: 'ok', severity: 'info' });
      },
      onFocusMain: () => focusMainWindow(),
      onClosed: () => {
        try {
          if (workbenchAccounts?.settingsGet?.()?.floatingQuotaCard) {
            workbenchAccounts.settingsUpdate({ floatingQuotaCard: false });
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
              mainWindow.webContents.send('noya:accounts-updated', { appId: '', accountId: '' });
            }
          }
        } catch {}
      },
      onAudit: authAudit.write,
    });
    oauthFlowManager = createOAuthAccountFlowManager({
      openOAuthWindow: opts => {
        const verifyDir = opts?.persistentUserDataDir
          || workbenchAccounts?.getVerifyProfileDir?.({ appId: opts?.appId, alias: opts?.alias })
          || null;
        return externalOAuthBrowser.openOAuthWindow({
          ...opts,
          allowSystemFallback: false,
          ...(verifyDir ? { persistentUserDataDir: verifyDir } : {}),
        });
      },
      openWebLoginWindow: opts => inAppAuthBrowser.openWebLoginWindow(opts),
      environmentModeProvider: () => environmentController.getMode(),
      proxyUrlProvider: () => localProxy.status().state === 'running' ? 'http://127.0.0.1:17899' : null,
      exitRouteResolver: opts => workbenchAccounts?.resolveAccountExitRoute?.({
        appId: opts?.appId,
        accountId: opts?.accountId || opts?.alias,
        allocationId: opts?.allocationId || null,
        assignIfMissing: false,
        strictDensity: 'auto',
      }) || null,
      recordExitTransport: (allocationId, result) => {
        try { exitPoolScheduler?.recordTransportResult?.(allocationId, result); } catch {}
      },
      resolveOAuthProfile: opts => workbenchAccounts?.resolveOAuthProfile?.(opts) || null,
      verifyProfileRootDir,
      onAccountAuthorized: payload => workbenchAccounts.upsertAuthorizedAccount(payload),
      onAudit: authAudit.write,
    });
    if (autoRefreshWatchdogTimer) {
      clearInterval(autoRefreshWatchdogTimer);
      autoRefreshWatchdogTimer = null;
    }
    let autoRefreshNextDueAt = 0;
    let autoRefreshLastMins = 0;
    autoRefreshWatchdogTimer = setInterval(async () => {
      try {
        if (!workbenchAccounts || !authHost) return;
        if (authHost.snapshot?.().status !== 'authenticated') return;
        const settings = workbenchAccounts.settingsGet?.();
        const mins = Number(settings?.autoRefreshMinutes) || 0;
        if (mins <= 0) {
          autoRefreshNextDueAt = 0;
          autoRefreshLastMins = 0;
          return;
        }
        const mode = environmentController?.getMode?.() === 'own_network' ? 'own_network' : 'safe_tunnel';
        const safeReady = mode === 'own_network' || localProxy?.status?.().state === 'running';
        if (!safeReady) return;
        if (workbenchAccounts.isQuotaRefreshInFlight?.()) return;
        const nowMs = Date.now();
        if (autoRefreshLastMins !== mins || autoRefreshNextDueAt <= 0) {
          autoRefreshLastMins = mins;
          const lastAt = Number(workbenchAccounts.getLastQuotaRefreshAt?.()) || 0;
          const anchor = lastAt > 0 ? lastAt : nowMs;
          autoRefreshNextDueAt = anchor + computeJitteredRefreshIntervalMs(mins);
        }
        if (nowMs < autoRefreshNextDueAt) return;
        const target = workbenchAccounts.getAutoRefreshTarget?.();
        if (!target?.appId || !target?.accountId) {
          autoRefreshNextDueAt = nowMs + computeJitteredRefreshIntervalMs(mins);
          return;
        }
        try {
          await workbenchAccounts.refreshQuota({ appId: target.appId, accountId: target.accountId });
          try { floatingQuotaCard?.pushUpdate?.(); } catch {}
          if (target.appId === 'codex' || target.appId === 'codex-desktop') {
            try { void composerCapsule?.pushQuotaSnapshot?.('codex-desktop'); } catch {}
          }
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('noya:accounts-updated', { appId: target.appId, accountId: target.accountId });
          }
        } finally {
          autoRefreshNextDueAt = Date.now() + computeJitteredRefreshIntervalMs(mins);
        }
      } catch {}
    }, 15_000);
    autoRefreshWatchdogTimer.unref?.();
    localUsageScanner = createLocalUsageScanner();
    wakeupScheduler = createWakeupScheduler({
      filePath: path.join(app.getPath('userData'), 'dingtu-wakeup-tasks-v1.bin'),
      safeStorage,
      onRunTask: async task => {
        if (task.accountId) {
          await workbenchAccounts.refreshQuota({
            appId: task.appId,
            accountId: task.accountId,
          });
          return { ok: true, message: `${task.appId} 已刷新指定账号配额` };
        }
        const activeTarget = workbenchAccounts.getActiveAccountTarget?.(task.appId);
        if (!activeTarget?.accountId) {
          return { ok: true, message: `${task.appId} 当前无可刷新活跃账号` };
        }
        await workbenchAccounts.refreshQuota({
          appId: activeTarget.appId,
          accountId: activeTarget.accountId,
        });
        return { ok: true, message: `${task.appId} 已刷新当前活跃账号配额` };
      },
    });
    wakeupScheduler.start(60_000);
    telemetrySyncer = createTelemetrySyncer({
      usageScanner: localUsageScanner,
      authHost,
      environment: environmentController,
      proxy: proxyController,
      accounts: workbenchAccounts,
      platform: ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || 'windows'),
      appVersion: app.getVersion(),
      onAudit: authAudit.write,
      onExitProbeFailed: info => {
        try { void proxyController?.notifyExitProbeFailed?.(info); } catch {}
      },
      onExitProbeSucceeded: info => {
        try { proxyController?.notifyExitProbeSucceeded?.(info); } catch {}
      },
    });
    telemetrySyncer.start(15 * 60_000);
    const pickDirectory = async ({ appId } = {}) => {
      const res = await dialog.showOpenDialog(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        title: `选择 ${appId || '应用'} 本地数据目录`,
        properties: ['openDirectory'],
      });
      return res.canceled || !res.filePaths?.[0] ? null : res.filePaths[0];
    };
    const pickExecutable = async ({ appId } = {}) => {
      const filters = process.platform === 'win32'
        ? [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat', 'com'] }]
        : process.platform === 'darwin'
          ? [{ name: '应用程序或可执行文件', extensions: ['app', ''] }]
          : undefined;
      const res = await dialog.showOpenDialog(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        title: `选择 ${appId || '应用'} 可执行文件`,
        properties: ['openFile'],
        ...(filters ? { filters } : {}),
      });
      return res.canceled || !res.filePaths?.[0] ? null : res.filePaths[0];
    };
    // Accept the packaged local renderer and the configured assistant origin.
    unregisterDesktopIpc = registerDesktopIpc({
      ipcMain, getWindow: () => mainWindow, portalUrl: [localPortalUrl, portalUrl],
      host: authHost, agents: agentHost, proxy: proxyController,
      browser: isolatedBrowser, environment: environmentController,
      relayCache: relayDirectoryCache, concurrency: concurrencyPolicy,
      accountScope: accountScopeStore,
      accounts: workbenchAccounts,
      oauth: oauthFlowManager,
      usageScanner: localUsageScanner,
      wakeup: wakeupScheduler,
      pickDirectory,
      pickExecutable,
      launchPaths: appLaunchPaths,
      floatingCard: floatingQuotaCard,
      telemetry: telemetrySyncer,
      processRestarter,
      hostNetworkTopology,
      composerCapsule,
      onAccountSwitched: appId => {
        if (typeof appId === 'string' && appId) lastRelaySwitchAtByApp.set(appId, Date.now());
      },
      portalBaseUrl: baseUrl,
      production: app.isPackaged || process.env.NODE_ENV === 'production',
      openExternalUrl: url => shell.openExternal(url),
      writeClipboardText: text => clipboard.writeText(String(text || '')),
      onAudit: authAudit.write,
      onSyncUnhealthyPool: reason => proxyController?.triggerFastRenew?.(reason),
    });
    const mappedPlat = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || 'windows';
    appLaunchPaths?.scheduleBackgroundScan?.(
      listWorkbenchAgentAdapters(mappedPlat),
      adapter => launcher.detect(adapter),
      { delayMs: 1500 },
    );
    if (workbenchAccounts?.settingsGet?.()?.floatingQuotaCard) {
      void floatingQuotaCard?.open?.().catch(() => {});
    }
  }
  // Always ship and load the reviewed renderer.
  await win.loadURL(localPortalUrl);
}

let processExceptionHooksArmed = false;
function armProcessExceptionHooks() {
  if (processExceptionHooksArmed) return;
  processExceptionHooksArmed = true;
  process.on('uncaughtException', error => {
    const code = classifyProcessErrorCode(error, 'UNCAUGHT_EXCEPTION');
    try { authAudit?.write?.('process_exception', { code }); } catch {}
    try {
      telemetrySyncer?.recordEvent?.({
        category: 'diagnostic',
        action: 'main_uncaught_exception',
        stage: 'core_crash',
        status: 'error',
        severity: 'fatal',
        errorCode: code,
        retryable: false,
      });
      void telemetrySyncer?.flushFast?.().catch(() => {});
    } catch {}
  });
  process.on('unhandledRejection', reason => {
    const code = classifyProcessErrorCode(reason, 'UNHANDLED_REJECTION');
    try { authAudit?.write?.('process_exception', { code }); } catch {}
    try {
      telemetrySyncer?.recordEvent?.({
        category: 'diagnostic',
        action: 'main_unhandled_rejection',
        stage: 'core_crash',
        status: 'error',
        severity: 'fatal',
        errorCode: code,
        retryable: false,
      });
      void telemetrySyncer?.flushFast?.().catch(() => {});
    } catch {}
  });
}

if (!msixHelperResult.handled) {
  app.commandLine?.appendSwitch?.('disable-quic');
  app.whenReady().then(async () => {
    armProcessExceptionHooks();
    const ownsLocks = await ensureLocksForLaunch();
    if (!ownsLocks) {
      if (!instanceOwner) await activateExistingInstance();
      app.quit();
      return;
    }
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      const allowClipboardWrite = permission === 'clipboard-sanitized-write'
        && Boolean(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents && matchesDesktopUrl(webContents.getURL(), localPortalUrl));
      callback(allowClipboardWrite);
    });
    await startActivationServer();
    await createWindow();
    powerMonitor?.on?.('suspend', () => {
      try { telemetrySyncer?.notifySystemSuspend?.(); } catch {}
    });
    powerMonitor?.on?.('resume', () => {
      try { telemetrySyncer?.notifySystemResume?.(); } catch {}
      try { proxyController?.notifySystemResume?.({ force: true }); } catch {}
    });
    powerMonitor?.on?.('unlock-screen', () => {
      try { proxyController?.notifySystemResume?.({ force: false }); } catch {}
    });
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
let quitCleanupCompleted = false;
let quitCleanupInProgress = false;
app.on('before-quit', event => {
  if (!singleInstanceLock || !instanceOwner) return;
  if (quitCleanupCompleted) return;
  if (quitCleanupInProgress) {
    event.preventDefault();
    return;
  }
  const finishQuitCleanup = () => {
    try { releaseInstanceFileLock(); } catch {}
    try { if (autoRefreshWatchdogTimer) { clearInterval(autoRefreshWatchdogTimer); autoRefreshWatchdogTimer = null; } } catch {}
    stopExitRecoveryLoop();
    try { appLaunchPaths?.dispose?.(); } catch {}
    try { floatingQuotaCard?.dispose?.(); } catch {}
    try { telemetrySyncer?.dispose?.(); } catch {}
    try { wakeupScheduler?.dispose?.(); } catch {}
    try { void composerCapsule?.dispose?.(); } catch {}
    try { oauthFlowManager?.dispose?.(); } catch {}
    try { inAppAuthBrowser?.closeAll?.(); } catch {}
    try { externalOAuthBrowser?.dispose?.(); } catch {}
    try { proxyController?.stop(); } catch {}
    try { isolatedBrowser?.closeAll(); } catch {}
    try { localProxy?.stop(); } catch {}
    try { unregisterDesktopIpc?.(); } catch {}
    try { authHost?.close?.(); } catch {}
    multiExitCoordinator = null;
  };
  let shouldAwaitShutdown = false;
  try {
    shouldAwaitShutdown = Boolean(
      (proxyController?.shutdownAndReport && (authHost?.snapshot?.().status === 'authenticated' || localProxy?.isRunning?.()))
      || localProxy?.isRunning?.(),
    );
  } catch {
    shouldAwaitShutdown = false;
  }
  if (!shouldAwaitShutdown) {
    quitCleanupCompleted = true;
    finishQuitCleanup();
    return;
  }
  event.preventDefault();
  quitCleanupInProgress = true;
  // Stop background timers/browsers immediately and await bounded sing-box TUN stop + <=800ms stopped heartbeat
  // without revoking the persisted device login session.
  try { if (autoRefreshWatchdogTimer) { clearInterval(autoRefreshWatchdogTimer); autoRefreshWatchdogTimer = null; } } catch {}
  stopExitRecoveryLoop();
  try { appLaunchPaths?.dispose?.(); } catch {}
  try { floatingQuotaCard?.dispose?.(); } catch {}
  try { telemetrySyncer?.dispose?.(); } catch {}
  try { wakeupScheduler?.dispose?.(); } catch {}
  try { void composerCapsule?.dispose?.(); } catch {}
  try { oauthFlowManager?.dispose?.(); } catch {}
  try { inAppAuthBrowser?.closeAll?.(); } catch {}
  try { externalOAuthBrowser?.dispose?.(); } catch {}
  try { isolatedBrowser?.closeAll(); } catch {}
  const shutdownWork = (() => {
    try {
      return proxyController?.shutdownAndReport
        ? Promise.resolve(proxyController.shutdownAndReport({ timeoutMs: 800, stopTimeoutMs: 1200 }))
        : Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  })();
  void shutdownWork
    .catch(() => {})
    .then(() => {
      try {
        return localProxy?.isRunning?.() && typeof localProxy.stopAndWait === 'function'
          ? localProxy.stopAndWait(1200).catch(() => {})
          : undefined;
      } catch {
        return undefined;
      }
    })
    .finally(() => {
      quitCleanupCompleted = true;
      quitCleanupInProgress = false;
      try { releaseInstanceFileLock(); } catch {}
      try { localProxy?.stop(); } catch {}
      try { unregisterDesktopIpc?.(); } catch {}
      try { authHost?.close?.(); } catch {}
      multiExitCoordinator = null;
      app.quit();
    });
});
