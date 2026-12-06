import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createAuthAuditLogger, sanitizeAuthAudit } from './auth-audit.mjs';

test('auth diagnostics accept only fixed events, known codes, statuses and request ids', () => {
  assert.deepEqual(sanitizeAuthAudit('login_failed', { status: 401, code: 'SESSION_INVALID', requestId: 'req_abc', token: 'RAW_SECRET', cookie: 'RAW_COOKIE', message: 'RAW_MESSAGE', url: 'https://example.test/?code=RAW_CODE' }), { event: 'login_failed', status: 401, code: 'SESSION_INVALID', request_id: 'req_abc' });
  assert.equal(sanitizeAuthAudit('RAW_SECRET'), null);
  assert.deepEqual(sanitizeAuthAudit('login_failed', { status: 0, code: 'RAW_SECRET', requestId: 'nda_RAW_SECRET' }), { event: 'login_failed' });
  assert.deepEqual(sanitizeAuthAudit('login_failed', { requestId: 'req_abc\nRAW_SECRET' }), { event: 'login_failed' });
});

test('auth log writes in order and rotates within the configured bound', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-audit-'));
  try {
    const logger = createAuthAuditLogger({ directory, maxBytes: 512, now: () => Date.parse('2026-11-05T00:00:00Z') });
    for (let i = 0; i < 30; i++) logger.write('login_failed', { code: 'NETWORK_ERROR', requestId: 'req_' + i, token: 'RAW_SECRET' });
    await logger.flush();
    for (const name of ['noya-auth.log', 'noya-auth.log.1']) {
      const body = await fs.readFile(path.join(directory, name), 'utf8');
      assert.ok(Buffer.byteLength(body) <= 512);
      assert.doesNotMatch(body, /RAW_SECRET/);
      for (const line of body.trim().split('\n')) assert.equal(JSON.parse(line).event, 'login_failed');
    }
    assert.deepEqual((await fs.readdir(directory)).sort(), ['noya-auth.log', 'noya-auth.log.1']);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('v1.12 audit correlates verified configuration without copying handles or device credentials', () => {
  const value = sanitizeAuthAudit('production_config_verified', { requestId: 'req_production',
    bindingRevision: 'binding-3', configRevision: 'cfg-' + 'a'.repeat(64),
    authorizationHandle: 'pah_private', privateKeyJwk: { d: 'private' }, config: { uuid: 'private' } });
  assert.deepEqual(value, { event: 'production_config_verified', request_id: 'req_production',
    binding_revision: 'binding-3', config_revision: 'cfg-' + 'a'.repeat(64) });
  assert.doesNotMatch(JSON.stringify(value), /private|pah_|uuid|Jwk/);
  assert.deepEqual(sanitizeAuthAudit('device_session_response', { status: 201, requestId: 'req_exchange',
    path: '/api/v1/client/device/sessions', body: 'private' }), {
    event: 'device_session_response', status: 201, request_id: 'req_exchange',
  });
  assert.deepEqual(sanitizeAuthAudit('tunnel_heartbeat_failed', { status: 401, code: 'DEVICE_REVOKED',
    requestId: 'req_hb_1', accessToken: 'nda_secret' }), {
    event: 'tunnel_heartbeat_failed', status: 401, code: 'DEVICE_REVOKED', request_id: 'req_hb_1',
  });
  assert.deepEqual(sanitizeAuthAudit('tunnel_heartbeat_failed', { status: 403, code: 'DEVICE_MISMATCH',
    requestId: 'req_hb_2', cookie: 'secret' }), {
    event: 'tunnel_heartbeat_failed', status: 403, code: 'DEVICE_MISMATCH', request_id: 'req_hb_2',
  });
});

test('account verification & Antigravity probe audit events allow safe metadata + hostname only and strip URLs/tokens/emails', () => {
  const probe = sanitizeAuthAudit('antigravity_quota_probe', {
    stage: 'fetch_models',
    loadStatus: 200,
    modelsStatus: 200,
    summaryStatus: 403,
    validationRequired: true,
    hasVerificationUrl: true,
    hostname: 'https://accounts.google.com/v3/signin?token=RAW_SECRET&email=user@example.com#frag',
    reason: 'VALIDATION_REQUIRED',
    email: 'user@example.com',
    accessToken: 'ya29.RAW_TOKEN',
    url: 'https://accounts.google.com/secret?code=123',
    stack: 'Error: raw stack',
  });
  assert.deepEqual(probe, {
    event: 'antigravity_quota_probe',
    stage: 'fetch_models',
    loadStatus: 200,
    modelsStatus: 200,
    summaryStatus: 403,
    validationRequired: true,
    hasVerificationUrl: true,
    hostname: 'accounts.google.com',
    reason: 'VALIDATION_REQUIRED',
  });
  assert.doesNotMatch(JSON.stringify(probe), /RAW_SECRET|RAW_TOKEN|example\.com|v3\/signin|code=123|frag|stack/);

  const detected = sanitizeAuthAudit('account_verification_detected', {
    stage: 'refresh_quota',
    status: 200,
    reason: 'VALIDATION_REQUIRED',
    validationRequired: true,
    hasVerificationUrl: true,
    hostname: 'goo.gle',
    accountId: 'ag-1',
  });
  assert.deepEqual(detected, {
    event: 'account_verification_detected',
    status: 200,
    reason: 'VALIDATION_REQUIRED',
    stage: 'refresh_quota',
    validationRequired: true,
    hasVerificationUrl: true,
    hostname: 'goo.gle',
  });

  const openRec = sanitizeAuthAudit('account_verification_open', {
    stage: 'open_verification',
    source: 'manual',
    opened: true,
    needsManualUrl: false,
    hasVerificationUrl: true,
    preAuthWrapped: true,
    hasGoogleWebSession: false,
    browser: 'chrome',
    proxied: true,
    fallback: false,
    email: 'secret-verify@gmail.com',
    hostname: 'https://goo.gle/verify?secret=1',
    reason: 'OK',
  });
  assert.deepEqual(openRec, {
    event: 'account_verification_open',
    reason: 'OK',
    stage: 'open_verification',
    source: 'manual',
    browser: 'chrome',
    hasVerificationUrl: true,
    opened: true,
    needsManualUrl: false,
    preAuthWrapped: true,
    hasGoogleWebSession: false,
    proxied: true,
    fallback: false,
    hostname: 'goo.gle',
  });

  const compRec = sanitizeAuthAudit('account_verification_complete', {
    stage: 'complete_verification',
    verified: true,
    needsReauth: false,
    stillPending: false,
    syncedToLocal: true,
    hasVerificationUrl: false,
    reason: 'OK',
  });
  assert.deepEqual(compRec, {
    event: 'account_verification_complete',
    reason: 'OK',
    stage: 'complete_verification',
    hasVerificationUrl: false,
    verified: true,
    syncedToLocal: true,
    needsReauth: false,
    stillPending: false,
  });

  const oauthOpen = sanitizeAuthAudit('oauth_browser_open', {
    browser: 'chrome',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    proxied: true,
    fallback: false,
    systemProxyConflict: true,
    handoffDetected: true,
    isolatedFallback: true,
    hostname: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&token=SECRET',
    code: 'LOCAL_PROXY_NOT_READY',
    reason: 'OK',
    url: 'https://accounts.google.com/secret',
    email: 'leak@example.com',
  });
  assert.deepEqual(oauthOpen, {
    event: 'oauth_browser_open',
    code: 'LOCAL_PROXY_NOT_READY',
    reason: 'OK',
    browser: 'chrome',
    environmentMode: 'safe_tunnel',
    proxied: true,
    fallback: false,
    proxyReady: true,
    systemProxyConflict: true,
    handoffDetected: true,
    isolatedFallback: true,
    hostname: 'accounts.google.com',
  });
  assert.doesNotMatch(JSON.stringify(oauthOpen), /SECRET|leak@example|oauth2/);

  const tunConflict = sanitizeAuthAudit('proxy_start_failed', { code: 'THIRD_PARTY_TUN_CONFLICT' });
  assert.deepEqual(tunConflict, { event: 'proxy_start_failed', code: 'THIRD_PARTY_TUN_CONFLICT' });

  const exportAudit = sanitizeAuthAudit('account_credentials_exported', {
    appId: 'antigravity',
    mode: 'cockpit',
    count: 3,
    skippedCount: 1,
    email: 'leak@example.com',
    refresh_token: '1//0SECRET_SHOULD_DROP',
    accountId: 'main',
  });
  assert.deepEqual(exportAudit, {
    event: 'account_credentials_exported',
    appId: 'antigravity',
    mode: 'cockpit',
    count: 3,
    skippedCount: 1,
  });
  assert.doesNotMatch(JSON.stringify(exportAudit), /leak@example|SECRET_SHOULD_DROP|main/);

  // Granular sanitized network failure reasons for antigravity_quota_probe
  for (const reason of ['REQUEST_TIMEOUT', 'ECONNRESET', 'PROXY_CONNECT_FAILED', 'NETWORK_ERROR']) {
    const rec = sanitizeAuthAudit('antigravity_quota_probe', {
      stage: 'fetch_models',
      loadStatus: 200,
      modelsStatus: 0,
      validationRequired: false,
      hasVerificationUrl: false,
      reason,
    });
    assert.equal(rec.reason, reason);
  }
  const badReason = sanitizeAuthAudit('antigravity_quota_probe', {
    stage: 'fetch_models',
    reason: 'RAW_UNTRUSTED_ERROR_DETAIL',
  });
  assert.equal(badReason.reason, undefined);
});
