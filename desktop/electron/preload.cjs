'use strict';

// Sandboxed preload is plain JavaScript: only Electron may be required here.
const { contextBridge, ipcRenderer } = require('electron');

function failConfiguration() {
  // Never include argv or a malformed value in errors or diagnostics.
  throw new Error('Invalid Noya desktop configuration');
}

function hasOnlyKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function readConfiguration() {
  const prefix = '--noya-desktop-config=';
  const args = process.argv.filter(value => typeof value === 'string' && value.startsWith(prefix));
  if (args.length !== 1 || args[0].length > 16384) failConfiguration();
  let config;
  try { config = JSON.parse(decodeURIComponent(args[0].slice(prefix.length))); }
  catch { failConfiguration(); }
  if (!hasOnlyKeys(config, ['version', 'platform', 'apiBase', 'localProxy'])
      || config.version !== 1 || !['windows', 'macos', 'linux'].includes(config.platform)
      || typeof config.apiBase !== 'string' || config.apiBase.length > 2048) failConfiguration();
  if (config.apiBase) {
    let url;
    try { url = new URL(config.apiBase); } catch { failConfiguration(); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || url.toString().replace(/\/$/, '') !== config.apiBase) failConfiguration();
  }
  const proxy = config.localProxy;
  if (!hasOnlyKeys(proxy, ['host', 'port', 'http', 'socks5']) || proxy.host !== '127.0.0.1'
      || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535
      || proxy.http !== `http://${proxy.host}:${proxy.port}`
      || proxy.socks5 !== `socks5://${proxy.host}:${proxy.port}`) failConfiguration();
  return config;
}

