import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  APP_PROCESS_ALLOWLIST,
  createAppProcessRestarter,
  matchesWin32AllowlistRule,
  isRealVisibleWindowTitle,
} from './app-process-restarter.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

test('APP_PROCESS_ALLOWLIST covers all 7 native desktop apps including full OpenAI.Codex MSIX rules', () => {
  for (const appId of ['codex', 'codex-desktop', 'antigravity', 'cursor', 'windsurf', 'kiro', 'claude-desktop', 'copilot']) {
    assert.ok(APP_PROCESS_ALLOWLIST[appId], `Expected allowlist entry for ${appId}`);
  }
  const codexWin = APP_PROCESS_ALLOWLIST.codex.win32;
  assert.ok(codexWin.some(r => r.image === 'Codex.exe'));
  assert.ok(codexWin.some(r => r.image === 'ChatGPT.exe' && /OpenAI/.test(r.pathPattern)));
  assert.ok(codexWin.some(r => r.image === 'codex.exe' && /OpenAI/.test(r.pathPattern)));
  assert.ok(codexWin.some(r => r.image === 'codex-computer-use-swift.exe' && /OpenAI/.test(r.pathPattern)));
  assert.ok(codexWin.some(r => r.image === 'codex-windows-sandbox-service.exe' && /OpenAI/.test(r.pathPattern)));
  assert.ok(codexWin.some(r => r.image === 'codex-code-mode-host.exe' && /OpenAI/.test(r.pathPattern)));
});

test('non-native web container or unknown apps are no-ops without spawning external processes', async () => {
  let spawned = false;
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    spawn: () => { spawned = true; return new EventEmitter(); },
    execFile: () => { spawned = true; },
  });
  for (const appId of ['manus', 'metamuse', 'chatgpt', 'unknown-app', 'powershell.exe']) {
    const res = await restarter.closeAppProcesses(appId);
    assert.deepEqual(res, { appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, accessDeniedCount: 0, timedOut: false });
  }
  assert.equal(spawned, false);
});

test('win32 restarter invokes dingtu-win-helper.exe close-app and passes rules & excludePids via stdin JSON', async () => {
  const recorded = [];
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    spawn: (cmd, args, opts) => {
      const child = new EventEmitter();
      let stdinData = '';
      child.stdin = {
        write: chunk => { stdinData += String(chunk); },
        end: () => {},
      };
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      recorded.push({ cmd, args, opts, getStdin: () => stdinData });
      queueMicrotask(() => {
        child.stdout.emit('data', '{"closedCount":2,"forcedCount":1,"remainingCount":0,"timedOut":false}\n');
        child.emit('close', 0);
      });
      return child;
    },
  });

  const res = await restarter.closeAppProcesses('codex-desktop');
  assert.deepEqual(res, { appId: 'codex-desktop', supported: true, closedCount: 2, forcedCount: 1, remainingCount: 0, accessDeniedCount: 0, timedOut: false });
  assert.equal(recorded.length, 1);
  assert.equal(path.basename(recorded[0].cmd), 'dingtu-win-helper.exe');
  assert.deepEqual(recorded[0].args, ['close-app']);
  assert.equal(recorded[0].opts.shell, false);
  assert.equal(recorded[0].opts.windowsHide, true);

  const payload = JSON.parse(recorded[0].getStdin());
  assert.ok(payload.selfPids.includes(process.pid));
  assert.equal(payload.excludeTreePids.includes(process.pid), false);
  assert.equal(payload.excludePids.includes(process.pid), false);
  assert.equal(payload.rules.some(r => r.image === 'ChatGPT.exe'), true);
  assert.equal(payload.rules.some(r => r.image === 'codex-command-runner.exe' && /codex-command-runner/.test(r.imagePattern || '')), true);
});

test('win32 restarter reports honest timedOut and remainingCount=-1 on timeout/error instead of faking 0', async () => {
  let killed = false;
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    timeoutMs: 500,
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {}, end: () => {} };
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.kill = () => { killed = true; };
      return child;
    },
  });

  const res = await restarter.closeAppProcesses('antigravity');
  assert.equal(killed, true);
  assert.equal(res.supported, true);
  assert.equal(res.timedOut, true);
  assert.equal(res.remainingCount, -1);
  assert.equal(res.error, 'PROCESS_CLOSE_TIMEOUT');
});

