import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWinHelperPath } from './win-helper-path.mjs';

const electronDir = path.dirname(fileURLToPath(import.meta.url));

const REDLINE_RULES = [
  { id: 'PS_ENCODED_COMMAND', regex: /-EncodedCommand\b/i },
  { id: 'PS_EXECUTION_POLICY_BYPASS', regex: /-ExecutionPolicy\s+Bypass\b/i },
  { id: 'REFLECTION_EMIT_ASM', regex: /\bDefineDynamicAssembly\b/ },
  { id: 'PS_ADD_TYPE', regex: /\bAdd-Type\b/i },
  { id: 'RUNTIME_CSC_EXE', regex: /\bcsc\.exe\b/i },
  { id: 'CREATE_SUSPENDED_FLAG', regex: /\bCREATE_SUSPENDED\b/ },
  { id: 'RESUME_THREAD_API', regex: /\bResumeThread\b/ },
  { id: 'PROCESS_ALL_ACCESS_MASK', regex: /0x1F0FFF/i },
];

test('v1.66 §54.1 static gate: zero Defender redlines in all runtime electron/*.mjs modules', () => {
  const runtimeFiles = readdirSync(electronDir)
    .filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.endsWith('.browser.mjs'))
    .sort();
  assert.ok(runtimeFiles.length > 20, 'expected runtime electron/*.mjs files to scan');

  const violations = [];
  for (const fileName of runtimeFiles) {
    const content = readFileSync(path.join(electronDir, fileName), 'utf8');
    for (const rule of REDLINE_RULES) {
      if (rule.regex.test(content)) {
        violations.push(`${fileName}:${rule.id}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Defender redlines detected in runtime modules: ${violations.join(', ')}`);
});

test('v1.66 §54.2 open-source helper C# has zero forbidden/commercial primitives and matches 0.3.2.0 metadata', () => {
  const csPath = path.join(electronDir, 'native', 'DingtuWinHelper.cs');
  assert.equal(existsSync(csPath), true, 'DingtuWinHelper.cs must exist');
  const csSrc = readFileSync(csPath, 'utf8');
  assert.match(csSrc, /\[assembly: AssemblyTitle\("Dingtu Windows Helper"\)\]/);
  assert.match(csSrc, /\[assembly: AssemblyProduct\("定途 \(Dingtu\)"\)\]/);
  assert.match(csSrc, /\[assembly: AssemblyVersion\("0\.3\.2\.0"\)\]/);
  assert.match(csSrc, /\[assembly: AssemblyFileVersion\("0\.3\.2\.0"\)\]/);
  assert.doesNotMatch(csSrc, /\bCREATE_SUSPENDED\b|\bResumeThread\b|0x1F0FFF|\bDefineDynamicAssembly\b/);
  assert.doesNotMatch(csSrc, /strong_tun|dingtu-tun0|RunTunCleanup|RunRelaunchElevated|CreateJobObjectW|\brunas\b/i);
});

test('v1.66 §54.2 real dingtu-win-helper.exe smoke tests on win32 (proc-ticks, probe-app, wincred whitelist)', async () => {
  const helperExe = resolveWinHelperPath({ platform: process.platform });
  if (process.platform !== 'win32' || !helperExe) {
    assert.equal(process.platform !== 'win32' || helperExe === null, true);
    return;
  }
  assert.ok(helperExe && existsSync(helperExe));

  const ticksRes = await new Promise((resolve, reject) => {
    execFile(helperExe, ['proc-ticks', String(process.pid)], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(JSON.parse(String(stdout).trim()));
    });
  });
  assert.equal(ticksRes.ok, true);
  assert.equal(ticksRes.pid, process.pid);
  assert.match(String(ticksRes.startTicks), /^\d+$/);

  const probeRes = await new Promise((resolve, reject) => {
    const child = spawn(helperExe, ['probe-app'], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', c => { out += String(c); });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error(`probe-app exited ${code}`));
      else resolve(JSON.parse(out.trim()));
    });
    child.stdin.end(JSON.stringify({ rules: [{ image: 'nonexistent-dingtu-probe-xyz.exe' }], excludePids: [process.pid] }));
  });
  assert.equal(probeRes.count, 0);

  const credReject = await new Promise((resolve, reject) => {
    const child = spawn(helperExe, ['wincred'], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', c => { out += String(c); });
    child.once('error', reject);
    child.once('close', code => {
      resolve({ code, body: JSON.parse(out.trim()) });
    });
    child.stdin.end(JSON.stringify({ operation: 'read', target: 'evil:other-target' }));
  });
  assert.notEqual(credReject.code, 0);
  assert.equal(credReject.body.ok, false);
  assert.equal(credReject.body.reason, 'INVALID_TARGET');
});

test('Windows packaging enforces Chrome-style oneClick per-user setup.exe plus auxiliary portable.exe and preserves user appData on uninstall', () => {
  const pkg = JSON.parse(readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
  const targets = Array.isArray(pkg?.build?.win?.target) ? pkg.build.win.target : [];
  const nsisTarget = targets.find(t => (typeof t === 'string' ? t : t?.target) === 'nsis');
  const portableTarget = targets.find(t => (typeof t === 'string' ? t : t?.target) === 'portable');
  const nsis = pkg?.build?.nsis || {};
  const portable = pkg?.build?.portable || {};
  assert.equal(pkg.version, '0.3.2');
  assert.match(pkg?.scripts?.['pack:win:setup'] || '', /--win nsis portable --x64/);
  assert.ok(nsisTarget, 'build.win.target must include nsis');
  assert.ok(portableTarget, 'build.win.target must include portable');
  assert.equal(nsis.oneClick, true);
  assert.equal('allowToChangeInstallationDirectory' in nsis, false);
  assert.equal(nsis.perMachine, false);
  assert.equal(nsis.createDesktopShortcut, true);
  assert.equal(nsis.createStartMenuShortcut, true);
  assert.equal(nsis.deleteAppDataOnUninstall, false);
  assert.equal(nsis.shortcutName, '定途');
  assert.equal(nsis.artifactName, 'dingtu-desktop-${version}-win-${arch}-setup.${ext}');
  assert.equal(portable.artifactName, 'dingtu-desktop-${version}-win-${arch}-portable.${ext}');
});
