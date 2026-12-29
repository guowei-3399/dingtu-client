import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectClientRead,
  projectMarketingHub,
  projectProxyStatus,
  projectTelemetrySyncResult,
  projectTicketDetail,
  projectTicketList,
  projectTicketMutation,
  projectNotificationsList,
  projectNotificationReadResult,
  projectNotificationPreferences,
  projectPublicSiteConfig,
} from './client-projection.mjs';

test('projection keeps only contract fields and removes tokens, secrets, IP and arbitrary nested data', () => {
  const value = projectClientRead('me', { user: { id: 'u1', email: 'a@example.test', displayName: 'A', customerType: 'enterprise', level: null, memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active', accessToken: 'secret' }, csrfToken: null, expiresAt: '2026-10-28T00:10:00.000Z', cookie: 'secret' });
  assert.deepEqual(value, { user: { id: 'u1', email: 'a@example.test', displayName: 'A', customerType: 'enterprise', level: null, memberRole: 'owner', role: 'customer', emailVerified: true, status: 'active' }, csrfToken: null, expiresAt: '2026-10-28T00:10:00.000Z' });
  const catalog = projectClientRead('catalog', { data_source: 'real', catalogRevision: 2, generatedAt: '2026-10-28T00:00:00.000Z', checksum: 'a'.repeat(64), platform: 'linux', apps: [{ appId: 'codex', name: 'Codex', category: 'coding', featured: true, officialUrl: 'https://example.com', logo: { assetId: 'openai', sha256: 'b'.repeat(64), mime: 'image/png' }, platforms: { linux: { status: 'beta', adapter: 'app-server', templateRevision: 2, notes: 'ok', account: { provider: 'openai-codex', mode: 'app-server-external-token', rotation: 'request-boundary', restart: 'required' }, launch: { kind: 'exec', argv: ['codex', 'app-server'], env: { HTTP_PROXY: '{{local.http}}', WSS_PROXY: '{{local.https}}', SECRET: 'must-drop' } }, secret: 'must-drop', password: 'must-drop' } } }] });
  assert.equal(catalog.apps[0].platforms.linux.launch.env.SECRET, undefined); assert.equal(catalog.apps[0].platforms.linux.secret, undefined); assert.equal(JSON.stringify(catalog).includes('must-drop'), false);
});

test('projection rejects unsupported reads and malformed response shapes', () => {
  assert.throws(() => projectClientRead('tunnelConfig', {}), error => error.code === 'INVALID_RESPONSE');
  assert.throws(() => projectClientRead('me', null), error => error.code === 'INVALID_RESPONSE');
});

test('projection accepts the operations device record and removes internal metadata', () => {
  const result = projectClientRead('devices', { devices: [{ id: 'device-1', deviceName: 'Personal machine', platform: 'linux', appVersion: '1.0.0', createdAt: '2026-10-28T00:00:00Z', lastSeenAt: null, revokedAt: null, identityId: 'internal-identity', proxyState: 'running' }] });
  assert.deepEqual(result.devices[0], { id: 'device-1', platform: 'linux', appVersion: '1.0.0', status: 'active', createdAt: '2026-10-28T00:00:00.000Z', lastHeartbeatAt: null });
  assert.doesNotMatch(JSON.stringify(result), /Personal machine|internal-identity|running/);
});

test('catalog accepts the canonical decimal revision returned by the operator database', () => {
  const catalog = { data_source: 'real', generatedAt: '2026-11-09T00:00:00.000Z',
    checksum: 'a'.repeat(64), platform: 'windows', apps: [] };
  assert.equal(projectClientRead('catalog', { ...catalog, catalogRevision: '1' }).catalogRevision, 1);
  for (const catalogRevision of ['01', '0', '1e1', '9007199254740992']) {
    assert.throws(() => projectClientRead('catalog', { ...catalog, catalogRevision }), { code: 'INVALID_RESPONSE' });
  }
});

test('operator proxy placeholder aliases cross the desktop boundary without arbitrary proxy values', () => {
  const base = { data_source: 'real', catalogRevision: '1', generatedAt: '2026-11-09T00:00:00.000Z',
    checksum: 'a'.repeat(64), platform: 'windows', apps: [{
      appId: 'claude-code', name: 'Claude Code', category: 'coding', featured: true,
      officialUrl: 'https://claude.com/', logo: { assetId: 'claude', sha256: 'b'.repeat(64), mime: 'image/png' },
      platforms: { windows: { status: 'unverified', adapter: 'env-launch', templateRevision: 1, notes: '',
        launch: { kind: 'exec', argv: ['claude'], env: { HTTPS_PROXY: '{{local.httpProxy}}', NO_PROXY: '{{local.noProxy}}' } } } }
    }] };
  assert.equal(projectClientRead('catalog', base).apps[0].platforms.windows.launch.env.HTTPS_PROXY, '{{local.httpProxy}}');
  base.apps[0].platforms.windows.launch.env.HTTPS_PROXY = 'http://arbitrary.example';
  assert.throws(() => projectClientRead('catalog', base), { code: 'INVALID_RESPONSE' });
});

test('v1.18 §15.1 catalog projection accepts optional clientRelease for electron-v2 and rejects secrets', () => {
  const base = {
    data_source: 'real',
    catalogRevision: 3,
    generatedAt: '2026-11-21T13:30:00.000Z',
    checksum: 'c'.repeat(64),
    platform: 'windows',
    apps: [],
    clientRelease: {
      minimumVersion: '0.1.0',
      updateUrl: '/downloads/dingtu-desktop-0.1.0-8b8717b9-win-x64-portable.exe',
      latest: {
        href: '/downloads/dingtu-desktop-0.1.0-8b8717b9-win-x64-portable.exe',
        filename: 'dingtu-desktop-0.1.0-8b8717b9-win-x64-portable.exe',
        version: '0.1.0',
        channel: 'portable',
        arch: 'x64',
        commit: '8b8717b9',
        buttonLabel: '下载便携测试版',
        bytes: 118006271,
        sizeLabel: '112.5 MB',
        sha256: '1aa0ae772e480fc40018f1e5f8d2369a94e7dc795bd7f7d84d9dd01c1ba516b7',
        publishedAt: '2026-11-21T12:00:00.000Z',
      },
    },
  };
  const projected = projectClientRead('catalog', base);
  assert.equal(projected.clientRelease.minimumVersion, '0.1.0');
  assert.equal(projected.clientRelease.latest.commit, '8b8717b9');
  assert.equal(projected.clientRelease.updateUrl, '/downloads/dingtu-desktop-0.1.0-8b8717b9-win-x64-portable.exe');

  assert.throws(() => projectClientRead('catalog', {
    ...base,
    clientRelease: { ...base.clientRelease, token: 'secret' },
  }), { code: 'INVALID_RESPONSE' });
});

test('identities projection accepts real ops-integration app.identity_json metadata and rejects secret keys', () => {
  const projected = projectClientRead('identities', {
    identities: [{
      id: 'id-1',
      userId: 'user-1',
      displayName: '默认连接身份',
      desiredStatus: 'active',
      revision: 3,
      credential: {
        version: 1,
        protocol: 'vless',
        status: 'active',
        fingerprint: '0123456789abcdef',
        delivered: true,
      },
      subscription: {
        active: true,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
    }],
    nextCursor: null,
  });
  assert.equal(projected.data_source, 'real');
  assert.equal(projected.identities.length, 1);
  assert.equal(projected.identities[0].id, 'id-1');
  assert.equal(projected.identities[0].configRevision, 3);
  assert.equal(projected.identities[0].bindingRevision, null);
  assert.equal(projected.identities[0].lastObservedAt, null);
  assert.equal(projected.identities[0].credential, undefined);
  assert.equal(projected.identities[0].subscription, undefined);

  assert.throws(() => projectClientRead('identities', {
    identities: [{
      id: 'id-2',
      userId: 'user-1',
      displayName: 'Injected',
      desiredStatus: 'active',
      createdAt: '2026-11-21T00:00:00.000Z',
      secret: 'must-reject',
    }],
    nextCursor: null,
  }), { code: 'INVALID_RESPONSE' });

  assert.throws(() => projectClientRead('identities', {
    identities: [{
      id: 'id-3',
      userId: 'user-1',
      displayName: 'Injected Cred',
      desiredStatus: 'active',
      credential: { version: 1, protocol: 'vless', status: 'active', fingerprint: '0123456789abcdef', delivered: true, secretRef: 'leak' },
      createdAt: '2026-11-21T00:00:00.000Z',
    }],
    nextCursor: null,
  }), { code: 'INVALID_RESPONSE' });
});

test('v1.19 telemetry and ticket projections validate allowed fields strictly', () => {
  const syncOut = projectTelemetrySyncResult({ acceptedBuckets: 4, acceptedEvents: 2, syncedAt: '2026-11-22T07:00:00Z' });
  assert.equal(syncOut.acceptedBuckets, 4);
  assert.throws(() => projectTelemetrySyncResult({ acceptedBuckets: -1, acceptedEvents: 0, syncedAt: '2026-11-22T07:00:00Z' }), { code: 'INVALID_RESPONSE' });

  const tktId = 'tkt_' + 'ab12'.repeat(8);
  const baseTicket = {
    ticketId: tktId, subject: '连接失败', category: 'connection', priority: 'high', status: 'waiting_user',
    incidentId: null, deviceId: 'dev-1', userReportId: 'urp_' + 'cd34'.repeat(8),
    unreadByCustomer: true, lastMessageAt: '2026-11-22T07:00:00Z',
    createdAt: '2026-11-22T06:00:00Z', updatedAt: '2026-11-22T07:00:00Z',
  };
  const listed = projectTicketList({ data_source: 'real', tickets: [baseTicket] });
  assert.equal(listed.tickets[0].unreadByCustomer, true);

  const detail = projectTicketDetail({
    data_source: 'real',
    ticket: baseTicket,
    diagnosticSnapshot: { appVersion: '0.2.0', platform: 'windows', environmentMode: 'safe_tunnel', proxyState: 'stopped', recentErrorCodes: ['PROXY_START_FAILED'], recentRequestIds: ['req_1'] },
    messages: [{ messageId: 'm1', authorRole: 'ops', authorName: 'Ops', body: 'Checking', createdAt: '2026-11-22T07:00:00Z' }],
  });
  assert.equal(detail.messages[0].authorRole, 'ops');

  const mut = projectTicketMutation({ ticket: baseTicket, message: { messageId: 'm2', authorRole: 'customer', authorName: 'Me', body: 'Updated', createdAt: '2026-11-22T07:05:00Z' } });
  assert.equal(mut.message.messageId, 'm2');

  assert.throws(() => projectTicketList({ data_source: 'real', tickets: [{ ...baseTicket, secret: 'bad' }] }), { code: 'INVALID_RESPONSE' });
});

test('v1.26 projectTelemetrySyncResult accepts both 3-key and 4-key responses and projectTicketDetail validates environmentMode', () => {
  const legacy3 = projectTelemetrySyncResult({ acceptedBuckets: 2, acceptedEvents: 5, syncedAt: '2026-11-24T05:00:00Z' });
  assert.deepEqual(legacy3, {
    acceptedBuckets: 2,
    acceptedEvents: 5,
    acceptedLatencySamples: 0,
    syncedAt: '2026-11-24T05:00:00.000Z',
  });

  const v126 = projectTelemetrySyncResult({
    acceptedBuckets: 0,
    acceptedEvents: 3,
    acceptedLatencySamples: 7,
    syncedAt: '2026-11-24T05:01:00Z',
  });
  assert.deepEqual(v126, {
    acceptedBuckets: 0,
    acceptedEvents: 3,
    acceptedLatencySamples: 7,
    syncedAt: '2026-11-24T05:01:00.000Z',
  });

  assert.throws(() => projectTelemetrySyncResult({
    acceptedBuckets: 0, acceptedEvents: 0, acceptedLatencySamples: -1, syncedAt: '2026-11-24T05:01:00Z',
  }), { code: 'INVALID_RESPONSE' });
  assert.deepEqual(projectTelemetrySyncResult({
    acceptedBuckets: 0, acceptedEvents: 0, acceptedLatencySamples: 0, syncedAt: '2026-11-24T05:01:00Z', extraKey: true,
  }), {
    acceptedBuckets: 0,
    acceptedEvents: 0,
    acceptedLatencySamples: 0,
    syncedAt: '2026-11-24T05:01:00.000Z',
  });
  assert.throws(() => projectTelemetrySyncResult({
    acceptedBuckets: 0, acceptedEvents: 0, acceptedLatencySamples: 0, syncedAt: '2026-11-24T05:01:00Z', secretToken: 'drop',
  }), { code: 'INVALID_RESPONSE' });

  const tktId = 'tkt_' + 'ef56'.repeat(8);
  const detail = projectTicketDetail({
    data_source: 'real',
    ticket: {
      ticketId: tktId, subject: '强代理异常', category: 'connection', priority: 'high', status: 'submitted',
      incidentId: null, deviceId: 'dev-1', userReportId: null, unreadByCustomer: false,
      lastMessageAt: null, createdAt: '2026-11-24T05:00:00Z', updatedAt: '2026-11-24T05:00:00Z',
    },
    diagnosticSnapshot: {
      appVersion: '0.2.0', platform: 'windows', environmentMode: 'safe_tunnel',
      proxyState: 'failed', recentErrorCodes: ['PROXY_TIMEOUT'], recentRequestIds: ['req_proxy_1'],
    },
    messages: [],
  });
  assert.equal(detail.diagnosticSnapshot.environmentMode, 'safe_tunnel');
});

test('v1.29 projectEntitlements supports new real-time traffic fields, lifetime period, and legacy 4-field responses', () => {
  const customer = { id: 'cust-1', type: 'personal', level: 'gold', memberRole: 'owner' };
  const legacy = projectClientRead('entitlements', {
    data_source: 'real',
    customer,
    entitlement: {
      trafficQuotaBytes: 107374182400,
      trafficResetPeriod: 'monthly',
      effectiveTrafficQuotaBytes: 107374182400,
      expiresAt: '2027-01-31T00:00:00.000Z',
    },
  });
  assert.deepEqual(legacy.entitlement, {
    trafficQuotaBytes: 107374182400,
    trafficResetPeriod: 'monthly',
    effectiveTrafficQuotaBytes: 107374182400,
    expiresAt: '2027-01-31T00:00:00.000Z',
  });
  assert.equal('usedTrafficBytes' in legacy.entitlement, false);

  const metered = projectClientRead('entitlements', {
    data_source: 'real',
    customer,
    entitlement: {
      trafficQuotaBytes: 107374182400,
      trafficResetPeriod: 'monthly',
      effectiveTrafficQuotaBytes: 107374182400,
      expiresAt: '2027-01-31T00:00:00.000Z',
      usedTrafficBytes: 13421772800,
      remainingTrafficBytes: 93952409600,
      trafficResetAt: '2026-12-01T00:00:00Z',
      trafficMetered: true,
      trafficLastReportedAt: '2026-11-24T12:00:00Z',
    },
  });
  assert.deepEqual(metered.entitlement, {
    trafficQuotaBytes: 107374182400,
    trafficResetPeriod: 'monthly',
    effectiveTrafficQuotaBytes: 107374182400,
    expiresAt: '2027-01-31T00:00:00.000Z',
    usedTrafficBytes: 13421772800,
    remainingTrafficBytes: 93952409600,
    trafficResetAt: '2026-12-01T00:00:00.000Z',
    trafficMetered: true,
    trafficLastReportedAt: '2026-11-24T12:00:00.000Z',
  });

  const lifetime = projectClientRead('entitlements', {
    data_source: 'real',
    customer,
    entitlement: {
      trafficQuotaBytes: 1073741824,
      trafficResetPeriod: 'lifetime',
      effectiveTrafficQuotaBytes: 1073741824,
      expiresAt: '2027-01-31T00:00:00.000Z',
      usedTrafficBytes: null,
      remainingTrafficBytes: null,
      trafficResetAt: null,
      trafficMetered: false,
      trafficLastReportedAt: null,
    },
  });
  assert.equal(lifetime.entitlement.trafficResetPeriod, 'lifetime');
  assert.equal(lifetime.entitlement.remainingTrafficBytes, null);
  assert.equal(lifetime.entitlement.trafficMetered, false);

  for (const badEnt of [
    { trafficQuotaBytes: 100, trafficResetPeriod: 'weekly', effectiveTrafficQuotaBytes: 100, expiresAt: null },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, usedTrafficBytes: -1 },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, remainingTrafficBytes: 12.5 },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, trafficResetAt: 'not-a-date' },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, trafficMetered: 'yes' },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, trafficLastReportedAt: 12345 },
    { trafficQuotaBytes: 100, trafficResetPeriod: 'monthly', effectiveTrafficQuotaBytes: 100, expiresAt: null, secret: 'leak' },
  ]) {
    assert.throws(() => projectClientRead('entitlements', { data_source: 'real', customer, entitlement: badEnt }), { code: 'INVALID_RESPONSE' });
  }
});

