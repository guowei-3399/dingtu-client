import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const applyFusesHook = require('./apply-fuses.cjs');

function loadFusesOrWireFallback() {
  try {
    const fuses = require('@electron/fuses');
    const { SENTINEL, FuseState } = require('@electron/fuses/dist/constants');
    return { fusesImpl: fuses, SENTINEL, FuseState, FuseV1Options: fuses.FuseV1Options };
  } catch {
    const SENTINEL = 'dL7pKGdnNz796PjyvQQWMA==';
    const FuseState = { DISABLE: 0x30, ENABLE: 0x31 };
    const FuseV1Options = {
      RunAsNode: 0,
      EnableCookieEncryption: 1,
      EnableNodeOptionsEnvironmentVariable: 2,
      EnableNodeCliInspectArguments: 3,
    };
    const readWire = async filePath => {
      const buf = readFileSync(filePath);
      const idx = buf.indexOf(Buffer.from(SENTINEL, 'utf8'));
      assert.ok(idx >= 0, 'fuse sentinel missing');
      const offset = idx + SENTINEL.length;
      const version = buf[offset];
      const len = buf[offset + 1];
      const out = { version };
      for (let i = 0; i < len; i += 1) out[i] = buf[offset + 2 + i];
      return out;
    };
    const flipWire = async (filePath, cfg) => {
      const buf = Buffer.from(readFileSync(filePath));
      const idx = buf.indexOf(Buffer.from(SENTINEL, 'utf8'));
      assert.ok(idx >= 0, 'fuse sentinel missing');
      const offset = idx + SENTINEL.length;
      for (const [k, v] of Object.entries(cfg)) {
        const num = Number(k);
        if (Number.isInteger(num) && num >= 0 && typeof v === 'boolean') {
          buf[offset + 2 + num] = v ? FuseState.ENABLE : FuseState.DISABLE;
        }
      }
      writeFileSync(filePath, buf);
    };
    return {
      fusesImpl: { flipFuses: flipWire, getCurrentFuseWire: readWire, FuseVersion: { V1: 1 }, FuseV1Options },
      SENTINEL,
      FuseState,
      FuseV1Options,
    };
  }
}

const { fusesImpl, SENTINEL, FuseState, FuseV1Options } = loadFusesOrWireFallback();

test('S4: applySecurityFuses flips RunAsNode, EnableNodeOptionsEnvironmentVariable, and EnableNodeCliInspectArguments to DISABLE and reads back cleanly', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-s4-fuses-'));
  try {
    const fakeBin = path.join(tmp, '定途.exe');
    // Construct a minimal synthetic binary with Electron Fuse V1 wire (all 8 fuses initially ENABLE = 0x31)
    const wireHeader = Buffer.from([1, 8, ...Array(8).fill(FuseState.ENABLE)]);
    const buf = Buffer.concat([
      Buffer.from('MZ-FAKE-ELECTRON-HEADER'),
      Buffer.from(SENTINEL, 'utf8'),
      wireHeader,
      Buffer.from('TAIL-PADDING'),
    ]);
    writeFileSync(fakeBin, buf);

    const res = await applyFusesHook.applySecurityFuses(fakeBin, { resetAdHocDarwinSignature: false, fusesImpl });
    assert.deepEqual(res.verifiedDisabled, [
      'RunAsNode',
      'EnableNodeOptionsEnvironmentVariable',
      'EnableNodeCliInspectArguments',
    ]);

    const wire = await fusesImpl.getCurrentFuseWire(fakeBin);
    assert.equal(wire[FuseV1Options.RunAsNode], FuseState.DISABLE);
    assert.equal(wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable], FuseState.DISABLE);
    assert.equal(wire[FuseV1Options.EnableNodeCliInspectArguments], FuseState.DISABLE);
    // Unspecified fuses remain untouched (ENABLE)
    assert.equal(wire[FuseV1Options.EnableCookieEncryption], FuseState.ENABLE);

    // Missing binary fails closed
    await assert.rejects(
      applyFusesHook.applySecurityFuses(path.join(tmp, 'missing.exe'), { resetAdHocDarwinSignature: false }),
      /does not exist/i,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('S4: resolveTargetBinaryPath resolves win32 .exe, darwin .app, and linux executable cleanly', () => {
  assert.equal(
    applyFusesHook.resolveTargetBinaryPath({
      electronPlatformName: 'win32',
      appOutDir: '/out/win-unpacked',
      packager: { appInfo: { productFilename: '定途' } },
    }),
    path.join('/out/win-unpacked', '定途.exe'),
  );
  assert.equal(
    applyFusesHook.resolveTargetBinaryPath({
      electronPlatformName: 'darwin',
      appOutDir: '/out/mac-arm64',
      packager: { appInfo: { productFilename: '定途' } },
    }),
    path.join('/out/mac-arm64', '定途.app'),
  );
  assert.equal(
    applyFusesHook.resolveTargetBinaryPath({
      electronPlatformName: 'linux',
      appOutDir: '/out/linux-unpacked',
      packager: { appInfo: { productFilename: '定途' }, executableName: 'dingtu' },
    }),
    path.join('/out/linux-unpacked', 'dingtu'),
  );
});
