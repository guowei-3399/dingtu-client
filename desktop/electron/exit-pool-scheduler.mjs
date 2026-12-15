import { LOCAL_PROXY } from './runtime-contract.mjs';

export const DENSITY_WARN_THRESHOLD = 3;
export const FAILURE_WINDOW_MS = 60_000;
export const FAILURE_THRESHOLD = 3;
export const ANTI_FLAP_LOCK_MS = 600_000;
export const RECOVERY_PROBES_REQUIRED = 2;

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const EXIT_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const GOOGLE_PROVIDERS = new Set(['antigravity', 'gemini', 'google', 'gemini-cli', 'google-ai']);
const OPENAI_PROVIDERS = new Set(['codex', 'openai', 'chatgpt']);
const ANTHROPIC_PROVIDERS = new Set(['claude', 'claude-code', 'anthropic']);

const TRANSPORT_FAILURE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'ENOTFOUND',
  'ERR_SOCKET_CLOSED',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'REQUEST_TIMEOUT',
  'NETWORK_ERROR',
  'PROXY_CONNECT_FAILED',
  'PROXY_UNREACHABLE',
]);

const NON_TRANSPORT_HTTP_STATUSES = new Set([400, 401, 403, 404, 429]);
const NON_TRANSPORT_ERROR_CODES = new Set([
  'VALIDATION_REQUIRED',
  'AUTH_REQUIRED',
  'SESSION_INVALID',
  'REFRESH_REPLAY',
  'REFRESH_INVALID',
  'ACCOUNT_DISABLED',
  'OAUTH_ERROR',
  'OAUTH_CANCELLED',
  'OAUTH_ACCESS_DENIED',
  'INVALID_GRANT',
  'QUOTA_EXHAUSTED',
  'MODEL_CAPACITY_EXHAUSTED',
  'RESOURCE_EXHAUSTED',
]);

/**
 * Maps provider identifiers into canonical quota/risk isolation families
 * (`google`, `openai`, `anthropic`, or lowercased provider name).
 */
export function normalizeProviderFamily(provider) {
  const clean = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (!clean) return 'default';
  if (GOOGLE_PROVIDERS.has(clean)) return 'google';
  if (OPENAI_PROVIDERS.has(clean)) return 'openai';
  if (ANTHROPIC_PROVIDERS.has(clean)) return 'anthropic';
  return clean;
}

/**
 * Classifies whether an error represents a proxy/tunnel/transport failure eligible
 * to count toward the 60s x 3 standby failover threshold.
 * Excludes HTTP 400/401/403/404/429, account validation challenges, OAuth rejections,
 * and AI model-capacity 503 responses.
 */
export function isTransportExitFailure(error) {
  if (!error) return false;
  const code = typeof error?.code === 'string' ? error.code.trim().toUpperCase() : '';
  if (code && NON_TRANSPORT_ERROR_CODES.has(code)) return false;

  const statusCandidates = [error?.status, error?.httpStatus, error?.statusCode]
    .filter(v => Number.isInteger(v));
  for (const status of statusCandidates) {
    if (NON_TRANSPORT_HTTP_STATUSES.has(status)) return false;
    if (status === 503 && error?.isProxyConnect !== true) return false;
  }

  if (error?.isProxyTransport === true || error?.isProxyConnect === true) return true;

  if (code) {
    if (TRANSPORT_FAILURE_CODES.has(code)) return true;
    if (code.startsWith('DATA_PLANE_UPSTREAM_') || code.startsWith('LOOPBACK_RELAY_') || code.startsWith('TUNNEL_')) {
      return true;
    }
  }

  const msg = typeof error?.message === 'string' ? error.message : String(error || '');
  if (!msg) return false;
  if (/\b(?:model\s*capacity|overloaded|resource_exhausted|validation_required)\b/i.test(msg)) {
    return false;
  }
  if (/\b(?:econnreset|econnrefused|etimedout|epipe|ehostunreach|enetunreach|err_socket_closed)\b/i.test(msg)) {
    return true;
  }
  if (/(?:socket hang up|tls handshake timeout|client network socket disconnected|proxy connect.*(?:failed|timed out|refused|reset)|tunnel.*(?:failed|refused|reset|timeout))/i.test(msg)) {
    return true;
  }
  return false;
}

function buildExitGeoFromEntry(exit) {
  if (!exit || typeof exit !== 'object') return null;
  return Object.freeze({
    countryCode: exit.countryCode,
    regionLabel: exit.regionLabel,
    timezone: exit.timezone,
    locale: exit.locale,
  });
}