test('v1.29 projectOverview supports optional traffic projection, enforces unknown protection, and rejects invalid shapes', () => {
  const baseOverview = {
    data_source: 'real',
    generatedAt: '2026-11-24T12:00:00.000Z',
    customer: { id: 'cust-1', type: 'personal', role: 'owner' },
    subscription: { status: 'known', primaryIpQuota: 1, standbyIpQuota: 1, expiresAt: '2027-01-31T00:00:00.000Z' },
    devices: { status: 'known', authorized: 1, online: 1, limit: 2 },
    egress: { status: 'known', binding: 'server', primaryAllocated: 1, standbyAllocated: 1 },
    identities: [],
    identitiesTotal: 0,
    identitiesTruncated: false,
  };

  const legacy = projectClientRead('overview', baseOverview);
  assert.equal(legacy.traffic, undefined);

  const known = projectClientRead('overview', {
    ...baseOverview,
    traffic: {
      status: 'known',
      limitBytes: 107374182400,
      usedBytes: 5368709120,
      remainingBytes: 102005473280,
      period: 'monthly',
      resetAt: '2026-12-01T00:00:00Z',
      lastReportedAt: '2026-11-24T11:59:00Z',
    },
  });
  assert.deepEqual(known.traffic, {
    status: 'known',
    limitBytes: 107374182400,
    usedBytes: 5368709120,
    remainingBytes: 102005473280,
    period: 'monthly',
    resetAt: '2026-12-01T00:00:00.000Z',
    lastReportedAt: '2026-11-24T11:59:00.000Z',
  });

  const unknown = projectClientRead('overview', {
    ...baseOverview,
    customer: { id: 'cust-1', type: 'enterprise', role: 'member' },
    traffic: {
      status: 'unknown',
      limitBytes: null,
      usedBytes: null,
      remainingBytes: null,
      period: null,
      resetAt: null,
      lastReportedAt: null,
    },
  });
  assert.deepEqual(unknown.traffic, {
    status: 'unknown',
    limitBytes: null,
    usedBytes: null,
    remainingBytes: null,
    period: null,
    resetAt: null,
    lastReportedAt: null,
  });

  // Guard status: 'unknown' from forging 0 or leaking member quota, and reject invalid types / extra keys
  for (const badPayload of [
    { ...baseOverview, traffic: null },
    { ...baseOverview, traffic: { status: 'unknown', limitBytes: null, usedBytes: 0, remainingBytes: 0, period: null, resetAt: null, lastReportedAt: null } },
    { ...baseOverview, customer: { id: 'cust-1', type: 'enterprise', role: 'member' }, traffic: { status: 'known', limitBytes: 100, usedBytes: 0, remainingBytes: 100, period: 'monthly', resetAt: null, lastReportedAt: null } },
    { ...baseOverview, traffic: { status: 'unlimited', limitBytes: null, usedBytes: null, remainingBytes: null, period: null, resetAt: null, lastReportedAt: null } },
    { ...baseOverview, traffic: { status: 'known', limitBytes: -1, usedBytes: 0, remainingBytes: 0, period: 'monthly', resetAt: null, lastReportedAt: null } },
    { ...baseOverview, traffic: { status: 'known', limitBytes: 100, usedBytes: 0, remainingBytes: 100, period: 'weekly', resetAt: null, lastReportedAt: null } },
    { ...baseOverview, traffic: { status: 'known', limitBytes: 100, usedBytes: 0, remainingBytes: 100, period: 'monthly', resetAt: 'bad-date', lastReportedAt: null } },
    { ...baseOverview, traffic: { status: 'known', limitBytes: 100, usedBytes: 0, remainingBytes: 100, period: 'monthly', resetAt: null, lastReportedAt: null, secretToken: 'drop' } },
    { ...baseOverview, activeEnvironmentMode: 'cf_worker' },
    { ...baseOverview, activeEnvironmentMode: 'strong_tun' },
    { ...baseOverview, activeEnvironmentMode: 'tun' },
  ]) {
    assert.throws(() => projectClientRead('overview', badPayload), { code: 'INVALID_RESPONSE' });
  }

  for (const mode of ['safe_tunnel', 'own_network', null]) {
    const projected = projectClientRead('overview', { ...baseOverview, activeEnvironmentMode: mode });
    assert.equal(projected.activeEnvironmentMode, mode);
  }
});

