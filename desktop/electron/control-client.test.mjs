import test from 'node:test';
import assert from 'node:assert/strict';
import { CLIENT_PATHS,
  ControlClientError,
  createControlClient,
  getServerAlignedNow,
  getServerClockOffsetMs,
  normalizeHeartbeatConfigRevision,
  normalizeTunnelStatus,
  observeServerDateHeader,
  resetServerClockOffset,
  normalizeAvoidEntryHosts,
} from './control-client.mjs';
import { createPkceRequest } from './pkce.mjs';

const token = 'device-token-1234567890';
const devicePublicKey = { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) };
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('control client only calls the fixed HTTPS facade and never sends customer or egress selectors', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test/api', production: false, tokenProvider: async () => token, fetch: async (url, init) => { calls.push({ url, init }); return response(200, { ok: true }); } });
  await client.heartbeat({ deviceId: 'device-1', clientVersion: '0.1.0', configRevision: 7, localProxyState: 'running', errorCode: null });
  assert.equal(calls[0].url, 'https://control.example.test/api/v1/client/tunnel/heartbeat');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.headers['X-Noya-Client'], 'electron-v2');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    deviceId: 'device-1', clientVersion: '0.1.0', configRevision: 7,
    localProxy: { host: '127.0.0.1', port: 17899, state: 'running' }, errorCode: null,
  });
  assert.doesNotMatch(calls[0].init.body, /customer|exit|line|ip|upstream/i);
});

test('heartbeat sends only the device health contract fields', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async (url, init) => { calls.push({ url, init }); return response(204, null); } });
  await client.heartbeat({ deviceId: 'device-1', clientVersion: '0.1.0', configRevision: 7, localProxyState: 'running', errorCode: null });
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    deviceId: 'device-1', clientVersion: '0.1.0', configRevision: 7,
    localProxy: { host: '127.0.0.1', port: 17899, state: 'running' }, errorCode: null,
  });
});

test('heartbeat rejects unsafe or incomplete local status fields', async () => {
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async () => response(204, null) });
  await assert.rejects(client.heartbeat({ deviceId: 'device-1', clientVersion: '0.1.0', localProxyState: 'running', errorCode: 'x'.repeat(121) }), error => error.code === 'VALIDATION_ERROR');
  await assert.rejects(client.heartbeat({ deviceId: 'device-1', clientVersion: '0.1.0', localProxyState: 'running', errorCode: 'bad code' }), error => error.code === 'VALIDATION_ERROR');
});

test('authorization URL is built from fixed PKCE parameters and the device list is scoped to the session', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async (url, init) => { calls.push({ url, init }); return response(200, { devices: [] }); } });
  const pkce = createPkceRequest({ redirectUri: 'http://127.0.0.1:43123/callback' });
  const authorization = new URL(client.authorizationUrl(pkce));
  assert.equal(authorization.pathname, CLIENT_PATHS.authorize);
  assert.equal(authorization.searchParams.get('client_id'), 'noya-desktop');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorization.searchParams.get('redirect_uri'), pkce.redirectUri);
  assert.equal(authorization.searchParams.get('state'), pkce.state);
  await client.listDevices();
  assert.equal(calls[0].url, 'https://control.example.test/api/v1/client/devices');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);
});

test('missing facade auth and insecure production configuration fail closed', async () => {
  assert.throws(() => createControlClient({ baseUrl: 'http://control.example.test', tokenProvider: async () => token, fetch: async () => response(200, {}) }), error => /HTTPS/.test(error.message));
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => null, fetch: async () => response(200, {}) });
  await assert.rejects(client.getTunnelStatus(), error => error.code === 'AUTH_REQUIRED');
});

test('request errors retain request_id without exposing response secrets', async () => {
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async () => response(503, { error: { code: 'TUNNEL_UNAVAILABLE', message: '暂不可用', request_id: 'req_abc' }, accessToken: 'secret' }) });
  await assert.rejects(client.getTunnelConfig(), error => error instanceof ControlClientError && error.code === 'TUNNEL_UNAVAILABLE' && error.requestId === 'req_abc' && !error.message.includes('secret'));
});

test('device exchange explains an entitlement rejection without replaying the authorization code', async () => {
  let calls = 0;
  const client = createControlClient({ baseUrl: 'https://dingtu.noyapi.cn', fetch: async () => { calls++; return response(401, { error: { code: 'ACCOUNT_DISABLED', message: 'RAW_SERVER_SECRET', request_id: 'req_entitlement' } }); } });
  await assert.rejects(client.createDeviceSession({ authorizationCode: 'one-time-code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:43123/callback', deviceName: 'Noya Desktop', platform: 'linux', appVersion: '1.0.0', devicePublicKey }), error => error.code === 'ACCOUNT_DISABLED' && /权益/.test(error.message) && error.requestId === 'req_entitlement' && !error.message.includes('RAW_SERVER_SECRET'));
  assert.equal(calls, 1);
});

test('control errors fall back to the bounded X-Request-Id response header', async () => {
  const client = createControlClient({ baseUrl: 'https://dingtu.noyapi.cn', tokenProvider: async () => token, fetch: async () => ({ ...response(503, { error: { code: 'REQUEST_FAILED' } }), headers: new Headers({ 'X-Request-Id': 'req_header' }) }) });
  await assert.rejects(client.getMe(), error => error.requestId === 'req_header');
});

test('device session input is constrained to PKCE and platform fields', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, fetch: async (_url, init) => { calls.push(init); return response(201, { deviceId: 'dev-1' }); } });
  await client.createDeviceSession({ authorizationCode: 'code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:43123/callback', deviceName: 'Noya Desktop', platform: 'linux', appVersion: '1.0.0', devicePublicKey });
  assert.deepEqual(JSON.parse(calls[0].body), { authorizationCode: 'code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:43123/callback', deviceName: 'Noya Desktop', platform: 'linux', appVersion: '1.0.0', devicePublicKey });
  assert.equal(calls[0].headers.Authorization, undefined);
  await assert.rejects(client.createDeviceSession({ authorizationCode: 'code', codeVerifier: 'v'.repeat(42), redirectUri: 'http://127.0.0.1:43123/callback', deviceName: 'Noya', platform: 'linux' }), error => error.code === 'VALIDATION_ERROR');
});

