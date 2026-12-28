import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAppLauncher,
  parseWindowsLnkTargetPath,
  pickBestWindowsExecutable,
  resolveEnvironment,
  resolveNativeCodexCliFromWrapper,
  restoreHostMsixBaseEnv,
} from './app-launcher.mjs';

function buildAppModelRegStdout(entries) {
  return entries
    .map(({ leaf, rootFolder }) => (
      `HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\${leaf}\r\n` +
      `    PackageRootFolder    REG_SZ    ${rootFolder}\r\n`
    ))
    .join('\r\n');
}

function buildSyntheticLnkBuffer({
  targetPath,
  unicode = true,
  includeLinkInfo = true,
  includeIdList = true,
} = {}) {
  const header = Buffer.alloc(76, 0);
  header.writeUInt32LE(0x4c, 0);
  Buffer.from([
    0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
  ]).copy(header, 4);
  let flags = 0;
  if (includeIdList) flags |= 0x01;
  if (includeLinkInfo) flags |= 0x02;
  if (unicode) flags |= 0x80;
  header.writeUInt32LE(flags, 20);

  const chunks = [header];
  if (includeIdList) {
    const idListPayload = Buffer.from([0x04, 0x00, 0x1f, 0x50, 0x00, 0x00]);
    chunks.push(idListPayload);
  }
  if (includeLinkInfo) {
    const baseStr = targetPath;
    const suffixStr = '';
    const linkInfoHeaderSize = unicode ? 36 : 28;
    const baseAnsiBuf = Buffer.from(`${baseStr}\0`, 'latin1');
    const suffixAnsiBuf = Buffer.from(`${suffixStr}\0`, 'latin1');
    const baseUniBuf = unicode ? Buffer.from(`${baseStr}\0`, 'utf16le') : Buffer.alloc(0);
    const suffixUniBuf = unicode ? Buffer.from(`${suffixStr}\0`, 'utf16le') : Buffer.alloc(0);
    const linkInfoHeader = Buffer.alloc(linkInfoHeaderSize, 0);
    const baseAnsiOff = linkInfoHeaderSize;
    const suffixAnsiOff = baseAnsiOff + baseAnsiBuf.length;
    const baseUniOff = suffixAnsiOff + suffixAnsiBuf.length;
    const suffixUniOff = baseUniOff + baseUniBuf.length;
    const totalLinkInfoSize = suffixUniOff + suffixUniBuf.length;
    linkInfoHeader.writeUInt32LE(totalLinkInfoSize, 0);
    linkInfoHeader.writeUInt32LE(linkInfoHeaderSize, 4);
    linkInfoHeader.writeUInt32LE(0x01, 8);
    linkInfoHeader.writeUInt32LE(0, 12);
    linkInfoHeader.writeUInt32LE(baseAnsiOff, 16);
    linkInfoHeader.writeUInt32LE(0, 20);
    linkInfoHeader.writeUInt32LE(suffixAnsiOff, 24);
    if (unicode) {
      linkInfoHeader.writeUInt32LE(baseUniOff, 28);
      linkInfoHeader.writeUInt32LE(suffixUniOff, 32);
    }
    chunks.push(linkInfoHeader, baseAnsiBuf, suffixAnsiBuf, baseUniBuf, suffixUniBuf);
  } else {
    chunks.push(Buffer.from(`${targetPath}\0`, unicode ? 'utf16le' : 'latin1'));
  }
  return Buffer.concat(chunks);
}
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
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-test',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    mkdir: () => {},
    readDir: () => [],
    unlink: p => { writtenScripts.delete(p); },
    writeFile: (p, content) => { writtenScripts.set(p, String(content)); },
    exists: p => p === 'C:\\Users\\Demo' || p === `${msixInstall}\\app\\ChatGPT.exe` || p === wtExe || p === 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd' || p === agyExe,
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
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
  assert.ok(codexCmdScript, 'expected .cmd script written for codex-cli');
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
  assert.ok(agCmdScript, 'expected .cmd script written for antigravity-cli');
  assert.match(agCmdScript, /cd \/d "C:\\Users\\Demo"/);
  assert.match(agCmdScript, /set "ALL_PROXY="/);
  assert.match(agCmdScript, /call "C:\\Users\\Demo\\AppData\\Local\\agy\\bin\\agy\.exe"/);
  assert.doesNotMatch(agCmdScript, /set "ALL_PROXY=socks/);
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

test('win32 MSIX 3-tier launch prefers Tier 2 AppExecutionAlias (<25ms, no PowerShell) with forbidden cage keys stripped, and falls back cleanly to Tier 1', async () => {
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0';
  const aliasExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const helperExecPath = 'C:\\Program Files\\Dingtu\\Dingtu.exe';
  const msixJobDir = 'C:\\Users\\Demo\\.dingtu-runtime\\msix-jobs';
  const files = new Map();
  let aliasAvailable = true;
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
      TEMP: 'C:\\Users\\Demo\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\Demo\\AppData\\Local\\Temp',
      USERNAME: 'DemoUser',
      ProgramData: 'C:\\ProgramData',
      ProgramW6432: 'C:\\Program Files',
      CommonProgramW6432: 'C:\\Program Files\\Common Files',
      USERDOMAIN: 'WORKGROUP',
      KEYCHAIN_PATH: 'C:\\host-secret-keychain',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === `${msixInstall}\\app\\Codex.exe` || p === `${msixInstall}\\app\\ChatGPT.exe` || (aliasAvailable && p === aliasExe) || files.has(p),
    mkdir: () => {},
    writeFile: (p, content) => { files.set(p, String(content)); },
    readFile: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
      return files.get(p);
    },
    rename: (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    unlink: p => { files.delete(p); },
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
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
        const cmdIdx = args.indexOf('-Command');
        const decodedPs = cmdIdx >= 0 ? args[cmdIdx + 1] : '';
        assert.match(decodedPs, /Invoke-CommandInDesktopPackage/);
        assert.match(decodedPs, /OpenAI\.Codex_2p2nqsd0c76g0/);
        const jobMatch = decodedPs.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (jobMatch) {
          const jobPath = jobMatch[1];
          const job = JSON.parse(files.get(jobPath));
          assert.equal(job.receiptPath, undefined);
          assert.equal(job.executable, `${msixInstall}\\app\\ChatGPT.exe`);
          assert.equal(job.env.HTTP_PROXY, 'http://127.0.0.1:17899');
          assert.equal(job.env.http_proxy, 'http://127.0.0.1:17899');
          assert.equal(job.env.NODE_USE_ENV_PROXY, '1');
          assert.equal(job.env.APPDATA, undefined);
          assert.equal(job.env.LOCALAPPDATA, undefined);
          assert.equal(job.env.USERPROFILE, undefined);
          assert.equal(job.env.TEMP, undefined);
          assert.equal(job.env.USERNAME, undefined);
          assert.equal(job.env.KEYCHAIN_PATH, undefined);
          assert.equal(job.env.CODEX_HOME, 'C:\\cage\\home\\.codex');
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

  const cageAug = {
    mode: 'safe_tunnel',
    extraArgs: ['--user-data-dir=C:\\cage\\user-data'],
    envPatch: {
      CODEX_HOME: 'C:\\cage\\home\\.codex',
    },
  };

  // Tier 2: PowerShell-free AppExecutionAlias restores ONLY real host shell/profile vars (never cage overrides or KEYCHAIN_PATH)
  const tier2Child = await launcher.launchWithSafeContext(codexDesktop, cageAug);
  assert.equal(tier2Child.pid, 8888);
  assert.equal(tier2Child.dingtuMsixChannel, 'execution-alias');
  assert.equal(Boolean(tier2Child.dingtuShellActivated), false, 'Tier-2 direct AppExecutionAlias handle must NOT set dingtuShellActivated=true');
  const aliasSpawn = spawns.at(-1);
  assert.equal(aliasSpawn.cmd, aliasExe);
  assert.equal(aliasSpawn.opts.shell, false);
  assert.equal(aliasSpawn.opts.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(aliasSpawn.opts.env.HTTP_PROXY, 'http://127.0.0.1:17899');
  assert.equal(aliasSpawn.opts.env.http_proxy, 'http://127.0.0.1:17899');
  assert.equal(aliasSpawn.opts.env.APPDATA, 'C:\\Users\\Demo\\AppData\\Roaming');
  assert.equal(aliasSpawn.opts.env.LOCALAPPDATA, 'C:\\Users\\Demo\\AppData\\Local');
  assert.equal(aliasSpawn.opts.env.USERPROFILE, 'C:\\Users\\Demo');
  assert.equal(aliasSpawn.opts.env.TEMP, 'C:\\Users\\Demo\\AppData\\Local\\Temp');
  assert.equal(aliasSpawn.opts.env.USERNAME, 'DemoUser');
  assert.equal(aliasSpawn.opts.env.ProgramData, 'C:\\ProgramData');
  assert.equal(aliasSpawn.opts.env.ProgramW6432, 'C:\\Program Files');
  assert.equal(aliasSpawn.opts.env.CommonProgramW6432, 'C:\\Program Files\\Common Files');
  assert.equal(aliasSpawn.opts.env.USERDOMAIN, 'WORKGROUP');
  assert.equal(aliasSpawn.opts.env.KEYCHAIN_PATH, undefined);
  assert.equal(aliasSpawn.opts.env.CODEX_HOME, 'C:\\cage\\home\\.codex');
  assert.equal(spawns.some(s => s.cmd === 'powershell.exe'), false, 'Tier 2 success must skip PowerShell');

  // Verify resolveEnvironment win32 case-insensitivity & restoreHostMsixBaseEnv isolation helper
  const winCaseEnv = resolveEnvironment({}, {
    path: 'C:\\Windows',
    comspec: 'C:\\Windows\\System32\\cmd.exe',
    systemdrive: 'C:',
    programdata: 'C:\\ProgramData',
    programw6432: 'C:\\Program Files',
    commonprogramw6432: 'C:\\Program Files\\Common Files',
    userdomain: 'CORP',
    EVIL_VAR: 'drop-me',
  }, { platform: 'win32' });
  assert.equal(winCaseEnv.path, 'C:\\Windows');
  assert.equal(winCaseEnv.comspec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winCaseEnv.systemdrive, 'C:');
  assert.equal(winCaseEnv.programdata, 'C:\\ProgramData');
  assert.equal(winCaseEnv.programw6432, 'C:\\Program Files');
  assert.equal(winCaseEnv.commonprogramw6432, 'C:\\Program Files\\Common Files');
  assert.equal(winCaseEnv.userdomain, 'CORP');
  assert.equal(winCaseEnv.EVIL_VAR, undefined);

  const restoredDirect = restoreHostMsixBaseEnv(
    { CODEX_HOME: 'C:\\cage\\home\\.codex', appdata: 'C:\\cage\\appdata', KEYCHAIN_PATH: 'C:\\cage\\kc' },
    { appdata: 'C:\\Users\\Host\\AppData\\Roaming', KEYCHAIN_PATH: 'C:\\host-kc', UNRELATED: 'ignore' },
  );
  assert.equal(restoredDirect.CODEX_HOME, 'C:\\cage\\home\\.codex');
  assert.equal(restoredDirect.APPDATA, 'C:\\Users\\Host\\AppData\\Roaming');
  assert.equal(restoredDirect.appdata, undefined);
  assert.equal(restoredDirect.KEYCHAIN_PATH, undefined);
  assert.equal(restoredDirect.UNRELATED, undefined);

  // Tier 1: Invoke-CommandInDesktopPackage helper fallback when alias is absent
  aliasAvailable = false;
  const tier1Child = await launcher.launchWithSafeContext(codexDesktop, cageAug);
  assert.equal(tier1Child.pid, 4321);
  assert.equal(tier1Child.dingtuMsixChannel, 'desktop-package');
  assert.equal(files.size, 0, 'Tier 1 job and receipt temp files must be cleaned up');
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
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-reg',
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
    exists: p => existing.has(p),
    execFile: (cmd, args, _opts, cb) => {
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
        if (key.includes('AppModel\\Repository\\Packages')) {
          cb(null, buildAppModelRegStdout([{ leaf: 'Claude_19.9903.1.0_x64__pzs8sxrjxfjjc', rootFolder: claudeMsixInstall }]));
          return;
        }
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
  assert.match(gemCmd, /set "NODE_USE_ENV_PROXY=1"/);
  assert.match(gemCmd, /set "http_proxy=http:\/\/127\.0\.0\.1:17899"/);
  assert.match(gemCmd, /set "all_proxy=socks5h?:\/\/127\.0\.0\.1:17899"/);

  const grokCli = app({ id: 'grok-cli', template: { adapter: 'env-launch', detect: { kind: 'executable', names: ['grok.exe', 'grok'] }, launch: { kind: 'exec', argv: ['grok'], env: { HTTP_PROXY: '{{local.http}}', HTTPS_PROXY: '{{local.http}}', ALL_PROXY: '{{local.socks5}}' } } } });
  grokCli.id = 'grok-cli';
  assert.equal((await launcher.detect(grokCli)).path, 'C:\\Users\\Demo\\.bun\\bin\\grok.exe');
});

test('Track A A2.2: own_network preserves host user proxy vars (7890/7897) and strips only Dingtu 17899 proxy vars', () => {
  const spawns = [];
  const ownNetScripts = new Map();
  const winLauncher = createAppLauncher({
    platform: 'win32',
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-own',
    mkdir: () => {},
    readDir: () => [],
    unlink: () => {},
    writeFile: (p, content) => { ownNetScripts.set(p, String(content)); },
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
  const ownCmdScript = ownNetScripts.get(spawns[1].args[6].replace(/^"|"$/g, ''));
  assert.ok(ownCmdScript);
  assert.match(ownCmdScript, /set "HTTP_PROXY=http:\/\/127\.0\.0\.1:7890"/);
  assert.match(ownCmdScript, /set "HTTPS_PROXY="/);
  assert.doesNotMatch(ownCmdScript, /set "HTTP_PROXY="/);
});

test('v0.2.7 hotfix SSoT: real buildSafeLaunchAugmentation output passes launchWithSafeContext across tunnel modes, GUI/CLI apps, exitGeo, profileDir, and relayEndpoint without TEMPLATE_INVALID', () => {
  const spawns = [];
  const ssotScripts = new Map();
  const winLauncher = createAppLauncher({
    platform: 'win32',
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-ssot',
    readDir: () => [],
    unlink: () => {},
    writeFile: (p, content) => { ssotScripts.set(p, String(content)); },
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
      for (const geoKey of SAFE_LAUNCH_GEO_ENV_KEYS) {
        assert.equal(launchCall.options.env[geoKey], undefined, `expected ${geoKey} stripped in open-source build for ${appId} in ${mode}`);
      }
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
        assert.equal(directCall.options.env[geoKey], undefined, `expected ${geoKey} stripped in open-source build for ${cli.id} direct in ${mode}`);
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
      const cliCmdScript = ssotScripts.get(psCall.args[6].replace(/^"|"$/g, ''));
      assert.ok(cliCmdScript);
      assert.doesNotMatch(cliCmdScript, /set "LANGUAGE=en_US:en"/);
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
  assert.ok(SAFE_LAUNCH_AUGMENTATION_ENV_KEYS.includes('LANGUAGE'));
});

test('v1.57 P0-2 & P2-3: rewrites baseArgs/MSIX --proxy-server to per-account port and renders sanitized proxyLabel banner on Win & macOS', async () => {
  const spawns = [];
  const p23Scripts = new Map();
  const winLauncher = createAppLauncher({
    platform: 'win32',
    cliLaunchDir: 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu-cli-p23',
    mkdir: () => {},
    readDir: () => [],
    unlink: () => {},
    writeFile: (p, content) => { p23Scripts.set(p, String(content)); },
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
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args) => {
      const evHandlers = new Map();
      if (cmd === 'powershell.exe') {
        const cmdIdx = args.indexOf('-Command');
        const decodedPs = cmdIdx >= 0 ? args[cmdIdx + 1] : '';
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
  const winBannerScript = p23Scripts.get(spawns.at(-1).args[6].replace(/^"|"$/g, ''));
  assert.ok(winBannerScript);
  assert.match(winBannerScript, /echo \[定途\] 已接入安全代理 127\.0\.0\.1:17902 \^\(JP-Tokyoignored\^\)/);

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
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        const leaf = activeInstall.split('\\').pop();
        cb(null, buildAppModelRegStdout([{ leaf, rootFolder: activeInstall }]));
        return;
      }
      cb(new Error('not-found'), '');
    },
    spawn: (cmd, args) => {
      if (String(cmd).toLowerCase().includes('powershell')) {
        const cmdIdx = args.indexOf('-Command');
        const decoded = cmdIdx >= 0 ? args[cmdIdx + 1] : '';
        const m = decoded.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (m) {
          lastJobExec = JSON.parse(files.get(m[1])).executable;
          files.set(m[1].replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json'), JSON.stringify({ ok: true, pid: 7788 }));
        }
        return { once() {}, unref() {} };
      }
      return {
        once(ev, fn) {
          if (ev === 'error') queueMicrotask(() => fn(new Error('ALIAS_FALLBACK_TO_TIER1')));
        },
        unref() {},
      };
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

test('win32 non-MSIX electron-launch GUI invokes windowsJobHandle.launchSuspendedInJob with cwd=exeDir, newConsole=false, and isGui=true', async () => {
  const exePath = 'D:\\Apps\\Antigravity\\Antigravity.exe';
  const jobCalls = [];
  const launcher = createAppLauncher({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\Demo', LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local', PATH: 'C:\\Windows\\System32' },
    exists: p => p === exePath,
    execFile: (_cmd, _args, opts, cb) => {
      const done = typeof opts === 'function' ? opts : cb;
      done?.(new Error('none'), '');
    },
    spawn: () => { throw new Error('direct spawn must not be used when windowsJobHandle is provided'); },
  });
  const agApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Antigravity.exe'] },
      launch: { kind: 'exec', argv: [exePath, '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  agApp.id = 'antigravity';
  const child = await launcher.launchWithSafeContext(agApp, {
    mode: 'safe_tunnel',
    extraArgs: ['--user-data-dir=C:\\cages\\c1\\user-data'],
    windowsJobHandle: {
      async launchSuspendedInJob(opts) {
        jobCalls.push(opts);
        return { pid: 5511, dingtuJobAssigned: true, once() {}, unref() {} };
      },
    },
  });
  assert.equal(child.pid, 5511);
  assert.equal(jobCalls.length, 1);
  assert.equal(jobCalls[0].command, exePath);
  assert.equal(jobCalls[0].cwd, 'D:\\Apps\\Antigravity');
  assert.equal(jobCalls[0].newConsole, false);
  assert.equal(jobCalls[0].isGui, true);
});

test('win32 env-launch (codex-cli) opens visible console via start when cageTracked without job handle, or launchInJob(newConsole=true) with job handle', async () => {
  const cliCmd = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd';
  const spawns = [];
  const jobCalls = [];
  const launcher = createAppLauncher({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\Demo', APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming', PATH: 'C:\\Windows\\System32' },
    exists: p => p === cliCmd || p === 'C:\\Users\\Demo',
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });
  const cliApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex.cmd'] },
      launch: { kind: 'exec', argv: [cliCmd, '--proxy'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  cliApp.id = 'codex-cli';

  const fallbackChild = launcher.launchWithSafeContext(cliApp, {
    mode: 'own_network',
    cageTracked: true,
    envPatch: { CODEX_HOME: 'C:\\ws\\.codex' },
  });
  assert.equal(fallbackChild.dingtuShellActivated, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, 'cmd.exe');
  assert.deepEqual(spawns[0].args.slice(0, 6), ['/c', 'start', '""', 'cmd.exe', '/k', 'call']);
  assert.equal(spawns[0].opts.windowsVerbatimArguments, true);
  assert.notEqual(spawns[0].args[0], '/k');

  await launcher.launchWithSafeContext(cliApp, {
    mode: 'safe_tunnel',
    cageTracked: true,
    windowsJobHandle: {
      async launchInJob(opts) {
        jobCalls.push(opts);
        return { pid: 6622, dingtuJobAssigned: true, once() {}, unref() {} };
      },
    },
  });
  assert.equal(jobCalls.length, 1);
  assert.equal(jobCalls[0].command, 'cmd.exe');
  assert.deepEqual(jobCalls[0].args.slice(0, 2), ['/k', 'call']);
  assert.equal(jobCalls[0].newConsole, true);
});

test('win32 MSIX alias lstat fallback detects reparse alias, preserves APPDATA Codex web profile when user-data-dir omitted, and quotes Tier 1 args with [char]34', async () => {
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201_x64__2p2nqsd0c76g0';
  const aliasExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const spawns = [];
  const tier1Jobs = [];
  const files = new Map();
  let aliasAvailable = true;

  const launcher = createAppLauncher({
    platform: 'win32',
    helperExecPath: 'C:\\Program Files\\Dingtu\\resources\\bin\\dingtu-win-helper.exe',
    msixJobDir: 'C:\\Users\\Demo\\.dingtu-runtime\\msix-jobs',
    msixReceiptTimeoutMs: 400,
    msixPollIntervalMs: 10,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    // Real Node fs.existsSync returns false on AppExecLink reparse points; lstat succeeds.
    exists: p => p === `${msixInstall}\\app\\ChatGPT.exe` || p === `${msixInstall}\\app\\Codex.exe` || files.has(p),
    lstat: p => {
      if (aliasAvailable && p === aliasExe) return { isSymbolicLink: () => true, size: 91 };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    mkdir: () => {},
    writeFile: (p, c) => { files.set(p, String(c)); },
    readFile: p => files.get(p),
    rename: (a, b) => { files.set(b, files.get(a)); files.delete(a); },
    unlink: p => { files.delete(p); },
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const evHandlers = new Map();
      if (cmd === 'powershell.exe') {
        const psCmd = args[args.indexOf('-Command') + 1] || '';
        assert.match(psCmd, /\$q = \[char\]34/);
        assert.equal(args.includes('-EncodedCommand'), false);
        assert.equal(args.includes('-ExecutionPolicy'), false);
        const jobMatch = psCmd.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (jobMatch) {
          tier1Jobs.push(JSON.parse(files.get(jobMatch[1]) || '{}'));
          const receipt = jobMatch[1].replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json');
          files.set(receipt, JSON.stringify({ ok: true, pid: 7788 }));
          queueMicrotask(() => evHandlers.get('exit')?.(0));
        }
      } else {
        queueMicrotask(() => evHandlers.get('spawn')?.());
      }
      return { pid: 7788, once(ev, fn) { evHandlers.set(ev, fn); }, unref() {} };
    },
  });

  const codexDesktop = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex'], env: {} },
    },
  });
  codexDesktop.id = 'codex-desktop';
  await launcher.detect(codexDesktop);

  await launcher.launchWithSafeContext(codexDesktop, {
    mode: 'own_network',
    extraArgs: ['--remote-debugging-port=49123'],
  });
  assert.equal(spawns[0].cmd, aliasExe);
  assert.ok(spawns[0].args.includes('--remote-debugging-port=49123'));
  assert.ok(spawns[0].args.includes('--user-data-dir=C:\\Users\\Demo\\AppData\\Roaming\\Codex\\web\\Codex'));

  await launcher.launchWithSafeContext(codexDesktop, {
    mode: 'safe_tunnel',
    extraArgs: ['--user-data-dir=C:\\cage\\custom', '--remote-debugging-port=49124'],
  });
  assert.equal(spawns[1].args.filter(a => a.startsWith('--user-data-dir=')).length, 1);
  assert.ok(spawns[1].args.includes('--user-data-dir=C:\\cage\\custom'));

  aliasAvailable = false;
  const tier1Child = await launcher.launchWithSafeContext(codexDesktop, { mode: 'own_network' });
  assert.equal(tier1Child.dingtuMsixChannel, 'desktop-package');
  const tier1DefaultJob = tier1Jobs[0] || {};
  assert.ok(Array.isArray(tier1DefaultJob.args) && tier1DefaultJob.args.includes('--user-data-dir=C:\\Users\\Demo\\AppData\\Roaming\\Codex\\web\\Codex'), 'Tier 1 fallback job JSON must receive effectiveMsixArgs default user-data-dir');

  await launcher.launchWithSafeContext(codexDesktop, {
    mode: 'safe_tunnel',
    extraArgs: ['--user-data-dir=C:\\cage\\custom-a', '--remote-debugging-port=49125'],
    stripEnvKeys: ['CODEX_HOME'],
  });
  const tier1AcctJob = tier1Jobs[1] || {};
  assert.equal(tier1AcctJob.args.filter(a => a.startsWith('--user-data-dir=')).length, 1);
  assert.ok(tier1AcctJob.args.includes('--user-data-dir=C:\\cage\\custom-a'));

  // Problem B: .cmd launcher paths containing spaces must use `call` in both launchInJob and fallback start
  const spacedCliCmd = 'C:\\Program Files\\My Tools\\codex cli.cmd';
  const spacedDir = 'C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu smoke spaced';
  const jobSpaced = [];
  const startSpawns = [];
  const spacedLauncher = createAppLauncher({
    platform: 'win32',
    cliLaunchDir: spacedDir,
    env: { USERPROFILE: 'C:\\Users\\Demo', APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming', PATH: 'C:\\Windows\\System32' },
    exists: p => p === spacedCliCmd || p === 'C:\\Users\\Demo',
    mkdir: () => {},
    readDir: () => [],
    writeFile: () => {},
    spawn: (cmd, args, opts) => {
      startSpawns.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });
  const spacedApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'env-launch',
      detect: { kind: 'executable', names: ['codex cli.cmd'] },
      launch: { kind: 'exec', argv: [spacedCliCmd], env: {} },
    },
  });
  spacedApp.id = 'codex-cli';
  await spacedLauncher.launchWithSafeContext(spacedApp, {
    mode: 'own_network',
    cageTracked: true,
    windowsJobHandle: {
      async launchInJob(opts) { jobSpaced.push(opts); return { pid: 5511, once() {}, unref() {} }; },
    },
  });
  assert.equal(jobSpaced[0].args[0], '/k');
  assert.equal(jobSpaced[0].args[1], 'call');
  assert.ok(jobSpaced[0].args[2].startsWith(spacedDir + '\\launch-'));

  spacedLauncher.launchWithSafeContext(spacedApp, { mode: 'own_network', cageTracked: false });
  assert.deepEqual(startSpawns[0].args.slice(0, 6), ['/c', 'start', '""', 'cmd.exe', '/k', 'call']);
  assert.match(startSpawns[0].args[6], /^"C:\\Users\\Demo\\AppData\\Local\\Temp\\dingtu smoke spaced\\launch-.*\.cmd"$/);
});

test('v1.70 §58: app-launcher strips duplicate template --proxy-server/--proxy-bypass-list when augmentation supplies explicit flags', () => {
  const calls = [];
  const launcher = createAppLauncher({
    platform: 'win32',
    env: { WINHTTP_PROXY: 'http://127.0.0.1:7890', YARN_PROXY: 'http://127.0.0.1:7890', PATH: 'C:\\Windows\\System32' },
    exists: p => p === 'C:\\Apps\\Codex\\Codex.exe',
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { once() {}, unref() {} };
    },
  });
  const desktopApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['C:\\Apps\\Codex\\Codex.exe', '--proxy-server={{local.http}}', '--proxy-bypass-list=localhost;127.0.0.1;<local>'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  desktopApp.id = 'codex-desktop';

  const aug = buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'codex-desktop',
    proxyUrl: 'http://127.0.0.1:17904',
  });
  launcher.launchWithSafeContext(desktopApp, aug);
  assert.equal(calls.length, 1);
  const proxyServerArgs = calls[0].args.filter(a => a.startsWith('--proxy-server='));
  const proxyBypassArgs = calls[0].args.filter(a => a.startsWith('--proxy-bypass-list='));
  assert.deepEqual(proxyServerArgs, ['--proxy-server=http://127.0.0.1:17904']);
  assert.deepEqual(proxyBypassArgs, ['--proxy-bypass-list=127.0.0.1;localhost;[::1]']);
  assert.equal(calls[0].args.some(a => a.includes('<-loopback>') || a.includes('<local>')), false);
  assert.equal(calls[0].opts.env.WINHTTP_PROXY, undefined);
  assert.equal(calls[0].opts.env.YARN_PROXY, undefined);
  assert.equal(calls[0].opts.env.npm_config_proxy, undefined);

  // Antigravity electron-launch MUST bypass localhost;127.0.0.1;[::1] and NEVER emit <-loopback>
  const agApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Antigravity.exe'] },
      launch: { kind: 'exec', argv: ['C:\\Apps\\Antigravity\\Antigravity.exe', '--proxy-server={{local.http}}', '--proxy-bypass-list=localhost;127.0.0.1;[::1]'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  agApp.id = 'antigravity';
  const agAug = buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'antigravity',
    exitGeo: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
  });
  launcher.launchWithSafeContext(agApp, agAug);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.filter(a => a.startsWith('--proxy-bypass-list=')), ['--proxy-bypass-list=127.0.0.1;localhost;[::1]']);
  assert.equal(calls[1].args.some(a => a.includes('<-loopback>')), false);
});

test('Task 2: MSIX passthrough keeps fail-closed under safe_tunnel with isolated CODEX_HOME and emits mode-aware diagnostics', async () => {
  const audits = [];
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1111_x64__2p2nqsd0c76g0';
  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === `${msixInstall}\\app\\ChatGPT.exe`,
    mkdir: () => {},
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: () => { throw new Error('must never fall back to naked explorer.exe when isolated CODEX_HOME is present'); },
    onAudit: (event, details) => audits.push({ event, details }),
  });

  const codexDesktop = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexDesktop.id = 'codex-desktop';
  const det = await launcher.detect(codexDesktop);
  assert.equal(det.kind, 'appx');

  await assert.rejects(
    () => launcher.launchWithSafeContext(codexDesktop, {
      mode: 'safe_tunnel',
      envPatch: { CODEX_HOME: 'C:\\Users\\Demo\\AppData\\Roaming\\Dingtu\\cages\\cx-1\\codex-home' },
    }),
    err => {
      assert.equal(err.code, 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE');
      assert.equal(err.details?.mode, 'safe_tunnel');
      assert.equal(err.details?.hasIsolatedEnv, true);
      assert.equal(typeof err.details?.tier2Reason, 'string');
      assert.equal(typeof err.details?.tier1Reason, 'string');
      assert.match(err.message, /fail-closed/);
      assert.doesNotMatch(err.message, /尝试切换至「强代理 TUN」/);
      return true;
    },
  );

  await assert.rejects(
    () => launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' }),
    err => {
      assert.equal(err.code, 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE');
      assert.equal(err.details?.mode, 'safe_tunnel');
      assert.match(err.message, /fail-closed/);
      assert.doesNotMatch(err.message, /尝试切换至「强代理 TUN」/);
      return true;
    },
  );

  assert.equal(audits.length, 2);
  assert.equal(audits[0].event, 'msix_passthrough_unavailable');
  assert.equal(audits[0].details.mode, 'safe_tunnel');
  assert.equal(audits[0].details.hasIsolatedEnv, true);
});

test('v1.74 §62.1 Breakpoint 6: claude-desktop MSIX receives --user-data-dir and safe_tunnel without passthrough stays fail-closed (0 shell fallback)', async () => {
  const spawns = [];
  const msixInstall = 'C:\\Program Files\\WindowsApps\\Claude_pzs8sxrjxfjjc';
  const claudeAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe';
  let aliasAvailable = true;
  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => {
      if (p === `${msixInstall}\\app\\Claude.exe`) return true;
      if (p === claudeAlias) return aliasAvailable;
      return false;
    },
    mkdir: () => {},
    execFile: (cmd, args, _opts, cb) => {
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'Claude_19.9903.1.0_x64__pzs8sxrjxfjjc', rootFolder: msixInstall }]));
      } else {
        cb(new Error('not found'), '');
      }
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      if (String(cmd).toLowerCase().includes('explorer.exe')) {
        throw new Error('must NEVER fall back to explorer.exe shell launch');
      }
      const listeners = {};
      setImmediate(() => listeners.spawn?.());
      return {
        pid: 4321,
        once(ev, fn) { listeners[ev] = fn; },
        unref() {},
        kill() {},
      };
    },
  });

  const claudeDesktop = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Claude.exe'] },
      launch: { kind: 'exec', argv: ['Claude', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  claudeDesktop.id = 'claude-desktop';
  const det = await launcher.detect(claudeDesktop);
  assert.equal(det.kind, 'appx');

  // 1. With Tier-2 execution alias present, claude-desktop receives --user-data-dir=<profileDir> + CLAUDE_CONFIG_DIR
  const profileDir = 'C:\\cages\\cage-cd\\appdata\\Claude';
  await launcher.launchWithSafeContext(claudeDesktop, {
    mode: 'safe_tunnel',
    profileDir,
    extraArgs: [`--user-data-dir=${profileDir}`],
    envPatch: { CLAUDE_CONFIG_DIR: 'C:\\cages\\cage-cd\\home\\.claude' },
  });
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, claudeAlias);
  assert.equal(spawns[0].args.includes(`--user-data-dir=${profileDir}`), true);
  assert.equal(spawns[0].opts.env.CLAUDE_CONFIG_DIR, 'C:\\cages\\cage-cd\\home\\.claude');

  // 2. Omitting extraArgs appends fallback --user-data-dir=C:\Users\Demo\AppData\Roaming\Claude-Dingtu-Default
  await launcher.launchWithSafeContext(claudeDesktop, {
    mode: 'safe_tunnel',
    envPatch: { CLAUDE_CONFIG_DIR: 'C:\\cages\\cage-cd\\home\\.claude' },
  });
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].args.includes('--user-data-dir=C:\\Users\\Demo\\AppData\\Roaming\\Claude-Dingtu-Default'), true);

  // 3. Without executionAlias or Tier-1 helper under safe_tunnel, even omitting envPatch stays fail-closed (0 explorer.exe fallback)
  aliasAvailable = false;
  await assert.rejects(
    () => launcher.launchWithSafeContext(claudeDesktop, {
      mode: 'safe_tunnel',
      profileDir,
    }),
    err => err?.code === 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE' && err.details?.mode === 'safe_tunnel',
  );
  assert.equal(spawns.length, 2, 'safe_tunnel must NEVER invoke explorer.exe shell fallback');
});

