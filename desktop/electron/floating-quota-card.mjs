import { pathToFileURL } from 'node:url';
import { selectSafeAutoSwitchCandidate } from './smart-account-relay.mjs';

const APP_DISPLAY_NAMES = Object.freeze({
  antigravity: 'Antigravity',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  kiro: 'Kiro',
  copilot: 'Copilot',
  'grok-cli': 'Grok CLI',
  'gemini-desktop': 'Gemini',
  'gemini-cli': 'Gemini CLI',
  'opencode-desktop': 'OpenCode Desktop',
  opencode: 'OpenCode CLI',
});

function cleanText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

/**
 * Builds a strictly credential-free, sanitized multi-app quota snapshot
 * suitable for the always-on-top desktop floating card window.
 */
export function buildFloatingQuotaSnapshot(accountsState, {
  updatedAt = new Date().toISOString(),
  nowMs = Date.now(),
  lastSwitchAtByApp = null,
  resolveExitHealth = null,
} = {}) {
  const rawAccounts = Array.isArray(accountsState?.accounts) ? accountsState.accounts : [];
  const activeMap = accountsState?.activeByApp && typeof accountsState.activeByApp === 'object'
    ? accountsState.activeByApp
    : {};

  const byApp = new Map();
  for (const acct of rawAccounts) {
    if (!acct || typeof acct !== 'object' || !acct.appId) continue;
    if (!byApp.has(acct.appId)) byApp.set(acct.appId, []);
    byApp.get(acct.appId).push(acct);
  }

  const orderedIds = [
    ...Object.keys(APP_DISPLAY_NAMES),
    ...[...byApp.keys()].filter(id => !Object.hasOwn(APP_DISPLAY_NAMES, id)),
  ];

  const items = [];
  for (const appId of orderedIds) {
    const list = byApp.get(appId);
    if (!list || !list.length) continue;
    const activeId = activeMap[appId] || null;
    const active = list.find(a => a.id === activeId || a.isActive) || list[0];
    if (!active) continue;
    const quotas = (Array.isArray(active.quotas) ? active.quotas : []).slice(0, 4).map(q => ({
      id: cleanText(String(q.id || 'quota'), 32),
      label: cleanText(String(q.label || q.id || '额度'), 36),
      remainingPct: Number.isFinite(Number(q.remainingPct)) ? Math.max(0, Math.min(100, Math.round(Number(q.remainingPct)))) : null,
      resetAt: typeof q.resetAt === 'string' ? q.resetAt.slice(0, 48) : null,
      tone: cleanText(String(q.tone || 'neutral'), 16),
    }));
    const relay = selectSafeAutoSwitchCandidate({
      appId,
      currentAccount: active,
      accounts: list,
      nowMs,
      lastSwitchAtByApp,
      ...(typeof resolveExitHealth === 'function' ? { resolveExitHealth } : {}),
    });
    const recommendedRelay = relay.eligible && relay.candidate
      ? Object.freeze({
        accountId: cleanText(String(relay.candidate.id || ''), 32),
        label: cleanText(String(relay.candidate.email || relay.candidate.label || relay.candidate.id || ''), 64),
        plan: cleanText(String(relay.candidate.plan || ''), 24) || null,
        fiveHourPct: relay.metrics?.fiveHourPct ?? null,
        weeklyPct: relay.metrics?.weeklyPct ?? null,
      })
      : null;
    items.push(Object.freeze({
      appId,
      appName: APP_DISPLAY_NAMES[appId] || appId,
      accountLabel: cleanText(String(active.email || active.label || active.id), 64),
      plan: cleanText(String(active.plan || ''), 24) || null,
      status: cleanText(String(active.status || 'ready'), 24),
      quotaState: cleanText(String(active.quotaState || 'session_only'), 24),
      lastCheckedAt: typeof active.lastCheckedAt === 'string' ? active.lastCheckedAt.slice(0, 48) : null,
      quotas: Object.freeze(quotas),
      ...(recommendedRelay ? { recommendedRelay } : {}),
    }));
  }

  return Object.freeze({
    updatedAt,
    count: items.length,
    items: Object.freeze(items),
  });
}

/**
 * Manages the always-on-top, non-intrusive cross-app floating quota card window.
 */
