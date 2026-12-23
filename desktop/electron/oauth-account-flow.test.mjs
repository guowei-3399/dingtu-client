import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  CLOUD_CODE_USER_AGENT,
  META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID,
  WEB_LOGIN_TARGETS,
  buildCloudCodeUserAgent,
  buildLoadCodeAssistUserAgent,
  buildWebSessionProfileScript,
  classifyProbeNetworkReason,
  cookieMatchesOrigins,
  createOAuthAccountFlowManager,
  createProxyKeepAliveAgent,
  detectAuthorizedWebSession,
  exchangeAntigravityCode,
  exchangeCodexCode,
  exchangeGeminiCliCode,
  extractAuthTokenFromRequestHeaders,
  extractCloudCodeValidationInfo,
  extractMetaMuseActionIdFromChunk,
  extractMetaMuseChunkUrlsFromHtml,
  extractMetaMuseDeploymentIdFromHtml,
  extractMetaMuseQuotas,
  fetchAntigravityQuota,
  fetchCopilotQuota,
  getCloudCodeEndpointHealthSnapshot,
  httpRequestWithProxy,
  isRetiredArgonSummaryGroup,
  isRetiredArgonSummaryWindow,
  isTransientNetworkError,
  isUnauthenticatedLoginUrl,
  normalizeCloudCodeModelQuotas,
  normalizeCloudCodeQuotas,
  parseNextActionRscPayload,
  parseQuotaSummaryResponse,
  probeAntigravityValidationUrl,
  probeMetaMuseWithFetch,
  refreshAntigravityToken,
  refreshClaudeCodeToken,
  refreshCodexToken,
  refreshGeminiCliToken,
  refreshKiroToken,
  resetCloudCodeEndpointHealth,
  sanitizeVerificationUrl,
  ANTIGRAVITY_BASELINE_VERSION,
} from './oauth-account-flow.mjs';

test('oauth-account-flow exchanges, refreshes, and parses Cloud Code Antigravity quota with tier prioritization', async () => {
  const fetchMock = async (url, init = {}) => {
    if (url.includes('oauth2.googleapis.com/token')) {
      const bodyStr = String(init.body || '');
      if (bodyStr.includes('authorization_code')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: 'ag-access-1',
            refresh_token: '1//0ag-refresh-1',
            id_token: 'hdr.' + Buffer.from(JSON.stringify({ email: 'ag-user@example.com' })).toString('base64url') + '.sig',
            expires_in: 3600,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: 'ag-access-refreshed',
          expires_in: 3600,
        }),
      };
    }
    if (url.includes('userinfo')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ email: 'ag-user@example.com', name: 'AG User' }),
      };
    }
    if (url.includes('v1internal:loadCodeAssist')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          cloudaicompanionProject: { id: 'proj-ag-123' },
          paidTier: {
            id: 'google-one-ultra',
            availableCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '1200' }],
          },
        }),
      };
    }
    if (url.includes('v1internal:fetchAvailableModels')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          models: {
            'gemini-2.5-pro': { displayName: 'Gemini 2.5 Pro', quotaInfo: { remainingFraction: 0.94, resetTime: '2026-11-23T00:00:00Z' } },
            'claude-4-sonnet': { displayName: 'Claude 4 Sonnet', quotaInfo: { remainingFraction: 0, resetTime: '2026-11-28T00:00:00Z' } },
            'gemini-2.5-flash': { displayName: 'Gemini 2.5 Flash', quotaInfo: { remainingFraction: 0.72 } },
          },
        }),
      };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const exchanged = await exchangeAntigravityCode({
    code: 'auth-code-123',
    redirectUri: 'http://127.0.0.1:9999/oauth-callback',
    fetchImpl: fetchMock,
  });
  assert.equal(exchanged.accessToken, 'ag-access-1');
  assert.equal(exchanged.refreshToken, '1//0ag-refresh-1');

  const refreshed = await refreshAntigravityToken({
    refreshToken: '1//0ag-refresh-1',
    fetchImpl: fetchMock,
  });
  assert.equal(refreshed.accessToken, 'ag-access-refreshed');

  const quota = await fetchAntigravityQuota({
    accessToken: 'ag-access-refreshed',
    fetchImpl: fetchMock,
    nowMs: Date.parse('2026-11-22T06:00:00Z'),
  });
  assert.equal(quota.plan, 'ULTRA');
  assert.equal(quota.projectId, 'proj-ag-123');
  assert.equal(quota.credits[0].amount, '1200');
  assert.equal(quota.quotas.length, 2);
  assert.equal(quota.quotas[0].label, 'Gemini · Weekly');
  assert.equal(quota.quotas[0].remainingPct, 94);
  assert.equal(quota.quotas[1].label, 'Claude · Weekly');
  assert.equal(quota.quotas[1].remainingPct, 0);
  assert.deepEqual(quota.modelQuotas, []);
});

test('oauth flow manager completes Antigravity loopback callback, rejects mismatched state, and supports Copilot device polling', async () => {
  const authorizedRecords = [];
  let openedUrls = [];
  let copilotPolls = 0;

  const fetchMock = async url => {
    if (url.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'ag-loop-tok', refresh_token: '1//0loop-ref', expires_in: 3600 }),
      };
    }
    if (url.includes('userinfo')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ email: 'loop@example.com' }) };
    }
    if (url.includes('v1internal:loadCodeAssist')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
    }
    if (url.includes('v1internal:fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: { g: { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.88 } } } }) };
    }
    if (url.includes('github.com/login/device/code')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 600,
          interval: 5,
        }),
      };
    }
    if (url.includes('github.com/login/oauth/access_token')) {
      copilotPolls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'ghu_test_copilot' }),
      };
    }
    if (url.includes('api.github.com/user')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ login: 'octodev', email: 'octo@example.com' }) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const mgr = createOAuthAccountFlowManager({
    openExternal: async url => { openedUrls.push(url); },
    environmentModeProvider: () => 'own_network',
    onAccountAuthorized: async rec => {
      authorizedRecords.push(rec);
      return { id: rec.alias, appId: rec.appId, email: rec.email, plan: rec.plan };
    },
    fetchImpl: fetchMock,
  });

  try {
    const flow = await mgr.start({ appId: 'antigravity', alias: 'ag-work' });
    assert.equal(flow.mode, 'browser');
    assert.equal(flow.status, 'pending');
    assert.match(flow.authUrl, /^https:\/\/accounts\.google\.com/);
    assert.equal(openedUrls.length, 1);

    const authUrlObj = new URL(flow.authUrl);
    const redirectUri = authUrlObj.searchParams.get('redirect_uri');
    const state = authUrlObj.searchParams.get('state');

    // Mismatched state is rejected with HTTP 400
    const badRes = await new Promise((resolve, reject) => {
      http.get(`${redirectUri}?code=c1&state=wrong-state`, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(badRes, 400);

    // Valid loopback callback completes flow
    const goodRes = await new Promise((resolve, reject) => {
      http.get(`${redirectUri}?code=good-code&state=${state}`, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }).on('error', reject);
    });
    assert.equal(goodRes, 200);

    for (let i = 0; i < 20; i += 1) {
      const st = mgr.status({ flowId: flow.flowId });
      if (st.status === 'completed') break;
      await new Promise(r => setTimeout(r, 25));
    }
    const finalStatus = mgr.status({ flowId: flow.flowId });
    assert.equal(finalStatus.status, 'completed');
    assert.equal(finalStatus.account.email, 'loop@example.com');
    assert.equal(authorizedRecords[0].plan, 'PRO');

    // Unsupported app fails cleanly
    await assert.rejects(() => mgr.start({ appId: 'cursor', alias: 'main' }), { code: 'OAUTH_FLOW_UNSUPPORTED' });

    // Copilot device code starts cleanly
    const copilotFlow = await mgr.start({ appId: 'copilot', alias: 'gh-1' });
    assert.equal(copilotFlow.mode, 'device_code');
    assert.equal(copilotFlow.userCode, 'ABCD-1234');
    mgr.cancel({ flowId: copilotFlow.flowId });
    assert.equal(mgr.status({ flowId: copilotFlow.flowId }).status, 'cancelled');
    assert.equal(copilotPolls >= 0, true);
  } finally {
    mgr.dispose();
  }
});

test('oauth-account-flow supports Codex PKCE OAuth, Gemini CLI PKCE OAuth, Kiro Builder ID device flow, token refreshes, and Web Login window capture', async () => {
  const nowMs = Date.parse('2026-11-22T06:00:00Z');
  const sampleModels = {
    'gemini-3-pro': { displayName: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.94, resetTime: '2026-11-22T10:00:00Z' } },
    'gemini-3-flash': { displayName: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 0.97, resetTime: '2026-11-28T10:00:00Z' } },
    'claude-sonnet-4': { displayName: 'Claude 4 Sonnet', quotaInfo: { resetTime: '2026-11-26T00:00:00Z' } },
    'gemini-4-argon': { displayName: 'Gemini 4 Argon', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-28T00:00:00Z' } },
    tab_flash_lite_preview: { displayName: 'tab_flash_lite_preview', quotaInfo: { remainingFraction: 1 } },
    tab_jump_flash_lite_preview: { displayName: 'tab_jump_flash_lite_preview', quotaInfo: { remainingFraction: 1 } },
    'internal-hidden': { displayName: 'Hidden Internal', isInternal: true, quotaInfo: { remainingFraction: 1 } },
  };
  const norm = normalizeCloudCodeQuotas(sampleModels, nowMs);
  assert.equal(norm.length, 3);
  assert.equal(norm[0].label, 'Gemini · 5h');
  assert.equal(norm[1].label, 'Gemini · Weekly');
  assert.equal(norm[2].label, 'Claude · Weekly');
  assert.equal(norm[2].remainingPct, 0);
  const normModels = normalizeCloudCodeModelQuotas(sampleModels, nowMs);
  assert.equal(normModels.length, 4);
  assert.equal(normModels.some(m => m.id === 'gemini-3-pro'), true);
  assert.equal(normModels.some(m => m.id === 'claude-sonnet-4'), true);
  assert.equal(normModels.some(m => m.id.includes('tab_')), false);

  const authorized = [];
  const fetchMock = async (url, init = {}) => {
    if (url.includes('auth.openai.com/oauth/token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: 'cx-access-1',
          refresh_token: 'rt-cx-1',
          id_token: 'hdr.' + Buffer.from(JSON.stringify({ email: 'codex@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: 'acct-999' } })).toString('base64url') + '.sig',
          expires_in: 3600,
        }),
      };
    }
    if (url.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'gc-access-1', refresh_token: '1//gc-ref', expires_in: 3600 }),
      };
    }
    if (url.includes('console.anthropic.com') || url.includes('claude.ai')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'cc-new', refresh_token: 'cc-ref-new', expires_in: 28800 }),
      };
    }
    if (url.includes('/client/register')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ clientId: 'kiro-cid', clientSecret: 'kiro-csec' }) };
    }
    if (url.includes('/device_authorization')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ deviceCode: 'dev-1', userCode: 'WXYZ-9876', verificationUriComplete: 'https://view.awsapps.com/start/#/device?user_code=WXYZ-9876', expiresIn: 600, interval: 5 }) };
    }
    if (url.includes('/token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ accessToken: 'kiro-acc-1', refreshToken: 'kiro-ref-1', expiresIn: 3600 }) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const cxRef = await refreshCodexToken({ refreshToken: 'rt-cx-0', fetchImpl: fetchMock });
  assert.equal(cxRef.accessToken, 'cx-access-1');
  const gcRef = await refreshGeminiCliToken({ refreshToken: '1//gc-ref', fetchImpl: fetchMock });
  assert.equal(gcRef.accessToken, 'gc-access-1');
  const ccRef = await refreshClaudeCodeToken({ refreshToken: 'cc-ref', fetchImpl: fetchMock });
  assert.equal(ccRef.accessToken, 'cc-new');
  const kiroRef = await refreshKiroToken({ refreshToken: 'kiro-ref', clientId: 'cid', clientSecret: 'csec', authMethod: 'IdC', fetchImpl: fetchMock });
  assert.equal(kiroRef.accessToken, 'kiro-acc-1');

  let webCallback = null;
  const mgr = createOAuthAccountFlowManager({
    openExternal: async () => {},
    openWebLoginWindow: async ({ appId, onCaptured }) => {
      webCallback = { appId, onCaptured };
      return { close: () => {} };
    },
    environmentModeProvider: () => 'own_network',
    onAccountAuthorized: async rec => {
      authorized.push(rec);
      return rec;
    },
    fetchImpl: fetchMock,
  });

  try {
    const cxFlow = await mgr.start({ appId: 'codex', alias: 'cx-main' });
    assert.equal(cxFlow.mode, 'browser');
    assert.match(cxFlow.authUrl, /auth\.openai\.com/);
    const state = new URL(cxFlow.authUrl).searchParams.get('state');
    const redirectUri = new URL(cxFlow.authUrl).searchParams.get('redirect_uri');
    const submitted = await mgr.submitCallback({ flowId: cxFlow.flowId, callbackUrl: `${redirectUri}?code=cx-code&state=${state}` });
    assert.equal(submitted.status, 'completed');
    assert.equal(authorized.find(a => a.appId === 'codex').email, 'codex@example.com');

    const kiroFlow = await mgr.start({ appId: 'kiro', alias: 'kiro-1' });
    assert.equal(kiroFlow.mode, 'device_code');
    assert.equal(kiroFlow.userCode, 'WXYZ-9876');
    mgr.cancel({ flowId: kiroFlow.flowId });

    const curFlow = await mgr.start({ appId: 'cursor', alias: 'cur-1' });
    assert.equal(curFlow.mode, 'web_window');
    await webCallback.onCaptured({ cookieName: 'WorkosCursorSessionToken', cookieValue: 'user_123%3A%3Ajwt_cur_secret' });
    assert.equal(mgr.status({ flowId: curFlow.flowId }).status, 'completed');
    assert.equal(authorized.find(a => a.appId === 'cursor').oauthToken, 'jwt_cur_secret');

    await assert.rejects(() => mgr.start({ appId: 'trae', alias: 'main' }), { code: 'OAUTH_FLOW_UNSUPPORTED' });
  } finally {
    mgr.dispose();
  }
});