test('tunnel status normalization keeps unknown values explicit', () => {
  assert.deepEqual(normalizeTunnelStatus({ status: 'running', desired: 'running', applied: 'running', observed: 'running', bindingRevision: 'binding-7', configRevision: 2, observedAt: '2026-10-25T00:00:00Z', expiresAt: '2026-10-25T01:00:00Z', revoked: false, health: 'known' }), {
    status: 'running', desired: 'running', applied: 'running', observed: 'running', bindingRevision: 'binding-7', configRevision: 2,
    observedAt: '2026-10-25T00:00:00.000Z', expiresAt: '2026-10-25T01:00:00.000Z', revoked: false, health: 'known',
  });
  const unknown = normalizeTunnelStatus({ status: 'unknown', desired: 'future', health: 'surprise' });
  assert.equal(unknown.desired, 'unknown');
  assert.equal(unknown.health, 'unknown');
  assert.throws(() => normalizeTunnelStatus({ status: 'connected' }), error => error.code === 'INVALID_RESPONSE');
});

test('control requests prohibit redirects and reject malformed bearer tokens before fetching', async () => {
  let called = 0;
  const fetch = async (_url, init) => { called++; assert.equal(init.redirect, 'error'); assert.ok(init.signal instanceof AbortSignal); return response(200, {}); };
  await createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch }).getTunnelStatus();
  assert.equal(called, 1);
  for (const unsafe of [token + '\n', ' '.repeat(16), token + '\tsecret', token + '\u0000', token + ' secret']) {
    const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => unsafe, fetch });
    await assert.rejects(client.getTunnelStatus(), error => error.code === 'AUTH_REQUIRED');
  }
  assert.equal(called, 1);
});

test('device exchange validates the exact callback and PKCE alphabet before sending any code', async () => {
  let calls = 0;
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, fetch: async () => { calls++; return response(201, {}); } });
  const input = { authorizationCode: 'code', codeVerifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:43123/callback', deviceName: 'Noya Desktop', platform: 'linux', appVersion: '1.0.0', devicePublicKey };
  for (const redirectUri of ['http://127.0.0.1:43123/not-callback', 'http://127.0.0.1:43123@evil.example/callback', input.redirectUri + '?secret=code', input.redirectUri + '#fragment']) {
    await assert.rejects(client.createDeviceSession({ ...input, redirectUri }), error => ['VALIDATION_ERROR', 'CALLBACK_INVALID'].includes(error.code));
  }
  for (const codeVerifier of [' '.repeat(43), 'v'.repeat(42) + '\n', 'v'.repeat(42) + '/']) {
    await assert.rejects(client.createDeviceSession({ ...input, codeVerifier }), error => error.code === 'VALIDATION_ERROR');
  }
  assert.equal(calls, 0);
});

test('control errors retain bounded identifiers but never reflect upstream secret-bearing text', async () => {
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async () => response(503, { error: { code: 'TUNNEL_UNAVAILABLE', message: 'accessToken=RAW-SECRET', request_id: 'req_good' } }) });
  await assert.rejects(client.getTunnelConfig(), error => error.code === 'TUNNEL_UNAVAILABLE' && error.requestId === 'req_good' && !error.message.includes('RAW-SECRET'));
  const poisoned = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch: async () => response(401, { error: { code: 'RAW-SECRET'.repeat(100), message: 'RAW-SECRET', request_id: 'req_good\nRAW-SECRET' } }) });
  await assert.rejects(poisoned.getTunnelConfig(), error => error.code === 'AUTH_REQUIRED' && error.requestId === null && !JSON.stringify(error).includes('RAW-SECRET'));
});

test('control deadline bounds adapters that ignore AbortSignal and includes body decoding', async () => {
  for (const fetch of [async () => new Promise(() => {}), async () => ({ ...response(200, {}), json: () => new Promise(() => {}) })]) {
    const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token, fetch, timeoutMs: 30 });
    await assert.rejects(client.getTunnelStatus(), error => error.code === 'REQUEST_TIMEOUT');
  }
});

test('heartbeat matches contract 1.9 machine-code, version and revision grammars before network dispatch', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token,
    fetch: async (_url, init) => { calls.push(init); return response(204, null); } });
  const input = { deviceId: 'device-1', clientVersion: '1.0.0-beta_1+desktop', configRevision: 'config:7.a_1-2', localProxyState: 'error', errorCode: 'UPSTREAM_TIMEOUT' };
  await client.heartbeat(input);
  assert.deepEqual(JSON.parse(calls[0].body), { deviceId: input.deviceId, clientVersion: input.clientVersion, configRevision: input.configRevision,
    localProxy: { host: '127.0.0.1', port: 17899, state: 'error' }, errorCode: 'UPSTREAM_TIMEOUT' });
  for (const patch of [
    { errorCode: 'upstream_timeout' }, { errorCode: 'A'.repeat(65) }, { errorCode: 'TIMEOUT:PRIVATE' }, { errorCode: '' },
    { clientVersion: 'x'.repeat(65) }, { clientVersion: '1.0 secret' }, { clientVersion: ' 1.0.0 ' },
    { configRevision: 'x'.repeat(65) }, { configRevision: 'revision bad' }, { configRevision: '' }, { configRevision: -1 },
  ]) await assert.rejects(client.heartbeat({ ...input, ...patch }), error => error.code === 'VALIDATION_ERROR');
  assert.equal(calls.length, 1, 'invalid health metadata never reaches the server');
});

