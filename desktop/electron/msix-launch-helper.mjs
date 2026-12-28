import crypto from 'node:crypto';
import { spawn as defaultSpawn } from 'node:child_process';
import {
  existsSync as defaultExists,
  mkdirSync as defaultMkdir,
  readFileSync as defaultReadFile,
  realpathSync as defaultRealpathSync,
  renameSync as defaultRename,
  unlinkSync as defaultUnlink,
  writeFileSync as defaultWriteFile,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SAFE_LAUNCH_GEO_ENV_KEYS,
  SAFE_LAUNCH_PROXY_ENV_KEYS,
  isClaudeDesktopForbiddenCliSwitch,
} from './safe-environment.mjs';

export const MSIX_LAUNCH_JOB_ARG_PREFIX = '--dingtu-msix-launch-job=';

const MSIX_JOB_FILENAME_RE = /^msix-job-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;

// Strictly controlled MSIX GUI & AppExecutionAlias binaries permitted for launch
// by the signed main executable under DesktopPackage identity.
const MSIX_WINDOWSAPPS_GUI_RE = /^[A-Za-z]:\\Program Files\\WindowsApps\\(?:OpenAI\.Codex|Claude)_[^\\/:*?"<>|]+\\app\\(?:ChatGPT|Codex|Claude)\.exe$/i;
const MSIX_EXECUTION_ALIAS_RE = /^[A-Za-z]:\\Users\\[^\\/:*?"<>|]+\\AppData\\Local\\Microsoft\\WindowsApps\\(?:(?:OpenAI\.Codex|Claude)_[^\\/:*?"<>|]+\\)?(?:chatgpt-desktop|codex-desktop|claude-desktop)\.exe$/i;
const MSIX_PACKAGE_FAMILY_SUBDIR_RE = /^(?:openai\.codex|claude)_[^\\/:*?"<>|]+$/i;
const MSIX_ALLOWED_ALIAS_NAMES = new Set(['chatgpt-desktop.exe', 'codex-desktop.exe', 'claude-desktop.exe']);

export const MSIX_FORBIDDEN_CAGE_ENV_KEYS = Object.freeze(new Set([
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERNAME',
  'USER',
  'COMPUTERNAME',
  'HOSTNAME',
  'KEYCHAIN_PATH',
]));

// Strictly non-secret environment variables that may be forwarded to the packaged
// MSIX helper child process. Credentials/tokens must NEVER be persisted here.
export const MSIX_JOB_SAFE_ENV_KEYS = Object.freeze([
  ...new Set([
    ...SAFE_LAUNCH_PROXY_ENV_KEYS,
    ...SAFE_LAUNCH_GEO_ENV_KEYS,
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'GIT_CONFIG_GLOBAL',
  ]),
]);

const safeEnvKeySet = new Set(MSIX_JOB_SAFE_ENV_KEYS);
const fail = (code, message) => Object.assign(new Error(message), { code });

export function stripForbiddenMsixEnv(rawEnv = {}) {
  const out = {};
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return out;
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof key !== 'string' || !key) continue;
    if (MSIX_FORBIDDEN_CAGE_ENV_KEYS.has(key.toUpperCase())) continue;
    if (typeof value !== 'string') continue;
    out[key] = value;
  }
  return out;
}

function hasControlChars(value) {
  return typeof value !== 'string' || /[\u0000\r\n]/.test(value);
}

/**
 * Returns the fixed non-VFS ASCII directory under host HOME for MSIX launch jobs.
 */
export function getDefaultMsixJobDir() {
  return path.join(os.homedir(), '.dingtu-runtime', 'msix-jobs');
}

/**
 * Validates that a candidate executable belongs strictly to supported ChatGPT/Codex/Claude
 * Microsoft Store MSIX packages or their corresponding WindowsApps execution aliases.
 */
