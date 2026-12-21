import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function readPsCommand(args) {
  const cmdIdx = args.indexOf('-Command');
  if (cmdIdx >= 0 && typeof args[cmdIdx + 1] === 'string') return args[cmdIdx + 1];
  const encIdx = args.indexOf('-EncodedCommand');
  return encIdx >= 0 ? Buffer.from(args[encIdx + 1], 'base64').toString('utf16le') : '';
}

import { createAppLauncher, pickBestWindowsExecutable, resolveEnvironment, resolveNativeCodexCliFromWrapper } from './app-launcher.mjs';
import {
  SAFE_LAUNCH_AUGMENTATION_ENV_KEYS,
  SAFE_LAUNCH_GEO_ENV_KEYS,
  buildSafeLaunchAugmentation,
} from './safe-environment.mjs';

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
  const writtenScripts = new Map();
  const agyExe = 'C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy.exe';
  const launcher = createAppLauncher({
    platform: 'win32',
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-test1',
    mkdir: () => {},
    readDir: () => [],
    unlink: p => { writtenScripts.delete(p); },
    writeFile: (p, content) => { writtenScripts.set(p, String(content)); },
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
  assert.deepEqual(spawns[1].args.slice(0, 6), ['/c', 'start', '""', 'cmd.exe', '/k', 'call']);
  assert.equal(spawns[1].opts.windowsHide, true);
  assert.equal(spawns[1].opts.windowsVerbatimArguments, true);
  assert.equal(spawns[1].opts.detached, false);
  assert.equal(spawns[1].opts.shell, false);
  assert.equal(spawns[1].opts.cwd, 'C:\\Users\\Demo');
  const codexCmdPath = spawns[1].args[6].replace(/^"|"$/g, '');
  const codexCmdScript = writtenScripts.get(codexCmdPath);
  assert.ok(codexCmdScript);
  assert.match(codexCmdScript, /cd \/d "C:\\Users\\Demo"/);
  assert.match(codexCmdScript, /set "https_proxy=http:\/\/127\.0\.0\.1:17899"/);
  assert.match(codexCmdScript, /set "ALL_PROXY=socks5h?:\/\/127\.0\.0\.1:17899"/);
  assert.match(codexCmdScript, /call "C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex\.cmd"/);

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
  const agCmdPath = spawns.at(-1).args[6].replace(/^"|"$/g, '');
  const agCmdScript = writtenScripts.get(agCmdPath);
  assert.ok(agCmdScript);
  assert.match(agCmdScript, /cd \/d "C:\\Users\\Demo"/);
  assert.match(agCmdScript, /set "ALL_PROXY="/);
  assert.match(agCmdScript, /call "C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy\.exe"/);
  assert.doesNotMatch(agCmdScript, /\$env:ALL_PROXY/);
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
        assert.equal(args.includes('-EncodedCommand'), false);
        assert.equal(args.includes('-ExecutionPolicy'), false);
        const decodedPs = readPsCommand(args);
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
  const writtenScripts = new Map();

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
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-test3',
    mkdir: () => {},
    readDir: () => [],
    unlink: p => { writtenScripts.delete(p); },
    writeFile: (p, content) => { writtenScripts.set(p, String(content)); },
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
  const gemCmdPath = spawns.at(-1).args[6].replace(/^"|"$/g, '');
  const gemCmd = writtenScripts.get(gemCmdPath);
  assert.ok(gemCmd);
  assert.match(gemCmd, /set "NODE_USE_ENV_PROXY=1"/);
  assert.match(gemCmd, /set "http_proxy=http:\/\/127\.0\.0\.1:17899"/);
  assert.match(gemCmd, /set "all_proxy=socks5h?:\/\/127\.0\.0\.1:17899"/);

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
  const ownCmdPath = spawns[1].args[6].replace(/^"|"$/g, '');
  const ownCmd = readFileSync(ownCmdPath, 'utf8');
  assert.match(ownCmd, /set "HTTP_PROXY=http:\/\/127\.0\.0\.1:7890"/);
  assert.doesNotMatch(ownCmd, /set "HTTP_PROXY="/);
});

