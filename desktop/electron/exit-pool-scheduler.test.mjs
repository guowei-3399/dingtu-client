import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANTI_FLAP_LOCK_MS,
  DENSITY_WARN_THRESHOLD,
  FAILURE_THRESHOLD,
  FAILURE_WINDOW_MS,
  RECOVERY_PROBES_REQUIRED,
  createExitPoolScheduler,
  createMultiExitFailoverCoordinator,
  isTransportExitFailure,
  normalizeProviderFamily,
} from './exit-pool-scheduler.mjs';
import { normalizeExitGeoContext } from './safe-environment.mjs';

const ALLOC_P1 = '11111111-1111-4111-8111-111111111101';
const ALLOC_P2 = '11111111-1111-4111-8111-111111111102';
const ALLOC_S1 = '22222222-2222-4222-8222-222222222201';
const ALLOC_S2 = '22222222-2222-4222-8222-222222222202';

function makePool({ p1Health = 'healthy', p2Health = 'healthy', s1Health = 'healthy', s2Health = 'healthy', includeS2 = false, includeP1 = true } = {}) {
  const items = [];
  if (includeP1) {
    items.push({
      allocationId: ALLOC_P1,
      lineId: 'line-us-1',
      role: 'primary',
      priority: 1,
      isDefault: true,
      health: p1Health,
      countryCode: 'US',
      regionLabel: 'Los Angeles',
      timezone: 'America/Los_Angeles',
      locale: 'en-US',
      egressIpMasked: '203.0.113.*',
      outboundTag: 'noya-exit-1',
      localPort: 17901,
    });
  }
  items.push({
    allocationId: ALLOC_P2,
    lineId: 'line-jp-1',
    role: 'primary',
    priority: 2,
    isDefault: false,
    health: p2Health,
    countryCode: 'JP',
    regionLabel: 'Tokyo',
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    egressIpMasked: '198.51.100.*',
    outboundTag: 'noya-exit-2',
    localPort: 17902,
  });
  items.push({
    allocationId: ALLOC_S1,
    lineId: 'line-sb-1',
    role: 'standby',
    priority: 10,
    isDefault: false,
    health: s1Health,
    countryCode: 'JP',
    regionLabel: 'Osaka',
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    egressIpMasked: '192.0.2.*',
    outboundTag: 'noya-exit-3',
    localPort: 17903,
  });
  if (includeS2) {
    items.push({
      allocationId: ALLOC_S2,
      lineId: 'line-sb-2',
      role: 'standby',
      priority: 20,
      isDefault: false,
      health: s2Health,
      countryCode: 'US',
      regionLabel: 'Los Angeles',
      timezone: 'America/Los_Angeles',
      locale: 'en-US',
      egressIpMasked: '203.0.114.*',
      outboundTag: 'noya-exit-4',
      localPort: 17904,
    });
  }
  return items;
}

test('normalizeProviderFamily groups quota/risk isolation families deterministically', () => {
  assert.equal(normalizeProviderFamily('antigravity'), 'google');
  assert.equal(normalizeProviderFamily('gemini-cli'), 'google');
  assert.equal(normalizeProviderFamily('google'), 'google');
  assert.equal(normalizeProviderFamily('codex'), 'openai');
  assert.equal(normalizeProviderFamily('chatgpt'), 'openai');
  assert.equal(normalizeProviderFamily('claude'), 'anthropic');
  assert.equal(normalizeProviderFamily('claude-code'), 'anthropic');
  assert.equal(normalizeProviderFamily('Cursor'), 'cursor');
});

