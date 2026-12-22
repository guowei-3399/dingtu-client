import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProductionProxyController,
  defaultResolveHostIps,
  isSafeBootstrapHostIp,
} from './production-proxy.mjs';
import { sanitizeAuthAudit } from './auth-audit.mjs';

function fixture(overrides = {}) {
  const calls = [];
  const envelope = { data_source: 'production', config: { inbounds: [], outbounds: [] },
    expiresAt: '2026-11-11T14:00:30.000Z', bindingRevision: 'binding-3', configRevision: 'cfg-' + 'a'.repeat(64) };
  const proxy = { isRunning: () => false, status: () => ({ state: 'stopped' }),
    startConfig: async value => { calls.push(['start', value]); return { state: 'starting' }; },
    stop: () => { calls.push(['stop']); return { state: 'stopped' }; } };
  const controller = createProductionProxyController({
    auth: { productionConfig: async () => envelope }, proxy,
    binary: 'bundled-sing-box', configPath: 'runtime.json', hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }), closeBrowsers: () => calls.push(['close']), ...overrides,
  });
  return { controller, calls, proxy, envelope };
}

test('production controller starts only the checked configuration with its signed expiry', async () => {
  const { controller, calls, envelope } = fixture();
  assert.equal((await controller.start()).state, 'starting');
  assert.deepEqual(calls, [['start', {
    binary: 'bundled-sing-box', config: envelope.config, configPath: 'runtime.json', expiresAt: envelope.expiresAt,
  }]]);
});

test('missing production trust cannot fall back to the old subscription or start a process', async () => {
  const { controller, calls } = fixture({ loadTransport: () => { throw new Error('missing trust'); } });
  await assert.rejects(controller.start(), { code: 'PROXY_CONFIG_UNAVAILABLE' });
  assert.equal(calls.some(call => call[0] === 'start'), false);
  assert.equal(calls.some(call => call[0] === 'stop'), true);
});

test('cancelled configuration response cannot start a process and does not release the pending guard early', async () => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const { controller, calls, envelope } = fixture({ auth: { productionConfig: () => response } });
  const pending = controller.start();
  const rejection = assert.rejects(pending, { code: 'PROXY_START_CANCELLED' });
  await Promise.resolve();
  controller.stop();
  await assert.rejects(controller.start(), { code: 'PROXY_ALREADY_RUNNING' });
  release(envelope);
  await rejection;
  assert.equal(calls.some(call => call[0] === 'start'), false);
});

test('authorization and lease refusals preserve classified errors while stopping local forwarding', async () => {
  for (const [code, status] of [['CONFIG_AUTHORIZATION_INVALID', 401], ['SESSION_INVALID', 401],
    ['SUBSCRIPTION_DISABLED', 403], ['BRIDGE_UNAVAILABLE', 503]]) {
    const { controller, calls } = fixture({ auth: { productionConfig: async () => {
      throw Object.assign(new Error('private upstream data'), { code, status, requestId: 'req_fixture' });
    } } });
    await assert.rejects(controller.start(), error => error.code === code && error.status === status
      && error.requestId === 'req_fixture' && !error.message.includes('private upstream'));
    assert.equal(calls.some(call => call[0] === 'start'), false);
    assert.equal(calls.some(call => call[0] === 'stop'), true);
  }
});

test('missing non-Windows sing-box binary and local spawn failure preserve sanitized codes in audit and errors', async () => {
  const audited = [];
  const { controller: missingKernel } = fixture({
    binary: '/Applications/定途.app/Contents/Resources/sing-box/darwin-arm64/sing-box',
    hasBinary: () => false,
    auth: { productionConfig: async () => assert.fail('must not request config when binary is missing') },
    onAudit: (event, details) => audited.push(sanitizeAuthAudit(event, details)),
  });
  await assert.rejects(
    missingKernel.start(),
    error => error.code === 'PROXY_BINARY_UNAVAILABLE' && !/Applications|darwin-arm64/.test(error.message),
  );
  assert.deepEqual(audited, [{ event: 'proxy_start_failed', code: 'PROXY_BINARY_UNAVAILABLE' }]);

  const spawnAudited = [];
  const { controller: spawnFailed } = fixture({
    proxy: {
      isRunning: () => false,
      status: () => ({ state: 'stopped' }),
      startConfig: async () => { throw Object.assign(new Error('/opt/noya/sing-box EACCES'), { code: 'PROXY_START_FAILED' }); },
      stop: () => ({ state: 'stopped' }),
    },
    onAudit: (event, details) => spawnAudited.push(sanitizeAuthAudit(event, details)),
  });
  await assert.rejects(
    spawnFailed.start(),
    error => error.code === 'PROXY_START_FAILED' && !/\/opt\/noya|EACCES/.test(error.message),
  );
  assert.equal(spawnAudited.at(-1)?.code, 'PROXY_START_FAILED');
});

test('v1.17 controller auto-renews 90s before 10m expiry via reloadConfig without browser close and pre-refreshes access token', async () => {
  let currentTime = Date.parse('2026-11-21T12:00:00Z');
  let running = false;
  let state = 'stopped';
  let configCount = 0;
  const calls = [];
  const timers = new Map();
  let timerSeq = 0;

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    closeBrowsers: () => calls.push(['closeBrowsers']),
    auth: {
      refreshIfExpiringWithin: async windowMs => { calls.push(['preRefresh', windowMs]); },
      productionConfig: async () => {
        configCount += 1;
        return {
          data_source: 'production',
          config: { round: configCount },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-5',
          configRevision: 'cfg-' + String(configCount).padStart(64, '0'),
          requestId: 'req_round_' + configCount,
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state, host: '127.0.0.1', port: 17899, lastExit: null }),
      startConfig: async input => {
        running = true;
        state = 'running';
        calls.push(['startConfig', input.config.round, input.expiresAt]);
        return { state };
      },
      reloadConfig: async input => {
        assert.equal(state, 'running');
        calls.push(['reloadConfig', input.config.round, input.expiresAt]);
        return { state };
      },
      stop: () => {
        running = false;
        state = 'stopped';
        calls.push(['stop']);
        return { state };
      },
    },
  });

  await controller.start();
  assert.equal(controller.status().state, 'running');
  // 10m lease schedules renewal at 510_000ms (90s before 600_000ms hard deadline)
  const scheduledDelays = [...timers.values()].map(t => t.delay).sort((a, b) => a - b);
  assert.deepEqual(scheduledDelays, [510_000, 600_000]);

  // Fire scheduled renewal at t + 510s
  currentTime += 510_000;
  const renewEntry = [...timers.entries()].find(([, v]) => v.delay === 510_000);
  timers.delete(renewEntry[0]);
  await renewEntry[1].fn();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(controller.status().state, 'running');
  assert.equal(calls.some(c => c[0] === 'closeBrowsers'), false);
  assert.equal(calls.filter(c => c[0] === 'reloadConfig').length, 1);
  assert.equal(calls.filter(c => c[0] === 'preRefresh').length, 2);

  // External access-token rotation triggers immediate out-of-band hot reload
  currentTime += 30_000;
  controller.notifySessionRefreshed();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(c => c[0] === 'reloadConfig').length, 2);
  assert.equal(calls.some(c => c[0] === 'closeBrowsers'), false);
});

test('v1.17 renewal retries transient network blips before expiry and fails closed on 403/401 or hard deadline', async () => {
  let currentTime = Date.parse('2026-11-21T12:00:00Z');
  let running = false;
  let mode = 'ok';
  const calls = [];
  const timers = new Map();
  let timerSeq = 0;

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    closeBrowsers: () => calls.push(['closeBrowsers']),
    auth: {
      productionConfig: async () => {
        if (mode === 'network_blip') throw Object.assign(new Error('blip'), { code: 'NETWORK_ERROR' });
        if (mode === 'disabled') throw Object.assign(new Error('disabled'), { code: 'SUBSCRIPTION_DISABLED', status: 403 });
        return {
          data_source: 'production',
          config: { ok: true },
          expiresAt: new Date(currentTime + 30_000).toISOString(),
          bindingRevision: 'binding-5',
          configRevision: 'cfg-' + 'b'.repeat(64),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      hasActiveRelay: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async () => { calls.push(['reloadConfig']); return { state: 'running' }; },
      stop: () => { running = false; calls.push(['stop']); return { state: 'stopped' }; },
    },
  });

  await controller.start();
  // 30s short lease schedules renewal at 21_000ms (9s remaining > 5s retry floor)
  const firstRenew = [...timers.entries()].find(([, v]) => v.delay === 21_000);
  assert.ok(firstRenew);

  // 1) Transient network blip schedules 3000ms retry without stopping proxy
  currentTime += 21_000;
  mode = 'network_blip';
  timers.delete(firstRenew[0]);
  await firstRenew[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, true);
  assert.equal(calls.some(c => c[0] === 'stop'), false);
  const retryEntry = [...timers.entries()].find(([, v]) => v.delay === 3_000);
  assert.ok(retryEntry);

  // Retry succeeds -> reloadConfig runs
  currentTime += 3_000;
  mode = 'ok';
  timers.delete(retryEntry[0]);
  await retryEntry[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(c => c[0] === 'reloadConfig').length, 1);

  // 2) Fatal 403 SUBSCRIPTION_DISABLED during renewal immediately fails closed (stop + closeBrowsers)
  const nextRenew = [...timers.entries()].find(([, v]) => v.delay === 21_000);
  currentTime += 21_000;
  mode = 'disabled';
  timers.delete(nextRenew[0]);
  await nextRenew[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, false);
  assert.equal(calls.some(c => c[0] === 'stop'), true);
  assert.equal(calls.some(c => c[0] === 'closeBrowsers'), true);
});

