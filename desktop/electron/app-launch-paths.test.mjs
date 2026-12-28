import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppLaunchPathStore, MANAGED_LOCAL_LAUNCH_APP_IDS } from './app-launch-paths.mjs';

test('app launch path store persists detected paths, prioritizes valid manual overrides, and recovers on missing file', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-paths-'));
  try {
    const storeFile = path.join(tmp, 'app-launch-paths.json');
    const exeAuto = path.join(tmp, 'Antigravity.exe');
    const exeManual = path.join(tmp, 'CustomAntigravity.exe');
    writeFileSync(exeAuto, 'MZ');
    writeFileSync(exeManual, 'MZ');

    const events = [];
    const store = createAppLaunchPathStore({
      filePath: storeFile,
      platform: 'win32',
      now: () => '2026-12-01T10:00:00.000Z',
      onChange: ev => events.push(ev),
    });

    assert.equal(store.hasInitialScan(), false);
    assert.ok(MANAGED_LOCAL_LAUNCH_APP_IDS.includes('antigravity'));
    assert.ok(MANAGED_LOCAL_LAUNCH_APP_IDS.includes('claude-code'));

    // Auto detected persists cleanly
    const det = store.setDetected('antigravity', { path: exeAuto, kind: 'exe' });
    assert.equal(det.source, 'detected');
    assert.equal(det.path, exeAuto);
    assert.equal(store.get('antigravity').path, exeAuto);
    assert.equal(events.at(-1)?.action, 'detected');

    // Manual override replaces detected AND cannot be overwritten by subsequent setDetected
    const man = store.setManual('antigravity', exeManual);
    assert.equal(man.source, 'manual');
    assert.equal(man.path, exeManual);
    assert.equal(events.at(-1)?.action, 'manual');

    const countBeforeNoop = events.length;
    const afterAuto = store.setDetected('antigravity', { path: exeAuto, kind: 'exe' });
    assert.equal(afterAuto.source, 'manual');
    assert.equal(afterAuto.path, exeManual);
    assert.equal(events.length, countBeforeNoop, 'ignored setDetected under manual override must not emit onChange');

    // clear emits onChange once
    assert.equal(store.clear('antigravity').cleared, true);
    assert.equal(events.at(-1)?.action, 'clear');
    assert.equal(store.clear('antigravity').cleared, false);
    store.setManual('antigravity', exeManual);

    // Invalid / non-exe manual paths fail closed
    assert.throws(() => store.setManual('antigravity', path.join(tmp, 'missing.exe')), { code: 'APP_LAUNCH_PATH_INVALID' });
    assert.throws(() => store.setManual('unknown-app', exeAuto), { code: 'APP_LAUNCH_PATH_UNSUPPORTED_APP' });

    // Reload from disk preserves manual override
    const reloaded = createAppLaunchPathStore({ filePath: storeFile, platform: 'win32' });
    assert.equal(reloaded.get('antigravity').path, exeManual);
    assert.equal(reloaded.get('antigravity').source, 'manual');

    // If manual file is deleted on disk, get() treats it as invalid so auto-scan can re-detect!
    rmSync(exeManual);
    assert.equal(reloaded.get('antigravity'), null);
    const reDetected = reloaded.setDetected('antigravity', { path: exeAuto, kind: 'exe' });
    assert.equal(reDetected.source, 'detected');
    assert.equal(reDetected.path, exeAuto);

    // Initial background scan runs once, marks scannedAt, and skips valid cached manual/detected apps
    const scannedApps = [];
    const scanRes = await reloaded.runInitialScan(
      [{ id: 'antigravity' }, { id: 'codex-cli' }],
      async adapter => {
        scannedApps.push(adapter.id);
        return { status: 'not-installed' };
      },
    );
    assert.equal(scanRes.scanned, true);
    assert.deepEqual(scannedApps, ['codex-cli']);
    assert.equal(reloaded.hasInitialScan(), true);
    assert.equal(existsSync(storeFile), true);

    // clear() removes entry cleanly
    const clr = reloaded.clear('antigravity');
    assert.equal(clr.cleared, true);
    assert.equal(reloaded.get('antigravity'), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('app launch path store invalidates stale WindowsApps appx path even when stable executionAlias still exists', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-appx-stale-'));
  try {
    const storeFile = path.join(tmp, 'app-launch-paths.json');
    const oldWinAppsExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120_x64__2p2nqsd0c76g0\\app\\Codex.exe';
    const newWinAppsExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1123_x64__2p2nqsd0c76g0\\app\\Codex.exe';
    const stableAlias = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\codex-desktop.exe';
    let currentExe = oldWinAppsExe;

    const store = createAppLaunchPathStore({
      filePath: storeFile,
      platform: 'win32',
      exists: p => p === currentExe || p === stableAlias,
      stat: () => ({ isFile: () => true, isDirectory: () => false }),
    });

    const saved = store.setDetected('codex-desktop', {
      path: oldWinAppsExe,
      kind: 'appx',
      aumid: 'OpenAI.Codex_2p2nqsd0c76g0!App',
      packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
      appId: 'App',
      executionAlias: stableAlias,
    });
    assert.equal(saved.path, oldWinAppsExe);
    assert.equal(store.get('codex-desktop')?.path, oldWinAppsExe);

    // Simulate Microsoft Store auto-upgrade replacing 26.1120 -> 26.1123 on disk while alias remains at fixed path
    currentExe = newWinAppsExe;
    assert.equal(store.get('codex-desktop'), null, 'stale WindowsApps versioned exe must invalidate cached appx entry');
    assert.equal(store.list().entries['codex-desktop']?.valid, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('app launch path store evicts poisoned detected shell wrapper / non-appx WindowsApps entries on load & get while keeping manual overrides', async () => {
  const { FORBIDDEN_DETECTED_SHELL_EXES, isForbiddenDetectedShellPath } = await import('./app-launch-paths.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-poison-'));
  try {
    const storeFile = path.join(tmp, 'app-launch-paths.json');
    const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const rawWinAppsExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';
    const validAntigravityExe = path.join(tmp, 'Antigravity.exe');
    const customCmdWrapper = path.join(tmp, 'CustomWrapper.cmd');
    writeFileSync(validAntigravityExe, 'MZ');
    writeFileSync(customCmdWrapper, '@echo off');

    assert.equal(isForbiddenDetectedShellPath(psExe), true);
    assert.equal(isForbiddenDetectedShellPath('D:\\cc\\cxapp.ps1'), true);
    assert.equal(isForbiddenDetectedShellPath(validAntigravityExe), false);

    // Seed poisoned detected entries + valid manual override + valid detected entry
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      scannedAt: '2026-12-12T18:09:23.788Z',
      entries: {
        'codex-desktop': {
          path: psExe,
          source: 'detected',
          kind: 'exe',
          updatedAt: '2026-12-12T18:09:23.788Z',
        },
        'claude-desktop': {
          path: 'C:\\Program Files\\WindowsApps\\Claude_1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe',
          source: 'detected',
          kind: 'exe',
          updatedAt: '2026-12-12T18:09:23.788Z',
        },
        antigravity: {
          path: validAntigravityExe,
          source: 'detected',
          kind: 'exe',
          updatedAt: '2026-12-12T18:09:23.788Z',
        },
        cursor: {
          path: customCmdWrapper,
          source: 'manual',
          kind: 'exe',
          updatedAt: '2026-12-12T18:09:23.788Z',
        },
      },
    }, null, 2));

    const store = createAppLaunchPathStore({
      filePath: storeFile,
      platform: 'win32',
      exists: p => [storeFile, psExe, rawWinAppsExe, validAntigravityExe, customCmdWrapper, 'C:\\Program Files\\WindowsApps\\Claude_1.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe'].includes(p),
      stat: () => ({ isFile: () => true, isDirectory: () => false }),
    });

    assert.equal(store.get('codex-desktop'), null, 'poisoned powershell.exe detected entry must be evicted');
    assert.equal(store.getRaw('codex-desktop'), null, 'evicted entry must also be purged from raw entries');
    assert.equal(store.get('claude-desktop'), null, 'raw WindowsApps exe without appx metadata must be evicted');
    assert.equal(store.get('antigravity')?.path, validAntigravityExe);
    assert.equal(store.get('cursor')?.path, customCmdWrapper, 'valid manual override must remain intact');

    // Disk file must have scrubbed the poisoned entries immediately during load()
    const scrubbedOnDisk = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.equal(scrubbedOnDisk.entries['codex-desktop'], undefined);
    assert.equal(scrubbedOnDisk.entries['claude-desktop'], undefined);
    assert.equal(scrubbedOnDisk.entries.antigravity?.path, validAntigravityExe);

    // setDetected rejects all FORBIDDEN_DETECTED_SHELL_EXES and non-appx WindowsApps paths
    for (const shellExe of FORBIDDEN_DETECTED_SHELL_EXES) {
      assert.equal(store.setDetected('codex-desktop', { path: `C:\\Windows\\System32\\${shellExe}`, kind: 'exe' }), null);
    }
    assert.equal(store.setDetected('codex-desktop', { path: rawWinAppsExe, kind: 'exe' }), null);

    // LocalAppData WindowsApps alias stored without kind='appx' and CLI .cmd wrappers are also poisoned for MSIX GUI apps
    const localAliasExe = 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0\\chatgpt-desktop.exe';
    const npmCodexCmd = 'C:\\Users\\Demo\\AppData\\Roaming\\npm\\codex.cmd';
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      entries: {
        'codex-desktop': { path: npmCodexCmd, source: 'detected', kind: 'exe', updatedAt: '2026-12-12T19:00:00Z' },
        'claude-desktop': { path: localAliasExe, source: 'detected', kind: 'exe', updatedAt: '2026-12-12T19:00:00Z' },
      },
    }, null, 2));
    const store2 = createAppLaunchPathStore({
      filePath: storeFile,
      platform: 'win32',
      exists: p => [storeFile, localAliasExe, npmCodexCmd].includes(p),
      stat: () => ({ isFile: () => true, isDirectory: () => false }),
    });
    assert.equal(store2.get('codex-desktop'), null, 'CLI .cmd wrapper must be evicted from MSIX desktop store');
    assert.equal(store2.get('claude-desktop'), null, 'WindowsApps alias with kind=exe must be evicted from MSIX desktop store');
    assert.equal(store2.setDetected('codex-desktop', { path: npmCodexCmd, kind: 'exe' }), null);
    assert.equal(store2.setDetected('codex-desktop', { path: localAliasExe, kind: 'exe' }), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
