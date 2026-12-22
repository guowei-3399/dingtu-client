import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceAuthHost } from './device-auth.mjs';
import { observeServerDateHeader, resetServerClockOffset } from './control-client.mjs';

test('logout during a pending secure-store write cannot restore a late session', async () => {
  const saved = store(); let release, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  const originalSave = saved.save;
  saved.save = async value => { entered(); await new Promise(resolve => { release = resolve; }); return originalSave(value); };
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: clientFactory([]), openExternal: async () => true });
  await host.ready;
  const pending = host.login(); const rejected = assert.rejects(pending, { code: 'AUTHORIZATION_CANCELLED' });
  await writing; await host.logout(); release(); await rejected;
  assert.equal(host.snapshot().status, 'signed_out'); assert.equal(await saved.load(), null);
});

test('concurrent refresh calls rotate a single-use refresh token once', async () => {
  const saved = store(), calls = []; let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const factory = clientFactory(calls);
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = factory(options), refresh = client.refreshDeviceSession;
    client.refreshDeviceSession = async (...args) => { entered(); await new Promise(resolve => { release = resolve; }); return refresh(...args); };
    return client;
  }, openExternal: async () => true });
  await host.login(); const first = host.refresh(); await started; const second = host.refresh(); release();
  await Promise.all([first, second]); assert.equal(calls.filter(row => row[0] === 'refresh').length, 1);
});

const key = { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), d: 'B'.repeat(43) };
const session = (overrides = {}) => ({ device: { id: '9d8dbf5b-fbc4-4454-a73a-f727409566c0', platform: 'linux', appVersion: '1.0.0', status: 'active', createdAt: '2026-10-28T00:00:00.000Z' }, session: { accessToken: 'nda_' + 'a'.repeat(43), expiresIn: 600, refreshToken: 'ndr_' + 'b'.repeat(43), refreshExpiresAt: '2026-11-27T00:00:00.000Z', scope: ['customer.read', 'catalog.read', 'member.read', 'identity.read', 'tunnel.read', 'tunnel.heartbeat', 'device.revoke'] }, ...overrides });
function store() { let value = null; return { available: () => true, async load() { return value ? structuredClone(value) : null; }, async save(next) { value = structuredClone(next); return true; }, async clear() { const had = value !== null; value = null; return had; }, raw() { return value; } }; }
function loopback() { let cancelled = false; return { request: { redirectUri: 'http://127.0.0.1:43123/callback', codeVerifier: 'v'.repeat(86), codeChallenge: 'c'.repeat(43), state: 's'.repeat(43) }, async waitForCode() { while (!cancelled) { await new Promise(resolve => setImmediate(resolve)); return { code: 'authorization-code', state: 's'.repeat(43) }; } throw Object.assign(new Error('cancelled'), { code: 'AUTHORIZATION_CANCELLED' }); }, cancel() { cancelled = true; } }; }
function clientFactory(calls) { return ({ tokenProvider, refreshTokenProvider } = {}) => ({ authorizationUrl(input) { calls.push(['url', input]); return 'https://noyapi.cn/api/v1/client/authorize?state=' + input.state; }, async createDeviceSession(input) { calls.push(['exchange', input]); return session(); }, async refreshDeviceSession(id, refresh) { calls.push(['refresh', id, refresh]); return session({ device: { ...session().device, id }, session: { ...session().session, accessToken: 'nda_' + 'c'.repeat(43), refreshToken: 'ndr_' + 'd'.repeat(43) } }); }, async revokeDeviceSession(id) { calls.push(['revoke', id]); return null; }, async getMe() { return { user: { id: 'u1' }, csrfToken: null, expiresAt: '2026-10-28T00:10:00.000Z' }; }, async getCatalog(platform) { return { data_source: 'real', platform, apps: [] }; }, async getOverview() { return { data_source: 'real' }; }, async getMarketingHub() { return { data_source: 'real', referralCode: 'DT123' }; }, async getEntitlements() { return { customer: { id: 'c1' }, entitlement: null }; }, async getMembers() { return { members: [] }; }, async getIdentities() { return { identities: [], nextCursor: null }; }, async listDevices() { return { devices: [] }; }, async getTunnelStatus() { return { status: 'unknown' }; } }); }

test('a transient refresh failure preserves the secure session for a later retry', async () => {
  const saved = store(); let currentTime = Date.parse('2026-11-05T00:00:00Z'); let unavailable = true;
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, now: () => currentTime, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options), refresh = client.refreshDeviceSession;
    client.refreshDeviceSession = async (...args) => { if (unavailable) throw Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }); return refresh(...args); };
    return client;
  }, openExternal: async () => true });
  await host.login(); currentTime += 600_000;
  await assert.rejects(host.read('me'), { code: 'NETWORK_ERROR' });
  assert.equal(host.snapshot().status, 'authenticated');
  assert.ok(await saved.load());
  unavailable = false;
  assert.equal((await host.read('me')).user.id, 'u1');
});