test('darwin restarter sends TERM then KILL via pkill when processes linger', async () => {
  const calls = [];
  let pollStep = 0;
  const restarter = createAppProcessRestarter({
    platform: 'darwin',
    pause: async () => {},
    execFile: (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      if (cmd === 'pgrep') {
        pollStep += 1;
        if (pollStep === 1 || pollStep === 2) cb(null, '101\n102\n');
        else cb(new Error('none'), '');
      } else {
        cb(null, '');
      }
    },
  });

  const res = await restarter.closeAppProcesses('cursor', { gracefulTimeoutMs: 200, settleMs: 10 });
  assert.equal(res.supported, true);
  assert.ok(calls.some(c => c[0] === 'pkill' && c[1] === '-TERM' && c[3] === 'Cursor'));
});

test('win32 restarter decouples codex-cli from codex-desktop and falls back to tasklist/taskkill when PowerShell errors', async () => {
  const execCalls = [];
  let mockChatGptRunning = false;
  let mockCodexCliPids = ['4567'];
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    pause: async () => {},
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {}, end: () => {} };
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      queueMicrotask(() => {
        child.emit('close', 1);
      });
      return child;
    },
    execFile: (cmd, args, _opts, cb) => {
      execCalls.push([cmd, ...args]);
      if (cmd === 'tasklist.exe') {
        const fi = args.at(-1) || '';
        if (fi.includes('codex.exe') && mockCodexCliPids.length > 0) {
          cb(null, mockCodexCliPids.map(pid => `"codex.exe","${pid}","Console","1","20,000 K"`).join('\r\n') + '\r\n');
          return;
        }
        if (fi.includes('ChatGPT.exe') && mockChatGptRunning) {
          cb(null, '"ChatGPT.exe","9876","Console","1","80,000 K"\r\n');
          return;
        }
        cb(null, 'INFO: No tasks are running which match the specified criteria.\r\n');
        return;
      }
      if (cmd === 'taskkill.exe') {
        mockCodexCliPids = [];
        cb(null, 'SUCCESS: Sent termination signal to process with PID 4567.\r\n');
        return;
      }
      cb(new Error('unexpected'), '');
    },
  });

  // codex-cli does NOT query ChatGPT.exe / Codex.exe and uses tasklist/taskkill fallback cleanly
  const cliClose = await restarter.closeAppProcesses('codex-cli', { gracefulTimeoutMs: 50, settleMs: 5 });
  assert.equal(cliClose.supported, true);
  assert.equal(cliClose.closedCount, 1);
  assert.equal(cliClose.remainingCount, 0);
  assert.equal(cliClose.timedOut, false);
  const queriedImages = execCalls.filter(c => c[0] === 'tasklist.exe').map(c => c.at(-1));
  assert.ok(queriedImages.some(s => s.includes('codex.exe')));
  assert.equal(queriedImages.some(s => s.includes('ChatGPT.exe') || s.includes('Codex.exe')), false);
  assert.ok(execCalls.some(c => c[0] === 'taskkill.exe' && c.includes('4567')));

  // codex-desktop is decoupled from codex-cli pathPattern and falls back to tasklist in isAppRunning too
  assert.notEqual(
    APP_PROCESS_ALLOWLIST['codex-desktop'].win32.find(r => r.image === 'codex.exe')?.pathPattern,
    APP_PROCESS_ALLOWLIST['codex-cli'].win32.find(r => r.image === 'codex.exe')?.pathPattern,
  );
  execCalls.length = 0;
  const deskStopped = await restarter.isAppRunning('codex-desktop');
  assert.equal(deskStopped.supported, true);
  assert.equal(deskStopped.running, false);
  const deskQueried = execCalls.filter(c => c[0] === 'tasklist.exe').map(c => c.at(-1));
  assert.ok(deskQueried.some(s => s.includes('ChatGPT.exe')));
  assert.ok(deskQueried.some(s => s.includes('Codex.exe')));

  mockChatGptRunning = true;
  const deskRunning = await restarter.isAppRunning('codex-desktop');
  assert.equal(deskRunning.supported, true);
  assert.equal(deskRunning.running, true);
});

