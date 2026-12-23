import { execFile as defaultExecFile } from 'node:child_process';
import { isIP } from 'node:net';
import { networkInterfaces as defaultNetworkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { LOCAL_PROXY } from './runtime-contract.mjs';

const defaultExecFileAsync = promisify(defaultExecFile);

const THIRD_PARTY_TUN_NAME_RE = /(?:^|[\s_.-])(?:meta|clash|mihomo|wintun|sing-tun|singbox|tun\d*|utun\d*|tailscale|wireguard|wg\d*|nekoray|nekobox|v2rayn|flclash|surge|shadowrocket|loon|quantumult|hiddify)(?:$|[\s_.-]|\d)/i;
const VIRTUAL_NON_PHYSICAL_NAME_RE = /(?:^|[\s_.-])(?:loopback|vethernet|vmware|virtualbox|vbox|virtualnet|hyper-v|tap-windows|openvpn|zerotier|hamachi|radmin|npcap|teredo|isatap|6to4|docker|br-[0-9a-f]+|veth\d*|virbr\d*|podman|cni\d*|flannel|anpi\d*|awdl\d*|llw\d*|bridge\d*)(?:$|[\s_.-]|\d)/i;
const PREFERRED_PHYSICAL_NAME_RE = /^(?:以太网|ethernet|wlan|wi-fi|wifi|本地连接|en\d+|eth\d+|eno\d+|enp\d+|wlp\d+)/i;

const SUSPECTED_CLASH_PORTS = new Set([7890, 7891, 7892, 7893, 7897, 7898, 7899]);

export function isThirdPartyTunInterfaceName(name, platform = process.platform) {
  if (typeof name !== 'string') return false;
  const clean = name.trim();
  if (!clean) return false;
  return THIRD_PARTY_TUN_NAME_RE.test(clean);
}

export function isNonPhysicalInterfaceName(name, platform = process.platform) {
  if (typeof name !== 'string') return true;
  const clean = name.trim();
  if (!clean) return true;
  return THIRD_PARTY_TUN_NAME_RE.test(clean) || VIRTUAL_NON_PHYSICAL_NAME_RE.test(clean);
}

export function isValidPhysicalInterfaceName(name, platform = process.platform) {
  if (typeof name !== 'string') return false;
  const clean = name.trim();
  if (!clean || clean.length > 128 || /[\u0000-\u001f\u007f]/.test(clean)) return false;
  return !isNonPhysicalInterfaceName(clean, platform);
}

/**
 * Computes a normalized fingerprint for active physical host network state
 * (interface name + primary IPv4 + physical upstream DNS). Returns null when
 * no usable physical adapter or DNS signal is available (e.g. transient link drop).
 */
export function computeNetworkTopologyFingerprint(topology, physicalDns = null) {
  const iface = typeof topology?.physicalInterface === 'string'
    ? topology.physicalInterface.trim().toLowerCase()
    : '';
  const ipv4 = typeof topology?.physicalIpv4 === 'string'
    ? topology.physicalIpv4.trim()
    : '';
  const dns = typeof physicalDns === 'string'
    ? physicalDns.trim()
    : '';
  if (!iface && !ipv4) return null;
  return `${iface}|${ipv4}|${dns}`;
}

export function isThirdPartyTunIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const clean = ip.trim();
  if (isIP(clean) !== 4) return false;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // Clash Verge / Mihomo TUN default range 198.18.0.0/16
  return parts[0] === 198 && parts[1] === 18;
}

export function isUsablePhysicalIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const clean = ip.trim();
  if (isIP(clean) !== 4) return false;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false; // Link-local APIPA
  if (a === 198 && (b === 18 || b === 19)) return false; // Clash / Dingtu Fake-IP 198.18.0.0/15
  if (a === 172 && b === 19) return false; // Dingtu / common TUN virtual subnet 172.19.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return false; // Tailscale / CGNAT virtual subnet
  return true;
}

function isIpv4Family(family) {
  return family === 'IPv4' || family === 4;
}

function sanitizeInterfaceLabel(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
}

