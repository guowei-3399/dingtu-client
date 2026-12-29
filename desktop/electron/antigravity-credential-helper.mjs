import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWinHelperPath } from './win-helper-path.mjs';

export const ANTIGRAVITY_WINDOWS_TARGET = 'gemini:antigravity';
export const ANTIGRAVITY_WINDOWS_USERNAME = 'antigravity';
const MAX_WINDOWS_CREDENTIAL_BYTES = 5 * 512; // 2560 UTF-8 bytes
const isWindowsPlatform = value => value === 'win32' || value === 'windows';

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function cleanText(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function pauseSyncMs(ms) {
  try { Atomics.wait(sleepBuf, 0, 0, ms); } catch {}
}

function atomicWriteText(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (!lockCodes.has(err?.code) || attempt === 4) {
        if (lockCodes.has(err?.code)) {
          try {
            writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
            try { unlinkSync(tmp); } catch {}
            return;
          } catch {}
        }
        try { unlinkSync(tmp); } catch {}
        throw err;
      }
      pauseSyncMs(40 * (attempt + 1));
    }
  }
}

function formatExpiryIso(expiry) {
  if (typeof expiry === 'string' && expiry.trim() && Number.isFinite(Date.parse(expiry))) {
    return new Date(Date.parse(expiry)).toISOString();
  }
  if (typeof expiry === 'number' && Number.isFinite(expiry)) {
    const ms = expiry > 1e12 ? expiry : expiry * 1000;
    return new Date(ms).toISOString();
  }
  return new Date(Date.now() + 3600_000).toISOString();
}

export function buildAntigravityCredentialJson({
  accessToken = '',
  refreshToken = '',
  idToken = null,
  expiry = null,
  email = null,
  omitIdToken = false,
  enforceWinCap = true,
} = {}) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) {
    throw fail('CREDENTIAL_WRITE_FAILED', 'Antigravity 凭据缺少 refresh_token，无法写入本机。');
  }
  const cleanAccess = typeof accessToken === 'string' ? accessToken.trim() : '';
  const payload = {
    token: {
      access_token: cleanAccess,
      token_type: 'Bearer',
      refresh_token: cleanRefresh,
      expiry: formatExpiryIso(expiry),
    },
    auth_method: 'consumer',
  };
  const cleanEmail = cleanText(email || '', 160);
  if (cleanEmail && cleanEmail.includes('@')) {
    payload.id_token_email = cleanEmail;
  }
  if (!omitIdToken && typeof idToken === 'string' && idToken.trim()) {
    payload.id_token = idToken.trim();
  }
  let serialized = JSON.stringify(payload);
  if (enforceWinCap && Buffer.byteLength(serialized, 'utf8') > MAX_WINDOWS_CREDENTIAL_BYTES && payload.id_token) {
    // Drop optional heavy id_token JWT first (preserving ~35B id_token_email) to stay well under
    // Windows CredWriteW 2560-byte cap.
    delete payload.id_token;
    serialized = JSON.stringify(payload);
  }
  if (enforceWinCap && Buffer.byteLength(serialized, 'utf8') > MAX_WINDOWS_CREDENTIAL_BYTES && payload.id_token_email) {
    delete payload.id_token_email;
    serialized = JSON.stringify(payload);
  }
  return serialized;
}