test('login audit captures failures before a loopback receiver exists without leaking input', async () => {
  const captured = [], saved = store(); saved.available = () => false;
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, createClient: clientFactory([]), openExternal: async () => true, onAudit: (event, record) => captured.push({ event, record }) });
  await assert.rejects(host.login(), { code: 'SECURE_STORE_UNAVAILABLE' });
  assert.equal(captured.at(-1).event, 'login_failed');
  assert.equal(captured.at(-1).record.code, 'SECURE_STORE_UNAVAILABLE');
});

test('account read audit retains only safe failure metadata', async () => {
  const captured = [], saved = store();
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options);
    client.getMe = async () => { throw Object.assign(new Error('cookie=RAW_SECRET'), { status: 503, code: 'AUTH_UNAVAILABLE', requestId: 'req_account' }); };
    return client;
  }, openExternal: async () => true, onAudit: (event, record) => captured.push({ event, record }) });
  await host.login();
  await assert.rejects(host.read('me'), { code: 'AUTH_UNAVAILABLE' });
  assert.deepEqual(captured.at(-1), { event: 'account_read_failed', record: { event: 'account_read_failed', status: 503, code: 'AUTH_UNAVAILABLE', request_id: 'req_account' } });
  assert.doesNotMatch(JSON.stringify(captured), /RAW_SECRET|nda_|ndr_|authorization-code/);
});

test('device auth opens browser PKCE, exchanges once, and stores all session secrets only through the store', async () => {
  const calls = [], saved = store(), urls = [];
  const host = createDeviceAuthHost({ platform: 'linux', appVersion: '1.0.0', deviceName: 'Noya test', store: saved, startLoopback: async () => loopback(), createClient: clientFactory(calls), openExternal: async url => { urls.push(url); return true; }, now: () => Date.parse('2026-10-28T00:00:00Z'), keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.ready;
  assert.equal(host.snapshot().status, 'signed_out');
  const result = await host.login();
  assert.equal(result.status, 'authenticated'); assert.equal(urls.length, 1); assert.equal(calls[1][0], 'exchange');
  assert.equal(calls[1][1].authorizationCode, 'authorization-code'); assert.equal(calls[1][1].devicePublicKey.d, undefined);
  assert.equal(host.snapshot().accessToken, undefined); assert.equal(saved.raw().session.accessToken.startsWith('nda_'), true);
  assert.deepEqual(await host.read('catalog', { platform: 'linux' }), { data_source: 'real', platform: 'linux', apps: [] });
});

test('desktop reads are allowlisted and logout clears the device session even when revoke fails', async () => {
  const calls = [], saved = store(); const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: clientFactory(calls), openExternal: async () => true, keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.ready; await host.login();
  await assert.rejects(host.read('tunnelConfig'), error => error.code === 'READ_NOT_ALLOWED');
  await assert.rejects(host.read('../me'), error => error.code === 'READ_NOT_ALLOWED');
  const before = host.snapshot(); assert.equal(before.status, 'authenticated');
  const after = await host.logout(); assert.equal(after.status, 'signed_out'); assert.equal(await saved.load(), null);
});

test('a failed browser open cancels the loopback and never writes a session', async () => {
  const saved = store(); let cancelled = false;
  const receiver = loopback(); receiver.cancel = () => { cancelled = true; };
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => receiver, createClient: clientFactory([]), openExternal: async () => false, keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.ready; await assert.rejects(host.login(), error => error.code === 'AUTH_BROWSER_OPEN_FAILED'); assert.equal(cancelled, true); assert.equal(await saved.load(), null);
});

test('a read that finishes after logout cannot return the previous device data', async () => {
  const saved = store(); let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options);
    client.getCatalog = async platform => { entered(); await gate; return { data_source: 'real', platform, apps: [] }; };
    return client;
  }, openExternal: async () => true, keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.login(); const pending = host.read('catalog', { platform: 'linux' }); await started;
  await host.logout(); release(); await assert.rejects(pending, { code: 'AUTH_REQUIRED' });
});

test('refresh refuses a server response for another device and preserves the stored session', async () => {
  const saved = store(), other = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options);
    client.refreshDeviceSession = async () => ({ ...session(), device: { ...session().device, id: other } });
    return client;
  }, openExternal: async () => true, keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.login(); const before = (await saved.load()).session.refreshToken;
  await assert.rejects(host.refresh(), { code: 'AUTH_REQUIRED' });
  assert.equal((await saved.load()).session.refreshToken, before);
});