test('named desktop reads use only contract routes with a device bearer and omit browser cookies', async () => {
  const calls = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token,
    fetch: async (url, init) => { calls.push({ url, init }); return response(200, {}); } });
  await client.getMe(); await client.getEntitlements(); await client.getMembers(); await client.getOverview(); await client.getMarketingHub();
  await client.getIdentities({ limit: 25, cursor: 'page/+?&=#' }); await client.getCatalog('linux');
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/api/v1/me', '/api/v1/tenants/me', '/api/v1/tenants/me/members', '/api/v1/assistant/overview', '/api/v1/client/marketing-hub',
    '/api/v1/tenants/me/identities', '/api/v1/client/catalog',
  ]);
  assert.equal(new URL(calls[5].url).searchParams.get('cursor'), 'page/+?&=#');
  assert.equal(new URL(calls[5].url).searchParams.get('limit'), '25');
  assert.equal(new URL(calls[6].url).search, '?platform=linux');
  for (const { init } of calls) {
    assert.equal(init.method, 'GET'); assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Bearer ${token}`); assert.equal(init.headers['X-Requested-With'], 'Dingtu-Portal');
    assert.equal(init.body, undefined);
  }
  assert.equal(client.request, undefined, 'renderer cannot get a generic request capability');
});

test('named reads refuse unknown selectors, malformed pagination and unsupported platforms without dispatch', async () => {
  let calls = 0;
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, tokenProvider: async () => token,
    fetch: async () => { calls++; return response(200, {}); } });
  for (const input of [null, [], { customerId: 'foreign' }, { identityId: 'foreign' }, { limit: 0 }, { limit: 201 }, { limit: '20' }, { cursor: '' }, { cursor: 'x'.repeat(2049) }]) {
    await assert.rejects(client.getIdentities(input), error => error.code === 'VALIDATION_ERROR');
  }
  for (const platform of ['windows&customerId=foreign', 'unknown', '', null, {}]) {
    await assert.rejects(client.getCatalog(platform), error => error.code === 'VALIDATION_ERROR');
  }
  assert.equal(calls, 0);
});

test('authorization URL uses an exact S256 digest and validates the optional platform', () => {
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false, fetch: async () => response(200, {}) });
  const pkce = createPkceRequest({ redirectUri: 'http://127.0.0.1:43123/callback' });
  assert.equal(new URL(client.authorizationUrl({ ...pkce, platform: 'linux' })).searchParams.get('platform'), 'linux');
  assert.equal(new URL(client.authorizationUrl(pkce)).searchParams.has('platform'), false);
  for (const codeChallenge of ['x'.repeat(42), 'x'.repeat(44), 'x'.repeat(128)]) assert.throws(() => client.authorizationUrl({ ...pkce, codeChallenge }), error => error.code === 'VALIDATION_ERROR');
  for (const platform of ['win32', 'unknown', '', null]) assert.throws(() => client.authorizationUrl({ ...pkce, platform }), error => error.code === 'VALIDATION_ERROR');
});

test('device refresh sends a rotating body token without an expired access bearer or browser cookie', async () => {
  const calls = [];
  const refresh = 'refresh-token-1234567890';
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false,
    tokenProvider: async () => { throw new Error('expired access must not be consulted'); }, refreshTokenProvider: async () => refresh,
    fetch: async (url, init) => { calls.push({ url, init }); return response(200, {}); } });
  await client.refreshDeviceSession('device-1');
  assert.equal(calls[0].url, 'https://control.example.test/api/v1/client/device/sessions/device-1/refresh');
  assert.deepEqual(JSON.parse(calls[0].init.body), { refreshToken: refresh });
  assert.equal(calls[0].init.headers.Authorization, undefined); assert.equal(calls[0].init.credentials, 'omit');
});


test('configuration handle requests use the operator device session and an empty body',async()=>{
  const calls=[];
  const client=createControlClient({baseUrl:'https://dingtu.noyapi.cn',tokenProvider:async()=>token,fetch:async(url,init)=>{
    calls.push({url,init});return response(201,{authorizationHandle:'pah_'+'A'.repeat(43),expiresAt:'2026-11-09T00:01:00.000Z'});
  }});
  await client.createTunnelAuthorization();
  assert.equal(calls[0].url,'https://dingtu.noyapi.cn/api/v1/client/tunnel/authorizations');
  assert.equal(calls[0].init.method,'POST');
  assert.equal(calls[0].init.headers.Authorization,'Bearer '+token);
  assert.equal(calls[0].init.body,'{}');
});

test('configuration authorizations reject injected fields and expose only safe response metadata to audit', async () => {
  let payload = { authorizationHandle: 'pah_' + 'A'.repeat(43), expiresAt: '2026-11-11T14:01:00.000Z' };
  const observed = [];
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false,
    tokenProvider: async () => token, onResponse: info => observed.push(info),
    fetch: async () => new Response(JSON.stringify(payload), { status: 201,
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req_authorization_fixture' } }) });
  assert.equal((await client.createTunnelAuthorization()).authorizationHandle, payload.authorizationHandle);
  assert.deepEqual(observed, [{ path: '/api/v1/client/tunnel/authorizations', method: 'POST', status: 201,
    requestId: 'req_authorization_fixture' }]);
  assert.doesNotMatch(JSON.stringify(observed), /pah_|Bearer|nda_/);
  payload = { ...payload, identityId: 'foreign' };
  await assert.rejects(client.createTunnelAuthorization(), { code: 'INVALID_RESPONSE' });
});

test('configuration authorizations require the operator 201 contract status', async () => {
  const client = createControlClient({ baseUrl: 'https://control.example.test', production: false,
    tokenProvider: async () => token, fetch: async () => response(200, {
      authorizationHandle: 'pah_' + 'A'.repeat(43), expiresAt: '2026-11-11T14:01:00.000Z',
    }) });
  await assert.rejects(client.createTunnelAuthorization(), { code: 'INVALID_RESPONSE' });
});

test('v1.19 §16/§17 telemetrySync & tickets endpoints enforce allowlists and block privacy leaks before network fetch', async () => {
  let fetchCalled = false;
  const calls = [];
  const tktId = 'tkt_' + 'a1b2c3d4'.repeat(4);
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      fetchCalled = true;
      calls.push({ url, init });
      if (url.endsWith('/telemetry/sync')) return response(200, { acceptedBuckets: 1, acceptedEvents: 1, syncedAt: '2026-11-22T07:00:00.000Z' });
      if (url.endsWith('/tickets') && init.method === 'POST') return response(201, { ticket: { ticketId: tktId, status: 'submitted' }, message: { messageId: 'm1' } });
      if (url.includes('/tickets?')) return response(200, { data_source: 'real', tickets: [] });
      if (url.endsWith(`/tickets/${tktId}/messages`)) return response(200, { ticket: { ticketId: tktId, status: 'awaiting_ops' }, message: { messageId: 'm2' } });
      return response(200, { data_source: 'real', ticket: { ticketId: tktId }, messages: [] });
    },
  });

  // Forbidden privacy keys fail BEFORE hitting fetch
  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-22T07:00:00.000Z',
    usageBuckets: [{
      bucketDate: '2026-11-22', appId: 'codex', model: 'gpt-5', sessionType: 'main',
      sessions: 1, turns: 1, inputTokens: 1, thinkingTokens: 0, outputTokens: 1, cacheTokens: 0, totalTokens: 2,
      workspacePath: 'C:\\secret\\proj',
    }],
    events: [],
  }), { code: 'TELEMETRY_PRIVACY_VIOLATION' });
  assert.equal(fetchCalled, false);

  const okSync = await client.syncTelemetry({
    reportedAt: '2026-11-22T07:00:00.000Z',
    usageBuckets: [{
      bucketDate: '2026-11-22', appId: 'codex', model: 'gpt-5', sessionType: 'main',
      sessions: 1, turns: 2, inputTokens: 100, thinkingTokens: 0, outputTokens: 50, cacheTokens: 0, totalTokens: 150,
    }],
    events: [
      {
        eventId: 'evt_1', occurredAt: '2026-11-22T06:55:00.000Z', category: 'tunnel',
        action: 'tunnel_started', appId: null, environmentMode: 'safe_tunnel', status: 'ok', errorCode: null, requestId: null,
      },
      {
        eventId: 'evt_2', occurredAt: '2026-11-22T06:56:00.000Z', category: 'tunnel',
        action: 'env_mode_own_network', appId: null, environmentMode: 'own_network', status: 'ok', errorCode: null, requestId: null,
      },
    ],
  });
  assert.equal(okSync.acceptedBuckets, 1);

  await assert.rejects(client.createTicket({
    subject: 'Bug', category: 'connection', body: 'Details',
    diagnosticSnapshot: { appVersion: '0.2.0', platform: 'windows', environmentMode: 'safe_tunnel', proxyState: 'running', recentErrorCodes: [], recentRequestIds: [], secretCookie: 'bad' },
  }), { code: 'VALIDATION_ERROR' });

  const created = await client.createTicket({
    subject: 'Cannot connect', category: 'connection', body: 'Timed out',
    diagnosticSnapshot: { appVersion: '0.2.0', platform: 'windows', environmentMode: 'safe_tunnel', proxyState: 'stopped', recentErrorCodes: ['PROXY_TIMEOUT'], recentRequestIds: ['req_1'] },
  });
  assert.equal(created.ticket.ticketId, tktId);

  await client.listTickets({ status: 'waiting_user', limit: 20 });
  assert.match(calls.at(-1).url, /\/api\/v1\/client\/tickets\?status=waiting_user&limit=20$/);

  await assert.rejects(client.getTicket('tkt_invalid'), { code: 'VALIDATION_ERROR' });
  await client.getTicket(tktId);
  await client.replyTicket(tktId, { action: 'reply', body: 'More info' });
});

test('v1.26 syncTelemetry validates extended event fields, latencySamples, backward compatibility, and privacy boundaries', async () => {
  const token = 't'.repeat(32);
  const postedBodies = [];
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      postedBodies.push(parsed);
      return response(200, Object.hasOwn(parsed, 'latencySamples')
        ? { acceptedBuckets: parsed.usageBuckets.length, acceptedEvents: parsed.events.length, acceptedLatencySamples: parsed.latencySamples.length, syncedAt: '2026-11-24T05:10:00.000Z' }
        : { acceptedBuckets: parsed.usageBuckets.length, acceptedEvents: parsed.events.length, syncedAt: '2026-11-24T05:10:00.000Z' });
    },
  });

  // Backward-compatible call without latencySamples omits the key on the wire
  const resLegacy = await client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:00.000Z',
    usageBuckets: [],
    events: [{
      eventId: 'evt_legacy_1', occurredAt: '2026-11-24T05:09:00.000Z', category: 'tunnel',
      action: 'tunnel_started', appId: null, environmentMode: 'safe_tunnel', status: 'ok', errorCode: null, requestId: null,
    }],
  });
  assert.equal(Object.hasOwn(postedBodies[0], 'latencySamples'), false);
  assert.equal(Object.hasOwn(resLegacy, 'acceptedLatencySamples'), false);

  // Extended v1.26 payload with all optional event fields + latencySamples
  const fp = 'a'.repeat(64);
  const resV126 = await client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    usageBuckets: [],
    events: [{
      eventId: 'evt_v126_1', occurredAt: '2026-11-24T05:10:01.000Z', category: 'tunnel',
      action: 'proxy_start_failed', appId: null, environmentMode: 'safe_tunnel', status: 'error',
      errorCode: 'PROXY_TIMEOUT', requestId: 'req_123',
      severity: 'fatal', fingerprint: fp, platform: 'windows', appVersion: '0.2.0',
      stage: 'tun_setup', durationMs: 3120, httpStatus: 503, retryable: true,
    }],
    latencySamples: [{
      sampleId: 'smp_1234567890ab', sampledAt: '2026-11-24T05:10:02.000Z', trigger: 'connect',
      platform: 'windows', appVersion: '0.2.0', environmentMode: 'safe_tunnel',
      clientToOriginMs: 42, dnsMs: 18, e2eTtfbMs: 310, totalMs: 420,
      status: 'ok', errorCode: null, requestId: null,
    }],
  });
  assert.equal(resV126.acceptedEvents, 1);
  assert.equal(resV126.acceptedLatencySamples, 1);
  assert.equal(postedBodies[1].events[0].stage, 'tun_setup');
  assert.equal(postedBodies[1].events[0].fingerprint, fp);
  assert.equal(postedBodies[1].latencySamples[0].clientToOriginMs, 42);

  // Privacy violations in events & latencySamples are blocked BEFORE fetch
  const countBefore = postedBodies.length;
  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    events: [{
      eventId: 'evt_bad_1', occurredAt: '2026-11-24T05:10:01.000Z', category: 'auth',
      action: 'pkce_login_failed', appId: null, environmentMode: 'safe_tunnel', status: 'error',
      errorCode: 'AUTH_FAILED', requestId: null, accessToken: 'secret-bearer',
    }],
  }), { code: 'TELEMETRY_PRIVACY_VIOLATION' });

  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    events: [],
    latencySamples: [{
      sampleId: 'smp_bad_privacy1', sampledAt: '2026-11-24T05:10:02.000Z', trigger: 'periodic',
      status: 'ok', vlessUuid: '00000000-0000-4000-8000-000000000001',
    }],
  }), { code: 'TELEMETRY_PRIVACY_VIOLATION' });

  // Server-derived identity overrides in latencySamples rejected
  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    events: [],
    latencySamples: [{
      sampleId: 'smp_bad_override', sampledAt: '2026-11-24T05:10:02.000Z', trigger: 'periodic',
      status: 'ok', customerId: 'cust_spoof',
    }],
  }), { code: 'VALIDATION_ERROR' });

  // Invalid stage, fingerprint, and > 60 latencySamples rejected
  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    events: [{
      eventId: 'evt_bad_stage', occurredAt: '2026-11-24T05:10:01.000Z', category: 'tunnel',
      action: 'x', appId: null, environmentMode: 'safe_tunnel', status: 'error',
      errorCode: 'E', requestId: null, stage: 'not_a_stage',
    }],
  }), { code: 'VALIDATION_ERROR' });

  await assert.rejects(client.syncTelemetry({
    reportedAt: '2026-11-24T05:10:05.000Z',
    events: [],
    latencySamples: Array.from({ length: 61 }, (_, i) => ({
      sampleId: `smp_overflow_${String(i).padStart(2, '0')}`,
      sampledAt: '2026-11-24T05:10:02.000Z',
      trigger: 'periodic',
      status: 'ok',
    })),
  }), { code: 'VALIDATION_ERROR' });

  assert.equal(postedBodies.length, countBefore);
});

test('v1.31 heartbeat supports bounded per-request timeoutMs, configRevision normalization, and sanitized revocation messages', async () => {
  const fullCfgRev = 'cfg-' + 'a'.repeat(64);
  const normalized = normalizeHeartbeatConfigRevision(fullCfgRev);
  assert.equal(normalized.length, 64);
  assert.equal(normalized, 'cfg-' + 'a'.repeat(60));
  assert.equal(normalizeHeartbeatConfigRevision(42), 42);
  assert.equal(normalizeHeartbeatConfigRevision('rev-1.2_3'), 'rev-1.2_3');
  assert.equal(normalizeHeartbeatConfigRevision('bad revision!'), null);
  assert.equal(normalizeHeartbeatConfigRevision(null), null);

  const calls = [];
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    timeoutMs: 15000,
    tokenProvider: async () => token,
    fetch: async (_url, init) => {
      calls.push(init);
      return response(204, null);
    },
  });
  await client.heartbeat({
    deviceId: 'device-1',
    clientVersion: '0.2.3',
    configRevision: normalized,
    localProxyState: 'running',
    errorCode: null,
    timeoutMs: 600,
  });
  assert.deepEqual(JSON.parse(calls[0].body), {
    deviceId: 'device-1',
    clientVersion: '0.2.3',
    configRevision: normalized,
    localProxy: { host: '127.0.0.1', port: 17899, state: 'running' },
    errorCode: null,
  });

  // Per-request timeoutMs overrides client 15s default for bounded before-quit heartbeat
  const hangingClient = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    timeoutMs: 15000,
    tokenProvider: async () => token,
    fetch: async () => new Promise(() => {}),
  });
  const startedAt = Date.now();
  await assert.rejects(
    hangingClient.heartbeat({
      deviceId: 'device-1',
      clientVersion: '0.2.3',
      configRevision: null,
      localProxyState: 'stopped',
      errorCode: null,
      timeoutMs: 40,
    }),
    error => error.code === 'REQUEST_TIMEOUT',
  );
  assert.ok(Date.now() - startedAt < 500, 'bounded heartbeat timeout must not wait for 15s client default');

  // DEVICE_REVOKED and DEVICE_MISMATCH return safe Chinese messages without leaking response secrets
  for (const [status, code, expectedRe] of [
    [401, 'DEVICE_REVOKED', /撤销/],
    [403, 'DEVICE_MISMATCH', /身份校验失败/],
    [401, 'SESSION_INVALID', /失效/],
  ]) {
    const errClient = createControlClient({
      baseUrl: 'https://control.example.test',
      production: false,
      tokenProvider: async () => token,
      fetch: async () => response(status, { error: { code, message: 'SECRET_LEAK', request_id: 'req_hb_err' } }),
    });
    await assert.rejects(
      errClient.heartbeat({ deviceId: 'device-1', clientVersion: '0.2.3', configRevision: null, localProxyState: 'running', errorCode: null }),
      err => err.status === status && err.code === code && expectedRe.test(err.message) && !err.message.includes('SECRET_LEAK'),
    );
  }
});

test('v1.33/v1.34 control client parses structured 401 DEVICE_REVOKED details, notifications, preferences, public site-config, and ticket close rating', async () => {
  const calls = [];
  const notifId = 'ntf_' + 'a'.repeat(32);
  const ticketId = 'tkt_' + 'b'.repeat(32);
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/api/v1/client/notifications/read-all')) return response(200, { ok: true, markedCount: 2, unreadCount: 0 });
      if (url.includes(`/api/v1/client/notifications/${notifId}/read`)) return response(200, { ok: true, unreadCount: 1 });
      if (url.includes('/api/v1/client/notifications')) return response(200, { data_source: 'real', unreadCount: 2, unreadTicketCount: 1, items: [], nextCursor: null });
      if (url.includes('/api/v1/client/notification-preferences')) return response(200, { data_source: 'real', preferences: { emailTicketUpdates: false, emailSubscriptionNotices: true, emailQuotaWarnings: true, emailEnterpriseNotices: true }, lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'] });
      if (url.includes('/api/v1/public/site-config')) return response(200, { data_source: 'real', site: { announcement: '维护公告' }, releases: { minimumVersion: '0.2.3', platforms: [] } });
      if (url.includes(`/api/v1/client/tickets/${ticketId}/messages`)) return response(200, { ticket: { ticketId, status: 'closed' }, message: null });
      return response(200, {});
    },
  });

  // Notifications list, read, read-all
  const listRes = await client.listNotifications({ unreadOnly: true, category: 'exit_ip', limit: 20, cursor: 'cur_1' });
  assert.equal(listRes.unreadCount, 2);
  assert.equal(calls[0].url, 'https://control.example.test/api/v1/client/notifications?unreadOnly=true&category=exit_ip&limit=20&cursor=cur_1');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);

  await client.markNotificationRead(notifId);
  assert.equal(calls[1].url, `https://control.example.test/api/v1/client/notifications/${notifId}/read`);
  assert.equal(calls[1].init.method, 'POST');

  await client.markAllNotificationsRead({ category: 'ticket' });
  assert.equal(calls[2].url, 'https://control.example.test/api/v1/client/notifications/read-all');
  assert.deepEqual(JSON.parse(calls[2].init.body), { category: 'ticket' });

  // Notification preferences GET & PATCH
  await client.getNotificationPreferences();
  assert.equal(calls[3].url, 'https://control.example.test/api/v1/client/notification-preferences');
  assert.equal(calls[3].init.method, 'GET');

  await client.updateNotificationPreferences({ emailTicketUpdates: false });
  assert.equal(calls[4].init.method, 'PATCH');
  assert.deepEqual(JSON.parse(calls[4].init.body), { emailTicketUpdates: false });

  // Public site-config (unauthenticated, no Bearer header)
  const pubClient = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return response(200, { data_source: 'real', site: { announcement: '公共公告' }, releases: { minimumVersion: '0.2.3', platforms: [] } });
    },
  });
  const siteCfg = await pubClient.getPublicSiteConfig();
  assert.equal(siteCfg.site.announcement, '公共公告');
  assert.equal(calls[5].url, 'https://control.example.test/api/v1/public/site-config');
  assert.equal(calls[5].init.headers.Authorization, undefined);

  // Ticket close with optional rating + comment & reopen
  await client.replyTicket(ticketId, { action: 'close', body: '', rating: 5, comment: ' 响应很快 ' });
  assert.deepEqual(JSON.parse(calls[6].init.body), { body: '', action: 'close', rating: 5, comment: '响应很快' });
  await client.replyTicket(ticketId, { action: 'reopen', body: '现象复现' });
  assert.deepEqual(JSON.parse(calls[7].init.body), { body: '现象复现', action: 'reopen' });

  // Reject invalid inputs before dispatch
  const beforeInvalid = calls.length;
  await assert.rejects(client.listNotifications({ category: 'unknown_cat' }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.markNotificationRead('bad_id'), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.updateNotificationPreferences({ lockedCategories: [] }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.updateNotificationPreferences({}), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.replyTicket(ticketId, { action: 'close', comment: '缺少评分' }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.replyTicket(ticketId, { action: 'close', rating: 6 }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(client.replyTicket(ticketId, { action: 'reply', body: 'hi', rating: 5 }), { code: 'VALIDATION_ERROR' });
  assert.equal(calls.length, beforeInvalid);

  // Structured 401 DEVICE_REVOKED details parsing & sanitization + legacy compatibility
  const revokedClient = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async () => response(401, {
      error: {
        code: 'DEVICE_REVOKED',
        message: 'RAW_UPSTREAM_TEXT',
        request_id: 'req_rev_1',
        details: {
          revokeReason: 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED',
          revokedAt: '2026-11-25T12:00:00Z',
          replacedByPlatform: 'android',
          replacedByDeviceName: 'Pixel 9',
          extraSecret: 'must_strip',
        },
      },
    }),
  });
  await assert.rejects(revokedClient.getMe(), err =>
    err.status === 401
    && err.code === 'DEVICE_REVOKED'
    && err.requestId === 'req_rev_1'
    && !err.message.includes('RAW_UPSTREAM_TEXT')
    && err.details?.revokeReason === 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED'
    && err.details?.replacedByPlatform === 'android'
    && err.details?.replacedByDeviceName === 'Pixel 9'
    && err.details?.extraSecret === undefined);

  // Legacy 401 DEVICE_REVOKED without details still works cleanly
  const legacyClient = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async () => response(401, { error: { code: 'DEVICE_REVOKED', request_id: 'req_rev_old' } }),
  });
  await assert.rejects(legacyClient.getMe(), err =>
    err.status === 401 && err.code === 'DEVICE_REVOKED' && err.details === undefined);

  // v1.46 §40 structured subscriptionReason & expiresAt details passthrough + non-generic copy
  for (const [subReason, expAt, code, matchText] of [
    ['unsubscribed', null, 'ACCOUNT_DISABLED', /尚未开通套餐/],
    ['subscription_expired', '2026-11-30T12:00:00Z', 'SUBSCRIPTION_DISABLED', /已到期/],
    ['account_suspended', '2026-12-31T00:00:00Z', 'ACCOUNT_DISABLED', /停用|受限/],
  ]) {
    const subClient = createControlClient({
      baseUrl: 'https://control.example.test',
      production: false,
      tokenProvider: async () => token,
      fetch: async () => response(403, {
        error: {
          code,
          message: 'RAW_SERVER_TEXT',
          request_id: `req_sub_${subReason}`,
          details: {
            subscriptionReason: subReason,
            expiresAt: expAt,
            internalNote: 'must_strip',
          },
        },
      }),
    });
    await assert.rejects(subClient.createTunnelAuthorization(), err =>
      err.status === 403
      && err.code === code
      && matchText.test(err.message)
      && !err.message.includes('RAW_SERVER_TEXT')
      && err.details?.subscriptionReason === subReason
      && err.details?.expiresAt === (expAt ? new Date(expAt).toISOString() : null)
      && err.details?.internalNote === undefined);
  }
});

