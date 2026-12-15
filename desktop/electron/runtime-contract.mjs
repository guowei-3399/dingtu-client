import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

export const LOCAL_PROXY = Object.freeze({
  host: '127.0.0.1',
  port: 17899,
  http: 'http://127.0.0.1:17899',
  socks5: 'socks5://127.0.0.1:17899',
});

export const EXIT_POOL_LOCAL_PORT_START = 17901;
export const EXIT_POOL_LOCAL_PORT_END = 17916;
export const MAX_EXIT_POOL_SIZE = 16;

export function isAllowedDingtuLoopbackPort(port) {
  return Number.isInteger(port)
    && (port === LOCAL_PROXY.port || (port >= EXIT_POOL_LOCAL_PORT_START && port <= EXIT_POOL_LOCAL_PORT_END));
}

export function isAllowedDingtuProxyUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.hostname !== LOCAL_PROXY.host) return false;
    const port = Number(parsed.port);
    return isAllowedDingtuLoopbackPort(port);
  } catch {
    return false;
  }
}

export function assertLocalProxyPort(value) {
  const port = Number(value ?? LOCAL_PROXY.port);
  if (port !== LOCAL_PROXY.port) throw new Error('NOYA_LOCAL_PROXY_PORT must remain 17899');
  return LOCAL_PROXY.port;
}

export function resolveControlBase(value, { production = false } = {}) {
  if (typeof value !== 'string') throw new Error('NOYA_API_BASE must be a URL string');
  const raw = value.trim();
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { throw new Error('NOYA_API_BASE must be an absolute URL'); }
  const trustedHosts = ['dingtu.noyapi.cn', 'noyapi.cn', 'www.noyapi.cn'];
  if (production && url.protocol !== 'https:') throw new Error('NOYA_API_BASE must use HTTPS in production');
  if (production && !trustedHosts.includes(url.hostname)) throw new Error('NOYA_API_BASE host is not trusted in production');
  if (raw.length > 2048 || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('NOYA_API_BASE is not allowed');
  return url.toString().replace(/\/$/, '');
}

export function resolvePortalUrl(value, { production = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('NOYA_PORTAL_URL is not allowed');
  let url;
  try { url = new URL(value); } catch { throw new Error('NOYA_PORTAL_URL must be an absolute URL'); }
  const localHosts = ['127.0.0.1', 'localhost'];
  const productionHosts = ['dingtu.noyapi.cn', 'noyapi.cn', 'www.noyapi.cn'];
  const hostAllowed = production ? productionHosts.includes(url.hostname) : localHosts.includes(url.hostname);
  if (!hostAllowed || (production && url.protocol !== 'https:') || (!production && !['http:', 'https:'].includes(url.protocol))
      || url.username || url.password || url.search || url.hash || url.pathname !== '/assistant/') {
    throw new Error('NOYA_PORTAL_URL is not allowed');
  }
  return url.toString();
}

// Only public, validated metadata is passed through Electron's renderer argv.
// Credentials and user-supplied proxy objects never enter this allowlisted payload.
export function buildPreloadArguments({ platform, apiBase = '', localProxyPort, production = false } = {}) {
  const platforms = { win32: 'windows', darwin: 'macos', linux: 'linux' };
  if (typeof platform !== 'string' || !Object.hasOwn(platforms, platform)) throw new Error('Unsupported Noya desktop platform');
  const desktopPlatform = platforms[platform];
  assertLocalProxyPort(localProxyPort);
  const config = {
    version: 1,
    platform: desktopPlatform,
    apiBase: resolveControlBase(apiBase, { production }),
    localProxy: LOCAL_PROXY,
  };
  return Object.freeze(['--noya-desktop-config=' + encodeURIComponent(JSON.stringify(config))]);
}

export function resolveSingBoxBinary({ runtimeDir, platform = process.platform, arch = process.arch } = {}) {
  if (typeof runtimeDir !== 'string' || !runtimeDir.trim()) return '';
  const targets = {
    'win32:x64': ['win32-x64', 'sing-box.exe'],
    'darwin:arm64': ['darwin-arm64', 'sing-box'],
    'darwin:x64': ['darwin-x64', 'sing-box'],
    'linux:x64': ['linux-x64', 'sing-box'],
    'linux:arm64': ['linux-arm64', 'sing-box'],
  };
  const key = `${platform}:${arch}`;
  if (!Object.hasOwn(targets, key)) return '';
  const [subdir, executable] = targets[key];
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  return pathImpl.join(runtimeDir, subdir, executable);
}

export const WINDOWS_X64_SING_BOX_FILES = Object.freeze([
  Object.freeze({
    name: 'sing-box.exe',
    bytes: 81947136,
    sha256: '7bbef1dea9189ee12799ae834ea4b4658355da25c47a21ad8804904c0ccd9410',
  }),
  Object.freeze({
    name: 'libcronet.dll',
    bytes: 9529344,
    sha256: '3217c6260fbca5f16072e0b79735742f40109a63bb0ff88fd6b96dd6b54a2928',
  }),
]);

const runtimeFileHashCache = new Map();

function verifyWindowsRuntimeFile(filePath, spec) {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'invalid_path' };
  let st;
  try {
    st = statSync(filePath);
  } catch {
    runtimeFileHashCache.delete(filePath);
    return { ok: false, reason: 'missing' };
  }
  if (!st.isFile() || st.size !== spec.bytes) {
    runtimeFileHashCache.delete(filePath);
    return { ok: false, reason: 'size_mismatch' };
  }
  const cached = runtimeFileHashCache.get(filePath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.sha256 === spec.sha256
      ? { ok: true, cached: true }
      : { ok: false, reason: 'hash_mismatch' };
  }
  let digest;
  try {
    digest = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    runtimeFileHashCache.delete(filePath);
    return { ok: false, reason: 'read_error' };
  }
  if (runtimeFileHashCache.size >= 64) {
    const oldestKey = runtimeFileHashCache.keys().next().value;
    if (oldestKey !== undefined) runtimeFileHashCache.delete(oldestKey);
  }
  runtimeFileHashCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, sha256: digest });
  return digest === spec.sha256
    ? { ok: true, cached: false }
    : { ok: false, reason: 'hash_mismatch' };
}