test('a revoked device 401 clears the session and notifies the local proxy owner', async () => {
  const saved = store(), invalidations = [];
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options);
    client.getCatalog = async () => { throw Object.assign(new Error('revoked'), { status: 401, code: 'INVALID_SUBSCRIPTION_TOKEN' }); };
    return client;
  }, onSessionInvalid: event => { invalidations.push(event); }, openExternal: async () => true,
    keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.login();
  await assert.rejects(host.read('catalog', { platform: 'linux' }), { status: 401 });
  assert.equal(host.snapshot().status, 'signed_out');
  assert.equal(await saved.load(), null);
  assert.deepEqual(invalidations, [{ status: 401, code: 'INVALID_SUBSCRIPTION_TOKEN' }]);
});

test('a refresh 401 clears the session and notifies the local proxy owner', async () => {
  const saved = store(), invalidations = [];
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(), createClient: options => {
    const client = clientFactory([])(options);
    client.refreshDeviceSession = async () => { throw Object.assign(new Error('revoked'), { status: 401, code: 'SESSION_INVALID' }); };
    return client;
  }, onSessionInvalid: event => { invalidations.push(event); }, openExternal: async () => true,
    keyPair: { privateKeyJwk: key, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43) } } });
  await host.login();
  await assert.rejects(host.refresh(), { status: 401 });
  assert.equal(host.snapshot().status, 'signed_out');
  assert.equal(await saved.load(), null);
  assert.deepEqual(invalidations, [{ status: 401, code: 'SESSION_INVALID' }]);
});

test('cancelling while the loopback receiver is starting never opens a stale browser request', async () => {
  let receiverStarting;
  let finishReceiver;
  const starting = new Promise(resolve => { receiverStarting = resolve; });
  const receiverReady = new Promise(resolve => { finishReceiver = resolve; });
  const saved = store();
  const calls = [];
  let browserOpenCount = 0;
  const host = createDeviceAuthHost({
    platform: 'linux',
    store: saved,
    createClient: clientFactory(calls),
    startLoopback() { receiverStarting(); return receiverReady; },
    openExternal: async () => { browserOpenCount++; return true; },
  });
  const pending = assert.rejects(host.login(), { code: 'AUTHORIZATION_CANCELLED' });
  await starting;
  host.cancelLogin();
  finishReceiver(loopback());
  await pending;
  assert.equal(browserOpenCount, 0);
  assert.equal(calls.length, 0);
  assert.equal(await saved.load(), null);
});

test('cancelling after callback cannot interrupt a device session commit', async () => {
  const saved = store();
  let startedSave;
  let finishSave;
  const saving = new Promise(resolve => { startedSave = resolve; });
  const saveMayFinish = new Promise(resolve => { finishSave = resolve; });
  const save = saved.save;
  saved.save = async next => { startedSave(); await saveMayFinish; return save(next); };
  const host = createDeviceAuthHost({
    platform: 'linux',
    store: saved,
    createClient: clientFactory([]),
    startLoopback: async () => loopback(),
    openExternal: async () => true,
  });
  const loginOutcome = host.login().then(value => ({ value }), error => ({ error }));
  await saving;
  const accepted = host.cancelLogin();
  finishSave();
  const outcome = await loginOutcome;
  assert.equal(accepted, false);
  assert.equal(outcome.value?.status, 'authenticated');
  assert.equal(host.snapshot().status, 'authenticated');
  assert.ok(await saved.load());
});

test('a production handle rejection preserves the operator device session',async()=>{
  const saved=store();
  const factory=clientFactory([]);
  const host=createDeviceAuthHost({platform:'linux',store:saved,startLoopback:async()=>loopback(),openExternal:async()=>true,
    createClient:options=>({...factory(options),createTunnelAuthorization:async()=>({authorizationHandle:'pah_'+'A'.repeat(43),expiresAt:new Date(Date.now()+60000).toISOString()})})});
  await host.login();
  let received;
  await assert.rejects(host.productionConfig({getConfig:async input=>{
    received=input;
    throw Object.assign(Error('expired handle'),{code:'CONFIG_AUTHORIZATION_INVALID',status:401});
  }}),{code:'CONFIG_AUTHORIZATION_INVALID'});
  assert.equal(received.deviceId,session().device.id);
  assert.equal(received.privateKeyJwk.kty,'OKP');
  assert.equal(host.snapshot().status,'authenticated');
  assert.ok(await saved.load());
  host.close();
});

test('production SESSION_INVALID clears the operator session and stops forwarding before store cleanup', async () => {
  const saved = store();
  const events = [];
  const factory = clientFactory([]);
  const clear = saved.clear;
  saved.clear = async () => { events.push('clear'); return clear(); };
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(),
    openExternal: async () => true, onSessionInvalid: () => events.push('stop'),
    createClient: options => ({ ...factory(options), createTunnelAuthorization: async () => ({}) }) });
  await host.login();
  await assert.rejects(host.productionConfig({ getConfig: async () => {
    throw Object.assign(new Error('revoked'), { code: 'SESSION_INVALID', status: 401 });
  } }), { code: 'SESSION_INVALID' });
  assert.equal(host.snapshot().status, 'signed_out');
  assert.deepEqual(events, ['stop', 'clear']);
  assert.equal(await saved.load(), null);
});

