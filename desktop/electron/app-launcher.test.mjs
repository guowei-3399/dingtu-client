import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppLauncher, pickBestWindowsExecutable, resolveEnvironment } from './app-launcher.mjs';

const app = ({ platformStatus = 'verified', template = {} } = {}) => ({ id: 'codex', platformStatus, template: { status: platformStatus, adapter: 'env-launch', detect: { kind: 'executable', names: ['codex'] }, launch: { kind: 'exec', argv: ['codex', '--proxy'], env: { HTTP_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } }, ...template } });

test('launcher resolves only the local proxy placeholders', () => {
  assert.deepEqual(resolveEnvironment({ HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.https}}', WS_PROXY: '{{local.http}}', WSS_PROXY: '{{local.https}}', NO_PROXY: '{{local.host}}' }, {}), { HTTP_PROXY: 'http://127.0.0.1:17899', HTTPS_PROXY: 'http://127.0.0.1:17899', WS_PROXY: 'http://127.0.0.1:17899', WSS_PROXY: 'http://127.0.0.1:17899', NO_PROXY: '127.0.0.1' });
  assert.throws(() => resolveEnvironment({ HTTP_PROXY: '{{local.secret}}' }, {}), error => error.code === 'TEMPLATE_INVALID');
});

test('launcher never invokes a shell and only passes allowlisted proxy environment', () => {
  let received;
  const launcher = createAppLauncher({ platform: 'linux', env: { PATH: '/bin', HOME: '/home/test', OPENAI_API_KEY: 'raw-secret', ANTHROPIC_API_KEY: 'raw-secret', NOYA_INTERNAL_TOKEN: 'raw-secret' }, spawn: (command, args, options) => { received = { command, args, options }; return { once() {} }; } });
  launcher.launch(app());
  assert.equal(received.command, 'codex');
  assert.deepEqual(received.args, ['--proxy']);
  assert.equal(received.options.shell, false);
  assert.equal(received.options.env.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(received.options.env.ALL_PROXY, 'socks5://127.0.0.1:17899');
  assert.equal(received.options.env.HOME, '/home/test');
  assert.equal(received.options.env.OPENAI_API_KEY, undefined);
  assert.equal(received.options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(received.options.env.NOYA_INTERNAL_TOKEN, undefined);
});

test('electron launch templates receive local proxy flags with loopback bypass, desktop env vars, and detached unref', () => {
  let received;
  let unrefCalled = false;
  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      USERNAME: 'DemoUser',
      COMPUTERNAME: 'DEMO-PC',
      SYSTEMDRIVE: 'C:',
      ALLUSERSPROFILE: 'C:\\ProgramData',
      PUBLIC: 'C:\\Users\\Public',
      SESSIONNAME: 'Console',
      SECRET_TOKEN: 'must-not-leak',
    },
    spawn: (command, args, options) => {
      received = { command, args, options };
      return { once() {}, unref() { unrefCalled = true; } };
    },
  });
  launcher.launch(app({ template: {
    adapter: 'electron-launch',
    launch: {
      kind: 'exec',
      argv: ['C:\\Apps\\Antigravity.exe', '--proxy-server={{local.http}}', '--proxy-bypass-list=localhost;127.0.0.1;[::1];<local>'],
      env: { HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.https}}', NO_PROXY: '{{local.host}}' },
    },
  } }));
  assert.equal(received.command, 'C:\\Apps\\Antigravity.exe');
  assert.deepEqual(received.args, ['--proxy-server=http://127.0.0.1:17899', '--proxy-bypass-list=localhost;127.0.0.1;[::1];<local>']);
  assert.equal(received.options.env.HTTPS_PROXY, 'http://127.0.0.1:17899');
  assert.equal(received.options.env.USERNAME, 'DemoUser');
  assert.equal(received.options.env.COMPUTERNAME, 'DEMO-PC');
  assert.equal(received.options.env.SYSTEMDRIVE, 'C:');
  assert.equal(received.options.env.ALLUSERSPROFILE, 'C:\\ProgramData');
  assert.equal(received.options.env.PUBLIC, 'C:\\Users\\Public');
  assert.equal(received.options.env.SESSIONNAME, 'Console');
  assert.equal(received.options.env.SECRET_TOKEN, undefined);
  assert.equal(received.options.shell, false);
  assert.equal(received.options.detached, true);
  assert.equal(unrefCalled, true);
});