const IPV4_ADDR_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function parseWindowsRoutePrint(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const routes = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:Persistent Routes|永久路由|IPv6\b)/i.test(line)) break;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const [destination, netmask, gateway, interfaceIp, rawMetric] = parts;
    if (!IPV4_ADDR_RE.test(destination) || !IPV4_ADDR_RE.test(netmask) || !IPV4_ADDR_RE.test(interfaceIp)) continue;
    if (destination !== '0.0.0.0' || (netmask !== '0.0.0.0' && netmask !== '128.0.0.0')) continue;
    const metric = Number(rawMetric);
    if (!Number.isFinite(metric)) continue;
    routes.push({
      destination,
      netmask,
      gateway: IPV4_ADDR_RE.test(gateway) ? gateway : '',
      interfaceIp,
      metric,
    });
  }
  return routes;
}

function isTunnelDefaultRouteCandidateName(name, platform = process.platform) {
  if (typeof name !== 'string') return false;
  const clean = name.trim();
  if (!clean) return false;
  return isThirdPartyTunInterfaceName(clean, platform) || /^(?:tun\d*|tap\d*|wg\d*|utun\d*|tailscale\d*|openvpn|tap-windows)/i.test(clean);
}

function buildIpv4ToInterfaceMap(nics) {
  const map = new Map();
  const entries = nics && typeof nics === 'object' ? Object.entries(nics) : [];
  for (const [rawName, addrList] of entries) {
    const name = sanitizeInterfaceLabel(rawName);
    if (!name || !Array.isArray(addrList)) continue;
    for (const addr of addrList) {
      if (!addr || addr.internal || !isIpv4Family(addr.family) || typeof addr.address !== 'string') continue;
      const ip = addr.address.trim();
      if (!ip) continue;
      const list = map.get(ip) || [];
      list.push(name);
      map.set(ip, list);
    }
  }
  return map;
}

export function extractActiveThirdPartyTunRoutesFromWindows(routesOutput, nics = {}) {
  if (!routesOutput) return [];
  const active = new Set();
  const ipv4Map = buildIpv4ToInterfaceMap(nics);
  const trimmed = typeof routesOutput === 'string' ? routesOutput.trim() : '';

  if (typeof routesOutput !== 'string' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = typeof routesOutput === 'string' ? JSON.parse(trimmed) : routesOutput;
    } catch {
      return [];
    }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const alias = sanitizeInterfaceLabel(row.InterfaceAlias || row.interfaceAlias || '');
      const nextHop = typeof row.NextHop === 'string' ? row.NextHop.trim() : '';
      const prefix = typeof row.DestinationPrefix === 'string' ? row.DestinationPrefix.trim() : '0.0.0.0/0';
      if (prefix !== '0.0.0.0/0' && prefix !== '0.0.0.0/1') continue;
      if (alias
          && (isTunnelDefaultRouteCandidateName(alias, 'win32') || isThirdPartyTunIpv4(nextHop))) {
        active.add(alias);
      }
    }
    return [...active];
  }

  for (const route of parseWindowsRoutePrint(routesOutput)) {
    const matchedNames = ipv4Map.get(route.interfaceIp) || [];
    const gwFakeIp = isThirdPartyTunIpv4(route.gateway);
    const ifFakeIp = isThirdPartyTunIpv4(route.interfaceIp);
    for (const name of matchedNames) {
      if (isTunnelDefaultRouteCandidateName(name, 'win32') || gwFakeIp || ifFakeIp) {
        active.add(name);
      }
    }
  }
  return [...active];
}

export function extractActiveThirdPartyTunRoutesFromPosix(stdout, { platform = 'linux' } = {}) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const active = new Set();
  if (platform === 'darwin') {
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const cols = line.split(/\s+/);
      if (cols.length < 4) continue;
      const [dest, gw] = cols;
      if (dest !== 'default' && dest !== '0/1' && dest !== '0.0.0.0/0' && dest !== '0.0.0.0/1') continue;
      const iface = cols[cols.length - 1];
      if (iface
          && (isTunnelDefaultRouteCandidateName(iface, platform) || isThirdPartyTunIpv4(gw))) {
        active.add(iface);
      }
    }
    return [...active];
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^(?:default|0\.0\.0\.0\/0|0\.0\.0\.0\/1)\s+/i.test(line)) continue;
    const devMatch = line.match(/\bdev\s+(\S+)/);
    if (!devMatch) continue;
    const iface = devMatch[1].trim();
    const viaMatch = line.match(/\bvia\s+(\S+)/);
    const gw = viaMatch ? viaMatch[1].trim() : '';
    if (iface
        && (isTunnelDefaultRouteCandidateName(iface, platform) || isThirdPartyTunIpv4(gw))) {
      active.add(iface);
    }
  }
  return [...active];
}