test('a delayed 401 from an old login cannot clear a newer device session', async () => {
  const saved = store();
  let rejectRead;
  let enteredRead;
  const entered = new Promise(resolve => { enteredRead = resolve; });
  const factory = clientFactory([]);
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(),
    openExternal: async () => true, createClient: options => ({ ...factory(options), getCatalog: () => {
      enteredRead();
      return new Promise((resolve, reject) => { rejectRead = reject; });
    } }) });
  await host.login();
  const pending = host.read('catalog', { platform: 'linux' });
  const rejected = assert.rejects(pending, { code: 'SESSION_INVALID' });
  await entered;
  await host.logout();
  await host.login();
  rejectRead(Object.assign(new Error('old session revoked'), { code: 'SESSION_INVALID', status: 401 }));
  await rejected;
  assert.equal(host.snapshot().status, 'authenticated');
  assert.ok(await saved.load());
});

test('production proofs continue using the key registered before a client restart', async () => {
  const saved = store();
  const factory = clientFactory([]);
  const options = { platform: 'linux', store: saved, startLoopback: async () => loopback(), openExternal: async () => true,
    createClient: value => ({ ...factory(value), createTunnelAuthorization: async () => ({}) }) };
  const first = createDeviceAuthHost(options);
  await first.login();
  const registered = (await saved.load()).privateKeyJwk;
  first.close();
  const restored = createDeviceAuthHost(options);
  let proofKey;
  await restored.productionConfig({ getConfig: async input => { proofKey = input.privateKeyJwk; return {}; } });
  assert.deepEqual(proofKey, registered);
  restored.close();
});

test('logout revokes the captured session while refusing new production requests immediately', async () => {
  const saved = store();
  const factory = clientFactory([]);
  let releaseRevoke;
  let enteredRevoke;
  const entered = new Promise(resolve => { enteredRevoke = resolve; });
  const revokeMayFinish = new Promise(resolve => { releaseRevoke = resolve; });
  const events = [];
  let revokedToken;
  const host = createDeviceAuthHost({ platform: 'linux', store: saved, startLoopback: async () => loopback(),
    openExternal: async () => true, onSessionInvalid: () => events.push('stop'),
    createClient: options => ({ ...factory(options), revokeDeviceSession: async () => {
      revokedToken = await options.tokenProvider();
      enteredRevoke();
      await revokeMayFinish;
    } }) });
  await host.login();
  const logout = host.logout();
  await entered;
  assert.equal(host.snapshot().status, 'signed_out');
  assert.deepEqual(events, ['stop']);
  await assert.rejects(host.productionConfig({ getConfig: async () => assert.fail('connected during logout') }), { code: 'AUTH_REQUIRED' });
  assert.equal(await saved.load(), null);
  assert.equal(revokedToken, session().session.accessToken);
  releaseRevoke();
  await logout;
});

test('v1.17 productionConfig pre-refreshes expiring access tokens before handle request and external refresh notifies tunnel', async () => {
  const saved = store();
  const calls = [];
  const refreshedEvents = [];
  let currentTime = Date.parse('2026-11-21T12:00:00Z');
  const factory = clientFactory(calls);
  const host = createDeviceAuthHost({
    platform: 'linux',
    store: saved,
    now: () => currentTime,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onSessionRefreshed: info => refreshedEvents.push(info),
    createClient: options => ({
      ...factory(options),
      createTunnelAuthorization: async () => {
        const bearer = await options.tokenProvider();
        calls.push(['tunnelAuth', bearer]);
        return { authorizationHandle: 'pah_' + 'A'.repeat(43), expiresAt: new Date(currentTime + 60_000).toISOString() };
      },
    }),
  });

  await host.login();
  // Advance 8 minutes: remaining access TTL is 120s (<= 180s threshold), so productionConfig refreshes FIRST without firing external onSessionRefreshed
  currentTime += 480_000;
  await host.productionConfig({ getConfig: async () => ({ ok: true }) });
  const actionOrder = calls.map(row => row[0]);
  const refreshIdx = actionOrder.indexOf('refresh');
  const tunnelIdx = actionOrder.indexOf('tunnelAuth');
  assert.ok(refreshIdx >= 0 && refreshIdx < tunnelIdx, `Expected refresh before tunnelAuth, got ${actionOrder.join(',')}`);
  assert.equal(calls[tunnelIdx][1], 'nda_' + 'c'.repeat(43));
  assert.equal(refreshedEvents.length, 0);

  // External host.refresh() notifies the active tunnel controller so it can immediately rotate the lease
  await host.refresh();
  assert.equal(refreshedEvents.length, 1);
  assert.equal(refreshedEvents[0].deviceId, session().device.id);
  host.close();
});