test('v1.17 renewal fails closed on 401 SESSION_INVALID or when transient errors approach hard deadline', async () => {
  let currentTime = Date.parse('2026-11-21T12:00:00Z');
  let running = false;
  let errorToThrow = null;
  const calls = [];
  const timers = new Map();
  let timerSeq = 0;

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    closeBrowsers: () => calls.push(['closeBrowsers']),
    auth: {
      productionConfig: async () => {
        if (errorToThrow) throw errorToThrow;
        return {
          data_source: 'production',
          config: { ok: true },
          expiresAt: new Date(currentTime + 30_000).toISOString(),
          bindingRevision: 'binding-5',
          configRevision: 'cfg-' + 'c'.repeat(64),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      hasActiveRelay: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async () => ({ state: 'running' }),
      stop: () => { running = false; calls.push(['stop']); return { state: 'stopped' }; },
    },
  });

  // Case A: transient error with <= 5s left before hard deadline fails closed instead of retrying past deadline
  await controller.start();
  currentTime += 27_000; // only 3s left (<= 5s floor)
  errorToThrow = Object.assign(new Error('timeout'), { code: 'REQUEST_TIMEOUT' });
  const renew1 = [...timers.entries()].find(([, v]) => v.delay === 21_000);
  timers.delete(renew1[0]);
  await renew1[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, false);
  assert.equal(calls.filter(c => c[0] === 'stop').length, 1);

  // Case B: 401 SESSION_INVALID during renewal fails closed immediately even with ample time remaining
  errorToThrow = null;
  currentTime = Date.parse('2026-11-21T12:10:00Z');
  await controller.start();
  currentTime += 510_000 - 489_000; // 21s into 30s lease (9s left)
  errorToThrow = Object.assign(new Error('session invalid'), { code: 'SESSION_INVALID', status: 401 });
  const renew2 = [...timers.entries()].find(([, v]) => v.delay === 21_000);
  timers.delete(renew2[0]);
  await renew2[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, false);
  assert.equal(calls.filter(c => c[0] === 'stop').length, 2);
});

