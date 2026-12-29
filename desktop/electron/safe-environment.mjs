import { createHash, randomBytes } from 'node:crypto';
import { getServers as getSystemDnsServers } from 'node:dns';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import {
  EXIT_POOL_LOCAL_PORT_END,
  EXIT_POOL_LOCAL_PORT_START,
  LOCAL_PROXY,
  MAX_EXIT_POOL_SIZE,
  isAllowedDingtuLoopbackPort,
  isAllowedDingtuProxyUrl,
} from './runtime-contract.mjs';


const fail = (code, message) => Object.assign(new Error(message), { code });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;
const TIMEZONE_PATTERN = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2}$|^UTC$/;
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2}|-[0-9]{3})?$/;

const DEFAULT_LOCALE_BY_COUNTRY = Object.freeze({
  US: 'en-US',
  GB: 'en-GB',
  CA: 'en-CA',
  AU: 'en-AU',
  NZ: 'en-NZ',
  SG: 'en-SG',
  IE: 'en-IE',
  JP: 'ja-JP',
  KR: 'ko-KR',
  DE: 'de-DE',
  FR: 'fr-FR',
  NL: 'nl-NL',
  CH: 'de-CH',
  SE: 'sv-SE',
  TW: 'zh-TW',
  HK: 'zh-HK',
});

export const LOCAL_HTTP_PROXY = LOCAL_PROXY.http;
export const REMOTE_SOCKS5H_PROXY = `socks5h://${LOCAL_PROXY.host}:${LOCAL_PROXY.port}`;

export function isValidIanaTimezone(value) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 64 || !TIMEZONE_PATTERN.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function normalizeLocaleTag(raw, countryCode = null) {
  const candidate = typeof raw === 'string' && raw.trim()
    ? raw.trim()
    : (countryCode && DEFAULT_LOCALE_BY_COUNTRY[countryCode]) || 'en-US';
  if (!LOCALE_PATTERN.test(candidate)) {
    throw fail('SAFE_ENV_LOCALE_INVALID', '出口语言区域标识格式无效。');
  }
  let canonical;
  try {
    [canonical] = Intl.getCanonicalLocales(candidate);
  } catch {
    throw fail('SAFE_ENV_LOCALE_INVALID', '出口语言区域标识不受支持。');
  }
  if (!canonical || !LOCALE_PATTERN.test(canonical)) {
    throw fail('SAFE_ENV_LOCALE_INVALID', '出口语言区域标识不受支持。');
  }
  return canonical;
}

export function normalizeExitGeoContext(input) {
  if (input === null || input === undefined) return null;
  if (!object(input)) throw fail('SAFE_ENV_GEO_INVALID', '出口地理环境元数据无效。');
  const allowed = ['countryCode', 'timezone', 'locale', 'regionLabel', 'posixLang', 'acceptLanguage'];
  if (Object.keys(input).some(key => !allowed.includes(key))) {
    throw fail('SAFE_ENV_GEO_INVALID', '出口地理环境包含未知字段。');
  }
  const rawCountry = typeof input.countryCode === 'string' ? input.countryCode.trim().toUpperCase() : '';
  if (!COUNTRY_CODE_PATTERN.test(rawCountry)) {
    throw fail('SAFE_ENV_GEO_INVALID', '出口国家代码无效。');
  }
  if (!isValidIanaTimezone(input.timezone)) {
    throw fail('SAFE_ENV_TIMEZONE_INVALID', '出口时区标识无效。');
  }
  const locale = normalizeLocaleTag(input.locale, rawCountry);
  const primaryLang = locale.split('-')[0];
  const posixBase = locale.includes('-') ? locale.replace('-', '_') : `${primaryLang}_${rawCountry}`;
  const posixLang = `${posixBase}.UTF-8`;
  const acceptLanguage = primaryLang === locale ? locale : `${locale},${primaryLang};q=0.9`;
  const regionLabel = typeof input.regionLabel === 'string' && input.regionLabel.trim().length > 0 && input.regionLabel.trim().length <= 64
    && !/[\u0000-\u001f\u007f]/.test(input.regionLabel)
    ? input.regionLabel.trim()
    : null;

  return Object.freeze({
    countryCode: rawCountry,
    timezone: input.timezone,
    locale,
    posixLang,
    acceptLanguage,
    regionLabel,
  });
}