test('OAuth flows open via built-in openOAuthWindow for Antigravity, Codex, Copilot, and Kiro and never invoke external openExternal', async () => {
  const openedWindows = [];
  let externalCalls = 0;
  let closedWindows = 0;

  const fetchMock = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/login/device/code')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ device_code: 'gh-dev', user_code: 'GH-1234', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 60 }) };
    }
    if (target.includes('/client/register')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ clientId: 'cid', clientSecret: 'csec' }) };
    }
    if (target.includes('/device_authorization')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ deviceCode: 'k-dev', userCode: 'KW-8888', verificationUriComplete: 'https://view.awsapps.com/start/#/device?user_code=KW-8888', expiresIn: 600, interval: 60 }) };
    }
    if (target.includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'ag-tok', refresh_token: '1//ag-ref', expires_in: 3600 }) };
    }
    if (target.includes('userinfo')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ email: 'inapp@example.com' }) };
    }
    if (target.includes('loadCodeAssist') || target.includes('fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: 'p1', currentTier: { id: 'pro' }, models: {} }) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const mgr = createOAuthAccountFlowManager({
    openExternal: async () => { externalCalls += 1; },
    openOAuthWindow: async opts => {
      const rec = { ...opts, closed: false };
      openedWindows.push(rec);
      return { ok: true, close: () => { if (!rec.closed) { rec.closed = true; closedWindows += 1; } } };
    },
    environmentModeProvider: () => 'own_network',
    onAccountAuthorized: async rec => rec,
    fetchImpl: fetchMock,
  });

  try {
    const ag = await mgr.start({ appId: 'antigravity', alias: 'ag-1' });
    const agReq = openedWindows.find(w => w.appId === 'antigravity');
    assert.ok(agReq);
    assert.equal(agReq.allowedLoopbackOrigins.length, 1);
    assert.match(agReq.allowedLoopbackOrigins[0], /^http:\/\/127\.0\.0\.1:\d+$/);
    const agRedir = new URL(ag.authUrl).searchParams.get('redirect_uri');
    const agState = new URL(ag.authUrl).searchParams.get('state');
    await mgr.submitCallback({ flowId: ag.flowId, callbackUrl: `${agRedir}?code=ok&state=${agState}` });
    assert.equal(agReq.closed, true);

    const cx = await mgr.start({ appId: 'codex', alias: 'cx-1' });
    const cxReq = openedWindows.find(w => w.appId === 'codex');
    assert.ok(cxReq);
    assert.ok(cxReq.allowedLoopbackOrigins.some(o => o.startsWith('http://localhost:')));
    assert.ok(cxReq.allowedLoopbackOrigins.some(o => o.startsWith('http://127.0.0.1:')));
    cxReq.onClosed();
    assert.equal(mgr.status({ flowId: cx.flowId }).status, 'cancelled');

    const cp = await mgr.start({ appId: 'copilot', alias: 'cp-1' });
    const cpReq = openedWindows.find(w => w.appId === 'copilot');
    assert.deepEqual(cpReq.allowedLoopbackOrigins, []);
    mgr.cancel({ flowId: cp.flowId });
    assert.equal(cpReq.closed, true);

    const kr = await mgr.start({ appId: 'kiro', alias: 'kr-1' });
    const krReq = openedWindows.find(w => w.appId === 'kiro');
    assert.deepEqual(krReq.allowedLoopbackOrigins, []);
    krReq.onClosed();
    assert.equal(mgr.status({ flowId: kr.flowId }).status, 'cancelled');

    assert.equal(externalCalls, 0);
    assert.equal(closedWindows, 4);
    assert.equal(openedWindows.every(w => w.closed), true);
  } finally {
    mgr.dispose();
  }
});

test('detectAuthorizedWebSession recognizes Manus, Meta Muse, and Gemini Web while filtering tracking cookies and login URLs', () => {
  // CF/analytics cookies only -> null
  assert.equal(detectAuthorizedWebSession({
    appId: 'manus',
    currentUrl: 'https://manus.im/',
    cookies: [
      { domain: '.manus.im', name: '__cf_bm', value: 'tracking-token-123456' },
      { domain: '.manus.im', name: '_ga', value: 'GA1.1.123456.789' },
    ],
  }), null);

  // Heuristic cookie on login page is ignored; real target page extracts JWT email
  const jwt = 'hdr.' + Buffer.from(JSON.stringify({ email: 'manus-user@example.com' })).toString('base64url') + '.sig';
  assert.equal(detectAuthorizedWebSession({
    appId: 'manus',
    currentUrl: 'https://manus.im/login',
    cookies: [{ domain: 'manus.im', name: 'manus_auth_token_v2', value: jwt }],
  }), null);

  const manusHit = detectAuthorizedWebSession({
    appId: 'manus',
    currentUrl: 'https://manus.im/app',
    cookies: [{ domain: '.manus.im', name: 'session_id', value: jwt }],
  });
  assert.equal(manusHit?.appId, 'manus');
  assert.equal(manusHit?.email, 'manus-user@example.com');
  assert.equal(manusHit?.label, 'manus-user@example.com');

  const museHit = detectAuthorizedWebSession({
    appId: 'metamuse',
    currentUrl: 'https://muse.ai/',
    cookies: [{ domain: '.muse.ai', name: 'c_user', value: '100042123456' }],
  });
  assert.equal(museHit?.appId, 'metamuse');
  assert.match(museHit?.label || '', /^Meta Muse 已授权会话 #[a-f0-9]{6}$/);

  const geminiHit = detectAuthorizedWebSession({
    appId: 'gemini',
    currentUrl: 'https://gemini.google.com/',
    pageEmail: 'gem-user@example.com',
    cookies: [{ domain: '.google.com', name: '__Secure-1PSID', value: 'g.a000gemini_secret_cookie' }],
  });
  assert.equal(geminiHit?.appId, 'gemini-web');
  assert.equal(geminiHit?.email, 'gem-user@example.com');
});

test('Cockpit alignment: CLOUD_CODE_USER_AGENT, retrieveUserQuotaSummary 5h+Weekly+Argon+Carbon parsing, and exhaustion rounding', async () => {
  const { resolveInstalledAntigravityVersion } = await import('./oauth-account-flow.mjs');
  const expectedWinVer = resolveInstalledAntigravityVersion({ platform: 'win32' });
  const expectedDarwinVer = resolveInstalledAntigravityVersion({ platform: 'darwin' });
  const expectedHostVer = resolveInstalledAntigravityVersion({ platform: process.platform });
  assert.equal(
    buildCloudCodeUserAgent('win32', 'x64'),
    `antigravity/${expectedWinVer} (aidev_client; os_type=windows; arch=amd64; cl=1003475615)`,
  );
  assert.equal(
    buildCloudCodeUserAgent('darwin', 'arm64'),
    `antigravity/${expectedDarwinVer} (aidev_client; os_type=darwin; arch=arm64; cl=1003475615)`,
  );
  assert.equal(
    CLOUD_CODE_USER_AGENT,
    buildCloudCodeUserAgent(process.platform, process.arch, expectedHostVer),
  );

  // Summary failure vs valid empty summary (matches Cockpit quota_summary_tests.rs)
  assert.equal(parseQuotaSummaryResponse(null).stale, true);
  assert.equal(parseQuotaSummaryResponse({ bad: true }).stale, true);
  assert.equal(parseQuotaSummaryResponse({ groups: [{ buckets: [{ bucketId: 'gemini-5h' }] }] }).stale, true);
  assert.equal(parseQuotaSummaryResponse({ groups: [] }).stale, false);

  // Exhaustion evaluated before percentage rounding (0.0 -> true, 0.004 -> false)
  for (const [fraction, expectedExhausted] of [[0.0, true], [0.004, false]]) {
    const parsed = parseQuotaSummaryResponse({
      groups: [{
        buckets: [
          { bucketId: '3p-weekly', remainingFraction: fraction },
          { bucketId: '3p-5h', remainingFraction: 0.63 },
        ],
      }],
    });
    assert.equal(parsed.stale, false);
    const wk = parsed.buckets.find(b => b.id === 'claude-weekly');
    const fh = parsed.buckets.find(b => b.id === 'claude-5h');
    assert.equal(wk.remainingPct, 0);
    assert.equal(wk.summaryExhausted, expectedExhausted);
    assert.equal(fh.remainingPct, 63);
  }

  // Full fetchAntigravityQuota returns authoritative retrieveUserQuotaSummary buckets and excludes GPT-OSS (Cockpit parity)
  const seenRequests = [];
  const fetchMock = async (url, init = {}) => {
    seenRequests.push({ url, ua: init?.headers?.['User-Agent'], body: init?.body ? JSON.parse(init.body) : null });
    if (url.includes('v1internal:loadCodeAssist')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          cloudaicompanionProject: 'proj-pro-1',
          paidTier: { id: 'google-one-pro' },
        }),
      };
    }
    if (url.includes('v1internal:fetchAvailableModels')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          models: {
            'gemini-3-pro': { displayName: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.84, resetTime: '2026-11-23T15:00:00Z' } },
            'claude-opus-4': { displayName: 'Claude Opus 4', quotaInfo: { remainingFraction: 1.0, resetTime: '2026-11-23T18:00:00Z' } },
            'gpt-oss-120b': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-11-26T00:00:00Z' } },
          },
        }),
      };
    }
    if (url.includes('v1internal:retrieveUserQuotaSummary')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          groups: [
            {
              buckets: [
                { bucketId: 'gemini-5h', remainingFraction: 0.84, resetTime: '2026-11-23T15:00:00Z' },
                { bucketId: 'gemini-weekly', remainingFraction: 0.91, resetTime: '2026-11-29T00:00:00Z' },
                { bucketId: '3p-5h', remainingFraction: 1.0, resetTime: '2026-11-23T18:00:00Z' },
                { bucketId: '3p-weekly', remainingFraction: 0.5, resetTime: '2026-11-26T00:00:00Z' },
                { bucketId: 'gemini-argon-wtu-weekly', remainingFraction: 0.75, resetTime: '2026-11-29T00:00:00Z' },
                { bucketId: 'gemini-carbon-wtu-weekly', remainingFraction: 0.6, resetTime: '2026-11-29T00:00:00Z' },
              ],
            },
          ],
        }),
      };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const res = await fetchAntigravityQuota({
    accessToken: 'tok-summary-test',
    fetchImpl: fetchMock,
    nowMs: Date.parse('2026-11-23T13:00:00Z'),
  });
  assert.equal(res.plan, 'PRO');
  assert.equal(res.quotaSummaryStale, false);
  assert.equal(res.isForbidden, false);
  const summaryReq = seenRequests.find(r => r.url.includes('v1internal:retrieveUserQuotaSummary'));
  assert.ok(summaryReq, 'must invoke v1internal:retrieveUserQuotaSummary');
  assert.equal(summaryReq.ua, CLOUD_CODE_USER_AGENT);
  assert.deepEqual(summaryReq.body, { project: 'proj-pro-1' });

  assert.deepEqual(
    res.quotas.map(q => [q.id, q.label, q.remainingPct]),
    [
      ['gemini-5h', 'Gemini · 5h', 84],
      ['gemini-weekly', 'Gemini · Weekly', 91],
      ['claude-5h', 'Claude · 5h', 100],
      ['claude-weekly', 'Claude · Weekly', 50],
      ['gemini-carbon-wtu-weekly', 'Gemini 4 Carbon (Weekly)', 60],
    ],
  );
  assert.equal(res.quotas.some(q => /gpt|argon/i.test(`${q.id} ${q.label}`)), false);
  // Summary-first optimization: when retrieveUserQuotaSummary already yields core 4 + Row-3 Carbon,
  // skip fetchAvailableModels completely (zero full-model scan).
  assert.equal(seenRequests.some(r => r.url.includes('v1internal:fetchAvailableModels')), false);
  assert.deepEqual(res.modelQuotas, []);
});

