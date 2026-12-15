import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_PROXY,
  WINDOWS_X64_SING_BOX_FILES,
  assertLocalProxyPort,
  ensureVerifiedWindowsSingBoxRuntime,
  resolveControlBase,
  resolvePortalUrl,
  resolveSingBoxBinary,
} from './runtime-contract.mjs';

test('Noya local data plane is fixed to loopback 17899 and never 7890 or legacy 7899', () => {
  assert.deepEqual(LOCAL_PROXY, { host: '127.0.0.1', port: 17899, http: 'http://127.0.0.1:17899', socks5: 'socks5://127.0.0.1:17899' });
  assert.equal(assertLocalProxyPort(), 17899);
  assert.throws(() => assertLocalProxyPort(7890), /17899/);
  assert.throws(() => assertLocalProxyPort(7899), /17899/);
});

test('control plane is separate from the local proxy and production requires HTTPS', () => {
  assert.equal(resolveControlBase('https://control.example.test/api/v1/'), 'https://control.example.test/api/v1');
  assert.equal(resolveControlBase('http://127.0.0.1:4174', { production: false }), 'http://127.0.0.1:4174');
  assert.throws(() => resolveControlBase('http://control.example.test', { production: true }), /HTTPS/);
  assert.equal(resolveControlBase('https://noyapi.cn/control', { production: true }), 'https://noyapi.cn/control');
  assert.equal(resolveControlBase('https://dingtu.noyapi.cn', { production: true }), 'https://dingtu.noyapi.cn');
  assert.throws(() => resolveControlBase('https://control.example.test', { production: true }), /trusted/);
  assert.throws(() => resolveControlBase('http://user:pass@control.example.test'), /allowed/);
});

test('portal URL is constrained to the assistant route and trusted origins', () => {
  assert.equal(resolvePortalUrl('http://127.0.0.1:4174/assistant/'), 'http://127.0.0.1:4174/assistant/');
  assert.equal(resolvePortalUrl('https://noyapi.cn/assistant/', { production: true }), 'https://noyapi.cn/assistant/');
  assert.equal(resolvePortalUrl('https://dingtu.noyapi.cn/assistant/', { production: true }), 'https://dingtu.noyapi.cn/assistant/');
  for (const value of ['https://evil.example/assistant/', 'https://noyapi.cn/other/', 'https://noyapi.cn/assistant/?token=secret', 'https://user:pass@noyapi.cn/assistant/', 'file:///C:/secret/assistant/']) {
    assert.throws(() => resolvePortalUrl(value, { production: true }));
  }
  assert.throws(() => resolvePortalUrl('https://noyapi.cn/assistant/', { production: false }));
});

test('sing-box binary resolver maps exact desktop targets and fails closed on missing non-Windows runtimes', () => {
  assert.equal(resolveSingBoxBinary({ runtimeDir: 'D:\\runtime\\sing-box', platform: 'win32', arch: 'x64' }), 'D:\\runtime\\sing-box\\win32-x64\\sing-box.exe');
  assert.equal(resolveSingBoxBinary({ runtimeDir: '/opt/noya/sing-box', platform: 'darwin', arch: 'arm64' }), '/opt/noya/sing-box/darwin-arm64/sing-box');
  assert.equal(resolveSingBoxBinary({ runtimeDir: '/opt/noya/sing-box', platform: 'darwin', arch: 'x64' }), '/opt/noya/sing-box/darwin-x64/sing-box');
  assert.equal(resolveSingBoxBinary({ runtimeDir: '/opt/noya/sing-box', platform: 'linux', arch: 'x64' }), '/opt/noya/sing-box/linux-x64/sing-box');
  assert.equal(resolveSingBoxBinary({ runtimeDir: '/opt/noya/sing-box', platform: 'linux', arch: 'arm64' }), '/opt/noya/sing-box/linux-arm64/sing-box');
  assert.equal(resolveSingBoxBinary({ runtimeDir: '/opt/noya/sing-box', platform: 'freebsd', arch: 'x64' }), '');
  assert.equal(resolveSingBoxBinary({ runtimeDir: 'D:\\runtime\\sing-box', platform: 'win32', arch: 'ia32' }), '');

  const repoRuntimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'sing-box');
  assert.equal(existsSync(resolveSingBoxBinary({ runtimeDir: repoRuntimeDir, platform: 'win32', arch: 'x64' })), true);
  assert.equal(existsSync(resolveSingBoxBinary({ runtimeDir: repoRuntimeDir, platform: 'darwin', arch: 'arm64' })), false);
  assert.equal(existsSync(resolveSingBoxBinary({ runtimeDir: repoRuntimeDir, platform: 'linux', arch: 'x64' })), false);
});