export function parseAntigravityCredentialJson(rawSecret) {
  if (typeof rawSecret !== 'string') return null;
  let trimmed = rawSecret.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('go-keyring-base64:')) {
    try {
      trimmed = Buffer.from(trimmed.slice('go-keyring-base64:'.length), 'base64').toString('utf8').trim();
    } catch {
      return null;
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const tok = parsed?.token;
  if (!tok || typeof tok !== 'object') return null;
  const refreshToken = typeof tok.refresh_token === 'string' && tok.refresh_token.trim() ? tok.refresh_token.trim() : null;
  const accessToken = typeof tok.access_token === 'string' && tok.access_token.trim() ? tok.access_token.trim() : null;
  if (!refreshToken && !accessToken) return null;
  const rawEmail = cleanText(parsed?.id_token_email || parsed?.email || '', 160);
  const idTokenEmail = rawEmail && rawEmail.includes('@') ? rawEmail : null;
  return {
    accessToken,
    refreshToken,
    tokenType: typeof tok.token_type === 'string' ? tok.token_type : 'Bearer',
    expiry: typeof tok.expiry === 'string' ? tok.expiry : null,
    idToken: typeof parsed?.id_token === 'string' && parsed.id_token.trim() ? parsed.id_token.trim() : null,
    idTokenEmail,
    authMethod: typeof parsed?.auth_method === 'string' ? parsed.auth_method : 'consumer',
  };
}

function classifyWindowsCredentialFailure({ stderr = '', parsed = null, fallbackReason = 'EXIT_NONZERO' } = {}) {
  if (parsed?.reason === 'CAPACITY' || parsed?.nativeCode === 8 || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(stderr)) {
    return 'CAPACITY';
  }
  if (parsed?.reason === 'TOO_LARGE' || /TOO_LARGE|ANTIGRAVITY_CREDENTIAL_TOO_LARGE/.test(stderr)) {
    return 'TOO_LARGE';
  }
  if (/malicious content|antivirus|AMSI|防病毒|恶意内容|ScriptContainedMaliciousContent/i.test(stderr)) {
    return 'AMSI_BLOCKED';
  }
  if (Number.isInteger(parsed?.nativeCode)) {
    return 'WIN32_ERROR';
  }
  if (typeof parsed?.reason === 'string' && /^[A-Z0-9_]{1,48}$/.test(parsed.reason)) {
    return parsed.reason;
  }
  return fallbackReason;
}

function parseJsonLinesTail(out) {
  const lines = String(out || '').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

function runWindowsCredentialHelperOnce({
  helperExecutable,
  requestPayload,
  timeoutMs,
  spawnImpl = spawn,
}) {
  if (!helperExecutable) {
    return Promise.resolve({ ok: false, engine: 'win_helper', stage: 'spawn', reason: 'SPAWN_ERROR', win32Code: null });
  }
  return new Promise(resolve => {
    let child;
    try {
      child = spawnImpl(helperExecutable, ['wincred'], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, engine: 'win_helper', stage: 'spawn', reason: 'SPAWN_ERROR', win32Code: null });
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, engine: 'win_helper', stage: 'timeout', reason: 'TIMEOUT', win32Code: null });
    }, timeoutMs);

    child.stdout?.on('data', c => stdoutChunks.push(c));
    child.stderr?.on('data', c => stderrChunks.push(c));
    child.stdin?.on('error', () => {});
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, engine: 'win_helper', stage: 'spawn', reason: 'SPAWN_ERROR', win32Code: null });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const errOut = Buffer.concat(stderrChunks).toString('utf8').trim();
      const parsed = parseJsonLinesTail(out);
      if (code === 0 && parsed?.ok === true) {
        resolve({ ok: true, result: parsed });
        return;
      }
      const reason = classifyWindowsCredentialFailure({
        stderr: errOut,
        parsed,
        fallbackReason: parsed ? 'EXIT_NONZERO' : (code !== 0 ? 'EXIT_NONZERO' : 'INVALID_OUTPUT'),
      });
      const stage = typeof parsed?.stage === 'string' && /^[a-z0-9_]{1,24}$/.test(parsed.stage)
        ? parsed.stage
        : (code !== 0 && !out ? 'init' : 'unknown');
      const win32Code = Number.isInteger(parsed?.nativeCode) ? parsed.nativeCode : null;
      resolve({ ok: false, engine: 'win_helper', stage, reason, win32Code });
    });
    try {
      child.stdin?.write(requestPayload, 'utf8');
      child.stdin?.end();
    } catch {}
  });
}

function buildWindowsExecFailureError(failure) {
  const details = Object.freeze({
    engine: failure.engine,
    stage: failure.stage,
    reason: failure.reason,
    ...(Number.isInteger(failure.win32Code) ? { win32Code: failure.win32Code } : {}),
  });
  if (failure.reason === 'CAPACITY' || failure.win32Code === 8) {
    return Object.assign(fail('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY', 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'), { details });
  }
  if (failure.reason === 'TOO_LARGE') {
    return Object.assign(fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。'), { details });
  }
  if (failure.reason === 'TIMEOUT') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '读取或写入 Windows 凭据管理器超时。'), { details });
  }
  if (failure.reason === 'SPAWN_ERROR') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '无法启动 Windows 凭据辅助进程。'), { details });
  }
  if (failure.reason === 'AMSI_BLOCKED' || failure.reason === 'CONSTRAINED_LANGUAGE') {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据被本机安全软件或系统策略拦截，请将定途加入信任区后重试。'), { details });
  }
  if (failure.win32Code === 5 || failure.win32Code === 1312) {
    return Object.assign(fail('CREDENTIAL_WRITE_FAILED', '当前 Windows 登录会话无权访问系统凭据管理器，请重新登录系统或以当前桌面用户运行后重试。'), { details });
  }
  return Object.assign(fail('CREDENTIAL_WRITE_FAILED', 'Windows 凭据管理器操作未完成。'), { details });
}