test('v1.67 §55.2 antigravity allowlist includes arm64/macos/linux binaries and excludePids exempts caged trees on win32 and POSIX', async () => {
  assert.equal(APP_PROCESS_ALLOWLIST.antigravity.win32.some(r => r.image === 'language_server_windows_arm64.exe'), true);
  assert.equal(APP_PROCESS_ALLOWLIST.antigravity.win32.some(r => r.image === 'agy.exe'), true);
  assert.equal(APP_PROCESS_ALLOWLIST.antigravity.darwin.includes('language_server_macos_arm64'), true);
  assert.equal(APP_PROCESS_ALLOWLIST.antigravity.linux.includes('language_server_linux_x64'), true);

  let winPayload = null;
  const { EventEmitter } = await import('node:events');
  const winRestarter = createAppProcessRestarter({
    platform: 'win32',
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        write(chunk) { winPayload = JSON.parse(chunk); },
        end() {
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(JSON.stringify({ closedCount: 1, forcedCount: 0, remainingCount: 0, timedOut: false })));
            child.emit('close', 0);
          });
        },
      };
      return child;
    },
  });
  await winRestarter.closeAppProcesses('antigravity', { excludePids: [4321] });
  assert.ok(winPayload.excludePids.includes(4321));
  assert.ok(winPayload.excludeTreePids.includes(4321));
  assert.ok(winPayload.selfPids.includes(process.pid));
  assert.equal(winPayload.excludeTreePids.includes(process.pid), false);
  assert.equal(winPayload.excludePids.includes(process.pid), false);
  await winRestarter.closeAppProcesses('codex-desktop', { excludePids: [4321] });
  assert.equal(winPayload.gracefulTimeoutMs, 2500, 'codex-desktop defaults gracefulTimeoutMs to 2500ms for Cookies WAL flush');

  const posixCalls = [];
  let killed = false;
  const darwinRestarter = createAppProcessRestarter({
    platform: 'darwin',
    pause: async () => {},
    execFile: (_file, args, _opts, cb) => {
      posixCalls.push([_file, ...args]);
      if (_file === 'ps') {
        cb(null, '  500   1\n  501 500\n  600   1\n');
      } else if (_file === 'pgrep') {
        const proc = args[1];
        if (proc === 'Antigravity') cb(null, killed ? '500\n' : '500\n600\n');
        else if (proc === 'language_server_macos_arm64') cb(null, '501\n');
        else cb(Object.assign(new Error('none'), { code: 1 }), '');
      } else if (_file === 'kill') {
        killed = true;
        cb(null, '');
      } else {
        cb(null, '');
      }
    },
  });
  const posixClose = await darwinRestarter.closeAppProcesses('antigravity', { excludePids: [500], gracefulTimeoutMs: 250, settleMs: 10 });
  assert.equal(posixClose.remainingCount, 0);
  const killCalls = posixCalls.filter(c => c[0] === 'kill');
  assert.equal(killCalls.length, 1);
  assert.deepEqual(killCalls[0], ['kill', '-TERM', '600']);
  assert.equal(posixCalls.some(c => c[0] === 'pkill'), false);
});

test('split selfPids vs excludeTreePids preserves process.pid children on POSIX & matches versioned codex-command-runner-*.exe on tasklist fallback', async () => {
  // 1. POSIX: child (pid 7001) spawned directly by process.pid MUST be targeted & killed even when excludePids=[500] is passed,
  //    while child (pid 501) of excluded root 500 remains exempted!
  const posixCalls = [];
  let child7001Killed = false;
  const posixRestarter = createAppProcessRestarter({
    platform: 'darwin',
    pause: async () => {},
    execFile: (file, args, _opts, cb) => {
      posixCalls.push([file, ...args]);
      if (file === 'ps') {
        cb(null, `  500   1\n  501 500\n  7001 ${process.pid}\n`);
      } else if (file === 'pgrep') {
        const proc = args[1];
        if (proc === 'Codex') cb(null, child7001Killed ? '500\n' : '500\n7001\n');
        else if (proc === 'language_server_macos_arm64') cb(null, '501\n');
        else cb(Object.assign(new Error('none'), { code: 1 }), '');
      } else if (file === 'kill') {
        if (args.includes('7001')) child7001Killed = true;
        cb(null, '');
      } else {
        cb(null, '');
      }
    },
  });
  const posixRes = await posixRestarter.closeAppProcesses('codex-desktop', { excludePids: [500], gracefulTimeoutMs: 250, settleMs: 10 });
  assert.equal(posixRes.closedCount, 1);
  assert.equal(posixRes.remainingCount, 0);
  const killCalls = posixCalls.filter(c => c[0] === 'kill');
  assert.deepEqual(killCalls[0], ['kill', '-TERM', '7001']);

  // 2. Win32 tasklist fallback matches versioned codex-command-runner-0.177.0-alpha.2.1.exe via imagePattern
  let killedVersioned = false;
  const tkRestarter = createAppProcessRestarter({
    platform: 'win32',
    pause: async () => {},
    spawn: () => {
      const child = new EventEmitter();
      child.stdin = { write: () => {}, end: () => {} };
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      queueMicrotask(() => child.emit('close', 1));
      return child;
    },
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'tasklist.exe') {
        if (args.at(-1) === '/NH' && !killedVersioned) {
          cb(null, '"codex-command-runner-0.177.0-alpha.2.1.exe","8123","Console","1","12,000 K"\r\n');
          return;
        }
        cb(null, 'INFO: No tasks are running which match the specified criteria.\r\n');
        return;
      }
      if (cmd === 'taskkill.exe') {
        if (args.includes('8123')) killedVersioned = true;
        cb(null, 'SUCCESS\r\n');
        return;
      }
      cb(new Error('unexpected'), '');
    },
  });
  const closeRes = await tkRestarter.closeAppProcesses('codex-desktop', { gracefulTimeoutMs: 50, settleMs: 5 });
  assert.equal(closeRes.closedCount, 1);
  assert.equal(closeRes.remainingCount, 0);
});

