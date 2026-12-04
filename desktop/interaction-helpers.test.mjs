import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const helpers = require('./interaction-helpers.js');

test('parseSemver and compareSemver accurately order numeric and prerelease versions', () => {
  assert.deepEqual(helpers.parseSemver('0.2.3'), { major: 0, minor: 2, patch: 3, prerelease: [] });
  assert.deepEqual(helpers.parseSemver('v1.10.2-beta.1+abc'), { major: 1, minor: 10, patch: 2, prerelease: ['beta', '1'] });
  assert.equal(helpers.parseSemver('invalid'), null);
  assert.equal(helpers.compareSemver('0.2.3', '0.2.3'), 0);
  assert.equal(helpers.compareSemver('0.2.3', '0.2.4'), -1);
  assert.equal(helpers.compareSemver('0.2.4', '0.2.3'), 1);
  assert.equal(helpers.compareSemver('0.2.3', '0.3.0'), -1);
  assert.equal(helpers.compareSemver('0.2.3', '1.0.0'), -1);
  assert.equal(helpers.compareSemver('0.2.3-rc.1', '0.2.3'), -1);
  assert.equal(helpers.compareSemver('0.2.3', '0.2.3-rc.1'), 1);
  assert.equal(helpers.compareSemver('0.2.3-beta.2', '0.2.3-beta.10'), -1);
});

test('evaluateReleaseStatus detects forceUpgrade below minimumVersion and mild update below latest', () => {
  const siteConfig = {
    releases: {
      minimumVersion: '0.2.5',
      platforms: [
        {
          platform: 'windows',
          available: true,
          release: {
            version: '0.2.6',
            href: '/downloads/dingtu-desktop-0.2.6-abcd1234-win-x64-portable.exe',
            sizeLabel: '112.5 MB',
            sha256: 'a'.repeat(64),
          },
        },
      ],
    },
  };
  const forced = helpers.evaluateReleaseStatus({ currentVersion: '0.2.3', platform: 'windows', siteConfig });
  assert.equal(forced.forceUpgrade, true);
  assert.equal(forced.updateAvailable, false);
  assert.equal(forced.minimumVersion, '0.2.5');
  assert.equal(forced.latestVersion, '0.2.6');

  const mild = helpers.evaluateReleaseStatus({ currentVersion: '0.2.5', platform: 'windows', siteConfig });
  assert.equal(mild.forceUpgrade, false);
  assert.equal(mild.updateAvailable, true);

  const upToDate = helpers.evaluateReleaseStatus({ currentVersion: '0.2.6', platform: 'windows', siteConfig });
  assert.equal(upToDate.forceUpgrade, false);
  assert.equal(upToDate.updateAvailable, false);
});