test('isTransportExitFailure isolates transport failures from HTTP 400/401/403/404/429 and model 503', () => {
  assert.equal(isTransportExitFailure(Object.assign(new Error('HTTP 401'), { status: 401 })), false);
  assert.equal(isTransportExitFailure(Object.assign(new Error('HTTP 403'), { status: 403, code: 'VALIDATION_REQUIRED' })), false);
  assert.equal(isTransportExitFailure(Object.assign(new Error('Too Many Requests'), { status: 429 })), false);
  assert.equal(isTransportExitFailure(Object.assign(new Error('Model capacity exhausted'), { status: 503 })), false);
  assert.equal(isTransportExitFailure(Object.assign(new Error('Auth failed'), { status: 400, code: 'INVALID_GRANT' })), false);

  assert.equal(isTransportExitFailure(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
  assert.equal(isTransportExitFailure(Object.assign(new Error('timed out'), { code: 'REQUEST_TIMEOUT' })), true);
  assert.equal(isTransportExitFailure(Object.assign(new Error('relay refused'), { code: 'LOOPBACK_RELAY_REFUSED' })), true);
  assert.equal(isTransportExitFailure(Object.assign(new Error('upstream eof'), { code: 'DATA_PLANE_UPSTREAM_EOF' })), true);
  assert.equal(isTransportExitFailure(Object.assign(new Error('CONNECT 503'), { status: 503, isProxyConnect: true })), true);
});

test('sticky primary allocation distributes same provider family by min count, isolates standby, warns at >=3, and enforces optional cap', () => {
  let clock = 1_700_000_000_000;
  const scheduler = createExitPoolScheduler({ now: () => clock });
  scheduler.updateExitPool(makePool(), { bindingRevision: 'binding-1', configRevision: 'cfg-1' });

  const accounts = [];
  for (let i = 1; i <= 6; i += 1) {
    const pick = scheduler.selectPrimaryForNewAccount({
      provider: i % 2 === 0 ? 'gemini-cli' : 'antigravity',
      accounts,
      strictExitDensityCap: true,
    });
    assert.equal(pick.exit.role, 'primary', 'never allocate standby during normal balancing');
    const expectedId = i % 2 === 1 ? ALLOC_P1 : ALLOC_P2;
    assert.equal(pick.exit.allocationId, expectedId);
    accounts.push({ id: `g${i}`, provider: 'antigravity', boundAllocationId: pick.exit.allocationId });
  }

  // Different provider family (codex -> openai) should see 0 existing openai bindings on p1
  const codexPick = scheduler.selectPrimaryForNewAccount({
    provider: 'codex',
    accounts,
    strictExitDensityCap: true,
  });
  assert.equal(codexPick.exit.allocationId, ALLOC_P1);

  // 7th Google account exceeds 3 per exit on every primary: warns when cap=false, throws when cap=true
  const warnPick = scheduler.selectPrimaryForNewAccount({
    provider: 'antigravity',
    accounts,
    strictExitDensityCap: false,
  });
  assert.equal(warnPick.densityWarning, true);
  assert.equal(warnPick.familyCount, DENSITY_WARN_THRESHOLD);

  assert.throws(
    () => scheduler.selectPrimaryForNewAccount({
      provider: 'antigravity',
      accounts,
      strictExitDensityCap: true,
    }),
    { code: 'EXIT_DENSITY_CAP_REACHED' },
  );

  // route resolution verifies sticky per-account port & geo + >=3 densityWarning badge
  const routeG1 = scheduler.resolveAccountExitRoute({ account: accounts[0], accounts });
  assert.equal(routeG1.mode, 'multi_exit');
  assert.equal(routeG1.proxyUrl, 'http://127.0.0.1:17901');
  assert.equal(routeG1.exitGeo.countryCode, 'US');
  assert.equal(routeG1.exitGeo.timezone, 'America/Los_Angeles');
  assert.equal(routeG1.densityWarning, true);

  const routeG2 = scheduler.resolveAccountExitRoute({ account: accounts[1], accounts });
  assert.equal(routeG2.proxyUrl, 'http://127.0.0.1:17902');
  assert.equal(routeG2.exitGeo.countryCode, 'JP');
});

test('60s x 3 transport failures fail over to region-matched standby, pin 10m anti-flap, and require 2 recovery probes', () => {
  let clock = 1_700_000_000_000;
  const scheduler = createExitPoolScheduler({ now: () => clock });
  scheduler.updateExitPool(makePool({ includeS2: true }), { bindingRevision: 'binding-1' });
  const acct = { id: 'main', provider: 'antigravity', boundAllocationId: ALLOC_P1 };

  // Non-transport errors never trip failover
  for (let i = 0; i < 5; i += 1) {
    const r = scheduler.recordTransportResult(ALLOC_P1, {
      ok: false,
      error: Object.assign(new Error('429'), { status: 429 }),
    });
    assert.equal(r.failoverTriggered, false);
  }

  // Two transport errors, then >60s passes -> window slides cleanly
  assert.equal(scheduler.recordTransportResult(ALLOC_P1, {
    ok: false,
    error: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  }).failoverTriggered, false);
  assert.equal(scheduler.recordTransportResult(ALLOC_P1, {
    ok: false,
    error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
  }).failoverTriggered, false);
  clock += FAILURE_WINDOW_MS + 1000;
  assert.equal(scheduler.recordTransportResult(ALLOC_P1, {
    ok: false,
    error: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  }).failureCount, 1);

  // Two more within 60s -> reaches 3 -> triggers failover to same-country/region standby ALLOC_S2
  clock += 5000;
  assert.equal(scheduler.recordTransportResult(ALLOC_P1, {
    ok: false,
    error: Object.assign(new Error('eof'), { code: 'DATA_PLANE_UPSTREAM_EOF' }),
  }).failoverTriggered, false);
  clock += 5000;
  const trip = scheduler.recordTransportResult(ALLOC_P1, {
    ok: false,
    error: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
  });
  assert.equal(trip.failoverTriggered, true);
  assert.equal(trip.failureCount, FAILURE_THRESHOLD);

  const failedRoute = scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] });
  assert.equal(failedRoute.failoverActive, true);
  assert.equal(failedRoute.activeAllocationId, ALLOC_S2);
  assert.equal(failedRoute.proxyUrl, 'http://127.0.0.1:17904');
  assert.equal(failedRoute.exitGeo.countryCode, 'US');

  // Inside 10-minute anti-flap lock -> recovery probes keep standby pinned
  clock += ANTI_FLAP_LOCK_MS - 10_000;
  const lockedProbe = scheduler.recordRecoveryProbe(ALLOC_P1, true);
  assert.equal(lockedProbe.recovered, false);
  assert.equal(lockedProbe.reason, 'anti_flap_locked');

  // Past 10-minute lock, server unhealthy still blocks recovery
  clock += 15_000;
  scheduler.updateExitPool(makePool({ p1Health: 'unhealthy', includeS2: true }));
  const unhealthyProbe = scheduler.recordRecoveryProbe(ALLOC_P1, true);
  assert.equal(unhealthyProbe.recovered, false);
  assert.equal(unhealthyProbe.reason, 'server_not_healthy');

  // Server healthy -> probe 1 passes, probe false resets, then 2 consecutive passes switch back smoothly
  scheduler.updateExitPool(makePool({ p1Health: 'healthy', includeS2: true }));
  assert.equal(scheduler.recordRecoveryProbe(ALLOC_P1, true).recovered, false);
  assert.equal(scheduler.recordRecoveryProbe(ALLOC_P1, false).recoveryProbes, 0);
  assert.equal(scheduler.recordRecoveryProbe(ALLOC_P1, true).recoveryProbes, 1);
  const done = scheduler.recordRecoveryProbe(ALLOC_P1, true);
  assert.equal(done.recovered, true);
  assert.equal(done.recoveryProbes, RECOVERY_PROBES_REQUIRED);

  const recoveredRoute = scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] });
  assert.equal(recoveredRoute.failoverActive, false);
  assert.equal(recoveredRoute.activeAllocationId, ALLOC_P1);
  assert.equal(recoveredRoute.proxyUrl, 'http://127.0.0.1:17901');
});