test('v0.2.7 hotfix SSoT: real buildSafeLaunchAugmentation output passes launchWithSafeContext across tunnel modes, GUI/CLI apps, exitGeo, profileDir, and relayEndpoint without TEMPLATE_INVALID', () => {
  const spawns = [];
  const winLauncher = createAppLauncher({
    platform: 'win32',
    env: {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\Demo',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
    },
    mkdir: () => {},
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return { once() {}, unref() {} };
    },
  });

  const exitGeo = { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' };
  const guiApps = ['antigravity', 'codex-desktop'];
  const cliCases = [
    { id: 'antigravity-cli', protocol: 'gemini', expectedRelayKey: 'GOOGLE_GEMINI_BASE_URL' },
    { id: 'codex-cli', protocol: 'openai', expectedRelayKey: 'OPENAI_BASE_URL', expectedProfileKey: 'CODEX_HOME' },
    { id: 'claude-code', protocol: 'anthropic', expectedRelayKey: 'ANTHROPIC_BASE_URL', expectedProfileKey: 'CLAUDE_CONFIG_DIR' },
    { id: 'gemini-cli', protocol: 'gemini', expectedRelayKey: 'GOOGLE_GEMINI_BASE_URL', expectedProfileKey: 'GEMINI_CLI_HOME' },
    { id: 'grok-cli', protocol: 'xai', expectedRelayKey: 'XAI_BASE_URL', expectedProfileKey: 'GROK_HOME' },
  ];

  for (const mode of ['safe_tunnel']) {
    for (const appId of guiApps) {
      const aug = buildSafeLaunchAugmentation({
        mode,
        adapter: 'electron-launch',
        appId,
        exitGeo,
        profileDir: `C:\\Users\\Demo\\profiles\\${appId}`,
      });
      const guiTemplate = app({
        template: {
          adapter: 'electron-launch',
          detect: { kind: 'executable', names: [`${appId}.exe`] },
          launch: { kind: 'exec', argv: [`C:\\Apps\\${appId}.exe`, '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
        },
      });
      guiTemplate.id = appId;
      assert.doesNotThrow(() => winLauncher.launchWithSafeContext(guiTemplate, aug));
      const launchCall = spawns.at(-1);
      assert.equal(launchCall.options.env.HTTP_PROXY, 'http://127.0.0.1:17899');
      for (const geoKey of SAFE_LAUNCH_GEO_ENV_KEYS) {
        assert.equal(launchCall.options.env[geoKey], undefined, `${geoKey} must remain unset in OSS edition`);
      }
      assert.equal(launchCall.args.some(a => a.includes('webrtc')), false);
      assert.equal(launchCall.args.some(a => a.startsWith('--lang=')), false);
      assert.equal(launchCall.args.some(a => a.startsWith('--host-resolver-rules=')), false);
      assert.ok(launchCall.args.includes(`--user-data-dir=C:\\Users\\Demo\\profiles\\${appId}`));
    }

    for (const cli of cliCases) {
      const aug = buildSafeLaunchAugmentation({
        mode,
        adapter: 'env-launch',
        appId: cli.id,
        exitGeo,
        profileDir: `C:\\Users\\Demo\\cli-profiles\\${cli.id}`,
        relayEndpoint: { protocol: cli.protocol, baseUrl: 'https://relay.noyapi.cn/v1' },
      });
      const cliTemplate = app({
        template: {
          adapter: 'env-launch',
          detect: { kind: 'executable', names: [`${cli.id}.exe`] },
          launch: { kind: 'exec', argv: [`C:\\CLI\\${cli.id}.exe`], env: { HTTP_PROXY: '{{local.http}}' } },
        },
      });
      cliTemplate.id = cli.id;

      // Verify both direct spawn and interactive Windows PowerShell terminal wrapper
      assert.doesNotThrow(() => winLauncher.launchWithSafeContext(cliTemplate, { ...aug, interactiveTerminal: false }));
      const directCall = spawns.at(-1);
      for (const geoKey of SAFE_LAUNCH_GEO_ENV_KEYS) {
        assert.equal(directCall.options.env[geoKey], undefined, `${geoKey} must remain unset for ${cli.id}`);
      }
      assert.equal(directCall.options.env[cli.expectedRelayKey], 'https://relay.noyapi.cn/v1');
      if (cli.expectedProfileKey) {
        assert.equal(directCall.options.env[cli.expectedProfileKey], `C:\\Users\\Demo\\cli-profiles\\${cli.id}`);
      }
      if (cli.id === 'antigravity-cli') {
        assert.equal(directCall.options.env.ALL_PROXY, undefined);
      } else {
        assert.equal(directCall.options.env.ALL_PROXY, 'socks5h://127.0.0.1:17899');
      }

      assert.doesNotThrow(() => winLauncher.launchWithSafeContext(cliTemplate, { ...aug, interactiveTerminal: true }));
      const psCall = spawns.at(-1);
      const cmdPath = psCall.args[6].replace(/^"|"$/g, '');
      const cmdContent = readFileSync(cmdPath, 'utf8');
      assert.match(cmdContent, /set "HTTP_PROXY=http:\/\/127\.0\.0\.1:17899"/);
    }
  }

  // Fail-closed: unauthorized key is still rejected with SAFE_ENV_AUGMENTATION_INVALID naming only the key
  const badApp = app({ template: { adapter: 'env-launch', launch: { kind: 'exec', argv: ['C:\\CLI\\codex.exe'], env: {} } } });
  badApp.id = 'codex-cli';
  assert.throws(
    () => winLauncher.launchWithSafeContext(badApp, { mode: 'safe_tunnel', envPatch: { OPENAI_API_KEY: 'sk-secret-must-block' }, interactiveTerminal: false }),
    err => err.code === 'SAFE_ENV_AUGMENTATION_INVALID'
      && err.message.includes('OPENAI_API_KEY')
      && !err.message.includes('sk-secret-must-block'),
  );
  assert.ok(SAFE_LAUNCH_AUGMENTATION_ENV_KEYS.includes('HTTP_PROXY'));
});

test('v1.57 P0-2 & P2-3: rewrites baseArgs/MSIX --proxy-server to per-account port and renders sanitized proxyLabel banner on Win & macOS', async () => {
  const spawns = [];
  const winLauncher = createAppLauncher({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\Demo' },
    exists: p => p === 'C:\\Users\\Demo',
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return { once() {}, unref() {} };
    },
  });

  // 1. Electron GUI launch replaces hardcoded --proxy-server=17899 with per-account 17901
  const augGui = buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'antigravity',
    proxyUrl: 'http://127.0.0.1:17901',
    proxyLabel: 'US-West\r\n',
    profileDir: 'C:\\Users\\Demo\\profiles\\ag2',
  });
  const agTemplate = app({
    id: 'antigravity',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Antigravity.exe'] },
      launch: { kind: 'exec', argv: ['C:\\Apps\\Antigravity.exe', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  agTemplate.id = 'antigravity';
  winLauncher.launchWithSafeContext(agTemplate, augGui);
  const guiCall = spawns.at(-1);
  assert.ok(guiCall.args.some(a => a === '--proxy-server=http://127.0.0.1:17901'));
  assert.equal(guiCall.args.some(a => a.includes('17899')), false, 'must rewrite stale 17899 --proxy-server arg in-place');

  // 2. MSIX Tier 1 job.args also receives rewritten --proxy-server=http://127.0.0.1:17902
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0';
  const files = new Map();
  let capturedMsixJob = null;
  const msixLauncher = createAppLauncher({
    platform: 'win32',
    helperExecPath: 'C:\\Program Files\\Dingtu\\Dingtu.exe',
    msixJobDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-msix-v157',
    msixReceiptTimeoutMs: 400,
    msixPollIntervalMs: 10,
    env: { USERPROFILE: 'C:\\Users\\Demo', LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local', APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming', PATH: 'C:\\Windows\\System32' },
    exists: p => p === `${msixInstall}\\app\\ChatGPT.exe` || files.has(p),
    mkdir: () => {},
    writeFile: (p, content) => { files.set(p, String(content)); },
    readFile: p => files.get(p),
    rename: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: p => { files.delete(p); },
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'powershell.exe' && args.join(' ').includes('OpenAI.Codex')) {
        cb(null, JSON.stringify({ packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', installLocation: msixInstall, appId: 'App' }) + '\n');
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args) => {
      const evHandlers = new Map();
      if (cmd === 'powershell.exe') {
        const decodedPs = readPsCommand(args);
        const jobMatch = decodedPs.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (jobMatch) {
          capturedMsixJob = JSON.parse(files.get(jobMatch[1]));
          files.set(jobMatch[1].replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json'), JSON.stringify({ ok: true, pid: 5511 }));
          queueMicrotask(() => evHandlers.get('exit')?.(0));
        }
      }
      return { pid: 5510, once(ev, fn) { evHandlers.set(ev, fn); }, unref() {} };
    },
  });
  const codexMsix = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexMsix.id = 'codex-desktop';
  await msixLauncher.detect(codexMsix);
  await msixLauncher.launchWithSafeContext(codexMsix, buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'codex-desktop',
    proxyUrl: 'http://127.0.0.1:17902',
  }));
  assert.ok(capturedMsixJob);
  assert.equal(capturedMsixJob.args.includes('--proxy-server=http://127.0.0.1:17902'), true);
  assert.equal(capturedMsixJob.args.some(a => a.includes('17899')), false);

  // 3. P2-3: Win PowerShell & macOS Terminal launch banners include port & sanitized proxyLabel
  const cliTemplate = app({
    id: 'codex-cli',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex'] },
      launch: { kind: 'exec', argv: ['/usr/local/bin/codex'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  cliTemplate.id = 'codex-cli';
  winLauncher.launchWithSafeContext(cliTemplate, {
    ...buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyUrl: 'http://127.0.0.1:17902',
      proxyLabel: 'JP-Tokyo\nignored',
    }),
    interactiveTerminal: true,
  });
  const bannerCmdPath = spawns.at(-1).args[6].replace(/^"|"$/g, '');
  const bannerCmd = readFileSync(bannerCmdPath, 'utf8');
  assert.match(bannerCmd, /\[定途\] 已接入安全代理 127\.0\.0\.1:17902 \^\(JP-Tokyoignored\^\)/);

  const macSpawns = [];
  const macLauncher = createAppLauncher({
    platform: 'darwin',
    env: { PATH: '/usr/bin', HOME: '/Users/demo' },
    exists: p => p === '/Users/demo',
    spawn: (cmd, args) => {
      macSpawns.push({ cmd, args });
      return { once() {}, unref() {} };
    },
  });
  macLauncher.launchWithSafeContext(cliTemplate, {
    ...buildSafeLaunchAugmentation({
      mode: 'safe_tunnel',
      adapter: 'env-launch',
      appId: 'codex-cli',
      proxyUrl: 'http://127.0.0.1:17902',
      proxyLabel: 'JP-Tokyo',
    }),
    interactiveTerminal: true,
  });
  const appleScript = macSpawns.at(-1).args[1];
  assert.equal(macSpawns.at(-1).cmd, 'osascript');
  assert.match(appleScript, /\[定途\] 已接入安全代理 127\.0\.0\.1:17902 \(JP-Tokyo\)/);
});

test('runtime MSIX store upgrade self-heal rescans WindowsApps and resolves native codex.exe from codex.cmd wrapper cleanly', async () => {
  // 1. resolveNativeCodexCliFromWrapper covers x64/arm64 native paths and falls back cleanly when missing
  const npmCmd = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd';
  const nativeX64 = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
  const nativeArm64 = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\bin\\codex.exe';
  assert.equal(resolveNativeCodexCliFromWrapper(npmCmd, p => p === nativeX64, 'x64'), nativeX64);
  assert.equal(resolveNativeCodexCliFromWrapper(npmCmd, p => p === nativeArm64, 'arm64'), nativeArm64);
  assert.equal(resolveNativeCodexCliFromWrapper(npmCmd, () => false, 'x64'), npmCmd);

  // 2. Auto-detect and launchWithSafeContext upgrade cached codex.cmd -> native codex.exe while honoring manual override
  const tmpFs = new Map();
  const storeEntries = {};
  const fakePathStore = {
    get: id => storeEntries[id] || null,
    setDetected: (id, rec) => {
      if (storeEntries[id]?.source === 'manual') return storeEntries[id];
      storeEntries[id] = { ...rec, source: 'detected' };
      return storeEntries[id];
    },
    clear: id => { delete storeEntries[id]; },
  };
  storeEntries['codex-cli'] = { path: npmCmd, kind: 'exe', source: 'detected' };
  const cliSpawns = [];
  const cliLauncher = createAppLauncher({
    platform: 'win32',
    arch: 'x64',
    pathStore: fakePathStore,
    env: { APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local', USERPROFILE: 'C:\\Users\\Demo', PATH: 'C:\\Windows\\System32' },
    exists: p => p === 'C:\\Users\\Demo' || p === npmCmd || p === nativeX64 || tmpFs.has(p),
    mkdir: () => {},
    spawn: (cmd, args, opts) => {
      cliSpawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });
  const cliApp = {
    id: 'codex-cli',
    name: 'Codex CLI',
    platformStatus: 'verified',
    template: {
      status: 'verified',
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex.cmd', 'codex'] },
      launch: { kind: 'exec', argv: ['codex', '--proxy'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  };
  const detCli = await cliLauncher.detect(cliApp);
  assert.equal(detCli.path, nativeX64);
  assert.equal(storeEntries['codex-cli'].path, nativeX64);

  storeEntries['codex-cli'] = { path: npmCmd, kind: 'exe', source: 'detected' };
  cliLauncher.launchWithSafeContext(cliApp, {
    ...buildSafeLaunchAugmentation({ mode: 'safe_tunnel', adapter: 'env-launch', appId: 'codex-cli' }),
    interactiveTerminal: false,
  });
  assert.equal(cliSpawns.at(-1).cmd, nativeX64);

  // Manual path override stays pinned to user selection even if it ends in codex.cmd
  storeEntries['codex-cli'] = { path: npmCmd, kind: 'exe', source: 'manual' };
  cliLauncher.launchWithSafeContext(cliApp, {
    ...buildSafeLaunchAugmentation({ mode: 'safe_tunnel', adapter: 'env-launch', appId: 'codex-cli' }),
    interactiveTerminal: false,
  });
  assert.equal(cliSpawns.at(-1).cmd, npmCmd);

  // 3. Stale WindowsApps appx version triggers cache clear + rescan inside launchWithSafeContext and prioritizes top-level WindowsApps alias
  const oldInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120_x64__2p2nqsd0c76g0';
  const newInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1123_x64__2p2nqsd0c76g0';
  const topAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex-desktop.exe';
  const subAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\codex-desktop.exe';
  let activeInstall = oldInstall;
  const files = new Map();
  let lastJobExec = null;
  let clearedCount = 0;

  const msixLauncher = createAppLauncher({
    platform: 'win32',
    helperExecPath: 'C:\\Program Files\\Dingtu\\定途.exe',
    msixJobDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-msix-upgrade',
    msixReceiptTimeoutMs: 400,
    msixPollIntervalMs: 10,
    env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local', USERPROFILE: 'C:\\Users\\Demo', PATH: 'C:\\Windows\\System32' },
    pathStore: {
      get: id => (id === 'codex-desktop' && activeInstall === oldInstall ? { path: `${oldInstall}\\app\\Codex.exe`, kind: 'appx', source: 'detected', aumid: 'OpenAI.Codex_2p2nqsd0c76g0!App', packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', appId: 'App', executionAlias: subAlias } : null),
      setDetected: () => {},
      clear: id => { if (id === 'codex-desktop') clearedCount += 1; },
    },
    exists: p => p === `${activeInstall}\\app\\Codex.exe` || p === topAlias || p === subAlias || files.has(p),
    mkdir: () => {},
    writeFile: (p, data) => files.set(p, String(data)),
    readFile: p => files.get(p),
    rename: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: p => files.delete(p),
    execFile: (cmd, args, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; }
      if (String(cmd).toLowerCase().includes('powershell')) {
        cb(null, JSON.stringify({ packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', installLocation: activeInstall, appId: 'App', executable: 'app\\Codex.exe', executionAlias: 'codex-desktop.exe' }) + '\n');
        return;
      }
      cb(new Error('not-found'), '');
    },
    spawn: (cmd, args) => {
      if (String(cmd).toLowerCase().includes('powershell')) {
        const decoded = readPsCommand(args);
        const m = decoded.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (m) {
          lastJobExec = JSON.parse(files.get(m[1])).executable;
          files.set(m[1].replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json'), JSON.stringify({ ok: true, pid: 7788 }));
        }
      }
      return { once() {}, unref() {} };
    },
  });

  const deskApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex.exe', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  deskApp.id = 'codex-desktop';

  const firstDet = await msixLauncher.detect(deskApp);
  assert.equal(firstDet.path, `${oldInstall}\\app\\Codex.exe`);
  // Prioritizes top-level WindowsApps alias ahead of package-family subdir
  assert.equal(firstDet.command, 'OpenAI.Codex_2p2nqsd0c76g0!App');

  // Upgrade disk package from 26.1120 -> 26.1123 while old entry was cached in memory
  activeInstall = newInstall;
  const childRes = await msixLauncher.launchWithSafeContext(deskApp, buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'codex-desktop',
  }));
  assert.equal(childRes.pid, 7788);
  assert.equal(clearedCount >= 1, true);
  assert.equal(lastJobExec, `${newInstall}\\app\\Codex.exe`);
});