test('safe_tunnel hardening: starting-state deferral, wall-clock watchdog/resume, and unexpected exit cleanup', async () => {
  let currentTime = Date.parse('2026-11-23T12:00:00Z');
  let running = false;
  let proxyState = 'stopped';
  let round = 0;
  const audited = [];
  const startedConfigs = [];
  const reloadedConfigs = [];
  const timers = new Map();
  const intervals = new Map();
  let timerSeq = 0;
  let intervalSeq = 0;

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    scheduleInterval: (fn, delay) => { const id = ++intervalSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    watchdogIntervalMs: 15_000,
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => 'safe_tunnel',
    controlOrigin: 'https://dingtu.noyapi.cn',
    resolveHostIps: async () => ['203.0.113.56'],
    onAudit: (event, details) => audited.push(sanitizeAuthAudit(event, details)),
    auth: {
      productionConfig: async () => {
        round += 1;
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{
              type: 'vless',
              tag: 'noya-device',
              server: 'edge.noyapi.cn',
              server_port: 29000 + round,
              uuid: `00000000-0000-4000-8000-00000000001${round}`,
              flow: 'xtls-rprx-vision',
              tls: { enabled: true, server_name: 'edge.noyapi.cn' },
            }],
            route: { final: 'noya-device' },
          },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-5',
          configRevision: 'cfg-' + String(round).padStart(64, '0'),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: proxyState, host: '127.0.0.1', port: 17899, lastExit: null }),
      startConfig: async input => {
        running = true;
        proxyState = 'starting';
        startedConfigs.push(input.config);
        return { state: 'starting' };
      },
      reloadConfig: async input => {
        assert.equal(proxyState, 'running', 'must never call reloadConfig while state is starting');
        reloadedConfigs.push(input.config);
        return { state: 'running' };
      },
      stop: () => { running = false; proxyState = 'stopped'; return { state: 'stopped' }; },
      stopAndWait: async () => { running = false; proxyState = 'stopped'; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  assert.equal(proxyState, 'starting');
  assert.equal(startedConfigs.length, 1);

  // 1. Triggering session refresh while still starting must defer cleanly (never fatal PROXY_CONTROL_FAILED).
  controller.notifySessionRefreshed();
  await new Promise(r => setImmediate(r));
  assert.equal(running, true);
  assert.equal(reloadedConfigs.length, 0);

  // Transition to running -> deferred renewal executes immediately
  proxyState = 'running';
  controller.notifyProxyStateChange({ state: 'running' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(reloadedConfigs.length, 1);

  // 2. Simulate sleep/throttle: wall clock jumps +520s while setTimeout did NOT fire; 15s watchdog catches it!
  currentTime += 520_000;
  const watchdog = [...intervals.values()][0];
  assert.ok(watchdog, 'wall-clock watchdog interval must be armed');
  watchdog.fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(reloadedConfigs.length, 2);

  // 3. System resume before lease expires triggers proactive renewal.
  currentTime += 120_000;
  controller.notifySystemResume({ force: true });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(reloadedConfigs.length, 3);
  assert.ok(audited.some(e => e?.event === 'proxy_resume_renewal'));

  // 4. Unexpected sing-box crash clears orphaned timers immediately and logs sanitized proxy_process_exited.
  running = false;
  proxyState = 'failed';
  controller.notifyProxyStateChange({ state: 'failed', lastExit: 'code:1', lastExitCategory: 'PROXY_PORT_IN_USE' });
  assert.equal(timers.size, 0, 'all orphaned lease timers must be cleared on unexpected process exit');
  assert.equal(intervals.size, 0, 'watchdog interval must be cleared on unexpected process exit');
  assert.ok(audited.some(e => e?.event === 'proxy_process_exited' && e?.code === 'PROXY_PORT_IN_USE'));
});

test('isSafeBootstrapHostIp and defaultResolveHostIps reject Clash Fake-IP / private IPs and fall back to physical DNS resolver', async () => {
  for (const bad of ['198.18.0.63', '198.19.12.34', '127.0.0.1', '169.254.169.254', '100.64.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '::1', 'fe80::1', 'fc00::1']) {
    assert.equal(isSafeBootstrapHostIp(bad), false, `Expected bootstrap IP rejected: ${bad}`);
  }
  for (const good of ['104.21.48.10', '203.0.113.10', '8.8.8.8', '198.20.0.1', '2606:4700:4700::1111']) {
    assert.equal(isSafeBootstrapHostIp(good), true, `Expected public bootstrap IP accepted: ${good}`);
  }

  let configuredServers = null;
  const resolved = await defaultResolveHostIps('edge.noyapi.cn', {
    lookupImpl: async () => [{ address: '198.18.0.63', family: 4 }],
    resolvePhysicalDns: () => '192.168.1.1',
    createResolver: () => ({
      setServers(servers) { configuredServers = servers; },
      resolve4: async () => ['198.18.0.99', '203.0.113.42'],
      resolve6: async () => [],
    }),
  });
  assert.deepEqual(configuredServers, ['192.168.1.1']);
  assert.deepEqual(resolved, ['203.0.113.42']);

  let resolverCreated = false;
  const mixed = await defaultResolveHostIps('dingtu.noyapi.cn', {
    lookupImpl: async () => [{ address: '198.18.0.12', family: 4 }, { address: '198.51.100.88', family: 4 }],
    createResolver: () => { resolverCreated = true; return {}; },
  });
  assert.deepEqual(mixed, ['198.51.100.88']);
  assert.equal(resolverCreated, false);
});

test('v1.30 tiered renewal backoff (3s->5s->8s), >=2 retry escalation, hardDeadline telemetry, renew emitOrigin sync, and 3-5s dead-slot fast recovery', async () => {
  let currentTime = Date.parse('2026-11-25T00:00:00Z');
  let running = false;
  let round = 0;
  let renewFailureMode = null;
  let tcpProbeResult = { ok: true, durationMs: 28, errorCode: null, errno: null };
  const tcpProbeCalls = [];
  const originEvents = [];
  const telemetryEvents = [];
  const audited = [];
  const promoteCalls = [];
  const timers = new Map();
  const intervals = new Map();
  let timerSeq = 0;
  let intervalSeq = 0;

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    scheduleInterval: (fn, delay) => { const id = ++intervalSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    watchdogIntervalMs: 15_000,
    originProbeIntervalMs: 25_000,
    fastRenewCooldownMs: 20_000,
    probeOriginTcp: async (host, port, timeoutMs) => {
      tcpProbeCalls.push({ host, port, timeoutMs });
      return tcpProbeResult;
    },
    onOriginResolved: info => originEvents.push(info),
    onTelemetryEvent: ev => telemetryEvents.push(ev),
    onAudit: (event, details) => audited.push(sanitizeAuthAudit(event, details)),
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    resolveHostIps: async () => ['203.0.113.56'],
    auth: {
      productionConfig: async () => {
        if (renewFailureMode) throw Object.assign(new Error('transient'), { code: renewFailureMode });
        round += 1;
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{
              type: 'vless', tag: 'noya-device', server: '203.0.113.56', server_port: 29000 + round,
              uuid: `00000000-0000-4000-8000-00000000002${round}`,
              tls: { enabled: true, server_name: 'edge.noyapi.cn' },
            }],
            route: { final: 'noya-device' },
          },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-5',
          configRevision: 'cfg-' + String(round).padStart(64, '0'),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async input => {
        promoteCalls.push({ forceNewBackend: Boolean(input.forceRestart) });
        return { state: 'running', reused: false };
      },
      stop: () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  assert.equal(originEvents.length, 1);
  assert.equal(originEvents[0].originPort, 29001);
  assert.equal(originEvents[0].isRenewal, false);
  const originInterval = [...intervals.values()].find(i => i.delay === 25_000);
  assert.ok(originInterval, '25s lightweight TCP origin probe interval must be armed');

  // 1. Tiered backoff 3s -> 5s -> 8s and >=2 retry error escalation
  const flushAsync = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
  currentTime += 510_000;
  renewFailureMode = 'PROXY_LISTEN_TIMEOUT';
  const scheduledRenew = [...timers.entries()].find(([, v]) => v.delay === 510_000);
  timers.delete(scheduledRenew[0]);
  scheduledRenew[1].fn();
  await flushAsync();
  assert.ok([...timers.values()].some(t => t.delay === 3_000), '1st retry delay must be 3000ms');
  assert.equal(telemetryEvents.at(-1).action, 'lease_renew_retry');
  assert.equal(telemetryEvents.at(-1).status, 'warn');

  currentTime += 3_000;
  const r2 = [...timers.entries()].find(([, v]) => v.delay === 3_000);
  timers.delete(r2[0]);
  r2[1].fn();
  await flushAsync();
  assert.ok([...timers.values()].some(t => t.delay === 5_000), '2nd retry delay must be 5000ms');
  assert.equal(telemetryEvents.at(-1).status, 'error', '2nd consecutive retry must escalate to error for fast flush');

  currentTime += 5_000;
  const r3 = [...timers.entries()].find(([, v]) => v.delay === 5_000);
  timers.delete(r3[0]);
  r3[1].fn();
  await flushAsync();
  assert.ok([...timers.values()].some(t => t.delay === 8_000), '3rd retry delay must be 8000ms');
  assert.equal(telemetryEvents.at(-1).status, 'error');

  // Recovery on 4th attempt syncs emitOrigin with new port 29002 and resets backoff
  currentTime += 8_000;
  renewFailureMode = null;
  const r4 = [...timers.entries()].find(([, v]) => v.delay === 8_000);
  timers.delete(r4[0]);
  r4[1].fn();
  await flushAsync();
  assert.equal(originEvents.length, 2);
  assert.equal(originEvents[1].originPort, 29002);
  assert.equal(originEvents[1].isRenewal, true);

  // 2. EXIT_PROBE_FAILED when jy TCP IS reachable -> MUST NOT wastefully renew!
  tcpProbeResult = { ok: true, durationMs: 32, errorCode: null, errno: null };
  const probeAlive = await controller.notifyExitProbeFailed();
  assert.equal(probeAlive.slotAlive, true);
  assert.equal(probeAlive.triggered, false);
  assert.equal(tcpProbeCalls.at(-1)?.port, 29002, 'TCP probe must target refreshed renewal port 29002');
  assert.equal(promoteCalls.length, 1);

  // 3. 2 generic backend_stderr upstream dial errors within 5s -> TCP verify -> ECONNREFUSED -> instant fast renew!
  currentTime += 1_000;
  tcpProbeResult = { ok: false, durationMs: 12, errorCode: 'CONNECTION_REFUSED', errno: 'ECONNREFUSED' };
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_TIMEOUT' });
  await new Promise(r => setImmediate(r));
  assert.equal(promoteCalls.length, 1, '1st non-refused stderr error alone must not trigger probe yet');
  currentTime += 1_000;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_TIMEOUT' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(promoteCalls.length, 2, '2nd stderr error within 5s must verify TCP and trigger fast renew');
  assert.equal(promoteCalls.at(-1).forceNewBackend, true);
  assert.equal(originEvents.at(-1).originPort, 29003);
  assert.ok(audited.some(e => e?.event === 'proxy_fast_renewal_triggered' && e?.code === 'UPSTREAM_SLOT_DEAD'));
  assert.ok(telemetryEvents.some(e => e.stage === 'data_plane' && e.errorCode === 'UPSTREAM_SLOT_DEAD'));

  // 4. Cooldown suppresses second fast-renew within 20s
  currentTime += 5_000;
  const cooled = controller.triggerFastRenew('upstream_slot_dead');
  assert.equal(cooled.triggered, false);
  assert.equal(cooled.reason, 'cooldown');

  // 5. After 20s cooldown, 2 consecutive TCP timeouts on 25s origin probe trigger fast renew
  currentTime += 25_000;
  tcpProbeResult = { ok: false, durationMs: 1500, errorCode: 'REQUEST_TIMEOUT', errno: 'ETIMEDOUT' };
  const activeOriginInterval = [...intervals.values()].find(i => i.delay === 25_000);
  activeOriginInterval.fn();
  await new Promise(r => setImmediate(r));
  assert.equal(promoteCalls.length, 2, 'single TCP timeout must wait for 2nd consecutive timeout');
  activeOriginInterval.fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(promoteCalls.length, 3, '2nd consecutive TCP timeout must trigger fast renew');

  // 6. hardDeadlineTimer firing MUST emit PROXY_LEASE_EXPIRED telemetry before stop()
  currentTime += 600_000;
  const hardTimer = [...timers.entries()].find(([, v]) => v.delay === 600_000);
  assert.ok(hardTimer);
  timers.delete(hardTimer[0]);
  hardTimer[1].fn();
  assert.equal(running, false);
  assert.ok(telemetryEvents.some(e => e.action === 'lease_expired' && e.errorCode === 'PROXY_LEASE_EXPIRED'));
});

test('v1.31 desktop heartbeat: state transitions with coalescing, 45s periodic while running, and renewal revision update', async () => {
  let currentTime = Date.parse('2026-11-25T08:00:00Z');
  let running = false;
  let state = 'stopped';
  let seq = 0;
  const timers = new Map();
  const intervals = new Map();
  let timerSeq = 0;
  const heartbeats = [];
  let inFlightCount = 0;
  let maxConcurrent = 0;
  let blockFirstHeartbeat = null;
  let firstHeartbeatEntered = null;
  const firstEnteredPromise = new Promise(resolve => { firstHeartbeatEntered = resolve; });

  let controller;
  const proxy = {
    isRunning: () => running,
    status: () => ({ state }),
    startConfig: async () => {
      state = 'starting';
      controller.notifyProxyStateChange({ state: 'starting' });
      running = true;
      state = 'running';
      controller.notifyProxyStateChange({ state: 'running' });
      return { state: 'running' };
    },
    reloadConfig: async () => ({ state: 'running' }),
    stop: () => {
      running = false;
      state = 'stopping';
      controller.notifyProxyStateChange({ state: 'stopping' });
      state = 'stopped';
      controller.notifyProxyStateChange({ state: 'stopped' });
      return { state: 'stopped' };
    },
  };

  controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    scheduleInterval: (fn, delay) => { const id = ++timerSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      productionConfig: async () => {
        seq += 1;
        return {
          data_source: 'production',
          config: { inbounds: [], outbounds: [] },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: `binding-${seq}`,
          configRevision: 'cfg-' + String(seq).repeat(64).slice(0, 64),
          requestId: `req_hb_${seq}`,
        };
      },
      sendTunnelHeartbeat: async payload => {
        inFlightCount += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlightCount);
        heartbeats.push(payload);
        try {
          if (heartbeats.length === 1) {
            firstHeartbeatEntered();
            await new Promise(resolve => { blockFirstHeartbeat = resolve; });
          }
          return { ok: true };
        } finally {
          inFlightCount -= 1;
        }
      },
    },
    proxy,
  });

  await controller.start();
  await firstEnteredPromise;
  // While `starting` is still in flight, rapid transitions coalesce into latest state without concurrent overlap
  controller.notifyProxyStateChange({ state: 'degraded', errorCode: 'EXIT_PROBE_FAILED' });
  controller.notifyProxyStateChange({ state: 'running' });
  blockFirstHeartbeat();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.equal(maxConcurrent, 1, 'heartbeats must never overlap concurrently');
  assert.deepEqual(
    heartbeats.map(h => h.localProxyState),
    ['starting', 'running'],
    'intermediate degraded while starting was in flight should coalesce to latest running state',
  );
  assert.equal(heartbeats[1].configRevision, 'cfg-' + '1'.repeat(64));

  // Verify 45s periodic interval is armed while running
  const hbInterval = [...intervals.values()].find(i => i.delay === 45_000);
  assert.ok(hbInterval, '45s periodic heartbeat interval must be armed while running');

  // Fire 45s periodic tick -> sends running heartbeat with latest configRevision
  hbInterval.fn();
  await new Promise(r => setImmediate(r));
  assert.equal(heartbeats.length, 3);
  assert.equal(heartbeats[2].localProxyState, 'running');
  assert.equal(heartbeats[2].configRevision, 'cfg-' + '1'.repeat(64));

  // Renew updates configRevision and emits updated running heartbeat
  controller.notifySessionRefreshed();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(heartbeats.at(-1).localProxyState, 'running');
  assert.equal(heartbeats.at(-1).configRevision, 'cfg-' + '2'.repeat(64));

  // Stopping skips invalid `stopping` state, dispatches `stopped`, and disarms 45s timer
  controller.stop();
  await new Promise(r => setImmediate(r));
  assert.equal(heartbeats.some(h => h.localProxyState === 'stopping'), false);
  assert.equal(heartbeats.at(-1).localProxyState, 'stopped');
  assert.equal([...intervals.values()].some(i => i.delay === 45_000), false, '45s interval must clear on stop');
});

test('v1.31 desktop heartbeat: 401 DEVICE_REVOKED stops forwarding immediately while transient errors keep running and retry', async () => {
  let currentTime = Date.parse('2026-11-25T08:00:00Z');
  let running = false;
  let state = 'stopped';
  const intervals = new Map();
  let timerSeq = 0;
  const heartbeats = [];
  let stopCalls = 0;
  let nextResult = { ok: true };

  let controller;
  const proxy = {
    isRunning: () => running,
    status: () => ({ state }),
    startConfig: async () => {
      running = true;
      state = 'running';
      controller.notifyProxyStateChange({ state: 'running' });
      return { state: 'running' };
    },
    reloadConfig: async () => ({ state: 'running' }),
    stop: () => {
      stopCalls += 1;
      running = false;
      state = 'stopped';
      controller.notifyProxyStateChange({ state: 'stopped' });
      return { state: 'stopped' };
    },
  };

  controller = createProductionProxyController({
    now: () => currentTime,
    schedule: () => ++timerSeq,
    cancelSchedule: () => {},
    scheduleInterval: (fn, delay) => { const id = ++timerSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      productionConfig: async () => ({
        data_source: 'production',
        config: { inbounds: [], outbounds: [] },
        expiresAt: new Date(currentTime + 600_000).toISOString(),
        bindingRevision: 'binding-1',
        configRevision: 'cfg-' + 'b'.repeat(64),
      }),
      sendTunnelHeartbeat: async payload => {
        heartbeats.push(payload);
        return nextResult;
      },
    },
    proxy,
  });

  await controller.start();
  await new Promise(r => setImmediate(r));
  const hbInterval = [...intervals.values()].find(i => i.delay === 45_000);
  assert.ok(hbInterval);

  // Transient network/5xx error preserves running proxy and retries on next 45s tick
  nextResult = { ok: false, invalidated: false, errorCode: 'NETWORK_ERROR', status: 0, retryable: true };
  hbInterval.fn();
  await new Promise(r => setImmediate(r));
  assert.equal(running, true, 'transient network error must not stop proxy');
  assert.equal(stopCalls, 0);

  // Next 45s tick succeeds cleanly
  nextResult = { ok: true };
  hbInterval.fn();
  await new Promise(r => setImmediate(r));
  assert.equal(running, true);
  assert.equal(heartbeats.length, 3);

  // 401 DEVICE_REVOKED (invalidated: true) immediately stops proxy forwarding and avoids duplicate stopped heartbeat
  nextResult = { ok: false, invalidated: true, errorCode: 'DEVICE_REVOKED', status: 401, retryable: false };
  hbInterval.fn();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(running, false, '401 DEVICE_REVOKED must stop local proxy immediately');
  assert.equal(stopCalls, 1);
  assert.equal(heartbeats.length, 4, 'must not emit redundant stopped heartbeat after 401 session invalidation');
  assert.equal([...intervals.values()].some(i => i.delay === 45_000), false);
});

test('v1.31 shutdownAndReport stops forwarding immediately, sends bounded <=800ms stopped heartbeat, and never blocks quit on hung network', async () => {
  let running = true;
  let stopCalls = 0;
  let logoutCalls = 0;
  const calls = [];
  const controller = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      logout: async () => { logoutCalls += 1; },
      productionConfig: async () => ({
        data_source: 'production',
        config: { inbounds: [], outbounds: [] },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        bindingRevision: 'binding-1',
        configRevision: 'cfg-' + 'c'.repeat(64),
      }),
      // Simulate a completely blackholed network request that never resolves
      sendTunnelHeartbeat: payload => {
        calls.push(payload);
        return new Promise(() => {});
      },
    },
    proxy: {
      isRunning: () => running,
      hasActiveRelay: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => ({ state: 'running' }),
      stop: () => { stopCalls += 1; running = false; return { state: 'stopped' }; },
    },
  });

  const t0 = Date.now();
  const res = await controller.shutdownAndReport({ timeoutMs: 120 });
  const elapsed = Date.now() - t0;

  assert.equal(running, false, 'proxy forwarding must stop immediately on shutdown');
  assert.equal(stopCalls, 1);
  assert.equal(logoutCalls, 0, 'normal exit must never revoke device login session');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].localProxyState, 'stopped');
  assert.equal(calls[0].skipRefresh, true);
  assert.ok(calls[0].timeoutMs <= 120 && calls[0].timeoutMs <= 700);
  assert.equal(res.timedOut, true);
  assert.ok(elapsed < 600, `bounded shutdown heartbeat took ${elapsed}ms, must never hang quit`);
});