export async function defaultExecWindowsCredential(requestObj, timeoutMs = 12_000, { spawnImpl = spawn, helperPath = null } = {}) {
  if (!requestObj || requestObj.target !== ANTIGRAVITY_WINDOWS_TARGET) {
    throw fail('CREDENTIAL_WRITE_FAILED', 'Windows 凭据目标名称不在允许范围内。');
  }
  const helperExecutable = helperPath || resolveWinHelperPath({
    platform: 'win32',
    allowMissing: spawnImpl !== spawn,
  });
  const requestPayload = JSON.stringify(requestObj);

  const attempt = await runWindowsCredentialHelperOnce({
    helperExecutable,
    requestPayload,
    timeoutMs,
    spawnImpl,
  });
  if (attempt.ok) return attempt.result;

  throw buildWindowsExecFailureError(attempt);
}

function decodeJwtEmailHint(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const payload = JSON.parse(Buffer.from(normalized + '='.repeat(pad), 'base64').toString('utf8'));
    return cleanText(payload?.email || '', 160) || null;
  } catch {
    return null;
  }
}

export function readAntigravityActiveHints({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
} = {}) {
  const geminiDir = path.join(homeDir, '.gemini');
  const activePath = path.join(geminiDir, 'antigravity', 'active-account.json');
  const activeHint = { accountId: null, email: null, appStorageEmail: null };

  if (existsSync(activePath)) {
    try {
      const activeObj = JSON.parse(readFileSync(activePath, 'utf8'));
      const em = cleanText(activeObj?.email || '', 160);
      activeHint.accountId = cleanText(activeObj?.accountId || '', 64) || null;
      if (em && em.includes('@')) activeHint.email = em;
    } catch {}
  }

  const appStorageCandidates = isWindowsPlatform(platform)
    ? [path.join(appDataDir, 'Antigravity', 'app_storage.json')]
    : platform === 'darwin'
      ? [path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')]
      : [path.join(homeDir, '.config', 'Antigravity', 'app_storage.json')];

  for (const appStoragePath of appStorageCandidates) {
    if (!existsSync(appStoragePath)) continue;
    try {
      const appStorage = JSON.parse(readFileSync(appStoragePath, 'utf8'));
      const em = cleanText(appStorage?.['agy.onboarding.lastLoginUsername'] || '', 160);
      if (em && em.includes('@')) {
        activeHint.appStorageEmail = em;
        break;
      }
    } catch {}
  }

  const googleAccountsPath = path.join(geminiDir, 'google_accounts.json');
  if (!activeHint.email && existsSync(googleAccountsPath)) {
    try {
      const gaObj = JSON.parse(readFileSync(googleAccountsPath, 'utf8'));
      const activeEmail = cleanText(gaObj?.active || '', 160);
      if (activeEmail && activeEmail.includes('@')) activeHint.email = activeEmail;
    } catch {}
  }

  return {
    accountId: activeHint.accountId,
    email: activeHint.email,
    appStorageEmail: activeHint.appStorageEmail,
    activeHintEmail: activeHint.appStorageEmail || activeHint.email || null,
  };
}

export function readAntigravityCredentialFilesSync({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
} = {}) {
  const geminiDir = path.join(homeDir, '.gemini');
  const fallbackPath = path.join(geminiDir, 'jetski-standalone-oauth-token');
  const cliPath = path.join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const activeHint = readAntigravityActiveHints({ platform, homeDir, appDataDir });

  let parsed = null;
  let source = null;
  if (existsSync(fallbackPath)) {
    try {
      parsed = parseAntigravityCredentialJson(readFileSync(fallbackPath, 'utf8'));
      if (parsed) source = 'fallback-file';
    } catch {}
  }
  if (!parsed && existsSync(cliPath)) {
    try {
      parsed = parseAntigravityCredentialJson(readFileSync(cliPath, 'utf8'));
      if (parsed) source = 'cli-file';
    } catch {}
  }
  if (!parsed) {
    return {
      found: false,
      source: null,
      accountId: activeHint.accountId,
      email: activeHint.email || activeHint.appStorageEmail || null,
      activeHintEmail: activeHint.activeHintEmail,
    };
  }
  return {
    found: true,
    source,
    ...parsed,
    email: parsed.idTokenEmail || decodeJwtEmailHint(parsed.idToken) || activeHint.email || activeHint.appStorageEmail || null,
    activeHintEmail: activeHint.activeHintEmail,
    accountId: activeHint.accountId || null,
  };
}

export async function readAntigravityCredential({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'),
  execWindowsCred = defaultExecWindowsCredential,
  skipWindowsCredential = false,
} = {}) {
  if (isWindowsPlatform(platform) && !skipWindowsCredential) {
    const geminiDir = path.join(homeDir, '.gemini');
    const activeHint = readAntigravityActiveHints({ platform, homeDir, appDataDir });
    try {
      const res = await execWindowsCred({ operation: 'read', target: ANTIGRAVITY_WINDOWS_TARGET });
      if (res?.ok && res.found && typeof res.valueB64 === 'string') {
        const secret = Buffer.from(res.valueB64, 'base64').toString('utf8');
        const parsed = parseAntigravityCredentialJson(secret);
        if (parsed) {
          return {
            found: true,
            source: 'windows-credential',
            ...parsed,
            email: parsed.idTokenEmail || decodeJwtEmailHint(parsed.idToken) || activeHint.email || activeHint.appStorageEmail || null,
            activeHintEmail: activeHint.activeHintEmail,
            accountId: activeHint.accountId || null,
            geminiDir,
          };
        }
      }
    } catch {
      // Fall through to standalone fallback file.
    }
  }
  return readAntigravityCredentialFilesSync({ platform, homeDir, appDataDir });
}

function resolveAppDataDir(homeDir, appDataDir) {
  if (typeof appDataDir === 'string' && appDataDir) return appDataDir;
  if (homeDir === os.homedir() && process.env.APPDATA) return process.env.APPDATA;
  return path.join(homeDir, 'AppData', 'Roaming');
}

function resolveAntigravityAppDataDir({ platform = process.platform, homeDir = os.homedir(), appDataDir = null } = {}) {
  if (isWindowsPlatform(platform)) {
    return path.join(resolveAppDataDir(homeDir, appDataDir), 'Antigravity');
  }
  if (platform === 'darwin' || platform === 'macos') {
    return path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  }
  return path.join(homeDir, '.config', 'Antigravity');
}

function resolveAppStoragePath({ platform = process.platform, homeDir = os.homedir(), appDataDir = null } = {}) {
  return path.join(resolveAntigravityAppDataDir({ platform, homeDir, appDataDir }), 'app_storage.json');
}

export function resolveCredentialUserScopePaths({ platform = process.platform, homeDir = os.homedir(), appDataDir = null } = {}) {
  const candidates = [
    path.join(resolveAntigravityAppDataDir({ platform, homeDir, appDataDir }), 'credential-user-scope'),
    path.join(homeDir, '.gemini', 'credential-user-scope'),
  ];
  return [...new Set(candidates)];
}

const DEVICE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_HEX64_RE = /^[0-9a-f]{64}$/i;
const DEVICE_SQM_RE = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/i;
const DEVICE_MEDIA_SALT_RE = /^[0-9A-F]{32}$/;

function generateMediaDeviceIdSalt() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function deriveLegacyMediaDeviceIdSalt(installationId, machineId) {
  return crypto.createHash('sha256')
    .update(`${installationId}:${machineId}:media-salt`)
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
}

function deriveLegacyCapSid(installationId, devDeviceId) {
  const hex = crypto.createHash('sha256')
    .update(`${installationId}:${devDeviceId}:cap-sid`)
    .digest('hex')
    .slice(0, 32)
    .toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Generates an isolated per-account telemetry & installation identity set for Antigravity / Codex / Gemini CLI.
 */
export function generateDeviceIdentity() {
  return Object.freeze({
    installationId: crypto.randomUUID().toLowerCase(),
    machineId: crypto.randomBytes(32).toString('hex'),
    macMachineId: crypto.randomBytes(32).toString('hex'),
    devDeviceId: crypto.randomUUID().toLowerCase(),
    sqmId: `{${crypto.randomUUID().toUpperCase()}}`,
    mediaDeviceIdSalt: generateMediaDeviceIdSalt(),
    capSid: crypto.randomUUID().toLowerCase(),
  });
}

/**
 * Validates and normalizes a persisted per-account deviceIdentity object, or returns null when incomplete.
 */
export function normalizeDeviceIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const installationId = typeof raw.installationId === 'string' ? raw.installationId.trim().toLowerCase() : '';
  const machineId = typeof raw.machineId === 'string' ? raw.machineId.trim().toLowerCase() : '';
  const macMachineId = typeof raw.macMachineId === 'string' ? raw.macMachineId.trim().toLowerCase() : '';
  const devDeviceId = typeof raw.devDeviceId === 'string' ? raw.devDeviceId.trim().toLowerCase() : '';
  const sqmRaw = typeof raw.sqmId === 'string' ? raw.sqmId.trim().toUpperCase() : '';
  const saltRaw = typeof raw.mediaDeviceIdSalt === 'string' ? raw.mediaDeviceIdSalt.trim().toUpperCase() : '';
  const capSidRaw = typeof raw.capSid === 'string' ? raw.capSid.trim().toLowerCase() : '';
  if (!DEVICE_UUID_RE.test(installationId)
      || !DEVICE_HEX64_RE.test(machineId)
      || !DEVICE_HEX64_RE.test(macMachineId)
      || !DEVICE_UUID_RE.test(devDeviceId)
      || !DEVICE_SQM_RE.test(sqmRaw)) {
    return null;
  }
  const mediaDeviceIdSalt = DEVICE_MEDIA_SALT_RE.test(saltRaw)
    ? saltRaw
    : deriveLegacyMediaDeviceIdSalt(installationId, machineId);
  const capSid = DEVICE_UUID_RE.test(capSidRaw)
    ? capSidRaw
    : deriveLegacyCapSid(installationId, devDeviceId);
  return Object.freeze({
    installationId,
    machineId,
    macMachineId,
    devDeviceId,
    sqmId: sqmRaw,
    mediaDeviceIdSalt,
    capSid,
  });
}

/**
 * Atomically syncs an account's persistent deviceIdentity to Antigravity's installation_id,
 * .updaterId, antigravity_state.pbtxt (installation_uuid line only), machineid,
 * User/globalStorage/storage.json telemetry.* keys, and Preferences electron.media.device_id_salt
 * while preserving all other UI/onboarding/workspace settings.
 */
export function syncAntigravityDeviceIdentity(deviceIdentity, {
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = null,
  antigravityDirOverride = null,
  skipInstallationId = false,
} = {}) {
  const normalized = normalizeDeviceIdentity(deviceIdentity) || generateDeviceIdentity();
  if (!skipInstallationId) {
    const agHomeDir = path.join(homeDir, '.gemini', 'antigravity');
    const installationIdPath = path.join(agHomeDir, 'installation_id');
    atomicWriteText(installationIdPath, `${normalized.installationId}\n`);
    const pbtxtPath = path.join(agHomeDir, 'antigravity_state.pbtxt');
    if (existsSync(pbtxtPath)) {
      try {
        const rawPbtxt = readFileSync(pbtxtPath, 'utf8');
        const nextPbtxt = rawPbtxt.replace(
          /^(\s*installation_uuid\s*:\s*)"[^"]*"/m,
          `$1"${normalized.installationId}"`,
        );
        if (nextPbtxt !== rawPbtxt) {
          atomicWriteText(pbtxtPath, nextPbtxt);
        }
      } catch {}
    }
  }

  const antigravityDir = (typeof antigravityDirOverride === 'string' && antigravityDirOverride.trim())
    ? antigravityDirOverride.trim()
    : resolveAntigravityAppDataDir({ platform, homeDir, appDataDir });
  const machineIdPath = path.join(antigravityDir, 'machineid');
  atomicWriteText(machineIdPath, normalized.devDeviceId);
  const updaterIdPath = path.join(antigravityDir, '.updaterId');
  atomicWriteText(updaterIdPath, normalized.installationId);

  const storageJsonPath = path.join(antigravityDir, 'User', 'globalStorage', 'storage.json');
  let storageObj = {};
  if (existsSync(storageJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(storageJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        storageObj = { ...parsed };
      }
    } catch {
      storageObj = {};
    }
  }
  storageObj['telemetry.machineId'] = normalized.machineId;
  storageObj['telemetry.macMachineId'] = normalized.macMachineId;
  storageObj['telemetry.devDeviceId'] = normalized.devDeviceId;
  storageObj['telemetry.sqmId'] = normalized.sqmId;
  atomicWriteText(storageJsonPath, JSON.stringify(storageObj, null, 2));

  const prefsPath = path.join(antigravityDir, 'Preferences');
  let prefsObj = {};
  let canWritePrefs = true;
  if (existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(prefsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prefsObj = { ...parsed };
      } else {
        canWritePrefs = false;
      }
    } catch {
      canWritePrefs = false;
    }
  }
  if (canWritePrefs) {
    const prevElectron = prefsObj.electron && typeof prefsObj.electron === 'object' && !Array.isArray(prefsObj.electron)
      ? prefsObj.electron
      : {};
    const prevMedia = prevElectron.media && typeof prevElectron.media === 'object' && !Array.isArray(prevElectron.media)
      ? prevElectron.media
      : {};
    prefsObj.electron = {
      ...prevElectron,
      media: {
        ...prevMedia,
        device_id_salt: normalized.mediaDeviceIdSalt,
      },
    };
    atomicWriteText(prefsPath, JSON.stringify(prefsObj));
  }

  return normalized;
}

