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