test('built-in OAuth window handle { ok: true, close } auto-closes on login completion and cancelLogin', async () => {
  const saved = store();
  const calls = [];
  const factory = clientFactory(calls);
  let closeCalls = 0;
  let cancelCalled = false;
  let releaseWait;
  const host = createDeviceAuthHost({
    platform: 'linux',
    store: saved,
    startLoopback: async () => loopback(),
    createClient: factory,
    openExternal: async () => ({
      ok: true,
      close: () => { closeCalls += 1; },
    }),
  });
  await host.login();
  assert.equal(closeCalls, 1);
  host.close();

  const saved2 = store();
  const host2 = createDeviceAuthHost({
    platform: 'linux',
    store: saved2,
    startLoopback: async () => ({
      request: { redirectUri: 'http://127.0.0.1:41999/callback', state: 'st', codeChallenge: 'A'.repeat(43), codeVerifier: 'B'.repeat(43) },
      waitForCode: () => new Promise((_, reject) => { releaseWait = () => reject(Object.assign(new Error('cancelled'), { code: 'AUTHORIZATION_CANCELLED' })); }),
      cancel: () => { cancelCalled = true; releaseWait?.(); },
    }),
    createClient: factory,
    openExternal: async () => ({
      ok: true,
      close: () => { closeCalls += 1; },
    }),
  });
  const loginPromise = host2.login();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(host2.cancelLogin(), true);
  await assert.rejects(loginPromise, { code: 'AUTHORIZATION_CANCELLED' });
  assert.equal(cancelCalled, true);
  assert.equal(closeCalls, 2);
  host2.close();
});

test('an in-flight read returning 401 on a pre-refresh access token retries with the rotated token without invalidating the refreshed session', async () => {
  const saved = store();
  const invalidations = [];
  let enteredFirstRead;
  let releaseFirstRead;
  const firstReadStarted = new Promise(resolve => { enteredFirstRead = resolve; });
  const factory = clientFactory([]);
  const seenTokens = [];

  const host = createDeviceAuthHost({
    platform: 'linux',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onSessionInvalid: ev => invalidations.push(ev),
    createClient: options => {
      const base = factory(options);
      return {
        ...base,
        async getMe() {
          const tok = await options.tokenProvider();
          seenTokens.push(tok);
          if (tok === 'nda_' + 'a'.repeat(43)) {
            enteredFirstRead();
            await new Promise(resolve => { releaseFirstRead = resolve; });
            throw Object.assign(new Error('old token rotated'), { status: 401, code: 'SESSION_INVALID', requestId: 'req_stale_tok' });
          }
          return { user: { id: 'u1' }, csrfToken: null, expiresAt: '2026-10-28T00:10:00.000Z' };
        },
      };
    },
  });

  await host.login();
  const pendingRead = host.read('me');
  await firstReadStarted;
  // Rotate accessToken from nda_aaaa... -> nda_cccc... while getMe() is still in flight
  await host.refresh();
  // Now the server rejects the old pre-refresh token with 401 SESSION_INVALID
  releaseFirstRead();
  const meResult = await pendingRead;
  assert.equal(meResult.user.id, 'u1');
  assert.equal(host.snapshot().status, 'authenticated');
  assert.equal(invalidations.length, 0);
  assert.equal(seenTokens.length, 2);
  assert.equal(seenTokens[0], 'nda_' + 'a'.repeat(43));
  assert.equal(seenTokens[1], 'nda_' + 'c'.repeat(43));
  host.close();
});

test('v1.31 sendTunnelHeartbeat propagates clientVersion 0.2.3 and normalized configRevision without leaking secrets', async () => {
  const saved = store();
  const heartbeatCalls = [];
  const audited = [];
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.2.3',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onAudit: (event, record) => audited.push({ event, record }),
    createClient: options => {
      const base = clientFactory([])(options);
      return {
        ...base,
        async heartbeat(payload) {
          heartbeatCalls.push({ payload, token: await options.tokenProvider() });
          return null;
        },
      };
    },
  });
  await host.login();
  const fullRev = 'cfg-' + '9'.repeat(64);
  const res = await host.sendTunnelHeartbeat({
    configRevision: fullRev,
    localProxyState: 'running',
    errorCode: null,
    timeoutMs: 700,
  });
  assert.equal(res.ok, true);
  assert.equal(res.clientVersion, '0.2.3');
  assert.equal(heartbeatCalls.length, 1);
  assert.deepEqual(heartbeatCalls[0].payload, {
    deviceId: '9d8dbf5b-fbc4-4454-a73a-f727409566c0',
    clientVersion: '0.2.3',
    configRevision: 'cfg-' + '9'.repeat(60),
    localProxyState: 'running',
    errorCode: null,
    timeoutMs: 700,
  });
  assert.doesNotMatch(JSON.stringify(audited), /nda_|ndr_/);
  host.close();
});

