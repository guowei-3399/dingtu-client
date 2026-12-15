import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { computeJitteredRefreshIntervalMs, createWorkbenchAccountManager, generateTotpCode, SUPPORTED_WORKBENCH_APPS } from './workbench-accounts.mjs';
import { createExitPoolScheduler } from './exit-pool-scheduler.mjs';
import {
  generateDeviceIdentity,
  normalizeDeviceIdentity,
  syncAntigravityDeviceIdentity,
} from './antigravity-credential-helper.mjs';
import {
  VERIFY_PROFILE_KEY_PATTERN,
  VERIFY_PROFILE_STATE_FILE,
  buildVerificationLaunchUrl,
  detectProfileGoogleWebSession,
  writeProfileGoogleWebSessionState,
} from './oauth-account-flow.mjs';
import './totp-qr.js';

const totpQrApi = globalThis.DingtuTotpQr;

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

function fakeSafeStorage(available = true) {
  const prefix = Buffer.from('ENCv1:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: text => Buffer.concat([prefix, Buffer.from(text, 'utf8').map(b => b ^ 0x5a)]),
    decryptString: buf => Buffer.from(buf.subarray(prefix.length)).map(b => b ^ 0x5a).toString('utf8'),
  };
}

test('workbench-accounts covers exact 17 retained Dingtu + Cockpit apps, drops 9 excluded apps, and encrypts vault without plaintext secrets on disk', async () => {
  const expected17 = [
    'antigravity', 'codex', 'codex-desktop', 'claude-code', 'claude-desktop', 'claude',
    'cursor', 'copilot', 'windsurf', 'kiro', 'grok-cli', 'grok',
    'gemini-cli', 'metamuse', 'chatgpt', 'gemini-web', 'manus',
  ];
  assert.equal(SUPPORTED_WORKBENCH_APPS.length, 18); // 17 core apps + canonical codex-cli alias
  for (const required of expected17) {
    assert.ok(SUPPORTED_WORKBENCH_APPS.includes(required), `Missing ${required}`);
  }
  for (const dropped of ['trae', 'traework', 'trae-cn', 'traework-cn', 'codebuddy', 'codebuddy-cn', 'qoder', 'zed', 'zcode']) {
    assert.equal(SUPPORTED_WORKBENCH_APPS.includes(dropped), false, `Dropped app still present: ${dropped}`);
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-acct-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault.bin');
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    writeFileSync(path.join(homeDir, '.codex', 'auth.json'), JSON.stringify({
      tokens: {
        access_token: 'sk-secret-codex-token-123',
        id_token: makeJwt({ email: 'alpha@dingtu.test', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } }),
      },
    }));

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: vaultPath,
      safeStorage: fakeSafeStorage(true),
      homeDir,
    });

    const imported = await mgr.importLocal({ appId: 'codex', alias: 'main' });
    assert.equal(imported.importedCount, 1);
    assert.equal(imported.account.appId, 'codex');
    assert.equal(imported.account.email, 'alpha@dingtu.test');
    assert.equal(imported.account.plan, 'pro');
    assert.equal(imported.account.isActive, true);
    assert.doesNotMatch(JSON.stringify(imported), /sk-secret-codex-token-123/);

    const diskText = readFileSync(vaultPath, 'utf8');
    assert.doesNotMatch(diskText, /alpha@dingtu\.test|sk-secret-codex-token-123/);

    // Unavailable encryption must fail closed without creating plaintext fallback
    const brokenMgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: path.join(tmp, 'broken-vault.bin'),
      safeStorage: fakeSafeStorage(false),
      homeDir,
    });
    assert.throws(() => brokenMgr.add({ appId: 'cursor', alias: 'main', email: 'test@example.com' }), { code: 'SECURE_STORE_UNAVAILABLE' });
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('importLocal handles claude-code, cursor, gemini-cli, and atomic file switch backs up previous credentials', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-switch-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const vaultPath = path.join(tmp, 'vault.bin');
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    mkdirSync(path.join(appDataDir, 'Cursor', 'User', 'globalStorage'), { recursive: true });

    const codexAuthFile = path.join(homeDir, '.codex', 'auth.json');
    const accountAPayload = JSON.stringify({
      tokens: {
        access_token: 'token-account-a',
        id_token: makeJwt({ email: 'a@example.com', chatgpt_plan_type: 'plus' }),
      },
    });
    writeFileSync(codexAuthFile, accountAPayload);

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: vaultPath,
      safeStorage: fakeSafeStorage(true),
      homeDir,
      appDataDir,
    });
    await mgr.importLocal({ appId: 'codex', alias: 'acct-a' });

    const accountBPayload = JSON.stringify({
      tokens: {
        access_token: 'token-account-b',
        id_token: makeJwt({ email: 'b@example.com', chatgpt_plan_type: 'team' }),
      },
    });
    writeFileSync(codexAuthFile, accountBPayload);
    await mgr.importLocal({ appId: 'codex', alias: 'acct-b' });

    // Switch back from acct-b to acct-a (note activeByApp started at acct-a, so first switch to acct-b then back to acct-a)
    const toB = mgr.switchAccount({ appId: 'codex', accountId: 'acct-b' });
    assert.equal(toB.activeAccountId, 'acct-b');
    assert.equal(toB.switchedLocalFile, true);
    assert.equal(JSON.parse(readFileSync(codexAuthFile, 'utf8')).tokens.access_token, 'token-account-b');

    // Simulate token rotation on disk while acct-b is active, then switch to acct-a
    writeFileSync(codexAuthFile, JSON.stringify({
      tokens: { access_token: 'token-account-b-refreshed', id_token: makeJwt({ email: 'b@example.com' }) },
    }));
    const toA = mgr.switchAccount({ appId: 'codex', accountId: 'acct-a' });
    assert.equal(toA.activeAccountId, 'acct-a');
    assert.equal(JSON.parse(readFileSync(codexAuthFile, 'utf8')).tokens.access_token, 'token-account-a');

    // Switching back to acct-b must restore its backed-up refreshed token!
    mgr.switchAccount({ appId: 'codex', accountId: 'acct-b' });
    assert.equal(JSON.parse(readFileSync(codexAuthFile, 'utf8')).tokens.access_token, 'token-account-b-refreshed');

    // Import Claude Code + Gemini CLI + Cursor fallback JSON
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'cc@example.com', billingType: 'max' } }));
    writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oauth-secret', subscriptionType: 'max' } }));
    writeFileSync(path.join(homeDir, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'gem@example.com' }));
    writeFileSync(path.join(appDataDir, 'Cursor', 'User', 'globalStorage', 'storage.json'), JSON.stringify({ 'cursorAuth/cachedEmail': 'cur@example.com', 'cursorAuth/stripeMembershipType': 'pro' }));

    const bulk = await mgr.importLocal({ all: true });
    assert.ok(bulk.importedCount >= 3);
    const listed = mgr.list().accounts;
    assert.ok(listed.some(a => a.appId === 'claude-code' && a.email === 'cc@example.com'));
    assert.ok(listed.some(a => a.appId === 'gemini-cli' && a.email === 'gem@example.com'));
    assert.ok(listed.some(a => a.appId === 'cursor' && a.email === 'cur@example.com' && a.plan === 'pro'));
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('refreshQuota fetches real Anthropic & Codex usage when OAuth exists and degrades honestly on failure without fake numbers', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-quota-'));
  try {
    const homeDir = path.join(tmp, 'home');
    mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'cc@example.com' } }));
    writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'cc-tok-1' } }));
    writeFileSync(path.join(homeDir, '.codex', 'auth.json'), JSON.stringify({
      tokens: { access_token: 'cx-tok-1', id_token: makeJwt({ email: 'cx@example.com' }) },
    }));

    let failUpstream = false;
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(true),
      homeDir,
      environmentModeProvider: () => 'own_network',
      fetchImpl: async url => {
        if (failUpstream) return { ok: false, status: 503, json: async () => ({}) };
        if (url.includes('anthropic.com')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              five_hour: { utilization: 25, resets_at: '2026-11-22T15:00:00Z' },
              seven_day: { utilization: 85, resets_at: '2026-11-28T00:00:00Z' },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            plan_type: 'pro',
            rate_limit: {
              primary_window: { used_percent: 40, reset_after_seconds: 1800 },
              secondary_window: { used_percent: 10, reset_after_seconds: 86400 },
            },
          }),
        };
      },
    });

    await mgr.importLocal({ appId: 'claude-code', alias: 'main' });
    await mgr.importLocal({ appId: 'codex', alias: 'main' });
    mgr.add({ appId: 'metamuse', alias: 'main', label: 'Meta Muse 容器' });

    const synced = await mgr.refreshQuota();
    assert.equal(synced.refreshedCount, 2);
    const cc = synced.accounts.find(a => a.appId === 'claude-code');
    assert.equal(cc.quotaState, 'synced');
    assert.equal(cc.quotas[0].remainingPct, 75);
    assert.equal(cc.quotas[0].tone, 'high');
    assert.equal(cc.quotas[1].remainingPct, 15);
    assert.equal(cc.quotas[1].tone, 'low');

    const cx = synced.accounts.find(a => a.appId === 'codex');
    assert.equal(cx.quotaState, 'synced');
    assert.equal(cx.plan, 'pro');
    assert.equal(cx.quotas[0].remainingPct, 60);
    assert.equal(cx.quotas[1].remainingPct, 90);

    const muse = synced.accounts.find(a => a.appId === 'metamuse');
    assert.equal(muse.quotaState, 'container_ready');
    assert.deepEqual(muse.quotas, []);

    // Honest failure degradation
    failUpstream = true;
    const failedRefresh = await mgr.refreshQuota({ appId: 'claude-code' });
    assert.equal(failedRefresh.refreshedCount, 0);
    assert.equal(failedRefresh.accounts[0].quotaState, 'refresh_failed');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('antigravity switch writes Windows cred store, metadata/batchRemove/exportJson/importJson work, and RFC 6238 TOTP vault encrypts secrets', async () => {
  const rfc6238 = generateTotpCode({ secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 6, period: 30 }, 59_000);
  assert.equal(rfc6238.code, '287082');
  assert.equal(rfc6238.remainingSeconds, 1);

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-v2-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const vaultPath = path.join(tmp, 'vault.bin');
    let credBlob = null;
    const execWindowsCred = async req => {
      if (req.operation === 'write') {
        credBlob = Buffer.from(req.valueB64, 'base64').toString('utf8');
        return { ok: true };
      }
      return credBlob
        ? { ok: true, found: true, valueB64: Buffer.from(credBlob, 'utf8').toString('base64') }
        : { ok: true, found: false, valueB64: null };
    };

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: vaultPath,
      safeStorage: fakeSafeStorage(true),
      homeDir,
      appDataDir: path.join(tmp, 'appdata'),
      localAppDataDir: path.join(tmp, 'localappdata'),
      environmentModeProvider: () => 'own_network',
      execWindowsCred,
      now: () => 1795324000000,
      fetchImpl: async url => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'ag-tok-fresh', expires_in: 3600 }) };
        }
        if (url.includes('userinfo')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ email: 'ag-main@example.com' }) };
        }
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'ultra' } }) };
        }
        if (url.includes('fetchAvailableModels')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ models: { p: { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.95 } } } }) };
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    });

    await mgr.importToken({
      appId: 'antigravity',
      alias: 'ag-1',
      refreshToken: '1//0refresh-one',
      email: 'one@example.com',
      plan: 'ULTRA',
      tags: ['主力', '团队A'],
      note: '主用账号',
    });
    const importedJson = mgr.importJson({
      appId: 'antigravity',
      jsonText: JSON.stringify([{
        alias: 'ag-2',
        email: 'two@example.com',
        refresh_token: '1//0refresh-two',
        plan: 'PRO',
        tags: ['备用'],
      }]),
    });
    assert.equal(importedJson.importedCount, 1);

    const switched = await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-2' });
    assert.equal(switched.switchedLocalFile, true);
    assert.equal(switched.activeAccountId, 'ag-2');
    assert.match(credBlob || '', /1\/\/0refresh-two/);

    const updatedMeta = mgr.updateMeta({
      appId: 'antigravity',
      accountId: 'ag-1',
      tags: ['高配额', '高配额', 'VIP'],
      note: '已更新备注',
    });
    assert.deepEqual(updatedMeta.account.tags, ['高配额', 'VIP']);
    assert.equal(updatedMeta.account.note, '已更新备注');

    const exported = mgr.exportJson({ appId: 'antigravity' });
    assert.equal(exported.count, 2);
    assert.doesNotMatch(exported.jsonText, /1\/\/0refresh-one|1\/\/0refresh-two|ag-tok-fresh/);

    const computed = mgr.totpCompute({ input: 'JBSWY3DPEHPK3PXP' });
    assert.match(computed.result.code, /^\d{6}$/);
    const savedTotp = mgr.totpSave({ input: 'otpauth://totp/Dingtu:dev@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Dingtu', name: 'Dev 2FA' });
    assert.equal(savedTotp.saved.length, 1);
    assert.equal(savedTotp.saved[0].name, 'Dev 2FA');

    const vaultDisk = readFileSync(vaultPath, 'utf8');
    assert.doesNotMatch(vaultDisk, /JBSWY3DPEHPK3PXP|1\/\/0refresh-two/);

    const exportedTotp = mgr.totpExport();
    assert.equal(exportedTotp.count, 1);
    assert.doesNotMatch(exportedTotp.jsonText, /JBSWY3DPEHPK3PXP/);

    const removedBatch = mgr.batchRemove({ appId: 'antigravity', accountIds: ['ag-2'] });
    assert.equal(removedBatch.removedCount, 1);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('workbench-accounts supports auto-reprobe, multi-app quota APIs, SQLite/dual-file switches, groups, settings, and totp migration QR', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-parity-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const vaultPath = path.join(tmp, 'vault.bin');

    // Windsurf state.vscdb
    const wsStorage = path.join(appDataDir, 'Windsurf', 'User', 'globalStorage');
    mkdirSync(wsStorage, { recursive: true });
    const wsDb = new DatabaseSync(path.join(wsStorage, 'state.vscdb'));
    wsDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    wsDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('windsurfAuthStatus', JSON.stringify({
      email: 'ws@example.com',
      apiKey: 'ws-key-1',
      name: 'WS User',
      planName: 'Pro',
    }));
    wsDb.close();

    // Claude Code dual-file with mcpOAuth preserved
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'cc-tok-1', refreshToken: 'cc-ref-1', expiresAt: Date.now() + 3600_000, subscriptionType: 'max' },
      mcpOAuth: { serverA: { token: 'preserve-me' } },
    }));
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
      numStartups: 5,
      oauthAccount: { emailAddress: 'cc-old@example.com', organizationName: 'OrgA' },
    }));

    // Gemini CLI dual-file (object-style active field)
    mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    writeFileSync(path.join(homeDir, '.gemini', 'google_accounts.json'), JSON.stringify({ active: { email: 'gem@example.com' }, old: [] }));
    writeFileSync(path.join(homeDir, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'gem-tok-1', refresh_token: '1//0gem' }));

    // Grok CLI auth preserving apiKey/baseUrl
    mkdirSync(path.join(homeDir, '.grok'), { recursive: true });
    writeFileSync(path.join(homeDir, '.grok', 'auth.json'), JSON.stringify({ email: 'grok@example.com', accessToken: 'gk-tok-1', apiKey: 'xai-user-key', baseUrl: 'https://api.x.ai/v1' }));

    // Kiro AWS SSO cache
    mkdirSync(path.join(homeDir, '.aws', 'sso', 'cache'), { recursive: true });
    writeFileSync(path.join(homeDir, '.aws', 'sso', 'cache', 'kiro-auth-token.json'), JSON.stringify({
      accessToken: 'kiro-tok-1',
      refreshToken: 'kiro-ref-1',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      region: 'us-east-1',
      authMethod: 'IdC',
    }));

    let sawCodexAcctHeader = null;
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: vaultPath,
      safeStorage: fakeSafeStorage(true),
      homeDir,
      appDataDir,
      environmentModeProvider: () => 'own_network',
      fetchImpl: async (url, init = {}) => {
        if (url.includes('cursor.com/api/usage-summary')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              membershipType: 'pro',
              individualUsage: {
                plan: { enabled: true, used: 120, limit: 500, remaining: 380, totalPercentUsed: 24, apiPercentUsed: 10, autoPercentUsed: 30 },
                onDemand: { enabled: true, used: 5, limit: 100, remaining: 95 },
              },
              billingCycleEnd: '2026-12-01T00:00:00Z',
            }),
          };
        }
        if (url.includes('GetUserStatus')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              userStatus: {
                email: 'ws@example.com',
                planStatus: {
                  planInfo: { planName: 'Pro', monthlyPromptCredits: 500, monthlyFlowCredit: 1000 },
                  availablePromptCredits: 400,
                  availableFlowCredits: 750,
                  planEnd: '2026-12-01T00:00:00Z',
                },
              },
            }),
          };
        }
        if (url.includes('GetUsageLimits') || url.includes('codewhisperer')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
              nextDateReset: Math.floor(Date.now() / 1000) + 86400,
              usageBreakdownList: [
                { displayName: 'Vibe', usageLimit: 100, currentUsage: 20 },
              ],
            }),
          };
        }
        if (url.includes('claude.ai/api/organizations') && !url.includes('/usage')) {
          return { ok: true, status: 200, json: async () => ([{ uuid: 'org-1', name: 'Personal', capabilities: ['pro'] }]) };
        }
        if (url.includes('claude.ai/api/organizations/org-1/usage')) {
          return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 15, resets_at: '2026-11-22T15:00:00Z' }, seven_day: { utilization: 40, resets_at: '2026-11-29T00:00:00Z' } }) };
        }
        if (url.includes('chatgpt.com/backend-api/wham/usage')) {
          sawCodexAcctHeader = init.headers?.['ChatGPT-Account-Id'] || null;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              plan_type: 'pro',
              rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 1200 }, secondary_window: { used_percent: 5, reset_after_seconds: 86400 } },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    // Stale placeholder slot auto-reprobes Windsurf DB & fetches GetUserStatus
    mgr.add({ appId: 'windsurf', alias: 'main', label: '本机已登录会话' });
    const wsRefresh = await mgr.refreshQuota({ appId: 'windsurf', accountId: 'main' });
    const wsAcct = wsRefresh.accounts.find(a => a.appId === 'windsurf');
    assert.equal(wsAcct.email, 'ws@example.com');
    assert.equal(wsAcct.quotaState, 'synced');
    assert.equal(wsAcct.quotas.length >= 2, true);

    // Cursor 4-metric cookie summary
    mgr.upsertAuthorizedAccount({ appId: 'cursor', alias: 'cur-1', label: 'cur@example.com', email: 'cur@example.com', plan: 'PRO', source: 'manual', extraMeta: { sessionCookie: 'user_1::jwt_cur' } });
    const curRef = await mgr.refreshQuota({ appId: 'cursor', accountId: 'cur-1' });
    const curAcct = curRef.accounts.find(a => a.appId === 'cursor');
    assert.equal(curAcct.quotaState, 'synced');
    assert.equal(curAcct.quotas.length, 4);

    // Claude Desktop web usage via sessionKey cookie
    mgr.upsertAuthorizedAccount({ appId: 'claude-desktop', alias: 'cd-1', label: 'cd@example.com', email: 'cd@example.com', plan: 'PRO', extraMeta: { sessionCookie: 'sk-ant-sid01-test' } });
    const cdRef = await mgr.refreshQuota({ appId: 'claude-desktop', accountId: 'cd-1' });
    assert.equal(cdRef.accounts.find(a => a.appId === 'claude-desktop').quotas[0].remainingPct, 85);

    // Codex with ChatGPT-Account-Id
    mgr.upsertAuthorizedAccount({ appId: 'codex', alias: 'cx-1', label: 'cx@example.com', email: 'cx@example.com', oauthToken: 'tok-cx', extraMeta: { accountId: 'org-cx-777' } });
    await mgr.refreshQuota({ appId: 'codex', accountId: 'cx-1' });
    assert.equal(sawCodexAcctHeader, 'org-cx-777');

    // Kiro GetUsageLimits
    await mgr.importLocal({ appId: 'kiro', alias: 'main' });
    const kiroRef = await mgr.refreshQuota({ appId: 'kiro', accountId: 'main' });
    assert.equal(kiroRef.accounts.find(a => a.appId === 'kiro').quotas[0].remainingPct, 80);

    // Claude Code switch preserves mcpOAuth and other keys in .claude.json
    await mgr.importLocal({ appId: 'claude-code', alias: 'cc-1' });
    mgr.upsertAuthorizedAccount({ appId: 'claude-code', alias: 'cc-2', email: 'cc-new@example.com', label: 'cc-new@example.com', oauthToken: 'cc-tok-2', refreshToken: 'cc-ref-2' });
    await mgr.switchAccount({ appId: 'claude-code', accountId: 'cc-2' });
    const afterCc = JSON.parse(readFileSync(path.join(homeDir, '.claude', '.credentials.json'), 'utf8'));
    assert.equal(afterCc.mcpOAuth.serverA.token, 'preserve-me');
    assert.equal(afterCc.claudeAiOauth.accessToken, 'cc-tok-2');
    const afterClaudeJson = JSON.parse(readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.equal(afterClaudeJson.numStartups, 5);
    assert.equal(afterClaudeJson.oauthAccount.emailAddress, 'cc-new@example.com');

    // Gemini CLI dual-file switch preserves object-shaped active cleanly
    await mgr.importLocal({ appId: 'gemini-cli', alias: 'gem-1' });
    mgr.upsertAuthorizedAccount({ appId: 'gemini-cli', alias: 'gem-2', email: 'gem2@example.com', label: 'gem2@example.com', oauthToken: 'gem-tok-2', refreshToken: '1//0gem2' });
    await mgr.switchAccount({ appId: 'gemini-cli', accountId: 'gem-2' });
    const afterGemAcc = JSON.parse(readFileSync(path.join(homeDir, '.gemini', 'google_accounts.json'), 'utf8'));
    assert.equal(afterGemAcc.active.email, 'gem2@example.com');

    // Grok CLI switch preserves apiKey & baseUrl
    await mgr.importLocal({ appId: 'grok-cli', alias: 'gk-1' });
    mgr.upsertAuthorizedAccount({ appId: 'grok-cli', alias: 'gk-2', email: 'gk2@example.com', label: 'gk2@example.com', oauthToken: 'gk-tok-2' });
    await mgr.switchAccount({ appId: 'grok-cli', accountId: 'gk-2' });
    const afterGk = JSON.parse(readFileSync(path.join(homeDir, '.grok', 'auth.json'), 'utf8'));
    assert.equal(afterGk.apiKey, 'xai-user-key');
    assert.equal(afterGk.accessToken, 'gk-tok-2');

    // Groups CRUD + Assign + Settings + TOTP migration payload + QR roundtrip
    const gSave = mgr.groupsSave({ name: '主力池', color: '#2563eb' });
    const gid = gSave.groups[0].id;
    mgr.groupsAssign({ groupId: gid, appId: 'cursor', accountId: 'cur-1', member: true });
    assert.ok(mgr.list('cursor').accounts[0].groups.includes(gid));
    const sett = mgr.settingsUpdate({ autoRefreshMinutes: 30, customDataDir: { appId: 'antigravity', dirPath: 'D:\\ag-custom' }, webContainerEngine: 'chrome_app' });
    assert.equal(sett.autoRefreshMinutes, 30);
    assert.equal(sett.customDataDirs.antigravity, 'D:\\ag-custom');
    assert.equal(sett.webContainerEngine, 'chrome_app');
    assert.equal(mgr.settingsUpdate({ webContainerEngine: 'electron' }).webContainerEngine, 'electron');

    // Vault cookie seed helper returns encrypted sessionCookie for matching Web container slot
    mgr.upsertAuthorizedAccount({
      appId: 'claude',
      alias: 'main',
      email: 'claude-seed@example.com',
      label: 'claude-seed@example.com',
      source: 'isolated-container',
      extraMeta: { cookieName: 'sessionKey', sessionCookie: 'sk-ant-sid01-vault-seed', cookieHeader: 'sessionKey=sk-ant-sid01-vault-seed' },
    });
    const seed = mgr.getSlotCookieSeed({ appId: 'claude', alias: 'main' });
    assert.equal(seed?.cookieName, 'sessionKey');
    assert.equal(seed?.cookieValue, 'sk-ant-sid01-vault-seed');
    assert.equal(seed?.cookieHeader, 'sessionKey=sk-ant-sid01-vault-seed');

    const tSave = mgr.totpSave({ input: 'otpauth://totp/Dingtu:mig@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Dingtu', name: 'Mig' });
    const tid = tSave.saved[0].id;
    const migPayload = mgr.totpMigrationPayload({ ids: [tid] });
    const migUri = totpQrApi.encodeOtpAuthMigration(migPayload.entries);
    assert.match(migUri, /^otpauth-migration:\/\/offline\?data=/);
    const decodedMig = totpQrApi.decodeOtpAuthMigration(migUri);
    assert.equal(decodedMig.length, 1);
    assert.equal(decodedMig[0].secret, 'JBSWY3DPEHPK3PXP');

    // Persisted legacy placeholder '本机已登录会话' hydrates to real email on load/list
    const hydHome = path.join(tmp, 'hydrate-home');
    mkdirSync(path.join(hydHome, '.gemini', 'antigravity'), { recursive: true });
    writeFileSync(
      path.join(hydHome, '.gemini', 'antigravity', 'active-account.json'),
      JSON.stringify({ email: 'hydrated@example.com', accountId: 'main' }),
      'utf8',
    );
    const ss = fakeSafeStorage();
    const hydVault = path.join(tmp, 'hydrate-vault.bin');
    writeFileSync(
      hydVault,
      ss.encryptString(JSON.stringify({
        version: 1,
        accounts: [{
          id: 'main',
          appId: 'antigravity',
          label: '本机已登录会话',
          email: null,
          plan: 'FREE',
          source: 'local-import',
          quotas: [],
        }],
        activeByApp: { antigravity: 'main' },
      })),
    );
    const hydMgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: hydHome,
      appDataDir: hydHome,
      filePath: hydVault,
      safeStorage: ss,
      execWindowsCred: async () => ({ ok: true, found: false }),
      launcher: { inspect: async () => ({ status: 'installed', path: 'C:\\Antigravity.exe' }) },
    });
    const hydList = hydMgr.list('antigravity');
    assert.equal(hydList.accounts[0].email, 'hydrated@example.com');
    assert.equal(hydList.accounts[0].label, 'hydrated@example.com');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('switchAccount blocks Codex & Antigravity cross-account snapshot contamination, self-heals mismatched snapshot, verifies read-back, and syncs app_storage.json', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-accts-guard-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const codexDir = path.join(homeDir, '.codex');
    const codexAuthPath = path.join(codexDir, 'auth.json');
    const agAppStoragePath = path.join(appDataDir, 'Antigravity', 'app_storage.json');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(path.dirname(agAppStoragePath), { recursive: true });
    writeFileSync(agAppStoragePath, JSON.stringify({
      hubSurfaceBackgroundColor: '#FFFFFF',
      'agy.onboarding.lastLoginUsername': 'stale-ag@example.com',
    }, null, 2), 'utf8');

    let storedAgCred = null;
    const mockWinCred = async req => {
      if (req.operation === 'write') {
        storedAgCred = Buffer.from(req.valueB64, 'base64').toString('utf8');
        return { ok: true };
      }
      if (!storedAgCred) return { ok: true, found: false, valueB64: null };
      return { ok: true, found: true, valueB64: Buffer.from(storedAgCred, 'utf8').toString('base64') };
    };

    const jwtAlpha = makeJwt({ email: 'alpha@dingtu.test', sub: 'user-alpha', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-alpha' } });
    const jwtBeta = makeJwt({ email: 'beta@dingtu.test', sub: 'user-beta', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-beta' } });
    const jwtGamma = makeJwt({ email: 'gamma@dingtu.test', sub: 'user-gamma', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-gamma' } });

    const bufAlpha = Buffer.from(JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwtAlpha, access_token: 'tok-alpha', refresh_token: 'ref-alpha', account_id: 'acct-alpha' } }), 'utf8');
    const bufBeta = Buffer.from(JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwtBeta, access_token: 'tok-beta', refresh_token: 'ref-beta', account_id: 'acct-beta' } }), 'utf8');

    // Disk currently holds BETA even though activeByApp points to ALPHA (external switch / interrupted switch scenario)
    writeFileSync(codexAuthPath, bufBeta);

    const vaultPath = path.join(tmp, 'vault.bin');
    const ss = fakeSafeStorage();
    writeFileSync(vaultPath, ss.encryptString(JSON.stringify({
      version: 1,
      accounts: [
        {
          id: 'acct-alpha',
          appId: 'codex',
          email: 'alpha@dingtu.test',
          label: 'alpha@dingtu.test',
          oauthToken: 'tok-alpha',
          refreshToken: 'ref-alpha',
          idToken: jwtAlpha,
          extraMeta: { accountId: 'acct-alpha' },
          snapshot: { kind: 'file', targetPath: codexAuthPath, payloadBase64: bufAlpha.toString('base64') },
          quotas: [],
        },
        {
          id: 'acct-beta',
          appId: 'codex',
          email: 'beta@dingtu.test',
          label: 'beta@dingtu.test',
          oauthToken: 'tok-beta',
          refreshToken: 'ref-beta',
          idToken: jwtBeta,
          extraMeta: { accountId: 'acct-beta' },
          // Historically poisoned snapshot holding ALPHA's payload while oauthToken/idToken belong to BETA
          snapshot: { kind: 'file', targetPath: codexAuthPath, payloadBase64: bufAlpha.toString('base64') },
          quotas: [],
        },
        {
          id: 'acct-poisoned',
          appId: 'codex',
          email: 'gamma@dingtu.test',
          label: 'gamma@dingtu.test',
          oauthToken: 'tok-poison',
          refreshToken: 'ref-poison',
          idToken: jwtAlpha, // Contradicts target email gamma@dingtu.test
          extraMeta: { accountId: 'acct-alpha' },
          snapshot: { kind: 'file', targetPath: codexAuthPath, payloadBase64: bufAlpha.toString('base64') },
          quotas: [],
        },
        {
          id: 'acct-gamma',
          appId: 'codex',
          email: 'gamma@dingtu.test',
          label: 'gamma@dingtu.test',
          oauthToken: 'tok-gamma',
          refreshToken: 'ref-gamma',
          idToken: jwtGamma,
          extraMeta: { accountId: 'acct-gamma' },
          quotas: [],
        },
        {
          id: 'ag-prev',
          appId: 'antigravity',
          email: 'ag-prev@dingtu.test',
          label: 'ag-prev@dingtu.test',
          quotas: [],
        },
        {
          id: 'ag-next',
          appId: 'antigravity',
          email: 'ag-next@dingtu.test',
          label: 'ag-next@dingtu.test',
          oauthToken: 'ag-tok-next',
          refreshToken: '1//0ag-next',
          quotas: [],
        },
      ],
      activeByApp: { codex: 'acct-alpha', antigravity: 'ag-prev' },
    })));

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: vaultPath,
      safeStorage: ss,
      execWindowsCred: mockWinCred,
      launcher: { inspect: async () => ({ status: 'installed', path: 'C:\\Codex.exe' }) },
    });

    // 1) Switching ALPHA -> BETA: must NOT overwrite ALPHA snapshot with BETA from disk, AND must self-heal BETA's poisoned snapshot using BETA's clean tokens
    await mgr.switchAccount({ appId: 'codex', accountId: 'acct-beta' });
    const afterBeta = JSON.parse(readFileSync(codexAuthPath, 'utf8'));
    assert.equal(afterBeta.tokens.refresh_token, 'ref-beta');
    assert.equal(afterBeta.tokens.account_id, 'acct-beta');
    // Verify ALPHA was NOT contaminated: switch back BETA -> ALPHA restores ref-alpha
    await mgr.switchAccount({ appId: 'codex', accountId: 'acct-alpha' });
    const afterAlpha = JSON.parse(readFileSync(codexAuthPath, 'utf8'));
    assert.equal(afterAlpha.tokens.refresh_token, 'ref-alpha');
    assert.equal(afterAlpha.tokens.account_id, 'acct-alpha');

    // 2) Irreconcilable poisoned slot must reject with ACCOUNT_SWITCH_FAILED without overwriting ~/.codex/auth.json
    assert.throws(
      () => mgr.switchAccount({ appId: 'codex', accountId: 'acct-poisoned' }),
      err => err.code === 'ACCOUNT_SWITCH_FAILED' && /不一致/.test(err.message),
    );
    const stillAlpha = JSON.parse(readFileSync(codexAuthPath, 'utf8'));
    assert.equal(stillAlpha.tokens.refresh_token, 'ref-alpha');

    // 3) Valid slot GAMMA writes cleanly and verifies read-back
    await mgr.switchAccount({ appId: 'codex', accountId: 'acct-gamma' });
    const afterGamma = JSON.parse(readFileSync(codexAuthPath, 'utf8'));
    assert.equal(afterGamma.tokens.refresh_token, 'ref-gamma');

    // 4) Antigravity switch must NOT backfill ag-prev with mismatched disk credential AND must sync app_storage.json
    storedAgCred = JSON.stringify({
      token: { access_token: 'wrong-access', refresh_token: '1//0wrong-owner', token_type: 'Bearer', expiry: '2026-12-01T00:00:00.000Z' },
      id_token_email: 'someone-else@dingtu.test',
    });
    await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-next' });
    const syncedAppStorage = JSON.parse(readFileSync(agAppStoragePath, 'utf8'));
    assert.equal(syncedAppStorage['agy.onboarding.lastLoginUsername'], 'ag-next@dingtu.test');
    assert.equal(syncedAppStorage.hubSurfaceBackgroundColor, '#FFFFFF');
    // Switching back to ag-prev (which had no refreshToken) must NOT carry 1//0wrong-owner over
    storedAgCred = null;
    await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-prev' });
    assert.equal(storedAgCred, null);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('getSlotCookieSeed returns capturedCookies + localStorageSeed while projectAccount leaks zero secrets to renderer', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-accts-seed-'));
  try {
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(),
      launcher: { inspect: async () => ({ status: 'container', path: null }) },
    });
    mgr.upsertAuthorizedAccount({
      appId: 'manus',
      alias: 'main',
      email: 'manus-secret@example.com',
      label: 'manus-secret@example.com',
      source: 'web-oauth',
      oauthToken: 'secret-bearer-jwt-token-xyz',
      refreshToken: 'secret-refresh-token-xyz',
      extraMeta: {
        authSource: 'bearer_header',
        cookieName: 'sessionUid',
        sessionCookie: 'secret-cookie-val-123456',
        cookieHeader: 'sessionUid=secret-cookie-val-123456',
        capturedCookies: [{ domain: '.manus.im', name: 'sessionUid', value: 'secret-cookie-val-123456', path: '/', secure: true }],
        localStorageSeed: { manus_auth: 'secret-ls-token-789' },
      },
    });

    const seed = mgr.getSlotCookieSeed({ appId: 'manus', alias: 'main' });
    assert.equal(seed?.cookieName, 'sessionUid');
    assert.equal(seed?.capturedCookies?.length, 1);
    assert.equal(seed?.capturedCookies[0].value, 'secret-cookie-val-123456');
    assert.deepEqual(seed?.localStorageSeed, { manus_auth: 'secret-ls-token-789' });

    const projected = mgr.list('manus').accounts[0];
    const serialized = JSON.stringify(projected);
    assert.equal(projected.email, 'manus-secret@example.com');
    assert.equal(serialized.includes('secret-bearer-jwt-token-xyz'), false);
    assert.equal(serialized.includes('secret-refresh-token-xyz'), false);
    assert.equal(serialized.includes('secret-cookie-val-123456'), false);
    assert.equal(serialized.includes('secret-ls-token-789'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected, 'extraMeta'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected, 'capturedCookies'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(projected, 'localStorageSeed'), false);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Meta Muse upgrades legacy #xxxxxx label to Meta Muse · ID <viewerId>, deduplicates by viewerId, syncs dual quotas via prober & direct HTTP, and degrades gracefully', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-accts-muse-'));
  try {
    const sampleSub = {
      success: true,
      subscription: {
        subscriptionType: 'FREE',
        tier: { tierId: 'hatch_free', name: 'Muse Free', tierCode: 'HATCH_FREE', isPaid: false, rank: 0 },
        usage: { state: 'METERED', percentUsed: 20, resetsAt: 1796311279, quotaStatus: 'SUFFICIENT' },
        statusSubtitle: 'Weekly limit resets on Dec 3',
        usageRowLabel: 'Free plan',
        usageRowValueLabel: '20% used',
        topupBalance: 30000000,
        topupTotal: 40000000,
        topupRowLabel: 'Additional tokens',
        topupRowValueLabel: '25% used (750M tokens left)',
      },
    };
    const rscBody = `0:{"a":1}\n1:${JSON.stringify(sampleSub)}\n`;
    let proberMode = 'full';
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(),
      environmentModeProvider: () => 'own_network',
      launcher: { inspect: async () => ({ status: 'container', path: null }) },
      webSessionProber: async ({ appId }) => {
        if (appId !== 'metamuse') return null;
        if (proberMode === 'full') {
          return {
            viewerId: '9988776655',
            plan: 'FREE',
            usageData: sampleSub,
            sessionVerified: true,
            accessToken: 'muse_secret_tok_9988776655',
            cookieHeader: 'muse_session=secret_muse_cookie_123456',
          };
        }
        if (proberMode === 'verified_no_quota') {
          return {
            viewerId: '9988776655',
            sessionVerified: true,
            usageData: null,
          };
        }
        return null;
      },
      fetchImpl: async (url, init = {}) => {
        if (url === 'https://muse.ai/api/auth/check') {
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, viewer_id: '4455667788', access_token: 'muse_http_tok_1234567890', outcome: 'validated' }) };
        }
        if (url === 'https://muse.ai/' && init.method === 'POST') {
          return { ok: true, status: 200, text: async () => rscBody };
        }
        return { ok: false, status: 404, text: async () => '' };
      },
    });

    // 1. Seed a legacy '#315abc' Meta Muse slot without viewerId or quotas
    mgr.upsertAuthorizedAccount({
      appId: 'metamuse',
      alias: 'main',
      label: 'Meta Muse 已授权会话 #315abc',
      email: null,
      source: 'isolated-container',
      quotaState: 'container_ready',
      extraMeta: { cookieHeader: 'muse_session=secret_muse_cookie_123456' },
    });

    // Refresh via webSessionProber upgrades label -> 'Meta Muse · ID 9988776655' & hydrates both quota buckets
    const ref1 = await mgr.refreshQuota({ appId: 'metamuse', accountId: 'main' });
    assert.equal(ref1.refreshedCount, 1);
    const muse1 = ref1.accounts.find(a => a.appId === 'metamuse' && a.id === 'main');
    assert.equal(muse1.label, 'Meta Muse · ID 9988776655');
    assert.equal(muse1.plan, 'FREE');
    assert.equal(muse1.quotaState, 'synced');
    assert.equal(muse1.quotas.length, 2);
    assert.equal(muse1.quotas[0].id, 'weekly_plan');
    assert.equal(muse1.quotas[0].label, 'Free plan');
    assert.equal(muse1.quotas[0].remainingPct, 80);
    assert.equal(muse1.quotas[0].statusHint, 'Weekly limit resets on Dec 3');
    assert.equal(muse1.quotas[1].id, 'additional_tokens');
    assert.equal(muse1.quotas[1].remainingPct, 75);
    assert.equal(muse1.quotas[1].statusHint, '永不过期');
    assert.equal(JSON.stringify(muse1).includes('muse_secret_tok_9988776655'), false);

    // 2. Deduplication by viewerId: upserting same viewerId under a different alias merges into 'main'
    mgr.upsertAuthorizedAccount({
      appId: 'metamuse',
      alias: 'muse-dup',
      label: 'Meta Muse 已授权会话 #abcdef',
      source: 'oauth',
      extraMeta: { viewerId: '9988776655' },
    });
    const afterDedup = mgr.list('metamuse').accounts;
    assert.equal(afterDedup.length, 1);
    assert.equal(afterDedup[0].id, 'main');
    assert.equal(afterDedup[0].label, 'Meta Muse · ID 9988776655');

    // 3. Temporary quota outage preserves existing synced quotas & valid credentials (graceful degradation)
    proberMode = 'verified_no_quota';
    const refDegraded = await mgr.refreshQuota({ appId: 'metamuse', accountId: 'main' });
    const museDegraded = refDegraded.accounts.find(a => a.id === 'main');
    assert.equal(museDegraded.quotaState, 'synced');
    assert.equal(museDegraded.quotas.length, 2);

    // 4. Direct HTTP fallback when webSessionProber returns null refreshes second Meta Muse slot via stored cookies
    proberMode = 'null';
    mgr.upsertAuthorizedAccount({
      appId: 'metamuse',
      alias: 'muse-http',
      label: 'Meta Muse 已授权会话 #999111',
      source: 'oauth',
      quotaState: 'container_ready',
      extraMeta: { cookieHeader: 'muse_session=http_cookie_999111' },
    });
    const refHttp = await mgr.refreshQuota({ appId: 'metamuse', accountId: 'muse-http' });
    const museHttp = refHttp.accounts.find(a => a.id === 'muse-http');
    assert.equal(museHttp.label, 'Meta Muse · ID 4455667788');
    assert.equal(museHttp.quotaState, 'synced');
    assert.equal(museHttp.quotas.length, 2);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Antigravity refreshQuota skips token refresh on network failures, still refreshes on 401, and projects both legacy & structured switchHistory entries', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-accts-ag-net-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'vault.bin');
    let mode = 'network_fail';
    let tokenRefreshCalls = 0;
    let cloudCodeCalls = 0;

    // Seed encrypted vault containing legacy string-array switchHistory to verify backward compatibility
    const legacyVault = {
      version: 1,
      activeByApp: { antigravity: 'ag-net' },
      accounts: [{
        id: 'ag-net',
        appId: 'antigravity',
        label: 'ag-net@dingtu.test',
        email: 'ag-net@dingtu.test',
        plan: 'PRO',
        source: 'oauth',
        status: 'ready',
        quotaState: 'synced',
        oauthToken: 'ag-access-initial',
        refreshToken: '1//0g-refresh-token-valid',
        tokenExpiry: new Date(Date.now() + 3600_000).toISOString(),
        switchHistory: ['2026-11-27T13:47:00.000Z', '2026-11-26T09:15:00.000Z'],
        quotas: [{ id: 'gemini-5h', label: 'Gemini · 5h', remainingPct: 90, usedText: '90%', tone: 'high' }],
      }],
      groups: [],
      settings: {},
    };
    writeFileSync(vaultPath, ss.encryptString(JSON.stringify(legacyVault)));

    let storedAgCred = null;
    const mockWinCred = async req => {
      if (req.operation === 'write') {
        storedAgCred = Buffer.from(req.valueB64, 'base64').toString('utf8');
        return { ok: true };
      }
      if (!storedAgCred) return { ok: true, found: false, valueB64: null };
      return { ok: true, found: true, valueB64: Buffer.from(storedAgCred, 'utf8').toString('base64') };
    };

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      execWindowsCred: mockWinCred,
      launcher: { inspect: async () => ({ status: 'installed', path: 'C:\\Antigravity.exe' }) },
      fetchImpl: async url => {
        if (url.includes('oauth2.googleapis.com/token')) {
          tokenRefreshCalls += 1;
          return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'ag-access-refreshed', expires_in: 3600 }) };
        }
        if (url.includes('cloudcode-pa.googleapis.com')) {
          cloudCodeCalls += 1;
          if (mode === 'network_fail') {
            throw Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' });
          }
          if (mode === 'auth_401_then_ok') {
            if (tokenRefreshCalls === 0) {
              return { ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'UNAUTHENTICATED' } }) };
            }
            if (url.includes('v1internal:loadCodeAssist')) {
              return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
            }
            if (url.includes('v1internal:fetchAvailableModels')) {
              return { ok: true, status: 200, text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.85 } } } }) };
            }
          }
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    });

    // 1. Legacy string-array switchHistory is normalized to { at, action: 'switch' } objects on list()
    const initialList = mgr.list('antigravity').accounts;
    assert.deepEqual(initialList[0].switchHistory, [
      { at: '2026-11-27T13:47:00.000Z', action: 'switch' },
      { at: '2026-11-26T09:15:00.000Z', action: 'switch' },
    ]);

    // 2. Network error during Antigravity refreshQuota MUST NOT invoke OAuth token refresh or a second full endpoint scan
    const netRes = await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-net' });
    assert.equal(tokenRefreshCalls, 0, 'Network timeout must NEVER trigger doRefresh()');
    assert.equal(cloudCodeCalls > 0 && cloudCodeCalls <= 4, true, `Expected bounded single-pass endpoint attempts, saw ${cloudCodeCalls}`);
    assert.match(netRes.accounts[0].lastError || '', /\(network\)/);

    // 3. Explicit 401 DOES trigger doRefresh() and recovers cleanly on retry
    mode = 'auth_401_then_ok';
    const authRes = await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-net' });
    assert.equal(tokenRefreshCalls, 1, '401 must trigger exactly one OAuth token refresh');
    assert.equal(authRes.accounts[0].quotaState, 'synced');
    assert.equal(authRes.accounts[0].lastError, null);

    // 4. Switching account appends structured { at, action: 'switch' } while preserving normalized legacy entries
    const switched = await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-net' });
    assert.equal(switched.account.switchHistory.length, 3);
    assert.equal(switched.account.switchHistory[0].action, 'switch');
    assert.ok(Date.parse(switched.account.switchHistory[0].at) > 0);
    assert.deepEqual(switched.account.switchHistory[1], { at: '2026-11-27T13:47:00.000Z', action: 'switch' });
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Layer 1 Antigravity VALIDATION_REQUIRED extracts validationUrl, opens isolated verify browser with persistent profile, and completeVerification recovers and syncs back', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-ag-verify-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'accounts.bin');
    const verifyRoot = path.join(tmp, 'verify-profiles');
    const validGoogleUrl = 'https://accounts.google.com/v3/signin/continue?plt=initial-fresh-token&continue=https%3A%2F%2Fantigravity.google%2F';
    const freshGoogleUrl = 'https://accounts.google.com/v3/signin/continue?plt=fresh-live-token-2&continue=https%3A%2F%2Fantigravity.google%2F';
    const thirdGoogleUrl = 'https://accounts.google.com/v3/signin/continue?plt=fresh-live-token-3&continue=https%3A%2F%2Fantigravity.google%2F';
    const gooGleUrl = 'https://goo.gle/ag-verify-200-step?secret=no-leak';
    let fakeNow = Date.parse('2026-11-30T12:00:00Z');
    let phase = 'need_verify';
    let needVerifyLoadCount = 0;
    let storedAgCred = null;
    const openedVerifyCalls = [];
    const auditLog = [];

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      now: () => fakeNow,
      environmentModeProvider: () => 'own_network',
      verifyProfileRootDir: verifyRoot,
      onAudit: (ev, details) => auditLog.push({ ev, details }),
      openVerificationBrowser: async opts => {
        openedVerifyCalls.push(opts);
        if (opts.persistentUserDataDir) mkdirSync(opts.persistentUserDataDir, { recursive: true });
        return { browser: 'chrome', proxied: true, fallback: false, close() {} };
      },
      execWindowsCred: async req => {
        if (req.operation === 'write') {
          storedAgCred = Buffer.from(req.valueB64, 'base64').toString('utf8');
          return { ok: true };
        }
        if (!storedAgCred) return { ok: true, found: false, valueB64: null };
        return { ok: true, found: true, valueB64: Buffer.from(storedAgCred, 'utf8').toString('base64') };
      },
      launcher: { inspect: async () => ({ status: 'installed', path: 'C:\\Antigravity.exe' }) },
      fetchImpl: async url => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'ag-verify-access', expires_in: 3600 }) };
        }
        if (url.includes('googleapis.com/oauth2/v2/userinfo')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ email: 'verify-user@gmail.com' }) };
        }
        if (url.includes('v1internal:loadCodeAssist')) {
          if (phase === 'need_verify') {
            needVerifyLoadCount += 1;
            const mintedUrl = needVerifyLoadCount === 1
              ? validGoogleUrl
              : (needVerifyLoadCount === 2 ? freshGoogleUrl : thirdGoogleUrl);
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                ineligibleTiers: [{
                  reasonCode: 'VALIDATION_REQUIRED',
                  reasonMessage: 'Verify your account to continue.',
                  validationUrl: mintedUrl,
                }],
              }),
            };
          }
          if (phase === 'probe_throw') {
            throw new Error('ECONNRESET transient probe failure');
          }
          if (phase === 'probe_empty_503') {
            return {
              ok: false,
              status: 503,
              text: async () => JSON.stringify({ error: { message: 'Service Unavailable' } }),
            };
          }
          if (phase === 'http200_with_models_need_verify') {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                paidTier: { id: 'pro' },
                ineligibleTiers: [{
                  reasonCode: 'VALIDATION_REQUIRED',
                  reasonMessage: 'Verify your account to continue.',
                  validationUrl: gooGleUrl,
                }],
              }),
            };
          }
          if (phase === 'evil_url') {
            return {
              ok: false,
              status: 403,
              text: async () => JSON.stringify({
                error: {
                  message: 'Verify your account at https://evil.example/steal',
                  details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://evil.example/steal' } }],
                },
              }),
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
        }
        if (url.includes('v1internal:fetchAvailableModels')) {
          if (phase === 'need_verify' || phase === 'evil_url') {
            return {
              ok: false,
              status: 403,
              text: async () => JSON.stringify({ error: { message: 'Verify your account to continue.' } }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.92 } } },
            }),
          };
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    });

    // 1. Initial importToken immediately captures VALIDATION_REQUIRED + validationUrl
    const imported = await mgr.importToken({
      appId: 'antigravity',
      alias: 'ag-verify',
      token: '1//0g-verify-refresh-token',
      email: 'verify-user@gmail.com',
    });
    assert.equal(imported.account.status, 'verification_required');
    assert.equal(imported.account.verificationUrl, validGoogleUrl);
    assert.match(imported.account.lastError || '', /Verify/);
    const loadsAfterImport = needVerifyLoadCount;

    // 2a. Clicking openVerification within <45s freshness window opens in 0ms (source: 'fresh_cache') with ZERO live probe!
    fakeNow += 5_000;
    const fastOpened = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(fastOpened.opened, true);
    assert.equal(fastOpened.source, 'fresh_cache');
    assert.equal(fastOpened.url, validGoogleUrl);
    assert.equal(needVerifyLoadCount, loadsAfterImport, 'fresh URL within <45s must open immediately without network probe');
    assert.equal(openedVerifyCalls.length, 1);

    // 2b. Once opened (one-shot plt= token handed to browser), repeating openVerification probes live
    //     to mint a brand-new URL (source: 'live_probe'), wraps cold profile in ServiceLogin?continue=...,
    //     records sanitized preAuthWrapped/hasGoogleWebSession audit flags, and uses per-account persistent profile.
    const opened = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(opened.opened, true);
    assert.equal(opened.needsManualUrl, false);
    assert.equal(opened.source, 'live_probe');
    assert.equal(opened.url, freshGoogleUrl);
    assert.equal(opened.preAuthWrapped, true);
    assert.equal(opened.hasGoogleWebSession, false);
    assert.equal(opened.proxied, true);
    assert.equal(openedVerifyCalls.length, 2);
    assert.equal(
      openedVerifyCalls[1].url,
      `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(freshGoogleUrl)}&Email=${encodeURIComponent('verify-user@gmail.com')}`,
    );
    assert.equal(openedVerifyCalls[1].allowSystemFallback, false);
    assert.ok(openedVerifyCalls[1].persistentUserDataDir.startsWith(verifyRoot));
    assert.equal(mgr.list('antigravity').accounts.find(a => a.id === 'ag-verify')?.verificationUrl, freshGoogleUrl);

    // 2c. Advancing clock past 45s also expires freshness even after a fresh refreshQuota, forcing a live probe
    //     while still gracefully falling back to cachedUrl if live probe throws or returns 503.
    fakeNow += 46_000;
    phase = 'probe_throw';
    const fallbackAfterThrow = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(fallbackAfterThrow.opened, true);
    assert.equal(fallbackAfterThrow.needsManualUrl, false);
    assert.equal(fallbackAfterThrow.source, 'cached');
    assert.equal(fallbackAfterThrow.url, freshGoogleUrl);
    assert.equal(fallbackAfterThrow.preAuthWrapped, true);
    assert.equal(
      openedVerifyCalls.at(-1).url,
      `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(freshGoogleUrl)}&Email=${encodeURIComponent('verify-user@gmail.com')}`,
    );
    assert.equal(openedVerifyCalls.at(-1).allowSystemFallback, false);

    phase = 'probe_empty_503';
    const fallbackAfter503 = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(fallbackAfter503.opened, true);
    assert.equal(fallbackAfter503.needsManualUrl, false);
    assert.equal(fallbackAfter503.source, 'cached');
    assert.equal(fallbackAfter503.url, freshGoogleUrl);

    phase = 'need_verify';
    const liveMintAfter503 = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(liveMintAfter503.source, 'live_probe');
    assert.equal(liveMintAfter503.url, thirdGoogleUrl);

    // getVerifyProfileDir exposes the persistent dir for existing Google accounts across statuses
    const reusedDir = mgr.getVerifyProfileDir({ appId: 'antigravity', alias: 'ag-verify' });
    assert.equal(reusedDir, openedVerifyCalls[0].persistentUserDataDir);

    // 3. completeVerification while still unverified stays verification_required
    const pendingRes = await mgr.completeVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(pendingRes.verified, false);
    assert.equal(pendingRes.stillPending, true);

    // 4. HTTP 200 loadCodeAssist (ineligibleTiers VALIDATION_REQUIRED with goo.gle) + non-empty fetchAvailableModels MUST stay verification_required and retain goo.gle URL
    phase = 'http200_with_models_need_verify';
    const refresh200 = await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(refresh200.accounts[0].status, 'verification_required');
    assert.equal(refresh200.accounts[0].verificationUrl, gooGleUrl);

    // 5. After user completes Google Verify in isolated Chrome, completeVerification recovers to ready, clears verificationUrl,
    //    writes .dingtu-profile-state.json, and STILL preserves persistent profile continuity for future OAuth reauth!
    phase = 'verified_ok';
    const doneRes = await mgr.completeVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(doneRes.verified, true);
    assert.equal(doneRes.syncedToLocal, true);
    assert.equal(doneRes.account.status, 'ready');
    assert.equal(doneRes.account.verificationUrl, null);
    assert.equal(doneRes.account.quotaState, 'synced');
    assert.ok(storedAgCred, 'Active Antigravity credential must be synced back to local store after verification');
    assert.equal(mgr.getVerifyProfileDir({ appId: 'antigravity', alias: 'ag-verify' }), reusedDir, 'Ready accounts must retain verify profile continuity');
    assert.equal(detectProfileGoogleWebSession(reusedDir), true, 'Verified profile must record .dingtu-profile-state.json');

    // Once warm (hasGoogleWebSession=true), subsequent /v3/signin/continue opens directly without ServiceLogin wrapper
    phase = 'need_verify';
    const warmOpen = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(warmOpen.preAuthWrapped, false);
    assert.equal(warmOpen.hasGoogleWebSession, true);
    assert.equal(openedVerifyCalls.at(-1).url, thirdGoogleUrl);

    // 6. Ready account with no cached URL triggers on-demand live loadCodeAssist probe in openVerification
    phase = 'http200_with_models_need_verify';
    const liveOpen = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(liveOpen.opened, true);
    assert.equal(liveOpen.source, 'live_probe');
    assert.equal(liveOpen.url, gooGleUrl);
    assert.equal(openedVerifyCalls.at(-1).allowSystemFallback, false);

    // 7. Untrusted non-Google/Antigravity validation_url is rejected -> openVerification returns honest needsManualUrl:true (NEVER opens generic accounts.google.com)
    phase = 'verified_ok';
    await mgr.completeVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    phase = 'evil_url';
    const evilRefresh = await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(evilRefresh.accounts[0].status, 'verification_required');
    assert.equal(evilRefresh.accounts[0].verificationUrl, null);
    const openCallsBefore = openedVerifyCalls.length;
    const unavailableRes = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify' });
    assert.equal(unavailableRes.opened, false);
    assert.equal(unavailableRes.needsManualUrl, true);
    assert.equal(unavailableRes.reason, 'VALIDATION_URL_UNAVAILABLE');
    assert.equal(unavailableRes.url, null);
    assert.equal(openedVerifyCalls.length, openCallsBefore, 'Must NEVER open generic accounts.google.com when no verification URL is available');

    // 8. Manual paste URL closure: valid goo.gle URL opens isolated Chrome fail-closed; untrusted manualUrl throws BROWSER_URL_NOT_ALLOWED
    await assert.rejects(
      () => mgr.openVerification({ appId: 'antigravity', accountId: 'ag-verify', manualUrl: 'https://evil.example/phish' }),
      { code: 'BROWSER_URL_NOT_ALLOWED' },
    );
    const manualOpen = await mgr.openVerification({
      appId: 'antigravity',
      accountId: 'ag-verify',
      manualUrl: 'https://goo.gle/manual-verify-pass',
    });
    assert.equal(manualOpen.opened, true);
    assert.equal(manualOpen.source, 'manual');
    assert.equal(manualOpen.url, 'https://goo.gle/manual-verify-pass');
    assert.equal(openedVerifyCalls.at(-1).allowSystemFallback, false);

    // 9. Sanitized audit log emitted all 4 event types with hostname only and ZERO secret/query/email leaks
    const evNames = new Set(auditLog.map(a => a.ev));
    assert.ok(evNames.has('antigravity_quota_probe'));
    assert.ok(evNames.has('account_verification_detected'));
    assert.ok(evNames.has('account_verification_open'));
    assert.ok(evNames.has('account_verification_complete'));
    const rawAuditJson = JSON.stringify(auditLog);
    assert.doesNotMatch(rawAuditJson, /secret=no-leak|verify-user@gmail\.com|ag-verify-refresh-token|manual-verify-pass|v3\/signin\/continue|initial-fresh-token|fresh-live-token-2|fresh-live-token-3/);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('unified canonical dedup merges same-app OAuth, importToken (refreshes by saved.id), importJson (respects cap), and add while isolating cross-app same emails', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-acct-dedup-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'accounts.bin');
    let ccUsageCalls = 0;

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      now: () => Date.parse('2026-11-29T10:30:00Z'),
      fetchImpl: async url => {
        if (url.includes('api.anthropic.com/api/oauth/usage')) {
          ccUsageCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              five_hour: { utilization: 25, resets_at: '2026-11-29T15:00:00Z' },
              seven_day: { utilization: 40, resets_at: '2026-12-05T00:00:00Z' },
            }),
          };
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    });

    // 1. Seed primary Antigravity slot with tags, note, quotas, plan, and switchHistory
    const agInitial = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'main',
      label: 'Alice@Gmail.com',
      email: 'Alice@Gmail.com',
      plan: 'ULTRA',
      oauthToken: 'ag-access-v1',
      refreshToken: '1//0alice-rt-v1',
      quotas: [{ id: 'gemini-pro', label: 'Gemini Pro', remainingPct: 90, tone: 'ok' }],
      quotaState: 'synced',
      tags: ['主力', '美区'],
      note: '生产主力账号',
      source: 'oauth',
    });
    assert.equal(agInitial.id, 'main');
    assert.equal(mgr.list('antigravity').activeByApp.antigravity, 'main');

    // Re-OAuth same email under auto-incremented alias 'antigravity-2' (with uppercase/lowercase variance & empty note)
    // MUST merge back into 'main' while preserving note, merging tags, preserving ULTRA plan/quotas and activeByApp!
    const agReauth = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'antigravity-2',
      label: 'antigravity-2',
      email: 'alice@gmail.com',
      plan: 'FREE',
      oauthToken: 'ag-access-v2',
      refreshToken: '1//0alice-rt-v2',
      quotas: [],
      quotaState: 'local_detected',
      tags: ['美区', '新标签'],
      note: '',
      source: 'oauth',
    });
    assert.equal(agReauth.id, 'main');
    assert.equal(mgr.list('antigravity').accounts.length, 1);
    const agAfterOAuth = mgr.list('antigravity').accounts[0];
    assert.equal(agAfterOAuth.id, 'main');
    assert.deepEqual(agAfterOAuth.tags, ['主力', '美区', '新标签']);
    assert.equal(agAfterOAuth.note, '生产主力账号');
    assert.equal(agAfterOAuth.plan, 'ULTRA');
    assert.equal(agAfterOAuth.quotas.length, 1);
    assert.equal(agAfterOAuth.quotaState, 'synced');
    assert.equal(mgr.list('antigravity').activeByApp.antigravity, 'main');

    // Re-OAuth with email omitted but embedded in idToken JWT still resolves & merges into 'main'
    const aliceJwt = makeJwt({ email: 'alice@gmail.com', sub: 'alice-sub' });
    const agJwtMerge = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'antigravity-3',
      label: 'Antigravity 已授权会话',
      email: null,
      idToken: aliceJwt,
      oauthToken: 'ag-access-v3',
      source: 'oauth',
    });
    assert.equal(agJwtMerge.id, 'main');
    assert.equal(mgr.list('antigravity').accounts.length, 1);

    // Manual add() with same email under new alias merges without wiping credentials/note/tags
    const agManual = mgr.add({
      appId: 'antigravity',
      alias: 'antigravity-manual',
      email: 'ALICE@gmail.com',
      plan: 'ULTRA',
    });
    assert.equal(agManual.id, 'main');
    assert.equal(mgr.list('antigravity').accounts.length, 1);
    assert.equal(mgr.list('antigravity').accounts[0].note, '生产主力账号');

    // 2. importToken on non-Antigravity app ('claude-code') with new alias + existing email
    //    MUST merge into 'main', refresh quota by saved.id ('main'), and return refreshed 'main'
    mgr.upsertAuthorizedAccount({
      appId: 'claude-code',
      alias: 'main',
      email: 'cc-owner@dingtu.test',
      label: 'cc-owner@dingtu.test',
      oauthToken: 'cc-old-tok',
      tags: ['CC主力'],
      note: 'Claude Code 原备注',
      source: 'oauth',
    });
    const ccImportRes = await mgr.importToken({
      appId: 'claude-code',
      alias: 'claude-code-2',
      email: 'CC-OWNER@dingtu.test',
      token: 'cc-fresh-tok',
      tags: ['令牌导入'],
    });
    assert.equal(ccUsageCalls, 1, 'importToken must refresh quota using merged saved.id');
    assert.equal(ccImportRes.account.id, 'main');
    assert.equal(ccImportRes.accounts.length, 1);
    assert.equal(ccImportRes.account.quotaState, 'synced');
    assert.equal(ccImportRes.account.quotas.length >= 2, true);
    assert.deepEqual(ccImportRes.account.tags, ['CC主力', '令牌导入']);
    assert.equal(ccImportRes.account.note, 'Claude Code 原备注');

    // 3. importJson duplicate email (including intra-batch duplicates) with maxAllowed=1
    //    MUST update 'main' in place without triggering PERSONAL_MULTI_LOGIN_FORBIDDEN!
    const jsonDupRes = mgr.importJson({
      appId: 'antigravity',
      maxAllowed: 1,
      jsonText: JSON.stringify([
        { alias: 'json-dup-1', email: 'ALICE@gmail.com', tags: ['JSON批次'], refresh_token: '1//0alice-rt-v3' },
        { alias: 'json-dup-2', email: 'alice@gmail.com', plan: 'ULTRA' },
      ]),
    });
    assert.equal(jsonDupRes.importedCount, 2);
    assert.equal(jsonDupRes.accounts.length, 1);
    assert.equal(jsonDupRes.accounts[0].id, 'main');
    assert.deepEqual(jsonDupRes.accounts[0].tags, ['主力', '美区', '新标签', 'JSON批次']);
    assert.equal(jsonDupRes.accounts[0].note, '生产主力账号');

    // Importing a genuinely DIFFERENT email under maxAllowed=1 still enforces cap!
    assert.throws(
      () => mgr.importJson({
        appId: 'antigravity',
        maxAllowed: 1,
        jsonText: JSON.stringify([{ alias: 'bob-slot', email: 'bob@gmail.com', refresh_token: '1//0bob-rt' }]),
      }),
      { code: 'PERSONAL_MULTI_LOGIN_FORBIDDEN' },
    );

    // Re-OAuthing 'main' with Bob's email AFTER Bob already owns 'bob-slot' converges into 'bob-slot'
    // instead of splitting Bob across two slots or overwriting Alice!
    mgr.importJson({
      appId: 'antigravity',
      maxAllowed: 10,
      jsonText: JSON.stringify([{ alias: 'bob-slot', email: 'bob@gmail.com', refresh_token: '1//0bob-rt', note: 'Bob 槽位' }]),
    });
    assert.equal(mgr.list('antigravity').accounts.length, 2);
    const reauthBobOnMain = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'main',
      email: 'bob@gmail.com',
      oauthToken: 'bob-fresh-tok',
      source: 'oauth',
    });
    assert.equal(reauthBobOnMain.id, 'bob-slot');
    assert.equal(mgr.list('antigravity').accounts.length, 2);
    assert.equal(mgr.list('antigravity').accounts.find(a => a.id === 'main')?.email?.toLowerCase(), 'alice@gmail.com');
    assert.equal(mgr.list('antigravity').accounts.find(a => a.id === 'bob-slot')?.note, 'Bob 槽位');

    // 4. Cross-app isolation: same email + same refreshToken in 'gemini-cli' MUST remain completely separate from 'antigravity'
    const gemSaved = mgr.upsertAuthorizedAccount({
      appId: 'gemini-cli',
      alias: 'main',
      email: 'alice@gmail.com',
      label: 'alice@gmail.com',
      oauthToken: 'ag-access-v3',
      refreshToken: '1//0alice-rt-v3',
      source: 'oauth',
    });
    assert.equal(gemSaved.appId, 'gemini-cli');
    assert.equal(gemSaved.id, 'main');
    assert.equal(mgr.list('antigravity').accounts.length, 2);
    assert.equal(mgr.list('gemini-cli').accounts.length, 1);
    assert.equal(mgr.list('gemini-cli').accounts[0].email, 'alice@gmail.com');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('ensureLoaded and hydratePlaceholderIdentities deterministically compact historical duplicate accounts and rewrite groups/activeByApp', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-vault-compact-'));
  try {
    const homeDir = path.join(tmp, 'home');
    mkdirSync(homeDir, { recursive: true });
    const vaultPath = path.join(tmp, 'accounts.bin');
    const ss = fakeSafeStorage();

    // Seed legacy encrypted vault with:
    // - Antigravity: 3 duplicates of dup@gmail.com where 'ag-active' is activeByApp (must win over earlier 'ag-old' and newer invalid 'ag-bad')
    // - Gemini CLI: same email dup@gmail.com (MUST stay strictly isolated across apps!)
    // - Codex: 2 duplicates of cx@dingtu.test (none active -> 'ready' beats newer 'invalid') plus active 'cx-other'
    // - Claude Code: 'cc-real' (hydrated@dingtu.test) + unhydrated placeholder 'cc-placeholder' (email null)
    const legacyState = {
      version: 1,
      activeByApp: {
        antigravity: 'ag-active',
        'gemini-cli': 'gem-main',
        codex: 'cx-other',
        'claude-code': 'cc-real',
      },
      groups: [
        {
          id: 'grp-prod',
          name: '生产分组',
          color: '#2563eb',
          accountKeys: [
            'antigravity:ag-old',
            'antigravity:ag-bad',
            'gemini-cli:gem-main',
            'codex:cx-invalid',
            'claude-code:cc-placeholder',
          ],
          createdAt: '2026-11-20T00:00:00Z',
        },
      ],
      accounts: [
        {
          id: 'ag-old',
          appId: 'antigravity',
          label: 'dup@gmail.com',
          email: 'dup@gmail.com',
          plan: 'ULTRA',
          status: 'ready',
          quotaState: 'synced',
          quotas: [{ id: 'gemini-pro', label: 'Gemini Pro', remainingPct: 88, tone: 'ok' }],
          credits: [{ id: 'ai', label: 'AI Credits', remaining: 500 }],
          tags: ['老标签'],
          note: '保留老备注',
          switchHistory: [{ at: '2026-11-21T00:00:00Z', action: 'switch' }],
          createdAt: '2026-11-20T00:00:00Z',
          updatedAt: '2026-11-21T00:00:00Z',
        },
        {
          id: 'ag-active',
          appId: 'antigravity',
          label: 'dup@gmail.com',
          email: 'DUP@gmail.com',
          plan: 'FREE',
          status: 'ready',
          quotaState: 'local_detected',
          quotas: [],
          credits: [],
          tags: ['激活标签'],
          note: '',
          switchHistory: [{ at: '2026-11-25T00:00:00Z', action: 'switch' }],
          createdAt: '2026-11-24T00:00:00Z',
          updatedAt: '2026-11-25T00:00:00Z',
        },
        {
          id: 'ag-bad',
          appId: 'antigravity',
          label: 'dup@gmail.com',
          email: 'dup@gmail.com',
          status: 'invalid',
          refreshToken: '1//0rescued-refresh-token',
          quotas: [],
          tags: ['失效槽标签'],
          switchHistory: [{ at: '2026-11-28T00:00:00Z', action: 'switch' }],
          createdAt: '2026-11-27T00:00:00Z',
          updatedAt: '2026-11-28T00:00:00Z',
        },
        {
          id: 'gem-main',
          appId: 'gemini-cli',
          label: 'dup@gmail.com',
          email: 'dup@gmail.com',
          status: 'ready',
          quotas: [],
          tags: ['跨端独立'],
          createdAt: '2026-11-22T00:00:00Z',
          updatedAt: '2026-11-22T00:00:00Z',
        },
        {
          id: 'cx-other',
          appId: 'codex',
          label: 'other@dingtu.test',
          email: 'other@dingtu.test',
          status: 'ready',
          quotas: [],
          createdAt: '2026-11-20T00:00:00Z',
          updatedAt: '2026-11-20T00:00:00Z',
        },
        {
          id: 'cx-invalid',
          appId: 'codex',
          label: 'cx@dingtu.test',
          email: 'cx@dingtu.test',
          status: 'invalid',
          quotas: [],
          tags: ['来自失效槽'],
          createdAt: '2026-11-26T00:00:00Z',
          updatedAt: '2026-11-29T00:00:00Z',
        },
        {
          id: 'cx-ready',
          appId: 'codex',
          label: 'cx@dingtu.test',
          email: 'cx@dingtu.test',
          status: 'ready',
          oauthToken: 'cx-valid-tok',
          quotas: [{ id: 'w5h', label: '5h 限额', remainingPct: 75, tone: 'ok' }],
          quotaState: 'synced',
          tags: ['健康槽'],
          createdAt: '2026-11-22T00:00:00Z',
          updatedAt: '2026-11-23T00:00:00Z',
        },
        {
          id: 'cc-real',
          appId: 'claude-code',
          label: 'hydrated@dingtu.test',
          email: 'hydrated@dingtu.test',
          status: 'ready',
          oauthToken: 'cc-real-tok',
          quotas: [],
          tags: ['已存在'],
          note: '',
          createdAt: '2026-11-20T00:00:00Z',
          updatedAt: '2026-11-25T00:00:00Z',
        },
        {
          id: 'cc-placeholder',
          appId: 'claude-code',
          label: '本机已登录会话',
          email: null,
          status: 'ready',
          quotas: [],
          tags: ['占位标签'],
          note: '来自占位槽备注',
          createdAt: '2026-11-26T00:00:00Z',
          updatedAt: '2026-11-26T00:00:00Z',
        },
      ],
    };
    writeFileSync(vaultPath, ss.encryptString(JSON.stringify(legacyState)));

    // 1. ensureLoaded() immediately compacts historical Antigravity & Codex duplicates, preserves cross-app Gemini CLI,
    //    and rewrites groups[].accountKeys without duplicates
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
    });

    const agList = mgr.list('antigravity');
    assert.equal(agList.accounts.length, 1);
    assert.equal(agList.accounts[0].id, 'ag-active', 'Active slot must win deterministic election');
    assert.equal(agList.activeByApp.antigravity, 'ag-active');
    assert.deepEqual(agList.accounts[0].tags, ['激活标签', '老标签', '失效槽标签']);
    assert.equal(agList.accounts[0].note, '保留老备注');
    assert.equal(agList.accounts[0].plan, 'ULTRA');
    assert.equal(agList.accounts[0].quotas.length, 1);
    assert.equal(agList.accounts[0].quotaState, 'synced');
    assert.equal(agList.accounts[0].switchHistory.length, 3);

    // Cross-app Gemini CLI with identical email stays untouched
    const gemList = mgr.list('gemini-cli');
    assert.equal(gemList.accounts.length, 1);
    assert.equal(gemList.accounts[0].id, 'gem-main');

    // Codex: ready 'cx-ready' beats newer invalid 'cx-invalid' while activeByApp stays 'cx-other'
    const cxList = mgr.list('codex');
    assert.equal(cxList.accounts.length, 2);
    const cxWinner = cxList.accounts.find(a => a.email === 'cx@dingtu.test');
    assert.equal(cxWinner.id, 'cx-ready');
    assert.deepEqual(cxWinner.tags, ['健康槽', '来自失效槽']);
    assert.equal(cxList.activeByApp.codex, 'cx-other');

    // Groups accountKeys rewritten and deduplicated ('ag-old' & 'ag-bad' -> single 'ag-active'; 'cx-invalid' -> 'cx-ready')
    const grpBeforeHydrate = mgr.list().groups.find(g => g.id === 'grp-prod');
    assert.deepEqual(grpBeforeHydrate.accountKeys, [
      'antigravity:ag-active',
      'gemini-cli:gem-main',
      'codex:cx-ready',
      'claude-code:cc-placeholder',
    ]);

    // 2. When ~/.claude.json appears later and hydratePlaceholderIdentities() resolves 'cc-placeholder' -> 'hydrated@dingtu.test',
    //    it MUST automatically compact 'cc-placeholder' into 'cc-real', merge tags/note, rewrite group key, and persist to disk!
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'hydrated@dingtu.test' },
    }), 'utf8');
    const ccAfterHydrate = mgr.list('claude-code');
    assert.equal(ccAfterHydrate.accounts.length, 1);
    assert.equal(ccAfterHydrate.accounts[0].id, 'cc-real');
    assert.deepEqual(ccAfterHydrate.accounts[0].tags, ['已存在', '占位标签']);
    assert.equal(ccAfterHydrate.accounts[0].note, '来自占位槽备注');
    const grpAfterHydrate = ccAfterHydrate.groups.find(g => g.id === 'grp-prod');
    assert.deepEqual(grpAfterHydrate.accountKeys, [
      'antigravity:ag-active',
      'gemini-cli:gem-main',
      'codex:cx-ready',
      'claude-code:cc-real',
    ]);

    // 3. Reloading a fresh manager from disk confirms compacted vault + rescued refreshToken were persisted!
    const diskState = JSON.parse(ss.decryptString(readFileSync(vaultPath)));
    assert.equal(diskState.accounts.filter(a => a.appId === 'antigravity').length, 1);
    assert.equal(diskState.accounts.find(a => a.appId === 'antigravity')?.refreshToken, '1//0rescued-refresh-token');
    assert.equal(diskState.accounts.filter(a => a.appId === 'claude-code').length, 1);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('exportJson 3-mode (sanitized/credentials/cockpit) enforces confirmation gate, exports snapshot/meta credentials, and importJson losslessly imports credentials + Cockpit flat & full backup wrappers', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-export-modes-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'vault-src.bin');
    const vaultDestPath = path.join(tmp, 'vault-dest.bin');
    const agJwt = makeJwt({ email: 'ag-export@dingtu.test', sub: 'ag-exp-sub' });
    const codexSnapBuf = Buffer.from(JSON.stringify({
      tokens: {
        refresh_token: 'rt-from-codex-snapshot',
        access_token: 'at-from-codex-snapshot',
        id_token: makeJwt({ email: 'codex-snap@dingtu.test', sub: 'cx-snap' }),
      },
    }), 'utf8');

    // Seed source vault with Antigravity (full creds + one without refresh_token), Codex (creds inside snapshot),
    // Claude Desktop (sessionCookie), and Meta Muse (viewerId)
    writeFileSync(vaultPath, ss.encryptString(JSON.stringify({
      version: 1,
      activeByApp: { antigravity: 'ag-full', codex: 'cx-snap', 'claude-desktop': 'cd-cookie', metamuse: 'muse-1' },
      accounts: [
        {
          id: 'ag-full',
          appId: 'antigravity',
          label: 'ag-export@dingtu.test',
          email: 'ag-export@dingtu.test',
          plan: 'ULTRA',
          status: 'ready',
          quotaState: 'synced',
          quotas: [],
          tags: ['导出测试', '主力'],
          note: '完整迁出账号',
          oauthToken: 'ag-secret-access-token',
          refreshToken: '1//0ag-secret-refresh-token',
          idToken: agJwt,
          tokenExpiry: '2026-12-31T00:00:00.000Z',
          projectId: 'proj-ag-999',
          extraMeta: {},
        },
        {
          id: 'ag-no-rt',
          appId: 'antigravity',
          label: 'ag-nort@dingtu.test',
          email: 'ag-nort@dingtu.test',
          plan: 'FREE',
          status: 'ready',
          quotaState: 'session_only',
          quotas: [],
          tags: [],
          note: '',
          oauthToken: null,
          refreshToken: null,
          extraMeta: {},
        },
        {
          id: 'cx-snap',
          appId: 'codex',
          label: 'codex-snap@dingtu.test',
          email: 'codex-snap@dingtu.test',
          plan: 'PRO',
          status: 'ready',
          quotaState: 'local_detected',
          quotas: [],
          tags: ['快照提取'],
          note: '从snapshot提取',
          oauthToken: null,
          refreshToken: null,
          snapshot: { kind: 'file', targetPath: '/tmp/auth.json', payloadBase64: codexSnapBuf.toString('base64') },
          extraMeta: {},
        },
        {
          id: 'cd-cookie',
          appId: 'claude-desktop',
          label: 'cd@dingtu.test',
          email: 'cd@dingtu.test',
          plan: 'MAX',
          status: 'ready',
          quotaState: 'local_detected',
          quotas: [],
          tags: [],
          note: 'Cookie会话',
          oauthToken: 'sk-ant-sid01-export-secret',
          extraMeta: { sessionCookie: 'sk-ant-sid01-export-secret' },
        },
        {
          id: 'cd-empty',
          appId: 'claude-desktop',
          label: 'cd-empty@dingtu.test',
          email: 'cd-empty@dingtu.test',
          status: 'ready',
          quotas: [],
          extraMeta: {},
        },
        {
          id: 'muse-1',
          appId: 'metamuse',
          label: 'Meta Muse · ID 77665544',
          email: null,
          plan: 'FREE',
          status: 'ready',
          quotas: [],
          extraMeta: { viewerId: '77665544', sessionCookie: 'muse_sid_secret_7766' },
        },
      ],
    })));

    const srcMgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
    });

    // 1. Default sanitized export stays backward-compatible and leaks ZERO secrets
    const sanitized = srcMgr.exportJson({ appId: 'antigravity' });
    assert.equal(sanitized.mode, 'sanitized');
    assert.equal(sanitized.count, 2);
    assert.equal(sanitized.skippedCount, 0);
    const sanitizedParsed = JSON.parse(sanitized.jsonText);
    assert.equal(sanitizedParsed.kind, 'dingtu-accounts-sanitized');
    assert.doesNotMatch(sanitized.jsonText, /1\/\/0ag-secret-refresh-token|ag-secret-access-token|ag-exp-sub/);

    // 2. Unconfirmed sensitive exports fail closed with SENSITIVE_EXPORT_UNCONFIRMED
    assert.throws(
      () => srcMgr.exportJson({ appId: 'antigravity', mode: 'credentials' }),
      { code: 'SENSITIVE_EXPORT_UNCONFIRMED' },
    );
    assert.throws(
      () => srcMgr.exportJson({ appId: 'antigravity', mode: 'cockpit', confirmSensitiveExport: false }),
      { code: 'SENSITIVE_EXPORT_UNCONFIRMED' },
    );
    assert.throws(
      () => srcMgr.exportJson({ appId: 'antigravity', mode: 'invalid-mode', confirmSensitiveExport: true }),
      { code: 'EXPORT_MODE_INVALID' },
    );

    // 3. Confirmed 'credentials' mode exports full migration payload including snapshot & extraMeta credentials
    const credsAll = srcMgr.exportJson({ mode: 'credentials', confirmSensitiveExport: true });
    assert.equal(credsAll.mode, 'credentials');
    assert.equal(credsAll.count, 6);
    assert.equal(credsAll.skippedCount, 0);
    const credsParsed = JSON.parse(credsAll.jsonText);
    assert.equal(credsParsed.kind, 'dingtu-accounts-credentials');
    const agExp = credsParsed.accounts.find(a => a.id === 'ag-full');
    assert.equal(agExp.refresh_token, '1//0ag-secret-refresh-token');
    assert.equal(agExp.access_token, 'ag-secret-access-token');
    assert.equal(agExp.id_token, agJwt);
    assert.equal(agExp.token_expiry, '2026-12-31T00:00:00.000Z');
    assert.equal(agExp.project_id, 'proj-ag-999');
    const cxExp = credsParsed.accounts.find(a => a.id === 'cx-snap');
    assert.equal(cxExp.refresh_token, 'rt-from-codex-snapshot');
    assert.equal(cxExp.access_token, 'at-from-codex-snapshot');
    const cdExp = credsParsed.accounts.find(a => a.id === 'cd-cookie');
    assert.equal(cdExp.session_key, 'sk-ant-sid01-export-secret');
    const museExp = credsParsed.accounts.find(a => a.id === 'muse-1');
    assert.equal(museExp.viewer_id, '77665544');
    assert.equal(museExp.session_key, 'muse_sid_secret_7766');

    // 4. Lossless round-trip into a brand-new vault via importJson (and projectAccount still leaks zero secrets)
    const destMgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultDestPath,
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
    });
    destMgr.importJson({ appId: 'antigravity', jsonText: credsAll.jsonText });
    destMgr.importJson({ appId: 'codex', jsonText: credsAll.jsonText });
    destMgr.importJson({ appId: 'claude-desktop', jsonText: credsAll.jsonText });
    destMgr.importJson({ appId: 'metamuse', jsonText: credsAll.jsonText });

    const destDisk = JSON.parse(ss.decryptString(readFileSync(vaultDestPath)));
    const destAg = destDisk.accounts.find(a => a.appId === 'antigravity' && a.email === 'ag-export@dingtu.test');
    assert.equal(destAg.refreshToken, '1//0ag-secret-refresh-token');
    assert.equal(destAg.oauthToken, 'ag-secret-access-token');
    assert.equal(destAg.idToken, agJwt);
    assert.equal(destAg.tokenExpiry, '2026-12-31T00:00:00.000Z');
    assert.equal(destAg.projectId, 'proj-ag-999');
    assert.deepEqual(destAg.tags, ['导出测试', '主力']);
    assert.equal(destAg.note, '完整迁出账号');
    const destCx = destDisk.accounts.find(a => a.appId === 'codex' && a.email === 'codex-snap@dingtu.test');
    assert.equal(destCx.refreshToken, 'rt-from-codex-snapshot');
    assert.equal(destCx.oauthToken, 'at-from-codex-snapshot');
    const destCd = destDisk.accounts.find(a => a.appId === 'claude-desktop' && a.email === 'cd@dingtu.test');
    assert.equal(destCd.extraMeta.sessionCookie, 'sk-ant-sid01-export-secret');
    const destMuse = destDisk.accounts.find(a => a.appId === 'metamuse');
    assert.equal(destMuse.extraMeta.viewerId, '77665544');
    // Projection must stay 100% sanitized
    assert.doesNotMatch(JSON.stringify(destMgr.list()), /1\/\/0ag-secret-refresh-token|rt-from-codex-snapshot|sk-ant-sid01-export-secret|muse_sid_secret_7766/);

    // 5. Confirmed 'cockpit' mode exports top-level arrays and skips credential-less entries cleanly
    const cockpitAg = srcMgr.exportJson({ appId: 'antigravity', mode: 'cockpit', confirmSensitiveExport: true });
    assert.equal(cockpitAg.mode, 'cockpit');
    assert.equal(cockpitAg.count, 1);
    assert.equal(cockpitAg.skippedCount, 1);
    assert.deepEqual(JSON.parse(cockpitAg.jsonText), [
      { email: 'ag-export@dingtu.test', refresh_token: '1//0ag-secret-refresh-token' },
    ]);

    const cockpitCd = srcMgr.exportJson({ appId: 'claude-desktop', mode: 'cockpit', confirmSensitiveExport: true });
    assert.equal(cockpitCd.count, 1);
    assert.equal(cockpitCd.skippedCount, 1);
    assert.deepEqual(JSON.parse(cockpitCd.jsonText), [
      { email: 'cd@dingtu.test', session_key: 'sk-ant-sid01-export-secret' },
    ]);

    // 6. importJson supports Cockpit full backup wrapper (accounts.platforms.<key>.exported_data, both array and JSON string)
    const cockpitBackup = JSON.stringify({
      version: '2.0',
      accounts: {
        platforms: {
          antigravity_ide: {
            exported_data: [
              { email: 'cockpit-ag@dingtu.test', refresh_token: '1//0cockpit-backup-rt' },
            ],
          },
          'github-copilot': {
            exported_data: JSON.stringify([
              { email: 'cop-backup@dingtu.test', access_token: 'gho_cockpit_backup_tok' },
            ]),
          },
        },
      },
    });
    const impCockpitAg = destMgr.importJson({ appId: 'antigravity', jsonText: cockpitBackup });
    assert.equal(impCockpitAg.importedCount, 1);
    assert.ok(impCockpitAg.accounts.some(a => a.email === 'cockpit-ag@dingtu.test'));
    const impCockpitCop = destMgr.importJson({ appId: 'copilot', jsonText: cockpitBackup });
    assert.equal(impCockpitCop.importedCount, 1);
    assert.ok(impCockpitCop.accounts.some(a => a.email === 'cop-backup@dingtu.test'));
    assert.throws(
      () => destMgr.importJson({ appId: 'windsurf', jsonText: cockpitBackup }),
      { code: 'JSON_IMPORT_INVALID' },
    );
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('refreshQuota executes strictly serially (concurrency = 1) with isolated per-account Keep-Alive agent lifecycle', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-quota-serial-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'accounts.bin');
    let inFlight = 0;
    let maxInFlight = 0;
    let modelsCalls = 0;
    const lifecycleEvents = [];
    const createdAgents = [];

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      createProxyAgentImpl: (proxyUrl, opts) => {
        const idx = createdAgents.length + 1;
        const rec = { idx, proxyUrl, opts, destroyed: false };
        createdAgents.push(rec);
        lifecycleEvents.push(`create:${idx}`);
        return {
          destroy() {
            rec.destroyed = true;
            lifecycleEvents.push(`destroy:${idx}`);
          },
        };
      },
      now: () => Date.parse('2026-11-29T12:00:00Z'),
      fetchImpl: async (url, init = {}) => {
        const tok = String(init?.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
        if (url.includes('v1internal:loadCodeAssist')) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          lifecycleEvents.push(`load:${tok}`);
          await new Promise(r => setTimeout(r, 25));
          inFlight -= 1;
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
        }
        if (url.includes('v1internal:fetchAvailableModels')) {
          modelsCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              models: {
                'gemini-4-carbon': { displayName: 'Gemini 4 Carbon', quotaInfo: { remainingFraction: 0.0, resetTime: '2026-12-05T00:00:00Z' } },
                'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.85, resetTime: '2026-11-29T15:00:00Z' } },
                'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-12-05T00:00:00Z' } },
              },
            }),
          };
        }
        if (url.includes('v1internal:retrieveUserQuotaSummary')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              groups: [{
                buckets: [
                  { bucketId: 'gemini-5h', remainingFraction: 0.85, resetTime: '2026-11-29T15:00:00Z' },
                  { bucketId: 'gemini-weekly', remainingFraction: 0.9, resetTime: '2026-12-05T00:00:00Z' },
                  { bucketId: '3p-5h', remainingFraction: 1.0, resetTime: '2026-11-29T15:00:00Z' },
                  { bucketId: '3p-weekly', remainingFraction: 0.6, resetTime: '2026-12-05T00:00:00Z' },
                  { bucketId: 'gemini-argon-wtu-weekly', remainingFraction: 0.4, resetTime: '2026-12-05T00:00:00Z' },
                  { bucketId: 'gemini-carbon-wtu-weekly', remainingFraction: 0.0, resetTime: '2026-12-05T00:00:00Z' },
                ],
              }],
            }),
          };
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    });

    for (let i = 1; i <= 4; i += 1) {
      mgr.upsertAuthorizedAccount({
        appId: 'antigravity',
        alias: `ag-${i}`,
        email: `ag${i}@dingtu.test`,
        label: `ag${i}@dingtu.test`,
        oauthToken: `tok-ag-${i}`,
        tokenExpiry: '2026-11-29T18:00:00Z',
        source: 'oauth',
      });
    }

    const res = await mgr.refreshQuota({ appId: 'antigravity' });
    assert.equal(res.refreshedCount, 4);
    assert.equal(res.accounts.filter(a => a.quotaState === 'synced').length, 4);
    assert.equal(maxInFlight, 1, `Expected strict serial concurrency 1 across 4 accounts, got ${maxInFlight}`);
    assert.equal(modelsCalls, 0, 'Summary-first must skip fetchAvailableModels when core 4 + Row-3 Carbon already present');
    assert.equal(createdAgents.length, 4, 'Expected 1 isolated Keep-Alive agent per account');
    assert.ok(createdAgents.every(a => a.proxyUrl === 'http://127.0.0.1:17899' && a.opts?.maxSockets === 2 && a.opts?.maxFreeSockets === 1 && a.destroyed));
    assert.deepEqual(lifecycleEvents, [
      'create:1', 'load:tok-ag-1', 'destroy:1',
      'create:2', 'load:tok-ag-2', 'destroy:2',
      'create:3', 'load:tok-ag-3', 'destroy:3',
      'create:4', 'load:tok-ag-4', 'destroy:4',
    ]);
    // Verify 3-row compact projection persisted in vault (incl. 0% Carbon, zero Argon, zero full-model scan)
    const first = res.accounts[0];
    assert.deepEqual(first.quotas.map(q => [q.id, q.remainingPct]), [
      ['gemini-5h', 85],
      ['gemini-weekly', 90],
      ['claude-5h', 100],
      ['claude-weekly', 60],
      ['gemini-carbon-wtu-weekly', 0],
    ]);
    assert.deepEqual(first.modelQuotas, []);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Cockpit multi-agent parity: Codex additional_rate_limits/spend_control, Claude limits[]/extra_usage, Cursor team/unlimited/desktop fallback, Windsurf quota/centi-credits, and Kiro bonuses[]/overage/profileArn', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-cockpit-6agents-'));
  try {
    const nowMs = Date.parse('2026-11-29T12:00:00Z');
    const seen = { codexAcctHdr: null, kiroProfileArn: null, cursorFallbackHit: false };
    const codexJwtWithAccount = makeJwt({
      email: 'cx-spark@dingtu.test',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-jwt-999' },
    });

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(true),
      homeDir: path.join(tmp, 'home'),
      appDataDir: path.join(tmp, 'appdata'),
      now: () => nowMs,
      environmentModeProvider: () => 'own_network',
      fetchImpl: async (url, init = {}) => {
        // 1. Codex wham/usage with additional_rate_limits, secondary code_review, spend_control & string credits
        if (url.includes('chatgpt.com/backend-api/wham/usage')) {
          seen.codexAcctHdr = init.headers?.['ChatGPT-Account-Id'] || null;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              plan_type: 'pro',
              rate_limit: {
                primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_after_seconds: 3600 },
                secondary_window: { used_percent: 35, limit_window_seconds: 604800, reset_at: Math.floor(nowMs / 1000) + 86400 },
              },
              code_review_rate_limit: {
                secondary_window: { used_percent: 15, reset_after_seconds: 7200 },
              },
              additional_rate_limits: [
                {
                  limit_name: 'gpt-5.3-codex-spark',
                  metered_feature: 'codex_spark',
                  rate_limit: {
                    allowed: true,
                    limit_reached: false,
                    primary_window: { used_percent: 45, limit_window_seconds: 18000, reset_at: Math.floor(nowMs / 1000) + 1800 },
                    secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor(nowMs / 1000) + 86400 * 3 },
                  },
                },
              ],
              spend_control: {
                individual_limit: { limit: 200, used: 50, remaining_percent: 75, reset_after_seconds: 864000 },
              },
              credits: { balance: '42.50', unlimited: false },
            }),
          };
        }

        // 2. Claude Code /api/oauth/usage with newer `limits[]` (incl. surface-scoped to ignore) + `extra_usage`
        if (url.includes('api.anthropic.com/api/oauth/usage')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              five_hour: { utilization: 99, resets_at: '2026-11-29T17:00:00Z' },
              seven_day: { utilization: 98, resets_at: '2026-12-06T00:00:00Z' },
              limits: [
                { kind: 'session', group: 'session', percent: 10, resets_at: '2026-11-29T16:00:00Z', scope: { surface: 'claude_code' } },
                { kind: 'session', group: 'session', percent: 30, resets_at: '2026-11-29T17:00:00Z', scope: {} },
                { kind: 'weekly', group: 'weekly', percent: 40, resets_at: '2026-12-06T00:00:00Z', scope: {} },
                { kind: 'weekly_scoped', group: 'weekly', percent: 25, resets_at: '2026-12-06T00:00:00Z', scope: { model: { display_name: 'Claude Sonnet 4.5' } } },
                { kind: 'weekly_scoped', group: 'weekly', percent: 60, resets_at: '2026-12-06T00:00:00Z', scope: { model: { display_name: 'Claude Opus 4' } } },
              ],
              extra_usage: {
                is_enabled: true,
                utilization: 20,
                used_credits: 1000,
                monthly_limit: 5000,
                resets_at: '2026-12-01T00:00:00Z',
              },
            }),
          };
        }

        // 3. Cursor usage-summary (team limit + desktop GetCurrentPeriodUsage fallback for weekly unified plan)
        if (url.includes('cursor.com/api/usage-summary')) {
          if (String(init.headers?.Authorization || '').includes('cur-desktop-tok')) {
            return { ok: false, status: 401, json: async () => ({ error: 'cookie expired' }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              membershipType: 'pro_plus',
              limitType: 'team',
              individualUsage: { plan: { totalPercentUsed: 32, autoPercentUsed: 18 } },
              teamUsage: { onDemand: { used: 1250, limit: 5000 } },
              billingCycleEnd: '2026-12-01T00:00:00Z',
            }),
          };
        }
        if (url.includes('api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage')) {
          seen.cursorFallbackHit = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              membershipType: 'unified_ultra',
              planUsage: { totalPercentUsed: 40 },
              planInfo: { includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_WEEKLY', includedUsageResetsAt: '2026-12-04T00:00:00Z' },
              isUnlimited: true,
            }),
          };
        }

        // 4. Windsurf GetUserStatus: quota mode vs centi-credit mode
        if (url.includes('GetUserStatus')) {
          const body = JSON.parse(String(init.body || '{}'));
          if (body?.metadata?.apiKey === 'ws-quota-key') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                userStatus: {
                  email: 'ws-quota@dingtu.test',
                  planStatus: {
                    billingStrategy: 'BILLING_STRATEGY_QUOTA',
                    dailyQuotaRemainingPercent: 72,
                    weeklyQuotaRemainingPercent: 58,
                    dailyQuotaResetAtUnix: Math.floor(nowMs / 1000) + 3600,
                    weeklyQuotaResetAtUnix: Math.floor(nowMs / 1000) + 86400 * 4,
                    overageBalanceMicros: 15_500_000,
                    planInfo: { teamsTier: 8, hideDailyQuota: false, hideWeeklyQuota: false },
                  },
                },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              userStatus: {
                email: 'ws-centi@dingtu.test',
                planStatus: {
                  planInfo: { planName: 'Pro', monthlyPromptCredits: 50000, monthlyFlexCreditPurchaseAmount: 20000 },
                  availablePromptCredits: 50000,
                  usedPromptCredits: 12500,
                  availableFlexCredits: 20000,
                  usedFlexCredits: 5000,
                  planEnd: '2026-12-01T00:00:00Z',
                },
              },
            }),
          };
        }

        // 5. Kiro Social refreshToken (returns profileArn) + GetUsageLimits (bonuses[] + expired filter + overage)
        if (url.includes('auth.desktop.kiro.dev/refreshToken')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              accessToken: 'kiro-fresh-tok',
              refreshToken: 'kiro-fresh-ref',
              expiresIn: 3600,
              profileArn: 'arn:aws:codewhisperer:us-east-1:123456:profile/NEWPROF',
            }),
          };
        }
        if (url.includes('codewhisperer.us-east-1.amazonaws.com')) {
          const body = JSON.parse(String(init.body || '{}'));
          seen.kiroProfileArn = body.profileArn || null;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              subscriptionInfo: { subscriptionName: 'KIRO PRO+' },
              nextDateReset: Math.floor(nowMs / 1000) + 86400 * 10,
              usageBreakdownList: [
                {
                  resourceType: 'CREDIT',
                  displayName: 'Prompt Credits',
                  usageLimitWithPrecision: 500,
                  currentUsageWithPrecision: 100,
                  freeTrialInfo: {
                    usageLimitWithPrecision: 50,
                    currentUsageWithPrecision: 10,
                    freeTrialExpiry: Math.floor(nowMs / 1000) + 86400 * 5,
                  },
                  bonuses: [
                    { usageLimit: 100, currentUsage: 20, expiresAt: Math.floor(nowMs / 1000) + 86400 * 2, status: 'ACTIVE' },
                    { usageLimit: 999, currentUsage: 0, daysRemaining: 0, status: 'ACTIVE' },
                    { usageLimit: 888, currentUsage: 0, expiresAt: Math.floor(nowMs / 1000) - 60, status: 'EXPIRED' },
                  ],
                  overageStatus: 'ENABLED',
                  overageCap: 200,
                  currentOverages: 40,
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    // 1) Codex
    mgr.upsertAuthorizedAccount({
      appId: 'codex',
      alias: 'cx-spark',
      email: 'cx-spark@dingtu.test',
      label: 'cx-spark@dingtu.test',
      oauthToken: codexJwtWithAccount,
      source: 'oauth',
    });
    const cxRes = await mgr.refreshQuota({ appId: 'codex', accountId: 'cx-spark' });
    const cx = cxRes.accounts.find(a => a.id === 'cx-spark');
    assert.equal(seen.codexAcctHdr, 'acct-jwt-999', 'Codex must extract ChatGPT-Account-Id fallback from JWT');
    assert.deepEqual(cx.quotas.map(q => [q.id, q.label, q.remainingPct]), [
      ['primary_window', '5h 限额', 80],
      ['secondary_window', '周限额', 65],
      ['code_review', '代码审查', 85],
      ['additional:0:primary', 'GPT 5.3 Codex Spark · 5h', 55],
      ['additional:0:secondary', 'GPT 5.3 Codex Spark · 周', 90],
      ['codex-spend-limit', '月度额度', 75],
    ]);
    assert.deepEqual(cx.credits, [{ type: 'CODEX_CREDITS', amount: '42.5' }]);

    // 2) Claude Code (`limits[]` ignoring surface-scoped + `extra_usage`)
    mgr.upsertAuthorizedAccount({
      appId: 'claude-code',
      alias: 'cc-limits',
      email: 'cc-limits@dingtu.test',
      label: 'cc-limits@dingtu.test',
      oauthToken: 'cc-tok-limits',
      source: 'oauth',
    });
    const ccRes = await mgr.refreshQuota({ appId: 'claude-code', accountId: 'cc-limits' });
    const cc = ccRes.accounts.find(a => a.id === 'cc-limits');
    assert.deepEqual(cc.quotas.map(q => [q.id, q.remainingPct, q.usedText]), [
      ['five_hour', 70, '70% 剩余'],
      ['seven_day', 60, '60% 剩余'],
      ['seven_day_opus', 40, '40% 剩余'],
      ['seven_day_sonnet', 75, '75% 剩余'],
      ['extra_usage', 80, '$10.00/$50.00'],
    ]);

    // 3) Cursor (Team On-Demand + Desktop GetCurrentPeriodUsage fallback with Weekly + Unlimited)
    mgr.upsertAuthorizedAccount({
      appId: 'cursor',
      alias: 'cur-team',
      email: 'cur-team@dingtu.test',
      label: 'cur-team@dingtu.test',
      extraMeta: { sessionCookie: 'user_team::tok' },
      source: 'manual',
    });
    mgr.upsertAuthorizedAccount({
      appId: 'cursor',
      alias: 'cur-weekly',
      email: 'cur-weekly@dingtu.test',
      label: 'cur-weekly@dingtu.test',
      oauthToken: 'cur-desktop-tok',
      source: 'manual',
    });
    const curRes = await mgr.refreshQuota({ appId: 'cursor' });
    const curTeam = curRes.accounts.find(a => a.id === 'cur-team');
    assert.equal(curTeam.plan, 'PRO+');
    assert.deepEqual(curTeam.quotas.map(q => [q.id, q.label, q.remainingPct, q.usedText]), [
      ['cursor-total', 'Total Usage', 68, '68%'],
      ['cursor-auto', 'Auto + Composer', 82, '82%'],
      ['cursor-ondemand', 'Team On-Demand', 75, '$12.50/$50.00'],
    ]);
    const curWeekly = curRes.accounts.find(a => a.id === 'cur-weekly');
    assert.equal(seen.cursorFallbackHit, true);
    assert.equal(curWeekly.plan, 'X ULTRA');
    assert.deepEqual(curWeekly.quotas.map(q => [q.id, q.label, q.remainingPct, q.usedText]), [
      ['cursor-total', 'Weekly Usage', 60, '60%'],
      ['cursor-ondemand', 'On-Demand', 100, '无限'],
    ]);

    // 4) Windsurf (Quota billing strategy vs centi-credit scaling)
    mgr.upsertAuthorizedAccount({ appId: 'windsurf', alias: 'ws-q', email: 'ws-quota@dingtu.test', label: 'ws-quota@dingtu.test', oauthToken: 'ws-quota-key', source: 'manual' });
    mgr.upsertAuthorizedAccount({ appId: 'windsurf', alias: 'ws-c', email: 'ws-centi@dingtu.test', label: 'ws-centi@dingtu.test', oauthToken: 'ws-centi-key', source: 'manual' });
    const wsRes = await mgr.refreshQuota({ appId: 'windsurf' });
    const wsQ = wsRes.accounts.find(a => a.id === 'ws-q');
    assert.equal(wsQ.plan, 'Pro Ultimate');
    assert.deepEqual(wsQ.quotas.map(q => [q.id, q.remainingPct, q.usedText]), [
      ['windsurf-daily', 72, '72%'],
      ['windsurf-weekly', 58, '58%'],
      ['windsurf-overage', 100, '$15.50'],
    ]);
    const wsC = wsRes.accounts.find(a => a.id === 'ws-c');
    assert.deepEqual(wsC.quotas.map(q => [q.id, q.remainingPct, q.usedText]), [
      ['windsurf-prompt', 75, '375/500'],
      ['windsurf-flex', 75, '150/200'],
    ]);

    // 5) Kiro (social refresh persists profileArn + aggregates freeTrialInfo & active bonuses[] + filters expired + overage)
    mgr.upsertAuthorizedAccount({
      appId: 'kiro',
      alias: 'kiro-social',
      email: 'kiro@dingtu.test',
      label: 'kiro@dingtu.test',
      oauthToken: '',
      refreshToken: 'kiro-ref-old',
      tokenExpiry: new Date(nowMs - 10_000).toISOString(),
      extraMeta: { authMethod: 'social', region: 'us-east-1' },
      source: 'oauth',
    });
    const kiroRes = await mgr.refreshQuota({ appId: 'kiro', accountId: 'kiro-social' });
    const kiro = kiroRes.accounts.find(a => a.id === 'kiro-social');
    assert.equal(seen.kiroProfileArn, 'arn:aws:codewhisperer:us-east-1:123456:profile/NEWPROF');
    assert.equal(kiro.plan, 'KIRO PRO+');
    assert.deepEqual(kiro.quotas.map(q => [q.id, q.remainingPct, q.usedText]), [
      ['kiro-credit', 80, '400/500'],
      ['kiro-bonus', 80, '120/150'],
      ['kiro-overage', 80, '160/200'],
    ]);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Per-account isolated Keep-Alive agent lifecycle extends across multi-step non-Antigravity agents (Codex, Claude Code, Claude Web, Kiro)', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-keepalive-multi-'));
  try {
    const nowMs = Date.parse('2026-11-29T12:00:00Z');
    const createdAgents = [];
    const lifecycleEvents = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(true),
      homeDir: path.join(tmp, 'home'),
      appDataDir: path.join(tmp, 'appdata'),
      now: () => nowMs,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      createProxyAgentImpl: (proxyUrl, opts) => {
        const idx = createdAgents.length + 1;
        const agent = {
          idx,
          proxyUrl,
          opts,
          destroyed: false,
          destroy() {
            this.destroyed = true;
            lifecycleEvents.push(`destroy:${idx}`);
          },
        };
        createdAgents.push(agent);
        lifecycleEvents.push(`create:${idx}`);
        return agent;
      },
      fetchImpl: async url => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise(resolve => setTimeout(resolve, 4));
        try {
          if (url.includes('auth.openai.com/oauth/token')) {
            lifecycleEvents.push('codex:refresh');
            return { ok: true, status: 200, json: async () => ({ access_token: 'cx-new', refresh_token: 'cx-ref-2', expires_in: 3600 }) };
          }
          if (url.includes('chatgpt.com/backend-api/wham/usage')) {
            lifecycleEvents.push('codex:usage');
            return { ok: true, status: 200, json: async () => ({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 10, reset_after_seconds: 600 } } }) };
          }
          if (url.includes('console.anthropic.com/v1/oauth/token')) {
            lifecycleEvents.push('cc:refresh');
            return { ok: true, status: 200, json: async () => ({ access_token: 'cc-new', refresh_token: 'cc-ref-2', expires_in: 3600 }) };
          }
          if (url.includes('api.anthropic.com/api/oauth/usage')) {
            lifecycleEvents.push('cc:usage');
            return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 20, resets_at: '2026-11-29T17:00:00Z' } }) };
          }
          if (url.includes('claude.ai/api/bootstrap')) {
            lifecycleEvents.push('cweb:bootstrap');
            return { ok: true, status: 200, json: async () => ({ account: { email_address: 'cweb@dingtu.test' } }) };
          }
          if (url.includes('claude.ai/api/organizations') && !url.includes('/usage')) {
            lifecycleEvents.push('cweb:orgs');
            return { ok: true, status: 200, json: async () => ([{ uuid: 'org-ka', rate_limit_tier: 'default_claude_max_20x' }]) };
          }
          if (url.includes('claude.ai/api/organizations/org-ka/usage')) {
            lifecycleEvents.push('cweb:usage');
            return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 15, resets_at: '2026-11-29T17:00:00Z' } }) };
          }
          if (url.includes('auth.desktop.kiro.dev/refreshToken')) {
            lifecycleEvents.push('kiro:refresh');
            return { ok: true, status: 200, json: async () => ({ accessToken: 'kiro-new', expiresIn: 3600, profileArn: 'arn:test' }) };
          }
          if (url.includes('codewhisperer.us-east-1.amazonaws.com')) {
            lifecycleEvents.push('kiro:usage');
            return { ok: true, status: 200, json: async () => ({ usageBreakdownList: [{ displayName: 'Vibe', usageLimit: 100, currentUsage: 10 }] }) };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        } finally {
          inFlight -= 1;
        }
      },
    });

    mgr.upsertAuthorizedAccount({
      appId: 'codex',
      alias: 'cx-ka',
      email: 'cx@dingtu.test',
      label: 'cx@dingtu.test',
      oauthToken: '',
      refreshToken: 'cx-ref-1',
      tokenExpiry: new Date(nowMs - 1000).toISOString(),
      source: 'oauth',
    });
    mgr.upsertAuthorizedAccount({
      appId: 'claude-code',
      alias: 'cc-ka',
      email: 'cc@dingtu.test',
      label: 'cc@dingtu.test',
      oauthToken: '',
      refreshToken: 'cc-ref-1',
      tokenExpiry: new Date(nowMs - 1000).toISOString(),
      source: 'oauth',
    });
    mgr.upsertAuthorizedAccount({
      appId: 'claude-desktop',
      alias: 'cweb-ka',
      label: '已授权会话',
      extraMeta: { sessionCookie: 'sk-ant-sid01-ka' },
      source: 'isolated-container',
    });
    mgr.upsertAuthorizedAccount({
      appId: 'kiro',
      alias: 'kiro-ka',
      email: 'kiro@dingtu.test',
      label: 'kiro@dingtu.test',
      oauthToken: '',
      refreshToken: 'kiro-ref-1',
      tokenExpiry: new Date(nowMs - 1000).toISOString(),
      extraMeta: { authMethod: 'social', region: 'us-east-1' },
      source: 'oauth',
    });

    const res = await mgr.refreshQuota();
    assert.equal(res.refreshedCount, 4);
    assert.equal(maxInFlight, 1, 'Multi-agent refresh must stay strictly serial');
    assert.equal(createdAgents.length, 4, 'Each multi-step account must receive 1 isolated Keep-Alive agent');
    assert.ok(createdAgents.every(a => a.proxyUrl === 'http://127.0.0.1:17899' && a.opts?.maxSockets === 2 && a.opts?.maxFreeSockets === 1 && a.destroyed));
    assert.equal(res.accounts.find(a => a.id === 'cweb-ka').plan, 'MAX');
    assert.deepEqual(lifecycleEvents, [
      'create:1', 'codex:refresh', 'codex:usage', 'destroy:1',
      'create:2', 'cc:refresh', 'cc:usage', 'destroy:2',
      'create:3', 'cweb:bootstrap', 'cweb:orgs', 'cweb:usage', 'destroy:3',
      'create:4', 'kiro:refresh', 'kiro:usage', 'destroy:4',
    ]);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('M2: macOS Claude Code switchAccount backs up Keychain, writes updated claudeAiOauth via /usr/bin/security preserving mcpOAuth, and falls back to file on Keychain write failure', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-m2-switch-'));
  try {
    const homeDir = path.join(tmp, 'home');
    mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'old-mac@dingtu.test', accountUuid: 'old-uuid' },
      theme: 'dark',
    }));

    let keychainJson = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-old-mac',
        refreshToken: 'sk-ant-ort01-old-mac',
        expiresAt: Date.now() + 3600_000,
        subscriptionType: 'pro',
      },
      mcpOAuth: { serverA: { token: 'keep-me-intact' } },
    });
    let failWrites = false;
    const secCalls = [];
    const execMacKeychain = (bin, args, opts) => {
      secCalls.push({ bin, args, opts });
      assert.equal(bin, '/usr/bin/security');
      assert.equal(opts.shell, false);
      if (args[0] === 'find-generic-password') {
        if (!keychainJson) throw new Error('errSecItemNotFound');
        return keychainJson;
      }
      if (args[0] === 'add-generic-password') {
        if (failWrites) throw new Error('errSecAuthFailed');
        const wIdx = args.indexOf('-w');
        keychainJson = args[wIdx + 1];
        return '';
      }
      throw new Error(`unexpected security op: ${args[0]}`);
    };

    const mgr = createWorkbenchAccountManager({
      platform: 'macos',
      homeDir,
      appDataDir: path.join(tmp, 'appsupport'),
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: fakeSafeStorage(),
      environmentModeProvider: () => 'own_network',
      execMacKeychain,
      launcher: { inspect: async () => ({ status: 'installed', path: '/usr/local/bin/claude' }) },
    });

    // 1. Import active macOS Keychain account first, then switch to target -> backs up previous Keychain snapshot in vault,
    //    writes updated claudeAiOauth preserving mcpOAuth AND ~/.claude.json, and can switch cleanly back!
    const imported = await mgr.importLocal({ appId: 'claude-code', silent: true });
    const oldMacAcct = imported.accounts.find(a => a.appId === 'claude-code' && a.email === 'old-mac@dingtu.test');
    assert.ok(oldMacAcct, 'active macOS Keychain account must be imported');

    mgr.upsertAuthorizedAccount({
      appId: 'claude-code',
      alias: 'cc-mac-new',
      email: 'new-mac@dingtu.test',
      label: 'new-mac@dingtu.test',
      plan: 'MAX',
      oauthToken: 'sk-ant-oat01-new-mac',
      refreshToken: 'sk-ant-ort01-new-mac',
      tokenExpiry: new Date(Date.now() + 7200_000).toISOString(),
      source: 'oauth',
      extraMeta: { accountUuid: 'new-uuid-2', orgName: 'Mac Org' },
    });

    const sw1 = await mgr.switchAccount({ appId: 'claude-code', accountId: 'cc-mac-new' });
    assert.equal(sw1.switchedLocalFile, true);
    const updatedKeychain = JSON.parse(keychainJson);
    assert.equal(updatedKeychain.claudeAiOauth.accessToken, 'sk-ant-oat01-new-mac');
    assert.equal(updatedKeychain.claudeAiOauth.refreshToken, 'sk-ant-ort01-new-mac');
    assert.deepEqual(updatedKeychain.mcpOAuth, { serverA: { token: 'keep-me-intact' } }, 'must preserve unrelated Keychain fields like mcpOAuth');
    const claudeMeta = JSON.parse(readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.equal(claudeMeta.oauthAccount.emailAddress, 'new-mac@dingtu.test');
    assert.equal(claudeMeta.theme, 'dark');

    // Switch BACK to oldMacAcct -> restores backed-up Keychain credentials cleanly while preserving mcpOAuth!
    const swBack = await mgr.switchAccount({ appId: 'claude-code', accountId: oldMacAcct.id });
    assert.equal(swBack.switchedLocalFile, true);
    const restoredKeychain = JSON.parse(keychainJson);
    assert.equal(restoredKeychain.claudeAiOauth.accessToken, 'sk-ant-oat01-old-mac');
    assert.deepEqual(restoredKeychain.mcpOAuth, { serverA: { token: 'keep-me-intact' } });
    const restoredMeta = JSON.parse(readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.equal(restoredMeta.oauthAccount.emailAddress, 'old-mac@dingtu.test');

    // 2. If Keychain write fails (e.g. locked keychain), falls back gracefully to ~/.claude/.credentials.json
    failWrites = true;
    mgr.upsertAuthorizedAccount({
      appId: 'claude-code',
      alias: 'cc-mac-fallback',
      email: 'fallback-mac@dingtu.test',
      label: 'fallback-mac@dingtu.test',
      plan: 'PRO',
      oauthToken: 'sk-ant-oat01-fallback-mac',
      refreshToken: 'sk-ant-ort01-fallback-mac',
      source: 'oauth',
    });
    const sw2 = await mgr.switchAccount({ appId: 'claude-code', accountId: 'cc-mac-fallback' });
    assert.equal(sw2.switchedLocalFile, true);
    const fallbackFile = JSON.parse(readFileSync(path.join(homeDir, '.claude', '.credentials.json'), 'utf8'));
    assert.equal(fallbackFile.claudeAiOauth.accessToken, 'sk-ant-oat01-fallback-mac');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('refreshQuota loadCodeAssist=200 + retrieveUserQuotaSummary=403 VALIDATION_REQUIRED marks URL fresh for <45s 0ms openVerification and re-probes cleanly once stale', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-verify-summary403-'));
  try {
    let fakeNow = Date.parse('2026-11-30T15:00:00Z');
    let summarySeq = 0;
    const seenUrls = [];
    const browserOpens = [];
    const ss = fakeSafeStorage();
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: path.join(tmp, 'vault.bin'),
      safeStorage: ss,
      now: () => fakeNow,
      environmentModeProvider: () => 'own_network',
      verifyProfileRootDir: path.join(tmp, 'verify-profiles'),
      openVerificationBrowser: async opts => {
        browserOpens.push(opts);
        return { browser: 'chrome', proxied: true, fallback: false, close() {} };
      },
      fetchImpl: async url => {
        seenUrls.push(url);
        if (url.startsWith('https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ cloudaicompanionProject: 'proj-403', currentTier: { id: 'free-tier' } }),
          };
        }
        if (url.startsWith('https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary')) {
          summarySeq += 1;
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({
              error: {
                code: 403,
                message: 'Verify your account to continue.',
                details: [{
                  reason: 'VALIDATION_REQUIRED',
                  metadata: {
                    validation_url: `https://accounts.google.com/v3/signin/continue?plt=summary-seq-${summarySeq}`,
                  },
                }],
              },
            }),
          };
        }
        if (url.startsWith('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
        }
        throw new Error(`Must NOT poll secondary endpoints on definitive summary 403: ${url}`);
      },
    });

    mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'ag-sum-403',
      email: 'sum403@dingtu.test',
      label: 'sum403@dingtu.test',
      oauthToken: 'ag-tok-sum403',
      refreshToken: '1//0g-refresh-sum403',
      tokenExpiry: new Date(fakeNow + 3600_000).toISOString(),
      source: 'oauth',
    });

    // 1. refreshQuota detects VALIDATION_REQUIRED via loadCodeAssist=200 + retrieveUserQuotaSummary=403
    const refreshed = await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-sum-403' });
    assert.equal(refreshed.accounts[0].status, 'verification_required');
    assert.equal(refreshed.accounts[0].verificationUrl, 'https://accounts.google.com/v3/signin/continue?plt=summary-seq-1');
    const callsAfterRefresh = seenUrls.length;

    // 2. Clicking Verify 3 seconds later skips network probes and opens immediately in 0ms!
    fakeNow += 3_000;
    const fastRes = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-sum-403' });
    assert.equal(fastRes.opened, true);
    assert.equal(fastRes.source, 'fresh_cache');
    assert.equal(fastRes.url, 'https://accounts.google.com/v3/signin/continue?plt=summary-seq-1');
    assert.equal(seenUrls.length, callsAfterRefresh, 'openVerification within 45s must not repeat network probe');

    // 3. Another refreshQuota + waiting 46s (>45s window) expires freshness and triggers live single-endpoint
    //    loadCodeAssist=200 + retrieveUserQuotaSummary=403 probe to mint summary-seq-3!
    await mgr.refreshQuota({ appId: 'antigravity', accountId: 'ag-sum-403' });
    fakeNow += 46_000;
    const staleBeforeCount = seenUrls.length;
    const liveRes = await mgr.openVerification({ appId: 'antigravity', accountId: 'ag-sum-403' });
    assert.equal(liveRes.opened, true);
    assert.equal(liveRes.source, 'live_probe');
    assert.equal(liveRes.url, 'https://accounts.google.com/v3/signin/continue?plt=summary-seq-3');
    assert.deepEqual(seenUrls.slice(staleBeforeCount), [
      'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
    ]);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('Layer 1/2 Google Verify: lock-free Preferences & state detection, ServiceLogin length fallback, OAuth verifyProfileKey continuity, orphan cleanup, composer setting, and autoRefreshTarget', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-verify-two-layer-'));
  try {
    const ss = fakeSafeStorage();
    const vaultPath = path.join(tmp, 'accounts.bin');
    const verifyRoot = path.join(tmp, 'verify-profiles');
    mkdirSync(verifyRoot, { recursive: true });

    // 1. Lock-free detectProfileGoogleWebSession never touches Network/Cookies SQLite
    const coldDir = path.join(verifyRoot, 'aaaaaaaaaaaaaaaaaaaaaaaa');
    mkdirSync(path.join(coldDir, 'Default', 'Network'), { recursive: true });
    writeFileSync(path.join(coldDir, 'Default', 'Preferences'), JSON.stringify({ account_info: [] }));
    writeFileSync(path.join(coldDir, 'Default', 'Network', 'Cookies'), 'LOCKED_OR_GARBAGE_SQLITE');
    assert.equal(detectProfileGoogleWebSession(coldDir), false);

    const prefsDir = path.join(verifyRoot, 'bbbbbbbbbbbbbbbbbbbbbbbb');
    mkdirSync(path.join(prefsDir, 'Default'), { recursive: true });
    writeFileSync(path.join(prefsDir, 'Default', 'Preferences'), JSON.stringify({ account_info: [{ email: 'ok@gmail.com' }] }));
    assert.equal(detectProfileGoogleWebSession(prefsDir), true);

    const dictDir = path.join(verifyRoot, 'cccccccccccccccccccccccc');
    mkdirSync(path.join(dictDir, 'Default'), { recursive: true });
    writeFileSync(path.join(dictDir, 'Default', 'Preferences'), JSON.stringify({ signin: { web_signin_accounts_start_time_dict: { '1': '1700' } } }));
    assert.equal(detectProfileGoogleWebSession(dictDir), true);

    const stateDir = path.join(verifyRoot, 'dddddddddddddddddddddddd');
    assert.equal(writeProfileGoogleWebSessionState(stateDir, { nowIso: '2026-12-01T00:00:00.000Z' }), true);
    const writtenState = JSON.parse(readFileSync(path.join(stateDir, VERIFY_PROFILE_STATE_FILE), 'utf8'));
    assert.deepEqual(writtenState, { version: 1, googleWebSessionObservedAt: '2026-12-01T00:00:00.000Z' });
    assert.equal(detectProfileGoogleWebSession(stateDir), true);

    // 2. buildVerificationLaunchUrl wrapping & 2048-char graceful downgrade
    const shortVerify = 'https://accounts.google.com/v3/signin/continue?plt=tok123&continue=https%3A%2F%2Fantigravity.google%2F';
    const wrapped = buildVerificationLaunchUrl(shortVerify, { hasGoogleWebSession: false, email: 'alice@gmail.com' });
    assert.equal(wrapped.preAuthWrapped, true);
    assert.ok(wrapped.url.startsWith('https://accounts.google.com/ServiceLogin?continue='));
    assert.ok(wrapped.url.includes('&Email=alice%40gmail.com'));
    assert.equal(buildVerificationLaunchUrl(shortVerify, { hasGoogleWebSession: true, email: 'alice@gmail.com' }).preAuthWrapped, false);
    assert.equal(buildVerificationLaunchUrl('https://goo.gle/ag-verify', { hasGoogleWebSession: false, email: 'alice@gmail.com' }).preAuthWrapped, false);
    assert.equal(buildVerificationLaunchUrl('https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fantigravity.google%2F', { hasGoogleWebSession: false }).preAuthWrapped, false);

    // Long URL where adding &Email= exceeds 2048 -> strips Email cleanly; over 2048 even without Email -> raw target
    const longPlt = 'a'.repeat(1910);
    const borderUrl = `https://accounts.google.com/v3/signin/continue?plt=${longPlt}`;
    const downgraded = buildVerificationLaunchUrl(borderUrl, { hasGoogleWebSession: false, email: 'very-long-address@example.com' });
    assert.equal(downgraded.preAuthWrapped, true);
    assert.ok(!downgraded.url.includes('&Email='));
    assert.ok(downgraded.url.length <= 2048);

    const tooLongForWrap = `https://accounts.google.com/v3/signin/continue?plt=${'b'.repeat(1960)}`;
    const fallbackRaw = buildVerificationLaunchUrl(tooLongForWrap, { hasGoogleWebSession: false, email: 'a@b.com' });
    assert.equal(fallbackRaw.preAuthWrapped, false);
    assert.equal(fallbackRaw.url, tooLongForWrap);

    // 3. resolveOAuthProfile, verifyProfileKey binding/merge override, orphan dir cleanup, settings, autoRefreshTarget
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: vaultPath,
      safeStorage: ss,
      verifyProfileRootDir: verifyRoot,
    });

    const newOauthProf = mgr.resolveOAuthProfile({ appId: 'antigravity', alias: 'ag-new' });
    assert.ok(VERIFY_PROFILE_KEY_PATTERN.test(newOauthProf.key));
    assert.equal(newOauthProf.isExistingAccount, false);

    mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'ag-new',
      email: 'persist@gmail.com',
      oauthToken: 'tok-1',
      refreshToken: '1//0g-1',
      status: 'ready',
      verifyProfileKey: newOauthProf.key,
    });
    const existingProf = mgr.resolveOAuthProfile({ appId: 'antigravity', alias: 'ag-new' });
    assert.equal(existingProf.isExistingAccount, true);
    assert.equal(existingProf.key, newOauthProf.key);
    assert.equal(mgr.getVerifyProfileDir({ appId: 'antigravity', alias: 'ag-new' }), newOauthProf.dir);

    // Reauth merging by email switches binding to newer verifyProfileKey
    const newerKey = '111122223333444455556666';
    const newerDir = path.join(verifyRoot, newerKey);
    mkdirSync(newerDir, { recursive: true });
    writeFileSync(path.join(newerDir, 'marker.txt'), 'ok');
    mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'ag-reauth-slot',
      email: 'persist@gmail.com',
      oauthToken: 'tok-2',
      refreshToken: '1//0g-2',
      status: 'ready',
      verifyProfileKey: newerKey,
    });
    assert.equal(mgr.getVerifyProfileDir({ appId: 'antigravity', alias: 'ag-new' }), newerDir);

    // Share check: if another account shares newerKey, removing one does NOT delete newerDir; removing last cleans it
    mgr.add({ appId: 'gemini-cli', alias: 'gc-share', email: 'gc@gmail.com' });
    mgr.upsertAuthorizedAccount({
      appId: 'gemini-cli',
      alias: 'gc-share',
      email: 'gc@gmail.com',
      status: 'ready',
      verifyProfileKey: newerKey,
    });
    mgr.remove({ appId: 'antigravity', accountId: 'ag-new' });
    assert.equal(existsSync(newerDir), true, 'Shared verify profile dir must not be deleted while still referenced');
    mgr.batchRemove({ appId: 'gemini-cli', accountIds: ['gc-share'] });
    assert.equal(existsSync(newerDir), false, 'Orphan verify profile dir must be removed once last owner is deleted');

    // Settings default & persistence + getAutoRefreshTarget/getLastQuotaRefreshAt
    assert.equal(mgr.settingsGet().antigravityComposerCapsule, false);
    assert.equal(mgr.settingsGet().codexComposerCapsule, false);
    assert.equal(mgr.settingsGet().floatingQuotaCard, false);
    const updatedSet = mgr.settingsUpdate({
      antigravityComposerCapsule: true,
      codexComposerCapsule: true,
      floatingQuotaCard: true,
      autoRefreshMinutes: 5,
    });
    assert.equal(updatedSet.antigravityComposerCapsule, true);
    assert.equal(updatedSet.codexComposerCapsule, true);
    assert.equal(updatedSet.floatingQuotaCard, true);
    assert.equal(updatedSet.autoRefreshMinutes, 5);
    mgr.add({ appId: 'codex', alias: 'cx-1', email: 'cx@dingtu.test' });
    assert.deepEqual(mgr.getAutoRefreshTarget(), { appId: 'codex', accountId: 'cx-1' });
    assert.equal(mgr.getLastQuotaRefreshAt(), 0);
    assert.equal(mgr.isQuotaRefreshInFlight(), false);

    // Canonical appId maps antigravity-cli to antigravity
    mgr.add({ appId: 'antigravity-cli', alias: 'ag-cli-alias', email: 'ag-cli@dingtu.test' });
    const agListAfterCli = mgr.list('antigravity');
    assert.equal(agListAfterCli.accounts.some(a => a.id === 'ag-cli-alias'), true);

    // Account recycle bin: soft-delete -> recycleList -> recycleRestore -> remove again -> recyclePurge
    const removedRes = mgr.remove({ appId: 'antigravity', accountId: 'ag-cli-alias' });
    assert.equal(removedRes.removed, true);
    const recList1 = mgr.recycleList({ appId: 'antigravity' });
    assert.equal(recList1.items.some(item => item.originalId === 'ag-cli-alias' && item.email === 'ag-cli@dingtu.test'), true);
    const deletedEntry = recList1.items.find(item => item.originalId === 'ag-cli-alias');
    const restored = mgr.recycleRestore({ deletedId: deletedEntry.deletedId });
    assert.equal(restored.restored, true);
    assert.equal(restored.account.email, 'ag-cli@dingtu.test');
    assert.equal(mgr.recycleList({ appId: 'antigravity' }).items.some(item => item.deletedId === deletedEntry.deletedId), false);

    mgr.remove({ appId: 'antigravity', accountId: restored.account.id });
    const recList2 = mgr.recycleList({ appId: 'antigravity' });
    const delId2 = recList2.items.find(item => item.email === 'ag-cli@dingtu.test')?.deletedId;
    assert.ok(delId2);
    const purgedOne = mgr.recyclePurge({ deletedId: delId2, appId: 'antigravity' });
    assert.equal(purgedOne.purgedCount, 1);
    assert.equal(purgedOne.items.some(item => item.deletedId === delId2), false);

    // Codex pre-switch refreshes expired access token + verifies auth.json disk readback
    let refreshTokenCalls = 0;
    const codexMgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir: tmp,
      appDataDir: tmp,
      filePath: path.join(tmp, 'vault-codex.enc'),
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      now: () => 1795326000000,
      fetchImpl: async url => {
        if (String(url).includes('oauth/token')) {
          refreshTokenCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: makeJwt({ exp: 1795329600, email: 'expired-cx@dingtu.test' }),
              refresh_token: 'rt-codex-fresh',
              id_token: makeJwt({ exp: 1795329600, email: 'expired-cx@dingtu.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-cx-1' } }),
              expires_in: 3600,
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });
    const expiredAccess = makeJwt({ exp: Math.floor(1795326000000 / 1000) - 600, email: 'expired-cx@dingtu.test' });
    const expiredId = makeJwt({ exp: Math.floor(1795326000000 / 1000) - 600, email: 'expired-cx@dingtu.test', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-cx-1' } });
    codexMgr.upsertAuthorizedAccount({
      appId: 'codex',
      alias: 'cx-expired',
      email: 'expired-cx@dingtu.test',
      oauthToken: expiredAccess,
      refreshToken: 'rt-codex-old',
      idToken: expiredId,
      accountId: 'acct-cx-1',
      tokenExpiry: new Date(1795325000000).toISOString(),
      status: 'ready',
    });
    const switchedCx = await codexMgr.switchAccount({ appId: 'codex', accountId: 'cx-expired' });
    assert.equal(switchedCx.activeAccountId, 'cx-expired');
    assert.equal(refreshTokenCalls, 1);
    const codexAuthDisk = JSON.parse(readFileSync(path.join(tmp, '.codex', 'auth.json'), 'utf8'));
    assert.equal(codexAuthDisk.tokens.refresh_token, 'rt-codex-fresh');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('v1.55 governance & isolation: jitter bounds, verify circuit-breaker, activeAppId priority, deviceIdentity vault sync, and gemini-cli old:[]', async () => {
  // 1. ±15% jitter bounds
  assert.equal(computeJitteredRefreshIntervalMs(0), 0);
  assert.equal(computeJitteredRefreshIntervalMs(10, () => 0), Math.round(10 * 60_000 * 0.85));
  assert.equal(computeJitteredRefreshIntervalMs(10, () => 1), Math.round(10 * 60_000 * 1.15));
  const midJitter = computeJitteredRefreshIntervalMs(5, () => 0.5);
  assert.ok(midJitter >= Math.round(5 * 60_000 * 0.85) && midJitter <= Math.round(5 * 60_000 * 1.15));

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-v155-acct-'));
  try {
    const ss = fakeSafeStorage(true);
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    mkdirSync(path.join(appDataDir, 'Antigravity', 'User', 'globalStorage'), { recursive: true });
    writeFileSync(path.join(appDataDir, 'Antigravity', 'User', 'globalStorage', 'storage.json'), JSON.stringify({
      theme: 'dark',
      customFlag: true,
    }, null, 2));

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    });

    // 2. activeAppId prioritization & verification_required hard circuit-breaker
    mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'ag-v',
      email: 'agv@dingtu.test',
      oauthToken: 'at-agv',
      refreshToken: '1//0agv',
      status: 'verification_required',
    });
    mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'ag-2',
      email: 'ag2@dingtu.test',
      oauthToken: 'at-ag2',
      refreshToken: '1//0ag2',
      status: 'ready',
    });
    mgr.add({ appId: 'codex', alias: 'cx-ready', email: 'cx@dingtu.test' });
    writeFileSync(path.join(appDataDir, 'Antigravity', 'Preferences'), JSON.stringify({ theme: 'light', nested: { ok: 1 } }));
    // Even if activeByApp points to ag-v (verification_required), getActiveAccountTarget & getAutoRefreshTarget must hard-exclude it!
    await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-v' });
    assert.equal(mgr.getActiveAccountTarget('antigravity'), null);
    assert.deepEqual(mgr.getAutoRefreshTarget(), { appId: 'codex', accountId: 'cx-ready' });

    // Switch antigravity active slot to ag-2 (ready), then toggle activeAppId between codex and antigravity
    await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-2' });
    assert.deepEqual(mgr.getActiveAccountTarget('antigravity'), { appId: 'antigravity', accountId: 'ag-2' });
    mgr.settingsUpdate({ activeAppId: 'codex' });
    assert.deepEqual(mgr.getAutoRefreshTarget(), { appId: 'codex', accountId: 'cx-ready' });
    mgr.settingsUpdate({ activeAppId: 'antigravity' });
    assert.deepEqual(mgr.getAutoRefreshTarget(), { appId: 'antigravity', accountId: 'ag-2' });

    // 3. Per-account deviceIdentity persists across reload and syncs installation_id / machineid / storage.json / Preferences media salt on switch
    const readIdsFromDisk = () => ({
      installationId: readFileSync(path.join(homeDir, '.gemini', 'antigravity', 'installation_id'), 'utf8').trim(),
      machineid: readFileSync(path.join(appDataDir, 'Antigravity', 'machineid'), 'utf8').trim(),
      storage: JSON.parse(readFileSync(path.join(appDataDir, 'Antigravity', 'User', 'globalStorage', 'storage.json'), 'utf8')),
      prefs: JSON.parse(readFileSync(path.join(appDataDir, 'Antigravity', 'Preferences'), 'utf8')),
    });
    const idsAg2First = readIdsFromDisk();
    assert.equal(idsAg2First.storage.theme, 'dark');
    assert.equal(idsAg2First.storage.customFlag, true);
    assert.equal(idsAg2First.storage['telemetry.devDeviceId'], idsAg2First.machineid);
    assert.match(idsAg2First.prefs?.electron?.media?.device_id_salt || '', /^[0-9A-F]{32}$/);

    await mgr.switchAccount({ appId: 'antigravity', accountId: 'ag-v' });
    const idsAgV = readIdsFromDisk();
    assert.notEqual(idsAgV.installationId, idsAg2First.installationId);
    assert.notEqual(idsAgV.storage['telemetry.machineId'], idsAg2First.storage['telemetry.machineId']);
    assert.notEqual(idsAgV.prefs?.electron?.media?.device_id_salt, idsAg2First.prefs?.electron?.media?.device_id_salt);
    assert.deepEqual(idsAgV.prefs?.nested, { ok: 1 });

    // Legacy 5-field deviceIdentity seamlessly backfills deterministic 32-char mediaDeviceIdSalt
    const legacyNorm = normalizeDeviceIdentity({
      installationId: idsAgV.installationId,
      machineId: idsAgV.storage['telemetry.machineId'],
      macMachineId: idsAgV.storage['telemetry.macMachineId'],
      devDeviceId: idsAgV.machineid,
      sqmId: idsAgV.storage['telemetry.sqmId'],
    });
    assert.match(legacyNorm?.mediaDeviceIdSalt || '', /^[0-9A-F]{32}$/);

    // Reload manager from encrypted vault and switch back to ag-2 -> must restore exact original deviceIdentity!
    const mgrReloaded = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    });
    assert.equal(mgrReloaded.settingsGet().activeAppId, 'antigravity');
    await mgrReloaded.switchAccount({ appId: 'antigravity', accountId: 'ag-2' });
    const idsAg2Restored = readIdsFromDisk();
    assert.deepEqual(idsAg2Restored, idsAg2First);

    // 4. gemini-cli switch ALWAYS forces google_accounts.json old: [] (both email and snapshot paths)
    const gemDir = path.join(homeDir, '.gemini');
    mkdirSync(gemDir, { recursive: true });
    writeFileSync(path.join(gemDir, 'google_accounts.json'), JSON.stringify({
      active: 'prev@example.com',
      old: ['stale-1@example.com', 'stale-2@example.com'],
    }, null, 2));
    mgrReloaded.upsertAuthorizedAccount({
      appId: 'gemini-cli',
      alias: 'gem-clean',
      email: 'gem-clean@dingtu.test',
      oauthToken: 'gem-at-1',
      refreshToken: '1//0gemclean',
    });
    await mgrReloaded.switchAccount({ appId: 'gemini-cli', accountId: 'gem-clean' });
    const gemAcctAfter = JSON.parse(readFileSync(path.join(gemDir, 'google_accounts.json'), 'utf8'));
    assert.equal(gemAcctAfter.active, 'gem-clean@dingtu.test');
    assert.deepEqual(gemAcctAfter.old, []);

    // Direct helper smoke check
    const rawId = generateDeviceIdentity();
    assert.ok(normalizeDeviceIdentity(rawId));
    assert.match(rawId.mediaDeviceIdSalt, /^[0-9A-F]{32}$/);
    syncAntigravityDeviceIdentity(rawId, { platform: 'windows', homeDir, appDataDir });
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('v1.56 §45.4 sticky primary allocation, platform-family balancing, strictExitDensityCap, standby failover, and cross-email alias overwrite guard', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-v156-acct-'));
  const homeDir = path.join(tmp, 'home');
  const appDataDir = path.join(tmp, 'appdata');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  let clock = 1_700_000_000_000;

  try {
    const ss = fakeSafeStorage(true);
    const scheduler = createExitPoolScheduler({ now: () => clock });
    const allocP1 = '11111111-1111-4111-8111-111111111111';
    const allocP2 = '22222222-2222-4222-8222-222222222222';
    const allocS1 = '33333333-3333-4333-8333-333333333333';
    scheduler.updateExitPool([
      {
        allocationId: allocP1,
        lineId: 'line-p1',
        outboundTag: 'noya-exit-1',
        localPort: 17901,
        role: 'primary',
        isDefault: true,
        priority: 1,
        countryCode: 'US',
        regionLabel: 'US-West',
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        egressIpMasked: '203.0.113.*',
        health: 'healthy',
      },
      {
        allocationId: allocP2,
        lineId: 'line-p2',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'primary',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'JP-Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        health: 'healthy',
      },
      {
        allocationId: allocS1,
        lineId: 'line-s1',
        outboundTag: 'noya-exit-3',
        localPort: 17903,
        role: 'standby',
        isDefault: false,
        priority: 3,
        countryCode: 'US',
        regionLabel: 'US-East',
        timezone: 'America/New_York',
        locale: 'en-US',
        egressIpMasked: '192.0.2.*',
        health: 'healthy',
      },
    ]);

    const seenRoutes = [];
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async (url, init) => {
        seenRoutes.push({ url: String(url), proxy: init?.proxy || null });
        return { ok: true, status: 200, json: async () => ({ quotas: [] }) };
      },
    });

    // 1. Google platform family (antigravity + gemini-cli) balances across allocP1 and allocP2 ONLY (never standby allocS1)
    const a1 = mgr.add({ appId: 'antigravity', alias: 'main', email: 'alice@example.com' });
    // Coordinator cross-email alias overwrite guard: same alias 'main' with DIFFERENT email must allocate fresh slot!
    const a2 = mgr.add({ appId: 'antigravity', alias: 'main', email: 'bob@example.com' });
    assert.equal(a1.id, 'main');
    assert.notEqual(a2.id, 'main');
    const allAg = mgr.list('antigravity').accounts;
    assert.equal(allAg.length, 2);
    assert.equal(allAg.find(x => x.id === 'main').email, 'alice@example.com');
    assert.equal(allAg.find(x => x.id === a2.id).email, 'bob@example.com');

    // Same-email upsertAuthorizedAccount updates alice without duplicating, while different email on 'main' allocates fresh slot
    const a1Updated = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'main',
      email: 'alice@example.com',
      oauthToken: 'at-alice',
      refreshToken: '1//alice',
    });
    assert.equal(a1Updated.id, 'main');
    const a3 = mgr.upsertAuthorizedAccount({
      appId: 'antigravity',
      alias: 'main',
      email: 'carol@example.com',
      oauthToken: 'at-carol',
      refreshToken: '1//carol',
    });
    assert.notEqual(a3.id, 'main');
    assert.equal(mgr.list('antigravity').accounts.length, 3);

    // Sticky lowest-density assignment within Google family (antigravity + gemini-cli):
    const r1 = mgr.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id });
    const r2 = mgr.resolveAccountExitRoute({ appId: 'antigravity', accountId: a2.id });
    const gem1 = mgr.add({ appId: 'gemini-cli', alias: 'gem1', email: 'gem1@example.com' });
    const rGem = mgr.resolveAccountExitRoute({ appId: 'gemini-cli', accountId: gem1.id });
    assert.notEqual(r1.activeAllocationId, r2.activeAllocationId);
    assert.notEqual(r1.activeAllocationId, allocS1);
    assert.notEqual(r2.activeAllocationId, allocS1);
    assert.notEqual(rGem.activeAllocationId, allocS1);

    // Manual setExitBinding pins to primary and persists across reload; rejects standby
    assert.throws(() => mgr.setExitBinding({ appId: 'antigravity', accountId: a1.id, allocationId: allocS1 }), { code: 'EXIT_BINDING_INVALID' });
    mgr.setExitBinding({ appId: 'antigravity', accountId: a1.id, allocationId: allocP1 });
    mgr.setExitBinding({ appId: 'antigravity', accountId: a2.id, allocationId: allocP1 });
    mgr.setExitBinding({ appId: 'antigravity', accountId: a3.id, allocationId: allocP1 });
    mgr.setExitBinding({ appId: 'gemini-cli', accountId: gem1.id, allocationId: allocP2 });
    // Now allocP1 has 3 Google-family accounts -> densityWarning is true
    const poolStatus = mgr.getExitPoolStatus();
    assert.equal(poolStatus.mode, 'multi_exit');
    assert.equal(poolStatus.exits.find(x => x.allocationId === allocP1)?.familyCounts?.google, 3);

    const mgrReloaded = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ quotas: [] }) }),
    });
    assert.equal(mgrReloaded.list('antigravity').accounts.find(x => x.id === a1.id).boundAllocationId, allocP1);

    // 2. strictExitDensityCap blocks adding/importing a 4th Google account when all primaries have >= 3
    const g2 = mgrReloaded.add({ appId: 'gemini-cli', alias: 'gem2', email: 'gem2@example.com' });
    const g3 = mgrReloaded.add({ appId: 'gemini-cli', alias: 'gem3', email: 'gem3@example.com' });
    assert.equal(mgrReloaded.resolveAccountExitRoute({ appId: 'gemini-cli', accountId: g2.id }).activeAllocationId, allocP2);
    assert.equal(mgrReloaded.resolveAccountExitRoute({ appId: 'gemini-cli', accountId: g3.id }).activeAllocationId, allocP2);
    mgrReloaded.settingsUpdate({ strictExitDensityCap: true });
    await assert.rejects(
      mgrReloaded.importToken({ appId: 'antigravity', alias: 'ag4', token: '1//0ag4token' }),
      { code: 'EXIT_DENSITY_CAP_REACHED' },
    );

    // 3. Transport failure 60s×3 fails over to standby, while AI upstream 401/403/429/503 No capacity never triggers failover
    const p1Route = mgrReloaded.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id });
    for (const ignoredErr of [
      { status: 401, message: 'invalid_grant' },
      { status: 403, code: 'VALIDATION_REQUIRED', message: 'VERIFY' },
      { status: 429, message: 'rate limit' },
      { status: 503, message: 'No capacity available for model' },
    ]) {
      scheduler.recordTransportResult(p1Route.activeAllocationId, { ok: false, error: ignoredErr });
    }
    assert.equal(mgrReloaded.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id }).failoverActive, false);

    for (let i = 0; i < 3; i += 1) {
      clock += 5_000;
      scheduler.recordTransportResult(p1Route.activeAllocationId, { ok: false, error: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } });
    }
    const failedOverRoute = mgrReloaded.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id });
    assert.equal(failedOverRoute.failoverActive, true);
    assert.equal(failedOverRoute.activeAllocationId, allocS1);
    assert.equal(failedOverRoute.proxyUrl, 'http://127.0.0.1:17903');
    assert.equal(failedOverRoute.exitGeo.countryCode, 'US');
    // Persisted boundAllocationId on a1 remains allocP1
    assert.equal(mgrReloaded.list('antigravity').accounts.find(x => x.id === a1.id).boundAllocationId, allocP1);

    // 4. Primary unhealthy with NO healthy standby uses Tier 2 sibling healthy primary (allocP2),
    // and only fails closed (PRIMARY_EXIT_UNAVAILABLE) when ALL primaries & standbys are unhealthy
    scheduler.updateExitPool([
      {
        allocationId: allocP1,
        lineId: 'line-p1',
        outboundTag: 'noya-exit-1',
        localPort: 17901,
        role: 'primary',
        isDefault: true,
        priority: 1,
        countryCode: 'US',
        regionLabel: 'US-West',
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        egressIpMasked: '203.0.113.*',
        health: 'unhealthy',
      },
      {
        allocationId: allocP2,
        lineId: 'line-p2',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'primary',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'JP-Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        health: 'healthy',
      },
      {
        allocationId: allocS1,
        lineId: 'line-s1',
        outboundTag: 'noya-exit-3',
        localPort: 17903,
        role: 'standby',
        isDefault: false,
        priority: 3,
        countryCode: 'US',
        regionLabel: 'US-East',
        timezone: 'America/New_York',
        locale: 'en-US',
        egressIpMasked: '192.0.2.*',
        health: 'unhealthy',
      },
    ]);
    const siblingFallbackRoute = mgrReloaded.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id });
    assert.equal(siblingFallbackRoute.failoverActive, true);
    assert.equal(siblingFallbackRoute.activeAllocationId, allocP2);
    assert.equal(siblingFallbackRoute.failoverRole, 'primary');
    scheduler.updateExitPool([
      {
        allocationId: allocP1,
        lineId: 'line-p1',
        outboundTag: 'noya-exit-1',
        localPort: 17901,
        role: 'primary',
        isDefault: true,
        priority: 1,
        countryCode: 'US',
        regionLabel: 'US-West',
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        egressIpMasked: '203.0.113.*',
        health: 'unhealthy',
      },
      {
        allocationId: allocP2,
        lineId: 'line-p2',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'primary',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'JP-Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        health: 'unhealthy',
      },
      {
        allocationId: allocS1,
        lineId: 'line-s1',
        outboundTag: 'noya-exit-3',
        localPort: 17903,
        role: 'standby',
        isDefault: false,
        priority: 3,
        countryCode: 'US',
        regionLabel: 'US-East',
        timezone: 'America/New_York',
        locale: 'en-US',
        egressIpMasked: '192.0.2.*',
        health: 'unhealthy',
      },
    ]);
    assert.throws(
      () => mgrReloaded.resolveAccountExitRoute({ appId: 'antigravity', accountId: a1.id }),
      { code: 'PRIMARY_EXIT_UNAVAILABLE' },
    );
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('v1.57 P0-3: canonicalAppId handles muse-desktop/gemini, unknown app degrades cleanly, default alias falls back to active account, and auto-binding persists to vault', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-v157-p03-'));
  const homeDir = path.join(tmp, 'home');
  const appDataDir = path.join(tmp, 'appdata');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  try {
    const ss = fakeSafeStorage(true);
    const scheduler = createExitPoolScheduler({ now: () => 1_700_000_000_000 });
    const allocP1 = '11111111-1111-4111-8111-111111111111';
    const allocP2 = '22222222-2222-4222-8222-222222222222';
    scheduler.updateExitPool([
      {
        allocationId: allocP1,
        lineId: 'line-p1',
        outboundTag: 'noya-exit-1',
        localPort: 17901,
        role: 'primary',
        isDefault: true,
        priority: 1,
        countryCode: 'US',
        regionLabel: 'US-West',
        timezone: 'America/Los_Angeles',
        locale: 'en-US',
        egressIpMasked: '203.0.113.*',
        health: 'healthy',
      },
      {
        allocationId: allocP2,
        lineId: 'line-p2',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'primary',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'JP-Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        health: 'healthy',
      },
    ]);

    const mgr = createWorkbenchAccountManager({
      platform: 'macos',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ quotas: [] }) }),
    });

    const muse = mgr.add({ appId: 'metamuse', alias: 'muse-work', email: 'muse@example.com' });
    const gem = mgr.add({ appId: 'gemini-web', alias: 'gem-work', email: 'gem@example.com' });
    const cx1 = mgr.add({ appId: 'codex', alias: 'cx-one', email: 'cx1@example.com' });
    const cx2 = mgr.add({ appId: 'codex', alias: 'cx-two', email: 'cx2@example.com' });
    mgr.setExitBinding({ appId: 'codex', accountId: cx1.id, allocationId: allocP1 });
    mgr.setExitBinding({ appId: 'codex', accountId: cx2.id, allocationId: allocP2 });
    await mgr.switchAccount({ appId: 'codex', accountId: cx2.id });

    // muse-desktop -> metamuse sole account & gemini -> gemini-web sole account, auto-persisted!
    const museRoute = mgr.resolveAccountExitRoute({ appId: 'muse-desktop', accountId: 'main' });
    assert.ok(museRoute.boundAllocationId);
    const gemRoute = mgr.resolveAccountExitRoute({ appId: 'gemini', accountId: 'gemini-main' });
    assert.ok(gemRoute.boundAllocationId);

    // Default alias 'codex-cli-main' falls back to activeByApp ('cx-two' -> allocP2)
    const cxDefaultRoute = mgr.resolveAccountExitRoute({ appId: 'codex-cli', accountId: 'codex-cli-main' });
    assert.equal(cxDefaultRoute.activeAllocationId, allocP2);

    // Unknown appId ('cursor') degrades gracefully to pool default instead of throwing ACCOUNT_APP_UNSUPPORTED
    const unknownRoute = assert.doesNotThrow(() => mgr.resolveAccountExitRoute({ appId: 'cursor', accountId: 'cursor-main' }))
      || mgr.resolveAccountExitRoute({ appId: 'cursor', accountId: 'cursor-main' });
    assert.equal(unknownRoute.proxyUrl, 'http://127.0.0.1:17901');

    // Vault persisted automatically for muse-work and gem-work when boundAllocationId was assigned
    const mgrReloaded = createWorkbenchAccountManager({
      platform: 'macos',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ quotas: [] }) }),
    });
    assert.equal(mgrReloaded.list('metamuse').accounts.find(a => a.id === muse.id).boundAllocationId, museRoute.boundAllocationId);
    assert.equal(mgrReloaded.list('gemini-web').accounts.find(a => a.id === gem.id).boundAllocationId, gemRoute.boundAllocationId);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('workbench-accounts normalizes uncoded importToken errors, rolls back activeByApp on saveVault error, and retries SQLITE_BUSY once', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-wb-hardening-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const vscdbDir = path.join(appDataDir, 'Cursor', 'User', 'globalStorage');
    mkdirSync(vscdbDir, { recursive: true });
    const dbPath = path.join(vscdbDir, 'state.vscdb');
    const initDb = new DatabaseSync(dbPath);
    initDb.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    initDb.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run('cursorAuth/cachedEmail', 'c1@dingtu.test');
    initDb.close();

    let failEncrypt = false;
    let encryptRawError = false;
    const ss = {
      isEncryptionAvailable: () => true,
      encryptString: str => {
        if (failEncrypt) {
          throw encryptRawError ? new Error('vault busy transient') : Object.assign(new Error('secure store failed'), { code: 'SECURE_STORE_OPERATION_FAILED' });
        }
        return Buffer.from(String(str), 'utf8');
      },
      decryptString: buf => Buffer.from(buf).toString('utf8'),
    };

    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      environmentModeProvider: () => 'own_network',
      vscdbRetryDelayMs: 250,
      fetchImpl: async () => {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    });

    const c1 = mgr.add({ appId: 'cursor', alias: 'c1', email: 'c1@dingtu.test', oauthToken: 'tok-c1' });
    const c2 = mgr.add({ appId: 'cursor', alias: 'c2', email: 'c2@dingtu.test', oauthToken: 'tok-c2' });
    await mgr.switchAccount({ appId: 'cursor', accountId: c1.id });
    assert.equal(mgr.list('cursor').activeByApp.cursor, c1.id);

    // 1. importToken normalizes malformed URIError without mutating activeByApp
    await assert.rejects(
      () => mgr.importToken({ appId: 'cursor', alias: 'bad-uri', token: 'user%3A%3A%ZZbad' }),
      err => err?.code === 'TOKEN_INVALID',
    );
    // 2. importToken normalizes uncoded network error during refresh
    await assert.rejects(
      () => mgr.importToken({ appId: 'antigravity', alias: 'ag-net', token: '1//0g_refresh_fail' }),
      err => err?.code === 'NETWORK_ERROR',
    );
    // 3. importToken normalizes uncoded vault write error
    failEncrypt = true;
    encryptRawError = true;
    await assert.rejects(
      () => mgr.importToken({ appId: 'codex', alias: 'cx-vault', token: 'tok-vault' }),
      err => err?.code === 'CREDENTIAL_WRITE_FAILED',
    );
    assert.equal(mgr.list('cursor').activeByApp.cursor, c1.id);

    // 4. switchAccount rolls back in-memory state.activeByApp when saveVault fails
    failEncrypt = true;
    encryptRawError = false;
    assert.throws(
      () => mgr.switchAccount({ appId: 'cursor', accountId: c2.id }),
      err => err?.code === 'SECURE_STORE_OPERATION_FAILED',
    );
    assert.equal(mgr.list('cursor').activeByApp.cursor, c1.id);
    failEncrypt = false;

    // 5. writeVscdbKeys retries once when state.vscdb transiently throws SQLITE_BUSY
    const lockWorkerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const lockDb = new DatabaseSync(workerData.dbPath);
      lockDb.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      lockDb.exec('COMMIT');
      lockDb.close();
    `;
    const worker = new Worker(lockWorkerCode, { eval: true, workerData: { dbPath } });
    await new Promise((resolve, reject) => {
      worker.once('message', msg => (msg === 'locked' ? resolve() : reject(new Error(String(msg)))));
      worker.once('error', reject);
    });
    const switched = mgr.switchAccount({ appId: 'cursor', accountId: c2.id });
    assert.equal(switched.activeAccountId, c2.id);
    assert.equal(switched.switchedLocalFile, true);
    await new Promise(resolve => worker.once('exit', resolve));
    const checkDb = new DatabaseSync(dbPath);
    const row = checkDb.prepare("SELECT value FROM ItemTable WHERE key = 'cursorAuth/cachedEmail'").get();
    checkDb.close();
    assert.equal(row?.value, 'c2@dingtu.test');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('v1.60 §48 retires deleted web container aliases, purges containers, isolates getSlotCookieSeed, and keeps sticky exit bindings stable', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-v160-sticky-purge-'));
  const homeDir = path.join(tmp, 'home');
  const appDataDir = path.join(tmp, 'appdata');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  try {
    const ss = fakeSafeStorage(true);
    const scheduler = createExitPoolScheduler({ now: () => 1_700_000_000_000 });
    const allocP1 = '11111111-1111-4111-8111-111111111111';
    const allocP2 = '22222222-2222-4222-8222-222222222222';
    const allocS1 = '33333333-3333-4333-8333-333333333333';
    const purgeCalls = [];
    let releaseAsyncPurge = null;
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      onPurgeAccountContainer: async info => {
        purgeCalls.push(info);
        await new Promise(resolve => { releaseAsyncPurge = resolve; });
      },
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ quotas: [] }) }),
    });

    // 1. Add claude main with cookies and claude-2 empty -> getSlotCookieSeed never borrows main's cookies
    mgr.add({ appId: 'claude', alias: 'main', email: 'seeded@dingtu.test' });
    mgr.upsertAuthorizedAccount({
      appId: 'claude',
      alias: 'main',
      email: 'seeded@dingtu.test',
      extraMeta: { cookieName: 'sessionKey', sessionCookie: 'sk-ant-main-secret', cookieHeader: 'sessionKey=sk-ant-main-secret' },
    });
    mgr.add({ appId: 'claude', alias: 'claude-2', email: 'empty@dingtu.test' });
    const seedMain = mgr.getSlotCookieSeed({ appId: 'claude', alias: 'main' });
    const seedSecond = mgr.getSlotCookieSeed({ appId: 'claude', alias: 'claude-2' });
    assert.equal(seedMain?.cookieValue, 'sk-ant-main-secret');
    assert.equal(seedSecond?.slotState, 'empty_registered');
    assert.equal(seedSecond?.seed, null);

    // 2. Removing 'claude-2' fires onPurgeAccountContainer + retires 'claude-2' across reload
    mgr.remove({ appId: 'claude', accountId: 'claude-2' });
    await Promise.resolve();
    assert.equal(purgeCalls.length, 1);
    assert.equal(purgeCalls[0].appId, 'claude');
    assert.equal(purgeCalls[0].accountSlot, 'claude-2');
    releaseAsyncPurge();
    await mgr.flushPendingPurges();

    // Removing 'main' retires 'main' so adding with alias='main' advances to 'claude-3' and nextSlotByApp skips retired slots
    mgr.remove({ appId: 'claude', accountId: 'main' });
    await Promise.resolve();
    releaseAsyncPurge();
    await mgr.flushPendingPurges();
    const mgrReloaded = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      exitPoolScheduler: scheduler,
      execWindowsCred: async () => ({ ok: true, found: false }),
    });
    assert.equal(mgrReloaded.list('claude').nextSlotByApp.claude, 'claude-3');
    const reAdded = mgrReloaded.add({ appId: 'claude', alias: 'main', email: 'fresh@dingtu.test' });
    assert.equal(reAdded.id, 'claude-3');
    assert.equal(mgrReloaded.getSlotCookieSeed({ appId: 'claude', alias: 'main' })?.slotState, 'empty_registered');

    // 3. Strong sticky exit bindings persist & never flip sibling accounts when modifying one account or setting auto
    const a1 = mgrReloaded.add({ appId: 'antigravity', alias: 'ag1', email: 'ag1@dingtu.test' });
    const a2 = mgrReloaded.add({ appId: 'antigravity', alias: 'ag2', email: 'ag2@dingtu.test' });
    scheduler.updateExitPool([
      { allocationId: allocP1, lineId: 'p1', outboundTag: 'exit-1', localPort: 17901, role: 'primary', isDefault: true, priority: 1, countryCode: 'US', regionLabel: 'US-West', timezone: 'America/Los_Angeles', locale: 'en-US', egressIpMasked: '203.0.113.*', health: 'healthy' },
      { allocationId: allocP2, lineId: 'p2', outboundTag: 'exit-2', localPort: 17902, role: 'primary', isDefault: false, priority: 2, countryCode: 'JP', regionLabel: 'JP-Tokyo', timezone: 'Asia/Tokyo', locale: 'ja-JP', egressIpMasked: '198.51.100.*', health: 'healthy' },
      { allocationId: allocS1, lineId: 's1', outboundTag: 'exit-3', localPort: 17903, role: 'standby', isDefault: false, priority: 3, countryCode: 'US', regionLabel: 'US-East', timezone: 'America/New_York', locale: 'en-US', egressIpMasked: '192.0.2.*', health: 'healthy' },
    ], { bindingRevision: 'b-1', configRevision: 'cfg-1', stopped: false });
    mgrReloaded.onExitPoolUpdated();

    const listedBefore = mgrReloaded.list('antigravity').accounts;
    const b1Before = listedBefore.find(x => x.id === a1.id).boundAllocationId;
    const b2Before = listedBefore.find(x => x.id === a2.id).boundAllocationId;
    assert.ok(b1Before && b2Before);
    assert.notEqual(b1Before, b2Before);

    // Pin a2 explicitly and then trigger 'auto-balance' (null) on a1 -> must persist chosen UUID onto a1 while preserving a2's binding
    mgrReloaded.setExitBinding({ appId: 'antigravity', accountId: a2.id, allocationId: allocP1 });
    const a1Auto = mgrReloaded.setExitBinding({ appId: 'antigravity', accountId: a1.id, allocationId: null });
    assert.equal(a1Auto.account.boundAllocationId, allocP2);
    assert.equal(a1Auto.accounts.find(x => x.id === a2.id).boundAllocationId, allocP1);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('codex rotated RT after refreshQuota merges into auth.json (preserving oauth_provenance & syncing active disk) and old disk auth.json never downgrades vault', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-codex-rt-sync-'));
  const homeDir = path.join(tmp, 'home');
  const appDataDir = path.join(tmp, 'appdata');
  mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  mkdirSync(path.join(homeDir, '.codex-cli'), { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const makeJwt = payload => `${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  const fixedNow = Date.parse('2026-12-05T15:30:00Z');
  const oldExp = Math.floor(Date.parse('2026-11-28T10:37:03Z') / 1000);
  const newExp = Math.floor(Date.parse('2026-12-15T10:37:03Z') / 1000);
  const newerDiskExp = Math.floor(Date.parse('2026-12-20T10:37:03Z') / 1000);

  const codexOldId = makeJwt({ email: 'mimix@reelshortfilm.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-mimix' }, sub: 'sub-mimix' });
  const codexOldAt = makeJwt({ exp: oldExp, iat: oldExp - 864000, sub: 'sub-mimix' });
  const codexNewId = makeJwt({ email: 'mimix@reelshortfilm.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-mimix' }, sub: 'sub-mimix' });
  const codexNewAt = makeJwt({ exp: newExp, iat: Math.floor(fixedNow / 1000), sub: 'sub-mimix' });
  const codexDiskNewerAt = makeJwt({ exp: newerDiskExp, iat: Math.floor(fixedNow / 1000) + 60, sub: 'sub-mimix' });

  const bOldId = makeJwt({ email: 'other@reelshortfilm.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-other' }, sub: 'sub-other' });
  const bNewAt = makeJwt({ exp: newExp, iat: Math.floor(fixedNow / 1000), sub: 'sub-other' });

  const staleAuthObj = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    oauth_provenance: 'chatgpt_desktop',
    login_owner_id: 'owner-mimix-1',
    tokens: { id_token: codexOldId, access_token: codexOldAt, refresh_token: 'rt_old_20261118', account_id: 'acct-mimix' },
    last_refresh: '2026-11-18T10:37:04.000Z',
  };
  const authPath = path.join(homeDir, '.codex', 'auth.json');
  const cliAuthPath = path.join(homeDir, '.codex-cli', 'auth.json');
  writeFileSync(authPath, JSON.stringify(staleAuthObj, null, 2), 'utf8');
  writeFileSync(cliAuthPath, JSON.stringify(staleAuthObj, null, 2), 'utf8');

  try {
    const ss = fakeSafeStorage(true);
    const fetchMock = async url => {
      if (String(url).includes('oauth/token')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: codexNewAt,
            refresh_token: 'rt_new_rotated',
            id_token: codexNewId,
            expires_in: 864000,
          }),
          json: async () => ({
            access_token: codexNewAt,
            refresh_token: 'rt_new_rotated',
            id_token: codexNewId,
            expires_in: 864000,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 12, reset_after_seconds: 3600 } } }),
      };
    };
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      now: () => fixedNow,
      environmentModeProvider: () => 'own_network',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: fetchMock,
    });

    const impA = await mgr.importLocal({ appId: 'codex', all: false });
    assert.equal(impA.addedCount, 1);
    const idA = impA.account.id;
    mgr.importToken({ appId: 'codex', alias: 'other', email: 'other@reelshortfilm.com', token: bNewAt, refreshToken: 'rt_other_valid', idToken: bOldId });
    await mgr.switchAccount({ appId: 'codex', accountId: idA });

    // Refresh quota rotates rt_old_20261118 -> rt_new_rotated and heals active disk auth.json + .codex-cli/auth.json
    await mgr.refreshQuota({ appId: 'codex', accountId: idA });
    const syncedMainDisk = JSON.parse(readFileSync(authPath, 'utf8'));
    const syncedCliDisk = JSON.parse(readFileSync(cliAuthPath, 'utf8'));
    assert.equal(syncedMainDisk.tokens.refresh_token, 'rt_new_rotated');
    assert.equal(syncedMainDisk.tokens.access_token, codexNewAt);
    assert.equal(syncedMainDisk.oauth_provenance, 'chatgpt_desktop');
    assert.equal(syncedCliDisk.tokens.refresh_token, 'rt_new_rotated');

    // Simulate stale 2026-11-18 file still sitting on disk before switching to 'other', then back to 'idA':
    // old disk must NOT overwrite vault's rt_new_rotated!
    writeFileSync(authPath, JSON.stringify(staleAuthObj, null, 2), 'utf8');
    await mgr.switchAccount({ appId: 'codex', accountId: 'other' });
    await mgr.switchAccount({ appId: 'codex', accountId: idA });
    const afterSwitchBack = JSON.parse(readFileSync(authPath, 'utf8'));
    assert.equal(afterSwitchBack.tokens.refresh_token, 'rt_new_rotated');
    assert.equal(afterSwitchBack.tokens.access_token, codexNewAt);
    assert.equal(afterSwitchBack.oauth_provenance, 'chatgpt_desktop');

    // Conversely, if Codex CLI independently rotates to a strictly newer RT on disk, switching away promotes it into vault
    writeFileSync(authPath, JSON.stringify({
      ...staleAuthObj,
      tokens: { id_token: codexNewId, access_token: codexDiskNewerAt, refresh_token: 'rt_disk_promoted', account_id: 'acct-mimix' },
      last_refresh: '2026-12-06T00:00:00.000Z',
    }, null, 2), 'utf8');
    await mgr.switchAccount({ appId: 'codex', accountId: 'other' });
    await mgr.switchAccount({ appId: 'codex', accountId: idA });
    const afterDiskPromote = JSON.parse(readFileSync(authPath, 'utf8'));
    assert.equal(afterDiskPromote.tokens.refresh_token, 'rt_disk_promoted');
    assert.equal(afterDiskPromote.tokens.access_token, codexDiskNewerAt);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('claude-code and kiro rotated RT after refreshQuota merges into snapshots and writes fresh tokens on switchAccount', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-cc-kiro-rt-'));
  const homeDir = path.join(tmp, 'home');
  const appDataDir = path.join(tmp, 'appdata');
  mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  mkdirSync(path.join(homeDir, '.aws', 'sso', 'cache'), { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const fixedNow = Date.parse('2026-12-05T15:30:00Z');
  const oldMs = fixedNow - 3_600_000;
  const ccCredPath = path.join(homeDir, '.claude', '.credentials.json');
  const ccCfgPath = path.join(homeDir, '.claude.json');
  const kiroPath = path.join(homeDir, '.aws', 'sso', 'cache', 'kiro-auth-token.json');

  writeFileSync(ccCredPath, JSON.stringify({
    claudeAiOauth: { accessToken: 'cc-at-old', refreshToken: 'cc-rt-old', expiresAt: oldMs, scopes: ['user:inference'] },
  }, null, 2), 'utf8');
  writeFileSync(ccCfgPath, JSON.stringify({ oauthAccount: { emailAddress: 'cc@dingtu.test' } }, null, 2), 'utf8');

  writeFileSync(kiroPath, JSON.stringify({
    accessToken: 'kiro-at-old',
    refreshToken: 'kiro-rt-old',
    expiresAt: new Date(oldMs).toISOString(),
    email: 'kiro@dingtu.test',
    profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/p1',
    nativeCustomFlag: 'keep-me',
  }, null, 2), 'utf8');

  try {
    const ss = fakeSafeStorage(true);
    const mgr = createWorkbenchAccountManager({
      platform: 'windows',
      homeDir,
      appDataDir,
      filePath: path.join(tmp, 'vault.enc'),
      safeStorage: ss,
      now: () => fixedNow,
      environmentModeProvider: () => 'own_network',
      execWindowsCred: async () => ({ ok: true, found: false }),
      fetchImpl: async url => {
        const u = String(url);
        if (u.includes('console.anthropic.com/v1/oauth/token')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ access_token: 'cc-at-new', refresh_token: 'cc-rt-new', expires_in: 3600 }),
            json: async () => ({ access_token: 'cc-at-new', refresh_token: 'cc-rt-new', expires_in: 3600 }),
          };
        }
        if (u.includes('api.anthropic.com/api/oauth/usage')) {
          return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10, resets_at: '2026-12-06T00:00:00Z' } }) };
        }
        if (u.includes('oidc.us-east-1.amazonaws.com/token') || u.includes('auth.desktop.kiro.dev/refreshToken')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accessToken: 'kiro-at-new', refreshToken: 'kiro-rt-new', expiresIn: 3600 }),
            json: async () => ({ accessToken: 'kiro-at-new', refreshToken: 'kiro-rt-new', expiresIn: 3600 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ usageBreakdownList: [{ resourceType: 'CREDIT', usageLimitWithPrecision: 100, currentUsageWithPrecision: 20 }] }),
        };
      },
    });

    const impCc = await mgr.importLocal({ appId: 'claude-code', all: false });
    const impKiro = await mgr.importLocal({ appId: 'kiro', all: false });
    mgr.importToken({ appId: 'claude-code', alias: 'cc2', email: 'cc2@dingtu.test', token: 'cc2-at', refreshToken: 'cc2-rt' });
    mgr.importToken({ appId: 'kiro', alias: 'kiro2', email: 'kiro2@dingtu.test', token: 'k2-at', refreshToken: 'k2-rt' });

    await mgr.refreshQuota({ appId: 'claude-code', accountId: impCc.account.id });
    await mgr.refreshQuota({ appId: 'kiro', accountId: impKiro.account.id });

    await mgr.switchAccount({ appId: 'claude-code', accountId: 'cc2' });
    await mgr.switchAccount({ appId: 'claude-code', accountId: impCc.account.id });
    const writtenCc = JSON.parse(readFileSync(ccCredPath, 'utf8'));
    assert.equal(writtenCc.claudeAiOauth.accessToken, 'cc-at-new');
    assert.equal(writtenCc.claudeAiOauth.refreshToken, 'cc-rt-new');
    assert.deepEqual(writtenCc.claudeAiOauth.scopes, ['user:inference']);

    await mgr.switchAccount({ appId: 'kiro', accountId: 'kiro2' });
    await mgr.switchAccount({ appId: 'kiro', accountId: impKiro.account.id });
    const writtenKiro = JSON.parse(readFileSync(kiroPath, 'utf8'));
    assert.equal(writtenKiro.accessToken, 'kiro-at-new');
    assert.equal(writtenKiro.refreshToken, 'kiro-rt-new');
    assert.equal(writtenKiro.nativeCustomFlag, 'keep-me');
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});