test('Cockpit alignment: fetchAvailableModels 403 falls back to retrieveUserQuotaSummary and keeps ambiguous denials retryable', async () => {
  const cases = [
    {
      name: 'ambiguous 403 + valid summary succeeds',
      modelMsg: 'Permission denied',
      summaryStatus: 200,
      summaryBody: { groups: [{ buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.0, resetTime: '2099-01-01T00:00:00Z' }, { bucketId: 'gemini-weekly', remainingFraction: 0.5 }] }] },
      expectSummaryCalls: 1,
      expectOk: true,
      expectForbidden: false,
    },
    {
      name: 'ambiguous 403 + ambiguous 403 stays retryable (isForbidden=false)',
      modelMsg: 'Permission denied',
      summaryStatus: 403,
      summaryBody: { error: { message: 'Permission denied' } },
      expectSummaryCalls: 1,
      expectOk: false,
      expectForbidden: false,
    },
    {
      name: 'ambiguous 403 + empty groups stays retryable (isForbidden=false)',
      modelMsg: 'Permission denied',
      summaryStatus: 200,
      summaryBody: { groups: [] },
      expectSummaryCalls: 1,
      expectOk: false,
      expectForbidden: false,
    },
    {
      name: 'ambiguous 403 + Verify your account marks forbidden with VALIDATION_REQUIRED',
      modelMsg: 'Permission denied',
      summaryStatus: 403,
      summaryBody: { error: { message: 'Verify your account' } },
      expectSummaryCalls: 1,
      expectOk: false,
      expectForbidden: true,
      expectReason: 'VALIDATION_REQUIRED',
    },
    {
      name: 'explicit Subscription required from fallback models marks forbidden',
      modelMsg: 'Subscription required',
      summaryStatus: 200,
      summaryBody: { groups: [] },
      expectSummaryCalls: 1,
      expectOk: false,
      expectForbidden: true,
    },
  ];

  for (const tc of cases) {
    let summaryCalls = 0;
    const fetchMock = async url => {
      if (url.includes('v1internal:loadCodeAssist')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
      }
      if (url.includes('v1internal:fetchAvailableModels')) {
        return { ok: false, status: 403, text: async () => JSON.stringify({ error: { message: tc.modelMsg } }) };
      }
      if (url.includes('v1internal:retrieveUserQuotaSummary')) {
        summaryCalls += 1;
        return {
          ok: tc.summaryStatus >= 200 && tc.summaryStatus < 300,
          status: tc.summaryStatus,
          text: async () => JSON.stringify(tc.summaryBody),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };

    if (tc.expectOk) {
      const res = await fetchAntigravityQuota({
        accessToken: 'tok-403-case',
        fetchImpl: fetchMock,
        endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
      });
      assert.equal(summaryCalls, tc.expectSummaryCalls, tc.name);
      assert.equal(res.isForbidden, false, tc.name);
      assert.equal(res.quotas.length, 2, tc.name);
      assert.equal(res.quotas[0].id, 'gemini-5h');
      assert.equal(res.quotas[0].summaryExhausted, true);
      assert.equal(res.quotas[1].id, 'gemini-weekly');
      assert.equal(res.quotas[1].remainingPct, 50);
    } else {
      await assert.rejects(
        fetchAntigravityQuota({
          accessToken: 'tok-403-case',
          fetchImpl: fetchMock,
          endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
        }),
        err => {
          assert.equal(err.code, 'QUOTA_FETCH_FAILED', tc.name);
          assert.equal(err.isForbidden, tc.expectForbidden, tc.name);
          if (tc.expectReason) assert.equal(err.reason, tc.expectReason, tc.name);
          return true;
        },
      );
      assert.equal(summaryCalls, tc.expectSummaryCalls, tc.name);
    }
  }

  // Summary-first: explicit 403 Verify your account from retrieveUserQuotaSummary short-circuits without scanning fetchAvailableModels
  let verifyModelsCalls = 0;
  await assert.rejects(
    fetchAntigravityQuota({
      accessToken: 'tok-verify',
      endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
      fetchImpl: async url => {
        if (url.includes('v1internal:loadCodeAssist')) return { ok: true, status: 200, text: async () => JSON.stringify({}) };
        if (url.includes('v1internal:fetchAvailableModels')) {
          verifyModelsCalls += 1;
          return { ok: true, status: 200, text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 1.0 } } } }) };
        }
        if (url.includes('v1internal:retrieveUserQuotaSummary')) {
          return { ok: false, status: 403, text: async () => JSON.stringify({ error: { message: 'Verify your account' } }) };
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    }),
    err => err.code === 'QUOTA_FETCH_FAILED' && err.isForbidden === true && err.reason === 'VALIDATION_REQUIRED',
  );
  assert.equal(verifyModelsCalls, 0);
});

test('httpRequestWithProxy retries transient ECONNRESET/TLS disconnects for GET, refresh_token, and read-only quota POST without retrying non-idempotent POST or 401/403', async () => {
  assert.equal(isTransientNetworkError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
  assert.equal(isTransientNetworkError(new Error('Client network socket disconnected before secure TLS connection was established')), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error('Unauthorized'), { status: 401 })), false);

  // 1. GET retries twice and succeeds on 3rd attempt
  let getAttempts = 0;
  const getRes = await httpRequestWithProxy({
    url: 'https://api.example.test/usage',
    method: 'GET',
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      getAttempts += 1;
      if (getAttempts < 3) {
        const err = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        throw err;
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  assert.equal(getAttempts, 3);
  assert.equal(getRes.ok, true);
  assert.equal(getRes.data?.ok, true);

  // 2. OAuth refresh_token POST retries on TLS socket disconnect
  let refreshAttempts = 0;
  const refreshRes = await httpRequestWithProxy({
    url: 'https://oauth2.googleapis.com/token',
    method: 'POST',
    body: 'grant_type=refresh_token&refresh_token=1//abc',
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) throw new Error('Client network socket disconnected before secure TLS connection was established');
      return { ok: true, status: 200, text: async () => '{"access_token":"refreshed"}' };
    },
  });
  assert.equal(refreshAttempts, 2);
  assert.equal(refreshRes.data?.access_token, 'refreshed');

  // 3. Read-only quota POST retries on ETIMEDOUT
  let quotaAttempts = 0;
  const quotaRes = await httpRequestWithProxy({
    url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
    method: 'POST',
    body: '{}',
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      quotaAttempts += 1;
      if (quotaAttempts === 1) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return { ok: true, status: 200, text: async () => '{"models":{}}' };
    },
  });
  assert.equal(quotaAttempts, 2);
  assert.equal(quotaRes.ok, true);

  // 4. Non-idempotent POST does NOT retry
  let postAttempts = 0;
  await assert.rejects(
    httpRequestWithProxy({
      url: 'https://api.example.test/v1/messages',
      method: 'POST',
      body: '{"prompt":"hi"}',
      retryDelaysMs: [1, 1],
      fetchImpl: async () => {
        postAttempts += 1;
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    }),
    /ECONNRESET/,
  );
  assert.equal(postAttempts, 1);

  // 5. HTTP 401/403 responses are never retried
  let authAttempts = 0;
  const unauthRes = await httpRequestWithProxy({
    url: 'https://api.example.test/usage',
    method: 'GET',
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      authAttempts += 1;
      return { ok: false, status: 401, text: async () => '{"error":"unauthorized"}' };
    },
  });
  assert.equal(authAttempts, 1);
  assert.equal(unauthRes.status, 401);
});