test('v1.31 sendTunnelHeartbeat invalidates session fail-closed on 401 DEVICE_REVOKED / SESSION_INVALID and 403 DEVICE_MISMATCH', async () => {
  for (const [status, code] of [
    [401, 'DEVICE_REVOKED'],
    [401, 'SESSION_INVALID'],
    [403, 'DEVICE_MISMATCH'],
    [403, 'INSUFFICIENT_SCOPE'],
  ]) {
    const saved = store();
    const invalidations = [];
    const audited = [];
    const host = createDeviceAuthHost({
      platform: 'windows',
      appVersion: '0.2.3',
      store: saved,
      startLoopback: async () => loopback(),
      openExternal: async () => true,
      onSessionInvalid: ev => invalidations.push(ev),
      onAudit: (event, record) => audited.push({ event, record }),
      createClient: options => {
        const base = clientFactory([])(options);
        return {
          ...base,
          async heartbeat() {
            throw Object.assign(new Error('raw token nda_secret_leak'), { status, code, requestId: 'req_hb_reject' });
          },
        };
      },
    });
    await host.login();
    const res = await host.sendTunnelHeartbeat({ configRevision: null, localProxyState: 'running' });
    assert.equal(res.ok, false);
    assert.equal(res.invalidated, true);
    assert.equal(res.errorCode, code);
    assert.equal(host.snapshot().status, 'signed_out');
    assert.equal(await saved.load(), null);
    assert.deepEqual(invalidations, [{ status, code }]);
    assert.ok(audited.some(e => e.event === 'tunnel_heartbeat_failed' && e.record.code === code && e.record.status === status));
    assert.doesNotMatch(JSON.stringify(audited), /nda_|ndr_|secret_leak/);
    host.close();
  }
});

test('v1.31 sendTunnelHeartbeat preserves local session on transient network/5xx/429 errors and skips refresh on shutdown', async () => {
  const saved = store();
  const invalidations = [];
  const audited = [];
  let currentTime = Date.parse('2026-11-25T08:00:00Z');
  let refreshCount = 0;
  let nextError = Object.assign(new Error('offline'), { status: 0, code: 'NETWORK_ERROR' });
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.2.3',
    store: saved,
    now: () => currentTime,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onSessionInvalid: ev => invalidations.push(ev),
    onAudit: (event, record) => audited.push({ event, record }),
    createClient: options => {
      const base = clientFactory([])(options);
      return {
        ...base,
        async refreshDeviceSession(...args) {
          refreshCount += 1;
          return base.refreshDeviceSession(...args);
        },
        async heartbeat() {
          if (nextError) throw nextError;
          return null;
        },
      };
    },
  });
  await host.login();
  for (const err of [
    Object.assign(new Error('offline'), { status: 0, code: 'NETWORK_ERROR' }),
    Object.assign(new Error('timeout'), { status: 0, code: 'REQUEST_TIMEOUT' }),
    Object.assign(new Error('bad gateway'), { status: 503, code: 'REQUEST_FAILED', requestId: 'req_503' }),
    Object.assign(new Error('rate limit'), { status: 429, code: 'RATE_LIMITED' }),
    Object.assign(new Error('html waf 403'), { status: 403, code: 'INVALID_RESPONSE' }),
  ]) {
    nextError = err;
    const res = await host.sendTunnelHeartbeat({ configRevision: null, localProxyState: 'running' });
    assert.equal(res.ok, false);
    assert.equal(res.invalidated, false);
    assert.equal(res.retryable, true);
    assert.equal(host.snapshot().status, 'authenticated');
    assert.ok(await saved.load(), 'transient heartbeat errors must never wipe local session');
  }
  assert.equal(invalidations.length, 0);

  // Even after access token expiry, shutdown skipRefresh:true must not trigger token refresh roundtrip
  currentTime += 650_000;
  nextError = null;
  const shutRes = await host.sendTunnelHeartbeat({ localProxyState: 'stopped', timeoutMs: 700, skipRefresh: true });
  assert.equal(shutRes.ok, true);
  assert.equal(refreshCount, 0, 'skipRefresh:true during before-quit must skip token refresh');
  assert.equal(host.snapshot().status, 'authenticated');
  assert.ok(await saved.load());
  host.close();
});

