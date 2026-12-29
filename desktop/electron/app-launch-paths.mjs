import crypto from 'node:crypto';
import path from 'node:path';
import { originalFs } from './original-fs.mjs';

const {
  existsSync: defaultExists,
  mkdirSync: defaultMkdir,
  readFileSync: defaultReadFile,
  renameSync: defaultRename,
  statSync: defaultStat,
  unlinkSync: defaultUnlink,
  writeFileSync: defaultWriteFile,
} = originalFs;

export const MANAGED_LOCAL_LAUNCH_APP_IDS = Object.freeze([
  'antigravity',
  'codex-desktop',
  'claude-desktop',
  'cursor',
  'windsurf',
  'kiro',
  'copilot',
  'claude-code',
  'codex-cli',
  'gemini-desktop',
  'gemini-cli',
  'grok-cli',
  'antigravity-cli',
  'opencode',
  'opencode-desktop',
]);

const managedAppIdSet = new Set(MANAGED_LOCAL_LAUNCH_APP_IDS);
const VALID_SOURCES = new Set(['detected', 'manual']);
const VALID_KINDS = new Set(['exe', 'appx']);
const AUMID_PATTERN = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const WIN_EXECUTABLE_EXT_RE = /\.(?:exe|cmd|bat|com)$/i;
const MSIX_STORE_APP_IDS = new Set(['codex-desktop', 'claude-desktop']);

export const FORBIDDEN_DETECTED_SHELL_EXES = Object.freeze([
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'wscript.exe',
  'cscript.exe',
  'mshta.exe',
  'explorer.exe',
  'wt.exe',
  'conhost.exe',
  'rundll32.exe',
]);

const FORBIDDEN_DETECTED_SHELL_SET = new Set(FORBIDDEN_DETECTED_SHELL_EXES);
const FORBIDDEN_DETECTED_SCRIPT_EXT_RE = /\.(?:ps1|vbs|js|wsf|hta|lnk)$/i;

/**
 * Returns true if `rawPath` points to a generic Windows shell/script host (e.g. `powershell.exe`,
 * `cmd.exe`, `.ps1`, `.lnk`) that must never be cached or launched as an auto-detected IDE/agent binary.
 */
export function isForbiddenDetectedShellPath(rawPath) {
  const cleaned = cleanPathString(rawPath);
  if (!cleaned) return false;
  const base = path.win32.basename(cleaned).toLowerCase();
  return FORBIDDEN_DETECTED_SHELL_SET.has(base) || FORBIDDEN_DETECTED_SCRIPT_EXT_RE.test(base);
}

function isPoisonedDetectedEntry(appId, entry, targetPlatform = process.platform) {
  if (!entry || entry.source !== 'detected') return false;
  if (isForbiddenDetectedShellPath(entry.path)) return true;
  if (targetPlatform === 'win32' && MSIX_STORE_APP_IDS.has(appId)) {
    if (entry.kind !== 'appx' && /[\\/]WindowsApps[\\/]/i.test(entry.path)) {
      return true;
    }
    if (
      /\.(?:cmd|bat)$/i.test(entry.path)
      || /[\\/](?:\.local[\\/]bin|npm|pnpm|bun|volta|\.cargo[\\/]bin|node_modules)[\\/]/i.test(entry.path)
    ) {
      return true;
    }
  }
  return false;
}

const fail = (code, message) => Object.assign(new Error(message), { code });

function cleanPathString(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000\r\n]/.test(trimmed)) return '';
  return trimmed;
}

function cleanText(raw, maxLen = 260) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > maxLen) return null;
  return cleaned;
}

function isAppxPackagePath(value) {
  return typeof value === 'string' && /[\\/]Program Files[\\/]WindowsApps[\\/]/i.test(value);
}

function validateExecutableFile(filePath, { platform = process.platform, exists = defaultExists, stat = defaultStat, allowAppxVirtualPath = false } = {}) {
  const cleaned = cleanPathString(filePath);
  if (!cleaned) return { ok: false, reason: 'EMPTY_OR_INVALID_PATH' };

  const existsOnDisk = (() => {
    try { return Boolean(exists(cleaned)); } catch { return false; }
  })();

  if (!existsOnDisk) {
    if (allowAppxVirtualPath && platform === 'win32' && isAppxPackagePath(cleaned)) {
      return { ok: true, path: cleaned, virtualAppx: true };
    }
    return { ok: false, reason: 'NOT_FOUND' };
  }

  let st = null;
  try { st = stat(cleaned); } catch { st = null; }
  if (platform === 'darwin') {
    if (st?.isDirectory?.()) {
      if (!/\.app$/i.test(cleaned)) return { ok: false, reason: 'NOT_A_MAC_APP_BUNDLE' };
      return { ok: true, path: cleaned };
    }
    return { ok: true, path: cleaned };
  }

  if (st?.isDirectory?.()) {
    return { ok: false, reason: 'DIRECTORY_NOT_EXECUTABLE' };
  }
  if (platform === 'win32' && !WIN_EXECUTABLE_EXT_RE.test(cleaned)) {
    return { ok: false, reason: 'INVALID_WINDOWS_EXECUTABLE_EXT' };
  }
  return { ok: true, path: cleaned };
}