test('v1.51 §41.5 createTunnelAuthorization and heartbeat validate and transmit environmentMode strictly', async () => {
  const token = 'nda_' + 'z'.repeat(40);
  const authHandle = 'pah_' + Buffer.alloc(32, 0x42).toString('base64url');
  const requests = [];
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      requests.push({
        url,
        method: init.method,
        body: init.body ? JSON.parse(init.body) : null,
      });
      if (url.endsWith('/api/v1/client/tunnel/authorizations')) {
        return response(201, { authorizationHandle: authHandle, expiresAt: '2026-12-02T12:00:00.000Z' });
      }
      if (url.endsWith('/api/v1/client/tunnel/heartbeat')) {
        return { status: 204, ok: true, headers: new Headers(), json: async () => null };
      }
      throw new Error(`Unexpected path: ${url}`);
    },
  });

  // 1. Default & safe_tunnel emit exact `{}` for 100% backwards compatibility
  await client.createTunnelAuthorization();
  await client.createTunnelAuthorization({ environmentMode: 'safe_tunnel' });

  // Reject disallowed modes or any arbitrary extra keys before hitting fetch
  for (const badArgs of [
    { environmentMode: 'strong_tun' },
    { environmentMode: 'own_network' },
    { environmentMode: 'cf_worker' },
    { environmentMode: 'safe_tunnel', egressRelayMode: 'cf_worker' },
    { environmentMode: 'safe_tunnel', exitIp: '1.2.3.4' },
    'safe_tunnel',
  ]) {
    await assert.rejects(client.createTunnelAuthorization(badArgs), { code: 'VALIDATION_ERROR' });
  }

  // 2. Heartbeat omits environmentMode when unspecified, includes when valid, rejects invalid values
  await client.heartbeat({
    deviceId: 'dev_01',
    clientVersion: '0.3.3',
    configRevision: 'cfg-rev-1',
    localProxyState: 'running',
  });
  for (const mode of ['safe_tunnel', 'own_network']) {
    await client.heartbeat({
      deviceId: 'dev_01',
      clientVersion: '0.3.3',
      configRevision: 'cfg-rev-1',
      localProxyState: 'running',
      environmentMode: mode,
    });
  }
  for (const badMode of ['strong_tun', 'tun', 'cf_worker', 'direct', 123]) {
    await assert.rejects(client.heartbeat({
      deviceId: 'dev_01',
      clientVersion: '0.3.3',
      configRevision: null,
      localProxyState: 'running',
      environmentMode: badMode,
    }), { code: 'VALIDATION_ERROR' });
  }

  assert.equal(requests.length, 5);
  assert.deepEqual(requests[0].body, {});
  assert.deepEqual(requests[1].body, {});
  assert.equal('environmentMode' in requests[2].body, false);
  assert.equal(requests[3].body.environmentMode, 'safe_tunnel');
  assert.equal(requests[4].body.environmentMode, 'own_network');
});