/**
 * Encode a 2-letter ISO 3166-1 country code into Chromium's 16-bit integer `countryid_at_install`
 * (`(c0 << 8) | c1`), e.g. `US` -> `21843`, `CN` -> `17230`, `JP` -> `19024`, `SG` -> `21319`.
 */
export function resolveInstanceProfileDir({ rootDir, scope, appId, instanceId }) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw fail('SAFE_ENV_PROFILE_DIR_INVALID', '实例隔离根目录无效。');
  }
  if (typeof scope !== 'string' || !scope || scope.length > 512 || /[\u0000-\u001f\u007f]/.test(scope)) {
    throw fail('SAFE_ENV_SCOPE_INVALID', '账号隔离范围无效。');
  }
  if (typeof appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(appId)
      || typeof instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(instanceId)) {
    throw fail('SAFE_ENV_INSTANCE_INVALID', '应用实例标识无效。');
  }
  const scopeDigest = createHash('sha256').update(scope).digest('hex').slice(0, 24);
  return path.join(rootDir, 'workbench-profiles', scopeDigest, appId, instanceId);
}

export const SAFE_LAUNCH_PROXY_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'WS_PROXY',
  'WSS_PROXY',
  'NODE_USE_ENV_PROXY',
]);

export const SAFE_LAUNCH_GEO_ENV_KEYS = Object.freeze([
  'TZ',
  'LANG',
  'LANGUAGE',
  'LC_TIME',
  'LC_MESSAGES',
  'LC_CTYPE',
  'LC_NUMERIC',
  'LC_ALL',
]);

export const SAFE_LAUNCH_PROFILE_ENV_KEYS = Object.freeze([
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GROK_HOME',
  'GEMINI_CLI_HOME',
  'XDG_CONFIG_HOME',
]);

export const CLAUDE_DESKTOP_FORBIDDEN_CLI_SWITCHES = Object.freeze([
  'remote-debugging-port',
  'remote-debugging-pipe',
  'ignore-certificate-errors',
  'ignore-certificate-errors-spki-list',
  'host-resolver-rules',
  'host-rules',
  'disable-web-security',
  'log-net-log',
  'net-log-capture-mode',
  'ssl-key-log-file',
  'renderer-cmd-prefix',
  'utility-cmd-prefix',
  'gpu-launcher',
  'zygote-cmd-prefix',
]);

/**
 * Returns true if `arg` passes a switch blocked by Claude Desktop 4.23118.0+.
 */
export function isClaudeDesktopForbiddenCliSwitch(arg) {
  if (typeof arg !== 'string') return false;
  const trimmed = arg.trim();
  if (!trimmed.startsWith('-')) return false;
  const normalized = trimmed.replace(/^-+/, '').toLowerCase();
  if (!normalized) return false;
  return CLAUDE_DESKTOP_FORBIDDEN_CLI_SWITCHES.some(sw => normalized.startsWith(sw));
}

export const GEMINI_DESKTOP_FORBIDDEN_CLI_SWITCHES = Object.freeze([
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-allow-origins',
  'auto-open-devtools-for-tabs',
  'inspect',
  'inspect-brk',
  'inspect-brk-node',
  'inspect-wait',
  'inspect-port',
  'inspect-publish-uid',
  'js-flags',
  'no-sandbox',
  'disable-gpu-sandbox',
  'renderer-cmd-prefix',
  'utility-cmd-prefix',
  'gpu-launcher',
  'browser-subprocess-path',
  'proxy-server',
  'proxy-pac-url',
  'host-rules',
  'host-resolver-rules',
  'ignore-certificate-errors',
  'ignore-certificate-errors-spki-list',
  'allow-running-insecure-content',
  'disable-web-security',
  'load-extension',
  'disable-extensions-except',
  'bundled-web-dir',
]);