test('describeDeviceRevocation maps all structured revokeReason codes and supports legacy payloads without details', () => {
  const superseded = helpers.describeDeviceRevocation({
    code: 'DEVICE_REVOKED',
    details: {
      revokeReason: 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED',
      revokedAt: '2026-11-25T12:00:00.000Z',
      replacedByPlatform: 'android',
      replacedByDeviceName: 'Pixel 9 Pro',
    },
  });
  assert.equal(superseded.reason, 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED');
  assert.equal(superseded.replacedByPlatform, 'Android');
  assert.equal(superseded.replacedByDeviceName, 'Pixel 9 Pro');
  assert.match(superseded.summary, /Android · Pixel 9 Pro/);
  assert.equal(superseded.ctaAction, 'relogin');

  const idle = helpers.describeDeviceRevocation({
    code: 'DEVICE_REVOKED',
    details: { revokeReason: 'IDLE_DEVICE_EXPIRED', revokedAt: '2026-11-25T12:00:00.000Z' },
  });
  assert.equal(idle.reason, 'IDLE_DEVICE_EXPIRED');
  assert.match(idle.title, /24 小时/);

  const owner = helpers.describeDeviceRevocation({ code: 'DEVICE_REVOKED', details: { revokeReason: 'OWNER_REVOKED' } });
  assert.match(owner.title, /机主|管理员/);

  const admin = helpers.describeDeviceRevocation({ code: 'DEVICE_REVOKED', details: { revokeReason: 'ADMIN_REVOKED' } });
  assert.equal(admin.tone, 'critical');
  assert.match(admin.title, /平台运维/);

  const sub = helpers.describeDeviceRevocation({ code: 'SUBSCRIPTION_DISABLED' });
  assert.equal(sub.reason, 'SUBSCRIPTION_DISABLED');
  assert.equal(sub.ctaAction, 'open_recharge');

  const quota = helpers.describeDeviceRevocation({ code: 'TRAFFIC_QUOTA_EXHAUSTED' });
  assert.equal(quota.reason, 'TRAFFIC_QUOTA_EXHAUSTED');
  assert.equal(quota.ctaAction, 'open_recharge');

  const legacy = helpers.describeDeviceRevocation({ code: 'DEVICE_REVOKED', details: null });
  assert.equal(legacy.ctaAction, 'relogin');
  assert.match(legacy.title, /失效/);
});

test('evaluatePriorityBanners orders collapsible announcement, exit_ip_changed, quota/expiry warning, and mild update', () => {
  const annText = '今晚 23:00-23:30 控制面计划维护，已连接隧道不受影响。';
  const digest = helpers.announcementDigest(annText);
  assert.ok(digest.startsWith('ann_'));
  assert.notEqual(digest, helpers.announcementDigest(annText + ' 更新'));

  const result = helpers.evaluatePriorityBanners({
    siteConfig: {
      site: { announcement: annText, maintenance: null },
      releases: {
        minimumVersion: '0.2.0',
        platforms: [{ platform: 'windows', available: true, release: { version: '0.2.5', sizeLabel: '115 MB', href: '/downloads/new.exe' } }],
      },
    },
    dismissedAnnouncementKey: '',
    notifications: [
      { notificationId: 'ntf_' + '1'.repeat(32), category: 'exit_ip', eventType: 'exit_ip_changed', severity: 'warning', title: '专属出口已切换', body: '已切换至新出口节点', read: false },
      { notificationId: 'ntf_' + '2'.repeat(32), category: 'quota_expiry', eventType: 'quota_warning_80', severity: 'warning', title: '流量使用已达 80%', body: '请及时加量', read: false },
    ],
    currentVersion: '0.2.3',
    platform: 'windows',
  });
  assert.deepEqual(
    result.banners.map(b => b.id),
    ['system_announcement', 'exit_ip_changed', 'quota_expiry', 'update_available'],
  );

  // Collapsing the exact announcement hides it while keeping other banners
  const collapsed = helpers.evaluatePriorityBanners({
    siteConfig: { site: { announcement: annText } },
    dismissedAnnouncementKey: digest,
    bindingChangeNotice: { previousBindingRevision: 'binding-1', bindingRevision: 'binding-2' },
    entitlement: {
      entitlement: {
        effectiveTrafficQuotaBytes: 100 * 1024 ** 3,
        remainingTrafficBytes: 4 * 1024 ** 3,
        expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      },
    },
    currentVersion: '0.2.3',
    platform: 'windows',
  });
  assert.equal(collapsed.banners.some(b => b.id === 'system_announcement'), false);
  assert.equal(collapsed.banners.some(b => b.id === 'exit_ip_changed' && b.ctaAction === 'exit_self_check'), true);
  assert.equal(collapsed.banners.some(b => b.id === 'quota_expiry' && b.tone === 'critical' && b.ctaAction === 'open_recharge'), true);
});

test('notification tab filtering, target action resolution, and ticket close payload validation follow v1.33/v1.34 rules', () => {
  const items = [
    { notificationId: 'ntf_' + 'a'.repeat(32), category: 'exit_ip', eventType: 'exit_ip_changed', read: false, meta: {} },
    { notificationId: 'ntf_' + 'b'.repeat(32), category: 'subscription', eventType: 'subscription_renewed', read: true, meta: {} },
    { notificationId: 'ntf_' + 'c'.repeat(32), category: 'quota_expiry', eventType: 'quota_warning_95', read: false, meta: {} },
    { notificationId: 'ntf_' + 'd'.repeat(32), category: 'device_security', eventType: 'device_authorized', read: false, meta: {} },
    { notificationId: 'ntf_' + 'e'.repeat(32), category: 'ticket', eventType: 'ticket_ops_replied', read: false, meta: { ticketId: 'tkt_' + '9'.repeat(32) } },
  ];
  assert.equal(helpers.filterNotificationsByTab(items, 'all').length, 5);
  assert.equal(helpers.filterNotificationsByTab(items, 'all', { unreadOnly: true }).length, 4);
  assert.equal(helpers.filterNotificationsByTab(items, 'subscription_quota').length, 2);
  assert.equal(helpers.filterNotificationsByTab(items, 'exit_ip').length, 1);
  assert.equal(helpers.filterNotificationsByTab(items, 'ticket').length, 1);

  assert.deepEqual(helpers.resolveNotificationAction(items[0]), { label: '一键出口自检', action: 'exit_self_check' });
  assert.deepEqual(helpers.resolveNotificationAction(items[2]), { label: '续费 / 加量包', action: 'open_recharge' });
  assert.deepEqual(helpers.resolveNotificationAction(items[4]), { label: '查看工单', action: 'open_ticket', ticketId: 'tkt_' + '9'.repeat(32) });

  assert.deepEqual(helpers.validateTicketClosePayload({ rating: null, comment: '' }), {
    ok: true,
    payload: { action: 'close', body: '' },
  });
  assert.deepEqual(helpers.validateTicketClosePayload({ rating: 5, comment: '  响应非常快  ' }), {
    ok: true,
    payload: { action: 'close', body: '', rating: 5, comment: '响应非常快' },
  });
  assert.equal(helpers.validateTicketClosePayload({ rating: null, comment: '没有选星级' }).ok, false);
  assert.equal(helpers.validateTicketClosePayload({ rating: 6, comment: '' }).ok, false);
  assert.equal(helpers.validateTicketClosePayload({ rating: 4, comment: 'x'.repeat(501) }).ok, false);
});