test('win32 detection rejects powershell/cmd shortcut/registry/where wrappers and converts WindowsApps .lnk ChatGPT.exe into kind=appx with zero PowerShell', async () => {
  const winAppsRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0';
  const runningChatGptExe = `${winAppsRoot}\\app\\ChatGPT.exe`;
  const codexAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe';
  const psPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmdPath = 'C:\\Windows\\System32\\cmd.exe';
  const startMenuDir = 'C:\\Users\\Demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs';
  const poisonLnkPath = `${startMenuDir}\\Codex.lnk`;
  const poisonLnkBuf = buildSyntheticLnkBuffer({ targetPath: psPath, unicode: true });
  const execCalls = [];
  const { createAppLaunchPathStore } = await import('./app-launch-paths.mjs');
  const pathStore = createAppLaunchPathStore({ platform: 'win32', exists: p => p === runningChatGptExe || p === codexAlias });

  // Case 1: where.exe returns cmd.exe, registry codex:// protocol returns powershell.exe, .lnk targets powershell.exe -> all rejected cleanly with 0 PowerShell calls
  const launcherPoisoned = createAppLauncher({
    platform: 'win32',
    pathStore,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => [psPath, cmdPath, startMenuDir, poisonLnkPath].includes(p),
    readDir: d => (d === startMenuDir ? ['Codex.lnk'] : []),
    readFile: p => (p === poisonLnkPath ? poisonLnkBuf : Buffer.alloc(0)),
    execFile: (cmd, args, _opts, cb) => {
      execCalls.push(cmd);
      if (cmd === 'where.exe') {
        cb(null, `${psPath}\r\n${cmdPath}\r\n`);
        return;
      }
      if (cmd === 'reg.exe' && String(args[1] || '').includes('codex\\shell\\open\\command')) {
        cb(null, `${args[1]}\r\n    (Default)    REG_SZ    "${psPath}" -File D:\\cc\\cxapp.ps1 "%1"\r\n`);
        return;
      }
      cb(new Error('not found'), '');
    },
    spawn: () => ({ once() {}, unref() {} }),
  });

  const codexApp = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe', 'codex-desktop.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexApp.id = 'codex-desktop';

  const poisonDet = await launcherPoisoned.detect(codexApp);
  assert.equal(poisonDet.status, 'not-installed', 'powershell.exe/cmd.exe wrappers must never be accepted as detected binaries');
  assert.equal(pathStore.get('codex-desktop'), null);
  assert.equal(execCalls.some(c => /powershell|pwsh/i.test(c)), false);

  // Case 2: AppModel reg and alias lookup miss, but Start Menu Codex.lnk targets WindowsApps\OpenAI.Codex...\app\ChatGPT.exe -> converts to kind='appx'!
  execCalls.length = 0;
  let aliasExistsForCase3 = false;
  const appxLnkBuf = buildSyntheticLnkBuffer({ targetPath: runningChatGptExe, unicode: true });
  const launcherLnkAppx = createAppLauncher({
    platform: 'win32',
    pathStore,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === runningChatGptExe || p === startMenuDir || p === poisonLnkPath || (aliasExistsForCase3 && p === codexAlias),
    readDir: d => (d === startMenuDir ? ['Codex.lnk'] : []),
    readFile: p => (p === poisonLnkPath ? appxLnkBuf : Buffer.alloc(0)),
    execFile: (cmd, _args, _opts, cb) => {
      execCalls.push(cmd);
      cb(new Error('not found'), '');
    },
    spawn: () => ({ once() {}, unref() {} }),
  });

  const lnkDet = await launcherLnkAppx.detect(codexApp);
  assert.equal(lnkDet.status, 'installed');
  assert.equal(lnkDet.kind, 'appx');
  assert.equal(lnkDet.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
  assert.equal(lnkDet.path, runningChatGptExe);
  assert.equal(pathStore.get('codex-desktop')?.kind, 'appx');
  assert.equal(pathStore.get('codex-desktop')?.executionAlias, codexAlias);
  assert.equal(execCalls.some(c => /powershell|pwsh/i.test(c)), false);

  // Case 3: When alias also exists on disk alongside empty AppModel registry, detect still resolves kind='appx'
  aliasExistsForCase3 = true;
  pathStore.clear('codex-desktop');
  const aliasDet = await launcherLnkAppx.detect(codexApp);
  assert.equal(aliasDet.status, 'installed');
  assert.equal(aliasDet.kind, 'appx');
  assert.equal(aliasDet.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
  assert.equal(execCalls.some(c => /powershell|pwsh/i.test(c)), false);
});

test('Breakpoints #1A & #2: cold MSIX launchWithSafeContext auto-scans AppX (never hits codex.cmd or bare ENOENT), and Tier-2 health window falls back cleanly to Tier 1 on early non-zero exit', async () => {
  const { createAppLaunchPathStore } = await import('./app-launch-paths.mjs');
  const msixInstall = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0';
  const aliasExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe';
  const npmCodexCmd = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd';
  const helperExecPath = 'C:\\Program Files\\Dingtu\\Dingtu.exe';
  const msixJobDir = 'C:\\Users\\Demo\\.dingtu-runtime\\msix-jobs';
  const storeFile = 'C:\\Users\\Demo\\AppData\\Roaming\\dingtu-desktop\\app-launch-paths.json';
  const files = new Map([[storeFile, JSON.stringify({ version: 1, entries: {} })]]);
  let appxInstalled = true;
  let aliasExitBehavior = 'stay-alive'; // 'stay-alive' | 'exit-1' | 'exit-0'
  const spawns = [];

  const existing = new Set([
    storeFile,
    npmCodexCmd,
    `${msixInstall}\\app\\ChatGPT.exe`,
    aliasExe,
  ]);
  const pathStore = createAppLaunchPathStore({
    filePath: storeFile,
    platform: 'win32',
    exists: p => existing.has(p) || files.has(p),
    stat: () => ({ isFile: () => true, isDirectory: () => false }),
    readFile: p => files.get(p),
    writeFile: (p, data) => { files.set(p, String(data)); },
    mkdir: () => {},
    rename: (f, t) => { files.set(t, files.get(f)); files.delete(f); },
    unlink: p => { files.delete(p); },
  });

  const codexDesktop = app({
    id: 'codex-desktop',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Codex.exe', 'codex-desktop.exe'] },
      launch: { kind: 'exec', argv: ['Codex', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  codexDesktop.id = 'codex-desktop';

  const launcher = createAppLauncher({
    platform: 'win32',
    pathStore,
    helperExecPath,
    msixJobDir,
    msixReceiptTimeoutMs: 400,
    msixPollIntervalMs: 10,
    msixAliasHealthWindowMs: 40,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => (appxInstalled ? existing.has(p) : p === npmCodexCmd) || files.has(p),
    mkdir: () => {},
    writeFile: (p, c) => { files.set(p, String(c)); },
    readFile: p => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
      return files.get(p);
    },
    rename: (f, t) => { files.set(t, files.get(f)); files.delete(f); },
    unlink: p => { files.delete(p); },
    readDir: () => (appxInstalled ? ['OpenAI.Codex_2p2nqsd0c76g0'] : []),
    execFile: (cmd, args, _opts, cb) => {
      if (appxInstalled && cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([{ leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: msixInstall }]));
        return;
      }
      cb(new Error('not found'), '');
    },
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const handlers = new Map();
      const proc = {
        pid: cmd === aliasExe ? 7701 : 7702,
        once(ev, fn) { handlers.set(ev, fn); },
        removeListener(ev, fn) { if (handlers.get(ev) === fn) handlers.delete(ev); },
        unref() {},
      };
      if (cmd === aliasExe) {
        queueMicrotask(() => {
          handlers.get('spawn')?.();
          if (aliasExitBehavior === 'exit-1') {
            setTimeout(() => handlers.get('exit')?.(1, null), 10);
          } else if (aliasExitBehavior === 'exit-0') {
            setTimeout(() => handlers.get('exit')?.(0, null), 10);
          }
        });
      } else if (cmd === 'powershell.exe') {
        const decodedPs = args[args.indexOf('-Command') + 1] || '';
        const jobMatch = decodedPs.match(/--dingtu-msix-launch-job=([^\s"']+)/);
        if (jobMatch) {
          const jobPath = jobMatch[1];
          const derivedReceiptPath = jobPath.replace(/msix-job-([0-9a-f-]+)\.json$/i, 'msix-receipt-$1.json');
          files.set(derivedReceiptPath, JSON.stringify({ ok: true, pid: 9911 }));
          queueMicrotask(() => handlers.get('exit')?.(0));
        }
      }
      return proc;
    },
  });

  // 1. Cold launch WITHOUT calling launcher.detect() first (and with npm codex.cmd present!) auto-rescans MSIX and persists kind='appx'
  aliasExitBehavior = 'stay-alive';
  const coldChild = await launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' });
  assert.equal(coldChild.pid, 7701);
  assert.equal(coldChild.dingtuMsixChannel, 'execution-alias');
  assert.equal(coldChild.dingtuAlreadySpawned, true);
  assert.equal(Boolean(coldChild.dingtuShellActivated), false);
  assert.equal(spawns.some(s => s.cmd === npmCodexCmd), false, 'codex-desktop must NEVER resolve to npm codex.cmd');
  assert.equal(pathStore.get('codex-desktop')?.kind, 'appx');

  // 2. Breakpoint #2: Tier 2 early exit(1) inside health window must NOT return fake success -> falls back to Tier 1!
  aliasExitBehavior = 'exit-1';
  const fallbackChild = await launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' });
  assert.equal(fallbackChild.pid, 9911);
  assert.equal(fallbackChild.dingtuMsixChannel, 'desktop-package');
  assert.equal(spawns.some(s => s.cmd === 'powershell.exe' && s.args.join(' ').includes('Invoke-CommandInDesktopPackage')), true);

  // 3. Breakpoint #2: Tier 2 clean exit(0) handoff inside health window resolves with shellActivated + alreadyExitedZero without falling back
  const spawnCountBefore = spawns.length;
  aliasExitBehavior = 'exit-0';
  const handoffChild = await launcher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' });
  assert.equal(handoffChild.pid, 7701);
  assert.equal(handoffChild.dingtuMsixChannel, 'execution-alias');
  assert.equal(handoffChild.dingtuShellActivated, true);
  assert.equal(handoffChild.dingtuAlreadyExitedZero, true);
  assert.equal(spawns.length, spawnCountBefore + 1, 'clean exit(0) handoff must not invoke Tier 1 PowerShell');

  // 4. Breakpoint #1A: When neither MSIX nor standalone exe exists (only codex.cmd CLI), throw explicit APP_NOT_INSTALLED (never bare spawn ENOENT)
  appxInstalled = false;
  pathStore.clear('codex-desktop');
  const unloadedLauncher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === npmCodexCmd,
    readDir: () => [],
    execFile: (_cmd, _args, _opts, cb) => cb(new Error('not found'), ''),
    spawn: () => { throw new Error('must not bare-spawn ENOENT'); },
  });
  await assert.rejects(
    () => unloadedLauncher.launchWithSafeContext(codexDesktop, { mode: 'safe_tunnel' }),
    err => err?.code === 'APP_NOT_INSTALLED' && /codex-desktop|Codex Desktop/i.test(err.message),
  );
});

test('Claude Desktop 4.x launcher strips m2 switches while other electron-launch apps keep --host-resolver-rules, and MSIX normalizes top-level executionAlias', async () => {
  const spawns = [];
  const claudeSubAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\Claude_pzs8sxrjxfjjc\\claude-desktop.exe';
  const claudeTopAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe';
  const claudeStoreExe = 'C:\\Program Files\\WindowsApps\\Claude_4.23118.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe';

  const { createAppLaunchPathStore } = await import('./app-launch-paths.mjs');
  let persistedTopAliasAvailable = true;
  const pathStore = createAppLaunchPathStore({
    platform: 'win32',
    exists: p => p === claudeStoreExe || p === claudeSubAlias || (persistedTopAliasAvailable && p === claudeTopAlias),
  });
  pathStore.setDetected('claude-desktop', {
    path: claudeStoreExe,
    kind: 'appx',
    aumid: 'Claude_pzs8sxrjxfjjc!Claude',
    packageFamilyName: 'Claude_pzs8sxrjxfjjc',
    appId: 'Claude',
    executionAlias: claudeSubAlias,
  });
  assert.equal(pathStore.get('claude-desktop')?.executionAlias, claudeSubAlias);

  const lstatSeen = new Set([claudeTopAlias, claudeSubAlias]);
  const launcher = createAppLauncher({
    platform: 'win32',
    pathStore,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === claudeStoreExe,
    lstat: p => {
      if (lstatSeen.has(p)) return { isDirectory: () => false };
      throw new Error('ENOENT');
    },
    mkdir: () => {},
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const listeners = {};
      setImmediate(() => listeners.spawn?.());
      return {
        pid: 6123,
        once(ev, fn) { listeners[ev] = fn; },
        unref() {},
        kill() {},
      };
    },
  });

  const claudeApp = app({
    platformStatus: 'verified',
    template: {
      adapter: 'electron-launch',
      detect: { kind: 'executable', names: ['Claude.exe'] },
      launch: { kind: 'exec', argv: ['Claude.exe', '--proxy-server={{local.http}}'], env: { HTTP_PROXY: '{{local.http}}' } },
    },
  });
  claudeApp.id = 'claude-desktop';

  // 1. detect() normalizes subdir alias -> reachable top-level alias (via lstat fallback) and persists back to pathStore
  const detected = await launcher.detect(claudeApp);
  assert.equal(detected.kind, 'appx');
  assert.equal(pathStore.get('claude-desktop')?.executionAlias, claudeTopAlias);

  // 2. launchWithSafeContext in safe_tunnel launches top-level alias with proxy & user-data-dir, zero m2 switches
  for (const mode of ['safe_tunnel']) {
    const aug = buildSafeLaunchAugmentation({
      mode,
      adapter: 'electron-launch',
      appId: 'claude-desktop',
      exitGeo: { countryCode: 'US', timezone: 'America/Los_Angeles', locale: 'en-US' },
      profileDir: 'C:\\cages\\cage-cd\\appdata\\Claude',
    });
    await launcher.launchWithSafeContext(claudeApp, {
      ...aug,
      extraArgs: [...aug.extraArgs, '--host-resolver-rules=MAP * ~NOTFOUND', '--remote-debugging-port=49123'],
    });
    const call = spawns.at(-1);
    assert.equal(call.cmd, claudeTopAlias);
    assert.ok(call.args.includes('--proxy-server=http://127.0.0.1:17899'));
    assert.ok(call.args.includes('--user-data-dir=C:\\cages\\cage-cd\\appdata\\Claude'));
    assert.equal(call.args.some(a => a.startsWith('--host-resolver-rules')), false);
    assert.equal(call.args.some(a => a.startsWith('--remote-debugging-port')), false);
  }

  // 3. When top-level alias does not exist, falls back cleanly to package-family subdir alias
  persistedTopAliasAvailable = false;
  lstatSeen.delete(claudeTopAlias);
  pathStore.setDetected('claude-desktop', {
    path: claudeStoreExe,
    kind: 'appx',
    aumid: 'Claude_pzs8sxrjxfjjc!Claude',
    packageFamilyName: 'Claude_pzs8sxrjxfjjc',
    appId: 'Claude',
    executionAlias: claudeSubAlias,
  });
  const subLauncher = createAppLauncher({
    platform: 'win32',
    pathStore,
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => p === claudeStoreExe || p === claudeSubAlias,
    mkdir: () => {},
    spawn: (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      const listeners = {};
      setImmediate(() => listeners.spawn?.());
      return { pid: 6124, once(ev, fn) { listeners[ev] = fn; }, unref() {}, kill() {} };
    },
  });
  await subLauncher.launchWithSafeContext(claudeApp, buildSafeLaunchAugmentation({
    mode: 'safe_tunnel',
    adapter: 'electron-launch',
    appId: 'claude-desktop',
  }));
  assert.equal(spawns.at(-1).cmd, claudeSubAlias);
});

test('parseWindowsLnkTargetPath parses MS-SHLLINK Unicode, ANSI, fallback buffers, and handles malformed inputs safely', () => {
  const unicodeTarget = 'D:\\Apps\\Cursor\\Cursor.exe';
  const unicodeBuf = buildSyntheticLnkBuffer({ targetPath: unicodeTarget, unicode: true, includeLinkInfo: true, includeIdList: true });
  assert.equal(parseWindowsLnkTargetPath(unicodeBuf), unicodeTarget);

  const ansiTarget = 'C:\\Program Files\\Antigravity\\Antigravity.exe';
  const ansiBuf = buildSyntheticLnkBuffer({ targetPath: ansiTarget, unicode: false, includeLinkInfo: true, includeIdList: true });
  assert.equal(parseWindowsLnkTargetPath(ansiBuf), ansiTarget);

  const fallbackTarget = 'D:\\Tools\\Windsurf\\Windsurf.exe';
  const fallbackBuf = buildSyntheticLnkBuffer({ targetPath: fallbackTarget, unicode: true, includeLinkInfo: false, includeIdList: false });
  assert.equal(parseWindowsLnkTargetPath(fallbackBuf), fallbackTarget);

  assert.equal(parseWindowsLnkTargetPath(null), null);
  assert.equal(parseWindowsLnkTargetPath(Buffer.alloc(16, 0)), null);
  assert.equal(parseWindowsLnkTargetPath(Buffer.alloc(128, 0xff)), null);
  assert.equal(parseWindowsLnkTargetPath(unicodeBuf.subarray(0, 77)), null);
  const badClsid = Buffer.from(unicodeBuf);
  badClsid[4] ^= 0xff;
  assert.equal(parseWindowsLnkTargetPath(badClsid), null);
});

test('detectWindowsAppxPackage picks highest version with existing rootFolder and zero PowerShell calls across detect() for all managed desktop apps', async () => {
  const oldRoot = 'C:\\Program Files\\WindowsApps\\Claude_1.13576.0.0_x64__pzs8sxrjxfjjc';
  const newRoot = 'C:\\Program Files\\WindowsApps\\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc';
  const ghostFutureRoot = 'C:\\Program Files\\WindowsApps\\Claude_99.0.0.0_x64__pzs8sxrjxfjjc';
  const codexRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0';
  const cursorStartMenuDir = 'C:\\Users\\Demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Cursor';
  const cursorLnkPath = `${cursorStartMenuDir}\\Cursor IDE.lnk`;
  const cursorExe = 'D:\\CustomApps\\Cursor\\Cursor.exe';
  const antigravityDesktopDir = 'C:\\Users\\Demo\\Desktop';
  const antigravityLnkPath = `${antigravityDesktopDir}\\Antigravity.lnk`;
  const antigravityExe = 'D:\\Tools\\Antigravity\\Antigravity IDE.exe';

  const existing = new Set([
    oldRoot, `${oldRoot}\\app\\Claude.exe`,
    newRoot, `${newRoot}\\app\\Claude.exe`,
    codexRoot, `${codexRoot}\\app\\ChatGPT.exe`,
    'C:\\Users\\Demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs',
    cursorStartMenuDir, cursorLnkPath, cursorExe,
    antigravityDesktopDir, antigravityLnkPath, antigravityExe,
  ]);
  const execCalls = [];
  const spawnCalls = [];

  const launcher = createAppLauncher({
    platform: 'win32',
    env: {
      USERPROFILE: 'C:\\Users\\Demo',
      LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
      PATH: 'C:\\Windows\\System32',
    },
    exists: p => existing.has(p),
    readDir: dir => {
      if (dir === 'C:\\Users\\Demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs') return ['Cursor'];
      if (dir === cursorStartMenuDir) return ['Cursor IDE.lnk'];
      if (dir === antigravityDesktopDir) return ['Antigravity.lnk'];
      return [];
    },
    readFile: p => {
      if (p === cursorLnkPath) return buildSyntheticLnkBuffer({ targetPath: cursorExe, unicode: true });
      if (p === antigravityLnkPath) return buildSyntheticLnkBuffer({ targetPath: antigravityExe, unicode: false });
      return '';
    },
    execFile: (cmd, args, _opts, cb) => {
      execCalls.push({ cmd, args });
      if (cmd === 'reg.exe' && String(args[1] || '').includes('AppModel\\Repository\\Packages')) {
        cb(null, buildAppModelRegStdout([
          { leaf: 'Claude_1.13576.0.0_x64__pzs8sxrjxfjjc', rootFolder: oldRoot },
          { leaf: 'Claude_99.0.0.0_x64__pzs8sxrjxfjjc', rootFolder: ghostFutureRoot },
          { leaf: 'Claude_19.9903.1.0_x64__pzs8sxrjxfjjc', rootFolder: newRoot },
          { leaf: 'OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0', rootFolder: codexRoot },
        ]));
        return;
      }
      cb(new Error('not found'), '');
    },
    spawn: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      return { once() {}, unref() {} };
    },
  });

  const claudeDet = await launcher.detect({
    ...app({ template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Claude.exe'] }, launch: { kind: 'exec', argv: ['Claude.exe'], env: {} } } }),
    id: 'claude-desktop',
  });
  assert.equal(claudeDet.status, 'installed');
  assert.equal(claudeDet.kind, 'appx');
  assert.equal(claudeDet.path, `${newRoot}\\app\\Claude.exe`, 'must pick highest version whose PackageRootFolder exists on disk');

  const codexDet = await launcher.detect({
    ...app({ template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Codex.exe'] }, launch: { kind: 'exec', argv: ['Codex.exe'], env: {} } } }),
    id: 'codex-desktop',
  });
  assert.equal(codexDet.status, 'installed');
  assert.equal(codexDet.kind, 'appx');
  assert.equal(codexDet.path, `${codexRoot}\\app\\ChatGPT.exe`);

  const cursorDet = await launcher.detect({
    ...app({ template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Cursor.exe'] }, launch: { kind: 'exec', argv: ['Cursor.exe'], env: {} } } }),
    id: 'cursor',
  });
  assert.equal(cursorDet.status, 'installed');
  assert.equal(cursorDet.path, cursorExe);

  const agDet = await launcher.detect({
    ...app({ template: { adapter: 'electron-launch', detect: { kind: 'executable', names: ['Antigravity.exe'] }, launch: { kind: 'exec', argv: ['Antigravity.exe'], env: {} } } }),
    id: 'antigravity',
  });
  assert.equal(agDet.status, 'installed');
  assert.equal(agDet.path, antigravityExe);

  assert.equal(execCalls.filter(c => /powershell|pwsh/i.test(c.cmd)).length, 0);
  assert.equal(spawnCalls.filter(c => /powershell|pwsh/i.test(c.cmd)).length, 0);
});