export function analyzeNetworkInterfaces(nics, { platform = process.platform, activeDefaultRouteInterfaces = [] } = {}) {
  const entries = nics && typeof nics === 'object' ? Object.entries(nics) : [];
  const activeRouteSet = new Set(
    Array.isArray(activeDefaultRouteInterfaces)
      ? activeDefaultRouteInterfaces.map(n => sanitizeInterfaceLabel(n).toLowerCase()).filter(Boolean)
      : [],
  );
  const thirdPartyTunInterfaces = [];
  let fakeIpDetected = false;
  const physicalCandidates = [];

  for (const [rawName, addrList] of entries) {
    const name = sanitizeInterfaceLabel(rawName);
    if (!name || !Array.isArray(addrList) || addrList.length === 0) continue;
    const lower = name.toLowerCase();
    const ipv4Addrs = addrList
      .filter(a => a && !a.internal && isIpv4Family(a.family) && typeof a.address === 'string')
      .map(a => a.address.trim());

    const hasFakeIp = ipv4Addrs.some(isThirdPartyTunIpv4);
    if (hasFakeIp) {
      fakeIpDetected = true;
    }

    const holdsActiveDefaultRoute = activeRouteSet.has(lower);
    const isTunName = isThirdPartyTunInterfaceName(name, platform);
    if (hasFakeIp || isTunName || holdsActiveDefaultRoute) {
      const activeTun = hasFakeIp || holdsActiveDefaultRoute;
      if (activeTun && thirdPartyTunInterfaces.length < 4) {
        thirdPartyTunInterfaces.push(name);
      }
      continue;
    }

    if (isNonPhysicalInterfaceName(name, platform)) continue;
    const usableIpv4 = ipv4Addrs.find(isUsablePhysicalIpv4) || null;
    if (!usableIpv4) continue;
    physicalCandidates.push({
      name,
      ipv4: usableIpv4,
      preferred: PREFERRED_PHYSICAL_NAME_RE.test(name),
    });
  }

  for (const activeName of activeDefaultRouteInterfaces || []) {
    const clean = sanitizeInterfaceLabel(activeName);
    if (clean
        && !thirdPartyTunInterfaces.includes(clean)
        && thirdPartyTunInterfaces.length < 4) {
      thirdPartyTunInterfaces.push(clean);
    }
  }

  physicalCandidates.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return Object.freeze({
    thirdPartyTun: Object.freeze({
      detected: thirdPartyTunInterfaces.length > 0 || fakeIpDetected,
      interfaces: Object.freeze(thirdPartyTunInterfaces),
      fakeIpDetected,
    }),
    physicalCandidates: Object.freeze(physicalCandidates),
  });
}

function normalizeProxyEndpoint(rawHost, rawPort) {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || /[\s\u0000-\u001f\u007f]/.test(host)) return null;
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const isDingtuProxy = isLoopback && port === LOCAL_PROXY.port;
  return {
    host: isLoopback ? '127.0.0.1' : 'external',
    port,
    isLoopback,
    isDingtuProxy,
    endpoint: isLoopback ? `127.0.0.1:${port}` : `external:${port}`,
    suspectedClash: isLoopback && SUSPECTED_CLASH_PORTS.has(port),
  };
}

export function parseWindowsProxyServer(rawProxyServer) {
  if (typeof rawProxyServer !== 'string' || !rawProxyServer.trim()) return null;
  const segments = rawProxyServer.trim().split(';').map(s => s.trim()).filter(Boolean);
  const prioritized = [];
  for (const seg of segments) {
    const eq = seg.indexOf('=');
    const scheme = eq > 0 ? seg.slice(0, eq).trim().toLowerCase() : '';
    const value = eq > 0 ? seg.slice(eq + 1).trim() : seg;
    if (!value) continue;
    const cleaned = value.replace(/^(?:https?|socks5h?|socks4a?|socks):\/\//i, '').replace(/\/.*$/, '');
    const strippedAuth = cleaned.includes('@') ? cleaned.slice(cleaned.lastIndexOf('@') + 1) : cleaned;
    const match = strippedAuth.match(/^(\[[^\]]+\]|[^:]+):(\d{1,5})$/);
    if (!match) continue;
    const parsed = normalizeProxyEndpoint(match[1], match[2]);
    if (!parsed) continue;
    const weight = scheme === 'https' ? 0 : scheme === 'http' ? 1 : scheme === '' ? 2 : 3;
    prioritized.push({ weight, parsed });
  }
  prioritized.sort((a, b) => a.weight - b.weight);
  return prioritized[0]?.parsed || null;
}

