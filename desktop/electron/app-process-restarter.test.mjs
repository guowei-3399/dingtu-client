import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { APP_PROCESS_ALLOWLIST, WIN_RESTARTER_SCRIPT, createAppProcessRestarter } from './app-process-restarter.mjs';

test('APP_PROCESS_ALLOWLIST covers all 7 native desktop apps including full OpenAI.Codex MSIX rules and fast Win32 script', () => {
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

  assert.match(WIN_RESTARTER_SCRIPT, /GetProcesses\(\)/);
  assert.match(WIN_RESTARTER_SCRIPT, /taskkill\.exe/);
  assert.doesNotMatch(WIN_RESTARTER_SCRIPT, /Get-CimInstance|Win32_Process/);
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
    assert.deepEqual(res, { appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false });
  }
  assert.equal(spawned, false);
});

test('win32 restarter invokes PowerShell via -EncodedCommand and passes rules & excludePids via stdin JSON', async () => {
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
  assert.deepEqual(res, { appId: 'codex-desktop', supported: true, closedCount: 2, forcedCount: 1, remainingCount: 0, timedOut: false });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].cmd, 'powershell.exe');
  assert.ok(recorded[0].args.includes('-EncodedCommand'));
  assert.equal(recorded[0].opts.shell, false);
  assert.equal(recorded[0].opts.windowsHide, true);

  const payload = JSON.parse(recorded[0].getStdin());
  assert.ok(payload.excludePids.includes(process.pid));
  assert.equal(payload.rules.some(r => r.image === 'ChatGPT.exe'), true);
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