test('v1.33/v1.34 device auth propagates structured 401 DEVICE_REVOKED details and exposes notifications/preferences/site-config bridges', async () => {
  const saved = store();
  const invalidations = [];
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.2.3',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onSessionInvalid: ev => invalidations.push(ev),
    createClient: options => {
      const base = clientFactory([])(options);
      return {
        ...base,
        async getPublicSiteConfig() {
          return { data_source: 'real', site: { announcement: '站内公告' }, releases: { minimumVersion: '0.2.3', platforms: [] } };
        },
        async listNotifications(args) {
          return { data_source: 'real', unreadCount: 1, unreadTicketCount: 0, items: [], nextCursor: null, seenArgs: args };
        },
        async markNotificationRead(id) { return { ok: true, unreadCount: 0, id }; },
        async markAllNotificationsRead() { return { ok: true, markedCount: 1, unreadCount: 0 }; },
        async getNotificationPreferences() {
          return { data_source: 'real', preferences: { emailTicketUpdates: true, emailSubscriptionNotices: true, emailQuotaWarnings: true, emailEnterpriseNotices: true }, lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'] };
        },
        async updateNotificationPreferences(patch) {
          return { data_source: 'real', preferences: { emailTicketUpdates: true, emailSubscriptionNotices: true, emailQuotaWarnings: true, emailEnterpriseNotices: true, ...patch }, lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'] };
        },
        async heartbeat() {
          throw Object.assign(new Error('superseded'), {
            status: 401,
            code: 'DEVICE_REVOKED',
            requestId: 'req_sup_1',
            details: {
              revokeReason: 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED',
              revokedAt: '2026-11-25T12:15:00Z',
              replacedByPlatform: 'android',
              replacedByDeviceName: 'Galaxy S25',
            },
          });
        },
      };
    },
  });

  // Public site-config works even before login
  const pubCfg = await host.getPublicSiteConfig();
  assert.equal(pubCfg.site.announcement, '站内公告');

  await host.login();
  const nList = await host.listNotifications({ unreadOnly: true });
  assert.equal(nList.unreadCount, 1);
  assert.equal((await host.markNotificationRead('ntf_' + 'a'.repeat(32))).ok, true);
  assert.equal((await host.markAllNotificationsRead()).ok, true);
  const prefs = await host.updateNotificationPreferences({ emailQuotaWarnings: false });
  assert.equal(prefs.preferences.emailQuotaWarnings, false);

  // Heartbeat 401 DEVICE_REVOKED passes structured sanitized details to onSessionInvalid
  const hbRes = await host.sendTunnelHeartbeat({ localProxyState: 'running' });
  assert.equal(hbRes.invalidated, true);
  assert.equal(host.snapshot().status, 'signed_out');
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].code, 'DEVICE_REVOKED');
  assert.deepEqual(invalidations[0].details, {
    revokeReason: 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED',
    revokedAt: '2026-11-25T12:15:00.000Z',
    replacedByPlatform: 'android',
    replacedByDeviceName: 'Galaxy S25',
  });
  host.close();
});

test('v1.51 §41.5 device auth forwards environmentMode to createTunnelAuthorization and sendTunnelHeartbeat', async () => {
  const saved = store();
  const authCalls = [];
  const hbCalls = [];
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.3.1',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    createClient: options => {
      const base = clientFactory([])(options);
      return {
        ...base,
        async createTunnelAuthorization(arg) {
          authCalls.push(arg);
          return { authorizationHandle: 'pah_' + 'C'.repeat(43), expiresAt: '2026-12-02T12:00:00.000Z' };
        },
        async heartbeat(payload) {
          hbCalls.push(payload);
          return null;
        },
      };
    },
  });

  await host.login();
  await host.productionConfig({ getConfig: async input => ({ ok: true, handle: input.authorizationHandle }) }, { environmentMode: 'safe_tunnel' });
  await host.productionConfig({ getConfig: async input => ({ ok: true, handle: input.authorizationHandle }) });

  assert.equal(authCalls.length, 2);
  assert.deepEqual(authCalls[0], { environmentMode: 'safe_tunnel' });
  assert.equal(authCalls[1], undefined);

  await host.sendTunnelHeartbeat({ configRevision: 'cfg-rev-1', localProxyState: 'running', environmentMode: 'own_network' });
  await host.sendTunnelHeartbeat({ configRevision: 'cfg-rev-1', localProxyState: 'stopped', environmentMode: 'safe_tunnel' });
  await host.sendTunnelHeartbeat({ configRevision: null, localProxyState: 'running' });

  assert.equal(hbCalls[0].environmentMode, 'own_network');
  assert.equal(hbCalls[1].environmentMode, 'safe_tunnel');
  assert.equal('environmentMode' in hbCalls[2], false);
  host.close();
});