export function parseWindowsRegInternetSettings(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { detected: false, endpoint: null, port: null, suspectedClash: false };
  }
  const enableMatch = stdout.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
  const enabled = enableMatch ? Number.parseInt(enableMatch[1], enableMatch[1].toLowerCase().startsWith('0x') ? 16 : 10) === 1 : false;
  if (!enabled) {
    return { detected: false, endpoint: null, port: null, suspectedClash: false };
  }
  const serverMatch = stdout.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/im);
  const parsed = parseWindowsProxyServer(serverMatch ? serverMatch[1].trim() : '');
  if (!parsed || parsed.isDingtuProxy) {
    return { detected: false, endpoint: null, port: null, suspectedClash: false };
  }
  return {
    detected: true,
    endpoint: parsed.endpoint,
    port: parsed.port,
    suspectedClash: parsed.suspectedClash,
  };
}

export function parseDarwinScutilProxy(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { detected: false, endpoint: null, port: null, suspectedClash: false };
  }
  const readVal = key => {
    const m = stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : '';
  };
  const candidates = [
    { enabled: readVal('HTTPSEnable') === '1', host: readVal('HTTPSProxy'), port: readVal('HTTPSPort') },
    { enabled: readVal('HTTPEnable') === '1', host: readVal('HTTPProxy'), port: readVal('HTTPPort') },
    { enabled: readVal('SOCKSEnable') === '1', host: readVal('SOCKSProxy'), port: readVal('SOCKSPort') },
  ];
  for (const item of candidates) {
    if (!item.enabled || !item.host || !item.port) continue;
    const parsed = normalizeProxyEndpoint(item.host, item.port);
    if (parsed && !parsed.isDingtuProxy) {
      return {
        detected: true,
        endpoint: parsed.endpoint,
        port: parsed.port,
        suspectedClash: parsed.suspectedClash,
      };
    }
  }
  return { detected: false, endpoint: null, port: null, suspectedClash: false };
}

export function parseEnvProxy(env = process.env) {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of keys) {
    const raw = env?.[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const parsed = parseWindowsProxyServer(raw.trim());
    if (parsed && !parsed.isDingtuProxy) {
      return {
        detected: true,
        endpoint: parsed.endpoint,
        port: parsed.port,
        suspectedClash: parsed.suspectedClash,
      };
    }
  }
  return { detected: false, endpoint: null, port: null, suspectedClash: false };
}

export function pickPhysicalInterfaceFromWindowsRoutes(routesOutput, physicalCandidates) {
  if (!routesOutput || !Array.isArray(physicalCandidates) || physicalCandidates.length === 0) return null;
  const trimmed = typeof routesOutput === 'string' ? routesOutput.trim() : '';
  if (typeof routesOutput !== 'string' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = typeof routesOutput === 'string' ? JSON.parse(trimmed) : routesOutput;
    } catch {
      return null;
    }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const byLowerName = new Map(physicalCandidates.map(c => [c.name.toLowerCase(), c]));
    const scored = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const alias = sanitizeInterfaceLabel(row.InterfaceAlias || row.interfaceAlias || '');
      if (!alias || isNonPhysicalInterfaceName(alias)) continue;
      const nextHop = typeof row.NextHop === 'string' ? row.NextHop.trim() : '';
      if (nextHop && (nextHop === '0.0.0.0' || nextHop.startsWith('127.') || isThirdPartyTunIpv4(nextHop))) {
        continue;
      }
      const candidate = byLowerName.get(alias.toLowerCase());
      if (!candidate) continue;
      const routeMetric = Number.isFinite(Number(row.RouteMetric)) ? Number(row.RouteMetric) : 0;
      const ifaceMetric = Number.isFinite(Number(row.InterfaceMetric)) ? Number(row.InterfaceMetric) : 0;
      scored.push({ candidate, metric: routeMetric + ifaceMetric });
    }
    scored.sort((a, b) => a.metric - b.metric);
    return scored[0]?.candidate || null;
  }

  const byIpv4 = new Map(physicalCandidates.map(c => [c.ipv4, c]));
  const scored = [];
  for (const route of parseWindowsRoutePrint(routesOutput)) {
    if (route.netmask !== '0.0.0.0') continue;
    if (route.gateway && (route.gateway === '0.0.0.0' || route.gateway.startsWith('127.') || isThirdPartyTunIpv4(route.gateway))) {
      continue;
    }
    const candidate = byIpv4.get(route.interfaceIp);
    if (!candidate) continue;
    scored.push({ candidate, metric: route.metric });
  }
  scored.sort((a, b) => a.metric - b.metric);
  return scored[0]?.candidate || null;
}