test('metamuse & manus web_window session detection supports expanded origins/cookies, Bearer headers, localStorage JWT, page API, manualConfirm, and blocks login/tracking false positives', async () => {
  const makeJwt = payload => 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig1234567890abcdef';
  const museJwt = makeJwt({ email: 'muse-user@example.com', name: 'Muse Pro', sub: 'u_muse_1' });
  const manusJwt = makeJwt({ email: 'manus-user@example.com', sub: 'u_manus_1' });

  // 1. Expanded WEB_LOGIN_TARGETS cover Meta Muse & Manus domains and cookie names
  assert.ok(WEB_LOGIN_TARGETS.metamuse.origins.includes('https://muse.meta.com'));
  assert.ok(WEB_LOGIN_TARGETS.metamuse.cookieNames.includes('abra_sess'));
  assert.ok(WEB_LOGIN_TARGETS.manus.origins.includes('https://manus.ai'));
  assert.ok(WEB_LOGIN_TARGETS.manus.cookieNames.includes('sessionUid'));
  assert.ok(WEB_LOGIN_TARGETS.manus.cookieNames.includes('stytch_session'));
  assert.equal(cookieMatchesOrigins('.muse.meta.com', WEB_LOGIN_TARGETS.metamuse.origins), true);
  assert.equal(cookieMatchesOrigins('.evil-muse.com', WEB_LOGIN_TARGETS.metamuse.origins), false);

  // 2. Helper guards: unauth login URLs & Bearer extraction
  assert.equal(isUnauthenticatedLoginUrl('https://manus.im/login?next=/app'), true);
  assert.equal(isUnauthenticatedLoginUrl('https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isUnauthenticatedLoginUrl('https://muse.ai/app/workspace'), false);
  assert.equal(extractAuthTokenFromRequestHeaders({ Authorization: `Bearer ${manusJwt}` }), manusJwt);
  assert.equal(extractAuthTokenFromRequestHeaders({ 'x-auth-token': 'xauth_token_value_1234567890' }), 'xauth_token_value_1234567890');
  assert.equal(extractAuthTokenFromRequestHeaders({ Authorization: 'Bearer short' }), null);

  // 3. Meta Muse capture via localStorage JWT with ZERO cookies
  const museFromStorage = detectAuthorizedWebSession({
    appId: 'metamuse',
    cookies: [],
    currentUrl: 'https://muse.ai/dashboard',
    pageAuth: {
      accessToken: museJwt,
      storageSeed: { auth_token: museJwt, user_email: 'muse-user@example.com' },
      hasStorageAuth: true,
    },
  });
  assert.ok(museFromStorage);
  assert.equal(museFromStorage.authSource, 'page_storage');
  assert.equal(museFromStorage.accessToken, museJwt);
  assert.equal(museFromStorage.email, 'muse-user@example.com');
  assert.deepEqual(museFromStorage.localStorageSeed, { auth_token: museJwt, user_email: 'muse-user@example.com' });

  // 4. Manus capture via observed Authorization: Bearer header with ZERO cookies
  const manusFromBearer = detectAuthorizedWebSession({
    appId: 'manus',
    cookies: [],
    currentUrl: 'https://manus.im/app',
    observedBearerToken: manusJwt,
  });
  assert.ok(manusFromBearer);
  assert.equal(manusFromBearer.authSource, 'bearer_header');
  assert.equal(manusFromBearer.accessToken, manusJwt);
  assert.equal(manusFromBearer.email, 'manus-user@example.com');

  // 5. Meta Muse capture via expanded cookie on muse.meta.com
  const museFromCookie = detectAuthorizedWebSession({
    appId: 'metamuse',
    cookies: [{ domain: '.muse.meta.com', name: 'abra_sess', value: 'abra_session_token_9876543210', path: '/', secure: true, httpOnly: true }],
    currentUrl: 'https://muse.meta.com/studio',
  });
  assert.ok(museFromCookie);
  assert.equal(museFromCookie.authSource, 'cookie');
  assert.equal(museFromCookie.cookieName, 'abra_sess');
  assert.equal(museFromCookie.capturedCookies.length, 1);
  assert.equal(museFromCookie.capturedCookies[0].name, 'abra_sess');

  // 6. Manus capture via same-origin read-only user API probe with ZERO cookies
  const manusFromApi = detectAuthorizedWebSession({
    appId: 'manus',
    cookies: [],
    currentUrl: 'https://manus.im/app',
    pageAuth: { sessionVerified: true, email: 'api-manus@example.com', plan: 'PRO' },
  });
  assert.ok(manusFromApi);
  assert.equal(manusFromApi.authSource, 'page_api');
  assert.equal(manusFromApi.email, 'api-manus@example.com');

  // 7. Manual confirm fallback succeeds on authenticated non-login page with non-tracking domain cookie
  const manualRes = detectAuthorizedWebSession({
    appId: 'manus',
    cookies: [{ domain: '.manus.im', name: 'manus_workspace_state', value: 'ws_opaque_signed_payload_123456', path: '/' }],
    currentUrl: 'https://manus.im/app',
    manualConfirm: true,
  });
  assert.ok(manualRes);
  assert.equal(manualRes.authSource, 'manual_confirm');

  // 8. Negative guards: /login URL and tracking/CSRF/Turnstile cookies MUST NEVER misfire
  assert.equal(detectAuthorizedWebSession({
    appId: 'manus',
    cookies: [{ domain: '.manus.im', name: 'manus_workspace_state', value: 'ws_opaque_signed_payload_123456' }],
    currentUrl: 'https://manus.im/login',
    manualConfirm: true,
  }), null);
  assert.equal(detectAuthorizedWebSession({
    appId: 'metamuse',
    cookies: [
      { domain: '.muse.ai', name: '_ga', value: 'GA1.1.1234567890.1234567890' },
      { domain: '.muse.ai', name: 'cf_clearance', value: 'cf_clearance_token_1234567890' },
      { domain: '.muse.ai', name: 'csrf_token', value: 'csrf_secret_1234567890abcdef' },
      { domain: '.muse.ai', name: 'cf_turnstile_response', value: 'turnstile_1234567890abcdef' },
    ],
    currentUrl: 'https://muse.ai/app',
    manualConfirm: false,
  }), null);
  assert.match(buildWebSessionProfileScript('manus'), /\/api\/v1\/user\/me/);
  assert.match(buildWebSessionProfileScript('metamuse'), /\/api\/auth\/check/);
  assert.match(buildWebSessionProfileScript('metamuse'), /fetchSubscriptionAction/);

  // 9. createOAuthAccountFlowManager supports focusWindow & captureNow and saves Bearer + storageSeed + capturedCookies
  const savedAccounts = [];
  let focusCalls = 0;
  let capturedCallback = null;
  const flowMgr = createOAuthAccountFlowManager({
    onAccountAuthorized: async input => { savedAccounts.push(input); return { id: input.alias }; },
    openWebLoginWindow: async ({ onCaptured }) => {
      capturedCallback = onCaptured;
      return {
        ok: true,
        close: () => {},
        focus: () => { focusCalls += 1; return true; },
        captureNow: async () => {
          await capturedCallback({
            accessToken: manusJwt,
            authSource: 'bearer_header',
            email: 'manus-user@example.com',
            label: 'manus-user@example.com',
            capturedCookies: [{ domain: '.manus.im', name: 'sessionUid', value: 'sid_manus_1234567890' }],
            localStorageSeed: { manus_token: manusJwt },
            cookieName: 'sessionUid',
            cookieValue: 'sid_manus_1234567890',
            cookieHeader: 'sessionUid=sid_manus_1234567890',
          });
          return { captured: true, message: null };
        },
      };
    },
  });

  const started = await flowMgr.start({ appId: 'manus', alias: 'main' });
  assert.equal(started.mode, 'web_window');
  assert.equal(started.status, 'pending');
  assert.equal(flowMgr.focusWindow({ flowId: started.flowId }).focused, true);
  assert.equal(focusCalls, 1);

  const capRes = await flowMgr.captureNow({ flowId: started.flowId });
  assert.equal(capRes.captured, true);
  assert.equal(capRes.status.status, 'completed');
  assert.equal(savedAccounts.length, 1);
  assert.equal(savedAccounts[0].oauthToken, manusJwt);
  assert.equal(savedAccounts[0].extraMeta.authSource, 'bearer_header');
  assert.deepEqual(savedAccounts[0].extraMeta.localStorageSeed, { manus_token: manusJwt });
  assert.equal(savedAccounts[0].extraMeta.capturedCookies.length, 1);
  flowMgr.dispose();
});

test('Meta Muse RSC parsing, dual quota extraction, viewerId identity, dynamic Next-Action recovery, and graceful degradation', async () => {
  const sampleSub = {
    success: true,
    subscription: {
      subscriptionType: 'FREE',
      tier: { tierId: 'hatch_free', name: 'Muse Free', tierCode: 'HATCH_FREE', isPaid: false, rank: 0 },
      usage: { state: 'METERED', percentUsed: 0, resetsAt: 1796311279, quotaStatus: 'SUFFICIENT' },
      statusSubtitle: 'Weekly limit resets on Dec 3',
      usageRowLabel: 'Free plan',
      usageRowValueLabel: '0% used',
      topupBalance: 40000000,
      topupTotal: 40000000,
      topupRowLabel: 'Additional tokens',
      topupRowValueLabel: '0% used (1B tokens left)',
    },
  };
  const rscBody = `0:{"a":"$@1","f":"","b":"build123"}\n1:${JSON.stringify(sampleSub)}\n`;

  // 1. RSC Flight parser & dual-bucket quota extractor
  const parsed = parseNextActionRscPayload(rscBody);
  assert.equal(parsed?.success, true);
  assert.equal(parsed?.subscription?.subscriptionType, 'FREE');
  assert.equal(parseNextActionRscPayload('0:["not","a","sub"]\n'), null);

  const extracted = extractMetaMuseQuotas(rscBody);
  assert.equal(extracted.plan, 'FREE');
  assert.equal(extracted.quotas.length, 2);
  assert.deepEqual(extracted.quotas[0], {
    id: 'weekly_plan',
    label: 'Free plan',
    remainingPct: 100,
    usedText: '0% used',
    resetAt: new Date(1796311279 * 1000).toISOString(),
    statusHint: 'Weekly limit resets on Dec 3',
    tone: 'high',
  });
  assert.deepEqual(extracted.quotas[1], {
    id: 'additional_tokens',
    label: 'Additional tokens',
    remainingPct: 100,
    usedText: '0% used (1B tokens left)',
    resetAt: null,
    statusHint: '永不过期',
    tone: 'high',
  });

  // Partial usage + paid tier + omitting topup bucket when topupTotal=0 and no topupRowValueLabel
  const partial = extractMetaMuseQuotas({
    success: true,
    subscription: {
      tier: { name: 'Muse Pro' },
      usage: { percentUsed: 75, resetsAt: 1796400000 },
      statusSubtitle: 'Resets soon',
      topupBalance: 0,
      topupTotal: 0,
    },
  });
  assert.equal(partial.plan, 'PRO');
  assert.equal(partial.quotas.length, 1);
  assert.equal(partial.quotas[0].label, '周限额');
  assert.equal(partial.quotas[0].remainingPct, 25);
  assert.equal(partial.quotas[0].usedText, '75% used');
  assert.equal(partial.quotas[0].tone, 'mid');

  // 2. Chunk action ID & HTML deployment ID extractors
  const newActionId = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const mockChunk = `const x=(0,t.createServerReference)("${newActionId}",t.callServer,void 0,t.findSourceMapURL,"fetchSubscriptionAction");`;
  assert.equal(extractMetaMuseActionIdFromChunk(mockChunk), newActionId);
  const mockHtml = `<html><head><script src="/_next/static/chunks/app-layout.js?dpl=dpl_TestDeploy999"></script></head></html>`;
  assert.equal(extractMetaMuseDeploymentIdFromHtml(mockHtml), 'dpl_TestDeploy999');
  assert.deepEqual(extractMetaMuseChunkUrlsFromHtml(mockHtml), ['https://muse.ai/_next/static/chunks/app-layout.js?dpl=dpl_TestDeploy999']);

  // 3. detectAuthorizedWebSession uses viewer_id as stable label when email is absent
  const museDetected = detectAuthorizedWebSession({
    appId: 'metamuse',
    cookies: [],
    currentUrl: 'https://muse.ai/',
    pageAuth: { viewerId: '8844221100', sessionVerified: true, accessToken: 'muse_access_token_test_1234567890' },
  });
  assert.ok(museDetected);
  assert.equal(museDetected.viewerId, '8844221100');
  assert.equal(museDetected.label, 'Meta Muse · ID 8844221100');
  assert.equal(museDetected.authSource, 'page_storage');

  // 4. probeMetaMuseWithFetch: fallback actionId fails (Vercel redeploy) -> dynamic HTML/chunk discovery recovers!
  const seenActions = [];
  let sawDeployHeader = null;
  const recoveredRes = await probeMetaMuseWithFetch({
    fallbackActionId: META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID,
    fetchFn: async (url, init = {}) => {
      if (url === 'https://muse.ai/api/auth/check') {
        assert.equal(init.method, 'POST');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            access_token: 'muse_tok_validated_1234567890',
            session_binding_id: 'bind_test_1',
            viewer_id: '7766554433',
            outcome: 'validated',
          }),
        };
      }
      if (url === 'https://muse.ai/' && init.method === 'POST') {
        const aid = init.headers?.['Next-Action'];
        seenActions.push(aid);
        if (aid === META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID) {
          return { ok: false, status: 404, text: async () => 'Action not found' };
        }
        sawDeployHeader = init.headers?.['x-deployment-id'] || null;
        return { ok: true, status: 200, text: async () => rscBody };
      }
      if (url === 'https://muse.ai/' && init.method === 'GET') {
        return { ok: true, status: 200, text: async () => mockHtml };
      }
      if (url.includes('app-layout.js')) {
        return { ok: true, status: 200, text: async () => mockChunk };
      }
      return { ok: false, status: 404, text: async () => '' };
    },
  });
  assert.equal(recoveredRes.ok, true);
  assert.equal(recoveredRes.sessionVerified, true);
  assert.equal(recoveredRes.viewerId, '7766554433');
  assert.equal(recoveredRes.accessToken, 'muse_tok_validated_1234567890');
  assert.equal(recoveredRes.plan, 'FREE');
  assert.equal(recoveredRes.quotas.length, 2);
  assert.deepEqual(seenActions, [META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID, newActionId]);
  assert.equal(sawDeployHeader, 'dpl_TestDeploy999');

  // 5. Graceful degradation when subscription action & chunk discovery both fail
  const degradedRes = await probeMetaMuseWithFetch({
    fallbackActionId: META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID,
    fetchFn: async (url, init = {}) => {
      if (url === 'https://muse.ai/api/auth/check') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, viewer_id: '5544332211', outcome: 'validated' }) };
      }
      if (init.method === 'POST') return { ok: false, status: 500, text: async () => '' };
      return { ok: false, status: 503, text: async () => '' };
    },
  });
  assert.equal(degradedRes.ok, true);
  assert.equal(degradedRes.sessionVerified, true);
  assert.equal(degradedRes.viewerId, '5544332211');
  assert.deepEqual(degradedRes.quotas, []);

  // 6. Unauthenticated check response
  const unauthRes = await probeMetaMuseWithFetch({
    fetchFn: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: false, outcome: 'unauthenticated' }) }),
  });
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.unauthenticated, true);
});

test('fetchAntigravityQuota skips dead endpoint on loadCodeAssist network failure, respects totalTimeoutMs, and stops fast on 401', async () => {
  resetCloudCodeEndpointHealth();
  try {
  // 1. When loadCodeAssist fails with a network error on primary endpoint, must NOT call fetchAvailableModels on that same dead host and falls back cleanly to secondary
  const seen1 = [];
  const resFallback = await fetchAntigravityQuota({
    accessToken: 'tok-net-fallback',
    retryDelaysMs: [],
    requestTimeoutMs: 500,
    totalTimeoutMs: 2_000,
    fetchImpl: async url => {
      seen1.push(url);
      if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      if (url.includes('v1internal:loadCodeAssist')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
      }
      if (url.includes('v1internal:fetchAvailableModels')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.9 } } } }) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(resFallback.plan, 'PRO');
  assert.equal(seen1.filter(u => u.includes('daily-cloudcode-pa') && u.includes('fetchAvailableModels')).length, 0, 'Must skip fetchAvailableModels when loadCodeAssist fails on network');
  assert.ok(seen1.some(u => u.startsWith('https://cloudcode-pa.googleapis.com') && u.includes('fetchAvailableModels')));

  // 2. When all endpoints fail on network, fails with status=0 and isNetworkError=true within bounded calls
  const seen2 = [];
  await assert.rejects(
    fetchAntigravityQuota({
      accessToken: 'tok-net-fail',
      retryDelaysMs: [],
      requestTimeoutMs: 300,
      totalTimeoutMs: 1_500,
      fetchImpl: async url => {
        seen2.push(url);
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      },
    }),
    err => err.code === 'QUOTA_FETCH_FAILED' && err.status === 0 && err.isNetworkError === true && /\(network\)/.test(err.message),
  );
  assert.equal(seen2.length, 2, 'Each dead endpoint must only try loadCodeAssist once when retryDelaysMs is empty');

  // 3. When primary returns 401, stops immediately without scanning fallback endpoint
  const seen3 = [];
  await assert.rejects(
    fetchAntigravityQuota({
      accessToken: 'tok-expired',
      retryDelaysMs: [],
      fetchImpl: async url => {
        seen3.push(url);
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'UNAUTHENTICATED' } }) };
      },
    }),
    err => err.code === 'QUOTA_FETCH_FAILED' && err.status === 401 && err.isNetworkError === false,
  );
  assert.equal(seen3.length, 1, '401 on loadCodeAssist must fail fast without probing fetchAvailableModels or fallback endpoints');
  } finally {
    resetCloudCodeEndpointHealth();
  }
});

