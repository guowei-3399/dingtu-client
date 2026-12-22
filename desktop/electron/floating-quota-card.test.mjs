import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { buildFloatingQuotaSnapshot, createFloatingQuotaCardController } from './floating-quota-card.mjs';

test('buildFloatingQuotaSnapshot aggregates sanitized active quotas with zero tokens', () => {
  const snap = buildFloatingQuotaSnapshot({
    activeByApp: { antigravity: 'ag-1', codex: 'cx-1' },
    accounts: [
      {
        id: 'ag-1',
        appId: 'antigravity',
        email: 'user@example.com',
        label: 'Main AG',
        plan: 'PRO',
        status: 'ready',
        quotaState: 'synced',
        oauthToken: 'ya29.secret-must-never-leak',
        refreshToken: '1//secret-refresh',
        quotas: [{ id: '5h', label: 'Gemini Pro', remainingPct: 88, tone: 'high', resetAt: '2026-12-01T12:00:00Z' }],
      },
      {
        id: 'cx-1',
        appId: 'codex',
        email: 'cx@example.com',
        plan: 'Team',
        status: 'ready',
        quotaState: 'synced',
        quotas: [{ id: '5h', label: '5h 额度', remainingPct: 95, tone: 'high' }],
      },
    ],
  }, { updatedAt: '2026-12-01T10:00:00.000Z' });

  assert.equal(snap.count, 2);
  assert.equal(snap.items[0].appId, 'antigravity');
  assert.equal(snap.items[0].quotas[0].remainingPct, 88);
  assert.equal(snap.items[1].appId, 'codex');
  assert.doesNotMatch(JSON.stringify(snap), /secret-must-never-leak|secret-refresh/);
});

test('floating quota card controller manages always-on-top window, compact toggle, refresh, and cleanup', async () => {
  const sentMessages = [];
  const winSizeHistory = [];
  let createdWin = null;
  class FakeWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => false;
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (ch, data) => sentMessages.push({ ch, data });
      createdWin = this;
    }
    setAlwaysOnTop() {}
    setSize(w, h) { winSizeHistory.push([w, h]); }
    isDestroyed() { return false; }
    show() {}
    showInactive() {}
    close() { this.emit('closed'); }
    async loadURL() {}
  }

  const ipcListeners = new Map();
  const ipcMain = {
    on(ch, fn) { ipcListeners.set(ch, fn); },
    removeAllListeners(ch) { ipcListeners.delete(ch); },
  };
  let refreshed = 0;
  let focused = 0;
  const ctrl = createFloatingQuotaCardController({
    BrowserWindow: FakeWindow,
    ipcMain,
    htmlPath: 'D:\\singbox\\electron\\floating-card.html',
    preloadPath: 'D:\\singbox\\electron\\floating-card-preload.cjs',
    getSnapshot: () => ({ updatedAt: 'now', count: 1, items: [{ appId: 'codex', appName: 'Codex', accountLabel: 'a@b.c', quotas: [] }] }),
    onRefresh: async () => { refreshed += 1; },
    onFocusMain: () => { focused += 1; },
  });

  const st = await ctrl.open();
  assert.equal(st.open, true);
  assert.equal(createdWin.opts.alwaysOnTop, true);
  assert.equal(createdWin.opts.webPreferences.contextIsolation, true);
  assert.equal(createdWin.opts.webPreferences.sandbox, true);
  assert.equal(createdWin.opts.webPreferences.nodeIntegration, false);
  assert.equal(sentMessages.length >= 1, true);

  const actionHandler = ipcListeners.get('dingtu:floating-card-action');
  assert.ok(actionHandler);
  // Ignores spoofed sender
  actionHandler({ sender: {} }, { action: 'focus-main' });
  assert.equal(focused, 0);

  actionHandler({ sender: createdWin.webContents }, { action: 'focus-main' });
  assert.equal(focused, 1);
  actionHandler({ sender: createdWin.webContents }, { action: 'set-compact', compact: true });
  assert.deepEqual(winSizeHistory.at(-1), [290, 48]);
  assert.equal(ctrl.status().compact, true);

  actionHandler({ sender: createdWin.webContents }, { action: 'refresh' });
  assert.equal(refreshed, 1);

  await ctrl.toggle(false);
  assert.equal(ctrl.status().open, false);
  ctrl.dispose();
});

test('floating-card.html enforces strict CSP, loads external floating-card.js without inline scripts or innerHTML, and is packaged', () => {
  const html = readFileSync(new URL('./floating-card.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('./floating-card.js', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

  assert.match(html, /http-equiv="Content-Security-Policy"/i);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /frame-ancestors 'none'/);
  assert.match(html, /base-uri 'none'/);
  assert.match(html, /<script\s+src="\.\/floating-card\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/i);

  assert.doesNotMatch(script, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.match(script, /createElement/);
  assert.match(script, /textContent/);
  assert.match(script, /ALLOWED_TONES/);

  assert.equal(pkg.build.files.includes('floating-card.js'), true);
});

test('v1.67 §55.2 floating quota card exposes recommendedRelay on <5% slot and handles relay-switch IPC', async () => {
  const now = 1_700_000_000_000;
  const snap = buildFloatingQuotaSnapshot({
    activeByApp: { antigravity: 'ag-1' },
    accounts: [
      { id: 'ag-1', appId: 'antigravity', email: 'low@dingtu.test', plan: 'PRO', status: 'ready', lockedCountryCode: 'US', quotas: [{ id: '5h', label: '5h', remainingPct: 3 }, { id: 'w', label: '7天', remainingPct: 20 }] },
      { id: 'ag-2', appId: 'antigravity', email: 'warm@dingtu.test', plan: 'PRO', status: 'ready', lockedCountryCode: 'US', quotas: [{ id: '5h', label: '5h', remainingPct: 80 }, { id: 'w', label: '7天', remainingPct: 65 }] },
    ],
  }, { nowMs: now });
  assert.equal(snap.items[0].recommendedRelay?.accountId, 'ag-2');

  const switched = [];
  const ipcHandlers = new Map();
  const createdWindows = [];
  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.send = () => {};
      this.webContents.isDestroyed = () => false;
      createdWindows.push(this);
    }
    isDestroyed() { return false; }
    setAlwaysOnTop() {}
    showInactive() {}
    async loadURL() {}
  }
  const ctrl = createFloatingQuotaCardController({
    BrowserWindow: FakeWin,
    ipcMain: { on(ch, fn) { ipcHandlers.set(ch, fn); }, removeAllListeners() {} },
    htmlPath: 'D:\\fake\\floating-card.html',
    preloadPath: 'D:\\fake\\floating-card-preload.cjs',
    getSnapshot: () => snap,
    onRelaySwitch: payload => switched.push(payload),
  });
  await ctrl.open();
  const sender = createdWindows[0].webContents;
  ipcHandlers.get('dingtu:floating-card-action')({ sender }, { action: 'relay-switch', appId: 'antigravity', accountId: 'ag-2' });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(switched, [{ appId: 'antigravity', accountId: 'ag-2' }]);
});