export function isAllowedMsixExecutable(executable, env = process.env) {
  if (typeof executable !== 'string' || hasControlChars(executable)) return false;
  const trimmed = executable.trim();
  if (!trimmed || trimmed.length > 1024) return false;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  const normalized = path.win32.normalize(trimmed);
  if (MSIX_WINDOWSAPPS_GUI_RE.test(normalized)) return true;
  if (MSIX_EXECUTION_ALIAS_RE.test(normalized)) return true;
  const localAppData = typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()
    ? path.win32.normalize(env.LOCALAPPDATA.trim())
    : '';
  if (localAppData && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(localAppData)) {
    const aliasDir = path.win32.join(localAppData, 'Microsoft', 'WindowsApps').toLowerCase();
    const dir = path.win32.dirname(normalized).toLowerCase();
    const base = path.win32.basename(normalized).toLowerCase();
    const isTopLevelAliasDir = dir === aliasDir;
    const isFamilySubdirAlias = dir.startsWith(`${aliasDir}\\`) && MSIX_PACKAGE_FAMILY_SUBDIR_RE.test(dir.slice(aliasDir.length + 1));
    if ((isTopLevelAliasDir || isFamilySubdirAlias) && MSIX_ALLOWED_ALIAS_NAMES.has(base)) return true;
  }
  return false;
}

/**
 * Validates an individual MSIX launch CLI argument against the strict Electron
 * proxy/debugging/profile allowlist.
 */
export function isAllowedMsixArg(arg) {
  if (typeof arg !== 'string' || arg.length === 0 || arg.length > 512 || hasControlChars(arg)) {
    return false;
  }
  if (
    arg === '--no-proxy-server'
    || arg === '--remote-debugging-address=127.0.0.1'
    || arg === '--disable-quic'
    || arg === '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'
    || arg === '--enforce-webrtc-ip-permission-check'
  ) {
    return true;
  }
  if (arg.startsWith('--proxy-server=')) {
    const val = arg.slice('--proxy-server='.length);
    return val.length > 0 && !/[\s"']/.test(val);
  }
  if (arg.startsWith('--proxy-bypass-list=')) {
    return arg.slice('--proxy-bypass-list='.length).length > 0;
  }
  if (arg.startsWith('--host-resolver-rules=')) {
    const rulesVal = arg.slice('--host-resolver-rules='.length).trim();
    return rulesVal.length > 0 && rulesVal.length <= 256 && /^[A-Za-z0-9 *.,:~_-]+$/.test(rulesVal);
  }
  if (arg.startsWith('--lang=')) {
    const langVal = arg.slice('--lang='.length).trim();
    return /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2}|-[0-9]{3})?$/.test(langVal);
  }
  if (arg.startsWith('--remote-debugging-port=')) {
    const portStr = arg.slice('--remote-debugging-port='.length);
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
    const port = Number(portStr);
    return port >= 1 && port <= 65535;
  }
  if (arg.startsWith('--user-data-dir=')) {
    const dirVal = arg.slice('--user-data-dir='.length).trim();
    return dirVal.length > 0 && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dirVal);
  }
  if (arg.startsWith('--extensions-dir=')) {
    const dirVal = arg.slice('--extensions-dir='.length).trim();
    return dirVal.length > 0 && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dirVal);
  }
  return false;
}

/**
 * Returns true if `executable` targets Claude Desktop MSIX binary or execution alias.
 */