test('Track A A1: device-auth wires onClockSkew to sanitized clock_skew_detected audit', async () => {
  resetServerClockOffset();
  try {
    const saved = store();
    const audits = [];
    const baseClient = clientFactory([]);
    const host = createDeviceAuthHost({
      platform: 'windows',
      appVersion: '0.3.1',
      store: saved,
      startLoopback: async () => loopback(),
      openExternal: async () => true,
      onAudit: (event, details) => audits.push({ event, details }),
      createClient: options => {
        const inner = baseClient(options);
        return {
          ...inner,
          async getMe() {
            const t0 = Date.parse('2026-12-02T12:00:00.000Z');
            observeServerDateHeader(new Date(t0 + 45_000).toUTCString(), {
              t0,
              t1: t0,
              onClockSkew: options.onClockSkew,
            });
            return inner.getMe();
          },
        };
      },
    });
    await host.login();
    await host.read('me');
    const skewAudit = audits.find(a => a.event === 'clock_skew_detected');
    assert.ok(skewAudit, 'clock_skew_detected audit must be emitted');
    assert.equal(skewAudit.details.clock_skew_ms, 45_000);
    host.close();
  } finally {
    resetServerClockOffset();
  }
});

test('productionConfig performs single-shot reauthorizeOnce on 401 CONFIG_AUTHORIZATION_INVALID without reusing handle or looping', async () => {
  const saved = store();
  const audits = [];
  let handleSeq = 0;
  const baseFactory = clientFactory([]);
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.3.1',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    onAudit: (event, details) => audits.push({ event, details }),
    createClient: options => {
      const inner = baseFactory(options);
      return {
        ...inner,
        createTunnelAuthorization: async () => {
          handleSeq += 1;
          return { authorizationHandle: `handle-${handleSeq}`, expiresAt: new Date(Date.now() + 300_000).toISOString() };
        },
      };
    },
  });
  await host.login();

  const handlesSeen = [];
  const cfgOk = await host.productionConfig({
    getConfig: async ({ authorizationHandle }) => {
      handlesSeen.push(authorizationHandle);
      if (handlesSeen.length === 1) {
        const err = new Error('stale handle');
        err.status = 401;
        err.code = 'CONFIG_AUTHORIZATION_INVALID';
        throw err;
      }
      return { data_source: 'production', config: { ok: true }, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    },
  });
  assert.deepEqual(handlesSeen, ['handle-1', 'handle-2']);
  assert.equal(cfgOk.config.ok, true);
  assert.equal(audits.filter(a => a.event === 'tunnel_authorization_reauthorized').length, 1);

  // If the second attempt also fails with 401 CONFIG_AUTHORIZATION_INVALID, it MUST fail without looping
  const persistentHandles = [];
  await assert.rejects(
    host.productionConfig({
      getConfig: async ({ authorizationHandle }) => {
        persistentHandles.push(authorizationHandle);
        const err = new Error('always invalid');
        err.status = 401;
        err.code = 'CONFIG_AUTHORIZATION_INVALID';
        throw err;
      },
    }),
    err => err?.code === 'CONFIG_AUTHORIZATION_INVALID',
  );
  assert.deepEqual(persistentHandles, ['handle-3', 'handle-4'], 'must attempt at most 2 getConfig calls (initial + single reauthorizeOnce)');
  host.close();
});

test('v1.60 §48 device auth surfaces X-Noya-Exit-Pool-Digest on heartbeat and forwards requestEmergencyExitFailover', async () => {
  const saved = store();
  const digest = 'd'.repeat(64);
  const failoverRequests = [];
  const baseFactory = clientFactory([]);
  const host = createDeviceAuthHost({
    platform: 'windows',
    appVersion: '0.3.1',
    store: saved,
    startLoopback: async () => loopback(),
    openExternal: async () => true,
    createClient: options => {
      const inner = baseFactory(options);
      return {
        ...inner,
        heartbeat: async () => {
          options.onResponse?.({ path: '/api/v1/client/tunnel/heartbeat', method: 'POST', status: 204, exitPoolDigest: digest });
          return { exitPoolDigest: digest };
        },
        getLastExitPoolDigest: () => digest,
        requestTunnelFailover: async payload => {
          failoverRequests.push(payload);
          return { ok: true, failoverApplied: true };
        },
      };
    },
  });
  await host.login();
  const devId = host.snapshot().device.id;

  const hb = await host.sendTunnelHeartbeat({ configRevision: 'cfg-rev-1', localProxyState: 'running' });
  assert.equal(hb.ok, true);
  assert.equal(hb.exitPoolDigest, digest);
  assert.equal(host.getLastExitPoolDigest(), digest);

  const allocUuid = '11111111-1111-4111-8111-111111111111';
  const fo = await host.requestEmergencyExitFailover({ failedAllocationId: allocUuid, reason: 'upstream_eof_despite_tcp_ok' });
  assert.equal(fo.ok, true);
  const foDefault = await host.requestEmergencyExitFailover({ failedAllocationId: allocUuid });
  assert.equal(foDefault.ok, true);
  assert.deepEqual(failoverRequests, [
    { deviceId: devId, failedAllocationId: allocUuid, reason: 'upstream_eof_despite_tcp_ok' },
    { deviceId: devId, failedAllocationId: allocUuid, reason: 'upstream_eof_despite_tcp_ok' },
  ]);
  host.close();
});
