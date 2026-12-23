import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeNetworkInterfaces,
  computeNetworkTopologyFingerprint,
  createHostNetworkTopologyDetector,
  extractActiveThirdPartyTunRoutesFromPosix,
  extractActiveThirdPartyTunRoutesFromWindows,
  isNonPhysicalInterfaceName,
  isThirdPartyTunInterfaceName,
  isUsablePhysicalIpv4,
  isValidPhysicalInterfaceName,
  parseDarwinScutilProxy,
  parseWindowsProxyServer,
  parseWindowsRegInternetSettings,
  parseWindowsRoutePrint,
  pickPhysicalInterfaceFromPosixRoute,
  pickPhysicalInterfaceFromWindowsRoutes,
} from './host-network-topology.mjs';

test('interface & IPv4 classifiers strictly reject TUN, Clash, virtual adapters, and reserved ranges', () => {
  for (const tunName of ['Meta', 'Clash', 'Mihomo', 'Wintun', 'sing-tun', 'Tailscale', 'WireGuard', 'utun3', 'wg0']) {
    assert.equal(isThirdPartyTunInterfaceName(tunName), true, `expected third-party TUN: ${tunName}`);
    assert.equal(isNonPhysicalInterfaceName(tunName), true, `expected non-physical: ${tunName}`);
    assert.equal(isValidPhysicalInterfaceName(tunName), false, `must reject physical iface: ${tunName}`);
  }

  for (const virtName of ['Loopback Pseudo-Interface 1', 'vEthernet (WSL)', 'VMware Network Adapter VMnet8', 'VirtualBox Host-Only Network', 'VirtualNet', 'docker0']) {
    assert.equal(isNonPhysicalInterfaceName(virtName), true, `expected virtual adapter: ${virtName}`);
    assert.equal(isValidPhysicalInterfaceName(virtName), false);
  }
  for (const physName of ['以太网', 'WLAN', 'Ethernet', 'Wi-Fi', 'en0', 'eth0', 'enp3s0', 'wlp2s0']) {
    assert.equal(isValidPhysicalInterfaceName(physName), true, `expected valid physical iface: ${physName}`);
  }

  for (const badIp of ['127.0.0.1', '169.254.10.2', '198.18.0.1', '198.19.0.5', '172.19.0.1', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
    assert.equal(isUsablePhysicalIpv4(badIp), false, `must reject non-physical IPv4: ${badIp}`);
  }
  for (const goodIp of ['192.168.1.4', '10.0.0.15', '172.16.5.20', '203.0.113.10']) {
    assert.equal(isUsablePhysicalIpv4(goodIp), true, `expected usable physical IPv4: ${goodIp}`);
  }
});

test('analyzeNetworkInterfaces detects Windows Clash Verge Meta TUN (198.18.0.1) and selects real UTF-8 physical NIC', () => {
  const nics = {
    Meta: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    VirtualNet: [{ family: 'IPv4', address: '172.31.17.81', internal: false }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.29.176.1', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    '以太网': [
      { family: 'IPv6', address: 'fe80::1', internal: false },
      { family: 'IPv4', address: '192.168.1.4', internal: false },
    ],
  };
  const analyzed = analyzeNetworkInterfaces(nics, { platform: 'win32' });
  assert.equal(analyzed.thirdPartyTun.detected, true);
  assert.deepEqual(analyzed.thirdPartyTun.interfaces, ['Meta']);
  assert.equal(analyzed.thirdPartyTun.fakeIpDetected, true);
  assert.equal(analyzed.physicalCandidates.length, 1);
  assert.equal(analyzed.physicalCandidates[0].name, '以太网');
  assert.equal(analyzed.physicalCandidates[0].ipv4, '192.168.1.4');

  // macOS idle link-local utun0 must NOT false-positive as third-party TUN
  const darwinIdle = analyzeNetworkInterfaces({
    utun0: [{ family: 'IPv6', address: 'fe80::1234', internal: false }],
    en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }],
  }, { platform: 'darwin' });
  assert.equal(darwinIdle.thirdPartyTun.detected, false);
  assert.equal(darwinIdle.physicalCandidates[0].name, 'en0');

  // Idle WireGuard / Tailscale / Clash virtual adapter without 198.18.0.0/16 and without active default route MUST NOT false-positive
  const winIdleVpn = analyzeNetworkInterfaces({
    WireGuard: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    Tailscale: [{ family: 'IPv4', address: '100.64.10.2', internal: false }],
    Meta: [{ family: 'IPv4', address: '172.16.0.2', internal: false }],
    '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
  }, { platform: 'win32' });
  assert.equal(winIdleVpn.thirdPartyTun.detected, false);
  assert.deepEqual(winIdleVpn.thirdPartyTun.interfaces, []);

  // When a third-party TUN adapter DOES hold an active 0.0.0.0/0 or 0.0.0.0/1 default route, detected IS true
  const winActiveWg = analyzeNetworkInterfaces({
    WireGuard: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
  }, { platform: 'win32', activeDefaultRouteInterfaces: ['WireGuard'] });
  assert.equal(winActiveWg.thirdPartyTun.detected, true);
  assert.deepEqual(winActiveWg.thirdPartyTun.interfaces, ['WireGuard']);

  // macOS active utun3 with 198.18.0.1 IS detected as third-party TUN
  const darwinClash = analyzeNetworkInterfaces({
    utun3: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }],
  }, { platform: 'darwin' });
  assert.equal(darwinClash.thirdPartyTun.detected, true);
  assert.equal(darwinClash.thirdPartyTun.fakeIpDetected, true);
});

