import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';
import { originalFs as fsSync } from './original-fs.mjs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as defaultPause } from 'node:timers/promises';
import { resolveWinHelperPath } from './win-helper-path.mjs';

const CODEX_DESKTOP_ENTRY = Object.freeze({
  win32: Object.freeze([
    Object.freeze({ image: 'Codex.exe', pathPattern: 'Programs[\\\\/]Codex|WindowsApps[\\\\/]OpenAI\\.Codex' }),
    Object.freeze({ image: 'codex-desktop.exe' }),
    Object.freeze({ image: 'ChatGPT.exe', pathPattern: 'OpenAI\\.Codex|WindowsApps' }),
    Object.freeze({
      image: 'codex-command-runner.exe',
      imagePattern: '^codex-command-runner(?:-[A-Za-z0-9._-]+)?\\.exe$',
      pathPattern: 'OpenAI\\.Codex|[\\\\/]\\.codex[\\\\/]\\.sandbox-bin',
    }),
    Object.freeze({ image: 'codex-computer-use-swift.exe', pathPattern: 'OpenAI[\\\\/]Codex|OpenAI\\.Codex' }),
    Object.freeze({ image: 'codex-windows-sandbox-service.exe', pathPattern: 'OpenAI\\.Codex' }),
    Object.freeze({ image: 'codex-code-mode-host.exe', pathPattern: 'OpenAI[\\\\/]Codex|OpenAI\\.Codex' }),
    Object.freeze({ image: 'codex.exe', pathPattern: 'OpenAI[\\\\/]Codex|OpenAI\\.Codex' }),
  ]),
  darwin: Object.freeze(['Codex']),
  linux: Object.freeze(['codex-desktop']),
});

const CODEX_CLI_ENTRY = Object.freeze({
  win32: Object.freeze([
    Object.freeze({ image: 'codex.exe', pathPattern: '(?:npm|pnpm|bun|volta|\\.local|node_modules)' }),
  ]),
  darwin: Object.freeze(['codex']),
  linux: Object.freeze(['codex']),
});

export const APP_PROCESS_ALLOWLIST = Object.freeze({
  codex: CODEX_DESKTOP_ENTRY,
  'codex-desktop': CODEX_DESKTOP_ENTRY,
  'codex-cli': CODEX_CLI_ENTRY,
  antigravity: Object.freeze({
    win32: Object.freeze([
      Object.freeze({ image: 'Antigravity.exe' }),
      Object.freeze({ image: 'Antigravity IDE.exe' }),
      Object.freeze({ image: 'agy.exe' }),
      Object.freeze({ image: 'language_server_windows_x64.exe', pathPattern: 'antigravity' }),
      Object.freeze({ image: 'language_server_windows_arm64.exe', pathPattern: 'antigravity' }),
      Object.freeze({ image: 'language_server.exe', pathPattern: 'antigravity' }),
    ]),
    darwin: Object.freeze(['Antigravity', 'agy', 'language_server_macos_arm64', 'language_server_macos_x64']),
    linux: Object.freeze(['antigravity', 'agy', 'language_server_linux_x64', 'language_server_linux_arm64']),
  }),
  cursor: Object.freeze({
    win32: Object.freeze([Object.freeze({ image: 'Cursor.exe' })]),
    darwin: Object.freeze(['Cursor']),
    linux: Object.freeze(['cursor']),
  }),
  windsurf: Object.freeze({
    win32: Object.freeze([Object.freeze({ image: 'Windsurf.exe' })]),
    darwin: Object.freeze(['Windsurf']),
    linux: Object.freeze(['windsurf']),
  }),
  kiro: Object.freeze({
    win32: Object.freeze([Object.freeze({ image: 'Kiro.exe' })]),
    darwin: Object.freeze(['Kiro']),
    linux: Object.freeze(['kiro']),
  }),
  'claude-desktop': Object.freeze({
    win32: Object.freeze([
      Object.freeze({ image: 'Claude.exe', pathPattern: 'AnthropicClaude|Programs[\\\\/]Claude|WindowsApps[\\\\/]Claude' }),
      Object.freeze({ image: 'claude-desktop.exe' }),
    ]),
    darwin: Object.freeze(['Claude']),
    linux: Object.freeze(['claude']),
  }),
  copilot: Object.freeze({
    win32: Object.freeze([Object.freeze({ image: 'Code.exe' })]),
    darwin: Object.freeze(['Code']),
    linux: Object.freeze(['code']),
  }),
  'opencode-desktop': Object.freeze({
    win32: Object.freeze([
      Object.freeze({ image: 'OpenCode.exe', pathPattern: 'Programs[\\\\/]OpenCode|Programs[\\\\/]opencode|OpenCode' }),
      Object.freeze({ image: 'opencode-desktop.exe' }),
    ]),
    darwin: Object.freeze(['OpenCode']),
    linux: Object.freeze(['opencode-desktop', 'OpenCode']),
  }),
  'gemini-desktop': Object.freeze({
    win32: Object.freeze([
      Object.freeze({ image: 'Gemini.exe', pathPattern: 'Google[\\\\/]Gemini|Programs[\\\\/]Gemini' }),
      Object.freeze({ image: 'GeminiAppLauncher.exe', pathPattern: 'Google[\\\\/]Gemini|Programs[\\\\/]Gemini' }),
      Object.freeze({ image: 'GeminiConnector.exe', pathPattern: 'Google[\\\\/]Gemini|Programs[\\\\/]Gemini' }),
      Object.freeze({ image: 'gemini-desktop.exe' }),
    ]),
    darwin: Object.freeze(['Gemini']),
    linux: Object.freeze(['gemini-desktop', 'Gemini']),
  }),
  'muse-desktop': Object.freeze({
    win32: Object.freeze([]),
    darwin: Object.freeze(['Muse']),
    linux: Object.freeze([]),
  }),
});

