export const SMART_RELAY_COOLDOWN_MS = 180_000;
export const SMART_RELAY_LOW_THRESHOLD_PCT = 5;
export const SMART_RELAY_MIN_CANDIDATE_PCT = 15;

const UNHEALTHY_ACCOUNT_STATUSES = new Set([
  'invalid',
  'error',
  'expired',
  'disabled',
  'verification_required',
]);

function normalizePlanTier(plan) {
  if (typeof plan !== 'string') return '';
  const cleaned = plan.trim().toLowerCase().replace(/\s+/g, '_');
  if (!cleaned || cleaned === 'unknown' || cleaned === 'default') return '';
  if (/max|ultra|enterprise|team/.test(cleaned)) return cleaned;
  if (/pro|plus|paid|premium/.test(cleaned)) return cleaned;
  if (/free/.test(cleaned)) return 'free';
  return cleaned;
}

function normalizeCountry(account) {
  const locked = typeof account?.lockedCountryCode === 'string' ? account.lockedCountryCode.trim().toUpperCase() : '';
  if (/^[A-Z]{2}$/.test(locked)) return locked;
  const exitCountry = typeof account?.exitBinding?.countryCode === 'string' ? account.exitBinding.countryCode.trim().toUpperCase() : '';
  if (/^[A-Z]{2}$/.test(exitCountry)) return exitCountry;
  return '';
}

function hasUsableAccountCredentials(account) {
  if (!account || typeof account !== 'object') return false;
  if (account.hasCredentials === false || account.credentialHint === 'missing_credential') return false;
  return true;
}

function toFinitePct(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)));
  }
  return null;
}

export function extractAccountWindowMetrics(account) {
  const quotas = Array.isArray(account?.quotas) ? account.quotas : [];
  const modelQuotas = Array.isArray(account?.modelQuotas) ? account.modelQuotas : [];
  const entries = quotas.length > 0 ? quotas : modelQuotas;

  let lowestActivePct = null;
  let fiveHourPct = null;
  let weeklyPct = null;

  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const pct = toFinitePct(item.remainingPct);
    if (pct === null) continue;
    if (lowestActivePct === null || pct < lowestActivePct) lowestActivePct = pct;
    const text = `${String(item.id || '')} ${String(item.label || '')}`.toLowerCase();
    if (fiveHourPct === null && /\b5\s*h\b|5小时|session|five_hour|5_hour/.test(text)) {
      fiveHourPct = pct;
    }
    if (weeklyPct === null && /week|weekly|7d|7\s*天|7天/.test(text)) {
      weeklyPct = pct;
    }
  }

  if (lowestActivePct === null && modelQuotas.length > 0 && entries !== modelQuotas) {
    for (const item of modelQuotas) {
      const pct = toFinitePct(item?.remainingPct);
      if (pct !== null && (lowestActivePct === null || pct < lowestActivePct)) {
        lowestActivePct = pct;
      }
    }
  }

  if (fiveHourPct === null) fiveHourPct = lowestActivePct;
  const activeWeeklyReady = weeklyPct !== null && weeklyPct >= SMART_RELAY_MIN_CANDIDATE_PCT && weeklyPct <= 99;

  return Object.freeze({
    lowestActivePct,
    fiveHourPct,
    weeklyPct,
    activeWeeklyReady,
  });
}

function defaultResolveExitHealth(account) {
  if (!account?.exitBinding) return { healthy: true };
  const health = String(account.exitBinding.health || 'healthy').toLowerCase();
  if (health === 'offline' || health === 'dead' || health === 'quarantined' || health === 'unhealthy') {
    return { healthy: false, reason: health };
  }
  return { healthy: true };
}