test('v1.33 production controller emits onBindingChanged when bindingRevision updates on renewal', async () => {
  let currentTime = Date.parse('2026-11-25T12:00:00Z');
  let running = false;
  let revSeq = 0;
  const bindingEvents = [];
  let controller;
  const proxy = {
    isRunning: () => running,
    status: () => ({ state: running ? 'running' : 'stopped' }),
    startConfig: async () => { running = true; return { state: 'running' }; },
    reloadConfig: async () => ({ state: 'running' }),
    stop: () => { running = false; return { state: 'stopped' }; },
  };
  controller = createProductionProxyController({
    now: () => currentTime,
    schedule: () => 1,
    cancelSchedule: () => {},
    scheduleInterval: () => 1,
    cancelInterval: () => {},
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    onBindingChanged: info => bindingEvents.push(info),
    auth: {
      productionConfig: async () => {
        revSeq += 1;
        return {
          data_source: 'production',
          config: { inbounds: [], outbounds: [] },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: revSeq <= 2 ? 'binding-10' : 'binding-11',
          configRevision: 'cfg-' + String(revSeq).repeat(64).slice(0, 64),
        };
      },
    },
    proxy,
  });

  await controller.start();
  assert.equal(bindingEvents.length, 0, 'initial binding observation must not emit a change');
  // Same bindingRevision on 1st renewal -> no change event
  controller.notifySessionRefreshed();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(bindingEvents.length, 0);
  // Changed bindingRevision on 2nd renewal -> emits previous -> new
  controller.notifySessionRefreshed();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(bindingEvents, [{ previousBindingRevision: 'binding-10', bindingRevision: 'binding-11' }]);
});

test('dead-slot TUN-spoof fast recovery: 1ms fake tcp.ok + EOF/consecutive probe failures, notifyExitProbeSucceeded reset, local TUN stderr burst, and anti-storm sliding-window budget', async () => {
  let currentTime = Date.parse('2026-11-26T11:00:00Z');
  let running = false;
  let seq = 0;
  let tcpProbeResult = { ok: true, durationMs: 1, errorCode: null, errno: null };
  const promoteCalls = [];
  const audited = [];

  const flushAsync = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r));
  };

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: () => 1,
    cancelSchedule: () => {},
    scheduleInterval: () => 1,
    cancelInterval: () => {},
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    resolveHostIps: async () => ['203.0.113.56'],
    probeOriginTcp: async () => tcpProbeResult,
    onAudit: (event, details) => audited.push({ event, ...(details || {}) }),
    fastRenewCooldownMs: 20_000,
    fastRenewWindowMs: 120_000,
    fastRenewMaxPerWindow: 2,
    recentEofWindowMs: 30_000,
    localTunSpoofMaxTcpMs: 10,
    stderrBurstWindowMs: 5_000,
    stderrBurstThreshold: 2,
    auth: {
      productionConfig: async () => {
        seq += 1;
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', tag: 'noya-local', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{ type: 'vless', tag: 'noya-device', server: 'edge.noyapi.cn', server_port: 29100 + seq }],
          },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-20',
          configRevision: 'cfg-' + String(seq).padStart(64, 'a'),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async opts => { promoteCalls.push(opts); return { state: 'running', reused: false }; },
      stop: () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  assert.equal(running, true);
  assert.equal(promoteCalls.length, 0);

  // 1. Single EXIT_PROBE_FAILED with NO recent EOF and fake 1ms tcp.ok -> must NOT mis-trigger!
  tcpProbeResult = { ok: true, durationMs: 1, errorCode: null, errno: null };
  const singleFailNoEof = await controller.notifyExitProbeFailed();
  assert.equal(singleFailNoEof.slotAlive, true);
  assert.equal(singleFailNoEof.triggered, false);
  assert.equal(promoteCalls.length, 0);

  // 2. notifyExitProbeSucceeded() clears failure counter & EOF state -> next single EXIT_PROBE_FAILED still does NOT trigger!
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  controller.notifyExitProbeSucceeded();
  currentTime += 1_000;
  const afterResetSingleFail = await controller.notifyExitProbeFailed();
  assert.equal(afterResetSingleFail.slotAlive, true);
  assert.equal(afterResetSingleFail.triggered, false);
  assert.equal(promoteCalls.length, 0);

  // 3. 2nd consecutive EXIT_PROBE_FAILED (even with NO EOF and tcp.ok=true) -> triggers fast renew!
  currentTime += 1_000;
  const secondConsecFail = await controller.notifyExitProbeFailed();
  await flushAsync();
  assert.equal(secondConsecFail.slotAlive, false);
  assert.equal(secondConsecFail.spoofedTcp, true);
  assert.equal(secondConsecFail.triggered, true);
  assert.equal(secondConsecFail.reason, 'upstream_eof_despite_tcp_ok');
  assert.equal(promoteCalls.length, 1);

  // 4. Within 20s cooldown -> blocked by cooldown (does NOT consume window budget)
  currentTime += 5_000;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  const inCooldown = await controller.notifyExitProbeFailed();
  assert.equal(inCooldown.triggered, false);
  assert.equal(inCooldown.reason, 'cooldown');
  assert.equal(promoteCalls.length, 1);

  // 5. After 20s cooldown: fake 1ms tcp.ok + recent DATA_PLANE_UPSTREAM_RESET + EXIT_PROBE_FAILED -> triggers 2nd fast renew in 120s window!
  currentTime += 20_000;
  controller.notifyExitProbeSucceeded();
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_RESET' });
  currentTime += 2_000;
  const eofPlusProbe = await controller.notifyExitProbeFailed();
  await flushAsync();
  assert.equal(eofPlusProbe.slotAlive, false);
  assert.equal(eofPlusProbe.spoofedTcp, true);
  assert.equal(eofPlusProbe.triggered, true);
  assert.equal(eofPlusProbe.reason, 'upstream_eof_despite_tcp_ok');
  assert.equal(promoteCalls.length, 2);

  // 6. Sliding-window anti-storm budget (max 2 per 120_000ms): even after 20s cooldown (t+55s), 3rd fast renew is rate_limited!
  currentTime += 30_000;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  const budgetBlocked = await controller.notifyExitProbeFailed();
  assert.equal(budgetBlocked.triggered, false);
  assert.equal(budgetBlocked.reason, 'rate_limited');
  assert.equal(promoteCalls.length, 2);

  // 7. After 120_000ms elapses since 1st fast renew, stale EOF (>30s) must NOT trigger on single EXIT_PROBE_FAILED
  currentTime += 90_000;
  controller.notifyExitProbeSucceeded();
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  currentTime += 31_000;
  const staleEofSingleFail = await controller.notifyExitProbeFailed();
  assert.equal(staleEofSingleFail.slotAlive, true);
  assert.equal(staleEofSingleFail.triggered, false);
  assert.equal(promoteCalls.length, 2);

  // 8. stderr_burst with real remote RTT (28ms > 10ms) does NOT trigger local TUN spoof path
  controller.notifyExitProbeSucceeded();
  tcpProbeResult = { ok: true, durationMs: 28, errorCode: null, errno: null };
  for (let i = 0; i < 4; i += 1) {
    currentTime += 200;
    controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
    await flushAsync();
  }
  assert.equal(promoteCalls.length, 2, 'normal 28ms RTT must not trigger local TUN spoof fast renew');

  // 9. stderr_burst with local TUN fake 2ms tcp.ok: 2 consecutive EOF bursts trigger upstream_eof_burst_local_tun_spoof!
  currentTime += 35_000;
  controller.notifyExitProbeSucceeded();
  tcpProbeResult = { ok: true, durationMs: 2, errorCode: null, errno: null };
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  currentTime += 200;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  await flushAsync();
  assert.equal(promoteCalls.length, 2, '1st EOF burst without prior exit probe failure waits for 2nd burst');
  currentTime += 500;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  currentTime += 200;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  await flushAsync();
  assert.equal(promoteCalls.length, 3, '2nd consecutive EOF burst under 2ms local TUN spoof must trigger fast renew');

  // 10. stderr_burst with local TUN fake 3ms tcp.ok + consecutiveExitProbeFailures >= 1 triggers immediately on 1st burst!
  currentTime += 130_000;
  tcpProbeResult = { ok: true, durationMs: 3, errorCode: null, errno: null };
  const firstFail = await controller.notifyExitProbeFailed();
  assert.equal(firstFail.triggered, false);
  currentTime += 500;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });
  currentTime += 200;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });
  await flushAsync();
  assert.equal(promoteCalls.length, 4, '1st EOF burst with prior exit probe failure under 3ms local TUN spoof must trigger fast renew');
  assert.ok(audited.filter(e => e.event === 'proxy_fast_renewal_triggered').length >= 4);

  // 11. P2 THIRD_PARTY_TUN_HIJACK diagnostic hint:
  // Normal 42ms RTT exit probe failure does NOT raise hijack hint
  controller.notifyExitProbeSucceeded();
  assert.equal(controller.status().localConflictHint, undefined);
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 42, errorCode: 'EXIT_PROBE_FAILED' });
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 40, errorCode: 'REQUEST_TIMEOUT' });
  assert.equal(controller.status().localConflictHint, undefined, 'Normal remote RTT must never trigger THIRD_PARTY_TUN_HIJACK');

  // macOS/Windows real fingerprint: DATA_PLANE_UPSTREAM_TLS_ERROR + 1ms TCP + REQUEST_TIMEOUT raises THIRD_PARTY_TUN_HIJACK immediately
  currentTime += 130_000;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_TLS_ERROR' });
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 1, errorCode: 'REQUEST_TIMEOUT' });
  await flushAsync();
  assert.deepEqual(controller.status().localConflictHint, { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 });

  // Healthy exit probe automatically clears localConflictHint
  controller.notifyExitProbeSucceeded();
  assert.equal(controller.status().localConflictHint, undefined);

  // 2 consecutive <=2ms EXIT_PROBE_FAILED failures without data-plane error also raise THIRD_PARTY_TUN_HIJACK
  // and preserve the hint across fast-renewal until a healthy exit probe succeeds (or tunnel stops).
  currentTime += 130_000;
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 2, errorCode: 'EXIT_PROBE_FAILED' });
  assert.equal(controller.status().localConflictHint, undefined, 'Single <=2ms probe failure without data-plane error waits for confirmation');
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 2, errorCode: 'EXIT_PROBE_FAILED' });
  await flushAsync();
  assert.deepEqual(controller.status().localConflictHint, { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 2 });
  controller.notifyExitProbeSucceeded();
  assert.equal(controller.status().localConflictHint, undefined);

  // Tunnel stop also clears localConflictHint
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_TLS_ERROR' });
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 1, errorCode: 'REQUEST_TIMEOUT' });
  assert.deepEqual(controller.status().localConflictHint, { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 });
  controller.stop();
  assert.equal(controller.status().localConflictHint, undefined);
});