export function createFloatingQuotaCardController({
  BrowserWindow = null,
  ipcMain = null,
  htmlPath = '',
  preloadPath = '',
  getSnapshot = () => ({ updatedAt: new Date().toISOString(), count: 0, items: [] }),
  onRefresh = null,
  onRelaySwitch = null,
  onFocusMain = null,
  onClosed = null,
  onAudit = null,
} = {}) {
  let cardWindow = null;
  let compact = false;
  let listenerRegistered = false;
  const targetUrl = htmlPath ? pathToFileURL(htmlPath).toString() : '';

  const audit = (evt, data) => { try { onAudit?.(evt, data); } catch {} };

  function pushUpdate() {
    if (!cardWindow || cardWindow.isDestroyed?.() || !cardWindow.webContents || cardWindow.webContents.isDestroyed?.()) {
      return false;
    }
    try {
      const snap = getSnapshot();
      cardWindow.webContents.send('dingtu:floating-card-data', { ...snap, compact });
      return true;
    } catch {
      return false;
    }
  }

  function applyCompactSize() {
    if (!cardWindow || cardWindow.isDestroyed?.()) return;
    try {
      cardWindow.setSize(compact ? 290 : 326, compact ? 48 : 348, false);
    } catch {}
  }

  function ensureIpcRegistered() {
    if (listenerRegistered || !ipcMain || typeof ipcMain.on !== 'function') return;
    listenerRegistered = true;
    ipcMain.on('dingtu:floating-card-action', (event, payload) => {
      if (!cardWindow || cardWindow.isDestroyed?.() || event?.sender !== cardWindow.webContents) return;
      const action = payload?.action;
      if (action === 'refresh') {
        void Promise.resolve(onRefresh?.()).finally(() => { pushUpdate(); });
      } else if (action === 'relay-switch') {
        const targetAppId = typeof payload?.appId === 'string' && /^[a-z0-9-]{1,64}$/.test(payload.appId) ? payload.appId : '';
        const targetAccountId = typeof payload?.accountId === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(payload.accountId) ? payload.accountId : '';
        if (targetAppId && targetAccountId && typeof onRelaySwitch === 'function') {
          void Promise.resolve(onRelaySwitch({ appId: targetAppId, accountId: targetAccountId }))
            .catch(() => null)
            .finally(() => { pushUpdate(); });
        }
      } else if (action === 'focus-main') {
        try { onFocusMain?.(); } catch {}
      } else if (action === 'close') {
        close({ userInitiated: true });
      } else if (action === 'set-compact') {
        compact = Boolean(payload?.compact);
        applyCompactSize();
        pushUpdate();
      }
    });
  }

  async function open() {
    if (cardWindow && !cardWindow.isDestroyed?.()) {
      cardWindow.show?.();
      pushUpdate();
      return status();
    }
    if (typeof BrowserWindow !== 'function' || !htmlPath || !preloadPath) {
      return status();
    }
    ensureIpcRegistered();
    cardWindow = new BrowserWindow({
      width: compact ? 290 : 326,
      height: compact ? 48 : 348,
      show: false,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      backgroundColor: '#f8fafc',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    const winRef = cardWindow;
    winRef.setAlwaysOnTop?.(true, 'floating');
    winRef.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    winRef.webContents?.on?.('will-navigate', (event, rawUrl) => {
      if (rawUrl !== targetUrl) event.preventDefault();
    });
    winRef.once?.('ready-to-show', () => {
      if (!winRef.isDestroyed?.()) {
        winRef.showInactive?.();
        pushUpdate();
      }
    });
    winRef.on?.('closed', () => {
      if (cardWindow === winRef) cardWindow = null;
      try { onClosed?.(); } catch {}
    });
    if (typeof winRef.loadURL === 'function' && targetUrl) {
      await winRef.loadURL(targetUrl).catch(() => {});
    } else if (typeof winRef.loadFile === 'function') {
      await winRef.loadFile(htmlPath).catch(() => {});
    }
    pushUpdate();
    audit('floating_quota_card_opened', {});
    return status();
  }

  function close({ userInitiated = false } = {}) {
    if (cardWindow && !cardWindow.isDestroyed?.()) {
      try { cardWindow.close(); } catch {}
      cardWindow = null;
      if (userInitiated) audit('floating_quota_card_closed', {});
    }
    return status();
  }

  async function toggle(visible) {
    const nextVisible = typeof visible === 'boolean' ? visible : !Boolean(cardWindow && !cardWindow.isDestroyed?.());
    if (nextVisible) return await open();
    return close({ userInitiated: true });
  }

  function dispose() {
    close({ userInitiated: false });
    if (listenerRegistered && ipcMain && typeof ipcMain.removeAllListeners === 'function') {
      try { ipcMain.removeAllListeners('dingtu:floating-card-action'); } catch {}
      listenerRegistered = false;
    }
  }

  function status() {
    return Object.freeze({
      open: Boolean(cardWindow && !cardWindow.isDestroyed?.()),
      compact,
    });
  }

  return Object.freeze({
    open,
    close,
    toggle,
    pushUpdate,
    dispose,
    status,
  });
}
