import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';
import { isNonPublicLocalUrl } from './oauth-browser-window.mjs';

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const failHttp = (code, message, res) => Object.assign(new Error(message), {
  code,
  status: Number(res?.status) || 0,
  upstreamData: res?.data ?? null,
});

export const ANTIGRAVITY_OAUTH_CLIENT_ID = process.env.DINGTU_ANTIGRAVITY_OAUTH_CLIENT_ID || 'configure-antigravity-oauth-client-id';
export const ANTIGRAVITY_OAUTH_CLIENT_SECRET = process.env.DINGTU_ANTIGRAVITY_OAUTH_CLIENT_SECRET || '';
export const GEMINI_CLI_OAUTH_CLIENT_ID = process.env.DINGTU_GEMINI_CLI_OAUTH_CLIENT_ID || 'configure-gemini-cli-oauth-client-id';
export const GEMINI_CLI_OAUTH_CLIENT_SECRET = process.env.DINGTU_GEMINI_CLI_OAUTH_CLIENT_SECRET || '';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
export const CLOUD_CODE_ENDPOINTS = Object.freeze([
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com',
]);
const CLOUD_CODE_DEMOTION_TTL_MS = 10 * 60_000;
const CLOUD_CODE_FAST_FAIL_HTTP_STATUSES = new Set([400, 401, 403, 404]);
const cloudCodeEndpointDemotions = new Map();

export function resetCloudCodeEndpointHealth() {
  cloudCodeEndpointDemotions.clear();
}

export function getCloudCodeEndpointHealthSnapshot(nowMs = Date.now()) {
  const out = {};
  for (const [base, entry] of cloudCodeEndpointDemotions.entries()) {
    if (entry.demotedUntilMs <= nowMs) {
      cloudCodeEndpointDemotions.delete(base);
    } else {
      out[base] = { ...entry };
    }
  }
  return out;
}

function isCloudCodeTransportResetError(err) {
  const reason = classifyProbeNetworkReason(err);
  if (reason === 'ECONNRESET' || reason === 'PROXY_CONNECT_FAILED') return true;
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const msg = String(err?.message || err?.cause?.message || '').toLowerCase();
  return code.startsWith('ERR_SSL_')
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || msg.includes('tls')
    || msg.includes('handshake')
    || msg.includes('socket hang up')
    || msg.includes('connection reset')
    || msg.includes('client network socket disconnected');
}

function recordCloudCodeEndpointFailure(base, err, nowMs = Date.now()) {
  if (typeof base !== 'string' || !base) return;
  if (!isCloudCodeTransportResetError(err)) return;
  cloudCodeEndpointDemotions.set(base, {
    demotedUntilMs: nowMs + CLOUD_CODE_DEMOTION_TTL_MS,
    reason: classifyProbeNetworkReason(err),
  });
}

function recordCloudCodeEndpointSuccess(base) {
  if (typeof base === 'string' && base) {
    cloudCodeEndpointDemotions.delete(base);
  }
}

function orderCloudCodeEndpoints(endpoints, nowMs = Date.now()) {
  const list = Array.isArray(endpoints) ? endpoints : [];
  const healthy = [];
  const demoted = [];
  for (const base of list) {
    const entry = cloudCodeEndpointDemotions.get(base);
    if (entry && entry.demotedUntilMs > nowMs) {
      demoted.push(base);
    } else {
      if (entry) cloudCodeEndpointDemotions.delete(base);
      healthy.push(base);
    }
  }
  return [...healthy, ...demoted];
}
export const ANTIGRAVITY_BASELINE_VERSION = '2.39.0';
const ANTIGRAVITY_VERSION_RE = /^([0-9]{1,2})\.([0-9]{1,4})\.([0-9]{1,4})(?:[-+][A-Za-z0-9._-]{1,24})?$/;
let cachedAntigravityVersion = null;
let cachedAntigravityVersionKey = null;

function normalizeAntigravityVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ANTIGRAVITY_VERSION_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  // Reject Chromium/Electron host version markers such as 44.9.1.
  if (!Number.isInteger(major) || major < 1 || major >= 20) return null;
  return trimmed;
}

function readSmallRangeSync(filePath, start, length, fsApi = fsSync) {
  if (typeof fsApi.openSync === 'function' && typeof fsApi.readSync === 'function' && typeof fsApi.closeSync === 'function') {
    const fd = fsApi.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      let readTotal = 0;
      while (readTotal < length) {
        const n = fsApi.readSync(fd, buf, readTotal, length - readTotal, start + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      return readTotal > 0 ? buf.subarray(0, readTotal) : null;
    } finally {
      try { fsApi.closeSync(fd); } catch {}
    }
  }
  if (typeof fsApi.readFileSync === 'function') {
    const full = fsApi.readFileSync(filePath);
    const buf = Buffer.isBuffer(full) ? full : Buffer.from(full);
    return buf.subarray(start, start + length);
  }
  return null;
}

export function readAntigravityVersionFromAsar(asarPath, fsApi = fsSync) {
  if (typeof asarPath !== 'string' || !asarPath.trim()) return null;
  try {
    if (typeof fsApi.existsSync === 'function' && !fsApi.existsSync(asarPath)) return null;
    const prefix = readSmallRangeSync(asarPath, 0, 16, fsApi);
    if (!prefix || prefix.length < 16) return null;
    const headerPickleSize = prefix.readUInt32LE(4);
    const jsonLen = prefix.readUInt32LE(12);
    if (!Number.isSafeInteger(headerPickleSize) || headerPickleSize < 8 || headerPickleSize > 16 * 1024 * 1024) return null;
    if (!Number.isSafeInteger(jsonLen) || jsonLen < 2 || jsonLen > headerPickleSize) return null;
    const headerJsonBuf = readSmallRangeSync(asarPath, 16, jsonLen, fsApi);
    if (!headerJsonBuf || headerJsonBuf.length < jsonLen) return null;
    const header = JSON.parse(headerJsonBuf.toString('utf8'));
    const pkgMeta = header?.files?.['package.json'];
    if (!pkgMeta || typeof pkgMeta !== 'object') return null;
    const relOffset = Number(pkgMeta.offset);
    const size = Number(pkgMeta.size);
    if (!Number.isSafeInteger(relOffset) || relOffset < 0 || !Number.isSafeInteger(size) || size < 2 || size > 512 * 1024) {
      return null;
    }
    const dataStart = 8 + headerPickleSize + relOffset;
    const pkgBuf = readSmallRangeSync(asarPath, dataStart, size, fsApi);
    if (!pkgBuf || pkgBuf.length < size) return null;
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    const pkgIdentity = `${String(pkg?.name || '')} ${String(pkg?.productName || '')}`;
    if (!/antigravity/i.test(pkgIdentity)) return null;
    return normalizeAntigravityVersion(pkg?.version);
  } catch {
    return null;
  }
}

export function resetInstalledAntigravityVersionCache() {
  cachedAntigravityVersion = null;
  cachedAntigravityVersionKey = null;
}

function listAntigravityCandidateDirs({ platform = process.platform, env = process.env, installDir = null, executablePath = null } = {}) {
  const dirs = [];
  const pushDir = dir => {
    if (typeof dir === 'string' && dir.trim()) {
      const clean = dir.trim();
      if (!dirs.includes(clean)) dirs.push(clean);
    }
  };
  if (typeof installDir === 'string' && installDir.trim()) pushDir(installDir);
  if (typeof executablePath === 'string' && executablePath.trim()) {
    const cleanExe = executablePath.trim();
    const pathImpl = platform === 'win32' ? path.win32 : path;
    pushDir(pathImpl.dirname(cleanExe));
    if (platform === 'darwin') {
      pushDir(pathImpl.resolve(pathImpl.dirname(cleanExe), '..'));
    }
  }
  if (platform === 'win32') {
    const localAppData = typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA.trim() : null;
    const programFiles = typeof env?.ProgramFiles === 'string' && env.ProgramFiles.trim()
      ? env.ProgramFiles.trim()
      : (typeof env?.PROGRAMFILES === 'string' && env.PROGRAMFILES.trim() ? env.PROGRAMFILES.trim() : null);
    if (localAppData) {
      pushDir(path.win32.join(localAppData, 'Programs', 'antigravity'));
      pushDir(path.win32.join(localAppData, 'Programs', 'Antigravity'));
      pushDir(path.win32.join(localAppData, 'Programs', 'Antigravity IDE'));
    }
    if (programFiles) {
      pushDir(path.win32.join(programFiles, 'Antigravity'));
    }
  } else if (platform === 'darwin') {
    pushDir('/Applications/Antigravity.app/Contents');
    const home = typeof env?.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : null;
    if (home) pushDir(path.join(home, 'Applications', 'Antigravity.app', 'Contents'));
  } else {
    pushDir('/usr/share/antigravity');
    pushDir('/opt/Antigravity');
    pushDir('/opt/antigravity');
  }
  return dirs;
}

export function resolveInstalledAntigravityVersion({
  platform = process.platform,
  env = process.env,
  installDir = null,
  executablePath = null,
  fsApi = fsSync,
  bypassCache = false,
} = {}) {
  const explicitKey = `${platform}|${installDir || ''}|${executablePath || ''}|${env?.LOCALAPPDATA || ''}|${env?.HOME || ''}`;
  if (!bypassCache && cachedAntigravityVersion && cachedAntigravityVersionKey === explicitKey) {
    return cachedAntigravityVersion;
  }
  const pathImpl = platform === 'win32' ? path.win32 : path;
  const dirs = listAntigravityCandidateDirs({ platform, env, installDir, executablePath });
  let detected = null;
  for (const dir of dirs) {
    const resourcesDir = platform === 'darwin' && !/[\\/]Resources$/i.test(dir)
      ? pathImpl.join(dir, 'Resources')
      : pathImpl.join(dir, 'resources');
    const unpackedPkg = pathImpl.join(resourcesDir, 'app', 'package.json');
    try {
      if (typeof fsApi.existsSync !== 'function' || fsApi.existsSync(unpackedPkg)) {
        const raw = fsApi.readFileSync(unpackedPkg, 'utf8');
        const pkg = JSON.parse(raw);
        if (/antigravity/i.test(`${String(pkg?.name || '')} ${String(pkg?.productName || '')}`)) {
          const ver = normalizeAntigravityVersion(pkg?.version);
          if (ver) {
            detected = ver;
            break;
          }
        }
      }
    } catch {}
    const asarVer = readAntigravityVersionFromAsar(pathImpl.join(resourcesDir, 'app.asar'), fsApi);
    if (asarVer) {
      detected = asarVer;
      break;
    }
  }
  const resolved = detected || ANTIGRAVITY_BASELINE_VERSION;
  if (!bypassCache) {
    cachedAntigravityVersion = resolved;
    cachedAntigravityVersionKey = explicitKey;
  }
  return resolved;
}

export function buildCloudCodeUserAgent(platform = process.platform, arch = process.arch, version = null) {
  const osType = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : 'windows';
  const archType = arch === 'arm64' || arch === 'aarch64' ? 'arm64' : 'amd64';
  const ver = normalizeAntigravityVersion(version) || resolveInstalledAntigravityVersion({ platform });
  return `antigravity/${ver} (aidev_client; os_type=${osType}; arch=${archType}; cl=1003475615)`;
}
export function buildLoadCodeAssistUserAgent(platform = process.platform, arch = process.arch, version = null) {
  const osType = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : 'windows';
  const archType = arch === 'arm64' || arch === 'aarch64' ? 'arm64' : 'amd64';
  const ver = normalizeAntigravityVersion(version) || resolveInstalledAntigravityVersion({ platform });
  return `antigravity/${ver} ${osType}/${archType} google-api-nodejs-client/10.3.0`;
}
export const CLOUD_CODE_USER_AGENT = buildCloudCodeUserAgent();
export const LOAD_CODE_ASSIST_USER_AGENT = buildLoadCodeAssistUserAgent();
export const LOAD_CODE_ASSIST_X_GOOG_API_CLIENT = 'gl-node/22.21.1';
export const ANTIGRAVITY_USER_AGENT = CLOUD_CODE_USER_AGENT;

export function buildGeminiCliUserAgent(platform = process.platform, arch = process.arch) {
  return `GeminiCLI/0.1.22 (${platform}; ${arch})`;
}
export const GEMINI_CLI_USER_AGENT = buildGeminiCliUserAgent();
export const CODEX_CLI_USER_AGENT = 'codex_cli_rs/0.38.0';
export const CLAUDE_CODE_USER_AGENT = 'claude-code/1.0.98';
export const GITHUB_COPILOT_USER_AGENT = 'GithubCopilot/1.250.0';
export const CURSOR_CLIENT_USER_AGENT = 'Cursor/1.4.5';
export const WINDSURF_CLIENT_USER_AGENT = 'Windsurf/1.9.0';
export const KIRO_CLIENT_USER_AGENT = 'Kiro/0.1.25';
export function buildChromeWebUserAgent(platform = process.platform) {
  if (platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
  }
  if (platform === 'linux') {
    return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
  }
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
}
export const CHROME_WEB_USER_AGENT = buildChromeWebUserAgent();
export const ANTIGRAVITY_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
]);
export const GEMINI_CLI_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
]);

export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_URL = 'https://api.github.com/user';
export const COPILOT_VSCODE_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_AUTH_URL = 'https://auth.openai.com/oauth/authorize';
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';

export const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const CLAUDE_CODE_TOKEN_URLS = Object.freeze([
  'https://platform.claude.com/v1/oauth/token',
  'https://console.anthropic.com/v1/oauth/token',
]);

export const KIRO_START_URL = 'https://view.awsapps.com/start';
export const KIRO_DEFAULT_REGION = 'us-east-1';

export const WEB_LOGIN_TARGETS = Object.freeze({
  'claude-desktop': Object.freeze({
    url: 'https://claude.ai/login',
    origins: ['https://claude.ai'],
    cookieNames: ['sessionKey'],
    labelPrefix: 'Claude Desktop',
  }),
  claude: Object.freeze({
    url: 'https://claude.ai/login',
    origins: ['https://claude.ai', 'https://claude.com', 'https://anthropic.com'],
    cookieNames: ['sessionKey'],
    labelPrefix: 'Claude Web',
  }),
  cursor: Object.freeze({
    url: 'https://cursor.com/dashboard',
    origins: ['https://cursor.com', 'https://www.cursor.com'],
    cookieNames: ['WorkosCursorSessionToken'],
    labelPrefix: 'Cursor',
  }),
  windsurf: Object.freeze({
    url: 'https://windsurf.com/profile',
    origins: ['https://windsurf.com', 'https://codeium.com'],
    cookieNames: ['__session', 'codeium_session', 'windsurf_session'],
    labelPrefix: 'Windsurf',
  }),
  chatgpt: Object.freeze({
    url: 'https://chatgpt.com/',
    origins: ['https://chatgpt.com', 'https://chat.openai.com'],
    cookieNames: ['__Secure-next-auth.session-token', '__Secure-next-auth.session-token.0'],
    labelPrefix: 'ChatGPT',
  }),
  grok: Object.freeze({
    url: 'https://grok.com/',
    origins: ['https://grok.com', 'https://accounts.x.ai'],
    cookieNames: ['sso', 'sso-rw'],
    labelPrefix: 'Grok',
  }),
  'grok-cli': Object.freeze({
    url: 'https://grok.com/',
    origins: ['https://grok.com', 'https://accounts.x.ai'],
    cookieNames: ['sso', 'sso-rw'],
    labelPrefix: 'Grok CLI',
  }),
  manus: Object.freeze({
    url: 'https://manus.im/',
    origins: [
      'https://manus.im',
      'https://www.manus.im',
      'https://api.manus.im',
      'https://app.manus.im',
      'https://auth.manus.im',
      'https://manus.ai',
      'https://www.manus.ai',
      'https://api.manus.ai',
      'https://app.manus.ai',
    ],
    cookieNames: [
      'session_id', 'sessionId', 'sessionUid', 'session', 'sid', 'connect.sid',
      'manus_session', 'manus_token', 'stytch_session', 'auth_token', 'access_token', 'refresh_token', 'id_token',
      '__Secure-next-auth.session-token', '__Host-next-auth.session-token',
      'token', 'jwt', 'uid',
    ],
    allowAnyAuthCookie: true,
    labelPrefix: 'Manus',
  }),
  metamuse: Object.freeze({
    url: 'https://muse.ai/',
    origins: [
      'https://muse.ai',
      'https://www.muse.ai',
      'https://api.muse.ai',
      'https://app.muse.ai',
      'https://auth.muse.ai',
      'https://studio.muse.ai',
      'https://muse.meta.com',
      'https://meta.ai',
      'https://www.meta.ai',
      'https://api.meta.ai',
    ],
    cookieNames: [
      'sessionid', 'session', 'session_id', 'sid', 'connect.sid',
      'c_user', 'xs', 'abra_sess',
      'access_token', 'auth_token', 'refresh_token', 'id_token', 'token', 'jwt',
      '__Secure-next-auth.session-token', '__Host-next-auth.session-token',
      'muse_session', 'muse_token',
    ],
    allowAnyAuthCookie: true,
    labelPrefix: 'Meta Muse',
  }),
  'gemini-web': Object.freeze({
    url: 'https://gemini.google.com/',
    origins: ['https://gemini.google.com', 'https://google.com'],
    cookieNames: ['__Secure-1PSID', '__Secure-3PSID', 'SID'],
    labelPrefix: 'Gemini Web',
  }),
});

const TRACKING_OR_CDN_COOKIE_PATTERN = /^(?:_ga|_gid|_gat|_fbp|_fbc|__cf_bm|cf_clearance|_cfuvid|__cfruid|__cflb|locale|lang|language|theme|csrf|xsrf|captcha|turnstile|g_state|nid|aec|socs|consent|optanon|amplitude|sentry|ph_|mp_|ajs_|intercom-)/i;
const FORBIDDEN_NON_AUTH_COOKIE_PATTERN = /(?:csrf|xsrf|captcha|turnstile)/i;
const AUTH_LIKE_COOKIE_PATTERN = /^(?:__session|__client|__client_uat|session|session_id|sessionid|sessionuid|session_token|sid|sess|abra_sess|connect\.sid|_manus_session|manus_session|manus_token|_muse_session|muse_session|muse_token|access_token|auth_token|refresh_token|id_token|token|jwt|c_user|xs|uid|stytch_session|privy-token|ory_kratos_session|sb-[a-z0-9-]+-auth-token.*)$|(?:session|session_token|sessionid|sessionuid|abra_sess|connect\.sid|stytch_session|privy-token|ory_kratos_session|auth_token|auth-token|refresh_token|clerk|next-auth|workos|cognito|firebase|bearer)/i;
const LOGIN_PAGE_URL_PATTERN = /^https?:\/\/(?:accounts\.google\.com|auth\.meta\.com|login\.microsoftonline\.com)\b/i;

export function isUnauthenticatedLoginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  if (LOGIN_PAGE_URL_PATTERN.test(rawUrl.trim())) return true;
  try {
    const parsed = new URL(rawUrl.trim());
    return /^\/(?:login|signin|sign-in|auth|oauth)(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function cookieMatchesOrigins(cookieDomain, originHosts) {
  const host = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  if (!host) return false;
  return (originHosts || []).some(raw => {
    let oh = String(raw || '').trim().toLowerCase();
    if (oh.includes('://')) {
      try { oh = new URL(oh).hostname.toLowerCase(); } catch { return false; }
    }
    oh = oh.replace(/^\./, '');
    return Boolean(oh) && (host === oh || oh.endsWith(`.${host}`) || host.endsWith(`.${oh}`));
  });
}

function validCleanEmail(candidate) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return /^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,}$/.test(trimmed) ? trimmed : null;
}

const PLACEHOLDER_TOKEN_SET = new Set(['null', 'undefined', 'none', 'anonymous', 'guest', 'false', 'true', 'empty', 'placeholder']);

function normalizeAuthTokenCandidate(raw) {
  if (typeof raw !== 'string') return null;
  let token = raw.trim();
  if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, '').trim();
  if (token.length < 16 || token.length > 8192 || /\s/.test(token)) return null;
  if (PLACEHOLDER_TOKEN_SET.has(token.toLowerCase())) return null;
  return token;
}

export function extractAuthTokenFromRequestHeaders(requestHeaders) {
  if (!requestHeaders || typeof requestHeaders !== 'object') return null;
  for (const [k, rawVal] of Object.entries(requestHeaders)) {
    const lower = String(k || '').toLowerCase();
    const val = Array.isArray(rawVal) ? String(rawVal[0] || '') : String(rawVal || '');
    if (lower === 'authorization' && /^bearer\s+/i.test(val.trim())) {
      const tok = normalizeAuthTokenCandidate(val);
      if (tok) return tok;
    } else if (lower === 'x-auth-token') {
      const tok = normalizeAuthTokenCandidate(val);
      if (tok) return tok;
    }
  }
  return null;
}

export const META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID = '406cd44441421b58cea8309747129141947de9f499';
export const META_MUSE_ROUTER_STATE_TREE = '%5B%22%22%2C%7B%22children%22%3A%5B%22(authenticated)%22%2C%7B%22children%22%3A%5B%22(shell)%22%2C%7B%22children%22%3A%5B%5B%22path%22%2C%22%22%2C%22oc%22%2Cnull%5D%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C16%5D';

let cachedMetaMuseActionId = META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID;

export function normalizeMetaMuseViewerId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || s.length < 3 || s.length > 64) return null;
  if (/^(?:0+|null|undefined|none|anonymous|guest|false|true)$/i.test(s)) return null;
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : null;
}

export function extractMetaMuseActionIdFromChunk(jsText) {
  if (typeof jsText !== 'string' || !jsText) return null;
  const primary = /createServerReference\s*\(\s*["']([0-9a-f]{40})["'][^)]{0,260}["']fetchSubscriptionAction["']/i.exec(jsText);
  if (primary?.[1]) return primary[1].toLowerCase();
  const secondary = /["']([0-9a-f]{40})["'][^;\n]{0,180}["']fetchSubscriptionAction["']/i.exec(jsText);
  if (secondary?.[1]) return secondary[1].toLowerCase();
  return null;
}

export function extractMetaMuseDeploymentIdFromHtml(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText) return null;
  const fromQuery = /[?&]dpl=(dpl_[A-Za-z0-9_-]{6,64})/.exec(htmlText);
  if (fromQuery?.[1]) return fromQuery[1];
  const fromJson = /"deploymentId"\s*:\s*"(dpl_[A-Za-z0-9_-]{6,64})"/.exec(htmlText);
  if (fromJson?.[1]) return fromJson[1];
  return null;
}

export function extractMetaMuseChunkUrlsFromHtml(htmlText, baseUrl = 'https://muse.ai') {
  if (typeof htmlText !== 'string' || !htmlText) return [];
  const seen = new Set();
  const out = [];
  const re = /(?:src|href)=["']([^"']*\/_next\/static\/[^"']+\.js(?:\?[^"']*)?)["']|["'](\/_next\/static\/[^"']+\.js(?:\?[^"']*)?)["']/gi;
  let m;
  while ((m = re.exec(htmlText)) !== null) {
    const raw = m[1] || m[2];
    if (!raw) continue;
    try {
      const resolved = new URL(raw, baseUrl).toString();
      if (!resolved.startsWith('https://')) continue;
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      out.push(resolved);
      if (out.length >= 24) break;
    } catch {}
  }
  return out;
}

export function parseNextActionRscPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && parsed.subscription && typeof parsed.subscription === 'object') {
        return parsed;
      }
    } catch {}
  }
  const lines = trimmed.split(/\r?\n/);
  for (const line of lines) {
    const m = /^[0-9a-f]+:(.*)$/i.exec(line.trim());
    if (!m) continue;
    const body = m[1].trim();
    if (!body.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && parsed.subscription && typeof parsed.subscription === 'object') {
        return parsed;
      }
    } catch {}
  }
  return null;
}