test('R1 & R6-3: safe_tunnel starts single-process sing-box config and refreshes topology on renewal without strong_tun modules', async () => {
  const signedConfig = {
    inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
    outbounds: [{
      type: 'vless',
      tag: 'noya-device',
      server: 'edge.noyapi.cn',
      server_port: 28443,
      uuid: '11111111-1111-4111-8111-111111111111',
      flow: 'xtls-rprx-vision',
      tls: { enabled: true, server_name: 'edge.noyapi.cn', utls: { enabled: true, fingerprint: 'chrome' } },
    }],
    route: { final: 'noya-device' },
  };
  let currentTopology = {
    physicalInterface: '以太网',
    physicalIpv4: '192.168.1.4',
    thirdPartyTun: { detected: true, interfaces: ['Meta'], fakeIpDetected: true },
    systemProxy: { detected: true, endpoint: '127.0.0.1:7897', port: 7897, suspectedClash: true },
  };
  let running = false;
  let probeCalls = 0;
  const startCalls = [];
  const reloadCalls = [];
  const origins = [];

  const proxy = {
    isRunning: () => running,
    status: () => ({ state: running ? 'running' : 'stopped', host: '127.0.0.1', port: 17899, lastExit: null }),
    startConfig: async input => {
      startCalls.push(input);
      running = true;
      return { state: 'running' };
    },
    reloadConfig: async input => {
      reloadCalls.push(input);
      return { state: 'running', reused: true };
    },
    stop: () => { running = false; return { state: 'stopped' }; },
  };

  const controller = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => 'safe_tunnel',
    probeNetworkTopology: async () => {
      probeCalls += 1;
      return currentTopology;
    },
    resolveHostIps: async () => ['203.0.113.10'],
    resolvePhysicalDns: () => '192.168.1.1',
    onOriginResolved: ev => origins.push(ev),
    auth: {
      productionConfig: async () => ({
        data_source: 'production',
        config: signedConfig,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        bindingRevision: 'binding-1',
        configRevision: 'cfg-' + 'a'.repeat(64),
      }),
    },
    proxy,
  });

  await controller.start();
  assert.equal(running, true);
  assert.equal(startCalls.length, 1);
  assert.equal(probeCalls, 1);
  assert.equal(origins[0]?.originIp, '203.0.113.10');

  currentTopology = { ...currentTopology, physicalInterface: 'WLAN', physicalIpv4: '192.168.1.9' };
  controller.notifySessionRefreshed();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(reloadCalls.length, 1);
  assert.equal(probeCalls, 2);

  controller.stop();
  assert.equal(running, false);
});

test('C2: host network watcher debounces NIC/DNS switches, ignores transient link drops, clears DNS/IP caches, and forces reload restart', async () => {
  let currentTime = Date.parse('2026-11-30T00:00:00Z');
  let running = false;
  let round = 0;
  let currentDns = '192.168.1.1';
  let currentTopology = {
    physicalInterface: '以太网',
    physicalIpv4: '192.168.1.4',
    thirdPartyTun: { detected: false, interfaces: [], fakeIpDetected: false },
    systemProxy: { detected: false, endpoint: null, port: null, suspectedClash: false },
  };
  let resolveHostCalls = 0;
  const promoteCalls = [];
  const audited = [];
  const telemetry = [];
  const timers = new Map();
  const intervals = new Map();
  let timerSeq = 0;
  let intervalSeq = 0;
  const flushAsync = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise(r => setImmediate(r));
  };

  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    scheduleInterval: (fn, delay) => { const id = ++intervalSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    networkWatchIntervalMs: 3_000,
    networkChangeDebounceMs: 800,
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => 'safe_tunnel',
    probeNetworkTopology: async () => currentTopology,
    resolvePhysicalDns: () => currentDns,
    resolveHostIps: async () => {
      resolveHostCalls += 1;
      return ['203.0.113.10'];
    },
    onAudit: (event, details) => audited.push(sanitizeAuthAudit(event, details)),
    onTelemetryEvent: ev => telemetry.push(ev),
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      productionConfig: async () => {
        round += 1;
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{
              type: 'vless',
              tag: 'noya-device',
              server: 'edge.noyapi.cn',
              server_port: 28443,
              uuid: '11111111-1111-4111-8111-111111111111',
              flow: 'xtls-rprx-vision',
              tls: { enabled: true, server_name: 'edge.noyapi.cn' },
            }],
            route: { final: 'noya-device' },
          },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-c2',
          configRevision: 'cfg-' + String(round).padStart(64, '0'),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => {
        running = true;
        return { state: 'running' };
      },
      reloadConfig: async input => {
        promoteCalls.push({ forceNewBackend: Boolean(input.forceRestart), config: input.config });
        return { state: 'running', reused: false };
      },
      stop: () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  const callsAfterStart = resolveHostCalls;
  const watchInterval = [...intervals.values()].find(i => i.delay === 3_000);
  assert.ok(watchInterval, '3s network watcher interval must be armed');

  // 1. Transient link-drop gap (null physicalInterface) must NOT trigger a premature renew
  currentTopology = { ...currentTopology, physicalInterface: null, physicalIpv4: null };
  watchInterval.fn();
  await flushAsync();
  assert.equal([...timers.values()].some(t => t.delay === 800), false, 'link drop must not schedule debounce timer');
  assert.equal(promoteCalls.length, 0);

  // 2. Switch to mobile hotspot WLAN + new DNS 172.20.10.1 -> schedules 800ms debounce timer
  currentTopology = { ...currentTopology, physicalInterface: 'WLAN', physicalIpv4: '172.20.10.4' };
  currentDns = '172.20.10.1';
  watchInterval.fn();
  await flushAsync();
  const debounceEntry = [...timers.entries()].find(([, v]) => v.delay === 800);
  assert.ok(debounceEntry, 'NIC/DNS change must arm 800ms debounce timer');
  assert.equal(promoteCalls.length, 0, 'must wait for 800ms debounce to settle');

  // 3. Fire debounce -> clears cachedHostIps & cachedPhysicalDns and triggers forced reload
  timers.delete(debounceEntry[0]);
  debounceEntry[1].fn();
  await flushAsync();
  assert.equal(promoteCalls.length, 1);
  assert.equal(promoteCalls[0].forceNewBackend, true, 'network switch must pass forceRestart on reload');
  assert.ok(resolveHostCalls > callsAfterStart, 'cachedHostIps must be cleared before network-switch renew');
  assert.ok(audited.some(e => e?.event === 'proxy_network_topology_changed'));
  assert.ok(telemetry.some(e => e.action === 'host_network_changed_renew'));

  controller.stop();
  assert.equal(intervals.size, 0, 'stopping must clear networkWatchTimer and all intervals');
});