test('Track A A1: control-client calibrates serverClockOffsetMs from Date header midpoint and audits skew > 30s once', async () => {
  resetServerClockOffset();
  try {
    let localNow = Date.parse('2026-12-02T12:00:00.000Z');
    const skewEvents = [];
    const onResponseEvents = [];
    let currentHeaderDate = 'Wed, 02 Dec 2026 12:00:07 GMT'; // Server is +6870ms ahead of localNow+130ms midpoint

    const client = createControlClient({
      baseUrl: 'https://control.example.test',
      production: false,
      tokenProvider: async () => token,
      now: () => localNow,
      onResponse: info => onResponseEvents.push(info),
      onClockSkew: info => skewEvents.push(info),
      fetch: async () => {
        const sendTime = localNow;
        localNow += 260; // 260ms RTT -> midpoint = sendTime + 130
        const hdrs = new Headers({ 'Content-Type': 'application/json', 'X-Request-Id': 'req_clk_1' });
        if (currentHeaderDate) hdrs.set('Date', currentHeaderDate);
        return {
          status: 200,
          ok: true,
          headers: hdrs,
          json: async () => ({ ok: true }),
        };
      },
    });

    await client.getTunnelStatus();
    // Server Date is 12:00:07.000Z, midpoint is 12:00:00.130Z -> offset = +6870ms
    assert.equal(getServerClockOffsetMs(), 6870);
    assert.equal(getServerAlignedNow(() => localNow), localNow + 6870);
    assert.equal(skewEvents.length, 0, 'offset <= 30_000ms must not emit clock_skew_detected');
    assert.deepEqual(onResponseEvents[0], { path: '/api/v1/client/tunnel/status', method: 'GET', status: 200, requestId: 'req_clk_1' });

    // Simulate >30s skew -> triggers once across multiple calls, resets when back within 30s
    currentHeaderDate = new Date(localNow + 45_130).toUTCString();
    await client.getTunnelStatus();
    currentHeaderDate = new Date(localNow + 46_130).toUTCString();
    await client.getTunnelStatus();
    assert.equal(skewEvents.length, 1);
    assert.ok(Math.abs(skewEvents[0].clock_skew_ms) > 30_000);

    // Invalid Date must be ignored without corrupting offset
    const beforeInvalid = getServerClockOffsetMs();
    currentHeaderDate = 'not-a-valid-date';
    await client.getTunnelStatus();
    assert.equal(getServerClockOffsetMs(), beforeInvalid);

    // Returning within threshold resets latch so another future spike can be audited once
    currentHeaderDate = new Date(localNow + 1_130).toUTCString();
    await client.getTunnelStatus();
    assert.ok(Math.abs(getServerClockOffsetMs()) <= 30_000);
    currentHeaderDate = new Date(localNow + 40_130).toUTCString();
    await client.getTunnelStatus();
    assert.equal(skewEvents.length, 2);
  } finally {
    resetServerClockOffset();
  }
});