function normalizeEntry(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleanPath = cleanPathString(raw.path);
  if (!cleanPath) return null;
  const source = VALID_SOURCES.has(raw.source) ? raw.source : 'detected';
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : (isAppxPackagePath(cleanPath) || raw.aumid ? 'appx' : 'exe');
  const aumid = typeof raw.aumid === 'string' && AUMID_PATTERN.test(raw.aumid.trim()) ? raw.aumid.trim() : null;
  const packageFamilyName = cleanText(raw.packageFamilyName, 160);
  const appIdAttr = cleanText(raw.appId, 160);
  const executionAlias = cleanPathString(raw.executionAlias) || null;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : nowIso;

  return Object.freeze({
    path: cleanPath,
    source,
    kind,
    ...(aumid ? { aumid } : {}),
    ...(packageFamilyName ? { packageFamilyName } : {}),
    ...(appIdAttr ? { appId: appIdAttr } : {}),
    ...(executionAlias ? { executionAlias } : {}),
    updatedAt,
  });
}

function atomicWriteJson(filePath, data, { mkdir = defaultMkdir, writeFile = defaultWriteFile, rename = defaultRename, unlink = defaultUnlink } = {}) {
  mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const serialized = JSON.stringify(data, null, 2);
  writeFile(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
  try {
    rename(tmp, filePath);
  } catch (err) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) {
      try {
        writeFile(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
        try { unlink(tmp); } catch {}
        return;
      } catch {}
    }
    try { unlink(tmp); } catch {}
    throw err;
  }
}

/**
 * Persistent local launch path registry (`<userData>/app-launch-paths.json`).
 * Preserves valid user-specified manual overrides against automatic re-detection.
 */
