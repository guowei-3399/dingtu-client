import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MANAGED_SESSION_META_FILE,
  STRIP_PROXY_ENV_KEYS,
  buildExternalOAuthLaunchSpec,
  buildIsolatedChromeAppLaunchSpec,
  createExternalOAuthBrowser,
  findSystemChromiumBrowser,
} from './external-oauth-browser.mjs';

test('findSystemChromiumBrowser prefers Chrome over Edge on Windows, macOS, and Linux', () => {
  const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const winEdge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const env = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
  };

  assert.deepEqual(
    findSystemChromiumBrowser({ platform: 'win32', env, existsSync: p => p === winChrome || p === winEdge }),
    { browser: 'chrome', executablePath: winChrome },
  );
  assert.deepEqual(
    findSystemChromiumBrowser({ platform: 'win32', env, existsSync: p => p === winEdge }),
    { browser: 'edge', executablePath: winEdge },
  );
  assert.equal(
    findSystemChromiumBrowser({ platform: 'win32', env, existsSync: () => false }),
    null,
  );

  assert.deepEqual(
    findSystemChromiumBrowser({
      platform: 'darwin',
      homedir: '/Users/dev',
      existsSync: p => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    }),
    { browser: 'edge', executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
  );
  assert.deepEqual(
    findSystemChromiumBrowser({
      platform: 'linux',
      existsSync: p => p === '/usr/bin/google-chrome-stable',
    }),
    { browser: 'chrome', executablePath: '/usr/bin/google-chrome-stable' },
  );
});