test('observeServerDateHeader rejects >30s RTT / backward clocks and enforces Android-aligned hysteresis', () => {
  resetServerClockOffset();
  try {
    const t0 = Date.parse('2026-12-03T10:00:00.000Z');
    // 1. Initial sample with 1s RTT sets offset cleanly (+5000ms); midpoint = t0 + 500, serverDateMs = t0 + 6000 -> wait: toUTCString rounds to seconds, so use even RTT = 2000ms -> midpoint = t0 + 1000, server = t0 + 6000 -> offset = +5000ms
    const initial = observeServerDateHeader(new Date(t0 + 6_000).toUTCString(), {
      startedAtMs: t0,
      receivedAtMs: t0 + 2_000,
    });
    assert.equal(initial, 5_000);
    assert.equal(getServerClockOffsetMs(), 5_000);

    // 2. Reject RTT > 30_000ms (e.g. sleep/wake stall) without mutating calibrated offset
    const stalled = observeServerDateHeader(new Date(t0 + 200_000).toUTCString(), {
      startedAtMs: t0,
      receivedAtMs: t0 + 30_001,
    });
    assert.equal(stalled, null);
    assert.equal(getServerClockOffsetMs(), 5_000);

    // 3. Reject backward clock jump (receivedAtMs < startedAtMs)
    const backward = observeServerDateHeader(new Date(t0 + 99_000).toUTCString(), {
      startedAtMs: t0 + 100,
      receivedAtMs: t0 + 50,
    });
    assert.equal(backward, null);
    assert.equal(getServerClockOffsetMs(), 5_000);

    // 4. Slow sample (RTT = 6_000ms > lastRtt 2_000ms and > 2_000ms) with small delta (|7000 - 5000| = 2000 <= 3000 + 1000 = 4000ms) is ignored by hysteresis
    const noisyDelta = observeServerDateHeader(new Date(t0 + 3_000 + 7_000).toUTCString(), {
      startedAtMs: t0,
      receivedAtMs: t0 + 6_000,
    });
    assert.equal(noisyDelta, 5_000);
    assert.equal(getServerClockOffsetMs(), 5_000);

    // 5. Slow sample (RTT = 6_000ms) with large true skew jump (|delta| = 5_000 > 4_000ms) IS applied
    const bigShift = observeServerDateHeader(new Date(t0 + 3_000 + 10_000).toUTCString(), {
      startedAtMs: t0,
      receivedAtMs: t0 + 6_000,
    });
    assert.equal(bigShift, 10_000);
    assert.equal(getServerClockOffsetMs(), 10_000);

    // 6. Better RTT (<= lastRtt 6_000ms) or fast RTT (<= 2_000ms) updates offset again
    const refined = observeServerDateHeader(new Date(t0 + 2_000 + 11_000).toUTCString(), {
      startedAtMs: t0,
      receivedAtMs: t0 + 4_000,
    });
    assert.equal(refined, 11_000);
    assert.equal(getServerClockOffsetMs(), 11_000);
  } finally {
    resetServerClockOffset();
  }
});