test('fetchAntigravityQuota preserves HTTP 200 ineligibleTiers VALIDATION_REQUIRED even when models are non-empty, supports recursive URL extraction + goo.gle allowlist, and probeAntigravityValidationUrl is read-only', async () => {
  // 1. UA alignment to resolved Antigravity client version (>= 2.39.0 baseline)
  const { resolveInstalledAntigravityVersion } = await import('./oauth-account-flow.mjs');
  const expectedWinVer = resolveInstalledAntigravityVersion({ platform: 'win32' });
  assert.equal(
    buildLoadCodeAssistUserAgent('win32', 'x64'),
    `antigravity/${expectedWinVer} windows/amd64 google-api-nodejs-client/10.3.0`,
  );

  // 2. Allowlist covers goo.gle, *.goo.gle, accounts.youtube.com while rejecting http, creds, LAN IPs, phishing
  assert.equal(sanitizeVerificationUrl('https://goo.gle/antigravity-verify?id=1'), 'https://goo.gle/antigravity-verify?id=1');
  assert.equal(sanitizeVerificationUrl('https://verify.goo.gle/step/1'), 'https://verify.goo.gle/step/1');
  assert.equal(sanitizeVerificationUrl('https://accounts.youtube.com/accounts/CheckConnection'), 'https://accounts.youtube.com/accounts/CheckConnection');
  assert.equal(sanitizeVerificationUrl('http://goo.gle/insecure'), null);
  assert.equal(sanitizeVerificationUrl('https://user:pass@accounts.google.com/v3'), null);
  assert.equal(sanitizeVerificationUrl('https://127.0.0.1/verify'), null);
  assert.equal(sanitizeVerificationUrl('https://192.168.1.5/verify'), null);
  assert.equal(sanitizeVerificationUrl('https://evil.example/verify'), null);

  // 3. Bounded recursive extraction handles nested help.links, allowedTiers, appealUrl, actionUrl, validationUri
  const nested1 = extractCloudCodeValidationInfo({
    data: {
      allowedTiers: [{
        id: 'standard',
        reasonCode: 'VALIDATION_REQUIRED',
        help: { links: [{ description: 'Verify', url: 'https://goo.gle/verify-nested-1' }] },
      }],
    },
  });
  assert.equal(nested1.validationRequired, true);
  assert.equal(nested1.validationUrl, 'https://goo.gle/verify-nested-1');

  const nested2 = extractCloudCodeValidationInfo(null, {
    data: {
      error: {
        message: 'Account verification required',
        details: [{
          reason: 'VALIDATION_REQUIRED',
          metadata: { appealUrl: 'https://accounts.google.com/ServiceLogin?appeal=1' },
        }],
      },
    },
  });
  assert.equal(nested2.validationRequired, true);
  assert.equal(nested2.validationUrl, 'https://accounts.google.com/ServiceLogin?appeal=1');

  // 4. HTTP 200 loadCodeAssist with ineligibleTiers[VALIDATION_REQUIRED] + non-empty fetchAvailableModels MUST NOT swallow validationRequired/validationUrl!
  const audits = [];
  const res200 = await fetchAntigravityQuota({
    accessToken: 'tok-200-verify',
    retryDelaysMs: [],
    onAudit: (ev, details) => audits.push({ ev, details }),
    fetchImpl: async url => {
      if (url.includes('v1internal:loadCodeAssist')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            cloudaicompanionProject: 'proj-unverified',
            currentTier: { id: 'free-tier' },
            ineligibleTiers: [{
              reasonCode: 'VALIDATION_REQUIRED',
              reasonMessage: 'Verify your account to continue.',
              validationUrl: 'https://goo.gle/ag-verify-200?secret=abc',
            }],
          }),
        };
      }
      if (url.includes('v1internal:fetchAvailableModels')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 1.0 } } },
          }),
        };
      }
      if (url.includes('v1internal:retrieveUserQuotaSummary')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ groups: [] }) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(res200.validationRequired, true, 'HTTP 200 ineligibleTiers VALIDATION_REQUIRED must NEVER be swallowed');
  assert.equal(res200.validationUrl, 'https://goo.gle/ag-verify-200?secret=abc');
  assert.equal(res200.quotas.length, 1);
  assert.ok(audits.some(a => a.ev === 'antigravity_quota_probe' && a.details.hostname === 'goo.gle' && a.details.validationRequired === true));
  assert.doesNotMatch(JSON.stringify(audits), /secret=abc|ag-verify-200/);

  // 5. probeAntigravityValidationUrl is strictly read-only (only loadCodeAssist, never onboardUser)
  const calledUrls = [];
  const probed = await probeAntigravityValidationUrl({
    accessToken: 'tok-live-probe',
    fetchImpl: async url => {
      calledUrls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ineligibleTiers: [{
            reasonCode: 'VALIDATION_REQUIRED',
            validationUri: 'https://accounts.google.com/v3/signin/challenge?token=xyz',
          }],
        }),
      };
    },
  });
  assert.equal(probed.validationRequired, true);
  assert.equal(probed.validationUrl, 'https://accounts.google.com/v3/signin/challenge?token=xyz');
  assert.equal(calledUrls.length, 1);
  assert.match(calledUrls[0], /v1internal:loadCodeAssist$/);
  assert.equal(calledUrls.some(u => /onboardUser/i.test(u)), false);
});

test('fetchAntigravityQuota attributes fetch_models network timeouts accurately and createProxyKeepAliveAgent builds/destroys cleanly', async () => {
  const audits = [];
  await assert.rejects(
    fetchAntigravityQuota({
      accessToken: 'tok-models-timeout',
      endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
      requestTimeoutMs: 400,
      totalTimeoutMs: 1_200,
      retryDelaysMs: [],
      onAudit: (ev, details) => audits.push({ ev, details }),
      fetchImpl: async url => {
        if (url.includes('v1internal:loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: 'proj-1' }) };
        }
        if (url.includes('v1internal:fetchAvailableModels')) {
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        return { ok: false, status: 404, text: async () => '{}' };
      },
    }),
    err => err.code === 'QUOTA_FETCH_FAILED' && err.isNetworkError === true,
  );
  const netAudit = audits.find(a => a.ev === 'antigravity_quota_probe' && a.details.reason === 'REQUEST_TIMEOUT');
  assert.ok(netAudit);
  assert.equal(netAudit.details.stage, 'fetch_models');
  assert.equal(netAudit.details.loadStatus, 200);
  assert.equal(netAudit.details.modelsStatus, 0);

  // createProxyKeepAliveAgent handles invalid URLs safely and creates/destroys valid proxy agents cleanly
  assert.equal(createProxyKeepAliveAgent(null), null);
  assert.equal(createProxyKeepAliveAgent('not-a-url'), null);
  const agent = createProxyKeepAliveAgent('http://127.0.0.1:17899');
  assert.ok(agent && agent.keepAlive === true && typeof agent.destroy === 'function');
  agent.destroy();
});

test('Cockpit parity: 3-row compact quotas, retired Argon filter, 0% Carbon preservation, legacy GPT-OSS Row 3, and summary-first skip of fetchAvailableModels', async () => {
  // 1) Exact Cockpit retired Argon summary group/window matcher
  for (const retired of ['argon', 'gemini-argon', 'gemini-argon-wtu', 'argon:weekly', 'argon:5h', 'gemini-argon-5h', 'gemini-argon-wtu-weekly', 'gemini-argon-pro-weekly']) {
    assert.equal(isRetiredArgonSummaryGroup(retired), true, `Expected retired Argon key: ${retired}`);
    assert.equal(isRetiredArgonSummaryWindow(retired), true, `Expected retired Argon window: ${retired}`);
  }
  assert.equal(isRetiredArgonSummaryWindow('gemini-carbon-wtu-weekly', 'Gemini 4 Carbon (Weekly)'), false);
  assert.equal(isRetiredArgonSummaryWindow('gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'), false);

  // 2) parseQuotaSummaryResponse filters retired Argon groups/buckets, preserves 0% Carbon, skips :5h when isFree=true
  const rawSummaryWithCarbon = {
    groups: [
      {
        groupId: 'gemini-argon',
        buckets: [
          { bucketId: 'gemini-argon-wtu-weekly', remainingFraction: 0.75, resetTime: '2026-12-05T00:00:00Z' },
        ],
      },
      {
        groupId: 'main',
        buckets: [
          { bucketId: 'gemini-5h', remainingFraction: 0.0, resetTime: '2026-11-29T15:00:00Z' },
          { bucketId: 'gemini-weekly', remainingFraction: 0.0, resetTime: '2026-12-05T00:00:00Z' },
          { bucketId: '3p-5h', remainingFraction: 0.5, resetTime: '2026-11-29T15:00:00Z' },
          { bucketId: '3p-weekly', remainingFraction: 0.0, resetTime: '2026-12-05T00:00:00Z' },
          { bucketId: 'argon:weekly', remainingFraction: 0.9, resetTime: '2026-12-05T00:00:00Z' },
          { bucketId: 'gemini-carbon-wtu-weekly', remainingFraction: 0.0, resetTime: '2026-12-05T00:00:00Z' },
        ],
      },
    ],
  };
  const parsedPaid = parseQuotaSummaryResponse(rawSummaryWithCarbon, { isFree: false });
  assert.deepEqual(
    parsedPaid.buckets.map(b => [b.id, b.remainingPct]),
    [
      ['gemini-5h', 0],
      ['gemini-weekly', 0],
      ['claude-5h', 50],
      ['claude-weekly', 0],
      ['gemini-carbon-wtu-weekly', 0],
    ],
  );
  const parsedFree = parseQuotaSummaryResponse(rawSummaryWithCarbon, { isFree: true });
  assert.deepEqual(
    parsedFree.buckets.map(b => [b.id, b.remainingPct]),
    [
      ['gemini-weekly', 0],
      ['claude-weekly', 0],
      ['gemini-carbon-wtu-weekly', 0],
    ],
  );

  // 3) normalizeCloudCodeQuotas keeps strictly <= 3 rows (max 6 slots):
  //    - New account (has Carbon): core 4 + 0% Carbon (no extra individual models)
  //    - Old account (no Carbon, has GPT-OSS): core 4 + GPT-OSS 120B (Medium) (ignores other individual models)
  const nowMs = Date.parse('2026-11-29T12:00:00Z');
  const legacyModels = {
    'gpt-oss-120b': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-12-05T00:00:00Z' } },
    'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 0.4, resetTime: '2026-12-04T00:00:00Z' } },
    'claude-sonnet-4-6': { displayName: 'Claude Sonnet 4.6', quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-29T15:00:00Z' } },
    'gemini-3.1-pro': { displayName: 'Gemini 3.1 Pro', quotaInfo: { remainingFraction: 0.7, resetTime: '2026-11-29T15:00:00Z' } },
    'gemini-3.8-flash': { displayName: 'Gemini 3.8 Flash', quotaInfo: { remainingFraction: 0.9, resetTime: '2026-11-29T15:00:00Z' } },
    'tab_jump_flash_lite_preview': { displayName: 'tab_jump', quotaInfo: { remainingFraction: 1.0 } },
  };
  const newAcctQuotas = normalizeCloudCodeQuotas(legacyModels, nowMs, rawSummaryWithCarbon, { isFree: false });
  assert.deepEqual(
    newAcctQuotas.map(q => [q.id, q.label, q.remainingPct]),
    [
      ['gemini-5h', 'Gemini · 5h', 0],
      ['gemini-weekly', 'Gemini · Weekly', 0],
      ['claude-5h', 'Claude · 5h', 50],
      ['claude-weekly', 'Claude · Weekly', 0],
      ['gemini-carbon-wtu-weekly', 'Gemini 4 Carbon (Weekly)', 0],
    ],
  );
  const oldSummaryNoCarbon = {
    groups: [{
      buckets: [
        { bucketId: 'gemini-5h', remainingFraction: 0.9, resetTime: '2026-11-29T15:00:00Z' },
        { bucketId: 'gemini-weekly', remainingFraction: 0.7, resetTime: '2026-12-05T00:00:00Z' },
        { bucketId: '3p-5h', remainingFraction: 1.0, resetTime: '2026-11-29T15:00:00Z' },
        { bucketId: '3p-weekly', remainingFraction: 0.25, resetTime: '2026-12-05T00:00:00Z' },
      ],
    }],
  };
  const oldAcctQuotas = normalizeCloudCodeQuotas(legacyModels, nowMs, oldSummaryNoCarbon, { isFree: false });
  assert.deepEqual(
    oldAcctQuotas.map(q => [q.id, q.label, q.remainingPct]),
    [
      ['gemini-5h', 'Gemini · 5h', 90],
      ['gemini-weekly', 'Gemini · Weekly', 70],
      ['claude-5h', 'Claude · 5h', 100],
      ['claude-weekly', 'Claude · Weekly', 25],
      ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', 40],
    ],
  );

  // 4a) New account with summary Carbon: retries transient retrieveUserQuotaSummary error and SKIPS fetchAvailableModels completely
  let newSummaryAttempts = 0;
  let newModelsCalls = 0;
  const newRes = await fetchAntigravityQuota({
    accessToken: 'tok-summary-first-new',
    endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
    nowMs,
    requestTimeoutMs: 400,
    totalTimeoutMs: 1_500,
    retryDelaysMs: [10],
    summaryRetryDelaysMs: [10],
    fetchImpl: async url => {
      if (url.includes('v1internal:loadCodeAssist')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: 'proj-new', paidTier: { id: 'pro' } }) };
      }
      if (url.includes('v1internal:fetchAvailableModels')) {
        newModelsCalls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ models: legacyModels }) };
      }
      if (url.includes('v1internal:retrieveUserQuotaSummary')) {
        newSummaryAttempts += 1;
        if (newSummaryAttempts === 1) throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
        return { ok: true, status: 200, text: async () => JSON.stringify(rawSummaryWithCarbon) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(newSummaryAttempts, 2, 'retrieveUserQuotaSummary must retry once after transient network error');
  assert.equal(newModelsCalls, 0, 'Must skip fetchAvailableModels when summary already fills core 4 + Row-3 Carbon');
  assert.equal(newRes.quotaSummaryStale, false);
  assert.deepEqual(newRes.modelQuotas, []);
  assert.deepEqual(
    newRes.quotas.map(q => [q.id, q.remainingPct]),
    [
      ['gemini-5h', 0],
      ['gemini-weekly', 0],
      ['claude-5h', 50],
      ['claude-weekly', 0],
      ['gemini-carbon-wtu-weekly', 0],
    ],
  );

  // 4b) Old account without summary Carbon: checks fetchAvailableModels ONLY to populate Row-3 GPT-OSS (no modelQuotas dump)
  let oldModelsCalls = 0;
  const oldRes = await fetchAntigravityQuota({
    accessToken: 'tok-summary-first-old',
    endpoints: ['https://daily-cloudcode-pa.googleapis.com'],
    nowMs,
    retryDelaysMs: [10],
    fetchImpl: async url => {
      if (url.includes('v1internal:loadCodeAssist')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: 'proj-old', paidTier: { id: 'pro' } }) };
      }
      if (url.includes('v1internal:retrieveUserQuotaSummary')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(oldSummaryNoCarbon) };
      }
      if (url.includes('v1internal:fetchAvailableModels')) {
        oldModelsCalls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ models: legacyModels }) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  assert.equal(oldModelsCalls, 1);
  assert.deepEqual(oldRes.modelQuotas, []);
  assert.deepEqual(
    oldRes.quotas.map(q => [q.id, q.remainingPct]),
    [
      ['gemini-5h', 90],
      ['gemini-weekly', 70],
      ['claude-5h', 100],
      ['claude-weekly', 25],
      ['gpt-oss-120b-medium', 40],
    ],
  );
});