/**
 * Seeds a newly created Antigravity independent cage's `antigravity_state.pbtxt` from the host's
 * non-identity UI/onboarding settings (`post_onboarding`, `seen_nuxs`, `agent_onboarding_completed`,
 * `product_skin`) combined with the cage's fresh `installation_uuid`.
 */
export function seedAntigravityCageStatePbtxt({
  hostHomeDir = os.homedir(),
  cageHomeDir,
  installationId,
} = {}) {
  if (!cageHomeDir || !installationId || !DEVICE_UUID_RE.test(String(installationId).trim())) return false;
  const cagePbtxt = path.join(cageHomeDir, '.gemini', 'antigravity', 'antigravity_state.pbtxt');
  if (existsSync(cagePbtxt)) return false;
  const hostPbtxt = path.join(hostHomeDir, '.gemini', 'antigravity', 'antigravity_state.pbtxt');
  if (!existsSync(hostPbtxt)) return false;
  try {
    const lines = readFileSync(hostPbtxt, 'utf8').split(/\r?\n/);
    const kept = lines.filter(line => /^\s*(?:post_onboarding|seen_nuxs|agent_onboarding_completed|product_skin)\b/.test(line));
    const cleanId = String(installationId).trim().toLowerCase();
    const outLines = [...kept, `installation_uuid: "${cleanId}"`];
    atomicWriteText(cagePbtxt, `${outLines.join('\n')}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically syncs an account's persistent `installationId` and `capSid` into `<homeDir>/.codex/installation_id`
 * and `<homeDir>/.codex/cap_sid`, without touching any project state, SQLite history, sessions, or config.toml.
 */
export function syncCodexDeviceIdentity(deviceIdentity, {
  homeDir = os.homedir(),
} = {}) {
  const normalized = normalizeDeviceIdentity(deviceIdentity) || generateDeviceIdentity();
  const codexDir = path.join(homeDir, '.codex');
  atomicWriteText(path.join(codexDir, 'installation_id'), `${normalized.installationId}\n`);
  atomicWriteText(path.join(codexDir, 'cap_sid'), `${normalized.capSid}\n`);
  return normalized;
}

/**
 * Atomically syncs an account's persistent `installationId` into `<homeDir>/.gemini/installation_id`,
 * without touching `projects.json`, `trustedFolders.json`, `settings.json`, or `history/`.
 */
export function syncGeminiCliDeviceIdentity(deviceIdentity, {
  homeDir = os.homedir(),
} = {}) {
  const normalized = normalizeDeviceIdentity(deviceIdentity) || generateDeviceIdentity();
  atomicWriteText(path.join(homeDir, '.gemini', 'installation_id'), `${normalized.installationId}\n`);
  return normalized;
}

/**
 * Atomically syncs an account's `userID` and fixed `firstStartTime` into `<homeDir>/.claude.json`
 * (or `$CLAUDE_CONFIG_DIR/.claude.json`), stripping cross-account telemetry caches (`cachedGrowthBookFeatures`,
 * `cachedStatsigGates`, `numStartups`) and stale `oauthAccount` while preserving `mcpServers` and `projects` by default.
 */
export function syncClaudeCodeDeviceIdentity(deviceIdentity, {
  homeDir = os.homedir(),
  configPath = null,
  expectedEmail = null,
  preserveOauthAccount = false,
  preserveProjects = true,
  now = Date.now,
} = {}) {
  const normalized = normalizeDeviceIdentity(deviceIdentity) || generateDeviceIdentity();
  const targetPath = configPath || path.join(homeDir, '.claude.json');
  let obj = {};
  if (existsSync(targetPath)) {
    try {
      const parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed;
      }
    } catch {
      obj = {};
    }
  }
  obj.userID = normalized.machineId;
  delete obj.cachedGrowthBookFeatures;
  delete obj.cachedStatsigGates;
  obj.numStartups = 1;
  if (!preserveProjects) {
    delete obj.projects;
  }
  const cleanExpected = typeof expectedEmail === 'string' && expectedEmail.includes('@')
    ? expectedEmail.trim().toLowerCase()
    : null;
  if (!preserveOauthAccount) {
    if (cleanExpected) {
      const existingEmail = typeof obj?.oauthAccount?.emailAddress === 'string'
        ? obj.oauthAccount.emailAddress.trim().toLowerCase()
        : null;
      if (existingEmail && existingEmail !== cleanExpected) {
        delete obj.oauthAccount;
      }
    } else {
      delete obj.oauthAccount;
    }
  }
  if (typeof obj.firstStartTime !== 'string' || !obj.firstStartTime.trim()) {
    const msVal = typeof now === 'function' ? Number(now()) : Number(now);
    const ts = Number.isFinite(msVal) && msVal > 0 ? msVal : Date.now();
    obj.firstStartTime = new Date(ts).toISOString();
  }
  atomicWriteText(targetPath, JSON.stringify(obj, null, 2));
  return normalized;
}

export function writeAntigravityCredentialFilesSync({
  accessToken = '',
  refreshToken = '',
  idToken = null,
  expiry = null,
  email = null,
  accountId = null,
  syncCli = false,
  payloadJsonOverride = null,
} = {}, {
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = null,
  now = Date.now,
} = {}) {
  const payloadJson = typeof payloadJsonOverride === 'string' && payloadJsonOverride
    ? payloadJsonOverride
    : buildAntigravityCredentialJson({ accessToken, refreshToken, idToken, expiry, email });
  const writtenTargets = [];
  const geminiDir = path.join(homeDir, '.gemini');
  const fallbackPath = path.join(geminiDir, 'jetski-standalone-oauth-token');
  atomicWriteText(fallbackPath, payloadJson);
  writtenTargets.push('fallback-file');

  const rootOauthPath = path.join(geminiDir, 'antigravity-oauth-token');
  if (existsSync(rootOauthPath)) {
    atomicWriteText(rootOauthPath, payloadJson);
    writtenTargets.push('root-oauth-file');
  }

  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const cliOauthPath = path.join(cliDir, 'antigravity-oauth-token');
  if (syncCli || existsSync(cliDir) || existsSync(cliOauthPath)) {
    atomicWriteText(cliOauthPath, payloadJson);
    writtenTargets.push('cli-file');
  }

  const cleanEmail = cleanText(email || '', 160);
  const activeAccount = {
    version: 1,
    accountId: cleanText(accountId || '', 64) || 'main',
    email: cleanEmail || '',
    source: 'dingtu',
    switchedAt: typeof now === 'function' ? now() : now,
  };
  atomicWriteText(path.join(geminiDir, 'antigravity', 'active-account.json'), JSON.stringify(activeAccount, null, 2));
  writtenTargets.push('active-account');

  if (cleanEmail && cleanEmail.includes('@')) {
    const appStoragePath = resolveAppStoragePath({ platform, homeDir, appDataDir });
    if (existsSync(appStoragePath)) {
      try {
        const parsed = JSON.parse(readFileSync(appStoragePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsed['agy.onboarding.lastLoginUsername'] = cleanEmail;
          parsed['agy.onboarding.lastLoginIsGcpTos'] = true;
          atomicWriteText(appStoragePath, JSON.stringify(parsed, null, 2));
          writtenTargets.push('app-storage');
        }
      } catch {
        // Ignore malformed external app_storage.json without breaking credential switch.
      }
    }
  }

  for (const scopePath of resolveCredentialUserScopePaths({ platform, homeDir, appDataDir })) {
    try {
      const st = lstatSync(scopePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        unlinkSync(scopePath);
        writtenTargets.push('credential-user-scope-unlinked');
      }
    } catch {
      // File absent or inaccessible; ignore safely.
    }
  }

  return Object.freeze({
    ok: true,
    writtenTargets: Object.freeze(writtenTargets),
  });
}

export async function writeAntigravityCredential({
  accessToken = '',
  refreshToken = '',
  idToken = null,
  expiry = null,
  email = null,
  accountId = null,
  syncCli = false,
} = {}, {
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = null,
  execWindowsCred = defaultExecWindowsCredential,
  skipWindowsCredential = false,
  now = Date.now,
  retryDelayMs = 200,
} = {}) {
  const enforceWindowsLimit = isWindowsPlatform(platform) && !skipWindowsCredential;
  let payloadJson = buildAntigravityCredentialJson({
    accessToken,
    refreshToken,
    idToken,
    expiry,
    email,
    enforceWinCap: false,
  });
  if (enforceWindowsLimit) {
    // §69.4: Only enforce Windows CredMan 2560B cap on win32; proactively compact (omitIdToken: true)
    // before validating against the 2560B ceiling so oversized JWT id_tokens never fail needlessly.
    if (Buffer.byteLength(payloadJson, 'utf8') > MAX_WINDOWS_CREDENTIAL_BYTES) {
      payloadJson = buildAntigravityCredentialJson({
        accessToken,
        refreshToken,
        idToken,
        expiry,
        email,
        omitIdToken: true,
        enforceWinCap: true,
      });
    }
    const byteLength = Buffer.byteLength(payloadJson, 'utf8');
    if (byteLength > MAX_WINDOWS_CREDENTIAL_BYTES) {
      throw fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', `Antigravity 凭据体积 (${byteLength} 字节) 超出 Windows 凭据管理器上限 (2560 字节)。`);
    }
  }

  const isCapacityErr = err => err?.code === 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'
    || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(String(err?.message || ''));
  const isCompactRetryableWinErr = err => isCapacityErr(err)
    || err?.details?.nativeCode === 87
    || err?.details?.nativeCode === 1783
    || err?.nativeCode === 87
    || err?.nativeCode === 1783;

  const writtenTargets = [];
  if (enforceWindowsLimit) {
    const boundedRetryDelayMs = Math.max(0, Math.min(2000, Number(retryDelayMs) || 0));
    const attemptWindowsWriteOnce = async candidateJson => {
      const res = await execWindowsCred({
        operation: 'write',
        target: ANTIGRAVITY_WINDOWS_TARGET,
        userName: ANTIGRAVITY_WINDOWS_USERNAME,
        valueB64: Buffer.from(candidateJson, 'utf8').toString('base64'),
      });
      if (!res?.ok) {
        if (res?.errorCode === 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY' || /ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY/.test(String(res?.error || ''))) {
          const capErr = fail('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY', 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY');
          if (res?.details) capErr.details = res.details;
          throw capErr;
        }
        const credErr = fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据失败，请重试。');
        if (res?.details) credErr.details = res.details;
        throw credErr;
      }
    };
    const attemptWindowsWrite = async candidateJson => {
      try {
        await attemptWindowsWriteOnce(candidateJson);
      } catch (err) {
        if (isCompactRetryableWinErr(err)) throw err;
        if (boundedRetryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, boundedRetryDelayMs));
        }
        try {
          await attemptWindowsWriteOnce(candidateJson);
        } catch (retryErr) {
          if (isCompactRetryableWinErr(retryErr) || retryErr?.code === 'CREDENTIAL_WRITE_FAILED') throw retryErr;
          const credErr = fail('CREDENTIAL_WRITE_FAILED', '写入 Antigravity 系统凭据失败，请重试。');
          if (retryErr?.details) credErr.details = retryErr.details;
          throw credErr;
        }
      }
    };

    try {
      await attemptWindowsWrite(payloadJson);
    } catch (err) {
      if (isCompactRetryableWinErr(err) && typeof idToken === 'string' && idToken.trim()) {
        const compactJson = buildAntigravityCredentialJson({
          accessToken,
          refreshToken,
          idToken,
          expiry,
          email,
          omitIdToken: true,
        });
        if (Buffer.byteLength(compactJson, 'utf8') <= MAX_WINDOWS_CREDENTIAL_BYTES) {
          try {
            await attemptWindowsWrite(compactJson);
            payloadJson = compactJson;
          } catch (retryErr) {
            if (isCapacityErr(retryErr)) {
              const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
              if (retryErr?.details) capErr.details = retryErr.details;
              throw capErr;
            }
            throw retryErr;
          }
        } else {
          const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
          if (err?.details) capErr.details = err.details;
          throw capErr;
        }
      } else if (isCapacityErr(err)) {
        const capErr = fail('ANTIGRAVITY_CREDENTIAL_TOO_LARGE', 'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。');
        if (err?.details) capErr.details = err.details;
        throw capErr;
      } else {
        throw err;
      }
    }
    writtenTargets.push('windows-credential');
  }

  const fileRes = writeAntigravityCredentialFilesSync({
    accessToken,
    refreshToken,
    idToken,
    expiry,
    email,
    accountId,
    syncCli,
    payloadJsonOverride: payloadJson,
  }, { platform, homeDir, appDataDir, now });

  return Object.freeze({
    ok: true,
    writtenTargets: Object.freeze([...writtenTargets, ...fileRes.writtenTargets]),
  });
}