export function normalizeMetaMusePlan(rawPayload) {
  const sub = rawPayload && typeof rawPayload === 'object'
    ? (rawPayload.subscription && typeof rawPayload.subscription === 'object' ? rawPayload.subscription : rawPayload)
    : null;
  if (!sub || typeof sub !== 'object') return null;
  const candidates = [sub.subscriptionType, sub.tier?.name, sub.tier?.tierCode];
  for (const cand of candidates) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    const raw = cand.trim();
    const upper = raw.toUpperCase();
    if (/^(?:FREE|MUSE[\s_-]*FREE|HATCH[\s_-]*FREE)$/.test(upper) || /\bFREE\b/.test(upper)) return 'FREE';
    if (/\bENTERPRISE\b/.test(upper)) return 'ENTERPRISE';
    if (/\bULTRA\b/.test(upper)) return 'ULTRA';
    if (/\bMAX\b/.test(upper)) return 'MAX';
    if (/\bTEAM\b/.test(upper)) return 'TEAM';
    if (/\bPLUS\b/.test(upper)) return 'PLUS';
    if (/\bPRO\b/.test(upper)) return 'PRO';
    return upper.slice(0, 32);
  }
  return null;
}

export function extractMetaMuseQuotas(rawPayload) {
  const parsed = typeof rawPayload === 'string'
    ? parseNextActionRscPayload(rawPayload)
    : (rawPayload && typeof rawPayload === 'object' ? rawPayload : null);
  const sub = parsed?.subscription && typeof parsed.subscription === 'object'
    ? parsed.subscription
    : (parsed && (parsed.usage || parsed.topupTotal !== undefined || parsed.subscriptionType || parsed.tier) ? parsed : null);
  if (!sub) return { plan: null, quotas: [] };

  const plan = normalizeMetaMusePlan(sub);
  const quotas = [];

  const usage = sub.usage && typeof sub.usage === 'object' ? sub.usage : null;
  const pctUsedNum = usage && usage.percentUsed != null ? Number(usage.percentUsed) : NaN;
  const hasWeeklyLabel = typeof sub.usageRowLabel === 'string' && sub.usageRowLabel.trim().length > 0;
  const hasWeeklyVal = typeof sub.usageRowValueLabel === 'string' && sub.usageRowValueLabel.trim().length > 0;
  if (Number.isFinite(pctUsedNum) || hasWeeklyLabel || hasWeeklyVal) {
    const remainingPct = Number.isFinite(pctUsedNum) ? clampPct(100 - pctUsedNum) : null;
    const rawReset = usage && usage.resetsAt != null ? Number(usage.resetsAt) : NaN;
    let resetAt = null;
    if (Number.isFinite(rawReset) && rawReset > 0) {
      const resetMs = rawReset > 1e12 ? rawReset : rawReset * 1000;
      const d = new Date(resetMs);
      if (!Number.isNaN(d.getTime())) resetAt = d.toISOString();
    } else if (typeof usage?.resetsAt === 'string' && usage.resetsAt.trim()) {
      const d = new Date(usage.resetsAt.trim());
      if (!Number.isNaN(d.getTime())) resetAt = d.toISOString();
    }
    const label = hasWeeklyLabel ? sub.usageRowLabel.trim().slice(0, 48) : '周限额';
    const usedText = hasWeeklyVal
      ? sub.usageRowValueLabel.trim().slice(0, 64)
      : (Number.isFinite(pctUsedNum) ? `${Math.round(pctUsedNum)}% used` : null);
    const statusHint = typeof sub.statusSubtitle === 'string' && sub.statusSubtitle.trim()
      ? sub.statusSubtitle.trim().slice(0, 80)
      : null;
    quotas.push({
      id: 'weekly_plan',
      label,
      remainingPct,
      usedText,
      resetAt,
      statusHint,
      tone: toneForPct(remainingPct),
    });
  }

  const topupTotal = sub.topupTotal != null ? Number(sub.topupTotal) : NaN;
  const topupBalance = sub.topupBalance != null ? Number(sub.topupBalance) : NaN;
  const hasTopupValueLabel = typeof sub.topupRowValueLabel === 'string' && sub.topupRowValueLabel.trim().length > 0;
  if ((Number.isFinite(topupTotal) && topupTotal > 0) || hasTopupValueLabel) {
    const remainingPct = Number.isFinite(topupTotal) && topupTotal > 0 && Number.isFinite(topupBalance)
      ? clampPct(Math.round((topupBalance / topupTotal) * 100))
      : null;
    const label = typeof sub.topupRowLabel === 'string' && sub.topupRowLabel.trim()
      ? sub.topupRowLabel.trim().slice(0, 48)
      : 'Additional tokens';
    const usedText = hasTopupValueLabel ? sub.topupRowValueLabel.trim().slice(0, 80) : null;
    quotas.push({
      id: 'additional_tokens',
      label,
      remainingPct,
      usedText,
      resetAt: null,
      statusHint: '永不过期',
      tone: toneForPct(remainingPct),
    });
  }

  return { plan, quotas };
}

export async function probeMetaMuseWithFetch({
  fetchFn,
  cookieHeader = null,
  accessToken = null,
  cleanUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  fallbackActionId = null,
  timeoutMs = 5000,
} = {}) {
  if (typeof fetchFn !== 'function') {
    return { ok: false, sessionVerified: false, unauthenticated: false, status: 0, viewerId: null, accessToken: null, plan: null, usageData: null, quotas: [], usageStatus: 0 };
  }
  const baseHeaders = {
    'User-Agent': cleanUa,
    Origin: 'https://muse.ai',
    Referer: 'https://muse.ai/',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };
  const callText = async (url, { method = 'GET', headers = {}, body = undefined } = {}) => {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      const res = await fetchFn(url, {
        method,
        credentials: 'include',
        headers: { ...baseHeaders, ...headers },
        ...(body !== undefined ? { body } : {}),
        signal: ctl.signal,
      });
      clearTimeout(t);
      const text = typeof res?.text === 'function'
        ? await res.text().catch(() => '')
        : (typeof res?.text === 'string'
          ? res.text
          : (typeof res?.rawText === 'string'
            ? res.rawText
            : (res?.data && typeof res.data === 'object' ? JSON.stringify(res.data) : '')));
      let json = null;
      if (res?.data && typeof res.data === 'object') {
        json = res.data;
      } else if (text) {
        try { json = JSON.parse(text); } catch {}
      }
      return { ok: Boolean(res?.ok), status: Number(res?.status) || 0, text, json };
    } catch {
      return { ok: false, status: 0, text: '', json: null };
    }
  };

  // 1. Authoritative session check: POST https://muse.ai/api/auth/check
  const checkRes = await callText('https://muse.ai/api/auth/check', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: '{}',
  });

  if (checkRes.status === 401 || checkRes.status === 403 || (checkRes.ok && checkRes.json && checkRes.json.ok === false)) {
    return {
      ok: false,
      sessionVerified: false,
      unauthenticated: true,
      status: checkRes.status || 401,
      viewerId: null,
      accessToken: null,
      plan: null,
      usageData: null,
      quotas: [],
      usageStatus: 0,
    };
  }

  const viewerId = checkRes.ok && checkRes.json?.ok === true
    ? normalizeMetaMuseViewerId(checkRes.json.viewer_id)
    : null;
  const resolvedAccessToken = normalizeAuthTokenCandidate(checkRes.json?.access_token)
    || normalizeAuthTokenCandidate(accessToken)
    || null;
  const sessionVerified = Boolean(checkRes.ok && checkRes.json?.ok === true && viewerId);
  if (!sessionVerified) {
    return {
      ok: false,
      sessionVerified: false,
      unauthenticated: false,
      status: checkRes.status,
      viewerId: null,
      accessToken: resolvedAccessToken,
      plan: null,
      usageData: null,
      quotas: [],
      usageStatus: 0,
    };
  }

  // 2. Next.js Server Action: fetchSubscriptionAction (cached/fallback first, dynamic HTML+chunk recovery on failure)
  const callSubscriptionAction = async (actionId, deploymentId = null) => {
    const r = await callText('https://muse.ai/', {
      method: 'POST',
      headers: {
        Accept: 'text/x-component',
        'Content-Type': 'text/plain;charset=UTF-8',
        'Next-Action': actionId,
        'Next-Router-State-Tree': META_MUSE_ROUTER_STATE_TREE,
        ...(deploymentId ? { 'x-deployment-id': deploymentId } : {}),
      },
      body: '[{"includeAgreement":true}]',
    });
    const parsed = r.ok ? parseNextActionRscPayload(r.text) : null;
    return { status: r.status, parsed };
  };

  const initialActionId = (typeof fallbackActionId === 'string' && /^[0-9a-f]{40}$/i.test(fallbackActionId))
    ? fallbackActionId.toLowerCase()
    : cachedMetaMuseActionId;

  let subAttempt = await callSubscriptionAction(initialActionId, null);
  let usedActionId = initialActionId;

  if (!subAttempt.parsed) {
    // Dynamically discover latest fetchSubscriptionAction ID from https://muse.ai/ HTML & /_next/static/ JS chunks
    const htmlRes = await callText('https://muse.ai/', {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    if (htmlRes.ok && htmlRes.text) {
      const deploymentId = extractMetaMuseDeploymentIdFromHtml(htmlRes.text);
      const chunkUrls = extractMetaMuseChunkUrlsFromHtml(htmlRes.text, 'https://muse.ai');
      let discoveredId = null;
      for (let i = 0; i < Math.min(chunkUrls.length, 16) && !discoveredId; i += 4) {
        const batch = chunkUrls.slice(i, i + 4);
        const results = await Promise.all(batch.map(u => callText(u, { method: 'GET', headers: { Accept: 'application/javascript,*/*' } })));
        for (const chunkRes of results) {
          if (!chunkRes.ok || !chunkRes.text) continue;
          const found = extractMetaMuseActionIdFromChunk(chunkRes.text);
          if (found) {
            discoveredId = found;
            break;
          }
        }
      }
      if (discoveredId && (discoveredId !== initialActionId || deploymentId)) {
        const retry = await callSubscriptionAction(discoveredId, deploymentId);
        if (retry.parsed) {
          subAttempt = retry;
          usedActionId = discoveredId;
          if (!fallbackActionId) cachedMetaMuseActionId = discoveredId;
        }
      } else if (!discoveredId && deploymentId) {
        const retry = await callSubscriptionAction(initialActionId, deploymentId);
        if (retry.parsed) subAttempt = retry;
      }
    }
  }

  const extracted = subAttempt.parsed ? extractMetaMuseQuotas(subAttempt.parsed) : { plan: null, quotas: [] };
  return {
    ok: true,
    sessionVerified: true,
    unauthenticated: false,
    status: checkRes.status || 200,
    viewerId,
    accessToken: resolvedAccessToken,
    plan: extracted.plan,
    usageData: subAttempt.parsed,
    quotas: extracted.quotas,
    usageStatus: subAttempt.status,
    actionIdUsed: usedActionId,
  };
}

function sanitizeStorageSeedObject(seed) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) return null;
  const out = {};
  let count = 0;
  let totalBytes = 0;
  for (const [rawKey, rawVal] of Object.entries(seed)) {
    if (count >= 16) break;
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
    const key = rawKey.trim();
    if (!key || key.length > 160 || /[\u0000-\u001f\u007f]/.test(key)) continue;
    const entryBytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(rawVal, 'utf8');
    if (entryBytes > 16384 || totalBytes + entryBytes > 32768) continue;
    out[key] = rawVal;
    count += 1;
    totalBytes += entryBytes;
  }
  return count > 0 ? out : null;
}

/**
 * Generates a read-only, same-origin in-page script to extract user email, plan tier, usage buckets,
 * auth/session tokens, and bounded storage seed inside an authenticated isolated browser / Web Login window.
 */
export function buildWebSessionProfileScript(appId = '') {
  const safeApp = JSON.stringify(String(appId || ''));
  return `(async () => {
    const appId = ${safeApp};
    const out = {
      email: null,
      name: null,
      viewerId: null,
      plan: null,
      usageData: null,
      sessionVerified: false,
      usageStatus: 0,
      accessToken: null,
      refreshToken: null,
      sessionToken: null,
      storageSeed: {},
    };
    const cleanEmail = v => (typeof v === 'string' && /^[^\\s@]{1,64}@[^\\s@]{1,120}\\.[^\\s@]{2,}$/.test(v.trim()) ? v.trim() : null);
    const cleanTok = v => {
      if (typeof v !== 'string') return null;
      let t = v.trim();
      if (/^bearer\\s+/i.test(t)) t = t.replace(/^bearer\\s+/i, '').trim();
      if (t.length < 16 || t.length > 8192 || /\\s/.test(t)) return null;
      if (/^(?:null|undefined|none|anonymous|guest|false|true)$/i.test(t)) return null;
      return t;
    };
    const isJwtLike = v => typeof v === 'string' && /^[A-Za-z0-9_-]{12,}\\.[A-Za-z0-9_-]{12,}\\.[A-Za-z0-9_-]{12,}$/.test(v.trim());
    const parseJwt = tok => {
      if (!isJwtLike(tok)) return null;
      try {
        const seg = tok.trim().split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const pad = '='.repeat((4 - (seg.length % 4)) % 4);
        const json = atob(seg + pad);
        const obj = JSON.parse(json);
        return obj && typeof obj === 'object' ? obj : null;
      } catch {
        return null;
      }
    };
    const absorbUserObject = obj => {
      if (!obj || typeof obj !== 'object') return false;
      const u = obj.user || obj.account || obj.profile || obj.data?.user || obj.data?.account || obj.data || obj;
      if (!u || typeof u !== 'object') return false;
      const em = cleanEmail(u.email || u.email_address || u.emailAddress || u.preferred_username || obj.email);
      if (em && !out.email) out.email = em;
      const nm = u.display_name || u.displayName || u.full_name || u.fullName || u.name || u.username || u.given_name;
      if (!out.name && typeof nm === 'string' && nm.trim()) out.name = nm.trim().slice(0, 48);
      const pl = u.plan || u.tier || u.plan_type || u.planType || u.subscription_tier || u.membership?.plan || obj.plan;
      if (!out.plan && typeof pl === 'string' && pl.trim()) out.plan = pl.trim().toUpperCase().slice(0, 32);
      const tok = cleanTok(obj.accessToken || obj.access_token || obj.token || obj.idToken || obj.id_token || u.accessToken || u.access_token);
      if (tok && !out.accessToken) out.accessToken = tok;
      const ref = cleanTok(obj.refreshToken || obj.refresh_token || u.refreshToken || u.refresh_token);
      if (ref && !out.refreshToken) out.refreshToken = ref;
      const sessTok = cleanTok(obj.sessionToken || obj.session_token || obj.sessionId || obj.session_id || obj.sid);
      if (sessTok && !out.sessionToken) out.sessionToken = sessTok;
      const hasIdentity = Boolean(
        em || tok || sessTok
        || (typeof u.id === 'string' && u.id.trim())
        || (typeof u.id === 'number' && u.id > 0)
        || (typeof u.uid === 'string' && u.uid.trim())
        || (typeof u.userId === 'string' && u.userId.trim())
        || (typeof u.user_id === 'string' && u.user_id.trim())
        || (typeof u.sub === 'string' && u.sub.trim())
        || obj.authenticated === true
        || obj.loggedIn === true
        || obj.isAuthenticated === true
      );
      return hasIdentity;
    };
    const absorbJwt = tok => {
      const p = parseJwt(tok);
      if (!p) return;
      absorbUserObject(p);
    };
    const scanStorage = (storeObj, maxKeys) => {
      if (!storeObj) return;
      const skipKeyRe = /^(?:_ga|_gid|_fb|sentry|amplitude|mixpanel|posthog|intercom|ajs_|ph_|mp_|theme|color.?mode|dark.?mode|locale|lang|language|i18n|consent|optanon|cookie.?banner|csrf|xsrf|captcha|turnstile|debug|loglevel|sidebar|collapsed|layout|ui_|font)/i;
      const authKeyRe = /auth|token|session|jwt|user|account|profile|credential|supabase|clerk|stytch|privy|cognito|firebase|workos|kratos|manus|muse|meta|sid|bearer/i;
      let seedCount = Object.keys(out.storageSeed).length;
      let seedBytes = Object.entries(out.storageSeed).reduce((acc, [k, v]) => acc + k.length + v.length, 0);
      try {
        for (let i = 0; i < Math.min(storeObj.length, maxKeys); i += 1) {
          const k = storeObj.key(i) || '';
          if (!k || skipKeyRe.test(k)) continue;
          const rawVal = String(storeObj.getItem(k) || '');
          if (!rawVal || rawVal.length > 16384) continue;
          const looksJwt = isJwtLike(rawVal);
          const keyMatched = authKeyRe.test(k);
          if (!keyMatched && !looksJwt) continue;
          if (seedCount < 16 && (seedBytes + k.length + rawVal.length) <= 32768 && !Object.prototype.hasOwnProperty.call(out.storageSeed, k)) {
            out.storageSeed[k] = rawVal;
            seedCount += 1;
            seedBytes += k.length + rawVal.length;
          }
          if (looksJwt) {
            if (!out.accessToken) out.accessToken = rawVal.trim();
            absorbJwt(rawVal.trim());
            continue;
          }
          if (/refresh/i.test(k)) {
            const rt = cleanTok(rawVal);
            if (rt && !out.refreshToken) out.refreshToken = rt;
          } else if (/(?:access|auth|id|jwt|bearer|token)/i.test(k)) {
            const at = cleanTok(rawVal);
            if (at && !out.accessToken) { out.accessToken = at; absorbJwt(at); }
          } else if (/(?:session|sid)/i.test(k)) {
            const st = cleanTok(rawVal);
            if (st && !out.sessionToken) { out.sessionToken = st; absorbJwt(st); }
          }
          if (rawVal.trim().startsWith('{') || rawVal.trim().startsWith('[')) {
            try {
              const parsed = JSON.parse(rawVal);
              if (parsed && typeof parsed === 'object') {
                absorbUserObject(parsed);
                if (parsed.currentSession && typeof parsed.currentSession === 'object') absorbUserObject(parsed.currentSession);
                if (parsed.session && typeof parsed.session === 'object') absorbUserObject(parsed.session);
                if (parsed.state && typeof parsed.state === 'object') absorbUserObject(parsed.state);
                if (out.accessToken) absorbJwt(out.accessToken);
                if (out.sessionToken) absorbJwt(out.sessionToken);
              }
            } catch {}
          }
          if (!out.email) {
            const m = /"email(?:_address|Address)?"\\s*:\\s*"([^"\\s@]{1,64}@[^"\\s@]{1,120}\\.[^"\\s@]{2,})"/i.exec(rawVal);
            if (m && cleanEmail(m[1])) out.email = cleanEmail(m[1]);
          }
        }
      } catch {}
    };
    const jsonGetWithStatus = async (p, bearerToken = null) => {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 1600);
        const headers = { Accept: 'application/json' };
        if (bearerToken) headers.Authorization = 'Bearer ' + bearerToken;
        const r = await fetch(p, { credentials: 'include', headers, signal: ctl.signal });
        clearTimeout(t);
        const data = r.ok ? await r.json().catch(() => null) : null;
        return { ok: r.ok, status: r.status, data };
      } catch {
        return { ok: false, status: 0, data: null };
      }
    };
    try {
      scanStorage(globalThis.localStorage, 80);
      scanStorage(globalThis.sessionStorage, 40);
      const host = String(location.hostname || '').toLowerCase();
      if ((appId === 'claude' || appId === 'claude-desktop') && host.endsWith('claude.ai')) {
        const bootRes = await jsonGetWithStatus('/api/bootstrap');
        const boot = bootRes.data;
        if (bootRes.ok && boot) out.sessionVerified = true;
        const bootAcct = boot?.account || boot?.user || null;
        out.email = cleanEmail(bootAcct?.email_address || bootAcct?.email) || out.email;
        out.name = typeof (bootAcct?.display_name || bootAcct?.full_name) === 'string' ? (bootAcct.display_name || bootAcct.full_name).trim().slice(0, 48) : out.name;
        let orgs = Array.isArray(bootAcct?.memberships)
          ? bootAcct.memberships.map(m => m?.organization).filter(Boolean)
          : (Array.isArray(boot?.organizations) ? boot.organizations : null);
        if (!out.email) {
          const curRes = await jsonGetWithStatus('/api/auth/current_account');
          if (curRes.ok && curRes.data) out.sessionVerified = true;
          const ca = curRes.data?.account || curRes.data;
          out.email = cleanEmail(ca?.email_address || ca?.email);
          if (!orgs && Array.isArray(ca?.memberships)) orgs = ca.memberships.map(m => m?.organization).filter(Boolean);
        }
        if (!orgs || !orgs.length) {
          const orgRes = await jsonGetWithStatus('/api/organizations');
          if (orgRes.ok && Array.isArray(orgRes.data)) {
            out.sessionVerified = true;
            orgs = orgRes.data;
          }
        }
        if (Array.isArray(orgs) && orgs.length) {
          const org = orgs[0];
          const orgId = org?.uuid || org?.id;
          const tierRaw = String(org?.rate_limit_tier || (Array.isArray(org?.capabilities) ? org.capabilities.join(' ') : '')).toUpperCase();
          if (tierRaw.includes('MAX')) out.plan = 'MAX';
          else if (tierRaw.includes('PRO')) out.plan = 'PRO';
          else if (tierRaw.includes('TEAM') || tierRaw.includes('ENTERPRISE')) out.plan = 'TEAM';
          else if (tierRaw) out.plan = 'FREE';
          if (orgId) {
            const uRes = await jsonGetWithStatus('/api/organizations/' + encodeURIComponent(orgId) + '/usage');
            out.usageStatus = uRes.status;
            if (uRes.ok && uRes.data && typeof uRes.data === 'object') out.usageData = uRes.data;
          }
        }
      } else if (appId === 'chatgpt' && (host.endsWith('chatgpt.com') || host.endsWith('openai.com'))) {
        const [meRes, whamRes] = await Promise.all([jsonGetWithStatus('/backend-api/me'), jsonGetWithStatus('/backend-api/wham/usage')]);
        if (meRes.ok || whamRes.ok) out.sessionVerified = true;
        out.usageStatus = whamRes.status;
        out.email = cleanEmail(meRes.data?.email) || out.email;
        out.name = typeof meRes.data?.name === 'string' ? meRes.data.name.trim().slice(0, 48) : out.name;
        if (whamRes.ok && whamRes.data && typeof whamRes.data === 'object') {
          out.usageData = whamRes.data;
          if (typeof whamRes.data.plan_type === 'string' && whamRes.data.plan_type.trim()) out.plan = whamRes.data.plan_type.trim().toUpperCase().slice(0, 32);
        }
      } else if (appId === 'manus' && (host.endsWith('manus.im') || host.endsWith('manus.ai'))) {
        const probes = ['/api/v1/user/me', '/api/user/me', '/api/me', '/api/auth/session'];
        for (const p of probes) {
          const r = await jsonGetWithStatus(p, out.accessToken || out.sessionToken || null);
          if (r.ok && r.data && absorbUserObject(r.data)) {
            out.sessionVerified = true;
            break;
          }
        }
      } else if (appId === 'metamuse' && (host.endsWith('muse.ai') || host.endsWith('meta.ai') || host.endsWith('meta.com'))) {
        const fallbackActionId = ${JSON.stringify(META_MUSE_FALLBACK_SUBSCRIPTION_ACTION_ID)};
        const routerStateTree = ${JSON.stringify(META_MUSE_ROUTER_STATE_TREE)};
        const parseRsc = rawText => {
          if (typeof rawText !== 'string' || !rawText.trim()) return null;
          const trimmed = rawText.trim();
          if (trimmed.startsWith('{')) {
            try {
              const p = JSON.parse(trimmed);
              if (p && typeof p === 'object' && p.subscription && typeof p.subscription === 'object') return p;
            } catch {}
          }
          for (const line of trimmed.split(/\\r?\\n/)) {
            const m = /^[0-9a-f]+:(.*)$/i.exec(line.trim());
            if (!m) continue;
            const body = m[1].trim();
            if (!body.startsWith('{')) continue;
            try {
              const p = JSON.parse(body);
              if (p && typeof p === 'object' && p.subscription && typeof p.subscription === 'object') return p;
            } catch {}
          }
          return null;
        };
        const normMusePlan = sub => {
          const cands = [sub?.subscriptionType, sub?.tier?.name, sub?.tier?.tierCode];
          for (const c of cands) {
            if (typeof c !== 'string' || !c.trim()) continue;
            const u = c.trim().toUpperCase();
            if (/\\bFREE\\b/.test(u) || /^HATCH[_-]?FREE$/.test(u)) return 'FREE';
            if (/\\bENTERPRISE\\b/.test(u)) return 'ENTERPRISE';
            if (/\\bULTRA\\b/.test(u)) return 'ULTRA';
            if (/\\bMAX\\b/.test(u)) return 'MAX';
            if (/\\bTEAM\\b/.test(u)) return 'TEAM';
            if (/\\bPLUS\\b/.test(u)) return 'PLUS';
            if (/\\bPRO\\b/.test(u)) return 'PRO';
            return u.slice(0, 32);
          }
          return null;
        };
        try {
          const ctl = new AbortController();
          const t = setTimeout(() => ctl.abort(), 2200);
          const chkRes = await fetch('/api/auth/check', {
            method: 'POST',
            credentials: 'include',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: '{}',
            signal: ctl.signal,
          });
          clearTimeout(t);
          if (chkRes.ok) {
            const chk = await chkRes.json().catch(() => null);
            if (chk && chk.ok === true && chk.viewer_id != null && String(chk.viewer_id).trim()) {
              out.viewerId = String(chk.viewer_id).trim().slice(0, 64);
              out.sessionVerified = true;
              const tok = cleanTok(chk.access_token);
              if (tok) { out.accessToken = tok; absorbJwt(tok); }
            }
          }
        } catch {}
        if (out.sessionVerified && host.endsWith('muse.ai')) {
          let actionId = null;
          let deploymentId = null;
          try {
            const seen = new Set();
            const chunkUrls = [];
            const addUrl = raw => {
              if (typeof raw !== 'string' || !raw.includes('/_next/static/') || !/\\.js(?:\\?|$)/i.test(raw)) return;
              try {
                const u = new URL(raw, location.origin);
                if (u.origin !== location.origin) return;
                if (!deploymentId) {
                  const d = u.searchParams.get('dpl');
                  if (d && /^dpl_[A-Za-z0-9_-]{6,64}$/.test(d)) deploymentId = d;
                }
                const s = u.toString();
                if (!seen.has(s) && chunkUrls.length < 24) { seen.add(s); chunkUrls.push(s); }
              } catch {}
            };
            for (const s of document.querySelectorAll('script[src*="/_next/static/"]')) addUrl(s.getAttribute('src') || s.src);
            if (typeof performance?.getEntriesByType === 'function') {
              for (const ent of performance.getEntriesByType('resource')) addUrl(ent?.name);
            }
            const deadline = Date.now() + 1200;
            for (let i = 0; i < chunkUrls.length && !actionId && Date.now() < deadline; i += 4) {
              const batch = chunkUrls.slice(i, i + 4);
              const texts = await Promise.all(batch.map(async u => {
                try {
                  const c = new AbortController();
                  const tm = setTimeout(() => c.abort(), 500);
                  const r = await fetch(u, { credentials: 'same-origin', cache: 'force-cache', signal: c.signal });
                  clearTimeout(tm);
                  return r.ok ? await r.text() : '';
                } catch { return ''; }
              }));
              for (const txt of texts) {
                if (!txt || !txt.includes('fetchSubscriptionAction')) continue;
                const m = /createServerReference\\s*\\(\\s*["']([0-9a-f]{40})["'][^)]{0,260}["']fetchSubscriptionAction["']/i.exec(txt)
                  || /["']([0-9a-f]{40})["'][^;\\n]{0,180}["']fetchSubscriptionAction["']/i.exec(txt);
                if (m?.[1]) { actionId = m[1].toLowerCase(); break; }
              }
            }
          } catch {}
          const callAction = async aid => {
            try {
              const ctl = new AbortController();
              const t = setTimeout(() => ctl.abort(), 2200);
              const headers = {
                Accept: 'text/x-component',
                'Content-Type': 'text/plain;charset=UTF-8',
                'Next-Action': aid,
                'Next-Router-State-Tree': routerStateTree,
              };
              if (deploymentId) headers['x-deployment-id'] = deploymentId;
              const r = await fetch('/', {
                method: 'POST',
                credentials: 'include',
                headers,
                body: '[{"includeAgreement":true}]',
                signal: ctl.signal,
              });
              clearTimeout(t);
              out.usageStatus = r.status;
              if (!r.ok) return null;
              const txt = await r.text().catch(() => '');
              return parseRsc(txt);
            } catch {
              return null;
            }
          };
          const primaryId = actionId || fallbackActionId;
          let parsedSub = await callAction(primaryId);
          if (!parsedSub && primaryId !== fallbackActionId) {
            parsedSub = await callAction(fallbackActionId);
          }
          if (parsedSub?.subscription) {
            out.usageData = parsedSub;
            const p = normMusePlan(parsedSub.subscription);
            if (p) out.plan = p;
          }
        }
      }
      if (!out.email) {
        const nd = globalThis.__NEXT_DATA__?.props?.pageProps?.user?.email || globalThis.__NEXT_DATA__?.props?.pageProps?.session?.user?.email;
        out.email = cleanEmail(nd);
      }
      if (!out.email && Array.isArray(globalThis.__next_f)) {
        const joined = globalThis.__next_f.map(x => (Array.isArray(x) ? String(x[1] || '') : '')).join(' ').slice(0, 120000);
        const m = /"email(?:_address)?"\\s*:\\s*"([^"\\s@]{1,64}@[^"\\s@]{1,120}\\.[^"\\s@]{2,})"/i.exec(joined);
        if (m) out.email = cleanEmail(m[1]);
      }
      if (!out.email) {
        const meta = document.querySelector('meta[name*="email"],[data-user-email],[data-email]');
        out.email = cleanEmail(meta?.getAttribute?.('data-user-email') || meta?.getAttribute?.('data-email') || meta?.getAttribute?.('content'));
      }
      if (!out.email) {
        for (const el of document.querySelectorAll('[aria-label*="@"],[title*="@"],a[href^="mailto:"]')) {
          const txt = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('href')?.replace(/^mailto:/i, '') || '';
          const m = /([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,120}\\.[A-Za-z]{2,24})/.exec(txt);
          if (m && cleanEmail(m[1])) { out.email = cleanEmail(m[1]); break; }
        }
      }
    } catch {}
    return out;
  })()`;
}