const GEMINI_DESKTOP_FORBIDDEN_CLI_SWITCH_SET = new Set(GEMINI_DESKTOP_FORBIDDEN_CLI_SWITCHES);

/**
 * Returns true if `arg` matches a switch rejected by Google Gemini Desktop v1.28.1+ startup security gate.
 */
export function isGeminiDesktopForbiddenCliSwitch(arg) {
  if (typeof arg !== 'string') return false;
  const trimmed = arg.trim();
  if (!trimmed.startsWith('-') && !trimmed.startsWith('/')) return false;
  const withoutPrefix = trimmed.replace(/^[-/]+/, '');
  if (!withoutPrefix) return false;
  const eqIdx = withoutPrefix.search(/[=:]/);
  const switchName = (eqIdx >= 0 ? withoutPrefix.slice(0, eqIdx) : withoutPrefix)
    .toLowerCase()
    .replace(/_/g, '-');
  return GEMINI_DESKTOP_FORBIDDEN_CLI_SWITCH_SET.has(switchName);
}

export const SAFE_LAUNCH_RELAY_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'XAI_BASE_URL',
]);

export const SAFE_LAUNCH_AUGMENTATION_ENV_KEYS = Object.freeze([
  ...SAFE_LAUNCH_PROXY_ENV_KEYS,
  ...SAFE_LAUNCH_GEO_ENV_KEYS,
  ...SAFE_LAUNCH_PROFILE_ENV_KEYS,
  ...SAFE_LAUNCH_RELAY_ENV_KEYS,
]);

export const OWN_NETWORK_PROXY_ENV_KEYS = SAFE_LAUNCH_PROXY_ENV_KEYS;

const OWN_NETWORK_URL_PROXY_KEYS = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'WS_PROXY',
  'WSS_PROXY',
]);

const DINGTU_LOOPBACK_PROXY_SEGMENT_RE = new RegExp(
  '^(?:(?:https?|socks5h?|socks4a?|socks|wss?):\\/\\/)?(?:[^/@\\s]+@)?(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):(?:17899|179(?:0[1-9]|1[0-6]))(?:[/?#]|$)',
  'i',
);

export function isDingtuProxyEnvValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (DINGTU_LOOPBACK_PROXY_SEGMENT_RE.test(trimmed)) return true;
  return trimmed.split(';').some(part => {
    const eq = part.indexOf('=');
    const candidate = eq >= 0 ? part.slice(eq + 1).trim() : part.trim();
    return DINGTU_LOOPBACK_PROXY_SEGMENT_RE.test(candidate);
  });
}