test('v1.56 §45.4 createTunnelAuthorization validates and forwards multi_exit_v1 capabilities cleanly', async () => {
  const authHandle = 'pah_' + Buffer.alloc(32, 0x43).toString('base64url');
  const requests = [];
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return response(201, { authorizationHandle: authHandle, expiresAt: '2026-12-04T12:00:00.000Z' });
    },
  });

  await assert.rejects(
    () => client.createTunnelAuthorization({ environmentMode: 'strong_tun', capabilities: ['multi_exit_v1'] }),
    { code: 'VALIDATION_ERROR' },
  );

  await client.createTunnelAuthorization({
    environmentMode: 'safe_tunnel',
    capabilities: ['multi_exit_v1'],
  });
  assert.deepEqual(requests[0].body, {
    capabilities: ['multi_exit_v1'],
  });

  await client.createTunnelAuthorization({ capabilities: ['multi_exit_v1'] });
  assert.deepEqual(requests[1].body, {
    capabilities: ['multi_exit_v1'],
  });

  // Backwards compatible when capabilities omitted
  await client.createTunnelAuthorization({ environmentMode: 'safe_tunnel' });
  assert.deepEqual(requests[2].body, {});

  for (const badArgs of [
    { capabilities: 'multi_exit_v1' },
    { capabilities: ['unknown_cap'] },
    { capabilities: ['multi_exit_v1', 'bad_cap'] },
    { capabilities: [''] },
  ]) {
    await assert.rejects(client.createTunnelAuthorization(badArgs), { code: 'VALIDATION_ERROR' });
  }
});