export function detectAuthorizedWebSession({
  appId,
  cookies = [],
  currentUrl = '',
  pageEmail = null,
  origins = null,
  cookieNames = null,
  observedBearerToken = null,
  pageAuth = null,
  manualConfirm = false,
} = {}) {
  const normalizedApp = appId === 'gemini' ? 'gemini-web' : appId;
  const spec = WEB_LOGIN_TARGETS[normalizedApp];
  const resolvedOrigins = Array.isArray(origins) && origins.length ? origins : spec?.origins;
  const resolvedCookieNames = Array.isArray(cookieNames) && cookieNames.length ? cookieNames : (spec?.cookieNames || []);
  const allowAnyAuthCookie = Boolean(spec?.allowAnyAuthCookie);
  const labelPrefix = spec?.labelPrefix || normalizedApp || 'Web';
  if (!Array.isArray(resolvedOrigins) || !resolvedOrigins.length || !Array.isArray(cookies)) return null;

  const originHosts = resolvedOrigins
    .map(o => { try { return new URL(o).hostname.toLowerCase(); } catch { return ''; } })
    .filter(Boolean);
  if (!originHosts.length) return null;

  const unauthLoginPage = isUnauthenticatedLoginUrl(currentUrl);
  let currentUrlMatchesOrigin = true;
  if (typeof currentUrl === 'string' && currentUrl.trim()) {
    try {
      const curHost = new URL(currentUrl.trim()).hostname.toLowerCase();
      currentUrlMatchesOrigin = cookieMatchesOrigins(curHost, originHosts);
    } catch {
      currentUrlMatchesOrigin = false;
    }
  }

  const domainMatched = cookies.filter(c => c && c.name && c.value && cookieMatchesOrigins(c.domain, originHosts));
  const isDisallowedCookieName = name => TRACKING_OR_CDN_COOKIE_PATTERN.test(name) || FORBIDDEN_NON_AUTH_COOKIE_PATTERN.test(name);

  let hit = null;
  let authSource = null;

  // Source 1: Target-domain session cookies
  if (domainMatched.length) {
    hit = domainMatched.find(c => {
      const name = String(c.name || '');
      if (isDisallowedCookieName(name)) return false;
      return resolvedCookieNames.some(known => name === known || name.startsWith(`${known}.`));
    });
    if (hit && unauthLoginPage && allowAnyAuthCookie) {
      hit = null;
    }
    if (!hit && allowAnyAuthCookie && !unauthLoginPage) {
      hit = domainMatched.find(c => {
        const name = String(c.name || '');
        const val = String(c.value || '');
        if (isDisallowedCookieName(name)) return false;
        if (!AUTH_LIKE_COOKIE_PATTERN.test(name)) return false;
        if (name === '__client_uat') return /^\d+$/.test(val) && Number(val) > 0;
        if (name === 'c_user') return /^\d{4,}$/.test(val);
        return val.length >= 10;
      });
    }
    if (hit) authSource = 'cookie';
  }

  const cleanBearer = normalizeAuthTokenCandidate(observedBearerToken);
  const safePageAuth = pageAuth && typeof pageAuth === 'object' ? pageAuth : null;
  const pageStorageToken = normalizeAuthTokenCandidate(safePageAuth?.accessToken)
    || normalizeAuthTokenCandidate(safePageAuth?.sessionToken);
  const pageStorageSeed = sanitizeStorageSeedObject(safePageAuth?.storageSeed);
  const extractedViewerId = normalizeMetaMuseViewerId(
    safePageAuth?.viewerId ?? safePageAuth?.viewer_id ?? safePageAuth?.accountId ?? safePageAuth?.account_id,
  );
  const pageVerified = safePageAuth?.sessionVerified === true || Boolean(extractedViewerId);

  // Source 2: Observed network Authorization: Bearer / x-auth-token on target origin
  if (!authSource && !unauthLoginPage && currentUrlMatchesOrigin && cleanBearer) {
    authSource = 'bearer_header';
  }

  // Source 3: Same-origin localStorage/sessionStorage auth token or verified page API session
  if (!authSource && !unauthLoginPage && currentUrlMatchesOrigin && (pageStorageToken || pageVerified)) {
    authSource = pageStorageToken ? 'page_storage' : 'page_api';
  }

  // Source 4: Manual confirmation fallback on authenticated target origin
  if (!authSource && manualConfirm === true && !unauthLoginPage && currentUrlMatchesOrigin) {
    const manualCookie = domainMatched.find(c => {
      const name = String(c.name || '');
      const val = String(c.value || '');
      if (isDisallowedCookieName(name)) return false;
      return val.length >= 8;
    });
    const manualEmail = validCleanEmail(pageEmail) || validCleanEmail(safePageAuth?.email);
    if (manualCookie) {
      hit = manualCookie;
      authSource = 'manual_confirm';
    } else if (pageStorageSeed || manualEmail || extractedViewerId) {
      authSource = 'manual_confirm';
    }
  }

  if (!authSource) return null;

  const resolvedAccessToken = cleanBearer || pageStorageToken || null;
  let extractedEmail = validCleanEmail(pageEmail) || validCleanEmail(safePageAuth?.email);
  let extractedName = typeof safePageAuth?.name === 'string' && safePageAuth.name.trim()
    ? safePageAuth.name.trim().slice(0, 48)
    : null;

  const jwtCandidates = [];
  if (resolvedAccessToken) jwtCandidates.push(resolvedAccessToken);
  for (const c of domainMatched) {
    const raw = String(c.value || '');
    jwtCandidates.push(raw);
    try {
      const dec = decodeURIComponent(raw);
      if (dec !== raw) jwtCandidates.push(dec);
    } catch {}
  }
  for (const rawCandidate of jwtCandidates) {
    if (!rawCandidate || rawCandidate.split('.').length < 3) continue;
    const jwtPayload = decodeJwtPayloadSafe(rawCandidate);
    if (!jwtPayload) continue;
    extractedEmail = extractedEmail
      || validCleanEmail(jwtPayload.email)
      || validCleanEmail(jwtPayload.user?.email)
      || validCleanEmail(jwtPayload.preferred_username);
    if (!extractedName) {
      const candName = jwtPayload.name || jwtPayload.given_name || jwtPayload.nickname || jwtPayload.user?.name;
      if (typeof candName === 'string' && candName.trim()) {
        extractedName = candName.trim().slice(0, 48);
      }
    }
  }

  const digestSeed = hit
    ? `${normalizedApp}:${hit.name}:${hit.value}`
    : extractedViewerId
      ? `${normalizedApp}:viewer:${extractedViewerId}`
      : resolvedAccessToken
        ? `${normalizedApp}:token:${resolvedAccessToken}`
        : pageStorageSeed
          ? `${normalizedApp}:storage:${JSON.stringify(pageStorageSeed)}`
          : `${normalizedApp}:session:${extractedEmail || extractedName || currentUrl}`;
  const digest = crypto.createHash('sha256').update(digestSeed).digest('hex');
  const cookieHeader = domainMatched.map(c => `${c.name}=${c.value}`).join('; ');
  const capturedCookies = domainMatched.map(c => ({
    name: String(c.name),
    value: String(c.value),
    domain: typeof c.domain === 'string' ? c.domain : '',
    path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
    secure: c.secure !== false,
    httpOnly: Boolean(c.httpOnly),
    ...(typeof c.sameSite === 'string' && c.sameSite ? { sameSite: c.sameSite } : {}),
    ...(Number.isFinite(c.expirationDate) ? { expirationDate: c.expirationDate } : {}),
  }));

  const resolvedLabel = extractedEmail
    || (extractedName ? `${labelPrefix} · ${extractedName}` : null)
    || (extractedViewerId ? `${labelPrefix} · ID ${extractedViewerId}` : null)
    || `${labelPrefix} 已授权会话 #${digest.slice(0, 6)}`;

  return {
    appId: normalizedApp,
    cookieName: hit ? hit.name : null,
    cookieValue: hit ? hit.value : null,
    cookieHeader,
    capturedCookies,
    localStorageSeed: pageStorageSeed,
    accessToken: resolvedAccessToken,
    authSource,
    email: extractedEmail,
    viewerId: extractedViewerId,
    label: resolvedLabel,
    digest,
  };
}

function clampPct(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function toneForPct(pct) {
  if (!Number.isFinite(pct)) return 'neutral';
  if (pct >= 50) return 'high';
  if (pct >= 20) return 'mid';
  return 'low';
}

function decodeJwtPayloadSafe(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const raw = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isRetryableHttpRequest(url, upperMethod, payload, explicitRetryable) {
  if (typeof explicitRetryable === 'boolean') return explicitRetryable;
  if (upperMethod === 'GET' || upperMethod === 'HEAD') return true;
  if (upperMethod === 'POST') {
    const bodyStr = typeof payload === 'string'
      ? payload
      : (Buffer.isBuffer(payload) ? payload.toString('utf8') : '');
    if (/(?:^|&)grant_type=refresh_token(?:&|$)/i.test(bodyStr) || /"grant_type"\s*:\s*"refresh_token"/i.test(bodyStr)) {
      return true;
    }
    if (/(?:fetchAvailableModels|retrieveUserQuota|loadCodeAssist|\/usage\b|\/quota\b)/i.test(String(url || ''))) {
      return true;
    }
  }
  return false;
}

export function isTransientNetworkError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  if (['ERR_ZLIB_INITIALIZATION_FAILED', 'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE'].includes(code)) {
    return false;
  }
  if (['REQUEST_TIMEOUT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)) {
    return true;
  }
  const msg = `${err.message || ''} ${err.cause?.message || ''}`;
  return /ECONNRESET|EPIPE|ETIMEDOUT|REQUEST_TIMEOUT|socket hang up|TLS socket disconnected|socket disconnected before secure TLS|Client network socket disconnected|premature close/i.test(msg);
}

export function classifyProbeNetworkReason(err) {
  if (!err) return 'NETWORK_ERROR';
  const code = String(err.code || err.cause?.code || '').toUpperCase();
  const msg = `${err.message || ''} ${err.cause?.message || ''}`;
  if (code === 'REQUEST_TIMEOUT' || code === 'ETIMEDOUT' || /\bETIMEDOUT\b|timeout|超时/i.test(msg)) {
    return 'REQUEST_TIMEOUT';
  }
  if (code === 'PROXY_CONNECT_FAILED' || /PROXY_CONNECT_FAILED|代理握手失败/i.test(msg)) {
    return 'PROXY_CONNECT_FAILED';
  }
  if (
    ['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)
    || /ECONNRESET|ECONNABORTED|EPIPE|socket hang up|disconnected|aborted|premature close/i.test(msg)
  ) {
    return 'ECONNRESET';
  }
  return 'NETWORK_ERROR';
}

const MAX_RAW_RESPONSE_BYTES = 1024 * 1024;
const MAX_DECOMPRESSED_RESPONSE_BYTES = 2 * 1024 * 1024;

function decodeProxyResponseBody(rawBuf, contentEncodingHeader) {
  const enc = String(contentEncodingHeader || '').trim().toLowerCase();
  if (!rawBuf.length || !enc || enc === 'identity') {
    return rawBuf;
  }
  if (enc === 'gzip' || enc === 'x-gzip') {
    return zlib.gunzipSync(rawBuf, { maxOutputLength: MAX_DECOMPRESSED_RESPONSE_BYTES });
  }
  if (enc === 'deflate') {
    try {
      return zlib.inflateSync(rawBuf, { maxOutputLength: MAX_DECOMPRESSED_RESPONSE_BYTES });
    } catch {
      return zlib.inflateRawSync(rawBuf, { maxOutputLength: MAX_DECOMPRESSED_RESPONSE_BYTES });
    }
  }
  return rawBuf;
}

function attachHttpResponseCollector(response, finishOk, finishErr) {
  const chunks = [];
  let rawSize = 0;
  let ended = false;
  response.on('data', chunk => {
    rawSize += chunk.length;
    if (rawSize <= MAX_RAW_RESPONSE_BYTES) chunks.push(chunk);
  });
  response.on('error', err => finishErr(err));
  response.on('aborted', () => {
    finishErr(Object.assign(new Error('上游响应流中断 (ECONNRESET)。'), { code: 'ECONNRESET' }));
  });
  response.on('close', () => {
    if (!ended && !response.complete) {
      finishErr(Object.assign(new Error('上游连接在响应完成前关闭 (ECONNRESET)。'), { code: 'ECONNRESET' }));
    }
  });
  response.on('end', () => {
    ended = true;
    if (response.complete === false) {
      finishErr(Object.assign(new Error('上游响应体被截断 (ECONNRESET)。'), { code: 'ECONNRESET' }));
      return;
    }
    try {
      const status = response.statusCode || 0;
      const rawBuf = Buffer.concat(chunks);
      const decodedBuf = decodeProxyResponseBody(rawBuf, response.headers?.['content-encoding']);
      const text = decodedBuf.toString('utf8');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch {}
      }
      finishOk({ ok: status >= 200 && status < 300, status, data, text });
    } catch (err) {
      finishErr(err);
    }
  });
}

function openProxyTunnelSocket({
  proxyHost,
  proxyPort,
  targetHost,
  targetPort,
  servername = targetHost,
  useTls = true,
  connectTimeoutMs = 9_000,
  tlsConnectImpl = tls.connect,
  pendingConnects = null,
}, cb) {
  let done = false;
  let rawSocket = null;
  let tlsSocket = null;
  let handshakeTimer = null;

  const connectReq = http.request({
    host: proxyHost,
    port: proxyPort,
    method: 'CONNECT',
    path: `${targetHost}:${targetPort}`,
  });
  pendingConnects?.add(connectReq);

  const onRawSocketErr = err => finish(err);
  const onTlsHandshakeErr = err => finish(err);
  let rawPostErrAttached = false;
  let tlsPostErrAttached = false;
  const onPostHandshakeSocketErr = () => {
    // Absorb delayed ECONNRESET/EPIPE on idle pooled or torn-down tunnel sockets instead of crashing main process.
    try { if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy(); } catch {}
    try { if (rawSocket && !rawSocket.destroyed) rawSocket.destroy(); } catch {}
  };

  const attachSafeSocketError = (sock, alreadyAttached) => {
    if (!sock || alreadyAttached) return true;
    const existing = typeof sock.listeners === 'function' ? sock.listeners('error') : [];
    if (!existing.includes(onPostHandshakeSocketErr)) {
      try { sock.on('error', onPostHandshakeSocketErr); } catch {}
    }
    return true;
  };

  const transitionToPostHandshakeListeners = () => {
    if (rawSocket) {
      rawPostErrAttached = attachSafeSocketError(rawSocket, rawPostErrAttached);
      try { rawSocket.removeListener('error', onRawSocketErr); } catch {}
    }
    if (tlsSocket) {
      tlsPostErrAttached = attachSafeSocketError(tlsSocket, tlsPostErrAttached);
      try { tlsSocket.removeListener('error', onTlsHandshakeErr); } catch {}
    }
  };

  const finish = (err, readySocket) => {
    if (done) return;
    done = true;
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    pendingConnects?.delete(connectReq);
    transitionToPostHandshakeListeners();
    if (err) {
      try { tlsSocket?.destroy(); } catch {}
      try { rawSocket?.destroy(); } catch {}
      try { connectReq.destroy(); } catch {}
      cb(err);
      return;
    }
    cb(null, readySocket);
  };

  handshakeTimer = setTimeout(() => {
    finish(fail('REQUEST_TIMEOUT', '经安全通道建立隧道超时。'));
  }, Math.max(200, Number(connectTimeoutMs) || 9_000));

  connectReq.once('connect', (res, socket) => {
    if (done) {
      try { socket.on('error', onPostHandshakeSocketErr); } catch {}
      try { socket.destroy(); } catch {}
      return;
    }
    rawSocket = socket;
    socket.on('error', onRawSocketErr);
    // Clear any inherited socket timeout so reused keep-alive sockets are never killed mid-request.
    if (typeof socket.setTimeout === 'function') socket.setTimeout(0);
    if (res.statusCode !== 200) {
      finish(fail('PROXY_CONNECT_FAILED', `安全通道代理握手失败 (${res.statusCode})`));
      return;
    }
    if (!useTls) {
      finish(null, socket);
      return;
    }
    try {
      tlsSocket = tlsConnectImpl({
        socket,
        servername: servername || targetHost,
        ALPNProtocols: ['http/1.1'],
      });
    } catch (err) {
      finish(err);
      return;
    }
    tlsSocket.on('error', onTlsHandshakeErr);
    tlsSocket.once('secureConnect', () => {
      finish(null, tlsSocket);
    });
  });
  connectReq.on('error', err => finish(err));
  connectReq.end();
  return connectReq;
}

function createProxyTunnelAgent(proxyUrl, {
  useTls = true,
  keepAlive = true,
  maxSockets = 6,
  maxFreeSockets = 4,
  connectTimeoutMs = 9_000,
  tlsConnectImpl = tls.connect,
} = {}) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) return null;
  let parsedProxy;
  try {
    parsedProxy = new URL(proxyUrl);
  } catch {
    return null;
  }
  const proxyHost = parsedProxy.hostname;
  const proxyPort = Number(parsedProxy.port || 17899);
  const pendingConnects = new Set();
  const BaseAgent = useTls ? https.Agent : http.Agent;

  class ProxyTunnelAgent extends BaseAgent {
    createConnection(options, cb) {
      const targetHost = options.host || options.hostname;
      const targetPort = Number(options.port || (useTls ? 443 : 80));
      openProxyTunnelSocket({
        proxyHost,
        proxyPort,
        targetHost,
        targetPort,
        servername: options.servername || targetHost,
        useTls,
        connectTimeoutMs,
        tlsConnectImpl,
        pendingConnects,
      }, cb);
    }

    destroy() {
      for (const req of pendingConnects) {
        try { req.destroy(); } catch {}
      }
      pendingConnects.clear();
      super.destroy();
    }
  }

  return new ProxyTunnelAgent({
    keepAlive,
    ...(keepAlive ? { keepAliveMsecs: 15_000 } : {}),
    maxSockets,
    maxFreeSockets: keepAlive ? maxFreeSockets : 0,
  });
}