test('v1.60 §48.1 3-tier continuity failover: standby (Tier 1) -> healthy sibling primary (Tier 2) -> fails closed & notifies (Tier 3)', () => {
  const clock = 1_700_000_000_000;
  const unavailableEvents = [];
  const scheduler = createExitPoolScheduler({
    now: () => clock,
    onAllExitsUnavailable: info => unavailableEvents.push(info),
  });
  const acct = { id: 'main', provider: 'codex', boundAllocationId: ALLOC_P1 };

  // P1 unhealthy + S1 unhealthy, P2 is healthy primary -> Tier 2 routes onto sibling healthy primary P2
  scheduler.updateExitPool(makePool({ p1Health: 'unhealthy', p2Health: 'healthy', s1Health: 'unhealthy' }));
  const tier2Route = scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] });
  assert.equal(tier2Route.failoverActive, true);
  assert.equal(tier2Route.activeAllocationId, ALLOC_P2);
  assert.equal(tier2Route.failoverRole, 'primary');
  assert.equal(tier2Route.proxyUrl, 'http://127.0.0.1:17902');
  assert.equal(unavailableEvents.length, 0);

  // Manual binding rejects standby and allows only primaries
  assert.throws(
    () => scheduler.validateManualPrimaryBinding({ targetAllocationId: ALLOC_S1, provider: 'codex', accounts: [acct] }),
    { code: 'EXIT_BINDING_INVALID' },
  );

  // Primary disappears completely from pool while S1 becomes healthy -> Tier 1 standby takes over cleanly
  scheduler.updateExitPool(makePool({ includeP1: false, p2Health: 'healthy', s1Health: 'healthy' }));
  const sbRoute = scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] });
  assert.equal(sbRoute.failoverActive, true);
  assert.equal(sbRoute.activeAllocationId, ALLOC_S1);
  assert.equal(sbRoute.failoverRole, 'standby');
  assert.equal(sbRoute.proxyUrl, 'http://127.0.0.1:17903');
  assert.notEqual(sbRoute.activeAllocationId, ALLOC_P2);

  // All primaries & standbys unhealthy -> Tier 3 fires onAllExitsUnavailable & throws PRIMARY_EXIT_UNAVAILABLE
  scheduler.updateExitPool(makePool({ p1Health: 'unhealthy', p2Health: 'unhealthy', s1Health: 'unhealthy' }));
  assert.throws(
    () => scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] }),
    { code: 'PRIMARY_EXIT_UNAVAILABLE' },
  );
  assert.ok(unavailableEvents.length >= 1);
  assert.equal(unavailableEvents.some(e => e.reason === 'all_exits_unavailable'), false);

  const status = scheduler.getPoolStatus({ accounts: [acct] });
  assert.equal(status.mode, 'multi_exit');
  assert.equal(status.standbyActive, false);
});