function runWinHelperJson(spawnFn, subcommand, payload, timeoutMs = 20_000, helperPath = null) {
  const helperExecutable = helperPath || resolveWinHelperPath({
    platform: 'win32',
    allowMissing: spawnFn !== defaultSpawn,
  });
  if (!helperExecutable) {
    return Promise.reject(Object.assign(new Error('Missing Windows helper executable'), { code: 'CLOSE_FAILED' }));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(helperExecutable, [subcommand], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(Object.assign(new Error('Failed to spawn dingtu-win-helper.exe'), { code: err?.code || 'CLOSE_FAILED' }));
      return;
    }
    let stdout = '';
    let settled = false;
    const boundedTimeout = Math.max(500, Math.min(60_000, Number(timeoutMs) || 20_000));
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(Object.assign(new Error('Process restarter timed out'), { code: 'PROCESS_CLOSE_TIMEOUT', timedOut: true }));
    }, boundedTimeout);

    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    try { child.stdin?.on?.('error', () => {}); } catch {}
    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(Object.assign(new Error(`Helper exited with code ${code}`), { code: 'CLOSE_FAILED' }));
        return;
      }
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) {
        reject(Object.assign(new Error('Process restarter returned empty output'), { code: 'CLOSE_FAILED' }));
        return;
      }
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(Object.assign(new Error('Process restarter returned invalid JSON'), { code: 'CLOSE_FAILED' }));
      }
    });
    try {
      child.stdin?.write(JSON.stringify(payload), 'utf8');
      child.stdin?.end();
    } catch {}
  });
}

function execFileAsync(execFileFn, file, args) {
  return new Promise(resolve => {
    try {
      execFileFn(file, args, { windowsHide: true, timeout: 3000 }, (error, stdout = '') => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, error, stdout: String(stdout || '') });
      });
    } catch (error) {
      resolve({ code: 1, error, stdout: '' });
    }
  });
}

function ruleImageMatches(rule, procName) {
  const cleanName = String(procName || '').trim();
  if (!cleanName || /dingtu|定途/i.test(cleanName)) return false;
  if (typeof rule?.imagePattern === 'string' && rule.imagePattern.trim()) {
    try {
      const rx = new RegExp(rule.imagePattern, 'i');
      if (rx.test(cleanName) || (!/\.exe$/i.test(cleanName) && rx.test(`${cleanName}.exe`))) {
        return true;
      }
    } catch {}
  }
  if (typeof rule?.image === 'string' && rule.image.trim()) {
    const cleanTarget = rule.image.trim().toLowerCase().replace(/\.exe$/i, '');
    const cleanCandidate = cleanName.toLowerCase().replace(/\.exe$/i, '');
    return cleanCandidate === cleanTarget;
  }
  return false;
}