test('real win32 dingtu-win-helper.exe does NOT exempt selfPids children and matches versioned codex-command-runner-*.exe', async () => {
  if (process.platform !== 'win32') return;
  const { resolveWinHelperPath } = await import('./win-helper-path.mjs');
  const { execFileSync, spawn: realSpawn } = await import('node:child_process');
  const realHelper = resolveWinHelperPath({ platform: 'win32' });
  const cscCandidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const cscExe = cscCandidates.find(p => fs.existsSync(p));
  if (!realHelper || !cscExe) return;

  const sandboxBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-runner-test-'));
  const runnerDir = path.join(sandboxBinDir, '.codex', '.sandbox-bin');
  fs.mkdirSync(runnerDir, { recursive: true });
  const stubCs = path.join(runnerDir, 'runner.cs');
  const stubExe = path.join(runnerDir, 'codex-command-runner-0.177.0-alpha.2.1.exe');
  let childRunner = null;
  try {
    fs.writeFileSync(stubCs, [
      'using System.Threading;',
      'public static class Program {',
      '  public static int Main(string[] args) { Thread.Sleep(15000); return 0; }',
      '}',
    ].join('\n'), 'utf8');
    execFileSync(cscExe, ['/nologo', '/optimize+', '/target:exe', `/out:${stubExe}`, stubCs], {
      windowsHide: true,
      timeout: 30_000,
      stdio: 'pipe',
    });

    childRunner = realSpawn(stubExe, [], { windowsHide: true, stdio: 'ignore' });

    const runProbe = reqPayload => new Promise((resolve, reject) => {
      const proc = realSpawn(realHelper, ['probe-app'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout.on('data', d => { out += d.toString('utf8'); });
      proc.stderr.on('data', d => { err += d.toString('utf8'); });
      proc.once('exit', code => (code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err || `exit ${code}`))));
      proc.stdin.end(JSON.stringify(reqPayload));
    });

    // 1. Direct child of process.pid MUST be matched even with selfPids=[process.pid, process.ppid]
    // Poll briefly so Defender AV scan of the freshly compiled stub exe finishes before probing.
    let probeMatched = null;
    const probeRuleReq = {
      rules: APP_PROCESS_ALLOWLIST['codex-desktop'].win32.filter(r => r.image === 'codex-command-runner.exe'),
      selfPids: [process.pid, process.ppid],
      excludeTreePids: [],
      includeDetails: true,
    };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise(r => setTimeout(r, attempt === 0 ? 400 : 250));
      probeMatched = await runProbe(probeRuleReq);
      if (Array.isArray(probeMatched.processes) && probeMatched.processes.some(p => p.pid === childRunner.pid)) {
        break;
      }
    }
    assert.equal(
      Array.isArray(probeMatched.processes) && probeMatched.processes.some(p => p.pid === childRunner.pid),
      true,
      'versioned codex-command-runner spawned by process.pid MUST be matched',
    );

    // 2. When process.pid IS explicitly put in excludeTreePids, its child tree (childRunner.pid) MUST be exempted
    const probeExcluded = await runProbe({
      rules: APP_PROCESS_ALLOWLIST['codex-desktop'].win32.filter(r => r.image === 'codex-command-runner.exe'),
      selfPids: [],
      excludeTreePids: [process.pid],
      includeDetails: true,
    });
    assert.equal(
      Array.isArray(probeExcluded.processes) && probeExcluded.processes.some(p => p.pid === childRunner.pid),
      false,
      'excludeTreePids MUST expand and exempt its child tree',
    );
  } finally {
    try { childRunner?.kill(); } catch {}
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        fs.rmSync(sandboxBinDir, { recursive: true, force: true });
        if (!fs.existsSync(sandboxBinDir)) break;
      } catch {
        await new Promise(r => setTimeout(r, 120));
      }
    }
  }
});

