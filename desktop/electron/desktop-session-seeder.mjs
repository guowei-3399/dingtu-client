import crypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Normalizes a captured Anthropic `sessionKey` cookie value by stripping an optional
 * `sessionKey=` prefix or trailing cookie attributes (`;...`).
 */
export function cleanClaudeSessionKey(raw) {
  if (typeof raw !== 'string') return '';
  let val = raw.trim();
  if (!val) return '';
  if (/^sessionKey=/i.test(val)) {
    val = val.slice('sessionKey='.length);
  }
  const semi = val.indexOf(';');
  if (semi !== -1) val = val.slice(0, semi);
  return val.trim();
}

function atomicWriteBufferSafe(targetPath, buf, fsApi) {
  fsApi.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fsApi.writeFileSync(tmpPath, buf, { mode: 0o600 });
  fsApi.renameSync(tmpPath, targetPath);
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex');
}

const toChromeMicros = ms => (BigInt(Math.trunc(Number(ms))) + 11644473600000n) * 1000n;

function sameSiteToChromeInt(sameSite) {
  if (sameSite === 'no_restriction') return 0;
  if (sameSite === 'strict') return 2;
  return 1;
}

function normalizeSeedCookieRecords(cleanKey, capturedCookies, nowMs) {
  const oneYearLaterMs = Number(nowMs) + 365 * 24 * 60 * 60 * 1000;
  const cookies = [];
  const seen = new Set();
  const pushCookie = item => {
    const key = `${item.hostKey}\0${item.name}\0${item.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    cookies.push(item);
  };

  pushCookie({
    hostKey: '.claude.ai',
    name: 'sessionKey',
    value: cleanKey,
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expiresMs: oneYearLaterMs,
  });

  let hasSessionKeyLc = false;
  if (Array.isArray(capturedCookies)) {
    for (const raw of capturedCookies) {
      if (!raw || typeof raw !== 'object') continue;
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      const value = typeof raw.value === 'string' ? raw.value : '';
      if (!name || name === 'sessionKey' || !value) continue;
      const rawDomain = typeof raw.domain === 'string' ? raw.domain.trim().toLowerCase() : '.claude.ai';
      const normalizedHost = rawDomain.replace(/^\.+/, '');
      if (normalizedHost !== 'claude.ai' && !normalizedHost.endsWith('.claude.ai')) continue;
      const hostKey = rawDomain.startsWith('.') ? rawDomain : normalizedHost;
      const cookiePath = typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path : '/';
      const expSec = Number(raw.expirationDate ?? raw.expires);
      const nowSec = Math.floor(Number(nowMs) / 1000);
      const expiresMs = Number.isFinite(expSec) && expSec > nowSec ? expSec * 1000 : oneYearLaterMs;
      if (name === 'sessionKeyLC') hasSessionKeyLc = true;
      pushCookie({
        hostKey,
        name,
        value,
        path: cookiePath,
        secure: raw.secure !== false,
        httpOnly: Boolean(raw.httpOnly),
        sameSite: ['no_restriction', 'lax', 'strict'].includes(raw.sameSite) ? raw.sameSite : 'lax',
        expiresMs,
      });
    }
  }

  if (!hasSessionKeyLc) {
    pushCookie({
      hostKey: '.claude.ai',
      name: 'sessionKeyLC',
      value: cleanKey,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expiresMs: oneYearLaterMs,
    });
  }

  return cookies;
}

function mergeConfigWindowSignedIn(resolvedProfileDir, fsApi) {
  const configPath = path.join(resolvedProfileDir, 'config.json');
  let existing = {};
  if (fsApi.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fsApi.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {}
  }
  const next = { ...existing, windowSizeWasSignedIn: true };
  atomicWriteBufferSafe(configPath, Buffer.from(JSON.stringify(next, null, 2), 'utf8'), fsApi);
}

function unlinkSidecars(dir, baseName, fsApi) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sp = path.join(dir, `${baseName}${suffix}`);
    if (fsApi.existsSync(sp)) {
      try { fsApi.unlinkSync(sp); } catch {}
    }
  }
}

/**
 * Seeds `sessionKey` + auxiliary `.claude.ai` cookies and `os_crypt` Local State DPAPI key
 * into `claude-desktop`'s isolated `--user-data-dir` (`<cageRoot>/user-data`).
 * On Windows, writes a Chromium v23 SQLite `Network/Cookies` database directly via `node:sqlite`
 * + Electron `safeStorage.encryptString` (avoiding `session.fromPartition` `EBUSY` locks and
 * missing DPAPI ciphertext) and validates existing DB rows before skipping.
 */
export async function seedDesktopWebSessionToProfileDir({
  appId,
  accountId = 'main',
  profileDir,
  sessionCookie,
  capturedCookies = [],
  session = null,
  safeStorage = null,
  hostUserDataDir = null,
  platform = process.platform,
  fsApi = nodeFs,
  now = Date.now,
} = {}) {
  if (appId !== 'claude-desktop' || typeof profileDir !== 'string' || !profileDir.trim()) {
    return Object.freeze({ seeded: false, reason: 'UNSUPPORTED_OR_MISSING_DIR' });
  }
  const cleanKey = cleanClaudeSessionKey(sessionCookie);
  if (!cleanKey) {
    return Object.freeze({ seeded: false, reason: 'NO_SESSION_KEY' });
  }

  const resolvedProfileDir = path.resolve(profileDir.trim());
  const cleanAccountId = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : 'main';
  const cookieDigest = sha256Hex(`claude-desktop:v2:${cleanKey}`);
  const markerPath = path.join(resolvedProfileDir, '.dingtu-seeded-session.json');
  const targetNetworkDir = path.join(resolvedProfileDir, 'Network');
  const targetCookiesPath = path.join(targetNetworkDir, 'Cookies');

  try {
    if (fsApi.existsSync(targetCookiesPath) && fsApi.existsSync(markerPath)) {
      const st = fsApi.statSync(targetCookiesPath);
      const marker = JSON.parse(fsApi.readFileSync(markerPath, 'utf8'));
      if (
        st.size > 0
        && marker?.schemaVersion === 2
        && marker?.accountId === cleanAccountId
        && marker?.cookieDigest === cookieDigest
      ) {
        if (platform === 'win32') {
          let db = null;
          try {
            db = new DatabaseSync(targetCookiesPath, { readOnly: true });
            const row = db.prepare(
              "SELECT COUNT(*) AS cnt FROM cookies WHERE (host_key = '.claude.ai' OR host_key = 'claude.ai') AND name = 'sessionKey' AND length(encrypted_value) > 0",
            ).get();
            if (Number(row?.cnt) > 0) {
              return Object.freeze({ seeded: false, skippedSameDigest: true, profileDir: resolvedProfileDir });
            }
          } catch {
            // Heal empty/corrupt/unencrypted Cookies DB by continuing to re-seed.
          } finally {
            try { db?.close(); } catch {}
          }
        } else {
          return Object.freeze({ seeded: false, skippedSameDigest: true, profileDir: resolvedProfileDir });
        }
      }
    }
  } catch {}

  const nowMs = Number(now());
  const cookiesToSeed = normalizeSeedCookieRecords(cleanKey, capturedCookies, nowMs);

  if (platform === 'win32') {
    if (
      !safeStorage
      || typeof safeStorage.encryptString !== 'function'
      || (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable())
    ) {
      return Object.freeze({ seeded: false, reason: 'SAFE_STORAGE_UNAVAILABLE' });
    }
    if (typeof hostUserDataDir !== 'string' || !hostUserDataDir.trim()) {
      return Object.freeze({ seeded: false, reason: 'HOST_OS_CRYPT_UNAVAILABLE' });
    }
    const resolvedHostUserData = path.resolve(hostUserDataDir.trim());
    const hostLocalStatePath = path.join(resolvedHostUserData, 'Local State');
    let hostLs = null;
    try {
      if (fsApi.existsSync(hostLocalStatePath)) {
        hostLs = JSON.parse(fsApi.readFileSync(hostLocalStatePath, 'utf8'));
      }
    } catch {
      hostLs = null;
    }
    const encryptedKey = hostLs?.os_crypt?.encrypted_key;
    if (typeof encryptedKey !== 'string' || !encryptedKey.trim()) {
      return Object.freeze({ seeded: false, reason: 'HOST_OS_CRYPT_UNAVAILABLE' });
    }

    fsApi.mkdirSync(resolvedProfileDir, { recursive: true });
    fsApi.mkdirSync(targetNetworkDir, { recursive: true });

    const targetLocalStatePath = path.join(resolvedProfileDir, 'Local State');
    let targetLs = {};
    if (fsApi.existsSync(targetLocalStatePath)) {
      try {
        const parsedTarget = JSON.parse(fsApi.readFileSync(targetLocalStatePath, 'utf8'));
        if (parsedTarget && typeof parsedTarget === 'object' && !Array.isArray(parsedTarget)) {
          targetLs = parsedTarget;
        }
      } catch {}
    }
    targetLs.os_crypt = {
      ...(targetLs.os_crypt && typeof targetLs.os_crypt === 'object' ? targetLs.os_crypt : {}),
      ...hostLs.os_crypt,
    };
    atomicWriteBufferSafe(targetLocalStatePath, Buffer.from(JSON.stringify(targetLs), 'utf8'), fsApi);

    const tmpCookiesName = `Cookies.${process.pid}.${Date.now()}.tmp`;
    const tmpCookiesPath = path.join(targetNetworkDir, tmpCookiesName);
    let db = null;
    try {
      db = new DatabaseSync(tmpCookiesPath);
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA page_size = 4096;');
      db.exec('CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);');
      const insertMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
      insertMeta.run('mmap_status', '-1');
      insertMeta.run('version', '23');
      insertMeta.run('last_compatible_version', '23');

      db.exec(`
        CREATE TABLE cookies(
          creation_utc INTEGER NOT NULL,
          host_key TEXT NOT NULL,
          top_frame_site_key TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          encrypted_value BLOB NOT NULL,
          path TEXT NOT NULL,
          expires_utc INTEGER NOT NULL,
          is_secure INTEGER NOT NULL,
          is_httponly INTEGER NOT NULL,
          last_access_utc INTEGER NOT NULL,
          has_expires INTEGER NOT NULL,
          is_persistent INTEGER NOT NULL,
          priority INTEGER NOT NULL,
          samesite INTEGER NOT NULL,
          source_scheme INTEGER NOT NULL,
          source_port INTEGER NOT NULL,
          last_update_utc INTEGER NOT NULL,
          source_type INTEGER NOT NULL,
          has_cross_site_ancestor INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX cookies_unique_index ON cookies(
          host_key, top_frame_site_key, name, path, source_scheme, source_port
        );
      `);

      const insertCookie = db.prepare(`
        INSERT INTO cookies(
          creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
          path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires,
          is_persistent, priority, samesite, source_scheme, source_port,
          last_update_utc, source_type, has_cross_site_ancestor
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let creationUtc = toChromeMicros(nowMs);
      const baseNowMicros = toChromeMicros(nowMs);
      for (const item of cookiesToSeed) {
        const encryptedBuf = Buffer.from(safeStorage.encryptString(item.value));
        if (!encryptedBuf.length) {
          throw Object.assign(new Error('EMPTY_ENCRYPTED_COOKIE'), { code: 'SAFE_STORAGE_EMPTY' });
        }
        const expiresUtc = toChromeMicros(item.expiresMs);
        insertCookie.run(
          creationUtc,
          item.hostKey,
          '',
          item.name,
          '',
          encryptedBuf,
          item.path,
          expiresUtc,
          item.secure ? 1 : 0,
          item.httpOnly ? 1 : 0,
          baseNowMicros,
          1,
          1,
          1,
          sameSiteToChromeInt(item.sameSite),
          2,
          443,
          baseNowMicros,
          0,
          0,
        );
        creationUtc += 1n;
      }
    } catch (err) {
      try { db?.close(); } catch {}
      db = null;
      try { if (fsApi.existsSync(tmpCookiesPath)) fsApi.unlinkSync(tmpCookiesPath); } catch {}
      unlinkSidecars(targetNetworkDir, tmpCookiesName, fsApi);
      const reason = err?.code === 'SAFE_STORAGE_EMPTY' ? 'SAFE_STORAGE_UNAVAILABLE' : 'COOKIES_DB_BUILD_FAILED';
      return Object.freeze({ seeded: false, reason, profileDir: resolvedProfileDir });
    } finally {
      try { db?.close(); } catch {}
      db = null;
    }

    unlinkSidecars(targetNetworkDir, tmpCookiesName, fsApi);

    const retryDelays = [0, 100, 250, 500];
    let moved = false;
    for (const delayMs of retryDelays) {
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      try {
        unlinkSidecars(targetNetworkDir, 'Cookies', fsApi);
        fsApi.renameSync(tmpCookiesPath, targetCookiesPath);
        moved = true;
        break;
      } catch (err) {
        if (err?.code !== 'EBUSY' && err?.code !== 'EPERM' && err?.code !== 'EACCES') {
          try { if (fsApi.existsSync(tmpCookiesPath)) fsApi.unlinkSync(tmpCookiesPath); } catch {}
          return Object.freeze({ seeded: false, reason: 'COOKIES_WRITE_FAILED', profileDir: resolvedProfileDir });
        }
      }
    }
    if (!moved) {
      try { if (fsApi.existsSync(tmpCookiesPath)) fsApi.unlinkSync(tmpCookiesPath); } catch {}
      return Object.freeze({ seeded: false, reason: 'COOKIES_LOCKED', profileDir: resolvedProfileDir });
    }

    mergeConfigWindowSignedIn(resolvedProfileDir, fsApi);
    atomicWriteBufferSafe(
      markerPath,
      Buffer.from(JSON.stringify({
        schemaVersion: 2,
        accountId: cleanAccountId,
        cookieDigest,
        seededAt: new Date(nowMs).toISOString(),
      }, null, 2), 'utf8'),
      fsApi,
    );
    return Object.freeze({ seeded: true, profileDir: resolvedProfileDir, mode: 'win32_sqlite' });
  }

  // Non-Windows fallback (`darwin` / `linux`): retain session.fromPartition seeding path.
  if (!session || typeof session.fromPartition !== 'function') {
    return Object.freeze({ seeded: false, reason: 'SESSION_UNAVAILABLE' });
  }

  const partitionHash = sha256Hex(`${appId}:${cleanAccountId}`).slice(0, 16);
  const partitionName = `dingtu-seed-${partitionHash}`;
  const seedSes = session.fromPartition(`persist:${partitionName}`);
  if (!seedSes || !seedSes.cookies || typeof seedSes.cookies.set !== 'function') {
    return Object.freeze({ seeded: false, reason: 'SESSION_COOKIES_UNAVAILABLE' });
  }

  try {
    await seedSes.clearStorageData?.({ storages: ['cookies'] });
  } catch {}

  for (const item of cookiesToSeed) {
    await seedSes.cookies.set({
      url: 'https://claude.ai',
      domain: item.hostKey,
      name: item.name,
      value: item.value,
      path: item.path,
      secure: item.secure,
      httpOnly: item.httpOnly,
      sameSite: item.sameSite,
      expirationDate: Math.floor(item.expiresMs / 1000),
    }).catch(() => {});
  }

  try {
    await seedSes.cookies.flushStore?.();
  } catch {}

  fsApi.mkdirSync(resolvedProfileDir, { recursive: true });
  fsApi.mkdirSync(targetNetworkDir, { recursive: true });

  if (typeof hostUserDataDir === 'string' && hostUserDataDir.trim()) {
    const resolvedHostUserData = path.resolve(hostUserDataDir.trim());
    const partBase = path.join(resolvedHostUserData, 'Partitions', partitionName);
    const srcCookiesCandidates = [
      path.join(partBase, 'Network', 'Cookies'),
      path.join(partBase, 'Cookies'),
    ];
    const srcCookiesPath = srcCookiesCandidates.find(p => fsApi.existsSync(p)) || null;
    if (srcCookiesPath) {
      const cookiesBytes = fsApi.readFileSync(srcCookiesPath);
      const retryDelays = [0, 80, 200];
      let copied = false;
      for (const delayMs of retryDelays) {
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        try {
          unlinkSidecars(targetNetworkDir, 'Cookies', fsApi);
          atomicWriteBufferSafe(targetCookiesPath, cookiesBytes, fsApi);
          copied = true;
          break;
        } catch (err) {
          if (err?.code !== 'EBUSY' && err?.code !== 'EPERM' && err?.code !== 'EACCES') {
            return Object.freeze({ seeded: false, reason: 'COOKIES_WRITE_FAILED', profileDir: resolvedProfileDir });
          }
        }
      }
      if (!copied) {
        return Object.freeze({ seeded: false, reason: 'COOKIES_LOCKED', profileDir: resolvedProfileDir });
      }
    }
  }

  mergeConfigWindowSignedIn(resolvedProfileDir, fsApi);
  atomicWriteBufferSafe(
    markerPath,
    Buffer.from(JSON.stringify({
      schemaVersion: 2,
      accountId: cleanAccountId,
      cookieDigest,
      seededAt: new Date(nowMs).toISOString(),
    }, null, 2), 'utf8'),
    fsApi,
  );
  return Object.freeze({ seeded: true, profileDir: resolvedProfileDir, partitionName });
}
