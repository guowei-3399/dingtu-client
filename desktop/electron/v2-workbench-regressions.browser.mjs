import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Browser E2E regression for Dingtu 2.0 Cockpit-Style Workbench:
// Left sidebar (接入 + 常用接入 + 应用广场 + 我的), Cockpit overview cards & quota bars,
// single-app 账号与额度 + 一键切换, hidden background relay injection,
// dual network mode in 我的, Personal single-open/no-multi-login gate vs Enterprise multi-open/switch.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(pathToFileURL('D:/singbox/ops-integration/node_modules/playwright-core/index.mjs'));

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/api/')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }));
    return;
  }
  const rel = decodeURIComponent(pathname.replace(/^\/assistant\//, '')) || 'index.html';
  const file = path.resolve(root, rel);
  if (!file.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(file);
    const ext = path.extname(file);
    res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' })[ext] || 'application/octet-stream');
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});

server.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/assistant/`;
const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
let assertionsPassed = 0;

try {
  const ctx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1360, height: 920 } });
  await ctx.addInitScript(() => {
    sessionStorage.setItem('dingtu-assistant-launch-seen-v3', '1');
    window.v2Control = {
      signedIn: true,
      customerType: 'personal',
      envMode: 'safe_tunnel',
      proxyState: 'stopped',
      exitGeo: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US', regionLabel: 'US · Los Angeles' },
      openBrowsers: [],
      agentProfiles: [],
      lastCreatedRelayIds: [],
      groups: [],
      wakeupTasks: [],
      wakeupHistory: [],
      autoRefreshMinutes: 15,
      webContainerEngine: 'electron',
      trafficScenario: 'metered',
      browserOpenCalls: [],
      portalOpenCalls: [],
      telemetryState: {
        lastSyncedAt: null,
        lastSyncStatus: 'idle',
        lastAcceptedBuckets: 0,
        lastAcceptedEvents: 0,
        pendingEventsCount: 2,
        lastError: null,
      },
      tickets: [],
      ticketMessages: {},
      lastTicketSnapshot: null,
      accounts: [
        {
          id: 'main',
          appId: 'claude-code',
          label: 'dev@dingtu.test',
          email: 'dev@dingtu.test',
          plan: 'Max',
          source: 'local-import',
          isActive: true,
          status: 'ready',
          quotaState: 'synced',
          quotas: [
            { id: 'five_hour', label: '5h 限额', remainingPct: 76, usedText: '76% 剩余', resetAt: new Date(Date.now() + 7200_000).toISOString(), tone: 'high' },
          ],
        },
        {
          id: 'main',
          appId: 'codex',
          label: 'codex@dingtu.test',
          email: 'codex@dingtu.test',
          plan: 'Pro',
          source: 'local-import',
          isActive: true,
          status: 'ready',
          quotaState: 'local_detected',
          quotas: [],
        },
        {
          id: 'main',
          appId: 'antigravity',
          label: 'ag-primary@dingtu.test',
          email: 'ag-primary@dingtu.test',
          plan: 'ULTRA',
          source: 'oauth',
          isActive: true,
          status: 'ready',
          quotaState: 'synced',
          quotas: [
            { id: 'gemini-pro', label: 'Gemini Pro', remainingPct: 94, usedText: '94%', resetAt: new Date(Date.now() + 3600_000).toISOString(), tone: 'high' },
            { id: 'claude-sonnet', label: 'Claude 4 Sonnet', remainingPct: 0, usedText: '0%', resetAt: new Date(Date.now() + 86400_000).toISOString(), tone: 'low' },
          ],
        },
      ],
      activeByApp: { 'claude-code': 'main', codex: 'main', antigravity: 'main' },
      closedApps: [],
      inspectedApps: [],
      startedProfiles: [],
      agentCreateCalls: [],
      agentEnsureCalls: [],
      closeAppOverride: null,
      importLocalCalls: [],
      totpSaved: [],
      totpHistory: [],
    };
    const template = {
      status: 'verified', adapter: 'env-launch', templateRevision: 1,
      detect: { kind: 'executable', names: ['claude'] },
      launch: { kind: 'exec', argv: ['claude'], env: { HTTP_PROXY: '{{local.http}}' } },
      account: null, packageName: null, openUri: null,
      verifiedAt: '2026-11-21T00:00:00.000Z', verifiedClientVersion: '0.2.0', notes: '已验证工作台模板',
    };
    const apps = [
      { appId: 'antigravity', name: 'Antigravity', category: 'coding', featured: true, officialUrl: 'https://antigravity.google/', logo: { assetId: 'gemini', sha256: 'e'.repeat(64), mime: 'image/png' }, platforms: { windows: { ...template, adapter: 'electron-launch' } } },
      { appId: 'codex', name: 'Codex', category: 'coding', featured: true, officialUrl: 'https://github.com/openai/codex', logo: { assetId: 'openai', sha256: 'f'.repeat(64), mime: 'image/png' }, platforms: { windows: { ...template, notes: '支持独立实例隔离与自有中转站；桌面适配待验证' } } },
      { appId: 'claude-code', name: 'Claude Code', category: 'coding', featured: true, officialUrl: 'https://claude.ai/', logo: { assetId: 'claude', sha256: 'b'.repeat(64), mime: 'image/png' }, platforms: { windows: template } },
      { appId: 'cursor', name: 'Cursor', category: 'coding', featured: true, officialUrl: 'https://cursor.com/', logo: { assetId: 'cursor', sha256: 'c'.repeat(64), mime: 'image/svg+xml' }, platforms: { windows: { ...template, adapter: 'electron-launch' } } },
      { appId: 'windsurf', name: 'Windsurf', category: 'coding', featured: false, officialUrl: 'https://windsurf.com/', logo: { assetId: 'cursor', sha256: 'c'.repeat(64), mime: 'image/svg+xml' }, platforms: { windows: { ...template, adapter: 'electron-launch' } } },
      { appId: 'metamuse', name: 'Meta Muse', category: 'task', featured: true, officialUrl: 'https://muse.ai/', logo: { assetId: 'meta', sha256: 'a'.repeat(64), mime: 'image/svg+xml' }, platforms: { windows: { ...template, adapter: 'https-web', detect: null, launch: null } } },
    ];
    window.NoyaDesktop = {
      isDesktop: true,
      platform: 'windows',
      auth: {
        invoke: async op => ({ ok: true, value: { status: op === 'auth.logout' ? 'signed_out' : 'authenticated' } }),
      },
      read: async kind => {
        if (kind === 'me') {
          return {
            ok: true,
            value: {
              user: {
                id: v2Control.customerType === 'enterprise' ? 'ent-1' : 'per-1',
                email: `${v2Control.customerType}@example.com`,
                displayName: v2Control.customerType === 'enterprise' ? '定途企业管理员' : '定途个人用户',
                customerType: v2Control.customerType,
                level: 'gold',
                memberRole: 'owner',
                role: 'customer',
                emailVerified: true,
                status: 'active',
              },
              csrfToken: null,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
          };
        }
        if (kind === 'catalog') {
          return { ok: true, value: { data_source: 'real', catalogRevision: 8, generatedAt: '2026-11-21T00:00:00.000Z', checksum: 'd'.repeat(64), platform: 'windows', apps } };
        }
        if (kind === 'relays') {
          return {
            ok: true,
            value: {
              data_source: 'real',
              generatedAt: '2026-11-21T00:00:00.000Z',
              relays: [
                { relayId: 'dingtu-claude-cn', name: '定途自建 Anthropic 专线中转', protocol: 'anthropic', baseUrl: 'https://claude-relay.noyapi.cn', models: ['claude-sonnet-4-5'], status: 'active', notes: '' },
              ],
            },
          };
        }
        if (kind === 'overview') {
          const isEnt = v2Control.customerType === 'enterprise';
          const scenario = v2Control.trafficScenario || 'metered';
          const base = {
            data_source: 'real',
            generatedAt: '2026-11-24T00:00:00.000Z',
            customer: { id: isEnt ? 'cust-ent-1' : 'cust-per-1', type: v2Control.customerType, role: 'owner' },
            subscription: { status: 'known', primaryIpQuota: 1, standbyIpQuota: 1, expiresAt: '2027-01-31T00:00:00.000Z' },
            egress: { status: 'known', binding: 'server', primaryAllocated: 1, standbyAllocated: 1 },
            devices: v2Control.devicesOverride || { status: 'known', authorized: 1, online: 1, limit: 2 },
            identitiesTotal: 0,
            identitiesTruncated: false,
            identities: [],
            exitContext: v2Control.exitGeo,
          };
          if (scenario === 'metered') {
            base.traffic = {
              status: 'known',
              limitBytes: 100 * 1024 * 1024 * 1024,
              usedBytes: Math.round(12.5 * 1024 * 1024 * 1024),
              remainingBytes: Math.round(87.5 * 1024 * 1024 * 1024),
              period: 'monthly',
              resetAt: '2026-12-01T00:00:00.000Z',
              lastReportedAt: '2026-11-24T12:00:00.000Z',
            };
          } else if (scenario === 'unsubscribed') {
            base.traffic = {
              status: 'unknown',
              limitBytes: null,
              usedBytes: null,
              remainingBytes: null,
              period: null,
              resetAt: null,
              lastReportedAt: null,
            };
          } else if (scenario === 'lifetime') {
            base.traffic = {
              status: 'known',
              limitBytes: 1024 * 1024 * 1024,
              usedBytes: 512 * 1024 * 1024,
              remainingBytes: 512 * 1024 * 1024,
              period: 'lifetime',
              resetAt: '2027-01-31T00:00:00.000Z',
              lastReportedAt: '2026-11-24T12:00:00.000Z',
            };
          }
          return { ok: true, value: base };
        }
        if (kind === 'entitlements') {
          const isEnt = v2Control.customerType === 'enterprise';
          const scenario = v2Control.trafficScenario || 'metered';
          let entitlement = {
            trafficQuotaBytes: 100 * 1024 * 1024 * 1024,
            effectiveTrafficQuotaBytes: 100 * 1024 * 1024 * 1024,
            trafficResetPeriod: 'monthly',
            expiresAt: '2027-01-31T00:00:00.000Z',
            usedTrafficBytes: Math.round(12.5 * 1024 * 1024 * 1024),
            remainingTrafficBytes: Math.round(87.5 * 1024 * 1024 * 1024),
            trafficResetAt: '2026-12-01T00:00:00.000Z',
            trafficMetered: true,
            trafficLastReportedAt: '2026-11-24T12:00:00.000Z',
          };
          if (scenario === 'legacy_unmetered') {
            entitlement = {
              trafficQuotaBytes: 100 * 1024 * 1024 * 1024,
              effectiveTrafficQuotaBytes: 100 * 1024 * 1024 * 1024,
              trafficResetPeriod: 'monthly',
              expiresAt: '2027-01-31T00:00:00.000Z',
            };
          } else if (scenario === 'unsubscribed') {
            entitlement = null;
          } else if (scenario === 'lifetime') {
            entitlement = {
              trafficQuotaBytes: 1024 * 1024 * 1024,
              effectiveTrafficQuotaBytes: 1024 * 1024 * 1024,
              trafficResetPeriod: 'lifetime',
              expiresAt: '2027-01-31T00:00:00.000Z',
              usedTrafficBytes: 512 * 1024 * 1024,
              remainingTrafficBytes: 512 * 1024 * 1024,
              trafficResetAt: '2027-01-31T00:00:00.000Z',
              trafficMetered: true,
              trafficLastReportedAt: '2026-11-24T12:00:00.000Z',
            };
          }
          return {
            ok: true,
            value: {
              data_source: 'real',
              customer: { id: isEnt ? 'cust-ent-1' : 'cust-per-1', type: v2Control.customerType, level: 'gold', memberRole: 'owner' },
              entitlement,
            },
          };
        }
        return { ok: false, error: { code: 'REQUEST_FAILED', status: 503 } };
      },
      proxy: {
        invoke: async (op, args = {}) => {
          if (op === 'proxy.environment') {
            return {
              ok: true,
              value: {
                mode: v2Control.envMode,
                exitGeo: v2Control.envMode === 'own_network' ? null : v2Control.exitGeo,
              },
            };
          }
          if (op === 'proxy.mode.set') {
            v2Control.envMode = args.mode;
            v2Control.openBrowsers = [];
            v2Control.proxyState = 'stopped';
            return {
              ok: true,
              value: {
                mode: v2Control.envMode,
                exitGeo: v2Control.envMode === 'own_network' ? null : v2Control.exitGeo,
              },
            };
          }
          if (op === 'proxy.start') {
            if (v2Control.envMode === 'own_network') v2Control.envMode = 'safe_tunnel';
            v2Control.proxyState = 'running';
            return { ok: true, value: { state: 'running', host: '127.0.0.1', port: 17899, lastExit: null } };
          }
          if (op === 'proxy.stop') {
            v2Control.proxyState = 'stopped';
            v2Control.openBrowsers = [];
            return { ok: true, value: { state: 'stopped', host: '127.0.0.1', port: 17899, lastExit: null } };
          }
          return { ok: true, value: { state: v2Control.proxyState, host: '127.0.0.1', port: 17899, lastExit: null } };
        },
      },
      portal: {
        open: async target => {
          v2Control.portalOpenCalls.push(target);
          return { ok: true, value: { target, opened: true } };
        },
      },
      browser: {
        open: async (appId, instanceId, options) => {
          const effectiveEngine = options?.engine || v2Control.webContainerEngine || 'electron';
          v2Control.browserOpenCalls.push({ appId, instanceId, options: options || null, engine: effectiveEngine });
          if (!v2Control.openBrowsers.some(b => b.appId === appId && b.instanceId === instanceId)) {
            v2Control.openBrowsers.push({
              appId,
              name: appId === 'metamuse' ? 'Meta Muse' : appId,
              instanceId,
              appShell: true,
              engine: effectiveEngine,
              ...(effectiveEngine === 'chrome_app' ? { browser: 'chrome' } : {}),
              mode: v2Control.envMode,
              status: 'opened',
            });
          }
          return {
            ok: true,
            value: {
              appId,
              instanceId,
              engine: effectiveEngine,
              ...(effectiveEngine === 'chrome_app' ? { browser: 'chrome' } : {}),
              status: 'opened',
            },
          };
        },
        list: async () => ({ ok: true, value: { instances: [...v2Control.openBrowsers] } }),
        close: async (appId, instanceId) => {
          v2Control.openBrowsers = v2Control.openBrowsers.filter(b => !(b.appId === appId && b.instanceId === instanceId));
          return { ok: true, value: { appId, instanceId, status: 'closed' } };
        },
      },
      agent: {
        invoke: async (op, args = {}) => {
          if (op === 'agent.list') return { ok: true, value: { profiles: [...v2Control.agentProfiles] } };
          if (op === 'agent.inspect') {
            v2Control.inspectedApps.push(args.appId || 'claude-code');
            return { ok: true, value: { appId: args.appId || 'claude-code', status: 'installed', activation: 'immediate' } };
          }
          if (op === 'agent.create') {
            v2Control.agentCreateCalls.push({ alias: args.alias, appId: args.appId, relayId: args.relayId || null });
            v2Control.lastCreatedRelayIds.push(args.relayId || null);
            const existing = v2Control.agentProfiles.find(p => p.profileId === args.alias);
            if (existing) {
              return { ok: false, error: { code: 'PROFILE_ALIAS_CONFLICT', message: '应用实例名称已经存在，请更换其他名称或直接启动已有实例。' } };
            }
            v2Control.agentProfiles.push({ profileId: args.alias, appId: args.appId, appName: args.appId, status: 'stopped', pid: null, activation: 'immediate', relayId: args.relayId || null });
            return { ok: true, value: { profileId: args.alias, appId: args.appId, status: 'ready', relayId: args.relayId || null } };
          }
          if (op === 'agent.ensure') {
            v2Control.agentEnsureCalls.push({ alias: args.alias, appId: args.appId, relayId: args.relayId || null });
            v2Control.lastCreatedRelayIds.push(args.relayId || null);
            const existing = v2Control.agentProfiles.find(p => p.profileId === args.alias);
            if (existing) {
              if (existing.appId && existing.appId !== args.appId) {
                return { ok: false, error: { code: 'PROFILE_ALIAS_CONFLICT', message: '应用实例名称已经存在，请更换其他名称或直接启动已有实例。' } };
              }
              existing.relayId = args.relayId || null;
              return { ok: true, value: { profileId: existing.profileId, appId: existing.appId, status: existing.status, relayId: existing.relayId } };
            }
            v2Control.agentProfiles.push({ profileId: args.alias, appId: args.appId, appName: args.appId, status: 'stopped', pid: null, activation: 'immediate', relayId: args.relayId || null });
            return { ok: true, value: { profileId: args.alias, appId: args.appId, status: 'ready', relayId: args.relayId || null } };
          }
          if (op === 'agent.start') {
            v2Control.startedProfiles.push(args.instanceId);
            const p = v2Control.agentProfiles.find(item => item.profileId === args.instanceId);
            if (p) { p.status = 'running'; p.pid = 4321; }
            return { ok: true, value: { profileId: args.instanceId, status: 'running', pid: 4321 } };
          }
          if (op === 'agent.closeApp') {
            v2Control.closedApps.push(args.appId);
            if (v2Control.closeAppOverride) {
              return { ok: true, value: { appId: args.appId, ...v2Control.closeAppOverride } };
            }
            return { ok: true, value: { appId: args.appId, closedCount: 1, forcedCount: 0, remainingCount: 0, timedOut: false } };
          }
          if (op === 'agent.isRunning') {
            const running = Boolean(v2Control.externalRunningApps?.[args.appId])
              || v2Control.agentProfiles.some(p => p.appId === args.appId && ['starting', 'running', 'stopping'].includes(p.status));
            return { ok: true, value: { appId: args.appId, running, managedRunning: false, processCount: running ? 1 : 0 } };
          }
          return { ok: true, value: {} };
        },
      },
      accounts: {
        invoke: async (op, args = {}) => {
          if (op === 'accounts.detectAll') {
            return { ok: true, value: { apps: { 'claude-code': { status: 'installed', kind: 'env-launch' }, codex: { status: 'installed', kind: 'env-launch' }, cursor: { status: 'installed', kind: 'electron-launch' }, metamuse: { status: 'container', kind: 'app-shell' } } } };
          }
          if (op === 'accounts.list') {
            const list = v2Control.accounts
              .filter(a => !args.appId || a.appId === args.appId)
              .map(a => ({ ...a, isActive: v2Control.activeByApp[a.appId] === a.id }));
            return { ok: true, value: { accounts: list, activeByApp: { ...v2Control.activeByApp } } };
          }
          if (op === 'accounts.importLocal') {
            v2Control.importLocalCalls.push({ all: Boolean(args.all), silent: Boolean(args.silent), appId: args.appId || null });
            const list = v2Control.accounts
              .filter(a => !args.appId || a.appId === args.appId)
              .map(a => ({ ...a, isActive: v2Control.activeByApp[a.appId] === a.id }));
            return {
              ok: true,
              value: {
                importedCount: 0,
                addedCount: 0,
                updatedCount: 0,
                skippedCount: list.length,
                accounts: list,
                activeByApp: { ...v2Control.activeByApp },
              },
            };
          }
          if (op === 'accounts.add') {
            const next = { id: args.alias, appId: args.appId, label: args.label || args.email || args.alias, email: args.email || null, plan: args.plan || null, source: 'manual', isActive: false, status: 'ready', quotaState: 'session_only', quotas: [] };
            v2Control.accounts.push(next);
            return { ok: true, value: { account: next } };
          }
          if (op === 'accounts.switch') {
            v2Control.activeByApp[args.appId] = args.accountId;
            const found = v2Control.accounts.find(a => a.appId === args.appId && a.id === args.accountId);
            return { ok: true, value: { appId: args.appId, activeAccountId: args.accountId, switchedLocalFile: true, account: { ...found, isActive: true } } };
          }
          if (op === 'accounts.refreshQuota') {
            v2Control.refreshQuotaCalls = v2Control.refreshQuotaCalls || [];
            v2Control.refreshQuotaCalls.push({ appId: args.appId || null, accountId: args.accountId || null });
            const cx = v2Control.accounts.find(a => a.appId === 'codex');
            if (cx) {
              cx.quotaState = 'synced';
              cx.quotas = [{ id: 'primary_window', label: '5h 限额', remainingPct: 68, usedText: '68% 剩余', resetAt: new Date(Date.now() + 3600_000).toISOString(), tone: 'high' }];
            }
            return { ok: true, value: { refreshedCount: 1, accounts: v2Control.accounts } };
          }
          if (op === 'accounts.totpList') {
            return { ok: true, value: { saved: [...v2Control.totpSaved], history: [...v2Control.totpHistory] } };
          }
          if (op === 'accounts.totpCompute') {
            const entry = { id: 'hist-1', name: 'Test 2FA', issuer: 'Dingtu', maskedSecret: 'JBSW••••3PXP', code: '482910', remainingSeconds: 22, period: 30, digits: 6, lastUsedAt: new Date().toISOString() };
            v2Control.totpHistory = [entry];
            return { ok: true, value: { result: entry, saved: [...v2Control.totpSaved], history: [...v2Control.totpHistory] } };
          }
          if (op === 'accounts.totpSave') {
            const entry = { id: 'totp-1', name: args.name || 'Saved 2FA', issuer: 'Dingtu', maskedSecret: 'JBSW••••3PXP', code: '482910', remainingSeconds: 22, period: 30, digits: 6, createdAt: new Date().toISOString() };
            v2Control.totpSaved = [entry];
            return { ok: true, value: { entry, saved: [...v2Control.totpSaved], history: [...v2Control.totpHistory] } };
          }
          if (op === 'accounts.totpRemove') {
            v2Control.totpSaved = v2Control.totpSaved.filter(x => !args.ids?.includes(x.id));
            return { ok: true, value: { removedCount: args.ids?.length || 0, saved: [...v2Control.totpSaved], history: [...v2Control.totpHistory] } };
          }
          if (op === 'accounts.totpExport') {
            return { ok: true, value: { count: v2Control.totpSaved.length, jsonText: JSON.stringify({ version: 1, entries: v2Control.totpSaved }) } };
          }
          if (op === 'accounts.updateMeta') {
            const acct = v2Control.accounts.find(a => a.appId === args.appId && a.id === args.accountId);
            if (acct) { acct.tags = args.tags || []; acct.note = args.note || ''; acct.plan = args.plan || acct.plan; }
            return { ok: true, value: { account: acct, accounts: v2Control.accounts } };
          }
          if (op === 'accounts.exportJson') {
            return { ok: true, value: { count: 1, jsonText: JSON.stringify({ accounts: [] }) } };
          }
          if (op === 'accounts.batchRemove') {
            return { ok: true, value: { removedCount: 0, accounts: v2Control.accounts } };
          }
          if (op === 'accounts.oauthStart') {
            v2Control.oauthCopiedFlows = v2Control.oauthCopiedFlows || [];
            v2Control.oauthFocusedFlows = v2Control.oauthFocusedFlows || [];
            v2Control.oauthCaptureAttempts = v2Control.oauthCaptureAttempts || [];
            const isWebWindow = args.appId === 'metamuse' || args.appId === 'manus';
            const authUrl = args.appId === 'metamuse'
              ? 'https://muse.ai/'
              : args.appId === 'manus'
                ? 'https://manus.im/'
                : 'https://accounts.google.com/o/oauth2/v2/auth?client_id=ag-test&state=ok';
            return { ok: true, value: { flowId: isWebWindow ? 'feedbeef1234' : 'abcdef123456', appId: args.appId, alias: args.alias || 'main', mode: isWebWindow ? 'web_window' : 'browser', status: 'pending', authUrl } };
          }
          if (op === 'accounts.oauthStatus') {
            return { ok: true, value: { flowId: args.flowId, status: 'pending' } };
          }
          if (op === 'accounts.oauthCopyUrl') {
            v2Control.oauthCopiedFlows = v2Control.oauthCopiedFlows || [];
            v2Control.oauthCopiedFlows.push(args.flowId);
            return { ok: true, value: { copied: true, url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=ag-test&state=ok' } };
          }
          if (op === 'accounts.oauthFocusWindow') {
            v2Control.oauthFocusedFlows = v2Control.oauthFocusedFlows || [];
            v2Control.oauthFocusedFlows.push(args.flowId);
            return { ok: true, value: { focused: true, status: { flowId: args.flowId, status: 'pending', mode: 'web_window' } } };
          }
          if (op === 'accounts.oauthCaptureNow') {
            v2Control.oauthCaptureAttempts = v2Control.oauthCaptureAttempts || [];
            v2Control.oauthCaptureAttempts.push(args.flowId);
            if (!v2Control.oauthCaptureReady) {
              return { ok: true, value: { captured: false, message: '暂未检测到已登录会话凭据，请确认已在内置登录窗完成登录后重试。', status: { flowId: args.flowId, status: 'pending', mode: 'web_window' } } };
            }
            return { ok: true, value: { captured: true, message: null, status: { flowId: args.flowId, status: 'completed', mode: 'web_window' } } };
          }
          if (op === 'accounts.oauthCancel') {
            return { ok: true, value: { cancelled: true } };
          }
          if (op === 'accounts.usageScan') {
            const aid = args.appId || 'antigravity';
            return {
              ok: true,
              value: {
                appId: aid,
                dataDir: 'C:\\mock\\usage\\' + aid,
                scannedDbCount: 2,
                totalSessions: 2,
                totalTurns: 12,
                cacheHits: 1,
                cacheMisses: 1,
                scanMs: 12,
                totals: {
                  inputTokens: 120000,
                  thinkingTokens: 45000,
                  outputTokens: 25000,
                  cacheReadTokens: 300000,
                  cacheWriteTokens: 0,
                  totalTokens: 490000,
                  coveragePct: 100,
                  activeDaysAvg: 245000,
                  estimatedTurns: 0,
                  estimatedTokens: 0,
                },
                trend: [
                  { bucketKey: '2026-11-21', label: '11-21', totalTokens: 200000, inputTokens: 50000, thinkingTokens: 20000, outputTokens: 10000, cacheTokens: 120000, turns: 5 },
                  { bucketKey: '2026-11-22', label: '11-22', totalTokens: 290000, inputTokens: 70000, thinkingTokens: 25000, outputTokens: 15000, cacheTokens: 180000, turns: 7 },
                ],
                byModel: [
                  { name: 'Gemini 4 Carbon', family: 'Google Gemini', sessions: 1, turns: 7, inputTokens: 70000, thinkingTokens: 25000, outputTokens: 15000, cacheTokens: 180000, totalTokens: 290000 },
                  { name: 'Claude Opus 4.5', family: 'Anthropic', sessions: 1, turns: 5, inputTokens: 50000, thinkingTokens: 20000, outputTokens: 10000, cacheTokens: 120000, totalTokens: 200000 },
                ],
                byWorkspace: [
                  { name: 'singbox', path: 'D:\\singbox', sessions: 2, turns: 12, inputTokens: 120000, thinkingTokens: 45000, outputTokens: 25000, cacheTokens: 300000, totalTokens: 490000 },
                ],
                bySessionType: [
                  { type: 'main', label: '主会话', sessions: 1, turns: 8, inputTokens: 80000, thinkingTokens: 30000, outputTokens: 18000, cacheTokens: 210000, totalTokens: 338000, sharePct: 69 },
                  { type: 'swarm', label: 'Swarm 协作', sessions: 1, turns: 4, inputTokens: 40000, thinkingTokens: 15000, outputTokens: 7000, cacheTokens: 90000, totalTokens: 152000, sharePct: 31 },
                ],
                sessions: [
                  { id: 'sess-1', shortId: 'sess-1', title: 'Mock Session 1', workspaceName: 'singbox', workspacePath: 'D:\\singbox', sessionType: 'main', model: 'Gemini 4 Carbon', turns: 8, totalTokens: 338000, lastTime: new Date().toISOString() },
                ],
                models: ['Gemini 4 Carbon', 'Claude Opus 4.5'],
                workspaces: ['singbox'],
              },
            };
          }
          if (op === 'accounts.usageSetDir') {
            return { ok: true, value: { cancelled: false, dirPath: args.dirPath || 'C:\\mock\\usage' } };
          }
          if (op === 'accounts.groupsList') {
            return { ok: true, value: { groups: [...v2Control.groups], accounts: v2Control.accounts } };
          }
          if (op === 'accounts.groupsSave') {
            const g = { id: args.id || `grp-${v2Control.groups.length + 1}`, name: args.name, color: args.color || '#2563eb' };
            v2Control.groups = [...v2Control.groups.filter(x => x.id !== g.id), g];
            return { ok: true, value: { group: g, groups: [...v2Control.groups], accounts: v2Control.accounts } };
          }
          if (op === 'accounts.groupsRemove') {
            v2Control.groups = v2Control.groups.filter(x => x.id !== args.id);
            return { ok: true, value: { groups: [...v2Control.groups], accounts: v2Control.accounts } };
          }
          if (op === 'accounts.groupsAssign') {
            const acct = v2Control.accounts.find(a => a.appId === args.appId && a.id === args.accountId);
            if (acct) { acct.groups = [...(args.groupIds || [])]; acct.groupIds = [...(args.groupIds || [])]; }
            return { ok: true, value: { accounts: v2Control.accounts } };
          }
          if (op === 'accounts.wakeupList') {
            return { ok: true, value: { tasks: [...v2Control.wakeupTasks], history: [...v2Control.wakeupHistory] } };
          }
          if (op === 'accounts.wakeupSave') {
            const task = {
              id: args.id || `wake-${v2Control.wakeupTasks.length + 1}`,
              appId: args.appId || 'antigravity',
              accountId: args.accountId || '',
              name: args.name || '定时唤醒任务',
              scheduleType: args.scheduleType || 'interval',
              intervalMinutes: Number(args.intervalMinutes) || 60,
              dailyTime: args.dailyTime || '09:00',
              action: args.action || 'refresh_quota',
              enabled: args.enabled !== false,
              lastRunAt: null,
              lastStatus: null,
            };
            v2Control.wakeupTasks = [...v2Control.wakeupTasks.filter(t => t.id !== task.id), task];
            return { ok: true, value: { task, tasks: [...v2Control.wakeupTasks], history: [...v2Control.wakeupHistory] } };
          }
          if (op === 'accounts.wakeupToggle') {
            v2Control.wakeupTasks = v2Control.wakeupTasks.map(t => t.id === args.id ? { ...t, enabled: Boolean(args.enabled) } : t);
            return { ok: true, value: { tasks: [...v2Control.wakeupTasks], history: [...v2Control.wakeupHistory] } };
          }
          if (op === 'accounts.wakeupRemove') {
            v2Control.wakeupTasks = v2Control.wakeupTasks.filter(t => t.id !== args.id);
            return { ok: true, value: { tasks: [...v2Control.wakeupTasks], history: [...v2Control.wakeupHistory] } };
          }
          if (op === 'accounts.wakeupRunNow') {
            const t = v2Control.wakeupTasks.find(x => x.id === args.id);
            if (t) {
              t.lastRunAt = new Date().toISOString();
              t.lastStatus = 'ok';
              v2Control.wakeupHistory.unshift({ taskId: t.id, appId: t.appId, name: t.name, status: 'ok', message: '完成唤醒检查', ranAt: t.lastRunAt });
            }
            return { ok: true, value: { tasks: [...v2Control.wakeupTasks], history: [...v2Control.wakeupHistory] } };
          }
          if (op === 'accounts.settingsGet') {
            return { ok: true, value: { autoRefreshMinutes: v2Control.autoRefreshMinutes, webContainerEngine: v2Control.webContainerEngine } };
          }
          if (op === 'accounts.settingsUpdate') {
            if (Number.isFinite(args.autoRefreshMinutes)) v2Control.autoRefreshMinutes = Number(args.autoRefreshMinutes);
            if (args.webContainerEngine === 'electron' || args.webContainerEngine === 'chrome_app') {
              v2Control.webContainerEngine = args.webContainerEngine;
            }
            return { ok: true, value: { autoRefreshMinutes: v2Control.autoRefreshMinutes, webContainerEngine: v2Control.webContainerEngine } };
          }
          if (op === 'accounts.totpMigrationPayload') {
            const entries = (v2Control.totpSaved || []).map(x => ({ name: x.name || 'Saved 2FA', issuer: x.issuer || 'Dingtu', secret: 'JBSWY3DPEHPK3PXP', digits: 6, period: 30 }));
            return { ok: true, value: { items: entries, entries } };
          }
          return { ok: true, value: {} };
        },
      },
      telemetry: {
        invoke: async (op) => {
          if (op === 'telemetry.status') {
            return { ok: true, value: { ...v2Control.telemetryState } };
          }
          if (op === 'telemetry.sync') {
            v2Control.telemetryState = {
              lastSyncedAt: new Date().toISOString(),
              lastSyncStatus: 'synced',
              lastAcceptedBuckets: 2,
              lastAcceptedEvents: 2,
              pendingEventsCount: 0,
              lastError: null,
            };
            return { ok: true, value: { ...v2Control.telemetryState } };
          }
          return { ok: false, error: { code: 'IPC_UNKNOWN', status: 400 } };
        },
      },
      tickets: {
        invoke: async (op, args = {}) => {
          if (op === 'tickets.list') {
            const st = args.status && args.status !== 'all' ? args.status : null;
            const list = st ? v2Control.tickets.filter(t => t.status === st) : v2Control.tickets;
            return { ok: true, value: { data_source: 'real', tickets: [...list] } };
          }
          if (op === 'tickets.create') {
            const nowIso = new Date().toISOString();
            const ticketId = `tkt_${String(v2Control.tickets.length + 1).padStart(32, '0')}`;
            const ticket = {
              ticketId,
              subject: args.subject,
              category: args.category || 'other',
              priority: 'normal',
              status: 'submitted',
              incidentId: null,
              deviceId: 'dev_mock',
              userReportId: null,
              unreadByCustomer: false,
              lastMessageAt: nowIso,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            const msg = { messageId: `msg_${Date.now()}`, authorRole: 'customer', authorName: '当前用户', body: args.body, createdAt: nowIso };
            const snap = args.includeDiagnostics !== false
              ? { appVersion: '0.2.0', platform: 'windows', environmentMode: v2Control.envMode, proxyState: v2Control.proxyState, recentErrorCodes: [], recentRequestIds: [] }
              : null;
            v2Control.lastTicketSnapshot = snap;
            v2Control.tickets.unshift(ticket);
            v2Control.ticketMessages[ticketId] = { diagnosticSnapshot: snap, messages: [msg] };
            return { ok: true, value: { ticket, message: msg } };
          }
          if (op === 'tickets.detail') {
            const ticket = v2Control.tickets.find(t => t.ticketId === args.ticketId);
            if (!ticket) return { ok: false, error: { code: 'TICKET_NOT_FOUND', status: 404 } };
            const rec = v2Control.ticketMessages[ticket.ticketId] || { diagnosticSnapshot: null, messages: [] };
            return { ok: true, value: { data_source: 'real', ticket: { ...ticket }, diagnosticSnapshot: rec.diagnosticSnapshot, messages: [...rec.messages] } };
          }
          if (op === 'tickets.reply') {
            const ticket = v2Control.tickets.find(t => t.ticketId === args.ticketId);
            if (!ticket) return { ok: false, error: { code: 'TICKET_NOT_FOUND', status: 404 } };
            const nowIso = new Date().toISOString();
            ticket.updatedAt = nowIso;
            if (args.action === 'close') ticket.status = 'closed';
            else if (args.action === 'reopen') ticket.status = 'reopened';
            let msg = null;
            if (args.body) {
              msg = { messageId: `msg_${Date.now()}_r`, authorRole: 'customer', authorName: '当前用户', body: args.body, createdAt: nowIso };
              v2Control.ticketMessages[ticket.ticketId].messages.push(msg);
              ticket.lastMessageAt = nowIso;
            }
            return { ok: true, value: { ticket: { ...ticket }, message: msg } };
          }
          return { ok: false, error: { code: 'IPC_UNKNOWN', status: 400 } };
        },
      },
    };
  });

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.goto(base + '#connection');
  await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent === '定途个人用户');

  // 1. Verify Cockpit Sidebar (接入, 应用广场, 我的, 常用接入 pinned rail) & zero explicit relay copy
  const sidebarText = await page.locator('.sidebar').innerText();
  assert.match(sidebarText, /接入/);
  assert.match(sidebarText, /应用广场/);
  assert.match(sidebarText, /我的/);
  assert.match(sidebarText, /常用接入/);
  assert.match(sidebarText, /2FA 管理/);
  assert.match(await page.locator('#pinned-app-rail').innerText(), /Meta Muse/);
  const mainHomeText = await page.locator('#main-content').innerText();
  assert.equal(/中转站|模型接入源/.test(mainHomeText), false, 'Relay jargon must remain hidden from primary workspace');
  assert.match(await page.locator('.cockpit-kpi-strip').innerText(), /已托管账号槽位/);
  assert.equal(await page.locator('[data-kpi-running-quota="idle"]').count(), 1);
  assert.match(await page.locator('[data-kpi-running-quota="idle"]').innerText(), /运行实例额度[\s\S]*暂未运行/);
  assert.doesNotMatch(await page.locator('.cockpit-kpi-strip').innerText(), /额度健康度|所有已同步账号最低剩余比例/);
  assert.match(await page.locator('[data-platform-card="claude-code"]').innerText(), /dev@dingtu\.test/);
  assert.match(await page.locator('[data-platform-card="claude-code"]').innerText(), /76%/);

  // 1b. Verify interactive 常用工具 switching updates .selected-app-workbench live!
  const commonBarText = await page.locator('.common-tools-bar').innerText();
  for (const requiredTool of ['Codex', 'Claude Code', 'Antigravity', 'Grok', 'Meta Muse']) {
    assert.ok(commonBarText.includes(requiredTool), `Expected ${requiredTool} in 常用工具`);
  }
  assert.equal(await page.locator('.selected-footer-strip').count(), 0, 'Legacy v1 footer strip must be removed');
  assert.equal(await page.locator('.prototype-bar').isHidden(), true, 'Prototype footer bar must be hidden in desktop mode');
  const autoImports = await page.evaluate(() => window.v2Control.importLocalCalls);
  assert.ok(autoImports.some(c => c.all === true && c.silent === true), 'Expected silent multi-source local import on boot');

  await page.locator('.common-tools-bar [data-overview-select-app="antigravity"]').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('ag-primary@dingtu.test'));
  assert.ok((await page.locator('[data-overview-active-card] .account-quota-panel').innerText()).includes('模型与用量配额'));
  assert.equal(await page.locator('[data-overview-spare-empty="true"]').count(), 1);
  assert.equal(await page.locator('[data-action="overview-spare-prev"]').isDisabled(), true);
  assert.equal(await page.locator('[data-action="overview-spare-next"]').isDisabled(), true);
  assert.equal((await page.locator('.overview-spare-counter').innerText()).trim(), '备用账号 0 / 0');

  // Personal tier unlocks adding and switching spare accounts locally (while keeping single-open limit)
  await page.locator('.common-tools-bar [data-overview-select-app="codex"]').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('codex@dingtu.test'));
  await page.locator('.selected-app-workbench-actions [data-action="open-add-account-dialog"]').click();
  await page.locator('#add-account-dialog [data-add-tab="json"]').click();
  await page.locator('#add-account-dialog [data-action="open-add-account-modal"]').click();
  assert.equal(await page.locator('#workbench-instance-alias').evaluate(el => el.readOnly), false);
  await page.locator('#workbench-instance-alias').fill('codex-2');
  await page.locator('#workbench-account-email').fill('codex-spare@dingtu.test');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-spare-card]')?.innerText.includes('codex-spare@dingtu.test'));
  await page.locator('[data-overview-spare-card] .overview-switch-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('codex-spare@dingtu.test'));
  await page.locator('[data-overview-spare-card] .overview-switch-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('codex@dingtu.test'));

  await page.locator('.common-tools-bar [data-overview-select-app="metamuse"]').click();
  await page.waitForFunction(() => document.querySelector('.selected-app-workbench')?.innerText.includes('Meta Muse'));
  assertionsPassed += 16;

  // 2. Connect 17899 tunnel via dock button & refresh quota in Overview
  await page.locator('#dock-connect').click();
  await page.waitForFunction(() => document.getElementById('dock-connect').dataset.status === 'connected');
  await page.locator('[data-action="refresh-all-quotas"]').click();
  await page.waitForFunction(() => document.querySelector('[data-platform-card="codex"]')?.innerText.includes('68%'));
  assertionsPassed += 2;

  // 3. Click pinned app in left rail to open Cockpit single-app workspace (账号与额度 + 多开与实例)
  await page.locator('#pinned-app-rail [data-open-workspace="metamuse"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Meta Muse');
  await page.locator('[data-action="launch-workspace-app"]').click();
  await page.waitForFunction(() => document.body.innerText.includes('运行中'));
  // Personal user CAN open multiple isolated containers & custom aliases locally (single-terminal uniqueness is enforced server-side)
  await page.locator('[data-workspace-tab="instances"]').click();
  await page.locator('[data-action="browser-test"]').click();
  assert.equal(await page.locator('#browser-instance-id-input').evaluate(el => el.readOnly), false);
  await page.locator('#browser-instance-form [name="appId"]').selectOption('claude');
  await page.locator('#browser-instance-id-input').fill('claude-work');
  await page.locator('#browser-instance-form [type="submit"]').click();
  await page.waitForFunction(() => !document.getElementById('browser-instance-dialog')?.open);
  assert.ok(await page.evaluate(() => window.v2Control.openBrowsers.some(b => b.appId === 'claude' && b.instanceId === 'claude-work')));
  assert.doesNotMatch(await page.locator('#main-content').innerText(), /防风控沙箱|socks5h|按进程 TUN|与 7890|中转站/);
  assert.equal(await page.locator('.safe-env-card').count(), 0);
  assertionsPassed += 3;

  // 4. Go to 我的 -> verify .safe-env-card is REMOVED and no internal sandbox/relay jargon leaks, verify 2-state mode switching + own_network modal guard
  await page.locator('.rail-navigation [data-page="settings"]').click();
  assert.equal(await page.locator('.safe-env-card').count(), 0, 'Internal safe-env sandbox card must be hidden from settings UI');
  assert.doesNotMatch(await page.locator('#main-content').innerText(), /防风控沙箱|socks5h|按进程 TUN|与 7890|中转站/);
  assert.equal(await page.locator('[data-env-mode]').count(), 2);

  await page.locator('#dock-connect').click();
  await page.waitForFunction(() => document.getElementById('dock-connect').dataset.status === 'connected');

  // Clicking 自有网络 must open risk confirmation dialog first; cancelling preserves current mode & connection!
  await page.locator('[data-env-mode="own_network"]').click();
  await page.waitForSelector('#own-network-confirm-dialog[open]', { timeout: 3000 });
  const ownModalText = await page.locator('#own-network-confirm-dialog').innerText();
  assert.match(ownModalText, /确认切换至「自有网络」？/);
  assert.match(ownModalText, /断开专属安全线路并停止网络隔离保护/);
  assert.match(ownModalText, /增加 AI 账号触发风控或封号的风险/);
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.action),
    'cancel-own-network-switch',
    'Default focus in own_network confirmation dialog must stay on the safe cancel button',
  );
  await page.locator('#own-network-confirm-dialog [data-action="cancel-own-network-switch"]').click();
  await page.waitForFunction(() => !document.getElementById('own-network-confirm-dialog')?.open);
  assert.equal(await page.locator('[data-env-mode="safe_tunnel"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#dock-connect').getAttribute('data-status'), 'connected');

  // Clicking 自有网络 again and explicitly confirming switches mode & disconnects tunnel
  await page.locator('[data-env-mode="own_network"]').click();
  await page.waitForSelector('#own-network-confirm-dialog[open]', { timeout: 3000 });
  await page.locator('#own-network-confirm-dialog [data-action="confirm-own-network-switch"]').click();
  await page.waitForFunction(() => !document.getElementById('own-network-confirm-dialog')?.open
    && document.getElementById('dock-connect').dataset.status === 'disconnected'
    && document.querySelector('[data-env-mode="own_network"]')?.getAttribute('aria-pressed') === 'true');
  assert.equal(await page.locator('[data-toggle-acceleration]').getAttribute('aria-checked'), 'true');
  assertionsPassed += 10;

  // 5. Upgrade to Enterprise -> adds 2nd Claude Code account & executes one-click account switch + silent background relay + multi-open Meta Muse!
  await page.evaluate(async () => {
    window.v2Control.customerType = 'enterprise';
    await refreshAuth();
  });
  await page.waitForFunction(() => document.getElementById('workspace-name')?.textContent === '定途企业管理员');
  await page.locator('#pinned-app-rail [data-open-workspace="claude-code"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Claude Code');
  assert.equal(await page.locator('.app-workspace-identity > h1').count(), 1);
  assert.equal(await page.locator('.app-workspace-identity > .app-workspace-meta').count(), 1);
  assert.equal(await page.locator('.cockpit-toolbar-right [data-action="open-add-account-modal"]').count(), 0);

  await page.locator('.cockpit-toolbar-right [data-action="open-add-account-dialog"]').click();
  await page.locator('#add-account-dialog [data-add-tab="json"]').click();
  await page.locator('#add-account-dialog [data-action="open-add-account-modal"]').click();
  assert.equal(await page.locator('#workbench-instance-alias').evaluate(el => el.readOnly), false);
  await page.locator('#workbench-instance-alias').fill('work-2');
  await page.locator('#workbench-account-email').fill('team2@dingtu.test');
  await page.locator('#workbench-account-plan').fill('Team');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-account-card="work-2"]'));

  await page.locator('.cockpit-toolbar-right [data-action="open-add-account-dialog"]').click();
  await page.locator('#add-account-dialog [data-add-tab="json"]').click();
  await page.locator('#add-account-dialog [data-action="open-add-account-modal"]').click();
  await page.locator('#workbench-instance-alias').fill('work-3');
  await page.locator('#workbench-account-email').fill('team3@dingtu.test');
  await page.locator('#workbench-account-plan').fill('Max');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-account-card="work-3"]'));

  // Verify all workspace cards strictly have 7 compact icon buttons in dock (zero overflowing text buttons!)
  const dockCounts = await page.locator('.account-card .card-icon-dock').evaluateAll(docks => docks.map(d => ({
    iconBtns: d.querySelectorAll('.dock-action-btn').length,
    textBtns: d.querySelectorAll('.button').length,
  })));
  assert.ok(dockCounts.length >= 3 && dockCounts.every(c => c.iconBtns === 7 && c.textBtns === 0), `Expected exact 7 icon buttons and 0 text buttons per card dock, got: ${JSON.stringify(dockCounts)}`);

  // Click work-2 ▶ play button -> Cockpit switch-and-launch passes silent relayId 'dingtu-claude-cn'
  await page.locator('[data-account-card="work-2"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]').click();
  await page.waitForFunction(() => document.querySelector('[data-account-card="work-2"]')?.classList.contains('active-account')
    && window.v2Control.lastCreatedRelayIds.includes('dingtu-claude-cn'));

  // Test Cockpit-style「切换并启动」via work-3 ▶ play button: graceful closeApp -> accounts.switch -> quickLaunch claude-code-main, then click work-2 ▶ back to active
  await page.locator('[data-account-card="work-3"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]').click();
  await page.waitForFunction(() => window.v2Control.closedApps.includes('claude-code')
    && window.v2Control.activeByApp['claude-code'] === 'work-3'
    && window.v2Control.agentProfiles.some(p => p.profileId === 'claude-code-main' && p.status === 'running'));
  await page.locator('[data-account-card="work-2"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]').click();
  await page.waitForFunction(() => document.querySelector('[data-account-card="work-2"]')?.classList.contains('active-account'));

  // Return to Overview and verify side-by-side active quotas + spare account carousel + arrow cycling + compact switch button (no overflowing 切换并启动 text button)
  await page.locator('.rail-navigation [data-page="connection"]').click();
  await page.locator('.common-tools-bar [data-overview-select-app="claude-code"]').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('team2@dingtu.test'));
  assert.equal(await page.locator('.overview-switch-launch-btn').count(), 0);
  const overviewSpareDockIcons = await page.locator('[data-overview-spare-card] .card-icon-dock .dock-action-btn').count();
  assert.equal(overviewSpareDockIcons, 7);
  assert.ok((await page.locator('[data-overview-active-card] .account-quota-panel').innerText()).includes('模型与用量配额'));
  assert.equal((await page.locator('.overview-spare-counter').innerText()).trim(), '备用账号 1 / 2');
  assert.match(await page.locator('[data-overview-spare-card]').innerText(), /dev@dingtu\.test/);
  assert.equal(await page.locator('[data-overview-spare-card] .card-icon-dock').count(), 1);
  await page.locator('[data-action="overview-spare-next"]').click();
  await page.waitForFunction(() => document.querySelector('.overview-spare-counter')?.textContent.trim() === '备用账号 2 / 2');
  assert.match(await page.locator('[data-overview-spare-card]').innerText(), /team3@dingtu\.test/);
  await page.locator('[data-action="overview-spare-prev"]').click();
  await page.waitForFunction(() => document.querySelector('.overview-spare-counter')?.textContent.trim() === '备用账号 1 / 2');
  await page.locator('[data-action="overview-spare-next"]').click();
  await page.locator('[data-overview-spare-card] .overview-switch-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-overview-active-card]')?.innerText.includes('team3@dingtu.test'));
  // Switch back to main (dev@dingtu.test with 5h=76%, then add 7d=82%) and verify 4th KPI card distinguishes 5h apps vs pure web container vs monthly/cycle apps!
  await page.evaluate(async () => {
    await window.NoyaDesktop.accounts.invoke('accounts.switch', { appId: 'claude-code', accountId: 'main' });
    const ccMain = window.v2Control.accounts.find(a => a.appId === 'claude-code' && a.id === 'main');
    if (ccMain && !ccMain.quotas.some(q => q.id === 'seven_day')) {
      ccMain.quotas.push({ id: 'seven_day', label: '7d 限额', remainingPct: 82, usedText: '82% 剩余', resetAt: new Date(Date.now() + 86400_000).toISOString(), tone: 'high' });
    }
    window.v2Control.openBrowsers.push({ appId: 'manus', name: 'Manus', instanceId: 'manus-kpi-probe', appShell: true, mode: 'own_network', status: 'opened' });
    window.v2Control.openBrowsers.push({ appId: 'metamuse', name: 'Meta Muse', instanceId: 'muse-kpi-probe', appShell: true, mode: 'own_network', status: 'opened' });
    window.v2Control.accounts.push({
      id: 'muse-kpi-probe', appId: 'metamuse', label: 'Meta Muse · ID 1234567890', email: null,
      plan: 'FREE', source: 'isolated-container', isActive: true, status: 'ready', quotaState: 'synced',
      quotas: [
        { id: 'weekly_plan', label: 'Free plan', remainingPct: 100, usedText: '0% used', resetAt: new Date(1796311279 * 1000).toISOString(), statusHint: 'Weekly limit resets on Dec 3', tone: 'high' },
        { id: 'additional_tokens', label: 'Additional tokens', remainingPct: 100, usedText: '0% used (1B tokens left)', resetAt: null, statusHint: '永不过期', tone: 'high' },
      ],
    });
    window.v2Control.activeByApp.metamuse = 'muse-kpi-probe';
    window.v2Control.agentProfiles.push({ profileId: 'cursor-main', appId: 'cursor', appName: 'Cursor', status: 'running', pid: 5511 });
    window.v2Control.accounts.push({
      id: 'main', appId: 'cursor', label: 'cursor-pro@dingtu.test', email: 'cursor-pro@dingtu.test',
      plan: 'PRO', source: 'local-import', isActive: true, status: 'ready', quotaState: 'synced',
      quotas: [{ id: 'monthly', label: '月度请求额度', remainingPct: 84, usedText: '84% 剩余', resetAt: null, tone: 'high' }],
    });
    window.v2Control.activeByApp.cursor = 'main';
    await syncDesktopWorkbench();
  });
  await page.waitForFunction(() => document.querySelector('[data-kpi-running-quota="five-hour"]')?.innerText.includes('5h 76% · 周 82%'));
  await page.locator('.common-tools-bar [data-overview-select-app="metamuse"]').click();
  await page.waitForFunction(() => {
    const card = document.querySelector('.overview-account-card')?.innerText || '';
    return card.includes('Meta Muse · ID 1234567890') && card.includes('Free plan') && card.includes('Additional tokens') && card.includes('永不过期');
  });
  assert.equal(await page.locator('.overview-quota-head [data-action="refresh-single-quota"][data-app-id="metamuse"]').count(), 1, 'Meta Muse overview card must expose inline single-account refresh');
  await page.evaluate(async () => {
    const museAcct = window.v2Control.accounts.find(a => a.appId === 'metamuse' && a.id === 'muse-kpi-probe');
    if (museAcct) { museAcct.quotaState = 'container_ready'; museAcct.quotas = []; }
    await syncDesktopWorkbench();
  });
  await page.locator('.overview-quota-head [data-action="refresh-single-quota"][data-app-id="metamuse"]').click();
  await page.waitForFunction(() => Boolean(document.getElementById('toast')?.textContent));
  const museToast = await page.locator('#toast').innerText();
  assert.doesNotMatch(museToast, /该应用暂无公开线上配额接口/, 'Meta Muse refresh toast must never claim no public online quota API');
  await page.evaluate(async () => {
    window.v2Control.openBrowsers = window.v2Control.openBrowsers.filter(b => b.instanceId !== 'muse-kpi-probe');
    window.v2Control.accounts = window.v2Control.accounts.filter(a => !(a.appId === 'metamuse' && a.id === 'muse-kpi-probe'));
    delete window.v2Control.activeByApp.metamuse;
    state.selectedApp = 'manus';
    await syncDesktopWorkbench();
  });
  await page.waitForFunction(() => document.querySelector('[data-kpi-running-quota="web-session"]')?.innerText.includes('会话在线')
    && document.querySelector('[data-kpi-running-quota="web-session"]')?.innerText.includes('无 5h 窗口'));
  await page.locator('.common-tools-bar [data-overview-select-app="cursor"]').click();
  await page.waitForFunction(() => document.querySelector('[data-kpi-running-quota="cycle"]')?.innerText.includes('84%')
    && document.querySelector('[data-kpi-running-quota="cycle"]')?.innerText.includes('无 5h 窗口'));
  await page.evaluate(async () => {
    window.v2Control.openBrowsers = window.v2Control.openBrowsers.filter(b => b.instanceId !== 'manus-kpi-probe');
    window.v2Control.agentProfiles = window.v2Control.agentProfiles.filter(p => p.profileId !== 'cursor-main');
    await window.NoyaDesktop.accounts.invoke('accounts.switch', { appId: 'claude-code', accountId: 'team3' }).catch(() => null);
    window.v2Control.activeByApp['claude-code'] = 'work-3';
    await syncDesktopWorkbench();
  });
  assertionsPassed += 14;

  // Switch to 多开与实例 tab on Meta Muse and launch two concurrent containers (muse-us-1 & muse-us-2)
  await page.locator('#pinned-app-rail [data-open-workspace="metamuse"]').click();
  await page.locator('[data-workspace-tab="instances"]').click();
  await page.locator('[data-action="open-workbench-modal"]').click();
  await page.locator('#workbench-instance-alias').fill('muse-us-1');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('.workbench-instance-list')?.innerText.includes('muse-us-1'));

  await page.locator('[data-action="open-workbench-modal"]').click();
  await page.locator('#workbench-instance-alias').fill('muse-us-2');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('.workbench-instance-list')?.innerText.includes('muse-us-2'));
  assert.equal(await page.locator('.workbench-instance-list .workbench-instance-row').count(), 2);

  // Toggle pin for Windsurf (unpinned by default in 17-app config) & Cursor (pinned by default), assert 17 plaza cards + zero dropped apps
  await page.locator('[data-action="toggle-app-library"]').first().click();
  await page.waitForSelector('#app-library .plaza-card', { timeout: 5000 });
  assert.equal(await page.locator('#app-library .plaza-card').count(), 17);
  const authPlazaText = await page.locator('#app-library').innerText();
  for (const dropped of ['Trae', 'TraeWork', 'CodeBuddy', 'Qoder', 'Zed', 'ZCode']) {
    assert.equal(authPlazaText.includes(dropped), false, `Dropped app ${dropped} must not appear in plaza`);
  }
  await page.locator('[data-toggle-pin="windsurf"]').click();
  await page.waitForFunction(() => document.getElementById('pinned-app-rail')?.innerText.includes('Windsurf'));
  await page.locator('[data-toggle-pin="windsurf"]').click();
  await page.waitForFunction(() => !document.getElementById('pinned-app-rail')?.innerText.includes('Windsurf'));
  await page.locator('[data-toggle-pin="cursor"]').click();
  await page.waitForFunction(() => !document.getElementById('pinned-app-rail')?.innerText.includes('Cursor'));
  await page.locator('[data-toggle-pin="cursor"]').click();
  await page.waitForFunction(() => document.getElementById('pinned-app-rail')?.innerText.includes('Cursor'));
  assertionsPassed += 9;

  // Verify Screenshot 1-4 Workspace controls (3-column card grid, privacy eye, 账户检测 tab, add-account-dialog)
  await page.locator('#pinned-app-rail [data-open-workspace="antigravity"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Antigravity');
  await page.locator('.cockpit-toolbar-right [data-action="toggle-privacy-mask"]').click();
  await page.waitForFunction(() => document.querySelector('[data-account-card="main"]')?.innerText.includes('ag***@dingtu.test'));
  await page.locator('.cockpit-toolbar-right [data-action="toggle-privacy-mask"]').click();
  await page.locator('[data-workspace-tab="health"]').click();
  await page.waitForFunction(() => document.body.innerText.includes('gemini:antigravity'));
  await page.locator('[data-workspace-tab="accounts"]').click();
  await page.locator('.cockpit-toolbar-right [data-action="open-add-account-dialog"]').click();
  assert.equal(await page.locator('#add-account-dialog').evaluate(el => el.open), true);
  assert.match(await page.locator('#add-account-dialog').innerText(), /独立隔离的外部 Chrome \/ Edge 浏览器窗口/);
  await page.locator('#add-account-dialog [data-action="start-oauth-flow"]').click();
  await page.waitForSelector('#add-account-dialog [data-action="copy-oauth-url"]', { timeout: 3000 });
  assert.equal(await page.locator('#add-account-dialog [data-action="copy-oauth-url"]').innerText(), '复制授权链接');
  await page.locator('#add-account-dialog [data-action="cancel-oauth-flow"]').click();
  await page.locator('[data-action="close-add-account-dialog"]').click();

  // 5b. Verify 100% Cockpit Parity: Screenshot-1 cards, platform dropdown, 5 unified tabs across major apps, Claude sub-switcher, groups, auto-refresh, usage, wakeup
  await page.locator('#workspace-platform-dropdown-btn').click();
  await page.waitForSelector('.platform-dropdown-menu [data-select-workspace-platform="claude-code"]', { timeout: 3000 });
  await page.locator('.platform-dropdown-menu [data-select-workspace-platform="claude-code"]').click();
  await page.waitForSelector('.account-card[data-account-card="main"]', { timeout: 5000 });
  assert.ok(await page.locator('.account-card .account-quota-panel').count() >= 1);
  const ccMainQuotaText = await page.locator('.account-card[data-account-card="main"] .account-quota-panel').innerText();
  assert.match(ccMainQuotaText, /5h 限额/);
  assert.match(ccMainQuotaText, /7d 限额/);
  assert.match(ccMainQuotaText, /76%/);
  assert.doesNotMatch(ccMainQuotaText, /7d 限额\s*0%/);
  assert.ok(await page.locator('.account-header-badges .badge-current').count() >= 1);
  assert.ok(await page.locator('.tier-badge').count() >= 1);
  assert.ok(await page.locator('.card-icon-dock [data-action="refresh-single-quota"]').count() >= 1);
  assert.equal(await page.locator('.local-token-bar').count(), 1);
  assert.equal(await page.locator('.app-workspace-top [data-action="launch-workspace-app"]').count(), 1);
  assert.equal(await page.locator('.cockpit-top-navrow [data-action="launch-workspace-app"]').count(), 0);
  assert.equal(await page.locator('.subapp-switcher .subapp-btn').count(), 3);
  await page.locator('.subapp-switcher [data-select-workspace-platform="claude"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Claude Web');
  await page.locator('.subapp-switcher [data-select-workspace-platform="claude-desktop"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Claude Desktop');
  await page.locator('.subapp-switcher [data-select-workspace-platform="claude-code"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Claude Code');

  for (const appId of ['antigravity', 'codex', 'claude-desktop', 'cursor', 'windsurf', 'kiro', 'grok-cli']) {
    await page.locator('#workspace-platform-dropdown-btn').click();
    await page.waitForSelector(`.platform-dropdown-menu [data-select-workspace-platform="${appId}"]`, { timeout: 3000 });
    await page.locator(`.platform-dropdown-menu [data-select-workspace-platform="${appId}"]`).click();
    for (const tabId of ['accounts', 'usage', 'instances', 'wakeup', 'health']) {
      assert.equal(await page.locator(`.workspace-tab-btn[data-workspace-tab="${tabId}"]`).count(), 1, `Missing ${tabId} tab on ${appId}`);
    }
  }

  // 分组管理 & 自动刷新 modals
  await page.locator('[data-action="open-group-manage-dialog"]').first().click();
  await page.locator('#group-create-form input[name="name"]').fill('主力组');
  await page.locator('#group-create-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.cockpit-group-pills')?.innerText.includes('主力组'));
  await page.locator('#group-manage-dialog [data-action="close-group-dialog"]').click();

  await page.locator('[data-action="open-auto-refresh-dialog"]').click();
  await page.waitForSelector('#auto-refresh-dialog[open]', { timeout: 3000 });
  const autoRefreshGeo = await page.evaluate(() => {
    const form = document.getElementById('auto-refresh-form');
    const p = form.querySelector('p').getBoundingClientRect();
    const label = form.querySelector('label').getBoundingClientRect();
    const select = form.querySelector('select').getBoundingClientRect();
    const submit = form.querySelector('button[type="submit"]').getBoundingClientRect();
    return {
      pToLabelGap: Math.round(label.top - p.bottom),
      selectToSubmitGap: Math.round(submit.top - select.bottom),
    };
  });
  assert.ok(autoRefreshGeo.selectToSubmitGap >= 14, `Expected >=14px gap between select and submit button, got ${autoRefreshGeo.selectToSubmitGap}px`);
  assert.ok(autoRefreshGeo.pToLabelGap <= 16, `Expected <=16px gap between description and label, got ${autoRefreshGeo.pToLabelGap}px`);
  await page.locator('#auto-refresh-form select[name="autoRefreshMinutes"]').selectOption('30');
  await page.locator('#auto-refresh-form button[type="submit"]').click();
  await page.waitForFunction(() => window.v2Control.autoRefreshMinutes === 30);

  // 会话用量 + SVG chart + §16 Cloud Telemetry Sync
  await page.locator('#workspace-platform-dropdown-btn').click();
  await page.locator('.platform-dropdown-menu [data-select-workspace-platform="antigravity"]').click();
  await page.locator('.workspace-tab-btn[data-workspace-tab="usage"]').click();
  await page.waitForSelector('.usage-hero-card', { timeout: 5000 });
  assert.ok(await page.locator('.usage-chart-card svg').count() >= 1);
  assert.ok(await page.locator('.session-type-pill').count() >= 2);
  assert.equal(await page.locator('.telemetry-sync-bar').count(), 1);
  await page.locator('[data-action="telemetry-sync-now"]').click();
  await page.waitForFunction(() => window.v2Control.telemetryState.lastSyncStatus === 'synced' && window.v2Control.telemetryState.pendingEventsCount === 0);

  // 唤醒任务 tab
  await page.locator('.workspace-tab-btn[data-workspace-tab="wakeup"]').click();
  await page.locator('[data-action="open-wakeup-dialog"]').click();
  await page.locator('#wakeup-task-form input[name="name"]').fill('hourly-quota-check');
  await page.locator('#wakeup-task-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.wakeup-task-row')?.innerText.includes('hourly-quota-check'));
  assertionsPassed += 12;

  // Verify TOTP offline utility + QR migration export + pure-JS QR roundtrip
  await page.locator('.sidebar-utility-nav [data-page="totp"]').click();
  await page.waitForSelector('#totp-secret-input');
  await page.locator('#totp-secret-input').fill('JBSWY3DPEHPK3PXP');
  await page.locator('[data-action="totp-query"]').click();
  await page.waitForFunction(() => document.getElementById('totp-live-code')?.textContent === '482910');
  await page.locator('[data-action="totp-save"]').click();
  await page.waitForFunction(() => document.querySelector('.totp-list-card')?.innerText.includes('Saved 2FA'));
  await page.locator('[data-action="totp-qr-export"]').click();
  await page.waitForSelector('#totp-qr-body svg[role="img"]', { timeout: 5000 });
  assert.equal(await page.locator('#totp-qr-body svg[role="img"]').getAttribute('width'), '220');
  await page.locator('#totp-qr-body [data-action="close-totp-qr-dialog"]').click();
  const qrRoundtrip = await page.evaluate(() => {
    const mod = globalThis.DingtuTotpQr;
    const uri = mod.encodeOtpAuthMigration([{ name: 'Smoke2FA', issuer: 'Dingtu', secret: 'JBSWY3DPEHPK3PXP', digits: 6, period: 30 }]);
    const { size, grid } = mod.encodeQrMatrix(uri);
    const scale = 6;
    const margin = 4;
    const dim = (size + margin * 2) * scale;
    const canvas = document.createElement('canvas');
    canvas.width = dim;
    canvas.height = dim;
    const g2d = canvas.getContext('2d');
    g2d.fillStyle = '#ffffff';
    g2d.fillRect(0, 0, dim, dim);
    g2d.fillStyle = '#000000';
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (grid[r][c]) g2d.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
      }
    }
    const imgData = g2d.getImageData(0, 0, dim, dim);
    const decodedText = mod.decodeQrFromImageData(imgData);
    const entries = mod.decodeOtpAuthMigration(decodedText);
    return { uri, decodedText, entries };
  });
  assert.equal(qrRoundtrip.decodedText, qrRoundtrip.uri);
  assert.equal(qrRoundtrip.entries.length, 1);
  assert.equal(qrRoundtrip.entries[0].secret, 'JBSWY3DPEHPK3PXP');
  assertionsPassed += 9;

  // 5c. Verify §17 Closed-loop 工单支持 (create w/ diagnostics default-checked -> reply -> close -> reopen)
  await page.locator('.sidebar-utility-nav [data-page="tickets"]').click();
  await page.locator('[data-action="open-new-ticket-dialog"]').click();
  assert.equal(await page.locator('#new-ticket-form input[name="includeDiagnostics"]').isChecked(), true);
  await page.locator('#new-ticket-form input[name="subject"]').fill('出口节点延迟波动排查');
  await page.locator('#new-ticket-form textarea[name="body"]').fill('验证工单提交、客服对话、关闭与重开闭环。');
  await page.locator('#new-ticket-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.ticket-detail-card')?.innerText.includes('出口节点延迟波动排查'));
  const diagSnap = await page.evaluate(() => window.v2Control.lastTicketSnapshot);
  assert.equal(diagSnap.appVersion, '0.2.0');
  assert.equal(Object.prototype.hasOwnProperty.call(diagSnap, 'workspacePath'), false);

  await page.locator('#ticket-reply-form [name="body"]').fill('补充复现节点信息');
  await page.locator('#ticket-reply-form button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.ticket-detail-card')?.innerText.includes('补充复现节点信息'));

  await page.locator('[data-action="open-ticket-close-dialog"]').click();
  await page.waitForSelector('#ticket-close-dialog[open]', { timeout: 5000 });
  await page.locator('#ticket-close-form button[type="submit"]').click();
  await page.waitForSelector('[data-action="ticket-reopen"]', { timeout: 5000 });
  await page.locator('[data-action="ticket-reopen"]').click();
  await page.waitForSelector('[data-action="open-ticket-close-dialog"]', { timeout: 5000 });

  // Verify Antigravity Plan B modal (default primary focus + running notice when active), CLI launch without closing GUI, and closeApp failure aborts switch+launch
  await page.evaluate(() => {
    window.v2Control.closedApps = [];
    window.v2Control.inspectedApps = [];
    window.v2Control.startedProfiles = [];
    window.v2Control.closeAppOverride = null;
    window.v2Control.externalRunningApps = { antigravity: false };
  });
  await page.locator('#pinned-app-rail [data-open-workspace="antigravity"]').click();
  await page.waitForFunction(() => document.querySelector('.app-workspace-header h1')?.textContent === 'Antigravity');
  await page.locator('[data-account-card="main"] [data-action="open-ag-launch-dialog"]').click();
  await page.waitForSelector('#antigravity-launch-dialog[open]', { timeout: 3000 });
  assert.equal(await page.locator('#antigravity-launch-running-notice').isHidden(), true);
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.action),
    'confirm-ag-switch-and-launch',
    'Antigravity launch modal must auto-focus primary desktop launch button for Enter confirmation',
  );
  await page.locator('[data-action="close-ag-launch-dialog"]').click();

  // When Antigravity is detected running, Plan B modal displays graceful-close restart notice & still focuses primary button
  await page.evaluate(() => { window.v2Control.externalRunningApps = { antigravity: true }; });
  await page.locator('[data-account-card="main"] [data-action="open-ag-launch-dialog"]').click();
  await page.waitForSelector('#antigravity-launch-dialog[open]', { timeout: 3000 });
  await page.waitForFunction(() => !document.getElementById('antigravity-launch-running-notice')?.hidden);
  assert.match(
    await page.locator('#antigravity-launch-running-notice').innerText(),
    /检测到 Antigravity 正在运行，确认后将自动优雅关闭旧窗口并切换至目标账号重启/,
  );
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.action), 'confirm-ag-switch-and-launch');
  await page.locator('[data-action="confirm-ag-switch-and-launch-cli"]').click();
  await page.waitForFunction(() => window.v2Control.inspectedApps.includes('antigravity-cli')
    && window.v2Control.startedProfiles.includes('antigravity-cli-main'));
  const agCliCheck = await page.evaluate(() => ({
    closedAntigravityGui: window.v2Control.closedApps.includes('antigravity'),
    inspected: [...window.v2Control.inspectedApps],
  }));
  assert.equal(agCliCheck.closedAntigravityGui, false);
  assert.ok(agCliCheck.inspected.includes('antigravity-cli'));
  await page.evaluate(() => { window.v2Control.externalRunningApps = {}; });
  assertionsPassed += 4;

  // Verify Antigravity OAuth copy link renders visible URL preview, invokes accounts.oauthCopyUrl, and displays inline modal confirmation
  await page.evaluate(() => { openAddAccountDialog('antigravity', 'oauth'); });
  await page.waitForSelector('#add-account-dialog[open] [data-action="start-oauth-flow"]', { timeout: 5000 });
  await page.locator('#add-account-dialog [data-action="start-oauth-flow"]').click();
  await page.waitForSelector('#oauth-auth-url-preview', { timeout: 5000 });
  const oauthPreviewVal = await page.locator('#oauth-auth-url-preview').inputValue();
  assert.ok(oauthPreviewVal.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
  await page.locator('#add-account-dialog [data-action="copy-oauth-url"]').click();
  await page.waitForFunction(() => document.getElementById('oauth-copy-feedback')?.textContent.includes('已复制授权链接'));
  const copiedFlowIds = await page.evaluate(() => [...(window.v2Control.oauthCopiedFlows || [])]);
  assert.deepEqual(copiedFlowIds, ['abcdef123456']);
  await page.locator('#add-account-dialog [data-action="close-add-account-dialog"]').click();
  assertionsPassed += 3;

  // Verify web_window OAuth modal (metamuse / manus): no copy-oauth-url, renders focus + manual captureNow + cancel
  await page.evaluate(() => {
    window.v2Control.oauthFocusedFlows = [];
    window.v2Control.oauthCaptureAttempts = [];
    window.v2Control.oauthCaptureReady = false;
    openAddAccountDialog('manus', 'oauth');
  });
  await page.waitForSelector('#add-account-dialog[open] [data-action="start-oauth-flow"]', { timeout: 5000 });
  await page.locator('#add-account-dialog [data-action="start-oauth-flow"]').click();
  await page.waitForSelector('#add-account-dialog [data-action="capture-oauth-now"]', { timeout: 5000 });
  assert.equal(await page.locator('#add-account-dialog [data-action="copy-oauth-url"]').count(), 0, 'web_window flow must not display copy-oauth-url button');
  assert.equal(await page.locator('#add-account-dialog [data-action="focus-oauth-window"]').count(), 1);
  assert.equal(await page.locator('#add-account-dialog [data-action="cancel-oauth-flow"]').count(), 1);
  assert.equal(await page.locator('#oauth-auth-url-preview').inputValue(), 'https://manus.im/');
  assert.match(await page.locator('#add-account-dialog .oauth-code-box').innerText(), /定途内置隔离登录窗/);
  await page.locator('#add-account-dialog [data-action="focus-oauth-window"]').click();
  await page.waitForFunction(() => document.getElementById('oauth-copy-feedback')?.textContent.includes('已置顶'));
  assert.deepEqual(await page.evaluate(() => [...window.v2Control.oauthFocusedFlows]), ['feedbeef1234']);
  await page.locator('#add-account-dialog [data-action="capture-oauth-now"]').click();
  await page.waitForFunction(() => document.getElementById('oauth-copy-feedback')?.textContent.includes('暂未检测到已登录会话凭据'));
  assert.equal(await page.locator('#add-account-dialog').evaluate(el => el.open), true);
  await page.evaluate(() => { window.v2Control.oauthCaptureReady = true; });
  await page.locator('#add-account-dialog [data-action="capture-oauth-now"]').click();
  await page.waitForFunction(() => document.getElementById('add-account-dialog')?.open === false);
  assert.deepEqual(await page.evaluate(() => [...window.v2Control.oauthCaptureAttempts]), ['feedbeef1234', 'feedbeef1234']);

  // Verify 接入页 top-right 「刷新额度」 refreshes ONLY the current active account (single-account scope)
  await page.locator('.rail-navigation [data-page="connection"]').click();
  await page.waitForSelector('.selected-app-workbench-actions [data-action="refresh-single-quota"]', { timeout: 5000 });
  assert.equal(await page.locator('.selected-app-workbench-actions [data-action="refresh-app-quotas"]').count(), 0);
  await page.evaluate(() => { window.v2Control.refreshQuotaCalls = []; });
  const topRefreshBtn = page.locator('.selected-app-workbench-actions [data-action="refresh-single-quota"]');
  const topAppId = await topRefreshBtn.getAttribute('data-app-id');
  const topAccountId = await topRefreshBtn.getAttribute('data-account-id');
  assert.ok(topAppId && topAccountId, 'Overview top-right refresh button must bind active appId & accountId');
  await topRefreshBtn.click();
  await page.waitForFunction(() => (window.v2Control.refreshQuotaCalls || []).length === 1);
  assert.deepEqual(
    await page.evaluate(() => window.v2Control.refreshQuotaCalls[0]),
    { appId: topAppId, accountId: topAccountId },
  );

  // Verify Settings & Overview devices summary (known vs unknown) and zero legacy 1.0 web-prototype copy
  await page.locator('.rail-navigation [data-page="settings"]').click();
  await page.waitForFunction(() => document.getElementById('main-content')?.innerText.includes('已授权 1 / 2 台 · 当前在线 1 台'));
  const settingsKnownText = await page.locator('#main-content').innerText();
  assert.doesNotMatch(settingsKnownText, /待原生客户端接入|待设备服务接入|待接入设备服务|偏好保存在此浏览器|原生客户端接入前/);
  assert.match(settingsKnownText, /本机偏好已保存至客户端本地配置/);

  await page.evaluate(() => {
    window.v2Control.devicesOverride = { status: 'unknown', authorized: null, online: null, limit: null };
  });
  await page.locator('[data-action="refresh-overview"]').first().click();
  await page.waitForFunction(() => document.getElementById('main-content')?.innerText.includes('当前设备已登录（设备数同步中）'));
  const settingsUnknownText = await page.locator('#main-content').innerText();
  assert.doesNotMatch(settingsUnknownText, /待原生客户端接入|待设备服务接入|待接入设备服务/);
  await page.evaluate(() => { window.v2Control.devicesOverride = null; });
  assertionsPassed += 12;

  // Simulate remainingCount > 0 on closeApp when switching claude-code account (work-3 is currently active, so work-2 ▶ switches): must abort switch & launch and alert user
  await page.locator('#pinned-app-rail [data-open-workspace="claude-code"]').click();
  await page.waitForSelector('[data-account-card="work-2"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]', { timeout: 5000 });
  await page.evaluate(() => {
    window.v2Control.closeAppOverride = { closedCount: 0, forcedCount: 0, remainingCount: 2, timedOut: false };
    window.v2Control.startedProfiles = [];
  });
  await page.locator('[data-account-card="work-2"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]').click();
  await page.waitForFunction(() => document.getElementById('toast')?.textContent.includes('剩余 2 个进程'));
  assert.equal(await page.evaluate(() => window.v2Control.activeByApp['claude-code']), 'work-3');
  assert.equal(await page.evaluate(() => window.v2Control.startedProfiles.length), 0);

  // Simulate timedOut: true on closeApp: must abort switch & launch and show timeout error
  await page.evaluate(() => {
    window.v2Control.closeAppOverride = { closedCount: 0, forcedCount: 0, remainingCount: -1, timedOut: true };
  });
  await page.locator('[data-account-card="work-2"] .dock-action-btn.primary-play[data-action="switch-and-launch-account"]').click();
  await page.waitForFunction(() => document.getElementById('toast')?.textContent.includes('超时'));
  assert.equal(await page.evaluate(() => window.v2Control.activeByApp['claude-code']), 'work-3');
  await page.evaluate(() => { window.v2Control.closeAppOverride = null; });
  assertionsPassed += 4;

  // P1 PROFILE_ALIAS_CONFLICT regression:
  // 1) Repeated normal launches reuse same-app profile via agent.ensure (zero agent.create collisions);
  // 2) New named instance dialog strictly blocks duplicate same-app and cross-app aliases without calling agent.start.
  await page.evaluate(() => {
    window.v2Control.agentCreateCalls = [];
    window.v2Control.agentEnsureCalls = [];
    window.v2Control.startedProfiles = [];
    window.v2Control.agentProfiles = window.v2Control.agentProfiles.filter(
      p => !['antigravity-main', 'cursor-named-1'].includes(p.profileId),
    );
  });
  await page.evaluate(async () => {
    await quickLaunchApp('antigravity');
    const ag = window.v2Control.agentProfiles.find(p => p.profileId === 'antigravity-main');
    if (ag) ag.status = 'stopped';
    await quickLaunchApp('antigravity');
  });
  const repeatLaunchCheck = await page.evaluate(() => ({
    createCalls: [...window.v2Control.agentCreateCalls],
    ensureCalls: [...window.v2Control.agentEnsureCalls],
    started: [...window.v2Control.startedProfiles],
    profiles: window.v2Control.agentProfiles.filter(p => p.profileId === 'antigravity-main').map(p => ({ profileId: p.profileId, appId: p.appId })),
  }));
  assert.equal(repeatLaunchCheck.createCalls.length, 0, 'Repeated normal launches must use agent.ensure instead of blind agent.create');
  assert.equal(repeatLaunchCheck.ensureCalls.filter(c => c.alias === 'antigravity-main' && c.appId === 'antigravity').length, 2);
  assert.equal(repeatLaunchCheck.started.filter(id => id === 'antigravity-main').length, 2);
  assert.equal(repeatLaunchCheck.profiles.length, 1);

  // Switch to Cursor instances tab & open New Instance dialog
  await page.locator('#pinned-app-rail [data-open-workspace="cursor"]').click();
  await page.locator('[data-workspace-tab="instances"]').click();
  await page.locator('[data-action="open-workbench-modal"]').click();
  await page.locator('#workbench-instance-alias').fill('cursor-named-1');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.querySelector('.workbench-instance-list')?.innerText.includes('cursor-named-1'));

  // Re-open dialog and try to create duplicate same-app alias 'cursor-named-1' -> must block in modal & NOT start
  await page.evaluate(() => { window.v2Control.startedProfiles = []; });
  await page.locator('[data-action="open-workbench-modal"]').click();
  await page.locator('#workbench-instance-alias').fill('cursor-named-1');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.getElementById('workbench-instance-error')?.textContent.includes('已存在'));
  assert.equal(await page.evaluate(() => window.v2Control.startedProfiles.length), 0, 'Duplicate same-app alias in New Instance dialog must never call agent.start');

  // Try cross-app alias 'antigravity-main' in Cursor New Instance dialog -> must block & preserve Antigravity profile
  await page.locator('#workbench-instance-alias').fill('antigravity-main');
  await page.locator('#workbench-submit-btn').click();
  await page.waitForFunction(() => document.getElementById('workbench-instance-error')?.textContent.includes('已被其他应用'));
  const crossModalCheck = await page.evaluate(() => ({
    startedCount: window.v2Control.startedProfiles.length,
    agOwner: window.v2Control.agentProfiles.find(p => p.profileId === 'antigravity-main')?.appId,
  }));
  assert.equal(crossModalCheck.startedCount, 0, 'Cross-app alias collision must never call agent.start');
  assert.equal(crossModalCheck.agOwner, 'antigravity', 'Cross-app alias collision must never overwrite original appId');
  await page.locator('#workbench-instance-dialog [data-action="close-workbench-dialog"]').first().click();
  await page.locator('#pinned-app-rail [data-open-workspace="claude-code"]').click();
  await page.waitForSelector('[data-account-card="work-2"]', { timeout: 5000 });

  // Verify switchHistory popover renders real formatted timestamps + '切换激活' for BOTH legacy ISO strings and structured { at, action } entries (never blank '· 操作')
  await page.evaluate(async () => {
    const w2 = window.v2Control.accounts.find(a => a.appId === 'claude-code' && a.id === 'work-2');
    if (w2) {
      w2.lastSwitchedAt = '2026-11-27T13:47:00.000Z';
      w2.switchHistory = [
        '2026-11-27T13:47:00.000Z',
        { at: '2026-11-26T09:15:00.000Z', action: 'switch' },
      ];
    }
    await syncDesktopWorkbench();
  });
  await page.locator('[data-account-card="work-2"] [data-action="toggle-switch-history"]').click();
  await page.waitForSelector('[data-account-card="work-2"] .account-history-popover', { timeout: 3000 });
  const histText = await page.locator('[data-account-card="work-2"] .account-history-popover').innerText();
  assert.match(histText, /2026\/11\/27 \d{2}:\d{2} · 切换激活/, 'Legacy string switchHistory item must render timestamp + 切换激活');
  assert.match(histText, /2026\/11\/26 \d{2}:\d{2} · 切换激活/, 'Structured switchHistory item must render timestamp + 切换激活');
  assert.doesNotMatch(histText, /^\s*·\s*操作/m, 'switchHistory popover must never render blank timestamp with · 操作');
  await page.locator('[data-account-card="work-2"] [data-action="toggle-switch-history"]').click();
  assertionsPassed += 12;

  // Verify light-orange toast (#fff7ed), invalid badge on right of 加备注 row, dock auto-hide only when connected, & splash scrollbar lock
  const uiPolishCheck = await page.evaluate(async () => {
    notify('颜色对比测试提示');
    const toastEl = document.getElementById('toast');
    const cs = getComputedStyle(toastEl);
    const dockBefore = document.getElementById('navigation')?.dataset.autohide;
    window.v2Control.accounts.push({
      id: 'dead-slot', appId: 'claude-code', label: 'dead@dingtu.test', email: 'dead@dingtu.test',
      plan: 'PLUS', source: 'local-import', isActive: false, status: 'invalid', quotaState: 'refresh_failed',
      lastError: '凭据已失效 (401)', quotas: [],
    });
    await syncDesktopWorkbench();
    const deadCard = document.querySelector('[data-account-card="dead-slot"]');
    const inHeader = deadCard?.querySelector('.account-header-badges')?.innerText || '';
    const inNoteRowRight = deadCard?.querySelector('.note-chip-row .note-row-status-right')?.innerText || '';
    const symBefore = document.getElementById('dock-connect-symbol')?.innerHTML || '';
    const symBgBefore = getComputedStyle(document.getElementById('dock-connect-symbol')).backgroundImage;
    await window.NoyaDesktop.proxy.invoke('proxy.start');
    state.status = 'connected';
    render();
    const dockConnected = document.getElementById('navigation')?.dataset.autohide;
    const symConnected = document.getElementById('dock-connect-symbol')?.innerHTML || '';
    const symBgConnected = getComputedStyle(document.getElementById('dock-connect-symbol')).backgroundImage;
    const btnColorConnected = getComputedStyle(document.getElementById('dock-connect')).color;
    // Verify legacy synthetic Antigravity empty-bar / stale 100% weekly cards are filtered out
    const cleanedAgQuotas = alignDisplayQuotas('antigravity', [
      { id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 0, usedText: '0%', resetAt: '2026-11-23T12:00:00Z', tone: 'low' },
      { id: 'gemini-weekly', label: 'Gemini · Weekly', remainingPct: 100, usedText: '100%', statusHint: '周配额充足', resetAt: null, tone: 'high' },
      { id: 'claude-5h', label: 'Claude · 5h', remainingPct: 84, usedText: '84%', resetAt: '2026-11-23T12:00:00Z', tone: 'high' },
      { id: 'claude-weekly', label: 'Claude · Weekly', remainingPct: null, usedText: '≥84%', statusHint: '周窗口未触发上限', resetAt: null, tone: 'neutral' },
    ]);
    state.status = 'disconnected';
    render();
    const dockAfterDisconnect = document.getElementById('navigation')?.dataset.autohide;
    return {
      hidden: toastEl.hidden,
      color: cs.color,
      bg: cs.backgroundColor,
      inHeader,
      inNoteRowRight,
      dockBefore,
      dockConnected,
      dockAfterDisconnect,
      symBefore,
      symConnected,
      symBgBefore,
      symBgConnected,
      btnColorConnected,
      cleanedAgQuotas,
    };
  });
  assert.equal(uiPolishCheck.hidden, false);
  assert.equal(uiPolishCheck.bg, 'rgb(255, 247, 237)');
  assert.notEqual(uiPolishCheck.color, uiPolishCheck.bg);
  assert.doesNotMatch(uiPolishCheck.inHeader, /异常\/已失效/);
  assert.match(uiPolishCheck.inNoteRowRight, /异常\/已失效/);
  assert.equal(uiPolishCheck.dockBefore, 'false');
  assert.equal(uiPolishCheck.dockConnected, 'true');
  assert.equal(uiPolishCheck.dockAfterDisconnect, 'false');
  assert.notEqual(uiPolishCheck.symBefore, uiPolishCheck.symConnected);
  assert.match(uiPolishCheck.symConnected, /m12 3 8 3v6/);
  assert.match(uiPolishCheck.symBgConnected, /rgb\(34, 197, 94\)/);
  assert.match(uiPolishCheck.btnColorConnected, /rgb\(22, 163, 74\)/);
  assert.equal(uiPolishCheck.cleanedAgQuotas.length, 2);
  assert.deepEqual(uiPolishCheck.cleanedAgQuotas.map(q => q.id), ['gemini-5h', 'claude-5h']);

  await page.evaluate(() => showLaunchPromotion({ force: true }));
  await page.waitForSelector('#launch-promotion-dialog[open]', { timeout: 3000 });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden');
  await page.evaluate(() => dismissLaunchPromotion());
  await page.waitForFunction(() => !document.getElementById('launch-promotion-dialog')?.open && !document.documentElement.classList.contains('splash-active'));
  assertionsPassed += 17;

  // Verify v0.2.1 fluid widescreen expansion & 2~4 column adaptive layout across narrow / medium / wide / ultrawide viewports
  await page.evaluate(async () => {
    const existingAg = window.v2Control.accounts.filter(a => a.appId === 'antigravity');
    const need = Math.max(0, 6 - existingAg.length);
    for (let i = 1; i <= need; i++) {
      window.v2Control.accounts.push({
        id: `ag-layout-${i}`,
        appId: 'antigravity',
        label: `ag-layout-${i}@dingtu.test`,
        email: `ag-layout-${i}@dingtu.test`,
        plan: i % 2 === 0 ? 'PRO' : 'ULTRA',
        source: 'oauth',
        isActive: false,
        status: 'ready',
        quotaState: 'synced',
        quotas: [
          { id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 80 - i * 5, usedText: `${80 - i * 5}%`, resetAt: new Date(Date.now() + 3600_000).toISOString(), tone: 'high' },
          { id: 'claude-5h', label: 'Claude · 5h', remainingPct: 65, usedText: '65%', resetAt: new Date(Date.now() + 7200_000).toISOString(), tone: 'high' },
        ],
      });
    }
    await syncDesktopWorkbench();
  });

  const measureGrid = async (gridSelector, itemSelector) => page.evaluate(({ gs, is }) => {
    const grid = document.querySelector(gs);
    if (!grid) return null;
    const cs = getComputedStyle(grid);
    const trackCount = cs.gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length;
    const items = Array.from(grid.querySelectorAll(is));
    const distinctCols = new Set(items.map(el => Math.round(el.getBoundingClientRect().left))).size;
    const mainEl = document.getElementById('main-content');
    const mainWidth = mainEl ? Math.round(mainEl.getBoundingClientRect().width) : 0;
    const maxItemRight = items.reduce((m, el) => Math.max(m, el.getBoundingClientRect().right), 0);
    return {
      trackCount,
      distinctCols,
      itemCount: items.length,
      mainWidth,
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      withinViewport: maxItemRight <= window.innerWidth + 1,
    };
  }, { gs: gridSelector, is: itemSelector });

  const responsiveTiers = [
    { name: 'narrow-1024', width: 1024, height: 860, expectedCols: 2, minMainWidth: 780 },
    { name: 'narrow-1180', width: 1180, height: 860, expectedCols: 2, minMainWidth: 880 },
    { name: 'medium-1280', width: 1280, height: 860, expectedCols: 3, minMainWidth: 980 },
    { name: 'medium-1360', width: 1360, height: 920, expectedCols: 3, minMainWidth: 1060 },
    { name: 'wide-1600', width: 1600, height: 960, expectedCols: 4, minMainWidth: 1300 },
    { name: 'fullscreen-1920', width: 1920, height: 1080, expectedCols: 4, minMainWidth: 1600 },
    { name: 'ultrawide-2560', width: 2560, height: 1440, expectedCols: 4, minMainWidth: 1750 },
  ];

  // Check Antigravity account-grid & version pill
  await page.locator('#pinned-app-rail [data-open-workspace="antigravity"]').click();
  await page.waitForSelector('.account-grid .account-card', { timeout: 5000 });
  assert.match(await page.locator('.cockpit-version-pill').innerText(), /v0\.2\.7/);
  assertionsPassed += 1;

  for (const tier of responsiveTiers) {
    await page.setViewportSize({ width: tier.width, height: tier.height });
    const m = await measureGrid('.account-grid', '.account-card');
    assert.ok(m && m.itemCount >= 4, `${tier.name}: account-grid must render >= 4 cards`);
    assert.equal(m.trackCount, tier.expectedCols, `${tier.name}: account-grid tracks should be ${tier.expectedCols}, got ${m.trackCount}`);
    assert.equal(m.distinctCols, tier.expectedCols, `${tier.name}: account-grid visual columns should be ${tier.expectedCols}, got ${m.distinctCols}`);
    assert.ok(m.mainWidth >= tier.minMainWidth, `${tier.name}: mainWidth ${m.mainWidth} < ${tier.minMainWidth}`);
    assert.equal(m.noOverflow, true, `${tier.name}: account-grid caused horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
    assert.equal(m.withinViewport, true, `${tier.name}: account-grid card clipped beyond viewport`);
  }

  // Check Cockpit overview grid (.cockpit-overview-grid) across 2 / 3 / 4 column tiers
  await page.locator('[data-action="back-overview"]').click();
  await page.waitForSelector('.cockpit-overview-grid .platform-card', { timeout: 5000 });
  for (const tier of [responsiveTiers[0], responsiveTiers[3], responsiveTiers[5], responsiveTiers[6]]) {
    await page.setViewportSize({ width: tier.width, height: tier.height });
    const m = await measureGrid('.cockpit-overview-grid', '.platform-card');
    assert.ok(m && m.itemCount >= 4, `${tier.name}: overview grid must render >= 4 cards`);
    assert.equal(m.trackCount, tier.expectedCols, `${tier.name}: overview tracks should be ${tier.expectedCols}, got ${m.trackCount}`);
    assert.equal(m.distinctCols, tier.expectedCols, `${tier.name}: overview visual columns should be ${tier.expectedCols}, got ${m.distinctCols}`);
    assert.equal(m.noOverflow, true, `${tier.name}: overview caused horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
  }

  // Check App Plaza grid (.plaza-grid) across 2 / 3 / 4 column tiers (strictly capped at 4, never 5+)
  await page.locator('.rail-navigation [data-action="toggle-app-library"]').click();
  await page.waitForSelector('#app-library .plaza-grid .plaza-card', { timeout: 5000 });
  for (const tier of [responsiveTiers[0], responsiveTiers[3], responsiveTiers[5], responsiveTiers[6]]) {
    await page.setViewportSize({ width: tier.width, height: tier.height });
    const m = await measureGrid('#app-library .plaza-grid', '.plaza-card');
    assert.ok(m && m.itemCount >= 4, `${tier.name}: plaza grid must render >= 4 cards`);
    assert.equal(m.trackCount, tier.expectedCols, `${tier.name}: plaza tracks should be ${tier.expectedCols}, got ${m.trackCount}`);
    assert.equal(m.distinctCols, tier.expectedCols, `${tier.name}: plaza visual columns should be ${tier.expectedCols}, got ${m.distinctCols}`);
    assert.equal(m.noOverflow, true, `${tier.name}: plaza caused horizontal overflow (${m.scrollWidth} > ${m.innerWidth})`);
  }

  // Check non-connection page (#settings) expands cleanly beyond old 948px cap at 1920px without overflow,
  // AND verify redesigned 「我的」 Account Overview card (2-column layout, real entitlement metrics, zero duplicate 账号详情)
  // AND Web Container default engine toggle + Chrome/Edge App one-click launcher.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.locator('.rail-navigation [data-page="settings"]').click();
  await page.waitForSelector('.settings-section', { timeout: 5000 });
  await page.waitForSelector('.auth-account .account-overview-grid', { timeout: 5000 });
  const settingsMetrics = await page.evaluate(() => {
    const mainEl = document.getElementById('main-content');
    const card = document.querySelector('.auth-account');
    const grid = document.querySelector('.account-overview-grid');
    const leftCol = grid?.querySelector('.account-overview-left');
    const rightCol = grid?.querySelector('.account-entitlement-highlight');
    const leftRect = leftCol?.getBoundingClientRect();
    const rightRect = rightCol?.getBoundingClientRect();
    const metricCards = rightCol ? rightCol.querySelectorAll('.account-metric-card').length : 0;
    const copyBtns = card ? card.querySelectorAll('[data-action="copy-account-field"]').length : 0;
    const rechargeBtn = rightCol?.querySelector('.account-highlight-actions .account-recharge-cta[data-action="open-portal-recharge"]');
    const refreshCta = rightCol?.querySelector('.account-highlight-actions .account-highlight-cta[data-action="refresh-overview"]');
    const rechargeBg = rechargeBtn ? getComputedStyle(rechargeBtn).backgroundImage : '';
    const trafficCard = rightCol?.querySelector('.account-metric-card[data-metric="remaining-traffic"]');
    const dupToggleCount = document.querySelectorAll('.account-details-toggle, [data-action="toggle-account-details"]').length;
    const text = card ? card.innerText : '';
    return {
      mainWidth: mainEl ? Math.round(mainEl.getBoundingClientRect().width) : 0,
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      aboutVersion: document.body.innerText.includes('v0.2.7'),
      hasTwoColumnsSideBySide: Boolean(leftRect && rightRect && rightRect.left > leftRect.left + 100 && Math.abs(leftRect.top - rightRect.top) < 40),
      metricCards,
      copyBtns,
      hasRechargeBtn: Boolean(rechargeBtn && refreshCta && rechargeBtn.innerText.includes('立即充值')),
      rechargeOrangeGradient: /249,\s*115,\s*22/.test(rechargeBg) && /234,\s*88,\s*12/.test(rechargeBg),
      dupToggleCount,
      hasHeaderTitle: text.includes('账户概览'),
      hasEntitlementTitle: text.includes('流量与权益概览'),
      trafficLabel: trafficCard?.querySelector('span')?.innerText?.trim() || '',
      trafficValue: trafficCard?.querySelector('.account-metric-value')?.innerText?.trim() || '',
      trafficSub: trafficCard?.querySelector('.account-metric-sub')?.innerText?.trim() || '',
      hasNoDupDetailText: !text.includes('账号详情'),
      defaultEngineElectron: document.querySelector('[data-web-container-engine="electron"]')?.getAttribute('aria-pressed') === 'true',
      chromeEngineUnselected: document.querySelector('[data-web-container-engine="chrome_app"]')?.getAttribute('aria-pressed') === 'false',
    };
  });
  assert.ok(settingsMetrics.mainWidth >= 1600, `settings mainWidth ${settingsMetrics.mainWidth} should exceed 1600 at 1920px`);
  assert.equal(settingsMetrics.noOverflow, true);
  assert.equal(settingsMetrics.aboutVersion, true);
  assert.equal(settingsMetrics.hasTwoColumnsSideBySide, true, 'Account overview card must render 2 side-by-side columns on desktop');
  assert.equal(settingsMetrics.metricCards, 2);
  assert.equal(settingsMetrics.copyBtns, 2);
  assert.equal(settingsMetrics.hasRechargeBtn, true, 'Entitlement card must display orange 立即充值 CTA next to refresh CTA');
  assert.equal(settingsMetrics.rechargeOrangeGradient, true, 'Recharge CTA must use warm orange gradient');
  assert.equal(settingsMetrics.dupToggleCount, 0);
  assert.equal(settingsMetrics.hasHeaderTitle, true);
  assert.equal(settingsMetrics.hasEntitlementTitle, true);
  assert.equal(settingsMetrics.trafficLabel, '剩余流量');
  assert.equal(settingsMetrics.trafficValue, '87.5 GiB');
  assert.equal(settingsMetrics.trafficSub, '已用 12.5 GiB / 总额 100 GiB');
  assert.equal(settingsMetrics.hasNoDupDetailText, true);
  assert.equal(settingsMetrics.defaultEngineElectron, true, 'Default Web container engine must be Electron (Option 2)');
  assert.equal(settingsMetrics.chromeEngineUnselected, true);

  // Verify v1.29 backward compatibility & edge states on the remaining traffic metric card:
  // (a) Legacy 4-field entitlement (pre-073): falls back to limit with honest 实时计量同步中 subline
  await page.evaluate(() => { window.v2Control.trafficScenario = 'legacy_unmetered'; });
  await page.locator('.account-highlight-cta[data-action="refresh-overview"]').click();
  await page.waitForFunction(() => document.querySelector('[data-metric="remaining-traffic"] .account-metric-sub')?.innerText?.includes('实时计量同步中'), { timeout: 4000 });
  const legacyTraffic = await page.evaluate(() => ({
    val: document.querySelector('[data-metric="remaining-traffic"] .account-metric-value')?.innerText?.trim(),
    sub: document.querySelector('[data-metric="remaining-traffic"] .account-metric-sub')?.innerText?.trim(),
  }));
  assert.equal(legacyTraffic.val, '100 GiB');
  assert.equal(legacyTraffic.sub, '实时计量同步中');

  // (b) Unsubscribed / status: 'unknown': renders — and 未开通 (never 0)
  await page.evaluate(() => { window.v2Control.trafficScenario = 'unsubscribed'; });
  await page.locator('.account-highlight-cta[data-action="refresh-overview"]').click();
  await page.waitForFunction(() => document.querySelector('[data-metric="remaining-traffic"] .account-metric-sub')?.innerText?.includes('未开通'), { timeout: 4000 });
  const unsubTraffic = await page.evaluate(() => ({
    val: document.querySelector('[data-metric="remaining-traffic"] .account-metric-value')?.innerText?.trim(),
    sub: document.querySelector('[data-metric="remaining-traffic"] .account-metric-sub')?.innerText?.trim(),
  }));
  assert.equal(unsubTraffic.val, '—');
  assert.equal(unsubTraffic.sub, '未开通');

  // (c) Lifetime period + MiB adaptive display: renders 512 MiB, 已用 512 MiB / 总额 1 GiB, and 到期前有效
  await page.evaluate(() => { window.v2Control.trafficScenario = 'lifetime'; });
  await page.locator('.account-highlight-cta[data-action="refresh-overview"]').click();
  await page.waitForFunction(() => document.querySelector('[data-metric="remaining-traffic"] .account-metric-value')?.innerText?.includes('512 MiB'), { timeout: 4000 });
  const lifetimeTraffic = await page.evaluate(() => ({
    val: document.querySelector('[data-metric="remaining-traffic"] .account-metric-value')?.innerText?.trim(),
    sub: document.querySelector('[data-metric="remaining-traffic"] .account-metric-sub')?.innerText?.trim(),
    cardText: document.querySelector('.account-entitlement-highlight')?.innerText || '',
  }));
  assert.equal(lifetimeTraffic.val, '512 MiB');
  assert.equal(lifetimeTraffic.sub, '已用 512 MiB / 总额 1 GiB');
  assert.equal(lifetimeTraffic.cardText.includes('到期前有效'), true);

  // Restore metered state
  await page.evaluate(() => { window.v2Control.trafficScenario = 'metered'; });
  await page.locator('.account-highlight-cta[data-action="refresh-overview"]').click();
  await page.waitForFunction(() => document.querySelector('[data-metric="remaining-traffic"] .account-metric-value')?.innerText?.includes('87.5 GiB'), { timeout: 4000 });

  // Clicking orange 立即充值 button invokes allowlisted NoyaDesktop.portal.open('recharge')
  await page.locator('.account-recharge-cta[data-action="open-portal-recharge"]').click();
  await page.waitForFunction(() => window.v2Control.portalOpenCalls.includes('recharge'), { timeout: 3000 });

  // Switch Web container default engine to chrome_app and back to electron
  await page.locator('[data-web-container-engine="chrome_app"]').click();
  await page.waitForFunction(() => window.v2Control.webContainerEngine === 'chrome_app', { timeout: 3000 });
  await page.locator('[data-web-container-engine="electron"]').click();
  await page.waitForFunction(() => window.v2Control.webContainerEngine === 'electron', { timeout: 3000 });

  // Open Meta Muse web container workspace, connect safe tunnel if needed, and trigger one-click 「用隔离 Chrome/Edge 打开（支持 Google 登录）」
  await page.setViewportSize({ width: 1360, height: 920 });
  if (await page.locator('#dock-connect').getAttribute('data-status') !== 'connected') {
    await page.locator('#dock-connect').click();
    await page.waitForFunction(() => document.getElementById('dock-connect')?.dataset.status === 'connected', { timeout: 5000 });
  }
  await page.locator('#pinned-app-rail [data-open-workspace="metamuse"]').click();
  await page.waitForSelector('[data-action="launch-chrome-app"][data-app-id="metamuse"]:not(.is-disabled)', { timeout: 5000 });
  const chromeBtnText = await page.locator('[data-action="launch-chrome-app"][data-app-id="metamuse"]').first().innerText();
  assert.match(chromeBtnText, /用隔离 Chrome\/Edge 打开/);
  await page.locator('[data-action="launch-chrome-app"][data-app-id="metamuse"]').first().click();
  await page.waitForFunction(() => window.v2Control.browserOpenCalls.some(c => c.appId === 'metamuse' && c.options?.engine === 'chrome_app'), { timeout: 4000 });
  assertionsPassed += 37;

  assert.deepEqual(pageErrors, []);
  await ctx.close();

  // 6. Unauthenticated desktop boot must still populate the 17-app Cockpit overview & plaza without dropped apps or relay clutter
  const guestCtx = await browser.newContext({ reducedMotion: 'reduce' });
  await guestCtx.addInitScript(() => {
    sessionStorage.setItem('dingtu-assistant-launch-seen-v3', '1');
    window.NoyaDesktop = {
      platform: 'windows',
      auth: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }) },
      read: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }),
      proxy: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }) },
      agent: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }) },
      telemetry: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }) },
      tickets: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }) },
      portal: { open: async target => ({ ok: true, value: { target, opened: true } }) },
      browser: {
        open: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }),
        list: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }),
        close: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } }),
      },
      accounts: {
        invoke: async (op) => {
          if (op === 'accounts.detectAll') {
            return { ok: true, value: { apps: { codex: { status: 'installed' }, metamuse: { status: 'web' } } } };
          }
          return { ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } };
        },
      },
    };
  });
  const guestPage = await guestCtx.newPage();
  const guestErrors = [];
  guestPage.on('pageerror', e => guestErrors.push(e.message));
  await guestPage.goto(base, { waitUntil: 'domcontentloaded' });
  await guestPage.waitForSelector('#pinned-app-rail .pinned-rail-item', { timeout: 5000 });
  assert.ok((await guestPage.locator('#pinned-app-rail .pinned-rail-item').count()) >= 6);
  assert.ok((await guestPage.locator('.cockpit-overview-grid .platform-card').count()) >= 6);
  assert.doesNotMatch(await guestPage.locator('#main-content').innerText(), /中转站|模型接入源/);
  const launchStates = await guestPage.locator('[data-action="quick-launch-app"]').evaluateAll(els => els.map(e => e.getAttribute('aria-disabled') === 'true' && e.classList.contains('is-disabled')));
  assert.ok(launchStates.length >= 6 && launchStates.every(Boolean));
  await guestPage.locator('.rail-navigation [data-action="toggle-app-library"]').click();
  await guestPage.waitForSelector('#app-library .plaza-card', { timeout: 5000 });
  assert.equal(await guestPage.locator('#app-library .plaza-card').count(), 17);
  const guestPlazaText = await guestPage.locator('#app-library').innerText();
  for (const dropped of ['Trae', 'TraeWork', 'CodeBuddy', 'Qoder', 'Zed', 'ZCode']) {
    assert.equal(guestPlazaText.includes(dropped), false, `Dropped app ${dropped} must not appear in guest plaza`);
  }
  assert.doesNotMatch(await guestPage.locator('#main-content').innerText(), /中转站|模型接入源/);
  assert.deepEqual(guestErrors, []);
  assertionsPassed += 7;
  await guestCtx.close();

  // 7. v1.33/v1.34 User Interactions: Message Center, Priority Banners, Force Upgrade, Revocation Card, Ticket Rating & Notification Preferences
  const v134Ctx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1360, height: 920 } });
  await v134Ctx.addInitScript(() => {
    sessionStorage.setItem('dingtu-assistant-launch-seen-v3', '1');
    let onInvalidCb = null;
    let onBindingCb = null;
    const tktId = 'tkt_' + '7'.repeat(32);
    const state134 = {
      signedIn: true,
      portalOpenCalls: [],
      downloadOpenCalls: 0,
      siteConfig: {
        data_source: 'real',
        site: { brand: '定途', announcement: '今晚 23:00 控制面计划维护，请提前知晓。', maintenance: null, supportEmail: 'support@dingtu.test' },
        releases: {
          minimumVersion: '0.2.0',
          updatedAt: '2026-11-25T10:00:00.000Z',
          platforms: [{
            platform: 'windows',
            name: 'Windows',
            available: true,
            status: 'v0.2.8',
            release: { href: '/downloads/dingtu-desktop-0.2.8-abcd1234-win-x64-portable.exe', version: '0.2.8', sizeLabel: '115.0 MB', sha256: 'a'.repeat(64), buttonLabel: '下载便携测试版' },
          }],
        },
      },
      notifications: [
        { notificationId: 'ntf_' + '1'.repeat(32), category: 'exit_ip', eventType: 'exit_ip_changed', severity: 'warning', title: '专属出口 IP 已切换', body: '您的专属出口已切换至东京节点。', meta: {}, read: false, readAt: null, createdAt: '2026-11-25T12:00:00.000Z' },
        { notificationId: 'ntf_' + '2'.repeat(32), category: 'quota_expiry', eventType: 'quota_warning_80', severity: 'warning', title: '本周期流量已使用 80%', body: '建议提前购买加量包。', meta: {}, read: false, readAt: null, createdAt: '2026-11-25T11:30:00.000Z' },
        { notificationId: 'ntf_' + '3'.repeat(32), category: 'ticket', eventType: 'ticket_ops_replied', severity: 'info', title: '工单已有新回复', body: '运营团队已为您处理完成，请确认。', meta: { ticketId: tktId }, read: false, readAt: null, createdAt: '2026-11-25T11:00:00.000Z' },
      ],
      prefs: {
        emailTicketUpdates: true,
        emailSubscriptionNotices: true,
        emailQuotaWarnings: true,
        emailEnterpriseNotices: true,
      },
      tickets: [{
        ticketId: tktId,
        subject: '出口延迟排查',
        category: 'exit_ip',
        priority: 'normal',
        status: 'resolved',
        unreadByCustomer: true,
        customerConfirmedAt: null,
        satisfactionRating: null,
        satisfactionComment: null,
        lastMessageAt: '2026-11-25T11:00:00.000Z',
        createdAt: '2026-11-25T10:00:00.000Z',
        updatedAt: '2026-11-25T11:00:00.000Z',
      }],
      ticketMessages: [
        { messageId: 'msg_1', authorRole: 'customer', authorName: '定途个人用户', body: '东京节点延迟偏高', createdAt: '2026-11-25T10:00:00.000Z' },
        { messageId: 'msg_2', authorRole: 'ops', authorName: '定途运营', body: '已切换至优质线路，请验证确认。', createdAt: '2026-11-25T11:00:00.000Z' },
      ],
      lastReplyPayload: null,
      triggerRevocation: payload => onInvalidCb?.(payload),
      triggerBindingChange: payload => onBindingCb?.(payload),
    };
    window.v134Control = state134;
    const unreadCount = () => state134.notifications.filter(n => !n.read).length;
    const unreadTicketCount = () => state134.notifications.filter(n => !n.read && n.category === 'ticket').length;
    window.NoyaDesktop = {
      isDesktop: true,
      platform: 'windows',
      auth: {
        invoke: async op => ({ ok: true, value: { status: op === 'auth.logout' ? 'signed_out' : (state134.signedIn ? 'authenticated' : 'signed_out') } }),
        onSessionInvalid: cb => { onInvalidCb = cb; return () => {}; },
      },
      read: async kind => {
        if (!state134.signedIn) return { ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } };
        if (kind === 'me') return { ok: true, value: { user: { id: 'u134', email: 'v134@dingtu.test', displayName: '互动验收用户', customerType: 'personal', level: 'gold', memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active' }, csrfToken: null, expiresAt: new Date(Date.now() + 600_000).toISOString() } };
        if (kind === 'overview') return { ok: true, value: { data_source: 'real', generatedAt: new Date().toISOString(), customer: { id: 'c134', type: 'personal', role: 'owner' }, subscription: { status: 'known', primaryIpQuota: 1, standbyIpQuota: 1, expiresAt: '2027-01-31T00:00:00.000Z' }, devices: { status: 'known', authorized: 1, online: 1, limit: 1 }, egress: { status: 'known', binding: 'server', primaryAllocated: 1, standbyAllocated: 1 }, identities: [], identitiesTotal: 0, identitiesTruncated: false } };
        if (kind === 'entitlements') return { ok: true, value: { data_source: 'real', customer: { id: 'c134', type: 'personal', memberRole: 'owner' }, entitlement: { trafficQuotaBytes: 100 * 1024 ** 3, effectiveTrafficQuotaBytes: 100 * 1024 ** 3, trafficResetPeriod: 'monthly', expiresAt: '2027-01-31T00:00:00.000Z', usedTrafficBytes: 10 * 1024 ** 3, remainingTrafficBytes: 90 * 1024 ** 3, trafficResetAt: '2026-12-01T00:00:00.000Z', trafficMetered: true, trafficLastReportedAt: '2026-11-25T11:00:00.000Z' } } };
        if (kind === 'identities') return { ok: true, value: { data_source: 'real', identities: [], nextCursor: null } };
        if (kind === 'relays') return { ok: true, value: { data_source: 'real', relays: [] } };
        if (kind === 'catalog') return { ok: true, value: { data_source: 'real', catalogRevision: 1, generatedAt: '2026-11-25T00:00:00.000Z', checksum: 'a'.repeat(64), platform: 'windows', apps: [] } };
        return { ok: false, error: { code: 'REQUEST_FAILED', status: 503 } };
      },
      proxy: {
        invoke: async op => op === 'proxy.environment'
          ? { ok: true, value: { mode: 'safe_tunnel', exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP', regionLabel: 'JP · Tokyo' } } }
          : { ok: true, value: { state: 'stopped' } },
        onBindingChanged: cb => { onBindingCb = cb; return () => {}; },
      },
      browser: {
        list: async () => ({ ok: true, value: { instances: [] } }),
      },
      agent: { invoke: async () => ({ ok: true, value: { profiles: [] } }) },
      accounts: { invoke: async op => op === 'accounts.detectAll' ? { ok: true, value: { apps: {} } } : op === 'accounts.groupsList' ? { ok: true, value: { groups: [] } } : op === 'accounts.settingsGet' ? { ok: true, value: { autoRefreshMinutes: 0, webContainerEngine: 'electron' } } : op === 'accounts.wakeupList' ? { ok: true, value: { tasks: [], history: [] } } : op === 'accounts.list' ? { ok: true, value: { accounts: [], activeByApp: {} } } : { ok: true, value: {} } },
      telemetry: { invoke: async () => ({ ok: true, value: { lastSyncedAt: null, lastSyncStatus: 'idle', lastAcceptedBuckets: 0, lastAcceptedEvents: 0, pendingEventsCount: 0, lastError: null } }) },
      portal: { open: async target => { state134.portalOpenCalls.push(target); return { ok: true, value: { target, opened: true } }; } },
      site: {
        invoke: async op => {
          if (op === 'site.publicConfig') return { ok: true, value: state134.siteConfig };
          if (op === 'site.openDownload') { state134.downloadOpenCalls += 1; return { ok: true, value: { opened: true } }; }
          return { ok: false, error: { code: 'IPC_MESSAGE_INVALID' } };
        },
      },
      notifications: {
        invoke: async (op, args = {}) => {
          if (op === 'notifications.list') {
            let items = [...state134.notifications];
            if (args.unreadOnly) items = items.filter(i => !i.read);
            if (args.category) items = items.filter(i => i.category === args.category);
            return { ok: true, value: { data_source: 'real', unreadCount: unreadCount(), unreadTicketCount: unreadTicketCount(), items, nextCursor: null } };
          }
          if (op === 'notifications.markRead') {
            const it = state134.notifications.find(n => n.notificationId === args.notificationId);
            if (it) { it.read = true; it.readAt = new Date().toISOString(); }
            return { ok: true, value: { ok: true, unreadCount: unreadCount() } };
          }
          if (op === 'notifications.markAllRead') {
            let markedCount = 0;
            for (const it of state134.notifications) {
              if (!it.read && (!args.category || it.category === args.category)) { it.read = true; it.readAt = new Date().toISOString(); markedCount += 1; }
            }
            return { ok: true, value: { ok: true, markedCount, unreadCount: unreadCount() } };
          }
          if (op === 'notifications.preferencesGet') {
            return { ok: true, value: { data_source: 'real', preferences: { ...state134.prefs }, lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'] } };
          }
          if (op === 'notifications.preferencesUpdate') {
            for (const k of ['emailTicketUpdates', 'emailSubscriptionNotices', 'emailQuotaWarnings', 'emailEnterpriseNotices']) {
              if (typeof args[k] === 'boolean') state134.prefs[k] = args[k];
            }
            return { ok: true, value: { data_source: 'real', preferences: { ...state134.prefs }, lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'] } };
          }
          return { ok: false, error: { code: 'IPC_MESSAGE_INVALID' } };
        },
      },
      tickets: {
        invoke: async (op, args = {}) => {
          if (op === 'tickets.list') return { ok: true, value: { data_source: 'real', tickets: state134.tickets } };
          if (op === 'tickets.detail') {
            const t = state134.tickets.find(x => x.ticketId === args.ticketId);
            if (t) t.unreadByCustomer = false;
            return { ok: true, value: { data_source: 'real', ticket: t, diagnosticSnapshot: null, messages: state134.ticketMessages } };
          }
          if (op === 'tickets.reply') {
            state134.lastReplyPayload = args;
            const t = state134.tickets.find(x => x.ticketId === args.ticketId);
            if (t && args.action === 'close') {
              t.status = 'closed';
              t.customerConfirmedAt = '2026-11-25T12:20:00.000Z';
              t.satisfactionRating = args.rating ?? null;
              t.satisfactionComment = args.comment ?? null;
            } else if (t && args.action === 'reopen') {
              t.status = 'reopened';
            }
            return { ok: true, value: { ticket: t, message: null } };
          }
          return { ok: false, error: { code: 'IPC_MESSAGE_INVALID' } };
        },
      },
    };
  });
  const v134Page = await v134Ctx.newPage();
  const v134Errors = [];
  v134Page.on('pageerror', e => v134Errors.push(e.message));
  await v134Page.goto(base, { waitUntil: 'domcontentloaded' });
  await v134Page.waitForFunction(() => document.querySelector('[data-cockpit-inbox-badge]')?.textContent === '3', { timeout: 5000 });
  // Sidebar unreadTicketCount badge shows 1
  assert.equal(await v134Page.locator('#sidebar-ticket-unread-badge').innerText(), '1');
  // Priority banners visible: announcement, exit_ip_changed, quota_expiry, update_available
  assert.equal(await v134Page.locator('[data-priority-banner="system_announcement"]').isVisible(), true);
  assert.equal(await v134Page.locator('[data-priority-banner="exit_ip_changed"]').isVisible(), true);
  assert.equal(await v134Page.locator('[data-priority-banner="quota_expiry"]').isVisible(), true);
  assert.equal(await v134Page.locator('[data-priority-banner="update_available"]').isVisible(), true);

  // Collapse system announcement banner
  await v134Page.locator('[data-action="dismiss-announcement"]').click();
  assert.equal(await v134Page.locator('[data-priority-banner="system_announcement"]').count(), 0);

  // Open message center drawer from visible cockpit bell, filter by 出口变更, mark read, then mark all read
  await v134Page.locator('button[data-action="open-notification-center"]:has([data-cockpit-inbox-badge])').click();
  await v134Page.locator('#notification-drawer').waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await v134Page.locator('#notification-drawer .inbox-item-card').count(), 3);
  await v134Page.locator('[data-inbox-tab="exit_ip"]').click();
  await v134Page.waitForFunction(() => document.querySelectorAll('#notification-drawer .inbox-item-card').length === 1, { timeout: 3000 });
  await v134Page.locator('[data-action="inbox-mark-read"]').first().click();
  await v134Page.waitForFunction(() => document.querySelector('[data-cockpit-inbox-badge]')?.textContent === '2', { timeout: 3000 });
  await v134Page.locator('[data-inbox-tab="all"]').click();
  await v134Page.locator('[data-action="inbox-mark-all-read"]').click();
  await v134Page.waitForFunction(() => document.querySelector('[data-cockpit-inbox-badge]')?.hidden === true, { timeout: 3000 });
  await v134Page.locator('[data-action="close-notification-center"]').first().click();

  // Ticket close with 5-star rating & comment + reopen
  await v134Page.locator('.sidebar-utility-nav [data-page="tickets"]').click();
  await v134Page.locator('[data-action="open-ticket-close-dialog"]').waitFor({ state: 'visible', timeout: 4000 });
  await v134Page.locator('[data-action="open-ticket-close-dialog"]').click();
  await v134Page.locator('#ticket-close-dialog [data-ticket-rating="5"]').click();
  await v134Page.locator('#ticket-close-comment').fill('切换东京节点非常顺利');
  await v134Page.locator('#ticket-close-form button[type="submit"]').click();
  await v134Page.locator('.ticket-confirmed-banner').waitFor({ state: 'visible', timeout: 4000 });
  assert.match(await v134Page.locator('.ticket-confirmed-banner').innerText(), /5\/5.*切换东京节点非常顺利/s);
  await v134Page.locator('[data-action="ticket-reopen"]').click();
  await v134Page.waitForFunction(() => window.v134Control.lastReplyPayload?.action === 'reopen', { timeout: 3000 });

  // Settings page: notification preferences switches & locked security categories
  await v134Page.locator('.rail-navigation [data-page="settings"]').click();
  await v134Page.locator('#notification-preferences-section').waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await v134Page.locator('[data-locked-category="device_security"]').isVisible(), true);
  assert.equal(await v134Page.locator('[data-locked-category="exit_ip"]').isVisible(), true);
  await v134Page.locator('[data-notif-pref="emailQuotaWarnings"]').click();
  await v134Page.waitForFunction(() => window.v134Control.prefs.emailQuotaWarnings === false, { timeout: 3000 });

  // Force upgrade blocking card when currentVersion < minimumVersion
  await v134Page.evaluate(() => {
    window.v134Control.siteConfig.releases.minimumVersion = '0.3.0';
    siteConfigState.loaded = false;
    return loadPublicSiteConfig({ silent: false });
  });
  await v134Page.locator('#force-upgrade-overlay').waitFor({ state: 'visible', timeout: 4000 });
  assert.match(await v134Page.locator('#force-upgrade-overlay').innerText(), /v0\.2\.7.*v0\.3\.0/);
  await v134Page.locator('#force-upgrade-overlay [data-action="open-release-download"]').click();
  await v134Page.waitForFunction(() => window.v134Control.downloadOpenCalls === 1, { timeout: 3000 });
  // Restore minimumVersion so overlay closes before testing structured revocation card
  await v134Page.evaluate(() => {
    window.v134Control.siteConfig.releases.minimumVersion = '0.2.0';
    siteConfigState.loaded = false;
    return loadPublicSiteConfig({ silent: false });
  });
  await v134Page.waitForFunction(() => document.getElementById('force-upgrade-overlay')?.hidden === true, { timeout: 3000 });

  // Structured 401 DEVICE_REVOKED (PERSONAL_SINGLE_TERMINAL_SUPERSEDED) card
  await v134Page.evaluate(() => {
    window.v134Control.signedIn = false;
    window.v134Control.triggerRevocation({
      code: 'DEVICE_REVOKED',
      details: {
        revokeReason: 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED',
        revokedAt: '2026-11-25T12:30:00.000Z',
        replacedByPlatform: 'android',
        replacedByDeviceName: 'Pixel 9',
      },
    });
  });
  await v134Page.locator('.revocation-card[data-revocation-reason="PERSONAL_SINGLE_TERMINAL_SUPERSEDED"]').waitFor({ state: 'visible', timeout: 4000 });
  const revCardText = await v134Page.locator('.revocation-card').first().innerText();
  assert.match(revCardText, /另一台设备登录/);
  assert.match(revCardText, /Android · Pixel 9/);

  // C6: Prominent THIRD_PARTY_TUN_HIJACK critical warning banner + connection status pill when connected, auto-clearing on probe recovery
  await v134Page.evaluate(() => {
    revocationState = null;
    workbench.envMode = 'safe_tunnel';
    state.status = 'connected';
    workbench.localConflictHint = { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 };
    workbench.dismissedConflictHintKey = '';
    go('home');
  });
  const tunBanner = v134Page.locator('[data-priority-banner="local_tun_conflict"]');
  await tunBanner.waitFor({ state: 'visible', timeout: 4000 });
  assert.equal(await tunBanner.getAttribute('role'), 'alert');
  assert.match((await tunBanner.getAttribute('class')) || '', /\btone-critical\b/);
  const tunBannerText = await tunBanner.innerText();
  assert.match(tunBannerText, /检测到本机开启了第三方 TUN 虚拟网卡（如 Clash TUN）正在劫持定途连接/);
  assert.match(tunBannerText, /入口握手仅 1ms.*TUN/);
  await v134Page.locator('[data-local-tun-hijack-pill="true"]').waitFor({ state: 'visible', timeout: 4000 });
  // Auto-clears both banner & pill when subsequent exit probes recover (localConflictHint -> null)
  await v134Page.evaluate(() => {
    workbench.localConflictHint = null;
    render();
  });
  await v134Page.waitForFunction(() => !document.querySelector('[data-priority-banner="local_tun_conflict"]') && !document.querySelector('[data-local-tun-hijack-pill="true"]'), { timeout: 3000 });
  // Manual dismiss also hides banner while hint persists
  await v134Page.evaluate(() => {
    workbench.localConflictHint = { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 };
    workbench.dismissedConflictHintKey = '';
    renderPriorityBannersAndOverlays();
  });
  await tunBanner.waitFor({ state: 'visible', timeout: 4000 });
  await v134Page.locator('[data-action="dismiss-local-conflict-hint"]').click();
  await v134Page.waitForFunction(() => !document.querySelector('[data-priority-banner="local_tun_conflict"]'), { timeout: 3000 });
  await v134Page.evaluate(() => { workbench.localConflictHint = null; render(); });

  // R4: Non-blocking host_proxy_conflict warning banner (Clash TUN + system proxy 127.0.0.1:7897) & Verify auth tip
  await v134Page.evaluate(() => {
    workbench.hostConflict = {
      thirdPartyTunDetected: true,
      thirdPartyTunInterfaces: ['Meta'],
      fakeIpDetected: true,
      systemProxyDetected: true,
      systemProxyEndpoint: '127.0.0.1:7897',
      suspectedClash: true,
      physicalInterfaceDetected: true,
    };
    workbench.dismissedHostConflictKey = '';
    renderPriorityBannersAndOverlays();
  });
  await v134Page.locator('[data-priority-banner="host_proxy_conflict"]').waitFor({ state: 'visible', timeout: 4000 });
  const hostBannerText = await v134Page.locator('[data-priority-banner="host_proxy_conflict"]').innerText();
  assert.match(hostBannerText, /127\.0\.0\.1:7897/);
  assert.match(hostBannerText, /Antigravity/);
  assert.match(hostBannerText, /127\.0\.0\.1:17899/);
  await v134Page.locator('[data-action="dismiss-host-conflict-banner"]').click();
  await v134Page.waitForFunction(() => !document.querySelector('[data-priority-banner="host_proxy_conflict"]'), { timeout: 3000 });

  // Layer 1 in-app Verify closure card rendering + manual paste URL flow (both verification_required and ready cards)
  const verifyUiCheck = await v134Page.evaluate(async () => {
    const verifyHtml = renderQuotaMiniGrid({
      id: 'ag-unverified',
      appId: 'antigravity',
      status: 'verification_required',
      verificationUrl: 'https://accounts.google.com/v3/signin/challenge',
      lastError: 'Antigravity 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验',
      quotas: [],
    }, 'antigravity');
    const badgeHtml = accountStatusBadgeHtml({ status: 'verification_required' });
    // Simulate openAccountVerification receiving needsManualUrl:true (never falsely claims opened!)
    const origAccounts = globalThis.NoyaDesktop.accounts;
    const sentPayloads = [];
    globalThis.NoyaDesktop.accounts = {
      invoke: async (op, args) => {
        sentPayloads.push({ op, args });
        if (op === 'accounts.openVerification' && !args?.manualUrl) {
          return { ok: true, value: { opened: false, needsManualUrl: true, reason: 'VALIDATION_URL_UNAVAILABLE' } };
        }
        if (op === 'accounts.openVerification' && args?.manualUrl) {
          return { ok: true, value: { opened: true, needsManualUrl: false, proxied: true, fallback: false, url: args.manualUrl } };
        }
        return origAccounts.invoke(op, args);
      },
    };
    await openAccountVerification('antigravity', 'ag-unverified');
    const expandedAfterUnavailable = Boolean(workbench.manualVerifyExpanded['antigravity:ag-unverified']);
    const toastAfterUnavailable = document.getElementById('toast')?.textContent || '';
    const manualBoxHtml = renderManualVerifyBoxHtml('antigravity', { id: 'ag-unverified' });
    await openAccountVerification('antigravity', 'ag-unverified', 'https://goo.gle/ag-verify-manual');
    const expandedAfterManual = Boolean(workbench.manualVerifyExpanded['antigravity:ag-unverified']);
    const toastAfterManual = document.getElementById('toast')?.textContent || '';
    globalThis.NoyaDesktop.accounts = origAccounts;
    return {
      verifyHtml,
      badgeHtml,
      expandedAfterUnavailable,
      toastAfterUnavailable,
      manualBoxHtml,
      expandedAfterManual,
      toastAfterManual,
      sentPayloads,
    };
  });
  assert.match(verifyUiCheck.badgeHtml, /需验证 Verify/);
  assert.match(verifyUiCheck.verifyHtml, /data-host-proxy-auth-tip="verify"/);
  assert.match(verifyUiCheck.verifyHtml, /data-verify-recovery-hint/);
  assert.match(verifyUiCheck.verifyHtml, /accounts\.google\.com/);
  assert.match(verifyUiCheck.verifyHtml, /data-action="open-account-verify"/);
  assert.match(verifyUiCheck.verifyHtml, /data-action="toggle-manual-verify-input"/);
  assert.match(verifyUiCheck.verifyHtml, /data-action="complete-account-verify"/);
  assert.match(verifyUiCheck.verifyHtml, /data-action="reauth-account-oauth"/);
  assert.equal(verifyUiCheck.expandedAfterUnavailable, true, 'needsManualUrl:true must auto-expand inline manual paste box');
  assert.match(verifyUiCheck.toastAfterUnavailable, /上游未直接返回验证链接.*粘贴/);
  assert.doesNotMatch(verifyUiCheck.toastAfterUnavailable, /已在定途隔离浏览器.*打开/);
  assert.match(verifyUiCheck.manualBoxHtml, /data-action="submit-manual-verify-url"/);
  assert.equal(verifyUiCheck.expandedAfterManual, false, 'Successful manual open clears inline paste box');
  assert.match(verifyUiCheck.toastAfterManual, /已在定途隔离浏览器.*打开验证页/);
  assert.equal(verifyUiCheck.sentPayloads[1]?.args?.manualUrl, 'https://goo.gle/ag-verify-manual');

  // 3-mode Export JSON native dialog: default sanitized, credentials + cockpit notice toggle, filename & reset on close
  const exportDialogCheck = await v134Page.evaluate(async () => {
    const origAccounts = globalThis.NoyaDesktop.accounts;
    const origUser = authState.user;
    authState.user = { id: 'usr_export_test', email: 'export-test@dingtu.test', customerType: 'enterprise' };
    const exportCalls = [];
    const downloaded = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => 'blob:dingtu-export-test';
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) downloaded.push(this.download);
    };
    globalThis.NoyaDesktop.accounts = {
      invoke: async (op, args) => {
        if (op === 'accounts.exportJson') {
          exportCalls.push(args);
          return {
            ok: true,
            value: {
              count: 2,
              skippedCount: args.mode === 'cockpit' ? 1 : 0,
              mode: args.mode || 'sanitized',
              jsonText: args.mode === 'cockpit' ? '[{"email":"a@b.com","refresh_token":"1//0x"}]' : '{"accounts":[]}',
            },
          };
        }
        return origAccounts.invoke(op, args);
      },
    };

    try {
      const dlg = document.getElementById('export-accounts-dialog');
      const form = document.getElementById('export-accounts-form');
      const notice = document.getElementById('export-sensitive-notice');

      // 1. Open dialog -> defaults to sanitized, sensitive notice hidden
      openExportAccountsDialog('antigravity');
      const openInitial = dlg.open;
      const defaultMode = form.querySelector('input[name="exportMode"]:checked')?.value;
      const noticeHiddenInitial = notice.hidden;

      // 2. Switch to credentials -> notice becomes visible, submit sends confirmSensitiveExport:true and closes + resets
      const credRadio = form.querySelector('input[name="exportMode"][value="credentials"]');
      credRadio.checked = true;
      credRadio.dispatchEvent(new Event('change', { bubbles: true }));
      const noticeHiddenCred = notice.hidden;
      const noticeText = notice.textContent.trim();
      await submitExportAccountsForm(form);
      const closedAfterCred = !dlg.open;
      const modeResetAfterCred = form.querySelector('input[name="exportMode"]:checked')?.value;

      // 3. Reopen for single account -> reset to sanitized, switch to cockpit -> submits with accountIds + confirmSensitiveExport:true
      openExportAccountsDialog('antigravity', ['main']);
      const noticeHiddenReopen = notice.hidden;
      const cockpitRadio = form.querySelector('input[name="exportMode"][value="cockpit"]');
      cockpitRadio.checked = true;
      cockpitRadio.dispatchEvent(new Event('change', { bubbles: true }));
      const noticeHiddenCockpit = notice.hidden;
      await submitExportAccountsForm(form);
      const toastAfterCockpit = document.getElementById('toast')?.textContent || '';
      const modeResetAfterCockpit = form.querySelector('input[name="exportMode"]:checked')?.value;

      return {
        openInitial,
        defaultMode,
        noticeHiddenInitial,
        noticeHiddenCred,
        noticeText,
        closedAfterCred,
        modeResetAfterCred,
        noticeHiddenReopen,
        noticeHiddenCockpit,
        toastAfterCockpit,
        modeResetAfterCockpit,
        exportCalls,
        downloaded,
      };
    } finally {
      authState.user = origUser;
      globalThis.NoyaDesktop.accounts = origAccounts;
      URL.createObjectURL = origCreateObjectURL;
      HTMLAnchorElement.prototype.click = origClick;
    }
  });
  assert.equal(exportDialogCheck.openInitial, true);
  assert.equal(exportDialogCheck.defaultMode, 'sanitized');
  assert.equal(exportDialogCheck.noticeHiddenInitial, true);
  assert.equal(exportDialogCheck.noticeHiddenCred, false);
  assert.match(exportDialogCheck.noticeText, /含明文账号凭据/);
  assert.equal(exportDialogCheck.closedAfterCred, true);
  assert.equal(exportDialogCheck.modeResetAfterCred, 'sanitized');
  assert.equal(exportDialogCheck.noticeHiddenReopen, true);
  assert.equal(exportDialogCheck.noticeHiddenCockpit, false);
  assert.equal(exportDialogCheck.modeResetAfterCockpit, 'sanitized');
  assert.deepEqual(exportDialogCheck.exportCalls, [
    { appId: 'antigravity', mode: 'credentials', confirmSensitiveExport: true },
    { appId: 'antigravity', accountIds: ['main'], mode: 'cockpit', confirmSensitiveExport: true },
  ]);
  assert.deepEqual(exportDialogCheck.downloaded, [
    'dingtu-antigravity-accounts-credentials.json',
    'dingtu-antigravity-cockpit-export.json',
  ]);
  assert.match(exportDialogCheck.toastAfterCockpit, /Cockpit.*跳过 1 条/);

  // Single-scheduler governance: renderer has ZERO background autoRefreshTimer, hard-excludes verification_required, and syncs activeAppId to main
  const activeAutoRefreshCheck = await v134Page.evaluate(async () => {
    const origAccounts = globalThis.NoyaDesktop.accounts;
    const origUser = authState.user;
    const origPage = state.page;
    const origStatus = state.status;
    const origActiveWorkspace = state.activeWorkspaceApp;
    const origSelectedApp = state.selectedApp;
    const origList = workbench.accounts;
    const origActiveByApp = workbench.activeByApp;
    const origSyncedApp = lastSyncedActiveAppId;

    authState.user = { id: 'usr_ar', email: 'ar@dingtu.test', customerType: 'enterprise' };
    state.status = 'connected';
    state.activeWorkspaceApp = 'antigravity';
    workbench.accounts = [
      { id: 'main', appId: 'antigravity', email: 'a1@dingtu.test', status: 'ready', isActive: true, quotas: [] },
      { id: 'ag-2', appId: 'antigravity', email: 'a2@dingtu.test', status: 'ready', isActive: false, quotas: [] },
      { id: 'cx-1', appId: 'codex', email: 'c1@dingtu.test', status: 'ready', isActive: true, quotas: [] },
    ];
    workbench.activeByApp = { antigravity: 'main', codex: 'cx-1' };

    const settingsUpdates = [];
    globalThis.NoyaDesktop.accounts = {
      invoke: async (op, args) => {
        if (op === 'accounts.settingsUpdate') {
          settingsUpdates.push(args);
          return { ok: true, value: { activeAppId: args.activeAppId ?? null } };
        }
        return origAccounts.invoke(op, args);
      },
    };

    try {
      const hasLegacyScheduler = typeof autoRefreshTimer !== 'undefined' || typeof scheduleAutoRefresh !== 'undefined' || typeof runScheduledAutoRefreshTick !== 'undefined';
      const targetReady = resolveActiveAutoRefreshTarget();
      workbench.accounts[0].status = 'verification_required';
      const targetAfterVerify = resolveActiveAutoRefreshTarget();
      lastSyncedActiveAppId = undefined;
      syncActiveWorkspaceAppToMain('codex');
      await new Promise(r => setTimeout(r, 30));
      return { hasLegacyScheduler, targetReady, targetAfterVerify, settingsUpdates };
    } finally {
      authState.user = origUser;
      state.page = origPage;
      state.status = origStatus;
      state.activeWorkspaceApp = origActiveWorkspace;
      state.selectedApp = origSelectedApp;
      workbench.accounts = origList;
      workbench.activeByApp = origActiveByApp;
      lastSyncedActiveAppId = origSyncedApp;
      globalThis.NoyaDesktop.accounts = origAccounts;
    }
  });
  assert.equal(activeAutoRefreshCheck.hasLegacyScheduler, false, 'renderer must not keep legacy background autoRefreshTimer');
  assert.equal(activeAutoRefreshCheck.targetReady?.appId, 'antigravity');
  assert.equal(activeAutoRefreshCheck.targetReady?.accountId, 'main');
  assert.equal(activeAutoRefreshCheck.targetAfterVerify?.appId, 'codex', 'verification_required active account must be circuit-broken');
  assert.equal(activeAutoRefreshCheck.targetAfterVerify?.accountId, 'cx-1');
  assert.deepEqual(activeAutoRefreshCheck.settingsUpdates, [{ activeAppId: 'codex' }]);

  // Compact 3-row Antigravity quota layout verification in renderer (zero <details> full-model dump):
  // 1) Paid new account (has 5h + 0% Carbon + retired Argon): 4 fixed core slots (missing slot -> '—') + 0% Carbon span-2 = 3 rows, zero Argon, zero <details>
  // 2) Paid old account (has 5h + GPT-OSS + random model noise, no Carbon): 4 fixed core slots + GPT-OSS span-2 = 3 rows, drops noise, zero <details>
  // 3) Free account (no 5h): 2 fixed core slots (Gemini · Weekly, Claude · Weekly), zero <details>
  const compactThreeRowCheck = await v134Page.evaluate(() => {
    const parseHtml = html => {
      const box = document.createElement('div');
      box.innerHTML = html;
      return box;
    };

    const paidBox = parseHtml(renderQuotaMiniGrid({
      id: 'ag-paid',
      appId: 'antigravity',
      status: 'ready',
      quotaState: 'synced',
      quotas: [
        { id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 80, resetAt: '2026-11-29T15:00:00Z' },
        { id: 'gemini-weekly', label: 'Gemini · Weekly', remainingPct: 0, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'claude-weekly', label: 'Claude · Weekly', remainingPct: 40, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'gemini-argon-wtu-weekly', label: 'Gemini 4 Argon (Weekly)', remainingPct: 65, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'gemini-carbon-wtu-weekly', label: 'Gemini 4 Carbon (Weekly)', remainingPct: 0, resetAt: '2026-12-05T00:00:00Z' },
      ],
    }, 'antigravity'));
    const paidSlots = [...paidBox.querySelectorAll('.quota-mini-grid .quota-mini-card')].map(el => ({
      slot: el.dataset.quotaSlot,
      label: el.querySelector('.quota-mini-head span')?.textContent?.trim(),
      val: el.querySelector('.quota-mini-head strong')?.textContent?.trim(),
      span2: el.classList.contains('span-2'),
    }));
    const paidHasDetails = paidBox.querySelectorAll('.antigravity-model-quota-details').length > 0;

    const oldBox = parseHtml(renderQuotaMiniGrid({
      id: 'ag-old',
      appId: 'antigravity',
      status: 'ready',
      quotaState: 'synced',
      quotas: [
        { id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 90, resetAt: '2026-11-29T15:00:00Z' },
        { id: 'argon:weekly', label: 'Gemini 4 Argon (Weekly)', remainingPct: 70, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', remainingPct: 80, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', remainingPct: 50, resetAt: '2026-12-05T00:00:00Z' },
      ],
    }, 'antigravity'));
    const oldSlots = [...oldBox.querySelectorAll('.quota-mini-grid .quota-mini-card')].map(el => ({
      slot: el.dataset.quotaSlot,
      val: el.querySelector('.quota-mini-head strong')?.textContent?.trim(),
      span2: el.classList.contains('span-2'),
    }));
    const oldHasDetails = oldBox.querySelectorAll('.antigravity-model-quota-details').length > 0;

    const freeBox = parseHtml(renderQuotaMiniGrid({
      id: 'ag-free',
      appId: 'antigravity',
      status: 'ready',
      quotaState: 'synced',
      quotas: [
        { id: 'gemini-weekly', label: 'Gemini · Weekly', remainingPct: 100, resetAt: '2026-12-05T00:00:00Z' },
      ],
    }, 'antigravity'));
    const freeSlots = [...freeBox.querySelectorAll('.quota-mini-grid .quota-mini-card')].map(el => ({
      slot: el.dataset.quotaSlot,
      val: el.querySelector('.quota-mini-head strong')?.textContent?.trim(),
    }));
    const freeHasDetails = freeBox.querySelectorAll('.antigravity-model-quota-details').length > 0;

    // Codex additional_rate_limits (e.g. Spark 5h) must NOT hijack core 5h slot when primary_window is missing.
    const codexAdditionalBox = parseHtml(renderQuotaMiniGrid({
      id: 'cx-spark-ui',
      appId: 'codex',
      status: 'ready',
      quotaState: 'synced',
      quotas: [
        { id: 'secondary_window', label: '周限额', remainingPct: 65, resetAt: '2026-12-05T00:00:00Z' },
        { id: 'additional:0:primary', label: 'GPT 5.3 Codex Spark · 5h', remainingPct: 55, resetAt: '2026-11-29T15:00:00Z' },
      ],
    }, 'codex'));
    const codexAdditionalSlots = [...codexAdditionalBox.querySelectorAll('.quota-mini-grid .quota-mini-card')].map(el => ({
      slot: el.dataset.quotaSlot,
      label: el.querySelector('.quota-mini-head span')?.textContent?.trim(),
      val: el.querySelector('.quota-mini-head strong')?.textContent?.trim(),
    }));

    return { paidSlots, paidHasDetails, oldSlots, oldHasDetails, freeSlots, freeHasDetails, codexAdditionalSlots };
  });
  assert.deepEqual(compactThreeRowCheck.paidSlots, [
    { slot: 'gemini-5h', label: 'Gemini · 5h', val: '80%', span2: false },
    { slot: 'gemini-weekly', label: 'Gemini · Weekly', val: '0%', span2: false },
    { slot: 'claude-5h', label: 'Claude · 5h', val: '—', span2: false },
    { slot: 'claude-weekly', label: 'Claude · Weekly', val: '40%', span2: false },
    { slot: 'gemini-carbon-wtu-weekly', label: 'Gemini 4 Carbon (Weekly)', val: '0%', span2: true },
  ]);
  assert.equal(compactThreeRowCheck.paidHasDetails, false);
  assert.deepEqual(compactThreeRowCheck.oldSlots, [
    { slot: 'gemini-5h', val: '90%', span2: false },
    { slot: 'gemini-weekly', val: '—', span2: false },
    { slot: 'claude-5h', val: '—', span2: false },
    { slot: 'claude-weekly', val: '—', span2: false },
    { slot: 'gpt-oss-120b-medium', val: '50%', span2: true },
  ]);
  assert.equal(compactThreeRowCheck.oldHasDetails, false);
  assert.deepEqual(compactThreeRowCheck.freeSlots, [
    { slot: 'gemini-weekly', val: '100%' },
    { slot: 'claude-weekly', val: '—' },
  ]);
  assert.equal(compactThreeRowCheck.freeHasDetails, false);
  assert.deepEqual(compactThreeRowCheck.codexAdditionalSlots, [
    { slot: 'primary_window', label: '5h 限额', val: '—' },
    { slot: 'secondary_window', label: '周限额', val: '65%' },
    { slot: 'additional:0:primary', label: 'GPT 5.3 Codex Spark · 5h', val: '55%' },
  ]);

  // Verify next-batch desktop closures in browser E2E:
  // 1) Multi-select "导出选中 (N)" button + top export icon respects checked accountIds & concise scope label;
  // 2) Wall-clock scheduleAutoRefresh() keeps due timestamp across syncDesktopWorkbench refreshes without double-firing;
  // 3) Settings Antigravity composer capsule toggle defaults false and updates accounts.settingsUpdate.
  const desktopClosureE2E = await v134Page.evaluate(async () => {
    const origAccounts = globalThis.NoyaDesktop.accounts;
    const origUser = authState.user;
    const origPage = state.page;
    const origStatus = state.status;
    const origSelectedIds = [...(state.selectedAccountIds || [])];
    const origList = [...(workbench.accounts || [])];
    const origActiveByApp = { ...(workbench.activeByApp || {}) };
    const origCapsule = workbench.antigravityComposerCapsule;
    const origMins = state.autoRefreshMinutes;

    const settingsUpdates = [];
    const exportedReqs = [];
    authState.user = { id: 'usr_closure_e2e', email: 'closure@dingtu.test', customerType: 'enterprise' };
    state.status = 'connected';
    workbench.antigravityComposerCapsule = false;
    state.activeWorkspaceApp = 'antigravity';
    state.selectedApp = 'antigravity';
    state.page = 'connection';
    state.libraryExpanded = false;
    state.workspaceTab = 'accounts';
    workbench.accounts = [
      { id: 'main', appId: 'antigravity', email: 'ag1@dingtu.test', status: 'ready', isActive: true, quotas: [] },
      { id: 'ag-2', appId: 'antigravity', email: 'ag2@dingtu.test', status: 'ready', isActive: false, quotas: [] },
      { id: 'ag-3', appId: 'antigravity', email: 'ag3@dingtu.test', status: 'ready', isActive: false, quotas: [] },
      { id: 'ag-4', appId: 'antigravity', email: 'ag4@dingtu.test', status: 'ready', isActive: false, quotas: [] },
    ];
    workbench.activeByApp = { antigravity: 'main' };
    state.selectedAccountIds = ['main', 'ag-3', 'stale-other-id'];
    render();

    const exportSelectedBtnText = document.querySelector('[data-action="export-selected-accounts"]')?.textContent?.trim() || '';
    const batchRemoveBtnText = document.querySelector('[data-action="batch-remove-accounts"]')?.textContent?.trim() || '';

    globalThis.NoyaDesktop.accounts = {
      invoke: async (op, args) => {
        if (op === 'accounts.exportJson') {
          exportedReqs.push(args);
          return { ok: true, value: { count: (args.accountIds || []).length, skippedCount: 0, mode: args.mode || 'sanitized', jsonText: '{"accounts":[]}' } };
        }
        if (op === 'accounts.settingsUpdate') {
          settingsUpdates.push(args);
          return { ok: true, value: { autoRefreshMinutes: state.autoRefreshMinutes, webContainerEngine: workbench.webContainerEngine, antigravityComposerCapsule: Boolean(args.antigravityComposerCapsule) } };
        }
        return origAccounts.invoke(op, args);
      },
    };

    try {
      // 1a. Clicking selection bar "导出选中 (2)" opens modal with clean multi-select scope
      document.querySelector('[data-action="export-selected-accounts"]')?.click();
      const scopeAfterSelectedBtn = document.getElementById('export-accounts-scope')?.textContent?.trim() || '';
      const dlg = document.getElementById('export-accounts-dialog');
      await submitExportAccountsForm(document.getElementById('export-accounts-form'));
      if (dlg?.open) dlg.close();

      // 1b. Clicking top toolbar export icon with 4 checked accounts uses checked IDs and summarizes '> 3'
      state.selectedAccountIds = ['main', 'ag-2', 'ag-3', 'ag-4'];
      render();
      const topExportTitle = document.querySelector('[data-action="export-app-accounts"]')?.getAttribute('title') || '';
      document.querySelector('[data-action="export-app-accounts"]')?.click();
      const scopeAfter4 = document.getElementById('export-accounts-scope')?.textContent?.trim() || '';
      await submitExportAccountsForm(document.getElementById('export-accounts-form'));
      if (dlg?.open) dlg.close();

      // 2. Switching workspace platform syncs activeAppId via accounts.settingsUpdate without duplicating timers
      lastSyncedActiveAppId = undefined;
      state.activeWorkspaceApp = 'codex';
      syncActiveWorkspaceAppToMain('codex');
      await new Promise(r => setTimeout(r, 20));

      // 3. Settings capsule switch toggle calls accounts.settingsUpdate({ antigravityComposerCapsule: true })
      state.page = 'settings';
      render();
      const swBefore = document.querySelector('[data-action="toggle-antigravity-composer-capsule"]')?.getAttribute('aria-checked');
      await toggleAntigravityComposerCapsule();
      const swAfter = document.querySelector('[data-action="toggle-antigravity-composer-capsule"]')?.getAttribute('aria-checked');

      return {
        exportSelectedBtnText,
        batchRemoveBtnText,
        scopeAfterSelectedBtn,
        topExportTitle,
        scopeAfter4,
        exportedReqs,
        swBefore,
        swAfter,
        settingsUpdates,
      };
    } finally {
      state.autoRefreshMinutes = origMins;
      authState.user = origUser;
      state.page = origPage;
      state.status = origStatus;
      state.selectedAccountIds = origSelectedIds;
      workbench.accounts = origList;
      workbench.activeByApp = origActiveByApp;
      workbench.antigravityComposerCapsule = origCapsule;
      globalThis.NoyaDesktop.accounts = origAccounts;
      render();
    }
  });
  assert.equal(desktopClosureE2E.exportSelectedBtnText, '导出选中 (2)');
  assert.equal(desktopClosureE2E.batchRemoveBtnText, '删除选中 (2)');
  assert.match(desktopClosureE2E.scopeAfterSelectedBtn, /已勾选的 2 个账号/);
  assert.doesNotMatch(desktopClosureE2E.scopeAfterSelectedBtn, /stale-other-id/);
  assert.equal(desktopClosureE2E.topExportTitle, '导出已选 4 个账号 JSON');
  assert.match(desktopClosureE2E.scopeAfter4, /等 4 个/);
  assert.deepEqual(desktopClosureE2E.exportedReqs[0], { appId: 'antigravity', accountIds: ['main', 'ag-3'], mode: 'sanitized' });
  assert.deepEqual(desktopClosureE2E.exportedReqs[1], { appId: 'antigravity', accountIds: ['main', 'ag-2', 'ag-3', 'ag-4'], mode: 'sanitized' });
  assert.equal(desktopClosureE2E.swBefore, 'false');
  assert.equal(desktopClosureE2E.swAfter, 'true');
  assert.deepEqual(desktopClosureE2E.settingsUpdates, [
    { activeAppId: 'codex' },
    { antigravityComposerCapsule: true },
  ]);

  // P1 quickLaunchApp order: inspect MUST run before preSwitchLocalAccountIfPresent; not-installed skips switch
  const launchOrderE2E = await v134Page.evaluate(async () => {
    const origUser = authState.user;
    const origProxyState = state.proxyState;
    const origAgent = globalThis.NoyaDesktop.agent;
    const origAccounts = globalThis.NoyaDesktop.accounts;
    const origList = workbench.accounts;
    const origActive = workbench.activeByApp;
    const calls = [];
    let inspectStatus = 'not-installed';
    try {
      authState.user = { id: 'u134', email: 'v134@dingtu.test' };
      state.proxyState = 'running';
      workbench.accounts = [
        { id: 'main', appId: 'antigravity', email: 'a@dingtu.test', status: 'ready', quotas: [] },
        { id: 'ag-2', appId: 'antigravity', email: 'b@dingtu.test', status: 'ready', quotas: [] },
      ];
      workbench.activeByApp = { antigravity: 'main' };
      globalThis.NoyaDesktop.accounts = {
        invoke: async (op, args = {}) => {
          if (op === 'accounts.switch') {
            calls.push(`switch:${args.appId}:${args.accountId}`);
            return { ok: true, value: { switched: true, activeAccountId: args.accountId } };
          }
          if (op === 'accounts.list') return { ok: true, value: { accounts: workbench.accounts, activeByApp: workbench.activeByApp } };
          if (op === 'accounts.groupsList') return { ok: true, value: { groups: [] } };
          if (op === 'accounts.settingsGet') return { ok: true, value: { autoRefreshMinutes: 5 } };
          if (op === 'accounts.detectAll') return { ok: true, value: { apps: {} } };
          if (op === 'accounts.wakeupList') return { ok: true, value: { tasks: [], history: [] } };
          return { ok: true, value: {} };
        },
      };
      globalThis.NoyaDesktop.agent = {
        invoke: async (op, args = {}) => {
          if (op === 'agent.inspect') {
            calls.push(`inspect:${args.appId}`);
            return { ok: true, value: { appId: args.appId, status: inspectStatus, activation: 'restart-required' } };
          }
          if (op === 'agent.ensure') {
            calls.push(`ensure:${args.alias}`);
            return { ok: true, value: { profileId: args.alias, appId: args.appId, status: 'stopped' } };
          }
          if (op === 'agent.start') {
            calls.push(`start:${args.instanceId}`);
            return { ok: true, value: { profileId: args.instanceId, appId: 'antigravity', status: 'running' } };
          }
          if (op === 'agent.list') return { ok: true, value: { profiles: [] } };
          return { ok: true, value: {} };
        },
      };

      await quickLaunchApp('antigravity', 'ag-2');
      const notInstalledDlgOpen = Boolean(document.getElementById('app-not-installed-dialog')?.open);
      if (notInstalledDlgOpen) document.getElementById('app-not-installed-dialog').close();
      const callsWhenNotInstalled = [...calls];

      calls.length = 0;
      inspectStatus = 'installed';
      await quickLaunchApp('antigravity', 'ag-2');
      const callsWhenInstalled = [...calls];
      return { notInstalledDlgOpen, callsWhenNotInstalled, callsWhenInstalled };
    } finally {
      authState.user = origUser;
      state.proxyState = origProxyState;
      globalThis.NoyaDesktop.agent = origAgent;
      globalThis.NoyaDesktop.accounts = origAccounts;
      workbench.accounts = origList;
      workbench.activeByApp = origActive;
      render();
    }
  });
  assert.equal(launchOrderE2E.notInstalledDlgOpen, true);
  assert.deepEqual(launchOrderE2E.callsWhenNotInstalled, ['inspect:antigravity']);
  assert.deepEqual(launchOrderE2E.callsWhenInstalled, [
    'inspect:antigravity',
    'switch:antigravity:ag-2',
    'ensure:antigravity-main',
    'start:antigravity-main',
  ]);

  assert.deepEqual(v134Errors, []);
  assertionsPassed += 70;
  await v134Ctx.close();

  // 8. v1.46 §40: Signed-out onboarding + 4-state unified modal + 7d/3d/24h & <=10% dedup + persistent banner
  const v146State = {
    signedIn: false,
    loginError: {
      code: 'ACCOUNT_DISABLED',
      message: '账号尚未开通套餐，付款开通后即可分配独立出口 IP 并使用定途沙箱隔离环境。',
      details: { subscriptionReason: 'unsubscribed', expiresAt: null },
    },
    loginAttempts: 0,
    portalOpenCalls: [],
    subscription: { status: 'unknown', primaryIpQuota: null, standbyIpQuota: null, expiresAt: null },
    entitlement: null,
    traffic: { status: 'unknown', limitBytes: null, usedBytes: null, remainingBytes: null, period: null, resetAt: null, lastReportedAt: null },
    proxyError: null,
  };
  const v146Ctx = await browser.newContext({ viewport: { width: 1360, height: 920 } });
  await v146Ctx.addInitScript(stateInit => {
    window.sessionStorage.setItem('dingtu-assistant-launch-seen-v3', '1');
    window.v146Control = {
      ...stateInit,
      setLoginError(err) {
        this.loginError = err;
      },
      setSubscription(sub, ent, traffic) {
        if (sub !== undefined) this.subscription = sub;
        if (ent !== undefined) this.entitlement = ent;
        if (traffic !== undefined) this.traffic = traffic;
      },
      setProxyError(err) {
        this.proxyError = err;
      },
    };
    window.NoyaDesktop = {
      isDesktop: true,
      platform: 'windows',
      apiBase: 'https://dingtu.noyapi.cn/api/v1',
      localProxy: { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' },
      auth: {
        mode: 'browser-pkce',
        invoke: async op => {
          if (op === 'auth.login') {
            window.v146Control.loginAttempts += 1;
            if (window.v146Control.loginError) {
              return { ok: false, error: window.v146Control.loginError };
            }
            window.v146Control.signedIn = true;
            return { ok: true, value: { status: 'authenticated' } };
          }
          return { ok: true, value: { status: window.v146Control.signedIn ? 'authenticated' : 'signed_out' } };
        },
        onSessionInvalid: () => () => {},
      },
      read: async kind => {
        if (!window.v146Control.signedIn) return { ok: false, error: { code: 'AUTH_REQUIRED', status: 401 } };
        if (kind === 'me') return { ok: true, value: { user: { id: 'u146', email: 'v146@dingtu.test', displayName: '引导测试用户', customerType: 'personal', level: null, memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active' }, csrfToken: null, expiresAt: new Date(Date.now() + 600_000).toISOString() } };
        if (kind === 'overview') return { ok: true, value: { data_source: 'real', generatedAt: new Date().toISOString(), customer: { id: 'cust146', type: 'personal', role: 'owner' }, subscription: window.v146Control.subscription, devices: { status: 'known', authorized: 1, online: 1, limit: 1 }, egress: { status: 'known', binding: 'server', primaryAllocated: 0, standbyAllocated: 0 }, identities: [], identitiesTotal: 0, identitiesTruncated: false, traffic: window.v146Control.traffic } };
        if (kind === 'entitlements') return { ok: true, value: { data_source: 'real', customer: { id: 'cust146', type: 'personal', memberRole: 'owner' }, entitlement: window.v146Control.entitlement } };
        if (kind === 'identities') return { ok: true, value: { data_source: 'real', identities: [], nextCursor: null } };
        if (kind === 'relays') return { ok: true, value: { data_source: 'real', relays: [] } };
        if (kind === 'catalog') return { ok: true, value: { data_source: 'real', catalogRevision: 1, generatedAt: '2026-12-01T00:00:00.000Z', checksum: 'a'.repeat(64), platform: 'windows', apps: [] } };
        return { ok: false, error: { code: 'REQUEST_FAILED', status: 503 } };
      },
      proxy: {
        invoke: async op => {
          if (op === 'proxy.start' && window.v146Control.proxyError) {
            return { ok: false, error: window.v146Control.proxyError };
          }
          if (op === 'proxy.environment') return { ok: true, value: { mode: 'safe_tunnel' } };
          return { ok: true, value: { state: 'stopped' } };
        },
        onBindingChanged: () => () => {},
      },
      browser: { list: async () => ({ ok: true, value: { instances: [] } }) },
      agent: { invoke: async () => ({ ok: true, value: { profiles: [] } }) },
      accounts: { invoke: async op => op === 'accounts.detectAll' ? { ok: true, value: { apps: {} } } : op === 'accounts.groupsList' ? { ok: true, value: { groups: [] } } : op === 'accounts.settingsGet' ? { ok: true, value: { autoRefreshMinutes: 0 } } : op === 'accounts.wakeupList' ? { ok: true, value: { tasks: [], history: [] } } : op === 'accounts.list' ? { ok: true, value: { accounts: [], activeByApp: {} } } : { ok: true, value: {} } },
      telemetry: { invoke: async () => ({ ok: true, value: { lastSyncedAt: null, lastSyncStatus: 'idle', lastAcceptedBuckets: 0, lastAcceptedEvents: 0, pendingEventsCount: 0, lastError: null } }) },
      portal: { open: async target => { window.v146Control.portalOpenCalls.push(target); return { ok: true, value: { target, opened: true } }; } },
      site: { invoke: async () => ({ ok: true, value: { site: {}, releases: { minimumVersion: null, platforms: [] } } }) },
      notifications: { invoke: async () => ({ ok: true, value: { data_source: 'real', unreadCount: 0, unreadTicketCount: 0, items: [], nextCursor: null } }) },
      tickets: { invoke: async () => ({ ok: true, value: { data_source: 'real', tickets: [] } }) },
    };
  }, v146State);

  const v146Page = await v146Ctx.newPage();
  const v146Errors = [];
  v146Page.on('pageerror', e => v146Errors.push(e.message));
  await v146Page.goto(`${base}#settings`, { waitUntil: 'domcontentloaded' });
  await v146Page.locator('.auth-onboarding-callout').waitFor({ state: 'visible', timeout: 4000 });
  const authCalloutText = await v146Page.locator('.auth-onboarding-callout').innerText();
  assert.match(authCalloutText, /仅注册账号无法连接代理/);
  await v146Page.locator('[data-action="open-portal-register"]').click();
  await v146Page.waitForFunction(() => window.v146Control.portalOpenCalls.includes('register'), { timeout: 3000 });

  // Signed-out PKCE exchange rejected with unsubscribed -> shows "已完成付款 · 重新授权登录" which re-triggers desktopLogin()
  await v146Page.locator('[data-auth-action="desktop-login"]').click();
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await v146Page.locator('[data-action="sub-dialog-refresh"]').innerText(), /已完成付款 · 重新授权登录/);
  await v146Page.evaluate(() => { window.v146Control.setLoginError(null); });
  await v146Page.locator('[data-action="sub-dialog-refresh"]').click();
  await v146Page.waitForFunction(() => window.v146Control.signedIn === true && window.v146Control.loginAttempts === 2, { timeout: 5000 });

  // Logged-in unsubscribed overview -> modal shows "已完成付款 · 立即刷新", single primary CTA, weak bottom link, and persistent banner
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await v146Page.locator('[data-action="sub-dialog-refresh"]').innerText(), /已完成付款 · 立即刷新/);
  const unsubPrimaryText = await v146Page.locator('#subscription-guidance-actions .button.primary').innerText();
  assert.match(unsubPrimaryText, /立即开通套餐（配独立 IP \+ 沙箱隔离）/);
  assert.equal(await v146Page.locator('#subscription-guidance-actions .button.primary').count(), 1);
  assert.equal(await v146Page.locator('#subscription-guidance-footnote [data-action="sub-dialog-own-network"]').isVisible(), true);
  await v146Page.locator('[data-action="sub-dialog-renew"]').click();
  await v146Page.waitForFunction(() => window.v146Control.portalOpenCalls.includes('renew'), { timeout: 3000 });
  await v146Page.locator('[data-action="close-subscription-dialog"]').first().click();
  assert.equal(await v146Page.locator('[data-priority-banner="quota_expiry"]').isVisible(), true);

  // Interception with subscription_expired -> renewal modal opens
  await v146Page.evaluate(() => {
    window.v146Control.setProxyError({
      code: 'SUBSCRIPTION_DISABLED',
      message: '当前订阅套餐已到期，请续费恢复套餐后再连接。',
      details: { subscriptionReason: 'subscription_expired', expiresAt: '2026-11-30T00:00:00.000Z' },
    });
  });
  await v146Page.locator('#dock-connect').click();
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 4000 });
  assert.match(await v146Page.locator('#subscription-guidance-actions .button.primary').innerText(), /立即续费恢复套餐/);
  await v146Page.locator('[data-action="close-subscription-dialog"]').first().click();

  // Interception with account_suspended -> disabled notice with NO purchase CTA
  await v146Page.evaluate(() => {
    window.v146Control.setProxyError({
      code: 'ACCOUNT_DISABLED',
      message: '账号已被停用或授权受限，请联系运营支持确认。',
      details: { subscriptionReason: 'account_suspended', expiresAt: '2026-12-30T00:00:00.000Z' },
    });
  });
  await v146Page.locator('#dock-connect').click();
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 4000 });
  assert.match(await v146Page.locator('#subscription-guidance-title').innerText(), /停用|受限/);
  assert.equal(await v146Page.locator('[data-action="sub-dialog-renew"], [data-action="sub-dialog-topup"]').count(), 0);
  await v146Page.locator('[data-action="close-subscription-dialog"]').first().click();

  // Proactive 24h expiry prompt -> deduplicated per customerId:expiresAt:tier, plus <=10% low-traffic prompt
  const soonExpires = new Date(Date.now() + 18 * 3_600_000).toISOString();
  await v146Page.evaluate(exp => {
    window.v146Control.setProxyError(null);
    window.v146Control.setSubscription(
      { status: 'known', primaryIpQuota: 1, standbyIpQuota: 0, expiresAt: exp },
      { trafficQuotaBytes: 1000, effectiveTrafficQuotaBytes: 1000, trafficResetPeriod: 'monthly', expiresAt: exp, usedTrafficBytes: 100, remainingTrafficBytes: 900, trafficResetAt: '2026-12-31T00:00:00.000Z', trafficMetered: true, trafficLastReportedAt: '2026-12-01T00:00:00.000Z' },
      { status: 'known', limitBytes: 1000, usedBytes: 100, remainingBytes: 900, period: 'monthly', resetAt: '2026-12-31T00:00:00.000Z', lastReportedAt: '2026-12-01T00:00:00.000Z' },
    );
  }, soonExpires);
  await v146Page.evaluate(() => loadOverview());
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 4000 });
  assert.match(await v146Page.locator('#subscription-guidance-title').innerText(), /24 小时内到期/);
  await v146Page.locator('[data-action="close-subscription-dialog"]').first().click();
  // Second overview refresh in same cycle stays deduplicated
  await v146Page.evaluate(() => loadOverview());
  await v146Page.waitForTimeout(200);
  assert.equal(await v146Page.locator('#subscription-guidance-dialog[open]').count(), 0);

  // Low traffic <= 10% opens topup modal -> portal.open('topup')
  await v146Page.evaluate(() => {
    const farExp = new Date(Date.now() + 20 * 86_400_000).toISOString();
    window.v146Control.setSubscription(
      { status: 'known', primaryIpQuota: 1, standbyIpQuota: 0, expiresAt: farExp },
      { trafficQuotaBytes: 1000, effectiveTrafficQuotaBytes: 1000, trafficResetPeriod: 'monthly', expiresAt: farExp, usedTrafficBytes: 950, remainingTrafficBytes: 50, trafficResetAt: '2026-12-31T00:00:00.000Z', trafficMetered: true, trafficLastReportedAt: '2026-12-01T00:00:00.000Z' },
      { status: 'known', limitBytes: 1000, usedBytes: 950, remainingBytes: 50, period: 'monthly', resetAt: '2026-12-31T00:00:00.000Z', lastReportedAt: '2026-12-01T00:00:00.000Z' },
    );
  });
  await v146Page.evaluate(() => loadOverview());
  await v146Page.locator('#subscription-guidance-dialog[open]').waitFor({ state: 'visible', timeout: 4000 });
  await v146Page.locator('[data-action="sub-dialog-topup"]').click();
  await v146Page.waitForFunction(() => window.v146Control.portalOpenCalls.includes('topup'), { timeout: 3000 });
  await v146Page.locator('[data-action="close-subscription-dialog"]').first().click();

  assert.deepEqual(v146Errors, []);
  assertionsPassed += 12;
  await v146Ctx.close();

  // 9. v1.56 §45.4 Multi-Exit UI + Coordinator Pagination / Floating-Dock Clearance / Auto-Locate New Account
  const allocP1 = '11111111-1111-4111-8111-111111111111';
  const allocP2 = '22222222-2222-4222-8222-222222222222';
  const allocS1 = '33333333-3333-4333-8333-333333333333';
  const baseAccounts = Array.from({ length: 25 }, (_, i) => {
    const idx = i + 1;
    const isFirst = idx === 1;
    const isSecond = idx === 2;
    return {
      id: `ag-${idx}`,
      appId: 'antigravity',
      email: `ag${idx}@dingtu.test`,
      label: `ag${idx}@dingtu.test`,
      status: 'ready',
      isActive: isFirst,
      quotas: [{ id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 100 }],
      boundAllocationId: isSecond ? allocP2 : allocP1,
      exitBinding: isSecond ? {
        mode: 'multi_exit',
        boundAllocationId: allocP2,
        activeAllocationId: allocS1,
        role: 'standby',
        health: 'healthy',
        countryCode: 'US',
        regionLabel: 'US-East',
        egressIpMasked: '192.0.2.*',
        failoverActive: true,
        familyCount: 1,
        densityThreshold: 3,
        densityWarning: false,
      } : {
        mode: 'multi_exit',
        boundAllocationId: allocP1,
        activeAllocationId: allocP1,
        role: 'primary',
        health: 'healthy',
        countryCode: 'US',
        regionLabel: 'US-West',
        egressIpMasked: '203.0.113.*',
        failoverActive: false,
        familyCount: 4,
        densityThreshold: 3,
        densityWarning: true,
      },
      createdAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + idx * 1000).toISOString(),
      updatedAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + idx * 1000).toISOString(),
    };
  });

  const v156Ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  await v156Ctx.addInitScript(init => {
    window.sessionStorage.setItem('dingtu-assistant-launch-seen-v3', '1');
    window.v156Store = {
      accounts: init.baseAccounts.map(x => ({ ...x })),
      activeByApp: { antigravity: 'ag-1' },
      strictExitDensityCap: false,
      setBindingCalls: [],
      settingsUpdates: [],
    };
    window.NoyaDesktop = {
      isDesktop: true,
      platform: 'windows',
      apiBase: 'https://dingtu.noyapi.cn/api/v1',
      localProxy: { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' },
      auth: {
        mode: 'browser-pkce',
        invoke: async op => ({ ok: true, value: { status: 'authenticated' } }),
        onSessionInvalid: () => () => {},
      },
      read: async kind => {
        if (kind === 'me') return { ok: true, value: { user: { id: 'u156', email: 'v156@dingtu.test', displayName: '多出口测试', customerType: 'enterprise', memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active' } } };
        if (kind === 'overview') return { ok: true, value: { data_source: 'real', generatedAt: new Date().toISOString(), customer: { id: 'c156', type: 'enterprise', role: 'owner' }, subscription: { status: 'known', primaryIpQuota: 2, standbyIpQuota: 1, expiresAt: '2027-01-01T00:00:00Z' }, devices: { status: 'known', authorized: 1, online: 1, limit: 5 }, egress: { status: 'known', binding: 'server', primaryAllocated: 2, standbyAllocated: 1 }, identities: [], identitiesTotal: 0, identitiesTruncated: false } };
        return { ok: true, value: {} };
      },
      proxy: {
        invoke: async op => {
          if (op === 'proxy.environment') return { ok: true, value: { mode: 'safe_tunnel' } };
          return { ok: true, value: { state: 'running', pid: 4321, port: 17899 } };
        },
        onBindingChanged: () => () => {},
      },
      accounts: {
        onUpdated: () => () => {},
        invoke: async (op, args = {}) => {
          if (op === 'accounts.list') {
            return { ok: true, value: { accounts: window.v156Store.accounts, activeByApp: window.v156Store.activeByApp } };
          }
          if (op === 'accounts.detectAll') return { ok: true, value: { apps: {} } };
          if (op === 'accounts.groupsList') return { ok: true, value: { groups: [] } };
          if (op === 'accounts.wakeupList') return { ok: true, value: { tasks: [], history: [] } };
          if (op === 'accounts.settingsGet') {
            return { ok: true, value: { autoRefreshMinutes: 0, strictExitDensityCap: window.v156Store.strictExitDensityCap } };
          }
          if (op === 'accounts.settingsUpdate') {
            window.v156Store.settingsUpdates.push(args);
            if (args.strictExitDensityCap !== undefined) window.v156Store.strictExitDensityCap = Boolean(args.strictExitDensityCap);
            return { ok: true, value: { autoRefreshMinutes: 0, strictExitDensityCap: window.v156Store.strictExitDensityCap } };
          }
          if (op === 'accounts.exitPoolStatus') {
            return {
              ok: true,
              value: {
                mode: 'multi_exit',
                standbyActive: true,
                strictExitDensityCap: window.v156Store.strictExitDensityCap,
                densityThreshold: 3,
                exits: [
                  { allocationId: init.allocP1, lineId: 'line-p1', role: 'primary', priority: 1, isDefault: true, health: 'healthy', countryCode: 'US', regionLabel: 'US-West', timezone: 'America/Los_Angeles', locale: 'en-US', egressIpMasked: '203.0.113.*', outboundTag: 'noya-exit-1', localPort: 17901 },
                  { allocationId: init.allocP2, lineId: 'line-p2', role: 'primary', priority: 2, isDefault: false, health: 'unhealthy', countryCode: 'JP', regionLabel: 'JP-Tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP', egressIpMasked: '198.51.100.*', outboundTag: 'noya-exit-2', localPort: 17902 },
                  { allocationId: init.allocS1, lineId: 'line-s1', role: 'standby', priority: 3, isDefault: false, health: 'healthy', countryCode: 'US', regionLabel: 'US-East', timezone: 'America/New_York', locale: 'en-US', egressIpMasked: '192.0.2.*', outboundTag: 'noya-exit-3', localPort: 17903 },
                ],
              },
            };
          }
          if (op === 'accounts.setExitBinding') {
            window.v156Store.setBindingCalls.push(args);
            const rec = window.v156Store.accounts.find(a => a.id === args.accountId);
            if (rec) rec.boundAllocationId = args.allocationId;
            return { ok: true, value: { account: rec, poolStatus: null } };
          }
          if (op === 'accounts.add') {
            const added = {
              id: args.alias,
              appId: args.appId,
              email: args.email || `${args.alias}@dingtu.test`,
              label: args.email || args.alias,
              status: 'ready',
              isActive: false,
              quotas: [{ id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 100 }],
              boundAllocationId: init.allocP1,
              createdAt: '2026-12-04T08:00:00.000Z',
              updatedAt: '2026-12-04T08:00:00.000Z',
            };
            window.v156Store.accounts.push(added);
            return { ok: true, value: added };
          }
          return { ok: true, value: {} };
        },
      },
      agent: {
        invoke: async op => (op === 'agent.list' ? { ok: true, value: { profiles: [] } } : { ok: true, value: {} }),
        onExit: () => () => {},
      },
      browser: { list: async () => ({ ok: true, value: { instances: [] } }) },
      telemetry: { invoke: async () => ({ ok: true, value: { lastSyncedAt: null, lastSyncStatus: 'idle', lastAcceptedBuckets: 0, lastAcceptedEvents: 0, pendingEventsCount: 0, lastError: null } }) },
      portal: { open: async () => ({ ok: true, value: { opened: true } }) },
      site: { invoke: async () => ({ ok: true, value: { site: {}, releases: { minimumVersion: null, platforms: [] } } }) },
      notifications: { invoke: async () => ({ ok: true, value: { data_source: 'real', unreadCount: 0, unreadTicketCount: 0, items: [], nextCursor: null } }) },
      tickets: { invoke: async () => ({ ok: true, value: { data_source: 'real', tickets: [] } }) },
    };
  }, { baseAccounts, allocP1, allocP2, allocS1 });

  const v156Page = await v156Ctx.newPage();
  const v156Errors = [];
  v156Page.on('pageerror', err => v156Errors.push(`pageerror:${err.message}`));
  await v156Page.goto(`${base}#connection`, { waitUntil: 'domcontentloaded' });
  await v156Page.waitForFunction(() => Boolean(window.NoyaDesktop?.accounts) && typeof syncDesktopWorkbench === 'function', { timeout: 5000 });
  await v156Page.evaluate(async () => {
    authState.user = { id: 'u156', email: 'v156@dingtu.test', customerType: 'enterprise' };
    state.status = 'connected';
    state.page = 'connection';
    state.activeWorkspaceApp = 'antigravity';
    state.selectedApp = 'antigravity';
    state.workspaceTab = 'accounts';
    await syncDesktopWorkbench();
  });

  // Check multi-exit standby banner, pills, and primary-only dropdown (standby excluded)
  await v156Page.locator('.exit-standby-banner').waitFor({ state: 'visible', timeout: 4000 });
  const multiExitUi = await v156Page.evaluate(s1 => {
    const warnCount = document.querySelectorAll('.exit-binding-pill.is-density-warn').length;
    const standbyCount = document.querySelectorAll('.exit-binding-pill.is-standby').length;
    const select = document.querySelector('[data-action="change-exit-binding"]');
    const options = select ? [...select.options].map(o => o.value) : [];
    return {
      warnCount,
      standbyCount,
      hasStandbyInOptions: options.includes(s1),
      optionsCount: options.length,
    };
  }, allocS1);
  assert.ok(multiExitUi.warnCount >= 1);
  assert.ok(multiExitUi.standbyCount >= 1);
  assert.equal(multiExitUi.hasStandbyInOptions, false, 'standby exit must NOT appear in manual primary selector');
  assert.equal(multiExitUi.optionsCount, 3); // auto + 2 primaries

  await v156Page.locator('[data-action="change-exit-binding"]').first().selectOption(allocP2);
  await v156Page.waitForFunction(() => window.v156Store.setBindingCalls.length === 1, { timeout: 3000 });
  assert.equal((await v156Page.evaluate(() => window.v156Store.setBindingCalls[0])).allocationId, allocP2);

  // Switch page size 50 (default) -> 20 -> next page -> prev page -> 0 (全部)
  assert.equal(await v156Page.locator('.account-card').count(), 25);
  await v156Page.locator('#account-page-size-select').selectOption('20');
  assert.equal(await v156Page.locator('.account-card').count(), 20);
  assert.match(await v156Page.locator('.cockpit-pagination-footer').innerText(), /第 1 \/ 2 页/);

  // Scroll to bottom and verify .cockpit-pagination-footer next button is NOT occluded by .floating-dock
  await v156Page.locator('[data-account-page="next"]').scrollIntoViewIfNeeded();
  const dockHitCheck = await v156Page.evaluate(() => {
    const nextBtn = document.querySelector('[data-account-page="next"]');
    const rect = nextBtn.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hitEl = document.elementFromPoint(cx, cy);
    return {
      sameOrDescendant: nextBtn === hitEl || nextBtn.contains(hitEl),
      hitTag: hitEl?.tagName || null,
      hitClass: hitEl?.className || null,
    };
  });
  assert.equal(dockHitCheck.sameOrDescendant, true, `floating-dock must not intercept pagination click (got ${dockHitCheck.hitTag}.${dockHitCheck.hitClass})`);

  await v156Page.locator('[data-account-page="next"]').click();
  assert.equal(await v156Page.locator('.account-card').count(), 5);
  assert.match(await v156Page.locator('.cockpit-pagination-footer').innerText(), /第 2 \/ 2 页/);
  await v156Page.locator('[data-account-page="prev"]').click();
  assert.equal(await v156Page.locator('.account-card').count(), 20);

  await v156Page.locator('#account-page-size-select').selectOption('0');
  assert.equal(await v156Page.locator('.account-card').count(), 25);

  // Simulate being on Page 2 under 20/page WITH conflicting active search+filter, then adding a new account
  await v156Page.locator('#account-page-size-select').selectOption('20');
  await v156Page.locator('[data-account-page="next"]').click();
  await v156Page.evaluate(() => {
    state.accountSearch = 'nonexistent-filter-text';
    state.accountFilter = 'low';
    render();
  });
  assert.equal(await v156Page.locator('.account-card').count(), 0);
  await v156Page.evaluate(async () => {
    await NoyaDesktop.accounts.invoke('accounts.add', { appId: 'antigravity', alias: 'new-oauth-26', email: 'new26@dingtu.test' });
    await syncDesktopWorkbench();
    locateAccountInList('new-oauth-26', 'antigravity');
  });
  assert.equal(await v156Page.locator('[data-account-card="new-oauth-26"]').isVisible(), true);
  assert.equal(await v156Page.evaluate(() => state.accountSearch === '' && state.accountFilter === 'all'), true);

  // Settings strictExitDensityCap switch
  await v156Page.evaluate(() => { state.page = 'settings'; render(); });
  await v156Page.locator('[data-action="toggle-strict-exit-density-cap"]').click();
  await v156Page.waitForFunction(() => window.v156Store.settingsUpdates.some(u => u.strictExitDensityCap === true), { timeout: 3000 });

  // P2-1: 1 primary + 1 standby hides manual primary <select> and 主#1 pill when healthy; shows standby pill on failover only
  await v156Page.evaluate(async () => {
    const onePrimaryPool = {
      mode: 'multi_exit',
      standbyActive: false,
      strictExitDensityCap: false,
      densityThreshold: 3,
      exits: [
        { allocationId: workbench.exitPoolStatus.exits[0].allocationId, lineId: 'line-p1', role: 'primary', priority: 1, isDefault: true, health: 'healthy', countryCode: 'US', regionLabel: 'US-West', timezone: 'America/Los_Angeles', locale: 'en-US', egressIpMasked: '203.0.113.*', outboundTag: 'noya-exit-1', localPort: 17901 },
        { allocationId: workbench.exitPoolStatus.exits[2].allocationId, lineId: 'line-s1', role: 'standby', priority: 2, isDefault: false, health: 'healthy', countryCode: 'US', regionLabel: 'US-East', timezone: 'America/New_York', locale: 'en-US', egressIpMasked: '192.0.2.*', outboundTag: 'noya-exit-2', localPort: 17902 },
      ],
    };
    const origInvoke = NoyaDesktop.accounts.invoke;
    NoyaDesktop.accounts.invoke = async (op, args) => (op === 'accounts.exitPoolStatus' ? { ok: true, value: onePrimaryPool } : origInvoke(op, args));
    for (const a of window.v156Store.accounts) {
      a.boundAllocationId = onePrimaryPool.exits[0].allocationId;
      a.exitBinding = { mode: 'multi_exit', boundAllocationId: onePrimaryPool.exits[0].allocationId, activeAllocationId: onePrimaryPool.exits[0].allocationId, countryCode: 'US', regionLabel: 'US-West', familyCount: 1, densityThreshold: 3, failoverActive: false };
    }
    await syncDesktopWorkbench();
    workbench.envMode = 'safe_tunnel';
    render();
  });
  assert.equal(await v156Page.locator('[data-action="change-exit-binding"]').count(), 0, '1 primary + 1 standby must hide exit selector');
  assert.equal(await v156Page.locator('.exit-binding-pill').count(), 0, 'healthy 1 primary + 1 standby must hide 主#1 pill');

  // When 1 primary + 1 standby fails over, standby pill shows while primary dropdown remains hidden
  await v156Page.evaluate(async () => {
    const standbyId = workbench.exitPoolStatus.exits[1].allocationId;
    for (const a of window.v156Store.accounts) {
      a.exitBinding = { mode: 'multi_exit', boundAllocationId: workbench.exitPoolStatus.exits[0].allocationId, activeAllocationId: standbyId, countryCode: 'US', regionLabel: 'US-East', familyCount: 1, densityThreshold: 3, failoverActive: true };
    }
    await syncDesktopWorkbench();
  });
  assert.ok((await v156Page.locator('.exit-binding-pill.is-standby').count()) >= 1, 'failover standby pill must appear even with 1 primary');
  assert.equal(await v156Page.locator('[data-action="change-exit-binding"]').count(), 0, '1 primary + 1 standby failover still hides manual primary selector');

  // v0.2.7 regression: US-US prefix dedup + 4-tier quota sorting across desc and asc
  await v156Page.evaluate(async () => {
    const twoPrimariesPool = {
      mode: 'multi_exit',
      standbyActive: false,
      strictExitDensityCap: false,
      densityThreshold: 3,
      exits: [
        { allocationId: 'alloc-us-la', lineId: 'line-p1', role: 'primary', priority: 1, isDefault: true, health: 'healthy', countryCode: 'US', regionLabel: 'US · Los Angeles', timezone: 'America/Los_Angeles', locale: 'en-US', egressIpMasked: '203.0.113.*', outboundTag: 'noya-exit-1', localPort: 17901 },
        { allocationId: 'alloc-us-bare', lineId: 'line-p2', role: 'primary', priority: 2, isDefault: false, health: 'healthy', countryCode: 'US', regionLabel: 'US', timezone: 'America/New_York', locale: 'en-US', egressIpMasked: '198.51.100.*', outboundTag: 'noya-exit-2', localPort: 17902 },
      ],
    };
    const origInvoke = NoyaDesktop.accounts.invoke;
    NoyaDesktop.accounts.invoke = async (op, args) => (op === 'accounts.exitPoolStatus' ? { ok: true, value: twoPrimariesPool } : origInvoke(op, args));
    const mkQ = vals => vals.map((pct, idx) => ({ id: `m${idx}`, label: `M${idx}`, remainingPct: pct }));
    const ts = '2026-12-05T10:00:00.000Z';
    const testAccounts = [
      { id: 'sort-banned', appId: 'antigravity', label: 'banned@dingtu.test', email: 'banned@dingtu.test', plan: 'ULTRA', status: 'banned', isActive: false, quotas: mkQ([100, 100]), updatedAt: ts, boundAllocationId: 'alloc-us-la', exitBinding: { mode: 'multi_exit', boundAllocationId: 'alloc-us-la', activeAllocationId: 'alloc-us-la', countryCode: 'US', regionLabel: 'US · Los Angeles', familyCount: 1, densityThreshold: 3, failoverActive: false } },
      { id: 'sort-verify', appId: 'antigravity', label: 'verify@dingtu.test', email: 'verify@dingtu.test', plan: 'ULTRA', status: 'verification_required', isActive: false, quotas: mkQ([100, 100]), updatedAt: ts },
      { id: 'sort-zero', appId: 'antigravity', label: 'zero@dingtu.test', email: 'zero@dingtu.test', plan: 'PRO', status: 'ready', isActive: false, quotas: mkQ([0, 0]), updatedAt: ts },
      { id: 'sort-partial', appId: 'antigravity', label: 'partial@dingtu.test', email: 'partial@dingtu.test', plan: 'ULTRA', status: 'ready', isActive: false, quotas: mkQ([100, 0]), updatedAt: ts },
      { id: 'sort-pro-low', appId: 'antigravity', label: 'pro-low@dingtu.test', email: 'pro-low@dingtu.test', plan: 'PRO', status: 'ready', isActive: false, quotas: mkQ([40, 40]), updatedAt: ts },
      { id: 'sort-pro-high', appId: 'antigravity', label: 'pro-high@dingtu.test', email: 'pro-high@dingtu.test', plan: 'PRO', status: 'ready', isActive: false, quotas: mkQ([95, 95]), updatedAt: ts },
      { id: 'sort-ultra', appId: 'antigravity', label: 'ultra@dingtu.test', email: 'ultra@dingtu.test', plan: 'ULTRA', status: 'ready', isActive: false, quotas: mkQ([80, 80]), updatedAt: ts },
      { id: 'sort-active', appId: 'antigravity', label: 'active@dingtu.test', email: 'active@dingtu.test', plan: 'FREE', status: 'ready', isActive: true, quotas: mkQ([15, 15]), updatedAt: ts, boundAllocationId: 'alloc-us-bare', exitBinding: { mode: 'multi_exit', boundAllocationId: 'alloc-us-bare', activeAllocationId: 'alloc-us-bare', countryCode: 'US', regionLabel: 'US', familyCount: 1, densityThreshold: 3, failoverActive: false } },
    ];
    window.v156Store.accounts = testAccounts;
    window.v156Store.activeByApp.antigravity = 'sort-active';
    state.accountSort = 'quota';
    state.accountSortDir = 'desc';
    state.accountFilter = 'all';
    state.accountSearch = '';
    await syncDesktopWorkbench();
  });

  const pillTexts = await v156Page.locator('.exit-binding-pill').allInnerTexts();
  assert.equal(pillTexts.some(t => t.includes('US · Los Angeles') && !t.includes('US-US')), true, `expected US · Los Angeles without US-US in ${JSON.stringify(pillTexts)}`);
  assert.equal(pillTexts.some(t => t.includes('US 主#2') && !t.includes('US-US')), true, `expected US 主#2 without US-US in ${JSON.stringify(pillTexts)}`);
  const optTexts = await v156Page.locator('.exit-binding-select').first().locator('option').allInnerTexts();
  assert.equal(optTexts.every(t => !t.includes('US-US')), true, `dropdown options must not contain US-US: ${JSON.stringify(optTexts)}`);

  const descOrder = await v156Page.locator('.account-card').evaluateAll(els => els.map(el => el.getAttribute('data-account-card')));
  assert.deepEqual(
    descOrder.slice(0, 6),
    ['sort-active', 'sort-ultra', 'sort-pro-high', 'sort-pro-low', 'sort-partial', 'sort-verify'],
  );
  assert.equal(new Set(descOrder.slice(6)).has('sort-zero'), true);
  assert.equal(new Set(descOrder.slice(6)).has('sort-banned'), true);

  await v156Page.locator('[data-action="toggle-sort-dir"]').click();
  const ascOrder = await v156Page.locator('.account-card').evaluateAll(els => els.map(el => el.getAttribute('data-account-card')));
  assert.deepEqual(
    ascOrder.slice(0, 6),
    ['sort-active', 'sort-pro-low', 'sort-pro-high', 'sort-ultra', 'sort-partial', 'sort-verify'],
  );
  assert.equal(ascOrder.indexOf('sort-verify') < ascOrder.indexOf('sort-zero'), true);
  assert.equal(ascOrder.indexOf('sort-verify') < ascOrder.indexOf('sort-banned'), true);

  // v1.60 §48 browser regressions: compact .exit-binding-select height (<=28px), Tier 2 sibling primary pill,
  // and nextSlotByApp skipping retired slots when adding new web container account
  const selectBox = await v156Page.locator('.exit-binding-select').first().boundingBox();
  assert.ok(selectBox && selectBox.height >= 20 && selectBox.height <= 28, `expected compact .exit-binding-select height <= 28px, got ${selectBox?.height}`);

  await v156Page.evaluate(async () => {
    const tier2Target = workbench.exitPoolStatus.exits[1].allocationId;
    const p1Target = workbench.exitPoolStatus.exits[0].allocationId;
    window.v156Store.accounts[0].boundAllocationId = p1Target;
    window.v156Store.accounts[0].exitBinding = {
      mode: 'multi_exit',
      boundAllocationId: p1Target,
      activeAllocationId: tier2Target,
      countryCode: 'US',
      regionLabel: 'US',
      familyCount: 1,
      densityThreshold: 3,
      failoverActive: true,
      failoverRole: 'primary',
      failoverReason: 'server_unhealthy',
    };
    const prevInvoke = NoyaDesktop.accounts.invoke;
    NoyaDesktop.accounts.invoke = async (op, args) => {
      const r = await prevInvoke(op, args);
      if (op === 'accounts.list' && r?.ok && r.value) {
        return { ...r, value: { ...r.value, nextSlotByApp: { ...(r.value.nextSlotByApp || {}), claude: 'claude-4' } } };
      }
      return r;
    };
    await syncDesktopWorkbench();
    state.page = 'connection';
    state.activeWorkspaceApp = 'antigravity';
    render();
  });
  const standbyPills = await v156Page.locator('.exit-binding-pill.is-standby').allInnerTexts();
  assert.equal(standbyPills.some(t => t.includes('应急切换') && t.includes('主#2')), true, `expected Tier 2 pill in ${JSON.stringify(standbyPills)}`);

  await v156Page.evaluate(() => {
    openWorkbenchModal(availableApps().find(a => a.id === 'claude'), 'add-account');
  });
  const prefilledAlias = await v156Page.locator('#workbench-instance-alias').inputValue();
  assert.equal(prefilledAlias, 'claude-4', 'add-account modal must use nextSlotByApp instead of reusing retired slots');

  assert.deepEqual(v156Errors, []);
  assertionsPassed += 24;
  await v156Ctx.close();

  console.log(JSON.stringify({ assertionsPassed, fixture: 'dingtu-v2-cockpit-e2e', ok: true }));
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