export function pickPhysicalInterfaceFromPosixRoute(stdout, physicalCandidates, { platform = 'linux' } = {}) {
  if (typeof stdout !== 'string' || !stdout.trim() || !Array.isArray(physicalCandidates) || physicalCandidates.length === 0) {
    return null;
  }
  const byLowerName = new Map(physicalCandidates.map(c => [c.name.toLowerCase(), c]));
  if (platform === 'darwin') {
    const match = stdout.match(/^\s*interface:\s*(\S+)/m);
    if (match) {
      const candidate = byLowerName.get(match[1].trim().toLowerCase());
      if (candidate) return candidate;
    }
    for (const line of stdout.split(/\r?\n/)) {
      if (!/^default\s+/i.test(line.trim())) continue;
      const cols = line.trim().split(/\s+/);
      const iface = cols[cols.length - 1];
      const candidate = iface ? byLowerName.get(iface.toLowerCase()) : null;
      if (candidate) return candidate;
    }
    return null;
  }
  // Linux `ip -4 route show` / `ip -4 route show default`
  const scored = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!/^(?:default|0\.0\.0\.0\/0)\s+/i.test(line.trim())) continue;
    const devMatch = line.match(/\bdev\s+(\S+)/);
    if (!devMatch) continue;
    const candidate = byLowerName.get(devMatch[1].trim().toLowerCase());
    if (!candidate) continue;
    const metricMatch = line.match(/\bmetric\s+(\d+)/);
    scored.push({ candidate, metric: metricMatch ? Number(metricMatch[1]) : 0 });
  }
  scored.sort((a, b) => a.metric - b.metric);
  return scored[0]?.candidate || null;
}