test('v1.33/v1.34 projections validate notifications, preferences, public site-config, and ticket satisfaction fields while stripping secrets', () => {
  const nid = 'ntf_' + '1'.repeat(32);
  const list = projectNotificationsList({
    data_source: 'real',
    unreadCount: 3,
    unreadTicketCount: 1,
    nextCursor: 'cursor-2',
    items: [{
      notificationId: nid,
      category: 'exit_ip',
      eventType: 'exit_ip_changed',
      severity: 'warning',
      title: '专属出口 IP 已切换',
      body: '您的出口已切换至东京备用节点。',
      meta: { bindingRevision: 'binding-9', accessToken: 'nda_secret_drop', rawCookie: 'cookie_drop' },
      read: false,
      readAt: null,
      createdAt: '2026-11-25T12:00:00Z',
    }],
  });
  assert.equal(list.unreadCount, 3);
  assert.equal(list.unreadTicketCount, 1);
  assert.deepEqual(list.items[0].meta, { bindingRevision: 'binding-9' });
  assert.doesNotMatch(JSON.stringify(list), /nda_secret_drop|cookie_drop/);

  assert.deepEqual(projectNotificationReadResult({ ok: true, unreadCount: 2 }), { ok: true, unreadCount: 2 });
  assert.deepEqual(projectNotificationReadResult({ ok: true, markedCount: 2, unreadCount: 0 }), { ok: true, markedCount: 2, unreadCount: 0 });

  const prefs = projectNotificationPreferences({
    data_source: 'real',
    preferences: { emailTicketUpdates: true, emailSubscriptionNotices: false, emailQuotaWarnings: true, emailEnterpriseNotices: true },
    lockedCategories: ['device_security', 'exit_ip', 'account_security', 'subscription_expired'],
  });
  assert.equal(prefs.preferences.emailSubscriptionNotices, false);
  assert.equal(prefs.lockedCategories.includes('device_security'), true);

  const siteCfg = projectPublicSiteConfig({
    data_source: 'real',
    site: { brand: '定途', announcement: '计划维护通知', maintenance: null, supportEmail: 'support@dingtu.test', extraIgnored: 'ok' },
    registration: { open: true },
    releases: {
      minimumVersion: '0.2.3',
      updatedAt: '2026-11-25T10:00:00Z',
      platforms: [{
        platform: 'windows',
        name: 'Windows',
        available: true,
        status: 'v0.2.3 便携测试版',
        release: {
          href: '/downloads/dingtu-desktop-0.2.3-7546ac37-win-x64-portable.exe',
          filename: 'dingtu-desktop-0.2.3-7546ac37-win-x64-portable.exe',
          version: '0.2.3',
          channel: 'portable',
          arch: 'x64',
          commit: '7546ac37',
          buttonLabel: '下载便携测试版',
          bytes: 118205832,
          sizeLabel: '112.7 MB',
          sha256: 'a'.repeat(64),
          publishedAt: '2026-11-25T09:18:00Z',
        },
      }],
    },
  });
  assert.equal(siteCfg.site.announcement, '计划维护通知');
  assert.equal(siteCfg.releases.minimumVersion, '0.2.3');
  assert.equal(siteCfg.releases.platforms[0].release.version, '0.2.3');
  assert.throws(() => projectPublicSiteConfig({ data_source: 'real', accessToken: 'leak' }), { code: 'INVALID_RESPONSE' });

  // Ticket confirmation & satisfaction rating fields project cleanly
  const tktId = 'tkt_' + '2'.repeat(32);
  const ticketList = projectTicketList({
    data_source: 'real',
    tickets: [{
      ticketId: tktId,
      subject: '出口延迟咨询',
      category: 'exit_ip',
      priority: 'normal',
      status: 'closed',
      unreadByCustomer: false,
      customerConfirmedAt: '2026-11-25T12:30:00Z',
      satisfactionRating: 5,
      satisfactionComment: '解决非常及时',
      createdAt: '2026-11-25T11:00:00Z',
      updatedAt: '2026-11-25T12:30:00Z',
    }],
  });
  assert.equal(ticketList.tickets[0].satisfactionRating, 5);
  assert.equal(ticketList.tickets[0].satisfactionComment, '解决非常及时');
  assert.equal(ticketList.tickets[0].customerConfirmedAt, '2026-11-25T12:30:00.000Z');
  assert.equal(ticketList.nextCursor, null);
});