test('HTTP/TLS proxy transport: Keep-Alive clears socket timeout, negotiates HTTP/1.1 ALPN, waits for secureConnect without unref, fail-fasts aborted responses, bypasses dirty agent on retry, and decodes gzip', async () => {
  // Verify precise error classification and transient retry coverage (including REQUEST_TIMEOUT)
  assert.equal(isTransientNetworkError(Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' })), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error('bad gzip'), { code: 'Z_DATA_ERROR' })), false);
  assert.equal(classifyProbeNetworkReason(Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' })), 'REQUEST_TIMEOUT');
  assert.equal(classifyProbeNetworkReason(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), 'ECONNRESET');
  assert.equal(classifyProbeNetworkReason(Object.assign(new Error('proxy 502'), { code: 'PROXY_CONNECT_FAILED' })), 'PROXY_CONNECT_FAILED');
  assert.equal(classifyProbeNetworkReason(new Error('unknown failure')), 'NETWORK_ERROR');

  // Helper: local HTTP CONNECT tunnel proxy forwarding to a local target server
  let connectCount = 0;
  let proxyForceStatus = 200;
  const proxyServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  const activeSockets = new Set();
  proxyServer.on('connect', (req, clientSocket, head) => {
    connectCount += 1;
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    if (proxyForceStatus !== 200) {
      clientSocket.write(`HTTP/1.1 ${proxyForceStatus} Bad Gateway\r\n\r\n`);
      clientSocket.destroy();
      return;
    }
    const [host, portStr] = String(req.url || '').split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      activeSockets.add(upstream);
      upstream.on('close', () => activeSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => { try { clientSocket.destroy(); } catch {} });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
  });

  // Target server handling: /abort-then-ok, /timeout-then-ok, /gzip-json
  let abortHits = 0;
  let timeoutHits = 0;
  let seenAcceptEncoding = '';
  const targetServer = http.createServer((req, res) => {
    if (req.url === '/abort-then-ok') {
      abortHits += 1;
      if (abortHits === 1) {
        // Send HTTP 200 headers with Content-Length larger than sent body, then hard-destroy mid-stream
        res.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"partial":');
        setTimeout(() => { try { res.socket.destroy(); } catch {} }, 15);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ recovered: 'abort', hits: abortHits }));
      return;
    }
    if (req.url === '/timeout-then-ok') {
      timeoutHits += 1;
      if (timeoutHits === 1) {
        setTimeout(() => {
          try {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ slow: true }));
          } catch {}
        }, 450);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ recovered: 'timeout', hits: timeoutHits }));
      return;
    }
    if (req.url === '/gzip-json') {
      seenAcceptEncoding = String(req.headers['accept-encoding'] || '');
      const gz = zlib.gzipSync(JSON.stringify({ compressed: true, models: ['gemini-5h', 'claude-5h'] }));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gz.length),
      });
      res.end(gz);
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  const targetPort = targetServer.address().port;
  const proxyPort = proxyServer.address().port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  try {
    // 1) createProxyKeepAliveAgent: clears socket.setTimeout(0), passes ALPNProtocols:['http/1.1'],
    //    waits for 'secureConnect' before returning socket, and NEVER calls tlsSocket.unref()
    let capturedTlsOpts = null;
    let socketTimeoutCleared = false;
    let unrefCalls = 0;
    let cbInvoked = false;
    let fakeTls = null;
    const agent = createProxyKeepAliveAgent(proxyUrl, {
      maxSockets: 2,
      maxFreeSockets: 1,
      connectTimeoutMs: 3_000,
      tlsConnectImpl: opts => {
        capturedTlsOpts = opts;
        // Spy on whether socket timeout was cleared before TLS upgrade (socket.timeout === undefined or 0)
        socketTimeoutCleared = opts.socket.timeout === undefined || opts.socket.timeout === 0;
        fakeTls = new EventEmitter();
        fakeTls.unref = () => { unrefCalls += 1; };
        fakeTls.destroy = () => { try { opts.socket.destroy(); } catch {} };
        setTimeout(() => fakeTls.emit('secureConnect'), 25);
        return fakeTls;
      },
    });
    const readySocket = await new Promise((resolve, reject) => {
      agent.createConnection({ host: '127.0.0.1', port: targetPort, servername: 'daily-cloudcode-pa.googleapis.com' }, (err, sock) => {
        cbInvoked = true;
        if (err) reject(err);
        else resolve(sock);
      });
      // Immediately after synchronous call, cb must NOT have fired before secureConnect
      assert.equal(cbInvoked, false);
    });
    assert.equal(readySocket, fakeTls);
    assert.equal(socketTimeoutCleared, true, 'TCP socket timeout must be cleared to 0 after CONNECT');
    assert.deepEqual(capturedTlsOpts.ALPNProtocols, ['http/1.1']);
    assert.equal(capturedTlsOpts.servername, 'daily-cloudcode-pa.googleapis.com');
    assert.equal(unrefCalls, 0, 'Active TLS socket must NEVER call .unref()');
    readySocket.destroy();
    agent.destroy();

    // 2) Mid-stream aborted/truncated HTTP 200 response fails fast (not waiting 5s timeout) and recovers on fresh CONNECT retry
    const cBeforeAbort = connectCount;
    const t0 = Date.now();
    const abortRes = await httpRequestWithProxy({
      url: `http://127.0.0.1:${targetPort}/abort-then-ok`,
      method: 'GET',
      proxyUrl,
      timeoutMs: 5_000,
      retryDelaysMs: [15],
    });
    const abortElapsed = Date.now() - t0;
    assert.equal(abortRes.ok, true);
    assert.deepEqual(abortRes.data, { recovered: 'abort', hits: 2 });
    assert.ok(abortElapsed < 1_500, `Expected fail-fast on mid-stream abort (<1500ms), got ${abortElapsed}ms`);
    assert.equal(connectCount - cBeforeAbort, 2, 'Retry must open a fresh CONNECT tunnel');

    // 3) REQUEST_TIMEOUT triggers transient retry and succeeds on fresh CONNECT tunnel
    const cBeforeTimeout = connectCount;
    const timeoutRes = await httpRequestWithProxy({
      url: `http://127.0.0.1:${targetPort}/timeout-then-ok`,
      method: 'GET',
      proxyUrl,
      timeoutMs: 140,
      retryDelaysMs: [15],
    });
    assert.equal(timeoutRes.ok, true);
    assert.deepEqual(timeoutRes.data, { recovered: 'timeout', hits: 2 });
    assert.equal(connectCount - cBeforeTimeout, 2);

    // 4) Automatically sends Accept-Encoding: gzip, deflate, routes STRICTLY through proxy CONNECT (never direct),
    //    and decodes gzip JSON body
    const cBeforeGz = connectCount;
    const gzRes = await httpRequestWithProxy({
      url: `http://127.0.0.1:${targetPort}/gzip-json`,
      method: 'GET',
      proxyUrl,
      timeoutMs: 3_000,
      retryDelaysMs: [],
    });
    assert.equal(gzRes.ok, true);
    assert.equal(connectCount - cBeforeGz, 1, 'One-shot proxied request must strictly traverse CONNECT tunnel (never bypass proxy)');
    assert.match(seenAcceptEncoding, /gzip/i);
    assert.match(seenAcceptEncoding, /deflate/i);
    assert.deepEqual(gzRes.data, { compressed: true, models: ['gemini-5h', 'claude-5h'] });

    // 5) Retry (attempt > 0) bypasses dirty proxyAgent (passes proxyAgent: null -> fresh CONNECT path)
    let dirtyAgentHits = 0;
    const dirtyFakeAgent = {
      addRequest(req) {
        dirtyAgentHits += 1;
        setImmediate(() => req.destroy(Object.assign(new Error('dirty keep-alive socket reset'), { code: 'ECONNRESET' })));
      },
    };
    const cBeforeDirty = connectCount;
    proxyForceStatus = 502;
    await assert.rejects(
      httpRequestWithProxy({
        url: `https://127.0.0.1:${targetPort}/v1internal:retrieveUserQuotaSummary`,
        method: 'POST',
        body: {},
        proxyUrl,
        proxyAgent: dirtyFakeAgent,
        timeoutMs: 2_000,
        retryDelaysMs: [10],
      }),
      err => err.code === 'PROXY_CONNECT_FAILED',
    );
    proxyForceStatus = 200;
    assert.equal(dirtyAgentHits, 1, 'Dirty proxyAgent must only be used on attempt 0');
    assert.equal(connectCount - cBeforeDirty, 1, 'Attempt 1 must bypass dirty agent and dial fresh CONNECT tunnel');
  } finally {
    for (const s of activeSockets) { try { s.destroy(); } catch {} }
    await new Promise(resolve => proxyServer.close(resolve));
    await new Promise(resolve => targetServer.close(resolve));
  }
});