test('launcher refuses unverified, non-exec, malformed and shell-like templates', () => {
  const launcher = createAppLauncher({ spawn: () => ({ once() {} }) });
  for (const candidate of [app({ platformStatus: 'unverified' }), app({ template: { adapter: 'system-proxy' } }), app({ template: { launch: { kind: 'exec', argv: ['sh -c evil'], env: {} } } })]) assert.throws(() => launcher.launch(candidate), error => ['APP_NOT_READY', 'TEMPLATE_INVALID'].includes(error.code));
});

test('launcher keeps future app-server and profile adapters fail-closed until their supervisor exists', () => {
  const launcher = createAppLauncher({ spawn: () => ({ once() {} }) });
  for (const adapter of ['app-server', 'electron-profile']) {
    const candidate = app({ template: { adapter, launch: { kind: 'exec', argv: ['codex'], env: { HTTP_PROXY: '{{local.http}}' } } } });
    assert.throws(() => launcher.plan(candidate), error => error.code === 'APP_ADAPTER_UNSUPPORTED');
  }
});

test('detection returns installed, not-installed and unknown without launching the application', async () => {
  const launcher = createAppLauncher({ platform: 'linux', execFile: (_command, args, _options, callback) => callback(args[0] === 'codex' ? null : new Error('missing'), args[0] === 'codex' ? '/usr/bin/codex\n' : '') });
  assert.deepEqual(await launcher.detect(app()), { status: 'installed', path: '/usr/bin/codex', command: 'codex', source: 'detected' });
  assert.deepEqual(await launcher.detect(app({ template: { ...app().template, detect: { kind: 'executable', names: ['missing'] } } })), { status: 'not-installed' });
  assert.deepEqual(await launcher.detect(app({ template: { ...app().template, detect: null } })), { status: 'unknown', reason: 'NO_EXECUTABLE_DETECTOR' });
});