export function buildSafeLaunchAugmentation({
  mode = 'safe_tunnel',
  adapter = 'env-launch',
  appId = '',
  proxyUrl = null,
  proxyLabel = null,
  profileDir = null,
  relayEndpoint = null,
  hostEnv = process.env,
} = {}) {
  if (!['safe_tunnel', 'own_network'].includes(mode)) {
    throw fail('SAFE_ENV_MODE_INVALID', '网络环境模式无效。');
  }
  const normalizedProxyLabel = typeof proxyLabel === 'string'
    ? (proxyLabel.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || null)
    : null;
  const extraArgs = [];
  const envPatch = {};
  const stripEnvKeys = [];
  let stripDingtuProxyOnly = false;
  let effectiveHttpProxyUrl = null;

  if (mode === 'safe_tunnel') {
    let targetPort = LOCAL_PROXY.port;
    if (proxyUrl !== null && proxyUrl !== undefined && String(proxyUrl).trim() !== '') {
      if (!isAllowedDingtuProxyUrl(proxyUrl)) {
        throw fail('PROXY_PORT_LOCKED', '仅允许注入受控本机 127.0.0.1 安全出口代理。');
      }
      targetPort = Number(new URL(proxyUrl.trim()).port);
    }
    const httpProxy = `http://${LOCAL_PROXY.host}:${targetPort}`;
    const socks5hProxy = `socks5h://${LOCAL_PROXY.host}:${targetPort}`;
    effectiveHttpProxyUrl = httpProxy;
    envPatch.HTTP_PROXY = httpProxy;
    envPatch.http_proxy = httpProxy;
    envPatch.HTTPS_PROXY = httpProxy;
    envPatch.https_proxy = httpProxy;
    if (appId === 'antigravity-cli') {
      // Go-based `agy` CLI uses HTTP/HTTPS proxy cleanly (matching Cockpit Tools); avoid forcing
      // socks5h ALL_PROXY which can disrupt Go HTTP transport behavior.
      stripEnvKeys.push('ALL_PROXY', 'all_proxy');
    } else {
      envPatch.ALL_PROXY = socks5hProxy;
      envPatch.all_proxy = socks5hProxy;
    }
    // Strip stale WS_PROXY/WSS_PROXY inherited from host shell profiles; Node CLIs obtain
    // proxy closure via HTTP(S)_PROXY/ALL_PROXY/NODE_USE_ENV_PROXY=1.
    stripEnvKeys.push('WS_PROXY', 'WSS_PROXY');
    envPatch.NO_PROXY = `${LOCAL_PROXY.host},localhost,::1`;
    envPatch.no_proxy = `${LOCAL_PROXY.host},localhost,::1`;
    envPatch.NODE_USE_ENV_PROXY = '1';
    if (adapter === 'electron-launch') {
      extraArgs.push(`--proxy-server=${httpProxy}`);
      extraArgs.push(`--proxy-bypass-list=${LOCAL_PROXY.host};localhost;[::1]`);
    }
  } else {
    // In own_network mode, strip ONLY proxy env vars pointing to Dingtu's own 17899 listener
    // while preserving the user's host proxy env vars (e.g. Clash/VPN on 7890/7897).
    stripDingtuProxyOnly = true;
    const envObj = hostEnv && typeof hostEnv === 'object' ? hostEnv : {};
    const urlKeySet = new Set(OWN_NETWORK_URL_PROXY_KEYS.map(k => k.toLowerCase()));
    for (const [key, val] of Object.entries(envObj)) {
      if (!urlKeySet.has(key.toLowerCase())) continue;
      if (typeof val === 'string' && isDingtuProxyEnvValue(val)) {
        stripEnvKeys.push(key);
      }
    }
  }

  if (profileDir) {
    if (typeof profileDir !== 'string' || /[\u0000\r\n]/.test(profileDir)) {
      throw fail('SAFE_ENV_PROFILE_DIR_INVALID', '实例隔离目录无效。');
    }
    if (adapter === 'electron-launch') {
      extraArgs.push(`--user-data-dir=${profileDir}`);
    } else if (appId === 'codex-cli' || appId === 'codex') {
      envPatch.CODEX_HOME = profileDir;
    } else if (appId === 'claude-code') {
      envPatch.CLAUDE_CONFIG_DIR = profileDir;
    } else if (appId === 'grok-cli') {
      envPatch.GROK_HOME = profileDir;
    } else if (appId === 'gemini-cli') {
      envPatch.GEMINI_CLI_HOME = profileDir;
    } else if (appId === 'opencode') {
      envPatch.XDG_CONFIG_HOME = path.join(profileDir, 'config');
      envPatch.XDG_DATA_HOME = path.join(profileDir, 'data');
    }
  } else if (mode !== 'own_network' && (appId === 'codex-cli' || appId === 'codex' || appId === 'codex-desktop')) {
    stripEnvKeys.push('CODEX_HOME');
  }

  if (relayEndpoint) {
    if (!object(relayEndpoint) || typeof relayEndpoint.baseUrl !== 'string' || typeof relayEndpoint.protocol !== 'string') {
      throw fail('SAFE_ENV_RELAY_INVALID', '中转站注入参数无效。');
    }
    let parsed;
    try { parsed = new URL(relayEndpoint.baseUrl); } catch { throw fail('SAFE_ENV_RELAY_INVALID', '中转站地址无效。'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw fail('SAFE_ENV_RELAY_INVALID', '中转站必须使用受控 HTTPS 地址。');
    }
    const cleanBaseUrl = parsed.toString().replace(/\/$/, '');
    if (relayEndpoint.protocol === 'anthropic') {
      envPatch.ANTHROPIC_BASE_URL = cleanBaseUrl;
    } else if (relayEndpoint.protocol === 'openai' || relayEndpoint.protocol === 'openai-responses') {
      envPatch.OPENAI_BASE_URL = cleanBaseUrl;
    } else if (relayEndpoint.protocol === 'gemini') {
      envPatch.GOOGLE_GEMINI_BASE_URL = cleanBaseUrl;
    } else if (relayEndpoint.protocol === 'xai') {
      envPatch.XAI_BASE_URL = cleanBaseUrl;
      envPatch.OPENAI_BASE_URL = cleanBaseUrl;
    } else {
      throw fail('SAFE_ENV_RELAY_INVALID', '不支持的中转站协议类型。');
    }
  }

  return Object.freeze({
    mode,
    extraArgs: Object.freeze(extraArgs),
    envPatch: Object.freeze(envPatch),
    stripEnvKeys: Object.freeze(stripEnvKeys),
    stripDingtuProxyOnly,
    exitGeo: null,
    proxyUrl: effectiveHttpProxyUrl,
    proxyLabel: normalizedProxyLabel,
  });
}

const FALLBACK_PHYSICAL_DNS_IPV4 = '223.5.5.5';

export function isSafePhysicalDnsIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const clean = ip.trim();
  if (isIP(clean) !== 4) return false;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b === 19) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