export function createAppLaunchPathStore({
  filePath = null,
  platform: rawPlatform = process.platform,
  exists = defaultExists,
  stat = defaultStat,
  mkdir = defaultMkdir,
  readFile = defaultReadFile,
  writeFile = defaultWriteFile,
  rename = defaultRename,
  unlink = defaultUnlink,
  onChange = null,
  now = () => new Date().toISOString(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const platform = rawPlatform === 'windows' ? 'win32' : rawPlatform === 'macos' ? 'darwin' : rawPlatform;
  const currentIso = () => (typeof now === 'function' ? now() : String(now));
  const fsOps = { mkdir, writeFile, rename, unlink };

  let loaded = false;
  let scannedAt = null;
  let entries = Object.create(null);
  let scanTimer = null;
  let scanInFlight = null;

  function load() {
    if (loaded) return;
    loaded = true;
    if (!filePath || !exists(filePath)) return;
    let evictedPoisoned = false;
    try {
      const parsed = JSON.parse(readFile(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return;
      scannedAt = typeof parsed.scannedAt === 'string' && parsed.scannedAt.trim() ? parsed.scannedAt.trim() : null;
      const rawEntries = parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
        ? parsed.entries
        : {};
      const fallbackIso = currentIso();
      for (const [id, value] of Object.entries(rawEntries)) {
        if (!managedAppIdSet.has(id)) continue;
        const normalized = normalizeEntry(value, fallbackIso);
        if (!normalized) continue;
        if (isPoisonedDetectedEntry(id, normalized, platform)) {
          evictedPoisoned = true;
          continue;
        }
        entries[id] = normalized;
      }
    } catch {
      entries = Object.create(null);
      scannedAt = null;
    }
    if (evictedPoisoned) {
      try { persist(); } catch {}
    }
  }

  function persist() {
    if (!filePath) return;
    const cleanEntries = {};
    for (const id of Object.keys(entries).sort()) {
      cleanEntries[id] = entries[id];
    }
    atomicWriteJson(filePath, {
      version: 1,
      scannedAt,
      entries: cleanEntries,
    }, fsOps);
  }

  function assertManagedAppId(appId) {
    if (typeof appId !== 'string' || !managedAppIdSet.has(appId)) {
      throw fail('APP_LAUNCH_PATH_UNSUPPORTED_APP', '不支持配置启动路径的应用标识。');
    }
    return appId;
  }

  function isEntryValid(entry) {
    if (!entry) return false;
    if (entry.kind === 'appx') {
      if (isAppxPackagePath(entry.path)) {
        try { return Boolean(exists(entry.path)); } catch { return false; }
      }
      if (entry.executionAlias) {
        try { if (exists(entry.executionAlias)) return true; } catch {}
      }
      if (entry.path) {
        try { if (exists(entry.path)) return true; } catch {}
      }
      return false;
    }
    return validateExecutableFile(entry.path, { platform, exists, stat }).ok;
  }

  function get(appId) {
    load();
    if (typeof appId !== 'string' || !managedAppIdSet.has(appId)) return null;
    const entry = entries[appId];
    if (!entry) return null;
    if (isPoisonedDetectedEntry(appId, entry, platform)) {
      delete entries[appId];
      try { persist(); } catch {}
      return null;
    }
    if (!isEntryValid(entry)) return null;
    return entry;
  }

  function getRaw(appId) {
    load();
    if (typeof appId !== 'string' || !managedAppIdSet.has(appId)) return null;
    return entries[appId] || null;
  }

  function notifyChange(payload) {
    if (typeof onChange !== 'function') return;
    try { onChange(payload); } catch {}
  }

  function setDetected(appId, record = {}) {
    load();
    if (typeof appId !== 'string' || !managedAppIdSet.has(appId)) return null;
    const existing = entries[appId];
    if (existing?.source === 'manual' && isEntryValid(existing)) {
      // Never overwrite a valid user-specified manual executable path.
      return existing;
    }
    const normalized = normalizeEntry({
      ...record,
      source: 'detected',
      updatedAt: currentIso(),
    }, currentIso());
    if (!normalized) return null;
    if (isPoisonedDetectedEntry(appId, normalized, platform)) return null;
    if (!isEntryValid(normalized)) return null;
    const changed = !existing
      || existing.path !== normalized.path
      || existing.source !== normalized.source
      || existing.kind !== normalized.kind
      || (existing.aumid || null) !== (normalized.aumid || null)
      || (existing.executionAlias || null) !== (normalized.executionAlias || null);
    entries[appId] = normalized;
    try { persist(); } catch {}
    if (changed) notifyChange({ action: 'detected', appId, entry: normalized });
    return normalized;
  }

  function setManual(appId, rawPath) {
    load();
    const id = assertManagedAppId(appId);
    const check = validateExecutableFile(rawPath, { platform, exists, stat, allowAppxVirtualPath: false });
    if (!check.ok) {
      throw fail('APP_LAUNCH_PATH_INVALID', check.reason === 'NOT_FOUND'
        ? '所选可执行文件不存在，请重新选择有效的应用文件。'
        : '所选文件不是有效的应用可执行文件，请重新选择。');
    }
    const existing = entries[id];
    const entry = normalizeEntry({
      path: check.path,
      source: 'manual',
      kind: 'exe',
      updatedAt: currentIso(),
    }, currentIso());
    const changed = !existing || existing.path !== entry.path || existing.source !== entry.source;
    entries[id] = entry;
    persist();
    if (changed) notifyChange({ action: 'manual', appId: id, entry });
    return entry;
  }

  function clear(appId) {
    load();
    const id = assertManagedAppId(appId);
    const existed = Boolean(entries[id]);
    delete entries[id];
    if (existed) {
      try { persist(); } catch {}
      notifyChange({ action: 'clear', appId: id, entry: null });
    }
    return Object.freeze({ appId: id, cleared: existed });
  }

  function list() {
    load();
    const result = {};
    for (const id of MANAGED_LOCAL_LAUNCH_APP_IDS) {
      const raw = entries[id] || null;
      if (!raw) {
        result[id] = null;
        continue;
      }
      result[id] = Object.freeze({
        ...raw,
        valid: isEntryValid(raw),
      });
    }
    return Object.freeze({
      scannedAt,
      entries: Object.freeze(result),
    });
  }

  function hasInitialScan() {
    load();
    return Boolean(scannedAt);
  }

  function markScanned() {
    load();
    scannedAt = currentIso();
    try { persist(); } catch {}
    return scannedAt;
  }

  async function runInitialScan(adapters = [], detectFn = null) {
    load();
    if (scanInFlight) return scanInFlight;
    if (typeof detectFn !== 'function' || !Array.isArray(adapters)) {
      return { scanned: false, detectedCount: 0 };
    }
    scanInFlight = (async () => {
      let detectedCount = 0;
      for (const adapter of adapters) {
        if (!adapter || !managedAppIdSet.has(adapter.id)) continue;
        if (get(adapter.id)) continue;
        try {
          const res = await detectFn(adapter);
          if (res?.status === 'installed') detectedCount += 1;
        } catch {}
      }
      markScanned();
      return Object.freeze({ scanned: true, detectedCount, scannedAt });
    })();
    try {
      return await scanInFlight;
    } finally {
      scanInFlight = null;
    }
  }

  function scheduleBackgroundScan(adapters = [], detectFn = null, { delayMs = 1500, force = false } = {}) {
    load();
    if (!force && scannedAt) return false;
    if (scanTimer !== null) return true;
    const boundedDelay = Math.max(0, Math.min(30_000, Number(delayMs) || 0));
    scanTimer = setTimer(() => {
      scanTimer = null;
      void runInitialScan(adapters, detectFn).catch(() => {});
    }, boundedDelay);
    scanTimer?.unref?.();
    return true;
  }

  function dispose() {
    if (scanTimer !== null) {
      clearTimer(scanTimer);
      scanTimer = null;
    }
  }

  return Object.freeze({
    get,
    getRaw,
    setDetected,
    setManual,
    clear,
    list,
    hasInitialScan,
    markScanned,
    runInitialScan,
    scheduleBackgroundScan,
    dispose,
  });
}