export function isClaudeDesktopMsixExecutable(executable) {
  if (typeof executable !== 'string' || hasControlChars(executable)) return false;
  const trimmed = executable.trim();
  if (!trimmed) return false;
  const normalized = path.win32.normalize(trimmed);
  return /(?:^|[\\/])Claude_[^\\/:*?"<>|]+[\\/]app[\\/]Claude\.exe$/i.test(normalized)
    || /(?:^|[\\/])claude-desktop\.exe$/i.test(normalized);
}

/**
 * Filters a candidate MSIX launch arg list down to allowlisted Electron proxy/debugging flags,
 * additionally stripping switches forbidden by Claude Desktop 4.23118.0+.
 */
export function filterMsixSafeArgs(rawArgs = [], { executable = '' } = {}) {
  if (!Array.isArray(rawArgs)) return [];
  const allowlisted = rawArgs.filter(isAllowedMsixArg);
  if (!isClaudeDesktopMsixExecutable(executable)) {
    return allowlisted;
  }
  return allowlisted.filter(arg => !isClaudeDesktopForbiddenCliSwitch(arg) && arg !== '--remote-debugging-address=127.0.0.1');
}

/**
 * Extracts and validates the early-launch MSIX helper job path from process argv.
 */
export function extractMsixLaunchJobArg(argv = process.argv) {
  if (!Array.isArray(argv)) return null;
  for (const raw of argv) {
    if (typeof raw !== 'string' || !raw.startsWith(MSIX_LAUNCH_JOB_ARG_PREFIX)) continue;
    const jobPath = raw.slice(MSIX_LAUNCH_JOB_ARG_PREFIX.length).trim();
    if (!jobPath || jobPath.length > 2048 || hasControlChars(jobPath)) return null;
    return jobPath;
  }
  return null;
}

/**
 * Filters a candidate environment patch down to non-secret allowlisted variables.
 */
export function filterMsixSafeEnv(rawEnv = {}) {
  const out = {};
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return out;
  for (const [key, value] of Object.entries(rawEnv)) {
    if (MSIX_FORBIDDEN_CAGE_ENV_KEYS.has(key.toUpperCase())) continue;
    if (!safeEnvKeySet.has(key)) continue;
    if (typeof value !== 'string' || hasControlChars(value)) continue;
    out[key] = value;
  }
  return out;
}

function normalizePhysicalPath(targetPath, realpathSyncFn = defaultRealpathSync) {
  const resolved = path.resolve(targetPath);
  const realFn = typeof realpathSyncFn?.native === 'function'
    ? realpathSyncFn.native
    : (typeof realpathSyncFn === 'function' ? realpathSyncFn : null);
  if (!realFn) return resolved;
  try {
    return realFn(resolved);
  } catch {
    return resolved;
  }
}

function resolveValidatedJobPaths(rawJobPath, allowedJobDir, realpathSyncFn = defaultRealpathSync) {
  if (typeof rawJobPath !== 'string' || !rawJobPath.trim() || hasControlChars(rawJobPath)) {
    return null;
  }
  const baseDir = normalizePhysicalPath(allowedJobDir || getDefaultMsixJobDir(), realpathSyncFn);
  const resolvedJobInput = path.resolve(rawJobPath.trim());
  const jobDir = normalizePhysicalPath(path.dirname(resolvedJobInput), realpathSyncFn);
  const jobFilename = path.basename(resolvedJobInput);
  const sameDir = process.platform === 'win32'
    ? baseDir.toLowerCase() === jobDir.toLowerCase()
    : baseDir === jobDir;
  if (!sameDir || !jobFilename) {
    return null;
  }
  const match = MSIX_JOB_FILENAME_RE.exec(jobFilename);
  if (!match) return null;
  return {
    jobId: match[1],
    jobPath: path.join(jobDir, jobFilename),
    receiptPath: path.join(jobDir, `msix-receipt-${match[1]}.json`),
  };
}

function writeAtomicJson(filePath, obj, { mkdir = defaultMkdir, writeFile = defaultWriteFile, rename = defaultRename, unlink = defaultUnlink } = {}) {
  mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFile(tmp, JSON.stringify(obj), { encoding: 'utf8', mode: 0o600 });
  try {
    rename(tmp, filePath);
  } catch (err) {
    try { unlink(tmp); } catch {}
    throw err;
  }
}

/**
 * Writes an ephemeral non-secret MSIX launch job descriptor for the DesktopPackage helper.
 */
export function writeMsixLaunchJob({
  jobDir = getDefaultMsixJobDir(),
  executable,
  args = [],
  env = {},
  allowArbitraryExecutableForTest = false,
  baseEnv = process.env,
  mkdir = defaultMkdir,
  writeFile = defaultWriteFile,
  rename = defaultRename,
  unlink = defaultUnlink,
} = {}) {
  if (typeof jobDir !== 'string' || !jobDir.trim() || hasControlChars(jobDir)) {
    throw fail('MSIX_JOB_INVALID', 'MSIX 启动任务目录无效。');
  }
  if (typeof executable !== 'string' || !executable.trim() || hasControlChars(executable)) {
    throw fail('MSIX_JOB_INVALID', 'MSIX 目标可执行路径无效。');
  }
  if (allowArbitraryExecutableForTest !== true && !isAllowedMsixExecutable(executable, baseEnv)) {
    throw fail('MSIX_EXECUTABLE_NOT_ALLOWED', 'MSIX 启动目标不在受控商店版应用白名单内。');
  }
  const cleanArgs = filterMsixSafeArgs(args, { executable });
  const safeEnv = filterMsixSafeEnv(env);
  const jobId = crypto.randomUUID();
  const jobPath = path.join(jobDir, `msix-job-${jobId}.json`);
  const receiptPath = path.join(jobDir, `msix-receipt-${jobId}.json`);
  writeAtomicJson(jobPath, {
    version: 1,
    executable: executable.trim(),
    args: cleanArgs,
    env: safeEnv,
  }, { mkdir, writeFile, rename, unlink });
  return Object.freeze({
    jobId,
    jobPath,
    receiptPath,
    arg: `${MSIX_LAUNCH_JOB_ARG_PREFIX}${jobPath}`,
  });
}

/**
 * Runs inside `Invoke-CommandInDesktopPackage` before single-instance locks or Electron UI init:
 * validates the job path against allowedJobDir & UUID filename, validates executable & args against
 * strict MSIX allowlists, derives receiptPath deterministically (ignoring any JSON receiptPath),
 * spawns the target GUI with package identity + proxy/env vars, writes an atomic PID receipt, and exits.
 */
export function runMsixLaunchHelperFromArgv(argv = process.argv, {
  allowedJobDir = getDefaultMsixJobDir(),
  allowArbitraryExecutableForTest = false,
  spawn = defaultSpawn,
  exists = defaultExists,
  readFile = defaultReadFile,
  writeFile = defaultWriteFile,
  mkdir = defaultMkdir,
  rename = defaultRename,
  unlink = defaultUnlink,
  realpathSync = defaultRealpathSync,
  baseEnv = process.env,
} = {}) {
  const rawJobPath = extractMsixLaunchJobArg(argv);
  if (!rawJobPath) return { handled: false };

  const validatedPaths = resolveValidatedJobPaths(rawJobPath, allowedJobDir, realpathSync);
  if (!validatedPaths) {
    return { handled: true, ok: false, errorCode: 'MSIX_JOB_PATH_NOT_ALLOWED' };
  }
  const { jobPath, receiptPath } = validatedPaths;

  const writeReceipt = payload => {
    try {
      writeAtomicJson(receiptPath, payload, { mkdir, writeFile, rename, unlink });
    } catch {}
  };

  try {
    if (!exists(jobPath)) {
      return { handled: true, ok: false, errorCode: 'MSIX_JOB_MISSING' };
    }
    const raw = readFile(jobPath, 'utf8');
    try { unlink(jobPath); } catch {}
    const job = JSON.parse(raw);
    if (!job || typeof job !== 'object' || job.version !== 1 || typeof job.executable !== 'string' || !job.executable.trim()) {
      writeReceipt({ ok: false, errorCode: 'MSIX_JOB_INVALID' });
      return { handled: true, ok: false, errorCode: 'MSIX_JOB_INVALID' };
    }

    const executable = job.executable.trim();
    if (hasControlChars(executable) || (allowArbitraryExecutableForTest !== true && !isAllowedMsixExecutable(executable, baseEnv))) {
      writeReceipt({ ok: false, errorCode: 'MSIX_EXECUTABLE_NOT_ALLOWED' });
      return { handled: true, ok: false, errorCode: 'MSIX_EXECUTABLE_NOT_ALLOWED' };
    }

    if (allowArbitraryExecutableForTest !== true && spawn === defaultSpawn && !exists(executable)) {
      writeReceipt({ ok: false, errorCode: 'ENOENT' });
      return { handled: true, ok: false, errorCode: 'ENOENT' };
    }

    // Never trust JSON job.receiptPath; receiptPath is deterministically bound to jobPath UUID above.
    const cleanArgs = filterMsixSafeArgs(job.args, { executable });
    const safePatch = filterMsixSafeEnv(job.env);
    for (const dirCandidate of [safePatch.CODEX_HOME, safePatch.CLAUDE_CONFIG_DIR]) {
      if (dirCandidate) {
        try { mkdir(dirCandidate, { recursive: true }); } catch {}
      }
    }
    const mergedEnv = { ...baseEnv, ...safePatch };
    const child = spawn(executable, cleanArgs, {
      shell: false,
      windowsHide: false,
      detached: true,
      stdio: 'ignore',
      env: mergedEnv,
    });
    child?.on?.('error', () => {});
    const pid = Number.isSafeInteger(child?.pid) && child.pid > 0 ? child.pid : null;
    if (!pid) {
      writeReceipt({ ok: false, errorCode: 'MSIX_SPAWN_NO_PID' });
      return { handled: true, ok: false, errorCode: 'MSIX_SPAWN_NO_PID' };
    }
    try { child?.unref?.(); } catch {}
    writeReceipt({ ok: true, pid });
    return { handled: true, ok: true, pid };
  } catch (err) {
    try { if (exists(jobPath)) unlink(jobPath); } catch {}
    const errorCode = typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code)
      ? err.code
      : 'MSIX_HELPER_SPAWN_FAILED';
    writeReceipt({ ok: false, errorCode });
    return { handled: true, ok: false, errorCode };
  }
}