export function createHostNetworkTopologyDetector({
  platform = process.platform,
  networkInterfaces = defaultNetworkInterfaces,
  execFileAsync = defaultExecFileAsync,
  env = process.env,
  cacheTtlMs = 4_000,
  commandTimeoutMs = 2_500,
  now = Date.now,
} = {}) {
  let cachedSnapshot = null;
  let cachedAtMs = 0;
  let inFlight = null;
  let queuedForcePromise = null;
  let lastValidSystemProxy = null;
  let consecutiveProxyProbeFailures = 0;
  const maxConsecutiveProxyProbeFailures = 2;

  async function queryOsRoutes(nics, physicalCandidates) {
    if (typeof execFileAsync !== 'function') {
      return { osRouteMatch: null, activeDefaultRouteInterfaces: [], routeProbeFailed: false };
    }
    try {
      if (platform === 'win32') {
        const { stdout } = await execFileAsync('route.exe', ['print', '0.0.0.0'], {
          encoding: 'utf8', windowsHide: true, timeout: commandTimeoutMs,
        });
        return {
          osRouteMatch: pickPhysicalInterfaceFromWindowsRoutes(stdout, physicalCandidates),
          activeDefaultRouteInterfaces: extractActiveThirdPartyTunRoutesFromWindows(stdout, nics),
          routeProbeFailed: false,
        };
      }
      if (platform === 'darwin') {
        const { stdout } = await execFileAsync('/usr/sbin/netstat', ['-rn', '-f', 'inet'], {
          encoding: 'utf8', timeout: commandTimeoutMs,
        });
        return {
          osRouteMatch: pickPhysicalInterfaceFromPosixRoute(stdout, physicalCandidates, { platform: 'darwin' }),
          activeDefaultRouteInterfaces: extractActiveThirdPartyTunRoutesFromPosix(stdout, { platform: 'darwin' }),
          routeProbeFailed: false,
        };
      }
      const { stdout } = await execFileAsync('ip', ['-4', 'route', 'show'], {
        encoding: 'utf8', timeout: commandTimeoutMs,
      });
      return {
        osRouteMatch: pickPhysicalInterfaceFromPosixRoute(stdout, physicalCandidates, { platform: 'linux' }),
        activeDefaultRouteInterfaces: extractActiveThirdPartyTunRoutesFromPosix(stdout, { platform: 'linux' }),
        routeProbeFailed: false,
      };
    } catch {
      return { osRouteMatch: null, activeDefaultRouteInterfaces: [], routeProbeFailed: true };
    }
  }

  async function querySystemProxy() {
    try {
      if (platform === 'win32' && typeof execFileAsync === 'function') {
        const { stdout } = await execFileAsync('reg.exe', [
          'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        ], { encoding: 'utf8', windowsHide: true, timeout: commandTimeoutMs });
        consecutiveProxyProbeFailures = 0;
        return { ...parseWindowsRegInternetSettings(stdout), proxyProbeFailed: false };
      }
      if (platform === 'darwin' && typeof execFileAsync === 'function') {
        const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
          encoding: 'utf8', timeout: commandTimeoutMs,
        });
        consecutiveProxyProbeFailures = 0;
        return { ...parseDarwinScutilProxy(stdout), proxyProbeFailed: false };
      }
      consecutiveProxyProbeFailures = 0;
      return { ...parseEnvProxy(env), proxyProbeFailed: false };
    } catch {
      consecutiveProxyProbeFailures += 1;
      const canReuseLast = Boolean(lastValidSystemProxy && consecutiveProxyProbeFailures <= maxConsecutiveProxyProbeFailures);
      if (!canReuseLast) {
        lastValidSystemProxy = null;
      }
      const fallbackOrLast = canReuseLast ? lastValidSystemProxy : parseEnvProxy(env);
      return { ...fallbackOrLast, proxyProbeFailed: true };
    }
  }

  async function runProbe() {
    let nics = {};
    try {
      nics = networkInterfaces() || {};
    } catch {
      nics = {};
    }
    const { physicalCandidates } = analyzeNetworkInterfaces(nics, { platform });
    const [routeInfo, sysProxyRaw] = await Promise.all([
      queryOsRoutes(nics, physicalCandidates),
      querySystemProxy(),
    ]);
    const { thirdPartyTun } = analyzeNetworkInterfaces(nics, {
      platform,
      activeDefaultRouteInterfaces: routeInfo.activeDefaultRouteInterfaces,
    });
    const selected = routeInfo.osRouteMatch || null;
    const physicalSource = selected ? 'os_route' : 'none';
    const proxyProbeFailed = Boolean(sysProxyRaw.proxyProbeFailed);

    const envProxy = !proxyProbeFailed && !sysProxyRaw.detected ? parseEnvProxy(env) : null;
    const effectiveProxy = proxyProbeFailed
      ? sysProxyRaw
      : (sysProxyRaw.detected ? sysProxyRaw : (envProxy || sysProxyRaw));
    const suspectedClash = Boolean(
      effectiveProxy.suspectedClash
      || (effectiveProxy.detected && thirdPartyTun.interfaces.some(n => /meta|clash|mihomo/i.test(n))),
    );
    const systemProxy = Object.freeze({
      detected: Boolean(effectiveProxy.detected),
      endpoint: effectiveProxy.endpoint || null,
      port: Number.isInteger(effectiveProxy.port) ? effectiveProxy.port : null,
      suspectedClash,
      ...(proxyProbeFailed ? { proxyProbeFailed: true } : {}),
    });
    if (!proxyProbeFailed) {
      lastValidSystemProxy = systemProxy;
    }

    const snapshot = Object.freeze({
      probedAt: new Date(now()).toISOString(),
      physicalInterface: selected?.name || null,
      physicalIpv4: selected?.ipv4 || null,
      physicalSource,
      routeProbeFailed: Boolean(routeInfo.routeProbeFailed),
      proxyProbeFailed,
      thirdPartyTun,
      systemProxy,
    });
    cachedSnapshot = snapshot;
    cachedAtMs = now();
    return snapshot;
  }

  function startFreshProbe() {
    const p = runProbe().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
  }

  async function probe({ forceRefresh = false } = {}) {
    if (inFlight) {
      if (!forceRefresh) return inFlight;
      if (!queuedForcePromise) {
        const currentInFlight = inFlight;
        queuedForcePromise = currentInFlight.catch(() => null).then(() => {
          queuedForcePromise = null;
          return inFlight || startFreshProbe();
        });
      }
      return queuedForcePromise;
    }
    const t = now();
    if (!forceRefresh && cachedSnapshot && Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 && (t - cachedAtMs) < cacheTtlMs) {
      return cachedSnapshot;
    }
    return startFreshProbe();
  }

  function getCached() {
    return cachedSnapshot;
  }

  function resetCache() {
    cachedSnapshot = null;
    cachedAtMs = 0;
  }

  return Object.freeze({
    probe,
    getCached,
    resetCache,
  });
}