test('Cockpit parity: fetchCopilotQuota prefers premium_models, handles unlimited/non-displayable snapshots, normalizes PRO+, and sends API version header', async () => {
  let seenHeaders = null;
  const res = await fetchCopilotQuota({
    accessToken: 'ghu-test-token',
    fetchImpl: async (url, init = {}) => {
      assert.equal(url, 'https://api.github.com/copilot_internal/user');
      seenHeaders = init.headers;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          copilot_plan: 'individual',
          quota_reset_date_utc: '2026-12-01T00:00:00Z',
          quota_snapshots: {
            premium_models: { entitlement: 1500, remaining: 1200, percent_remaining: 80 },
            premium_interactions: { entitlement: 300, remaining: 30, percent_remaining: 10 },
            chat: { unlimited: true, entitlement: -1 },
            completions: { entitlement: 0, percent_remaining: 0, has_quota: false },
          },
        }),
      };
    },
  });
  assert.equal(seenHeaders['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(res.plan, 'PRO+');
  assert.equal(res.quotas.length, 2, 'completions with entitlement=0/has_quota=false must be skipped');
  assert.deepEqual(res.quotas[0], {
    id: 'premium_interactions',
    label: 'Premium 交互',
    remainingPct: 80,
    usedText: '1200/1500',
    resetAt: '2026-12-01T00:00:00.000Z',
    tone: 'high',
  });
  assert.deepEqual(res.quotas[1], {
    id: 'chat',
    label: 'Chat 额度',
    remainingPct: 100,
    usedText: '无限',
    statusHint: '套餐包含 · 无上限',
    resetAt: null,
    tone: 'high',
  });

  // Fallback calculation when percent_remaining is omitted + individual (< 1500) -> PRO
  const res2 = await fetchCopilotQuota({
    accessToken: 'ghu-pro-token',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        copilot_plan: 'individual',
        limited_user_reset_date: 1796083200,
        quota_snapshots: {
          premium_interactions: { entitlement: 300, remaining: 75 },
          completions: { entitlement: -1 },
        },
      }),
    }),
  });
  assert.equal(res2.plan, 'PRO');
  assert.equal(res2.quotas[0].remainingPct, 25);
  assert.equal(res2.quotas[0].usedText, '75/300');
  assert.equal(res2.quotas[0].resetAt, new Date(1796083200 * 1000).toISOString());
  assert.equal(res2.quotas[1].usedText, '无限');
});

test('C7: Cloud Code endpoints fast-fail on 400/401/403/404, fall back on 429/5xx/network, and demote ECONNRESET/TLS hosts for 10 minutes', async () => {
  resetCloudCodeEndpointHealth();
  let fakeNow = Date.parse('2026-11-30T02:00:00Z');
  try {
    // 1. Business HTTP errors 400 / 401 / 403 / 404 on primary must fast-fail WITHOUT hitting secondary endpoint
    for (const status of [400, 401, 403, 404]) {
      const seen = [];
      await assert.rejects(
        fetchAntigravityQuota({
          accessToken: `tok-${status}`,
          retryDelaysMs: [],
          healthNow: () => fakeNow,
          fetchImpl: async url => {
            seen.push(url);
            return {
              ok: false,
              status,
              text: async () => JSON.stringify({ error: { message: `HTTP_${status}` } }),
            };
          },
        }),
        err => err.code === 'QUOTA_FETCH_FAILED' && err.status === status,
      );
      assert.equal(seen.length, 1, `HTTP ${status} must fast-fail on primary endpoint without falling back`);
      assert.ok(seen[0].startsWith('https://daily-cloudcode-pa.googleapis.com'));
    }

    // 2. probeAntigravityValidationUrl also fast-fails on 403 without hitting secondary endpoint
    const probeSeen = [];
    const probeRes = await probeAntigravityValidationUrl({
      accessToken: 'tok-probe-403',
      healthNow: () => fakeNow,
      fetchImpl: async url => {
        probeSeen.push(url);
        return {
          ok: false,
          status: 403,
          text: async () => JSON.stringify({
            error: {
              message: 'Verify your account',
              details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/v3/signin/continue?plt=abc' } }],
            },
          }),
        };
      },
    });
    assert.equal(probeSeen.length, 1, 'probeAntigravityValidationUrl must stop on 403 without trying secondary endpoint');
    assert.equal(probeRes.validationRequired, true);
    assert.match(probeRes.validationUrl, /^https:\/\/accounts\.google\.com\//);

    // 3. HTTP 429 and 503 DO fall back cleanly to secondary endpoint (without demoting primary)
    for (const status of [429, 503]) {
      const seen = [];
      const res = await fetchAntigravityQuota({
        accessToken: `tok-${status}`,
        retryDelaysMs: [],
        healthNow: () => fakeNow,
        fetchImpl: async url => {
          seen.push(url);
          if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) {
            return { ok: false, status, text: async () => '{}' };
          }
          if (url.includes('loadCodeAssist')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.7 } } } }),
          };
        },
      });
      assert.equal(res.plan, 'PRO');
      assert.ok(seen.some(u => u.startsWith('https://daily-cloudcode-pa.googleapis.com')));
      assert.ok(seen.some(u => u.startsWith('https://cloudcode-pa.googleapis.com')));
      assert.deepEqual(getCloudCodeEndpointHealthSnapshot(fakeNow), {}, `HTTP ${status} must not demote primary`);
    }

    // 4. ECONNRESET / TLS handshake failure demotes primary for 10 minutes -> next request tries healthy secondary FIRST!
    const seenReset = [];
    const resAfterReset = await fetchAntigravityQuota({
      accessToken: 'tok-reset',
      retryDelaysMs: [],
      healthNow: () => fakeNow,
      fetchImpl: async url => {
        seenReset.push(url);
        if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) {
          throw Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
        }
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'ultra' } }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.9 } } } }),
        };
      },
    });
    assert.equal(resAfterReset.plan, 'ULTRA');
    const healthSnap = getCloudCodeEndpointHealthSnapshot(fakeNow);
    assert.ok(healthSnap['https://daily-cloudcode-pa.googleapis.com'], 'Primary endpoint must be recorded as demoted');
    assert.equal(healthSnap['https://daily-cloudcode-pa.googleapis.com'].demotedUntilMs, fakeNow + 10 * 60_000);

    // 5 minutes later: daily-cloudcode-pa is still demoted -> cloudcode-pa is tried FIRST!
    fakeNow += 5 * 60_000;
    const seenDemoted = [];
    await fetchAntigravityQuota({
      accessToken: 'tok-demoted',
      retryDelaysMs: [],
      healthNow: () => fakeNow,
      fetchImpl: async url => {
        seenDemoted.push(url);
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.8 } } } }),
        };
      },
    });
    assert.ok(seenDemoted[0].startsWith('https://cloudcode-pa.googleapis.com'), 'Demoted primary must be skipped in favor of healthy secondary');
    assert.equal(seenDemoted.some(u => u.startsWith('https://daily-cloudcode-pa.googleapis.com')), false);

    // After 10 minutes total: demotion expires and daily-cloudcode-pa is tried first again
    fakeNow += 5 * 60_000 + 1;
    assert.deepEqual(getCloudCodeEndpointHealthSnapshot(fakeNow), {});
    const seenRecovered = [];
    await fetchAntigravityQuota({
      accessToken: 'tok-recovered',
      retryDelaysMs: [],
      healthNow: () => fakeNow,
      fetchImpl: async url => {
        seenRecovered.push(url);
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ models: { 'gemini-pro': { displayName: 'Gemini Pro', quotaInfo: { remainingFraction: 0.85 } } } }),
        };
      },
    });
    assert.ok(seenRecovered[0].startsWith('https://daily-cloudcode-pa.googleapis.com'), 'Primary endpoint must recover automatically after 10 min TTL');
  } finally {
    resetCloudCodeEndpointHealth();
  }
});

test('probeAntigravityValidationUrl queries retrieveUserQuotaSummary when loadCodeAssist=200 returns no URL and stops after definitive single-endpoint response', async () => {
  resetCloudCodeEndpointHealth();
  try {
    // 1. Real production pattern (noya-auth.log): loadCodeAssist=200 (projectId present, no validationUrl)
    //    -> must query retrieveUserQuotaSummary on the SAME primary endpoint, extract 403 VALIDATION_REQUIRED URL,
    //    and make ZERO requests to secondary endpoint or onboardUser!
    const seen = [];
    const customAgent = { destroy() {} };
    const probed = await probeAntigravityValidationUrl({
      accessToken: 'tok-summary-403',
      proxyAgent: customAgent,
      fetchImpl: async (url, init = {}) => {
        seen.push(url);
        if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              cloudaicompanionProject: 'proj-ag-123',
              currentTier: { id: 'free-tier' },
            }),
          };
        }
        if (url === 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary') {
          assert.equal(JSON.parse(init.body).project, 'proj-ag-123');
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
                    validation_url: 'https://accounts.google.com/v3/signin/continue?plt=fresh-summary-tok',
                  },
                }],
              },
            }),
          };
        }
        throw new Error(`Unexpected fallback/extra call: ${url}`);
      },
    });
    assert.equal(probed.validationRequired, true);
    assert.equal(probed.validationUrl, 'https://accounts.google.com/v3/signin/continue?plt=fresh-summary-tok');
    assert.equal(probed.loadStatus, 200);
    assert.equal(probed.summaryStatus, 403);
    assert.deepEqual(seen, [
      'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
      'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
    ]);
    assert.equal(seen.some(u => /onboardUser/i.test(u)), false);

    // 2. When loadCodeAssist=200 AND retrieveUserQuotaSummary=200 (already verified), must break cleanly with 0 fallback calls
    const seenVerified = [];
    const resVerified = await probeAntigravityValidationUrl({
      accessToken: 'tok-verified-200',
      fetchImpl: async url => {
        seenVerified.push(url);
        if (url.startsWith('https://cloudcode-pa.googleapis.com')) {
          throw new Error('Must NOT scan fallback endpoint after primary 200+200');
        }
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'pro' } }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ buckets: [] }) };
      },
    });
    assert.equal(resVerified.validationRequired, false);
    assert.equal(resVerified.validationUrl, null);
    assert.equal(resVerified.loadStatus, 200);
    assert.equal(resVerified.summaryStatus, 200);
    assert.equal(seenVerified.length, 2);
  } finally {
    resetCloudCodeEndpointHealth();
  }
});