export function createProxyKeepAliveAgent(proxyUrl, {
  maxSockets = 6,
  maxFreeSockets = 4,
  connectTimeoutMs = 9_000,
  tlsConnectImpl = tls.connect,
} = {}) {
  return createProxyTunnelAgent(proxyUrl, {
    useTls: true,
    keepAlive: true,
    maxSockets,
    maxFreeSockets,
    connectTimeoutMs,
    tlsConnectImpl,
  });
}

async function httpRequestWithProxyOnce({
  url,
  upperMethod,
  headers,
  payload,
  proxyUrl,
  proxyAgent = null,
  allowDirect = false,
  timeoutMs,
  fetchImpl,
}) {
  if (!proxyUrl) {
    if (fetchImpl === globalThis.fetch && !allowDirect) {
      throw fail('LOCAL_PROXY_NOT_READY', '安全通道代理尚未就绪，已拒绝直连上游请求。');
    }
    let timer = null;
    const controller = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(fail('REQUEST_TIMEOUT', '上游请求超时。'));
      }, timeoutMs);
    });
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => fetchImpl(url, {
          method: upperMethod,
          headers,
          ...(payload !== null ? { body: payload } : {}),
          signal: controller.signal,
        })),
        timeoutPromise,
      ]);
      const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch {}
      }
      if (!data && response && typeof response.json === 'function' && !text) {
        data = await response.json().catch(() => null);
      }
      return { ok: Boolean(response.ok), status: response.status || 0, data, text };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  if (fetchImpl !== globalThis.fetch) {
    let timer = null;
    const controller = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(fail('REQUEST_TIMEOUT', '上游请求超时。'));
      }, timeoutMs);
    });
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => fetchImpl(url, {
          method: upperMethod,
          headers,
          ...(payload !== null ? { body: payload } : {}),
          signal: controller.signal,
        })),
        timeoutPromise,
      ]);
      const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch {}
      }
      if (!data && response && typeof response.json === 'function' && !text) {
        data = await response.json().catch(() => null);
      }
      return { ok: Boolean(response.ok), status: response.status || 0, data, text };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  const parsedTarget = new URL(url);
  const isHttps = parsedTarget.protocol === 'https:';
  const targetPort = Number(parsedTarget.port || (isHttps ? 443 : 80));
  const bodyBuf = payload !== null ? (Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')) : null;
  const reqHeaders = { ...headers, Host: parsedTarget.host };
  if (!Object.keys(reqHeaders).some(k => k.toLowerCase() === 'accept-encoding')) {
    reqHeaders['Accept-Encoding'] = 'gzip, deflate';
  }
  if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(bodyBuf.length);
  }

  // Unified proxied request path:
  // - If caller passed a ProxyKeepAliveAgent (HTTPS), reuse its warm TLS socket.
  // - Otherwise (fresh tunnel / retry attempt > 0 / HTTP), allocate a dedicated one-shot
  //   ProxyTunnelAgent (keepAlive: false, maxSockets: 1) so Node NEVER falls back to globalAgent
  //   and NEVER ignores createConnection (which Node's `agent: false` silently does!).
  const useProvidedAgent = Boolean(proxyAgent && isHttps);
  const oneShotAgent = useProvidedAgent
    ? null
    : createProxyTunnelAgent(proxyUrl, {
      useTls: isHttps,
      keepAlive: false,
      maxSockets: 1,
      maxFreeSockets: 0,
      connectTimeoutMs: timeoutMs,
    });
  if (!useProvidedAgent && !oneShotAgent) {
    throw fail('PROXY_CONNECT_FAILED', '安全通道代理地址无效。');
  }
  const effectiveAgent = useProvidedAgent ? proxyAgent : oneShotAgent;
  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let upstreamReq = null;
    const destroyOneShot = () => {
      if (oneShotAgent) {
        try { oneShotAgent.destroy(); } catch {}
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { upstreamReq?.destroy(); } catch {}
      destroyOneShot();
      reject(fail('REQUEST_TIMEOUT', '经安全通道请求上游超时。'));
    }, timeoutMs);
    const finishOk = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      destroyOneShot();
      resolve(value);
    };
    const finishErr = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { upstreamReq?.destroy(); } catch {}
      destroyOneShot();
      reject(err);
    };
    upstreamReq = transport.request({
      hostname: parsedTarget.hostname,
      port: targetPort,
      path: `${parsedTarget.pathname}${parsedTarget.search}`,
      method: upperMethod,
      headers: reqHeaders,
      agent: effectiveAgent,
    }, response => {
      attachHttpResponseCollector(response, finishOk, finishErr);
    });
    upstreamReq.on('error', finishErr);
    if (bodyBuf) upstreamReq.write(bodyBuf);
    upstreamReq.end();
  });
}