test('desktop plans support absolute paths with spaces and expose restart semantics without launching', async () => {
  const launcher = createAppLauncher({ platform: 'win32', exists: path => path === 'C:\\Program Files\\Codex\\Codex.exe', execFile: () => { throw new Error('must not execute where for absolute paths'); } });
  const candidate = app({ template: {
    adapter: 'electron-launch',
    detect: { kind: 'executable', names: ['C:\\Program Files\\Codex\\Codex.exe'] },
    launch: { kind: 'exec', argv: ['C:\\Program Files\\Codex\\Codex.exe', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
  } });
  assert.deepEqual(launcher.plan(candidate), { appId: 'codex', adapter: 'electron-launch', activation: 'restart-required', command: 'C:\\Program Files\\Codex\\Codex.exe', args: ['--proxy-server=http://127.0.0.1:17899'], envKeys: ['HTTP_PROXY'], injection: { args: ['--proxy-server=http://127.0.0.1:17899'], env: { HTTP_PROXY: 'http://127.0.0.1:17899' } } });
  assert.deepEqual(await launcher.detect(candidate), { status: 'installed', path: 'C:\\Program Files\\Codex\\Codex.exe', command: 'C:\\Program Files\\Codex\\Codex.exe', source: 'detected' });
});

test('launcher plan generates a declarative injection payload without secrets', () => {
  const launcher = createAppLauncher({ platform: 'linux' });
  const planned = launcher.plan(app({ template: { adapter: 'env-launch', launch: { kind: 'exec', argv: ['codex', '--version'], env: { HTTP_PROXY: '{{local.http}}', WS_PROXY: '{{local.http}}' } } } }));
  assert.deepEqual(planned.injection, { args: ['--version'], env: { HTTP_PROXY: 'http://127.0.0.1:17899', WS_PROXY: 'http://127.0.0.1:17899' } });
  assert.equal(JSON.stringify(planned).includes('secret'), false);
});

test('win32 detection resolves OpenAI.Codex MSIX via Shell AUMID (no WindowsApps EPERM), prefers .cmd, and launches visible CLI terminal', async () => {
  const best = pickBestWindowsExecutable('C:\\npm\\codex\nC:\\npm\\codex.cmd\nC:\\npm\\codex.bat');
  assert.equal(best, 'C:\\npm\\codex.cmd');

  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0';
  const expectedAumid = 'OpenAI.Codex_2p2nqsd0c76g0!App';
  const wtExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
  const spawns = [];
  const agyExe = 'C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy.exe';
  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === 'C:\\Users\\Demo' || p === `${msixInstall}\\app\\ChatGPT.exe` || p === wtExe || p === 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd' || p === agyExe,
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'powershell.exe' && args.join(' ').includes('OpenAI.Codex')) {
        cb(null, JSON.stringify({
          packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
          installLocation: msixInstall,
          appId: 'App',
        }) + '\n');
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });

  const codexDesktop = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexDesktop.id = 'codex-desktop';
  const deskDet = await launcher.detect(codexDesktop);
  assert.equal(deskDet.status, 'installed');
  assert.equal(deskDet.path, `${msixInstall}\\app\\ChatGPT.exe`);
  assert.equal(deskDet.command, expectedAumid);
  assert.equal(deskDet.kind, 'appx');
  assert.equal(deskDet.aumid, expectedAumid);
  await assert.rejects(
    () => launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' }),
    { code: 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE' },
  );
  const appxChild = await launcher.launchWithSafeContext(codexDesktop, { mode: 'own_network' });
  assert.equal(appxChild.dingtuShellActivated, true);
  assert.equal(spawns[0].cmd, 'explorer.exe');
  assert.deepEqual(spawns[0].args, [`shell:AppsFolder\\${expectedAumid}`]);
  assert.equal(spawns[0].opts.detached, true);
  assert.equal(spawns[0].opts.shell, false);

  const codexCli = app({
    id: 'codex-cli',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex.cmd', 'codex'] },
      launch: { kind: 'exec', argv: ['codex'], env: { HTTP_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } },
    },
  });
  codexCli.id = 'codex-cli';
  await launcher.detect(codexCli);
  const cliChild = launcher.launchWithSafeContext(codexCli, { mode: 'safe_tunnel', envPatch: { HTTPS_PROXY: 'http://127.0.0.1:17899', https_proxy: 'http://127.0.0.1:17899' } });
  assert.equal(cliChild.dingtuShellActivated, true);
  assert.equal(spawns[1].cmd, 'cmd.exe');
  assert.deepEqual(spawns[1].args.slice(0, 6), ['/c', 'start', '""', 'powershell.exe', '-NoLogo', '-NoExit']);
  assert.equal(spawns[1].opts.windowsHide, true);
  assert.equal(spawns[1].opts.windowsVerbatimArguments, true);
  assert.equal(spawns[1].opts.detached, false);
  assert.equal(spawns[1].opts.shell, false);
  assert.equal(spawns[1].opts.cwd, 'C:\\Users\\Demo');
  const encIdx = spawns[1].args.indexOf('-EncodedCommand');
  assert.ok(encIdx > 0);
  const decodedPs = Buffer.from(spawns[1].args[encIdx + 1], 'base64').toString('utf16le');
  assert.match(decodedPs, /Set-Location -LiteralPath 'C:\\Users\\Demo'/);
  assert.match(decodedPs, /\$env:https_proxy = 'http:\/\/127\.0\.0\.1:17899'/);
  assert.match(decodedPs, /\$env:ALL_PROXY = 'socks5h:\/\/127\.0\.0\.1:17899'|socks5:\/\/127\.0\.0\.1:17899/);
  assert.match(decodedPs, /C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex\.cmd/);

  // Non-MSIX standalone Codex.exe launches directly with detached: true
  const standaloneSpawner = createAppLauncher({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
    exists: p => p === 'C:\\Users\\Demo\\AppData\\Local\\Programs\\Codex\\Codex.exe',
    spawn: (cmd, args, opts) => { spawns.push({ cmd, args, opts }); return { once() {}, unref() {} }; },
  });
  standaloneSpawner.launch(codexDesktop);
  assert.equal(spawns.at(-1).cmd, 'C:\\Users\\Demo\\AppData\\Local\\Programs\\Codex\\Codex.exe');
  assert.equal(spawns.at(-1).opts.detached, true);

  const agCli = app({
    id: 'antigravity-cli',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['agy.exe', 'agy.cmd', 'agy'] },
      launch: { kind: 'exec', argv: ['agy'], env: { HTTP_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } },
    },
  });
  agCli.id = 'antigravity-cli';
  const agCliDet = await launcher.detect(agCli);
  assert.equal(agCliDet.status, 'installed');
  assert.equal(agCliDet.path, agyExe);
  const agChild = launcher.launchWithSafeContext(agCli, {
    mode: 'safe_tunnel',
    envPatch: { HTTP_PROXY: 'http://127.0.0.1:17899', http_proxy: 'http://127.0.0.1:17899', HTTPS_PROXY: 'http://127.0.0.1:17899', https_proxy: 'http://127.0.0.1:17899', NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' },
    stripEnvKeys: ['ALL_PROXY', 'all_proxy'],
  });
  assert.equal(agChild.dingtuShellActivated, true);
  assert.equal(spawns.at(-1).cmd, 'cmd.exe');
  const agEncIdx = spawns.at(-1).args.indexOf('-EncodedCommand');
  const agDecoded = Buffer.from(spawns.at(-1).args[agEncIdx + 1], 'base64').toString('utf16le');
  assert.match(agDecoded, /Set-Location -LiteralPath 'C:\\Users\\Demo'/);
  assert.match(agDecoded, /Remove-Item Env:ALL_PROXY -ErrorAction SilentlyContinue/);
  assert.match(agDecoded, /& 'C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy\.exe'/);
  assert.doesNotMatch(agDecoded, /\$env:ALL_PROXY/);
});

