import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cleanClaudeSessionKey, seedDesktopWebSessionToProfileDir } from './desktop-session-seeder.mjs';

test('cleanClaudeSessionKey strips optional prefix and cookie attributes', () => {
  assert.equal(cleanClaudeSessionKey('  sessionKey=sk-ant-sid01-abc; Path=/; Secure  '), 'sk-ant-sid01-abc');
  assert.equal(cleanClaudeSessionKey('sk-ant-sid01-xyz'), 'sk-ant-sid01-xyz');
  assert.equal(cleanClaudeSessionKey(''), '');
});

test('seedDesktopWebSessionToProfileDir on win32 writes Chromium v23 SQLite Cookies with safeStorage v10 ciphertext, validates non-empty encrypted_value, self-heals plaintext DBs, and merges config.json', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-seeder-win32-'));
  try {
    const hostUserDataDir = path.join(tmp, 'dingtu-userdata');
    const profileDir = path.join(tmp, 'cages', 'cage-1', 'user-data');
    mkdirSync(hostUserDataDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(path.join(hostUserDataDir, 'Local State'), JSON.stringify({
      os_crypt: { encrypted_key: 'RFBBUElfVEVTVF9LRVk=' },
      unrelated: 'preserve-host',
    }), 'utf8');
    writeFileSync(path.join(profileDir, 'config.json'), JSON.stringify({
      existingPref: 'keep-me',
    }), 'utf8');

    const encryptedTexts = [];
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: val => {
        encryptedTexts.push(val);
        return Buffer.concat([Buffer.from('v10', 'utf8'), Buffer.from(`enc:${val}`, 'utf8')]);
      },
    };

    const failSession = {
      fromPartition() {
        throw new Error('session.fromPartition must NOT be called on win32 SQLite path');
      },
    };

    // 0. Unavailable safeStorage fails closed
    const unavailRes = await seedDesktopWebSessionToProfileDir({
      appId: 'claude-desktop',
      accountId: 'acct-win',
      profileDir,
      sessionCookie: 'sk-ant-sid01-live',
      safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0) },
      hostUserDataDir,
      platform: 'win32',
    });
    assert.equal(unavailRes.seeded, false);
    assert.equal(unavailRes.reason, 'SAFE_STORAGE_UNAVAILABLE');

    // 1. Direct win32 SQLite v23 seeding
    const res1 = await seedDesktopWebSessionToProfileDir({
      appId: 'claude-desktop',
      accountId: 'acct-win',
      profileDir,
      sessionCookie: 'sessionKey=sk-ant-sid01-livecookie; HttpOnly',
      capturedCookies: [
        { name: 'lastActiveOrg', value: 'org-uuid-123', domain: '.claude.ai', httpOnly: false, sameSite: 'no_restriction' },
        { name: 'cf_clearance', value: 'cf-val-abc', domain: '.claude.ai', httpOnly: true, sameSite: 'lax' },
        { name: 'evilCookie', value: 'drop-me', domain: '.evil.test' },
      ],
      session: failSession,
      safeStorage: mockSafeStorage,
      hostUserDataDir,
      platform: 'win32',
    });

    assert.equal(res1.seeded, true);
    assert.equal(res1.mode, 'win32_sqlite');

    const localState = JSON.parse(readFileSync(path.join(profileDir, 'Local State'), 'utf8'));
    assert.deepEqual(localState.os_crypt, { encrypted_key: 'RFBBUElfVEVTVF9LRVk=' });

    const cfg = JSON.parse(readFileSync(path.join(profileDir, 'config.json'), 'utf8'));
    assert.equal(cfg.existingPref, 'keep-me');
    assert.equal(cfg.windowSizeWasSignedIn, true);

    const cookiesDbPath = path.join(profileDir, 'Network', 'Cookies');
    const db = new DatabaseSync(cookiesDbPath, { readOnly: true });
    try {
      const metaRows = db.prepare('SELECT key, value FROM meta').all();
      const metaMap = Object.fromEntries(metaRows.map(r => [r.key, r.value]));
      assert.equal(metaMap.mmap_status, '-1');
      assert.equal(metaMap.version, '23');
      assert.equal(metaMap.last_compatible_version, '23');

      const cookieStmt = db.prepare('SELECT * FROM cookies ORDER BY creation_utc ASC');
      cookieStmt.setReadBigInts(true);
      const rows = cookieStmt.all();
      assert.equal(rows.length, 4, 'sessionKey + lastActiveOrg + cf_clearance + auto sessionKeyLC');
      assert.deepEqual(rows.map(r => r.name), ['sessionKey', 'lastActiveOrg', 'cf_clearance', 'sessionKeyLC']);
      assert.ok(rows[1].creation_utc > rows[0].creation_utc && rows[2].creation_utc > rows[1].creation_utc);
      assert.equal(rows[0].host_key, '.claude.ai');
      assert.equal(rows[0].value, '', 'Chromium plaintext value column must be empty');
      assert.equal(Buffer.from(rows[0].encrypted_value).toString('utf8'), 'v10enc:sk-ant-sid01-livecookie');
      assert.equal(rows[0].samesite, 1n);
      assert.equal(rows[0].source_scheme, 2n);
      assert.equal(rows[0].source_port, 443n);
      assert.equal(rows[1].samesite, 0n);
      assert.equal(rows[3].name, 'sessionKeyLC');
      assert.equal(Buffer.from(rows[3].encrypted_value).toString('utf8'), 'v10enc:sk-ant-sid01-livecookie');
    } finally {
      db.close();
    }

    const markerRaw = readFileSync(path.join(profileDir, '.dingtu-seeded-session.json'), 'utf8');
    assert.equal(markerRaw.includes('sk-ant-sid01'), false, 'marker MUST NOT store plaintext cookie');
    const marker = JSON.parse(markerRaw);
    assert.equal(marker.schemaVersion, 2);
    assert.equal(marker.accountId, 'acct-win');

    // 2. Same digest with valid encrypted_value skips idempotently
    const countBeforeSkip = encryptedTexts.length;
    const resSkip = await seedDesktopWebSessionToProfileDir({
      appId: 'claude-desktop',
      accountId: 'acct-win',
      profileDir,
      sessionCookie: 'sk-ant-sid01-livecookie',
      safeStorage: mockSafeStorage,
      hostUserDataDir,
      platform: 'win32',
    });
    assert.equal(resSkip.seeded, false);
    assert.equal(resSkip.skippedSameDigest, true);
    assert.equal(encryptedTexts.length, countBeforeSkip);

    // 3. Broken DB with empty encrypted_value triggers automatic self-heal re-seed even on same digest
    const rwDb = new DatabaseSync(cookiesDbPath);
    try {
      rwDb.exec("UPDATE cookies SET encrypted_value = X'' WHERE name = 'sessionKey'");
    } finally {
      rwDb.close();
    }
    const resHeal = await seedDesktopWebSessionToProfileDir({
      appId: 'claude-desktop',
      accountId: 'acct-win',
      profileDir,
      sessionCookie: 'sk-ant-sid01-livecookie',
      safeStorage: mockSafeStorage,
      hostUserDataDir,
      platform: 'win32',
    });
    assert.equal(resHeal.seeded, true);
    const verifyDb = new DatabaseSync(cookiesDbPath, { readOnly: true });
    try {
      const healedRow = verifyDb.prepare("SELECT length(encrypted_value) AS elen FROM cookies WHERE name = 'sessionKey'").get();
      assert.ok(healedRow.elen > 0);
    } finally {
      verifyDb.close();
    }
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('seedDesktopWebSessionToProfileDir retains session.fromPartition fallback on non-Windows platforms', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dingtu-seeder-mac-'));
  try {
    const hostUserDataDir = path.join(tmp, 'dingtu-userdata');
    const profileDir = path.join(tmp, 'cages', 'cage-mac', 'user-data');
    mkdirSync(hostUserDataDir, { recursive: true });

    const partitionName = `dingtu-seed-${crypto.createHash('sha256').update('claude-desktop:acct-mac', 'utf8').digest('hex').slice(0, 16)}`;
    const partCookiesFile = path.join(hostUserDataDir, 'Partitions', partitionName, 'Network', 'Cookies');
    const setCookiesCalls = [];

    const mockSession = {
      fromPartition(part) {
        assert.equal(part, `persist:${partitionName}`);
        return {
          clearStorageData: async () => {},
          cookies: {
            set: async cookie => { setCookiesCalls.push(cookie); },
            flushStore: async () => {
              mkdirSync(path.dirname(partCookiesFile), { recursive: true });
              writeFileSync(partCookiesFile, Buffer.from('SQLite format 3\0seeded-cookies', 'utf8'));
            },
          },
        };
      },
    };

    const res = await seedDesktopWebSessionToProfileDir({
      appId: 'claude-desktop',
      accountId: 'acct-mac',
      profileDir,
      sessionCookie: 'sk-ant-sid01-maccookie',
      session: mockSession,
      hostUserDataDir,
      platform: 'darwin',
    });

    assert.equal(res.seeded, true);
    assert.equal(setCookiesCalls.some(c => c.name === 'sessionKey' && c.value === 'sk-ant-sid01-maccookie'), true);
    assert.equal(setCookiesCalls.some(c => c.name === 'sessionKeyLC' && c.value === 'sk-ant-sid01-maccookie'), true);
    assert.equal(JSON.parse(readFileSync(path.join(profileDir, 'config.json'), 'utf8')).windowSizeWasSignedIn, true);
    assert.equal(JSON.parse(readFileSync(path.join(profileDir, '.dingtu-seeded-session.json'), 'utf8')).schemaVersion, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
