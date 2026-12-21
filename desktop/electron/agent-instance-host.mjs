import crypto from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { buildAgentProfile, createAgentProfileStore, materializeAgentProfile } from './agent-profiles.mjs';
import { getBuiltInAgentAdapter, listWorkbenchAgentAdapters } from './builtin-agent-adapters.mjs';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';
import {
  buildSafeLaunchAugmentation,
  resolveInstanceProfileDir,
} from './safe-environment.mjs';

const requireFromHere = createRequire(import.meta.url);
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const clone = value => structuredClone(value);
const allowedCreateKeys = new Set(['alias', 'appId', 'credentialSlotIds', 'relayId']);

const DEFAULT_ELECTRON_USER_DATA_FOLDERS = Object.freeze({
  antigravity: ['Antigravity', 'Antigravity IDE'],
  'codex-desktop': ['Codex', 'ChatGPT'],
  'claude-desktop': ['Claude'],
  'claude-dot': ['Claude Dot', 'claude-dot'],
  cursor: ['Cursor'],
  windsurf: ['Windsurf'],
  kiro: ['Kiro'],
  copilot: ['Code'],
  'muse-desktop': ['Muse'],
});

const DEFAULT_MSIX_PACKAGE_PREFIXES = Object.freeze({
  'codex-desktop': ['OpenAI.Codex_'],
  'claude-desktop': ['Claude_'],
});

/**
 * Resolve existing host Chromium `userDataDir` paths for built-in Electron desktop agents
 * (standard %APPDATA% / Application Support / ~/.config dirs plus Windows MSIX LocalCache dirs).
 */
export function resolveDefaultElectronUserDataDirs(appId, {
  platform = ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || 'windows'),
  env = process.env,
  homeDir = os.homedir(),
  appDataDir = null,
  localAppDataDir = null,
} = {}) {
  const folders = DEFAULT_ELECTRON_USER_DATA_FOLDERS[appId];
  if (!folders) return [];
  const baseDir = appDataDir || (
    platform === 'windows' || platform === 'win32'
      ? (env?.APPDATA || path.join(homeDir, 'AppData', 'Roaming'))
      : (platform === 'macos' || platform === 'darwin')
        ? path.join(homeDir, 'Library', 'Application Support')
        : (env?.XDG_CONFIG_HOME || path.join(homeDir, '.config'))
  );
  const candidates = [];
  for (const folder of folders) {
    candidates.push(path.join(baseDir, folder));
  }
  if (platform === 'windows' || platform === 'win32') {
    const msixPrefixes = DEFAULT_MSIX_PACKAGE_PREFIXES[appId];
    if (msixPrefixes) {
      const localBase = localAppDataDir || env?.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
      const packagesRoot = path.join(localBase, 'Packages');
      if (existsSync(packagesRoot)) {
        try {
          for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            if (!msixPrefixes.some(prefix => entry.name.startsWith(prefix))) continue;
            for (const folder of folders) {
              candidates.push(path.join(packagesRoot, entry.name, 'LocalCache', 'Roaming', folder));
            }
          }
        } catch {}
      }
    }
  }
  const seen = new Set();
  const existing = [];
  const isWin = platform === 'windows' || platform === 'win32';
  for (const dir of candidates) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (existsSync(dir)) existing.push(dir);
    } catch {}
  }
  return existing;
}

const DEFAULT_IDE_DIR_CANDIDATES = Object.freeze({
  antigravity: ['Antigravity IDE', 'Antigravity'],
  cursor: ['Cursor'],
  windsurf: ['Windsurf'],
  kiro: ['Kiro'],
});

const SENSITIVE_VSCDB_DELETE_SQL = `
  DELETE FROM ItemTable
  WHERE key LIKE 'cursorAuth/%'
     OR key = 'windsurfAuthStatus'
     OR key LIKE 'codeium.%'
     OR key = 'antigravityAuthStatus'
     OR key LIKE 'antigravity.%'
     OR key LIKE 'google.antigravity%'
     OR key LIKE 'gemini.%'
     OR key LIKE 'jetskiStateSync.%'
     OR key LIKE 'kiro.%'
     OR key LIKE 'aws.%'
     OR key LIKE 'github.auth%'
     OR key LIKE 'microsoft.auth%'
     OR key LIKE 'secret://%'
     OR key IN (
       'telemetry.machineId',
       'telemetry.macMachineId',
       'telemetry.devDeviceId',
       'telemetry.sqmId',
       'telemetry.firstSessionDate',
       'telemetry.currentSessionDate',
       'telemetry.lastSessionDate',
       'storage.serviceMachineId'
     )
`;