test('OS route pickers ignore Meta/Clash default routes and pick lowest-metric physical NIC', () => {
  const candidates = [
    { name: 'WLAN', ipv4: '192.168.1.9', preferred: true },
    { name: '以太网', ipv4: '192.168.1.4', preferred: true },
  ];
  const winRoutes = JSON.stringify([
    { InterfaceAlias: 'Meta', NextHop: '198.18.0.1', RouteMetric: 0, InterfaceMetric: 1 },
    { InterfaceAlias: 'WLAN', NextHop: '192.168.1.1', RouteMetric: 0, InterfaceMetric: 55 },
    { InterfaceAlias: '以太网', NextHop: '192.168.1.1', RouteMetric: 0, InterfaceMetric: 25 },
  ]);
  const winPicked = pickPhysicalInterfaceFromWindowsRoutes(winRoutes, candidates);
  assert.equal(winPicked?.name, '以太网');

  const linuxCandidates = [
    { name: 'eth0', ipv4: '10.0.0.5', preferred: true },
    { name: 'wlan0', ipv4: '10.0.0.6', preferred: true },
  ];
  const linuxPicked = pickPhysicalInterfaceFromPosixRoute(
    'default via 198.18.0.1 dev Meta metric 1\ndefault via 10.0.0.1 dev wlan0 metric 600\ndefault via 10.0.0.1 dev eth0 metric 100\n',
    linuxCandidates,
    { platform: 'linux' },
  );
  assert.equal(linuxPicked?.name, 'eth0');

  const darwinPicked = pickPhysicalInterfaceFromPosixRoute(
    'default            198.18.0.1         UGScg       utun3\ndefault            192.168.1.1        UGScg       en0\n',
    [{ name: 'en0', ipv4: '192.168.1.8', preferred: true }],
    { platform: 'darwin' },
  );
  assert.equal(darwinPicked?.name, 'en0');
});