test('C5: system resume forces reload restart while valid, auto-reconnects after sleep lease expiry (including wake-timer race), and degrades cleanly on revoked/manual stop', async () => {
  let currentTime = Date.parse('2026-11-30T01:00:00Z');
  let running = false;
  let authStatus = 'authenticated';
  let startFailureCode = null;
  let stopAndWaitCalls = 0;
  let startRelayCalls = 0;
  const promoteCalls = [];
  const audited = [];
  const telemetry = [];
  const timers = new Map();
  const intervals = new Map();
  let timerSeq = 0;
  let intervalSeq = 0;
  const flushAsync = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r));
  };

  let releaseStopWait = null;
  const controller = createProductionProxyController({
    now: () => currentTime,
    schedule: (fn, delay) => { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => { timers.delete(id); },
    scheduleInterval: (fn, delay) => { const id = ++intervalSeq; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => { intervals.delete(id); },
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    resolveHostIps: async () => ['203.0.113.10'],
    onAudit: (event, details) => audited.push(sanitizeAuthAudit(event, details)),
    onTelemetryEvent: ev => telemetry.push(ev),
    auth: {
      snapshot: () => ({ status: authStatus }),
      productionConfig: async () => {
        if (startFailureCode) {
          const err = Object.assign(new Error('auth revoked'), { code: startFailureCode, status: 401 });
          throw err;
        }
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{
              type: 'vless',
              tag: 'noya-device',
              server: '203.0.113.10',
              server_port: 28443,
              uuid: '11111111-1111-4111-8111-111111111111',
              tls: { enabled: true, server_name: 'edge.noyapi.cn' },
            }],
            route: { final: 'noya-device' },
          },
          expiresAt: new Date(currentTime + 600_000).toISOString(),
          bindingRevision: 'binding-c5',
          configRevision: 'cfg-' + 'b'.repeat(64),
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => {
        startRelayCalls += 1;
        running = true;
        return { state: 'running' };
      },
      reloadConfig: async input => {
        promoteCalls.push({ forceNewBackend: Boolean(input.forceRestart) });
        return { state: 'running', reused: false };
      },
      stop: () => { running = false; return { state: 'stopped' }; },
      stopAndWait: async () => {
        stopAndWaitCalls += 1;
        running = false;
        if (releaseStopWait) {
          await releaseStopWait.promise;
          releaseStopWait = null;
        }
        return { state: 'stopped' };
      },
    },
  });

  await controller.start();
  assert.equal(startRelayCalls, 1);

  // 1. Short sleep (lease still valid): notifySystemResume({ force: true }) forces reload restart
  currentTime += 60_000;
  controller.notifySystemResume({ force: true });
  await flushAsync();
  assert.equal(promoteCalls.length, 1);
  assert.equal(promoteCalls[0].forceNewBackend, true, 'resume while valid must pass forceRestart');

  // 2. Long sleep (lease expired while running & authenticated): stops cleanly then auto-starts, projecting state=starting mid-flight
  currentTime += 900_000;
  let resolveGate;
  releaseStopWait = { promise: new Promise(r => { resolveGate = r; }) };
  controller.notifySystemResume({ force: true });
  await new Promise(r => setImmediate(r));
  assert.equal(controller.status().state, 'starting', 'must project starting state during resume auto-reconnect so UI does not flash disconnected');
  resolveGate();
  await flushAsync();
  assert.equal(stopAndWaitCalls, 1);
  assert.equal(startRelayCalls, 2, 'must auto-reconnect after lease expiry on resume');
  assert.equal(running, true);
  assert.ok(audited.some(e => e?.event === 'proxy_resume_auto_reconnect_started'));
  assert.ok(audited.some(e => e?.event === 'proxy_resume_auto_reconnect_succeeded'));
  assert.ok(telemetry.some(e => e.action === 'resume_auto_reconnect_succeeded'));

  // 3. OS wake race: watchdogTimer catches lease expiry 200ms BEFORE powerMonitor.on('resume') fires -> still auto-reconnects!
  currentTime += 900_000;
  const watchdog = [...intervals.values()][0];
  watchdog.fn();
  assert.equal(running, false, 'watchdog stops expired lease immediately');
  currentTime += 200;
  controller.notifySystemResume({ force: true });
  await flushAsync();
  assert.equal(startRelayCalls, 3, 'resume arriving right after watchdog lease expiry must still auto-reconnect');
  assert.equal(running, true);

  // 4. Revoked / 401 failure during auto-reconnect degrades cleanly to stopped without crash
  currentTime += 900_000;
  startFailureCode = 'AUTH_REQUIRED';
  controller.notifySystemResume({ force: true });
  await flushAsync();
  assert.equal(running, false);
  assert.equal(controller.status().state, 'stopped');
  assert.ok(audited.some(e => e?.event === 'proxy_resume_auto_reconnect_failed' && e?.code === 'AUTH_REQUIRED'));

  // 5. Manual stop MUST NOT auto-reconnect on subsequent system resume
  startFailureCode = null;
  await controller.start();
  assert.equal(startRelayCalls, 4);
  controller.stop();
  currentTime += 200;
  controller.notifySystemResume({ force: true });
  await flushAsync();
  assert.equal(running, false, 'manually stopped connection must NEVER auto-start on resume');
  assert.equal(startRelayCalls, 4);
});

test('v1.51 §41.5 proxy controller propagates environmentMode to auth & heartbeat and hot-cleans handles/state on safe_tunnel <-> own_network switches', async () => {
  const { createEnvironmentModeController } = await import('./environment-mode.mjs');
  let running = false;
  let stopCalls = 0;
  let startCalls = 0;
  let authSeq = 0;
  const authOptionsSeen = [];
  const heartbeatPayloads = [];
  let controllerRef = null;
  const envController = createEnvironmentModeController({
    initialMode: 'safe_tunnel',
    stopTunnel: () => controllerRef?.stopAndWait?.(),
  });

  controllerRef = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => envController.getMode(),
    isElevatedProvider: async () => true,
    resolveHostIps: async () => ['203.0.113.10'],
    probeNetworkTopology: async () => ({
      defaultInterface: 'eth0',
      defaultIpv4: '192.168.1.10',
      physicalDns: ['223.5.5.5'],
      thirdPartyTun: { detected: false, interfaces: [] },
    }),
    managedProcessesProvider: () => ['codex.exe'],
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      productionConfig: async (_transport, opts) => {
        authOptionsSeen.push(opts);
        const seq = ++authSeq;
        return {
          data_source: 'production',
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{
              type: 'vless',
              tag: 'noya-device',
              server: 'edge.noyapi.cn',
              server_port: 28443,
              uuid: '11111111-1111-4111-8111-111111111111',
              flow: 'xtls-rprx-vision',
              tls: { enabled: true, server_name: 'edge.noyapi.cn' },
            }],
            route: { final: 'noya-device' },
          },
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          bindingRevision: `binding-${seq}`,
          configRevision: `cfg-${String(seq).repeat(64).slice(0, 64)}`,
        };
      },
      sendTunnelHeartbeat: async payload => {
        heartbeatPayloads.push(payload);
        return { ok: true };
      },
    },
    proxy: {
      isRunning: () => running,
      hasActiveRelay: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { startCalls += 1; running = true; return { state: 'running' }; },
      stop: () => { stopCalls += 1; running = false; return { state: 'stopped' }; },
      stopAndWait: async () => { stopCalls += 1; running = false; return { state: 'stopped' }; },
    },
  });

  // 1. Start in safe_tunnel -> requests environmentMode: 'safe_tunnel' & sends safe_tunnel heartbeat
  await controllerRef.start();
  controllerRef.notifyProxyStateChange({ state: 'running' });
  await new Promise(r => setImmediate(r));
  assert.equal(running, true);
  assert.equal(startCalls, 1);
  assert.equal(authOptionsSeen[0].environmentMode, 'safe_tunnel');
  assert.equal(heartbeatPayloads.at(-1).environmentMode, 'safe_tunnel');

  // 2. Switch safe_tunnel -> own_network: tears down old tunnel & clears old handle/config, switch back reconnects in safe_tunnel
  await envController.setMode('own_network');
  assert.equal(running, false);
  assert.ok(stopCalls >= 1);

  await envController.setMode('safe_tunnel');
  await controllerRef.start();
  controllerRef.notifyProxyStateChange({ state: 'running' });
  await new Promise(r => setImmediate(r));
  assert.equal(running, true);
  assert.equal(startCalls, 2);
  assert.equal(authOptionsSeen[1].environmentMode, 'safe_tunnel');
  assert.equal(heartbeatPayloads.at(-1).environmentMode, 'safe_tunnel');

  // Shutdown heartbeat also carries current environmentMode ('safe_tunnel')
  await controllerRef.shutdownAndReport({ timeoutMs: 200 });
  assert.equal(heartbeatPayloads.at(-1).localProxyState, 'stopped');
  assert.equal(heartbeatPayloads.at(-1).environmentMode, 'safe_tunnel');

  // 3. Switching mode mid-flight while productionConfig is awaiting MUST cancel and never reuse stale envelope
  let staleEnv = 'safe_tunnel';
  let staleStartCalls = 0;
  let releaseMidFlight;
  const midFlightCtrl = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => staleEnv,
    auth: {
      productionConfig: async () => {
        await new Promise(r => { releaseMidFlight = r; });
        return {
          data_source: 'production',
          config: { outbounds: [{ type: 'http', tag: 'exit', server: '198.51.100.10', server_port: 3128 }] },
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        };
      },
    },
    proxy: {
      isRunning: () => false,
      status: () => ({ state: 'stopped' }),
      startConfig: async () => { staleStartCalls += 1; return { state: 'running' }; },
      stop: () => ({ state: 'stopped' }),
    },
  });
  const startPromise = midFlightCtrl.start();
  await new Promise(r => setImmediate(r));
  staleEnv = 'own_network';
  releaseMidFlight();
  await assert.rejects(startPromise, { code: 'PROXY_START_CANCELLED' });
  assert.equal(staleStartCalls, 0, 'stale envelope obtained under old mode must never start proxy');
});

