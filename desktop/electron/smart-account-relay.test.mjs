import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SMART_RELAY_COOLDOWN_MS,
  SMART_RELAY_LOW_THRESHOLD_PCT,
  SMART_RELAY_MIN_CANDIDATE_PCT,
  extractAccountWindowMetrics,
  selectSafeAutoSwitchCandidate,
} from './smart-account-relay.mjs';

test('selectSafeAutoSwitchCandidate enforces 180s cooldown and <5% trigger threshold', () => {
  const accounts = [
    {
      id: 'a1',
      appId: 'antigravity',
      plan: 'pro',
      status: 'ready',
      lockedCountryCode: 'US',
      quotas: [{ id: '5h', label: '5h', remainingPct: 4 }, { id: 'weekly', label: '7天', remainingPct: 60 }],
    },
    {
      id: 'a2',
      appId: 'antigravity',
      plan: 'pro',
      status: 'ready',
      lockedCountryCode: 'US',
      quotas: [{ id: '5h', label: '5h', remainingPct: 80 }, { id: 'weekly', label: '7天', remainingPct: 75 }],
    },
  ];
  assert.equal(SMART_RELAY_COOLDOWN_MS, 180_000);
  assert.equal(SMART_RELAY_LOW_THRESHOLD_PCT, 5);
  assert.equal(SMART_RELAY_MIN_CANDIDATE_PCT, 15);

  const now = 1_700_000_000_000;
  const blocked = selectSafeAutoSwitchCandidate({
    appId: 'antigravity',
    currentAccount: accounts[0],
    accounts,
    nowMs: now,
    lastSwitchAtByApp: new Map([['antigravity', now - 60_000]]),
  });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, 'cooldown');

  const notLow = selectSafeAutoSwitchCandidate({
    appId: 'antigravity',
    currentAccount: {
      ...accounts[0],
      quotas: [{ id: '5h', label: '5h', remainingPct: 12 }, { id: 'weekly', label: '7天', remainingPct: 60 }],
    },
    accounts,
    nowMs: now,
  });
  assert.equal(notLow.eligible, false);
  assert.equal(notLow.reason, 'current_not_low');
});

test('selectSafeAutoSwitchCandidate prefers same tier + activeWeeklyReady (15-99%) and rejects Geo-Lock/unhealthy exit', () => {
  const current = {
    id: 'cur',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    lockedCountryCode: 'US',
    quotas: [{ id: '5h', label: '5h', remainingPct: 2 }, { id: 'weekly', label: '7天', remainingPct: 10 }],
  };
  const wrongCountry = {
    id: 'jp1',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    lockedCountryCode: 'JP',
    quotas: [{ id: '5h', label: '5h', remainingPct: 100 }, { id: 'weekly', label: '7天', remainingPct: 90 }],
  };
  const deadExit = {
    id: 'dead1',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    lockedCountryCode: 'US',
    exitBinding: { health: 'dead', countryCode: 'US' },
    quotas: [{ id: '5h', label: '5h', remainingPct: 100 }, { id: 'weekly', label: '7天', remainingPct: 80 }],
  };
  const untouched100 = {
    id: 'fresh100',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    lockedCountryCode: 'US',
    quotas: [{ id: '5h', label: '5h', remainingPct: 100 }, { id: 'weekly', label: '7天', remainingPct: 100 }],
  };
  const activeWeekly = {
    id: 'warm70',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    lockedCountryCode: 'US',
    quotas: [{ id: '5h', label: '5h', remainingPct: 85 }, { id: 'weekly', label: '7天', remainingPct: 70 }],
  };
  const missingCred = {
    id: 'nocred',
    appId: 'claude-code',
    plan: 'max',
    status: 'ready',
    credentialHint: 'missing_credential',
    lockedCountryCode: 'US',
    quotas: [{ id: '5h', label: '5h', remainingPct: 95 }, { id: 'weekly', label: '7天', remainingPct: 75 }],
  };

  const picked = selectSafeAutoSwitchCandidate({
    appId: 'claude-code',
    currentAccount: current,
    accounts: [current, wrongCountry, deadExit, missingCred, untouched100, activeWeekly],
    nowMs: 1_700_000_000_000,
    strictGeoLock: true,
  });
  assert.equal(picked.eligible, true);
  assert.equal(picked.candidate.id, 'warm70');
  assert.equal(extractAccountWindowMetrics(activeWeekly).activeWeeklyReady, true);
  assert.equal(extractAccountWindowMetrics(untouched100).activeWeeklyReady, false);
});