export function selectSafeAutoSwitchCandidate({
  appId,
  currentAccount,
  accounts = [],
  nowMs = Date.now(),
  lastSwitchAtByApp = null,
  resolveExitHealth = defaultResolveExitHealth,
  strictGeoLock = true,
  forceRecommend = false,
} = {}) {
  const normApp = typeof appId === 'string' ? appId.trim().toLowerCase() : '';
  if (!normApp || !currentAccount || !Array.isArray(accounts) || accounts.length < 2) {
    return { eligible: false, reason: 'insufficient_accounts', candidate: null };
  }

  const lastAt = lastSwitchAtByApp instanceof Map
    ? Number(lastSwitchAtByApp.get(normApp) || 0)
    : Number(lastSwitchAtByApp?.[normApp] || 0);
  if (Number.isFinite(lastAt) && lastAt > 0 && (nowMs - lastAt) < SMART_RELAY_COOLDOWN_MS) {
    return {
      eligible: false,
      reason: 'cooldown',
      cooldownRemainingMs: SMART_RELAY_COOLDOWN_MS - (nowMs - lastAt),
      candidate: null,
    };
  }

  const currentMetrics = extractAccountWindowMetrics(currentAccount);
  if (!forceRecommend) {
    if (currentMetrics.lowestActivePct === null || currentMetrics.lowestActivePct >= SMART_RELAY_LOW_THRESHOLD_PCT) {
      return { eligible: false, reason: 'current_not_low', candidate: null };
    }
  }

  const currentTier = normalizePlanTier(currentAccount.plan);
  const currentCountry = normalizeCountry(currentAccount);

  const scored = [];
  for (const cand of accounts) {
    if (!cand || cand.appId !== currentAccount.appId || cand.id === currentAccount.id) continue;
    const status = String(cand.status || 'ready').toLowerCase();
    if (UNHEALTHY_ACCOUNT_STATUSES.has(status)) continue;
    if (!hasUsableAccountCredentials(cand)) continue;

    const exitHealth = typeof resolveExitHealth === 'function' ? resolveExitHealth(cand) : { healthy: true };
    if (exitHealth?.healthy === false) continue;

    if (strictGeoLock && currentCountry) {
      const candCountry = normalizeCountry(cand);
      if (candCountry && candCountry !== currentCountry) continue;
    }

    const metrics = extractAccountWindowMetrics(cand);
    if (metrics.fiveHourPct === null || metrics.fiveHourPct < SMART_RELAY_MIN_CANDIDATE_PCT) continue;
    if (metrics.weeklyPct !== null && metrics.weeklyPct < SMART_RELAY_MIN_CANDIDATE_PCT) continue;

    const candTier = normalizePlanTier(cand.plan);
    const tierMatch = Boolean(currentTier && candTier && candTier === currentTier);
    const sameCountryExplicit = Boolean(currentCountry && normalizeCountry(cand) === currentCountry);

    scored.push({
      account: cand,
      metrics,
      tierMatch,
      sameCountryExplicit,
      activeWeeklyReady: metrics.activeWeeklyReady,
      fiveHourPct: metrics.fiveHourPct,
      weeklyPct: metrics.weeklyPct ?? metrics.fiveHourPct,
    });
  }

  if (!scored.length) {
    return { eligible: false, reason: 'no_safe_candidate', candidate: null };
  }

  scored.sort((a, b) => {
    if (a.tierMatch !== b.tierMatch) return a.tierMatch ? -1 : 1;
    if (a.sameCountryExplicit !== b.sameCountryExplicit) return a.sameCountryExplicit ? -1 : 1;
    if (a.activeWeeklyReady !== b.activeWeeklyReady) return a.activeWeeklyReady ? -1 : 1;
    if (b.fiveHourPct !== a.fiveHourPct) return b.fiveHourPct - a.fiveHourPct;
    if (b.weeklyPct !== a.weeklyPct) return b.weeklyPct - a.weeklyPct;
    return String(a.account.id).localeCompare(String(b.account.id));
  });

  const best = scored[0];
  return {
    eligible: true,
    reason: 'safe_candidate_found',
    candidate: best.account,
    metrics: best.metrics,
    tierMatch: best.tierMatch,
  };
}