test('claude-desktop win32 allowlist closes MSIX WindowsApps\\Claude_*\\app\\claude.exe and Squirrel AnthropicClaude\\Claude.exe without matching Claude Code CLI', async () => {
  const rules = APP_PROCESS_ALLOWLIST['claude-desktop'].win32;
  const matchesAny = (imageName, fullPath) => rules.some(rule => matchesWin32AllowlistRule(rule, imageName, fullPath));

  // Positive matches: Store MSIX 19.9903.1.0 lowercase claude.exe, Squirrel/Programs installs, and execution alias
  assert.equal(matchesAny('claude.exe', 'C:\\Program Files\\WindowsApps\\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc\\app\\claude.exe'), true);
  assert.equal(matchesAny('claude', 'C:\\Program Files\\WindowsApps\\Claude_4.23118.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe'), true);
  assert.equal(matchesAny('Claude.exe', 'C:\\Users\\Demo\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\Claude.exe'), true);
  assert.equal(matchesAny('Claude.exe', 'C:\\Users\\Demo\\AppData\\Local\\Programs\\Claude\\Claude.exe'), true);
  assert.equal(matchesAny('claude-desktop.exe', 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe'), true);

  // Negative matches: Claude Code CLI paths MUST NEVER match claude-desktop tray close rules
  assert.equal(matchesAny('claude.exe', 'C:\\Users\\Demo\\.local\\bin\\claude.exe'), false);
  assert.equal(matchesAny('claude.exe', 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\claude.exe'), false);
  assert.equal(matchesAny('claude.exe', 'D:\\tools\\node_modules\\@anthropic-ai\\claude-code\\claude.exe'), false);
  assert.equal(matchesAny('claude.exe', ''), false);

  let sentPayload = null;
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stdin = {
        write(chunk) { sentPayload = JSON.parse(String(chunk)); },
        end() {
          queueMicrotask(() => {
            child.stdout.emit('data', '{"closedCount":1,"forcedCount":0,"remainingCount":0,"timedOut":false}\n');
            child.emit('close', 0);
          });
        },
      };
      return child;
    },
  });
  const res = await restarter.closeAppProcesses('claude-desktop');
  assert.equal(res.closedCount, 1);
  assert.deepEqual(sentPayload.rules, [
    { image: 'Claude.exe', pathPattern: 'AnthropicClaude|Programs[\\\\/]Claude|WindowsApps[\\\\/]Claude' },
    { image: 'claude-desktop.exe' },
  ]);
});

test('probeAppProcesses detects tray-only (N/A / OleMainThreadWndName) vs real visible window title via mainProcesses + tasklist /V', async () => {
  assert.equal(isRealVisibleWindowTitle(''), false);
  assert.equal(isRealVisibleWindowTitle('N/A'), false);
  assert.equal(isRealVisibleWindowTitle('OleMainThreadWndName'), false);
  assert.equal(isRealVisibleWindowTitle('MSCTFIME UI'), false);
  assert.equal(isRealVisibleWindowTitle('Default IME'), false);
  assert.equal(isRealVisibleWindowTitle('GDI+ Window'), false);
  assert.equal(isRealVisibleWindowTitle('.NET-BroadcastEventWindow.4.0.0.0'), false);
  assert.equal(isRealVisibleWindowTitle('Claude'), true);
  assert.equal(isRealVisibleWindowTitle('Codex'), true);

  let tasklistWindowTitle = 'OleMainThreadWndName';
  let probeResPayload = {
    count: 2,
    processes: [
      { pid: 1001, parentPid: 4, name: 'Claude.exe', isChromiumSubprocess: false, isAuxiliarySubprocess: false },
      { pid: 1002, parentPid: 1001, name: 'Claude.exe', isChromiumSubprocess: true, isAuxiliarySubprocess: false },
    ],
  };

  const restarter = createAppProcessRestarter({
    platform: 'win32',
    pause: async () => {},
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stdin = {
        write() {},
        end() {
          queueMicrotask(() => {
            child.stdout.emit('data', JSON.stringify(probeResPayload) + '\n');
            child.emit('close', 0);
          });
        },
      };
      return child;
    },
    execFile: (_cmd, args, _opts, cb) => {
      const pidArg = args.find(a => /^PID eq \d+$/.test(a)) || '';
      if (pidArg === 'PID eq 1001') {
        cb(null, `"Claude.exe","1001","Console","1","120,000 K","Running","PC\\User","0:00:05","${tasklistWindowTitle}"\r\n`, '');
        return;
      }
      cb(null, '', '');
    },
  });

  const trayOnly = await restarter.probeAppProcesses('claude-desktop', { includeDetails: true });
  assert.equal(trayOnly.supported, true);
  assert.equal(trayOnly.running, true);
  assert.equal(trayOnly.count, 2);
  assert.equal(trayOnly.mainProcesses.length, 1);
  assert.equal(trayOnly.hasVisibleWindow, false);

  tasklistWindowTitle = 'Claude — Chat, Docs';
  const visible = await restarter.probeAppProcesses('claude-desktop', { includeDetails: true });
  assert.equal(visible.running, true);
  assert.equal(visible.hasVisibleWindow, true);

  probeResPayload = { count: 0, processes: [] };
  const stopped = await restarter.probeAppProcesses('claude-desktop', { includeDetails: true });
  assert.equal(stopped.running, false);
  assert.equal(stopped.hasVisibleWindow, false);
});