/**
 * Evaluates a win32 allowlist rule (image / imagePattern + optional pathPattern) against a candidate
 * process image name and executable path, mirroring `dingtu-win-helper.exe close-app`.
 */
export function matchesWin32AllowlistRule(rule, imageName, fullPath = '') {
  if (!ruleImageMatches(rule, imageName)) return false;
  if (typeof rule?.pathPattern === 'string' && rule.pathPattern.trim()) {
    const cleanPath = typeof fullPath === 'string' ? fullPath.trim() : '';
    if (!cleanPath) return false;
    try {
      return new RegExp(rule.pathPattern, 'i').test(cleanPath);
    } catch {
      return false;
    }
  }
  return true;
}

function parseTasklistCsvPids(stdout, matcher, excludePidSet) {
  const pids = [];
  const rules = Array.isArray(matcher) ? matcher : [{ image: String(matcher || '') }];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^INFO:/i.test(line) || /^信息:/.test(line)) continue;
    const m = /^"([^"]+)","(\d+)"/.exec(line);
    if (!m) continue;
    const procName = m[1];
    const pid = Number(m[2]);
    if (!rules.some(rule => ruleImageMatches(rule, procName))) continue;
    if (!Number.isSafeInteger(pid) || pid <= 0 || excludePidSet.has(pid)) continue;
    pids.push(pid);
  }
  return pids;
}

function normalizePidList(rawPids) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawPids) ? rawPids : []) {
    const pid = Number(raw);
    if (Number.isSafeInteger(pid) && pid > 0 && !seen.has(pid)) {
      seen.add(pid);
      out.push(pid);
    }
  }
  return out;
}

function getSelfProtectionPids() {
  return normalizePidList([process.pid, process.ppid]);
}

function expandPosixExcludePidTrees(psStdout, roots) {
  const excluded = new Set(roots);
  const childrenByParent = new Map();
  for (const rawLine of String(psStdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(rawLine);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid <= 0 || pid === ppid) continue;
    let kids = childrenByParent.get(ppid);
    if (!kids) {
      kids = [];
      childrenByParent.set(ppid, kids);
    }
    kids.push(pid);
  }
  const queue = [...excluded];
  while (queue.length > 0) {
    const parent = queue.shift();
    const kids = childrenByParent.get(parent);
    if (!kids) continue;
    for (const kid of kids) {
      if (!excluded.has(kid)) {
        excluded.add(kid);
        queue.push(kid);
      }
    }
  }
  return excluded;
}

export function isRealVisibleWindowTitle(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase();
  if (
    normalized === 'n/a'
    || normalized === 'olemainthreadwndname'
    || normalized === 'msctfime ui'
    || normalized === 'default ime'
    || normalized === 'gdi+ window'
  ) {
    return false;
  }
  if (/^\.net-broadcasteventwindow/i.test(trimmed)) return false;
  return true;
}

function parseTasklistCsvLine(line) {
  const cols = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

function extractTasklistVerboseWindowTitle(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines) {
    const cols = parseTasklistCsvLine(line);
    if (cols.length >= 9) {
      return cols[8];
    }
  }
  return null;
}