test('Track A A1/A2.1: serverNow aligns lease TTL/timers under skewed local clock and safe_tunnel reloads on thirdPartyTun without unresolved-route jitter', async () => {
  const serverBaseMs = Date.parse('2026-12-02T12:00:00.000Z');
  const localFastNow = serverBaseMs + 120_000; // Local clock is 2 minutes ahead of server UTC!
  let currentTopology = {
    physicalInterface: '以太网',
    physicalIpv4: '192.168.1.4',
    physicalSource: 'os_route',
    thirdPartyTun: { detected: false, interfaces: [], fakeIpDetected: false },
    systemProxy: { detected: false, endpoint: null, port: null, suspectedClash: false },
  };
  let currentDns = '223.5.5.5';
  let running = false;
  const startCalls = [];
  const reloadCalls = [];
  const timers = new Map();
  const intervals = new Map();
  let nextId = 1;

  const signedVless = {
    inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
    outbounds: [{
      type: 'vless',
      tag: 'noya-device',
      server: '203.0.113.10',
      server_port: 28443,
      uuid: '11111111-1111-4111-8111-111111111111',
      flow: 'xtls-rprx-vision',
      tls: { enabled: true, server_name: 'edge.noyapi.cn' },
    }],
    route: { final: 'noya-device' },
  };

  const controller = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    environmentModeProvider: () => 'safe_tunnel',
    now: () => localFastNow,
    serverNow: () => serverBaseMs,
    schedule: (fn, delay) => { const id = nextId++; timers.set(id, { fn, delay }); return id; },
    cancelSchedule: id => timers.delete(id),
    scheduleInterval: (fn, delay) => { const id = nextId++; intervals.set(id, { fn, delay }); return id; },
    cancelInterval: id => intervals.delete(id),
    probeNetworkTopology: async () => currentTopology,
    resolvePhysicalDns: () => currentDns,
    auth: {
      snapshot: () => ({ status: 'authenticated' }),
      productionConfig: async () => ({
        data_source: 'production',
        config: signedVless,
        expiresAt: new Date(serverBaseMs + 60_000).toISOString(), // 60s server lease (would look expired to 2m-fast localFastNow!)
        bindingRevision: 'binding-skew-lease',
        configRevision: 'cfg-' + 'a'.repeat(64),
      }),
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async input => {
        startCalls.push(input);
        running = true;
        return { state: 'running' };
      },
      reloadConfig: async input => {
        reloadCalls.push(input);
        return { state: 'running' };
      },
      stop: () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  assert.equal(running, true, 'aligned serverNow must prevent false lease expiry when local clock is ahead');
  assert.equal(startCalls.length, 1);

  const watchInterval = [...intervals.values()].find(i => i.delay === 3_000);
  assert.ok(watchInterval);

  // DNS noise alone or unresolved OS route (physicalSource: none) in safe_tunnel must NEVER trigger rebuilds
  currentDns = '8.8.8.8';
  watchInterval.fn();
  await new Promise(r => setImmediate(r));
  currentTopology = { ...currentTopology, physicalInterface: null, physicalIpv4: null, physicalSource: 'none' };
  watchInterval.fn();
  await new Promise(r => setImmediate(r));
  assert.equal([...timers.values()].some(t => t.delay === 800), false, 'DNS noise and physicalSource:none must suppress debounce rebuild');

  // Activating Clash TUN triggers one debounce reload
  currentTopology = {
    physicalInterface: '以太网',
    physicalIpv4: '192.168.1.4',
    physicalSource: 'os_route',
    thirdPartyTun: { detected: true, interfaces: ['Meta'], fakeIpDetected: true },
    systemProxy: { detected: true, endpoint: '127.0.0.1:7897', port: 7897, suspectedClash: true },
  };
  watchInterval.fn();
  await new Promise(r => setImmediate(r));
  const debounceEntry = [...timers.entries()].find(([, v]) => v.delay === 800);
  assert.ok(debounceEntry, 'thirdPartyTun activation in safe_tunnel must trigger rebuild');
  timers.delete(debounceEntry[0]);
  debounceEntry[1].fn();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(reloadCalls.length, 1);

  controller.stop();
});

test('shutdownAndReport awaits stopAndWait even when signed out', async () => {
  let stopAndWaitResolved = false;
  let running = true;
  const proxy = {
    isRunning: () => running,
    status: () => ({ state: running ? 'running' : 'stopped' }),
    startConfig: async () => { running = true; return { state: 'running' }; },
    reloadConfig: async () => ({ state: 'running' }),
    stop: () => { running = false; return { state: 'stopped' }; },
    stopAndWait: async () => {
      await new Promise(r => setTimeout(r, 30));
      running = false;
      stopAndWaitResolved = true;
      return { state: 'stopped' };
    },
  };
  const ctrl = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    resolveHostIps: async () => ['203.0.113.10'],
    auth: {
      snapshot: () => ({ status: 'signed_out' }),
      productionConfig: async () => ({}),
      sendTunnelHeartbeat: async () => ({ ok: true }),
    },
    proxy,
  });

  const out = await ctrl.shutdownAndReport({ timeoutMs: 200, stopTimeoutMs: 500 });
  assert.equal(out.reason, 'signed_out');
  assert.equal(stopAndWaitResolved, true, 'shutdownAndReport must await stopAndWait even when signed_out');
  assert.equal(running, false);
});