const config = readConfiguration();
const allowedBrowserApps = [
  'claude', 'chatgpt', 'codex', 'grok', 'gemini', 'metamuse', 'manus',
  'antigravity', 'copilot', 'windsurf', 'kiro', 'cursor',
];
// Port and endpoints originate from runtime-contract.mjs in the main process;
// no second proxy setting, secrets, filesystem, shell, or arbitrary IPC is exposed.
contextBridge.exposeInMainWorld('NoyaDesktop', Object.freeze({
  isDesktop: true,
  platform: config.platform,
  apiBase: config.apiBase,
  localProxy: Object.freeze(config.localProxy),
  auth: Object.freeze({ mode: 'browser-pkce', invoke(operation) {
    if (typeof operation !== 'string' || !/^auth\.(?:status|login|cancel|logout)$/.test(operation)) throw new Error('Invalid Noya desktop operation');
    return ipcRenderer.invoke('noya:desktop', { operation });
  }, onSessionInvalid(listener) {
    if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
    const wrapped = (_event, payload) => {
      try {
        const code = typeof payload?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(payload.code) ? payload.code : 'SESSION_INVALID';
        let details;
        if (payload?.details && typeof payload.details === 'object' && !Array.isArray(payload.details)) {
          const clean = {};
          if (typeof payload.details.revokeReason === 'string' && /^[A-Z0-9_]{1,64}$/.test(payload.details.revokeReason)) {
            clean.revokeReason = payload.details.revokeReason;
          }
          if (typeof payload.details.revokedAt === 'string' && payload.details.revokedAt.length <= 64) {
            clean.revokedAt = payload.details.revokedAt;
          }
          if (typeof payload.details.replacedByPlatform === 'string' && ['windows', 'macos', 'linux', 'ios', 'android'].includes(payload.details.replacedByPlatform)) {
            clean.replacedByPlatform = payload.details.replacedByPlatform;
          }
          if (typeof payload.details.replacedByDeviceName === 'string' && payload.details.replacedByDeviceName.length <= 120) {
            clean.replacedByDeviceName = payload.details.replacedByDeviceName;
          }
          if (typeof payload.details.subscriptionReason === 'string' && ['unsubscribed', 'subscription_expired', 'account_suspended'].includes(payload.details.subscriptionReason)) {
            clean.subscriptionReason = payload.details.subscriptionReason;
          }
          if (payload.details.expiresAt === null && clean.subscriptionReason) {
            clean.expiresAt = null;
          } else if (typeof payload.details.expiresAt === 'string' && payload.details.expiresAt.length <= 64) {
            clean.expiresAt = payload.details.expiresAt;
          }
          if (Object.keys(clean).length) details = clean;
        }
        listener(details ? { code, details } : { code });
      } catch {}
    };
    ipcRenderer.on('noya:auth-invalidated', wrapped);
    return () => {
      try { ipcRenderer.removeListener?.('noya:auth-invalidated', wrapped); } catch {}
    };
  } }),
  proxy: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^proxy\.(?:status|start|stop|environment|mode\.set)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop proxy operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  }, onBindingChanged(listener) {
    if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
    const wrapped = (_event, payload) => {
      try {
        const bindingRevision = typeof payload?.bindingRevision === 'string' && payload.bindingRevision.length <= 128 ? payload.bindingRevision : null;
        const previousBindingRevision = typeof payload?.previousBindingRevision === 'string' && payload.previousBindingRevision.length <= 128 ? payload.previousBindingRevision : null;
        if (bindingRevision) listener({ previousBindingRevision, bindingRevision });
      } catch {}
    };
    ipcRenderer.on('noya:binding-changed', wrapped);
    return () => {
      try { ipcRenderer.removeListener?.('noya:binding-changed', wrapped); } catch {}
    };
  } }),
  agent: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^agent\.(?:adapters|list|inspect|create|ensure|start|stop|remove|closeApp|isRunning|pathsList|pathPick|pathSet|pathClear)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop agent operation');
    // Keep the operation selected by the trusted bridge. Renderer data may only
    // fill the allow-listed fields validated again in the main process.
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  floatingCard: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^floatingCard\.(?:status|toggle|refresh|focusMain)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop floatingCard operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  accounts: Object.freeze({
    invoke(operation, args = {}) {
      if (typeof operation !== 'string' || !/^accounts\.(?:list|importLocal|add|switch|refreshQuota|openVerification|completeVerification|remove|recycleList|recycleRestore|recyclePurge|detectAll|oauthStart|oauthStatus|oauthCopyUrl|oauthCaptureNow|oauthFocusWindow|oauthSubmitCallback|oauthCancel|importToken|importJson|exportJson|updateMeta|batchRemove|groupsList|groupsSave|groupsRemove|groupsAssign|usageScan|usageSetDir|wakeupList|wakeupSave|wakeupToggle|wakeupRemove|wakeupRunNow|settingsGet|settingsUpdate|setExitBinding|exitPoolStatus|totpCompute|totpList|totpSave|totpRemove|totpImport|totpExport|totpMigrationPayload)$/.test(operation)
        || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop accounts operation');
      return ipcRenderer.invoke('noya:desktop', { ...args, operation });
    },
    onUpdated(listener) {
      if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
      const wrapped = (_event, payload) => {
        try {
          listener({
            appId: typeof payload?.appId === 'string' ? payload.appId : '',
            accountId: typeof payload?.accountId === 'string' ? payload.accountId : '',
          });
        } catch {}
      };
      ipcRenderer.on('noya:accounts-updated', wrapped);
      return () => {
        try { ipcRenderer.removeListener?.('noya:accounts-updated', wrapped); } catch {}
      };
    },
    onClaudeStickyEvent(listener) {
      if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
      const wrapped = (_event, payload) => {
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
          listener({
            appId: typeof payload.appId === 'string' && /^[a-z0-9-]{1,32}$/.test(payload.appId) ? payload.appId : 'claude',
            accountId: typeof payload.accountId === 'string' && /^[a-z0-9_-]{0,32}$/.test(payload.accountId) ? payload.accountId : '',
            code: typeof payload.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(payload.code) ? payload.code : 'CLAUDE_EXIT_STICKY_BROKEN',
            reason: typeof payload.reason === 'string' && payload.reason.length <= 64 ? payload.reason : null,
            cooldownUntil: typeof payload.cooldownUntil === 'string' && payload.cooldownUntil.length <= 64 ? payload.cooldownUntil : null,
            regionLabel: typeof payload.regionLabel === 'string' && payload.regionLabel.length <= 64 ? payload.regionLabel : null,
            egressIpMasked: typeof payload.egressIpMasked === 'string' && payload.egressIpMasked.length <= 64 ? payload.egressIpMasked : null,
          });
        } catch {}
      };
      ipcRenderer.on('noya:claude-sticky-event', wrapped);
      return () => {
        try { ipcRenderer.removeListener?.('noya:claude-sticky-event', wrapped); } catch {}
      };
    },
  }),
  telemetry: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^telemetry\.(?:status|sync)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop telemetry operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  tickets: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^tickets\.(?:list|create|detail|reply)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop tickets operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  notifications: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^notifications\.(?:list|markRead|markAllRead|preferencesGet|preferencesUpdate)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop notifications operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  site: Object.freeze({ invoke(operation, args = {}) {
    if (typeof operation !== 'string' || !/^site\.(?:publicConfig|openDownload)$/.test(operation)
      || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid Noya desktop site operation');
    return ipcRenderer.invoke('noya:desktop', { ...args, operation });
  } }),
  portal: Object.freeze({
    open(target) {
      if (typeof target !== 'string' || !['recharge', 'pricing', 'console', 'register', 'renew', 'topup', 'community', 'socialBounty'].includes(target)) {
        throw new Error('Invalid Noya desktop portal target');
      }
      return ipcRenderer.invoke('noya:desktop', { operation: 'portal.open', target });
    },
  }),
  browser: Object.freeze({
    open(appId, instanceId, options) {
      if (!allowedBrowserApps.includes(appId) || typeof instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(instanceId)) throw new Error('Invalid browser instance');
      const payload = { operation: 'browser.open', appId, instanceId };
      if (options !== undefined) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid browser options');
        const optionKeys = Object.keys(options);
        if (optionKeys.length === 0 || optionKeys.some(key => key !== 'accountSlot' && key !== 'appShell' && key !== 'engine')) throw new Error('Invalid browser options');
        if (options.accountSlot !== undefined) {
          if (typeof options.accountSlot !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(options.accountSlot)) throw new Error('Invalid browser options');
          payload.accountSlot = options.accountSlot;
        }
        if (options.appShell !== undefined) {
          if (typeof options.appShell !== 'boolean') throw new Error('Invalid browser options');
          payload.appShell = options.appShell;
        }
        if (options.engine !== undefined) {
          if (options.engine !== 'electron' && options.engine !== 'chrome_app') throw new Error('Invalid browser options');
          payload.engine = options.engine;
        }
      }
      return ipcRenderer.invoke('noya:desktop', payload);
    },
    list() {
      return ipcRenderer.invoke('noya:desktop', { operation: 'browser.list' });
    },
    close(appId, instanceId) {
      if (!allowedBrowserApps.includes(appId) || typeof instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(instanceId)) throw new Error('Invalid browser instance');
      return ipcRenderer.invoke('noya:desktop', { operation: 'browser.close', appId, instanceId });
    },
  }),
  read(kind, args = {}) {
    if (typeof kind !== 'string' || !/^(?:me|entitlements|members|identities|overview|marketingHub|catalog|relays|devices|tunnelStatus)$/.test(kind)) throw new Error('Invalid Noya desktop read');
    return ipcRenderer.invoke('noya:desktop', { operation: 'read', kind, args });
  },
}));
