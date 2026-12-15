import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LOCAL_HTTP_PROXY,
  OWN_NETWORK_PROXY_ENV_KEYS,
  REMOTE_SOCKS5H_PROXY,
  createStableAccountScopeStore,
  isDingtuProxyEnvValue,
  isSafePhysicalDnsIpv4,
  isValidIanaTimezone,
  normalizeLocaleTag,
  normalizeExitGeoContext,
  resolveInstanceProfileDir,
  resolvePhysicalHostDns,
  buildSafeLaunchAugmentation,
} from './safe-environment.mjs';

test('normalizeExitGeoContext validates IANA timezones, derives canonical locales, and rejects injection', () => {
  const us = normalizeExitGeoContext({ countryCode: 'us', timezone: 'America/Los_Angeles' });
  assert.deepEqual(us, {
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    locale: 'en-US',
    posixLang: 'en_US.UTF-8',
    acceptLanguage: 'en-US,en;q=0.9',
    regionLabel: null,
  });

  const jp = normalizeExitGeoContext({
    countryCode: 'JP',
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    regionLabel: '日本 · 东京',
  });
  assert.equal(jp.locale, 'ja-JP');
  assert.equal(jp.posixLang, 'ja_JP.UTF-8');
  assert.equal(jp.regionLabel, '日本 · 东京');
  assert.equal(isValidIanaTimezone('America/Los_Angeles'), true);
  assert.equal(normalizeLocaleTag('en-US'), 'en-US');

  assert.throws(() => normalizeExitGeoContext({ countryCode: 'US', timezone: 'Mars/Olympus_Mons' }), { code: 'SAFE_ENV_TIMEZONE_INVALID' });
  assert.throws(() => normalizeExitGeoContext({ countryCode: 'US', timezone: 'America/New_York; evil' }), { code: 'SAFE_ENV_TIMEZONE_INVALID' });
  assert.throws(() => normalizeExitGeoContext({ countryCode: 'USA', timezone: 'America/New_York' }), { code: 'SAFE_ENV_GEO_INVALID' });
  assert.throws(() => normalizeExitGeoContext({ countryCode: 'US', timezone: 'America/New_York', secret: 'leak' }), { code: 'SAFE_ENV_GEO_INVALID' });
});

