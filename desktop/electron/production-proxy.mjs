import { Resolver, lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { getServerAlignedNow } from './control-client.mjs';
import { computeNetworkTopologyFingerprint } from './host-network-topology.mjs';
import { resolvePhysicalHostDns } from './safe-environment.mjs';
import { measureTcpConnectMs } from './telemetry-sync.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const allowedErrors = new Set([
  'ACCOUNT_DISABLED', 'DEVICE_LIMIT_REACHED', 'DEVICE_LIMIT_NOT_CONFIGURED',
  'IDENTITY_UNAVAILABLE', 'SESSION_INVALID', 'REFRESH_REPLAY', 'AUTH_REQUIRED',
  'CONFIG_AUTHORIZATION_INVALID', 'SUBSCRIPTION_DISABLED', 'TRAFFIC_QUOTA_EXHAUSTED', 'INSUFFICIENT_SCOPE',
  'PRODUCTION_MAPPING_NOT_READY', 'BRIDGE_UNAVAILABLE', 'PRODUCTION_LEASE_UNAVAILABLE',
  'PROXY_CONFIG_INVALID', 'PROXY_CONFIG_UNAVAILABLE', 'PROXY_CONFIG_WRITE_FAILED',
  'PROXY_START_CANCELLED', 'PROXY_PORT_IN_USE', 'PROXY_START_FAILED', 'PROXY_START_PENDING',
  'PROXY_DNS_ERROR', 'PROXY_ACCESS_DENIED', 'PROXY_ROUTE_ERROR',
  'PROXY_SPAWN_ERROR', 'PROXY_LISTEN_TIMEOUT', 'PROXY_FRONTEND_EXITED',
  'NETWORK_ERROR', 'REQUEST_TIMEOUT',
  'THIRD_PARTY_TUN_CONFLICT',
]);
const fatalRenewalErrors = new Set([
  'ACCOUNT_DISABLED', 'DEVICE_LIMIT_REACHED', 'DEVICE_LIMIT_NOT_CONFIGURED',
  'IDENTITY_UNAVAILABLE', 'SESSION_INVALID', 'REFRESH_REPLAY', 'REFRESH_INVALID', 'AUTH_REQUIRED',
  'SUBSCRIPTION_DISABLED', 'TRAFFIC_QUOTA_EXHAUSTED', 'INSUFFICIENT_SCOPE',
  'PROXY_BINARY_UNAVAILABLE', 'PROXY_CONFIG_INVALID', 'PROXY_CONFIG_WRITE_FAILED',
  'PROXY_CONTROL_FAILED',
  'THIRD_PARTY_TUN_CONFLICT',
]);

/**
 * Reject Clash / Dingtu Fake-IP (198.18.0.0/15), loopback, link-local, CGNAT, and RFC1918
 * private addresses so host lookups never cache a fake or local IP for public domains.
 */
export function isSafeBootstrapHostIp(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const fam = isIP(clean);
  if (fam === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (fam === 6) {
    if (clean === '::' || clean === '::1') return false;
    if (clean.startsWith('::ffff:')) {
      return isSafeBootstrapHostIp(clean.slice('::ffff:'.length));
    }
    if (/^fe[89ab][0-9a-f]:/i.test(clean)) return false;
    if (/^f[cd][0-9a-f]{2}:/i.test(clean)) return false;
    if (clean.startsWith('ff')) return false;
    return true;
  }
  return false;
}

export async function defaultResolveHostIps(host, {
  lookupImpl = lookup,
  resolvePhysicalDns = () => resolvePhysicalHostDns(),
  createResolver = () => new Resolver({ timeout: 4000, tries: 1 }),
} = {}) {
  if (typeof host !== 'string' || !host.trim()) return [];
  const clean = host.trim().replace(/^\[|\]$/g, '');
  if (isIP(clean) !== 0) return [clean];
  const pickPublic = list => [...new Set(
    (Array.isArray(list) ? list : [])
      .map(item => (typeof item === 'string' ? item : item?.address))
      .filter(ip => isSafeBootstrapHostIp(ip)),
  )].sort();

  try {
    const v4 = await lookupImpl(clean, { family: 4, all: true });
    const safeV4 = pickPublic(v4);
    if (safeV4.length > 0) return safeV4;
  } catch {}

  try {
    const physicalDns = typeof resolvePhysicalDns === 'function' ? resolvePhysicalDns() : resolvePhysicalHostDns();
    if (typeof physicalDns === 'string' && physicalDns.trim()) {
      const resolver = createResolver();
      resolver.setServers([physicalDns.trim()]);
      try {
        const directV4 = await resolver.resolve4(clean);
        const safeDirectV4 = pickPublic(directV4);
        if (safeDirectV4.length > 0) return safeDirectV4;
      } catch {}
      try {
        const directV6 = await resolver.resolve6(clean);
        const safeDirectV6 = pickPublic(directV6);
        if (safeDirectV6.length > 0) return safeDirectV6;
      } catch {}
    }
  } catch {}

  try {
    const all = await lookupImpl(clean, { all: true });
    const safeAll = pickPublic(all);
    if (safeAll.length > 0) return safeAll;
  } catch {}
  return [];
}

export function computeRenewalDelayMs(ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 1_500) return 500;
  const leadMs = Math.min(90_000, Math.floor(ttlMs * 0.3));
  const candidate = Math.max(ttlMs - leadMs, 3_000);
  return Math.min(candidate, Math.max(500, ttlMs - 1_000));
}