test('v1.56 §45.4 production controller requests multi_exit_v1 capabilities and notifies onExitPoolUpdated on start, renew, and stop', async () => {
  const seenCapArgs = [];
  const poolEvents = [];
  const samplePool = [
    {
      allocationId: '11111111-1111-4111-8111-111111111111',
      lineId: 'line-us-1',
      role: 'primary',
      priority: 1,
      isDefault: true,
      health: 'healthy',
      countryCode: 'US',
      regionLabel: 'US-West',
      timezone: 'America/Los_Angeles',
      locale: 'en-US',
      egressIpMasked: '203.0.113.*',
      outboundTag: 'noya-exit-1',
      localPort: 17901,
    },
    {
      allocationId: '22222222-2222-4222-8222-222222222222',
      lineId: 'line-jp-1',
      role: 'primary',
      priority: 2,
      isDefault: false,
      health: 'healthy',
      countryCode: 'JP',
      regionLabel: 'JP-Tokyo',
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
      egressIpMasked: '198.51.100.*',
      outboundTag: 'noya-exit-2',
      localPort: 17902,
    },
  ];
  let rev = 0;
  let running = false;
  const scheduled = [];
  const ctrl = createProductionProxyController({
    binary: 'bundled-sing-box',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
    resolveHostIps: async () => ['203.0.113.10'],
    schedule: (fn, delay) => {
      const entry = { fn, delay };
      scheduled.push(entry);
      return entry;
    },
    cancelSchedule: () => {},
    onExitPoolUpdated: (pool, meta) => {
      poolEvents.push({ pool, meta });
    },
    auth: {
      productionConfig: async (_transport, opts) => {
        seenCapArgs.push(opts?.capabilities ?? null);
        rev += 1;
        return {
          data_source: 'production',
          bindingRevision: `binding-${rev}`,
          configRevision: `cfg-${'a'.repeat(63)}${rev}`,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          exitPool: rev === 1 ? samplePool : samplePool.slice(0, 1).concat([{ ...samplePool[1], health: 'unhealthy' }]),
          config: {
            inbounds: [
              { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 17899 },
              { type: 'mixed', tag: 'mixed-exit-1', listen: '127.0.0.1', listen_port: 17901 },
              { type: 'mixed', tag: 'mixed-exit-2', listen: '127.0.0.1', listen_port: 17902 },
            ],
            outbounds: [
              { type: 'vless', tag: 'noya-device', server: 'edge.noyapi.cn', server_port: 443, uuid: '00000000-0000-4000-8000-000000000000' },
              { type: 'vless', tag: 'noya-exit-1', server: 'edge.noyapi.cn', server_port: 443, uuid: '11111111-1111-4111-8111-111111111111' },
              { type: 'vless', tag: 'noya-exit-2', server: 'edge.noyapi.cn', server_port: 443, uuid: '22222222-2222-4222-8222-222222222222' },
            ],
            route: {
              final: 'noya-device',
              rules: [
                { inbound: ['mixed-exit-1'], outbound: 'noya-exit-1' },
                { inbound: ['mixed-exit-2'], outbound: 'noya-exit-2' },
                { inbound: ['mixed-in'], outbound: 'noya-device' },
              ],
            },
          },
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async () => ({ state: 'running' }),
      stop: () => { running = false; return { state: 'stopped' }; },
      stopAndWait: async () => { running = false; return { state: 'stopped' }; },
    },
  });

  await ctrl.start();
  assert.deepEqual(seenCapArgs[0], ['multi_exit_v1']);
  assert.equal(poolEvents.length, 1);
  assert.equal(poolEvents[0].meta.isRenewal, false);
  assert.equal(poolEvents[0].pool.length, 2);

  // Trigger renewal timer -> fires onExitPoolUpdated with updated health & isRenewal: true
  await scheduled[0].fn();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(seenCapArgs[1], ['multi_exit_v1']);
  assert.equal(poolEvents.length >= 2, true);
  assert.equal(poolEvents[poolEvents.length - 1].meta.isRenewal, true);
  assert.equal(poolEvents[poolEvents.length - 1].pool[1].health, 'unhealthy');

  await ctrl.stopAndWait();
  assert.deepEqual(poolEvents[poolEvents.length - 1].pool, []);
  assert.equal(poolEvents[poolEvents.length - 1].meta.stopped, true);
});

test('v0.2.7 resolveBinary allows immediate start() and renew() after Defender quarantine restore without restarting app', async () => {
  let available = false;
  let running = false;
  const startedWith = [];
  const reloadedWith = [];
  const envelope = {
    data_source: 'production',
    config: { inbounds: [], outbounds: [] },
    expiresAt: '2026-12-30T00:00:00.000Z',
    bindingRevision: 'binding-restore-1',
    configRevision: 'cfg-' + 'a'.repeat(64),
  };

  const controller = createProductionProxyController({
    auth: { productionConfig: async () => envelope },
    binary: 'D:\\stale-temp\\sing-box.exe',
    resolveBinary: () => (available ? 'C:\\Users\\Demo\\AppData\\Roaming\\dingtu\\runtime\\sing-box\\win32-x64\\sing-box.exe' : ''),
    hasBinary: candidate => available && Boolean(candidate),
    configPath: 'runtime.json',
    loadTransport: () => ({ getConfig() {} }),
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async ({ binary }) => {
        startedWith.push(binary);
        running = true;
        return { state: 'running' };
      },
      reloadConfig: async ({ binary }) => {
        reloadedWith.push(binary);
        return { state: 'running' };
      },
      stop: () => {
        running = false;
        return { state: 'stopped' };
      },
    },
  });

  // Quarantined -> fails closed with PROXY_BINARY_UNAVAILABLE
  await assert.rejects(controller.start(), { code: 'PROXY_BINARY_UNAVAILABLE' });
  assert.equal(startedWith.length, 0);

  // User clicks Restore in Defender -> clicking Connect on SAME controller succeeds!
  available = true;
  const res = await controller.start();
  assert.equal(res.state, 'running');
  assert.deepEqual(startedWith, ['C:\\Users\\Demo\\AppData\\Roaming\\dingtu\\runtime\\sing-box\\win32-x64\\sing-box.exe']);
  assert.equal(reloadedWith.length, 0);
  controller.stop();
});

test('v1.60 §48 digest change triggers fast renew, degraded pool accelerates heartbeat 20s<->45s, and dead-slot probe triggers debounced emergency failover', async () => {
  const scheduledIntervals = [];
  const clearedIntervals = [];
  let timerSeq = 1;
  let clock = 1_700_000_000_000;
  let running = false;
  let degraded = false;
  let digest = '1'.repeat(64);
  let renewCalls = 0;
  const failoverCalls = [];
  const cfgPayload = () => ({
    data_source: 'production',
    config: {
      inbounds: [],
      outbounds: [{ tag: 'noya-device', type: 'vless', server: '203.0.113.10', server_port: 443 }],
    },
    expiresAt: new Date(clock + 600_000).toISOString(),
    bindingRevision: `binding-${renewCalls}`,
    configRevision: `cfg-${digest.slice(0, 8)}`,
    exitPoolDigest: digest,
  });

  const controller = createProductionProxyController({
    now: () => clock,
    heartbeatIntervalMs: 45_000,
    degradedHeartbeatIntervalMs: 20_000,
    hasDegradedExitProvider: () => degraded,
    emergencyFailoverCooldownMs: 30_000,
    fastRenewCooldownMs: 0,
    fastRenewWindowMs: 60_000,
    fastRenewMaxPerWindow: 10,
    watchdogIntervalMs: 0,
    originProbeIntervalMs: 0,
    networkWatchIntervalMs: 0,
    scheduleInterval: (fn, ms) => {
      const id = timerSeq++;
      scheduledIntervals.push({ id, fn, ms });
      return id;
    },
    cancelInterval: id => clearedIntervals.push(id),
    probeOriginTcp: async () => ({ ok: true, durationMs: 35 }),
    auth: {
      productionConfig: async () => {
        renewCalls += 1;
        return cfgPayload();
      },
      sendTunnelHeartbeat: async () => ({ ok: true, exitPoolDigest: digest }),
      getLastExitPoolDigest: () => digest,
      requestEmergencyExitFailover: async args => {
        failoverCalls.push(args);
        return { ok: true };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async () => ({ state: 'running' }),
      stop: () => { running = false; return { state: 'stopped' }; },
    },
    binary: 'sing-box.exe',
    configPath: 'runtime.json',
    hasBinary: () => true,
    loadTransport: () => ({ getConfig() {} }),
  });

  await controller.start();
  assert.equal(scheduledIntervals.at(-1).ms, 45_000);

  // Degraded exit accelerates heartbeat interval to 20_000ms; recovering restores 45_000ms
  degraded = true;
  controller.refreshHeartbeatCadence();
  assert.equal(scheduledIntervals.at(-1).ms, 20_000);
  degraded = false;
  controller.refreshHeartbeatCadence();
  assert.equal(scheduledIntervals.at(-1).ms, 45_000);

  // Changing X-Noya-Exit-Pool-Digest returned in heartbeat triggers fast renew
  const initialCalls = renewCalls;
  digest = '2'.repeat(64);
  await scheduledIntervals.at(-1).fn();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(renewCalls > initialCalls, 'heartbeat digest change must trigger fast renew');

  // 2 consecutive exit_probe_failed events call requestEmergencyExitFailover once (debounced across 30s)
  await controller.notifyExitProbeFailed({ errorCode: 'EXIT_PROBE_FAILED' });
  await controller.notifyExitProbeFailed({ errorCode: 'EXIT_PROBE_FAILED' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(failoverCalls.length, 1);
  assert.equal(failoverCalls[0].reason, 'upstream_eof_despite_tcp_ok');

  // Debounce blocks another failover within 30s, allows after >= 30s
  const second = await controller.requestEmergencyFailover({ failedAllocationId: null, reason: 'all_exits_unhealthy' });
  assert.equal(second.reason, 'cooldown');
  clock += 31_000;
  const third = await controller.requestEmergencyFailover({ failedAllocationId: null, reason: 'all_exits_unhealthy' });
  assert.equal(third.requested, true);
  assert.equal(failoverCalls.length, 2);
  assert.equal(failoverCalls[1].reason, 'all_exits_unhealthy');

  clock += 31_000;
  const fourth = await controller.requestEmergencyFailover({ failedAllocationId: null, reason: 'primary_unavailable' });
  assert.equal(fourth.requested, true);
  assert.equal(failoverCalls.at(-1).reason, 'primary_exit_unavailable');

  controller.stop();
});

test('v1.66 Fix-2: clears stale localConflictHint when real RTT > 10ms or tcpOk=false, fast-probes on single DATA_PLANE_UPSTREAM_REFUSED, and schedules 10s quick reprobe after 1st exit probe fail', async () => {
  const emergencyCalls = [];
  const promoteCalls = [];
  let running = false;
  let tcpProbeResult = { ok: false, durationMs: 12, errorCode: 'CONNECTION_REFUSED', errno: 'ECONNREFUSED' };
  let quickReprobeCount = 0;
  let clock = 5_000_000;

  const controller = createProductionProxyController({
    binary: '/usr/local/bin/sing-box',
    configPath: '/tmp/proxy-fix2.json',
    hasBinary: () => true,
    loadTransport: async () => ({}),
    now: () => clock,
    originProbeIntervalMs: 0,
    networkWatchIntervalMs: 0,
    heartbeatIntervalMs: 0,
    quickReprobeDelayMs: 35,
    probeOriginTcp: async () => tcpProbeResult,
    onQuickReprobeRequested: async () => {
      quickReprobeCount += 1;
      await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 32, errorCode: 'EXIT_PROBE_FAILED' });
    },
    auth: {
      requestEmergencyExitFailover: async input => {
        emergencyCalls.push(input);
        return { ok: true };
      },
      productionConfig: async () => ({
        data_source: 'production',
        requestId: 'req_fix2',
        configRevision: 'rev_fix2',
        expiresAt: new Date(clock + 600_000).toISOString(),
        config: {
          inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
          outbounds: [{ type: 'vless', tag: 'noya-device', server: '203.0.113.50', server_port: 28443, uuid: '11111111-1111-4111-8111-111111111111', flow: 'xtls-rprx-vision', tls: { enabled: true, server_name: 'edge.noyapi.cn' } }],
          route: { final: 'noya-device' },
        },
      }),
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => {
        running = true;
        return { state: 'running' };
      },
      reloadConfig: async input => {
        promoteCalls.push(input);
        return { state: 'running' };
      },
      stop: () => { running = false; return { state: 'stopped' }; },
      stopAndWait: async () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();

  // A) Single DATA_PLANE_UPSTREAM_REFUSED immediately probes TCP -> ECONNREFUSED -> triggers fast renew without waiting for 2nd stderr
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(promoteCalls.length, 1, 'Single DATA_PLANE_UPSTREAM_REFUSED must probe and fast-renew immediately on ECONNREFUSED');

  // B) Raise THIRD_PARTY_TUN_HIJACK conflict hint via TLS error + 1ms REQUEST_TIMEOUT (consecutiveExitProbeFailures === 1),
  // then receive real 30ms RTT -> clears hint synchronously & consecutiveExitProbeFailures === 2 unblocks emergency failover!
  clock += 35_000;
  tcpProbeResult = { ok: true, durationMs: 32, errorCode: null, errno: null };
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_TLS_ERROR' });
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 1, errorCode: 'REQUEST_TIMEOUT' });
  assert.deepEqual(controller.status().localConflictHint, { code: 'THIRD_PARTY_TUN_HIJACK', clientToOriginMs: 1 });
  assert.equal(emergencyCalls.length, 0);

  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 30, errorCode: 'EXIT_PROBE_FAILED' });
  assert.equal(controller.status().localConflictHint, undefined, 'clientToOriginMs > 10 must clear stale localConflictHint');
  assert.equal(emergencyCalls.length, 1, 'Clearing localConflictHint must unblock requestEmergencyExitFailover');
  await new Promise(r => setTimeout(r, 20));

  // C) Test 1st exit probe failure (after clean state) schedules quickReprobeDelayMs and auto-recovers within ~35ms
  controller.notifyExitProbeSucceeded();
  clock += 35_000;
  const firstCleanFail = await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 32, errorCode: 'EXIT_PROBE_FAILED' });
  assert.equal(firstCleanFail.triggered, false);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(quickReprobeCount, 1, '1st exit probe fail must schedule quick reprobe');
  assert.equal(emergencyCalls.length, 2, 'Quick reprobe 2nd failure must trigger emergency failover');

  // D) notifyExitProbeSucceeded before quickReprobeDelayMs cancels pending quick reprobe
  controller.notifyExitProbeSucceeded();
  clock += 35_000;
  await controller.notifyExitProbeFailed({ tcpOk: true, clientToOriginMs: 32, errorCode: 'EXIT_PROBE_FAILED' });
  controller.notifyExitProbeSucceeded();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(quickReprobeCount, 1, 'notifyExitProbeSucceeded must cancel pending quick reprobe');

  await controller.stopAndWait();
});

test('v1.69 ISP DPI reset burst rotates avoidEntryHosts and trips circuit breaker at threshold', async () => {
  let clock = 8_000_000;
  let running = false;
  const authCalls = [];
  const controller = createProductionProxyController({
    binary: '/usr/local/bin/sing-box',
    configPath: '/tmp/proxy-dpi.json',
    hasBinary: () => true,
    loadTransport: async () => ({}),
    now: () => clock,
    originProbeIntervalMs: 0,
    networkWatchIntervalMs: 0,
    heartbeatIntervalMs: 0,
    fastRenewCooldownMs: 0,
    dpiCircuitBreakerThreshold: 2,
    auth: {
      productionConfig: async (_t, opts = {}) => {
        authCalls.push(opts);
        return {
          data_source: 'production',
          requestId: 'req_dpi',
          configRevision: 'rev_dpi',
          expiresAt: new Date(clock + 600_000).toISOString(),
          config: {
            inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 17899 }],
            outbounds: [{ type: 'vless', tag: 'noya-device', server: '203.0.113.77', server_port: 443, uuid: '11111111-1111-4111-8111-111111111111', flow: '', tls: { enabled: true, server_name: 'cdnjs.cloudflare.com' } }],
            route: { final: 'noya-device' },
          },
        };
      },
    },
    proxy: {
      isRunning: () => running,
      status: () => ({ state: running ? 'running' : 'stopped' }),
      startConfig: async () => { running = true; return { state: 'running' }; },
      reloadConfig: async () => ({ state: 'running' }),
      stop: () => { running = false; return { state: 'stopped' }; },
      stopAndWait: async () => { running = false; return { state: 'stopped' }; },
    },
  });

  await controller.start();
  // First burst (2 RESET errors within 5s) -> rotates avoidEntryHosts & triggers fast renew
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_RESET' });
  clock += 500;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_RESET' });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(authCalls.length >= 2, 'DPI reset burst should trigger fast renew');
  assert.deepEqual(authCalls.at(-1).avoidEntryHosts, ['203.0.113.77']);
  assert.equal(controller.status().ispDpiResetDetected, undefined);

  // Second burst -> trips circuit breaker and surfaces ispDpiResetDetected
  clock += 10_000;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_RESET' });
  clock += 500;
  controller.notifyDataPlaneError({ source: 'backend_stderr', errorCode: 'DATA_PLANE_UPSTREAM_RESET' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(controller.status().ispDpiResetDetected, true);
  assert.equal(controller.status().lastErrorCode, 'ISP_TLS_HANDSHAKE_RESET');
  await controller.stopAndWait();
});