test('darwin detects ~/.local/bin/agy fallback and opens Terminal.app via osascript for env-launch CLIs', async () => {
  const spawns = [];
  const launcher = createAppLauncher({
    platform: 'darwin',
    env: { HOME: '/Users/demo', PATH: '/usr/bin:/bin' },
    exists: p => p === '/Users/demo' || p === '/Users/demo/.local/bin/agy',
    execFile: (_cmd, _args, _opts, cb) => cb(new Error('not found'), ''),
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });
  const agCli = app({
    id: 'antigravity-cli',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['agy'] },
      launch: { kind: 'exec', argv: ['agy'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  agCli.id = 'antigravity-cli';
  const det = await launcher.detect(agCli);
  assert.equal(det.status, 'installed');
  assert.equal(det.path, '/Users/demo/.local/bin/agy');
  const child = launcher.launchWithSafeContext(agCli, {
    mode: 'safe_tunnel',
    envPatch: { HTTP_PROXY: 'http://127.0.0.1:17899', http_proxy: 'http://127.0.0.1:17899' },
    stripEnvKeys: ['ALL_PROXY', 'all_proxy'],
  });
  assert.equal(child.dingtuShellActivated, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, 'osascript');
  assert.equal(spawns[0].opts.shell, false);
  assert.match(spawns[0].args[1], /tell application "Terminal"/);
  assert.match(spawns[0].args[1], /cd -- '\/Users\/demo'/);
  assert.match(spawns[0].args[1], /unset ALL_PROXY all_proxy/);
  assert.match(spawns[0].args[1], /\/Users\/demo\/\.local\/bin\/agy/);
});

test('win32 MSIX 3-tier launch covers Tier 1 Invoke-CommandInDesktopPackage helper and Tier 2 AppExecutionAlias fallback', async () => {
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0';
  const aliasExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const helperExecPath = 'C:\\Program Files\\Dingtu\\Dingtu.exe';
  const msixJobDir = 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-msix-jobs';
  const files = new Map();
  let tier1ShouldWriteReceipt = true;
  const spawns = [];

  const launcher = createAppLauncher({
    platform: 'win32',
    helperExecPath,
    msixJobDir,
    msixReceiptTimeoutMs: 400,
    msixPollIntervalMs: 10,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === `${msixInstall}\\app\\ChatGPT.exe` || p === aliasExe || files.has(p),
    mkdir: () => {},
    writeFile: (p, content) => { files.set(p, String(content)); },
    readFile: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
      return files.get(p);
    },
    rename: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: p => { files.delete(p); },
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'powershell.exe' && args.join(' ').includes('OpenAI.Codex')) {
        cb(null, JSON.stringify({ packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', installLocation: msixInstall, appId: 'App' }) + '\n');
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const evHandlers = new Map();
      const proc = {
        pid: cmd === aliasExe ? 8888 : 9999,
        once(ev, fn) { evHandlers.set(ev, fn); },
        unref() {},
      };
      if (cmd === 'powershell.exe') {
        const encIdx = args.indexOf('-EncodedCommand');
        const decodedPs = encIdx >= 0 ? Buffer.from(args[encIdx + 1], 'base64').toString('utf16le') : '';
        assert.match(decodedPs, /Invoke-CommandInDesktopPackage/);
        assert.match(decodedPs, /OpenAI\.Codex_2p2nqsd0c76g0/);
        const jobMatch = decodedPs.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (tier1ShouldWriteReceipt && jobMatch) {
          const jobPath = jobMatch[1];
          const job = JSON.parse(files.get(jobPath));
          assert.equal(job.receiptPath, undefined);
          assert.equal(job.executable, `${msixInstall}\\app\\ChatGPT.exe`);
          assert.equal(job.env.HTTP_PROXY, 'http://127.0.0.1:17899');
          assert.equal(job.env.http_proxy, 'http://127.0.0.1:17899');
          assert.equal(job.env.NODE_USE_ENV_PROXY, '1');
          const derivedReceiptPath = jobPath.replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json');
          files.set(derivedReceiptPath, JSON.stringify({ ok: true, pid: 4321 }));
          queueMicrotask(() => evHandlers.get('exit')?.(0));
        } else {
          queueMicrotask(() => evHandlers.get('exit')?.(1));
        }
      } else {
        queueMicrotask(() => evHandlers.get('spawn')?.());
      }
      return proc;
    },
  });

  const codexDesktop = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexDesktop.id = 'codex-desktop';

  const det = await launcher.detect(codexDesktop);
  assert.equal(det.status, 'installed');

  // Tier 1: Invoke-CommandInDesktopPackage -> Dingtu helper receipt
  const tier1Child = await launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' });
  assert.equal(tier1Child.pid, 4321);
  assert.equal(tier1Child.dingtuMsixChannel, 'desktop-package');
  assert.equal(files.size, 0, 'Tier 1 job and receipt temp files must be cleaned up');

  // Tier 2: AppExecutionAlias direct spawn fallback when Tier 1 fails
  tier1ShouldWriteReceipt = false;
  const tier2Child = await launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' });
  assert.equal(tier2Child.dingtuMsixChannel, 'execution-alias');
  const aliasSpawn = spawns.at(-1);
  assert.equal(aliasSpawn.cmd, aliasExe);
  assert.equal(aliasSpawn.opts.shell, false);
  assert.equal(aliasSpawn.opts.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(aliasSpawn.opts.env.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(aliasSpawn.opts.env.http_proxy, 'http://127.0.0.1:17899');
  assert.equal(files.size, 0);
});

test('win32 registry discovery (DisplayIcon/App Paths/Classes), Claude MSIX, claude-code GUI exclusion, and 5 CLI dual-case proxy env', async () => {
  const claudeMsixInstall = 'C:\\Program Files\\WindowsApps\\Claude_1.0.0_x64__pzs8sxrjxfjjc';
  const claudeGuiStandalone = 'C:\\Users\\Demo\\AppData\\Local\\AnthropicClaude\\Claude.exe';
  const claudeCliExe = 'C:\\Users\\Demo\\.local\\bin\\claude.exe';
  const agRegExe = 'D:\\CustomApps\\Antigravity\\Antigravity.exe';
  const cursorRegExe = 'D:\\CustomApps\\Cursor\\Cursor.exe';
  const spawns = [];

  const existing = new Set([
    'C:\\Users\\Demo',
    `${claudeMsixInstall}\\app\\Claude.exe`,
    claudeCliExe,
    agRegExe,
    cursorRegExe,
    'C:\\Users\\Demo\\AppData\\Roaming\\npm\\gemini.cmd',
    'C:\\Users\\Demo\\.bun\\bin\\grok.exe',
  ]);

  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => existing.has(p),
    execFile: (cmd, args, _opts, cb) => {
      const joined = args.join(' ');
      if (cmd === 'powershell.exe' && joined.includes("'Claude'")) {
        cb(null, JSON.stringify({ packageFamilyName: 'Claude_pzs8sxrjxfjjc', installLocation: claudeMsixInstall, appId: 'Claude' }) + '\n');
        return;
      }
      if (cmd === 'where.exe') {
        if (args[0] === 'Claude.exe' || args[0] === 'claude-desktop.exe') {
          cb(null, 'd:\\Users\\Demo\\.local\\bin\\claude.exe\r\nC:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe\r\n');
          return;
        }
        if (args[0] === 'claude.exe' || args[0] === 'claude') {
          const hits = [claudeGuiStandalone, claudeCliExe].filter(p => existing.has(p));
          if (hits.length) cb(null, `${hits.join('\r\n')}\r\n`);
          else cb(new Error('not found'), '');
          return;
        }
        cb(new Error('not found'), '');
        return;
      }
      if (cmd === 'reg.exe' && args[0] === 'query') {
        const key = args[1] || '';
        if (args.includes('/s') && args.includes('Antigravity')) {
          cb(null, 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Antigravity\r\n    DisplayName    REG_SZ    Antigravity\r\n');
          return;
        }
        if (key === 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Antigravity') {
          cb(null, `${key}\r\n    DisplayIcon    REG_SZ    "${agRegExe}",0\r\n`);
          return;
        }
        if (key.endsWith('\\App Paths\\Cursor.exe')) {
          const fullKey = key.replace(/^HKCU\\/i, 'HKEY_CURRENT_USER\\').replace(/^HKLM\\/i, 'HKEY_LOCAL_MACHINE\\');
          cb(null, `${fullKey}\r\n    (Default)    REG_SZ    ${cursorRegExe}\r\n`);
          return;
        }
        cb(new Error('not found'), '');
        return;
      }
      cb(new Error('not found'), '');
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });

  // 1. Antigravity resolves via HKCU Uninstall DisplayIcon
  const agApp = app({ id: 'antigravity', template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Antigravity.exe'] }, launch: { kind: 'exec', argv: ['Antigravity.exe'], env: { HTTP_PROXY: '{{local.http}}' } } } });
  agApp.id = 'antigravity';
  const agDet = await launcher.detect(agApp);
  assert.equal(agDet.status, 'installed');
  assert.equal(agDet.path, agRegExe);

  // 2. Cursor resolves via App Paths registry
  const cursorApp = app({ id: 'cursor', template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Cursor.exe'] }, launch: { kind: 'exec', argv: ['Cursor.exe'], env: { HTTP_PROXY: '{{local.http}}' } } } });
  cursorApp.id = 'cursor';
  const curDet = await launcher.detect(cursorApp);
  assert.equal(curDet.status, 'installed');
  assert.equal(curDet.path, cursorRegExe);

  // 3. Claude Desktop MSIX resolves Claude_pzs8sxrjxfjjc!Claude
  const claudeDesk = app({ id: 'claude-desktop', template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Claude.exe'] }, launch: { kind: 'exec', argv: ['Claude.exe'], env: { HTTP_PROXY: '{{local.http}}' } } } });
  claudeDesk.id = 'claude-desktop';
  const cdDet = await launcher.detect(claudeDesk);
  assert.equal(cdDet.status, 'installed');
  assert.equal(cdDet.kind, 'appx');
  assert.equal(cdDet.aumid, 'Claude_pzs8sxrjxfjjc!Claude');
  assert.equal(cdDet.path, `${claudeMsixInstall}\\app\\Claude.exe`);

  // 4. claude-code strictly excludes AnthropicClaude\Claude.exe and resolves CLI binary; returns not-installed when only GUI binary exists
  existing.add(claudeGuiStandalone);
  const claudeCode = app({ id: 'claude-code', template: { adapter: 'env-launch', detect: { kind: 'executable', names: ['claude.exe', 'claude.cmd', 'claude'] }, launch: { kind: 'exec', argv: ['claude'], env: { HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.http}}', NO_PROXY: '127.0.0.1,localhost,::1' } } } });
  claudeCode.id = 'claude-code';
  const ccDet = await launcher.detect(claudeCode);
  assert.equal(ccDet.status, 'installed');
  assert.equal(ccDet.path, claudeCliExe);
  assert.doesNotMatch(ccDet.path, /AnthropicClaude[\\/]Claude\.exe$/i);

  existing.delete(claudeCliExe);
  const ccOnlyGui = app({ ...claudeCode });
  ccOnlyGui.id = 'claude-code';
  const ccMiss = await launcher.detect(ccOnlyGui);
  assert.equal(ccMiss.status, 'not-installed');

  // 5. Gemini CLI & Grok CLI detect multi-package-manager dirs and inject dual-case proxy env + NODE_USE_ENV_PROXY=1
  const geminiCli = app({ id: 'gemini-cli', template: { adapter: 'env-launch', detect: { kind: 'executable', names: ['gemini.cmd', 'gemini'] }, launch: { kind: 'exec', argv: ['gemini'], env: { HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } } } });
  geminiCli.id = 'gemini-cli';
  assert.equal((await launcher.detect(geminiCli)).path, 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\gemini.cmd');
  launcher.launchWithSafeContext(geminiCli, { mode: 'safe_tunnel', envPatch: { NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' } });
  const gemPs = Buffer.from(spawns.at(-1).args[spawns.at(-1).args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.match(gemPs, /\$env:NODE_USE_ENV_PROXY = '1'/);
  assert.match(gemPs, /\$env:http_proxy = 'http:\/\/127\.0\.0\.1:17899'/);
  assert.match(gemPs, /\$env:all_proxy = 'socks5h:\/\/127\.0\.0\.1:17899'|socks5:\/\/127\.0\.0\.1:17899/);

  const grokCli = app({ id: 'grok-cli', template: { adapter: 'env-launch', detect: { kind: 'executable', names: ['grok.exe', 'grok'] }, launch: { kind: 'exec', argv: ['grok'], env: { HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } } } });
  grokCli.id = 'grok-cli';
  assert.equal((await launcher.detect(grokCli)).path, 'C:\\Users\\Demo\\.bun\\bin\\grok.exe');
});

test('Track A A2.2: own_network preserves host user proxy vars (7890/7897) and strips only Dingtu 17899 proxy vars', () => {
  const spawns = [];
  const winLauncher = createAppLauncher({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:17899',
      ALL_PROXY: 'socks5://localhost:17899',
      all_proxy: 'socks5://127.0.0.1:7897',
      NO_PROXY: '127.0.0.1,localhost,.corp.local',
    },
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return { once() {} };
    },
  });
  const cliApp = app({
    id: 'codex-cli',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex.exe'] },
      launch: { kind: 'exec', argv: ['codex'], env: { HTTP_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } },
    },
  });
  cliApp.id = 'codex-cli';

  winLauncher.launchWithSafeContext(cliApp, {
    mode: 'own_network',
    stripEnvKeys: ['HTTPS_PROXY', 'ALL_PROXY'],
    stripDingtuProxyOnly: true,
    interactiveTerminal: false,
  });
  assert.equal(spawns[0].options.env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(spawns[0].options.env.all_proxy, 'socks5://127.0.0.1:7897');
  assert.equal(spawns[0].options.env.NO_PROXY, '127.0.0.1,localhost,.corp.local');
  assert.equal(spawns[0].options.env.HTTPS_PROXY, undefined);
  assert.equal(spawns[0].options.env.ALL_PROXY, undefined);

  winLauncher.launchWithSafeContext(cliApp, {
    mode: 'own_network',
    stripEnvKeys: ['HTTPS_PROXY', 'ALL_PROXY'],
    stripDingtuProxyOnly: true,
    interactiveTerminal: true,
  });
  const psScript = Buffer.from(spawns[1].args[spawns[1].args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.match(psScript, /\$env:HTTP_PROXY = 'http:\/\/127\.0\.0\.1:7890'/);
  assert.match(psScript, /17899/);
  assert.doesNotMatch(psScript, /Remove-Item Env:HTTP_PROXY\b/);
});