function loadSqliteModule() {
  try {
    return requireFromHere('node:sqlite');
  } catch {
    return null;
  }
}

function sanitizeClonedStateDb(tmpDbPath) {
  const sqliteMod = loadSqliteModule();
  if (!sqliteMod) {
    throw fail('SQLITE_UNAVAILABLE', 'node:sqlite 不可用，拒绝原样复制主实例状态库。');
  }
  const db = new sqliteMod.DatabaseSync(tmpDbPath);
  try {
    const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='ItemTable'").get();
    if (hasTable?.ok === 1) {
      db.exec(SENSITIVE_VSCDB_DELETE_SQL);
    }
  } finally {
    try { db.close(); } catch {}
  }
}

/**
 * Warm up a secondary IDE profile's state.vscdb by copying the main IDE UI database
 * and strictly scrubbing auth/account/telemetry keys before placing it in profileDir.
 */
export function seedSecondaryIdeStateDb(appId, profileDir, platform, appDataDir) {
  if (!profileDir || !DEFAULT_IDE_DIR_CANDIDATES[appId]) return false;
  try {
    const targetDb = path.join(profileDir, 'User', 'globalStorage', 'state.vscdb');
    if (existsSync(targetDb)) return false;
    const baseDir = appDataDir || (
      platform === 'windows' ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
        : platform === 'macos' ? path.join(os.homedir(), 'Library', 'Application Support')
        : path.join(os.homedir(), '.config')
    );
    for (const folder of DEFAULT_IDE_DIR_CANDIDATES[appId]) {
      const sourceDb = path.join(baseDir, folder, 'User', 'globalStorage', 'state.vscdb');
      if (existsSync(sourceDb)) {
        mkdirSync(path.dirname(targetDb), { recursive: true });
        const tmpDb = `${targetDb}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
          copyFileSync(sourceDb, tmpDb);
          sanitizeClonedStateDb(tmpDb);
          renameSync(tmpDb, targetDb);
          return true;
        } catch {
          try { unlinkSync(tmpDb); } catch {}
          return false;
        }
      }
    }
    return false;
  } catch {
    // Best-effort warmup only; never block secondary launch or copy unsanitized DB.
    return false;
  }
}

export function createAgentInstanceHost({
  platform,
  launcher,
  isAuthenticated = () => false,
  isProxyReady = () => false,
  environmentModeProvider = () => 'safe_tunnel',
  exitRouteResolver = null,
  relayResolver = () => null,
  scopeProvider = () => null,
  onManagedExecutable = null,
  onInstanceExit = null,
  profileRootDir = null,
  now = Date.now,
} = {}) {
  if (!platform || !launcher || typeof launcher.plan !== 'function' || typeof launcher.launch !== 'function') throw fail('AGENT_INSTANCE_CONFIGURATION_INVALID');
  const profiles = createAgentProfileStore();
  const records = new Map();
  const children = new Map();
  const shellActivatedIds = new Set();

  function adapters() {
    return listWorkbenchAgentAdapters(platform).map(item => ({
      id: item.id,
      name: item.name,
      category: item.category || 'coding',
      adapter: item.template.adapter,
      relayProtocol: item.relayProtocol ?? null,
    }));
  }

  function buildProfileFromInput(input = {}) {
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !allowedCreateKeys.has(key))) throw fail('PROFILE_INPUT_NOT_ALLOWED');
    const adapter = getBuiltInAgentAdapter(input.appId, platform);
    const args = { alias: input.alias, app: adapter, credentialSlotIds: input.credentialSlotIds, now };
    if (input.relayId !== undefined) args.relayId = input.relayId;
    return buildAgentProfile(args);
  }

  function create(input = {}) {
    return profiles.create(buildProfileFromInput(input));
  }

  function ensure(input = {}) {
    return profiles.ensure(buildProfileFromInput(input));
  }

  function list() {
    return profiles.list().map(profile => {
      const runtime = records.get(profile.id) ? clone(records.get(profile.id)) : null;
      return {
        ...profile,
        status: runtime ? runtime.status : profile.status,
        pid: runtime ? runtime.pid : null,
        activation: runtime ? runtime.activation : (profile.adapter === 'electron-launch' ? 'restart-required' : 'immediate'),
        error: runtime ? runtime.error : null,
        runtime,
      };
    });
  }

  function status(id) { return records.has(id) ? clone(records.get(id)) : null; }

  async function inspect(appId) {
    const adapter = getBuiltInAgentAdapter(appId, platform);
    const plan = launcher.plan(adapter);
    const detected = typeof launcher.detect === 'function' ? await launcher.detect(adapter) : { status: 'unknown' };
    return Object.freeze({
      appId: plan.appId,
      status: detected.status,
      activation: plan.activation,
      path: detected.path ?? null,
      command: detected.command ?? plan.command,
      ...(detected.source ? { source: detected.source } : {}),
      ...(detected.kind ? { kind: detected.kind } : {}),
    });
  }

  function bindChildRecord({ id, profile, plan, child, existingRecord = null }) {
    if (!child || typeof child.once !== 'function') throw fail('AGENT_START_FAILED', '应用实例未能启动。');
    const isShellActivated = Boolean(child.dingtuShellActivated);
    const record = existingRecord || {
      id,
      appId: profile.appId,
      status: 'starting',
      activation: plan.activation,
      pid: null,
      error: null,
    };
    record.pid = Number.isSafeInteger(child.pid) ? child.pid : null;
    record.error = null;
    records.set(id, record);
    children.set(id, child);
    if (isShellActivated) shellActivatedIds.add(id);
    else shellActivatedIds.delete(id);
    child.once('spawn', () => { if (records.get(id) === record) record.status = 'running'; });
    child.once('error', () => {
      if (records.get(id) === record) {
        children.delete(id);
        shellActivatedIds.delete(id);
        record.status = 'failed';
        record.error = 'spawn_error';
        try { onInstanceExit?.({ id, appId: profile.appId, shellActivated: isShellActivated, exitCode: null }); } catch {}
      }
    });
    child.once('exit', (code, signal) => {
      if (records.get(id) !== record) return;
      children.delete(id);
      shellActivatedIds.delete(id);
      record.status = code === 0 ? 'stopped' : 'failed';
      record.error = code === 0 ? null : (signal ? `signal:${signal}` : `code:${code ?? 'unknown'}`);
      try { onInstanceExit?.({ id, appId: profile.appId, shellActivated: isShellActivated, exitCode: code }); } catch {}
    });
    return clone(record);
  }

  function start(id, launchOptions = {}) {
    if (typeof id !== 'string' || !id) throw fail('AGENT_INSTANCE_NOT_FOUND');
    const profile = profiles.get(id); if (!profile) throw fail('AGENT_INSTANCE_NOT_FOUND', '应用实例不存在。');
    const current = records.get(id);
    if (current && ['starting', 'running', 'stopping'].includes(current.status) && !shellActivatedIds.has(id)) {
      throw fail('AGENT_ALREADY_RUNNING', '应用实例已经在运行。');
    }
    if (isAuthenticated() !== true) throw fail('AUTH_REQUIRED', '请先完成桌面登录。');
    const rawMode = environmentModeProvider();
    const mode = rawMode === 'own_network' ? 'own_network' : 'safe_tunnel';
    const tunnelMode = isTunnelEnvironmentMode(mode);
    if (tunnelMode && isProxyReady() !== true) throw fail('LOCAL_PROXY_NOT_READY', '本机 17899 代理尚未就绪。');

    const adapter = getBuiltInAgentAdapter(profile.appId, platform);
    const plan = materializeAgentProfile(profile, adapter);

    let childOrPromise;
    const resolvedRoute = (tunnelMode && typeof exitRouteResolver === 'function')
      ? exitRouteResolver({
        appId: profile.appId,
        instanceId: profile.id,
        accountId: launchOptions?.accountId || profile.id,
      })
      : null;
    const proxyUrl = tunnelMode ? (launchOptions?.proxyUrl ?? resolvedRoute?.proxyUrl ?? null) : null;
    const proxyLabel = tunnelMode ? (launchOptions?.proxyLabel ?? resolvedRoute?.proxyLabel ?? null) : null;
    const scope = scopeProvider();
    let relayEndpoint = null;
    if (profile.relayId) {
      relayEndpoint = relayResolver(profile.relayId);
      if (!relayEndpoint) throw fail('RELAY_NOT_AVAILABLE', '所选定途自有中转站暂不可用，请在设置中刷新中转站目录。');
    }

    const useSafeAugmentation = typeof launcher.launchWithSafeContext === 'function';
    if (useSafeAugmentation) {
      const isDefaultInstance = profile.id === 'main'
        || profile.id === 'default'
        || profile.id === `${profile.appId}-main`
        || profile.id === `${profile.appId}-default`;
      const profileDir = !isDefaultInstance && profileRootDir && scope
        ? resolveInstanceProfileDir({ rootDir: profileRootDir, scope, appId: profile.appId, instanceId: profile.id })
        : null;
      if (profileDir && adapter.template.adapter === 'electron-launch') {
        seedSecondaryIdeStateDb(profile.appId, profileDir, platform);
      }
      const augmentation = buildSafeLaunchAugmentation({
        mode,
        adapter: adapter.template.adapter,
        appId: profile.appId,
        ...(proxyUrl ? { proxyUrl } : {}),
        ...(proxyLabel ? { proxyLabel } : {}),
        profileDir,
        relayEndpoint,
      });
      const callerExtraArgs = Array.isArray(launchOptions?.extraArgs)
        ? launchOptions.extraArgs.filter(arg => typeof arg === 'string' && arg.length > 0 && arg.length <= 512 && !/[\r\n\u0000]/.test(arg))
        : [];
      const mergedAugmentation = callerExtraArgs.length
        ? { ...augmentation, extraArgs: [...(augmentation.extraArgs || []), ...callerExtraArgs] }
        : augmentation;
      childOrPromise = launcher.launchWithSafeContext(adapter, mergedAugmentation);
    } else {
      childOrPromise = launcher.launch(adapter);
    }

    if (childOrPromise && typeof childOrPromise.then === 'function') {
      const pendingRecord = { id, appId: profile.appId, status: 'starting', activation: plan.activation, pid: null, error: null };
      records.set(id, pendingRecord);
      return Promise.resolve(childOrPromise)
        .then(resolvedChild => bindChildRecord({
          id,
          profile,
          plan,
          child: resolvedChild,
          existingRecord: pendingRecord,
        }))
        .catch(err => {
          if (records.get(id) === pendingRecord) {
            records.delete(id);
            children.delete(id);
            shellActivatedIds.delete(id);
          }
          throw err;
        });
    }

    return bindChildRecord({ id, profile, plan, child: childOrPromise });
  }

  function stop(id) {
    const profile = profiles.get(id); if (!profile) throw fail('AGENT_INSTANCE_NOT_FOUND', '应用实例不存在。');
    const record = records.get(id); if (!record || !['starting', 'running'].includes(record.status)) return clone(record || { id, appId: profile.appId, status: 'stopped', activation: profile.adapter === 'electron-launch' ? 'restart-required' : 'immediate', pid: null, error: null });
    if (shellActivatedIds.has(id)) {
      shellActivatedIds.delete(id);
      children.delete(id);
      record.status = 'stopped';
      record.error = null;
      return clone(record);
    }
    record.status = 'stopping';
    const child = children.get(id);
    if (!child || typeof child.kill !== 'function') throw fail('AGENT_STOP_UNAVAILABLE', '应用实例无法停止。');
    try { child.kill(); } catch { record.status = 'failed'; record.error = 'stop_error'; throw fail('AGENT_STOP_FAILED', '应用实例停止失败。'); }
    return clone(record);
  }

  function resolveTargetAppIds(appId) {
    if (appId === 'codex-cli') return new Set(['codex-cli']);
    if (appId === 'codex' || appId === 'codex-desktop') return new Set(['codex', 'codex-desktop']);
    return new Set([appId]);
  }

  function stopAllForApp(appId) {
    if (typeof appId !== 'string' || !appId) return [];
    const targetIds = resolveTargetAppIds(appId);
    const stopped = [];
    for (const [id, record] of records.entries()) {
      if (!targetIds.has(record.appId)) continue;
      if (['starting', 'running'].includes(record.status)) {
        try { stopped.push(stop(id)); } catch {}
      } else if (record.status === 'stopping') {
        stopped.push(clone(record));
      }
    }
    return stopped;
  }

  function forceClearApp(appId) {
    if (typeof appId !== 'string' || !appId) return 0;
    const targetIds = resolveTargetAppIds(appId);
    let cleared = 0;
    for (const [id, record] of records.entries()) {
      if (!targetIds.has(record.appId)) continue;
      if (['starting', 'running', 'stopping'].includes(record.status)) {
        children.delete(id);
        shellActivatedIds.delete(id);
        record.status = 'stopped';
        record.error = null;
        cleared += 1;
      }
    }
    return cleared;
  }

  function remove(id) {
    const current = records.get(id); if (current && ['starting', 'running', 'stopping'].includes(current.status)) throw fail('AGENT_ACTIVE', '应用实例仍在运行。');
    records.delete(id);
    return profiles.remove(id);
  }

  return Object.freeze({ adapters, create, ensure, list, status, inspect, start, stop, stopAllForApp, forceClearApp, remove });
}