test('Google OAuth flow allocates persistent profile dir, passes verifyProfileKey on success, and cleans unbound temp dir on cancel', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-oauth-profile-flow-'));
  try {
    const verifyRoot = path.join(tmp, 'verify-profiles');
    mkdirSync(verifyRoot, { recursive: true });
    const browserOpens = [];
    const authorizedPayloads = [];
    const mgr = createOAuthAccountFlowManager({
      environmentModeProvider: () => 'own_network',
      verifyProfileRootDir: verifyRoot,
      resolveOAuthProfile: ({ appId, alias }) => {
        if (alias === 'existing-ag') {
          const dir = path.join(verifyRoot, 'eeeeeeeeeeeeeeeeeeeeeeee');
          mkdirSync(dir, { recursive: true });
          return { key: 'eeeeeeeeeeeeeeeeeeeeeeee', dir, isExistingAccount: true };
        }
        return null;
      },
      openOAuthWindow: async opts => {
        browserOpens.push(opts);
        if (opts.persistentUserDataDir) mkdirSync(opts.persistentUserDataDir, { recursive: true });
        return { browser: 'chrome', close() {} };
      },
      onAccountAuthorized: async payload => {
        authorizedPayloads.push(payload);
        return { id: payload.alias, appId: payload.appId, email: payload.email };
      },
      fetchImpl: async url => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'ag-tok', refresh_token: '1//0g', expires_in: 3600 }) };
        }
        if (url.includes('oauth2/v2/userinfo')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ email: 'new-oauth@gmail.com' }) };
        }
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ currentTier: { id: 'free-tier' } }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({}) };
      },
    });

    // 1. Cancel unbound new OAuth flow -> temp verify dir is deleted
    const cancelledFlow = await mgr.start({ appId: 'antigravity', alias: 'new-cancel' });
    const cancelledDir = browserOpens[0].persistentUserDataDir;
    assert.ok(cancelledDir && cancelledDir.startsWith(verifyRoot));
    assert.equal(existsSync(cancelledDir), true);
    mgr.cancel({ flowId: cancelledFlow.flowId });
    assert.equal(existsSync(cancelledDir), false, 'Cancelled unbound temp OAuth dir must be cleaned up');

    // 2. Cancel existing account reauth -> persistent profile dir MUST be preserved
    const reauthFlow = await mgr.start({ appId: 'antigravity', alias: 'existing-ag' });
    const existingDir = browserOpens[1].persistentUserDataDir;
    assert.equal(existingDir, path.join(verifyRoot, 'eeeeeeeeeeeeeeeeeeeeeeee'));
    mgr.cancel({ flowId: reauthFlow.flowId });
    assert.equal(existsSync(existingDir), true, 'Existing account verify profile must never be deleted on cancel');

    // 3. Successful Google OAuth passes verifyProfileKey and marks .dingtu-profile-state.json
    const okFlow = await mgr.start({ appId: 'antigravity', alias: 'new-ok' });
    const okDir = browserOpens[2].persistentUserDataDir;
    await mgr.submitCallback({ flowId: okFlow.flowId, callbackUrl: 'test-code-123' });
    assert.equal(authorizedPayloads.length, 1);
    assert.equal(authorizedPayloads[0].verifyProfileKey, path.basename(okDir));
    const stateObj = JSON.parse(readFileSync(path.join(okDir, '.dingtu-profile-state.json'), 'utf8'));
    assert.equal(stateObj.version, 1);
    assert.ok(Date.parse(stateObj.googleWebSessionObservedAt) > 0);

    // 4. cancelAll() cancels all pending web & oauth flows and closes handles cleanly
    let closedWebCount = 0;
    const mgrMulti = createOAuthAccountFlowManager({
      openOAuthWindow: async ({ url }) => {
        browserOpens.push({ url, persistentUserDataDir: null });
        return { close: () => { closedWebCount += 1; } };
      },
      openWebLoginWindow: async () => ({
        ok: true,
        close: () => { closedWebCount += 1; },
        focus: () => true,
        captureNow: async () => ({ captured: false }),
      }),
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      onAccountAuthorized: async payload => payload,
    });
    const f1 = await mgrMulti.start({ appId: 'manus', alias: 'm1' });
    const f2 = await mgrMulti.start({ appId: 'metamuse', alias: 'm2' });
    const cancelledCount = mgrMulti.cancelAll({ reason: '网络环境已切换，已取消进行中的授权。' });
    assert.equal(cancelledCount, 2);
    assert.equal(mgrMulti.status({ flowId: f1.flowId }).status, 'cancelled');
    assert.equal(mgrMulti.status({ flowId: f2.flowId }).status, 'cancelled');
    assert.equal(closedWebCount, 2);
    mgrMulti.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1.55 upstream HTTP fail-closed rejects unproxied requests without allowDirect and sends authentic consistent User-Agents', async () => {
  await assert.rejects(
    httpRequestWithProxy({
      url: 'https://oauth2.googleapis.com/token',
      method: 'POST',
      proxyUrl: null,
      allowDirect: false,
    }),
    err => err?.code === 'LOCAL_PROXY_NOT_READY',
  );

  const seenUAs = [];
  const captureFetch = async (url, init = {}) => {
    seenUAs.push({ url: String(url), ua: init.headers?.['User-Agent'] || init.headers?.['user-agent'] || '' });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ access_token: 'tok-1', refresh_token: 'rt-1', expires_in: 3600 }),
    };
  };

  await exchangeAntigravityCode({ code: 'c1', redirectUri: 'http://127.0.0.1:1/cb', fetchImpl: captureFetch });
  await exchangeGeminiCliCode({ code: 'c2', redirectUri: 'http://127.0.0.1:2/cb', codeVerifier: 'cv', fetchImpl: captureFetch });
  await exchangeCodexCode({ code: 'c3', redirectUri: 'http://127.0.0.1:3/cb', codeVerifier: 'cv', fetchImpl: captureFetch });
  await refreshClaudeCodeToken({ refreshToken: 'rt-cc', fetchImpl: captureFetch });

  assert.equal(seenUAs.length, 4);
  assert.match(seenUAs[0].ua, /^antigravity\//);
  assert.match(seenUAs[1].ua, /^GeminiCLI\//);
  assert.match(seenUAs[2].ua, /^codex_cli_rs\//);
  assert.match(seenUAs[3].ua, /^claude-code\//);
  for (const item of seenUAs) {
    assert.doesNotMatch(item.ua, /vscode\/1\.X|DingtuDesktop|dingtu-workbench/i);
  }
});

test('httpRequestWithProxy preserves explicit Accept-Language and defaults without exitGeo spoofing', async () => {
  const seenLangs = [];
  const captureFetch = async (_url, init = {}) => {
    seenLangs.push(init.headers?.['Accept-Language'] ?? null);
    return { ok: true, status: 200, text: async () => '{}' };
  };

  await httpRequestWithProxy({
    url: 'https://oauth2.googleapis.com/token',
    method: 'GET',
    exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' },
    fetchImpl: captureFetch,
  });
  await httpRequestWithProxy({
    url: 'https://oauth2.googleapis.com/token',
    method: 'GET',
    allowDirect: false,
    fetchImpl: captureFetch,
  });
  await httpRequestWithProxy({
    url: 'https://oauth2.googleapis.com/token',
    method: 'GET',
    allowDirect: true,
    fetchImpl: captureFetch,
  });
  await httpRequestWithProxy({
    url: 'https://oauth2.googleapis.com/token',
    method: 'GET',
    headers: { 'Accept-Language': 'fr-FR' },
    exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' },
    fetchImpl: captureFetch,
  });

  assert.deepEqual(seenLangs, ['en-US,en;q=0.9', 'en-US,en;q=0.9', null, 'fr-FR']);
});

test('v1.56 §45.4 OAuth flow routes browser launch and token exchange through resolved 17901..17916 exit and records transport health', async () => {
  const seenResolveArgs = [];
  const seenBrowserSpecs = [];
  const seenExchanges = [];
  const recordedTransports = [];
  const authorizedPayloads = [];
  let flowMgr;
  try {
    flowMgr = createOAuthAccountFlowManager({
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      exitRouteResolver: args => {
        seenResolveArgs.push(args);
        return {
          mode: 'multi_exit',
          proxyUrl: 'http://127.0.0.1:17902',
          boundAllocationId: '22222222-2222-4222-8222-222222222222',
          activeAllocationId: '22222222-2222-4222-8222-222222222222',
          exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP', regionLabel: 'Tokyo' },
        };
      },
      recordExitTransport: (allocationId, result) => {
        recordedTransports.push({ allocationId, result });
      },
      openOAuthWindow: async spec => {
        seenBrowserSpecs.push(spec);
        return { ok: true, close: () => {}, focus: () => true };
      },
      onAccountAuthorized: async payload => {
        authorizedPayloads.push(payload);
        return { id: payload.alias, email: payload.email };
      },
      fetchImpl: async (url, init) => {
        seenExchanges.push({ url: String(url), proxy: init?.proxy || null, headers: init?.headers || {} });
        const idHeader = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
        const idBody = Buffer.from(JSON.stringify({ email: 'tokyo-oauth@example.com' })).toString('base64url');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: 'at-tokyo-1',
            refresh_token: '1//tokyo-rt',
            expires_in: 3600,
            id_token: `${idHeader}.${idBody}.sig`,
          }),
        };
      },
    });

    const started = await flowMgr.start({ appId: 'codex', alias: 'tokyo-1' });
    assert.equal(seenResolveArgs.length, 1);
    assert.equal(seenResolveArgs[0].appId, 'codex');
    assert.equal(seenBrowserSpecs[0].proxyUrl, 'http://127.0.0.1:17902');
    assert.equal(seenBrowserSpecs[0].exitGeo?.timezone, 'Asia/Tokyo');

    const redirectUri = started.redirectUri || new URL(started.authUrl).searchParams.get('redirect_uri');
    const state = new URL(started.authUrl).searchParams.get('state');
    const cbRes = await flowMgr.submitCallback({
      flowId: started.flowId,
      callbackUrl: `${redirectUri}?code=authcode123&state=${encodeURIComponent(state)}`,
    });
    assert.equal(cbRes.status, 'completed');
    assert.equal(seenExchanges[0].headers['Accept-Language'], 'en-US,en;q=0.9');
    assert.equal(authorizedPayloads[0].boundAllocationId, '22222222-2222-4222-8222-222222222222');
    assert.equal(recordedTransports[0].allocationId, '22222222-2222-4222-8222-222222222222');
    assert.equal(recordedTransports[0].result.ok, true);
  } finally {
    flowMgr?.dispose?.();
  }
});

test('v0.2.7 Copilot device_code polling builds tokForm cleanly without ReferenceError and authorizes account', async () => {
  const tokenPollBodies = [];
  const authorized = [];
  const origSetTimeout = globalThis.setTimeout;
  const fastTimers = [];
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay >= 5000 && delay < 60_000) {
      const h = origSetTimeout(() => fn(...args), 5);
      fastTimers.push(h);
      return h;
    }
    return origSetTimeout(fn, delay, ...args);
  };

  let flowMgr;
  try {
    flowMgr = createOAuthAccountFlowManager({
      environmentModeProvider: () => 'safe_tunnel',
      proxyUrlProvider: () => 'http://127.0.0.1:17899',
      openOAuthWindow: async () => ({ ok: true, close: () => {}, focus: () => true }),
      onAccountAuthorized: async payload => {
        authorized.push(payload);
        return { id: payload.alias, email: payload.email, label: payload.label };
      },
      fetchImpl: async (url, init = {}) => {
        const target = String(url);
        if (target.includes('github.com/login/device/code')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              device_code: 'dev-code-v027',
              user_code: 'TEST-027',
              verification_uri: 'https://github.com/login/device',
              expires_in: 600,
              interval: 5,
            }),
          };
        }
        if (target.includes('github.com/login/oauth/access_token')) {
          tokenPollBodies.push(String(init.body || ''));
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ access_token: 'ghu_v027_ok' }),
          };
        }
        if (target.includes('api.github.com/user')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ login: 'octo-v027', email: 'octo@example.com' }),
          };
        }
        if (target.includes('api.github.com/copilot_internal/user')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ copilot_plan: 'individual', quota_snapshots: {} }) };
        }
        throw new Error(`Unexpected URL ${target}`);
      },
    });

    const flow = await flowMgr.start({ appId: 'copilot', alias: 'cp-v027' });
    assert.equal(flow.mode, 'device_code');
    for (let i = 0; i < 40; i += 1) {
      if (flowMgr.status({ flowId: flow.flowId }).status === 'completed') break;
      await new Promise(r => origSetTimeout(r, 15));
    }
    assert.equal(flowMgr.status({ flowId: flow.flowId }).status, 'completed');
    assert.equal(tokenPollBodies.length >= 1, true);
    const params = new URLSearchParams(tokenPollBodies[0]);
    assert.equal(params.get('device_code'), 'dev-code-v027');
    assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
    assert.ok(params.get('client_id'));
    assert.equal(authorized[0].oauthToken, 'ghu_v027_ok');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    for (const h of fastTimers) clearTimeout(h);
    flowMgr?.dispose?.();
  }
});

test('createProxyKeepAliveAgent keeps persistent post-handshake error guards on pooled raw and TLS tunnel sockets', async () => {
  const serverSockets = new Set();
  const server = http.createServer((_req, res) => res.end('ok'));
  server.on('connect', (_req, socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
    socket.on('end', () => { try { socket.destroy(); } catch {} });
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tlsAgent = createProxyKeepAliveAgent(`http://127.0.0.1:${port}`, {
    connectTimeoutMs: 1000,
    tlsConnectImpl: ({ socket }) => {
      const ee = new EventEmitter();
      ee.destroyed = false;
      ee.underlyingSocket = socket;
      ee.destroy = () => { ee.destroyed = true; try { socket.destroy(); } catch {} };
      setTimeout(() => ee.emit('secureConnect'), 10);
      return ee;
    },
  });
  try {
    const tlsSock = await new Promise((resolve, reject) => {
      tlsAgent.createConnection({ host: 'target.example.test', port: 443, servername: 'target.example.test' }, (err, sock) => (err ? reject(err) : resolve(sock)));
    });
    assert.equal(tlsSock.listenerCount('error') >= 1, true);
    assert.equal(tlsSock.underlyingSocket.listenerCount('error') >= 1, true);
    assert.doesNotThrow(() => tlsSock.underlyingSocket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })));
    assert.equal(tlsSock.destroyed, true);
  } finally {
    tlsAgent.destroy();
    for (const s of serverSockets) {
      try { s.destroy(); } catch {}
    }
    try { server.closeAllConnections?.(); } catch {}
    await new Promise(resolve => server.close(resolve));
  }
});

test('v0.3.2 Antigravity 2.39.0 baseline User-Agent builders', () => {
  assert.equal(ANTIGRAVITY_BASELINE_VERSION, '2.39.0');
  assert.match(buildCloudCodeUserAgent('win32', 'x64', '2.39.0'), /antigravity\/2\.39\.0/);
  assert.match(buildLoadCodeAssistUserAgent('darwin', 'arm64', '2.39.0'), /antigravity\/2\.39\.0/);
});