export function createAppProcessRestarter({
  platform = process.platform,
  execFile = defaultExecFile,
  spawn = defaultSpawn,
  pause = defaultPause,
  allowlist = APP_PROCESS_ALLOWLIST,
  timeoutMs = 20_000,
} = {}) {
  const normalizedPlatform = platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : platform;

  async function resolvePosixExcludedSet(extraExcludePids) {
    const selfSet = new Set(getSelfProtectionPids());
    const treeRoots = normalizePidList(extraExcludePids);
    if (!treeRoots.length) return selfSet;
    const ps = await execFileAsync(execFile, 'ps', ['-eo', 'pid=,ppid=']);
    const excluded = (ps.code === 0 && ps.stdout)
      ? expandPosixExcludePidTrees(ps.stdout, treeRoots)
      : new Set(treeRoots);
    for (const sPid of selfSet) excluded.add(sPid);
    return excluded;
  }

  async function listPidsViaTasklist(rules, { selfPids = [], excludeTreePids = [] } = {}) {
    const excludeSet = new Set([...selfPids, ...excludeTreePids]);
    const ruleList = Array.isArray(rules) ? rules : [];
    const exactImages = [...new Set(ruleList.map(r => r?.image).filter(Boolean))];
    const patternRules = ruleList.filter(r => typeof r?.imagePattern === 'string' && r.imagePattern.trim());
    const pids = new Set();
    let anyQuerySucceeded = false;
    for (const img of exactImages) {
      const res = await execFileAsync(execFile, 'tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${img}`]);
      if (res.code === 0 || (res.stdout && (/^INFO:/i.test(res.stdout.trim()) || /^信息:/.test(res.stdout.trim())))) {
        anyQuerySucceeded = true;
      }
      for (const pid of parseTasklistCsvPids(res.stdout, img, excludeSet)) {
        pids.add(pid);
      }
    }
    if (patternRules.length > 0) {
      const allRes = await execFileAsync(execFile, 'tasklist.exe', ['/FO', 'CSV', '/NH']);
      if (allRes.code === 0 || (allRes.stdout && (/^INFO:/i.test(allRes.stdout.trim()) || /^信息:/.test(allRes.stdout.trim())))) {
        anyQuerySucceeded = true;
      }
      for (const pid of parseTasklistCsvPids(allRes.stdout, patternRules, excludeSet)) {
        pids.add(pid);
      }
    }
    return { ok: anyQuerySucceeded, pids: [...pids] };
  }

  async function probeVisibleWindowViaTasklist(rules, excludeSet) {
    const ruleList = Array.isArray(rules) ? rules : [];
    const exactImages = [...new Set(ruleList.map(r => r?.image).filter(Boolean))];
    for (const img of exactImages) {
      const res = await execFileAsync(execFile, 'tasklist.exe', ['/V', '/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${img}`]);
      for (const rawLine of String(res?.stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^INFO:/i.test(line) || /^信息:/.test(line)) continue;
        const cols = parseTasklistCsvLine(line);
        if (cols.length < 9) continue;
        const pid = Number(cols[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || excludeSet.has(pid)) continue;
        if (!ruleList.some(rule => ruleImageMatches(rule, cols[0]))) continue;
        if (isRealVisibleWindowTitle(cols[8])) return true;
      }
    }
    return false;
  }

  async function closeViaTaskkillFallback(rules, { selfPids, excludeTreePids, gracefulTimeoutMs, settleMs }) {
    const initial = await listPidsViaTasklist(rules, { selfPids, excludeTreePids });
    if (!initial.ok && initial.pids.length === 0) {
      return { ok: false };
    }
    if (initial.pids.length === 0) {
      return { ok: true, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false, fallback: 'taskkill' };
    }
    const gracefulArgs = initial.pids.flatMap(pid => ['/PID', String(pid)]);
    await execFileAsync(execFile, 'taskkill.exe', gracefulArgs);
    const deadline = Date.now() + Math.min(5000, Math.max(250, Number(gracefulTimeoutMs) || 1200));
    let lingering = initial.pids;
    while (Date.now() < deadline) {
      await pause(120);
      const check = await listPidsViaTasklist(rules, { selfPids, excludeTreePids });
      lingering = check.pids;
      if (lingering.length === 0) break;
    }
    const closedCount = Math.max(0, initial.pids.length - lingering.length);
    let forcedCount = 0;
    if (lingering.length > 0) {
      const forceArgs = ['/F', '/T', ...lingering.flatMap(pid => ['/PID', String(pid)])];
      await execFileAsync(execFile, 'taskkill.exe', forceArgs);
      forcedCount = lingering.length;
      if (settleMs > 0) await pause(Math.min(500, settleMs));
    } else if (closedCount > 0 && settleMs > 0) {
      await pause(Math.min(500, settleMs));
    }
    const finalProbe = await listPidsViaTasklist(rules, { selfPids, excludeTreePids });
    return {
      ok: true,
      closedCount,
      forcedCount,
      remainingCount: finalProbe.ok ? finalProbe.pids.length : -1,
      timedOut: false,
      fallback: 'taskkill',
    };
  }

  async function closeAppProcesses(appId, { gracefulTimeoutMs = null, settleMs = 400, excludePids: callerExcludePids = [] } = {}) {
    if (typeof appId !== 'string' || !Object.prototype.hasOwnProperty.call(allowlist, appId)) {
      return Object.freeze({ appId: appId || null, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, accessDeniedCount: 0, timedOut: false });
    }
    const defaultGraceMs = (appId === 'codex-desktop' || appId === 'codex' || appId === 'claude-desktop') ? 2500 : 1800;
    const effectiveGracefulTimeoutMs = Number.isFinite(Number(gracefulTimeoutMs)) && Number(gracefulTimeoutMs) > 0
      ? Number(gracefulTimeoutMs)
      : defaultGraceMs;
    const spec = allowlist[appId];
    const hasCallerExclusions = Array.isArray(callerExcludePids) && callerExcludePids.some(p => Number.isSafeInteger(Number(p)) && Number(p) > 0);
    if (normalizedPlatform === 'win32') {
      const rules = spec.win32 || [];
      if (!rules.length) {
        return Object.freeze({ appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, accessDeniedCount: 0, timedOut: false });
      }
      const selfPids = getSelfProtectionPids();
      const excludeTreePids = normalizePidList(callerExcludePids);
      try {
        const res = await runWinHelperJson(spawn, 'close-app', {
          rules,
          selfPids,
          excludeTreePids,
          excludePids: excludeTreePids,
          gracefulTimeoutMs: effectiveGracefulTimeoutMs,
          settleMs,
        }, timeoutMs);
        const remainingCount = res && typeof res.remainingCount === 'number' ? Math.max(-1, res.remainingCount) : -1;
        const accessDeniedCount = res && typeof res.accessDeniedCount === 'number' && Number.isFinite(res.accessDeniedCount)
          ? Math.max(0, Math.trunc(res.accessDeniedCount))
          : 0;
        if (remainingCount >= 0 && !res?.error) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: Math.max(0, Number(res?.closedCount) || 0),
            forcedCount: Math.max(0, Number(res?.forcedCount) || 0),
            remainingCount,
            accessDeniedCount,
            timedOut: Boolean(res?.timedOut),
          });
        }
        if (hasCallerExclusions) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: Math.max(0, Number(res?.closedCount) || 0),
            forcedCount: Math.max(0, Number(res?.forcedCount) || 0),
            remainingCount: -1,
            accessDeniedCount,
            timedOut: Boolean(res?.timedOut),
            error: res?.error || 'CLOSE_SKIPPED_WITH_EXCLUSIONS',
          });
        }
        const tkRes = await closeViaTaskkillFallback(rules, { selfPids, excludeTreePids, gracefulTimeoutMs: effectiveGracefulTimeoutMs, settleMs });
        if (tkRes.ok) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: tkRes.closedCount,
            forcedCount: tkRes.forcedCount,
            remainingCount: tkRes.remainingCount,
            accessDeniedCount: 0,
            timedOut: false,
            fallback: tkRes.fallback,
          });
        }
        return Object.freeze({
          appId,
          supported: true,
          closedCount: Math.max(0, Number(res?.closedCount) || 0),
          forcedCount: Math.max(0, Number(res?.forcedCount) || 0),
          remainingCount: -1,
          accessDeniedCount,
          timedOut: Boolean(res?.timedOut),
          error: res?.error || 'CLOSE_FAILED',
        });
      } catch (err) {
        if (err?.timedOut || err?.code === 'PROCESS_CLOSE_TIMEOUT') {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: 0,
            forcedCount: 0,
            remainingCount: -1,
            accessDeniedCount: 0,
            timedOut: true,
            error: 'PROCESS_CLOSE_TIMEOUT',
          });
        }
        if (hasCallerExclusions) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: 0,
            forcedCount: 0,
            remainingCount: -1,
            accessDeniedCount: 0,
            timedOut: false,
            error: err?.code || 'CLOSE_SKIPPED_WITH_EXCLUSIONS',
          });
        }
        const tkRes = await closeViaTaskkillFallback(rules, { selfPids, excludeTreePids, gracefulTimeoutMs: effectiveGracefulTimeoutMs, settleMs });
        if (tkRes.ok) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: tkRes.closedCount,
            forcedCount: tkRes.forcedCount,
            remainingCount: tkRes.remainingCount,
            accessDeniedCount: 0,
            timedOut: false,
            fallback: tkRes.fallback,
          });
        }
        return Object.freeze({
          appId,
          supported: true,
          closedCount: 0,
          forcedCount: 0,
          remainingCount: -1,
          accessDeniedCount: 0,
          timedOut: false,
          error: err?.code || 'CLOSE_FAILED',
        });
      }
    }

    const names = spec[normalizedPlatform] || [];
    if (!names.length) {
      return Object.freeze({ appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, accessDeniedCount: 0, timedOut: false });
    }

    const excludedSet = hasCallerExclusions ? await resolvePosixExcludedSet(callerExcludePids) : null;
    const collectCandidatePids = async procName => {
      const pg = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
      return pg.stdout.trim().split(/\s+/).filter(Boolean).filter(pidStr => !excludedSet || !excludedSet.has(Number(pidStr)));
    };

    let closedCount = 0;
    let forcedCount = 0;
    for (const procName of names) {
      const pids = await collectCandidatePids(procName);
      if (!pids.length) continue;
      if (excludedSet) {
        await execFileAsync(execFile, 'kill', ['-TERM', ...pids]);
      } else {
        await execFileAsync(execFile, 'pkill', ['-TERM', '-x', procName]);
      }
      const deadline = Date.now() + Math.min(2500, Math.max(200, effectiveGracefulTimeoutMs));
      let stillAlive = pids;
      while (Date.now() < deadline) {
        await pause(150);
        stillAlive = await collectCandidatePids(procName);
        if (!stillAlive.length) break;
      }
      closedCount += Math.max(0, pids.length - stillAlive.length);
      if (stillAlive.length) {
        if (excludedSet) {
          await execFileAsync(execFile, 'kill', ['-KILL', ...stillAlive]);
        } else {
          await execFileAsync(execFile, 'pkill', ['-KILL', '-x', procName]);
        }
        forcedCount += stillAlive.length;
      }
    }
    if ((closedCount > 0 || forcedCount > 0) && settleMs > 0) {
      await pause(Math.min(1000, settleMs));
    }
    let remainingCount = 0;
    for (const procName of names) {
      const rem = await collectCandidatePids(procName);
      remainingCount += rem.length;
    }
    return Object.freeze({ appId, supported: true, closedCount, forcedCount, remainingCount, accessDeniedCount: 0, timedOut: false });
  }

  async function isAppRunning(appId, { excludePids: callerExcludePids = [] } = {}) {
    if (typeof appId !== 'string' || !Object.prototype.hasOwnProperty.call(allowlist, appId)) {
      return Object.freeze({ appId: appId || null, supported: false, running: false, count: 0 });
    }
    const spec = allowlist[appId];
    const hasCallerExclusions = Array.isArray(callerExcludePids) && callerExcludePids.some(p => Number.isSafeInteger(Number(p)) && Number(p) > 0);
    if (normalizedPlatform === 'win32') {
      const rules = spec.win32 || [];
      if (!rules.length) {
        return Object.freeze({ appId, supported: false, running: false, count: 0 });
      }
      const selfPids = getSelfProtectionPids();
      const excludeTreePids = normalizePidList(callerExcludePids);
      try {
        const res = await runWinHelperJson(spawn, 'probe-app', {
          rules,
          selfPids,
          excludeTreePids,
          excludePids: excludeTreePids,
        }, 3000);
        const count = Math.max(0, Number(res?.count) || 0);
        return Object.freeze({ appId, supported: true, running: count > 0, count });
      } catch {
        const tkProbe = await listPidsViaTasklist(rules, { selfPids, excludeTreePids });
        const count = tkProbe.ok ? tkProbe.pids.length : 0;
        return Object.freeze({ appId, supported: true, running: count > 0, count });
      }
    }

    const names = spec[normalizedPlatform] || [];
    if (!names.length) {
      return Object.freeze({ appId, supported: false, running: false, count: 0 });
    }
    const excludedSet = hasCallerExclusions ? await resolvePosixExcludedSet(callerExcludePids) : null;
    let count = 0;
    for (const procName of names) {
      const pg = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
      const pids = pg.stdout.trim().split(/\s+/).filter(Boolean).filter(pidStr => !excludedSet || !excludedSet.has(Number(pidStr)));
      count += pids.length;
    }
    return Object.freeze({ appId, supported: true, running: count > 0, count });
  }

  async function probeAppProcesses(appId, {
    includeDetails = true,
    excludePids: callerExcludePids = [],
    settleBeforeWindowCheckMs = 0,
  } = {}) {
    if (typeof appId !== 'string' || !Object.prototype.hasOwnProperty.call(allowlist, appId)) {
      return Object.freeze({
        appId: appId || null,
        supported: false,
        running: false,
        count: 0,
        processes: Object.freeze([]),
        mainProcesses: Object.freeze([]),
        hasVisibleWindow: false,
      });
    }
    const spec = allowlist[appId];
    if (normalizedPlatform === 'win32') {
      const rules = spec.win32 || [];
      if (!rules.length) {
        return Object.freeze({
          appId,
          supported: false,
          running: false,
          count: 0,
          processes: Object.freeze([]),
          mainProcesses: Object.freeze([]),
          hasVisibleWindow: false,
        });
      }
      const settleMs = Number.isFinite(Number(settleBeforeWindowCheckMs)) && Number(settleBeforeWindowCheckMs) > 0
        ? Math.min(2000, Number(settleBeforeWindowCheckMs))
        : 0;
      if (settleMs > 0) {
        await pause(settleMs);
      }
      const selfPids = getSelfProtectionPids();
      const excludeTreePids = normalizePidList(callerExcludePids);
      const excludeSet = new Set([...selfPids, ...excludeTreePids]);
      let count = 0;
      let processes = [];
      try {
        const res = await runWinHelperJson(spawn, 'probe-app', {
          rules,
          selfPids,
          excludeTreePids,
          excludePids: excludeTreePids,
          includeDetails: Boolean(includeDetails),
        }, 8000);
        processes = Array.isArray(res?.processes) ? res.processes : [];
        count = Math.max(0, Number(res?.count) || processes.length || 0);
      } catch {
        const tkProbe = await listPidsViaTasklist(rules, { selfPids, excludeTreePids });
        count = tkProbe.ok ? tkProbe.pids.length : 0;
        processes = [];
      }

      const mainProcesses = processes.filter(p => p && !p.isChromiumSubprocess && !p.isAuxiliarySubprocess);
      let hasVisibleWindow = false;
      if (count === 0) {
        hasVisibleWindow = false;
      } else if (processes.length === 0) {
        hasVisibleWindow = await probeVisibleWindowViaTasklist(rules, excludeSet);
      } else if (mainProcesses.length === 0) {
        hasVisibleWindow = false;
      } else {
        let queriedOk = false;
        let foundRealTitle = false;
        for (const proc of mainProcesses) {
          const pidNum = Number(proc?.pid);
          if (!Number.isSafeInteger(pidNum) || pidNum <= 0) continue;
          const tk = await execFileAsync(execFile, 'tasklist.exe', ['/V', '/FO', 'CSV', '/NH', '/FI', `PID eq ${pidNum}`]);
          if (tk && tk.code === 0) {
            queriedOk = true;
            const title = extractTasklistVerboseWindowTitle(tk.stdout);
            if (isRealVisibleWindowTitle(title)) {
              foundRealTitle = true;
              break;
            }
          }
        }
        hasVisibleWindow = foundRealTitle
          ? true
          : (queriedOk ? false : await probeVisibleWindowViaTasklist(rules, excludeSet));
      }
      return Object.freeze({
        appId,
        supported: true,
        running: count > 0,
        count,
        processes: Object.freeze(processes),
        mainProcesses: Object.freeze(mainProcesses),
        hasVisibleWindow,
      });
    }

    const base = await isAppRunning(appId, { excludePids: callerExcludePids });
    return Object.freeze({
      appId: base.appId,
      supported: base.supported,
      running: base.running,
      count: base.count,
      processes: Object.freeze([]),
      mainProcesses: Object.freeze([]),
      hasVisibleWindow: base.running ? null : false,
    });
  }

  return Object.freeze({ closeAppProcesses, isAppRunning, probeAppProcesses });
}