function countPrimaryFamilyAccounts(accounts = [], primaryPool = []) {
  const primarySet = new Set(primaryPool.map(ex => ex.allocationId));
  const countsByExit = new Map();
  for (const ex of primaryPool) {
    countsByExit.set(ex.allocationId, new Map());
  }
  for (const acc of Array.isArray(accounts) ? accounts : []) {
    const allocId = typeof acc?.boundAllocationId === 'string' ? acc.boundAllocationId : null;
    if (!allocId || !primarySet.has(allocId)) continue;
    const family = normalizeProviderFamily(acc?.appId || acc?.provider);
    const familyMap = countsByExit.get(allocId);
    familyMap.set(family, (familyMap.get(family) || 0) + 1);
  }
  return countsByExit;
}

/**
 * Manages client-side sticky primary exit allocation, same-family density governance,
 * 60s x 3 transport-failure failover onto standby exits, 10m anti-flap lock, and
 * 2-probe recovery switchback per Main Contract v1.56 §45.4.
 */
export function createExitPoolScheduler({
  now = Date.now,
  onStateChange = null,
  onAllExitsUnavailable = null,
  allUnavailableCooldownMs = 30_000,
} = {}) {
  let exitPool = Object.freeze([]);
  let poolById = new Map();
  const lastKnownById = new Map();
  let poolMeta = Object.freeze({ bindingRevision: null, configRevision: null, stopped: true });
  const failovers = new Map();
  const failureWindows = new Map();
  let lastAllUnavailableAt = Number.NEGATIVE_INFINITY;

  function notifyChanged(reason) {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange({ reason, exitPool, poolMeta });
      } catch {}
    }
  }

  function notifyAllExitsUnavailable({ failedAllocationId = null, reason = 'all_exits_unavailable', currentNow = Math.round(now()) } = {}) {
    if (typeof onAllExitsUnavailable !== 'function') return false;
    const cooldown = Math.max(0, Number(allUnavailableCooldownMs) || 0);
    if (currentNow - lastAllUnavailableAt < cooldown) return false;
    lastAllUnavailableAt = currentNow;
    try {
      void Promise.resolve(onAllExitsUnavailable({
        failedAllocationId: typeof failedAllocationId === 'string' && EXIT_ID_RE.test(failedAllocationId) ? failedAllocationId : null,
        reason,
      })).catch(() => {});
    } catch {}
    return true;
  }

  function trimFailures(allocationId, currentNow) {
    const list = failureWindows.get(allocationId);
    if (!list || list.length === 0) return [];
    const cutoff = currentNow - FAILURE_WINDOW_MS;
    const kept = list.filter(ts => ts >= cutoff);
    if (kept.length === 0) {
      failureWindows.delete(allocationId);
    } else {
      failureWindows.set(allocationId, kept);
    }
    return kept;
  }

  function rankStandbyCandidates(standbys, failedExit) {
    const targetCountry = failedExit?.countryCode || '';
    const targetRegion = failedExit?.regionLabel || '';
    return [...standbys].sort((a, b) => {
      const aCountryMatch = a.countryCode === targetCountry ? 0 : 1;
      const bCountryMatch = b.countryCode === targetCountry ? 0 : 1;
      if (aCountryMatch !== bCountryMatch) return aCountryMatch - bCountryMatch;
      const aRegionMatch = a.regionLabel === targetRegion ? 0 : 1;
      const bRegionMatch = b.regionLabel === targetRegion ? 0 : 1;
      if (aRegionMatch !== bRegionMatch) return aRegionMatch - bRegionMatch;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.localPort - b.localPort;
    });
  }

  function pickFallbackExitForPrimary(failedExit, { providerFamily = null, accounts = [] } = {}) {
    const healthyStandbys = exitPool.filter(item => item.role === 'standby' && item.health === 'healthy');
    if (healthyStandbys.length > 0) {
      return rankStandbyCandidates(healthyStandbys, failedExit)[0];
    }
    const failedId = failedExit?.allocationId || null;
    const healthySiblingPrimaries = exitPool.filter(
      item => item.role === 'primary'
        && item.health === 'healthy'
        && item.allocationId !== failedId
        && !failovers.has(item.allocationId),
    );
    if (healthySiblingPrimaries.length === 0) return null;
    const targetCountry = failedExit?.countryCode || '';
    const family = providerFamily ? normalizeProviderFamily(providerFamily) : null;
    const countsByExit = family ? countPrimaryFamilyAccounts(accounts, healthySiblingPrimaries) : null;
    const ranked = [...healthySiblingPrimaries].sort((a, b) => {
      const aCountryMatch = a.countryCode === targetCountry ? 0 : 1;
      const bCountryMatch = b.countryCode === targetCountry ? 0 : 1;
      if (aCountryMatch !== bCountryMatch) return aCountryMatch - bCountryMatch;
      if (countsByExit && family) {
        const aCount = countsByExit.get(a.allocationId)?.get(family) || 0;
        const bCount = countsByExit.get(b.allocationId)?.get(family) || 0;
        if (aCount !== bCount) return aCount - bCount;
      }
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.localPort - b.localPort;
    });
    return ranked[0];
  }

  function isValidFallbackForPrimary(candidate, failedPrimaryId) {
    if (!candidate || candidate.health !== 'healthy') return false;
    if (candidate.role === 'standby') return true;
    if (candidate.role === 'primary') {
      const anyHealthyStandby = exitPool.some(item => item.role === 'standby' && item.health === 'healthy');
      if (anyHealthyStandby) return false;
      return candidate.allocationId !== failedPrimaryId && !failovers.has(candidate.allocationId);
    }
    return false;
  }

  function ensurePrimaryFailover(primaryId, reason, currentNow, { providerFamily = null, accounts = [] } = {}) {
    const referenceExit = poolById.get(primaryId) || lastKnownById.get(primaryId) || null;
    let entry = failovers.get(primaryId);
    if (entry) {
      const existingFallback = entry.standbyAllocationId ? poolById.get(entry.standbyAllocationId) : null;
      if (!isValidFallbackForPrimary(existingFallback, primaryId)) {
        const replacement = pickFallbackExitForPrimary(referenceExit, { providerFamily, accounts });
        if (!replacement) {
          notifyAllExitsUnavailable({ failedAllocationId: primaryId, reason, currentNow });
          throw fail('PRIMARY_EXIT_UNAVAILABLE', '主出口不可用且当前无可用健康备选出口。', {
            allocationId: primaryId,
          });
        }
        entry = {
          ...entry,
          reason: entry.reason || reason,
          standbyAllocationId: replacement.allocationId,
          recoveryProbes: 0,
        };
        failovers.set(primaryId, entry);
      }
      return { failover: entry, standbyExit: poolById.get(entry.standbyAllocationId) };
    }

    const fallbackExit = pickFallbackExitForPrimary(referenceExit, { providerFamily, accounts });
    if (!fallbackExit) {
      notifyAllExitsUnavailable({ failedAllocationId: primaryId, reason, currentNow });
      throw fail('PRIMARY_EXIT_UNAVAILABLE', '主出口不可用且当前无可用健康备选出口。', {
        allocationId: primaryId,
      });
    }
    entry = {
      reason,
      triggeredAtMs: currentNow,
      lockedUntilMs: currentNow + ANTI_FLAP_LOCK_MS,
      standbyAllocationId: fallbackExit.allocationId,
      recoveryProbes: 0,
    };
    failovers.set(primaryId, entry);
    failureWindows.delete(primaryId);
    notifyChanged('failover_activated');
    return { failover: entry, standbyExit: fallbackExit };
  }

  function updateExitPool(nextPool = [], meta = {}) {
    const currentNow = Math.round(now());
    const normalized = Array.isArray(nextPool) && nextPool.length >= 2
      ? Object.freeze(nextPool.map(item => Object.freeze({ ...item })))
      : Object.freeze([]);
    const nextMap = new Map();
    for (const item of normalized) {
      nextMap.set(item.allocationId, item);
      lastKnownById.set(item.allocationId, item);
    }

    exitPool = normalized;
    poolById = nextMap;
    poolMeta = Object.freeze({
      bindingRevision: meta?.bindingRevision || null,
      configRevision: meta?.configRevision || null,
      stopped: Boolean(meta?.stopped) || normalized.length === 0,
    });

    if (normalized.length === 0) {
      failovers.clear();
      failureWindows.clear();
      notifyChanged('pool_cleared');
      return;
    }

    let changed = false;
    for (const [primaryId, existing] of [...failovers.entries()]) {
      const currentPrimary = nextMap.get(primaryId);
      if (!currentPrimary || (currentPrimary.role === 'primary' && currentPrimary.health === 'healthy'
          && (existing.reason === 'server_unhealthy' || existing.reason === 'primary_removed'))) {
        failovers.delete(primaryId);
        failureWindows.delete(primaryId);
        changed = true;
      }
    }

    for (const item of normalized) {
      if (item.role === 'primary' && item.health === 'unhealthy' && !failovers.has(item.allocationId)) {
        const fallbackExit = pickFallbackExitForPrimary(item);
        if (!fallbackExit) {
          notifyAllExitsUnavailable({
            failedAllocationId: item.allocationId,
            reason: 'server_unhealthy',
            currentNow,
          });
        }
        failovers.set(item.allocationId, {
          reason: 'server_unhealthy',
          triggeredAtMs: currentNow,
          lockedUntilMs: currentNow + ANTI_FLAP_LOCK_MS,
          standbyAllocationId: fallbackExit ? fallbackExit.allocationId : null,
          recoveryProbes: 0,
        });
        failureWindows.delete(item.allocationId);
        changed = true;
      } else if (item.role === 'primary' && item.health !== 'healthy' && failovers.has(item.allocationId)) {
        const existing = failovers.get(item.allocationId);
        if (existing.recoveryProbes !== 0) {
          failovers.set(item.allocationId, { ...existing, recoveryProbes: 0 });
          changed = true;
        }
      }
    }

    for (const [primaryId, existing] of failovers.entries()) {
      const currentPrimary = nextMap.get(primaryId);
      const currentFallback = existing.standbyAllocationId ? nextMap.get(existing.standbyAllocationId) : null;
      if (!isValidFallbackForPrimary(currentFallback, primaryId)) {
        const nextFallback = pickFallbackExitForPrimary(currentPrimary || lastKnownById.get(primaryId));
        failovers.set(primaryId, {
          ...existing,
          standbyAllocationId: nextFallback ? nextFallback.allocationId : null,
        });
        changed = true;
      }
    }

    if (changed || normalized.length >= 2) {
      notifyChanged('pool_updated');
    }
  }

  function selectPrimaryForNewAccount({ provider, accounts = [], strictExitDensityCap = false, excludeAccountId = null } = {}) {
    if (exitPool.length < 2) return null;
    const family = normalizeProviderFamily(provider);
    const filteredAccounts = excludeAccountId
      ? (Array.isArray(accounts) ? accounts.filter(acc => acc?.id !== excludeAccountId) : [])
      : (Array.isArray(accounts) ? accounts : []);
    const primaries = exitPool.filter(item => item.role === 'primary');
    const countsByExit = countPrimaryFamilyAccounts(filteredAccounts, primaries);

    const healthyAvailable = primaries.filter(item => item.health === 'healthy' && !failovers.has(item.allocationId));
    const candidates = healthyAvailable.length > 0
      ? healthyAvailable
      : primaries.filter(item => item.health === 'healthy');

    if (candidates.length === 0) {
      throw fail('PRIMARY_EXIT_UNAVAILABLE', '当前无可用的主出口节点。');
    }

    const sorted = [...candidates].sort((a, b) => {
      const aCount = countsByExit.get(a.allocationId)?.get(family) || 0;
      const bCount = countsByExit.get(b.allocationId)?.get(family) || 0;
      if (aCount !== bCount) return aCount - bCount;
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.localPort - b.localPort;
    });

    const chosen = sorted[0];
    const familyCount = countsByExit.get(chosen.allocationId)?.get(family) || 0;
    if (strictExitDensityCap && familyCount >= DENSITY_WARN_THRESHOLD) {
      throw fail(
        'EXIT_DENSITY_CAP_REACHED',
        `同平台（${family}）在所有主出口均已达到 ${DENSITY_WARN_THRESHOLD} 个账号上限，已阻止继续叠加登录。`,
        { providerFamily: family, count: familyCount, threshold: DENSITY_WARN_THRESHOLD },
      );
    }

    return Object.freeze({
      exit: chosen,
      providerFamily: family,
      familyCount,
      projectedFamilyCount: familyCount + 1,
      densityWarning: familyCount + 1 > DENSITY_WARN_THRESHOLD || familyCount >= DENSITY_WARN_THRESHOLD,
    });
  }

  function resolveAccountExitRoute({
    account = null,
    provider = null,
    accounts = [],
    defaultExitGeo = null,
    strictExitDensityCap = false,
  } = {}) {
    const resolvedProvider = provider || account?.appId || account?.provider || '';
    const family = normalizeProviderFamily(resolvedProvider);

    if (exitPool.length < 2) {
      return Object.freeze({
        mode: 'single_exit',
        proxyUrl: LOCAL_PROXY.http,
        localPort: LOCAL_PROXY.port,
        outboundTag: 'noya-device',
        exitGeo: defaultExitGeo || null,
        providerFamily: family,
        boundAllocationId: typeof account?.boundAllocationId === 'string' ? account.boundAllocationId : null,
        activeAllocationId: null,
        role: 'primary',
        health: 'healthy',
        countryCode: defaultExitGeo?.countryCode || null,
        regionLabel: defaultExitGeo?.regionLabel || null,
        egressIpMasked: defaultExitGeo?.egressIpMasked || null,
        failoverActive: false,
        lockedUntilMs: null,
        familyCount: 0,
        densityThreshold: DENSITY_WARN_THRESHOLD,
        densityWarning: false,
      });
    }

    const currentNow = Math.round(now());
    const primaries = exitPool.filter(item => item.role === 'primary');
    const countsByExit = countPrimaryFamilyAccounts(accounts, primaries);
    let targetPrimaryId = typeof account?.boundAllocationId === 'string' ? account.boundAllocationId : null;
    let selectedFromAuto = false;

    if (!targetPrimaryId) {
      const pick = selectPrimaryForNewAccount({
        provider: resolvedProvider,
        accounts,
        strictExitDensityCap,
        excludeAccountId: account?.id || null,
      });
      targetPrimaryId = pick.exit.allocationId;
      selectedFromAuto = true;
    }

    const boundExit = poolById.get(targetPrimaryId) || null;
    const rawBoundCount = boundExit && boundExit.role === 'primary'
      ? (countsByExit.get(targetPrimaryId)?.get(family) || 0)
      : 0;
    const effectiveFamilyCount = selectedFromAuto || (account && account.boundAllocationId === targetPrimaryId)
      ? Math.max(1, rawBoundCount)
      : rawBoundCount;

    // If the bound allocation vanished from exitPool, or server marked it unhealthy, or it tripped failover:
    const needsFailover = !boundExit
      || boundExit.role !== 'primary'
      || boundExit.health === 'unhealthy'
      || failovers.has(targetPrimaryId);

    if (needsFailover) {
      const reason = !boundExit
        ? 'primary_removed'
        : boundExit.health === 'unhealthy'
          ? 'server_unhealthy'
          : (failovers.get(targetPrimaryId)?.reason || 'transport_failures');
      const { failover, standbyExit } = ensurePrimaryFailover(targetPrimaryId, reason, currentNow, {
        providerFamily: family,
        accounts,
      });
      return Object.freeze({
        mode: 'multi_exit',
        proxyUrl: `http://${LOCAL_PROXY.host}:${standbyExit.localPort}`,
        localPort: standbyExit.localPort,
        outboundTag: standbyExit.outboundTag,
        exitGeo: buildExitGeoFromEntry(standbyExit),
        providerFamily: family,
        boundAllocationId: targetPrimaryId,
        activeAllocationId: standbyExit.allocationId,
        role: standbyExit.role,
        failoverRole: standbyExit.role,
        health: standbyExit.health,
        countryCode: standbyExit.countryCode,
        regionLabel: standbyExit.regionLabel,
        egressIpMasked: standbyExit.egressIpMasked,
        ...(typeof standbyExit.egressRelayRegion === 'string' && standbyExit.egressRelayRegion
          ? { egressRelayRegion: standbyExit.egressRelayRegion }
          : {}),
        failoverActive: true,
        failoverReason: failover.reason,
        lockedUntilMs: failover.lockedUntilMs,
        familyCount: effectiveFamilyCount,
        densityThreshold: DENSITY_WARN_THRESHOLD,
        densityWarning: effectiveFamilyCount >= DENSITY_WARN_THRESHOLD,
      });
    }

    return Object.freeze({
      mode: 'multi_exit',
      proxyUrl: `http://${LOCAL_PROXY.host}:${boundExit.localPort}`,
      localPort: boundExit.localPort,
      outboundTag: boundExit.outboundTag,
      exitGeo: buildExitGeoFromEntry(boundExit),
      providerFamily: family,
      boundAllocationId: boundExit.allocationId,
      activeAllocationId: boundExit.allocationId,
      role: boundExit.role,
      health: boundExit.health,
      countryCode: boundExit.countryCode,
      regionLabel: boundExit.regionLabel,
      egressIpMasked: boundExit.egressIpMasked,
      ...(typeof boundExit.egressRelayRegion === 'string' && boundExit.egressRelayRegion
        ? { egressRelayRegion: boundExit.egressRelayRegion }
        : {}),
      failoverActive: false,
      failoverReason: null,
      lockedUntilMs: null,
      familyCount: effectiveFamilyCount,
      densityThreshold: DENSITY_WARN_THRESHOLD,
      densityWarning: effectiveFamilyCount >= DENSITY_WARN_THRESHOLD,
    });
  }

  function recordTransportResult(allocationId, result = {}) {
    if (typeof allocationId !== 'string' || !allocationId || exitPool.length < 2) {
      return { recorded: false, failoverTriggered: false };
    }
    const normalizedResult = (result && typeof result === 'object' && !Array.isArray(result))
      ? result
      : (typeof result === 'boolean'
        ? { ok: result, error: result ? null : { code: 'TRANSPORT_FAILED', isProxyTransport: true } }
        : { ok: true, error: null });
    const { ok = true, error = null } = normalizedResult;
    const targetExit = poolById.get(allocationId) || null;
    const currentNow = Math.round(now());

    // Ignore reports targeting a standby slot; transport failures only trip primary -> standby failovers.
    if (targetExit && targetExit.role !== 'primary') {
      return { recorded: false, failoverTriggered: false };
    }

    if (ok) {
      failureWindows.delete(allocationId);
      return { recorded: true, failoverTriggered: false };
    }

    if (!isTransportExitFailure(error)) {
      return { recorded: false, failoverTriggered: false };
    }

    if (failovers.has(allocationId)) {
      return { recorded: true, failoverTriggered: false, alreadyFailedOver: true };
    }

    const recent = trimFailures(allocationId, currentNow);
    recent.push(currentNow);
    failureWindows.set(allocationId, recent);

    if (recent.length >= FAILURE_THRESHOLD) {
      ensurePrimaryFailover(allocationId, 'transport_failures', currentNow);
      return { recorded: true, failoverTriggered: true, failureCount: recent.length };
    }
    return { recorded: true, failoverTriggered: false, failureCount: recent.length };
  }

  function recordRecoveryProbe(allocationId, ok) {
    if (typeof allocationId !== 'string' || !allocationId) {
      return { recovered: false, reason: 'invalid_id' };
    }
    const entry = failovers.get(allocationId);
    if (!entry) return { recovered: false, reason: 'not_in_failover' };
    const currentNow = Math.round(now());
    const primary = poolById.get(allocationId);

    if (!ok) {
      if (entry.recoveryProbes !== 0) {
        failovers.set(allocationId, { ...entry, recoveryProbes: 0 });
      }
      return { recovered: false, recoveryProbes: 0, lockedUntilMs: entry.lockedUntilMs };
    }

    if (currentNow < entry.lockedUntilMs) {
      return { recovered: false, reason: 'anti_flap_locked', lockedUntilMs: entry.lockedUntilMs, recoveryProbes: entry.recoveryProbes };
    }
    if (!primary || primary.role !== 'primary' || primary.health !== 'healthy') {
      if (entry.recoveryProbes !== 0) {
        failovers.set(allocationId, { ...entry, recoveryProbes: 0 });
      }
      return { recovered: false, reason: 'server_not_healthy', recoveryProbes: 0 };
    }

    const nextProbes = entry.recoveryProbes + 1;
    if (nextProbes >= RECOVERY_PROBES_REQUIRED) {
      failovers.delete(allocationId);
      failureWindows.delete(allocationId);
      notifyChanged('failover_recovered');
      return { recovered: true, recoveryProbes: nextProbes };
    }
    failovers.set(allocationId, { ...entry, recoveryProbes: nextProbes });
    return { recovered: false, recoveryProbes: nextProbes };
  }

  function validateManualPrimaryBinding({
    targetAllocationId,
    provider,
    accountId = null,
    accounts = [],
    strictExitDensityCap = false,
  } = {}) {
    if (targetAllocationId === null || targetAllocationId === undefined || targetAllocationId === '') {
      return { allocationId: null, exit: null };
    }
    if (exitPool.length < 2) {
      throw fail('EXIT_BINDING_UNAVAILABLE', '当前为单出口模式，不支持手动指定多出口节点。');
    }
    const targetExit = poolById.get(targetAllocationId) || null;
    if (!targetExit) {
      throw fail('EXIT_BINDING_INVALID', '所选出口节点不存在于当前活跃池中。');
    }
    if (targetExit.role !== 'primary') {
      throw fail('EXIT_BINDING_INVALID', '备选兜底出口（standby）不可作为常规绑定目标，请选择主出口。');
    }
    if (strictExitDensityCap) {
      const family = normalizeProviderFamily(provider);
      const otherAccounts = (Array.isArray(accounts) ? accounts : []).filter(acc => acc?.id !== accountId);
      const count = otherAccounts.filter(
        acc => acc?.boundAllocationId === targetAllocationId && normalizeProviderFamily(acc?.appId || acc?.provider) === family,
      ).length;
      if (count >= DENSITY_WARN_THRESHOLD) {
        throw fail(
          'EXIT_DENSITY_CAP_REACHED',
          `目标主出口在同平台（${family}）已达 ${DENSITY_WARN_THRESHOLD} 个账号上限。`,
          { providerFamily: family, count, threshold: DENSITY_WARN_THRESHOLD },
        );
      }
    }
    return { allocationId: targetExit.allocationId, exit: targetExit };
  }

  function getPoolStatus({ accounts = [], strictExitDensityCap = false } = {}) {
    if (exitPool.length < 2) {
      return Object.freeze({
        mode: 'single_exit',
        standbyActive: false,
        strictExitDensityCap: Boolean(strictExitDensityCap),
        densityThreshold: DENSITY_WARN_THRESHOLD,
        bindingRevision: poolMeta.bindingRevision,
        configRevision: poolMeta.configRevision,
        exits: Object.freeze([]),
      });
    }
    const primaries = exitPool.filter(item => item.role === 'primary');
    const countsByExit = countPrimaryFamilyAccounts(accounts, primaries);
    let standbyActive = [...failovers.values()].some(f => Boolean(f?.standbyAllocationId));
    const exits = exitPool.map(item => {
      const familyMap = countsByExit.get(item.allocationId);
      const familyCounts = familyMap ? Object.fromEntries(familyMap.entries()) : {};
      const failover = failovers.get(item.allocationId) || null;
      if (failover?.standbyAllocationId) standbyActive = true;
      return Object.freeze({
        allocationId: item.allocationId,
        lineId: item.lineId,
        role: item.role,
        priority: item.priority,
        isDefault: item.isDefault,
        health: item.health,
        countryCode: item.countryCode,
        regionLabel: item.regionLabel,
        timezone: item.timezone,
        locale: item.locale,
        egressIpMasked: item.egressIpMasked,
        ...(item.egressRelayRegion ? { egressRelayRegion: item.egressRelayRegion } : {}),
        outboundTag: item.outboundTag,
        localPort: item.localPort,
        familyCounts: Object.freeze(familyCounts),
        failoverState: failover ? Object.freeze({
          active: true,
          reason: failover.reason,
          standbyAllocationId: failover.standbyAllocationId,
          lockedUntilMs: failover.lockedUntilMs,
          recoveryProbes: failover.recoveryProbes,
        }) : Object.freeze({ active: false }),
      });
    });
    return Object.freeze({
      mode: 'multi_exit',
      standbyActive,
      strictExitDensityCap: Boolean(strictExitDensityCap),
      densityThreshold: DENSITY_WARN_THRESHOLD,
      bindingRevision: poolMeta.bindingRevision,
      configRevision: poolMeta.configRevision,
      exits: Object.freeze(exits),
    });
  }

  function hasExitPool() {
    return exitPool.length >= 2;
  }

  function getExitByAllocationId(allocationId) {
    return poolById.get(allocationId) || null;
  }

  function hasDegradedOrFailoverExit() {
    if (failovers.size > 0) return true;
    return exitPool.some(item => item && item.health !== 'healthy');
  }

  return Object.freeze({
    updateExitPool,
    selectPrimaryForNewAccount,
    resolveAccountExitRoute,
    recordTransportResult,
    recordRecoveryProbe,
    validateManualPrimaryBinding,
    getPoolStatus,
    hasExitPool,
    getExitByAllocationId,
    hasDegradedOrFailoverExit,
  });
}