// This controller lives in the main process. It never accepts renderer options
// or chooses an exit. loadTransport reads the reviewed release trust asset.
export function createProductionProxyController({
  auth, proxy, binary, resolveBinary = null, configPath, hasBinary, loadTransport,
  closeBrowsers = () => {}, onAudit = () => {},
  onTelemetryEvent = null,
  onLatencySample = null,
  onOriginResolved = null,
  onBindingChanged = null,
  onExitPoolUpdated = null,
  onQuickReprobeRequested = null,
  environmentModeProvider = () => 'safe_tunnel',
  resolveHostIps = defaultResolveHostIps,
  resolvePhysicalDns = () => resolvePhysicalHostDns(),
  probeNetworkTopology = null,
  now = Date.now, serverNow = null, schedule = setTimeout, cancelSchedule = clearTimeout,
  scheduleInterval = setInterval, cancelInterval = clearInterval, watchdogIntervalMs = 15_000,
  preRefreshAccessMs = 180_000, retryDelayMs = 3_000, retryBackoffMs = null, minRetryRemainingMs = 5_000,
  probeOriginTcp = measureTcpConnectMs,
  originProbeIntervalMs = 25_000,
  originProbeTimeoutMs = 1_500,
  quickReprobeDelayMs = 10_000,
  fastRenewCooldownMs = 20_000,
  fastRenewWindowMs = 120_000,
  fastRenewMaxPerWindow = 2,
  recentEofWindowMs = 30_000,
  localTunSpoofMaxTcpMs = 10,
  stderrBurstWindowMs = 5_000,
  stderrBurstThreshold = 2,
  heartbeatIntervalMs = 45_000,
  degradedHeartbeatIntervalMs = 20_000,
  hasDegradedExitProvider = () => false,
  pinnedExitAllocationIdsProvider = null,
  bindingSnapshotProvider = null,
  emergencyFailoverCooldownMs = 30_000,
  heartbeatDebounceMs = 0,
  shutdownHeartbeatTimeoutMs = 800,
  networkWatchIntervalMs = 3_000,
  dpiAvoidEntryTtlMs = 10 * 60 * 1000,
  dpiAvoidEntryMax = 4,
  dpiCircuitBreakerWindowMs = 3 * 60 * 1000,
  dpiCircuitBreakerThreshold = 3,
  networkChangeDebounceMs = 800,
  topologyRenewBackoffMs = [10_000, 30_000, 60_000, 120_000],
} = {}) {
  if (typeof auth?.productionConfig !== 'function' || typeof proxy?.startConfig !== 'function'
      || typeof proxy?.stop !== 'function' || typeof proxy?.status !== 'function'
      || typeof proxy?.isRunning !== 'function' || typeof hasBinary !== 'function'
      || typeof loadTransport !== 'function' || typeof binary !== 'string' || typeof configPath !== 'string'
      || (resolveBinary !== null && typeof resolveBinary !== 'function')) {
    throw fail('CONFIGURATION_INVALID', '连接控制配置无效。');
  }
  const resolveActiveBinary = () => {
    if (typeof resolveBinary === 'function') {
      try {
        const candidate = resolveBinary();
        return typeof candidate === 'string' ? candidate : '';
      } catch {
        return '';
      }
    }
    return binary;
  };
  const backoffSteps = Array.isArray(retryBackoffMs) && retryBackoffMs.length > 0 && retryBackoffMs.every(n => Number.isFinite(n) && n >= 50)
    ? retryBackoffMs.map(n => Math.round(n))
    : (Number.isFinite(retryDelayMs) && retryDelayMs !== 3_000 && retryDelayMs >= 50
      ? [Math.round(retryDelayMs), Math.round(retryDelayMs * 5 / 3), Math.round(retryDelayMs * 8 / 3)]
      : [3_000, 5_000, 8_000]);
  let epoch = 0;
  let pending = false;
  let renewing = false;
  let resumeReconnecting = false;
  let lastLeaseExpiredStopAtMs = null;
  let queuedImmediateRenew = false;
  const topologyBackoffSteps = Array.isArray(topologyRenewBackoffMs)
    && topologyRenewBackoffMs.length > 0
    && topologyRenewBackoffMs.every(n => Number.isFinite(n) && n >= 50)
    ? topologyRenewBackoffMs.map(n => Math.round(n))
    : [10_000, 30_000, 60_000, 120_000];
  let queuedForceNewBackend = false;
  let queuedTopologyFingerprint = null;
  let lastAttemptedTopologyFingerprint = null;
  let topologyRenewFailureCount = 0;
  let topologyRenewBlockedUntilMs = 0;
  let fastRenewDeferredTimer = null;
  let emergencyFailoverDeferredTimer = null;
  let renewTimer = null;
  let hardDeadlineTimer = null;
  let watchdogTimer = null;
  let originProbeTimer = null;
  let fastReprobeTimer = null;
  let originProbeInFlight = false;
  let pendingStderrBurstWhileProbing = false;
  let networkWatchTimer = null;
  let networkChangeDebounceTimer = null;
  let networkProbeInFlight = false;
  let activeTopologyFingerprint = null;
  let pendingTopologyFingerprint = null;
  let heartbeatTimer = null;
  let heartbeatDebounceTimer = null;
  let heartbeatInFlight = null;
  let queuedHeartbeat = null;
  let lastReportedHeartbeatKey = null;
  let currentConfigRevision = null;
  let currentBindingRevision = null;
  let lastObservedExitPoolDigest = null;
  let activeHeartbeatIntervalMs = null;
  let lastEmergencyFailoverAtMs = Number.NEGATIVE_INFINITY;
  let emergencyFailoverInFlight = null;
  let activeEnvironmentMode = null;
  let shuttingDown = false;
  let suppressHeartbeatDuringStop = false;
  let currentExpiresAtMs = null;
  let renewAtMs = null;
  let activeOriginInfo = null;
  let consecutiveRenewalFailures = 0;
  let consecutiveOriginTcpTimeouts = 0;
  let consecutiveExitProbeFailures = 0;
  let consecutiveHijackProbeFailures = 0;
  let localConflictHint = null;
  let lastDataPlaneEofAt = null;
  let lastHijackDataPlaneErrAt = null;
  let consecutiveEofBursts = 0;
  let lastEofBurstAt = null;
  let lastFastRenewAtMs = 0;
  let lastDataPlaneResetAt = null;
  let consecutiveResetBursts = 0;
  let lastResetBurstAt = null;
  let lastDpiHitOrigin = null;
  let ispDpiResetDetected = false;
  let dpiCircuitBreakerActive = false;
  const avoidedEntryHosts = [];
  const dpiResetHitTimestamps = [];
  const DPI_RESET_ERROR_CODES = new Set(['DATA_PLANE_UPSTREAM_RESET']);
  const fastRenewTimestamps = [];
  const stderrErrorTimestamps = [];
  const UPSTREAM_EOF_ERROR_CODES = new Set([
    'DATA_PLANE_UPSTREAM_EOF',
    'DATA_PLANE_UPSTREAM_RESET',
    'DATA_PLANE_UPSTREAM_REFUSED',
  ]);
  const HIJACK_DATA_PLANE_ERROR_CODES = new Set([
    'DATA_PLANE_UPSTREAM_EOF',
    'DATA_PLANE_UPSTREAM_RESET',
    'DATA_PLANE_UPSTREAM_REFUSED',
    'DATA_PLANE_UPSTREAM_TIMEOUT',
    'DATA_PLANE_UPSTREAM_TLS_ERROR',
  ]);
  const cachedHostIps = new Map();
  let cachedPhysicalDns = null;
  const audit = (event, details) => { try { onAudit(event, details); } catch {} };
  const emitTelemetry = payload => { try { onTelemetryEvent?.(payload); } catch {} };
  const emitLatency = sample => { try { onLatencySample?.(sample); } catch {} };
  const emitOrigin = info => { try { onOriginResolved?.(info); } catch {} };
  const resolveEnvironmentMode = () => {
    const raw = environmentModeProvider?.();
    return raw === 'own_network' ? 'own_network' : 'safe_tunnel';
  };
  const computeControllerTopologyFingerprint = (topology, physicalDns = null) => {
    if (!topology || topology.physicalSource === 'none' || topology.physicalSource === 'nics_fallback') {
      return null;
    }
    const iface = typeof topology.physicalInterface === 'string' ? topology.physicalInterface.trim().toLowerCase() : '';
    const ipv4 = typeof topology.physicalIpv4 === 'string' ? topology.physicalIpv4.trim() : '';
    if (!iface || !ipv4) return null;
    return `${iface}|${ipv4}|pin:${topology?.thirdPartyTun?.detected === true ? '1' : '0'}`;
  };
  // Align all server-UTC lease/expiry comparisons to the observed server clock while keeping
  // monotonic/local `now()` for relative elapsed timers and cooldown intervals.
  const leaseNow = typeof serverNow === 'function'
    ? serverNow
    : (now === Date.now ? () => getServerAlignedNow() : now);
  const observeBindingRevision = nextRevision => {
    if (typeof nextRevision !== 'string' || !nextRevision.trim()) return;
    const clean = nextRevision.trim();
    if (currentBindingRevision && currentBindingRevision !== clean) {
      try { onBindingChanged?.({ previousBindingRevision: currentBindingRevision, bindingRevision: clean }); } catch {}
    }
    currentBindingRevision = clean;
  };

  async function resolveHostIpsWithCache(host) {
    const clean = typeof host === 'string' ? host.trim().toLowerCase() : '';
    if (!clean) return [];
    if (isIP(clean) !== 0) return [clean];
    try {
      const resolved = resolveHostIps === defaultResolveHostIps
        ? await defaultResolveHostIps(clean)
        : await resolveHostIps(clean);
      if (Array.isArray(resolved) && resolved.length > 0) {
        const canonical = [...new Set(resolved.filter(item => typeof item === 'string' && isSafeBootstrapHostIp(item.trim())).map(item => item.trim()))].sort();
        if (canonical.length > 0) {
          cachedHostIps.set(clean, canonical);
          return canonical;
        }
      }
    } catch {}
    return cachedHostIps.get(clean) || [];
  }

  async function inspectOriginMetadata(signedConfig) {
    const originHost = typeof signedConfig?.outbounds?.[0]?.server === 'string'
      ? signedConfig.outbounds[0].server.trim()
      : '';
    const rawPort = Number(signedConfig?.outbounds?.[0]?.server_port);
    const originPort = Number.isSafeInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 443;
    const originNeedsDns = Boolean(originHost) && isIP(originHost) === 0;
    const topology = typeof probeNetworkTopology === 'function'
      ? await Promise.resolve(probeNetworkTopology({ forceRefresh: true })).catch(() => null)
      : null;
    const physicalInterface = typeof topology?.physicalInterface === 'string' && topology.physicalInterface.trim()
      ? topology.physicalInterface.trim()
      : null;
    const physicalIpv4 = typeof topology?.physicalIpv4 === 'string' && topology.physicalIpv4.trim()
      ? topology.physicalIpv4.trim()
      : null;
    const latestPhysicalDns = typeof resolvePhysicalDns === 'function' ? resolvePhysicalDns() : null;
    if (typeof latestPhysicalDns === 'string' && latestPhysicalDns.trim()) {
      cachedPhysicalDns = latestPhysicalDns.trim();
    }
    const deterministicPhysicalInterface = (physicalInterface
      && topology?.physicalSource !== 'none'
      && topology?.physicalSource !== 'nics_fallback')
      ? physicalInterface
      : null;
    const topologyFingerprint = computeControllerTopologyFingerprint(topology, cachedPhysicalDns)
      || computeNetworkTopologyFingerprint(topology, cachedPhysicalDns);
    const dnsT0 = now();
    const originIps = originHost ? await resolveHostIpsWithCache(originHost) : [];
    const dnsMs = originNeedsDns ? Math.max(0, now() - dnsT0) : null;
    if (originNeedsDns && originIps.length === 0) {
      emitTelemetry({
        category: 'tunnel', action: 'origin_dns_resolve_failed', stage: 'dns_probe',
        status: 'error', errorCode: 'DNS_RESOLVE_FAILED', durationMs: dnsMs, retryable: true,
      });
    }
    return {
      originHost,
      originIp: originIps[0] || (isIP(originHost) !== 0 ? originHost : null),
      originPort,
      dnsMs,
      physicalInterface: deterministicPhysicalInterface,
      physicalIpv4,
      physicalDns: cachedPhysicalDns,
      topologyFingerprint,
    };
  }

  function clearFastReprobeTimer() {
    if (fastReprobeTimer !== null) {
      cancelSchedule(fastReprobeTimer);
      fastReprobeTimer = null;
    }
  }

  function clearTimers() {
    if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
    if (hardDeadlineTimer !== null) { cancelSchedule(hardDeadlineTimer); hardDeadlineTimer = null; }
    if (watchdogTimer !== null) { cancelInterval(watchdogTimer); watchdogTimer = null; }
    if (originProbeTimer !== null) { cancelInterval(originProbeTimer); originProbeTimer = null; }
    clearFastReprobeTimer();
    if (networkWatchTimer !== null) { cancelInterval(networkWatchTimer); networkWatchTimer = null; }
    if (networkChangeDebounceTimer !== null) { cancelSchedule(networkChangeDebounceTimer); networkChangeDebounceTimer = null; }
    pendingTopologyFingerprint = null;
  }

  function clearHeartbeatTimers() {
    if (heartbeatTimer !== null) { cancelInterval(heartbeatTimer); heartbeatTimer = null; }
    if (heartbeatDebounceTimer !== null) { cancelSchedule(heartbeatDebounceTimer); heartbeatDebounceTimer = null; }
    if (fastRenewDeferredTimer !== null) { cancelSchedule(fastRenewDeferredTimer); fastRenewDeferredTimer = null; }
    if (emergencyFailoverDeferredTimer !== null) { cancelSchedule(emergencyFailoverDeferredTimer); emergencyFailoverDeferredTimer = null; }
    activeHeartbeatIntervalMs = null;
  }

  function resolveDesiredHeartbeatIntervalMs() {
    const base = Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs >= 100 ? heartbeatIntervalMs : null;
    if (!base) return null;
    let degraded = false;
    try { degraded = Boolean(hasDegradedExitProvider?.()); } catch { degraded = false; }
    if (degraded && Number.isFinite(degradedHeartbeatIntervalMs) && degradedHeartbeatIntervalMs >= 100) {
      return degradedHeartbeatIntervalMs;
    }
    return base;
  }

  function refreshHeartbeatCadence(activeEpoch = epoch) {
    if (shuttingDown || activeEpoch !== epoch || typeof auth?.sendTunnelHeartbeat !== 'function' || !proxy.isRunning()) {
      return;
    }
    const desired = resolveDesiredHeartbeatIntervalMs();
    if (!desired || typeof scheduleInterval !== 'function') return;
    if (heartbeatTimer !== null && activeHeartbeatIntervalMs === desired) return;
    if (heartbeatTimer !== null) {
      cancelInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    activeHeartbeatIntervalMs = desired;
    heartbeatTimer = scheduleInterval(() => {
      if (shuttingDown || activeEpoch !== epoch || !proxy.isRunning()) {
        clearHeartbeatTimers();
        return;
      }
      const st = proxy.status?.()?.state;
      if (st && st !== 'running') return;
      queueHeartbeat('running', { errorCode: null, allowDuplicate: true });
    }, desired);
    heartbeatTimer?.unref?.();
  }

  const TUNNEL_FAILOVER_REASONS = new Set([
    'local_transport_failed',
    'all_exits_unhealthy',
    'primary_exit_unavailable',
    'upstream_eof_despite_tcp_ok',
  ]);

  function normalizeTunnelFailoverReason(rawReason) {
    const clean = typeof rawReason === 'string' ? rawReason.trim() : '';
    if (TUNNEL_FAILOVER_REASONS.has(clean)) return clean;
    if (clean === 'exit_probe_failed') return 'upstream_eof_despite_tcp_ok';
    if (clean === 'primary_unavailable' || clean === 'server_unhealthy') {
      return 'primary_exit_unavailable';
    }
    if (clean === 'connect_error' || clean === 'transport_error' || clean === 'local_transport_error') {
      return 'local_transport_failed';
    }
    return 'all_exits_unhealthy';
  }

  function requestEmergencyFailover({ failedAllocationId = null, reason = 'all_exits_unhealthy', skipFastRenew = false } = {}) {
    if (shuttingDown || !proxy.isRunning() || typeof auth?.requestEmergencyExitFailover !== 'function') {
      return Promise.resolve({ requested: false, reason: 'unavailable' });
    }
    if (emergencyFailoverInFlight) return emergencyFailoverInFlight;
    const t = now();
    const cooldown = Number.isFinite(emergencyFailoverCooldownMs) && emergencyFailoverCooldownMs >= 0
      ? emergencyFailoverCooldownMs
      : 30_000;
    if (t - lastEmergencyFailoverAtMs < cooldown) {
      if (emergencyFailoverDeferredTimer === null) {
        const waitMs = Math.max(50, cooldown - (t - lastEmergencyFailoverAtMs));
        emergencyFailoverDeferredTimer = schedule(() => {
          emergencyFailoverDeferredTimer = null;
          if (!shuttingDown && proxy.isRunning()) {
            void requestEmergencyFailover({ failedAllocationId, reason, skipFastRenew });
          }
        }, waitMs);
        emergencyFailoverDeferredTimer?.unref?.();
      }
      return Promise.resolve({ requested: false, queued: true, reason: 'cooldown' });
    }
    if (emergencyFailoverDeferredTimer !== null) {
      cancelSchedule(emergencyFailoverDeferredTimer);
      emergencyFailoverDeferredTimer = null;
    }
    lastEmergencyFailoverAtMs = t;
    const safeReason = normalizeTunnelFailoverReason(reason);
    audit('proxy_emergency_failover_requested', { code: safeReason });
    const run = Promise.resolve()
      .then(() => auth.requestEmergencyExitFailover({ failedAllocationId, reason: safeReason }))
      .then(res => {
        if (!skipFastRenew && res?.ok !== false && !shuttingDown && proxy.isRunning()) {
          triggerFastRenew('emergency_failover');
        }
        return { requested: Boolean(res?.ok !== false), result: res };
      })
      .catch(() => ({ requested: false, reason: 'request_failed' }))
      .finally(() => {
        if (emergencyFailoverInFlight === run) emergencyFailoverInFlight = null;
      });
    emergencyFailoverInFlight = run;
    return run;
  }

  const validHeartbeatStates = new Set(['unknown', 'stopped', 'starting', 'running', 'degraded', 'failed', 'error']);

  function readPinnedExitAllocationIds() {
    if (typeof pinnedExitAllocationIdsProvider !== 'function') return [];
    try {
      const raw = pinnedExitAllocationIdsProvider();
      if (!Array.isArray(raw)) return [];
      const seen = new Set();
      const out = [];
      for (const item of raw) {
        if (typeof item !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.trim())) continue;
        const clean = item.trim().toLowerCase();
        if (seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
        if (out.length >= 16) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function drainHeartbeatQueue() {
    if (heartbeatInFlight || !queuedHeartbeat || shuttingDown || suppressHeartbeatDuringStop) return;
    if (typeof auth?.sendTunnelHeartbeat !== 'function') {
      queuedHeartbeat = null;
      return;
    }
    const next = queuedHeartbeat;
    queuedHeartbeat = null;
    const revSnapshot = currentConfigRevision;
    const envMode = resolveEnvironmentMode();
    const pinnedIds = readPinnedExitAllocationIds();
    const key = `${next.state}|${revSnapshot ?? ''}|${next.errorCode ?? ''}|${envMode}|${pinnedIds.join(',')}`;
    if (!next.allowDuplicate && key === lastReportedHeartbeatKey) {
      return;
    }
    lastReportedHeartbeatKey = key;
    let bindingSnapshot = null;
    if (['running', 'degraded'].includes(next.state) && envMode !== 'own_network' && proxy.isRunning()) {
      try { bindingSnapshot = bindingSnapshotProvider?.(revSnapshot) || null; } catch {}
    }
    const run = Promise.resolve()
      .then(() => auth.sendTunnelHeartbeat({
        configRevision: revSnapshot,
        localProxyState: next.state,
        errorCode: next.errorCode,
        environmentMode: envMode,
        ...(pinnedIds.length > 0 ? { pinnedExitAllocationIds: pinnedIds } : {}),
        ...(bindingSnapshot ? { bindingSnapshot } : {}),
      }))
      .then(result => {
        try { bindingSnapshot?.complete(result); } catch {}
        if (result?.invalidated === true) {
          queuedHeartbeat = null;
          clearHeartbeatTimers();
          lastReportedHeartbeatKey = null;
          suppressHeartbeatDuringStop = true;
          try {
            if (proxy.isRunning() || currentExpiresAtMs !== null) stop();
          } finally {
            suppressHeartbeatDuringStop = false;
          }
          return;
        }
        if (result && result.ok === false && result.retryable) {
          // Transient error: clear dedupe key so next state transition or periodic tick retries cleanly.
          if (lastReportedHeartbeatKey === key) lastReportedHeartbeatKey = null;
          return;
        }
        if (result?.ok) {
          const observedDigest = (typeof result.exitPoolDigest === 'string' && /^[a-f0-9]{64}$/.test(result.exitPoolDigest))
            ? result.exitPoolDigest
            : (auth?.getLastExitPoolDigest?.() || null);
          if (observedDigest) {
            if (!lastObservedExitPoolDigest) {
              lastObservedExitPoolDigest = observedDigest;
            } else if (lastObservedExitPoolDigest !== observedDigest) {
              // Do not advance lastObservedExitPoolDigest until renew() succeeds so failed/coalesced
              // fast-renews still re-trigger cleanly on the next heartbeat.
              triggerFastRenew('exit_pool_digest_changed');
            }
          }
          refreshHeartbeatCadence();
        }
      })
      .catch(() => {
        try { bindingSnapshot?.complete(null); } catch {}
        if (lastReportedHeartbeatKey === key) lastReportedHeartbeatKey = null;
      })
      .finally(() => {
        if (heartbeatInFlight === run) heartbeatInFlight = null;
        if (queuedHeartbeat && !shuttingDown && !suppressHeartbeatDuringStop) {
          drainHeartbeatQueue();
        }
      });
    heartbeatInFlight = run;
  }

  function queueHeartbeat(state, { errorCode = null, allowDuplicate = false } = {}) {
    if (shuttingDown || suppressHeartbeatDuringStop || typeof auth?.sendTunnelHeartbeat !== 'function') return;
    if (!validHeartbeatStates.has(state)) return;
    const safeErrorCode = typeof errorCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(errorCode) ? errorCode : null;
    queuedHeartbeat = { state, errorCode: safeErrorCode, allowDuplicate: Boolean(allowDuplicate) };
    if (heartbeatInFlight) return;
    if (!allowDuplicate && Number.isFinite(heartbeatDebounceMs) && heartbeatDebounceMs > 0) {
      if (heartbeatDebounceTimer !== null) { cancelSchedule(heartbeatDebounceTimer); heartbeatDebounceTimer = null; }
    if (fastRenewDeferredTimer !== null) { cancelSchedule(fastRenewDeferredTimer); fastRenewDeferredTimer = null; }
    if (emergencyFailoverDeferredTimer !== null) { cancelSchedule(emergencyFailoverDeferredTimer); emergencyFailoverDeferredTimer = null; }
      heartbeatDebounceTimer = schedule(() => {
        heartbeatDebounceTimer = null;
        drainHeartbeatQueue();
      }, heartbeatDebounceMs);
      heartbeatDebounceTimer?.unref?.();
      return;
    }
    if (heartbeatDebounceTimer !== null) { cancelSchedule(heartbeatDebounceTimer); heartbeatDebounceTimer = null; }
    if (fastRenewDeferredTimer !== null) { cancelSchedule(fastRenewDeferredTimer); fastRenewDeferredTimer = null; }
    if (emergencyFailoverDeferredTimer !== null) { cancelSchedule(emergencyFailoverDeferredTimer); emergencyFailoverDeferredTimer = null; }
    drainHeartbeatQueue();
  }

  function ensureHeartbeatTimer(activeEpoch) {
    refreshHeartbeatCadence(activeEpoch);
  }

  function resetTopologyRenewBackoff() {
    lastAttemptedTopologyFingerprint = null;
    topologyRenewFailureCount = 0;
    topologyRenewBlockedUntilMs = 0;
  }

  function pruneAvoidedEntryHosts(currentMs = now()) {
    const ttl = Number.isFinite(dpiAvoidEntryTtlMs) && dpiAvoidEntryTtlMs > 0 ? dpiAvoidEntryTtlMs : 10 * 60 * 1000;
    for (let i = avoidedEntryHosts.length - 1; i >= 0; i -= 1) {
      if (currentMs - avoidedEntryHosts[i].addedAt >= ttl) {
        avoidedEntryHosts.splice(i, 1);
      }
    }
  }

  function getActiveAvoidedEntryHosts() {
    pruneAvoidedEntryHosts(now());
    const cap = Number.isInteger(dpiAvoidEntryMax) && dpiAvoidEntryMax >= 1 ? Math.min(4, dpiAvoidEntryMax) : 4;
    const unique = [];
    for (let i = avoidedEntryHosts.length - 1; i >= 0; i -= 1) {
      const host = avoidedEntryHosts[i]?.host;
      if (!host || unique.includes(host)) continue;
      unique.unshift(host);
      if (unique.length >= cap) break;
    }
    return unique;
  }

  function recordAvoidedEntryHost(host, reason = 'dpi_reset') {
    const clean = typeof host === 'string' ? host.trim().toLowerCase() : '';
    if (!clean) return;
    const normalizedReason = reason === 'tcp_timeout' ? 'tcp_timeout' : 'dpi_reset';
    const t = now();
    pruneAvoidedEntryHosts(t);
    const maxCount = Number.isInteger(dpiAvoidEntryMax) && dpiAvoidEntryMax >= 1 ? dpiAvoidEntryMax : 4;
    const existingIdx = avoidedEntryHosts.findIndex(item => item.host === clean);
    if (existingIdx >= 0) avoidedEntryHosts.splice(existingIdx, 1);
    avoidedEntryHosts.push({ host: clean, addedAt: t, reason: normalizedReason });
    while (avoidedEntryHosts.length > maxCount) {
      avoidedEntryHosts.shift();
    }
  }

  function clearAvoidedEntryHostsByReason(reason) {
    if (!reason) return;
    for (let i = avoidedEntryHosts.length - 1; i >= 0; i -= 1) {
      if (avoidedEntryHosts[i]?.reason === reason) {
        avoidedEntryHosts.splice(i, 1);
      }
    }
  }

  function clearDpiBreakerState({ clearAvoidedHosts = false } = {}) {
    ispDpiResetDetected = false;
    dpiCircuitBreakerActive = false;
    dpiResetHitTimestamps.length = 0;
    lastDataPlaneResetAt = null;
    consecutiveResetBursts = 0;
    lastResetBurstAt = null;
    lastDpiHitOrigin = null;
    if (clearAvoidedHosts) avoidedEntryHosts.length = 0;
  }

  function recordDpiResetAndRotate() {
    const t = now();
    const winMs = Number.isFinite(dpiCircuitBreakerWindowMs) && dpiCircuitBreakerWindowMs > 0 ? dpiCircuitBreakerWindowMs : 3 * 60 * 1000;
    const threshold = Number.isInteger(dpiCircuitBreakerThreshold) && dpiCircuitBreakerThreshold >= 1 ? dpiCircuitBreakerThreshold : 3;
    const currentOriginHost = activeOriginInfo?.originHost || activeOriginInfo?.originIp || null;
    if (currentOriginHost) {
      lastDpiHitOrigin = currentOriginHost;
      recordAvoidedEntryHost(currentOriginHost);
    }
    while (dpiResetHitTimestamps.length > 0 && t - dpiResetHitTimestamps[0] >= winMs) {
      dpiResetHitTimestamps.shift();
    }
    dpiResetHitTimestamps.push(t);
    audit('proxy_isp_dpi_reset_detected', { code: 'ISP_TLS_HANDSHAKE_RESET' });
    if (dpiResetHitTimestamps.length >= threshold) {
      ispDpiResetDetected = true;
      dpiCircuitBreakerActive = true;
      return { circuitBreakerTripped: true, avoidEntryHosts: getActiveAvoidedEntryHosts() };
    }
    return { circuitBreakerTripped: false, avoidEntryHosts: getActiveAvoidedEntryHosts() };
  }

  function resetDeadSlotSignals({ preserveConflictHint = false } = {}) {
    clearFastReprobeTimer();
    pendingStderrBurstWhileProbing = false;
    consecutiveExitProbeFailures = 0;
    lastDataPlaneEofAt = null;
    consecutiveEofBursts = 0;
    lastEofBurstAt = null;
    if (!preserveConflictHint) {
      consecutiveHijackProbeFailures = 0;
      localConflictHint = null;
      lastHijackDataPlaneErrAt = null;
    }
  }

  function resetRuntimeWatchers() {
    activeOriginInfo = null;
    consecutiveRenewalFailures = 0;
    consecutiveOriginTcpTimeouts = 0;
    originProbeInFlight = false;
    networkProbeInFlight = false;
    activeTopologyFingerprint = null;
    pendingTopologyFingerprint = null;
    stderrErrorTimestamps.length = 0;
    resetDeadSlotSignals();
    clearDpiBreakerState({ clearAvoidedHosts: false });
    resetTopologyRenewBackoff();
  }

  function stop() {
    epoch++;
    resumeReconnecting = false;
    lastLeaseExpiredStopAtMs = null;
    clearTimers();
    clearHeartbeatTimers();
    queuedHeartbeat = null;
    lastReportedHeartbeatKey = null;
    currentConfigRevision = null;
    lastObservedExitPoolDigest = null;
    emergencyFailoverInFlight = null;
    activeEnvironmentMode = null;
    renewing = false;
    queuedImmediateRenew = false;
    queuedForceNewBackend = false;
    currentExpiresAtMs = null;
    renewAtMs = null;
    cachedPhysicalDns = null;
    resetRuntimeWatchers();
    clearAvoidedEntryHostsByReason('tcp_timeout');
    try { onExitPoolUpdated?.([], { stopped: true }); } catch {}
    try { Promise.resolve(closeBrowsers()).catch(() => {}); } catch {}
    return proxy.stop();
  }

  async function stopAndWait(timeoutMs = 3200, { keepResumeReconnect = false } = {}) {
    epoch++;
    if (!keepResumeReconnect) resumeReconnecting = false;
    lastLeaseExpiredStopAtMs = null;
    clearTimers();
    clearHeartbeatTimers();
    queuedHeartbeat = null;
    lastReportedHeartbeatKey = null;
    currentConfigRevision = null;
    lastObservedExitPoolDigest = null;
    emergencyFailoverInFlight = null;
    activeEnvironmentMode = null;
    renewing = false;
    queuedImmediateRenew = false;
    queuedForceNewBackend = false;
    currentExpiresAtMs = null;
    renewAtMs = null;
    cachedPhysicalDns = null;
    resetRuntimeWatchers();
    try { onExitPoolUpdated?.([], { stopped: true }); } catch {}
    try { await Promise.resolve(closeBrowsers()).catch(() => {}); } catch {}
    if (typeof proxy.stopAndWait === 'function') {
      return proxy.stopAndWait(timeoutMs);
    }
    return proxy.stop();
  }

  async function shutdownAndReport({ timeoutMs = shutdownHeartbeatTimeoutMs, stopTimeoutMs = 1200 } = {}) {
    if (shuttingDown) return { ok: false, skipped: true, reason: 'already_shutting_down' };
    shuttingDown = true;
    const boundedTimeoutMs = Math.max(50, Math.min(800, Number(timeoutMs) || 800));
    const boundedStopTimeoutMs = Math.max(100, Math.min(2000, Number(stopTimeoutMs) || 1200));
    const revisionSnapshot = currentConfigRevision;
    const envMode = resolveEnvironmentMode();
    queuedHeartbeat = null;
    clearHeartbeatTimers();
    const stopPromise = Promise.resolve(stopAndWait(boundedStopTimeoutMs)).catch(() => {});
    if (typeof auth?.sendTunnelHeartbeat !== 'function') {
      await stopPromise;
      return { ok: false, skipped: true, reason: 'unsupported' };
    }
    if (typeof auth?.snapshot === 'function' && auth.snapshot()?.status !== 'authenticated') {
      await stopPromise;
      return { ok: false, skipped: true, reason: 'signed_out' };
    }
    const requestTimeoutMs = Math.max(50, Math.min(700, boundedTimeoutMs));
    let ceilingTimer = null;
    const ceiling = new Promise(resolve => {
      ceilingTimer = schedule(() => {
        ceilingTimer = null;
        resolve({ ok: false, timedOut: true, errorCode: 'REQUEST_TIMEOUT', retryable: true });
      }, boundedTimeoutMs);
    });
    const pinnedIds = readPinnedExitAllocationIds();
    const send = Promise.resolve()
      .then(() => auth.sendTunnelHeartbeat({
        configRevision: revisionSnapshot,
        localProxyState: 'stopped',
        errorCode: null,
        environmentMode: envMode,
        ...(pinnedIds.length > 0 ? { pinnedExitAllocationIds: pinnedIds } : {}),
        timeoutMs: requestTimeoutMs,
        skipRefresh: true,
      }))
      .catch(error => ({
        ok: false,
        invalidated: false,
        errorCode: error?.code || 'NETWORK_ERROR',
        status: error?.status ?? 0,
        retryable: true,
      }));
    const heartbeatPromise = Promise.race([send, ceiling]).finally(() => {
      if (ceilingTimer !== null) {
        cancelSchedule(ceilingTimer);
        ceilingTimer = null;
      }
    });
    const [, heartbeatResult] = await Promise.all([stopPromise, heartbeatPromise]);
    return heartbeatResult;
  }

  function armLeaseTimers(expiresAtIso, activeEpoch) {
    clearTimers();
    const until = Date.parse(expiresAtIso);
    if (!Number.isFinite(until)) return;
    currentExpiresAtMs = until;
    if (typeof proxy.reloadConfig !== 'function') return;
    const ttl = until - leaseNow();
    if (ttl <= 0) {
      audit('proxy_renewal_failed', { code: 'PROXY_CONFIG_UNAVAILABLE' });
      stop();
      return;
    }

    const delay = computeRenewalDelayMs(ttl);
    renewAtMs = leaseNow() + delay;
    renewTimer = schedule(() => {
      renewTimer = null;
      void renew(activeEpoch);
    }, delay);
    renewTimer?.unref?.();

    hardDeadlineTimer = schedule(() => {
      hardDeadlineTimer = null;
      if (activeEpoch !== epoch || !proxy.isRunning()) return;
      if (currentExpiresAtMs !== null && leaseNow() >= currentExpiresAtMs) {
        const expiredAt = now();
        audit('proxy_renewal_failed', { code: 'PROXY_CONFIG_UNAVAILABLE' });
        emitTelemetry({
          category: 'tunnel', action: 'lease_expired', stage: 'lease_renew',
          status: 'error', errorCode: 'PROXY_LEASE_EXPIRED', retryable: false,
        });
        stop();
        lastLeaseExpiredStopAtMs = expiredAt;
      }
    }, ttl);
    hardDeadlineTimer?.unref?.();

    if (Number.isFinite(watchdogIntervalMs) && watchdogIntervalMs >= 1000 && typeof scheduleInterval === 'function') {
      watchdogTimer = scheduleInterval(() => {
        if (activeEpoch !== epoch) {
          clearTimers();
          return;
        }
        if (!proxy.isRunning() && proxy.status?.()?.state !== 'reloading') {
          clearTimers();
          currentExpiresAtMs = null;
          renewAtMs = null;
          resetRuntimeWatchers();
          return;
        }
        const t = leaseNow();
        if (currentExpiresAtMs !== null && t >= currentExpiresAtMs) {
          const localExpiredAt = now();
          audit('proxy_lease_expired', { code: 'PROXY_LEASE_EXPIRED' });
          emitTelemetry({
            category: 'tunnel', action: 'lease_expired', stage: 'lease_renew',
            status: 'error', errorCode: 'PROXY_LEASE_EXPIRED', retryable: false,
          });
          stop();
          lastLeaseExpiredStopAtMs = localExpiredAt;
          return;
        }
        if (renewAtMs !== null && t >= renewAtMs && !renewing && !pending) {
          if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
          void renew(activeEpoch);
        }
      }, watchdogIntervalMs);
      watchdogTimer?.unref?.();
    }

    const originTarget = activeOriginInfo?.originIp || activeOriginInfo?.originHost;
    if (Number.isFinite(originProbeIntervalMs) && originProbeIntervalMs >= 1000
        && typeof scheduleInterval === 'function' && typeof probeOriginTcp === 'function'
        && originTarget && Number.isSafeInteger(activeOriginInfo?.originPort) && activeOriginInfo.originPort > 0) {
      originProbeTimer = scheduleInterval(() => {
        if (activeEpoch !== epoch || !proxy.isRunning() || pending || renewing) return;
        void verifyAndRecoverDeadSlot('periodic_tcp_probe');
      }, originProbeIntervalMs);
      originProbeTimer?.unref?.();
    }
    if (Number.isFinite(networkWatchIntervalMs) && networkWatchIntervalMs >= 200
        && typeof scheduleInterval === 'function' && typeof probeNetworkTopology === 'function') {
      networkWatchTimer = scheduleInterval(() => {
        if (activeEpoch !== epoch || !proxy.isRunning() || pending || networkProbeInFlight) return;
        if (proxy.status?.()?.state !== 'running') return;
        void pollHostNetworkTopology(activeEpoch);
      }, networkWatchIntervalMs);
      networkWatchTimer?.unref?.();
    }
    if (proxy.isRunning()) {
      ensureHeartbeatTimer(activeEpoch);
    }
  }

  async function pollHostNetworkTopology(activeEpoch) {
    if (networkProbeInFlight || activeEpoch !== epoch || !proxy.isRunning() || pending) return;
    if (typeof probeNetworkTopology !== 'function') return;
    networkProbeInFlight = true;
    try {
      const topology = await Promise.resolve(probeNetworkTopology({ forceRefresh: true })).catch(() => null);
      if (activeEpoch !== epoch || !proxy.isRunning() || pending) return;
      const latestDns = typeof resolvePhysicalDns === 'function' ? resolvePhysicalDns() : null;
      const nextFp = computeControllerTopologyFingerprint(topology, latestDns);
      // Ignore transient disconnected gaps (no active physical NIC) while switching Wi-Fi / hotspot.
      if (!nextFp) return;
      if (!activeTopologyFingerprint) {
        activeTopologyFingerprint = nextFp;
        return;
      }
      if (nextFp === activeTopologyFingerprint) {
        if (networkChangeDebounceTimer !== null) {
          cancelSchedule(networkChangeDebounceTimer);
          networkChangeDebounceTimer = null;
        }
        pendingTopologyFingerprint = null;
        return;
      }
      if (pendingTopologyFingerprint === nextFp) return;
      if (networkChangeDebounceTimer !== null) {
        cancelSchedule(networkChangeDebounceTimer);
        networkChangeDebounceTimer = null;
      }
      pendingTopologyFingerprint = nextFp;
      const debounceMs = Number.isFinite(networkChangeDebounceMs) && networkChangeDebounceMs >= 0
        ? Math.round(networkChangeDebounceMs)
        : 800;
      const triggerChangeRenew = () => {
        networkChangeDebounceTimer = null;
        if (activeEpoch !== epoch || !proxy.isRunning() || pending) {
          pendingTopologyFingerprint = null;
          return;
        }
        if (pendingTopologyFingerprint !== nextFp) return;
        pendingTopologyFingerprint = null;
        cachedPhysicalDns = null;
        cachedHostIps.clear();
        clearAvoidedEntryHostsByReason('tcp_timeout');
        audit('proxy_network_topology_changed', { reason: 'host_network_changed' });
        emitTelemetry({
          category: 'tunnel',
          action: 'host_network_changed_renew',
          stage: 'lease_renew',
          status: 'warn',
          retryable: true,
        });
        const nowCheck = now();
        if (lastAttemptedTopologyFingerprint === nextFp && nowCheck < topologyRenewBlockedUntilMs) {
          return;
        }
        lastAttemptedTopologyFingerprint = nextFp;
        if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
        void renew(activeEpoch, { forceNewBackend: true, topologyFingerprint: nextFp });
      };
      if (debounceMs === 0) {
        triggerChangeRenew();
      } else {
        networkChangeDebounceTimer = schedule(triggerChangeRenew, debounceMs);
        networkChangeDebounceTimer?.unref?.();
      }
    } finally {
      networkProbeInFlight = false;
    }
  }

  function triggerFastRenew(reason = 'upstream_slot_dead') {
    const st = proxy.status?.()?.state;
    const canQueueWhileBusy = (pending || renewing || st === 'reloading') && st !== 'stopped' && st !== 'failed';
    if (canQueueWhileBusy) {
      queuedImmediateRenew = true;
      queuedForceNewBackend = true;
      return { triggered: true, queued: true, reason };
    }
    if (!proxy.isRunning()) {
      return { triggered: false, reason: 'busy_or_stopped' };
    }
    if (typeof proxy.reloadConfig !== 'function') {
      return { triggered: false, reason: 'unsupported' };
    }
    const t = now();
    if (lastFastRenewAtMs > 0 && Number.isFinite(fastRenewCooldownMs) && t - lastFastRenewAtMs < fastRenewCooldownMs) {
      if (fastRenewDeferredTimer === null) {
        const waitMs = Math.max(50, fastRenewCooldownMs - (t - lastFastRenewAtMs));
        fastRenewDeferredTimer = schedule(() => {
          fastRenewDeferredTimer = null;
          if (!shuttingDown && proxy.isRunning()) {
            triggerFastRenew(reason);
          }
        }, waitMs);
        fastRenewDeferredTimer?.unref?.();
      }
      return { triggered: false, queued: true, reason: 'cooldown' };
    }
    const budgetWindowMs = Number.isFinite(fastRenewWindowMs) && fastRenewWindowMs > 0 ? fastRenewWindowMs : 120_000;
    const budgetMax = Number.isInteger(fastRenewMaxPerWindow) && fastRenewMaxPerWindow >= 1 ? fastRenewMaxPerWindow : 2;
    while (fastRenewTimestamps.length > 0 && t - fastRenewTimestamps[0] >= budgetWindowMs) {
      fastRenewTimestamps.shift();
    }
    if (fastRenewTimestamps.length >= budgetMax) {
      return { triggered: false, reason: 'rate_limited' };
    }
    if (fastRenewDeferredTimer !== null) {
      cancelSchedule(fastRenewDeferredTimer);
      fastRenewDeferredTimer = null;
    }
    lastFastRenewAtMs = t;
    fastRenewTimestamps.push(t);
    consecutiveOriginTcpTimeouts = 0;
    stderrErrorTimestamps.length = 0;
    consecutiveEofBursts = 0;
    lastEofBurstAt = null;
    audit('proxy_fast_renewal_triggered', { code: 'UPSTREAM_SLOT_DEAD' });
    emitTelemetry({
      category: 'tunnel',
      action: 'upstream_slot_dead_fast_renew',
      stage: 'data_plane',
      status: 'error',
      severity: 'error',
      errorCode: 'UPSTREAM_SLOT_DEAD',
      retryable: true,
    });
    if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
    void renew(epoch, { forceNewBackend: true });
    return { triggered: true, reason };
  }

  async function verifyAndRecoverDeadSlot(triggerReason = 'probe') {
    if (originProbeInFlight) {
      if (triggerReason === 'stderr_burst') pendingStderrBurstWhileProbing = true;
      return { slotAlive: null, triggered: false, reason: 'skipped' };
    }
    if (pending || renewing || !proxy.isRunning() || !activeOriginInfo) {
      return { slotAlive: null, triggered: false, reason: 'skipped' };
    }
    const target = activeOriginInfo.originIp || activeOriginInfo.originHost;
    const port = activeOriginInfo.originPort;
    if (!target || !Number.isSafeInteger(port) || port < 1 || port > 65535 || typeof probeOriginTcp !== 'function') {
      return { slotAlive: null, triggered: false, reason: 'no_origin' };
    }
    const probeEpoch = epoch;
    originProbeInFlight = true;
    pendingStderrBurstWhileProbing = false;
    try {
      const tcp = await Promise.resolve(probeOriginTcp(target, port, originProbeTimeoutMs)).catch(() => ({
        ok: false, durationMs: null, errorCode: 'NETWORK_ERROR', errno: null,
      }));
      if (probeEpoch !== epoch || !proxy.isRunning()) {
        return { slotAlive: null, triggered: false, reason: 'stale_epoch' };
      }
      const effectiveReason = pendingStderrBurstWhileProbing ? 'stderr_burst' : triggerReason;
      pendingStderrBurstWhileProbing = false;
      if (tcp?.ok) {
        consecutiveOriginTcpTimeouts = 0;
        const t = now();
        const eofWindowMs = Number.isFinite(recentEofWindowMs) && recentEofWindowMs > 0 ? recentEofWindowMs : 30_000;
        const hasRecentEof = lastDataPlaneEofAt !== null && (t - lastDataPlaneEofAt) <= eofWindowMs;
        if (effectiveReason === 'exit_probe_failed' && (hasRecentEof || consecutiveExitProbeFailures >= 2)) {
          if (consecutiveExitProbeFailures >= 2 && !localConflictHint && typeof auth?.requestEmergencyExitFailover === 'function') {
            await requestEmergencyFailover({
              failedAllocationId: null,
              reason: 'upstream_eof_despite_tcp_ok',
              skipFastRenew: true,
            }).catch(() => {});
          }
          const res = triggerFastRenew('upstream_eof_despite_tcp_ok');
          return {
            slotAlive: false,
            spoofedTcp: true,
            clientToOriginMs: tcp.durationMs ?? null,
            ...res,
          };
        }
        const tunMaxMs = Number.isFinite(localTunSpoofMaxTcpMs) && localTunSpoofMaxTcpMs >= 0 ? localTunSpoofMaxTcpMs : 10;
        const localTunSpoof = typeof tcp.durationMs === 'number'
          && Number.isFinite(tcp.durationMs)
          && tcp.durationMs <= tunMaxMs;
        if (effectiveReason === 'stderr_burst' && localTunSpoof && hasRecentEof
            && (consecutiveEofBursts >= 2 || consecutiveExitProbeFailures >= 1)) {
          const res = triggerFastRenew('upstream_eof_burst_local_tun_spoof');
          return {
            slotAlive: false,
            spoofedTcp: true,
            clientToOriginMs: tcp.durationMs ?? null,
            ...res,
          };
        }
        return { slotAlive: true, clientToOriginMs: tcp.durationMs ?? null, triggered: false };
      }
      const refused = tcp?.errno === 'ECONNREFUSED' || tcp?.errorCode === 'CONNECTION_REFUSED';
      if (refused) {
        const res = triggerFastRenew(`upstream_slot_dead:${effectiveReason}`);
        return { slotAlive: false, refused: true, ...res };
      }
      consecutiveOriginTcpTimeouts += 1;
      if (consecutiveOriginTcpTimeouts >= 2) {
        if (activeOriginInfo?.originHost) {
          recordAvoidedEntryHost(activeOriginInfo.originHost, 'tcp_timeout');
        } else if (activeOriginInfo?.originIp) {
          recordAvoidedEntryHost(activeOriginInfo.originIp, 'tcp_timeout');
        }
        const res = triggerFastRenew(`upstream_slot_timeout:${effectiveReason}`);
        return { slotAlive: false, refused: false, ...res };
      }
      return { slotAlive: false, refused: false, triggered: false, reason: 'first_timeout_observed' };
    } finally {
      pendingStderrBurstWhileProbing = false;
      originProbeInFlight = false;
    }
  }

  function notifyDataPlaneError({ source = 'backend_stderr', errorCode = 'DATA_PLANE_UPSTREAM_ERROR' } = {}) {
    if (pending || !proxy.isRunning()) return;
    const t = now();
    if (UPSTREAM_EOF_ERROR_CODES.has(errorCode)) {
      lastDataPlaneEofAt = t;
    }
    if (DPI_RESET_ERROR_CODES.has(errorCode)) {
      lastDataPlaneResetAt = t;
    }
    if (HIJACK_DATA_PLANE_ERROR_CODES.has(errorCode)) {
      lastHijackDataPlaneErrAt = t;
    }
    const action = 'backend_upstream_dial_error';
    emitTelemetry({
      category: 'tunnel',
      action,
      stage: 'data_plane',
      status: 'error',
      severity: 'error',
      errorCode,
      retryable: true,
    });
    let burstTriggered = false;
    if (source === 'backend_stderr' && !renewing) {
      const windowMs = Number.isFinite(stderrBurstWindowMs) && stderrBurstWindowMs > 0 ? stderrBurstWindowMs : 5_000;
      const threshold = Number.isInteger(stderrBurstThreshold) && stderrBurstThreshold >= 1 ? stderrBurstThreshold : 2;
      stderrErrorTimestamps.push(t);
      while (stderrErrorTimestamps.length > 0 && t - stderrErrorTimestamps[0] > windowMs) {
        stderrErrorTimestamps.shift();
      }
      if (stderrErrorTimestamps.length >= threshold) {
        stderrErrorTimestamps.length = 0;
        if (lastDataPlaneEofAt !== null && t - lastDataPlaneEofAt <= windowMs) {
          const eofWindowMs = Number.isFinite(recentEofWindowMs) && recentEofWindowMs > 0 ? recentEofWindowMs : 30_000;
          consecutiveEofBursts = (lastEofBurstAt !== null && (t - lastEofBurstAt) <= eofWindowMs)
            ? consecutiveEofBursts + 1
            : 1;
          lastEofBurstAt = t;
        }
        burstTriggered = true;
        if (DPI_RESET_ERROR_CODES.has(errorCode)) {
          consecutiveResetBursts = lastResetBurstAt !== null && t - lastResetBurstAt <= 60_000 ? consecutiveResetBursts + 1 : 1;
          lastResetBurstAt = t;
          const dpiRes = recordDpiResetAndRotate();
          if (!dpiRes.circuitBreakerTripped) {
            void triggerFastRenew('isp_dpi_handshake_reset');
          }
          return;
        }
        void verifyAndRecoverDeadSlot('stderr_burst');
      }
    }
    if (!burstTriggered && !renewing && errorCode === 'DATA_PLANE_UPSTREAM_REFUSED') {
      void verifyAndRecoverDeadSlot('upstream_refused');
    }
  }

  function observeLocalConflictProbeFailure(info = {}) {
    const tcpMs = typeof info?.clientToOriginMs === 'number' && Number.isFinite(info.clientToOriginMs)
      ? info.clientToOriginMs
      : null;
    if (info?.tcpOk === true && tcpMs !== null && tcpMs >= 0 && tcpMs <= 2) {
      consecutiveHijackProbeFailures += 1;
      const hasRecentHijackDataPlaneErr = lastHijackDataPlaneErrAt !== null && (now() - lastHijackDataPlaneErrAt) <= 60_000;
      if (consecutiveHijackProbeFailures >= 2 || hasRecentHijackDataPlaneErr) {
        localConflictHint = Object.freeze({
          code: 'THIRD_PARTY_TUN_HIJACK',
          clientToOriginMs: Math.max(0, Math.round(tcpMs)),
        });
      }
    } else if (info?.tcpOk === false || (tcpMs !== null && tcpMs > 10)) {
      consecutiveHijackProbeFailures = 0;
      localConflictHint = null;
      lastHijackDataPlaneErrAt = null;
    }
  }

  async function notifyExitProbeFailed(info = {}) {
    if (!proxy.isRunning()) {
      return { slotAlive: null, triggered: false };
    }
    observeLocalConflictProbeFailure(info);
    if (pending || renewing || !activeOriginInfo) {
      return { slotAlive: null, triggered: false };
    }
    const probeEpoch = epoch;
    consecutiveExitProbeFailures += 1;
    const res = await verifyAndRecoverDeadSlot('exit_probe_failed');
    if (
      probeEpoch === epoch
      && !shuttingDown
      && proxy.isRunning()
      && !res?.triggered
      && consecutiveExitProbeFailures === 1
      && !localConflictHint
      && typeof onQuickReprobeRequested === 'function'
      && Number.isFinite(quickReprobeDelayMs)
      && quickReprobeDelayMs >= 10
    ) {
      if (fastReprobeTimer === null) {
        fastReprobeTimer = schedule(() => {
          fastReprobeTimer = null;
          if (!shuttingDown && probeEpoch === epoch && proxy.isRunning() && !renewing && !pending && !localConflictHint) {
            Promise.resolve(onQuickReprobeRequested()).catch(() => {});
          }
        }, quickReprobeDelayMs);
        fastReprobeTimer?.unref?.();
      }
    } else if (consecutiveExitProbeFailures >= 2 || res?.triggered) {
      clearFastReprobeTimer();
    }
    return res;
  }

  function notifyExitProbeSucceeded() {
    resetDeadSlotSignals();
    return { cleared: true };
  }

  async function renew(activeEpoch, { forceNewBackend = false, topologyFingerprint = null } = {}) {
    if (activeEpoch !== epoch || pending || !proxy.isRunning()) return;
    if (typeof proxy.reloadConfig !== 'function') return;
    if (proxy.status?.()?.state === 'starting') {
      queuedImmediateRenew = true;
      if (forceNewBackend) queuedForceNewBackend = true;
      const remaining = currentExpiresAtMs !== null ? currentExpiresAtMs - leaseNow() : 0;
      if (remaining > minRetryRemainingMs) {
        if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
        const waitMs = Math.min(500, Math.max(100, remaining - 2_000));
        renewAtMs = leaseNow() + waitMs;
        renewTimer = schedule(() => {
          renewTimer = null;
          const forceNext = queuedForceNewBackend || forceNewBackend;
          queuedForceNewBackend = false;
          void renew(activeEpoch, { forceNewBackend: forceNext });
        }, waitMs);
        renewTimer?.unref?.();
      }
      return;
    }
    if (renewing) {
      queuedImmediateRenew = true;
      if (forceNewBackend) queuedForceNewBackend = true;
      return;
    }
    renewing = true;
    const renewT0 = now();
    audit('proxy_renewal_started', {});
    try {
      const activeBinary = resolveActiveBinary();
      if (!activeBinary || !hasBinary(activeBinary)) {
        throw fail('PROXY_BINARY_UNAVAILABLE', '本机内核不可用。');
      }
      if (currentExpiresAtMs !== null && leaseNow() >= currentExpiresAtMs) {
        throw fail('PROXY_CONFIG_UNAVAILABLE', '连接租约已到期。');
      }
      if (typeof auth.refreshIfExpiringWithin === 'function') {
        await auth.refreshIfExpiringWithin(preRefreshAccessMs);
      }
      if (activeEpoch !== epoch) return;
      const requestedMode = resolveEnvironmentMode();
      if (activeEnvironmentMode && requestedMode !== activeEnvironmentMode) {
        stop();
        return;
      }
      const transport = await loadTransport();
      if (activeEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) {
        stop();
        return;
      }
      const avoidEntryHosts = getActiveAvoidedEntryHosts();
      const envelope = await auth.productionConfig(transport, {
        stageOverride: 'lease_renew',
        environmentMode: requestedMode,
        capabilities: ['multi_exit_v1'],
        ...(avoidEntryHosts.length > 0 ? { avoidEntryHosts } : {}),
      });
      if (activeEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) {
        stop();
        return;
      }
      if (envelope?.data_source !== 'production' || !envelope.config
          || typeof envelope.expiresAt !== 'string') {
        throw fail('PROXY_CONFIG_INVALID', '生产配置校验失败。');
      }
      currentConfigRevision = envelope.configRevision ?? null;
      observeBindingRevision(envelope.bindingRevision);
      const envDigest = (typeof envelope?.exitPoolDigest === 'string' && /^[a-f0-9]{64}$/.test(envelope.exitPoolDigest))
        ? envelope.exitPoolDigest
        : (auth?.getLastExitPoolDigest?.() || null);
      audit('production_config_verified', {
        requestId: envelope.requestId, configRevision: envelope.configRevision,
        bindingRevision: envelope.bindingRevision,
      });
      const originMeta = await inspectOriginMetadata(envelope.config);
      if (activeEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) {
        stop();
        return;
      }
      const renewResult = await proxy.reloadConfig({
        binary: resolveActiveBinary() || binary,
        config: envelope.config,
        configPath,
        expiresAt: envelope.expiresAt,
        ...(forceNewBackend ? { forceRestart: true } : {}),
      });
      if (activeEpoch !== epoch) {
        stop();
        return;
      }
      if (envDigest) lastObservedExitPoolDigest = envDigest;
      try {
        onExitPoolUpdated?.(envelope.exitPool || [], {
          bindingRevision: envelope.bindingRevision,
          configRevision: envelope.configRevision,
          isRenewal: true,
          stopped: false,
        });
      } catch {}
      refreshHeartbeatCadence(activeEpoch);
      consecutiveRenewalFailures = 0;
      consecutiveOriginTcpTimeouts = 0;
      resetTopologyRenewBackoff();
      resetDeadSlotSignals({ preserveConflictHint: true });
      activeOriginInfo = {
        originHost: originMeta.originHost || null,
        originIp: originMeta.originIp || null,
        originPort: originMeta.originPort || 443,
      };
      if (originMeta.topologyFingerprint) {
        activeTopologyFingerprint = originMeta.topologyFingerprint;
      }
      emitOrigin({
        originHost: activeOriginInfo.originHost,
        originIp: activeOriginInfo.originIp,
        originPort: activeOriginInfo.originPort,
        dnsMs: originMeta.dnsMs ?? null,
        isRenewal: true,
        backendReused: Boolean(renewResult?.reused ?? renewResult?.backendReused),
      });
      audit('proxy_renewal_succeeded', {
        requestId: envelope.requestId, configRevision: envelope.configRevision,
        bindingRevision: envelope.bindingRevision,
      });
      const renewOkMs = Math.max(0, now() - renewT0);
      if (renewOkMs > 2500) {
        emitLatency({ trigger: 'error_slow', totalMs: renewOkMs, status: 'degraded', requestId: envelope.requestId || null });
      }
      armLeaseTimers(envelope.expiresAt, activeEpoch);
      if (proxy.isRunning() && proxy.status?.()?.state === 'running') {
        queueHeartbeat('running', { errorCode: null });
      }
    } catch (error) {
      if (activeEpoch !== epoch) return;
      const code = error?.code || 'PROXY_CONFIG_UNAVAILABLE';
      const renewMs = Math.max(0, now() - renewT0);
      const remaining = currentExpiresAtMs !== null ? currentExpiresAtMs - leaseNow() : 0;
      const canRetry = !fatalRenewalErrors.has(code) && proxy.isRunning() && remaining > minRetryRemainingMs;
      if (canRetry) {
        consecutiveRenewalFailures += 1;
        const escalate = consecutiveRenewalFailures >= 2;
        audit('proxy_renewal_retry_scheduled', { code, status: error?.status, requestId: error?.requestId });
        if (!error?._telemetryRecorded) {
          emitTelemetry({
            category: 'tunnel', action: 'lease_renew_retry', stage: 'lease_renew',
            status: escalate ? 'error' : 'warn', severity: escalate ? 'error' : 'warn', errorCode: code,
            httpStatus: error?.status ?? null, durationMs: renewMs,
            requestId: error?.requestId || null, retryable: true,
          });
        }
        if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
        const stepDelay = backoffSteps[Math.min(consecutiveRenewalFailures - 1, backoffSteps.length - 1)];
        const baseDelay = code === 'PROXY_START_PENDING' ? 500 : stepDelay;
        const nextDelay = Math.min(baseDelay, Math.max(200, remaining - 2_000));
        renewAtMs = leaseNow() + nextDelay;
        renewTimer = schedule(() => {
          renewTimer = null;
          void renew(activeEpoch, { forceNewBackend });
        }, nextDelay);
        renewTimer?.unref?.();
        return;
      }
      if (topologyFingerprint && topologyFingerprint === lastAttemptedTopologyFingerprint) {
        const delayIdx = Math.min(topologyRenewFailureCount, topologyBackoffSteps.length - 1);
        topologyRenewBlockedUntilMs = now() + topologyBackoffSteps[delayIdx];
        topologyRenewFailureCount += 1;
      }
      audit('proxy_renewal_failed', { code, status: error?.status, requestId: error?.requestId });
      if (!error?._telemetryRecorded) {
        emitTelemetry({
          category: 'tunnel', action: 'lease_renew_failed', stage: 'lease_renew',
          status: 'error', errorCode: code,
          httpStatus: error?.status ?? null, durationMs: renewMs,
          requestId: error?.requestId || null, retryable: false,
        });
        emitLatency({
          trigger: 'error_slow', totalMs: renewMs,
          status: code === 'REQUEST_TIMEOUT' ? 'timeout' : 'error',
          errorCode: code, requestId: error?.requestId || null,
        });
      }
      stop();
    } finally {
      renewing = false;
      if (queuedImmediateRenew && activeEpoch === epoch && proxy.isRunning() && proxy.status?.()?.state !== 'starting') {
        const forceNext = queuedForceNewBackend;
        queuedImmediateRenew = false;
        queuedForceNewBackend = false;
        if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
        void renew(activeEpoch, { forceNewBackend: forceNext });
      } else if (activeEpoch !== epoch || !proxy.isRunning()) {
        queuedImmediateRenew = false;
        queuedForceNewBackend = false;
      }
    }
  }

  function notifySessionRefreshed() {
    if (pending || proxy.status?.()?.state === 'starting') {
      queuedImmediateRenew = true;
      return;
    }
    if (!proxy.isRunning() || typeof proxy.reloadConfig !== 'function') return;
    if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
    void renew(epoch);
  }

  async function reconnectAfterResumeExpiry() {
    if (shuttingDown || resumeReconnecting) return;
    resumeReconnecting = true;
    audit('proxy_resume_auto_reconnect_started', {});
    try {
      await stopAndWait(2500, { keepResumeReconnect: true });
      const postStopEpoch = epoch;
      if (shuttingDown || !resumeReconnecting || postStopEpoch !== epoch) return;
      if (typeof auth?.snapshot !== 'function' || auth.snapshot()?.status !== 'authenticated') return;
      if (pending || proxy.isRunning()) return;
      cachedPhysicalDns = null;
      cachedHostIps.clear();
      await start();
      if (postStopEpoch === epoch && proxy.isRunning()) {
        audit('proxy_resume_auto_reconnect_succeeded', {});
        emitTelemetry({
          category: 'tunnel', action: 'resume_auto_reconnect_succeeded', stage: 'core_start',
          status: 'ok', retryable: false,
        });
      }
    } catch (error) {
      audit('proxy_resume_auto_reconnect_failed', {
        code: error?.code || 'PROXY_CONFIG_UNAVAILABLE',
        status: error?.status,
        requestId: error?.requestId,
      });
    } finally {
      resumeReconnecting = false;
    }
  }

  function notifySystemResume({ force = true } = {}) {
    if (pending || resumeReconnecting) return;
    if (typeof proxy.reloadConfig !== 'function') return;
    const t = now();
    if (!proxy.isRunning()) {
      const recentlyExpiredOnWake = lastLeaseExpiredStopAtMs !== null
        && (t - lastLeaseExpiredStopAtMs) >= 0
        && (t - lastLeaseExpiredStopAtMs) <= 10_000;
      if (recentlyExpiredOnWake && !shuttingDown
          && typeof auth?.snapshot === 'function'
          && auth.snapshot()?.status === 'authenticated') {
        lastLeaseExpiredStopAtMs = null;
        void reconnectAfterResumeExpiry();
      }
      return;
    }
    const leaseTime = leaseNow();
    if (currentExpiresAtMs !== null && leaseTime >= currentExpiresAtMs) {
      audit('proxy_lease_expired', { code: 'PROXY_LEASE_EXPIRED' });
      emitTelemetry({
        category: 'tunnel', action: 'lease_expired_on_resume', stage: 'lease_renew',
        status: 'error', errorCode: 'PROXY_LEASE_EXPIRED', retryable: true,
      });
      const canAutoReconnect = !shuttingDown
        && typeof auth?.snapshot === 'function'
        && auth.snapshot()?.status === 'authenticated';
      if (canAutoReconnect) {
        void reconnectAfterResumeExpiry();
      } else {
        stop();
      }
      return;
    }
    if (!force && renewAtMs !== null && leaseTime < renewAtMs) return;
    audit('proxy_resume_renewal', {});
    if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
    if (force) {
      // System sleep invalidates router NAT mappings and can change Wi-Fi/DNS; clear DNS/IP caches
      // and force a clean Backend B2 socket pool rather than reusing stale half-open TCP streams.
      cachedPhysicalDns = null;
      cachedHostIps.clear();
    }
    void renew(epoch, { forceNewBackend: Boolean(force) });
  }

  function notifyProxyStateChange(nextStatus) {
    const nextState = nextStatus?.state;
    if (nextState === 'running') {
      ensureHeartbeatTimer(epoch);
      queueHeartbeat('running', { errorCode: null });
    } else if (nextState === 'stopping') {
      clearHeartbeatTimers();
    } else if (nextState === 'starting') {
      queueHeartbeat('starting', { errorCode: null });
    } else if (nextState === 'degraded') {
      const code = typeof nextStatus?.errorCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(nextStatus.errorCode)
        ? nextStatus.errorCode
        : null;
      queueHeartbeat('degraded', { errorCode: code });
    } else if (nextState === 'stopped' || nextState === 'failed' || nextState === 'error') {
      clearHeartbeatTimers();
      const rawCode = nextState === 'stopped'
        ? null
        : (nextStatus?.lastExitCategory || nextStatus?.errorCode || (nextState === 'failed' ? 'PROXY_FRONTEND_EXITED' : null));
      const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : null;
      queueHeartbeat(nextState, { errorCode: code });
    }
    if (nextState === 'running' && queuedImmediateRenew && !pending && !renewing && proxy.isRunning()) {
      const forceNext = queuedForceNewBackend;
      queuedImmediateRenew = false;
      queuedForceNewBackend = false;
      if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
      void renew(epoch, { forceNewBackend: forceNext });
      return;
    }
    if ((nextState === 'failed' || nextState === 'stopped') && currentExpiresAtMs !== null && !pending && !renewing) {
      clearTimers();
      clearHeartbeatTimers();
      currentExpiresAtMs = null;
      renewAtMs = null;
      queuedImmediateRenew = false;
      queuedForceNewBackend = false;
      resetRuntimeWatchers();
      if (nextState === 'failed') {
        const crashCode = nextStatus?.lastExitCategory || 'PROXY_FRONTEND_EXITED';
        audit('proxy_process_exited', { code: crashCode });
        emitTelemetry({
          category: 'tunnel',
          action: 'core_process_crashed',
          stage: 'core_crash',
          status: 'error',
          severity: 'fatal',
          errorCode: crashCode,
          retryable: true,
        });
      }
    }
  }

  async function start() {
    if (pending || proxy.isRunning() || proxy.status?.()?.state === 'reloading') {
      throw fail('PROXY_ALREADY_RUNNING', '连接已在进行中。');
    }
    const activeBinary = resolveActiveBinary();
    if (!activeBinary || !hasBinary(activeBinary)) {
      const unavailable = fail('PROXY_BINARY_UNAVAILABLE', '本机内核不可用。');
      audit('proxy_start_failed', unavailable);
      emitTelemetry({
        category: 'tunnel', action: 'core_start_failed', stage: 'core_start',
        status: 'error', severity: 'fatal', errorCode: 'PROXY_BINARY_UNAVAILABLE', retryable: false,
      });
      unavailable._telemetryRecorded = true;
      throw unavailable;
    }
    const startedEpoch = epoch;
    const startT0 = now();
    let preparedDnsMs = null;
    pending = true;
    lastLeaseExpiredStopAtMs = null;
    queuedImmediateRenew = false;
    queuedForceNewBackend = false;
    audit('proxy_start_requested', {});
    try {
      const requestedMode = resolveEnvironmentMode();
      if (typeof auth.refreshIfExpiringWithin === 'function') {
        await auth.refreshIfExpiringWithin(preRefreshAccessMs);
      }
      if (startedEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) throw fail('PROXY_START_CANCELLED', '已取消本地连接。');
      const transport = await loadTransport();
      if (startedEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) throw fail('PROXY_START_CANCELLED', '已取消本地连接。');
      clearDpiBreakerState({ clearAvoidedHosts: false });
      const avoidEntryHosts = getActiveAvoidedEntryHosts();
      const envelope = await auth.productionConfig(transport, {
        environmentMode: requestedMode,
        capabilities: ['multi_exit_v1'],
        ...(avoidEntryHosts.length > 0 ? { avoidEntryHosts } : {}),
      });
      if (startedEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) throw fail('PROXY_START_CANCELLED', '已取消本地连接。');
      if (envelope?.data_source !== 'production' || !envelope.config
          || typeof envelope.expiresAt !== 'string') {
        throw fail('PROXY_CONFIG_INVALID', '生产配置校验失败。');
      }
      currentConfigRevision = envelope.configRevision ?? null;
      observeBindingRevision(envelope.bindingRevision);
      const envDigest = (typeof envelope?.exitPoolDigest === 'string' && /^[a-f0-9]{64}$/.test(envelope.exitPoolDigest))
        ? envelope.exitPoolDigest
        : (auth?.getLastExitPoolDigest?.() || null);
      audit('production_config_verified', {
        requestId: envelope.requestId, configRevision: envelope.configRevision,
        bindingRevision: envelope.bindingRevision,
      });
      const originMeta = await inspectOriginMetadata(envelope.config);
      preparedDnsMs = originMeta.dnsMs ?? null;
      if (startedEpoch !== epoch || resolveEnvironmentMode() !== requestedMode) throw fail('PROXY_START_CANCELLED', '已取消本地连接。');
      const started = await proxy.startConfig({
        binary: resolveActiveBinary() || binary,
        config: envelope.config,
        configPath,
        expiresAt: envelope.expiresAt,
      });
      if (envDigest) lastObservedExitPoolDigest = envDigest;
      try {
        onExitPoolUpdated?.(envelope.exitPool || [], {
          bindingRevision: envelope.bindingRevision,
          configRevision: envelope.configRevision,
          isRenewal: false,
          stopped: false,
        });
      } catch {}
      refreshHeartbeatCadence(startedEpoch);
      activeEnvironmentMode = requestedMode;
      consecutiveRenewalFailures = 0;
      consecutiveOriginTcpTimeouts = 0;
      resetDeadSlotSignals();
      activeOriginInfo = {
        originHost: originMeta.originHost || null,
        originIp: originMeta.originIp || null,
        originPort: originMeta.originPort || 443,
      };
      activeTopologyFingerprint = originMeta.topologyFingerprint || null;
      armLeaseTimers(envelope.expiresAt, startedEpoch);
      emitOrigin({
        originHost: activeOriginInfo.originHost,
        originIp: activeOriginInfo.originIp,
        originPort: activeOriginInfo.originPort,
        dnsMs: preparedDnsMs,
        connectDurationMs: Math.max(0, now() - startT0),
        isRenewal: false,
      });
      return started;
    } catch (error) {
      stop();
      const code = allowedErrors.has(error?.code) ? error.code : 'PROXY_CONFIG_UNAVAILABLE';
      const durationMs = Math.max(0, now() - startT0);
      const wrapped = fail(
        code,
        code === 'THIRD_PARTY_TUN_CONFLICT'
          ? '检测到宿主机已开启第三方 TUN 代理冲突，请检查系统网络或切换接入方式。'
          : '连接配置暂不可用。',
      );
      wrapped.status = error?.status;
      wrapped.requestId = error?.requestId;
      if (error?.details && typeof error.details === 'object' && !Array.isArray(error.details)) {
        wrapped.details = error.details;
      }
      audit('proxy_start_failed', wrapped);
      if (!error?._telemetryRecorded) {
        const failStage = code === 'PROXY_DNS_ERROR' ? 'dns_probe' : 'core_start';
        const isWarn = code === 'THIRD_PARTY_TUN_CONFLICT' || code === 'PROXY_START_CANCELLED';
        emitTelemetry({
          category: 'tunnel',
          action: `${failStage}_failed`,
          stage: failStage,
          status: isWarn ? 'warn' : 'error',
          errorCode: code,
          httpStatus: error?.status ?? null,
          durationMs,
          requestId: error?.requestId || null,
        });
        if (!isWarn) {
          emitLatency({
            trigger: 'connect',
            dnsMs: preparedDnsMs,
            totalMs: durationMs,
            status: code === 'PROXY_LISTEN_TIMEOUT' || code === 'REQUEST_TIMEOUT' ? 'timeout' : 'error',
            errorCode: code,
            requestId: error?.requestId || null,
          });
        }
      }
      wrapped._telemetryRecorded = true;
      throw wrapped;
    } finally {
      pending = false;
      if (queuedImmediateRenew && startedEpoch === epoch && proxy.isRunning() && proxy.status?.()?.state !== 'starting') {
        const forceNext = queuedForceNewBackend;
        queuedImmediateRenew = false;
        queuedForceNewBackend = false;
        if (renewTimer !== null) { cancelSchedule(renewTimer); renewTimer = null; }
        void renew(startedEpoch, { forceNewBackend: forceNext });
      }
    }
  }

  return Object.freeze({
    start,
    stop,
    stopAndWait,
    shutdownAndReport,
    status: () => {
      const base = proxy.status();
      if (resumeReconnecting && base && base.state !== 'running') {
        return { ...base, state: 'starting' };
      }
      if (base && base.state === 'running' && (localConflictHint || ispDpiResetDetected)) {
        return {
          ...base,
          ...(localConflictHint ? { localConflictHint } : {}),
          ...(ispDpiResetDetected ? { ispDpiResetDetected: true, lastErrorCode: 'ISP_TLS_HANDSHAKE_RESET' } : {}),
        };
      }
      return base;
    },
    notifySessionRefreshed,
    notifySystemResume,
    notifyProxyStateChange,
    notifyDataPlaneError,
    notifyExitProbeFailed,
    notifyExitProbeSucceeded,
    triggerFastRenew,
    requestEmergencyFailover,
    refreshHeartbeatCadence,
    syncRoutingSettings: () => {
      if (!proxy.isRunning()) return false;
      notifySessionRefreshed();
      return true;
    },
  });
}