test('v1.57 createMultiExitFailoverCoordinator triggers failover on 3x data-plane errors (tagged & probed) and syncs setSlotFailoverOverrides', async () => {
  let clock = 1_700_000_000_000;
  const overrideCalls = [];
  let probeResults = { 'noya-exit-1': { ok: false, reason: 'socks_rep_5' }, 'noya-exit-2': { ok: true, reason: 'ok' } };
  let scheduler = null;

  const mockProxy = {
    hasActiveRelay: () => true,
    status: () => ({ state: 'running' }),
    setSlotFailoverOverrides: overrides => {
      overrideCalls.push(overrides ? { ...overrides } : null);
    },
    probeBackendSlot: async tag => probeResults[tag] || { ok: false, reason: 'slot_unavailable' },
  };

  const coordinator = createMultiExitFailoverCoordinator({
    exitPoolScheduler: () => scheduler,
    localProxy: () => mockProxy,
    now: () => clock,
    cooldownMs: 5_000,
    probeTimeoutMs: 2_000,
  });

  scheduler = createExitPoolScheduler({
    now: () => clock,
    onStateChange: () => {
      coordinator.syncRelayFailoverOverrides();
    },
  });
  scheduler.updateExitPool(makePool({ includeS2: true }));
  coordinator.syncRelayFailoverOverrides();
  assert.deepEqual(overrideCalls.at(-1), {});

  // 1. Tagged (matched) data-plane errors: burst within 5s is throttled; 3 failures spaced >=5s trigger failover & setSlotFailoverOverrides
  await coordinator.handleDataPlaneError({ outboundTag: 'noya-exit-1', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });
  await coordinator.handleDataPlaneError({ outboundTag: 'noya-exit-1', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' }); // throttled
  assert.equal(scheduler.getPoolStatus().exits.find(x => x.allocationId === ALLOC_P1).failoverState.active, false);

  clock += 5_000;
  await coordinator.handleDataPlaneError({ outboundTag: 'noya-exit-1', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });
  assert.equal(scheduler.getPoolStatus().exits.find(x => x.allocationId === ALLOC_P1).failoverState.active, false);

  clock += 5_000;
  await coordinator.handleDataPlaneError({ outboundTag: 'noya-exit-1', errorCode: 'DATA_PLANE_UPSTREAM_REFUSED' });

  const trippedStatus = scheduler.getPoolStatus();
  const p1 = trippedStatus.exits.find(x => x.allocationId === ALLOC_P1);
  assert.equal(p1.failoverState.active, true);
  assert.equal(p1.failoverState.standbyAllocationId, ALLOC_S2);
  assert.deepEqual(overrideCalls.at(-1), {
    'noya-exit-1': 'noya-exit-4',
    'noya-device': 'noya-exit-4',
  });

  // 2. Post-anti-flap recovery probes (x2 ok) restore primary and clear slot overrides
  clock += ANTI_FLAP_LOCK_MS + 1_000;
  probeResults['noya-exit-1'] = { ok: true, reason: 'ok' };
  await coordinator.runRecoveryTick();
  assert.equal(scheduler.getPoolStatus().exits.find(x => x.allocationId === ALLOC_P1).failoverState.active, true);
  await coordinator.runRecoveryTick();
  assert.equal(scheduler.getPoolStatus().exits.find(x => x.allocationId === ALLOC_P1).failoverState.active, false);
  assert.deepEqual(overrideCalls.at(-1), {});

  // 3. Untagged data-plane errors probeBackendSlot across active primaries -> P2 stays healthy, P1 trips after 3x failures
  probeResults['noya-exit-1'] = { ok: false, reason: 'socks_rep_1' };
  for (let i = 0; i < 3; i += 1) {
    clock += 6_000;
    await coordinator.handleDataPlaneError({ errorCode: 'DATA_PLANE_UPSTREAM_EOF' });
  }
  const probeTripped = scheduler.getPoolStatus();
  assert.equal(probeTripped.exits.find(x => x.allocationId === ALLOC_P1).failoverState.active, true);
  assert.equal(probeTripped.exits.find(x => x.allocationId === ALLOC_P2).failoverState.active, false);
  assert.deepEqual(overrideCalls.at(-1), {
    'noya-exit-1': 'noya-exit-4',
    'noya-device': 'noya-exit-4',
  });
});

test('exit-pool-scheduler keeps exitGeo strictly within normalizeExitGeoContext allowlist while exposing egressRelayRegion on outer route', () => {
  const scheduler = createExitPoolScheduler();
  scheduler.updateExitPool([
      {
        allocationId: ALLOC_P1,
        lineId: 'line-us-1',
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
        egressRelayRegion: 'us-west-relay',
        health: 'healthy',
      },
      {
        allocationId: ALLOC_S1,
        lineId: 'line-jp-s1',
        outboundTag: 'noya-exit-2',
        localPort: 17902,
        role: 'standby',
        isDefault: false,
        priority: 2,
        countryCode: 'JP',
        regionLabel: 'JP-Tokyo',
        timezone: 'Asia/Tokyo',
        locale: 'ja-JP',
        egressIpMasked: '198.51.100.*',
        egressRelayRegion: 'jp-relay',
        health: 'healthy',
      },
    ], {
    bindingRevision: 1,
    configRevision: 'cfg-geo-1',
    stopped: false,
  });

  const primaryRoute = scheduler.resolveAccountExitRoute({
    provider: 'codex-desktop',
    account: { id: 'cx-1', boundAllocationId: ALLOC_P1 },
  });
  assert.deepEqual(Object.keys(primaryRoute.exitGeo).sort(), ['countryCode', 'locale', 'regionLabel', 'timezone']);
  assert.equal(primaryRoute.egressRelayRegion, 'us-west-relay');
  assert.doesNotThrow(() => normalizeExitGeoContext(primaryRoute.exitGeo));

  for (let i = 0; i < 3; i += 1) {
    scheduler.recordTransportResult(ALLOC_P1, { ok: false, error: { code: 'ECONNRESET' } });
  }
  const failoverRoute = scheduler.resolveAccountExitRoute({
    provider: 'codex-desktop',
    account: { id: 'cx-1', boundAllocationId: ALLOC_P1 },
  });
  assert.equal(failoverRoute.failoverActive, true);
  assert.deepEqual(Object.keys(failoverRoute.exitGeo).sort(), ['countryCode', 'locale', 'regionLabel', 'timezone']);
  assert.equal(failoverRoute.egressRelayRegion, 'jp-relay');
  assert.doesNotThrow(() => normalizeExitGeoContext(failoverRoute.exitGeo));
});

test('v1.60 §48 updateExitPool immediately unlocks server_unhealthy/primary_removed failovers on healthy and exposes hasDegradedOrFailoverExit', () => {
  const clock = 1_700_000_000_000;
  const scheduler = createExitPoolScheduler({ now: () => clock });
  const acct = { id: 'main', provider: 'antigravity', boundAllocationId: ALLOC_P1 };

  scheduler.updateExitPool(makePool({ p1Health: 'unhealthy', p2Health: 'healthy', s1Health: 'healthy' }));
  assert.equal(scheduler.hasDegradedOrFailoverExit(), true);
  assert.equal(scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] }).failoverActive, true);

  // Immediately unlocks without waiting 10m lock or 2 probes when server_unhealthy recovers
  scheduler.updateExitPool(makePool({ p1Health: 'healthy', p2Health: 'healthy', s1Health: 'healthy' }));
  assert.equal(scheduler.hasDegradedOrFailoverExit(), false);
  const restored = scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] });
  assert.equal(restored.failoverActive, false);
  assert.equal(restored.activeAllocationId, ALLOC_P1);

  // primary_removed failover also unlocks immediately when re-added healthy
  scheduler.updateExitPool(makePool({ includeP1: false, p2Health: 'healthy', s1Health: 'healthy' }));
  assert.equal(scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] }).failoverActive, true);
  scheduler.updateExitPool(makePool({ includeP1: true, p1Health: 'healthy', p2Health: 'healthy', s1Health: 'healthy' }));
  assert.equal(scheduler.resolveAccountExitRoute({ account: acct, accounts: [acct] }).failoverActive, false);
  assert.equal(scheduler.hasDegradedOrFailoverExit(), false);
});