function isVerifiedWindowsSubdir(subdirPath) {
  if (typeof subdirPath !== 'string' || !subdirPath.trim()) return false;
  return WINDOWS_X64_SING_BOX_FILES.every(spec =>
    verifyWindowsRuntimeFile(path.win32.join(subdirPath, spec.name), spec).ok,
  );
}

/**
 * Ensures Windows x64 `sing-box.exe` + `libcronet.dll` reside in a verified persistent
 * directory (outside `%TEMP%`), self-healing corrupted/missing files from the bundled runtime.
 * Leaves non-win32:x64 platforms untouched.
 */
export function ensureVerifiedWindowsSingBoxRuntime({
  bundledRuntimeDir = '',
  persistentRuntimeDir = '',
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const bundledBinary = resolveSingBoxBinary({ runtimeDir: bundledRuntimeDir, platform, arch });
  if (platform !== 'win32' || arch !== 'x64') {
    return Object.freeze({
      ok: Boolean(bundledBinary),
      source: 'bundled',
      binaryPath: bundledBinary,
      repairedFiles: Object.freeze([]),
    });
  }

  const bundledSubdir = typeof bundledRuntimeDir === 'string' && bundledRuntimeDir.trim()
    ? path.win32.join(bundledRuntimeDir.trim(), 'win32-x64')
    : '';
  const persistentSubdir = typeof persistentRuntimeDir === 'string' && persistentRuntimeDir.trim()
    ? path.win32.join(persistentRuntimeDir.trim(), 'win32-x64')
    : '';
  const repairedFiles = [];

  if (persistentSubdir && bundledSubdir) {
    for (const spec of WINDOWS_X64_SING_BOX_FILES) {
      const destPath = path.win32.join(persistentSubdir, spec.name);
      if (verifyWindowsRuntimeFile(destPath, spec).ok) continue;
      const srcPath = path.win32.join(bundledSubdir, spec.name);
      if (!verifyWindowsRuntimeFile(srcPath, spec).ok) continue;
      const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        mkdirSync(persistentSubdir, { recursive: true });
        copyFileSync(srcPath, tmpPath);
        if (!verifyWindowsRuntimeFile(tmpPath, spec).ok) {
          throw new Error('Staged Windows runtime hash verification failed');
        }
        renameSync(tmpPath, destPath);
        runtimeFileHashCache.delete(tmpPath);
        runtimeFileHashCache.delete(destPath);
        if (verifyWindowsRuntimeFile(destPath, spec).ok) {
          repairedFiles.push(spec.name);
        }
      } catch {
        runtimeFileHashCache.delete(tmpPath);
        runtimeFileHashCache.delete(destPath);
        try { unlinkSync(tmpPath); } catch {}
      }
    }
  }

  if (isVerifiedWindowsSubdir(persistentSubdir)) {
    return Object.freeze({
      ok: true,
      source: 'persistent',
      binaryPath: path.win32.join(persistentSubdir, 'sing-box.exe'),
      repairedFiles: Object.freeze(repairedFiles),
    });
  }
  if (isVerifiedWindowsSubdir(bundledSubdir)) {
    return Object.freeze({
      ok: true,
      source: 'bundled',
      binaryPath: path.win32.join(bundledSubdir, 'sing-box.exe'),
      repairedFiles: Object.freeze(repairedFiles),
    });
  }
  return Object.freeze({
    ok: false,
    source: 'missing',
    binaryPath: '',
    repairedFiles: Object.freeze(repairedFiles),
  });
}