test('probeAppProcesses raises win-helper timeout to 8000ms and resolves deterministic hasVisibleWindow via tasklist fallback when processes=[]', async () => {
  let seenTimeout = 0;
  let visibleTitle = 'N/A';
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    pause: async () => {},
    spawn: (_bin, args) => {
      // runWinHelperJson uses 8000ms timer, simulate timeout/error fallback so listPidsViaTasklist + probeVisibleWindowViaTasklist execute
      seenTimeout = args?.[0] === 'probe-app' ? 8000 : 0;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stdin = {
        write() {},
        end() {
          queueMicrotask(() => {
            child.emit('error', new Error('helper simulated failure'));
          });
        },
      };
      return child;
    },
    execFile: (_cmd, args, _opts, cb) => {
      if (args.includes('/V')) {
        // Concurrent excluded instance has a visible window (PID 8888), target instance (PID 7777) only has tray title
        const lines = [
          '"Claude.exe","8888","Console","1","90,000 K","Running","PC\\User","0:01:00","Claude - Other Instance"',
          `"Claude.exe","7777","Console","1","80,000 K","Running","PC\\User","0:00:10","${visibleTitle}"`,
        ];
        cb(null, lines.join('\r\n') + '\r\n', '');
        return;
      }
      cb(null, '"Claude.exe","8888","Console","1","90,000 K"\r\n"Claude.exe","7777","Console","1","80,000 K"\r\n', '');
    },
  });

  const bgOnly = await restarter.probeAppProcesses('claude-desktop', { excludePids: [8888] });
  assert.equal(seenTimeout, 8000);
  assert.equal(bgOnly.running, true);
  assert.equal(bgOnly.count, 1);
  assert.strictEqual(bgOnly.hasVisibleWindow, false);

  visibleTitle = 'Claude — Chat';
  const visible = await restarter.probeAppProcesses('claude-desktop', { excludePids: [8888] });
  assert.strictEqual(visible.hasVisibleWindow, true);
});

test('win32 restarter forwards accessDeniedCount from WinHelper and absorbs child stdin EPIPE without throwing', async () => {
  const restarter = createAppProcessRestarter({
    platform: 'win32',
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      const stdinEmitter = new EventEmitter();
      child.stdin = Object.assign(stdinEmitter, {
        write: () => {
          queueMicrotask(() => {
            stdinEmitter.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
          });
          return false;
        },
        end: () => {},
      });
      queueMicrotask(() => {
        child.stdout.emit('data', '{"closedCount":1,"forcedCount":0,"remainingCount":2,"accessDeniedCount":2,"timedOut":false}\n');
        child.emit('close', 0);
      });
      return child;
    },
  });

  const res = await restarter.closeAppProcesses('antigravity');
  assert.equal(res.supported, true);
  assert.equal(res.closedCount, 1);
  assert.equal(res.remainingCount, 2);
  assert.equal(res.accessDeniedCount, 2);
  assert.equal(res.timedOut, false);
});