test('projectTicketList accepts null, omitted, and valid nextCursor while rejecting malformed cursors', () => {
  const sampleTicket = {
    ticketId: 'tkt_' + '3'.repeat(32),
    subject: '分页游标兼容校验',
    category: 'connection',
    priority: 'normal',
    status: 'submitted',
    unreadByCustomer: false,
    createdAt: '2026-11-26T00:00:00Z',
    updatedAt: '2026-11-26T00:00:00Z',
  };

  const withNull = projectTicketList({ data_source: 'real', tickets: [sampleTicket], nextCursor: null });
  assert.equal(withNull.nextCursor, null);
  assert.equal(withNull.tickets.length, 1);

  const cursorToken = 'eyJ0IjoiMjAyNi0xMS0yNlQwMDowMDowMC4wMDBaIiwiaWQiOiJ0a3RfMzMzIn0';
  const withCursor = projectTicketList({ data_source: 'real', tickets: [sampleTicket], nextCursor: cursorToken });
  assert.equal(withCursor.nextCursor, cursorToken);

  const withoutCursor = projectTicketList({ data_source: 'real', tickets: [] });
  assert.equal(withoutCursor.nextCursor, null);
  assert.deepEqual(withoutCursor.tickets, []);

  for (const badCursor of [
    '',
    'bad\u0000cursor',
    'bad\u0007cursor',
    'bad\ncursor',
    'bad\rcursor',
    'bad\tcursor',
    'a'.repeat(513),
    12345,
    { cursor: 'obj' },
  ]) {
    assert.throws(
      () => projectTicketList({ data_source: 'real', tickets: [], nextCursor: badCursor }),
      { code: 'INVALID_RESPONSE' },
    );
  }
});