test('buildSafeLaunchAugmentation injects basic 17899 proxy and isolated profile dir without fingerprint spoofing', () => {
  const profileDir = resolveInstanceProfileDir({
    rootDir: 'C:\\Users\\Demo\\AppData\\Roaming\\dingtu',
    scope: 'device-uuid-1',
    appId: 'cursor',
    instanceId: 'cursor-1',
  });
  const aug = buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'cursor',
    profileDir,
    relayEndpoint: { protocol: 'openai', baseUrl: 'https://relay.noyapi.cn/v1/' },
  });
  assert.equal(LOCAL_HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(aug.envPatch.ALL_PROXY, REMOTE_SOCKS5H_PROXY);
  assert.equal(aug.envPatch.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(aug.envPatch.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(aug.envPatch.no_proxy, '127.0.0.1,localhost,::1');
  assert.equal(aug.envPatch.TZ, undefined);
  assert.equal(aug.envPatch.LANG, undefined);
  assert.equal(aug.envPatch.LC_ALL, undefined);
  assert.equal(aug.envPatch.OPENAI_BASE_URL, 'https://relay.noyapi.cn/v1');
  assert.ok(aug.extraArgs.includes('--proxy-server=http://127.0.0.1:17899'));
  assert.ok(!aug.extraArgs.some(arg => arg.startsWith('--host-resolver-rules=')));
  assert.ok(!aug.extraArgs.some(arg => arg.startsWith('--lang=')));
  assert.ok(aug.extraArgs.some(arg => arg.startsWith('--user-data-dir=') && arg.includes('workbench-profiles')));

  const ownMode = buildSafeLaunchAugmentation({
    mode: 'own_network',
    adapter: 'env-launch',
    appId: 'claude-code',
    profileDir: '/tmp/claude-1',
    relayEndpoint: { protocol: 'anthropic', baseUrl: 'https://relay.noyapi.cn/anthropic' },
    hostEnv: {
      HTTP_PROXY: 'http://127.0.0.1:17899',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      ALL_PROXY: 'socks5h://localhost:17899',
      NO_PROXY: '127.0.0.1,localhost,.corp.internal',
    },
  });
  assert.equal(ownMode.envPatch.HTTP_PROXY, undefined);
  assert.equal(ownMode.envPatch.TZ, undefined);
  assert.equal(ownMode.envPatch.CLAUDE_CONFIG_DIR, '/tmp/claude-1');
  assert.equal(ownMode.envPatch.ANTHROPIC_BASE_URL, 'https://relay.noyapi.cn/anthropic');
  assert.equal(ownMode.stripDingtuProxyOnly, true);
  assert.deepEqual([...ownMode.stripEnvKeys].sort(), ['ALL_PROXY', 'HTTP_PROXY']);
  assert.equal(ownMode.stripEnvKeys.includes('HTTPS_PROXY'), false, 'user 7897 proxy must be preserved in own_network');
  assert.equal(ownMode.stripEnvKeys.includes('NO_PROXY'), false);

  assert.throws(
    () => buildSafeLaunchAugmentation({ mode: 'strong_tun', adapter: 'electron-launch', appId: 'cursor', profileDir }),
    { code: 'SAFE_ENV_MODE_INVALID' },
  );
});

test('isSafePhysicalDnsIpv4 and resolvePhysicalHostDns skip virtual/fake-ip DNS servers and fall back safely', () => {
  assert.equal(isSafePhysicalDnsIpv4('198.18.0.2'), false);
  assert.equal(isSafePhysicalDnsIpv4('198.19.0.1'), false);
  assert.equal(isSafePhysicalDnsIpv4('127.0.0.1'), false);
  assert.equal(isSafePhysicalDnsIpv4('192.168.1.1'), true);
  assert.equal(resolvePhysicalHostDns({ dnsServers: ['198.18.0.2', '198.19.0.2', '100.64.0.1', '172.19.0.2', '127.0.0.1', '192.168.1.1'] }), '192.168.1.1');
  assert.equal(resolvePhysicalHostDns({ dnsServers: ['198.18.0.2', '198.19.0.2', '172.19.0.2'] }), '223.5.5.5');
});

test('createStableAccountScopeStore keeps stable customerId:userId across device ID rotation and isolates distinct accounts', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-scope-'));
  const scopeFile = path.join(tmp, 'noya-account-scope-v1.json');
  try {
    let deviceId = 'dev-old-111';
    const store1 = createStableAccountScopeStore({
      filePath: scopeFile,
      fallbackDeviceIdProvider: () => deviceId,
    });
    assert.equal(store1.needsHydration(), true);
    assert.equal(store1.resolveScope(), 'dev-old-111');

    store1.observeProjectedRead('me', { user: { id: 'usr-alpha' } }, deviceId);
    assert.equal(store1.resolveScope(), 'user:usr-alpha');
    assert.equal(store1.needsHydration(), true);

    store1.observeProjectedRead('overview', { customer: { id: 'cust-acme' } }, deviceId);
    assert.equal(store1.resolveScope(), 'cust-acme:usr-alpha');
    assert.equal(store1.needsHydration(), false);
    assert.ok(store1.resolveLegacyScopes().includes('dev-old-111'));
    assert.ok(store1.resolveLegacyScopes().includes('user:usr-alpha'));

    const store2 = createStableAccountScopeStore({
      filePath: scopeFile,
      fallbackDeviceIdProvider: () => deviceId,
    });
    assert.equal(store2.resolveScope(), 'cust-acme:usr-alpha');

    deviceId = 'dev-new-222';
    store2.clearActiveSession();
    store2.observeProjectedRead('me', { user: { id: 'usr-alpha' } }, deviceId);
    assert.equal(store2.resolveScope(), 'cust-acme:usr-alpha');
    store2.observeProjectedRead('overview', { customer: { id: 'cust-acme' } }, deviceId);
    assert.equal(store2.resolveScope(), 'cust-acme:usr-alpha');
    const legacy = store2.resolveLegacyScopes();
    assert.ok(legacy.includes('dev-old-111'));
    assert.ok(legacy.includes('dev-new-222'));

    deviceId = 'dev-other-333';
    store2.clearActiveSession();
    store2.observeProjectedRead('me', { user: { id: 'usr-beta' } }, deviceId);
    store2.observeProjectedRead('overview', { customer: { id: 'cust-other' } }, deviceId);
    assert.equal(store2.resolveScope(), 'cust-other:usr-beta');
    assert.equal(store2.resolveLegacyScopes().includes('dev-old-111'), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildSafeLaunchAugmentation injects lowercase http_proxy/https_proxy and strips ALL_PROXY for antigravity-cli only', () => {
  const agCliAug = buildSafeLaunchAugmentation({ mode: 'safe_tunnel', adapter: 'env-launch', appId: 'antigravity-cli' });
  assert.equal(agCliAug.envPatch.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(agCliAug.envPatch.http_proxy, 'http://127.0.0.1:17899');
  assert.equal(agCliAug.envPatch.HTTPS_PROXY, 'http://127.0.0.1:17899');
  assert.equal(agCliAug.envPatch.https_proxy, 'http://127.0.0.1:17899');
  assert.equal(agCliAug.envPatch.ALL_PROXY, undefined);
  assert.ok(agCliAug.stripEnvKeys.includes('ALL_PROXY'));

  const codexAug = buildSafeLaunchAugmentation({ mode: 'safe_tunnel', adapter: 'env-launch', appId: 'codex-cli' });
  assert.equal(codexAug.envPatch.http_proxy, 'http://127.0.0.1:17899');
  assert.equal(codexAug.envPatch.ALL_PROXY, 'socks5h://127.0.0.1:17899');

  const ownNetAug = buildSafeLaunchAugmentation({
    mode: 'own_network',
    adapter: 'env-launch',
    appId: 'antigravity-cli',
    hostEnv: {
      http_proxy: 'http://[::1]:17899',
      https_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://localhost:17899',
    },
  });
  assert.ok(ownNetAug.stripEnvKeys.includes('http_proxy'));
  assert.ok(ownNetAug.stripEnvKeys.includes('ALL_PROXY'));
  assert.equal(ownNetAug.stripEnvKeys.includes('https_proxy'), false);
  assert.equal(isDingtuProxyEnvValue('http://127.0.0.1:17899/'), true);
  assert.equal(isDingtuProxyEnvValue('socks5h://[::1]:17899'), true);
  assert.equal(isDingtuProxyEnvValue('http://127.0.0.1:7890'), false);
  assert.ok(OWN_NETWORK_PROXY_ENV_KEYS.includes('HTTP_PROXY'));
});

test('v1.56 §45.4 per-account multi-exit 17901..17916 env routing, proxyLabel sanitization, and CODEX_HOME isolation', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-v156-env-check-'));
  try {
    // 1. Per-account buildSafeLaunchAugmentation honors 17901..17916 and rejects foreign ports
    const customAug = buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyUrl: 'http://127.0.0.1:17902',
    });
    assert.equal(customAug.envPatch.HTTP_PROXY, 'http://127.0.0.1:17902');
    assert.equal(customAug.envPatch.HTTPS_PROXY, 'http://127.0.0.1:17902');
    assert.equal(customAug.envPatch.ALL_PROXY, 'socks5h://127.0.0.1:17902');
    assert.equal(customAug.envPatch.TZ, undefined);
    assert.throws(() => buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyUrl: 'http://127.0.0.1:7890',
    }), { code: 'PROXY_PORT_LOCKED' });

    // 2. P2-3: proxyLabel strips control chars and freezes null when blank
    const labeled = buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyUrl: 'http://127.0.0.1:17902',
      proxyLabel: 'JP-Tokyo\r\n\u0007',
    });
    assert.equal(labeled.proxyLabel, 'JP-Tokyo');
    const blankLabel = buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyLabel: '  \n\t  ',
    });
    assert.equal(blankLabel.proxyLabel, null);

    // 3. Default Codex instances strip host CODEX_HOME under safe_tunnel, preserve explicit profileDir, and keep own_network untouched
    for (const codexApp of ['codex-cli', 'codex', 'codex-desktop']) {
      const defAug = buildSafeLaunchAugmentation({
        mode: 'safe_tunnel',
        adapter: codexApp === 'codex-desktop' ? 'electron-launch' : 'env-launch',
        appId: codexApp,
      });
      assert.equal(defAug.stripEnvKeys.includes('CODEX_HOME'), true, `${codexApp} default must strip CODEX_HOME`);
      assert.equal(defAug.envPatch.CODEX_HOME, undefined);
    }
    const isoAug = buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      profileDir: path.join(tmp, 'codex-iso'),
    });
    assert.equal(isoAug.stripEnvKeys.includes('CODEX_HOME'), false);
    assert.equal(isoAug.envPatch.CODEX_HOME, path.join(tmp, 'codex-iso'));

    const ownAug = buildSafeLaunchAugmentation({
      mode: 'own_network',
      adapter: 'env-launch',
      appId: 'codex-cli',
    });
    assert.equal(ownAug.stripEnvKeys.includes('CODEX_HOME'), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
