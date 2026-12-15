import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_WINDOWS_TARGET,
  ANTIGRAVITY_WINDOWS_USERNAME,
  buildAntigravityCredentialJson,
  buildWindowsCSharpPowerShellScript,
  buildWindowsPowerShellScript,
  defaultExecWindowsCredential,
  parseAntigravityCredentialJson,
  readAntigravityCredential,
  writeAntigravityCredential,
} from './antigravity-credential-helper.mjs';

test('antigravity credential helper enforces allowlist target and 2560-byte cap and syncs Windows cred + fallback files', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-ag-cred-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });

    let storedCred = null;
    const mockExec = async req => {
      assert.equal(req.target, ANTIGRAVITY_WINDOWS_TARGET);
      if (req.operation === 'write') {
        assert.equal(req.userName, ANTIGRAVITY_WINDOWS_USERNAME);
        const decoded = Buffer.from(req.valueB64, 'base64').toString('utf8');
        assert.ok(Buffer.byteLength(decoded, 'utf8') <= 2560);
        storedCred = decoded;
        return { ok: true };
      }
      if (req.operation === 'read') {
        if (!storedCred) return { ok: true, found: false, valueB64: null };
        return { ok: true, found: true, valueB64: Buffer.from(storedCred, 'utf8').toString('base64') };
      }
      throw new Error('Unexpected op');
    };

    const writeRes = await writeAntigravityCredential({
      accessToken: 'ya29.test-access-token',
      refreshToken: '1//0test-refresh-token',
      idToken: `hdr.${Buffer.from(JSON.stringify({ email: 'ag@example.com' })).toString('base64url')}.sig`,
      expiry: '2026-12-01T00:00:00.000Z',
      email: 'ag@example.com',
      accountId: 'ag-1',
      syncCli: true,
    }, {
      platform: 'win32',
      homeDir,
      execWindowsCred: mockExec,
      now: () => 1795324000000,
    });

    assert.equal(writeRes.ok, true);
    assert.deepEqual(writeRes.writtenTargets, ['windows-credential', 'fallback-file', 'cli-file', 'active-account']);
    assert.equal(JSON.parse(storedCred).id_token_email, 'ag@example.com');

    const fallbackPath = path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token');
    const cliPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const activePath = path.join(homeDir, '.gemini', 'antigravity', 'active-account.json');
    assert.equal(existsSync(fallbackPath), true);
    assert.equal(existsSync(cliPath), true);
    assert.equal(existsSync(activePath), true);
    assert.equal(JSON.parse(readFileSync(activePath, 'utf8')).accountId, 'ag-1');
    assert.equal(JSON.parse(readFileSync(activePath, 'utf8')).email, 'ag@example.com');

    const readBack = await readAntigravityCredential({
      platform: 'win32',
      homeDir,
      appDataDir,
      execWindowsCred: mockExec,
    });
    assert.equal(readBack.found, true);
    assert.equal(readBack.source, 'windows-credential');
    assert.equal(readBack.refreshToken, '1//0test-refresh-token');
    assert.equal(readBack.email, 'ag@example.com');

    // Credential-embedded id_token_email overrides mismatched active-account.json hint
    storedCred = JSON.stringify({
      token: {
        access_token: 'ya29.wincred',
        refresh_token: '1//0wincred-refresh',
        token_type: 'Bearer',
        expiry: '2026-12-01T00:00:00.000Z',
      },
      id_token_email: 'real-cred@example.com',
    });
    writeFileSync(activePath, JSON.stringify({ accountId: 'other', email: 'stale-hint@example.com' }), 'utf8');
    const overrideRead = await readAntigravityCredential({ platform: 'win32', homeDir, appDataDir, execWindowsCred: mockExec });
    assert.equal(overrideRead.email, 'real-cred@example.com');
    assert.equal(overrideRead.activeHintEmail, 'stale-hint@example.com');

    // app_storage.json provides fallback hint when active-account.json & id_token_email are absent
    storedCred = buildAntigravityCredentialJson({ accessToken: 'tok-app', refreshToken: '1//0app' });
    rmSync(activePath, { force: true });
    mkdirSync(path.join(appDataDir, 'Antigravity'), { recursive: true });
    writeFileSync(path.join(appDataDir, 'Antigravity', 'app_storage.json'), JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'app-storage@example.com',
    }), 'utf8');
    const storageHintRead = await readAntigravityCredential({ platform: 'win32', homeDir, appDataDir, execWindowsCred: mockExec });
    assert.equal(storageHintRead.email, 'app-storage@example.com');
    assert.equal(storageHintRead.activeHintEmail, 'app-storage@example.com');

    // writeAntigravityCredential updates only agy.onboarding.lastLoginUsername in existing app_storage.json
    const appStoragePath = path.join(appDataDir, 'Antigravity', 'app_storage.json');
    writeFileSync(appStoragePath, JSON.stringify({
      hubSurfaceBackgroundColor: '#FFFFFF',
      'agy.onboarding.lastLoginUsername': 'old-stale@example.com',
      projectsOrder: '["p1"]',
    }, null, 2), 'utf8');
    const syncStorageWrite = await writeAntigravityCredential({
      accessToken: 'ya29.next-token',
      refreshToken: '1//0next-refresh',
      email: 'next-ag@example.com',
      accountId: 'ag-2',
    }, {
      platform: 'win32',
      homeDir,
      appDataDir,
      execWindowsCred: mockExec,
      now: () => 1795325000000,
    });
    assert.equal(syncStorageWrite.ok, true);
    assert.ok(syncStorageWrite.writtenTargets.includes('app-storage'));
    const syncedStorage = JSON.parse(readFileSync(appStoragePath, 'utf8'));
    assert.equal(syncedStorage['agy.onboarding.lastLoginUsername'], 'next-ag@example.com');
    assert.equal(syncedStorage.hubSurfaceBackgroundColor, '#FFFFFF');
    assert.equal(syncedStorage.projectsOrder, '["p1"]');

    // Static PowerShell script uses stdin JSON + pure in-memory Reflection.Emit (no Add-Type/csc.exe)
    const psScript = buildWindowsPowerShellScript();
    assert.match(psScript, /\[Console\]::In\.ReadToEnd\(\)/);
    assert.doesNotMatch(psScript, /valueB64'\s*\)/);
    assert.doesNotMatch(psScript, /Add-Type|Language\s+CSharp/i);
    assert.match(psScript, /DefineDynamicAssembly/);
    assert.match(psScript, /CredReadW/);
    assert.match(psScript, /CredWriteW/);
    assert.match(psScript, /CredFree/);

    // Enforce 2560-byte cap and map Win32 store capacity error (ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY) to Chinese error
    await assert.rejects(
      () => writeAntigravityCredential({
        accessToken: 'a'.repeat(2600),
        refreshToken: '1//0test-refresh',
      }, { platform: 'win32', homeDir, execWindowsCred: mockExec }),
      { code: 'ANTIGRAVITY_CREDENTIAL_TOO_LARGE' },
    );
    await assert.rejects(
      () => writeAntigravityCredential({
        accessToken: 'ya29.ok',
        refreshToken: '1//0ok',
        email: 'cap@example.com',
      }, {
        platform: 'win32',
        homeDir,
        execWindowsCred: async () => {
          throw Object.assign(new Error('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'), { code: 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY' });
        },
      }),
      err => err?.code === 'ANTIGRAVITY_CREDENTIAL_TOO_LARGE' && /Windows 凭据管理器上限/.test(err?.message || ''),
    );

    // Parses go-keyring-base64 wrapped secret cleanly
    const rawJson = buildAntigravityCredentialJson({ accessToken: 'tok', refreshToken: '1//0ref', email: 'wrapped@example.com' });
    const wrapped = `go-keyring-base64:${Buffer.from(rawJson, 'utf8').toString('base64')}`;
    const parsedWrapped = parseAntigravityCredentialJson(wrapped);
    assert.equal(parsedWrapped.refreshToken, '1//0ref');
    assert.equal(parsedWrapped.idTokenEmail, 'wrapped@example.com');

    // Falls back cleanly when Windows cred store is empty
    storedCred = null;
    writeFileSync(fallbackPath, rawJson, 'utf8');
    const fallbackRead = await readAntigravityCredential({ platform: 'win32', homeDir, appDataDir, execWindowsCred: mockExec });
    assert.equal(fallbackRead.found, true);
    assert.equal(fallbackRead.source, 'fallback-file');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('antigravity Windows cred helper preserves IL GetLastWin32Error, falls back to C# on AMSI/CLM, compacts oversized id_token on Win32 Error 8, and verifies Win32 codes read-only', async () => {
  const ps1 = buildWindowsPowerShellScript();
  const ps2 = buildWindowsCSharpPowerShellScript();
  assert.match(ps1, /ReadWithErr/);
  assert.match(ps1, /WriteWithErr/);
  assert.doesNotMatch(ps1, /Add-Type|Language\s+CSharp/i);
  assert.match(ps2, /Add-Type -TypeDefinition/);

  // 1. Oversized id_token drops id_token BEFORE id_token_email
  const oversizedJson = buildAntigravityCredentialJson({
    accessToken: 'ya29.short',
    refreshToken: '1//0short',
    idToken: `hdr.${'x'.repeat(2500)}.sig`,
    email: 'compact@example.com',
  });
  const parsedCompact = JSON.parse(oversizedJson);
  assert.equal(parsedCompact.id_token, undefined);
  assert.equal(parsedCompact.id_token_email, 'compact@example.com');
  assert.ok(Buffer.byteLength(oversizedJson, 'utf8') <= 2560);

  // 2. Win32 Error 8 (ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY) triggers one compact retry dropping id_token while keeping disk & cred in sync
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-ag-retry-'));
  try {
    const homeDir = path.join(tmp, 'home');
    mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    const writePayloads = [];
    const capRes = await writeAntigravityCredential({
      accessToken: 'ya29.retry-access',
      refreshToken: '1//0retry-refresh',
      idToken: `hdr.${'y'.repeat(1600)}.sig`,
      email: 'retry-ag@example.com',
      accountId: 'ag-retry',
    }, {
      platform: 'win32',
      homeDir,
      execWindowsCred: async req => {
        const decoded = JSON.parse(Buffer.from(req.valueB64, 'base64').toString('utf8'));
        writePayloads.push(decoded);
        if (decoded.id_token) {
          throw Object.assign(new Error('ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY'), {
            code: 'ANTIGRAVITY_WINDOWS_CREDENTIAL_STORE_CAPACITY',
            details: { engine: 'reflection_emit', stage: 'write', reason: 'CAPACITY', win32Code: 8 },
          });
        }
        return { ok: true };
      },
      now: () => 1795326000000,
    });
    assert.equal(capRes.ok, true);
    assert.equal(writePayloads.length, 2);
    assert.ok(writePayloads[0].id_token);
    assert.equal(writePayloads[1].id_token, undefined);
    assert.equal(writePayloads[1].id_token_email, 'retry-ag@example.com');
    const diskFallback = JSON.parse(readFileSync(path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token'), 'utf8'));
    assert.equal(diskFallback.id_token, undefined);
    assert.equal(diskFallback.id_token_email, 'retry-ag@example.com');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Engine 1 AMSI/CLM block falls back to Engine 2 C# Add-Type and succeeds
  const enginesTried = [];
  const fakeSpawnAmsiFallback = (_exe, args) => {
    const enc = args[args.indexOf('-EncodedCommand') + 1];
    const decoded = Buffer.from(enc, 'base64').toString('utf16le');
    const isCs = /Add-Type/.test(decoded);
    enginesTried.push(isCs ? 'csharp_add_type' : 'reflection_emit');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} });
    setImmediate(() => {
      if (!isCs) {
        child.stderr.emit('data', Buffer.from('This script contains malicious content and has been blocked by your antivirus software.'));
        child.emit('close', 1);
      } else {
        child.stdout.emit('data', Buffer.from('{"ok":true}'));
        child.emit('close', 0);
      }
    });
    return child;
  };
  const fallbackOk = await defaultExecWindowsCredential(
    { operation: 'write', target: ANTIGRAVITY_WINDOWS_TARGET, userName: ANTIGRAVITY_WINDOWS_USERNAME, valueB64: Buffer.from('x').toString('base64') },
    5000,
    { spawnImpl: fakeSpawnAmsiFallback, psExecutable: 'powershell.exe' },
  );
  assert.equal(fallbackOk.ok, true);
  assert.deepEqual(enginesTried, ['reflection_emit', 'csharp_add_type']);

  // 4. Concrete Win32 error (e.g. win32Code 5 ACCESS_DENIED) preserves sanitized details and does NOT mask with Engine 2 retry
  let spawnCount = 0;
  const fakeSpawnWin32 = () => {
    spawnCount += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('{"ok":false,"stage":"write","reason":"WIN32_ERROR","nativeCode":5}'));
      child.emit('close', 1);
    });
    return child;
  };
  await assert.rejects(
    () => defaultExecWindowsCredential(
      { operation: 'write', target: ANTIGRAVITY_WINDOWS_TARGET, userName: ANTIGRAVITY_WINDOWS_USERNAME, valueB64: Buffer.from('x').toString('base64') },
      5000,
      { spawnImpl: fakeSpawnWin32, psExecutable: 'powershell.exe' },
    ),
    err => err?.code === 'CREDENTIAL_WRITE_FAILED' && err?.details?.win32Code === 5 && err?.details?.engine === 'reflection_emit',
  );
  assert.equal(spawnCount, 1);

  // 5. Real Windows read-only PowerShell verification of exact IL GetLastWin32Error codes (1168 / 87)
  if (process.platform === 'win32') {
    const beforeRequest = ps1.slice(0, ps1.indexOf("$script:stage = 'request'"));
    const readOnlyPs = `${beforeRequest}
$ptrProbe = [IntPtr]::Zero
$rProbe = $DingtuNative::ReadWithErr('dingtu:nonexistent-probe-readonly-99999', [ref]$ptrProbe)
$wProbe = $DingtuNative::WriteWithErr([IntPtr]::Zero)
[Console]::Out.Write((@{ ok = $true; rErr = $rProbe; wErr = $wProbe } | ConvertTo-Json -Compress))
} catch { exit 1 }`;
    const enc = Buffer.from(readOnlyPs, 'utf16le').toString('base64');
    const out = await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.trim());
      });
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rErr, 1168);
    assert.equal(parsed.wErr, 87);
  }

  // 6. Write-WinCredUtf8 initializes all 5 pointers to [IntPtr]::Zero before try and guards all frees in finally (and C# guards blob)
  for (const ptrName of ['structPtr', 'targetPtr', 'commentPtr', 'userPtr', 'blobPtr']) {
    assert.match(ps1, new RegExp(`\\$${ptrName} = \\[IntPtr\\]::Zero`));
    assert.match(ps1, new RegExp(`if \\(\\$${ptrName} -ne \\[IntPtr\\]::Zero\\)`));
  }
  const csScript = buildWindowsCSharpPowerShellScript();
  assert.match(csScript, /IntPtr blob = IntPtr\.Zero;/);
  assert.match(csScript, /if \(blob != IntPtr\.Zero\)/);

  // 7. writeAntigravityCredential falls back to compact omitIdToken on Win32 87 & 1783 in addition to Win32 8
  const tmpRetry = mkdtempSync(path.join(os.tmpdir(), 'dingtu-ag-retry87-'));
  try {
    for (const nativeCode of [87, 1783]) {
      const writesSeen = [];
      await writeAntigravityCredential(
        {
          accessToken: 'ya29.access',
          refreshToken: '1//0g_refresh',
          idToken: 'eyJ.id_token_payload_12345',
          expiry: '2026-12-03T12:00:00Z',
          email: 'retry@example.com',
        },
        {
          platform: 'win32',
          homeDir: tmpRetry,
          appDataDir: tmpRetry,
          execWindowsCred: async req => {
            if (req.operation !== 'write') return { ok: true, found: false };
            const parsedVal = JSON.parse(Buffer.from(req.valueB64, 'base64').toString('utf8'));
            writesSeen.push(parsedVal);
            if (writesSeen.length === 1) {
              return { ok: false, errorCode: 'CREDENTIAL_WRITE_FAILED', details: { win32Code: nativeCode, nativeCode } };
            }
            return { ok: true };
          },
        },
      );
      assert.equal(writesSeen.length, 2, `Win32 ${nativeCode} must trigger single-shot omitIdToken retry`);
      assert.equal(Object.hasOwn(writesSeen[0], 'id_token'), true);
      assert.equal(Object.hasOwn(writesSeen[1], 'id_token'), false);
    }

    // 8. writeAntigravityCredential retries once after 200ms (overridden here to 5ms) on transient Windows cred contention
    let transientAttempts = 0;
    await writeAntigravityCredential(
      {
        accessToken: 'ya29.retry',
        refreshToken: '1//0g_retry',
        idToken: 'eyJ.id_token_retry',
        expiry: '2026-12-03T12:00:00Z',
        email: 'transient@example.com',
      },
      {
        platform: 'win32',
        homeDir: tmpRetry,
        appDataDir: tmpRetry,
        retryDelayMs: 5,
        execWindowsCred: async req => {
          if (req.operation !== 'write') return { ok: true, found: false };
          transientAttempts += 1;
          if (transientAttempts === 1) {
            return { ok: false, errorCode: 'CREDENTIAL_WRITE_FAILED', details: { win32Code: 5, nativeCode: 5 } };
          }
          return { ok: true };
        },
      },
    );
    assert.equal(transientAttempts, 2);

    await assert.rejects(
      () => writeAntigravityCredential(
        {
          accessToken: 'ya29.fail',
          refreshToken: '1//0g_fail',
          expiry: '2026-12-03T12:00:00Z',
          email: 'fail@example.com',
        },
        {
          platform: 'win32',
          homeDir: tmpRetry,
          appDataDir: tmpRetry,
          retryDelayMs: 1,
          execWindowsCred: async () => {
            throw new Error('wincred locked');
          },
        },
      ),
      err => err?.code === 'CREDENTIAL_WRITE_FAILED',
    );
  } finally {
    rmSync(tmpRetry, { recursive: true, force: true });
  }
});