test('buildExternalOAuthLaunchSpec & buildIsolatedChromeAppLaunchSpec enforce fail-closed 17899 proxy, strip inherited proxy env, disable QUIC, and emit zero CDP/spoofing flags', () => {
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth-callback';
  const poisonedEnv = {
    PATH: 'C:\\Windows',
    ELECTRON_RUN_AS_NODE: '1',
    HTTP_PROXY: 'http://127.0.0.1:7897',
    http_proxy: 'http://127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    https_proxy: 'http://127.0.0.1:7897',
    ALL_PROXY: 'socks5://127.0.0.1:7897',
    all_proxy: 'socks5://127.0.0.1:7897',
    NO_PROXY: 'localhost',
    no_proxy: 'localhost',
    NODE_USE_ENV_PROXY: '1',
  };
  for (const environmentMode of ['safe_tunnel']) {
    // Fail-closed when proxyReady !== true in tunnel modes (NEVER launch proxied:false into Clash system proxy)
    assert.throws(
      () => buildExternalOAuthLaunchSpec({ url, userDataDir: 'C:\\Temp\\dingtu-oauth-test', environmentMode, proxyReady: false, baseEnv: poisonedEnv }),
      { code: 'LOCAL_PROXY_NOT_READY' },
    );
    assert.throws(
      () => buildIsolatedChromeAppLaunchSpec({ url, userDataDir: 'C:\\Temp\\dingtu-app-test', environmentMode, proxyReady: false, baseEnv: poisonedEnv }),
      { code: 'LOCAL_PROXY_NOT_READY' },
    );

    const spec = buildExternalOAuthLaunchSpec({
      url,
      userDataDir: 'C:\\Temp\\dingtu-oauth-test',
      environmentMode,
      proxyReady: true,
      baseEnv: poisonedEnv,
    });
    assert.equal(spec.proxied, true);
    assert.ok(spec.args.includes('--user-data-dir=C:\\Temp\\dingtu-oauth-test'));
    assert.ok(spec.args.includes('--no-first-run'));
    assert.ok(spec.args.includes('--no-default-browser-check'));
    assert.ok(spec.args.includes('--hide-crash-restore-bubble'));
    assert.ok(spec.args.includes('--disable-sync'));
    assert.ok(spec.args.includes('--disable-extensions'));
    assert.ok(spec.args.includes('--new-window'));
    assert.ok(spec.args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(spec.args.includes('--proxy-bypass-list=127.0.0.1;localhost;[::1]'));
    assert.ok(spec.args.includes('--disable-quic'));
    assert.ok(!spec.args.some(arg => arg.startsWith('--host-resolver-rules=')));
    assert.ok(!spec.args.some(arg => arg.startsWith('--lang=')));
    assert.equal(spec.args[spec.args.length - 1], url);
    assert.equal(spec.env.TZ, undefined);
    assert.equal(spec.env.ELECTRON_RUN_AS_NODE, undefined);
    for (const k of STRIP_PROXY_ENV_KEYS) {
      assert.equal(spec.env[k], undefined, `buildExternalOAuthLaunchSpec must strip ${k}`);
    }
    assert.ok(!spec.args.some(arg => /remote-debugging|enable-automation|headless/i.test(arg)));

    const appSpec = buildIsolatedChromeAppLaunchSpec({
      url: 'https://claude.ai/',
      userDataDir: 'C:\\Temp\\dingtu-app-test',
      environmentMode,
      proxyReady: true,
      baseEnv: poisonedEnv,
    });
    assert.equal(appSpec.proxied, true);
    assert.ok(appSpec.args.includes('--hide-crash-restore-bubble'));
    assert.ok(appSpec.args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(appSpec.args.includes('--disable-quic'));
    assert.ok(!appSpec.args.some(arg => arg.startsWith('--host-resolver-rules=')));
    for (const k of STRIP_PROXY_ENV_KEYS) {
      assert.equal(appSpec.env[k], undefined, `buildIsolatedChromeAppLaunchSpec must strip ${k}`);
    }
  }

  // own_network never injects 17899 proxy, host-resolver-rules, lang, or TZ, strips ONLY Dingtu 17899 env vars, and preserves host Clash/VPN proxy env vars
  const ownMixedEnv = {
    ...poisonedEnv,
    HTTP_PROXY: 'http://127.0.0.1:17899',
    http_proxy: 'http://127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    ALL_PROXY: 'socks5h://localhost:17899',
    all_proxy: 'socks5://127.0.0.1:7897',
  };
  const ownSpec = buildExternalOAuthLaunchSpec({
    url,
    userDataDir: 'C:\\Temp\\dingtu-oauth-own',
    environmentMode: 'own_network',
    proxyReady: false,
    baseEnv: ownMixedEnv,
  });
  assert.equal(ownSpec.proxied, false);
  assert.ok(!ownSpec.args.some(arg => arg.startsWith('--proxy-server=')));
  assert.ok(!ownSpec.args.some(arg => arg.startsWith('--host-resolver-rules=')));
  assert.ok(!ownSpec.args.some(arg => arg.startsWith('--lang=')));
  assert.equal(ownSpec.env.TZ, undefined);
  assert.equal(ownSpec.env.HTTP_PROXY, undefined, 'Dingtu 17899 HTTP_PROXY must be stripped in own_network');
  assert.equal(ownSpec.env.ALL_PROXY, undefined, 'Dingtu 17899 ALL_PROXY must be stripped in own_network');
  assert.equal(ownSpec.env.http_proxy, 'http://127.0.0.1:7897', 'user host proxy must be preserved in own_network');
  assert.equal(ownSpec.env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(ownSpec.env.all_proxy, 'socks5://127.0.0.1:7897');
  assert.equal(ownSpec.env.NO_PROXY, 'localhost');
});

test('buildExternalOAuthLaunchSpec rejects non-HTTPS, credentialed, and local/LAN URLs', () => {
  for (const badUrl of [
    'http://accounts.google.com/o/oauth2/v2/auth',
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    'https://user:secret@accounts.google.com/o/oauth2/v2/auth',
    'https://127.0.0.1:17899/test',
    'https://192.168.1.1/login',
    '',
  ]) {
    assert.throws(
      () => buildExternalOAuthLaunchSpec({ url: badUrl, userDataDir: 'C:\\Temp\\x' }),
      { code: 'BROWSER_URL_NOT_ALLOWED' },
      `Expected rejection for ${badUrl}`,
    );
  }
});

test('createExternalOAuthBrowser spawns isolated profile with shell:false and cleans up temp dir on close/dispose', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-oauth-unit-'));
  const spawned = [];
  const fakeChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

  class FakeChild extends EventEmitter {
    constructor(cmd, args, opts) {
      super();
      this.cmd = cmd;
      this.args = args;
      this.opts = opts;
      this.killed = false;
    }
    kill() {
      this.killed = true;
      this.emit('exit', 0, null);
    }
  }

  try {
    const ext = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === fakeChrome,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      exitGeoProvider: () => ({ countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' }),
      cleanupRetryDelayMs: 10,
      closeCallbackDelayMs: 20,
      spawn: (cmd, args, opts) => {
        const child = new FakeChild(cmd, args, opts);
        spawned.push(child);
        return child;
      },
    });

    let closedCalled = 0;
    const handle = await ext.openOAuthWindow({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc',
      onClosed: () => { closedCalled += 1; },
    });

    assert.equal(handle.browser, 'chrome');
    assert.equal(handle.fallback, false);
    assert.equal(handle.proxied, true);
    assert.equal(ext.activeCount(), 1);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, fakeChrome);
    assert.equal(spawned[0].opts.shell, false);
    assert.ok(spawned[0].args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.equal(spawned[0].opts.env.TZ, undefined);

    // Verify ephemeral profile dir was created on disk
    const stat = await fs.stat(handle.userDataDir);
    assert.equal(stat.isDirectory(), true);

    // Closing programmatically kills process, removes temp dir, and does NOT trigger onClosed cancellation
    handle.close();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(spawned[0].killed, true);
    assert.equal(closedCalled, 0);
    assert.equal(ext.activeCount(), 0);
    await assert.rejects(() => fs.stat(handle.userDataDir), { code: 'ENOENT' });

    // Natural user exit after alive window triggers onClosed and cleans up temp dir
    let userClosed = 0;
    const handle2 = await ext.openOAuthWindow({
      url: 'https://auth.openai.com/oauth/authorize?client_id=codex',
      onClosed: () => { userClosed += 1; },
    });
    await new Promise(r => setTimeout(r, 430));
    spawned[1].emit('exit', 0, null);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(userClosed, 1);
    assert.equal(ext.activeCount(), 0);
    await assert.rejects(() => fs.stat(handle2.userDataDir), { code: 'ENOENT' });
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('createExternalOAuthBrowser fails closed by default in tunnel modes, blocks system fallback unless explicitly allowed in own_network, and audits oauth_browser_open', async () => {
  const openedUrls = [];
  const audits = [];
  const tunnelExt = createExternalOAuthBrowser({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files' },
    existsSync: () => false,
    environmentModeProvider: () => 'safe_tunnel',
    proxyReadyProvider: () => true,
    systemProxyConflictProvider: () => true,
    onAudit: (ev, details) => audits.push({ ev, details }),
    openExternalFallback: async url => { openedUrls.push(url); },
  });

  // Even when openExternalFallback is provided, default allowSystemFallback:false fails closed
  await assert.rejects(
    () => tunnelExt.openOAuthWindow({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fallback&token=secret123',
    }),
    { code: 'AUTH_BROWSER_OPEN_FAILED' },
  );
  assert.deepEqual(openedUrls, []);
  assert.equal(audits.at(-1).ev, 'oauth_browser_open');
  assert.equal(audits.at(-1).details.systemProxyConflict, true);
  assert.equal(audits.at(-1).details.hostname, 'accounts.google.com');
  assert.doesNotMatch(JSON.stringify(audits), /secret123/);

  // Fail-closed with LOCAL_PROXY_NOT_READY before launching when tunnel mode lacks proxyReady
  const unreadyExt = createExternalOAuthBrowser({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files' },
    existsSync: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    proxyReadyProvider: () => false,
    onAudit: (ev, details) => audits.push({ ev, details }),
  });
  await assert.rejects(
    () => unreadyExt.openOAuthWindow({ url: 'https://accounts.google.com/v3/signin/challenge' }),
    { code: 'LOCAL_PROXY_NOT_READY' },
  );
  assert.equal(audits.at(-1).details.code, 'LOCAL_PROXY_NOT_READY');

  // Only own_network + explicit allowSystemFallback:true may fall back to openExternalFallback
  const ownExt = createExternalOAuthBrowser({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:\\Program Files' },
    existsSync: () => false,
    environmentModeProvider: () => 'own_network',
    proxyReadyProvider: () => false,
    openExternalFallback: async url => { openedUrls.push(url); },
  });
  const handle = await ownExt.openOAuthWindow({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=own',
    allowSystemFallback: true,
  });
  assert.equal(handle.browser, 'system');
  assert.equal(handle.fallback, true);
  assert.equal(handle.proxied, false);
  assert.deepEqual(openedUrls, ['https://accounts.google.com/o/oauth2/v2/auth?client_id=own']);
});

test('createExternalOAuthBrowser guards persistent verify-profiles against foreign lock and <500ms single-instance proxy-drop handoff', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-handoff-guard-'));
  const persistentDir = path.join(sandboxRoot, 'acct-verify');
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  try {
    // 1. Pre-launch foreign lock detected -> automatically launches in fresh isolated temp dir
    const spawnedLocked = [];
    const auditsLocked = [];
    const extLocked = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      isProfileDirLocked: async () => true,
      onAudit: (ev, details) => auditsLocked.push({ ev, details }),
      spawn: (exe, args, opts) => {
        const child = Object.assign(new EventEmitter(), { kill() { this.emit('exit', 0, null); } });
        spawnedLocked.push({ exe, args, opts, child });
        return child;
      },
      handoffProbeMs: 30,
      cleanupRetryDelayMs: 10,
    });
    const hLocked = await extLocked.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/verify?token=topsecret',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(hLocked.handoffDetected, true);
    assert.equal(hLocked.isolatedFallback, true);
    assert.notEqual(hLocked.userDataDir, persistentDir);
    assert.ok(spawnedLocked[0].args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(spawnedLocked[0].args.includes('--disable-quic'));
    assert.equal(auditsLocked.at(-1).details.handoffDetected, true);
    assert.equal(auditsLocked.at(-1).details.isolatedFallback, true);
    assert.doesNotMatch(JSON.stringify(auditsLocked), /topsecret/);
    hLocked.close();

    // 2. Runtime <500ms rapid exit (untracked Chrome handoff) -> automatically relaunches once in fresh isolated dir
    const spawnedHandoff = [];
    const auditsHandoff = [];
    const extHandoff = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      isProfileDirLocked: async () => false,
      onAudit: (ev, details) => auditsHandoff.push({ ev, details }),
      spawn: (exe, args, opts) => {
        const child = Object.assign(new EventEmitter(), { kill() { this.emit('exit', 0, null); } });
        spawnedHandoff.push({ exe, args, opts, child });
        if (spawnedHandoff.length === 1) {
          // Simulate existing Chrome instance absorbing URL and dropping --proxy-server (exits in 10ms)
          setTimeout(() => child.emit('exit', 0, null), 10);
        }
        return child;
      },
      handoffProbeMs: 60,
      cleanupRetryDelayMs: 10,
    });
    const hRetry = await extHandoff.openOAuthWindow({
      url: 'https://goo.gle/verify-flow?secret=xyz',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(spawnedHandoff.length, 2, 'must relaunch once into clean isolated profile on <500ms handoff');
    assert.equal(hRetry.handoffDetected, true);
    assert.equal(hRetry.isolatedFallback, true);
    assert.notEqual(hRetry.userDataDir, persistentDir);
    assert.ok(spawnedHandoff[1].args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(spawnedHandoff[1].args.includes('--disable-quic'));
    assert.equal(auditsHandoff.at(-1).details.handoffDetected, true);
    assert.equal(auditsHandoff.at(-1).details.hostname, 'goo.gle');
    assert.doesNotMatch(JSON.stringify(auditsHandoff), /xyz/);
    hRetry.close();
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('createExternalOAuthBrowser preserves persistentUserDataDir across close/exit for account verification closure', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-persist-verify-'));
  const persistentDir = path.join(sandboxRoot, 'acct-profile');
  try {
    const spawned = [];
    const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const ext = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      exitGeoProvider: () => ({ countryCode: 'US', timezone: 'America/Los_Angeles' }),
      spawn: (exe, args, opts) => {
        const child = Object.assign(new EventEmitter(), {
          killed: false,
          kill() { this.killed = true; this.emit('exit', 0, null); },
        });
        spawned.push({ exe, args, opts, child });
        return child;
      },
      cleanupRetryDelayMs: 10,
      closeCallbackDelayMs: 20,
    });

    const handle = await ext.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/challenge',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(handle.userDataDir, persistentDir);
    assert.equal(handle.proxied, true);
    assert.ok(spawned[0].args.includes(`--user-data-dir=${persistentDir}`));
    assert.ok(spawned[0].args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.equal((await fs.stat(persistentDir)).isDirectory(), true);

    handle.close();
    await new Promise(r => setTimeout(r, 60));
    assert.equal((await fs.stat(persistentDir)).isDirectory(), true, 'persistentUserDataDir must NOT be deleted on close');
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('managed persistent verify-profile state machine: same-session & cross-restart handoff, proxy-change restart preserving dir, graceful termination, and lock fail-closed fallback', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-verify-sm-'));
  const persistentDir = path.join(sandboxRoot, 'acct-verify-sm');
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  try {
    // 1. State A: Same-session second click on persistentUserDataDir hands off to running managed Chrome (<500ms helper exit)
    //    WITHOUT falling back to blank dingtu-oauth-iso-* temp dir or overwriting original owner tracking!
    let mode = 'safe_tunnel';
    let proxyReady = true;
    let fakeLocked = false;
    let nextPid = 41001;
    const alivePids = new Set();
    const terminateCalls = [];
    const spawned = [];
    const audits = [];

    const ext = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => mode,
      proxyReadyProvider: () => proxyReady,
      isProfileDirLocked: async () => fakeLocked,
      inspectProcessAlive: async pid => alivePids.has(pid),
      gracefulTerminateProcess: async ({ pid, child, forceAfterMs }) => {
        terminateCalls.push({ pid, forceAfterMs });
        alivePids.delete(pid);
        fakeLocked = false;
        child?.emit?.('exit', 0, null);
      },
      onAudit: (ev, details) => audits.push({ ev, details }),
      handoffProbeMs: 40,
      gracefulCloseTimeoutMs: 120,
      lockReleaseTimeoutMs: 250,
      spawn: (exe, args, opts) => {
        const pid = nextPid++;
        const child = Object.assign(new EventEmitter(), {
          pid,
          killed: false,
          kill() {
            this.killed = true;
            alivePids.delete(pid);
            this.emit('exit', 0, null);
          },
        });
        spawned.push({ pid, exe, args, opts, child });
        if (spawned.length === 2 && args.includes(`--user-data-dir=${persistentDir}`)) {
          // Helper process hands off URL to live Chrome #1 and exits cleanly in 10ms
          setTimeout(() => child.emit('exit', 0, null), 10);
        } else {
          alivePids.add(pid);
          fakeLocked = true;
        }
        return child;
      },
    });

    const firstHandle = await ext.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/continue?plt=first',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(firstHandle.userDataDir, persistentDir);
    assert.equal(firstHandle.handedOff, false);
    assert.equal(firstHandle.isolatedFallback, false);
    assert.equal(ext.activeCount(), 1);
    const metaRaw1 = await fs.readFile(path.join(persistentDir, MANAGED_SESSION_META_FILE), 'utf8');
    const meta1 = JSON.parse(metaRaw1);
    assert.equal(meta1.pid, 41001);
    assert.equal(meta1.proxied, true);
    assert.equal(meta1.proxyServer, 'http://127.0.0.1:17899');
    assert.doesNotMatch(metaRaw1, /accounts\.google\.com|first|token|cookie|@/i);

    const secondHandle = await ext.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/continue?plt=second',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(spawned.length, 2, 'must hand off directly without spawning fallback temp browser');
    assert.equal(secondHandle.userDataDir, persistentDir);
    assert.equal(secondHandle.handedOff, true);
    assert.equal(secondHandle.handoffDetected, false);
    assert.equal(secondHandle.isolatedFallback, false);
    assert.equal(ext.activeCount(), 1, 'original managed session remains the single tracked owner');
    assert.equal(audits.at(-1).details.handedOff, true);
    const meta2 = JSON.parse(await fs.readFile(path.join(persistentDir, MANAGED_SESSION_META_FILE), 'utf8'));
    assert.equal(meta2.pid, 41001, 'handoff helper exit must NOT clobber owner metadata');

    // 2. State C: Switching proxy config (safe_tunnel -> own_network) on live managed browser cleanly
    //    gracefully closes old PID, waits for unlock, and relaunches in the SAME persistentDir!
    mode = 'own_network';
    proxyReady = false;
    const modeSwitchHandle = await ext.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/continue?plt=own',
      persistentUserDataDir: persistentDir,
    });
    assert.equal(terminateCalls.some(c => c.pid === 41001 && c.forceAfterMs === 120), true);
    assert.equal(modeSwitchHandle.userDataDir, persistentDir, 'must preserve persistentDir across proxy switch');
    assert.equal(modeSwitchHandle.proxied, false);
    assert.equal(modeSwitchHandle.isolatedFallback, false);
    const meta3 = JSON.parse(await fs.readFile(path.join(persistentDir, MANAGED_SESSION_META_FILE), 'utf8'));
    assert.equal(meta3.pid, 41003);
    assert.equal(meta3.proxied, false);
    assert.equal(meta3.proxyServer, null);

    // Graceful close on persistent handle invokes gracefulTerminateProcess (avoiding Crashed bubble)
    await modeSwitchHandle.close();
    assert.equal(terminateCalls.some(c => c.pid === 41003), true);

    // 3. State B: Cross-restart recovery — fresh manager instance (empty memory activeByDir) reads
    //    on-disk .dingtu-browser-session.json with alive Chromium PID and matching proxy -> hands off cleanly!
    const crossDir = path.join(sandboxRoot, 'acct-cross-restart');
    await fs.mkdir(crossDir, { recursive: true });
    await fs.writeFile(path.join(crossDir, MANAGED_SESSION_META_FILE), JSON.stringify({
      version: 1,
      pid: 55123,
      browser: 'chrome',
      proxied: true,
      proxyServer: 'http://127.0.0.1:17899',
      startedAt: new Date().toISOString(),
    }));
    const aliveCross = new Set([55123]);
    let crossLocked = true;
    const crossSpawns = [];
    const extRestarted = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      isProfileDirLocked: async () => crossLocked,
      inspectProcessAlive: async pid => aliveCross.has(pid),
      gracefulTerminateProcess: async ({ pid }) => {
        aliveCross.delete(pid);
        crossLocked = false;
      },
      handoffProbeMs: 40,
      lockReleaseTimeoutMs: 200,
      spawn: (exe, args) => {
        const child = Object.assign(new EventEmitter(), {
          pid: 55999,
          kill() { this.emit('exit', 0, null); },
        });
        crossSpawns.push({ exe, args, child });
        if (args.includes(`--user-data-dir=${crossDir}`) && aliveCross.has(55123)) {
          setTimeout(() => child.emit('exit', 0, null), 10);
        }
        return child;
      },
    });
    const crossHandle = await extRestarted.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/continue?plt=restart',
      persistentUserDataDir: crossDir,
    });
    assert.equal(crossSpawns.length, 1, 'cross-restart matching proxy must hand off cleanly with single launch');
    assert.equal(crossHandle.userDataDir, crossDir);
    assert.equal(crossHandle.handedOff, true);
    assert.equal(crossHandle.isolatedFallback, false);
    assert.ok(crossSpawns[0].args.includes('--hide-crash-restore-bubble'));

    // 4. Cross-restart proxy mismatch where stubborn process refuses to unlock -> fails closed to isolated temp dir
    const stubDir = path.join(sandboxRoot, 'acct-stubborn-lock');
    await fs.mkdir(stubDir, { recursive: true });
    await fs.writeFile(path.join(stubDir, MANAGED_SESSION_META_FILE), JSON.stringify({
      version: 1,
      pid: 66123,
      browser: 'chrome',
      proxied: false,
      proxyServer: null,
      startedAt: new Date().toISOString(),
    }));
    const extStubborn = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      isProfileDirLocked: async () => true,
      inspectProcessAlive: async pid => pid === 66123,
      gracefulTerminateProcess: async () => {},
      lockReleaseTimeoutMs: 60,
      cleanupRetryDelayMs: 10,
      spawn: (exe, args) => {
        const child = Object.assign(new EventEmitter(), { pid: 66999, kill() { this.emit('exit', 0, null); } });
        assert.ok(!args.includes(`--user-data-dir=${stubDir}`), 'stubborn lock must fail closed into isolated temp dir');
        return child;
      },
    });
    const hStubborn = await extStubborn.openOAuthWindow({
      url: 'https://accounts.google.com/v3/signin/continue?plt=stubborn',
      persistentUserDataDir: stubDir,
    });
    assert.equal(hStubborn.isolatedFallback, true);
    assert.notEqual(hStubborn.userDataDir, stubDir);
    hStubborn.close({ force: true });
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('createExternalOAuthBrowser.closeAll gracefully closes active persistent and ephemeral windows across mode switch', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-oauth-closeall-'));
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const gracefulTerminatedPids = [];
  let nextPid = 71000;
  try {
    const ext = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      handoffProbeMs: 0,
      gracefulTerminateProcess: async ({ pid }) => {
        gracefulTerminatedPids.push(pid);
      },
      spawn: () => {
        nextPid += 1;
        return Object.assign(new EventEmitter(), {
          pid: nextPid,
          kill() { this.emit('exit', 0, null); },
        });
      },
    });

    const persistDir = path.join(sandboxRoot, 'persist-claude');
    await ext.openOAuthWindow({
      url: 'https://claude.ai/login',
      appMode: true,
      persistentUserDataDir: persistDir,
    });
    await ext.openOAuthWindow({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=c',
    });
    assert.equal(ext.activeCount(), 2);

    await ext.closeAll({ force: false });
    assert.equal(ext.activeCount(), 0);
    assert.deepEqual(gracefulTerminatedPids, [71001]);
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('createExternalOAuthBrowser closeEpoch barrier aborts in-flight launches, kills escaped child, and leaves activeCount === 0', async () => {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dingtu-oauth-epoch-'));
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const killedPids = [];
  let nextPid = 72000;
  try {
    // 1. closeAll() during observeHandoffMs window kills newly spawned process and throws AUTHORIZATION_CANCELLED
    let markSpawned;
    const spawnedPromise = new Promise(resolve => { markSpawned = resolve; });
    const ext = createExternalOAuthBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      existsSync: p => p === chromePath,
      tmpdir: () => sandboxRoot,
      environmentModeProvider: () => 'safe_tunnel',
      proxyReadyProvider: () => true,
      handoffProbeMs: 250,
      spawn: () => {
        nextPid += 1;
        const pid = nextPid;
        markSpawned?.();
        return Object.assign(new EventEmitter(), {
          pid,
          kill() { killedPids.push(pid); this.emit('exit', 0, null); },
        });
      },
    });
    const pending = ext.openOAuthWindow({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=epoch',
      persistentUserDataDir: path.join(sandboxRoot, 'acct-epoch'),
    });
    await spawnedPromise;
    await ext.closeAll({ force: true });
    await assert.rejects(pending, err => err?.code === 'AUTHORIZATION_CANCELLED');
    assert.equal(ext.activeCount(), 0);
    assert.deepEqual(killedPids, [72001]);
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('v1.55 external OAuth and Chrome app launch specs enforce proxy flags with zero CDP or fingerprint env spoofing when proxied', () => {
  const oauthSpec = buildExternalOAuthLaunchSpec({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    userDataDir: 'C:\\Users\\Test\\AppData\\Local\\Temp\\oauth-iso',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    baseEnv: {},
  });
  assert.ok(oauthSpec.args.includes('--proxy-server=http://127.0.0.1:17899'));
  assert.ok(oauthSpec.args.includes('--disable-quic'));
  assert.equal(oauthSpec.args.some(a => a.startsWith('--remote-debugging')), false);

  const chromeAppSpec = buildIsolatedChromeAppLaunchSpec({
    url: 'https://chatgpt.com/',
    userDataDir: 'C:\\Users\\Test\\AppData\\Local\\Temp\\chrome-app',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    baseEnv: {},
  });
  assert.ok(chromeAppSpec.args.includes('--proxy-server=http://127.0.0.1:17899'));
  assert.ok(chromeAppSpec.args.includes('--disable-quic'));
  assert.equal(chromeAppSpec.args.some(a => a.startsWith('--remote-debugging')), false);
  assert.equal(oauthSpec.env.TZ, undefined);
  assert.equal(oauthSpec.env.LANGUAGE, undefined);
  assert.equal(oauthSpec.env.LC_MESSAGES, undefined);
});

test('v1.56 §45.4 external-oauth-browser accepts 127.0.0.1:17901..17916 proxyUrl with matching exitGeo and rejects foreign ports', () => {
  const oauthSpec = buildExternalOAuthLaunchSpec({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    userDataDir: 'C:\\Users\\Test\\AppData\\Local\\Temp\\oauth-exit2',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    proxyUrl: 'http://127.0.0.1:17902',
    exitGeo: { countryCode: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP' },
    baseEnv: {},
  });
  assert.ok(oauthSpec.args.includes('--proxy-server=http://127.0.0.1:17902'));
  assert.equal(oauthSpec.proxyServer, 'http://127.0.0.1:17902');
  assert.equal(oauthSpec.env.TZ, undefined);
  assert.equal(oauthSpec.env.LANGUAGE, undefined);

  const chromeAppSpec = buildIsolatedChromeAppLaunchSpec({
    url: 'https://chatgpt.com/',
    userDataDir: 'C:\\Users\\Test\\AppData\\Local\\Temp\\chrome-exit2',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    proxyUrl: 'http://127.0.0.1:17903',
    exitGeo: { countryCode: 'SG', timezone: 'Asia/Singapore', locale: 'en-SG' },
    baseEnv: {},
  });
  assert.ok(chromeAppSpec.args.includes('--proxy-server=http://127.0.0.1:17903'));
  assert.equal(chromeAppSpec.env.TZ, undefined);

  assert.throws(() => buildExternalOAuthLaunchSpec({
    url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    userDataDir: 'C:\\Users\\Test\\AppData\\Local\\Temp\\oauth-bad',
    environmentMode: 'safe_tunnel',
    proxyReady: true,
    proxyUrl: 'http://127.0.0.1:7890',
  }), { code: 'LOCAL_PROXY_NOT_READY' });
});