export function resolvePhysicalHostDns({ dnsServers = null } = {}) {
  let candidates = [];
  if (Array.isArray(dnsServers)) {
    candidates = dnsServers;
  } else {
    try {
      candidates = getSystemDnsServers();
    } catch {
      candidates = [];
    }
  }
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().replace(/^\[|\]$/g, '').split(':')[0];
    if (isSafePhysicalDnsIpv4(clean)) return clean;
  }
  return FALLBACK_PHYSICAL_DNS_IPV4;
}

function sanitizeOpaqueId(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (!clean || clean.length > 200 || /[\u0000-\u001f\u007f]/.test(clean)) return null;
  return clean;
}

/**
 * Maintains a stable Dingtu user-account isolation scope (`customerId:userId`) across
 * re-logins, device replacements, and upgrades so persistent Web containers and profile
 * directories do not orphan on `device.id` rotation, while isolating distinct Dingtu users.
 * Persists strictly opaque IDs only (zero emails, tokens, or cookies).
 */
export function createStableAccountScopeStore({
  filePath = null,
  fallbackDeviceIdProvider = () => null,
} = {}) {
  const persisted = {
    version: 1,
    deviceToAccount: {},
    accountLegacyScopes: {},
  };
  let activeUserId = null;
  let activeCustomerId = null;

  if (typeof filePath === 'string' && filePath.trim() && existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.deviceToAccount && typeof raw.deviceToAccount === 'object') {
          for (const [k, v] of Object.entries(raw.deviceToAccount)) {
            const dk = sanitizeOpaqueId(k);
            const ak = sanitizeOpaqueId(v);
            if (dk && ak) persisted.deviceToAccount[dk] = ak;
          }
        }
        if (raw.accountLegacyScopes && typeof raw.accountLegacyScopes === 'object') {
          for (const [k, list] of Object.entries(raw.accountLegacyScopes)) {
            const ak = sanitizeOpaqueId(k);
            if (!ak || !Array.isArray(list)) continue;
            const cleanList = [...new Set(list.map(sanitizeOpaqueId).filter(Boolean))].slice(-16);
            if (cleanList.length) persisted.accountLegacyScopes[ak] = cleanList;
          }
        }
      }
    } catch {}
  }

  function save() {
    if (typeof filePath !== 'string' || !filePath.trim()) return;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(persisted, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, filePath);
    } catch {}
  }

  function recordLegacy(accountKey, legacyKey) {
    if (!accountKey || !legacyKey || accountKey === legacyKey) return false;
    const prev = Array.isArray(persisted.accountLegacyScopes[accountKey])
      ? persisted.accountLegacyScopes[accountKey]
      : [];
    if (prev.includes(legacyKey)) return false;
    persisted.accountLegacyScopes[accountKey] = [...prev, legacyKey].slice(-16);
    return true;
  }

  function currentDeviceId() {
    try {
      return sanitizeOpaqueId(fallbackDeviceIdProvider());
    } catch {
      return null;
    }
  }

  function resolveScope() {
    if (activeCustomerId && activeUserId) {
      return `${activeCustomerId}:${activeUserId}`;
    }
    const devId = currentDeviceId();
    if (devId && persisted.deviceToAccount[devId]) {
      const mapped = persisted.deviceToAccount[devId];
      if (!activeUserId || mapped.endsWith(`:${activeUserId}`)) {
        return mapped;
      }
    }
    if (activeUserId) {
      const suffix = `:${activeUserId}`;
      const knownFull = Object.values(persisted.deviceToAccount).find(v => v.endsWith(suffix) && !v.startsWith('user:'));
      if (knownFull) return knownFull;
      return `user:${activeUserId}`;
    }
    return devId;
  }

  function resolveLegacyScopes() {
    const active = resolveScope();
    if (!active) return [];
    const seen = new Set([active]);
    const out = [];
    const push = candidate => {
      const clean = sanitizeOpaqueId(candidate);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };
    const devId = currentDeviceId();
    if (devId) push(devId);
    if (activeUserId) push(`user:${activeUserId}`);
    const recorded = persisted.accountLegacyScopes[active];
    if (Array.isArray(recorded)) {
      for (const item of [...recorded].reverse()) push(item);
    }
    for (const [mappedDev, mappedAcct] of Object.entries(persisted.deviceToAccount)) {
      if (mappedAcct === active) push(mappedDev);
    }
    return out;
  }

  function observeProjectedRead(kind, value, explicitDeviceId = null) {
    let dirty = false;
    if (kind === 'me') {
      const nextUid = sanitizeOpaqueId(value?.user?.id);
      if (nextUid && nextUid !== activeUserId) {
        activeUserId = nextUid;
        activeCustomerId = null;
      }
    } else if (kind === 'overview' || kind === 'entitlements') {
      const nextCid = sanitizeOpaqueId(value?.customer?.id);
      if (nextCid) activeCustomerId = nextCid;
    }
    const devId = sanitizeOpaqueId(explicitDeviceId) || currentDeviceId();
    const resolved = resolveScope();
    if (resolved && (activeUserId || activeCustomerId)) {
      if (devId && persisted.deviceToAccount[devId] !== resolved) {
        const previousMapped = persisted.deviceToAccount[devId];
        persisted.deviceToAccount[devId] = resolved;
        dirty = true;
        if (previousMapped && previousMapped !== resolved && (!activeUserId || previousMapped === `user:${activeUserId}`)) {
          if (recordLegacy(resolved, previousMapped)) dirty = true;
        }
      }
      if (devId && recordLegacy(resolved, devId)) dirty = true;
      if (activeUserId && recordLegacy(resolved, `user:${activeUserId}`)) dirty = true;
    }
    if (dirty) save();
    return resolved;
  }

  function needsHydration() {
    return !(activeCustomerId && activeUserId);
  }

  function clearActiveSession() {
    activeUserId = null;
    activeCustomerId = null;
  }

  return Object.freeze({
    resolveScope,
    resolveLegacyScopes,
    observeProjectedRead,
    needsHydration,
    clearActiveSession,
  });
}