test('projectMarketingHub / projectClientRead("marketingHub") rejects secret keys, sanitizes URLs, and ignores forward-compatible fields', () => {
  const projected = projectClientRead('marketingHub', {
    data_source: 'real',
    latestVersions: { windows: '0.3.4' },
    referralCode: 'DINGTU9X',
    pendingRewardDays: 7,
    futureServerBadge: 'ignored-forward-compat',
    referralConfig: {
      enabled: true,
      friendDiscountPercent: 10,
      inviterRewardDays: 7,
      inviterRewardTrafficGib: 30,
      futurePolicyFlag: true,
    },
    stats: {
      totalInvited: 4,
      pendingCount: 1,
      rewardedCount: 3,
      totalRewardedDays: 21,
      totalRewardedBytes: 32212254720,
    },
    bountyCampaigns: [{
      id: 'bounty-1',
      slug: 'share-v164',
      title: '全网实测种草有礼',
      status: 'active',
      allowedPlatforms: ['xiaohongshu', 'bilibili'],
      approvalMode: 'auto_agent',
      rewardKind: 'subscription_extend',
      rewardPlanCode: null,
      rewardPlanDisplayName: null,
      rewardDays: 7,
      rewardTrafficGib: null,
      rewardTrafficValidDays: null,
      maxClaimsPerCustomer: 3,
      utmCampaign: 'share_v164',
      myUsedClaims: 1,
      eligibleForCustomer: true,
      extraServerField: 'ok',
    }],
    communities: {
      qqGroup: {
        enabled: true,
        groupName: '定途交流群',
        groupNumber: '12345678',
        joinUrl: 'https://qm.qq.com/q/valid',
        qrImageUrl: '/assets/branding/qq-qr.png',
        verifyTip: '备注注册邮箱',
        perkTitle: '首单优惠券',
        perkPromoCode: 'DT888',
      },
      wechatGroup: {
        enabled: true,
        groupName: '微信交流群',
        qrImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        fallbackId: 'dingtu-helper',
        qrExpiresNote: '7天有效',
      },
    },
  });
  assert.equal(projected.referralCode, 'DINGTU9X');
  assert.equal(projected.referralConfig.friendDiscountPercent, 10);
  assert.equal(projected.bountyCampaigns[0].title, '全网实测种草有礼');
  assert.equal(projected.communities.qqGroup.qrImageUrl, '/assets/branding/qq-qr.png');
  assert.equal(projected.communities.qqGroup.joinUrl, 'https://qm.qq.com/q/valid');
  assert.equal(projected.communities.wechatGroup.qrImageUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(projected.futureServerBadge, undefined);

  // Unsafe URL schemes in qrImageUrl / joinUrl are sanitized to null
  const sanitized = projectMarketingHub({
    data_source: 'real',
    communities: {
      qqGroup: {
        enabled: true,
        joinUrl: 'javascript:alert(1)',
        qrImageUrl: 'data:image/svg+xml;base64,PHN2Zz4=',
      },
      wechatGroup: {
        enabled: true,
        qrImageUrl: 'http://insecure.example/qr.png',
      },
    },
  });
  assert.equal(sanitized.communities.qqGroup.joinUrl, null);
  assert.equal(sanitized.communities.qqGroup.qrImageUrl, null);
  assert.equal(sanitized.communities.wechatGroup.qrImageUrl, null);

  // Secret keys anywhere in payload reject with INVALID_RESPONSE
  for (const keyName of ['token', 'secret', 'cookie', 'password']) {
    assert.throws(
      () => projectMarketingHub({ data_source: 'real', communities: { nested: { [keyName]: 'leak' } } }),
      { code: 'INVALID_RESPONSE' },
    );
  }
});

test('v0.3.4 projectProxyStatus projects safe fields including ispDpiResetDetected and drops unknown keys', () => {
  const projected = projectProxyStatus({
    state: 'running',
    host: '127.0.0.1',
    port: 17899,
    lastExit: null,
    ispDpiResetDetected: true,
    lastErrorCode: 'ISP_TLS_HANDSHAKE_RESET',
    egressBreaker: { tripped: true, secret: 'must-be-dropped' },
  });
  assert.equal(projected.state, 'running');
  assert.equal(projected.ispDpiResetDetected, true);
  assert.equal(projected.lastErrorCode, 'ISP_TLS_HANDSHAKE_RESET');
  assert.equal(projected.egressBreaker, undefined);
});
