import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';
import { setTimeout as defaultPause } from 'node:timers/promises';
import { resolveWinHelperPath } from './win-helper-path.mjs';

const CODEX_DESKTOP_ENTRY = Object.freeze({
  win32: Object.freeze([
    Object.freeze({ image: 'Codex.exe', pathPattern: 'Programs[\\\\/]Codex|WindowsApps[\\\\/]OpenAI\\.Codex' }),
    Object.freeze({ image: 'codex-desktop.exe' }),
    Object.freeze({ image: 'ChatGPT.exe', pathPattern: 'OpenAI\\.Codex|WindowsApps' }),
    Object.freeze({ image: 'codex-command-runner.exe', pathPattern: 'OpenAI\\.Codex' }),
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
      Object.freeze({ image: 'language_server_windows_x64.exe', pathPattern: 'antigravity' }),
      Object.freeze({ image: 'language_server.exe', pathPattern: 'antigravity' }),
    ]),
    darwin: Object.freeze(['Antigravity']),
    linux: Object.freeze(['antigravity']),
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
    win32: Object.freeze([Object.freeze({ image: 'Claude.exe' })]),
    darwin: Object.freeze(['Claude']),
    linux: Object.freeze(['claude']),
  }),
  copilot: Object.freeze({
    win32: Object.freeze([Object.freeze({ image: 'Code.exe' })]),
    darwin: Object.freeze(['Code']),
    linux: Object.freeze(['code']),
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

function parseTasklistCsvPids(stdout, imageName, excludePidSet) {
  const pids = [];
  const lowerImg = imageName.toLowerCase();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^INFO:/i.test(line) || /^信息:/.test(line)) continue;
    const m = /^"([^"]+)","(\d+)"/.exec(line);
    if (!m) continue;
    const procName = m[1];
    const pid = Number(m[2]);
    if (procName.toLowerCase() !== lowerImg) continue;
    if (/dingtu|定途/i.test(procName)) continue;
    if (!Number.isSafeInteger(pid) || pid <= 0 || excludePidSet.has(pid)) continue;
    pids.push(pid);
  }
  return pids;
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

  async function listPidsViaTasklist(rules, excludePids) {
    const excludeSet = new Set(excludePids);
    const images = [...new Set((rules || []).map(r => r?.image).filter(Boolean))];
    const pids = new Set();
    let anyQuerySucceeded = false;
    for (const img of images) {
      const res = await execFileAsync(execFile, 'tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${img}`]);
      if (res.code === 0 || (res.stdout && (/^INFO:/i.test(res.stdout.trim()) || /^信息:/.test(res.stdout.trim())))) {
        anyQuerySucceeded = true;
      }
      for (const pid of parseTasklistCsvPids(res.stdout, img, excludeSet)) {
        pids.add(pid);
      }
    }
    return { ok: anyQuerySucceeded, pids: [...pids] };
  }

  async function closeViaTaskkillFallback(rules, { excludePids, gracefulTimeoutMs, settleMs }) {
    const initial = await listPidsViaTasklist(rules, excludePids);
    if (!initial.ok && initial.pids.length === 0) {
      return { ok: false };
    }
    if (initial.pids.length === 0) {
      return { ok: true, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false, fallback: 'taskkill' };
    }
    const gracefulArgs = initial.pids.flatMap(pid => ['/PID', String(pid)]);
    await execFileAsync(execFile, 'taskkill.exe', gracefulArgs);
    const deadline = Date.now() + Math.min(2000, Math.max(250, Number(gracefulTimeoutMs) || 1200));
    let lingering = initial.pids;
    while (Date.now() < deadline) {
      await pause(120);
      const check = await listPidsViaTasklist(rules, excludePids);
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
    const finalProbe = await listPidsViaTasklist(rules, excludePids);
    return {
      ok: true,
      closedCount,
      forcedCount,
      remainingCount: finalProbe.ok ? finalProbe.pids.length : -1,
      timedOut: false,
      fallback: 'taskkill',
    };
  }

  async function closeAppProcesses(appId, { gracefulTimeoutMs = 1800, settleMs = 400 } = {}) {
    if (typeof appId !== 'string' || !Object.prototype.hasOwnProperty.call(allowlist, appId)) {
      return Object.freeze({ appId: appId || null, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false });
    }
    const spec = allowlist[appId];
    if (normalizedPlatform === 'win32') {
      const rules = spec.win32 || [];
      if (!rules.length) {
        return Object.freeze({ appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false });
      }
      const excludePids = [process.pid, process.ppid].filter(Number.isSafeInteger);
      try {
        const res = await runWinHelperJson(spawn, 'close-app', {
          rules,
          excludePids,
          gracefulTimeoutMs,
          settleMs,
        }, timeoutMs);
        const remainingCount = res && typeof res.remainingCount === 'number' ? Math.max(-1, res.remainingCount) : -1;
        if (remainingCount >= 0 && !res?.error) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: Math.max(0, Number(res?.closedCount) || 0),
            forcedCount: Math.max(0, Number(res?.forcedCount) || 0),
            remainingCount,
            timedOut: Boolean(res?.timedOut),
          });
        }
        const tkRes = await closeViaTaskkillFallback(rules, { excludePids, gracefulTimeoutMs, settleMs });
        if (tkRes.ok) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: tkRes.closedCount,
            forcedCount: tkRes.forcedCount,
            remainingCount: tkRes.remainingCount,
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
            timedOut: true,
            error: 'PROCESS_CLOSE_TIMEOUT',
          });
        }
        const tkRes = await closeViaTaskkillFallback(rules, { excludePids, gracefulTimeoutMs, settleMs });
        if (tkRes.ok) {
          return Object.freeze({
            appId,
            supported: true,
            closedCount: tkRes.closedCount,
            forcedCount: tkRes.forcedCount,
            remainingCount: tkRes.remainingCount,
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
          timedOut: false,
          error: err?.code || 'CLOSE_FAILED',
        });
      }
    }

    const names = spec[normalizedPlatform] || [];
    if (!names.length) {
      return Object.freeze({ appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false });
    }

    let closedCount = 0;
    let forcedCount = 0;
    for (const procName of names) {
      const pg = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
      const pids = pg.stdout.trim().split(/\s+/).filter(Boolean);
      if (!pids.length) continue;
      await execFileAsync(execFile, 'pkill', ['-TERM', '-x', procName]);
      const deadline = Date.now() + Math.min(2500, Math.max(200, gracefulTimeoutMs));
      let stillAlive = pids;
      while (Date.now() < deadline) {
        await pause(150);
        const check = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
        stillAlive = check.stdout.trim().split(/\s+/).filter(Boolean);
        if (!stillAlive.length) break;
      }
      closedCount += Math.max(0, pids.length - stillAlive.length);
      if (stillAlive.length) {
        await execFileAsync(execFile, 'pkill', ['-KILL', '-x', procName]);
        forcedCount += stillAlive.length;
      }
    }
    if ((closedCount > 0 || forcedCount > 0) && settleMs > 0) {
      await pause(Math.min(1000, settleMs));
    }
    let remainingCount = 0;
    for (const procName of names) {
      const finalCheck = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
      remainingCount += finalCheck.stdout.trim().split(/\s+/).filter(Boolean).length;
    }
    return Object.freeze({ appId, supported: true, closedCount, forcedCount, remainingCount, timedOut: false });
  }

  async function isAppRunning(appId) {
    if (typeof appId !== 'string' || !Object.prototype.hasOwnProperty.call(allowlist, appId)) {
      return Object.freeze({ appId: appId || null, supported: false, running: false, count: 0 });
    }
    const spec = allowlist[appId];
    if (normalizedPlatform === 'win32') {
      const rules = spec.win32 || [];
      if (!rules.length) {
        return Object.freeze({ appId, supported: false, running: false, count: 0 });
      }
      const excludePids = [process.pid, process.ppid].filter(Number.isSafeInteger);
      try {
        const res = await runWinHelperJson(spawn, 'probe-app', {
          rules,
          excludePids,
        }, 3000);
        const count = Math.max(0, Number(res?.count) || 0);
        return Object.freeze({ appId, supported: true, running: count > 0, count });
      } catch {
        const tkProbe = await listPidsViaTasklist(rules, excludePids);
        const count = tkProbe.ok ? tkProbe.pids.length : 0;
        return Object.freeze({ appId, supported: true, running: count > 0, count });
      }
    }

    const names = spec[normalizedPlatform] || [];
    if (!names.length) {
      return Object.freeze({ appId, supported: false, running: false, count: 0 });
    }
    let count = 0;
    for (const procName of names) {
      const pg = await execFileAsync(execFile, 'pgrep', ['-x', procName]);
      count += pg.stdout.trim().split(/\s+/).filter(Boolean).length;
    }
    return Object.freeze({ appId, supported: true, running: count > 0, count });
  }

  return Object.freeze({ closeAppProcesses, isAppRunning });
}