test('v1.60 §48 extracts X-Noya-Exit-Pool-Digest from 204 heartbeat/responses and validates strict 3-field requestTunnelFailover', async () => {
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const requests = [];
  let nextDigest = digestA;
  const client = createControlClient({
    baseUrl: 'https://control.example.test',
    production: false,
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/tunnel/heartbeat')) {
        return new Response(null, {
          status: 204,
          headers: { 'X-Noya-Exit-Pool-Digest': nextDigest },
        });
      }
      return response(200, { ok: true, swapped: true });
    },
  });

  const hb1 = await client.heartbeat({ deviceId: 'device-1', clientVersion: '0.2.7', configRevision: 'cfg-1', localProxyState: 'running' });
  assert.equal(hb1?.exitPoolDigest, digestA);
  assert.equal(client.getLastExitPoolDigest(), digestA);

  nextDigest = digestB;
  const hb2 = await client.heartbeat({ deviceId: 'device-1', clientVersion: '0.2.7', configRevision: 'cfg-1', localProxyState: 'running' });
  assert.equal(hb2?.exitPoolDigest, digestB);
  assert.equal(client.getLastExitPoolDigest(), digestB);

  const allocUuid = '11111111-1111-4111-8111-111111111111';
  const foRes = await client.requestTunnelFailover({
    deviceId: 'device-1',
    failedAllocationId: allocUuid,
    reason: 'all_exits_unhealthy',
  });
  assert.equal(foRes.swapped, true);
  assert.equal(requests.at(-1).url, 'https://control.example.test/api/v1/client/tunnel/failover');
  assert.deepEqual(requests.at(-1).body, {
    deviceId: 'device-1',
    failedAllocationId: allocUuid,
    reason: 'all_exits_unhealthy',
  });

  await assert.rejects(
    client.requestTunnelFailover({ deviceId: 'device-1', failedAllocationId: 'not-uuid', reason: 'upstream_eof_despite_tcp_ok' }),
    { code: 'VALIDATION_ERROR' },
  );
  await assert.rejects(
    client.requestTunnelFailover({ deviceId: 'device-1', failedAllocationId: null, reason: 'arbitrary_override' }),
    { code: 'VALIDATION_ERROR' },
  );
});

test('v0.3.3 normalizeAvoidEntryHosts validates, deduplicates, lowercases, and enforces max 4 entries', () => {
  assert.deepEqual(normalizeAvoidEntryHosts(undefined), undefined);
  assert.deepEqual(normalizeAvoidEntryHosts(['Edge-A.Example.COM', 'edge-a.example.com', '198.51.100.10', '[2001:db8::1]']), [
    'edge-a.example.com',
    '198.51.100.10',
    '2001:db8::1',
  ]);
  assert.throws(() => normalizeAvoidEntryHosts(['a.example', 'b.example', 'c.example', 'd.example', 'e.example']), { code: 'VALIDATION_ERROR' });
  assert.throws(() => normalizeAvoidEntryHosts(['bad host!']), { code: 'VALIDATION_ERROR' });
});

test('v0.3.3 reportExitTaintSignal validates allowlists and posts to tunnel/taint-signals', async () => {
  const calls = [];
  const client = createControlClient({
    baseUrl: 'https://dingtu.noyapi.cn',
    tokenProvider: async () => token,
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const allocId = '11111111-1111-4111-8111-111111111111';
  const res = await client.reportExitTaintSignal({
    deviceId: 'dev_01',
    allocationId: allocId,
    providerFamily: 'Anthropic',
    signalType: 'rate_limit_burst',
    httpStatus: 429,
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/v1\/client\/tunnel\/taint-signals$/);
  assert.deepEqual(calls[0].body, {
    deviceId: 'dev_01',
    allocationId: allocId,
    providerFamily: 'anthropic',
    signalType: 'rate_limit_burst',
    httpStatus: 429,
  });
  await assert.rejects(() => client.reportExitTaintSignal({ deviceId: 'dev_01', allocationId: allocId, providerFamily: 'evil', signalType: 'rate_limit_burst' }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(() => client.reportExitTaintSignal({ deviceId: 'dev_01', allocationId: 'not-uuid', providerFamily: 'openai', signalType: 'auth_challenge' }), { code: 'VALIDATION_ERROR' });
});

test('v0.3.3 heartbeat validates, deduplicates, lowercases, and forwards pinnedExitAllocationIds', async () => {
  const bodies = [];
  const client = createControlClient({
    baseUrl: 'https://dingtu.noyapi.cn',
    tokenProvider: async () => token,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  await client.heartbeat({
    deviceId: 'dev_01',
    clientVersion: '0.3.3',
    localProxyState: 'running',
    pinnedExitAllocationIds: [idA.toUpperCase(), idA, idB],
  });
  assert.deepEqual(bodies[0].pinnedExitAllocationIds, [idA, idB]);
  await assert.rejects(() => client.heartbeat({
    deviceId: 'dev_01',
    clientVersion: '0.3.3',
    localProxyState: 'running',
    pinnedExitAllocationIds: ['not-a-uuid'],
  }), { code: 'VALIDATION_ERROR' });
});
