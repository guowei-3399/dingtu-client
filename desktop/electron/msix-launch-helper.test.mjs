import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MSIX_FORBIDDEN_CAGE_ENV_KEYS,
  MSIX_JOB_SAFE_ENV_KEYS,
  MSIX_LAUNCH_JOB_ARG_PREFIX,
  extractMsixLaunchJobArg,
  filterMsixSafeArgs,
  filterMsixSafeEnv,
  getDefaultMsixJobDir,
  isAllowedMsixArg,
  isAllowedMsixExecutable,
  isClaudeDesktopMsixExecutable,
  runMsixLaunchHelperFromArgv,
  stripForbiddenMsixEnv,
  writeMsixLaunchJob,
} from './msix-launch-helper.mjs';
import { SAFE_LAUNCH_GEO_ENV_KEYS, buildSafeLaunchAugmentation } from './safe-environment.mjs';

test('msix launch helper strips secrets from job files, spawns detached GUI, deletes job, and writes atomic PID receipt', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-msix-helper-'));
  try {
    const filtered = filterMsixSafeEnv({
      HTTP_PROXY: 'http://127.0.0.1:17899',
      http_proxy: 'http://127.0.0.1:17899',
      HTTPS_PROXY: 'http://127.0.0.1:17899',
      https_proxy: 'http://127.0.0.1:17899',
      LANGUAGE: 'en_US:en',
      LC_MESSAGES: 'en_US.UTF-8',
      LC_CTYPE: 'en_US.UTF-8',
      LC_NUMERIC: 'en_US.UTF-8',
      CODEX_HOME: 'C:\\Users\\Demo\\profile',
      OPENAI_API_KEY: 'sk-secret-must-never-persist',
      ACCESS_TOKEN: 'nda-secret-must-never-persist',
      COOKIE: 'session=secret',
    });
    assert.equal(filtered.HTTP_PROXY, 'http://127.0.0.1:17899');
    assert.equal(filtered.LANGUAGE, 'en_US:en');
    assert.equal(filtered.LC_MESSAGES, 'en_US.UTF-8');
    assert.equal(filtered.LC_CTYPE, 'en_US.UTF-8');
    assert.equal(filtered.LC_NUMERIC, 'en_US.UTF-8');
    assert.equal(filtered.CODEX_HOME, 'C:\\Users\\Demo\\profile');
    assert.equal(filtered.OPENAI_API_KEY, undefined);
    assert.equal(filtered.ACCESS_TOKEN, undefined);
    assert.equal(filtered.COOKIE, undefined);

    const job = writeMsixLaunchJob({
      jobDir: tmp,
      executable: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe',
      args: [
        '--proxy-server=http://127.0.0.1:17899',
        '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
        '--remote-debugging-port=42111',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--enforce-webrtc-ip-permission-check',
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1',
        '--lang=en-US',
        '--host-resolver-rules=MAP * ~NOTFOUND;calc.exe',
        '--lang=en_US;calc',
        '--force-webrtc-ip-handling-policy=default',
        '--gpu-launcher=calc.exe',
      ],
      env: {
        HTTP_PROXY: 'http://127.0.0.1:17899',
        http_proxy: 'http://127.0.0.1:17899',
        LANGUAGE: 'en_US:en',
        LC_MESSAGES: 'en_US.UTF-8',
        CODEX_HOME: path.join(tmp, 'codex-home'),
        REFRESH_TOKEN: '1//secret-must-strip',
      },
    });
    assert.equal(existsSync(job.jobPath), true);
    const jobDiskRaw = readFileSync(job.jobPath, 'utf8');
    assert.doesNotMatch(jobDiskRaw, /REFRESH_TOKEN|secret-must-strip|gpu-launcher|receiptPath|calc/);
    assert.equal(extractMsixLaunchJobArg(['electron.exe', job.arg]), job.jobPath);
    assert.equal(extractMsixLaunchJobArg(['electron.exe', '--other']), null);

    let spawnCall = null;
    let unrefCalled = false;
    const res = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${job.jobPath}`], {
      allowedJobDir: tmp,
      baseEnv: { SystemRoot: 'C:\\Windows' },
      spawn: (exe, args, opts) => {
        spawnCall = { exe, args, opts };
        return { pid: 54321, unref() { unrefCalled = true; } };
      },
    });
    assert.equal(res.handled, true);
    assert.equal(res.ok, true);
    assert.equal(res.pid, 54321);
    assert.equal(unrefCalled, true);
    assert.equal(existsSync(job.jobPath), false, 'ephemeral job JSON must be unlinked after reading');
    assert.equal(existsSync(job.receiptPath), true);
    assert.deepEqual(JSON.parse(readFileSync(job.receiptPath, 'utf8')), { ok: true, pid: 54321 });
    assert.equal(spawnCall.exe, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe');
    assert.deepEqual(spawnCall.args, [
      '--proxy-server=http://127.0.0.1:17899',
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
      '--remote-debugging-port=42111',
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1',
      '--lang=en-US',
    ]);
    assert.equal(spawnCall.opts.detached, true);
    assert.equal(spawnCall.opts.shell, false);
    assert.equal(spawnCall.opts.env.HTTP_PROXY, 'http://127.0.0.1:17899');
    assert.equal(spawnCall.opts.env.http_proxy, 'http://127.0.0.1:17899');
    assert.equal(spawnCall.opts.env.LANGUAGE, 'en_US:en');
    assert.equal(spawnCall.opts.env.LC_MESSAGES, 'en_US.UTF-8');
    assert.equal(existsSync(path.join(tmp, 'codex-home')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('msix launch helper rejects arbitrary jobPath, non-UUID filenames, non-MSIX executables, arbitrary args, and spoofed JSON receiptPath', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-msix-sec-'));
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'dingtu-msix-out-'));
  try {
    let spawned = 0;
    const mockSpawn = () => { spawned += 1; return { pid: 999, unref() {} }; };

    // 1. Default job dir lives under host ~/.dingtu-runtime/msix-jobs (avoids AppX TEMP VFS redirection)
    assert.equal(getDefaultMsixJobDir(), path.join(os.homedir(), '.dingtu-runtime', 'msix-jobs'));

    // 2. Rejects jobPath outside allowedJobDir and traversal / non-UUID filenames
    const outsideJob = path.join(outsideDir, 'msix-job-11111111-1111-4111-8111-111111111111.json');
    writeFileSync(outsideJob, JSON.stringify({ version: 1, executable: 'cmd.exe', args: [] }));
    const outRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${outsideJob}`], {
      allowedJobDir: tmp,
      spawn: mockSpawn,
    });
    assert.equal(outRes.handled, true);
    assert.equal(outRes.ok, false);
    assert.equal(outRes.errorCode, 'MSIX_JOB_PATH_NOT_ALLOWED');
    assert.equal(existsSync(outsideJob), true, 'must never touch files outside allowedJobDir');

    const badNameJob = path.join(tmp, 'evil.json');
    writeFileSync(badNameJob, JSON.stringify({ version: 1, executable: 'cmd.exe', args: [] }));
    const badNameRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${badNameJob}`], {
      allowedJobDir: tmp,
      spawn: mockSpawn,
    });
    assert.equal(badNameRes.errorCode, 'MSIX_JOB_PATH_NOT_ALLOWED');

    // 3. Rejects arbitrary executable (cmd.exe, powershell.exe, unknown WindowsApps, '..' traversal)
    const allowedAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe';
    assert.equal(isAllowedMsixExecutable(allowedAlias, { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' }), true);
    assert.equal(isAllowedMsixExecutable('C:\\Program Files\\WindowsApps\\Claude_4.23_x64__pzs8sxrjxfjjc\\app\\Claude.exe'), true);
    assert.equal(isAllowedMsixExecutable('cmd.exe'), false);
    assert.equal(isAllowedMsixExecutable('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), false);
    assert.equal(isAllowedMsixExecutable('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0\\app\\..\\..\\Windows\\System32\\cmd.exe'), false);
    assert.equal(isAllowedMsixExecutable('C:\\Program Files\\WindowsApps\\EvilPkg_1.0\\app\\Evil.exe'), false);

    assert.throws(() => writeMsixLaunchJob({ jobDir: tmp, executable: 'C:\\Windows\\System32\\cmd.exe' }), { code: 'MSIX_EXECUTABLE_NOT_ALLOWED' });

    const uuid = '22222222-2222-4222-8222-222222222222';
    const spoofedReceipt = path.join(outsideDir, 'pwned.json');
    const maliciousJobPath = path.join(tmp, `msix-job-${uuid}.json`);
    writeFileSync(maliciousJobPath, JSON.stringify({
      version: 1,
      executable: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/c', 'calc.exe'],
      receiptPath: spoofedReceipt,
    }));
    const evilExecRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${maliciousJobPath}`], {
      allowedJobDir: tmp,
      spawn: mockSpawn,
    });
    assert.equal(evilExecRes.handled, true);
    assert.equal(evilExecRes.ok, false);
    assert.equal(evilExecRes.errorCode, 'MSIX_EXECUTABLE_NOT_ALLOWED');
    assert.equal(spawned, 0);
    assert.equal(existsSync(spoofedReceipt), false, 'spoofed JSON receiptPath must be ignored');
    assert.equal(existsSync(path.join(tmp, `msix-receipt-${uuid}.json`)), true, 'receipt only written deterministically in allowedJobDir');

    // 4. Ignores spoofed JSON receiptPath even on valid launch and filters args strictly (codex-desktop permits CDP; claude-desktop strips CDP)
    const uuid2 = '33333333-3333-4333-8333-333333333333';
    const validJobPath = path.join(tmp, `msix-job-${uuid2}.json`);
    const codexAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex-desktop.exe';
    writeFileSync(validJobPath, JSON.stringify({
      version: 1,
      executable: codexAlias,
      args: [
        '--no-proxy-server',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=43210',
        '--user-data-dir=C:\\Users\\Demo\\profile',
        '--user-data-dir=C:\\Users\\Demo\\..\\escape',
        '--utility-cmd-prefix=calc.exe',
      ],
      receiptPath: spoofedReceipt,
    }));
    let capturedArgs = null;
    const okRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${validJobPath}`], {
      allowedJobDir: tmp,
      baseEnv: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
      spawn: (_exe, args) => { capturedArgs = args; return { pid: 7777, unref() {} }; },
    });
    assert.equal(okRes.ok, true);
    assert.equal(existsSync(spoofedReceipt), false);
    assert.equal(existsSync(path.join(tmp, `msix-receipt-${uuid2}.json`)), true);
    assert.deepEqual(capturedArgs, [
      '--no-proxy-server',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=43210',
      '--user-data-dir=C:\\Users\\Demo\\profile',
    ]);
    assert.equal(isAllowedMsixArg('--remote-debugging-port=99999'), false);
    assert.deepEqual(filterMsixSafeArgs(['--js-flags=--evil', '--no-proxy-server']), ['--no-proxy-server']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('msix launch helper forwards real buildSafeLaunchAugmentation geo/proxy env and anti-leak CLI args while stripping unauthorized secrets', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-msix-ssot-'));
  try {
    const aug = buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'electron-launch',
      appId: 'codex-desktop',
      exitGeo: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
    });
    const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0\\app\\Codex.exe';
    const job = writeMsixLaunchJob({
      jobDir: tmp,
      executable: exe,
      args: [
        '--proxy-server=http://127.0.0.1:17899',
        '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
        ...aug.extraArgs,
      ],
      env: {
        ...aug.envPatch,
        OPENAI_API_KEY: 'sk-secret-must-strip',
      },
    });
    let spawned = null;
    const res = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${job.jobPath}`], {
      allowedJobDir: tmp,
      baseEnv: { SystemRoot: 'C:\\Windows' },
      spawn: (targetExe, targetArgs, targetOpts) => {
        spawned = { targetExe, targetArgs, targetOpts };
        return { pid: 65432, unref() {} };
      },
    });
    assert.equal(res.handled, true);
    assert.equal(res.ok, true);
    for (const geoKey of SAFE_LAUNCH_GEO_ENV_KEYS) {
      assert.equal(spawned.targetOpts.env[geoKey], aug.envPatch[geoKey], `expected ${geoKey} forwarded through MSIX helper`);
    }
    assert.equal(spawned.targetOpts.env.HTTP_PROXY, 'http://127.0.0.1:17899');
    assert.equal(spawned.targetOpts.env.OPENAI_API_KEY, undefined);
    for (const arg of aug.extraArgs) {
      assert.ok(spawned.targetArgs.includes(arg), `expected CLI arg ${arg} forwarded through MSIX helper`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('msix launch helper handles 8.3 short paths, family subdir aliases, missing ENOENT executable, and spawn without PID', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-msix-short-'));
  try {
    // 1. Package-family subdirectory execution aliases are permitted alongside top-level aliases
    assert.equal(isAllowedMsixExecutable('C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex-desktop.exe'), true);
    assert.equal(isAllowedMsixExecutable('C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\codex-desktop.exe'), true);
    assert.equal(isAllowedMsixExecutable('C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\Claude_pzs8sxrjxfjjc\\claude-desktop.exe'), true);

    // 2. 8.3 short-path alias in DesktopPackage env matches canonical allowedJobDir and writes receipt cleanly
    const exe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1123_x64__2p2nqsd0c76g0\\app\\Codex.exe';
    const longBaseDir = path.join(tmp, 'Administrator', 'dingtu-msix-jobs');
    const shortAliasDir = path.join(tmp, 'ADMINI~1', 'dingtu-msix-jobs');
    const job = writeMsixLaunchJob({ jobDir: longBaseDir, executable: exe, args: ['--proxy-server=http://127.0.0.1:17899'] });
    const shortArgPath = path.join(shortAliasDir, path.basename(job.jobPath));
    const mockRealpath = p => (String(p).includes('ADMINI~1') ? longBaseDir : String(p));
    mockRealpath.native = mockRealpath;

    const shortRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${shortArgPath}`], {
      allowedJobDir: longBaseDir,
      realpathSync: mockRealpath,
      spawn: () => ({ pid: 9012, unref() {}, on() {} }),
    });
    assert.equal(shortRes.handled, true);
    assert.equal(shortRes.ok, true);
    assert.equal(shortRes.pid, 9012);
    assert.equal(existsSync(job.receiptPath), true);

    // 3. Missing executable under production defaultSpawn fails with ENOENT (does not write ok: true)
    const missingExeJob = writeMsixLaunchJob({
      jobDir: longBaseDir,
      executable: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.9999_x64__2p2nqsd0c76g0\\app\\Codex.exe',
    });
    const missingRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${missingExeJob.jobPath}`], {
      allowedJobDir: longBaseDir,
      spawn: defaultSpawn,
      exists: p => path.basename(String(p)) === path.basename(missingExeJob.jobPath),
    });
    assert.equal(missingRes.handled, true);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.errorCode, 'ENOENT');
    assert.equal(JSON.parse(readFileSync(missingExeJob.receiptPath, 'utf8')).errorCode, 'ENOENT');

    // 4. Spawn without valid positive PID reports MSIX_SPAWN_NO_PID instead of ok: true
    const noPidJob = writeMsixLaunchJob({ jobDir: longBaseDir, executable: exe });
    const noPidRes = runMsixLaunchHelperFromArgv(['electron.exe', `${MSIX_LAUNCH_JOB_ARG_PREFIX}${noPidJob.jobPath}`], {
      allowedJobDir: longBaseDir,
      spawn: () => ({ on() {}, unref() {} }),
    });
    assert.equal(noPidRes.handled, true);
    assert.equal(noPidRes.ok, false);
    assert.equal(noPidRes.errorCode, 'MSIX_SPAWN_NO_PID');
    assert.equal(JSON.parse(readFileSync(noPidJob.receiptPath, 'utf8')).errorCode, 'MSIX_SPAWN_NO_PID');

    // 5. MSIX_FORBIDDEN_CAGE_ENV_KEYS excluded from MSIX_JOB_SAFE_ENV_KEYS, filterMsixSafeEnv, and stripForbiddenMsixEnv
    for (const forbidden of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'USERNAME', 'USER', 'COMPUTERNAME', 'HOSTNAME', 'KEYCHAIN_PATH']) {
      assert.equal(MSIX_FORBIDDEN_CAGE_ENV_KEYS.has(forbidden), true);
      assert.equal(MSIX_JOB_SAFE_ENV_KEYS.includes(forbidden), false);
    }
    const stripped = stripForbiddenMsixEnv({
      AppData: 'C:\\cage\\appdata',
      LocalAppData: 'C:\\cage\\localappdata',
      userprofile: 'C:\\cage\\home',
      Temp: 'C:\\cage\\temp',
      CODEX_HOME: 'C:\\cage\\home\\.codex',
      HTTP_PROXY: 'http://127.0.0.1:17901',
    });
    assert.equal(stripped.AppData, undefined);
    assert.equal(stripped.LocalAppData, undefined);
    assert.equal(stripped.userprofile, undefined);
    assert.equal(stripped.Temp, undefined);
    assert.equal(stripped.CODEX_HOME, 'C:\\cage\\home\\.codex');
    assert.equal(stripped.HTTP_PROXY, 'http://127.0.0.1:17901');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.3.3 isClaudeDesktopMsixExecutable and filterMsixSafeArgs strip forbidden switches for Claude Desktop 4.x/19.x MSIX', () => {
  const claudeWinApps = 'C:\\Program Files\\WindowsApps\\Claude_4.23118.0_x64__abc123\\app\\Claude.exe';
  const claudeAlias = 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe';
  const codexWinApps = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3_x64__xyz\\app\\Codex.exe';
  assert.equal(isClaudeDesktopMsixExecutable(claudeWinApps), true);
  assert.equal(isClaudeDesktopMsixExecutable(claudeAlias), true);
  assert.equal(isClaudeDesktopMsixExecutable(codexWinApps), false);

  const rawArgs = [
    '--proxy-server=http://127.0.0.1:17899',
    '--remote-debugging-port=9222',
    '--remote-debugging-address=127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--user-data-dir=C:\\Users\\Alice\\AppData\\Roaming\\Claude-Dingtu-Default',
  ];
  assert.deepEqual(
    filterMsixSafeArgs(rawArgs, { executable: claudeWinApps }),
    [
      '--proxy-server=http://127.0.0.1:17899',
      '--user-data-dir=C:\\Users\\Alice\\AppData\\Roaming\\Claude-Dingtu-Default',
    ],
  );
  assert.deepEqual(
    filterMsixSafeArgs(rawArgs, { executable: codexWinApps }),
    rawArgs,
  );
});