test('v0.2.7 ensureVerifiedWindowsSingBoxRuntime persists win32-x64 runtime, survives bundled deletion, and self-heals tampered files', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sourceSubdir = path.join(repoRoot, 'runtime', 'sing-box', 'win32-x64');
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'dingtu-win-runtime-'));
  try {
    const bundledDir = path.join(tmpRoot, 'bundled');
    const bundledSubdir = path.join(bundledDir, 'win32-x64');
    const persistentDir = path.join(tmpRoot, 'persistent');
    const persistentSubdir = path.join(persistentDir, 'win32-x64');
    mkdirSync(bundledSubdir, { recursive: true });
    for (const spec of WINDOWS_X64_SING_BOX_FILES) {
      copyFileSync(path.join(sourceSubdir, spec.name), path.join(bundledSubdir, spec.name));
    }

    // 1. Releases sing-box.exe + libcronet.dll from bundledDir -> persistentDir
    const first = ensureVerifiedWindowsSingBoxRuntime({
      bundledRuntimeDir: bundledDir,
      persistentRuntimeDir: persistentDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(first.ok, true);
    assert.equal(first.source, 'persistent');
    assert.equal(first.binaryPath, path.win32.join(persistentDir, 'win32-x64', 'sing-box.exe'));
    assert.deepEqual([...first.repairedFiles].sort(), ['libcronet.dll', 'sing-box.exe']);

    // 2. Deleting bundledDir simulates temp cleanup; persistent runtime still resolves cleanly
    rmSync(bundledDir, { recursive: true, force: true });
    const afterBundledGone = ensureVerifiedWindowsSingBoxRuntime({
      bundledRuntimeDir: bundledDir,
      persistentRuntimeDir: persistentDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(afterBundledGone.ok, true);
    assert.equal(afterBundledGone.source, 'persistent');
    assert.equal(afterBundledGone.repairedFiles.length, 0);

    // 3. Re-seed bundledDir, corrupt both persistent files (same size for sing-box.exe & truncated for libcronet.dll) -> SHA-256 detects & heals
    mkdirSync(bundledSubdir, { recursive: true });
    for (const spec of WINDOWS_X64_SING_BOX_FILES) {
      copyFileSync(path.join(sourceSubdir, spec.name), path.join(bundledSubdir, spec.name));
    }
    const exeDest = path.join(persistentSubdir, 'sing-box.exe');
    const dllDest = path.join(persistentSubdir, 'libcronet.dll');
    const corruptedExe = readFileSync(exeDest);
    corruptedExe[0] = corruptedExe[0] ^ 0xff;
    writeFileSync(exeDest, corruptedExe);
    writeFileSync(dllDest, Buffer.from('corrupt-dll'));

    const healed = ensureVerifiedWindowsSingBoxRuntime({
      bundledRuntimeDir: bundledDir,
      persistentRuntimeDir: persistentDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(healed.ok, true);
    assert.equal(healed.source, 'persistent');
    assert.deepEqual([...healed.repairedFiles].sort(), ['libcronet.dll', 'sing-box.exe']);
    for (const spec of WINDOWS_X64_SING_BOX_FILES) {
      const actualHash = createHash('sha256').update(readFileSync(path.join(persistentSubdir, spec.name))).digest('hex');
      assert.equal(actualHash, spec.sha256);
    }

    // 4. Non-win32:x64 platforms stay completely untouched on bundled path
    const mac = ensureVerifiedWindowsSingBoxRuntime({
      bundledRuntimeDir: '/Applications/Dingtu.app/Contents/Resources/sing-box',
      persistentRuntimeDir: persistentDir,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(mac.ok, true);
    assert.equal(mac.source, 'bundled');
    assert.equal(mac.binaryPath, '/Applications/Dingtu.app/Contents/Resources/sing-box/darwin-arm64/sing-box');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.2.7 static TS2304 gate: all shipped electron/*.mjs modules have zero undeclared identifiers', () => {
  const electronDir = path.dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
  const shippedMjs = pkg.build.files
    .filter(name => name.endsWith('.mjs'))
    .map(name => path.join(electronDir, name));
  assert.ok(shippedMjs.length >= 20, 'expected full list of shipped electron/*.mjs modules');

  const tsCandidate = path.resolve(electronDir, '..', '..', '..', 'ops-integration', 'node_modules', 'typescript', 'lib', 'typescript.js');
  assert.equal(existsSync(tsCandidate), true, `TypeScript compiler missing at ${tsCandidate}`);
  const require = createRequire(import.meta.url);
  const ts = require(tsCandidate);
  const program = ts.createProgram(shippedMjs, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    skipLibCheck: true,
  });
  const ts2304 = ts.getSemanticDiagnostics
    ? shippedMjs.flatMap(file => {
        const sf = program.getSourceFile(file);
        return sf ? program.getSemanticDiagnostics(sf).filter(d => d.code === 2304) : [];
      })
    : program.getSemanticDiagnostics().filter(d => d.code === 2304);
  const formatted = ts2304.map(d => {
    const loc = d.file && Number.isInteger(d.start)
      ? d.file.getLineAndCharacterOfPosition(d.start)
      : { line: 0, character: 0 };
    return `${path.basename(d.file?.fileName || 'unknown')}:${loc.line + 1}:${loc.character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  });
  assert.deepEqual(formatted, [], `Undeclared identifier(s) TS2304 found in shipped electron modules:\n${formatted.join('\n')}`);
});