/**
 * Coordinates runtime multi-exit relay slot failover overrides, throttled data-plane
 * failure recording/probing, and post-anti-flap recovery switchback between `exitPoolScheduler`
 * and `localProxy`. Accepts direct instances or getter thunks for late-bound startup wiring.
 */
export function createMultiExitFailoverCoordinator({
  exitPoolScheduler,
  localProxy,
  now = Date.now,
  cooldownMs = 5_000,
  recoveryIntervalMs = 30_000,
  probeTimeoutMs = 5_000,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const slotErrorThrottleAt = new Map();
  let exitRecoveryTimer = null;
  let exitRecoveryInFlight = false;

  const getScheduler = () => (typeof exitPoolScheduler === 'function' ? exitPoolScheduler() : exitPoolScheduler);
  const getProxy = () => (typeof localProxy === 'function' ? localProxy() : localProxy);

  function syncRelayFailoverOverrides() {
    try {
      const scheduler = getScheduler();
      const proxy = getProxy();
      if (!scheduler?.hasExitPool?.()) {
        proxy?.setSlotFailoverOverrides?.(null);
        return {};
      }
      const poolStatus = scheduler.getPoolStatus({ accounts: [] });
      const byId = new Map((poolStatus?.exits || []).map(ex => [ex.allocationId, ex]));
      const overrides = {};
      for (const ex of (poolStatus?.exits || [])) {
        if (ex.role !== 'primary' || !ex.failoverState?.active || !ex.failoverState.standbyAllocationId) continue;
        const standby = byId.get(ex.failoverState.standbyAllocationId);
        if (!standby?.outboundTag) continue;
        overrides[ex.outboundTag] = standby.outboundTag;
        if (ex.isDefault) overrides['noya-device'] = standby.outboundTag;
      }
      proxy?.setSlotFailoverOverrides?.(overrides);
      return overrides;
    } catch {
      return {};
    }
  }

  async function handleDataPlaneError(info = {}) {
    try {
      const scheduler = getScheduler();
      const proxy = getProxy();
      if (!scheduler?.hasExitPool?.() || !proxy?.hasActiveRelay?.()) return;
      const poolStatus = scheduler.getPoolStatus({ accounts: [] });
      const nowMs = Math.round(now());
      const activePrimaries = (poolStatus?.exits || []).filter(
        ex => ex.role === 'primary' && !ex.failoverState?.active && ex.outboundTag,
      );
      if (activePrimaries.length === 0) return;

      const matched = info?.outboundTag
        ? activePrimaries.find(ex => ex.outboundTag === info.outboundTag || (ex.isDefault && info.outboundTag === 'noya-device'))
        : null;
      if (matched) {
        const lastAt = slotErrorThrottleAt.get(matched.allocationId) || 0;
        if (nowMs - lastAt < cooldownMs) return;
        slotErrorThrottleAt.set(matched.allocationId, nowMs);
        scheduler.recordTransportResult(matched.allocationId, {
          ok: false,
          error: {
            code: info?.errorCode || 'DATA_PLANE_UPSTREAM_ERROR',
            isProxyTransport: true,
          },
        });
        return;
      }

      const toProbe = activePrimaries.filter(ex => {
        const lastAt = slotErrorThrottleAt.get(ex.allocationId) || 0;
        if (nowMs - lastAt < cooldownMs) return false;
        slotErrorThrottleAt.set(ex.allocationId, nowMs);
        return true;
      });
      if (toProbe.length === 0) return;

      await Promise.allSettled(toProbe.map(async ex => {
        const res = await proxy.probeBackendSlot(ex.outboundTag, { timeoutMs: probeTimeoutMs })
          .catch(() => ({ ok: false, reason: 'probe_exception' }));
        const payload = res?.ok
          ? { ok: true }
          : {
              ok: false,
              error: {
                code: res?.reason || info?.errorCode || 'PROXY_CONNECT_FAILED',
                isProxyTransport: true,
              },
            };
        scheduler.recordTransportResult(ex.allocationId, payload);
      }));
    } catch {}
  }

  async function runRecoveryTick() {
    if (exitRecoveryInFlight) return;
    const scheduler = getScheduler();
    const proxy = getProxy();
    if (!scheduler?.hasExitPool?.() || !proxy?.hasActiveRelay?.()) return;
    if (proxy?.status?.().state !== 'running') return;
    const poolStatus = scheduler.getPoolStatus({ accounts: [] });
    const nowMs = Math.round(now());
    const candidates = (poolStatus?.exits || []).filter(
      ex => ex.role === 'primary'
        && ex.failoverState?.active
        && ex.health === 'healthy'
        && nowMs >= (Number(ex.failoverState.lockedUntilMs) || 0)
        && ex.outboundTag,
    );
    if (candidates.length === 0) return;
    exitRecoveryInFlight = true;
    try {
      await Promise.allSettled(candidates.map(async ex => {
        const res = await proxy.probeBackendSlot(ex.outboundTag, { timeoutMs: probeTimeoutMs })
          .catch(() => ({ ok: false }));
        scheduler.recordRecoveryProbe(ex.allocationId, Boolean(res?.ok));
      }));
    } finally {
      exitRecoveryInFlight = false;
    }
  }

  function startRecoveryLoop() {
    if (exitRecoveryTimer !== null) return;
    exitRecoveryTimer = setIntervalFn(() => {
      void runRecoveryTick().catch(() => {});
    }, recoveryIntervalMs);
    exitRecoveryTimer?.unref?.();
  }

  function stopRecoveryLoop() {
    if (exitRecoveryTimer !== null) {
      clearIntervalFn(exitRecoveryTimer);
      exitRecoveryTimer = null;
    }
  }

  return Object.freeze({
    syncRelayFailoverOverrides,
    handleDataPlaneError,
    runRecoveryTick,
    startRecoveryLoop,
    stopRecoveryLoop,
  });
}