export async function httpRequestWithProxy({
  url,
  method = 'GET',
  headers = {},
  body = null,
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  acceptLanguage = null,
  timeoutMs = 8_000,
  fetchImpl = globalThis.fetch,
  retryable = undefined,
  retryDelaysMs = [300, 800],
}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const payload = body === null || body === undefined
    ? null
    : (typeof body === 'string' || Buffer.isBuffer(body)
      ? body
      : body instanceof URLSearchParams
        ? body.toString()
        : JSON.stringify(body));

  const requestHeaders = { ...(headers || {}) };
  if (!Object.keys(requestHeaders).some(k => k.toLowerCase() === 'accept-language')) {
    const resolvedAcceptLanguage = (typeof acceptLanguage === 'string' && acceptLanguage.trim())
      ? acceptLanguage.trim()
      : (allowDirect ? null : 'en-US,en;q=0.9');
    if (resolvedAcceptLanguage) {
      requestHeaders['Accept-Language'] = resolvedAcceptLanguage;
    }
  }

  const allowRetry = isRetryableHttpRequest(url, upperMethod, payload, retryable);
  const delays = allowRetry && Array.isArray(retryDelaysMs) ? retryDelaysMs.slice(0, 2) : [];

  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await httpRequestWithProxyOnce({
        url,
        upperMethod,
        headers: requestHeaders,
        payload,
        proxyUrl,
        // Bypass potentially dirty/half-closed Keep-Alive agent pool on retries so recovery uses a fresh CONNECT+TLS tunnel.
        proxyAgent: attempt > 0 ? null : proxyAgent,
        allowDirect,
        timeoutMs,
        fetchImpl,
      });
    } catch (err) {
      lastError = err;
      if (attempt >= delays.length || !isTransientNetworkError(err)) {
        throw err;
      }
      const delayMs = Math.max(0, Number(delays[attempt]) || 0);
      if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

async function exchangeGoogleToken({
  code,
  redirectUri,
  clientId = ANTIGRAVITY_OAUTH_CLIENT_ID,
  clientSecret = ANTIGRAVITY_OAUTH_CLIENT_SECRET,
  codeVerifier = null,
  userAgent = ANTIGRAVITY_USER_AGENT,
  proxyUrl = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
}) {
  const formObj = {
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  };
  if (clientSecret) formObj.client_secret = clientSecret;
  if (codeVerifier) formObj.code_verifier = codeVerifier;
  const form = new URLSearchParams(formObj);
  const res = await httpRequestWithProxy({
    url: GOOGLE_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': userAgent || ANTIGRAVITY_USER_AGENT,
    },
    body: form.toString(),
    proxyUrl,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data?.access_token) {
    throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', 'Google OAuth 授权码兑换失败，请重试。');
  }
  const expiresIn = Number(res.data.expires_in) || 3600;
  return {
    accessToken: res.data.access_token,
    refreshToken: res.data.refresh_token || null,
    idToken: res.data.id_token || null,
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function exchangeAntigravityCode({ code, redirectUri, proxyUrl = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  return exchangeGoogleToken({
    code,
    redirectUri,
    clientId: ANTIGRAVITY_OAUTH_CLIENT_ID,
    clientSecret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
    userAgent: ANTIGRAVITY_USER_AGENT,
    proxyUrl,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
}

export async function exchangeGeminiCliCode({
  code,
  redirectUri,
  clientId = GEMINI_CLI_OAUTH_CLIENT_ID,
  clientSecret = GEMINI_CLI_OAUTH_CLIENT_SECRET,
  codeVerifier = null,
  proxyUrl = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
}) {
  return exchangeGoogleToken({
    code,
    redirectUri,
    clientId,
    clientSecret,
    codeVerifier,
    userAgent: GEMINI_CLI_USER_AGENT,
    proxyUrl,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
}

export async function refreshGoogleOAuthToken({
  refreshToken,
  clientId = ANTIGRAVITY_OAUTH_CLIENT_ID,
  clientSecret = ANTIGRAVITY_OAUTH_CLIENT_SECRET,
  userAgent = ANTIGRAVITY_USER_AGENT,
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
}) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) throw fail('TOKEN_INVALID', '缺少有效的 Google Refresh Token。');
  const formObj = {
    client_id: clientId,
    refresh_token: cleanRefresh,
    grant_type: 'refresh_token',
  };
  if (clientSecret) formObj.client_secret = clientSecret;
  const form = new URLSearchParams(formObj);
  const res = await httpRequestWithProxy({
    url: GOOGLE_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': userAgent || ANTIGRAVITY_USER_AGENT,
    },
    body: form.toString(),
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    timeoutMs: 10_000,
    fetchImpl,
  });
  if (!res.ok || !res.data?.access_token) {
    throw failHttp('OAUTH_TOKEN_EXCHANGE_FAILED', 'Refresh Token 刷新失败或已失效。', res);
  }
  const expiresIn = Number(res.data.expires_in) || 3600;
  return {
    accessToken: res.data.access_token,
    refreshToken: res.data.refresh_token || cleanRefresh,
    idToken: res.data.id_token || null,
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function refreshAntigravityToken({ refreshToken, proxyUrl = null, proxyAgent = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  return refreshGoogleOAuthToken({
    refreshToken,
    clientId: ANTIGRAVITY_OAUTH_CLIENT_ID,
    clientSecret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
    userAgent: ANTIGRAVITY_USER_AGENT,
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
}

export async function refreshGeminiCliToken({
  refreshToken,
  clientId = GEMINI_CLI_OAUTH_CLIENT_ID,
  clientSecret = GEMINI_CLI_OAUTH_CLIENT_SECRET,
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
}) {
  return refreshGoogleOAuthToken({
    refreshToken,
    clientId,
    clientSecret,
    userAgent: GEMINI_CLI_USER_AGENT,
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
}

export async function exchangeCodexCode({ code, redirectUri, codeVerifier, proxyUrl = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CODEX_OAUTH_CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const res = await httpRequestWithProxy({
    url: CODEX_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': CODEX_CLI_USER_AGENT,
    },
    body: form.toString(),
    proxyUrl,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data?.access_token) {
    throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', 'Codex OpenAI OAuth 授权码兑换失败，请重试。');
  }
  const expiresIn = Number(res.data.expires_in) || 3600;
  return {
    accessToken: res.data.access_token,
    refreshToken: res.data.refresh_token || null,
    idToken: res.data.id_token || null,
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function refreshCodexToken({ refreshToken, proxyUrl = null, proxyAgent = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) throw fail('TOKEN_INVALID', '缺少 Codex Refresh Token。');
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CODEX_OAUTH_CLIENT_ID,
    refresh_token: cleanRefresh,
  });
  const res = await httpRequestWithProxy({
    url: CODEX_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': CODEX_CLI_USER_AGENT,
    },
    body: form.toString(),
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data?.access_token) {
    throw failHttp('OAUTH_TOKEN_EXCHANGE_FAILED', 'Codex Refresh Token 刷新失败或已过期。', res);
  }
  const expiresIn = Number(res.data.expires_in) || 3600;
  return {
    accessToken: res.data.access_token,
    refreshToken: res.data.refresh_token || cleanRefresh,
    idToken: res.data.id_token || null,
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function refreshClaudeCodeToken({ refreshToken, proxyUrl = null, proxyAgent = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) throw fail('TOKEN_INVALID', '缺少 Claude Code Refresh Token。');
  let lastErr = null;
  for (const endpoint of CLAUDE_CODE_TOKEN_URLS) {
    try {
      const res = await httpRequestWithProxy({
        url: endpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': CLAUDE_CODE_USER_AGENT,
        },
        body: {
          grant_type: 'refresh_token',
          refresh_token: cleanRefresh,
          client_id: CLAUDE_CODE_CLIENT_ID,
        },
        proxyUrl,
        proxyAgent,
        allowDirect,
        exitGeo,
        fetchImpl,
      });
      if (res.ok && res.data?.access_token) {
        const expiresIn = Number(res.data.expires_in) || 28800;
        return {
          accessToken: res.data.access_token,
          refreshToken: res.data.refresh_token || cleanRefresh,
          expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
        };
      }
      lastErr = failHttp('OAUTH_TOKEN_EXCHANGE_FAILED', `Claude Code 令牌刷新失败 (${res.status})`, res);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || fail('OAUTH_TOKEN_EXCHANGE_FAILED', 'Claude Code Refresh Token 刷新失败。');
}

export async function refreshKiroToken({
  refreshToken,
  clientId = null,
  clientSecret = null,
  region = KIRO_DEFAULT_REGION,
  authMethod = '',
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
}) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) throw fail('TOKEN_INVALID', '缺少 Kiro Refresh Token。');
  const safeRegion = /^[a-z0-9-]+$/.test(String(region || '')) ? region : KIRO_DEFAULT_REGION;
  const isSocial = String(authMethod).toLowerCase() === 'social' || (!clientId && !clientSecret);
  if (isSocial) {
    const res = await httpRequestWithProxy({
      url: `https://prod.${safeRegion}.auth.desktop.kiro.dev/refreshToken`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIRO_CLIENT_USER_AGENT },
      body: { refreshToken: cleanRefresh },
      proxyUrl,
      proxyAgent,
      allowDirect,
      exitGeo,
      fetchImpl,
    });
    if (!res.ok || !res.data?.accessToken) {
      throw failHttp('OAUTH_TOKEN_EXCHANGE_FAILED', 'Kiro 社交登录令牌刷新失败。', res);
    }
    const expiresIn = Number(res.data.expiresIn) || 3600;
    return {
      accessToken: res.data.accessToken,
      refreshToken: res.data.refreshToken || cleanRefresh,
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
      profileArn: res.data.profileArn || null,
    };
  }
  const res = await httpRequestWithProxy({
    url: `https://oidc.${safeRegion}.amazonaws.com/token`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIRO_CLIENT_USER_AGENT },
    body: {
      clientId,
      clientSecret,
      refreshToken: cleanRefresh,
      grantType: 'refresh_token',
    },
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data?.accessToken) {
    throw failHttp('OAUTH_TOKEN_EXCHANGE_FAILED', 'Kiro AWS OIDC 令牌刷新失败。', res);
  }
  const expiresIn = Number(res.data.expiresIn) || 3600;
  return {
    accessToken: res.data.accessToken,
    refreshToken: res.data.refreshToken || cleanRefresh,
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

export async function fetchGoogleUserInfo({ accessToken, proxyUrl = null, proxyAgent = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  if (!accessToken) return null;
  const res = await httpRequestWithProxy({
    url: GOOGLE_USERINFO_URL,
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': ANTIGRAVITY_USER_AGENT },
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data) return null;
  return {
    email: typeof res.data.email === 'string' ? res.data.email : null,
    name: typeof res.data.name === 'string' ? res.data.name : null,
    id: typeof res.data.id === 'string' ? res.data.id : null,
  };
}

function normalizeCopilotResetDate(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 10_000_000_000 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return normalizeCopilotResetDate(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed;
  }
  return null;
}

function normalizeCopilotPlanLabel(rawPlan, premiumEntitlement) {
  const raw = typeof rawPlan === 'string' ? rawPlan.trim() : '';
  if (!raw) return 'FREE';
  const upper = raw.toUpperCase();
  const compact = upper.replace(/[\s-]+/g, '_');
  if (upper.includes('FREE')) return 'FREE';
  if (
    upper.includes('PRO+')
    || compact.includes('PRO_PLUS')
    || compact.includes('PROPLUS')
    || compact.includes('INDIVIDUAL_PRO')
  ) {
    return 'PRO+';
  }
  if (upper.includes('ENTERPRISE')) return 'ENTERPRISE';
  if (upper.includes('BUSINESS')) return 'BUSINESS';
  if (upper === 'PRO' || upper.includes('INDIVIDUAL')) {
    if (Number.isFinite(premiumEntitlement) && premiumEntitlement >= 1500) return 'PRO+';
    return 'PRO';
  }
  return upper.slice(0, 48);
}

function toFiniteCopilotNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export async function fetchCopilotQuota({ accessToken, proxyUrl = null, proxyAgent = null, allowDirect = false, exitGeo = null, fetchImpl = globalThis.fetch }) {
  if (!accessToken) throw fail('TOKEN_INVALID', '缺少 GitHub Copilot Token。');
  const res = await httpRequestWithProxy({
    url: 'https://api.github.com/copilot_internal/user',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': GITHUB_COPILOT_USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    proxyUrl,
    proxyAgent,
    allowDirect,
    exitGeo,
    fetchImpl,
  });
  if (!res.ok || !res.data) {
    throw failHttp('QUOTA_FETCH_FAILED', `Copilot 配额查询失败 (${res.status || 'network'})。`, res);
  }
  const resetAt = normalizeCopilotResetDate(
    res.data.quota_reset_date_utc
    ?? res.data.quota_reset_date
    ?? res.data.limited_user_reset_date
    ?? null,
  );
  const quotas = [];
  const snapshots = res.data.quota_snapshots && typeof res.data.quota_snapshots === 'object'
    ? res.data.quota_snapshots
    : {};
  // Cockpit parity: VS Code Copilot now uses `premium_models` as the current key and keeps `premium_interactions` as a legacy fallback.
  const premiumSnap = snapshots.premium_models && typeof snapshots.premium_models === 'object'
    ? snapshots.premium_models
    : (snapshots.premium_interactions && typeof snapshots.premium_interactions === 'object' ? snapshots.premium_interactions : null);
  const premiumEntitlement = premiumSnap ? toFiniteCopilotNumber(premiumSnap.entitlement) : null;
  const plan = normalizeCopilotPlanLabel(res.data.copilot_plan, premiumEntitlement);

  const snapshotDefs = [
    ['premium_interactions', 'Premium 交互', premiumSnap],
    ['chat', 'Chat 额度', snapshots.chat && typeof snapshots.chat === 'object' ? snapshots.chat : null],
    ['completions', 'Inline 补全', snapshots.completions && typeof snapshots.completions === 'object' ? snapshots.completions : null],
  ];
  for (const [id, label, snap] of snapshotDefs) {
    if (!snap) continue;
    const entitlement = toFiniteCopilotNumber(snap.entitlement);
    const isUnlimited = snap.unlimited === true || (entitlement !== null && entitlement < 0);
    if (isUnlimited) {
      quotas.push({
        id,
        label,
        remainingPct: 100,
        usedText: '无限',
        statusHint: '套餐包含 · 无上限',
        resetAt: null,
        tone: 'high',
      });
      continue;
    }
    // Skip snapshots that explicitly have no displayable quota (entitlement <= 0 or has_quota === false).
    if ((entitlement !== null && entitlement <= 0) || snap.has_quota === false) {
      continue;
    }
    const percentRemaining = toFiniteCopilotNumber(snap.percent_remaining);
    const exactRemaining = toFiniteCopilotNumber(snap.remaining);
    const computedPct = percentRemaining !== null
      ? clampPct(percentRemaining)
      : (exactRemaining !== null && entitlement !== null && entitlement > 0
        ? clampPct((exactRemaining / entitlement) * 100)
        : null);
    if (computedPct === null) continue;
    const displayRemaining = exactRemaining !== null
      ? Math.max(0, Math.round(exactRemaining))
      : (entitlement !== null && entitlement > 0 ? Math.max(0, Math.round((entitlement * computedPct) / 100)) : null);
    const usedText = displayRemaining !== null && entitlement !== null && entitlement > 0
      ? `${displayRemaining}/${Math.round(entitlement)}`
      : `${computedPct}%`;
    quotas.push({
      id,
      label,
      remainingPct: computedPct,
      usedText,
      resetAt,
      tone: toneForPct(computedPct),
    });
  }
  if (!quotas.length && res.data.limited_user_quotas && res.data.monthly_quotas) {
    for (const [key, label] of [['chat', 'Chat 额度'], ['completions', 'Inline 补全']]) {
      const rem = toFiniteCopilotNumber(res.data.limited_user_quotas[key]);
      const cap = toFiniteCopilotNumber(res.data.monthly_quotas[key]);
      if (rem !== null && cap !== null && cap > 0) {
        const remainingPct = clampPct((rem / cap) * 100);
        quotas.push({
          id: key,
          label,
          remainingPct,
          usedText: `${rem}/${cap}`,
          resetAt,
          tone: toneForPct(remainingPct),
        });
      }
    }
  }
  return { plan, quotas };
}

function normalizeAntigravityTier(rawTier) {
  const raw = typeof rawTier === 'string' ? rawTier : (rawTier?.id || rawTier?.name || '');
  const upper = String(raw).toUpperCase();
  if (!upper) return 'FREE';
  if (upper.includes('ULTRA')) return 'ULTRA';
  if (upper.includes('PRO')) return 'PRO';
  if (upper.includes('ENTERPRISE') || upper.includes('TEAM')) return 'PRO';
  if (upper.includes('FREE') || upper.includes('STANDARD') || upper.includes('LEGACY')) return 'FREE';
  return upper.slice(0, 16);
}

function modelSortWeight(id, label) {
  const txt = `${id} ${label}`.toLowerCase();
  if (txt.includes('carbon')) return 55;
  if (txt.includes('gemini') && txt.includes('5h')) return 10;
  if (txt.includes('gemini') && txt.includes('weekly')) return 20;
  if (txt.includes('claude') && txt.includes('5h')) return 30;
  if (txt.includes('claude') && txt.includes('weekly')) return 40;
  if (txt.includes('wtu') || txt.includes('weekly')) return 58;
  if (txt.includes('gemini') && txt.includes('pro')) return 60;
  if (txt.includes('gemini') && txt.includes('flash')) return 70;
  if (txt.includes('claude')) return 80;
  if (txt.includes('gemini')) return 85;
  if (txt.includes('gpt')) return 90;
  return 95;
}

// Exact Cockpit retired Argon summary filter (jlcodes99/cockpit-tools antigravityQuotaWindows / platformAccountPresentation)
const RETIRED_ARGON_SUMMARY_KEYS = new Set([
  'argon',
  'gemini-argon',
  'gemini-argon-wtu',
  'argon:weekly',
  'argon:5h',
  'gemini-argon-5h',
]);
const RETIRED_ARGON_SUMMARY_PATTERN = /^gemini-argon-.*-(weekly|5h)$/i;

export function isRetiredArgonSummaryGroup(rawKey) {
  const key = String(rawKey || '').trim().toLowerCase();
  if (!key) return false;
  return RETIRED_ARGON_SUMMARY_KEYS.has(key) || RETIRED_ARGON_SUMMARY_PATTERN.test(key);
}

export function isRetiredArgonSummaryWindow(rawId, rawLabel = '') {
  const id = String(rawId || '').trim().toLowerCase();
  if (isRetiredArgonSummaryGroup(id)) return true;
  const label = String(rawLabel || '').trim().toLowerCase();
  if (!label) return false;
  return isRetiredArgonSummaryGroup(label)
    || /^gemini\s*4\s*argon\s*(?:\((?:weekly|5h)\)|·\s*(?:weekly|5h))$/i.test(label);
}

// Aligned with jlcodes99/cockpit-tools src/utils/antigravityQuotaWindows.json
export const ANTIGRAVITY_SUMMARY_BUCKET_SPECS = Object.freeze([
  Object.freeze({ id: 'gemini-5h', label: 'Gemini · 5h', family: 'Gemini', weekly: false, aliases: ['gemini-5h', 'gemini:5h'] }),
  Object.freeze({ id: 'gemini-weekly', label: 'Gemini · Weekly', family: 'Gemini', weekly: true, aliases: ['gemini-weekly', 'gemini:weekly'] }),
  Object.freeze({ id: 'claude-5h', label: 'Claude · 5h', family: 'Claude', weekly: false, aliases: ['3p-5h', 'claude:5h'] }),
  Object.freeze({ id: 'claude-weekly', label: 'Claude · Weekly', family: 'Claude', weekly: true, aliases: ['3p-weekly', 'claude:weekly'] }),
  Object.freeze({ id: 'gemini-carbon-wtu-weekly', label: 'Gemini 4 Carbon (Weekly)', family: 'Carbon', weekly: true, aliases: ['gemini-carbon-wtu-weekly', 'carbon:weekly'] }),
]);

const SUMMARY_ALIAS_MAP = new Map();
for (const spec of ANTIGRAVITY_SUMMARY_BUCKET_SPECS) {
  SUMMARY_ALIAS_MAP.set(spec.id.toLowerCase(), spec);
  for (const alias of spec.aliases) {
    SUMMARY_ALIAS_MAP.set(alias.toLowerCase(), spec);
  }
}

const CORE_NON_ARGON_BUCKET_IDS = new Set([
  'gemini-5h', 'gemini:5h', 'gemini-weekly', 'gemini:weekly',
  '3p-5h', 'claude-5h', 'claude:5h', '3p-weekly', 'claude-weekly', 'claude:weekly',
]);

// Aligned with jlcodes99/cockpit-tools src/utils/antigravityModels.ts CANONICAL_MODELS authority order
export const ANTIGRAVITY_CANONICAL_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-4-neon', label: 'Gemini 4 Neon', order: 10, aliases: ['gemini-4-neon', 'gemini-4.0-neon'] }),
  Object.freeze({ id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', order: 20, aliases: ['gemini-4-carbon', 'gemini-4.0-carbon'] }),
  Object.freeze({ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', order: 30, aliases: ['gemini-4-hydrogen', 'gemini-4.0-hydrogen'] }),
  Object.freeze({ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', order: 40, aliases: ['gemini-3.8-flash', 'gemini-3-8-flash'] }),
  Object.freeze({ id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)', order: 50, aliases: ['gemini-3.1-pro-high', 'gemini-3-1-pro-high'] }),
  Object.freeze({ id: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro (Low)', order: 52, aliases: ['gemini-3.1-pro-low', 'gemini-3-1-pro-low'] }),
  Object.freeze({ id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', order: 54, aliases: ['gemini-3.1-pro', 'gemini-3-1-pro'] }),
  Object.freeze({ id: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image', order: 56, aliases: ['gemini-3.1-flash-image', 'gemini-3-1-flash-image'] }),
  Object.freeze({ id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)', order: 60, aliases: ['gemini-3-pro-high', 'gemini-3.0-pro-high'] }),
  Object.freeze({ id: 'gemini-3-pro-low', label: 'Gemini 3 Pro (Low)', order: 62, aliases: ['gemini-3-pro-low', 'gemini-3.0-pro-low'] }),
  Object.freeze({ id: 'gemini-3-pro', label: 'Gemini 3 Pro', order: 64, aliases: ['gemini-3-pro', 'gemini-3.0-pro'] }),
  Object.freeze({ id: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image', order: 66, aliases: ['gemini-3-pro-image', 'gemini-3.0-pro-image'] }),
  Object.freeze({ id: 'gemini-3-flash', label: 'Gemini 3 Flash', order: 68, aliases: ['gemini-3-flash', 'gemini-3.0-flash'] }),
  Object.freeze({ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', order: 72, aliases: ['gemini-2.5-pro', 'gemini-2-5-pro'] }),
  Object.freeze({ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', order: 74, aliases: ['gemini-2.5-flash', 'gemini-2-5-flash'] }),
  Object.freeze({ id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)', order: 100, aliases: ['claude-opus-4-6-thinking', 'claude-opus-4.6-thinking'] }),
  Object.freeze({ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', order: 102, aliases: ['claude-opus-4-6', 'claude-opus-4.6'] }),
  Object.freeze({ id: 'claude-opus-4-5-thinking', label: 'Claude Opus 4.5 (Thinking)', order: 105, aliases: ['claude-opus-4-5-thinking', 'claude-opus-4.5-thinking'] }),
  Object.freeze({ id: 'claude-opus-4-5', label: 'Claude Opus 4.5', order: 107, aliases: ['claude-opus-4-5', 'claude-opus-4.5'] }),
  Object.freeze({ id: 'claude-sonnet-4-6-thinking', label: 'Claude Sonnet 4.6 (Thinking)', order: 110, aliases: ['claude-sonnet-4-6-thinking', 'claude-sonnet-4.6-thinking'] }),
  Object.freeze({ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', order: 112, aliases: ['claude-sonnet-4-6', 'claude-sonnet-4.6'] }),
  Object.freeze({ id: 'claude-sonnet-4-5-thinking', label: 'Claude Sonnet 4.5 (Thinking)', order: 115, aliases: ['claude-sonnet-4-5-thinking', 'claude-sonnet-4.5-thinking', 'claude-4-5-sonnet-thinking'] }),
  Object.freeze({ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', order: 117, aliases: ['claude-sonnet-4-5', 'claude-sonnet-4.5', 'claude-4-5-sonnet'] }),
  Object.freeze({ id: 'claude-opus-4', label: 'Claude Opus 4', order: 120, aliases: ['claude-opus-4', 'claude-4-opus'] }),
  Object.freeze({ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', order: 122, aliases: ['claude-sonnet-4', 'claude-4-sonnet'] }),
  Object.freeze({ id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', order: 140, aliases: ['gpt-oss-120b-medium', 'gpt-oss-120b'] }),
]);

const CANONICAL_MODEL_ALIAS_MAP = new Map();
for (const entry of ANTIGRAVITY_CANONICAL_MODELS) {
  CANONICAL_MODEL_ALIAS_MAP.set(entry.id.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    CANONICAL_MODEL_ALIAS_MAP.set(alias.toLowerCase(), entry);
  }
}

function canonicalizeAntigravityModel(rawModelId, displayName = '') {
  const cleanedId = String(rawModelId || '').trim().toLowerCase().replace(/^models\//, '');
  const exact = CANONICAL_MODEL_ALIAS_MAP.get(cleanedId);
  if (exact) {
    return { id: exact.id, label: String(displayName || '').trim() || exact.label, order: exact.order };
  }
  const fallbackLabel = String(displayName || rawModelId || '').trim().slice(0, 64);
  const low = `${cleanedId} ${fallbackLabel}`.toLowerCase();
  let order = 200;
  if (low.includes('gemini-4') || low.includes('gemini 4')) {
    if (low.includes('neon')) order = 15;
    else if (low.includes('carbon')) order = 25;
    else if (low.includes('hydrogen')) order = 32;
    else order = 36;
  } else if (low.includes('gemini')) {
    if (low.includes('3.8')) order = 42;
    else if (low.includes('3.1')) order = 58;
    else if (low.includes('3')) order = 69;
    else order = 78;
  } else if (low.includes('claude')) {
    if (low.includes('opus')) order = 124;
    else if (low.includes('sonnet')) order = 126;
    else order = 130;
  } else if (/\bgpt\b|gpt-oss/.test(low)) {
    order = 145;
  }
  return { id: cleanedId || fallbackLabel.toLowerCase(), label: fallbackLabel, order };
}

export function parseQuotaSummaryResponse(summaryJson, { isFree = false } = {}) {
  if (!summaryJson || typeof summaryJson !== 'object' || !Array.isArray(summaryJson.groups)) {
    return { valid: false, stale: true, buckets: [], families: new Set() };
  }
  if (summaryJson.groups.length === 0) {
    return { valid: true, stale: false, buckets: [], families: new Set() };
  }

  const bucketMap = new Map();
  const families = new Set();
  let sawRawBucket = false;
  let sawValidNumericBucket = false;
  for (const group of summaryJson.groups) {
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const groupKey = group?.groupId || group?.id || group?.name || '';
    const hasCoreNonArgonBucket = rawBuckets.some(b => CORE_NON_ARGON_BUCKET_IDS.has(String(b?.bucketId || '').trim().toLowerCase()));
    if (isRetiredArgonSummaryGroup(groupKey) && !hasCoreNonArgonBucket) {
      continue;
    }
    for (const bucket of rawBuckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      sawRawBucket = true;
      const rawId = typeof bucket.bucketId === 'string' ? bucket.bucketId.trim() : '';
      const fraction = typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
        ? bucket.remainingFraction
        : null;
      if (!rawId || fraction === null) continue;
      const pct = clampPct(fraction * 100);
      if (pct === null) continue;
      sawValidNumericBucket = true;

      if (isRetiredArgonSummaryWindow(rawId, bucket.displayName)) continue;

      const summaryExhausted = fraction <= 0;
      const resetAt = typeof bucket.resetTime === 'string' && bucket.resetTime.trim() ? bucket.resetTime.trim() : null;
      const rawLower = `${rawId} ${bucket.displayName || ''}`.toLowerCase();
      if (/\bgpt\b|gpt-oss/i.test(rawLower)) continue;

      let spec = SUMMARY_ALIAS_MAP.get(rawId.toLowerCase()) || null;
      if (!spec && rawLower.includes('carbon') && !rawLower.includes('argon')) {
        spec = SUMMARY_ALIAS_MAP.get('gemini-carbon-wtu-weekly') || null;
      }

      const isFiveHour = spec ? spec.weekly === false : /(?:^|[:_-])5h$/i.test(rawId);
      if (isFree && isFiveHour) continue;

      const id = spec ? spec.id : rawId.toLowerCase();
      const label = spec
        ? spec.label
        : String(bucket.displayName || rawId).trim().slice(0, 48);
      if (spec?.family) families.add(spec.family);

      const entry = {
        id,
        label,
        remainingPct: pct,
        usedText: `${pct}%`,
        resetAt,
        tone: toneForPct(pct),
        summaryExhausted,
      };
      const prev = bucketMap.get(id);
      if (!prev || entry.remainingPct < prev.remainingPct) {
        bucketMap.set(id, entry);
      } else if (entry.remainingPct === prev.remainingPct) {
        if (entry.summaryExhausted) prev.summaryExhausted = true;
        if (entry.resetAt && (!prev.resetAt || Date.parse(entry.resetAt) < Date.parse(prev.resetAt))) {
          prev.resetAt = entry.resetAt;
        }
      }
    }
  }

  if (sawRawBucket && !sawValidNumericBucket) {
    return { valid: false, stale: true, buckets: [], families: new Set() };
  }
  if (sawRawBucket && bucketMap.size === 0) {
    return { valid: false, stale: true, buckets: [], families: new Set() };
  }
  return { valid: true, stale: false, buckets: [...bucketMap.values()], families };
}

const ALLOWED_VERIFICATION_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'support.google.com',
  'gds.google.com',
  'payments.google.com',
  'antigravity.google',
  'antigravity.dev',
  'g.co',
  'goo.gle',
]);

export function sanitizeVerificationUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (isNonPublicLocalUrl(trimmed, [])) return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = ALLOWED_VERIFICATION_HOSTS.has(host)
    || host.endsWith('.google.com')
    || host.endsWith('.goo.gle')
    || host.endsWith('.antigravity.google')
    || host.endsWith('.antigravity.dev');
  if (!allowed) return null;
  return parsed.toString();
}

export function extractSafeHostname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export const VERIFY_PROFILE_STATE_FILE = '.dingtu-profile-state.json';
export const VERIFY_PROFILE_KEY_PATTERN = /^[a-f0-9]{24}$/;

/**
 * Lock-free detection of an established Google Web session inside an isolated Chrome/Edge user-data-dir.
 * Reads only Dingtu's non-sensitive state file and Chromium's unlocked `Default/Preferences` JSON;
 * NEVER touches `Default/Network/Cookies` SQLite (exclusively locked by live Windows Chrome).
 */
export function detectProfileGoogleWebSession(
  profileDir,
  { existsSync = fsSync.existsSync, readFileSync = fsSync.readFileSync } = {},
) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return false;
  const dir = profileDir.trim();
  try {
    if (!existsSync(dir)) return false;
  } catch {
    return false;
  }

  try {
    const statePath = path.join(dir, VERIFY_PROFILE_STATE_FILE);
    if (existsSync(statePath)) {
      const stateObj = JSON.parse(readFileSync(statePath, 'utf8'));
      const observedAt = stateObj?.googleWebSessionObservedAt;
      if (typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt))) {
        return true;
      }
    }
  } catch {}

  try {
    const prefsPath = path.join(dir, 'Default', 'Preferences');
    if (existsSync(prefsPath)) {
      const prefs = JSON.parse(readFileSync(prefsPath, 'utf8'));
      if (Array.isArray(prefs?.account_info) && prefs.account_info.length > 0) {
        return true;
      }
      const startDict = prefs?.signin?.web_signin_accounts_start_time_dict;
      if (startDict && typeof startDict === 'object' && !Array.isArray(startDict) && Object.keys(startDict).length > 0) {
        return true;
      }
    }
  } catch {}

  return false;
}

/**
 * Persists a strictly non-sensitive marker noting a Google Web session or verified login was observed
 * in `profileDir`. Never stores cookies, tokens, emails, or URLs.
 */
export function writeProfileGoogleWebSessionState(
  profileDir,
  { nowIso = null, mkdirSync = fsSync.mkdirSync, writeFileSync = fsSync.writeFileSync } = {},
) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return false;
  const dir = profileDir.trim();
  const observedAt = typeof nowIso === 'string' && Number.isFinite(Date.parse(nowIso))
    ? nowIso
    : new Date().toISOString();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, VERIFY_PROFILE_STATE_FILE),
      JSON.stringify({ version: 1, googleWebSessionObservedAt: observedAt }),
      { encoding: 'utf8', mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Wraps cold-profile `/v3/signin/continue` or `/signin/continue` verification URLs in `/ServiceLogin`
 * so Google establishes SID/LSID before hitting `/signin/continue` (preventing 500 errors).
 * Warm profiles (`hasGoogleWebSession: true`), `goo.gle`, and `/ServiceLogin` URLs open directly.
 */
export function buildVerificationLaunchUrl(targetUrl, { hasGoogleWebSession = false, email = null } = {}) {
  const safeTarget = sanitizeVerificationUrl(targetUrl);
  if (!safeTarget) return Object.freeze({ url: null, preAuthWrapped: false });
  if (hasGoogleWebSession === true) {
    return Object.freeze({ url: safeTarget, preAuthWrapped: false });
  }

  let parsed;
  try {
    parsed = new URL(safeTarget);
  } catch {
    return Object.freeze({ url: safeTarget, preAuthWrapped: false });
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (host !== 'accounts.google.com' || (pathname !== '/v3/signin/continue' && pathname !== '/signin/continue')) {
    return Object.freeze({ url: safeTarget, preAuthWrapped: false });
  }

  const baseWrapped = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(safeTarget)}`;
  const rawEmail = typeof email === 'string' ? email.trim() : '';
  const validEmail = rawEmail && rawEmail.length <= 160 && !/[\u0000-\u001f\u007f]/.test(rawEmail) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
    ? rawEmail
    : '';

  if (validEmail) {
    const withEmail = `${baseWrapped}&Email=${encodeURIComponent(validEmail)}`;
    if (withEmail.length <= 2048) {
      const safeWithEmail = sanitizeVerificationUrl(withEmail);
      if (safeWithEmail) return Object.freeze({ url: safeWithEmail, preAuthWrapped: true });
    }
  }

  if (baseWrapped.length <= 2048) {
    const safeBase = sanitizeVerificationUrl(baseWrapped);
    if (safeBase) return Object.freeze({ url: safeBase, preAuthWrapped: true });
  }

  return Object.freeze({ url: safeTarget, preAuthWrapped: false });
}

function extractUrlFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const matches = text.match(/https:\/\/[^\s"'<>)\]]+/gi);
  if (!matches) return null;
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[.,;:!?]+$/, '');
    const safe = sanitizeVerificationUrl(cleaned);
    if (safe) return safe;
  }
  return null;
}

const VALIDATION_URL_FIELD_KEYS = new Set([
  'validationurl',
  'validation_url',
  'verificationurl',
  'verification_url',
  'verifyurl',
  'verify_url',
  'appealurl',
  'appeal_url',
  'actionurl',
  'action_url',
  'validationuri',
  'validation_uri',
]);
const CONTEXTUAL_URL_CONTAINERS = new Set([
  'links',
  'help',
  'ineligibletiers',
  'allowedtiers',
  'details',
  'metadata',
]);
const VALIDATION_REASON_PATTERN = /verify your account|validation_required|account verification|complete verification/i;
const MAX_VALIDATION_SCAN_DEPTH = 6;

export function extractCloudCodeValidationInfo(loadRes = null, errorRes = null) {
  let validationRequired = false;
  let validationUrl = null;
  let reasonMessage = null;
  const visited = new WeakSet();

  const recordUrl = candidate => {
    if (validationUrl || typeof candidate !== 'string') return;
    const safe = sanitizeVerificationUrl(candidate);
    if (safe) validationUrl = safe;
  };

  const inspectText = (text, allowUrlExtraction = true) => {
    if (typeof text !== 'string') return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (VALIDATION_REASON_PATTERN.test(trimmed)) {
      validationRequired = true;
      if (!reasonMessage) reasonMessage = trimmed;
    }
    if (allowUrlExtraction && !validationUrl) {
      const fromText = extractUrlFromText(trimmed);
      if (fromText) validationUrl = fromText;
    }
  };

  const walk = (node, depth, containerHint = '') => {
    if (depth > MAX_VALIDATION_SCAN_DEPTH || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (containerHint && CONTEXTUAL_URL_CONTAINERS.has(containerHint)) {
        recordUrl(node);
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1, containerHint);
      }
      return;
    }

    for (const [rawKey, val] of Object.entries(node)) {
      const lowerKey = rawKey.toLowerCase();
      if (typeof val === 'string') {
        if (VALIDATION_URL_FIELD_KEYS.has(lowerKey)) {
          recordUrl(val);
        } else if ((lowerKey === 'url' || lowerKey === 'uri' || lowerKey === 'href') && CONTEXTUAL_URL_CONTAINERS.has(containerHint)) {
          recordUrl(val);
        } else if (lowerKey === 'reasoncode' || lowerKey === 'reason_code' || lowerKey === 'reason') {
          if (val.trim().toUpperCase() === 'VALIDATION_REQUIRED') {
            validationRequired = true;
          }
        } else if (lowerKey === 'reasonmessage' || lowerKey === 'reason_message' || lowerKey === 'message' || lowerKey === 'description') {
          inspectText(val, true);
        }
      } else if (val && typeof val === 'object') {
        const nextHint = CONTEXTUAL_URL_CONTAINERS.has(lowerKey) ? lowerKey : containerHint;
        walk(val, depth + 1, nextHint);
      }
    }
  };

  walk(loadRes?.data, 0, '');
  walk(errorRes?.data, 0, '');
  if (typeof errorRes?.text === 'string') inspectText(errorRes.text, true);
  if (typeof loadRes?.text === 'string') inspectText(loadRes.text, true);

  return {
    validationRequired,
    validationUrl,
    reasonMessage,
  };
}

function classifyCloudCodeForbidden(res) {
  const message = String(res?.data?.error?.message || res?.text || '').trim();
  const lower = message.toLowerCase();
  const validationInfo = extractCloudCodeValidationInfo(null, res);
  if (validationInfo.validationRequired || /verify your account|validation_required|account verification|complete verification/i.test(lower)) {
    return {
      explicit: true,
      reason: 'VALIDATION_REQUIRED',
      message: validationInfo.reasonMessage || message,
      validationUrl: validationInfo.validationUrl,
    };
  }
  if (/subscription required|not eligible|account.*disabled|account.*suspended|account.*banned|account.*terminated|account.*deactivated|terms of service|tos/i.test(lower)) {
    return { explicit: true, reason: 'SUBSCRIPTION_REQUIRED', message, validationUrl: null };
  }
  return { explicit: false, reason: 'PERMISSION_DENIED', message, validationUrl: validationInfo.validationUrl };
}

export function normalizeCloudCodeModelQuotas(modelsObj = {}, nowMs = Date.now()) {
  const dedupById = new Map();
  for (const [rawKey, info] of Object.entries(modelsObj || {})) {
    const modelId = rawKey.replace(/^ep\d+::/, '').trim();
    if (!modelId) continue;
    if (info?.isInternal === true) continue;
    if (typeof info?._explicitWindow === 'string') continue;
    if (/^(?:tab_|chat_|model_placeholder|rev\d+)/i.test(modelId)) continue;
    const q = info?.quotaInfo;
    if (!q) continue;
    const hasFraction = typeof q.remainingFraction === 'number';
    const resetAt = typeof q.resetTime === 'string' && q.resetTime.trim() ? q.resetTime.trim() : null;
    if (!hasFraction && !resetAt) continue;
    if (/-disabled$/i.test(modelId) && !resetAt && q.remainingFraction === 0) continue;

    const rawLabel = String(info?.displayName || modelId).trim();
    const lowerId = modelId.toLowerCase();
    // Exclude summary bucket IDs and retired Argon summary windows; keep all real per-model entries
    // (including GPT-OSS 120B (Medium), Gemini 4 Carbon/Hydrogen/Neon, Gemini 3.8/3.1, Claude Sonnet/Opus, etc.).
    if (SUMMARY_ALIAS_MAP.has(lowerId) || /-wtu-(?:weekly|5h)$/i.test(lowerId)) continue;
    if (isRetiredArgonSummaryWindow(lowerId, rawLabel)) continue;

    const pct = clampPct((hasFraction ? q.remainingFraction : 0) * 100);
    if (pct === null) continue;

    const canon = canonicalizeAntigravityModel(modelId, rawLabel);
    const entry = {
      id: canon.id,
      label: canon.label.slice(0, 64),
      remainingPct: pct,
      usedText: `${pct}%`,
      resetAt,
      tone: toneForPct(pct),
      _order: canon.order,
    };
    const prev = dedupById.get(canon.id);
    if (!prev || entry.remainingPct < prev.remainingPct) {
      dedupById.set(canon.id, entry);
    } else if (entry.remainingPct === prev.remainingPct && entry.resetAt && (!prev.resetAt || Date.parse(entry.resetAt) < Date.parse(prev.resetAt))) {
      prev.resetAt = entry.resetAt;
    }
  }

  return [...dedupById.values()]
    .sort((a, b) => a._order - b._order || a.label.localeCompare(b.label))
    .map(({ _order, ...rest }) => rest);
}

export function normalizeCloudCodeQuotas(modelsObj = {}, nowMs = Date.now(), quotaSummary = null, { isFree = false } = {}) {
  const summaryParsed = quotaSummary
    ? parseQuotaSummaryResponse(quotaSummary, { isFree })
    : { valid: false, stale: true, buckets: [], families: new Set() };
  const rawEntries = [];
  for (const [rawKey, info] of Object.entries(modelsObj || {})) {
    const modelId = rawKey.replace(/^ep\d+::/, '');
    if (info?.isInternal === true) continue;
    if (/^(?:tab_|chat_|model_placeholder|rev\d+)/i.test(modelId)) continue;
    const q = info?.quotaInfo;
    if (!q) continue;
    const hasFraction = typeof q.remainingFraction === 'number';
    const resetAt = typeof q.resetTime === 'string' ? q.resetTime : null;
    if (!hasFraction && !resetAt) continue;
    if (/-disabled$/i.test(modelId) && !resetAt && q.remainingFraction === 0) continue;
    const pct = clampPct((hasFraction ? q.remainingFraction : 0) * 100);
    if (pct === null) continue;
    const label = String(info?.displayName || modelId).trim();
    const resetMs = resetAt ? Date.parse(resetAt) : NaN;
    const refNow = Number.isFinite(info?._refNow) ? info._refNow : nowMs;
    const diffMs = Number.isFinite(resetMs) ? resetMs - refNow : NaN;
    const lower = `${modelId} ${label}`.toLowerCase();
    const family = lower.includes('claude')
      ? 'Claude'
      : lower.includes('argon')
        ? 'Argon'
        : lower.includes('carbon')
          ? 'Carbon'
          : lower.includes('gemini')
            ? 'Gemini'
            : lower.includes('gpt')
              ? 'GPT'
              : 'Other';
    let windowKind = null;
    if (typeof info?._explicitWindow === 'string') {
      windowKind = info._explicitWindow;
    } else if (Number.isFinite(diffMs)) {
      windowKind = diffMs <= 9 * 3600_000 ? '5h' : 'Weekly';
    }
    rawEntries.push({ modelId, label, pct, resetAt, family, windowKind });
  }

  // Row 1-3 summary buckets from retrieveUserQuotaSummary take precedence
  // (core Gemini/Claude 5h & Weekly + non-retired Gemini 4 Carbon (Weekly), incl. 0%).
  const buckets = new Map();
  for (const sb of summaryParsed.buckets) {
    buckets.set(sb.id, { ...sb });
  }

  // Fallback core Gemini / Claude 5h & Weekly windows when summary did not return that family.
  const hasFallbackWeekly = {
    Gemini: rawEntries.some(e => e.family === 'Gemini' && e.windowKind === 'Weekly'),
    Claude: rawEntries.some(e => e.family === 'Claude' && e.windowKind === 'Weekly'),
  };
  for (const item of rawEntries) {
    if ((item.family === 'Gemini' || item.family === 'Claude') && item.windowKind) {
      if (summaryParsed.families.has(item.family)) continue;
      if (isFree && item.windowKind === '5h' && hasFallbackWeekly[item.family]) continue;
      const bucketId = `${item.family.toLowerCase()}-${item.windowKind.toLowerCase()}`;
      const bucketLabel = `${item.family} · ${item.windowKind}`;
      const cur = buckets.get(bucketId);
      if (!cur) {
        buckets.set(bucketId, {
          id: bucketId,
          label: bucketLabel,
          remainingPct: item.pct,
          usedText: `${item.pct}%`,
          resetAt: item.resetAt,
          tone: toneForPct(item.pct),
        });
      } else {
        cur.remainingPct = Math.min(cur.remainingPct, item.pct);
        cur.usedText = `${cur.remainingPct}%`;
        cur.tone = toneForPct(cur.remainingPct);
        if (item.resetAt && (!cur.resetAt || Date.parse(item.resetAt) < Date.parse(cur.resetAt))) {
          cur.resetAt = item.resetAt;
        }
      }
    }
  }

  // Row-3 legacy GPT-OSS support: keep canonical GPT-OSS 120B (Medium) for older accounts that
  // lack Gemini 4 Carbon (Weekly), without scanning/emitting all other individual models.
  const hasRow3SummaryBucket = [...buckets.values()].some(
    b => b.id === 'gemini-carbon-wtu-weekly' || /-wtu-(?:weekly|5h)$/i.test(String(b.id || '')),
  );
  if (!hasRow3SummaryBucket) {
    let bestGptOss = null;
    for (const item of rawEntries) {
      if (item.family !== 'GPT') continue;
      const low = `${item.modelId} ${item.label}`.toLowerCase();
      if (!/gpt-oss|\bgpt\b/.test(low)) continue;
      const candidate = {
        id: 'gpt-oss-120b-medium',
        label: item.label && /gpt-oss/i.test(item.label) ? item.label.slice(0, 48) : 'GPT-OSS 120B (Medium)',
        remainingPct: item.pct,
        usedText: `${item.pct}%`,
        resetAt: item.resetAt,
        tone: toneForPct(item.pct),
      };
      if (!bestGptOss || candidate.remainingPct < bestGptOss.remainingPct
        || (candidate.remainingPct === bestGptOss.remainingPct && candidate.resetAt && (!bestGptOss.resetAt || Date.parse(candidate.resetAt) < Date.parse(bestGptOss.resetAt)))) {
        bestGptOss = candidate;
      }
    }
    if (bestGptOss) {
      buckets.set(bestGptOss.id, bestGptOss);
    }
  }

  // Minimal fallback if neither summary nor timed windows yielded any bucket (e.g. window-less model payload)
  if (buckets.size === 0) {
    for (const item of rawEntries) {
      if (item.family !== 'Gemini' && item.family !== 'Claude') continue;
      const bucketId = item.family === 'Gemini' ? 'gemini-weekly' : 'claude-weekly';
      const bucketLabel = item.family === 'Gemini' ? 'Gemini · Weekly' : 'Claude · Weekly';
      const cur = buckets.get(bucketId);
      if (!cur || item.pct < cur.remainingPct) {
        buckets.set(bucketId, {
          id: bucketId,
          label: bucketLabel,
          remainingPct: item.pct,
          usedText: `${item.pct}%`,
          resetAt: item.resetAt,
          tone: toneForPct(item.pct),
        });
      }
    }
  }

  // Strictly cap at 6 buckets (= 3 rows in the 2-column grid); filter retired Argon summary windows.
  const seenLabels = new Set();
  const combined = [];
  for (const item of buckets.values()) {
    if (isRetiredArgonSummaryWindow(item.id, item.label)) continue;
    const key = item.label.toLowerCase();
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    combined.push({ ...item, weight: modelSortWeight(item.id, item.label) });
  }
  combined.sort((a, b) => a.weight - b.weight || a.label.localeCompare(b.label));
  return combined.slice(0, 6).map(({ weight, ...rest }) => rest);
}

function mergeCloudCodeValidation(target, { loadRes = null, response = null } = {}) {
  const status = Number(response?.status ?? loadRes?.status) || 0;
  const info = extractCloudCodeValidationInfo(loadRes, response);
  if (info.validationRequired) target.validationRequired = true;
  if (info.validationUrl && !target.validationUrl) target.validationUrl = info.validationUrl;
  if (info.reasonMessage && !target.reasonMessage) target.reasonMessage = info.reasonMessage;
  let denied = null;
  if (status === 403 && response) {
    denied = classifyCloudCodeForbidden(response);
    if (denied.reason === 'VALIDATION_REQUIRED') target.validationRequired = true;
    if (denied.validationUrl && !target.validationUrl) target.validationUrl = denied.validationUrl;
    if (denied.message && !target.reasonMessage) target.reasonMessage = denied.message;
  }
  return { info, denied };
}

export async function probeAntigravityValidationUrl({
  accessToken,
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
  endpoints = CLOUD_CODE_ENDPOINTS,
  requestTimeoutMs = 5_000,
  totalTimeoutMs = 10_000,
  healthNow = Date.now,
  onAudit = null,
} = {}) {
  if (!accessToken) throw fail('TOKEN_INVALID', '缺少 Antigravity Access Token。');
  const clampedReqTimeout = Math.max(200, Number(requestTimeoutMs) || 5_000);
  const clampedTotalTimeout = Math.max(clampedReqTimeout, Number(totalTimeoutMs) || 10_000);
  const startedAt = Date.now();
  const audit = (event, details) => { try { onAudit?.(event, details); } catch {} };
  const nowHealthMs = () => (typeof healthNow === 'function' ? healthNow() : Date.now());
  const orderedEndpoints = orderCloudCodeEndpoints(endpoints, nowHealthMs());
  const remainingBudgetMs = () => Math.max(0, clampedTotalTimeout - (Date.now() - startedAt));
  const nextTimeoutMs = () => {
    const left = remainingBudgetMs();
    if (left < 200) return 0;
    return Math.min(clampedReqTimeout, left);
  };

  const ownsAgent = Boolean(!proxyAgent && proxyUrl && fetchImpl === globalThis.fetch);
  const effectiveAgent = proxyAgent || (ownsAgent ? createProxyKeepAliveAgent(proxyUrl, { connectTimeoutMs: clampedReqTimeout }) : null);

  const collected = {
    validationRequired: false,
    validationUrl: null,
    reasonMessage: null,
  };
  let loadStatus = 0;
  let summaryStatus = 0;

  try {
    for (let idx = 0; idx < orderedEndpoints.length; idx += 1) {
      if (idx > 0 && remainingBudgetMs() < 200) break;
      const base = orderedEndpoints[idx];
      const loadTimeout = nextTimeoutMs();
      if (!loadTimeout) break;

      let loadRes;
      try {
        loadRes = await httpRequestWithProxy({
          url: `${base}/v1internal:loadCodeAssist`,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': LOAD_CODE_ASSIST_USER_AGENT,
            'x-goog-api-client': LOAD_CODE_ASSIST_X_GOOG_API_CLIENT,
          },
          body: {
            metadata: {
              ideType: 'ANTIGRAVITY',
              platform: 'PLATFORM_UNSPECIFIED',
              pluginType: 'GEMINI',
            },
          },
          proxyUrl,
          proxyAgent: effectiveAgent,
          allowDirect,
          exitGeo,
          timeoutMs: loadTimeout,
          retryDelaysMs: [],
          fetchImpl,
        });
      } catch (err) {
        recordCloudCodeEndpointFailure(base, err, nowHealthMs());
        audit('antigravity_quota_probe', {
          stage: 'live_probe',
          loadStatus: 0,
          validationRequired: false,
          hasVerificationUrl: false,
          reason: classifyProbeNetworkReason(err),
        });
        continue;
      }

      recordCloudCodeEndpointSuccess(base);
      loadStatus = Number(loadRes?.status) || 0;
      if (loadStatus === 401) {
        audit('antigravity_quota_probe', {
          stage: 'live_probe',
          loadStatus: 401,
          validationRequired: false,
          hasVerificationUrl: false,
          reason: 'AUTH_REQUIRED',
        });
        return { validationRequired: false, validationUrl: null, reasonMessage: null, loadStatus: 401, summaryStatus: 0 };
      }

      mergeCloudCodeValidation(collected, {
        loadRes,
        response: loadStatus === 403 ? loadRes : null,
      });

      if (collected.validationUrl || CLOUD_CODE_FAST_FAIL_HTTP_STATUSES.has(loadStatus)) {
        audit('antigravity_quota_probe', {
          stage: 'live_probe',
          loadStatus,
          validationRequired: Boolean(collected.validationRequired),
          hasVerificationUrl: Boolean(collected.validationUrl),
          ...(collected.validationUrl ? { hostname: extractSafeHostname(collected.validationUrl) } : {}),
          reason: collected.validationRequired ? 'VALIDATION_REQUIRED' : (loadRes?.ok ? 'OK' : 'PERMISSION_DENIED'),
        });
        break;
      }

      // loadCodeAssist succeeded (e.g. HTTP 200) without returning a validationUrl directly:
      // Antigravity commonly returns the actual 403 VALIDATION_REQUIRED + fresh validation_url from
      // retrieveUserQuotaSummary, so query it over the exact same Keep-Alive connection.
      const proj = loadRes?.data?.cloudaicompanionProject;
      const epProjectId = typeof proj === 'string' ? proj : (typeof proj?.id === 'string' ? proj.id : null);
      const summaryTimeout = nextTimeoutMs();
      if (loadRes?.ok && summaryTimeout) {
        let summaryRes = null;
        try {
          summaryRes = await httpRequestWithProxy({
            url: `${base}/v1internal:retrieveUserQuotaSummary`,
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'User-Agent': CLOUD_CODE_USER_AGENT,
            },
            body: epProjectId ? { project: epProjectId } : {},
            proxyUrl,
            proxyAgent: effectiveAgent,
            allowDirect,
            exitGeo,
            timeoutMs: summaryTimeout,
            retryDelaysMs: [],
            fetchImpl,
          });
        } catch (err) {
          recordCloudCodeEndpointFailure(base, err, nowHealthMs());
          audit('antigravity_quota_probe', {
            stage: 'live_probe',
            loadStatus,
            summaryStatus: 0,
            validationRequired: Boolean(collected.validationRequired),
            hasVerificationUrl: Boolean(collected.validationUrl),
            reason: classifyProbeNetworkReason(err),
          });
          continue;
        }

        summaryStatus = Number(summaryRes?.status) || 0;
        if (summaryStatus === 401) {
          audit('antigravity_quota_probe', {
            stage: 'live_probe',
            loadStatus,
            summaryStatus: 401,
            validationRequired: false,
            hasVerificationUrl: false,
            reason: 'AUTH_REQUIRED',
          });
          return { validationRequired: false, validationUrl: null, reasonMessage: null, loadStatus: 401, summaryStatus: 401 };
        }

        const { denied: summaryDenied } = mergeCloudCodeValidation(collected, { response: summaryRes });
        audit('antigravity_quota_probe', {
          stage: 'live_probe',
          loadStatus,
          summaryStatus,
          validationRequired: Boolean(collected.validationRequired),
          hasVerificationUrl: Boolean(collected.validationUrl),
          ...(collected.validationUrl ? { hostname: extractSafeHostname(collected.validationUrl) } : {}),
          reason: collected.validationRequired
            ? 'VALIDATION_REQUIRED'
            : (summaryDenied?.reason || (summaryRes?.ok ? 'OK' : 'PERMISSION_DENIED')),
        });
        // Definitive upstream business answer (2xx / 4xx) on this endpoint — stop scanning fallbacks.
        if (collected.validationUrl || summaryRes?.ok || CLOUD_CODE_FAST_FAIL_HTTP_STATUSES.has(summaryStatus)) {
          break;
        }
        continue;
      }

      audit('antigravity_quota_probe', {
        stage: 'live_probe',
        loadStatus,
        validationRequired: Boolean(collected.validationRequired),
        hasVerificationUrl: Boolean(collected.validationUrl),
        ...(collected.validationUrl ? { hostname: extractSafeHostname(collected.validationUrl) } : {}),
        reason: collected.validationRequired ? 'VALIDATION_REQUIRED' : (loadRes?.ok ? 'OK' : 'PERMISSION_DENIED'),
      });
      if (loadRes?.ok) break;
    }
  } finally {
    if (ownsAgent && effectiveAgent) {
      try { effectiveAgent.destroy(); } catch {}
    }
  }

  return {
    validationRequired: collected.validationRequired,
    validationUrl: collected.validationUrl,
    reasonMessage: collected.reasonMessage,
    loadStatus,
    summaryStatus,
  };
}

export async function fetchAntigravityQuota({
  accessToken,
  proxyUrl = null,
  proxyAgent = null,
  allowDirect = false,
  exitGeo = null,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  healthNow = Date.now,
  endpoints = CLOUD_CODE_ENDPOINTS,
  requestTimeoutMs = 9_000,
  retryDelaysMs = [250],
  summaryRetryDelaysMs = undefined,
  totalTimeoutMs = 30_000,
  onAudit = null,
}) {
  if (!accessToken) throw fail('TOKEN_INVALID', '缺少 Antigravity Access Token。');
  const audit = (event, details) => { try { onAudit?.(event, details); } catch {} };
  const nowHealthMs = () => (typeof healthNow === 'function' ? healthNow() : Date.now());
  const orderedEndpoints = orderCloudCodeEndpoints(endpoints, nowHealthMs());

  const startedAt = Date.now();
  const clampedReqTimeout = Math.max(200, Number(requestTimeoutMs) || 9_000);
  const clampedTotalTimeout = Math.max(clampedReqTimeout, Number(totalTimeoutMs) || 30_000);
  const effectiveRetryDelays = Array.isArray(retryDelaysMs) ? retryDelaysMs.slice(0, 1) : [];
  const effectiveSummaryRetryDelays = Array.isArray(summaryRetryDelaysMs)
    ? summaryRetryDelaysMs.slice(0, 1)
    : (effectiveRetryDelays.length > 0 ? [300] : []);
  const remainingBudgetMs = () => Math.max(0, clampedTotalTimeout - (Date.now() - startedAt));
  const nextTimeoutMs = () => {
    const left = remainingBudgetMs();
    if (left < 200) return 0;
    return Math.min(clampedReqTimeout, left);
  };

  // Reuse warm HTTPS keep-alive socket across loadCodeAssist -> fetchAvailableModels -> retrieveUserQuotaSummary
  // (cuts 3 proxied TLS handshakes down to 1, trimming per-account latency from ~7-14s to ~1.5-3s).
  const ownsAgent = Boolean(!proxyAgent && proxyUrl && fetchImpl === globalThis.fetch);
  const effectiveAgent = proxyAgent || (ownsAgent ? createProxyKeepAliveAgent(proxyUrl, { connectTimeoutMs: clampedReqTimeout }) : null);

  // Query primary daily-cloudcode-pa first (matching jlcodes99/cockpit-tools):
  // loadCodeAssist -> retrieveUserQuotaSummary -> optional fetchAvailableModels (real 5h & Weekly buckets).
  // Never merge legacy cloudcode-pa with primary because legacy holds untouched 100%/5h counters.
  const probeEndpoint = async (base, epIdx) => {
    let epProjectId = null;
    let epTier = null;
    let epCredits = [];

    const loadTimeout = nextTimeoutMs();
    if (!loadTimeout) {
      throw Object.assign(new Error('Antigravity 配额查询超时 (network)。'), { code: 'REQUEST_TIMEOUT', status: 0, isNetworkError: true, _probeStage: 'load_code_assist' });
    }
    let loadRes;
    try {
      loadRes = await httpRequestWithProxy({
        url: `${base}/v1internal:loadCodeAssist`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'User-Agent': LOAD_CODE_ASSIST_USER_AGENT,
          'x-goog-api-client': LOAD_CODE_ASSIST_X_GOOG_API_CLIENT,
        },
        body: {
          metadata: {
            ideType: 'ANTIGRAVITY',
            platform: 'PLATFORM_UNSPECIFIED',
            pluginType: 'GEMINI',
          },
        },
        proxyUrl,
        proxyAgent: effectiveAgent,
        allowDirect,
        exitGeo,
        timeoutMs: loadTimeout,
        retryDelaysMs: effectiveRetryDelays,
        fetchImpl,
      });
    } catch (err) {
      if (err && typeof err === 'object') err._probeStage = 'load_code_assist';
      throw err;
    }

    const loadStatus = Number(loadRes?.status) || 0;
    if (loadStatus === 401) {
      return { epIdx, epProjectId, epTier, epCredits, loadRes, loadValidation: null, modelsRes: loadRes, modelsDenied: null, summaryRes: null, fastFailStatus: 401 };
    }

    const loadValidation = extractCloudCodeValidationInfo(loadRes, loadStatus === 403 ? loadRes : null);
    if (CLOUD_CODE_FAST_FAIL_HTTP_STATUSES.has(loadStatus)) {
      const loadDenied = loadStatus === 403
        ? (loadValidation.validationRequired
          ? {
            explicit: true,
            reason: 'VALIDATION_REQUIRED',
            message: loadValidation.reasonMessage || String(loadRes?.data?.error?.message || ''),
            validationUrl: loadValidation.validationUrl,
          }
          : classifyCloudCodeForbidden(loadRes))
        : null;
      return {
        epIdx,
        epProjectId,
        epTier,
        epCredits,
        loadRes,
        loadValidation,
        modelsRes: loadRes,
        modelsDenied: loadDenied,
        summaryRes: null,
        fastFailStatus: loadStatus,
      };
    }

    if (loadRes?.ok && loadRes.data) {
      const proj = loadRes.data.cloudaicompanionProject;
      epProjectId = typeof proj === 'string' ? proj : (typeof proj?.id === 'string' ? proj.id : null);
      const chosenTier = loadRes.data.paidTier || loadRes.data.currentTier;
      if (chosenTier) epTier = normalizeAntigravityTier(chosenTier);
      const rawCredits = loadRes.data.paidTier?.availableCredits || loadRes.data.currentTier?.availableCredits;
      if (Array.isArray(rawCredits)) {
        epCredits = rawCredits
          .filter(item => item && item.creditType && item.creditAmount !== undefined)
          .map(item => ({ type: String(item.creditType), amount: String(item.creditAmount) }));
      }
    }

    const body = epProjectId ? { project: epProjectId } : {};
    const cloudCodeHeaders = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': CLOUD_CODE_USER_AGENT,
    };

    // Summary-first optimization: query retrieveUserQuotaSummary directly after loadCodeAssist.
    // When summary already yields both core families (Gemini + Claude) AND Row-3 extra bucket
    // (e.g. Gemini 4 Carbon (Weekly)), skip fetchAvailableModels completely (2 requests instead of 3,
    // zero full-model scan). Otherwise query fetchAvailableModels only to extract legacy GPT-OSS
    // for Row 3 or fallback core buckets when summary is missing/partial.
    const summaryFloorMs = clampedReqTimeout >= 6_000 ? 6_000 : clampedReqTimeout;
    const summaryTimeout = Math.max(summaryFloorMs, nextTimeoutMs());
    let summaryRes = null;
    if (summaryTimeout) {
      summaryRes = await httpRequestWithProxy({
        url: `${base}/v1internal:retrieveUserQuotaSummary`,
        method: 'POST',
        headers: cloudCodeHeaders,
        body,
        proxyUrl,
        proxyAgent: effectiveAgent,
        allowDirect,
        exitGeo,
        timeoutMs: summaryTimeout,
        retryDelaysMs: effectiveSummaryRetryDelays,
        fetchImpl,
      }).catch(() => null);
    }

    if (summaryRes?.status === 401) {
      return { epIdx, epProjectId, epTier, epCredits, loadRes, loadValidation, modelsRes: null, modelsDenied: null, summaryRes };
    }
    const summaryDenied = summaryRes?.status === 403 ? classifyCloudCodeForbidden(summaryRes) : null;
    const epIsFree = (epTier || 'FREE') === 'FREE';
    const epSummaryParsed = summaryRes?.ok
      ? parseQuotaSummaryResponse(summaryRes.data, { isFree: epIsFree })
      : { valid: false, stale: true, buckets: [], families: new Set() };
    const summaryHasCore = epSummaryParsed.valid
      && epSummaryParsed.buckets.length > 0
      && epSummaryParsed.families.has('Gemini')
      && epSummaryParsed.families.has('Claude');
    const summaryHasRow3 = epSummaryParsed.buckets.some(
      b => b.id === 'gemini-carbon-wtu-weekly' || /-wtu-(?:weekly|5h)$/i.test(String(b.id || '')),
    );

    const needFetchModels = !(summaryHasCore && summaryHasRow3) && !summaryDenied?.explicit;
    let modelsRes = null;
    let modelsDenied = null;
    if (needFetchModels) {
      const modelsTimeout = nextTimeoutMs();
      if (modelsTimeout) {
        try {
          modelsRes = await httpRequestWithProxy({
            url: `${base}/v1internal:fetchAvailableModels`,
            method: 'POST',
            headers: cloudCodeHeaders,
            body,
            proxyUrl,
            proxyAgent: effectiveAgent,
            allowDirect,
            exitGeo,
            timeoutMs: modelsTimeout,
            retryDelaysMs: effectiveRetryDelays,
            fetchImpl,
          });
        } catch (err) {
          // If retrieveUserQuotaSummary already returned valid buckets, keep them instead of failing!
          if (!(epSummaryParsed.valid && epSummaryParsed.buckets.length > 0)) {
            if (err && typeof err === 'object') err._probeStage = 'fetch_models';
            throw err;
          }
          modelsRes = null;
        }
        modelsDenied = modelsRes?.status === 403 ? classifyCloudCodeForbidden(modelsRes) : null;
      } else if (!(epSummaryParsed.valid && epSummaryParsed.buckets.length > 0)) {
        throw Object.assign(new Error('Antigravity 配额查询超时 (network)。'), { code: 'REQUEST_TIMEOUT', status: 0, isNetworkError: true, _probeStage: 'fetch_models' });
      }
    }

    return { epIdx, epProjectId, epTier, epCredits, loadRes, loadValidation, modelsRes, modelsDenied, summaryRes };
  };

  let projectId = null;
  let tier = 'FREE';
  let credits = [];
  let chosenQuotas = null;
  let quotaSummaryStale = true;
  let summaryError = null;
  let isForbidden = false;
  let validationRequired = false;
  let validationUrl = null;
  let validationMessage = null;
  let firstErrorRes = null;

  try {
    for (let idx = 0; idx < orderedEndpoints.length; idx += 1) {
      if (idx > 0 && remainingBudgetMs() < 400) break;
      const base = orderedEndpoints[idx];
      let res;
      try {
        res = await probeEndpoint(base, idx);
      } catch (err) {
        recordCloudCodeEndpointFailure(base, err, nowHealthMs());
        const failedStage = err?._probeStage === 'fetch_models' ? 'fetch_models' : 'load_code_assist';
        audit('antigravity_quota_probe', {
          stage: failedStage,
          loadStatus: failedStage === 'fetch_models' ? 200 : 0,
          ...(failedStage === 'fetch_models' ? { modelsStatus: 0 } : {}),
          validationRequired: false,
          hasVerificationUrl: false,
          reason: classifyProbeNetworkReason(err),
        });
        if (!firstErrorRes) firstErrorRes = err;
        continue;
      }
      recordCloudCodeEndpointSuccess(base);
    if (!projectId && res.epProjectId) projectId = res.epProjectId;
    if (res.epTier && (tier === 'FREE' || idx === 0)) tier = res.epTier;
    if (!credits.length && res.epCredits.length) credits = res.epCredits;
    if (res.loadValidation?.validationRequired) validationRequired = true;
    if (res.loadValidation?.validationUrl && !validationUrl) validationUrl = res.loadValidation.validationUrl;
    if (res.loadValidation?.reasonMessage && !validationMessage) validationMessage = res.loadValidation.reasonMessage;

    if (res.modelsRes?.status === 401 || res.loadRes?.status === 401 || res.summaryRes?.status === 401) {
      audit('antigravity_quota_probe', {
        stage: 'load_code_assist',
        loadStatus: Number(res.loadRes?.status) || 0,
        modelsStatus: Number(res.modelsRes?.status) || 0,
        validationRequired: false,
        hasVerificationUrl: false,
        reason: 'AUTH_REQUIRED',
      });
      firstErrorRes = res.modelsRes?.status === 401 ? res.modelsRes : (res.summaryRes?.status === 401 ? res.summaryRes : res.loadRes);
      break;
    }

    const isFreeTier = tier === 'FREE';
    const summaryParsed = res.summaryRes?.ok
      ? parseQuotaSummaryResponse(res.summaryRes.data, { isFree: isFreeTier })
      : { valid: false, stale: true, buckets: [], families: new Set() };
    const validationCollected = { validationRequired, validationUrl, reasonMessage: validationMessage };
    mergeCloudCodeValidation(validationCollected, { response: res.modelsRes });
    mergeCloudCodeValidation(validationCollected, { response: res.summaryRes });
    const summaryDenied = res.summaryRes?.status === 403 ? classifyCloudCodeForbidden(res.summaryRes) : null;
    validationRequired = validationCollected.validationRequired;
    validationUrl = validationCollected.validationUrl;
    validationMessage = validationCollected.reasonMessage;

    audit('antigravity_quota_probe', {
      stage: res.summaryRes ? 'quota_summary' : (res.modelsRes ? 'fetch_models' : 'load_code_assist'),
      loadStatus: Number(res.loadRes?.status) || 0,
      modelsStatus: Number(res.modelsRes?.status) || 0,
      ...(res.summaryRes ? { summaryStatus: Number(res.summaryRes?.status) || 0 } : {}),
      validationRequired,
      hasVerificationUrl: Boolean(validationUrl),
      ...(validationUrl ? { hostname: extractSafeHostname(validationUrl) } : {}),
      reason: validationRequired
        ? 'VALIDATION_REQUIRED'
        : (res.modelsDenied?.reason || summaryDenied?.reason || ((res.summaryRes?.ok || res.modelsRes?.ok) ? 'OK' : 'PERMISSION_DENIED')),
    });

    if (res.modelsDenied?.explicit) {
      isForbidden = true;
      if (res.modelsDenied.reason === 'VALIDATION_REQUIRED') validationRequired = true;
      summaryError = { status: 403, reason: res.modelsDenied.reason, message: res.modelsDenied.message };
      firstErrorRes = res.modelsRes;
      break;
    }

    if (res.modelsRes?.ok && res.modelsRes.data?.models && typeof res.modelsRes.data.models === 'object') {
      const normalized = normalizeCloudCodeQuotas(
        res.modelsRes.data.models,
        nowMs,
        res.summaryRes?.ok ? res.summaryRes.data : null,
        { isFree: isFreeTier },
      );
      if (normalized.length > 0 || idx === orderedEndpoints.length - 1) {
        chosenQuotas = normalized;
        quotaSummaryStale = summaryParsed.stale || Boolean(summaryDenied?.explicit);
        if (summaryDenied?.explicit) {
          summaryError = { status: 403, reason: summaryDenied.reason, message: summaryDenied.message };
          if (summaryDenied.reason === 'VALIDATION_REQUIRED') validationRequired = true;
        }
        isForbidden = validationRequired;
        break;
      }
    } else if (res.summaryRes?.ok && summaryParsed.buckets.length > 0) {
      chosenQuotas = normalizeCloudCodeQuotas({}, nowMs, res.summaryRes.data, { isFree: isFreeTier });
      quotaSummaryStale = false;
      isForbidden = validationRequired;
      break;
    } else if (summaryDenied?.explicit) {
      isForbidden = true;
      if (summaryDenied.reason === 'VALIDATION_REQUIRED') validationRequired = true;
      summaryError = { status: 403, reason: summaryDenied.reason, message: summaryDenied.message };
      firstErrorRes = res.summaryRes;
      break;
    } else {
      const candidateErr = res.modelsRes?.status ? res.modelsRes : (res.summaryRes?.status ? res.summaryRes : res.loadRes);
      if (!firstErrorRes) firstErrorRes = candidateErr;
      const errStatus = Number(res.fastFailStatus || candidateErr?.status || 0);
      // C7 fast-fail: definitive business HTTP statuses (400/401/403/404) must return immediately
      // instead of falling back to secondary cloudcode-pa.googleapis.com (saves ~8s TLS Reset wait).
      if (CLOUD_CODE_FAST_FAIL_HTTP_STATUSES.has(errStatus)) {
        break;
      }
    }
    }
  } finally {
    if (ownsAgent && effectiveAgent) {
      try { effectiveAgent.destroy(); } catch {}
    }
  }

  const hasQuotaResult = Array.isArray(chosenQuotas);
  const emptyWithValidation = validationRequired && (!chosenQuotas || chosenQuotas.length === 0);
  if (!hasQuotaResult || emptyWithValidation) {
    const isValidationErr = validationRequired || summaryError?.reason === 'VALIDATION_REQUIRED';
    const err = failHttp(
      'QUOTA_FETCH_FAILED',
      isValidationErr
        ? 'Antigravity 账号需要完成验证（Verify）后才能继续使用。'
        : `Antigravity 配额查询失败 (${firstErrorRes?.status || 'network'})。`,
      firstErrorRes,
    );
    err.isForbidden = isForbidden || isValidationErr;
    err.isNetworkError = !err.status && !isValidationErr;
    if (isValidationErr) {
      err.reason = 'VALIDATION_REQUIRED';
      err.validationRequired = true;
      err.validationUrl = validationUrl || null;
      err.validationMessage = validationMessage || null;
      if (!err.status) err.status = 403;
    } else if (summaryError?.reason) {
      err.reason = summaryError.reason;
    }
    throw err;
  }

  // Never swallow blocking VALIDATION_REQUIRED even when fetchAvailableModels returned non-empty models
  // (e.g., loadCodeAssist HTTP 200 with ineligibleTiers[reasonCode=VALIDATION_REQUIRED]).
  return {
    projectId,
    plan: tier,
    credits,
    quotas: chosenQuotas || [],
    modelQuotas: [],
    quotaSummaryStale,
    summaryError,
    isForbidden: isForbidden || validationRequired,
    validationRequired: Boolean(validationRequired),
    validationUrl: validationRequired ? (validationUrl || null) : null,
    validationMessage: validationRequired ? (validationMessage || null) : null,
  };
}

export function createOAuthAccountFlowManager({
  openExternal = async () => {},
  openOAuthWindow = null,
  openWebLoginWindow = null,
  proxyUrlProvider = () => null,
  environmentModeProvider = () => 'safe_tunnel',
  exitGeoProvider = () => null,
  exitRouteResolver = null,
  recordExitTransport = null,
  resolveOAuthProfile = null,
  verifyProfileRootDir = null,
  onAccountAuthorized = async () => null,
  onAudit = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const flows = new Map();

  function isOwnedTempVerifyDir(dir) {
    if (typeof dir !== 'string' || !dir.trim()) return false;
    const resolved = path.resolve(dir.trim());
    if (!VERIFY_PROFILE_KEY_PATTERN.test(path.basename(resolved))) return false;
    if (typeof verifyProfileRootDir === 'string' && verifyProfileRootDir.trim()) {
      const rootResolved = path.resolve(verifyProfileRootDir.trim());
      if (!resolved.startsWith(rootResolved + path.sep)) return false;
    }
    return true;
  }

  function cleanupTempVerifyProfile(flow) {
    if (!flow || !flow.ownsTempVerifyProfile || flow.profileBound || flow.tempProfileCleaned) return;
    const targetDir = flow.verifyProfileDir;
    flow.tempProfileCleaned = true;
    if (!isOwnedTempVerifyDir(targetDir)) return;
    try {
      fsSync.rmSync(targetDir, { recursive: true, force: true });
    } catch {
      const retry = setTimeout(() => {
        try { fsSync.rmSync(targetDir, { recursive: true, force: true }); } catch {}
      }, 800);
      retry.unref?.();
    }
  }

  async function launchOAuthBrowser(flow, { url, title, allowedLoopbackOrigins = [] }) {
    if (typeof openOAuthWindow === 'function') {
      const handle = await openOAuthWindow({
        appId: flow.appId,
        alias: flow.alias,
        url,
        title,
        allowedLoopbackOrigins,
        allowSystemFallback: false,
        ...(flow.proxyUrl ? { proxyUrl: flow.proxyUrl } : {}),
        ...(flow.exitGeo ? { exitGeo: flow.exitGeo } : {}),
        ...(flow.verifyProfileDir ? { persistentUserDataDir: flow.verifyProfileDir } : {}),
        onClosed: () => {
          if (flow.status === 'pending' && !flow.completing) {
            flow.status = 'cancelled';
            flow.error = '已关闭授权浏览器窗口。';
            closeFlowHandles(flow);
          }
        },
      });
      flow.browserName = handle?.browser || null;
      flow.browserFallback = Boolean(handle?.fallback);
      flow.disposeWindow = handle?.close || null;
      return;
    }
    if (isTunnelEnvironmentMode(environmentModeProvider())) {
      throw fail('AUTH_BROWSER_OPEN_FAILED', '隔离授权浏览器尚未就绪，已阻止降级系统默认浏览器。');
    }
    flow.browserName = 'system';
    flow.browserFallback = true;
    await openExternal(url);
  }

  function effectiveProxyUrl(flow = null) {
    return isTunnelEnvironmentMode(environmentModeProvider())
      ? (flow?.proxyUrl ?? proxyUrlProvider())
      : null;
  }

  function effectiveAllowDirect() {
    return !isTunnelEnvironmentMode(environmentModeProvider());
  }

  function effectiveExitGeo(flow = null) {
    if (effectiveAllowDirect()) return null;
    if (flow?.exitGeo) return flow.exitGeo;
    try {
      return exitGeoProvider?.() || null;
    } catch {
      return null;
    }
  }

  function reportFlowTransport(flow, { ok = true, error = null } = {}) {
    if (typeof recordExitTransport !== 'function' || !flow?.activeAllocationId || effectiveAllowDirect()) return;
    try {
      recordExitTransport(flow.activeAllocationId, { ok, error });
    } catch {}
  }

  function sanitizeFlow(flow) {
    return Object.freeze({
      flowId: flow.flowId,
      appId: flow.appId,
      alias: flow.alias,
      mode: flow.mode,
      status: flow.status,
      authUrl: flow.authUrl || null,
      userCode: flow.userCode || null,
      verificationUri: flow.verificationUri || null,
      browserName: flow.browserName || null,
      browserFallback: Boolean(flow.browserFallback),
      expiresAt: flow.expiresAt,
      error: flow.error || null,
      account: flow.account || null,
    });
  }

  function closeFlowHandles(flow) {
    if (flow.expiryTimer) {
      clearTimeout(flow.expiryTimer);
      flow.expiryTimer = null;
    }
    if (flow.pollTimer) {
      clearTimeout(flow.pollTimer);
      flow.pollTimer = null;
    }
    if (flow.server) {
      try { flow.server.closeAllConnections?.(); } catch {}
      try { flow.server.close(); } catch {}
      flow.server = null;
    }
    if (typeof flow.disposeWindow === 'function') {
      try { flow.disposeWindow(); } catch {}
      flow.disposeWindow = null;
    }
    flow.focusWindowHandle = null;
    flow.captureNowHandle = null;
    cleanupTempVerifyProfile(flow);
  }

  async function completeGoogleAuthorization(flow, code) {
    if (flow.status !== 'pending' || flow.completing) return;
    flow.completing = true;
    try {
      const proxyUrl = effectiveProxyUrl(flow);
      const allowDirect = effectiveAllowDirect();
      const exitGeo = effectiveExitGeo(flow);
      const isGeminiCli = flow.appId === 'gemini-cli';
      const tokens = isGeminiCli
        ? await exchangeGeminiCliCode({
          code,
          redirectUri: flow.redirectUri,
          codeVerifier: flow.codeVerifier,
          proxyUrl,
          allowDirect,
          exitGeo,
          fetchImpl,
        })
        : await exchangeAntigravityCode({
          code,
          redirectUri: flow.redirectUri,
          proxyUrl,
          allowDirect,
          exitGeo,
          fetchImpl,
        });
      const userInfo = await fetchGoogleUserInfo({ accessToken: tokens.accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl }).catch(() => null);
      let quotaMeta = null;
      let quotaErr = null;
      try {
        quotaMeta = await fetchAntigravityQuota({ accessToken: tokens.accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl, onAudit });
      } catch (err) {
        quotaErr = err;
      }
      const needsVerify = Boolean(
        quotaMeta?.validationRequired
        || quotaErr?.validationRequired
        || quotaErr?.reason === 'VALIDATION_REQUIRED',
      );
      const verifyUrl = needsVerify
        ? sanitizeVerificationUrl(quotaMeta?.validationUrl || quotaErr?.validationUrl)
        : null;
      if (needsVerify) {
        try {
          onAudit?.('account_verification_detected', {
            stage: 'oauth_complete',
            reason: 'VALIDATION_REQUIRED',
            validationRequired: true,
            hasVerificationUrl: Boolean(verifyUrl),
            ...(verifyUrl ? { hostname: extractSafeHostname(verifyUrl) } : {}),
          });
        } catch {}
      }

      const account = await onAccountAuthorized({
        appId: flow.appId,
        alias: flow.alias,
        email: userInfo?.email || null,
        label: userInfo?.email || userInfo?.name || flow.alias,
        plan: quotaMeta?.plan || 'FREE',
        oauthToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        idToken: tokens.idToken,
        tokenExpiry: tokens.expiry,
        projectId: quotaMeta?.projectId || null,
        credits: quotaMeta?.credits || [],
        quotas: quotaMeta?.quotas || [],
        modelQuotas: quotaMeta?.modelQuotas || [],
        quotaState: needsVerify ? 'refresh_failed' : ((quotaMeta?.quotas?.length || quotaMeta?.modelQuotas?.length) ? 'synced' : 'local_detected'),
        ...(needsVerify ? {
          status: 'verification_required',
          verificationUrl: verifyUrl,
          lastError: `${isGeminiCli ? 'Gemini CLI' : 'Antigravity'} 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验`,
        } : {}),
        ...(flow.verifyProfileKey ? { verifyProfileKey: flow.verifyProfileKey } : {}),
        ...(flow.boundAllocationId ? { boundAllocationId: flow.boundAllocationId } : {}),
        source: 'oauth',
        extraMeta: isGeminiCli
          ? { clientId: GEMINI_CLI_OAUTH_CLIENT_ID, clientSecret: GEMINI_CLI_OAUTH_CLIENT_SECRET }
          : undefined,
      });
      reportFlowTransport(flow, { ok: true });
      flow.profileBound = true;
      if (flow.verifyProfileDir) {
        writeProfileGoogleWebSessionState(flow.verifyProfileDir);
      }
      flow.status = 'completed';
      flow.account = account;
      flow.error = null;
    } catch (err) {
      reportFlowTransport(flow, { ok: false, error: err });
      flow.status = 'failed';
      flow.error = err?.message || 'Google OAuth 授权完成失败。';
    } finally {
      flow.completing = false;
      closeFlowHandles(flow);
    }
  }

  async function completeCodexAuthorization(flow, code) {
    if (flow.status !== 'pending' || flow.completing) return;
    flow.completing = true;
    try {
      const proxyUrl = effectiveProxyUrl(flow);
      const allowDirect = effectiveAllowDirect();
      const exitGeo = effectiveExitGeo(flow);
      const tokens = await exchangeCodexCode({
        code,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
        proxyUrl,
        allowDirect,
        exitGeo,
        fetchImpl,
      });
      const idPayload = decodeJwtPayloadSafe(tokens.idToken) || {};
      const authClaim = idPayload['https://api.openai.com/auth'] || {};
      const email = typeof idPayload.email === 'string' ? idPayload.email : null;
      const plan = authClaim.chatgpt_plan_type || idPayload.chatgpt_plan_type || null;
      const accountId = authClaim.chatgpt_account_id || null;

      const account = await onAccountAuthorized({
        appId: flow.appId,
        alias: flow.alias,
        email,
        label: email || flow.alias,
        plan: plan ? String(plan) : null,
        oauthToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        idToken: tokens.idToken,
        tokenExpiry: tokens.expiry,
        quotaState: 'local_detected',
        ...(flow.boundAllocationId ? { boundAllocationId: flow.boundAllocationId } : {}),
        source: 'oauth',
        extraMeta: accountId ? { accountId } : {},
      });
      reportFlowTransport(flow, { ok: true });
      flow.status = 'completed';
      flow.account = account;
      flow.error = null;
    } catch (err) {
      reportFlowTransport(flow, { ok: false, error: err });
      flow.status = 'failed';
      flow.error = err?.message || 'Codex OpenAI OAuth 授权失败。';
    } finally {
      flow.completing = false;
      closeFlowHandles(flow);
    }
  }

  async function start({ appId, alias = 'main', accountId = null, allocationId = null }) {
    const flowId = crypto.randomBytes(12).toString('hex');
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const resolvedRoute = typeof exitRouteResolver === 'function'
      ? await Promise.resolve(exitRouteResolver({ appId, alias, accountId, allocationId }))
      : null;
    const flowExitProps = {
      proxyUrl: resolvedRoute?.proxyUrl ?? null,
      exitGeo: resolvedRoute?.exitGeo ?? null,
      boundAllocationId: resolvedRoute?.boundAllocationId ?? null,
      activeAllocationId: resolvedRoute?.activeAllocationId ?? null,
    };

    if (appId === 'antigravity' || appId === 'gemini-cli') {
      const stateToken = crypto.randomBytes(16).toString('hex');
      const codeVerifier = appId === 'gemini-cli' ? crypto.randomBytes(32).toString('base64url') : null;
      const codeChallenge = codeVerifier ? crypto.createHash('sha256').update(codeVerifier).digest('base64url') : null;
      let resolvedProfile = null;
      if (typeof resolveOAuthProfile === 'function') {
        try {
          resolvedProfile = resolveOAuthProfile({ appId, alias }) || null;
        } catch {
          resolvedProfile = null;
        }
      }
      if (!resolvedProfile && typeof verifyProfileRootDir === 'string' && verifyProfileRootDir.trim()) {
        const key = crypto.randomBytes(12).toString('hex');
        resolvedProfile = {
          key,
          dir: path.join(verifyProfileRootDir.trim(), key),
          isExistingAccount: false,
        };
      }
      const verifyProfileKey = typeof resolvedProfile?.key === 'string' && VERIFY_PROFILE_KEY_PATTERN.test(resolvedProfile.key)
        ? resolvedProfile.key
        : null;
      const verifyProfileDir = typeof resolvedProfile?.dir === 'string' && resolvedProfile.dir.trim()
        ? resolvedProfile.dir.trim()
        : null;
      const flow = {
        ...flowExitProps,
        flowId,
        appId,
        alias,
        mode: 'browser',
        status: 'pending',
        stateToken,
        codeVerifier,
        redirectUri: null,
        authUrl: null,
        expiresAt,
        error: null,
        account: null,
        server: null,
        expiryTimer: null,
        pollTimer: null,
        completing: false,
        verifyProfileKey,
        verifyProfileDir,
        ownsTempVerifyProfile: Boolean(verifyProfileDir && !resolvedProfile?.isExistingAccount),
        profileBound: false,
        tempProfileCleaned: false,
      };

      const callbackPath = appId === 'gemini-cli' ? '/oauth2callback' : '/oauth-callback';
      await new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
          try {
            const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
            if (reqUrl.pathname !== callbackPath && reqUrl.pathname !== '/oauth-callback') {
              res.writeHead(404).end();
              return;
            }
            const errParam = reqUrl.searchParams.get('error');
            const code = reqUrl.searchParams.get('code');
            const returnedState = reqUrl.searchParams.get('state');
            if (errParam) {
              flow.status = 'failed';
              flow.error = `Google 授权未完成: ${errParam}`;
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<html><body><h2>授权已取消或失败</h2><p>请返回定途客户端重试。</p></body></html>');
              closeFlowHandles(flow);
              return;
            }
            if (!code || returnedState !== flow.stateToken) {
              res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<html><body><h2>授权回调参数无效</h2></body></html>');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>授权成功</h2><p>凭据已加密保存至定途工作台，您可以关闭此页面返回客户端。</p></body></html>');
            void completeGoogleAuthorization(flow, code);
          } catch {
            res.writeHead(500).end();
          }
        });
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          flow.server = server;
          flow.redirectUri = `http://127.0.0.1:${addr.port}${callbackPath}`;
          const urlObj = new URL(GOOGLE_AUTH_URL);
          urlObj.searchParams.set('client_id', appId === 'gemini-cli' ? GEMINI_CLI_OAUTH_CLIENT_ID : ANTIGRAVITY_OAUTH_CLIENT_ID);
          urlObj.searchParams.set('redirect_uri', flow.redirectUri);
          urlObj.searchParams.set('response_type', 'code');
          urlObj.searchParams.set('scope', (appId === 'gemini-cli' ? GEMINI_CLI_SCOPES : ANTIGRAVITY_SCOPES).join(' '));
          urlObj.searchParams.set('access_type', 'offline');
          urlObj.searchParams.set('prompt', 'consent');
          urlObj.searchParams.set('include_granted_scopes', 'true');
          urlObj.searchParams.set('state', flow.stateToken);
          if (codeChallenge) {
            urlObj.searchParams.set('code_challenge', codeChallenge);
            urlObj.searchParams.set('code_challenge_method', 'S256');
          }
          flow.authUrl = urlObj.toString();
          resolve();
        });
      });

      flow.expiryTimer = setTimeout(() => {
        if (flow.status === 'pending') {
          flow.status = 'expired';
          flow.error = 'OAuth 授权已超时，请重新发起。';
          closeFlowHandles(flow);
        }
      }, 5 * 60_000);
      flow.expiryTimer.unref?.();
      flows.set(flowId, flow);

      try {
        await launchOAuthBrowser(flow, {
          url: flow.authUrl,
          title: appId === 'gemini-cli' ? 'Gemini CLI OAuth 授权' : 'Antigravity OAuth 授权',
          allowedLoopbackOrigins: flow.redirectUri ? [new URL(flow.redirectUri).origin] : [],
        });
      } catch {}
      return sanitizeFlow(flow);
    }

    if (appId === 'codex' || appId === 'codex-desktop') {
      const stateToken = crypto.randomBytes(16).toString('hex');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      const flow = {
        ...flowExitProps,
        flowId,
        appId,
        alias,
        mode: 'browser',
        status: 'pending',
        stateToken,
        codeVerifier,
        redirectUri: null,
        authUrl: null,
        expiresAt,
        error: null,
        account: null,
        server: null,
        expiryTimer: null,
        pollTimer: null,
        completing: false,
      };

      const startLoopback = port => new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
          try {
            const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
            if (reqUrl.pathname !== '/auth/callback') {
              res.writeHead(404).end();
              return;
            }
            const errParam = reqUrl.searchParams.get('error');
            const code = reqUrl.searchParams.get('code');
            const returnedState = reqUrl.searchParams.get('state');
            if (errParam) {
              flow.status = 'failed';
              flow.error = `OpenAI 授权未完成: ${errParam}`;
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<html><body><h2>授权已取消或失败</h2></body></html>');
              closeFlowHandles(flow);
              return;
            }
            if (!code || returnedState !== flow.stateToken) {
              res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<html><body><h2>授权回调参数无效</h2></body></html>');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Codex 授权成功</h2><p>您可以关闭此页面返回定途客户端。</p></body></html>');
            void completeCodexAuthorization(flow, code);
          } catch {
            res.writeHead(500).end();
          }
        });
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          flow.server = server;
          flow.redirectUri = `http://localhost:${addr.port}/auth/callback`;
          const urlObj = new URL(CODEX_AUTH_URL);
          urlObj.searchParams.set('response_type', 'code');
          urlObj.searchParams.set('client_id', CODEX_OAUTH_CLIENT_ID);
          urlObj.searchParams.set('redirect_uri', flow.redirectUri);
          urlObj.searchParams.set('scope', 'openid profile email offline_access');
          urlObj.searchParams.set('code_challenge', codeChallenge);
          urlObj.searchParams.set('code_challenge_method', 'S256');
          urlObj.searchParams.set('id_token_add_organizations', 'true');
          urlObj.searchParams.set('codex_cli_simplified_flow', 'true');
          urlObj.searchParams.set('state', flow.stateToken);
          flow.authUrl = urlObj.toString();
          resolve();
        });
      });

      try {
        await startLoopback(1455);
      } catch {
        await startLoopback(0);
      }

      flow.expiryTimer = setTimeout(() => {
        if (flow.status === 'pending') {
          flow.status = 'expired';
          flow.error = 'Codex OAuth 授权已超时，请重新发起。';
          closeFlowHandles(flow);
        }
      }, 5 * 60_000);
      flow.expiryTimer.unref?.();
      flows.set(flowId, flow);

      try {
        const loopbackOrigins = [];
        if (flow.redirectUri) {
          const orig = new URL(flow.redirectUri).origin;
          loopbackOrigins.push(orig, orig.replace('localhost', '127.0.0.1'));
        }
        await launchOAuthBrowser(flow, {
          url: flow.authUrl,
          title: 'Codex OAuth 授权',
          allowedLoopbackOrigins: loopbackOrigins,
        });
      } catch {}
      return sanitizeFlow(flow);
    }

    if (appId === 'copilot') {
      const flowStub = flowExitProps;
      const proxyUrl = effectiveProxyUrl(flowStub);
      const allowDirect = effectiveAllowDirect();
      const exitGeo = effectiveExitGeo(flowStub);
      const form = new URLSearchParams({
        client_id: COPILOT_VSCODE_CLIENT_ID,
        scope: 'read:user',
      });
      const devRes = await httpRequestWithProxy({
        url: GITHUB_DEVICE_CODE_URL,
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': GITHUB_COPILOT_USER_AGENT,
        },
        body: form.toString(),
        proxyUrl,
        allowDirect,
        exitGeo,
        fetchImpl,
      });
      if (!devRes.ok || !devRes.data?.device_code || !devRes.data?.user_code) {
        if (!devRes.ok) reportFlowTransport(flowStub, { ok: false, error: Object.assign(new Error('github device_code failed'), { status: devRes.status || 0, isProxyTransport: !devRes.status }) });
        throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', '无法向 GitHub 申请设备授权码，请检查网络环境。');
      }

      const intervalMs = Math.max(5000, (Number(devRes.data.interval) || 5) * 1000);
      const expiresSec = Number(devRes.data.expires_in) || 600;
      const flow = {
        ...flowExitProps,
        flowId,
        appId,
        alias,
        mode: 'device_code',
        status: 'pending',
        deviceCode: devRes.data.device_code,
        userCode: devRes.data.user_code,
        verificationUri: devRes.data.verification_uri || 'https://github.com/login/device',
        authUrl: devRes.data.verification_uri || 'https://github.com/login/device',
        expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
        error: null,
        account: null,
        server: null,
        expiryTimer: null,
        pollTimer: null,
      };
      flows.set(flowId, flow);

      const pollOnce = async () => {
        if (flow.status !== 'pending') return;
        try {
          const tokForm = new URLSearchParams({
            client_id: COPILOT_VSCODE_CLIENT_ID,
            device_code: flow.deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          });
          const tokRes = await httpRequestWithProxy({
            url: GITHUB_OAUTH_TOKEN_URL,
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': GITHUB_COPILOT_USER_AGENT,
            },
            body: tokForm.toString(),
            proxyUrl: effectiveProxyUrl(flow),
            allowDirect: effectiveAllowDirect(),
            exitGeo: effectiveExitGeo(flow),
            fetchImpl,
          });
          if (flow.status !== 'pending') return;
          if (tokRes.data?.access_token) {
            const accessToken = tokRes.data.access_token;
            const curProxy = effectiveProxyUrl(flow);
            const curAllowDirect = effectiveAllowDirect();
            const curExitGeo = effectiveExitGeo(flow);
            const userRes = await httpRequestWithProxy({
              url: GITHUB_USER_URL,
              method: 'GET',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': GITHUB_COPILOT_USER_AGENT,
              },
              proxyUrl: curProxy,
              allowDirect: curAllowDirect,
              exitGeo: curExitGeo,
              fetchImpl,
            }).catch(() => null);
            const quotaMeta = await fetchCopilotQuota({ accessToken, proxyUrl: curProxy, allowDirect: curAllowDirect, exitGeo: curExitGeo, fetchImpl }).catch(() => null);
            const login = userRes?.data?.login || flow.alias;
            const email = userRes?.data?.email || null;
            const account = await onAccountAuthorized({
              appId: 'copilot',
              alias: flow.alias,
              label: login,
              email,
              plan: quotaMeta?.plan || 'GitHub',
              oauthToken: accessToken,
              quotas: quotaMeta?.quotas || [],
              quotaState: quotaMeta?.quotas?.length ? 'synced' : 'local_detected',
              ...(flow.boundAllocationId ? { boundAllocationId: flow.boundAllocationId } : {}),
              source: 'oauth',
            });
            reportFlowTransport(flow, { ok: true });
            flow.status = 'completed';
            flow.account = account;
            closeFlowHandles(flow);
            return;
          }
          if (tokRes.data?.error === 'expired_token' || tokRes.data?.error === 'access_denied') {
            flow.status = 'failed';
            flow.error = tokRes.data.error === 'access_denied' ? '已拒绝 GitHub 授权。' : '设备授权码已过期。';
            closeFlowHandles(flow);
            return;
          }
        } catch {}
        if (flow.status === 'pending') {
          flow.pollTimer = setTimeout(pollOnce, intervalMs);
          flow.pollTimer.unref?.();
        }
      };

      flow.expiryTimer = setTimeout(() => {
        if (flow.status === 'pending') {
          flow.status = 'expired';
          flow.error = 'GitHub 设备授权已超时，请重新发起。';
          closeFlowHandles(flow);
        }
      }, expiresSec * 1000);
      flow.expiryTimer.unref?.();
      flow.pollTimer = setTimeout(pollOnce, intervalMs);
      flow.pollTimer.unref?.();

      try {
        await launchOAuthBrowser(flow, {
          url: flow.verificationUri,
          title: `GitHub Copilot 授权（验证码：${flow.userCode}）`,
          allowedLoopbackOrigins: [],
        });
      } catch {}
      return sanitizeFlow(flow);
    }

    if (appId === 'kiro') {
      const flowStub = flowExitProps;
      const proxyUrl = effectiveProxyUrl(flowStub);
      const allowDirect = effectiveAllowDirect();
      const exitGeo = effectiveExitGeo(flowStub);
      const oidcBase = `https://oidc.${KIRO_DEFAULT_REGION}.amazonaws.com`;
      const regRes = await httpRequestWithProxy({
        url: `${oidcBase}/client/register`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIRO_CLIENT_USER_AGENT },
        body: {
          clientName: 'Dingtu Workbench',
          clientType: 'public',
          scopes: [
            'codewhisperer:completions',
            'codewhisperer:analysis',
            'codewhisperer:conversations',
            'codewhisperer:transformations',
            'codewhisperer:taskassist',
          ],
        },
        proxyUrl,
        allowDirect,
        exitGeo,
        fetchImpl,
      });
      if (!regRes.ok || !regRes.data?.clientId || !regRes.data?.clientSecret) {
        throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', 'AWS Builder ID 客户端注册失败，请检查网络环境。');
      }
      const { clientId, clientSecret } = regRes.data;
      const devRes = await httpRequestWithProxy({
        url: `${oidcBase}/device_authorization`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIRO_CLIENT_USER_AGENT },
        body: { clientId, clientSecret, startUrl: KIRO_START_URL },
        proxyUrl,
        allowDirect,
        exitGeo,
        fetchImpl,
      });
      if (!devRes.ok || !devRes.data?.deviceCode || !devRes.data?.userCode) {
        throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', 'Kiro AWS Builder ID 设备码申请失败。');
      }

      const intervalMs = Math.max(3000, (Number(devRes.data.interval) || 5) * 1000);
      const expiresSec = Number(devRes.data.expiresIn) || 600;
      const verifyUrl = devRes.data.verificationUriComplete || devRes.data.verificationUri || KIRO_START_URL;
      const flow = {
        ...flowExitProps,
        flowId,
        appId: 'kiro',
        alias,
        mode: 'device_code',
        status: 'pending',
        deviceCode: devRes.data.deviceCode,
        clientId,
        clientSecret,
        userCode: devRes.data.userCode,
        verificationUri: verifyUrl,
        authUrl: verifyUrl,
        expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
        error: null,
        account: null,
        server: null,
        expiryTimer: null,
        pollTimer: null,
      };
      flows.set(flowId, flow);

      const pollOnce = async () => {
        if (flow.status !== 'pending') return;
        try {
          const tokRes = await httpRequestWithProxy({
            url: `${oidcBase}/token`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIRO_CLIENT_USER_AGENT },
            body: {
              clientId: flow.clientId,
              clientSecret: flow.clientSecret,
              deviceCode: flow.deviceCode,
              grantType: 'urn:ietf:params:oauth:grant-type:device_code',
            },
            proxyUrl: effectiveProxyUrl(flow),
            allowDirect: effectiveAllowDirect(),
            exitGeo: effectiveExitGeo(flow),
            fetchImpl,
          });
          if (flow.status !== 'pending') return;
          if (tokRes.ok && tokRes.data?.accessToken) {
            const expiresIn = Number(tokRes.data.expiresIn) || 3600;
            const expiryIso = new Date(Date.now() + expiresIn * 1000).toISOString();
            const account = await onAccountAuthorized({
              appId: 'kiro',
              alias: flow.alias,
              label: `Kiro Builder ID (${flow.alias})`,
              email: null,
              plan: 'Builder ID',
              oauthToken: tokRes.data.accessToken,
              refreshToken: tokRes.data.refreshToken || null,
              tokenExpiry: expiryIso,
              quotaState: 'local_detected',
              ...(flow.boundAllocationId ? { boundAllocationId: flow.boundAllocationId } : {}),
              source: 'oauth',
              extraMeta: {
                authMethod: 'IdC',
                region: KIRO_DEFAULT_REGION,
                startUrl: KIRO_START_URL,
                clientId: flow.clientId,
                clientSecret: flow.clientSecret,
              },
            });
            flow.status = 'completed';
            flow.account = account;
            closeFlowHandles(flow);
            return;
          }
          if (tokRes.data?.error === 'expired_token' || tokRes.data?.error === 'access_denied') {
            flow.status = 'failed';
            flow.error = tokRes.data.error === 'access_denied' ? '已拒绝 AWS Builder ID 授权。' : '设备授权码已过期。';
            closeFlowHandles(flow);
            return;
          }
        } catch {}
        if (flow.status === 'pending') {
          flow.pollTimer = setTimeout(pollOnce, intervalMs);
          flow.pollTimer.unref?.();
        }
      };

      flow.expiryTimer = setTimeout(() => {
        if (flow.status === 'pending') {
          flow.status = 'expired';
          flow.error = 'Kiro 设备授权已超时，请重新发起。';
          closeFlowHandles(flow);
        }
      }, expiresSec * 1000);
      flow.expiryTimer.unref?.();
      flow.pollTimer = setTimeout(pollOnce, intervalMs);
      flow.pollTimer.unref?.();

      try {
        await launchOAuthBrowser(flow, {
          url: verifyUrl,
          title: `Kiro AWS Builder ID 授权（验证码：${flow.userCode}）`,
          allowedLoopbackOrigins: [],
        });
      } catch {}
      return sanitizeFlow(flow);
    }

    const webSpec = WEB_LOGIN_TARGETS[appId];
    if (webSpec && typeof openWebLoginWindow === 'function') {
      const flow = {
        ...flowExitProps,
        flowId,
        appId,
        alias,
        mode: 'web_window',
        status: 'pending',
        authUrl: webSpec.url,
        verificationUri: webSpec.url,
        expiresAt,
        error: null,
        account: null,
        server: null,
        expiryTimer: null,
        pollTimer: null,
        disposeWindow: null,
        focusWindowHandle: null,
        captureNowHandle: null,
      };
      flows.set(flowId, flow);

      flow.expiryTimer = setTimeout(() => {
        if (flow.status === 'pending') {
          flow.status = 'expired';
          flow.error = '内置登录窗口已超时，请重试。';
          closeFlowHandles(flow);
        }
      }, 5 * 60_000);
      flow.expiryTimer.unref?.();

      try {
        const handle = await openWebLoginWindow({
          appId,
          alias,
          url: webSpec.url,
          origins: webSpec.origins,
          cookieNames: webSpec.cookieNames,
          ...(flow.proxyUrl ? { proxyUrl: flow.proxyUrl } : {}),
          ...(flow.exitGeo ? { exitGeo: flow.exitGeo } : {}),
          onCaptured: async captured => {
            if (flow.status !== 'pending') return;
            try {
              const cookieValue = captured?.cookieValue || '';
              const email = captured?.email || null;
              const viewerId = normalizeMetaMuseViewerId(captured?.viewerId ?? captured?.extraMeta?.viewerId ?? null);
              const capturedCookies = Array.isArray(captured?.capturedCookies)
                ? captured.capturedCookies
                : (Array.isArray(captured?.extraMeta?.capturedCookies) ? captured.extraMeta.capturedCookies : null);
              const localStorageSeed = sanitizeStorageSeedObject(
                captured?.localStorageSeed || captured?.extraMeta?.localStorageSeed || null,
              );
              const authSource = typeof captured?.authSource === 'string' && captured.authSource.trim()
                ? captured.authSource.trim()
                : (typeof captured?.extraMeta?.authSource === 'string' ? captured.extraMeta.authSource.trim() : 'cookie');
              const museParsed = appId === 'metamuse' && captured?.usageData ? extractMetaMuseQuotas(captured.usageData) : null;
              const resolvedPlan = captured?.plan || museParsed?.plan || null;
              const fallbackLabel = viewerId
                ? `${webSpec.labelPrefix} · ID ${viewerId}`
                : `${webSpec.labelPrefix} (${flow.alias})`;
              const account = await onAccountAuthorized({
                appId,
                alias: flow.alias,
                email,
                label: email || captured?.label || fallbackLabel,
                plan: resolvedPlan,
                usageData: captured?.usageData || null,
                oauthToken: appId === 'cursor' && cookieValue.includes('%3A%3A')
                  ? decodeURIComponent(cookieValue).split('::').slice(1).join('::') || null
                  : (captured?.accessToken || null),
                refreshToken: captured?.refreshToken || null,
                quotaState: (captured?.usageData && (!museParsed || museParsed.quotas.length)) ? 'synced' : (appId === 'metamuse' ? 'container_ready' : 'local_detected'),
                ...(flow.boundAllocationId ? { boundAllocationId: flow.boundAllocationId } : {}),
                source: 'oauth',
                extraMeta: {
                  sessionCookie: cookieValue || null,
                  cookieName: captured?.cookieName || (cookieValue ? webSpec.cookieNames[0] : null),
                  ...(captured?.extraMeta || {}),
                  ...(viewerId ? { viewerId } : {}),
                  ...(capturedCookies && capturedCookies.length ? { capturedCookies } : {}),
                  ...(localStorageSeed ? { localStorageSeed } : {}),
                  authSource,
                },
              });
              flow.status = 'completed';
              flow.account = account;
              flow.error = null;
            } catch (err) {
              flow.status = 'failed';
              flow.error = err?.message || '网页会话凭据保存失败。';
            } finally {
              closeFlowHandles(flow);
            }
          },
          onClosed: () => {
            if (flow.status === 'pending') {
              flow.status = 'cancelled';
              flow.error = '已关闭官方登录窗口。';
              closeFlowHandles(flow);
            }
          },
        });
        flow.disposeWindow = handle?.close || null;
        flow.focusWindowHandle = typeof handle?.focus === 'function' ? handle.focus : null;
        flow.captureNowHandle = typeof handle?.captureNow === 'function' ? handle.captureNow : null;
        if (flow.status !== 'pending') {
          closeFlowHandles(flow);
        }
      } catch (err) {
        if (flow.status === 'pending') {
          flow.status = 'failed';
          flow.error = err?.message || '无法打开内置登录窗口。';
        }
        closeFlowHandles(flow);
      }
      return sanitizeFlow(flow);
    }

    throw fail('OAUTH_FLOW_UNSUPPORTED', '该应用暂不支持网页 OAuth 一键登录，请使用 Token 导入、本机导入或官网登录。');
  }

  async function captureNow({ flowId }) {
    const flow = flows.get(flowId);
    if (!flow) throw fail('OAUTH_FLOW_NOT_FOUND', '授权会话不存在或已过期。');
    if (flow.status === 'completed' || flow.status === 'authorized') {
      return Object.freeze({ captured: true, message: null, status: sanitizeFlow(flow) });
    }
    if (flow.status !== 'pending' || typeof flow.captureNowHandle !== 'function') {
      throw fail('OAUTH_FLOW_UNSUPPORTED', '当前授权流程不支持手动触发捕获。');
    }
    const res = await flow.captureNowHandle();
    const captured = Boolean(res?.captured || flow.status === 'completed' || flow.status === 'authorized');
    return Object.freeze({
      captured,
      message: captured ? null : (typeof res?.message === 'string' && res.message.trim() ? res.message.trim() : '暂未检测到已登录会话凭据，请确认已在内置登录窗完成登录后重试。'),
      status: sanitizeFlow(flow),
    });
  }

  function focusWindow({ flowId }) {
    const flow = flows.get(flowId);
    if (!flow) throw fail('OAUTH_FLOW_NOT_FOUND', '授权会话不存在或已过期。');
    if (flow.status !== 'pending' || typeof flow.focusWindowHandle !== 'function') {
      return Object.freeze({ focused: false, status: sanitizeFlow(flow) });
    }
    let focused = false;
    try {
      focused = Boolean(flow.focusWindowHandle());
    } catch {
      focused = false;
    }
    return Object.freeze({ focused, status: sanitizeFlow(flow) });
  }

  async function submitCallback({ flowId, callbackUrl }) {
    const flow = flows.get(flowId);
    if (!flow) throw fail('OAUTH_FLOW_NOT_FOUND', '授权会话不存在或已结束。');
    if (!['antigravity', 'gemini-cli', 'codex', 'codex-desktop'].includes(flow.appId)) {
      throw fail('OAUTH_FLOW_UNSUPPORTED', '当前授权流程不需要手动提交回调地址。');
    }
    let code = '';
    const trimmed = String(callbackUrl || '').trim();
    if (!trimmed) throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', '请粘贴完整的回调 URL 或授权码。');
    if (/^https?:\/\//i.test(trimmed)) {
      let parsed;
      try { parsed = new URL(trimmed); } catch { throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', '回调 URL 格式无效。'); }
      code = parsed.searchParams.get('code') || '';
      const st = parsed.searchParams.get('state');
      if (st && st !== flow.stateToken) throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', '授权状态校验不匹配，请重新发起授权。');
    } else {
      code = trimmed;
    }
    if (!code) throw fail('OAUTH_TOKEN_EXCHANGE_FAILED', '回调中未找到有效的授权码 (code)。');
    if (flow.appId === 'codex' || flow.appId === 'codex-desktop') {
      await completeCodexAuthorization(flow, code);
    } else {
      await completeGoogleAuthorization(flow, code);
    }
    return sanitizeFlow(flow);
  }

  function status({ flowId }) {
    const flow = flows.get(flowId);
    if (!flow) throw fail('OAUTH_FLOW_NOT_FOUND', '授权会话不存在或已过期。');
    return sanitizeFlow(flow);
  }

  function cancel({ flowId }) {
    const flow = flows.get(flowId);
    if (!flow) return Object.freeze({ cancelled: false });
    if (flow.status === 'pending') {
      flow.status = 'cancelled';
      flow.error = '已取消 OAuth 授权。';
    }
    closeFlowHandles(flow);
    return Object.freeze({ cancelled: true, status: sanitizeFlow(flow) });
  }

  function cancelAll({ reason = '已取消 OAuth 授权。' } = {}) {
    let count = 0;
    const message = typeof reason === 'string' && reason.trim() ? reason.trim() : '已取消 OAuth 授权。';
    for (const flow of [...flows.values()]) {
      if (flow.status === 'pending') {
        flow.status = 'cancelled';
        flow.error = message;
        count += 1;
      }
      closeFlowHandles(flow);
    }
    return count;
  }

  function dispose() {
    cancelAll({ reason: '应用正在关闭，已取消 OAuth 授权。' });
    flows.clear();
  }

  return Object.freeze({
    start,
    submitCallback,
    status,
    captureNow,
    focusWindow,
    cancel,
    cancelAll,
    dispose,
  });
}