test('system proxy parsers detect Windows Clash 7897 / macOS scutil, ignore Dingtu 17899, and sanitize non-loopback hosts', () => {
  const winOn = parseWindowsRegInternetSettings(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
  `);
  assert.deepEqual(winOn, { detected: true, endpoint: '127.0.0.1:7897', port: 7897, suspectedClash: true });

  const winOff = parseWindowsRegInternetSettings(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
  `);
  assert.equal(winOff.detected, false);

  const winDingtu = parseWindowsRegInternetSettings(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:17899;https=127.0.0.1:17899
  `);
  assert.equal(winDingtu.detected, false, 'Dingtu own 17899 port must not trigger conflict');

  const corp = parseWindowsProxyServer('http://user:secret@proxy.corp.internal:8080');
  assert.equal(corp.endpoint, 'external:8080');
  assert.doesNotMatch(JSON.stringify(corp), /secret|corp\.internal/);

  const macProxy = parseDarwinScutilProxy(`
    HTTPEnable : 1
    HTTPProxy : 127.0.0.1
    HTTPPort : 7890
  `);
  assert.deepEqual(macProxy, { detected: true, endpoint: '127.0.0.1:7890', port: 7890, suspectedClash: true });
});

test('createHostNetworkTopologyDetector caches within TTL and refreshes on forceRefresh', async () => {
  let execCalls = 0;
  let nowMs = 1_000;
  let proxyEnabled = true;
  const detector = createHostNetworkTopologyDetector({
    platform: 'win32',
    cacheTtlMs: 4_000,
    now: () => nowMs,
    env: {},
    networkInterfaces: () => ({
      Meta: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
      '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
    }),
    execFileAsync: async (cmd) => {
      execCalls += 1;
      if (/route(?:\.exe)?$/i.test(cmd)) {
        return {
          stdout: [
            '===========================================================================',
            'IPv4 Route Table',
            '===========================================================================',
            'Active Routes:',
            'Network Destination        Netmask          Gateway       Interface  Metric',
            '          0.0.0.0          0.0.0.0      192.168.1.1      192.168.1.4     25',
            '===========================================================================',
            'Persistent Routes:',
            '  None',
          ].join('\n'),
        };
      }
      return {
        stdout: proxyEnabled
          ? 'ProxyEnable    REG_DWORD    0x1\nProxyServer    REG_SZ    127.0.0.1:7897\n'
          : 'ProxyEnable    REG_DWORD    0x0\nProxyServer    REG_SZ    127.0.0.1:7897\n',
      };
    },
  });

  const first = await detector.probe();
  assert.equal(first.physicalInterface, '以太网');
  assert.equal(first.physicalSource, 'os_route');
  assert.equal(first.thirdPartyTun.detected, true);
  assert.equal(first.systemProxy.detected, true);
  assert.equal(first.systemProxy.endpoint, '127.0.0.1:7897');
  assert.equal(execCalls, 2);

  // Within TTL: served from cache
  nowMs += 1_000;
  const second = await detector.probe();
  assert.equal(second, first);
  assert.equal(execCalls, 2);

  // forceRefresh bypasses cache
  proxyEnabled = false;
  const third = await detector.probe({ forceRefresh: true });
  assert.equal(third.systemProxy.detected, false);
  assert.equal(execCalls, 4);
});

test('C2: computeNetworkTopologyFingerprint detects NIC/IPv4/DNS changes and returns null during transient link drops', () => {
  assert.equal(computeNetworkTopologyFingerprint(null, '192.168.1.1'), null);
  assert.equal(computeNetworkTopologyFingerprint({ physicalInterface: null, physicalIpv4: null }, '192.168.1.1'), null);

  const wifiFp = computeNetworkTopologyFingerprint(
    { physicalInterface: 'WLAN', physicalIpv4: '192.168.1.12' },
    '192.168.1.1',
  );
  const hotspotFp = computeNetworkTopologyFingerprint(
    { physicalInterface: 'WLAN', physicalIpv4: '172.20.10.4' },
    '172.20.10.1',
  );
  const dnsChangedFp = computeNetworkTopologyFingerprint(
    { physicalInterface: 'WLAN', physicalIpv4: '192.168.1.12' },
    '223.5.5.5',
  );
  const ethFp = computeNetworkTopologyFingerprint(
    { physicalInterface: '以太网', physicalIpv4: '192.168.1.12' },
    '192.168.1.1',
  );

  assert.equal(wifiFp, 'wlan|192.168.1.12|192.168.1.1');
  assert.notEqual(wifiFp, hotspotFp);
  assert.notEqual(wifiFp, dnsChangedFp);
  assert.notEqual(wifiFp, ethFp);
});

test('Track A A2.1/A2.3: route.exe print parses EN/ZH routes, never blind-picks physicalCandidates[0], and detects only active default-route/Fake-IP TUN', async () => {
  const sampleWinRoute = [
    'IPv4 路由表',
    '===========================================================================',
    '活动路由:',
    '网络目标        网络掩码          网关       接口   跃点数',
    '          0.0.0.0          0.0.0.0      192.168.1.1      192.168.1.4     35',
    '          0.0.0.0        128.0.0.0         On-link         10.8.0.2       5',
    '===========================================================================',
    '永久路由:',
    '          0.0.0.0          0.0.0.0      192.168.99.1     192.168.99.2     1',
  ].join('\n');
  const parsed = parseWindowsRoutePrint(sampleWinRoute);
  assert.equal(parsed.length, 2, 'must ignore Persistent Routes / 永久路由');
  const picked = pickPhysicalInterfaceFromWindowsRoutes(sampleWinRoute, [
    { name: 'WLAN', ipv4: '192.168.99.2', preferred: true },
    { name: '以太网', ipv4: '192.168.1.4', preferred: true },
  ]);
  assert.equal(picked?.name, '以太网');

  const nicsWithActiveWg = {
    WireGuard: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
  };
  assert.deepEqual(extractActiveThirdPartyTunRoutesFromWindows(sampleWinRoute, nicsWithActiveWg), ['WireGuard']);
  assert.deepEqual(
    extractActiveThirdPartyTunRoutesFromPosix('0.0.0.0/1 via 10.8.0.1 dev wg0 metric 5\ndefault via 192.168.1.1 dev eth0 metric 100\n', { platform: 'linux' }),
    ['wg0'],
  );

  // When OS default route does not match any physical NIC (e.g. route.exe misses or returns only TUN gateway),
  // detector MUST return physicalInterface: null and physicalSource: 'none' (no alphabetical physicalCandidates[0] blind fallback).
  const commandsSeen = [];
  const unresolvedDetector = createHostNetworkTopologyDetector({
    platform: 'win32',
    cacheTtlMs: 0,
    networkInterfaces: () => ({
      AdapterAlpha: [{ family: 'IPv4', address: '10.10.0.5', internal: false }],
      WireGuard: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    }),
    execFileAsync: async (cmd, args) => {
      commandsSeen.push([cmd, ...args]);
      if (/route\.exe$/i.test(cmd)) {
        return { stdout: 'Active Routes:\n  0.0.0.0 0.0.0.0 198.18.0.1 10.8.0.2 1\n' };
      }
      return { stdout: '' };
    },
  });
  const snap = await unresolvedDetector.probe({ forceRefresh: true });
  assert.ok(commandsSeen.some(c => c[0] === 'route.exe' && c[1] === 'print' && c[2] === '0.0.0.0'), 'Windows detector must use route.exe print 0.0.0.0 instead of powershell.exe');
  assert.equal(commandsSeen.some(c => /powershell/i.test(c[0])), false);
  assert.equal(snap.physicalInterface, null);
  assert.equal(snap.physicalIpv4, null);
  assert.equal(snap.physicalSource, 'none');
  assert.equal(snap.thirdPartyTun.detected, true);
  assert.deepEqual(snap.thirdPartyTun.interfaces, ['WireGuard']);
});

test('all third-party TUN interface names remain non-physical without exempting utun199 or dingtu-tun0', () => {
  assert.equal(isThirdPartyTunInterfaceName('utun3', 'darwin'), true);
  assert.equal(isNonPhysicalInterfaceName('utun3', 'darwin'), true);
  assert.equal(isValidPhysicalInterfaceName('utun3', 'darwin'), false);

  assert.equal(isThirdPartyTunInterfaceName('utun4', 'darwin'), true);
  assert.equal(isThirdPartyTunInterfaceName('utun3', 'win32'), true);

  const macIfaces = {
    en0: [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
  };
  const cleanMac = analyzeNetworkInterfaces(macIfaces, {
    platform: 'darwin',
    activeDefaultRouteInterfaces: extractActiveThirdPartyTunRoutesFromPosix(
      'default 192.168.1.1 UGScg en0\n',
      { platform: 'darwin' },
    ),
  });
  assert.equal(cleanMac.thirdPartyTun.detected, false);
  assert.deepEqual(cleanMac.thirdPartyTun.interfaces, []);
  assert.deepEqual(cleanMac.physicalCandidates.map(c => c.name), ['en0']);

  const macWithThirdPartyUtun = {
    en0: [{ family: 'IPv4', address: '192.168.1.50', internal: false }],
    utun4: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
  };
  const conflictMac = analyzeNetworkInterfaces(macWithThirdPartyUtun, { platform: 'darwin' });
  assert.equal(conflictMac.thirdPartyTun.detected, true);
  assert.deepEqual(conflictMac.thirdPartyTun.interfaces, ['utun4']);
});

test('DESK-NET-P2-4: detector sets routeProbeFailed: true when OS route probe fails and false on success', async () => {
  const failing = createHostNetworkTopologyDetector({
    platform: 'win32',
    cacheTtlMs: 0,
    networkInterfaces: () => ({
      '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
    }),
    execFileAsync: async cmd => {
      if (/route\.exe$/i.test(cmd)) throw new Error('route access denied');
      return { stdout: '' };
    },
  });
  const failedSnap = await failing.probe({ forceRefresh: true });
  assert.equal(failedSnap.routeProbeFailed, true);
  assert.equal(failedSnap.physicalSource, 'none');

  const succeeding = createHostNetworkTopologyDetector({
    platform: 'win32',
    cacheTtlMs: 0,
    networkInterfaces: () => ({
      '以太网': [{ family: 'IPv4', address: '192.168.1.4', internal: false }],
    }),
    execFileAsync: async cmd => {
      if (/route\.exe$/i.test(cmd)) {
        return { stdout: 'Active Routes:\n  0.0.0.0 0.0.0.0 192.168.1.1 192.168.1.4 25\n' };
      }
      return { stdout: '' };
    },
  });
  const okSnap = await succeeding.probe({ forceRefresh: true });
  assert.equal(okSnap.routeProbeFailed, false);
  assert.equal(okSnap.physicalInterface, '以太网');
});

test('probe serializes forceRefresh follow-up without parallel OS cmds and bounds reg failure carry-over to max 2 failures', async () => {
  let execCalls = 0;
  let routeCalls = 0;
  let regCalls = 0;
  let regShouldFail = false;
  let activeNicIp = '192.168.1.4';
  let releaseFirst = null;

  const detector = createHostNetworkTopologyDetector({
    platform: 'win32',
    cacheTtlMs: 4_000,
    env: {},
    networkInterfaces: () => ({
      '以太网': [{ family: 'IPv4', address: activeNicIp, internal: false }],
    }),
    execFileAsync: async cmd => {
      execCalls += 1;
      if (/route\.exe$/i.test(cmd)) {
        const snapshotIp = activeNicIp;
        routeCalls += 1;
        if (routeCalls === 1) {
          await new Promise(resolve => { releaseFirst = resolve; });
        }
        return {
          stdout: `Active Routes:\n  0.0.0.0 0.0.0.0 192.168.1.1 ${snapshotIp} 25\n`,
        };
      }
      regCalls += 1;
      if (regShouldFail) {
        throw new Error('reg timeout');
      }
      return {
        stdout: 'ProxyEnable    REG_DWORD    0x1\nProxyServer    REG_SZ    127.0.0.1:7897\n',
      };
    },
  });

  // 1. P1 inFlight while P2 & P3 pass forceRefresh: true -> NO concurrent 2nd OS call, then ONE serial follow-up returns fresh IP
  const p1 = detector.probe();
  const p2 = detector.probe({ forceRefresh: true });
  const p3 = detector.probe({ forceRefresh: true });
  await new Promise(r => setImmediate(r));
  assert.equal(routeCalls, 1, 'concurrent forceRefresh must NOT overlap first OS route cmd');
  assert.equal(regCalls, 1);

  activeNicIp = '172.20.10.2'; // network switched right before p1 resolves
  releaseFirst?.();
  const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
  assert.equal(s1.physicalIpv4, '192.168.1.4');
  assert.equal(s2, s3, 'queued forceRefresh callers coalesce on single follow-up probe');
  assert.equal(s2.physicalIpv4, '172.20.10.2', 'forceRefresh follow-up must return fresh switched IP');
  assert.equal(routeCalls, 2);

  // 2. Two consecutive reg.exe failures carry over lastValidSystemProxy; 3rd failure clears carry-over to false
  regShouldFail = true;
  const f1 = await detector.probe({ forceRefresh: true });
  assert.equal(f1.proxyProbeFailed, true);
  assert.equal(f1.systemProxy.detected, true);
  assert.equal(f1.systemProxy.endpoint, '127.0.0.1:7897');

  const f2 = await detector.probe({ forceRefresh: true });
  assert.equal(f2.proxyProbeFailed, true);
  assert.equal(f2.systemProxy.detected, true);
  assert.equal(f2.systemProxy.endpoint, '127.0.0.1:7897');

  const f3 = await detector.probe({ forceRefresh: true });
  assert.equal(f3.proxyProbeFailed, true);
  assert.equal(f3.systemProxy.detected, false, 'after >2 consecutive failures carry-over must expire');
  assert.equal(f3.systemProxy.endpoint, null);

  // Recovery resets consecutive failure count
  regShouldFail = false;
  const okAfter = await detector.probe({ forceRefresh: true });
  assert.equal(okAfter.proxyProbeFailed, false);
  assert.equal(okAfter.systemProxy.detected, true);
});
