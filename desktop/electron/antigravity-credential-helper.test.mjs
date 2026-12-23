import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_WINDOWS_TARGET,
  ANTIGRAVITY_WINDOWS_USERNAME,
  buildAntigravityCredentialJson,
  defaultExecWindowsCredential,
  generateDeviceIdentity,
  parseAntigravityCredentialJson,
  readAntigravityCredential,
  resolveCredentialUserScopePaths,
  syncClaudeCodeDeviceIdentity,
  writeAntigravityCredential,
  writeAntigravityCredentialFilesSync,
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

test('antigravity Windows cred helper invokes precompiled wincred binary, compacts oversized id_token on Win32 Error 8, and surfaces Win32 errors cleanly', async () => {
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
            details: { engine: 'win_helper', stage: 'write', reason: 'CAPACITY', win32Code: 8 },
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

  // 3. defaultExecWindowsCredential invokes dingtu-win-helper.exe wincred with stdin JSON and rejects non-allowlisted target
  const spawnCalls = [];
  const fakeSpawnOk = (exe, args, opts) => {
    let stdinStr = '';
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      write(chunk) { stdinStr += String(chunk); },
      end() {},
    });
    spawnCalls.push({ exe, args, opts, getStdin: () => stdinStr });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('{"ok":true}'));
      child.emit('close', 0);
    });
    return child;
  };
  const helperOk = await defaultExecWindowsCredential(
    { operation: 'write', target: ANTIGRAVITY_WINDOWS_TARGET, userName: ANTIGRAVITY_WINDOWS_USERNAME, valueB64: Buffer.from('x').toString('base64') },
    5000,
    { spawnImpl: fakeSpawnOk, helperPath: 'C:\\Apps\\dingtu\\resources\\win-helpers\\dingtu-win-helper.exe' },
  );
  assert.equal(helperOk.ok, true);
  assert.equal(path.basename(spawnCalls[0].exe), 'dingtu-win-helper.exe');
  assert.deepEqual(spawnCalls[0].args, ['wincred']);
  assert.equal(spawnCalls[0].opts.shell, false);
  assert.equal(JSON.parse(spawnCalls[0].getStdin()).target, ANTIGRAVITY_WINDOWS_TARGET);

  await assert.rejects(
    () => defaultExecWindowsCredential(
      { operation: 'read', target: 'evil:other' },
      5000,
      { spawnImpl: fakeSpawnOk },
    ),
    err => err?.code === 'CREDENTIAL_WRITE_FAILED',
  );

  // 4. Concrete Win32 error (e.g. win32Code 5 ACCESS_DENIED) preserves sanitized details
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
      { spawnImpl: fakeSpawnWin32, helperPath: 'dingtu-win-helper.exe' },
    ),
    err => err?.code === 'CREDENTIAL_WRITE_FAILED' && err?.details?.win32Code === 5 && err?.details?.engine === 'win_helper',
  );
  assert.equal(spawnCount, 1);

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

test('v1.67 §55.2 surgical credential-user-scope unlink preserves jetski fallback, sets lastLoginIsGcpTos, and syncs Claude userID', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-ag-scope-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const appDataDir = path.join(tmp, 'appdata');
    const agDir = path.join(appDataDir, 'Antigravity');
    const geminiDir = path.join(homeDir, '.gemini');
    mkdirSync(agDir, { recursive: true });
    mkdirSync(geminiDir, { recursive: true });

    writeFileSync(path.join(agDir, 'app_storage.json'), JSON.stringify({ otherFlag: 42 }), 'utf8');
    const scopeFile = path.join(agDir, 'credential-user-scope');
    writeFileSync(scopeFile, 'stale-scope', 'utf8');
    const dirCollision = path.join(geminiDir, 'credential-user-scope');
    mkdirSync(dirCollision, { recursive: true });

    const res = writeAntigravityCredentialFilesSync({
      accessToken: 'at-1',
      refreshToken: '1//rt-1',
      email: 'ag-clean@dingtu.test',
      accountId: 'ag-clean',
    }, { platform: 'win32', homeDir, appDataDir, now: () => 123456 });

    assert.equal(existsSync(path.join(geminiDir, 'jetski-standalone-oauth-token')), true);
    assert.equal(existsSync(scopeFile), false);
    assert.equal(existsSync(dirCollision), true);
    assert.ok(res.writtenTargets.includes('credential-user-scope-unlinked'));

    const storageAfter = JSON.parse(readFileSync(path.join(agDir, 'app_storage.json'), 'utf8'));
    assert.equal(storageAfter['agy.onboarding.lastLoginUsername'], 'ag-clean@dingtu.test');
    assert.equal(storageAfter['agy.onboarding.lastLoginIsGcpTos'], true);
    assert.equal(storageAfter.otherFlag, 42);

    const claudeCfgPath = path.join(homeDir, '.claude.json');
    writeFileSync(claudeCfgPath, JSON.stringify({
      userID: 'old-machine-id',
      mcpServers: { demo: { command: 'npx' } },
      cachedGrowthBookFeatures: { crossAccountFlag: true },
      cachedStatsigGates: { crossAccountGate: true },
      numStartups: 42,
      projects: { '/work': { trusted: true } },
    }), 'utf8');
    const synced = syncClaudeCodeDeviceIdentity({ ...generateDeviceIdentity(), machineId: 'a'.repeat(64) }, { homeDir });
    assert.equal(synced.machineId, 'a'.repeat(64));
    const afterClaudeCfg = JSON.parse(readFileSync(claudeCfgPath, 'utf8'));
    assert.equal(afterClaudeCfg.userID, 'a'.repeat(64));
    assert.deepEqual(afterClaudeCfg.mcpServers, { demo: { command: 'npx' } });
    assert.equal(afterClaudeCfg.cachedGrowthBookFeatures, undefined);
    assert.equal(afterClaudeCfg.cachedStatsigGates, undefined);
    assert.equal(afterClaudeCfg.numStartups, 1);
    assert.deepEqual(afterClaudeCfg.projects, { '/work': { trusted: true } });
    assert.equal(typeof afterClaudeCfg.firstStartTime, 'string');

    syncClaudeCodeDeviceIdentity(synced, { homeDir, preserveProjects: false });
    const afterStripProjects = JSON.parse(readFileSync(claudeCfgPath, 'utf8'));
    assert.equal(afterStripProjects.projects, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

