import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { getBuiltInAgentAdapter } from './builtin-agent-adapters.mjs';
import {
  generateDeviceIdentity,
  normalizeDeviceIdentity,
  readAntigravityActiveHints,
  readAntigravityCredential,
  syncAntigravityDeviceIdentity,
  writeAntigravityCredential,
} from './antigravity-credential-helper.mjs';
import {
  discoverLocalAccounts,
  readClaudeCodeKeychainCredentials,
  writeClaudeCodeKeychainCredentials,
} from './local-account-importers.mjs';
import {
  ANTIGRAVITY_USER_AGENT,
  CHROME_WEB_USER_AGENT,
  CLAUDE_CODE_USER_AGENT,
  CODEX_CLI_USER_AGENT,
  CURSOR_CLIENT_USER_AGENT,
  GITHUB_COPILOT_USER_AGENT,
  KIRO_CLIENT_USER_AGENT,
  VERIFY_PROFILE_KEY_PATTERN,
  WINDSURF_CLIENT_USER_AGENT,
  buildVerificationLaunchUrl,
  createProxyKeepAliveAgent,
  detectProfileGoogleWebSession,
  extractCloudCodeValidationInfo,
  extractMetaMuseQuotas,
  extractSafeHostname,
  fetchAntigravityQuota,
  fetchCopilotQuota,
  fetchGoogleUserInfo,
  httpRequestWithProxy,
  normalizeMetaMuseViewerId,
  probeAntigravityValidationUrl,
  probeMetaMuseWithFetch,
  refreshAntigravityToken,
  refreshClaudeCodeToken,
  refreshCodexToken,
  refreshGeminiCliToken,
  refreshKiroToken,
  sanitizeVerificationUrl,
  writeProfileGoogleWebSessionState,
} from './oauth-account-flow.mjs';

const requireFromHere = createRequire(import.meta.url);
const fail = (code, message = code, status = 0) => Object.assign(new Error(message), { code, ...(status ? { status } : {}) });

const RAW_RUNTIME_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPERM', 'EACCES', 'EBUSY',
  'ENOENT', 'ENOSPC', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CANTOPEN',
  'SQLITE_IOERR', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_URL',
]);

function isStructuredAppCode(code) {
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) return false;
  if (RAW_RUNTIME_ERROR_CODES.has(code)) return false;
  if (/^(ERR|UND_ERR|SQLITE)_/.test(code)) return false;
  return true;
}

function normalizeAccountOperationError(err, { stage = 'import' } = {}) {
  if (isStructuredAppCode(err?.code)) return err;
  const rawCode = typeof err?.code === 'string' ? err.code.trim().toUpperCase() : '';
  const msg = String(err?.message || '');
  const name = String(err?.name || '');
  if (
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(rawCode)
    || /^(ERR_TLS_|ERR_SSL_|UND_ERR_)/.test(rawCode)
    || name === 'AbortError'
    || (name === 'TypeError' && /fetch|network|socket|tls|ssl|connect/i.test(msg))
    || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|network|TLS|SSL/i.test(msg)
  ) {
    return fail(
      stage === 'quota' ? 'QUOTA_FETCH_FAILED' : 'NETWORK_ERROR',
      stage === 'quota' ? '拉取账号配额失败，请检查安全通道或网络后重试。' : '网络连接异常，请检查安全通道或网络后重试。',
    );
  }
  if (name === 'SyntaxError' || name === 'URIError' || /malformed|invalid json|unexpected token|token/i.test(msg)) {
    return fail(
      stage === 'switch' ? 'ACCOUNT_SWITCH_FAILED' : 'TOKEN_INVALID',
      stage === 'switch' ? '账号凭据解析失败，请重新授权或导入该账号。' : '账号 Token 或凭据格式无效，请检查后重试。',
    );
  }
  if (
    ['EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'ENOSPC'].includes(rawCode)
    || /^SQLITE_/.test(rawCode)
    || /database is locked|credential|secure store|vault/i.test(msg)
  ) {
    return fail('CREDENTIAL_WRITE_FAILED', '写入或保存本机账号凭据失败，请确认目标应用未占用配置文件后重试。');
  }
  return fail(
    stage === 'switch' ? 'ACCOUNT_SWITCH_FAILED' : 'TOKEN_INVALID',
    stage === 'switch' ? '切换本机账号失败，请确认目标应用未占用配置文件后重试。' : '导入账号凭据失败，请检查输入格式或网络连接后重试。',
  );
}

/**
 * Compute background auto-refresh delay with ±15% random jitter around the configured minute interval.
 */
export function computeJitteredRefreshIntervalMs(minutes, rand = Math.random) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins <= 0) return 0;
  const r = typeof rand === 'function' ? Number(rand()) : 0.5;
  const unit = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0.5;
  const factor = 0.85 + unit * 0.30;
  return Math.max(1_000, Math.round(mins * 60_000 * factor));
}

export const SUPPORTED_WORKBENCH_APPS = Object.freeze([
  'antigravity',
  'codex',
  'codex-cli',
  'codex-desktop',
  'copilot',
  'windsurf',
  'kiro',
  'cursor',
  'grok-cli',
  'claude-code',
  'gemini-cli',
  'claude-desktop',
  'metamuse',
  'manus',
  'chatgpt',
  'claude',
  'gemini-web',
  'grok',
]);

const supportedAppSet = new Set(SUPPORTED_WORKBENCH_APPS);
const webContainerApps = new Set(['metamuse', 'manus', 'chatgpt', 'claude', 'gemini-web', 'grok']);
const pureWebContainerApps = new Set(['manus', 'gemini-web']);
const aliasPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_ACCOUNTS_PER_APP = 64;
const MAX_TOTP_ENTRIES = 100;
const MAX_TOTP_HISTORY = 25;
const MAX_GROUPS = 24;
const MAX_SWITCH_HISTORY = 15;
const MAX_RECYCLE_BIN_ENTRIES = 50;
const RECYCLE_BIN_RETENTION_MS = 30 * 86_400_000;

function canonicalAppId(appId) {
  if (appId === 'codex-cli') return 'codex';
  if (appId === 'antigravity-cli') return 'antigravity';
  if (appId === 'muse-desktop') return 'metamuse';
  if (appId === 'gemini') return 'gemini-web';
  return appId;
}

function adapterIdForApp(appId, platform) {
  if (appId === 'codex') return 'codex-cli';
  if (appId === 'metamuse') return platform === 'macos' ? 'muse-desktop' : null;
  if (webContainerApps.has(appId)) return null;
  return appId;
}

function clampPct(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function toneForPct(pct) {
  if (pct === null || !Number.isFinite(pct)) return 'neutral';
  if (pct >= 50) return 'high';
  if (pct >= 20) return 'mid';
  return 'low';
}

function cleanText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = cleanText(String(item || ''), 24);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function sanitizeAliasCandidate(raw, fallback = 'acct') {
  const base = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (/^[a-z][a-z0-9_-]{0,31}$/.test(base)) return base;
  return `${fallback}-${crypto.randomBytes(3).toString('hex')}`;
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const raw = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeEmail(value) {
  const clean = cleanText(typeof value === 'string' ? value : '', 160).toLowerCase();
  return clean && clean.includes('@') ? clean : null;
}

function extractCodexIdentityFromAuthObject(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return { email: null, accountId: null, sub: null };
  }
  const idPayload = decodeJwtPayload(parsed?.tokens?.id_token);
  const authMeta = idPayload?.['https://api.openai.com/auth'];
  const email = normalizeEmail(idPayload?.email) || normalizeEmail(parsed?.email);
  const accountId = cleanText(
    parsed?.tokens?.account_id
    || authMeta?.chatgpt_account_id
    || idPayload?.chatgpt_account_id
    || '',
    96,
  ) || null;
  const sub = cleanText(idPayload?.sub || '', 120) || null;
  return { email, accountId, sub };
}

function extractCodexIdentityFromBuffer(buf) {
  try {
    const parsed = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || ''));
    return extractCodexIdentityFromAuthObject(parsed);
  } catch {
    return { email: null, accountId: null, sub: null };
  }
}

function codexIdentityMatchesRecord(identity, record) {
  if (!identity || !record) return false;
  const recIdPayload = decodeJwtPayload(record.idToken);
  const recAuthMeta = recIdPayload?.['https://api.openai.com/auth'];
  const recEmail = normalizeEmail(record.email) || normalizeEmail(recIdPayload?.email);
  const recAccountId = cleanText(record.extraMeta?.accountId || recAuthMeta?.chatgpt_account_id || '', 96) || null;
  const recSub = cleanText(recIdPayload?.sub || '', 120) || null;

  if (identity.email && recEmail && identity.email !== recEmail) return false;
  if (identity.accountId && recAccountId && identity.accountId !== recAccountId) return false;
  if (identity.sub && recSub && identity.sub !== recSub) return false;

  return Boolean(
    (identity.email && recEmail && identity.email === recEmail)
    || (identity.accountId && recAccountId && identity.accountId === recAccountId)
    || (identity.sub && recSub && identity.sub === recSub),
  );
}

function normalizeHandle(value) {
  const clean = cleanText(typeof value === 'string' ? value : '', 160).toLowerCase();
  return clean || null;
}

function parseJsonObject(input) {
  try {
    const raw = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function diskIdentityMatchesPrevAccount(diskEmail, prevAccount, diskHandle = null) {
  const prevEmail = normalizeEmail(prevAccount?.email) || normalizeEmail(prevAccount?.label);
  if (prevEmail) return Boolean(normalizeEmail(diskEmail) && normalizeEmail(diskEmail) === prevEmail);
  if (diskHandle !== null) {
    const prevHandle = normalizeHandle(prevAccount?.label);
    const genericLabel = /本机账号|本机配置|本机已登录会话/.test(prevAccount?.label || '');
    if (prevHandle && !genericLabel) return normalizeHandle(diskHandle) === prevHandle;
  }
  return true;
}

function targetEmailConflicts(candidateEmail, record) {
  const targetEmail = normalizeEmail(record?.email) || normalizeEmail(record?.label);
  const cand = normalizeEmail(candidateEmail);
  return Boolean(targetEmail && cand && cand !== targetEmail);
}

function pickFiniteNumber(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim()) {
      const n = Number(val.trim());
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function pickBooleanValue(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const norm = val.trim().toLowerCase();
      if (norm === 'true') return true;
      if (norm === 'false') return false;
    }
  }
  return null;
}

function normalizeFlexibleResetIso(rawVal, resetAfterSeconds = null, nowMs = Date.now()) {
  if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0) {
    const ms = rawVal > 10_000_000_000 ? rawVal : rawVal * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof rawVal === 'string' && rawVal.trim()) {
    const trimmed = rawVal.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeFlexibleResetIso(Number(trimmed), null, nowMs);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed;
  }
  if (typeof resetAfterSeconds === 'number' && Number.isFinite(resetAfterSeconds) && resetAfterSeconds >= 0) {
    return new Date(nowMs + resetAfterSeconds * 1000).toISOString();
  }
  return null;
}

function formatCompactCreditNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function extractCodexAccountIdFallback(record, accessToken = null) {
  if (record?.extraMeta?.accountId) return record.extraMeta.accountId;
  for (const tok of [accessToken, record?.oauthToken, record?.idToken]) {
    const payload = decodeJwtPayload(tok);
    const authMeta = payload?.['https://api.openai.com/auth'];
    const candidate = cleanText(
      authMeta?.chatgpt_account_id
      || authMeta?.account_id
      || payload?.chatgpt_account_id
      || '',
      96,
    );
    if (candidate) return candidate;
  }
  return null;
}

function normalizeCodexAdditionalLimitLabel(limitName, meteredFeature) {
  const fallback = String(limitName || meteredFeature || '').trim();
  if (!fallback) return '';
  return fallback
    .replace(/^gpt[-\s]*/i, 'GPT ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bcodex\b/gi, 'Codex')
    .replace(/\bspark\b/gi, 'Spark')
    .trim();
}

function normalizeCodexCreditsRecord(data) {
  const credits = data?.credits && typeof data.credits === 'object' ? data.credits : null;
  if (!credits) return null;
  if (pickBooleanValue(credits, 'unlimited') === true) {
    return [{ type: 'CODEX_CREDITS', amount: 'UNLIMITED' }];
  }
  const balanceNum = pickFiniteNumber(credits, 'balance', 'remaining');
  if (balanceNum !== null) {
    return [{ type: 'CODEX_CREDITS', amount: String(balanceNum) }];
  }
  if (typeof credits.balance === 'string' && credits.balance.trim()) {
    return [{ type: 'CODEX_CREDITS', amount: cleanText(credits.balance, 32) }];
  }
  return null;
}

function extractWhamWindowQuotas(data, nowMs) {
  if (!data || typeof data !== 'object') return [];
  const rateLimit = data.rate_limit || {};
  let fiveHourEntry = null;
  let weeklyEntry = null;

  for (const [slotKey, defaultKind] of [['primary_window', '5h'], ['secondary_window', 'weekly']]) {
    const win = rateLimit[slotKey];
    const usedPercent = pickFiniteNumber(win, 'used_percent');
    if (!win || usedPercent === null) continue;
    const limitSecs = pickFiniteNumber(win, 'limit_window_seconds');
    const kind = limitSecs !== null
      ? (limitSecs >= 86400 ? 'weekly' : '5h')
      : defaultKind;
    const pct = clampPct(100 - usedPercent);
    const resetAt = normalizeFlexibleResetIso(win.reset_at, pickFiniteNumber(win, 'reset_after_seconds'), nowMs);
    if (kind === '5h' && !fiveHourEntry) {
      fiveHourEntry = {
        id: 'primary_window',
        label: '5h 限额',
        remainingPct: pct,
        usedText: `${pct}% 剩余`,
        resetAt,
        tone: toneForPct(pct),
      };
    } else if (kind === 'weekly' && !weeklyEntry) {
      weeklyEntry = {
        id: 'secondary_window',
        label: '周限额',
        remainingPct: pct,
        usedText: `${pct}% 剩余`,
        resetAt,
        tone: toneForPct(pct),
      };
    }
  }

  const quotas = [];
  if (fiveHourEntry || weeklyEntry) {
    quotas.push(fiveHourEntry || {
      id: 'primary_window',
      label: '5h 限额',
      remainingPct: null,
      usedText: '—',
      statusHint: weeklyEntry?.remainingPct === 0 ? '周额度已用尽' : '当前套餐未返回 5h 窗口',
      resetAt: null,
      tone: 'neutral',
    });
    quotas.push(weeklyEntry || {
      id: 'secondary_window',
      label: '周限额',
      remainingPct: null,
      usedText: '—',
      statusHint: '当前套餐未返回周窗口',
      resetAt: null,
      tone: 'neutral',
    });
  }

  // Cockpit parity: code_review_rate_limit falls back to secondary_window and supports reset_after_seconds.
  const reviewWin = data.code_review_rate_limit?.primary_window || data.code_review_rate_limit?.secondary_window || null;
  const reviewUsed = pickFiniteNumber(reviewWin, 'used_percent');
  if (reviewWin && reviewUsed !== null) {
    const pct = clampPct(100 - reviewUsed);
    const resetAt = normalizeFlexibleResetIso(reviewWin.reset_at, pickFiniteNumber(reviewWin, 'reset_after_seconds'), nowMs);
    quotas.push({
      id: 'code_review',
      label: '代码审查',
      remainingPct: pct,
      usedText: `${pct}% 剩余`,
      resetAt,
      tone: toneForPct(pct),
    });
  }

  // Cockpit parity: additional_rate_limits[] (e.g. GPT-5.3-Codex-Spark model-specific 5h/weekly windows).
  if (Array.isArray(data.additional_rate_limits)) {
    const seenAdditional = new Set();
    let additionalCount = 0;
    for (let idx = 0; idx < data.additional_rate_limits.length && additionalCount < 4; idx += 1) {
      const entry = data.additional_rate_limits[idx];
      const rl = entry?.rate_limit && typeof entry.rate_limit === 'object' ? entry.rate_limit : null;
      if (!entry || !rl) continue;
      const baseLabel = normalizeCodexAdditionalLimitLabel(entry.limit_name, entry.metered_feature) || '附加限额';
      for (const [slotKey, windowKind, fallbackTag] of [['primary_window', 'primary', '5h'], ['secondary_window', 'secondary', '周']]) {
        if (additionalCount >= 4) break;
        const win = rl[slotKey];
        const usedPercent = pickFiniteNumber(win, 'used_percent');
        if (!win || usedPercent === null) continue;
        const limitSecs = pickFiniteNumber(win, 'limit_window_seconds');
        const winTag = limitSecs !== null ? (limitSecs >= 86400 ? '周' : '5h') : fallbackTag;
        const dedupKey = `${baseLabel.toLowerCase()}::${winTag}`;
        if (seenAdditional.has(dedupKey)) continue;
        seenAdditional.add(dedupKey);
        const pct = clampPct(100 - usedPercent);
        const resetAt = normalizeFlexibleResetIso(win.reset_at, pickFiniteNumber(win, 'reset_after_seconds'), nowMs);
        quotas.push({
          id: `additional:${idx}:${windowKind}`,
          label: cleanText(`${baseLabel} · ${winTag}`, 36),
          remainingPct: pct,
          usedText: `${pct}% 剩余`,
          resetAt,
          tone: toneForPct(pct),
        });
        additionalCount += 1;
      }
    }
  }

  // Cockpit parity: spend_control.individual_limit monthly credit budget.
  const indivLimit = data.spend_control?.individual_limit;
  if (indivLimit && typeof indivLimit === 'object') {
    const total = pickFiniteNumber(indivLimit, 'limit');
    const used = pickFiniteNumber(indivLimit, 'used');
    const remaining = pickFiniteNumber(indivLimit, 'remaining')
      ?? (total !== null && used !== null ? Math.max(0, total - used) : null);
    const remPctRaw = pickFiniteNumber(indivLimit, 'remaining_percent')
      ?? (total !== null && total > 0 && remaining !== null ? (remaining / total) * 100 : null);
    if (remPctRaw !== null) {
      const pct = clampPct(remPctRaw);
      const resetAt = normalizeFlexibleResetIso(indivLimit.reset_at, pickFiniteNumber(indivLimit, 'reset_after_seconds'), nowMs);
      quotas.push({
        id: 'codex-spend-limit',
        label: '月度额度',
        remainingPct: pct,
        usedText: remaining !== null && total !== null && total > 0
          ? `${formatCompactCreditNumber(remaining)}/${formatCompactCreditNumber(total)}`
          : `${pct}% 剩余`,
        resetAt,
        tone: toneForPct(pct),
      });
    }
  }

  return quotas;
}

function normalizeClaudePlanLabel(rawStr) {
  const key = String(rawStr || '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!key) return null;
  if (key.includes('max')) return 'MAX';
  if (key.includes('enterprise')) return 'ENTERPRISE';
  if (key.includes('team')) return 'TEAM';
  if (key.includes('pro')) return 'PRO';
  if (key.includes('free')) return 'FREE';
  return null;
}

function extractAnthropicWindowQuotas(data, { includeModels = true, nowMs = Date.now() } = {}) {
  if (!data || typeof data !== 'object') return [];

  // Cockpit parity: parse newer Anthropic `limits[]` array (skipping surface-scoped sub-limits)
  // and merge with top-level `five_hour` / `seven_day` / `seven_day_sonnet` / `seven_day_opus`.
  const fromLimits = { five_hour: null, seven_day: null, seven_day_opus: null, seven_day_sonnet: null };
  if (Array.isArray(data.limits)) {
    for (const item of data.limits) {
      if (!item || typeof item !== 'object') continue;
      const scope = item.scope && typeof item.scope === 'object' ? item.scope : null;
      if (scope && scope.surface !== null && scope.surface !== undefined) continue;
      const percent = pickFiniteNumber(item, 'percent');
      if (percent === null || percent < 0) continue;
      const remainingPct = clampPct(100 - percent);
      const resetAt = normalizeFlexibleResetIso(item.resets_at, null, nowMs);
      const kind = String(item.kind || '').trim().toLowerCase();
      const group = String(item.group || '').trim().toLowerCase();
      const modelObj = scope && scope.model && typeof scope.model === 'object' ? scope.model : null;
      const hasModelScope = Boolean(modelObj || (scope && scope.model !== null && scope.model !== undefined));
      const modelName = String(modelObj?.display_name || modelObj?.id || (typeof scope?.model === 'string' ? scope.model : '')).toLowerCase();
      const build = (id, label) => ({
        id,
        label,
        remainingPct,
        usedText: `${remainingPct}% 剩余`,
        resetAt,
        tone: toneForPct(remainingPct),
      });
      if ((kind === 'session' || group === 'session') && !hasModelScope) {
        if (!fromLimits.five_hour) fromLimits.five_hour = build('five_hour', '5h 限额');
      } else if (group === 'weekly' || kind === 'weekly' || kind === 'weekly_scoped') {
        if (modelName.includes('sonnet')) {
          if (!fromLimits.seven_day_sonnet) fromLimits.seven_day_sonnet = build('seven_day_sonnet', 'Sonnet · 7d');
        } else if (modelName.includes('opus')) {
          if (!fromLimits.seven_day_opus) fromLimits.seven_day_opus = build('seven_day_opus', 'Opus · 7d');
        } else if (!hasModelScope && kind !== 'weekly_scoped') {
          if (!fromLimits.seven_day) fromLimits.seven_day = build('seven_day', '7d 限额');
        }
      }
    }
  }

  const makeEntry = (keys, id, label) => {
    const keyList = Array.isArray(keys) ? keys : [keys];
    let bucket = null;
    for (const k of keyList) {
      if (data[k] && typeof data[k] === 'object') {
        bucket = data[k];
        break;
      }
    }
    const util = pickFiniteNumber(bucket, 'utilization');
    if (!bucket || util === null) return null;
    const remainingPct = clampPct(100 - util);
    return {
      id,
      label,
      remainingPct,
      usedText: `${remainingPct}% 剩余`,
      resetAt: normalizeFlexibleResetIso(bucket.resets_at, null, nowMs),
      tone: toneForPct(remainingPct),
    };
  };

  const topFiveHour = makeEntry('five_hour', 'five_hour', '5h 限额');
  const topSevenDay = makeEntry('seven_day', 'seven_day', '7d 限额');
  const fiveHour = fromLimits.five_hour
    ? { ...fromLimits.five_hour, resetAt: fromLimits.five_hour.resetAt || topFiveHour?.resetAt || null }
    : topFiveHour;
  const sevenDay = fromLimits.seven_day
    ? { ...fromLimits.seven_day, resetAt: fromLimits.seven_day.resetAt || topSevenDay?.resetAt || null }
    : topSevenDay;

  const quotas = [];
  if (fiveHour || sevenDay) {
    quotas.push(fiveHour || {
      id: 'five_hour',
      label: '5h 限额',
      remainingPct: null,
      usedText: '—',
      statusHint: sevenDay?.remainingPct === 0 ? '周额度已用尽' : '接口未返回 5h 窗口',
      resetAt: null,
      tone: 'neutral',
    });
    quotas.push(sevenDay || {
      id: 'seven_day',
      label: '7d 限额',
      remainingPct: null,
      usedText: '—',
      statusHint: '接口未返回周窗口',
      resetAt: null,
      tone: 'neutral',
    });
  } else if (Object.hasOwn(data, 'five_hour') || Object.hasOwn(data, 'seven_day')) {
    // claude.ai /usage returns {"five_hour": null, "seven_day": null} when 0 messages have been sent in the active window (100% remaining).
    quotas.push({
      id: 'five_hour',
      label: '5h 限额',
      remainingPct: 100,
      usedText: '100% 剩余',
      resetAt: null,
      tone: 'high',
    });
    quotas.push({
      id: 'seven_day',
      label: '7d 限额',
      remainingPct: 100,
      usedText: '100% 剩余',
      resetAt: null,
      tone: 'high',
    });
  }
  if (includeModels) {
    const opus = fromLimits.seven_day_opus || makeEntry('seven_day_opus', 'seven_day_opus', 'Opus · 7d');
    const sonnet = fromLimits.seven_day_sonnet
      || makeEntry(['seven_day_sonnet', 'seven_day_sonnet_4', 'seven_day_model'], 'seven_day_sonnet', 'Sonnet · 7d');
    if (opus) quotas.push(opus);
    if (sonnet) quotas.push(sonnet);
  }

  // Cockpit parity: Anthropic extra_usage (overage spend limit) when explicitly enabled.
  const extra = data.extra_usage && typeof data.extra_usage === 'object' ? data.extra_usage : null;
  if (extra && pickBooleanValue(extra, 'is_enabled') === true) {
    const usedCents = pickFiniteNumber(extra, 'used_credits', 'used_cents');
    const limitCents = pickFiniteNumber(extra, 'monthly_limit', 'limit_cents');
    const util = pickFiniteNumber(extra, 'utilization');
    const remainingPct = util !== null
      ? clampPct(100 - util)
      : (limitCents !== null && limitCents > 0 && usedCents !== null
        ? clampPct(((limitCents - usedCents) / limitCents) * 100)
        : null);
    const resetAt = normalizeFlexibleResetIso(extra.resets_at, null, nowMs);
    const usedText = usedCents !== null && limitCents !== null && limitCents > 0
      ? `$${(usedCents / 100).toFixed(2)}/$${(limitCents / 100).toFixed(2)}`
      : (usedCents !== null
        ? `$${(usedCents / 100).toFixed(2)}`
        : (remainingPct !== null ? `${remainingPct}% 剩余` : '已开启'));
    quotas.push({
      id: 'extra_usage',
      label: 'Extra Usage',
      remainingPct,
      usedText,
      ...(remainingPct === null ? { statusHint: '按量计费已开启' } : {}),
      resetAt,
      tone: toneForPct(remainingPct),
    });
  }
  return quotas;
}

function normalizeCursorMembershipLabel(rawType) {
  const clean = cleanText(String(rawType || ''), 48);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower === 'pro_student') return 'PRO';
  if (lower === 'pro_plus') return 'PRO+';
  if (lower === 'unified_ultra') return 'X ULTRA';
  if (lower === 'business' || lower === 'team') return 'TEAM';
  return clean.toUpperCase();
}

function extractCursorQuotas(data, nowMs = Date.now()) {
  if (!data || typeof data !== 'object') return [];
  const quotas = [];
  const planInfo = data.planInfo || data.plan_info || null;
  const includedPeriodRaw = planInfo?.includedUsagePeriod ?? planInfo?.included_usage_period
    ?? data.includedUsagePeriod ?? data.included_usage_period;
  const periodStr = typeof includedPeriodRaw === 'string' ? includedPeriodRaw.toLowerCase() : includedPeriodRaw;
  const isWeekly = periodStr === 'weekly' || periodStr === 'included_usage_period_weekly' || periodStr === 2 || periodStr === '2';
  const resetAt = normalizeFlexibleResetIso(
    isWeekly
      ? (planInfo?.includedUsageResetsAt ?? planInfo?.included_usage_resets_at ?? data.includedUsageResetsAt ?? data.included_usage_resets_at)
      : (data.billingCycleEnd ?? data.billing_cycle_end ?? planInfo?.billingCycleEnd ?? planInfo?.billing_cycle_end),
    null,
    nowMs,
  );
  const planObj = data.planUsage || data.plan_usage || data.individualUsage?.plan || data.individual_usage?.plan || data.plan || null;
  if (planObj && typeof planObj === 'object') {
    const planUsed = pickFiniteNumber(planObj, 'includedSpend', 'included_spend', 'used', 'totalSpend', 'total_spend');
    const planLimit = pickFiniteNumber(planObj, 'limit');
    const totalPct = pickFiniteNumber(planObj, 'totalPercentUsed', 'total_percent_used');
    const autoPct = pickFiniteNumber(planObj, 'autoPercentUsed', 'auto_percent_used');
    const apiPct = pickFiniteNumber(planObj, 'apiPercentUsed', 'api_percent_used');
    const totalLabel = isWeekly ? 'Weekly Usage' : 'Total Usage';
    if (planUsed !== null && planLimit !== null && planLimit > 0) {
      const remainingPct = clampPct(((planLimit - planUsed) / planLimit) * 100);
      quotas.push({
        id: 'cursor-total',
        label: totalLabel,
        remainingPct,
        usedText: `${planUsed}/${planLimit}`,
        resetAt,
        tone: toneForPct(remainingPct),
      });
    } else if (totalPct !== null) {
      const remainingPct = clampPct(100 - totalPct);
      quotas.push({
        id: 'cursor-total',
        label: totalLabel,
        remainingPct,
        usedText: `${remainingPct}%`,
        resetAt,
        tone: toneForPct(remainingPct),
      });
    }
    if (autoPct !== null) {
      const remainingPct = clampPct(100 - autoPct);
      quotas.push({
        id: 'cursor-auto',
        label: 'Auto + Composer',
        remainingPct,
        usedText: `${remainingPct}%`,
        resetAt,
        tone: toneForPct(remainingPct),
      });
    }
    if (apiPct !== null) {
      const remainingPct = clampPct(100 - apiPct);
      quotas.push({
        id: 'cursor-api',
        label: 'API Usage',
        remainingPct,
        usedText: `${remainingPct}%`,
        resetAt,
        tone: toneForPct(remainingPct),
      });
    }
  }

  // Cockpit parity: distinguish personal vs team On-Demand scope (`limitType === 'team'`),
  // support `teamUsage.onDemand` / `spendLimitUsage`, and surface `isUnlimited` / uncapped On-Demand.
  const indivOnDemand = data.individualUsage?.onDemand || data.individual_usage?.onDemand || null;
  const teamOnDemand = data.teamUsage?.onDemand || data.team_usage?.onDemand || null;
  const spendLimit = data.spendLimitUsage || data.spend_limit_usage || null;
  const limitType = String(
    data.limitType ?? data.limit_type ?? spendLimit?.limitType ?? spendLimit?.limit_type ?? '',
  ).trim().toLowerCase();
  const isTeamLimit = limitType === 'team';
  const odUsed = isTeamLimit
    ? (pickFiniteNumber(teamOnDemand, 'used') ?? pickFiniteNumber(spendLimit, 'pooledUsed', 'pooled_used', 'overallUsed', 'overall_used') ?? pickFiniteNumber(indivOnDemand, 'used'))
    : (pickFiniteNumber(indivOnDemand, 'used') ?? pickFiniteNumber(spendLimit, 'individualUsed', 'individual_used', 'used', 'totalSpend', 'total_spend'));
  const odLimit = isTeamLimit
    ? (pickFiniteNumber(teamOnDemand, 'limit') ?? pickFiniteNumber(spendLimit, 'pooledLimit', 'pooled_limit', 'overallLimit', 'overall_limit') ?? pickFiniteNumber(indivOnDemand, 'limit'))
    : (pickFiniteNumber(indivOnDemand, 'limit') ?? pickFiniteNumber(spendLimit, 'individualLimit', 'individual_limit', 'limit', 'pooledLimit', 'pooled_limit'));
  const odEnabled = pickBooleanValue(data, 'onDemandEnabled', 'on_demand_enabled')
    ?? pickBooleanValue(indivOnDemand, 'enabled');
  const isUnlimited = pickBooleanValue(data, 'isUnlimited', 'is_unlimited') === true
    || (odEnabled === true && !isTeamLimit && (odLimit === null || odLimit <= 0));
  const odLabel = isTeamLimit ? 'Team On-Demand' : 'On-Demand';

  if (odLimit !== null && odLimit > 0 && odUsed !== null) {
    const remainingPct = clampPct(((odLimit - odUsed) / odLimit) * 100);
    quotas.push({
      id: 'cursor-ondemand',
      label: odLabel,
      remainingPct,
      usedText: `$${(odUsed / 100).toFixed(2)}/$${(odLimit / 100).toFixed(2)}`,
      resetAt,
      tone: toneForPct(remainingPct),
    });
  } else if (isUnlimited) {
    quotas.push({
      id: 'cursor-ondemand',
      label: odLabel,
      remainingPct: 100,
      usedText: '无限',
      statusHint: odUsed !== null && odUsed > 0 ? `已用 $${(odUsed / 100).toFixed(2)} · 无上限` : '按量计费 · 无上限',
      resetAt: null,
      tone: 'high',
    });
  }
  return quotas;
}

const WINDSURF_TEAMS_TIER_MAP = Object.freeze({
  1: 'Teams',
  2: 'Pro',
  3: 'Enterprise',
  4: 'Enterprise',
  5: 'Enterprise',
  7: 'Teams Ultimate',
  8: 'Pro Ultimate',
  9: 'Trial',
  10: 'Enterprise',
  11: 'Enterprise',
  12: 'Enterprise',
  14: 'Pro',
});

function normalizeWindsurfCredits(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (value >= 1000) return value / 100;
  if (value >= 100 && value % 100 === 0) return value / 100;
  return value;
}

function resolveWindsurfPlanLabel(planStatus) {
  const planInfo = planStatus?.planInfo || planStatus?.plan_info || null;
  const direct = planInfo?.planName || planInfo?.plan_name || planInfo?.name || planStatus?.planName || planStatus?.plan_name;
  if (typeof direct === 'string' && direct.trim()) return cleanText(direct, 48);
  const tierRaw = planInfo?.teamsTier ?? planInfo?.teams_tier ?? planStatus?.teamsTier ?? planStatus?.teams_tier;
  if (typeof tierRaw === 'string' && tierRaw.trim()) return cleanText(tierRaw, 48);
  const tierNum = typeof tierRaw === 'number' && Number.isFinite(tierRaw) ? Math.trunc(tierRaw) : null;
  return tierNum !== null && WINDSURF_TEAMS_TIER_MAP[tierNum] ? WINDSURF_TEAMS_TIER_MAP[tierNum] : null;
}

function extractWindsurfQuotas(planStatus, nowMs = Date.now()) {
  if (!planStatus || typeof planStatus !== 'object') return [];
  const planInfo = planStatus.planInfo || planStatus.plan_info || {};
  const quotas = [];

  // Cockpit parity: detect Windsurf Quota billing strategy (`dailyQuotaRemainingPercent` / `weeklyQuotaRemainingPercent`).
  const rawStrategy = planStatus.billingStrategy ?? planStatus.billing_strategy ?? planInfo.billingStrategy ?? planInfo.billing_strategy;
  const strategyStr = typeof rawStrategy === 'string'
    ? rawStrategy.replace(/^billing[_-]?strategy[_-]?/i, '').trim().toLowerCase()
    : (rawStrategy === 2 ? 'quota' : rawStrategy === 1 ? 'credits' : '');
  const dailyRemPct = pickFiniteNumber(planStatus, 'dailyQuotaRemainingPercent', 'daily_quota_remaining_percent');
  const weeklyRemPct = pickFiniteNumber(planStatus, 'weeklyQuotaRemainingPercent', 'weekly_quota_remaining_percent');
  const isQuotaMode = strategyStr === 'quota' || dailyRemPct !== null || weeklyRemPct !== null;

  if (isQuotaMode) {
    const hideDaily = pickBooleanValue(planInfo, 'hideDailyQuota', 'hide_daily_quota') === true;
    const hideWeekly = pickBooleanValue(planInfo, 'hideWeeklyQuota', 'hide_weekly_quota') === true;
    if (!hideDaily && (dailyRemPct !== null || strategyStr === 'quota')) {
      const pct = clampPct(dailyRemPct ?? 0);
      quotas.push({
        id: 'windsurf-daily',
        label: 'Daily Quota',
        remainingPct: pct,
        usedText: `${pct}%`,
        resetAt: normalizeFlexibleResetIso(planStatus.dailyQuotaResetAtUnix ?? planStatus.daily_quota_reset_at_unix, null, nowMs),
        tone: toneForPct(pct),
      });
    }
    if (!hideWeekly && (weeklyRemPct !== null || strategyStr === 'quota')) {
      const pct = clampPct(weeklyRemPct ?? 0);
      quotas.push({
        id: 'windsurf-weekly',
        label: 'Weekly Quota',
        remainingPct: pct,
        usedText: `${pct}%`,
        resetAt: normalizeFlexibleResetIso(planStatus.weeklyQuotaResetAtUnix ?? planStatus.weekly_quota_reset_at_unix, null, nowMs),
        tone: toneForPct(pct),
      });
    }
    const overageMicros = pickFiniteNumber(planStatus, 'overageBalanceMicros', 'overage_balance_micros');
    if (overageMicros !== null && overageMicros > 0) {
      quotas.push({
        id: 'windsurf-overage',
        label: 'Overage Balance',
        remainingPct: 100,
        usedText: `$${(overageMicros / 1_000_000).toFixed(2)}`,
        statusHint: '可用超额余额',
        resetAt: null,
        tone: 'high',
      });
    }
    if (quotas.length) return quotas;
  }

  // Credits mode with Cockpit centi-credit scaling (`normalizeWindsurfCredits`) and snake_case support.
  const resetAt = normalizeFlexibleResetIso(
    planStatus.planEnd ?? planStatus.plan_end ?? planStatus.currentPeriodEnd ?? planStatus.current_period_end,
    null,
    nowMs,
  );
  const monthlyPrompt = normalizeWindsurfCredits(pickFiniteNumber(planInfo, 'monthlyPromptCredits', 'monthly_prompt_credits'));
  const availPrompt = normalizeWindsurfCredits(pickFiniteNumber(planStatus, 'availablePromptCredits', 'available_prompt_credits'));
  const usedPrompt = normalizeWindsurfCredits(pickFiniteNumber(planStatus, 'usedPromptCredits', 'used_prompt_credits'));
  const promptTotal = monthlyPrompt ?? availPrompt;
  if (promptTotal !== null && promptTotal > 0) {
    const rem = usedPrompt !== null
      ? Math.max(0, promptTotal - usedPrompt)
      : (availPrompt !== null && monthlyPrompt !== null && availPrompt <= monthlyPrompt ? Math.max(0, availPrompt) : Math.max(0, promptTotal));
    const pct = clampPct((rem / promptTotal) * 100);
    quotas.push({
      id: 'windsurf-prompt',
      label: 'Prompt Credits',
      remainingPct: pct,
      usedText: `${formatCompactCreditNumber(rem)}/${formatCompactCreditNumber(promptTotal)}`,
      resetAt,
      tone: toneForPct(pct),
    });
  }

  const monthlyFlex = normalizeWindsurfCredits(pickFiniteNumber(
    planInfo,
    'monthlyFlexCreditPurchaseAmount',
    'monthly_flex_credit_purchase_amount',
    'monthlyFlowCredit',
    'monthly_flow_credit',
    'monthlyAddOnCredits',
    'monthly_add_on_credits',
  ));
  const availFlex = normalizeWindsurfCredits(pickFiniteNumber(
    planStatus,
    'availableFlexCredits',
    'available_flex_credits',
    'flexCreditsAvailable',
    'flex_credits_available',
    'availableFlowCredits',
    'available_flow_credits',
    'availableAddOnCredits',
    'available_add_on_credits',
    'availableTopUpCredits',
    'available_top_up_credits',
  ));
  const usedFlex = normalizeWindsurfCredits(pickFiniteNumber(
    planStatus,
    'usedFlexCredits',
    'used_flex_credits',
    'usedFlowCredits',
    'used_flow_credits',
    'usedAddOnCredits',
    'used_add_on_credits',
    'usedTopUpCredits',
    'used_top_up_credits',
  ));
  let flexTotal = monthlyFlex ?? availFlex;
  if (flexTotal !== null && availFlex !== null && flexTotal < availFlex) flexTotal = availFlex;
  if (flexTotal !== null && flexTotal > 0 && (availFlex !== null || usedFlex !== null)) {
    const rem = usedFlex !== null
      ? Math.max(0, flexTotal - usedFlex)
      : (availFlex !== null && monthlyFlex !== null && availFlex <= monthlyFlex ? Math.max(0, availFlex) : Math.max(0, availFlex ?? flexTotal));
    const pct = clampPct((rem / flexTotal) * 100);
    quotas.push({
      id: 'windsurf-flex',
      label: 'Add-on Credits',
      remainingPct: pct,
      usedText: `${formatCompactCreditNumber(rem)}/${formatCompactCreditNumber(flexTotal)}`,
      resetAt,
      tone: toneForPct(pct),
    });
  }
  return quotas;
}

function extractKiroQuotas(data, nowMs = Date.now()) {
  if (!data || typeof data !== 'object') return [];
  const quotas = [];
  const resetAt = normalizeFlexibleResetIso(
    data.nextDateReset ?? data.billingCycle?.resetDate ?? data.resetAt ?? data.resetTime,
    null,
    nowMs,
  );
  const list = Array.isArray(data.usageBreakdownList)
    ? data.usageBreakdownList
    : (Array.isArray(data.usageBreakdowns) ? data.usageBreakdowns : []);

  let bonusTotal = 0;
  let bonusUsed = 0;
  let bonusEarliestExpiryMs = null;
  let overageCapTotal = 0;
  let overageUsedTotal = 0;
  let hasActiveOverage = false;

  const accumulateBonus = rawBonus => {
    if (!rawBonus || typeof rawBonus !== 'object') return;
    if (String(rawBonus.status || '').toUpperCase() === 'EXPIRED') return;
    const daysRem = pickFiniteNumber(rawBonus, 'daysRemaining', 'expiryDays', 'expireDays');
    if (daysRem !== null && daysRem <= 0) return;
    const expiryIso = normalizeFlexibleResetIso(rawBonus.expiresAt ?? rawBonus.freeTrialExpiry ?? rawBonus.expiryDate, null, nowMs);
    const expiryMs = expiryIso ? Date.parse(expiryIso) : NaN;
    if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return;
    const cap = pickFiniteNumber(rawBonus, 'usageLimitWithPrecision', 'usageLimit', 'limit', 'total', 'totalCredits');
    const used = pickFiniteNumber(rawBonus, 'currentUsageWithPrecision', 'currentUsage', 'used', 'usedCredits') ?? 0;
    if (cap === null || cap <= 0) return;
    bonusTotal += cap;
    bonusUsed += Math.max(0, Math.min(used, cap));
    if (Number.isFinite(expiryMs) && (bonusEarliestExpiryMs === null || expiryMs < bonusEarliestExpiryMs)) {
      bonusEarliestExpiryMs = expiryMs;
    }
  };

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const cap = pickFiniteNumber(item, 'usageLimitWithPrecision', 'usageLimit', 'limit', 'total', 'totalCredits') ?? 0;
    const used = pickFiniteNumber(item, 'currentUsageWithPrecision', 'currentUsage', 'used', 'usedCredits') ?? 0;
    if (cap > 0) {
      const rem = Math.max(0, cap - used);
      const pct = clampPct((rem / cap) * 100);
      quotas.push({
        id: `kiro-${String(item.resourceType || quotas.length).toLowerCase()}`,
        label: cleanText(item.displayName || item.displayNamePlural || 'Prompt Credits', 36),
        remainingPct: pct,
        usedText: `${formatCompactCreditNumber(rem)}/${formatCompactCreditNumber(cap)}`,
        resetAt,
        tone: toneForPct(pct),
      });
    }
    // Cockpit parity: aggregate active bonuses from BOTH `freeTrialInfo`/`freeTrialUsage` AND `bonuses[]`.
    accumulateBonus(item.freeTrialUsage || item.freeTrialInfo);
    if (Array.isArray(item.bonuses)) {
      for (const bonus of item.bonuses) accumulateBonus(bonus);
    }
    const overageCap = pickFiniteNumber(item.overageInfo, 'overageCap', 'limit') ?? pickFiniteNumber(item, 'overageCap');
    const overageUsed = pickFiniteNumber(item.overageInfo, 'currentOverages', 'currentOveragesWithPrecision', 'used')
      ?? pickFiniteNumber(item, 'currentOveragesWithPrecision', 'currentOverages')
      ?? 0;
    const overageStatus = String(item.overageStatus || item.overageInfo?.overageStatus || '').toUpperCase();
    if (overageCap !== null && overageCap > 0 && (overageStatus === 'ENABLED' || overageUsed > 0)) {
      hasActiveOverage = true;
      overageCapTotal += overageCap;
      overageUsedTotal += Math.max(0, Math.min(overageUsed, overageCap));
    }
  }

  if (bonusTotal > 0) {
    const bonusRem = Math.max(0, bonusTotal - bonusUsed);
    const pct = clampPct((bonusRem / bonusTotal) * 100);
    quotas.push({
      id: 'kiro-bonus',
      label: 'Bonus Credits',
      remainingPct: pct,
      usedText: `${formatCompactCreditNumber(bonusRem)}/${formatCompactCreditNumber(bonusTotal)}`,
      resetAt: bonusEarliestExpiryMs !== null ? new Date(bonusEarliestExpiryMs).toISOString() : resetAt,
      tone: toneForPct(pct),
    });
  }
  if (hasActiveOverage && overageCapTotal > 0) {
    const overageRem = Math.max(0, overageCapTotal - overageUsedTotal);
    const pct = clampPct((overageRem / overageCapTotal) * 100);
    quotas.push({
      id: 'kiro-overage',
      label: 'Overage Credits',
      remainingPct: pct,
      usedText: `${formatCompactCreditNumber(overageRem)}/${formatCompactCreditNumber(overageCapTotal)}`,
      resetAt,
      tone: toneForPct(pct),
    });
  }
  return quotas;
}

function applyQuotaFailureToRecord(record, { appLabel = '账号', status = 0, data = null, refreshErr = null, defaultMessage = '', onAudit = null, onFreshVerificationUrl = null } = {}) {
  const codeStatus = Number(status) || Number(refreshErr?.status) || 0;
  let errBlob = '';
  try {
    errBlob = JSON.stringify({
      d: data ?? null,
      rd: refreshErr?.upstreamData ?? null,
      m: refreshErr?.message || '',
    }).toLowerCase();
  } catch {
    errBlob = String(refreshErr?.message || '').toLowerCase();
  }

  const isExplicitForbidden = refreshErr?.isForbidden !== false;
  const validationInfo = extractCloudCodeValidationInfo(
    data ? { data } : null,
    refreshErr?.upstreamData ? { data: refreshErr.upstreamData, text: refreshErr?.message } : (data ? { data } : null),
  );
  const isValidationRequired = refreshErr?.reason === 'VALIDATION_REQUIRED'
    || refreshErr?.validationRequired === true
    || validationInfo.validationRequired
    || (codeStatus === 403 && /verify your account|validation_required|account verification|complete verification/.test(errBlob));
  if (isValidationRequired) {
    const freshUrl = sanitizeVerificationUrl(refreshErr?.validationUrl || validationInfo.validationUrl) || null;
    const resolvedUrl = freshUrl || sanitizeVerificationUrl(record.verificationUrl) || null;
    record.status = 'verification_required';
    record.quotaState = 'refresh_failed';
    record.quotas = [];
    record.modelQuotas = [];
    record.verificationUrl = resolvedUrl;
    record.lastError = `${appLabel} 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验`;
    if (freshUrl) {
      try { onFreshVerificationUrl?.(freshUrl); } catch {}
    }
    try {
      onAudit?.('account_verification_detected', {
        stage: 'refresh_quota',
        status: codeStatus || 403,
        reason: 'VALIDATION_REQUIRED',
        validationRequired: true,
        hasVerificationUrl: Boolean(resolvedUrl),
        ...(resolvedUrl ? { hostname: extractSafeHostname(resolvedUrl) } : {}),
      });
    } catch {}
    return false;
  }

  const isBannedOrDeactivated = isExplicitForbidden && (/account_deactivated|deactivated_workspace|user_not_found|account_not_found|account_suspended|account_banned|organization_disabled|user_banned|access_terminated|account_disabled|account has been disabled|account is deactivated|account.*suspended|account.*banned|account.*terminated|account.*deleted/.test(errBlob)
    || (codeStatus === 403 && /deactivat|suspend|ban|disable|terminat|not_found/.test(errBlob)));
  if (isBannedOrDeactivated) {
    record.status = 'banned';
    record.quotaState = 'refresh_failed';
    record.quotas = [];
    record.modelQuotas = [];
    record.verificationUrl = null;
    try { onFreshVerificationUrl?.(null); } catch {}
    record.lastError = `${appLabel} 账号已被封禁、停用或已注销（上游拒绝访问）`;
    return false;
  }

  const isAuthRevokedOrInvalid = codeStatus === 401
    || /invalid_refresh_token|invalid_grant|token_revoked|refresh_token_reused|refresh_token_expired|invalid_jwt|invalid_token|token has been expired or revoked/.test(errBlob);
  if (isAuthRevokedOrInvalid) {
    record.status = 'invalid';
    record.quotaState = 'refresh_failed';
    record.quotas = [];
    record.modelQuotas = [];
    record.verificationUrl = null;
    try { onFreshVerificationUrl?.(null); } catch {}
    record.lastError = `${appLabel} 登录凭据已失效或账号已封号/注销（${codeStatus || 401}），请重新验证或移除`;
    return false;
  }

  record.quotaState = 'refresh_failed';
  record.lastError = cleanText(defaultMessage || `${appLabel} 配额查询失败 (${codeStatus || 'network'})`, 140);
  return false;
}

function preserveValidAntigravityPartnerQuotas(nextQuotas) {
  // Cloud Code primary endpoint (daily-cloudcode-pa) is the single source of truth;
  // never retain stale synthetic partner entries (resetAt: null) from previous refreshes.
  return Array.isArray(nextQuotas) ? nextQuotas : [];
}

const vaultSleepBuf = new Int32Array(new SharedArrayBuffer(4));
function pauseVaultSyncMs(ms) {
  try { Atomics.wait(vaultSleepBuf, 0, 0, ms); } catch {}
}

function atomicWriteBuffer(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (!lockCodes.has(err?.code) || attempt === 4) {
        if (lockCodes.has(err?.code)) {
          try {
            writeFileSync(filePath, content, { mode: 0o600 });
            try { unlinkSync(tmp); } catch {}
            return;
          } catch {}
        }
        try { unlinkSync(tmp); } catch {}
        throw err;
      }
      pauseVaultSyncMs(40 * (attempt + 1));
    }
  }
}

function loadSqliteModule() {
  try {
    const mod = requireFromHere('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    return null;
  }
}

// RFC 4648 Base32 decoding & RFC 6238 TOTP generation
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function decodeBase32(input) {
  const clean = String(input || '').toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/, '');
  if (!clean || clean.length < 8 || clean.length > 256 || !/^[A-Z2-7]+$/.test(clean)) {
    throw fail('TOTP_SECRET_INVALID', '2FA 秘钥格式无效，请输入至少 8 位的 Base32 秘钥或 otpauth:// 链接。');
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw fail('TOTP_SECRET_INVALID', '2FA 秘钥包含无效字符。');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (!bytes.length) throw fail('TOTP_SECRET_INVALID', '2FA 秘钥解析结果为空。');
  return { normalizedSecret: clean, keyBuffer: Buffer.from(bytes) };
}

export function parseTotpInput(rawInput, overrideName = '') {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw || raw.length > 1024) {
    throw fail('TOTP_SECRET_INVALID', '请输入有效的 otpauth:// 链接或 Base32 秘钥。');
  }
  let secretStr = raw;
  let name = cleanText(overrideName, 80);
  let issuer = '';
  let algorithm = 'SHA1';
  let digits = 6;
  let period = 30;

  if (/^otpauth:\/\//i.test(raw)) {
    let parsed;
    try { parsed = new URL(raw); } catch { throw fail('TOTP_SECRET_INVALID', 'otpauth:// 链接格式无效。'); }
    if (parsed.hostname.toLowerCase() !== 'totp') {
      throw fail('TOTP_SECRET_INVALID', '仅支持 otpauth://totp/... 类型动态口令。');
    }
    secretStr = parsed.searchParams.get('secret') || '';
    const labelPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    const paramIssuer = cleanText(parsed.searchParams.get('issuer') || '', 48);
    if (labelPath.includes(':')) {
      const [prefix, ...rest] = labelPath.split(':');
      issuer = paramIssuer || cleanText(prefix, 48);
      if (!name) name = cleanText(rest.join(':'), 80);
    } else if (!name) {
      name = cleanText(labelPath, 80);
      issuer = paramIssuer;
    } else {
      issuer = paramIssuer;
    }
    const rawAlgo = (parsed.searchParams.get('algorithm') || 'SHA1').toUpperCase();
    if (!['SHA1', 'SHA256', 'SHA512'].includes(rawAlgo)) throw fail('TOTP_SECRET_INVALID', '不支持的 2FA 哈希算法。');
    algorithm = rawAlgo;
    const rawDigits = Number(parsed.searchParams.get('digits') || 6);
    if (![6, 8].includes(rawDigits)) throw fail('TOTP_SECRET_INVALID', '2FA 位数仅支持 6 位或 8 位。');
    digits = rawDigits;
    const rawPeriod = Number(parsed.searchParams.get('period') || 30);
    if (!Number.isSafeInteger(rawPeriod) || rawPeriod < 15 || rawPeriod > 120) {
      throw fail('TOTP_SECRET_INVALID', '2FA 周期仅支持 15–120 秒。');
    }
    period = rawPeriod;
  }

  const { normalizedSecret } = decodeBase32(secretStr);
  return {
    secret: normalizedSecret,
    name: name || issuer || `密钥 ${normalizedSecret.slice(0, 4)}`,
    issuer: issuer || '',
    algorithm,
    digits,
    period,
  };
}

export function generateTotpCode({ secret, algorithm = 'SHA1', digits = 6, period = 30 }, nowMs = Date.now()) {
  const { keyBuffer } = decodeBase32(secret);
  const sec = Math.floor(nowMs / 1000);
  const counter = Math.floor(sec / period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac(algorithm.toLowerCase(), keyBuffer).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  const code = String(binary % (10 ** digits)).padStart(digits, '0');
  const remainingSeconds = period - (sec % period);
  return { code, period, remainingSeconds };
}

function maskSecretPreview(secret) {
  const s = String(secret || '');
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function projectTotpItem(entry, nowMs) {
  const live = generateTotpCode(entry, nowMs);
  return Object.freeze({
    id: entry.id,
    name: entry.name,
    issuer: entry.issuer || '',
    maskedSecret: maskSecretPreview(entry.secret),
    digits: entry.digits || 6,
    period: live.period,
    code: live.code,
    remainingSeconds: live.remainingSeconds,
    createdAt: entry.createdAt || null,
    lastUsedAt: entry.lastUsedAt || null,
  });
}

function credentialHintForRecord(record) {
  if (record.oauthToken || record.refreshToken) return 'token_ready';
  if (record.extraMeta?.sessionCookie) return 'session_cookie';
  if (webContainerApps.has(record.appId)) return 'container_only';
  return 'missing_credential';
}

function projectAccount(record, activeId, groups = [], exitBinding = null) {
  const accountKey = `${record.appId}:${record.id}`;
  const matchedGroups = groups
    .filter(g => Array.isArray(g.accountKeys) && g.accountKeys.includes(accountKey))
    .map(g => g.id);

  return Object.freeze({
    id: record.id,
    appId: record.appId,
    label: record.label,
    email: record.email || null,
    plan: record.plan || null,
    source: record.source,
    isActive: activeId === record.id,
    status: record.status || 'ready',
    quotaState: record.quotaState || 'session_only',
    credentialHint: credentialHintForRecord(record),
    verificationUrl: record.status === 'verification_required' ? sanitizeVerificationUrl(record.verificationUrl) : null,
    lastError: record.lastError ? cleanText(String(record.lastError), 140) : null,
    quotas: Array.isArray(record.quotas) ? record.quotas.map(item => ({
      id: item.id,
      label: item.label,
      remainingPct: clampPct(item.remainingPct),
      usedText: cleanText(item.usedText || '', 64),
      statusHint: item.statusHint ? cleanText(String(item.statusHint), 48) : null,
      resetAt: item.resetAt || null,
      tone: item.tone || toneForPct(clampPct(item.remainingPct)),
      ...(typeof item.summaryExhausted === 'boolean' ? { summaryExhausted: item.summaryExhausted } : {}),
    })) : [],
    modelQuotas: Array.isArray(record.modelQuotas) ? record.modelQuotas.map(item => ({
      id: item.id,
      label: item.label,
      remainingPct: clampPct(item.remainingPct),
      usedText: cleanText(item.usedText || '', 64),
      resetAt: item.resetAt || null,
      tone: item.tone || toneForPct(clampPct(item.remainingPct)),
    })) : [],
    credits: Array.isArray(record.credits) ? record.credits.map(c => ({
      type: cleanText(String(c.type || ''), 32),
      amount: cleanText(String(c.amount || ''), 32),
    })) : [],
    tags: Array.isArray(record.tags) ? [...record.tags] : [],
    groups: matchedGroups,
    note: typeof record.note === 'string' ? record.note : '',
    switchHistory: Array.isArray(record.switchHistory)
      ? record.switchHistory.map(normalizeSwitchHistoryEntry).filter(Boolean).slice(0, MAX_SWITCH_HISTORY)
      : [],
    boundAllocationId: typeof record.boundAllocationId === 'string' ? record.boundAllocationId : null,
    exitBinding: exitBinding || null,
    lastCheckedAt: record.lastCheckedAt || null,
    lastSwitchedAt: record.lastSwitchedAt || null,
    updatedAt: record.updatedAt || null,
  });
}

function normalizeSwitchHistoryEntry(entry) {
  if (typeof entry === 'string') {
    const at = entry.trim();
    return at ? { at, action: 'switch' } : null;
  }
  if (entry && typeof entry === 'object') {
    const at = typeof entry.at === 'string' ? entry.at.trim() : '';
    if (!at) return null;
    const action = typeof entry.action === 'string' && entry.action.trim() ? entry.action.trim().slice(0, 32) : 'switch';
    return { at, action };
  }
  return null;
}

function isAntigravityAuthError(err) {
  const status = Number(err?.status) || 0;
  if (status === 401) return true;
  if (err?.code === 'TOKEN_INVALID' || err?.code === 'AUTH_REQUIRED') return true;
  return false;
}

function isTokenExpiringSoon(expiryIso, nowMs) {
  if (!expiryIso) return false;
  const parsed = typeof expiryIso === 'number' ? expiryIso : Date.parse(expiryIso);
  if (!Number.isFinite(parsed)) return false;
  return parsed - nowMs < 300_000;
}

function pickCursorUserId(accessToken, cookieStr = '') {
  if (cookieStr && cookieStr.includes('::')) {
    return decodeURIComponent(cookieStr).split('::')[0] || '';
  }
  if (cookieStr && cookieStr.includes('%3A%3A')) {
    return decodeURIComponent(cookieStr).split('::')[0] || '';
  }
  const claims = decodeJwtPayload(accessToken);
  const sub = typeof claims?.sub === 'string' ? claims.sub : '';
  if (!sub) return '';
  const pipe = sub.indexOf('|');
  return pipe >= 0 ? sub.slice(pipe + 1) : sub;
}

export function createWorkbenchAccountManager({
  platform = ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || 'windows'),
  filePath,
  safeStorage,
  homeDir = os.homedir(),
  appDataDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  localAppDataDir = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  extraCcSwitchDirs = [],
  scanPortableDrives = homeDir === os.homedir(),
  launcher = null,
  proxyUrlProvider = () => null,
  createProxyAgentImpl = createProxyKeepAliveAgent,
  environmentModeProvider = () => 'safe_tunnel',
  exitGeoProvider = () => null,
  getDefaultExitGeo = null,
  exitPoolScheduler = null,
  webSessionProber = null,
  openVerificationBrowser = null,
  verifyProfileRootDir = null,
  onPurgeAccountContainer = null,
  onAudit = null,
  execWindowsCred = null,
  execMacKeychain = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  verificationUrlFreshWindowMs = 45_000,
  vscdbRetryDelayMs = 200,
  windowsCredRetryDelayMs = 200,
} = {}) {
  if (typeof filePath !== 'string' || !filePath) throw fail('ACCOUNTS_CONFIG_INVALID', '账号保险库路径无效。');
  if (!safeStorage || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    throw fail('ACCOUNTS_CONFIG_INVALID', '系统加密组件不可用。');
  }
  const audit = (event, details) => { try { onAudit?.(event, details); } catch {} };

  // In-memory freshness timestamps keyed by `${appId}:${accountId}` so freshly extracted
  // verification URLs open immediately (0ms) without repeating cross-border network probes.
  const verificationUrlFetchedAt = new Map();
  const verifyFreshKey = (appId, accountId) => `${appId}:${accountId}`;
  const markVerificationUrlFresh = (appId, accountId, url) => {
    if (!appId || !accountId) return;
    if (!sanitizeVerificationUrl(url)) return;
    verificationUrlFetchedAt.set(verifyFreshKey(appId, accountId), currentMs());
  };
  const clearVerificationUrlFresh = (appId, accountId) => {
    if (!appId || !accountId) return;
    verificationUrlFetchedAt.delete(verifyFreshKey(appId, accountId));
  };
  const isVerificationUrlFresh = (appId, accountId, url) => {
    const windowMs = Number(verificationUrlFreshWindowMs);
    if (!Number.isFinite(windowMs) || windowMs <= 0) return false;
    if (!sanitizeVerificationUrl(url)) return false;
    const fetchedAt = verificationUrlFetchedAt.get(verifyFreshKey(appId, accountId));
    if (!Number.isFinite(fetchedAt)) return false;
    const ageMs = currentMs() - fetchedAt;
    return ageMs >= 0 && ageMs < windowMs;
  };

  let loaded = false;
  let lastQuotaRefreshAt = 0;
  let quotaRefreshInFlight = false;
  const pendingPurgePromises = new Set();
  let state = {
    version: 1,
    accounts: [],
    deletedAccounts: [],
    activeByApp: {},
    retiredSlotsByApp: {},
    nextSlotSeqByApp: {},
    totpEntries: [],
    totpHistory: [],
    groups: [],
    autoRefreshMinutes: 0,
    activeAppId: null,
    customDataDirs: {},
    webContainerEngine: 'electron',
    antigravityComposerCapsule: false,
    codexComposerCapsule: false,
    floatingQuotaCard: false,
    strictExitDensityCap: false,
  };

  function normalizeRetiredSlotsMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, listVal] of Object.entries(raw)) {
      const normApp = canonicalAppId(k);
      if (!supportedAppSet.has(normApp) || !Array.isArray(listVal)) continue;
      const cleanList = [];
      const seen = new Set();
      for (const entry of listVal) {
        if (typeof entry !== 'string' || !aliasPattern.test(entry) || seen.has(entry)) continue;
        seen.add(entry);
        cleanList.push(entry);
      }
      if (cleanList.length > 0) out[normApp] = cleanList;
    }
    return out;
  }

  function normalizeNextSlotSeqMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, seqVal] of Object.entries(raw)) {
      const normApp = canonicalAppId(k);
      if (!supportedAppSet.has(normApp)) continue;
      if (Number.isInteger(seqVal) && seqVal >= 2 && seqVal < 10_000) {
        out[normApp] = seqVal;
      }
    }
    return out;
  }

  function extractWebSlotSuffix(appId, slotAlias) {
    if (typeof slotAlias !== 'string') return 0;
    const prefix = `${appId}-`;
    if (!slotAlias.startsWith(prefix)) return 0;
    const rawNum = slotAlias.slice(prefix.length);
    if (!/^\d+$/.test(rawNum)) return 0;
    const parsed = Number.parseInt(rawNum, 10);
    return Number.isSafeInteger(parsed) && parsed >= 2 ? parsed : 0;
  }

  function getNextWebSlotSeq(appId) {
    const normApp = canonicalAppId(appId);
    const retired = Array.isArray(state.retiredSlotsByApp?.[normApp]) ? state.retiredSlotsByApp[normApp] : [];
    const active = state.accounts.filter(item => item && item.appId === normApp).map(item => item.id);
    let maxSeq = Number.isInteger(state.nextSlotSeqByApp?.[normApp]) ? state.nextSlotSeqByApp[normApp] : 2;
    for (const alias of [...retired, ...active]) {
      const seq = extractWebSlotSuffix(normApp, alias);
      if (seq >= maxSeq) maxSeq = seq + 1;
    }
    return Math.max(2, maxSeq);
  }

  function allocateNextWebContainerSlot(appId) {
    const normApp = canonicalAppId(appId);
    const existingIds = new Set(state.accounts.filter(item => item && item.appId === normApp).map(item => item.id));
    const retiredIds = new Set(Array.isArray(state.retiredSlotsByApp?.[normApp]) ? state.retiredSlotsByApp[normApp] : []);
    let seq = getNextWebSlotSeq(normApp);
    while (seq < 10_000) {
      const candidate = `${normApp}-${seq}`;
      if (!existingIds.has(candidate) && !retiredIds.has(candidate)) {
        state.nextSlotSeqByApp = { ...(state.nextSlotSeqByApp || {}), [normApp]: seq + 1 };
        return candidate;
      }
      seq += 1;
    }
    return sanitizeAliasCandidate('', normApp);
  }

  function retireSlotAliases(appId, aliases = []) {
    const normApp = canonicalAppId(appId);
    if (!supportedAppSet.has(normApp) || !Array.isArray(aliases) || aliases.length === 0) return;
    if (!state.retiredSlotsByApp || typeof state.retiredSlotsByApp !== 'object') state.retiredSlotsByApp = {};
    if (!state.nextSlotSeqByApp || typeof state.nextSlotSeqByApp !== 'object') state.nextSlotSeqByApp = {};
    const existingList = Array.isArray(state.retiredSlotsByApp[normApp]) ? state.retiredSlotsByApp[normApp] : [];
    const merged = new Set(existingList);
    let maxSeq = getNextWebSlotSeq(normApp);
    for (const alias of aliases) {
      if (typeof alias !== 'string' || !aliasPattern.test(alias)) continue;
      merged.add(alias);
      const suffix = extractWebSlotSuffix(normApp, alias);
      if (suffix >= maxSeq) maxSeq = suffix + 1;
    }
    state.retiredSlotsByApp[normApp] = [...merged];
    state.nextSlotSeqByApp[normApp] = maxSeq;
  }

  function enqueueContainerPurge(appId, accountId) {
    if (typeof onPurgeAccountContainer !== 'function' || !appId || !accountId) return;
    const cleanApp = canonicalAppId(appId);
    const cleanSlot = typeof accountId === 'string' && aliasPattern.test(accountId) ? accountId : null;
    if (!cleanSlot) return;
    let p;
    p = Promise.resolve()
      .then(() => onPurgeAccountContainer({
        appId: cleanApp,
        accountSlot: cleanSlot,
        extraSlots: cleanSlot.startsWith(`${cleanApp}-`) ? [] : [`${cleanApp}-${cleanSlot}`],
      }))
      .catch(() => {})
      .finally(() => {
        pendingPurgePromises.delete(p);
      });
    pendingPurgePromises.add(p);
  }

  async function flushPendingPurges() {
    if (pendingPurgePromises.size === 0) return;
    await Promise.allSettled([...pendingPurgePromises]);
  }

  const EXIT_ALLOCATION_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const currentMs = () => (typeof now === 'function' ? now() : Number(now) || Date.now());
  const currentIso = () => new Date(currentMs()).toISOString();

  function effectiveProxyUrl() {
    const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
    return mode === 'safe_tunnel' ? proxyUrlProvider() : null;
  }

  function effectiveDirectAllowed() {
    return environmentModeProvider() === 'own_network';
  }

  function effectiveExitGeo() {
    if (effectiveDirectAllowed()) return null;
    try {
      return (typeof getDefaultExitGeo === 'function' ? getDefaultExitGeo() : exitGeoProvider?.()) || null;
    } catch {
      return null;
    }
  }

  function resolveAccountExitRoute({
    appId = null,
    accountId = null,
    record = null,
    allocationId = null,
    assignIfMissing = true,
    strictDensity = false,
  } = {}) {
    ensureLoaded();
    let target = record;
    const rawApp = typeof appId === 'string' ? appId.trim() : '';
    const mappedApp = rawApp ? canonicalAppId(rawApp) : null;
    const normalizedApp = mappedApp && supportedAppSet.has(mappedApp) ? mappedApp : null;
    if (!target && normalizedApp) {
      const rawAccountId = typeof accountId === 'string' ? accountId.trim() : '';
      if (rawAccountId && aliasPattern.test(rawAccountId)) {
        target = state.accounts.find(item => item.appId === normalizedApp && item.id === rawAccountId) || null;
      }
      const isDefaultAlias = !rawAccountId
        || rawAccountId === 'main'
        || rawAccountId === 'default'
        || rawAccountId === `${normalizedApp}-main`
        || rawAccountId === `${normalizedApp}-default`
        || (rawApp && (rawAccountId === `${rawApp}-main` || rawAccountId === `${rawApp}-default`));
      if (!target && isDefaultAlias) {
        const activeId = state.activeByApp?.[normalizedApp] || null;
        if (activeId) {
          target = state.accounts.find(item => item.appId === normalizedApp && item.id === activeId) || null;
        }
        if (!target) {
          const appAccounts = state.accounts.filter(item => item.appId === normalizedApp);
          if (appAccounts.length === 1) {
            target = appAccounts[0];
          }
        }
      }
    }
    const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
    const baseProxyUrl = mode === 'safe_tunnel' ? effectiveProxyUrl() : null;
    const defaultGeo = mode === 'own_network' ? null : effectiveExitGeo();
    if (!exitPoolScheduler || !exitPoolScheduler.hasExitPool?.()) {
      return Object.freeze({
        mode: 'single_exit',
        proxyUrl: baseProxyUrl,
        localPort: baseProxyUrl ? 17899 : null,
        outboundTag: 'noya-device',
        exitGeo: defaultGeo,
        boundAllocationId: typeof target?.boundAllocationId === 'string' && EXIT_ALLOCATION_UUID_RE.test(target.boundAllocationId)
          ? target.boundAllocationId
          : null,
        activeAllocationId: null,
        role: 'primary',
        health: 'healthy',
        countryCode: defaultGeo?.countryCode || null,
        regionLabel: defaultGeo?.regionLabel || null,
        egressIpMasked: defaultGeo?.egressIpMasked || null,
        failoverActive: false,
        failoverReason: null,
        lockedUntilMs: null,
        familyCount: 0,
        densityThreshold: 3,
        densityWarning: false,
      });
    }
    const effectiveTarget = (!target && allocationId)
      ? (() => {
        const checked = exitPoolScheduler.validateManualPrimaryBinding({
          targetAllocationId: allocationId,
          provider: normalizedApp || '',
          accounts: state.accounts,
          strictExitDensityCap: strictDensity === 'auto' ? state.strictExitDensityCap : Boolean(strictDensity),
        });
        return { appId: normalizedApp || '', boundAllocationId: checked.allocationId };
      })()
      : target;
    const effectiveStrict = strictDensity === 'auto'
      ? (!effectiveTarget && state.strictExitDensityCap === true)
      : Boolean(strictDensity);
    const route = exitPoolScheduler.resolveAccountExitRoute({
      account: effectiveTarget,
      provider: effectiveTarget?.appId || normalizedApp || '',
      accounts: state.accounts,
      defaultExitGeo: defaultGeo,
      strictExitDensityCap: effectiveStrict,
    });
    if (assignIfMissing && target && !target.boundAllocationId && route.boundAllocationId) {
      target.boundAllocationId = route.boundAllocationId;
      try { saveVault(); } catch {}
    }
    return Object.freeze({
      ...route,
      proxyUrl: baseProxyUrl ? route.proxyUrl : null,
      exitGeo: mode === 'own_network' ? null : route.exitGeo,
    });
  }

  function safeProjectExitBinding(record) {
    if (!exitPoolScheduler || !exitPoolScheduler.hasExitPool?.()) return null;
    try {
      const route = resolveAccountExitRoute({
        record,
        assignIfMissing: false,
        strictDensity: false,
      });
      return Object.freeze({
        boundAllocationId: route.boundAllocationId || null,
        activeAllocationId: route.activeAllocationId || null,
        mode: route.mode,
        role: route.role,
        health: route.health,
        countryCode: route.countryCode || null,
        regionLabel: route.regionLabel || null,
        egressIpMasked: route.egressIpMasked || null,
        localPort: route.localPort || null,
        failoverActive: Boolean(route.failoverActive),
        failoverReason: route.failoverReason || null,
        failoverRole: route.failoverRole || (route.failoverActive ? 'standby' : route.role) || null,
        lockedUntilMs: route.lockedUntilMs || null,
        familyCount: route.familyCount || 0,
        densityThreshold: route.densityThreshold || 3,
        densityWarning: Boolean(route.densityWarning),
      });
    } catch (err) {
      return Object.freeze({
        boundAllocationId: typeof record?.boundAllocationId === 'string' ? record.boundAllocationId : null,
        activeAllocationId: null,
        mode: 'multi_exit',
        role: 'primary',
        health: 'unhealthy',
        countryCode: null,
        regionLabel: null,
        egressIpMasked: null,
        localPort: null,
        failoverActive: true,
        failoverReason: err?.code || 'PRIMARY_EXIT_UNAVAILABLE',
        lockedUntilMs: null,
        familyCount: 0,
        densityThreshold: 3,
        densityWarning: false,
        unavailableError: err?.message || '主出口不可用',
      });
    }
  }

  function reportAccountTransportResult(route, { ok = true, error = null } = {}) {
    if (!exitPoolScheduler || !exitPoolScheduler.hasExitPool?.()) return;
    if (!route || route.mode !== 'multi_exit' || route.failoverActive) return;
    if (!route.activeAllocationId || environmentModeProvider() === 'own_network') return;
    try {
      exitPoolScheduler.recordTransportResult(route.activeAllocationId, { ok, error });
    } catch {}
  }

  function upstreamHttp(opts = {}) {
    return httpRequestWithProxy({
      ...opts,
      exitGeo: opts.exitGeo ?? effectiveExitGeo(),
    });
  }

  function requireEncryptionAvailable() {
    if (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable()) {
      throw fail('SECURE_STORE_UNAVAILABLE', '本机安全存储不可用。');
    }
  }

  function pruneDroppedApps() {
    state.accounts = (Array.isArray(state.accounts) ? state.accounts : []).filter(
      item => item && supportedAppSet.has(canonicalAppId(item.appId)),
    );
    const nextActive = {};
    for (const [k, v] of Object.entries(state.activeByApp || {})) {
      const ck = canonicalAppId(k);
      if (supportedAppSet.has(ck) && typeof v === 'string') nextActive[ck] = v;
    }
    state.activeByApp = nextActive;
    state.groups = Array.isArray(state.groups) ? state.groups : [];
    state.autoRefreshMinutes = [0, 2, 5, 10, 15, 30, 60].includes(state.autoRefreshMinutes) ? state.autoRefreshMinutes : 0;
    state.activeAppId = typeof state.activeAppId === 'string' && supportedAppSet.has(canonicalAppId(state.activeAppId))
      ? canonicalAppId(state.activeAppId)
      : null;
    state.customDataDirs = state.customDataDirs && typeof state.customDataDirs === 'object' ? state.customDataDirs : {};
    state.webContainerEngine = ['electron', 'chrome_app'].includes(state.webContainerEngine) ? state.webContainerEngine : 'electron';
    state.antigravityComposerCapsule = state.antigravityComposerCapsule === true;
    state.codexComposerCapsule = state.codexComposerCapsule === true;
    state.floatingQuotaCard = state.floatingQuotaCard === true;
    state.strictExitDensityCap = state.strictExitDensityCap === true;
    const cutoffMs = currentMs() - RECYCLE_BIN_RETENTION_MS;
    state.deletedAccounts = (Array.isArray(state.deletedAccounts) ? state.deletedAccounts : [])
      .filter(entry => entry && typeof entry === 'object' && entry.record && supportedAppSet.has(canonicalAppId(entry.originalAppId || entry.record.appId)))
      .filter(entry => {
        const ts = Date.parse(entry.deletedAt || '');
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .slice(0, MAX_RECYCLE_BIN_ENTRIES);
  }

  function sha256Trimmed(val) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    return crypto.createHash('sha256').update(trimmed).digest('hex');
  }

  function decodeIdTokenEmailSync(idToken) {
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length < 2) return null;
    try {
      const norm = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const pad = (4 - (norm.length % 4)) % 4;
      const obj = JSON.parse(Buffer.from(norm + '='.repeat(pad), 'base64').toString('utf8'));
      const em = cleanText(obj?.email || '', 160);
      return em && em.includes('@') ? em : null;
    } catch {
      return null;
    }
  }

  function normalizeEmailKey(value) {
    if (typeof value !== 'string') return null;
    const cleaned = cleanText(value, 160).toLowerCase();
    return cleaned && cleaned.includes('@') ? cleaned : null;
  }

  function extractDisplayEmail(record) {
    if (!record || typeof record !== 'object') return null;
    const direct = cleanText(record.email || '', 160);
    if (direct && direct.includes('@')) return direct;
    const fromJwt = decodeIdTokenEmailSync(record.idToken) || decodeIdTokenEmailSync(record.snapshot?.idToken);
    if (fromJwt && fromJwt.includes('@')) return fromJwt;
    return null;
  }

  function extractRecordEmail(record) {
    return normalizeEmailKey(extractDisplayEmail(record));
  }

  function hasContradictoryIdentity(record) {
    if (!record || typeof record !== 'object') return false;
    const fieldEmail = normalizeEmailKey(record.email);
    const jwtEmail = normalizeEmailKey(decodeIdTokenEmailSync(record.idToken));
    return Boolean(fieldEmail && jwtEmail && fieldEmail !== jwtEmail);
  }

  function extractRecordViewerId(record, fallbackAppId = null) {
    if (!record || typeof record !== 'object') return null;
    const appId = canonicalAppId(record.appId || fallbackAppId || '');
    if (appId !== 'metamuse') return null;
    return normalizeMetaMuseViewerId(record.extraMeta?.viewerId ?? record.extraMeta?.viewer_id);
  }

  function extractRefreshTokenHash(record) {
    if (!record || typeof record !== 'object') return null;
    return sha256Trimmed(record.refreshToken || record.snapshot?.refreshToken);
  }

  function extractOAuthTokenHash(record) {
    if (!record || typeof record !== 'object') return null;
    return sha256Trimmed(record.oauthToken || record.snapshot?.accessToken);
  }

  function isPlaceholderAccountLabel(lbl, id = null) {
    if (!lbl || typeof lbl !== 'string') return true;
    const trimmed = lbl.trim();
    if (!trimmed) return true;
    if (id && trimmed === id) return true;
    return trimmed === '本机已登录会话'
      || trimmed.includes('尚未登录')
      || trimmed.endsWith('本机账号')
      || /已授权会话|默认安全容器|^Claude(?:\s+Web)?\s*\(|^ChatGPT\s*\(|^Meta\s*Muse\s*\(/i.test(trimmed);
  }

  function mergeTagsUnique(existingTags, incomingTags) {
    return sanitizeTags([
      ...(Array.isArray(existingTags) ? existingTags : []),
      ...(Array.isArray(incomingTags) ? incomingTags : []),
    ]);
  }

  function mergeSwitchHistory(primaryHistory, secondaryHistory) {
    const combined = [
      ...(Array.isArray(primaryHistory) ? primaryHistory : []),
      ...(Array.isArray(secondaryHistory) ? secondaryHistory : []),
    ]
      .map(normalizeSwitchHistoryEntry)
      .filter(Boolean);
    const seen = new Set();
    const unique = [];
    for (const entry of combined) {
      const key = `${entry.at}|${entry.action || 'switch'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(entry);
    }
    unique.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
    return unique.slice(0, MAX_SWITCH_HISTORY);
  }

  function pickRicherPlan(incomingPlan, existingPlan, { hasFreshQuotas = false } = {}) {
    const inc = cleanText(incomingPlan || '', 48) || null;
    const cur = cleanText(existingPlan || '', 48) || null;
    if (!inc) return cur;
    if (!cur) return inc;
    if (inc.toUpperCase() === 'FREE' && cur.toUpperCase() !== 'FREE' && !hasFreshQuotas) return cur;
    return inc;
  }

  function pickLaterIso(a, b) {
    if (!a) return b || null;
    if (!b) return a || null;
    const ta = Date.parse(a) || 0;
    const tb = Date.parse(b) || 0;
    return tb > ta ? b : a;
  }

  function pickEarlierIso(a, b) {
    if (!a) return b || null;
    if (!b) return a || null;
    const ta = Date.parse(a) || 0;
    const tb = Date.parse(b) || 0;
    if (ta && tb) return tb < ta ? b : a;
    return a || b;
  }

  // Unified same-app canonical identity matcher used across OAuth, importToken, importJson,
  // manual add, and importLocal. Never matches across different appIds.
  function findCanonicalAccountMatch(appId, candidate, { explicitAlias = null, allowExplicitOverwrite = false } = {}) {
    const normalizedApp = canonicalAppId(appId);
    const candEmail = extractRecordEmail(candidate);
    const candViewerId = extractRecordViewerId(candidate, normalizedApp);
    const candRtHash = extractRefreshTokenHash(candidate);
    const candAtHash = extractOAuthTokenHash(candidate);

    const sameAppIndices = [];
    for (let i = 0; i < state.accounts.length; i += 1) {
      if (state.accounts[i]?.appId === normalizedApp) sameAppIndices.push(i);
    }
    if (!sameAppIndices.length) return null;

    // (a) Same normalized email within the same appId (never match poisoned/contradictory slots by identity)
    if (candEmail) {
      for (const idx of sameAppIndices) {
        const item = state.accounts[idx];
        if (hasContradictoryIdentity(item)) continue;
        const itemEmail = extractRecordEmail(item);
        if (itemEmail && itemEmail === candEmail) {
          return { index: idx, record: item, matchedBy: 'email' };
        }
      }
    }

    // (b) Same normalized Meta Muse viewerId within metamuse
    if (candViewerId) {
      for (const idx of sameAppIndices) {
        const item = state.accounts[idx];
        if (hasContradictoryIdentity(item)) continue;
        const itemViewerId = extractRecordViewerId(item, normalizedApp);
        if (itemViewerId && itemViewerId === candViewerId) {
          return { index: idx, record: item, matchedBy: 'viewer_id' };
        }
      }
    }

    // (c) Same refreshToken SHA-256 or oauthToken SHA-256 within same appId (only when no email conflict)
    if (candRtHash) {
      for (const idx of sameAppIndices) {
        const item = state.accounts[idx];
        if (hasContradictoryIdentity(item)) continue;
        const itemRtHash = extractRefreshTokenHash(item);
        if (!itemRtHash || itemRtHash !== candRtHash) continue;
        const itemEmail = extractRecordEmail(item);
        if (candEmail && itemEmail && itemEmail !== candEmail) continue;
        return { index: idx, record: item, matchedBy: 'refresh_token' };
      }
    }
    if (candAtHash) {
      for (const idx of sameAppIndices) {
        const item = state.accounts[idx];
        if (hasContradictoryIdentity(item)) continue;
        const itemAtHash = extractOAuthTokenHash(item);
        if (!itemAtHash || itemAtHash !== candAtHash) continue;
        const itemEmail = extractRecordEmail(item);
        if (candEmail && itemEmail && itemEmail !== candEmail) continue;
        return { index: idx, record: item, matchedBy: 'oauth_token' };
      }
    }

    // (d) Exact same (appId, id / explicitAlias)
    const targetId = explicitAlias || candidate?.id || null;
    if (targetId) {
      for (const idx of sameAppIndices) {
        const item = state.accounts[idx];
        if (item.id !== targetId) continue;
        const itemEmail = extractRecordEmail(item);
        if (allowExplicitOverwrite || !candEmail || !itemEmail || itemEmail === candEmail) {
          return { index: idx, record: item, matchedBy: 'id' };
        }
      }
    }
    return null;
  }

  function statusPriorityRank(status) {
    if (status === 'ready') return 3;
    if (status === 'verification_required') return 2;
    if (status === 'invalid') return 1;
    if (status === 'banned') return 0;
    return 1;
  }

  function accountRichnessScore(rec) {
    let score = 0;
    if (extractRefreshTokenHash(rec)) score += 4;
    if (extractOAuthTokenHash(rec)) score += 2;
    if (Array.isArray(rec?.quotas) && rec.quotas.length > 0) score += 1;
    return score;
  }

  function compareDuplicateCandidates(a, b, activeId, originalIndex) {
    const aActive = a.id === activeId ? 1 : 0;
    const bActive = b.id === activeId ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const aStatus = statusPriorityRank(a.status);
    const bStatus = statusPriorityRank(b.status);
    if (aStatus !== bStatus) return bStatus - aStatus;

    const aUpdated = Date.parse(a.updatedAt || a.lastCheckedAt || a.createdAt || '') || 0;
    const bUpdated = Date.parse(b.updatedAt || b.lastCheckedAt || b.createdAt || '') || 0;
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;

    const aRich = accountRichnessScore(a);
    const bRich = accountRichnessScore(b);
    if (aRich !== bRich) return bRich - aRich;

    return (originalIndex.get(a) ?? 0) - (originalIndex.get(b) ?? 0);
  }

  function mergeDuplicateIntoWinner(winner, loser) {
    const winnerEmail = extractDisplayEmail(winner);
    const loserEmail = extractDisplayEmail(loser);
    const resolvedEmail = winnerEmail || loserEmail || null;
    if (resolvedEmail && winner.email !== resolvedEmail) winner.email = resolvedEmail;

    const winnerViewerId = extractRecordViewerId(winner);
    const loserViewerId = extractRecordViewerId(loser);
    const resolvedViewerId = winnerViewerId || loserViewerId || null;

    if (isPlaceholderAccountLabel(winner.label, winner.id)) {
      if (resolvedEmail) {
        winner.label = resolvedEmail;
      } else if (winner.appId === 'metamuse' && resolvedViewerId) {
        winner.label = `Meta Muse · ID ${resolvedViewerId}`;
      } else if (loser.label && !isPlaceholderAccountLabel(loser.label, loser.id)) {
        winner.label = loser.label;
      }
    }

    winner.tags = mergeTagsUnique(winner.tags, loser.tags);
    const winnerNote = cleanText(winner.note || '', 240);
    const loserNote = cleanText(loser.note || '', 240);
    winner.note = winnerNote || loserNote || '';
    winner.switchHistory = mergeSwitchHistory(winner.switchHistory, loser.switchHistory);

    if (!winner.refreshToken && loser.refreshToken) winner.refreshToken = loser.refreshToken;
    if (!winner.oauthToken && loser.oauthToken) winner.oauthToken = loser.oauthToken;
    if (!winner.idToken && loser.idToken) winner.idToken = loser.idToken;
    if (!winner.tokenExpiry && loser.tokenExpiry) winner.tokenExpiry = loser.tokenExpiry;
    if (!winner.projectId && loser.projectId) winner.projectId = loser.projectId;
    if (!winner.snapshot && loser.snapshot) winner.snapshot = loser.snapshot;

    winner.plan = pickRicherPlan(winner.plan, loser.plan, {
      hasFreshQuotas: Array.isArray(winner.quotas) && winner.quotas.length > 0,
    });
    if ((!Array.isArray(winner.quotas) || !winner.quotas.length) && Array.isArray(loser.quotas) && loser.quotas.length) {
      winner.quotas = loser.quotas;
      if (winner.status === 'ready') winner.quotaState = 'synced';
    }
    if ((!Array.isArray(winner.modelQuotas) || !winner.modelQuotas.length) && Array.isArray(loser.modelQuotas) && loser.modelQuotas.length) {
      winner.modelQuotas = loser.modelQuotas;
      if (winner.status === 'ready') winner.quotaState = 'synced';
    }
    if ((!Array.isArray(winner.credits) || !winner.credits.length) && Array.isArray(loser.credits) && loser.credits.length) {
      winner.credits = loser.credits;
    }

    winner.extraMeta = {
      ...(loser.extraMeta && typeof loser.extraMeta === 'object' ? loser.extraMeta : {}),
      ...(winner.extraMeta && typeof winner.extraMeta === 'object' ? winner.extraMeta : {}),
      ...(resolvedViewerId ? { viewerId: resolvedViewerId } : {}),
    };

    if (winner.status === 'ready') {
      winner.verificationUrl = null;
    } else if (!winner.verificationUrl && loser.verificationUrl) {
      winner.verificationUrl = sanitizeVerificationUrl(loser.verificationUrl);
    }
    if (!VERIFY_PROFILE_KEY_PATTERN.test(String(winner.verifyProfileKey || '')) && VERIFY_PROFILE_KEY_PATTERN.test(String(loser.verifyProfileKey || ''))) {
      winner.verifyProfileKey = loser.verifyProfileKey;
    }

    winner.createdAt = pickEarlierIso(winner.createdAt, loser.createdAt);
    winner.updatedAt = pickLaterIso(winner.updatedAt, loser.updatedAt);
    winner.lastCheckedAt = pickLaterIso(winner.lastCheckedAt, loser.lastCheckedAt);
    winner.lastSwitchedAt = pickLaterIso(winner.lastSwitchedAt, loser.lastSwitchedAt);
  }

  // Deterministically compacts historical duplicate accounts strictly within each appId.
  // Rewrites state.groups[].accountKeys and state.activeByApp[appId] when losers are merged into winners.
  function deduplicateAccounts({ skipSave = false } = {}) {
    if (!Array.isArray(state.accounts) || state.accounts.length < 2) return false;

    const originalIndex = new Map();
    const byApp = new Map();
    for (let i = 0; i < state.accounts.length; i += 1) {
      const rec = state.accounts[i];
      if (!rec || typeof rec !== 'object') continue;
      originalIndex.set(rec, i);
      const appId = canonicalAppId(rec.appId);
      if (!byApp.has(appId)) byApp.set(appId, []);
      byApp.get(appId).push(rec);
    }

    const removedSet = new Set();
    const keyRedirects = new Map();
    let changed = false;

    for (const [appId, records] of byApp.entries()) {
      if (records.length < 2) continue;

      // Safe union-find within this single appId; never merges two clusters with conflicting emails.
      const n = records.length;
      const parent = Array.from({ length: n }, (_, idx) => idx);
      const clusterEmail = records.map(rec => extractRecordEmail(rec));

      const findRoot = x => {
        let cur = x;
        while (parent[cur] !== cur) {
          parent[cur] = parent[parent[cur]];
          cur = parent[cur];
        }
        return cur;
      };
      const tryUnion = (a, b) => {
        const ra = findRoot(a);
        const rb = findRoot(b);
        if (ra === rb) return;
        const ea = clusterEmail[ra];
        const eb = clusterEmail[rb];
        if (ea && eb && ea !== eb) return;
        parent[rb] = ra;
        clusterEmail[ra] = ea || eb || null;
      };

      const emailFirst = new Map();
      const viewerFirst = new Map();
      const rtFirst = new Map();
      const atFirst = new Map();
      const idFirst = new Map();

      for (let i = 0; i < n; i += 1) {
        const rec = records[i];
        // Never cluster/merge a record whose email contradicts its own idToken (poisoned/ambiguous slot),
        // preventing cross-account contamination of healthy accounts.
        if (hasContradictoryIdentity(rec)) continue;
        const em = clusterEmail[i];
        if (em) {
          if (emailFirst.has(em)) tryUnion(emailFirst.get(em), i);
          else emailFirst.set(em, i);
        }
        const vid = extractRecordViewerId(rec, appId);
        if (vid) {
          if (viewerFirst.has(vid)) tryUnion(viewerFirst.get(vid), i);
          else viewerFirst.set(vid, i);
        }
        if (rec.id) {
          if (idFirst.has(rec.id)) tryUnion(idFirst.get(rec.id), i);
          else idFirst.set(rec.id, i);
        }
      }
      for (let i = 0; i < n; i += 1) {
        const rec = records[i];
        if (hasContradictoryIdentity(rec)) continue;
        const rt = extractRefreshTokenHash(rec);
        if (rt) {
          if (rtFirst.has(rt)) tryUnion(rtFirst.get(rt), i);
          else rtFirst.set(rt, i);
        }
        const at = extractOAuthTokenHash(rec);
        if (at) {
          if (atFirst.has(at)) tryUnion(atFirst.get(at), i);
          else atFirst.set(at, i);
        }
      }

      const clusters = new Map();
      for (let i = 0; i < n; i += 1) {
        const r = findRoot(i);
        if (!clusters.has(r)) clusters.set(r, []);
        clusters.get(r).push(records[i]);
      }

      const activeId = state.activeByApp[appId] || null;
      for (const members of clusters.values()) {
        if (members.length < 2) continue;
        members.sort((a, b) => compareDuplicateCandidates(a, b, activeId, originalIndex));
        const [winner, ...losers] = members;
        for (const loser of losers) {
          mergeDuplicateIntoWinner(winner, loser);
          removedSet.add(loser);
          if (loser.id && loser.id !== winner.id) {
            keyRedirects.set(`${appId}:${loser.id}`, `${appId}:${winner.id}`);
          }
          if (state.activeByApp[appId] === loser.id) {
            state.activeByApp[appId] = winner.id;
          }
        }
        changed = true;
      }
    }

    if (!changed) return false;

    state.accounts = state.accounts.filter(rec => !removedSet.has(rec));
    if (keyRedirects.size > 0 && Array.isArray(state.groups)) {
      for (const group of state.groups) {
        if (!Array.isArray(group?.accountKeys)) continue;
        const rewritten = [];
        const seen = new Set();
        for (const rawKey of group.accountKeys) {
          const nextKey = keyRedirects.get(rawKey) || rawKey;
          if (!nextKey || seen.has(nextKey)) continue;
          seen.add(nextKey);
          rewritten.push(nextKey);
        }
        group.accountKeys = rewritten;
      }
    }

    if (!skipSave) {
      try { saveVault(); } catch {}
    }
    return true;
  }

  function resolveLocalEmailSync(appId, record) {
    const fromTok = decodeIdTokenEmailSync(record?.idToken);
    if (fromTok) return fromTok;
    try {
      if (appId === 'antigravity' || appId === 'gemini-cli') {
        const hints = readAntigravityActiveHints({
          platform: platform === 'windows' ? 'win32' : platform,
          homeDir,
          appDataDir,
        });
        if (hints.email) return hints.email;
        if (hints.appStorageEmail) return hints.appStorageEmail;
      } else if (appId === 'codex' || appId === 'codex-desktop') {
        for (const authPath of [
          path.join(homeDir, '.codex', 'auth.json'),
          path.join(homeDir, '.codex-cli', 'auth.json'),
        ]) {
          if (!existsSync(authPath)) continue;
          const obj = JSON.parse(readFileSync(authPath, 'utf8'));
          const em = decodeIdTokenEmailSync(obj?.tokens?.id_token) || cleanText(obj?.email || '', 160);
          if (em && em.includes('@')) return em;
        }
      } else if (appId === 'claude-code' || appId === 'claude-desktop') {
        const ccPath = path.join(homeDir, '.claude.json');
        if (existsSync(ccPath)) {
          const obj = JSON.parse(readFileSync(ccPath, 'utf8'));
          const em = cleanText(obj?.oauthAccount?.emailAddress || '', 160);
          if (em && em.includes('@')) return em;
        }
      } else if (appId === 'grok-cli') {
        const grokPath = path.join(homeDir, '.grok', 'auth.json');
        if (existsSync(grokPath)) {
          const parsed = JSON.parse(readFileSync(grokPath, 'utf8'));
          const activeScope = parsed?.default || parsed?.activeScope || null;
          const entry = (activeScope && parsed?.scopes?.[activeScope])
            || (parsed?.scopes && Object.values(parsed.scopes)[0])
            || parsed;
          const em = cleanText(entry?.email || parsed?.email || '', 160);
          if (em && em.includes('@')) return em;
        }
      }
    } catch {}
    return null;
  }

  function hydratePlaceholderIdentities({ skipSave = false } = {}) {
    let changed = false;
    for (const rec of state.accounts) {
      if (!rec) continue;
      const isPlaceholder = !rec.email
        || rec.label === '本机已登录会话'
        || (typeof rec.label === 'string' && (rec.label.includes('尚未登录') || rec.label.endsWith('本机账号')));
      if (!isPlaceholder) continue;
      const resolved = resolveLocalEmailSync(rec.appId, rec);
      if (resolved && (rec.email !== resolved || rec.label !== resolved)) {
        rec.email = resolved;
        rec.label = resolved;
        changed = true;
      }
    }
    const compacted = changed ? deduplicateAccounts({ skipSave: true }) : false;
    if ((changed || compacted) && !skipSave) {
      try { saveVault(); } catch {}
    }
    return changed || compacted;
  }

  function ensureLoaded() {
    if (loaded) return;
    if (!existsSync(filePath)) {
      loaded = true;
      return;
    }
    requireEncryptionAvailable();
    try {
      const cipher = readFileSync(filePath);
      const plain = safeStorage.decryptString(cipher);
      const parsed = JSON.parse(plain);
      if (parsed && parsed.version === 1 && Array.isArray(parsed.accounts) && parsed.activeByApp && typeof parsed.activeByApp === 'object') {
        state = {
          version: 1,
          accounts: parsed.accounts,
          deletedAccounts: Array.isArray(parsed.deletedAccounts) ? parsed.deletedAccounts : [],
          activeByApp: parsed.activeByApp,
          retiredSlotsByApp: normalizeRetiredSlotsMap(parsed.retiredSlotsByApp),
          nextSlotSeqByApp: normalizeNextSlotSeqMap(parsed.nextSlotSeqByApp),
          totpEntries: Array.isArray(parsed.totpEntries) ? parsed.totpEntries : [],
          totpHistory: Array.isArray(parsed.totpHistory) ? parsed.totpHistory : [],
          groups: Array.isArray(parsed.groups) ? parsed.groups : [],
          autoRefreshMinutes: Number.isInteger(parsed.autoRefreshMinutes) ? parsed.autoRefreshMinutes : 0,
          activeAppId: typeof parsed.activeAppId === 'string' && supportedAppSet.has(canonicalAppId(parsed.activeAppId))
            ? canonicalAppId(parsed.activeAppId)
            : null,
          customDataDirs: parsed.customDataDirs && typeof parsed.customDataDirs === 'object' ? parsed.customDataDirs : {},
          webContainerEngine: ['electron', 'chrome_app'].includes(parsed.webContainerEngine) ? parsed.webContainerEngine : 'electron',
          antigravityComposerCapsule: parsed.antigravityComposerCapsule === true,
          codexComposerCapsule: parsed.codexComposerCapsule === true,
          floatingQuotaCard: parsed.floatingQuotaCard === true,
          strictExitDensityCap: parsed.strictExitDensityCap === true,
        };
        pruneDroppedApps();
        let backfilledDeviceIdentity = false;
        for (const rec of state.accounts) {
          if (rec && typeof rec === 'object') {
            if (typeof rec.boundAllocationId === 'string' && !EXIT_ALLOCATION_UUID_RE.test(rec.boundAllocationId)) {
              rec.boundAllocationId = null;
            }
            const missingMediaSalt = !rec.deviceIdentity?.mediaDeviceIdSalt;
            const normId = normalizeDeviceIdentity(rec.deviceIdentity);
            if (normId) {
              rec.deviceIdentity = normId;
              if (missingMediaSalt) backfilledDeviceIdentity = true;
            } else {
              rec.deviceIdentity = generateDeviceIdentity();
              backfilledDeviceIdentity = true;
            }
          }
        }
        const hydrated = hydratePlaceholderIdentities({ skipSave: true });
        const compacted = deduplicateAccounts({ skipSave: true });
        if (hydrated || compacted || backfilledDeviceIdentity) {
          try { saveVault(); } catch {}
        }
      }
      loaded = true;
    } catch {
      state = {
        version: 1,
        accounts: [],
        deletedAccounts: [],
        activeByApp: {},
        retiredSlotsByApp: {},
        nextSlotSeqByApp: {},
        totpEntries: [],
        totpHistory: [],
        groups: [],
        autoRefreshMinutes: 0,
        activeAppId: null,
        customDataDirs: {},
        webContainerEngine: 'electron',
        antigravityComposerCapsule: false,
        codexComposerCapsule: false,
        floatingQuotaCard: false,
        strictExitDensityCap: false,
      };
      loaded = true;
    }
  }

  function saveVault() {
    requireEncryptionAvailable();
    const encrypted = safeStorage.encryptString(JSON.stringify(state));
    atomicWriteBuffer(filePath, encrypted);
  }

  function assertAppId(appId) {
    const normalized = canonicalAppId(appId);
    if (typeof normalized !== 'string' || !supportedAppSet.has(normalized)) {
      throw fail('ACCOUNT_APP_UNSUPPORTED', '不支持的应用标识。');
    }
    return normalized;
  }

  function assertAlias(alias) {
    if (typeof alias !== 'string' || !aliasPattern.test(alias)) {
      throw fail('ACCOUNT_ALIAS_INVALID', '账号标识只能使用小写字母、数字、下划线或短横线。');
    }
    return alias;
  }

  function projectOne(item) {
    return projectAccount(
      item,
      state.activeByApp[item.appId] || null,
      state.groups,
      safeProjectExitBinding(item),
    );
  }

  function reconcileStickyExitBindings({ skipSave = false } = {}) {
    ensureLoaded();
    if (!exitPoolScheduler || !exitPoolScheduler.hasExitPool?.()) return false;
    const pool = exitPoolScheduler.getPoolStatus({ accounts: state.accounts });
    const primaries = Array.isArray(pool?.exits) ? pool.exits.filter(item => item && item.role === 'primary') : [];
    if (primaries.length === 0) return false;
    const primaryIds = new Set(primaries.map(item => item.allocationId));
    let dirty = false;
    for (const rec of state.accounts) {
      if (!rec || typeof rec !== 'object') continue;
      if (rec.boundAllocationId && primaryIds.has(rec.boundAllocationId)) continue;
      let chosen = null;
      try {
        const pick = exitPoolScheduler.selectPrimaryForNewAccount({
          provider: rec.appId,
          accounts: state.accounts,
          strictExitDensityCap: false,
          excludeAccountId: rec.id,
        });
        chosen = pick?.exit || null;
      } catch {
        chosen = primaries.find(item => item.health === 'healthy') || primaries[0] || null;
      }
      if (chosen?.allocationId && rec.boundAllocationId !== chosen.allocationId) {
        rec.boundAllocationId = chosen.allocationId;
        dirty = true;
      }
    }
    if (dirty && !skipSave) {
      try { saveVault(); } catch {}
    }
    return dirty;
  }

  function onExitPoolUpdated() {
    ensureLoaded();
    return reconcileStickyExitBindings();
  }

  function list(appId = null) {
    ensureLoaded();
    hydratePlaceholderIdentities();
    reconcileStickyExitBindings();
    const filterApp = appId ? assertAppId(appId) : null;
    const filtered = state.accounts
      .filter(item => !filterApp || item.appId === filterApp)
      .map(projectOne);
    const nextSlotByApp = {};
    for (const webAppId of webContainerApps) {
      const existingIds = new Set(state.accounts.filter(item => item && item.appId === webAppId).map(item => item.id));
      const retiredIds = new Set(Array.isArray(state.retiredSlotsByApp?.[webAppId]) ? state.retiredSlotsByApp[webAppId] : []);
      if (!existingIds.has('main') && !retiredIds.has('main')) {
        nextSlotByApp[webAppId] = 'main';
      } else {
        let seq = getNextWebSlotSeq(webAppId);
        while (seq < 10_000 && (existingIds.has(`${webAppId}-${seq}`) || retiredIds.has(`${webAppId}-${seq}`))) {
          seq += 1;
        }
        nextSlotByApp[webAppId] = `${webAppId}-${seq}`;
      }
    }
    return Object.freeze({
      accounts: Object.freeze(filtered),
      activeByApp: Object.freeze({ ...state.activeByApp }),
      groups: Object.freeze(state.groups.map(g => ({ ...g, accountKeys: [...(g.accountKeys || [])] }))),
      nextSlotByApp: Object.freeze(nextSlotByApp),
    });
  }

  function upsertRecord(record, { allowExplicitOverwrite = false } = {}) {
    ensureLoaded();
    const resolvedIncomingEmail = extractDisplayEmail(record);
    const incomingViewerId = extractRecordViewerId(record);
    const match = findCanonicalAccountMatch(record.appId, {
      ...record,
      ...(resolvedIncomingEmail ? { email: resolvedIncomingEmail } : {}),
    }, { allowExplicitOverwrite: Boolean(allowExplicitOverwrite && !resolvedIncomingEmail) });
    let resolvedId = record.id;
    if (match) {
      const idx = match.index;
      const existing = match.record;
      resolvedId = existing.id;
      const nextEmail = resolvedIncomingEmail || extractDisplayEmail(existing) || existing.email || null;
      const nextViewerId = incomingViewerId || extractRecordViewerId(existing);
      const rawIncomingLabel = record.label || existing.label;
      const incomingIsPlaceholder = isPlaceholderAccountLabel(record.label, record.id);
      const existingIsPlaceholder = isPlaceholderAccountLabel(existing.label, existing.id);
      const shouldPromoteEmailToLabel = Boolean(nextEmail && isPlaceholderAccountLabel(rawIncomingLabel, record.id));
      const shouldPromoteViewerLabel = Boolean(!nextEmail && record.appId === 'metamuse' && nextViewerId && isPlaceholderAccountLabel(rawIncomingLabel, record.id));
      const finalLabel = shouldPromoteEmailToLabel
        ? nextEmail
        : shouldPromoteViewerLabel
          ? `Meta Muse · ID ${nextViewerId}`
          : (incomingIsPlaceholder && !existingIsPlaceholder ? existing.label : rawIncomingLabel);
      const mergedExtraMeta = {
        ...(existing.extraMeta || {}),
        ...(record.extraMeta || {}),
        ...(nextViewerId ? { viewerId: nextViewerId } : {}),
      };
      const incomingHasQuotas = Array.isArray(record.quotas) && record.quotas.length > 0;
      const incomingHasModelQuotas = Array.isArray(record.modelQuotas) && record.modelQuotas.length > 0;
      const incomingIsManualOnly = record.source === 'manual'
        && !record.oauthToken
        && !record.refreshToken
        && !record.idToken
        && !record.snapshot;
      const nextStatus = incomingIsManualOnly && existing.status
        ? existing.status
        : (record.status || existing.status || 'ready');
      const nextQuotas = incomingHasQuotas
        ? record.quotas
        : (nextStatus !== 'ready' && Array.isArray(record.quotas)
          ? record.quotas
          : (Array.isArray(existing.quotas) && existing.quotas.length
            ? existing.quotas
            : (Array.isArray(record.quotas) ? record.quotas : [])));
      const nextModelQuotas = incomingHasModelQuotas
        ? record.modelQuotas
        : (nextStatus !== 'ready' && Array.isArray(record.modelQuotas)
          ? record.modelQuotas
          : (Array.isArray(existing.modelQuotas) && existing.modelQuotas.length
            ? existing.modelQuotas
            : (Array.isArray(record.modelQuotas) ? record.modelQuotas : [])));
      const nextCredits = Array.isArray(record.credits) && record.credits.length
        ? record.credits
        : (Array.isArray(existing.credits) && existing.credits.length
          ? existing.credits
          : (Array.isArray(record.credits) ? record.credits : []));
      const nextQuotaState = (nextQuotas.length || nextModelQuotas.length) && nextStatus === 'ready'
        ? 'synced'
        : (nextStatus !== 'ready'
          ? (record.quotaState || 'refresh_failed')
          : (existing.quotaState === 'synced' && ((Array.isArray(existing.quotas) && existing.quotas.length) || (Array.isArray(existing.modelQuotas) && existing.modelQuotas.length))
            && (record.quotaState === 'container_ready' || record.quotaState === 'local_detected' || record.quotaState === 'session_only')
            ? 'synced'
            : (record.quotaState || existing.quotaState)));
      const nextNote = cleanText(record.note || '', 240) || cleanText(existing.note || '', 240) || '';
      const stableDeviceIdentity = normalizeDeviceIdentity(existing.deviceIdentity)
        || normalizeDeviceIdentity(record.deviceIdentity)
        || generateDeviceIdentity();
      state.accounts[idx] = {
        ...existing,
        ...record,
        id: resolvedId,
        deviceIdentity: stableDeviceIdentity,
        email: nextEmail,
        label: finalLabel,
        source: incomingIsManualOnly && existing.source ? existing.source : (record.source || existing.source),
        status: nextStatus,
        plan: pickRicherPlan(record.plan, existing.plan, { hasFreshQuotas: incomingHasQuotas || incomingHasModelQuotas }),
        oauthToken: record.oauthToken || existing.oauthToken || null,
        refreshToken: record.refreshToken || existing.refreshToken || null,
        idToken: record.idToken || existing.idToken || null,
        tokenExpiry: record.tokenExpiry || existing.tokenExpiry || null,
        projectId: record.projectId || existing.projectId || null,
        snapshot: record.snapshot || existing.snapshot || null,
        quotas: nextQuotas,
        modelQuotas: nextModelQuotas,
        credits: nextCredits,
        quotaState: nextQuotaState,
        tags: mergeTagsUnique(existing.tags, record.tags),
        note: nextNote,
        switchHistory: mergeSwitchHistory(existing.switchHistory, record.switchHistory),
        lastError: nextStatus === 'ready'
          ? null
          : (record.lastError !== undefined ? record.lastError : existing.lastError ?? null),
        verificationUrl: nextStatus === 'ready'
          ? null
          : (record.verificationUrl !== undefined ? sanitizeVerificationUrl(record.verificationUrl) : (existing.verificationUrl ?? null)),
        verifyProfileKey: VERIFY_PROFILE_KEY_PATTERN.test(String(record.verifyProfileKey || ''))
          ? record.verifyProfileKey
          : (VERIFY_PROFILE_KEY_PATTERN.test(String(existing.verifyProfileKey || '')) ? existing.verifyProfileKey : null),
        boundAllocationId: typeof record.boundAllocationId === 'string' && EXIT_ALLOCATION_UUID_RE.test(record.boundAllocationId)
          ? record.boundAllocationId
          : (typeof existing.boundAllocationId === 'string' && EXIT_ALLOCATION_UUID_RE.test(existing.boundAllocationId)
            ? existing.boundAllocationId
            : null),
        extraMeta: mergedExtraMeta,
        createdAt: existing.createdAt || record.createdAt || currentIso(),
        updatedAt: record.updatedAt || currentIso(),
        lastCheckedAt: pickLaterIso(record.lastCheckedAt, existing.lastCheckedAt),
        lastSwitchedAt: pickLaterIso(record.lastSwitchedAt, existing.lastSwitchedAt),
      };
      if (nextStatus === 'ready' || nextStatus === 'banned' || nextStatus === 'invalid') {
        clearVerificationUrlFresh(record.appId, resolvedId);
      }
    } else {
      const countForApp = state.accounts.filter(item => item.appId === record.appId).length;
      if (countForApp >= MAX_ACCOUNTS_PER_APP) {
        throw fail('ACCOUNT_LIMIT_REACHED', `单个应用最多托管 ${MAX_ACCOUNTS_PER_APP} 个账号。`);
      }
      if (state.accounts.some(item => item.appId === record.appId && item.id === resolvedId)) {
        resolvedId = allocateAliasCandidate(
          record.appId,
          { email: resolvedIncomingEmail || record.email || null, label: record.label || '' },
          null,
        );
      }
      const nextExtraMeta = {
        ...(record.extraMeta || {}),
        ...(incomingViewerId ? { viewerId: incomingViewerId } : {}),
      };
      const isOrigPlaceholder = isPlaceholderAccountLabel(record.label, record.id);
      const finalLabel = resolvedIncomingEmail && isOrigPlaceholder
        ? resolvedIncomingEmail
        : (!resolvedIncomingEmail && record.appId === 'metamuse' && incomingViewerId && isOrigPlaceholder)
          ? `Meta Muse · ID ${incomingViewerId}`
          : (isOrigPlaceholder && record.label === record.id ? resolvedId : record.label);
      const stableDeviceIdentity = normalizeDeviceIdentity(record.deviceIdentity) || generateDeviceIdentity();
      state.accounts.push({
        tags: [],
        note: '',
        credits: [],
        switchHistory: [],
        lastError: null,
        boundAllocationId: null,
        ...record,
        id: resolvedId,
        deviceIdentity: stableDeviceIdentity,
        boundAllocationId: typeof record.boundAllocationId === 'string' && EXIT_ALLOCATION_UUID_RE.test(record.boundAllocationId)
          ? record.boundAllocationId
          : null,
        ...(VERIFY_PROFILE_KEY_PATTERN.test(String(record.verifyProfileKey || ''))
          ? { verifyProfileKey: record.verifyProfileKey }
          : { verifyProfileKey: null }),
        email: resolvedIncomingEmail || record.email || null,
        label: finalLabel,
        extraMeta: nextExtraMeta,
      });
    }
    const curActiveId = state.activeByApp[record.appId];
    const hasValidActive = Boolean(curActiveId && state.accounts.some(item => item.appId === record.appId && item.id === curActiveId));
    if (!hasValidActive) {
      state.activeByApp[record.appId] = resolvedId;
    }
    saveVault();
    return projectOne(
      state.accounts.find(item => item.appId === record.appId && item.id === resolvedId),
    );
  }

  function add({ appId, alias = 'main', label = '', email = '', plan = '', source = 'manual' } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const requestedId = assertAlias(alias);
    const activeSameApp = state.accounts.filter(item => item.appId === normalizedApp);
    const retiredSet = new Set(Array.isArray(state.retiredSlotsByApp?.[normalizedApp]) ? state.retiredSlotsByApp[normalizedApp] : []);
    let id = requestedId;
    if (webContainerApps.has(normalizedApp) && !activeSameApp.some(item => item.id === id) && retiredSet.has(id)) {
      id = allocateNextWebContainerSlot(normalizedApp);
    }
    const allowedSources = [
      'manual',
      'local-import',
      'isolated-container',
      'oauth',
      'token-import',
      'json-import',
      'antigravity-studio',
      'antigravity-tools',
      'cockpit',
      'cc-switch',
      'codex-switcher',
    ];
    const resolvedSource = allowedSources.includes(source) ? source : 'manual';
    const ts = currentIso();
    const cleanEmail = cleanText(email, 160);
    const cleanLabel = cleanText(label, 80) || cleanEmail || id;
    const cleanPlan = cleanText(plan, 48);
    const matched = findCanonicalAccountMatch(
      normalizedApp,
      { id, appId: normalizedApp, email: cleanEmail || null },
      { explicitAlias: id, allowExplicitOverwrite: false },
    );
    if (matched) {
      const existing = matched.record;
      return upsertRecord({
        ...existing,
        label: cleanText(label, 80) || existing.label || cleanEmail || existing.id,
        email: cleanEmail || existing.email,
        plan: cleanPlan || existing.plan,
        updatedAt: ts,
      });
    }
    return upsertRecord({
      id,
      appId: normalizedApp,
      label: cleanLabel,
      email: cleanEmail || null,
      plan: cleanPlan || null,
      source: webContainerApps.has(normalizedApp) ? 'isolated-container' : resolvedSource,
      status: 'ready',
      quotaState: pureWebContainerApps.has(normalizedApp) ? 'container_ready' : 'session_only',
      quotas: [],
      credits: [],
      tags: [],
      note: '',
      oauthToken: null,
      refreshToken: null,
      idToken: null,
      tokenExpiry: null,
      projectId: null,
      snapshot: null,
      extraMeta: {},
      lastError: null,
      switchHistory: [],
      lastCheckedAt: null,
      lastSwitchedAt: null,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  function upsertAuthorizedAccount({
    appId,
    alias = 'main',
    label = '',
    email = null,
    plan = null,
    usageData = null,
    oauthToken = null,
    refreshToken = null,
    idToken = null,
    tokenExpiry = null,
    projectId = null,
    credits = [],
    quotas = [],
    modelQuotas = [],
    quotaState = 'local_detected',
    status = 'ready',
    verificationUrl = null,
    verifyProfileKey = null,
    lastError = null,
    source = 'oauth',
    tags = [],
    note = '',
    extraMeta = {},
    boundAllocationId = undefined,
  } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(alias);
    const ts = currentIso();
    const cleanEmail = (email ? cleanText(email, 160) : null) || decodeIdTokenEmailSync(idToken) || null;
    const cleanViewerId = normalizedApp === 'metamuse'
      ? normalizeMetaMuseViewerId(extraMeta?.viewerId ?? extraMeta?.viewer_id)
      : null;
    const rawLabel = cleanText(label, 80);
    const cleanLabel = (cleanEmail && (!rawLabel || /已授权会话|默认安全容器/i.test(rawLabel)))
      ? cleanEmail
      : (!cleanEmail && cleanViewerId && (!rawLabel || /已授权会话|默认安全容器|^Meta\s*Muse\s*\(/i.test(rawLabel)))
        ? `Meta Muse · ID ${cleanViewerId}`
        : (rawLabel || cleanEmail || id);
    let resolvedQuotas = Array.isArray(quotas) ? quotas : [];
    const resolvedModelQuotas = Array.isArray(modelQuotas) ? modelQuotas : [];
    let resolvedPlan = plan ? cleanText(plan, 48) : null;
    if (!resolvedQuotas.length && usageData && typeof usageData === 'object') {
      if (normalizedApp === 'claude' || normalizedApp === 'claude-desktop' || normalizedApp === 'claude-code') {
        resolvedQuotas = extractAnthropicWindowQuotas(usageData, { includeModels: true });
      } else if (normalizedApp === 'chatgpt' || normalizedApp === 'codex' || normalizedApp === 'codex-desktop') {
        resolvedQuotas = extractWhamWindowQuotas(usageData, currentMs());
      } else if (normalizedApp === 'metamuse') {
        const parsedMuse = extractMetaMuseQuotas(usageData);
        resolvedQuotas = parsedMuse.quotas;
        if (!resolvedPlan && parsedMuse.plan) resolvedPlan = cleanText(parsedMuse.plan, 48);
      }
    }
    const resolvedQuotaState = (resolvedQuotas.length || resolvedModelQuotas.length)
      ? 'synced'
      : (normalizedApp === 'metamuse' && quotaState === 'synced' ? 'container_ready' : quotaState);
    const mergedExtra = extraMeta && typeof extraMeta === 'object' ? { ...extraMeta } : {};
    if (cleanViewerId) mergedExtra.viewerId = cleanViewerId;
    const safeStatus = ['ready', 'verification_required', 'invalid', 'banned'].includes(status) ? status : 'ready';
    const safeVerifyUrl = safeStatus === 'verification_required' ? sanitizeVerificationUrl(verificationUrl) : null;
    return upsertRecord({
      id,
      appId: normalizedApp,
      label: cleanLabel,
      email: cleanEmail,
      plan: resolvedPlan,
      source,
      status: safeStatus,
      quotaState: resolvedQuotaState,
      quotas: resolvedQuotas,
      modelQuotas: resolvedModelQuotas,
      credits: Array.isArray(credits) ? credits : [],
      tags: sanitizeTags(tags),
      note: cleanText(note, 240),
      oauthToken: oauthToken || null,
      refreshToken: refreshToken || null,
      idToken: idToken || null,
      tokenExpiry: tokenExpiry || null,
      projectId: projectId || null,
      snapshot: null,
      extraMeta: mergedExtra,
      ...(boundAllocationId !== undefined ? { boundAllocationId } : {}),
      verificationUrl: safeVerifyUrl,
      verifyProfileKey: VERIFY_PROFILE_KEY_PATTERN.test(String(verifyProfileKey || '')) ? verifyProfileKey : null,
      lastError: safeStatus === 'ready' ? null : (lastError ? cleanText(String(lastError), 140) : null),
      lastCheckedAt: (resolvedQuotas.length || resolvedModelQuotas.length || safeStatus === 'verification_required') ? ts : null,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  function getGlobalStorageDir(folderName) {
    const winCandidate = path.join(appDataDir, folderName, 'User', 'globalStorage');
    if (platform === 'windows' || existsSync(winCandidate)) return winCandidate;
    if (platform === 'macos') return path.join(homeDir, 'Library', 'Application Support', folderName, 'User', 'globalStorage');
    return path.join(homeDir, '.config', folderName, 'User', 'globalStorage');
  }

  function getAppSupportDir(folderName) {
    if (platform === 'windows') return path.join(appDataDir, folderName);
    if (platform === 'macos') return path.join(homeDir, 'Library', 'Application Support', folderName);
    return path.join(homeDir, '.config', folderName);
  }

  function findCursorDbPath() {
    return path.join(getGlobalStorageDir('Cursor'), 'state.vscdb');
  }

  function findWindsurfDbPath() {
    return path.join(getGlobalStorageDir('Windsurf'), 'state.vscdb');
  }

  function allowlistedSwitchTarget(appId) {
    if (appId === 'codex' || appId === 'codex-desktop') return path.join(homeDir, '.codex', 'auth.json');
    if (appId === 'claude-code') return path.join(homeDir, '.claude', '.credentials.json');
    if (appId === 'kiro') return path.join(homeDir, '.aws', 'sso', 'cache', 'kiro-auth-token.json');
    if (appId === 'grok-cli') return path.join(homeDir, '.grok', 'auth.json');
    if (appId === 'claude-desktop') return path.join(getAppSupportDir('Claude'), 'config.json');
    if (appId === 'copilot') {
      const hosts = path.join(localAppDataDir, 'github-copilot', 'hosts.json');
      const cfgHosts = path.join(homeDir, '.config', 'github-copilot', 'hosts.json');
      if (existsSync(hosts)) return hosts;
      if (existsSync(cfgHosts)) return cfgHosts;
      return platform === 'windows' ? hosts : cfgHosts;
    }
    return null;
  }

  function readJwtExpMs(token) {
    const p = decodeJwtPayload(token);
    const exp = Number(p?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  }

  function readJwtIatMs(token) {
    const p = decodeJwtPayload(token);
    const iat = Number(p?.iat);
    return Number.isFinite(iat) && iat > 0 ? iat * 1000 : null;
  }

  function parseFlexibleExpiryMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw > 1e12 ? raw : raw * 1000;
    }
    if (typeof raw === 'string' && raw.trim()) {
      const n = Number(raw.trim());
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
  }

  function resolveTokenEffectiveExpMs(accessToken, expiryValue = null) {
    const explicitMs = parseFlexibleExpiryMs(expiryValue);
    const jwtMs = readJwtExpMs(accessToken);
    if (explicitMs !== null && jwtMs !== null) return Math.min(explicitMs, jwtMs);
    if (jwtMs !== null) return jwtMs;
    return explicitMs;
  }

  function shouldPreferDiskOverVault({ diskAtExp, vaultAtExp, diskRt, vaultRt, diskAt = '', vaultAt = '' }) {
    if (diskAtExp !== null && vaultAtExp !== null) {
      if (diskAtExp < vaultAtExp) return { absorb: false, promoteTokens: false };
      if (diskAtExp > vaultAtExp) return { absorb: true, promoteTokens: true };
      const changed = Boolean((diskRt && vaultRt && diskRt !== vaultRt) || (diskAt && vaultAt && diskAt !== vaultAt));
      return { absorb: true, promoteTokens: changed };
    }
    if (vaultAtExp !== null && vaultAtExp > currentMs() && diskAtExp === null) {
      return { absorb: false, promoteTokens: false };
    }
    if (diskAtExp !== null && vaultAtExp === null) {
      if (diskAtExp <= currentMs()) return { absorb: false, promoteTokens: false };
      return { absorb: true, promoteTokens: true };
    }
    const changed = Boolean((diskRt && diskRt !== vaultRt) || (diskAt && diskAt !== vaultAt));
    return { absorb: true, promoteTokens: changed };
  }

  function buildMergedCodexAuthBuffer(record) {
    if (!record || typeof record !== 'object') return null;
    const targetIdPayload = decodeJwtPayload(record.idToken);
    const targetAuthMeta = targetIdPayload?.['https://api.openai.com/auth'];
    const targetEmail = normalizeEmail(record.email);
    const targetAccountId = cleanText(record.extraMeta?.accountId || targetAuthMeta?.chatgpt_account_id || '', 96) || null;
    const fieldEmail = normalizeEmail(targetIdPayload?.email);
    const fieldConflict = Boolean(targetEmail && fieldEmail && fieldEmail !== targetEmail);

    let snapBuf = null;
    let parsedSnap = null;
    let snapConflict = false;
    if (record.snapshot?.kind === 'file' && typeof record.snapshot.payloadBase64 === 'string') {
      snapBuf = Buffer.from(record.snapshot.payloadBase64, 'base64');
      parsedSnap = parseJsonObject(snapBuf);
      const snapId = extractCodexIdentityFromBuffer(snapBuf);
      snapConflict = Boolean(
        (targetEmail && snapId.email && snapId.email !== targetEmail)
        || (targetAccountId && snapId.accountId && snapId.accountId !== targetAccountId),
      );
    }

    const hasCleanFields = Boolean(record.oauthToken || record.refreshToken || record.idToken) && !fieldConflict;
    if ((snapConflict || fieldConflict) && !hasCleanFields) {
      throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Codex 账号凭据与目标邮箱不一致，已拒绝写入错号，请重新导入或通过 OAuth 重新授权该槽位。');
    }

    const snapObj = !snapConflict && parsedSnap ? parsedSnap : null;
    const snapTokens = snapObj?.tokens && typeof snapObj.tokens === 'object' ? snapObj.tokens : {};
    const vaultAtExp = resolveTokenEffectiveExpMs(record.oauthToken, record.tokenExpiry);
    const snapAtExp = resolveTokenEffectiveExpMs(snapTokens.access_token, null);
    const vaultAtIat = readJwtIatMs(record.oauthToken);
    const snapAtIat = readJwtIatMs(snapTokens.access_token);
    const rtDiverged = Boolean(record.refreshToken && snapTokens.refresh_token !== record.refreshToken);
    const atDiverged = Boolean(record.oauthToken && snapTokens.access_token !== record.oauthToken);
    const snapAtExpired = Boolean(snapAtExp !== null && snapAtExp <= currentMs());
    const vaultNewer = Boolean(vaultAtExp !== null && (snapAtExp === null || vaultAtExp > snapAtExp))
      || Boolean(vaultAtIat !== null && snapAtIat !== null && vaultAtIat > snapAtIat);

    const vaultShouldOverlay = hasCleanFields && (
      !snapObj
      || !snapTokens.access_token
      || snapAtExpired
      || vaultNewer
      || (rtDiverged && (vaultAtExp === null || snapAtExp === null || vaultAtExp >= snapAtExp))
    );

    if (vaultShouldOverlay) {
      const merged = snapObj ? { ...snapObj } : { auth_mode: 'chatgpt', OPENAI_API_KEY: null };
      merged.auth_mode = merged.auth_mode || 'chatgpt';
      if (!Object.hasOwn(merged, 'OPENAI_API_KEY')) merged.OPENAI_API_KEY = null;
      merged.tokens = {
        ...snapTokens,
        ...(record.idToken ? { id_token: record.idToken } : {}),
        ...(record.oauthToken ? { access_token: record.oauthToken } : {}),
        ...(record.refreshToken ? { refresh_token: record.refreshToken } : {}),
        ...(targetAccountId ? { account_id: targetAccountId } : {}),
      };
      merged.last_refresh = currentIso();
      return Buffer.from(JSON.stringify(merged, null, 2), 'utf8');
    }
    return snapObj ? snapBuf : null;
  }

  function syncCodexSnapshotWithTokens(record, { targetPath = null, syncActiveDisk = false } = {}) {
    if (!record || typeof record !== 'object') return null;
    const primaryPath = targetPath || allowlistedSwitchTarget(record.appId) || record.snapshot?.targetPath || path.join(homeDir, '.codex', 'auth.json');
    let buf = null;
    try {
      buf = buildMergedCodexAuthBuffer(record);
    } catch {
      return null;
    }
    if (!buf) return null;
    record.snapshot = {
      kind: 'file',
      targetPath: primaryPath,
      payloadBase64: buf.toString('base64'),
    };
    if (syncActiveDisk && state.activeByApp[record.appId] === record.id) {
      const cliPath = path.join(homeDir, '.codex-cli', 'auth.json');
      const candidates = primaryPath === cliPath ? [primaryPath] : [primaryPath, cliPath];
      for (const diskPath of candidates) {
        try {
          if (!existsSync(diskPath)) continue;
          const diskId = extractCodexIdentityFromBuffer(readFileSync(diskPath));
          if (codexIdentityMatchesRecord(diskId, record)) {
            atomicWriteBuffer(diskPath, buf);
          }
        } catch {}
      }
    }
    return buf;
  }

  function absorbDiskCodexSnapshotToPrevAccount(prevAccount, diskPath) {
    if (!prevAccount || !diskPath || !existsSync(diskPath)) return false;
    try {
      const diskBuf = readFileSync(diskPath);
      const diskObj = parseJsonObject(diskBuf);
      if (!diskObj) return false;
      const diskId = extractCodexIdentityFromAuthObject(diskObj);
      if (!codexIdentityMatchesRecord(diskId, prevAccount)) return false;
      const diskRt = cleanText(diskObj?.tokens?.refresh_token || '', 4096);
      if (prevAccount.refreshToken && !diskRt) return false;
      const diskAt = cleanText(diskObj?.tokens?.access_token || '', 8192);
      if (!diskRt && !diskAt) return false;
      const diskAtExp = resolveTokenEffectiveExpMs(diskAt, null);
      const vaultAtExp = resolveTokenEffectiveExpMs(prevAccount.oauthToken, prevAccount.tokenExpiry);
      const decision = shouldPreferDiskOverVault({
        diskAtExp,
        vaultAtExp,
        diskRt,
        vaultRt: prevAccount.refreshToken,
        diskAt,
        vaultAt: prevAccount.oauthToken || '',
      });
      if (!decision.absorb) return false;
      prevAccount.snapshot = {
        kind: 'file',
        targetPath: diskPath,
        payloadBase64: diskBuf.toString('base64'),
      };
      if (decision.promoteTokens) {
        if (diskAt) prevAccount.oauthToken = diskAt;
        prevAccount.refreshToken = diskRt;
        if (typeof diskObj?.tokens?.id_token === 'string' && diskObj.tokens.id_token.trim()) {
          prevAccount.idToken = diskObj.tokens.id_token.trim();
        }
        if (diskAtExp !== null) {
          prevAccount.tokenExpiry = new Date(diskAtExp).toISOString();
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function buildMergedClaudeCreds(record, existingCredsObj = null) {
    if (!record || typeof record !== 'object') return null;
    const snapParsed = typeof record.snapshot?.payloadBase64 === 'string'
      ? parseJsonObject(Buffer.from(record.snapshot.payloadBase64, 'base64'))
      : null;
    const snapOauth = record.snapshot?.claudeAiOauth || snapParsed?.claudeAiOauth || null;
    const baseObj = {
      ...(snapParsed && typeof snapParsed === 'object' ? snapParsed : {}),
      ...(existingCredsObj && typeof existingCredsObj === 'object' ? existingCredsObj : {}),
    };
    const prevOauth = snapOauth && typeof snapOauth === 'object' ? { ...snapOauth } : {};
    if (!record.oauthToken && !record.refreshToken && !Object.keys(prevOauth).length) return null;
    const explicitExpMs = parseFlexibleExpiryMs(record.tokenExpiry);
    const snapExpMs = parseFlexibleExpiryMs(prevOauth.expiresAt);
    const rtDiverged = Boolean(record.refreshToken && prevOauth.refreshToken !== record.refreshToken);
    const atDiverged = Boolean(record.oauthToken && prevOauth.accessToken !== record.oauthToken);
    const shouldOverlay = Boolean(
      (record.oauthToken || record.refreshToken)
      && (
        !prevOauth.accessToken
        || (snapExpMs !== null && snapExpMs <= currentMs())
        || (explicitExpMs !== null && (snapExpMs === null || explicitExpMs >= snapExpMs))
        || rtDiverged
        || (atDiverged && explicitExpMs === null && (snapExpMs === null || snapExpMs <= currentMs()))
      ),
    );
    const mergedOauth = {
      ...prevOauth,
      ...(shouldOverlay && record.oauthToken ? { accessToken: record.oauthToken } : {}),
      ...(shouldOverlay && record.refreshToken ? { refreshToken: record.refreshToken } : {}),
      ...(shouldOverlay && explicitExpMs !== null ? { expiresAt: explicitExpMs } : {}),
      ...(record.plan && !prevOauth.subscriptionType ? { subscriptionType: record.plan } : {}),
    };
    baseObj.claudeAiOauth = mergedOauth;
    return {
      credsObj: baseObj,
      claudeAiOauth: mergedOauth,
      buf: Buffer.from(JSON.stringify(baseObj, null, 2), 'utf8'),
    };
  }

  function syncClaudeCodeSnapshotWithTokens(record, baseCredsObj = null) {
    if (!record || typeof record !== 'object') return null;
    const snapOauthAcct = record.snapshot?.oauthAccount || null;
    if (snapOauthAcct?.emailAddress && targetEmailConflicts(snapOauthAcct.emailAddress, record)) return null;
    const built = buildMergedClaudeCreds(record, baseCredsObj);
    if (!built) return null;
    const credsPath = path.join(homeDir, '.claude', '.credentials.json');
    record.snapshot = {
      kind: 'claude-code-dual',
      targetPath: record.snapshot?.targetPath || credsPath,
      payloadBase64: built.buf.toString('base64'),
      claudeAiOauth: built.claudeAiOauth,
      oauthAccount: snapOauthAcct || record.extraMeta?.claudeOauthAccount || null,
      ...(record.snapshot?.keychainBacked ? { keychainBacked: true } : {}),
    };
    return built;
  }

  function buildMergedKiroBuffer(record) {
    if (!record || typeof record !== 'object') return null;
    const snapBuf = record.snapshot?.kind === 'file' && typeof record.snapshot.payloadBase64 === 'string'
      ? Buffer.from(record.snapshot.payloadBase64, 'base64')
      : null;
    const snapObj = snapBuf ? parseJsonObject(snapBuf) : null;
    const snapConflict = Boolean(snapObj && targetEmailConflicts(snapObj.email, record));
    if (snapConflict && !(record.oauthToken || record.refreshToken)) {
      throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Kiro 账号快照与目标邮箱不一致，已拒绝写入，请重新授权或导入。');
    }
    const base = !snapConflict && snapObj ? { ...snapObj } : {};
    if (!(record.oauthToken || record.refreshToken) && !Object.keys(base).length) return null;
    const vaultExpMs = parseFlexibleExpiryMs(record.tokenExpiry);
    const snapExpMs = parseFlexibleExpiryMs(base.expiresAt);
    const rtDiverged = Boolean(record.refreshToken && base.refreshToken !== record.refreshToken);
    const atDiverged = Boolean(record.oauthToken && base.accessToken !== record.oauthToken);
    const shouldOverlay = Boolean(
      (record.oauthToken || record.refreshToken)
      && (
        snapConflict
        || !base.accessToken
        || (snapExpMs !== null && snapExpMs <= currentMs())
        || (vaultExpMs !== null && (snapExpMs === null || vaultExpMs >= snapExpMs))
        || rtDiverged
        || (atDiverged && vaultExpMs === null && (snapExpMs === null || snapExpMs <= currentMs()))
      ),
    );
    const nextPayload = shouldOverlay ? {
      ...base,
      ...(record.oauthToken ? { accessToken: record.oauthToken } : {}),
      ...(record.refreshToken ? { refreshToken: record.refreshToken } : {}),
      ...(record.tokenExpiry ? { expiresAt: record.tokenExpiry } : {}),
      authMethod: base.authMethod || record.extraMeta?.authMethod || record.plan || 'Builder ID',
      region: base.region || record.extraMeta?.region || 'us-east-1',
      ...(record.extraMeta?.profileArn ? { profileArn: record.extraMeta.profileArn } : {}),
      ...(record.extraMeta?.startUrl ? { startUrl: record.extraMeta.startUrl } : {}),
      ...(record.email ? { email: record.email } : {}),
    } : base;
    return Buffer.from(JSON.stringify(nextPayload, null, 2), 'utf8');
  }

  function syncKiroSnapshotWithTokens(record) {
    if (!record || typeof record !== 'object') return null;
    let buf = null;
    try { buf = buildMergedKiroBuffer(record); } catch { return null; }
    if (!buf) return null;
    const kiroTokenPath = allowlistedSwitchTarget('kiro') || record.snapshot?.targetPath || path.join(homeDir, '.aws', 'sso', 'cache', 'kiro-auth-token.json');
    record.snapshot = {
      kind: 'file',
      targetPath: kiroTokenPath,
      payloadBase64: buf.toString('base64'),
      ...(record.snapshot?.companionPath ? { companionPath: record.snapshot.companionPath } : {}),
      ...(record.snapshot?.companionBase64 ? { companionBase64: record.snapshot.companionBase64 } : {}),
    };
    return buf;
  }

  function buildMergedGeminiOauthBuffer(record) {
    if (!record || typeof record !== 'object') return null;
    const snapOauthBuf = record.snapshot?.oauthBase64 ? Buffer.from(record.snapshot.oauthBase64, 'base64') : null;
    const snapOauthObj = snapOauthBuf ? parseJsonObject(snapOauthBuf) : null;
    const snapOauthEmail = decodeJwtPayload(snapOauthObj?.id_token)?.email || null;
    const snapConflict = targetEmailConflicts(snapOauthEmail || record.snapshot?.email, record);
    const base = !snapConflict && snapOauthObj ? { ...snapOauthObj } : {};
    if (!(record.oauthToken || record.refreshToken) && !Object.keys(base).length) return null;
    const vaultExpMs = parseFlexibleExpiryMs(record.tokenExpiry);
    const snapExpMs = parseFlexibleExpiryMs(base.expiry_date);
    const rtDiverged = Boolean(record.refreshToken && base.refresh_token !== record.refreshToken);
    const atDiverged = Boolean(record.oauthToken && base.access_token !== record.oauthToken);
    const shouldOverlay = Boolean(
      (record.oauthToken || record.refreshToken)
      && (
        snapConflict
        || !base.access_token
        || (snapExpMs !== null && snapExpMs <= currentMs())
        || (vaultExpMs !== null && (snapExpMs === null || vaultExpMs >= snapExpMs))
        || rtDiverged
        || (atDiverged && vaultExpMs === null && (snapExpMs === null || snapExpMs <= currentMs()))
      ),
    );
    const nextPayload = shouldOverlay ? {
      ...base,
      ...(record.oauthToken ? { access_token: record.oauthToken } : {}),
      ...(record.refreshToken ? { refresh_token: record.refreshToken } : {}),
      ...(record.idToken ? { id_token: record.idToken } : {}),
      ...(vaultExpMs !== null ? { expiry_date: vaultExpMs } : {}),
      token_type: base.token_type || 'Bearer',
    } : base;
    return Buffer.from(JSON.stringify(nextPayload, null, 2), 'utf8');
  }

  function syncGeminiCliSnapshotWithTokens(record) {
    if (!record || typeof record !== 'object') return null;
    const buf = buildMergedGeminiOauthBuffer(record);
    if (!buf) return null;
    const oauthPath = record.snapshot?.oauthPath || path.join(homeDir, '.gemini', 'oauth_creds.json');
    const acctPath = record.snapshot?.accountsPath || path.join(homeDir, '.gemini', 'google_accounts.json');
    record.snapshot = {
      kind: 'gemini-cli-dual',
      oauthPath,
      accountsPath: acctPath,
      oauthBase64: buf.toString('base64'),
      accountsBase64: record.snapshot?.accountsBase64 || null,
      email: record.email || record.snapshot?.email || null,
    };
    return buf;
  }

  const isSqliteBusyErr = err => {
    const rawCode = typeof err?.code === 'string' ? err.code.toUpperCase() : '';
    const errStr = `${rawCode} ${String(err?.errstr || '')} ${String(err?.message || '')}`;
    return rawCode === 'SQLITE_BUSY' || rawCode === 'SQLITE_LOCKED' || /database is locked|database table is locked|SQLITE_BUSY/i.test(errStr);
  };

  const syncSleep = ms => {
    const delay = Math.max(0, Math.min(2000, Number(ms) || 0));
    if (!delay) return;
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    } catch {}
  };

  const withVscdbRetry = fn => {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyErr(err)) throw err;
      syncSleep(vscdbRetryDelayMs);
      return fn();
    }
  };

  function readVscdbKeys(dbPath, keyNames) {
    const sqliteMod = loadSqliteModule();
    if (!sqliteMod || !existsSync(dbPath)) return {};
    return withVscdbRetry(() => {
      const db = new sqliteMod.DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const placeholders = keyNames.map(() => '?').join(',');
        const rows = db.prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`).all(...keyNames);
        const out = {};
        for (const row of rows) out[row.key] = row.value == null ? '' : String(row.value);
        return out;
      } finally {
        db.close();
      }
    });
  }

  function writeVscdbKeys(dbPath, updates) {
    const sqliteMod = loadSqliteModule();
    if (!sqliteMod || !existsSync(dbPath)) return false;
    return withVscdbRetry(() => {
      const db = new sqliteMod.DatabaseSync(dbPath);
      try {
        db.exec('BEGIN IMMEDIATE');
        const upsert = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
        for (const [k, v] of Object.entries(updates)) {
          if (typeof v === 'string') upsert.run(k, v);
        }
        db.exec('COMMIT');
        return true;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      } finally {
        db.close();
      }
    });
  }

  async function probeLocalApp(appId) {
    const ts = currentIso();

    if (appId === 'antigravity') {
      const credOpts = { platform: platform === 'windows' ? 'win32' : platform, homeDir, appDataDir, ...(execWindowsCred ? { execWindowsCred } : {}) };
      const cred = await readAntigravityCredential(credOpts).catch(() => null);
      if (cred?.found) {
        let accessToken = cred.accessToken || null;
        let refreshToken = cred.refreshToken || null;
        let idToken = cred.idToken || null;
        let tokenExpiry = cred.expiry || null;
        let email = cred.email || null;
        let plan = null;
        let projectId = null;
        let credits = [];
        let quotas = [];
        let modelQuotas = [];
        let quotaState = 'local_detected';

        const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
        const proxyUrl = effectiveProxyUrl();
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = effectiveExitGeo();
        const canNetwork = mode === 'own_network' || Boolean(proxyUrl);

        if (canNetwork && refreshToken && (!accessToken || isTokenExpiringSoon(tokenExpiry, currentMs()))) {
          try {
            const refreshed = await refreshAntigravityToken({ refreshToken, proxyUrl, allowDirect, exitGeo, fetchImpl });
            accessToken = refreshed.accessToken || accessToken;
            refreshToken = refreshed.refreshToken || refreshToken;
            idToken = refreshed.idToken || idToken;
            tokenExpiry = refreshed.expiry || tokenExpiry;
          } catch {}
        }
        let verificationRequired = false;
        let verificationUrl = null;
        if (canNetwork && accessToken) {
          if (!email) {
            const uinfo = await fetchGoogleUserInfo({ accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl }).catch(() => null);
            email = uinfo?.email || email;
          }
          try {
            const qRes = await fetchAntigravityQuota({ accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl, nowMs: currentMs(), onAudit: audit });
            plan = qRes.plan || plan;
            projectId = qRes.projectId || null;
            credits = qRes.credits || [];
            quotas = qRes.quotas || [];
            modelQuotas = qRes.modelQuotas || [];
            if (qRes.validationRequired) {
              verificationRequired = true;
              verificationUrl = sanitizeVerificationUrl(qRes.validationUrl);
              quotaState = 'refresh_failed';
              audit('account_verification_detected', {
                stage: 'refresh_quota',
                reason: 'VALIDATION_REQUIRED',
                validationRequired: true,
                hasVerificationUrl: Boolean(verificationUrl),
                ...(verificationUrl ? { hostname: extractSafeHostname(verificationUrl) } : {}),
              });
            } else if (quotas.length || modelQuotas.length) {
              quotaState = 'synced';
            }
          } catch (err) {
            if (err?.validationRequired || err?.reason === 'VALIDATION_REQUIRED') {
              verificationRequired = true;
              verificationUrl = sanitizeVerificationUrl(err?.validationUrl);
              quotaState = 'refresh_failed';
              audit('account_verification_detected', {
                stage: 'refresh_quota',
                status: Number(err?.status) || 403,
                reason: 'VALIDATION_REQUIRED',
                validationRequired: true,
                hasVerificationUrl: Boolean(verificationUrl),
                ...(verificationUrl ? { hostname: extractSafeHostname(verificationUrl) } : {}),
              });
            }
          }
        }

        return {
          label: email || 'Antigravity 本机账号',
          email,
          plan: plan || 'FREE',
          source: 'local-import',
          ...(verificationRequired ? {
            status: 'verification_required',
            verificationUrl,
            lastError: 'Antigravity 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验',
          } : {}),
          quotaState,
          quotas,
          modelQuotas,
          credits,
          oauthToken: accessToken,
          refreshToken,
          idToken,
          tokenExpiry,
          projectId,
          snapshot: {
            kind: 'antigravity-oauth',
            accessToken,
            refreshToken,
            idToken,
            expiry: tokenExpiry,
          },
          lastError: null,
          updatedAt: ts,
        };
      }
      if (existsSync(path.join(appDataDir, 'Antigravity')) || existsSync(path.join(appDataDir, 'Antigravity IDE'))) {
        return {
          label: 'Antigravity 本机配置（尚未登录）',
          email: null,
          plan: null,
          source: 'local-import',
          quotaState: 'local_detected',
          oauthToken: null,
          snapshot: null,
          lastError: '尚未检测到 Antigravity 登录凭据',
          updatedAt: ts,
        };
      }
      return null;
    }

    if (appId === 'codex' || appId === 'codex-desktop') {
      const authPath = path.join(homeDir, '.codex', 'auth.json');
      if (!existsSync(authPath)) return null;
      const rawBuf = readFileSync(authPath);
      let parsed;
      try { parsed = JSON.parse(rawBuf.toString('utf8')); } catch { return null; }
      const idPayload = decodeJwtPayload(parsed?.tokens?.id_token);
      const authMeta = idPayload?.['https://api.openai.com/auth'];
      const email = cleanText(idPayload?.email || parsed?.email || '', 160) || null;
      const plan = cleanText(authMeta?.chatgpt_plan_type || idPayload?.chatgpt_plan_type || (parsed?.OPENAI_API_KEY ? 'API KEY' : ''), 48) || null;
      const accountId = cleanText(parsed?.tokens?.account_id || authMeta?.chatgpt_account_id || '', 96) || null;
      const oauthToken = parsed?.tokens?.access_token || null;
      const refreshToken = parsed?.tokens?.refresh_token || null;
      return {
        label: email || 'Codex 本机账号',
        email,
        plan,
        source: 'local-import',
        quotaState: oauthToken ? 'local_detected' : 'session_only',
        oauthToken,
        refreshToken,
        idToken: parsed?.tokens?.id_token || null,
        extraMeta: { ...(accountId ? { accountId } : {}) },
        snapshot: { kind: 'file', targetPath: authPath, payloadBase64: rawBuf.toString('base64') },
        lastError: null,
        updatedAt: ts,
      };
    }

    if (appId === 'claude-code') {
      const cfgPath = path.join(homeDir, '.claude.json');
      const credsPath = path.join(homeDir, '.claude', '.credentials.json');
      let email = null;
      let plan = null;
      let oauthToken = null;
      let refreshToken = null;
      let tokenExpiry = null;
      let oauthAccount = null;
      let claudeAiOauth = null;
      let credsRawBase64 = null;
      let fromKeychain = false;

      if (existsSync(cfgPath)) {
        try {
          const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
          if (cfg?.oauthAccount && typeof cfg.oauthAccount === 'object') {
            oauthAccount = cfg.oauthAccount;
            email = cleanText(cfg.oauthAccount.emailAddress || '', 160) || null;
            plan = cleanText(cfg.oauthAccount.organizationRole || cfg.oauthAccount.billingType || '', 48) || null;
          }
        } catch {}
      }
      let creds = null;
      if (platform === 'macos' || platform === 'darwin') {
        const kc = readClaudeCodeKeychainCredentials({ platform, execMacKeychain });
        if (kc?.parsed) {
          creds = kc.parsed;
          credsRawBase64 = Buffer.from(kc.raw, 'utf8').toString('base64');
          fromKeychain = true;
        }
      }
      if (!creds && existsSync(credsPath)) {
        try {
          const rawBuf = readFileSync(credsPath);
          credsRawBase64 = rawBuf.toString('base64');
          creds = JSON.parse(rawBuf.toString('utf8'));
        } catch {}
      }
      if (creds?.claudeAiOauth && typeof creds.claudeAiOauth === 'object') {
        claudeAiOauth = creds.claudeAiOauth;
        oauthToken = creds.claudeAiOauth.accessToken || null;
        refreshToken = creds.claudeAiOauth.refreshToken || null;
        if (creds.claudeAiOauth.expiresAt) {
          tokenExpiry = Number.isFinite(Number(creds.claudeAiOauth.expiresAt))
            ? new Date(Number(creds.claudeAiOauth.expiresAt)).toISOString()
            : creds.claudeAiOauth.expiresAt;
        }
        if (!email && typeof creds.claudeAiOauth.email === 'string' && creds.claudeAiOauth.email.includes('@')) {
          email = cleanText(creds.claudeAiOauth.email, 160);
        }
        if (!plan && creds.claudeAiOauth.subscriptionType) {
          plan = cleanText(creds.claudeAiOauth.subscriptionType, 48);
        }
      }
      if (!email && !oauthToken && !refreshToken) return null;
      return {
        label: email || 'Claude Code 本机账号',
        email,
        plan,
        source: 'local-import',
        quotaState: (oauthToken || refreshToken) ? 'local_detected' : 'session_only',
        oauthToken,
        refreshToken,
        tokenExpiry,
        extraMeta: {
          ...(oauthAccount ? { claudeOauthAccount: oauthAccount } : {}),
          ...(fromKeychain ? { credentialStorage: 'macos-keychain' } : {}),
        },
        snapshot: {
          kind: 'claude-code-dual',
          targetPath: credsPath,
          payloadBase64: credsRawBase64,
          claudeAiOauth,
          oauthAccount,
          ...(fromKeychain ? { keychainBacked: true } : {}),
        },
        lastError: null,
        updatedAt: ts,
      };
    }

    if (appId === 'claude-desktop') {
      const claudeAppDir = getAppSupportDir('Claude');
      const cfgPath = path.join(claudeAppDir, 'config.json');
      const ccCredPath = path.join(homeDir, '.claude', '.credentials.json');
      let found = false;
      let email = null;
      let plan = null;
      let sessionCookie = null;
      let cfgBase64 = null;
      if (existsSync(cfgPath)) {
        try {
          const rawBuf = readFileSync(cfgPath);
          cfgBase64 = rawBuf.toString('base64');
          const parsed = JSON.parse(rawBuf.toString('utf8'));
          email = cleanText(parsed?.email || parsed?.user?.email || '', 160) || null;
          if (typeof parsed?.sessionKey === 'string' && parsed.sessionKey.trim()) {
            sessionCookie = parsed.sessionKey.trim();
          }
          found = true;
        } catch {}
      }
      if (existsSync(claudeAppDir)) found = true;
      if (!found && existsSync(ccCredPath)) {
        return null;
      }
      if (!found) return null;
      return {
        label: email || 'Claude Desktop 本机配置',
        email,
        plan,
        source: 'local-import',
        quotaState: sessionCookie ? 'local_detected' : 'session_only',
        oauthToken: sessionCookie,
        extraMeta: sessionCookie ? { sessionCookie } : {},
        snapshot: cfgBase64 ? { kind: 'file', targetPath: cfgPath, payloadBase64: cfgBase64 } : null,
        lastError: sessionCookie ? null : '建议通过「网页/内置登录」或粘贴 sessionKey 启用 Claude 配额同步与切号',
        updatedAt: ts,
      };
    }

    if (appId === 'cursor') {
      const globalStorageDir = getGlobalStorageDir('Cursor');
      const vscdbPath = path.join(globalStorageDir, 'state.vscdb');
      const storageJsonPath = path.join(globalStorageDir, 'storage.json');
      let email = null;
      let plan = null;
      let accessToken = null;
      let refreshToken = null;
      const vscdbKeys = readVscdbKeys(vscdbPath, [
        'cursorAuth/cachedEmail',
        'cursorAuth/stripeMembershipType',
        'cursorAuth/accessToken',
        'cursorAuth/refreshToken',
        'cursorAuth/cachedSignUpType',
      ]);
      if (vscdbKeys['cursorAuth/cachedEmail']) email = cleanText(vscdbKeys['cursorAuth/cachedEmail'], 160) || null;
      if (vscdbKeys['cursorAuth/stripeMembershipType']) plan = cleanText(vscdbKeys['cursorAuth/stripeMembershipType'], 48) || null;
      if (vscdbKeys['cursorAuth/accessToken']) accessToken = vscdbKeys['cursorAuth/accessToken'].trim() || null;
      if (vscdbKeys['cursorAuth/refreshToken']) refreshToken = vscdbKeys['cursorAuth/refreshToken'].trim() || null;

      if ((!email || !plan) && existsSync(storageJsonPath)) {
        try {
          const data = JSON.parse(readFileSync(storageJsonPath, 'utf8'));
          email = email || cleanText(data['cursorAuth/cachedEmail'] || '', 160) || null;
          plan = plan || cleanText(data['cursorAuth/stripeMembershipType'] || '', 48) || null;
        } catch {}
      }
      if (!email && !accessToken && !existsSync(vscdbPath) && !existsSync(storageJsonPath)) return null;
      return {
        label: email || 'Cursor 本机账号',
        email,
        plan,
        source: 'local-import',
        quotaState: accessToken ? 'local_detected' : 'session_only',
        oauthToken: accessToken,
        refreshToken,
        snapshot: Object.keys(vscdbKeys).length ? { kind: 'cursor-vscdb', keys: vscdbKeys } : null,
        lastError: null,
        updatedAt: ts,
      };
    }

    if (appId === 'windsurf') {
      const vscdbPath = findWindsurfDbPath();
      const wsDir = getAppSupportDir('Windsurf');
      if (existsSync(vscdbPath)) {
        const keys = readVscdbKeys(vscdbPath, ['windsurfAuthStatus']);
        const rawAuth = keys.windsurfAuthStatus;
        if (rawAuth) {
          let email = null;
          let apiKey = null;
          let plan = null;
          try {
            const parsed = JSON.parse(rawAuth);
            email = cleanText(parsed?.email || parsed?.name || '', 160) || null;
            apiKey = typeof parsed?.apiKey === 'string' && parsed.apiKey.trim() ? parsed.apiKey.trim() : null;
            plan = cleanText(parsed?.planName || parsed?.userStatus?.planStatus?.planInfo?.planName || '', 48) || null;
          } catch {}
          return {
            label: email || 'Windsurf 本机账号',
            email,
            plan,
            source: 'local-import',
            quotaState: apiKey ? 'local_detected' : 'session_only',
            oauthToken: apiKey,
            snapshot: { kind: 'windsurf-vscdb', keys: { windsurfAuthStatus: rawAuth } },
            lastError: null,
            updatedAt: ts,
          };
        }
      }
      if (existsSync(wsDir)) {
        return {
          label: 'Windsurf 本机配置（尚未登录）',
          email: null,
          plan: null,
          source: 'local-import',
          quotaState: 'session_only',
          oauthToken: null,
          snapshot: null,
          lastError: '尚未在 Windsurf 检测到 windsurfAuthStatus 凭据',
          updatedAt: ts,
        };
      }
      return null;
    }

    if (appId === 'gemini-cli') {
      const acctPath = path.join(homeDir, '.gemini', 'google_accounts.json');
      const oauthPath = path.join(homeDir, '.gemini', 'oauth_creds.json');
      let email = null;
      let accountsObj = null;
      let accountsBuf = null;
      let oauthBuf = null;
      let accessToken = null;
      let refreshToken = null;
      let idToken = null;
      let tokenExpiry = null;
      let extraMeta = {};

      if (existsSync(acctPath)) {
        try {
          accountsBuf = readFileSync(acctPath);
          accountsObj = JSON.parse(accountsBuf.toString('utf8'));
          if (typeof accountsObj?.active === 'string') {
            email = cleanText(accountsObj.active, 160) || null;
          } else if (accountsObj?.active && typeof accountsObj.active === 'object') {
            email = cleanText(accountsObj.active.email || accountsObj.active.account || '', 160) || null;
          }
        } catch {}
      }
      if (existsSync(oauthPath)) {
        try {
          oauthBuf = readFileSync(oauthPath);
          const oauthObj = JSON.parse(oauthBuf.toString('utf8'));
          accessToken = oauthObj?.access_token || oauthObj?.token?.access_token || null;
          refreshToken = oauthObj?.refresh_token || oauthObj?.token?.refresh_token || null;
          idToken = oauthObj?.id_token || null;
          if (oauthObj?.expiry_date) {
            tokenExpiry = new Date(Number(oauthObj.expiry_date)).toISOString();
          } else if (oauthObj?.expiry) {
            tokenExpiry = oauthObj.expiry;
          }
          if (oauthObj?.client_id) extraMeta.clientId = oauthObj.client_id;
          if (oauthObj?.client_secret) extraMeta.clientSecret = oauthObj.client_secret;
          if (!email && idToken) {
            const claims = decodeJwtPayload(idToken);
            email = cleanText(claims?.email || '', 160) || null;
          }
        } catch {}
      }
      if (!email && !accessToken && !refreshToken) return null;
      return {
        label: email || 'Gemini CLI 本机账号',
        email,
        plan: null,
        source: 'local-import',
        quotaState: (accessToken || refreshToken) ? 'local_detected' : 'session_only',
        oauthToken: accessToken,
        refreshToken,
        idToken,
        tokenExpiry,
        extraMeta,
        snapshot: {
          kind: 'gemini-cli-dual',
          oauthPath,
          accountsPath: acctPath,
          oauthBase64: oauthBuf ? oauthBuf.toString('base64') : null,
          accountsBase64: accountsBuf ? accountsBuf.toString('base64') : null,
          email,
        },
        lastError: null,
        updatedAt: ts,
      };
    }

    if (appId === 'copilot') {
      const candidates = [
        path.join(localAppDataDir, 'github-copilot', 'hosts.json'),
        path.join(localAppDataDir, 'github-copilot', 'apps.json'),
        path.join(homeDir, '.config', 'github-copilot', 'hosts.json'),
        path.join(homeDir, '.config', 'github-copilot', 'apps.json'),
      ];
      for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        try {
          const rawBuf = readFileSync(candidate);
          const parsed = JSON.parse(rawBuf.toString('utf8'));
          const firstEntry = parsed && typeof parsed === 'object' ? Object.values(parsed)[0] : null;
          const user = cleanText(firstEntry?.user || '', 160) || null;
          const oauthToken = typeof firstEntry?.oauth_token === 'string' && firstEntry.oauth_token.trim()
            ? firstEntry.oauth_token.trim()
            : null;
          if (user || oauthToken) {
            const appsPath = candidate.endsWith('hosts.json') ? candidate.replace(/hosts\.json$/, 'apps.json') : null;
            const appsBuf = appsPath && existsSync(appsPath) ? readFileSync(appsPath) : null;
            return {
              label: user || 'Copilot 本机账号',
              email: null,
              plan: 'GitHub',
              source: 'local-import',
              quotaState: oauthToken ? 'local_detected' : 'session_only',
              oauthToken,
              snapshot: appsBuf
                ? { kind: 'copilot-files', targetPath: candidate, payloadBase64: rawBuf.toString('base64'), appsPath, appsBase64: appsBuf.toString('base64') }
                : { kind: 'file', targetPath: candidate, payloadBase64: rawBuf.toString('base64') },
              lastError: null,
              updatedAt: ts,
            };
          }
        } catch {}
      }
      return null;
    }

    if (appId === 'kiro') {
      const cacheDir = path.join(homeDir, '.aws', 'sso', 'cache');
      const kiroTokenPath = path.join(cacheDir, 'kiro-auth-token.json');
      if (existsSync(kiroTokenPath)) {
        try {
          const rawBuf = readFileSync(kiroTokenPath);
          const parsed = JSON.parse(rawBuf.toString('utf8'));
          const accessToken = typeof parsed?.accessToken === 'string' ? parsed.accessToken : null;
          const refreshToken = typeof parsed?.refreshToken === 'string' ? parsed.refreshToken : null;
          const label = cleanText(parsed?.email || parsed?.profileArn || parsed?.startUrl || 'Kiro 本机账号', 80);
          const extraMeta = {
            authMethod: parsed?.authMethod || 'Builder ID',
            region: parsed?.region || 'us-east-1',
            profileArn: parsed?.profileArn || null,
            startUrl: parsed?.startUrl || null,
          };
          let clientPath = null;
          let clientBase64 = null;
          if (parsed?.clientIdHash) {
            const candidate = path.join(cacheDir, `${parsed.clientIdHash}.json`);
            if (existsSync(candidate)) {
              const cBuf = readFileSync(candidate);
              clientPath = candidate;
              clientBase64 = cBuf.toString('base64');
              try {
                const cObj = JSON.parse(cBuf.toString('utf8'));
                if (cObj?.clientId) extraMeta.clientId = cObj.clientId;
                if (cObj?.clientSecret) extraMeta.clientSecret = cObj.clientSecret;
              } catch {}
            }
          }
          return {
            label,
            email: cleanText(parsed?.email || '', 160) || null,
            plan: parsed?.authMethod || 'Builder ID',
            source: 'local-import',
            quotaState: accessToken ? 'local_detected' : 'session_only',
            oauthToken: accessToken,
            refreshToken,
            tokenExpiry: parsed?.expiresAt || null,
            extraMeta,
            snapshot: {
              kind: 'file',
              targetPath: kiroTokenPath,
              payloadBase64: rawBuf.toString('base64'),
              ...(clientPath && clientBase64 ? { companionPath: clientPath, companionBase64: clientBase64 } : {}),
            },
            lastError: null,
            updatedAt: ts,
          };
        } catch {}
      }
      if (existsSync(getAppSupportDir('Kiro'))) {
        return {
          label: 'Kiro 本机配置（尚未登录）',
          email: null,
          plan: null,
          source: 'local-import',
          quotaState: 'session_only',
          oauthToken: null,
          snapshot: null,
          lastError: '未检测到 kiro-auth-token.json，可通过 AWS Builder ID 授权添加',
          updatedAt: ts,
        };
      }
      return null;
    }

    if (appId === 'grok-cli') {
      const grokPath = path.join(homeDir, '.grok', 'auth.json');
      if (existsSync(grokPath)) {
        try {
          const rawBuf = readFileSync(grokPath);
          const parsed = JSON.parse(rawBuf.toString('utf8'));
          const activeScope = parsed?.default || parsed?.activeScope || null;
          const entry = (activeScope && parsed?.scopes?.[activeScope])
            || (parsed?.scopes && Object.values(parsed.scopes)[0])
            || parsed;
          const token = entry?.access_token || entry?.accessToken || entry?.token || entry?.apiKey || null;
          const refreshToken = entry?.refresh_token || entry?.refreshToken || null;
          const email = cleanText(entry?.email || parsed?.email || '', 160) || null;
          return {
            label: email || 'Grok CLI 本机账号',
            email,
            plan: entry?.plan || null,
            source: 'local-import',
            quotaState: token ? 'local_detected' : 'session_only',
            oauthToken: token,
            refreshToken,
            extraMeta: activeScope ? { registryScope: activeScope, scopeEntry: entry } : {},
            snapshot: { kind: 'file', targetPath: grokPath, payloadBase64: rawBuf.toString('base64') },
            lastError: null,
            updatedAt: ts,
          };
        } catch {}
      }
      return null;
    }

    return null;
  }

  function isPlaceholderSlot(rec) {
    if (!rec || typeof rec !== 'object') return false;
    return (!rec.email && !rec.oauthToken && !rec.refreshToken && !rec.extraMeta?.sessionCookie)
      || rec.label === '本机已登录会话'
      || (typeof rec.label === 'string' && rec.label.includes('尚未登录'));
  }

  function allocateAliasCandidate(appId, cand, preferredAlias = null) {
    const usedIds = new Set(state.accounts.filter(item => item.appId === appId).map(item => item.id));
    const retiredIds = new Set(Array.isArray(state.retiredSlotsByApp?.[appId]) ? state.retiredSlotsByApp[appId] : []);
    const isBlocked = alias => usedIds.has(alias) || retiredIds.has(alias);
    if (preferredAlias && !isBlocked(preferredAlias)) return preferredAlias;
    if (!isBlocked('main') && (cand.isActiveHint || usedIds.size === 0)) return 'main';
    if (webContainerApps.has(appId)) {
      return allocateNextWebContainerSlot(appId);
    }

    const localPart = cand.email ? String(cand.email).split('@')[0] : (cand.label || '');
    let clean = String(localPart || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (clean && !/^[a-z]/.test(clean)) clean = `a-${clean}`;
    const base = aliasPattern.test(clean.slice(0, 26)) ? clean.slice(0, 26) : sanitizeAliasCandidate(localPart, appId.slice(0, 8) || 'acct');
    if (!isBlocked(base)) return base;
    for (let n = 2; n < 200; n += 1) {
      const suffix = `-${n}`;
      const candidateId = `${base.slice(0, 32 - suffix.length)}${suffix}`;
      if (!isBlocked(candidateId)) return candidateId;
    }
    return sanitizeAliasCandidate('', 'acct');
  }

  function findExistingMatchingSlot(appId, cand, explicitAlias = null, allowExplicitOverwrite = false) {
    const matched = findCanonicalAccountMatch(appId, cand, { explicitAlias, allowExplicitOverwrite });
    if (matched) return matched.record;
    if (!explicitAlias && (cand.email || cand.oauthToken || cand.refreshToken)) {
      const emptyPlaceholder = state.accounts.find(
        item => item.appId === appId && !item.email && !item.oauthToken && !item.refreshToken && !item.extraMeta?.sessionCookie,
      );
      if (emptyPlaceholder) return emptyPlaceholder;
    }
    return null;
  }

  function enrichExistingSlot(existing, cand, ts) {
    let changed = false;
    const isPlaceholderLabel = !existing.label
      || existing.label === '本机已登录会话'
      || existing.label === existing.id
      || (typeof existing.label === 'string' && (existing.label.includes('尚未登录') || existing.label.endsWith('本机账号')));

    if (cand.email && !existing.email) {
      existing.email = cand.email;
      changed = true;
    }
    if (isPlaceholderLabel && (cand.email || (cand.label && !cand.label.includes('尚未登录')))) {
      const nextLabel = cand.email || cand.label;
      if (nextLabel && nextLabel !== existing.label) {
        existing.label = nextLabel;
        changed = true;
      }
    }
    if (cand.plan && (!existing.plan || (existing.plan === 'FREE' && cand.plan !== 'FREE'))) {
      existing.plan = cand.plan;
      changed = true;
    }
    const sameEmailSelfHeal = existing.source === 'local-import'
      && Boolean(existing.email && cand.email && existing.email.toLowerCase() === cand.email.toLowerCase())
      && ['antigravity-studio', 'cockpit', 'antigravity-tools'].includes(cand.source)
      && Boolean(cand.refreshToken && existing.refreshToken !== cand.refreshToken);

    if (sameEmailSelfHeal) {
      existing.refreshToken = cand.refreshToken;
      if (cand.oauthToken) existing.oauthToken = cand.oauthToken;
      if (cand.idToken) existing.idToken = cand.idToken;
      if (cand.tokenExpiry) existing.tokenExpiry = cand.tokenExpiry;
      if (cand.snapshot) existing.snapshot = cand.snapshot;
      if (existing.status === 'invalid' || existing.status === 'banned') existing.status = 'ready';
      changed = true;
    }
    if (cand.refreshToken && !existing.refreshToken) {
      existing.refreshToken = cand.refreshToken;
      if (existing.status === 'invalid') existing.status = 'ready';
      changed = true;
    }
    if (cand.oauthToken && (!existing.oauthToken || (!existing.refreshToken && cand.source === 'local-import' && existing.source === 'local-import'))) {
      if (cand.oauthToken !== existing.oauthToken) {
        existing.oauthToken = cand.oauthToken;
        if (existing.status === 'invalid') existing.status = 'ready';
        changed = true;
      }
    }
    if (cand.idToken && !existing.idToken) {
      existing.idToken = cand.idToken;
      changed = true;
    }
    if (cand.tokenExpiry && !existing.tokenExpiry) {
      existing.tokenExpiry = cand.tokenExpiry;
      changed = true;
    }
    if (cand.projectId && !existing.projectId) {
      existing.projectId = cand.projectId;
      changed = true;
    }
    if (cand.snapshot && !existing.snapshot) {
      existing.snapshot = cand.snapshot;
      changed = true;
    }
    const isDeadAccount = existing.status === 'banned' || existing.status === 'invalid';
    if (!isDeadAccount && Array.isArray(cand.quotas) && cand.quotas.length && (!Array.isArray(existing.quotas) || !existing.quotas.length)) {
      existing.quotas = cand.quotas;
      existing.quotaState = 'synced';
      existing.lastError = null;
      existing.lastCheckedAt = existing.lastCheckedAt || ts;
      changed = true;
    } else if (!isDeadAccount && existing.quotaState === 'session_only' && (existing.oauthToken || existing.refreshToken)) {
      existing.quotaState = 'local_detected';
      existing.lastError = null;
      changed = true;
    }
    if (!isDeadAccount && Array.isArray(cand.modelQuotas) && cand.modelQuotas.length && (!Array.isArray(existing.modelQuotas) || !existing.modelQuotas.length)) {
      existing.modelQuotas = cand.modelQuotas;
      if (existing.quotaState !== 'synced') existing.quotaState = 'synced';
      existing.lastCheckedAt = existing.lastCheckedAt || ts;
      changed = true;
    }
    if (Array.isArray(cand.credits) && cand.credits.length && (!Array.isArray(existing.credits) || !existing.credits.length)) {
      existing.credits = cand.credits;
      changed = true;
    }
    if (Array.isArray(cand.tags) && cand.tags.length) {
      const mergedTags = sanitizeTags([...(existing.tags || []), ...cand.tags]);
      if (mergedTags.length > (existing.tags || []).length) {
        existing.tags = mergedTags;
        changed = true;
      }
    }
    if (cand.note && !existing.note) {
      existing.note = cand.note;
      changed = true;
    }
    if (cand.extraMeta && typeof cand.extraMeta === 'object') {
      const curMeta = existing.extraMeta || {};
      const nextMeta = { ...cand.extraMeta, ...curMeta };
      if (Object.keys(nextMeta).length > Object.keys(curMeta).length) {
        existing.extraMeta = nextMeta;
        changed = true;
      }
    }
    if (changed) existing.updatedAt = ts;
    return changed;
  }

  async function importLocal({ appId = null, alias = null, all = false, silent = false } = {}) {
    ensureLoaded();
    const explicitAlias = typeof alias === 'string' && alias.trim() ? assertAlias(alias.trim()) : null;

    if (!all && appId) {
      const normalizedApp = assertAppId(appId);
      if (webContainerApps.has(normalizedApp)) {
        const webId = explicitAlias || 'main';
        const saved = add({ appId: normalizedApp, alias: webId, label: webId === 'main' ? '默认安全容器' : webId, source: 'isolated-container' });
        return Object.freeze({
          importedCount: 1,
          addedCount: 1,
          updatedCount: 0,
          skippedCount: 0,
          sourcesUsed: Object.freeze([]),
          account: saved,
          ...list(normalizedApp),
        });
      }
    }

    const filterApp = (!all && appId) ? assertAppId(appId) : null;
    const scanApps = filterApp
      ? [filterApp]
      : SUPPORTED_WORKBENCH_APPS.filter(item => item !== 'codex-cli' && !webContainerApps.has(item));

    const discovered = await discoverLocalAccounts({
      appId: filterApp,
      platform,
      homeDir,
      appDataDir,
      localAppDataDir,
      extraCcSwitchDirs,
      scanPortableDrives,
      execWindowsCred,
      execMacKeychain,
      now,
    }).catch(() => []);

    const byApp = new Map();
    for (const item of discovered) {
      const candApp = canonicalAppId(item.appId);
      if (!scanApps.includes(candApp)) continue;
      if (!byApp.has(candApp)) byApp.set(candApp, []);
      byApp.get(candApp).push({ ...item, appId: candApp });
    }

    // Include existing native single-app probes for apps not covered directly by multi-source discovery
    // (claude-code, cursor, windsurf, gemini-cli, copilot, kiro, grok-cli, claude-desktop, codex-desktop)
    // and live Antigravity quota probe only when single-app non-silent mode has <=1 account lacking quotas.
    for (const candidateApp of scanApps) {
      const existingList = byApp.get(candidateApp) || [];
      const needAntigravityProbe = candidateApp === 'antigravity'
        && (existingList.length === 0
          || (!silent && filterApp === 'antigravity' && existingList.length === 1 && !existingList[0].quotas?.length));
      if (candidateApp === 'antigravity' && !needAntigravityProbe) continue;

      const probed = await probeLocalApp(candidateApp).catch(() => null);
      if (!probed) continue;
      const isBarePlaceholder = !probed.email && !probed.oauthToken && !probed.refreshToken && !probed.extraMeta?.sessionCookie;
      if (isBarePlaceholder && existingList.length > 0) continue;

      const probedCand = {
        appId: candidateApp,
        ...probed,
        quotas: Array.isArray(probed.quotas) ? probed.quotas : [],
        modelQuotas: Array.isArray(probed.modelQuotas) ? probed.modelQuotas : [],
        credits: Array.isArray(probed.credits) ? probed.credits : [],
        tags: [],
        note: '',
        isActiveHint: true,
        priority: 96,
      };
      const match = existingList.find(c =>
        (c.email && probedCand.email && c.email.toLowerCase() === probedCand.email.toLowerCase())
        || (sha256Trimmed(c.refreshToken) && sha256Trimmed(c.refreshToken) === sha256Trimmed(probedCand.refreshToken))
        || (sha256Trimmed(c.oauthToken) && sha256Trimmed(c.oauthToken) === sha256Trimmed(probedCand.oauthToken)),
      );
      if (match) {
        if (probedCand.plan && (!match.plan || match.plan === 'FREE')) match.plan = probedCand.plan;
        if (probedCand.quotas.length && !match.quotas?.length) {
          match.quotas = probedCand.quotas;
          match.quotaState = 'synced';
        }
        if (probedCand.modelQuotas.length && !match.modelQuotas?.length) {
          match.modelQuotas = probedCand.modelQuotas;
          match.quotaState = 'synced';
        }
        if (probedCand.credits.length && !match.credits?.length) match.credits = probedCand.credits;
        if (probedCand.projectId && !match.projectId) match.projectId = probedCand.projectId;
        if (probedCand.snapshot && !match.snapshot) match.snapshot = probedCand.snapshot;
      } else {
        existingList.unshift(probedCand);
        byApp.set(candidateApp, existingList);
      }
    }

    const ts = currentIso();
    let totalCandidates = 0;
    let addedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let activeChanged = false;
    let firstAccount = null;
    const sourcesUsed = new Set();

    for (const candApp of scanApps) {
      const cands = byApp.get(candApp) || [];
      totalCandidates += cands.length;
      if (!cands.length) continue;

      let preferredActiveId = null;
      for (let i = 0; i < cands.length; i += 1) {
        const cand = cands[i];
        sourcesUsed.add(cand.source || 'local-import');
        const allowExplicit = Boolean(explicitAlias && filterApp === candApp && cands.length === 1);
        const existing = findExistingMatchingSlot(candApp, cand, allowExplicit ? explicitAlias : null, allowExplicit);

        if (existing) {
          const didEnrich = enrichExistingSlot(existing, cand, ts);
          if (didEnrich) updatedCount += 1;
          else skippedCount += 1;
          if (!preferredActiveId && cand.isActiveHint) preferredActiveId = existing.id;
          if (!firstAccount) firstAccount = projectAccount(existing, state.activeByApp[candApp] || existing.id, state.groups);
          if (allowExplicit && existing.snapshot && state.activeByApp[candApp] !== existing.id) {
            state.activeByApp[candApp] = existing.id;
            activeChanged = true;
          }
          continue;
        }

        const currentCount = state.accounts.filter(item => item.appId === candApp).length;
        if (currentCount >= MAX_ACCOUNTS_PER_APP) {
          skippedCount += 1;
          continue;
        }

        const newId = allocateAliasCandidate(candApp, cand, (i === 0 ? explicitAlias : null));
        const candStatus = cand.status === 'verification_required' ? 'verification_required' : 'ready';
        const candVerifyUrl = candStatus === 'verification_required' ? sanitizeVerificationUrl(cand.verificationUrl) : null;
        const newRec = {
          id: newId,
          appId: candApp,
          label: cleanText(cand.email || cand.label || newId, 80),
          email: cand.email || null,
          plan: cand.plan ? cleanText(cand.plan, 48) : null,
          source: cand.source || 'local-import',
          status: candStatus,
          quotaState: ((Array.isArray(cand.quotas) && cand.quotas.length) || (Array.isArray(cand.modelQuotas) && cand.modelQuotas.length))
            ? 'synced'
            : (cand.quotaState || ((cand.oauthToken || cand.refreshToken) ? 'local_detected' : 'session_only')),
          quotas: Array.isArray(cand.quotas) ? cand.quotas : [],
          modelQuotas: Array.isArray(cand.modelQuotas) ? cand.modelQuotas : [],
          credits: Array.isArray(cand.credits) ? cand.credits : [],
          tags: sanitizeTags(cand.tags),
          note: cleanText(cand.note || '', 240),
          oauthToken: cand.oauthToken || null,
          refreshToken: cand.refreshToken || null,
          idToken: cand.idToken || null,
          tokenExpiry: cand.tokenExpiry || null,
          projectId: cand.projectId || null,
          snapshot: cand.snapshot || null,
          extraMeta: cand.extraMeta && typeof cand.extraMeta === 'object' ? cand.extraMeta : {},
          verificationUrl: candVerifyUrl,
          lastError: cand.lastError || null,
          switchHistory: [],
          lastCheckedAt: Array.isArray(cand.quotas) && cand.quotas.length ? ts : null,
          lastSwitchedAt: null,
          createdAt: ts,
          updatedAt: ts,
        };
        state.accounts.push(newRec);
        if (candStatus === 'verification_required' && candVerifyUrl) {
          markVerificationUrlFresh(candApp, newId, candVerifyUrl);
        }
        addedCount += 1;
        if (!preferredActiveId && cand.isActiveHint) preferredActiveId = newId;
        if (allowExplicit && newRec.snapshot && state.activeByApp[candApp] !== newId) {
          state.activeByApp[candApp] = newId;
          activeChanged = true;
        }
        if (!firstAccount) firstAccount = projectAccount(newRec, state.activeByApp[candApp] || newId, state.groups);
      }

      const curActiveRec = state.activeByApp[candApp]
        ? state.accounts.find(a => a.appId === candApp && a.id === state.activeByApp[candApp])
        : null;
      if (!curActiveRec || isPlaceholderSlot(curActiveRec)) {
        const nextActive = preferredActiveId || state.accounts.find(a => a.appId === candApp)?.id || null;
        if (nextActive && state.activeByApp[candApp] !== nextActive) {
          state.activeByApp[candApp] = nextActive;
          activeChanged = true;
        }
      }
    }

    if (!silent && filterApp && totalCandidates === 0) {
      throw fail('LOCAL_ACCOUNT_NOT_FOUND', '未在本机检测到该应用的已登录配置，请先在应用内登录或点击「+ 添加账号」。');
    }

    if (addedCount > 0 || updatedCount > 0 || activeChanged) {
      saveVault();
    }

    const projected = list(filterApp);
    if (firstAccount) {
      const refreshedFirst = projected.accounts.find(a => a.appId === firstAccount.appId && a.id === firstAccount.id);
      if (refreshedFirst) firstAccount = refreshedFirst;
    }

    return Object.freeze({
      importedCount: addedCount + updatedCount,
      addedCount,
      updatedCount,
      skippedCount,
      sourcesUsed: Object.freeze([...sourcesUsed]),
      ...(filterApp && firstAccount ? { account: firstAccount } : {}),
      ...projected,
    });
  }

  async function importToken(params = {}) {
    try {
      return await importTokenInner(params);
    } catch (err) {
      throw normalizeAccountOperationError(err, { stage: 'import' });
    }
  }

  async function importTokenInner({
    appId,
    alias = 'main',
    token = '',
    refreshToken = '',
    email = '',
    plan = '',
    label = '',
    tags = [],
    note = '',
  } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(alias);
    const cleanToken = typeof token === 'string' ? token.trim() : '';
    let cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
    let accessToken = cleanToken;

    if (normalizedApp === 'antigravity' || normalizedApp === 'gemini-cli') {
      if (!cleanRefresh && cleanToken.startsWith('1//')) {
        cleanRefresh = cleanToken;
        accessToken = '';
      }
      if (!cleanRefresh && !accessToken) {
        throw fail('TOKEN_INVALID', `请提供 ${normalizedApp === 'antigravity' ? 'Antigravity' : 'Gemini CLI'} Refresh Token（1//...）或有效 Access Token。`);
      }
      const existingGoogleRec = state.accounts.find(a => a.appId === normalizedApp && a.id === id) || null;
      const route = resolveAccountExitRoute({
        appId: normalizedApp,
        record: existingGoogleRec || { appId: normalizedApp, id, boundAllocationId: null },
        assignIfMissing: Boolean(existingGoogleRec),
        strictDensity: !existingGoogleRec && state.strictExitDensityCap,
      });
      const proxyUrl = route.proxyUrl;
      const allowDirect = effectiveDirectAllowed();
      const exitGeo = route.exitGeo;
      if (!allowDirect && !proxyUrl && fetchImpl === globalThis.fetch) {
        throw fail('LOCAL_PROXY_NOT_READY', '安全通道代理尚未就绪，请先开启定途连接或切换自有网络。');
      }
      let tokenExpiry = null;
      let idToken = null;
      try {
        if (cleanRefresh) {
          const refreshed = normalizedApp === 'gemini-cli'
            ? await refreshGeminiCliToken({ refreshToken: cleanRefresh, proxyUrl, allowDirect, exitGeo, fetchImpl })
            : await refreshAntigravityToken({ refreshToken: cleanRefresh, proxyUrl, allowDirect, exitGeo, fetchImpl });
          accessToken = refreshed.accessToken;
          cleanRefresh = refreshed.refreshToken || cleanRefresh;
          idToken = refreshed.idToken || null;
          tokenExpiry = refreshed.expiry || null;
        }
        const uinfo = await fetchGoogleUserInfo({ accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl }).catch(() => null);
        let quotaMeta = null;
        let quotaErr = null;
        try {
          quotaMeta = await fetchAntigravityQuota({ accessToken, proxyUrl, allowDirect, exitGeo, fetchImpl, nowMs: currentMs(), onAudit: audit });
        } catch (err) {
          if (err?.code === 'LOCAL_PROXY_NOT_READY') throw err;
          quotaErr = err;
        }
        if (quotaMeta) {
          reportAccountTransportResult(route, { ok: true });
        } else if (quotaErr) {
          reportAccountTransportResult(route, { ok: false, error: quotaErr });
        }
        const needsVerify = Boolean(
          quotaMeta?.validationRequired
          || quotaErr?.validationRequired
          || quotaErr?.reason === 'VALIDATION_REQUIRED',
        );
        const resolvedVerifyUrl = needsVerify
          ? sanitizeVerificationUrl(quotaMeta?.validationUrl || quotaErr?.validationUrl)
          : null;
        if (needsVerify) {
          audit('account_verification_detected', {
            stage: 'import_token',
            reason: 'VALIDATION_REQUIRED',
            validationRequired: true,
            hasVerificationUrl: Boolean(resolvedVerifyUrl),
            ...(resolvedVerifyUrl ? { hostname: extractSafeHostname(resolvedVerifyUrl) } : {}),
          });
        }
        const resolvedEmail = cleanText(email, 160) || uinfo?.email || null;
        const saved = upsertAuthorizedAccount({
          appId: normalizedApp,
          alias: id,
          label: cleanText(label, 80) || resolvedEmail || uinfo?.name || id,
          email: resolvedEmail,
          plan: cleanText(plan, 48) || quotaMeta?.plan || 'FREE',
          oauthToken: accessToken,
          refreshToken: cleanRefresh || null,
          idToken,
          tokenExpiry,
          projectId: quotaMeta?.projectId || null,
          credits: quotaMeta?.credits || [],
          quotas: quotaMeta?.quotas || [],
          modelQuotas: quotaMeta?.modelQuotas || [],
          quotaState: needsVerify ? 'refresh_failed' : ((quotaMeta?.quotas?.length || quotaMeta?.modelQuotas?.length) ? 'synced' : 'local_detected'),
          ...(needsVerify ? {
            status: 'verification_required',
            verificationUrl: resolvedVerifyUrl,
            lastError: `${normalizedApp === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity'} 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验`,
          } : {}),
          source: 'token-import',
          tags,
          note,
          ...(route.boundAllocationId ? { boundAllocationId: route.boundAllocationId } : {}),
        });
        if (needsVerify && resolvedVerifyUrl) {
          markVerificationUrlFresh(normalizedApp, saved.id, resolvedVerifyUrl);
        } else if (!needsVerify) {
          clearVerificationUrlFresh(normalizedApp, saved.id);
        }
        return Object.freeze({ account: saved, ...list(normalizedApp) });
      } catch (err) {
        reportAccountTransportResult(route, { ok: false, error: err });
        throw err;
      }
    }

    if (!accessToken && !cleanRefresh) {
      throw fail('TOKEN_INVALID', '请输入有效的账号 Token、Cookie 或凭据字符串。');
    }
    const existingOtherRec = state.accounts.find(a => a.appId === normalizedApp && a.id === id) || null;
    const otherRoute = resolveAccountExitRoute({
      appId: normalizedApp,
      record: existingOtherRec || { appId: normalizedApp, id, boundAllocationId: null },
      assignIfMissing: Boolean(existingOtherRec),
      strictDensity: !existingOtherRec && state.strictExitDensityCap,
    });
    let resolvedEmail = cleanText(email, 160) || null;
    let resolvedPlan = cleanText(plan, 48) || null;
    let resolvedLabel = cleanText(label, 80) || resolvedEmail || id;
    const extraMeta = {};
    if ((normalizedApp === 'claude-desktop' || normalizedApp === 'claude') && accessToken.startsWith('sk-ant-sid')) {
      extraMeta.sessionCookie = accessToken;
    } else if (normalizedApp === 'cursor' && accessToken.includes('%3A%3A')) {
      extraMeta.sessionCookie = accessToken;
      let decodedCursorToken = accessToken;
      try {
        decodedCursorToken = decodeURIComponent(accessToken);
      } catch {
        throw fail('TOKEN_INVALID', 'Cursor Session Token URL 编码格式无效，请重新复制。');
      }
      accessToken = decodedCursorToken.split('::').slice(1).join('::') || accessToken;
    }

    if (normalizedApp === 'copilot' && accessToken) {
      const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
      const proxyUrl = otherRoute.proxyUrl;
      const allowDirect = effectiveDirectAllowed();
      if (mode === 'own_network' || proxyUrl) {
        const userRes = await upstreamHttp({
          url: 'https://api.github.com/user',
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': GITHUB_COPILOT_USER_AGENT },
          proxyUrl,
          allowDirect,
          exitGeo: otherRoute.exitGeo,
          fetchImpl,
        }).catch(() => null);
        if (userRes?.ok && userRes.data?.login) {
          resolvedLabel = cleanText(label, 80) || cleanText(userRes.data.login, 80) || resolvedLabel;
          resolvedEmail = resolvedEmail || cleanText(userRes.data.email || '', 160) || null;
        }
      }
    }

    const saved = upsertAuthorizedAccount({
      appId: normalizedApp,
      ...(otherRoute.boundAllocationId ? { boundAllocationId: otherRoute.boundAllocationId } : {}),
      alias: id,
      label: resolvedLabel,
      email: resolvedEmail,
      plan: resolvedPlan,
      oauthToken: accessToken || null,
      refreshToken: cleanRefresh || null,
      quotas: [],
      quotaState: 'local_detected',
      source: 'token-import',
      tags,
      note,
      extraMeta,
    });
    const targetId = saved.id;
    const rec = state.accounts.find(item => item.appId === normalizedApp && item.id === targetId);
    if (rec && (accessToken || cleanRefresh || extraMeta.sessionCookie)) {
      await refreshSingleAccountQuota(rec, currentIso()).catch(() => false);
      try {
        saveVault();
      } catch (err) {
        if (err?.code === 'SECURE_STORE_UNAVAILABLE' || err?.code === 'SECURE_STORE_OPERATION_FAILED') throw err;
        throw fail('CREDENTIAL_WRITE_FAILED', '保存导入的账号状态失败，请重试。');
      }
    }
    const latestList = list(normalizedApp);
    return Object.freeze({
      account: latestList.accounts.find(item => item.id === targetId) || saved,
      ...latestList,
    });
  }

  const COCKPIT_PLATFORM_KEYS_BY_APP = Object.freeze({
    antigravity: ['antigravity', 'antigravity_ide', 'antigravity-ide'],
    codex: ['codex', 'codex_cli', 'codex-cli', 'openai_codex'],
    'codex-desktop': ['codex_desktop', 'codex-desktop', 'codex'],
    cursor: ['cursor', 'cursor_ide'],
    windsurf: ['windsurf', 'windsurf_ide', 'codeium'],
    kiro: ['kiro', 'kiro_ide', 'aws_kiro'],
    copilot: ['github-copilot', 'github_copilot', 'copilot'],
    'claude-code': ['claude-code', 'claude_code', 'claude'],
    'claude-desktop': ['claude-desktop', 'claude_desktop', 'claude'],
    claude: ['claude', 'claude_web', 'claude-web'],
    'gemini-cli': ['gemini-cli', 'gemini_cli', 'gemini'],
    'grok-cli': ['grok-cli', 'grok_cli', 'grok'],
    chatgpt: ['chatgpt', 'chatgpt_web'],
    grok: ['grok', 'grok_web'],
    'gemini-web': ['gemini-web', 'gemini_web', 'gemini'],
    manus: ['manus'],
    metamuse: ['metamuse', 'meta_muse', 'meta-muse'],
  });
  const EXTRA_COCKPIT_PLATFORM_KEYS = new Set(['trae', 'zed']);

  function normalizeNonEmptyString(val, maxLen = 8192) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    return trimmed.slice(0, maxLen);
  }

  function parseSnapshotJsonPayload(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    if (typeof snapshot.payloadBase64 === 'string' && snapshot.payloadBase64.trim()) {
      try {
        const raw = Buffer.from(snapshot.payloadBase64, 'base64').toString('utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {}
    }
    return null;
  }

  function extractRecordCredentials(record) {
    const snap = record?.snapshot && typeof record.snapshot === 'object' ? record.snapshot : {};
    const snapJson = parseSnapshotJsonPayload(snap) || {};
    const meta = record?.extraMeta && typeof record.extraMeta === 'object' ? record.extraMeta : {};

    const email = extractDisplayEmail(record)
      || normalizeNonEmptyString(record?.email, 160)
      || normalizeNonEmptyString(snapJson?.email, 160)
      || null;
    const refreshToken = normalizeNonEmptyString(
      record?.refreshToken
      || snap.refreshToken
      || snap.refresh_token
      || snap.claudeAiOauth?.refreshToken
      || snapJson?.tokens?.refresh_token
      || snapJson?.claudeAiOauth?.refreshToken
      || snapJson?.refresh_token
      || snapJson?.token?.refresh_token
      || '',
      2048,
    );
    const sessionKey = normalizeNonEmptyString(
      meta.sessionCookie
      || meta.sessionKey
      || meta.session_key
      || snapJson?.sessionKey
      || snapJson?.session_key
      || '',
      4096,
    );
    const rawAccessToken = normalizeNonEmptyString(
      record?.oauthToken
      || snap.accessToken
      || snap.access_token
      || snap.claudeAiOauth?.accessToken
      || snapJson?.tokens?.access_token
      || snapJson?.claudeAiOauth?.accessToken
      || snapJson?.access_token
      || snapJson?.token?.access_token
      || '',
      4096,
    );
    // Avoid duplicating session_key into access_token when oauthToken is purely a mirror of sessionCookie
    const accessToken = rawAccessToken && rawAccessToken !== sessionKey ? rawAccessToken : null;
    const idToken = normalizeNonEmptyString(
      record?.idToken
      || snap.idToken
      || snap.id_token
      || snapJson?.tokens?.id_token
      || snapJson?.id_token
      || snapJson?.token?.id_token
      || '',
      8192,
    );
    let tokenExpiry = normalizeNonEmptyString(
      record?.tokenExpiry
      || snap.expiry
      || snap.tokenExpiry
      || snapJson?.token?.expiry
      || snapJson?.token_expiry
      || '',
      64,
    );
    if (!tokenExpiry && snap.claudeAiOauth?.expiresAt && Number.isFinite(Number(snap.claudeAiOauth.expiresAt))) {
      try { tokenExpiry = new Date(Number(snap.claudeAiOauth.expiresAt)).toISOString(); } catch {}
    }
    const projectId = normalizeNonEmptyString(
      record?.projectId
      || snap.projectId
      || meta.projectId
      || snapJson?.project_id
      || '',
      128,
    );
    const viewerId = record?.appId === 'metamuse' ? extractRecordViewerId(record) : null;

    return {
      email,
      refresh_token: refreshToken,
      access_token: accessToken,
      id_token: idToken,
      token_expiry: tokenExpiry,
      project_id: projectId,
      session_key: sessionKey,
      viewer_id: viewerId,
    };
  }

  function extractExportedPlatformArray(entry) {
    if (!entry || typeof entry !== 'object') return [];
    const raw = entry.exported_data ?? entry.exportedData ?? entry.accounts ?? null;
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
        if (Array.isArray(parsed?.accounts)) return parsed.accounts;
      } catch {}
    }
    return [];
  }

  function extractImportAccountList(parsed, normalizedApp) {
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.accounts)) {
      const hasMixedAppIds = parsed.accounts.some(item => item && typeof item === 'object' && typeof item.appId === 'string' && item.appId.trim());
      if (hasMixedAppIds) {
        return parsed.accounts.filter(item => !item?.appId || canonicalAppId(item.appId) === normalizedApp);
      }
      return parsed.accounts;
    }
    // Cockpit full backup wrapper: { accounts: { platforms: { <platformKey>: { exported_data: [...] } } } }
    const platforms = parsed?.accounts?.platforms || parsed?.platforms || null;
    if (platforms && typeof platforms === 'object' && !Array.isArray(platforms)) {
      const loweredPlatformMap = new Map();
      for (const [k, v] of Object.entries(platforms)) {
        loweredPlatformMap.set(String(k).trim().toLowerCase(), v);
      }
      const candidateKeys = COCKPIT_PLATFORM_KEYS_BY_APP[normalizedApp] || [normalizedApp];
      const collected = [];
      const seenKeys = new Set();
      for (const key of candidateKeys) {
        const lk = key.toLowerCase();
        if (seenKeys.has(lk) || !loweredPlatformMap.has(lk)) continue;
        seenKeys.add(lk);
        collected.push(...extractExportedPlatformArray(loweredPlatformMap.get(lk)));
      }
      // If none of the known keys matched, also allow direct exact match for auxiliary keys (e.g. trae/zed)
      if (!collected.length && EXTRA_COCKPIT_PLATFORM_KEYS.has(normalizedApp) && loweredPlatformMap.has(normalizedApp)) {
        collected.push(...extractExportedPlatformArray(loweredPlatformMap.get(normalizedApp)));
      }
      if (!collected.length) {
        throw fail('JSON_IMPORT_INVALID', `该 Cockpit 备份中未包含 ${normalizedApp} 应用的账号数据。`);
      }
      return collected;
    }
    if (parsed && typeof parsed === 'object') return [parsed];
    return null;
  }

  function importJson({ appId, jsonText, maxAllowed = MAX_ACCOUNTS_PER_APP } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    if (typeof jsonText !== 'string' || !jsonText.trim() || jsonText.length > 512 * 1024) {
      throw fail('JSON_IMPORT_INVALID', 'JSON 导入内容为空或体积超出限制。');
    }
    let parsed;
    try { parsed = JSON.parse(jsonText); } catch {
      throw fail('JSON_IMPORT_INVALID', 'JSON 格式解析失败，请检查语法。');
    }
    const rawList = extractImportAccountList(parsed, normalizedApp);
    if (!rawList || !rawList.length) {
      throw fail('JSON_IMPORT_INVALID', '未在 JSON 中找到可导入的账号记录。');
    }

    const cap = Math.max(1, Math.min(MAX_ACCOUNTS_PER_APP, Number(maxAllowed) || MAX_ACCOUNTS_PER_APP));
    const existingForApp = state.accounts.filter(item => item.appId === normalizedApp);
    const existingIds = new Set(existingForApp.map(item => item.id));
    const ts = currentIso();
    const imported = [];

    for (let i = 0; i < rawList.length; i += 1) {
      const item = rawList[i];
      if (!item || typeof item !== 'object') continue;
      const idToken = normalizeNonEmptyString(item.id_token || item.idToken || item.token?.id_token || '', 8192);
      const email = cleanText(item.email || '', 160) || decodeIdTokenEmailSync(idToken) || null;
      const label = cleanText(item.label || item.name || email || '', 80) || null;
      const refreshToken = normalizeNonEmptyString(
        item.refresh_token || item.refreshToken || item.token?.refresh_token || '',
        2048,
      );
      const oauthToken = normalizeNonEmptyString(
        item.access_token || item.accessToken || item.oauthToken || item.apiKey || item.api_key || item.token?.access_token || '',
        4096,
      );
      const sessionCookie = normalizeNonEmptyString(
        item.sessionKey || item.session_key || item.sessionCookie || item.session_cookie || '',
        4096,
      );
      const tokenExpiry = cleanText(
        item.token_expiry || item.tokenExpiry || item.token?.expiry || item.token?.token_expiry || '',
        64,
      ) || null;
      const projectId = cleanText(
        item.project_id || item.projectId || item.token?.project_id || '',
        128,
      ) || null;
      const plan = cleanText(item.plan || item.subscription_tier || item.quota?.subscription_tier || '', 48) || null;
      const tags = sanitizeTags(item.tags);
      const note = cleanText(item.note || item.notes || '', 240);
      const rawViewerId = normalizedApp === 'metamuse'
        ? normalizeMetaMuseViewerId(item.viewer_id || item.viewerId || item.extraMeta?.viewerId || item.extraMeta?.viewer_id)
        : null;
      const extraMeta = {
        ...(sessionCookie ? { sessionCookie } : {}),
        ...(rawViewerId ? { viewerId: rawViewerId } : {}),
      };

      const rawAlias = cleanText(item.alias || item.id || '', 32);
      const explicitAlias = aliasPattern.test(rawAlias) ? rawAlias : null;
      if (!email && !label && !refreshToken && !oauthToken && !sessionCookie && !idToken && !explicitAlias && !rawViewerId) {
        continue;
      }

      const canonicalMatch = findCanonicalAccountMatch(
        normalizedApp,
        {
          id: explicitAlias,
          appId: normalizedApp,
          email,
          refreshToken,
          oauthToken: oauthToken || sessionCookie,
          idToken,
          extraMeta,
        },
        { explicitAlias, allowExplicitOverwrite: false },
      );

      let targetAlias;
      if (canonicalMatch) {
        targetAlias = canonicalMatch.record.id;
      } else {
        targetAlias = explicitAlias && !existingIds.has(explicitAlias)
          ? explicitAlias
          : (existingIds.size === 0 && !imported.length && i === 0
            ? 'main'
            : allocateAliasCandidate(normalizedApp, { email, label }, explicitAlias));
        if (!existingIds.has(targetAlias) && existingIds.size + 1 > cap) {
          throw fail(
            cap === 1 ? 'PERSONAL_MULTI_LOGIN_FORBIDDEN' : 'ACCOUNT_LIMIT_REACHED',
            cap === 1
              ? '个人版授权仅支持默认单账号槽位（不能多登），多账号导入需升级企业版授权。'
              : `单个应用最多托管 ${MAX_ACCOUNTS_PER_APP} 个账号。`,
            cap === 1 ? 403 : 0,
          );
        }
      }
      existingIds.add(targetAlias);
      const saved = upsertRecord({
        id: targetAlias,
        appId: normalizedApp,
        label: label || email || targetAlias,
        email,
        plan,
        source: 'json-import',
        status: 'ready',
        quotaState: refreshToken || oauthToken || sessionCookie ? 'local_detected' : 'session_only',
        quotas: [],
        credits: [],
        tags,
        note,
        oauthToken: oauthToken || sessionCookie,
        refreshToken,
        idToken,
        tokenExpiry,
        projectId,
        extraMeta,
        snapshot: null,
        createdAt: ts,
        updatedAt: ts,
      });
      imported.push(saved);
    }

    if (!imported.length) {
      throw fail('JSON_IMPORT_INVALID', 'JSON 中不包含有效的账号对象。');
    }
    return Object.freeze({
      importedCount: imported.length,
      importedIds: imported.map(item => item.id),
      ...list(normalizedApp),
    });
  }

  function exportJson({ appId = null, accountIds = null, mode = 'sanitized', confirmSensitiveExport = false } = {}) {
    ensureLoaded();
    const resolvedMode = mode === undefined || mode === null || mode === '' ? 'sanitized' : mode;
    if (!['sanitized', 'credentials', 'cockpit'].includes(resolvedMode)) {
      throw fail('EXPORT_MODE_INVALID', '不支持的 JSON 导出模式。');
    }
    if (resolvedMode !== 'sanitized' && confirmSensitiveExport !== true) {
      throw fail('SENSITIVE_EXPORT_UNCONFIRMED', '导出包含账号凭据的 JSON 必须先确认安全提示。');
    }
    const filterApp = appId ? assertAppId(appId) : null;
    const idFilter = Array.isArray(accountIds) && accountIds.length ? new Set(accountIds.map(String)) : null;
    const rawMatched = state.accounts
      .filter(item => (!filterApp || item.appId === filterApp) && (!idFilter || idFilter.has(item.id)));

    if (resolvedMode === 'sanitized') {
      const matched = rawMatched.map(item => projectAccount(item, state.activeByApp[item.appId] || null, state.groups));
      const jsonText = JSON.stringify({
        version: 1,
        kind: 'dingtu-accounts-sanitized',
        exportedAt: currentIso(),
        appId: filterApp || 'all',
        accounts: matched,
      }, null, 2);
      return Object.freeze({ count: matched.length, skippedCount: 0, mode: 'sanitized', jsonText });
    }

    if (resolvedMode === 'credentials') {
      const exported = rawMatched.map(item => {
        const creds = extractRecordCredentials(item);
        return {
          id: item.id,
          appId: item.appId,
          label: item.label || creds.email || item.id,
          email: creds.email,
          plan: item.plan || null,
          tags: sanitizeTags(item.tags),
          note: typeof item.note === 'string' ? item.note : '',
          ...(creds.refresh_token ? { refresh_token: creds.refresh_token } : {}),
          ...(creds.access_token ? { access_token: creds.access_token } : {}),
          ...(creds.id_token ? { id_token: creds.id_token } : {}),
          ...(creds.token_expiry ? { token_expiry: creds.token_expiry } : {}),
          ...(creds.project_id ? { project_id: creds.project_id } : {}),
          ...(creds.session_key ? { session_key: creds.session_key } : {}),
          ...(creds.viewer_id ? { viewer_id: creds.viewer_id } : {}),
        };
      });
      const jsonText = JSON.stringify({
        version: 1,
        kind: 'dingtu-accounts-credentials',
        exportedAt: currentIso(),
        appId: filterApp || 'all',
        accounts: exported,
      }, null, 2);
      return Object.freeze({ count: exported.length, skippedCount: 0, mode: 'credentials', jsonText });
    }

    // mode === 'cockpit': top-level array directly compatible with Cockpit Tools
    let skippedCount = 0;
    const cockpitEntries = [];
    for (const item of rawMatched) {
      const creds = extractRecordCredentials(item);
      if (item.appId === 'antigravity') {
        if (!creds.refresh_token) {
          skippedCount += 1;
          continue;
        }
        cockpitEntries.push({
          email: creds.email || item.label || item.id,
          refresh_token: creds.refresh_token,
        });
      } else {
        if (!creds.refresh_token && !creds.access_token && !creds.id_token && !creds.session_key) {
          skippedCount += 1;
          continue;
        }
        cockpitEntries.push({
          email: creds.email || item.label || item.id,
          ...(creds.refresh_token ? { refresh_token: creds.refresh_token } : {}),
          ...(creds.access_token ? { access_token: creds.access_token } : {}),
          ...(creds.id_token ? { id_token: creds.id_token } : {}),
          ...(creds.session_key ? { session_key: creds.session_key } : {}),
        });
      }
    }
    const jsonText = JSON.stringify(cockpitEntries, null, 2);
    return Object.freeze({ count: cockpitEntries.length, skippedCount, mode: 'cockpit', jsonText });
  }

  function updateMeta({ appId, accountId, label = '', plan = '', tags = [], note = '' } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) throw fail('ACCOUNT_NOT_FOUND', '目标账号不存在。');
    if (typeof label === 'string' && label.trim()) target.label = cleanText(label, 80);
    if (typeof plan === 'string') target.plan = cleanText(plan, 48) || target.plan;
    target.tags = sanitizeTags(tags);
    target.note = cleanText(note, 240);
    target.updatedAt = currentIso();
    saveVault();
    return Object.freeze({
      account: projectAccount(target, state.activeByApp[normalizedApp] || null, state.groups),
      ...list(normalizedApp),
    });
  }

  function archiveRemovedToRecycleBin(records = []) {
    if (!Array.isArray(records) || records.length === 0) return;
    const nowIso = currentIso();
    const cutoffMs = currentMs() - RECYCLE_BIN_RETENTION_MS;
    const existing = Array.isArray(state.deletedAccounts) ? state.deletedAccounts : [];
    const additions = [];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      additions.push({
        deletedId: `del_${crypto.randomBytes(8).toString('hex')}`,
        deletedAt: nowIso,
        originalAppId: rec.appId,
        originalId: rec.id,
        record: structuredClone(rec),
      });
    }
    state.deletedAccounts = [...additions, ...existing]
      .filter(entry => {
        const ts = Date.parse(entry?.deletedAt || '');
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .slice(0, MAX_RECYCLE_BIN_ENTRIES);
  }

  function batchRemove({ appId, accountIds = [], skipRecycle = false } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const toDelete = new Set((Array.isArray(accountIds) ? accountIds : []).filter(x => typeof x === 'string' && aliasPattern.test(x)));
    let removedCount = 0;
    const removedRecords = [];
    state.accounts = state.accounts.filter(item => {
      if (item.appId === normalizedApp && toDelete.has(item.id)) {
        clearVerificationUrlFresh(normalizedApp, item.id);
        removedRecords.push(item);
        removedCount += 1;
        return false;
      }
      return true;
    });
    if (removedRecords.length > 0 && !skipRecycle) {
      archiveRemovedToRecycleBin(removedRecords);
    }
    if (removedRecords.length > 0) {
      retireSlotAliases(normalizedApp, removedRecords.map(r => r.id));
    }
    if (toDelete.has(state.activeByApp[normalizedApp])) {
      const fallback = state.accounts.find(item => item.appId === normalizedApp);
      if (fallback) state.activeByApp[normalizedApp] = fallback.id;
      else delete state.activeByApp[normalizedApp];
    }
    if (removedCount > 0) saveVault();
    cleanupOrphanVerifyProfileDirs(removedRecords);
    for (const rec of removedRecords) {
      enqueueContainerPurge(normalizedApp, rec.id);
    }
    return Object.freeze({ removedCount, ...list(normalizedApp) });
  }

  function commitActiveAccountState(normalizedApp, target) {
    const prevActiveId = state.activeByApp[normalizedApp];
    const hadPrevActive = Object.prototype.hasOwnProperty.call(state.activeByApp, normalizedApp);
    const prevLastSwitchedAt = target.lastSwitchedAt;
    const prevUpdatedAt = target.updatedAt;
    const prevHistory = target.switchHistory;
    const ts = currentIso();
    state.activeByApp[normalizedApp] = target.id;
    target.lastSwitchedAt = ts;
    target.updatedAt = ts;
    target.switchHistory = [{ at: ts, action: 'switch' }, ...(Array.isArray(prevHistory) ? prevHistory : [])].slice(0, MAX_SWITCH_HISTORY);
    try {
      saveVault();
    } catch (err) {
      if (hadPrevActive) state.activeByApp[normalizedApp] = prevActiveId;
      else delete state.activeByApp[normalizedApp];
      target.lastSwitchedAt = prevLastSwitchedAt;
      target.updatedAt = prevUpdatedAt;
      target.switchHistory = prevHistory;
      if (err?.code === 'SECURE_STORE_UNAVAILABLE' || err?.code === 'SECURE_STORE_OPERATION_FAILED') throw err;
      throw fail('SECURE_STORE_OPERATION_FAILED', '保存本地账号状态失败，请重试。');
    }
  }

  async function switchAntigravityAccount(target, prevAccount) {
    const credOpts = { platform: platform === 'windows' ? 'win32' : platform, homeDir, appDataDir, now, retryDelayMs: windowsCredRetryDelayMs, ...(execWindowsCred ? { execWindowsCred } : {}) };
    if (prevAccount && !prevAccount.refreshToken) {
      const existing = await readAntigravityCredential(credOpts).catch(() => null);
      if (existing?.found && existing.refreshToken) {
        const diskEmail = normalizeEmail(existing.email) || normalizeEmail(decodeJwtPayload(existing.idToken)?.email);
        if (diskIdentityMatchesPrevAccount(diskEmail, prevAccount)) {
          prevAccount.oauthToken = existing.accessToken || prevAccount.oauthToken;
          prevAccount.refreshToken = existing.refreshToken;
          prevAccount.idToken = existing.idToken || prevAccount.idToken;
          prevAccount.tokenExpiry = existing.expiry || prevAccount.tokenExpiry;
        }
      }
    }

    const refreshToken = target.refreshToken || target.snapshot?.refreshToken || null;
    let accessToken = target.oauthToken || target.snapshot?.accessToken || '';
    let idToken = target.idToken || target.snapshot?.idToken || null;
    let tokenExpiry = target.tokenExpiry || target.snapshot?.expiry || null;

    const idTokenEmail = normalizeEmail(decodeJwtPayload(idToken)?.email);
    if (targetEmailConflicts(idTokenEmail, target)) {
      throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Antigravity 账号凭据与目标邮箱不一致，已拒绝切换，请重新授权或导入该账号。');
    }

    let switchedLocalFile = false;
    const targetDeviceIdentity = normalizeDeviceIdentity(target.deviceIdentity) || generateDeviceIdentity();
    target.deviceIdentity = targetDeviceIdentity;
    if (refreshToken) {
      const needsRefresh = !accessToken || !tokenExpiry || (Date.parse(tokenExpiry) - currentMs() < 600_000);
      const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
      let switchRoute = null;
      try {
        switchRoute = resolveAccountExitRoute({ record: target, assignIfMissing: true, strictDensity: false });
      } catch {
        switchRoute = null;
      }
      const proxyUrl = switchRoute ? switchRoute.proxyUrl : effectiveProxyUrl();
      const allowDirect = effectiveDirectAllowed();
      const exitGeo = switchRoute ? switchRoute.exitGeo : effectiveExitGeo();
      if (needsRefresh && (mode === 'own_network' || proxyUrl)) {
        try {
          const refreshed = await refreshAntigravityToken({ refreshToken, proxyUrl, allowDirect, exitGeo, fetchImpl });
          accessToken = refreshed.accessToken;
          target.oauthToken = refreshed.accessToken;
          target.refreshToken = refreshed.refreshToken || refreshToken;
          target.idToken = refreshed.idToken || idToken;
          target.tokenExpiry = refreshed.expiry || tokenExpiry;
          idToken = target.idToken;
          tokenExpiry = target.tokenExpiry;
        } catch {}
      }
      try {
        await writeAntigravityCredential({
          accessToken,
          refreshToken: target.refreshToken || refreshToken,
          idToken,
          expiry: tokenExpiry,
          email: target.email || target.label,
          accountId: target.id,
          syncCli: true,
        }, credOpts);
        const verifyRead = await readAntigravityCredential(credOpts).catch(() => null);
        const expectedRefresh = String(target.refreshToken || refreshToken || '').trim();
        const targetEmail = normalizeEmail(target.email);
        if (verifyRead?.found) {
          if (expectedRefresh && verifyRead.refreshToken && verifyRead.refreshToken !== expectedRefresh) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 Antigravity 凭据后回读校验失败：磁盘令牌与目标账号不一致。');
          }
          if (targetEmail && normalizeEmail(verifyRead.email) && normalizeEmail(verifyRead.email) !== targetEmail) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 Antigravity 凭据后回读校验失败：磁盘邮箱与目标账号不一致。');
          }
        }
        switchedLocalFile = true;
      } catch (err) {
        if (err?.code === 'CREDENTIAL_WRITE_FAILED' || err?.code === 'ANTIGRAVITY_CREDENTIAL_TOO_LARGE' || err?.code === 'ACCOUNT_SWITCH_FAILED') {
          throw err;
        }
        throw fail('ACCOUNT_SWITCH_FAILED', '写入 Antigravity 本机凭据失败，请确认旧进程已关闭后重试。');
      }
    }
    try {
      target.deviceIdentity = syncAntigravityDeviceIdentity(targetDeviceIdentity, credOpts);
    } catch {
      // Never block credential switch if optional IDE telemetry files are locked or inaccessible.
    }

    commitActiveAccountState('antigravity', target);

    return Object.freeze({
      appId: 'antigravity',
      activeAccountId: target.id,
      switchedLocalFile,
      account: projectAccount(target, target.id, state.groups),
    });
  }

  function switchAccount(params = {}) {
    try {
      const result = switchAccountInner(params);
      if (result && typeof result.then === 'function') {
        return result.catch(err => {
          throw normalizeAccountOperationError(err, { stage: 'switch' });
        });
      }
      return result;
    } catch (err) {
      throw normalizeAccountOperationError(err, { stage: 'switch' });
    }
  }

  function switchAccountInner({ appId, accountId } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) {
      throw fail('ACCOUNT_NOT_FOUND', '目标账号槽位不存在。');
    }
    const prevId = state.activeByApp[normalizedApp] || null;
    const prevAccount = prevId && prevId !== id
      ? state.accounts.find(item => item.appId === normalizedApp && item.id === prevId)
      : null;

    if (normalizedApp === 'antigravity') {
      return switchAntigravityAccount(target, prevAccount);
    }

    let switchedLocalFile = false;
    let switchNote = null;
    let partitionIsolated = false;

    if (normalizedApp === 'cursor') {
      const dbPath = findCursorDbPath();
      const targetEmail = normalizeEmail(target.email);
      let targetKeys = target.snapshot?.kind === 'cursor-vscdb'
        ? { ...target.snapshot.keys }
        : {
          ...(target.oauthToken ? { 'cursorAuth/accessToken': target.oauthToken } : {}),
          ...(target.refreshToken ? { 'cursorAuth/refreshToken': target.refreshToken } : {}),
          ...(target.email ? { 'cursorAuth/cachedEmail': target.email } : {}),
          ...(target.plan ? { 'cursorAuth/stripeMembershipType': target.plan } : {}),
        };
      const snapEmail = normalizeEmail(targetKeys['cursorAuth/cachedEmail']);
      const snapConflict = targetEmailConflicts(snapEmail, target);
      if (snapConflict) {
        if (target.oauthToken || target.refreshToken) {
          targetKeys = {
            ...(target.oauthToken ? { 'cursorAuth/accessToken': target.oauthToken } : {}),
            ...(target.refreshToken ? { 'cursorAuth/refreshToken': target.refreshToken } : {}),
            ...(target.email ? { 'cursorAuth/cachedEmail': target.email } : {}),
            ...(target.plan ? { 'cursorAuth/stripeMembershipType': target.plan } : {}),
          };
          target.snapshot = { kind: 'cursor-vscdb', keys: targetKeys };
        } else {
          throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Cursor 账号快照与目标邮箱不一致，已拒绝写入，请重新导入或授权。');
        }
      }
      if (existsSync(dbPath) && Object.keys(targetKeys).length > 0) {
        try {
          if (prevAccount) {
            const existingKeys = readVscdbKeys(dbPath, [
              'cursorAuth/cachedEmail',
              'cursorAuth/stripeMembershipType',
              'cursorAuth/accessToken',
              'cursorAuth/refreshToken',
              'cursorAuth/cachedSignUpType',
            ]);
            if (Object.keys(existingKeys).length && diskIdentityMatchesPrevAccount(existingKeys['cursorAuth/cachedEmail'], prevAccount)) {
              prevAccount.snapshot = { kind: 'cursor-vscdb', keys: existingKeys };
            }
          }
          switchedLocalFile = writeVscdbKeys(dbPath, targetKeys);
          const verifyKeys = readVscdbKeys(dbPath, ['cursorAuth/cachedEmail']);
          if (targetEmail && normalizeEmail(verifyKeys['cursorAuth/cachedEmail']) && normalizeEmail(verifyKeys['cursorAuth/cachedEmail']) !== targetEmail) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 Cursor state.vscdb 后回读校验失败：磁盘邮箱与目标不一致。');
          }
          const storageJsonPath = path.join(path.dirname(dbPath), 'storage.json');
          if (switchedLocalFile && existsSync(storageJsonPath)) {
            try {
              const st = JSON.parse(readFileSync(storageJsonPath, 'utf8'));
              if (targetKeys['cursorAuth/cachedEmail']) st['cursorAuth/cachedEmail'] = targetKeys['cursorAuth/cachedEmail'];
              if (targetKeys['cursorAuth/stripeMembershipType']) st['cursorAuth/stripeMembershipType'] = targetKeys['cursorAuth/stripeMembershipType'];
              atomicWriteBuffer(storageJsonPath, Buffer.from(JSON.stringify(st, null, 2), 'utf8'));
            } catch {}
          }
        } catch (err) {
          if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
          throw fail('ACCOUNT_SWITCH_FAILED', '写入 Cursor state.vscdb 失败，请先关闭 Cursor 后重试。');
        }
      }
    } else if (normalizedApp === 'windsurf') {
      const dbPath = findWindsurfDbPath();
      const targetEmail = normalizeEmail(target.email);
      let authJsonStr = target.snapshot?.kind === 'windsurf-vscdb'
        ? target.snapshot.keys?.windsurfAuthStatus
        : null;
      const snapAuthObj = parseJsonObject(authJsonStr);
      if (snapAuthObj && targetEmailConflicts(snapAuthObj.email || snapAuthObj.name, target)) {
        if (target.oauthToken) {
          authJsonStr = JSON.stringify({
            apiKey: target.oauthToken,
            ...(target.email ? { email: target.email, name: target.label || target.email } : {}),
            ...(target.plan ? { planName: target.plan } : {}),
          });
          target.snapshot = { kind: 'windsurf-vscdb', keys: { windsurfAuthStatus: authJsonStr } };
        } else {
          throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Windsurf 账号快照与目标邮箱不一致，已拒绝写入，请重新导入。');
        }
      }
      if (!authJsonStr && target.oauthToken) {
        authJsonStr = JSON.stringify({
          apiKey: target.oauthToken,
          ...(target.email ? { email: target.email, name: target.label || target.email } : {}),
          ...(target.plan ? { planName: target.plan } : {}),
        });
        target.snapshot = { kind: 'windsurf-vscdb', keys: { windsurfAuthStatus: authJsonStr } };
      }
      if (existsSync(dbPath) && authJsonStr) {
        try {
          if (prevAccount) {
            const existingKeys = readVscdbKeys(dbPath, ['windsurfAuthStatus']);
            if (existingKeys.windsurfAuthStatus) {
              const prevParsed = parseJsonObject(existingKeys.windsurfAuthStatus);
              if (diskIdentityMatchesPrevAccount(prevParsed?.email || prevParsed?.name, prevAccount)) {
                prevAccount.snapshot = { kind: 'windsurf-vscdb', keys: existingKeys };
              }
            }
          }
          switchedLocalFile = writeVscdbKeys(dbPath, { windsurfAuthStatus: authJsonStr });
          const verifyKeys = readVscdbKeys(dbPath, ['windsurfAuthStatus']);
          const verifyObj = parseJsonObject(verifyKeys.windsurfAuthStatus);
          if (targetEmail && verifyObj?.email && normalizeEmail(verifyObj.email) !== targetEmail) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 Windsurf state.vscdb 后回读校验失败：磁盘邮箱与目标不一致。');
          }
        } catch (err) {
          if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
          throw fail('ACCOUNT_SWITCH_FAILED', '写入 Windsurf state.vscdb 失败，请先关闭 Windsurf 后重试。');
        }
      }
    } else if (normalizedApp === 'claude-code') {
      const credsPath = path.join(homeDir, '.claude', '.credentials.json');
      const cfgPath = path.join(homeDir, '.claude.json');
      const isMac = platform === 'macos' || platform === 'darwin';
      const targetEmail = normalizeEmail(target.email);
      const readCurrentClaudeCreds = () => {
        if (isMac) {
          const kc = readClaudeCodeKeychainCredentials({ platform, execMacKeychain });
          if (kc?.parsed) return { obj: kc.parsed, buf: Buffer.from(kc.raw, 'utf8'), fromKeychain: true };
        }
        if (existsSync(credsPath)) {
          const buf = readFileSync(credsPath);
          return { obj: parseJsonObject(buf) || {}, buf, fromKeychain: false };
        }
        return { obj: {}, buf: null, fromKeychain: false };
      };
      const writeClaudeCredsObject = credsObj => {
        const nextBuf = Buffer.from(JSON.stringify(credsObj, null, 2), 'utf8');
        let wroteKeychain = false;
        if (isMac) {
          wroteKeychain = writeClaudeCodeKeychainCredentials({ platform, payloadObj: credsObj, execMacKeychain });
        }
        if (!isMac || !wroteKeychain || existsSync(credsPath)) {
          atomicWriteBuffer(credsPath, nextBuf);
        }
        return { nextBuf, wroteKeychain };
      };
      try {
        const existingCreds = readCurrentClaudeCreds();
        if (prevAccount && (existingCreds.buf || existsSync(cfgPath))) {
          const prevCredsB64 = existingCreds.buf ? existingCreds.buf.toString('base64') : null;
          const prevCreds = existingCreds.obj?.claudeAiOauth || null;
          const prevOauthAcct = existsSync(cfgPath)
            ? (parseJsonObject(readFileSync(cfgPath))?.oauthAccount || null)
            : null;
          const diskExpMs = parseFlexibleExpiryMs(prevCreds?.expiresAt);
          const vaultExpMs = parseFlexibleExpiryMs(prevAccount.tokenExpiry);
          const diskRt = cleanText(prevCreds?.refreshToken || '', 4096);
          const { absorb, promoteTokens } = shouldPreferDiskOverVault({
            diskAtExp: diskExpMs,
            vaultAtExp: vaultExpMs,
            diskRt,
            vaultRt: prevAccount.refreshToken,
          });
          if (diskIdentityMatchesPrevAccount(prevOauthAcct?.emailAddress, prevAccount)
              && (!prevCreds || diskRt || !prevAccount.refreshToken)
              && absorb) {
            prevAccount.snapshot = {
              kind: 'claude-code-dual',
              targetPath: credsPath,
              payloadBase64: prevCredsB64,
              claudeAiOauth: prevCreds,
              oauthAccount: prevOauthAcct,
              ...(existingCreds.fromKeychain ? { keychainBacked: true } : {}),
            };
            if (promoteTokens && prevCreds) {
              if (typeof prevCreds.accessToken === 'string' && prevCreds.accessToken) prevAccount.oauthToken = prevCreds.accessToken;
              if (diskRt) prevAccount.refreshToken = diskRt;
              if (diskExpMs !== null) prevAccount.tokenExpiry = new Date(diskExpMs).toISOString();
            }
          }
        }
        const snapDualEmail = target.snapshot?.oauthAccount?.emailAddress || null;
        const snapConflict = targetEmailConflicts(snapDualEmail, target);
        if (snapConflict && !target.oauthToken) {
          throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Claude Code 账号快照与目标邮箱不一致，已拒绝写入，请重新授权。');
        }
        if (!snapConflict && (target.snapshot?.kind === 'claude-code-dual' || (target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string'))) {
          const mergedCreds = buildMergedClaudeCreds(target, existingCreds.obj || {});
          if (mergedCreds) {
            const { nextBuf: nextCredsBuf, wroteKeychain } = writeClaudeCredsObject(mergedCreds.credsObj);
            switchedLocalFile = true;
            const targetOauthAcct = target.snapshot?.oauthAccount || target.extraMeta?.claudeOauthAccount || null;
            if (targetOauthAcct && typeof targetOauthAcct === 'object') {
              const curCfgObj = existsSync(cfgPath) ? (parseJsonObject(readFileSync(cfgPath)) || {}) : {};
              curCfgObj.oauthAccount = targetOauthAcct;
              atomicWriteBuffer(cfgPath, Buffer.from(JSON.stringify(curCfgObj, null, 2), 'utf8'));
            }
            target.snapshot = {
              kind: 'claude-code-dual',
              targetPath: credsPath,
              payloadBase64: nextCredsBuf.toString('base64'),
              claudeAiOauth: mergedCreds.claudeAiOauth,
              oauthAccount: targetOauthAcct,
              ...(wroteKeychain ? { keychainBacked: true } : {}),
            };
          } else if (typeof target.snapshot?.payloadBase64 === 'string') {
            const rawSnapBuf = Buffer.from(target.snapshot.payloadBase64, 'base64');
            const parsedSnap = parseJsonObject(rawSnapBuf);
            if (isMac && parsedSnap) {
              writeClaudeCredsObject({ ...(existingCreds.obj || {}), ...parsedSnap });
            } else {
              atomicWriteBuffer(credsPath, rawSnapBuf);
            }
            switchedLocalFile = true;
          }
        } else if (target.oauthToken || target.refreshToken) {
          const curCredsObj = { ...(existingCreds.obj || {}) };
          const explicitExpMs = parseFlexibleExpiryMs(target.tokenExpiry);
          const nextCreds = {
            ...(target.oauthToken ? { accessToken: target.oauthToken } : {}),
            ...(target.refreshToken ? { refreshToken: target.refreshToken } : {}),
            ...(explicitExpMs !== null ? { expiresAt: explicitExpMs } : {}),
            ...(target.plan ? { subscriptionType: target.plan } : {}),
          };
          curCredsObj.claudeAiOauth = nextCreds;
          const { nextBuf: nextCredsBuf, wroteKeychain } = writeClaudeCredsObject(curCredsObj);
          const extraAcct = target.extraMeta?.claudeOauthAccount;
          const cleanExtraAcct = extraAcct && !targetEmailConflicts(extraAcct.emailAddress, target) ? extraAcct : null;
          let writtenOauthAcct = cleanExtraAcct;
          if (existsSync(cfgPath) || cleanExtraAcct || target.email) {
            const curCfgObj = existsSync(cfgPath) ? (parseJsonObject(readFileSync(cfgPath)) || {}) : {};
            if (cleanExtraAcct) {
              curCfgObj.oauthAccount = cleanExtraAcct;
            } else if (target.email) {
              curCfgObj.oauthAccount = {
                ...(curCfgObj.oauthAccount && typeof curCfgObj.oauthAccount === 'object' ? curCfgObj.oauthAccount : {}),
                emailAddress: target.email,
              };
            }
            if (curCfgObj.oauthAccount) {
              writtenOauthAcct = curCfgObj.oauthAccount;
              atomicWriteBuffer(cfgPath, Buffer.from(JSON.stringify(curCfgObj, null, 2), 'utf8'));
            }
          }
          target.snapshot = {
            kind: 'claude-code-dual',
            targetPath: credsPath,
            payloadBase64: nextCredsBuf.toString('base64'),
            claudeAiOauth: nextCreds,
            oauthAccount: writtenOauthAcct,
            ...(wroteKeychain ? { keychainBacked: true } : {}),
          };
          switchedLocalFile = true;
        }
        if (switchedLocalFile && targetEmail && existsSync(cfgPath)) {
          const writtenCfgEmail = normalizeEmail(parseJsonObject(readFileSync(cfgPath))?.oauthAccount?.emailAddress);
          if (writtenCfgEmail && writtenCfgEmail !== targetEmail) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.claude.json 后回读校验失败：磁盘邮箱与目标不一致。');
          }
        }
      } catch (err) {
        if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
        throw fail('ACCOUNT_SWITCH_FAILED', '切换 Claude Code 凭据失败，请确认未占用 ~/.claude/.credentials.json 或系统钥匙串权限正常。');
      }
    } else if (normalizedApp === 'gemini-cli') {
      const oauthPath = path.join(homeDir, '.gemini', 'oauth_creds.json');
      const acctPath = path.join(homeDir, '.gemini', 'google_accounts.json');
      const targetEmail = normalizeEmail(target.email);
      const extractGeminiEmails = (acctBuf, oauthBuf) => {
        const acctObj = parseJsonObject(acctBuf);
        const oauthObj = parseJsonObject(oauthBuf);
        const acctEmail = typeof acctObj?.active === 'string' ? acctObj.active : acctObj?.active?.email;
        const jwtEmail = decodeJwtPayload(oauthObj?.id_token)?.email;
        return normalizeEmail(jwtEmail) || normalizeEmail(acctEmail);
      };
      const hasTargetData = Boolean(
        target.snapshot?.kind === 'gemini-cli-dual'
        || target.refreshToken
        || target.oauthToken
        || target.email,
      );
      if (hasTargetData) {
        try {
          if (prevAccount && (existsSync(oauthPath) || existsSync(acctPath))) {
            const diskOauthBuf = existsSync(oauthPath) ? readFileSync(oauthPath) : null;
            const diskAcctBuf = existsSync(acctPath) ? readFileSync(acctPath) : null;
            const diskEmail = extractGeminiEmails(diskAcctBuf, diskOauthBuf);
            const diskOauthObj = parseJsonObject(diskOauthBuf);
            const diskExpMs = parseFlexibleExpiryMs(diskOauthObj?.expiry_date);
            const vaultExpMs = parseFlexibleExpiryMs(prevAccount.tokenExpiry);
            const diskRt = cleanText(diskOauthObj?.refresh_token || '', 4096);
            const { absorb, promoteTokens } = shouldPreferDiskOverVault({
              diskAtExp: diskExpMs,
              vaultAtExp: vaultExpMs,
              diskRt,
              vaultRt: prevAccount.refreshToken,
            });
            if (diskIdentityMatchesPrevAccount(diskEmail, prevAccount)
                && (!diskOauthObj || diskRt || !prevAccount.refreshToken)
                && absorb) {
              prevAccount.snapshot = {
                kind: 'gemini-cli-dual',
                oauthPath,
                accountsPath: acctPath,
                oauthBase64: diskOauthBuf ? diskOauthBuf.toString('base64') : null,
                accountsBase64: diskAcctBuf ? diskAcctBuf.toString('base64') : null,
                email: prevAccount.email,
              };
              if (promoteTokens && diskOauthObj) {
                if (typeof diskOauthObj.access_token === 'string' && diskOauthObj.access_token) prevAccount.oauthToken = diskOauthObj.access_token;
                if (diskRt) prevAccount.refreshToken = diskRt;
                if (typeof diskOauthObj.id_token === 'string' && diskOauthObj.id_token) prevAccount.idToken = diskOauthObj.id_token;
                if (diskExpMs !== null) prevAccount.tokenExpiry = new Date(diskExpMs).toISOString();
              }
            }
          }
          const snapAcctBuf = target.snapshot?.accountsBase64 ? Buffer.from(target.snapshot.accountsBase64, 'base64') : null;
          const snapOauthBuf = target.snapshot?.oauthBase64 ? Buffer.from(target.snapshot.oauthBase64, 'base64') : null;
          const snapEmail = extractGeminiEmails(snapAcctBuf, snapOauthBuf) || normalizeEmail(target.snapshot?.email);
          const snapConflict = targetEmailConflicts(snapEmail, target);
          const fieldIdEmail = decodeJwtPayload(target.idToken)?.email || null;
          const fieldConflict = targetEmailConflicts(fieldIdEmail, target);

          if ((snapConflict || fieldConflict) && !((target.oauthToken || target.refreshToken) && !fieldConflict)) {
            throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Gemini CLI 账号凭据与目标邮箱不一致，已拒绝写入，请重新授权或导入。');
          }

          const mergedGeminiOauthBuf = buildMergedGeminiOauthBuffer(target);
          if (mergedGeminiOauthBuf) {
            atomicWriteBuffer(oauthPath, mergedGeminiOauthBuf);
            switchedLocalFile = true;
          } else if (!snapConflict && snapOauthBuf) {
            atomicWriteBuffer(oauthPath, snapOauthBuf);
            switchedLocalFile = true;
          } else if ((target.oauthToken || target.refreshToken) && !fieldConflict) {
            const payload = {
              ...(target.oauthToken ? { access_token: target.oauthToken } : {}),
              ...(target.refreshToken ? { refresh_token: target.refreshToken } : {}),
              ...(target.idToken ? { id_token: target.idToken } : {}),
              ...(target.tokenExpiry ? { expiry_date: Date.parse(target.tokenExpiry) || undefined } : {}),
              token_type: 'Bearer',
            };
            const cleanOauthBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
            atomicWriteBuffer(oauthPath, cleanOauthBuf);
            switchedLocalFile = true;
          }
          if (!snapConflict && snapAcctBuf) {
            let nextSnapAcct = { active: target.email || null, old: [] };
            const parsedSnap = parseJsonObject(snapAcctBuf);
            if (parsedSnap) {
              nextSnapAcct = { ...parsedSnap, old: [] };
            }
            atomicWriteBuffer(acctPath, Buffer.from(JSON.stringify(nextSnapAcct, null, 2), 'utf8'));
            switchedLocalFile = true;
          } else if (target.email) {
            let curAcct = { active: target.email, old: [] };
            if (existsSync(acctPath)) {
              try {
                const parsed = JSON.parse(readFileSync(acctPath, 'utf8'));
                curAcct = {
                  ...parsed,
                  active: typeof parsed?.active === 'object' && parsed.active !== null
                    ? { ...parsed.active, email: target.email }
                    : target.email,
                  old: [],
                };
              } catch {}
            }
            const cleanAcctBuf = Buffer.from(JSON.stringify(curAcct, null, 2), 'utf8');
            atomicWriteBuffer(acctPath, cleanAcctBuf);
            switchedLocalFile = true;
          }
          if (switchedLocalFile && (snapConflict || mergedGeminiOauthBuf)) {
            target.snapshot = {
              kind: 'gemini-cli-dual',
              oauthPath,
              accountsPath: acctPath,
              oauthBase64: existsSync(oauthPath) ? readFileSync(oauthPath).toString('base64') : null,
              accountsBase64: existsSync(acctPath) ? readFileSync(acctPath).toString('base64') : null,
              email: target.email || null,
            };
          }
          if (switchedLocalFile && targetEmail) {
            const readEmail = extractGeminiEmails(
              existsSync(acctPath) ? readFileSync(acctPath) : null,
              existsSync(oauthPath) ? readFileSync(oauthPath) : null,
            );
            if (readEmail && readEmail !== targetEmail) {
              throw fail('ACCOUNT_SWITCH_FAILED', '写入 Gemini CLI 凭据后回读校验失败：磁盘邮箱与目标不一致。');
            }
          }
        } catch (err) {
          if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
          throw fail('ACCOUNT_SWITCH_FAILED', '写入 Gemini CLI 凭据失败，请稍后重试。');
        }
      }
    } else if (normalizedApp === 'grok-cli') {
      const grokPath = path.join(homeDir, '.grok', 'auth.json');
      const targetEmail = normalizeEmail(target.email);
      const extractGrokEmail = (obj, prefScope = null) => {
        if (!obj || typeof obj !== 'object') return null;
        const activeKey = prefScope || obj.default || obj.activeScope || null;
        const scoped = activeKey && obj.scopes?.[activeKey] ? obj.scopes[activeKey] : null;
        return normalizeEmail(scoped?.email) || normalizeEmail(obj.email);
      };
      try {
        if (prevAccount && existsSync(grokPath)) {
          const diskBuf = readFileSync(grokPath);
          const diskObj = parseJsonObject(diskBuf);
          const diskEmail = extractGrokEmail(diskObj, prevAccount.extraMeta?.registryScope);
          const scopeMatch = Boolean(prevAccount.extraMeta?.registryScope && diskObj?.default === prevAccount.extraMeta.registryScope);
          if ((normalizeEmail(prevAccount.email) ? diskEmail === normalizeEmail(prevAccount.email) : (scopeMatch || diskIdentityMatchesPrevAccount(diskEmail, prevAccount)))) {
            prevAccount.snapshot = {
              kind: 'file',
              targetPath: grokPath,
              payloadBase64: diskBuf.toString('base64'),
            };
          }
        }
        const snapObj = target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string'
          ? parseJsonObject(Buffer.from(target.snapshot.payloadBase64, 'base64'))
          : null;
        const snapEmail = extractGrokEmail(snapObj, target.extraMeta?.registryScope);
        const snapConflict = targetEmailConflicts(snapEmail, target);
        if (snapConflict && !target.oauthToken) {
          throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Grok CLI 账号快照与目标邮箱不一致，已拒绝写入，请重新导入。');
        }
        if (!snapConflict && target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string') {
          const existingObj = existsSync(grokPath) ? parseJsonObject(readFileSync(grokPath)) : null;
          if (existingObj?.scopes && typeof existingObj.scopes === 'object' && target.extraMeta?.registryScope && snapObj) {
            const scopeName = target.extraMeta.registryScope;
            const merged = {
              ...existingObj,
              default: scopeName,
              scopes: {
                ...existingObj.scopes,
                [scopeName]: snapObj.scopes?.[scopeName] || snapObj,
              },
            };
            atomicWriteBuffer(grokPath, Buffer.from(JSON.stringify(merged, null, 2), 'utf8'));
          } else {
            atomicWriteBuffer(grokPath, Buffer.from(target.snapshot.payloadBase64, 'base64'));
          }
          switchedLocalFile = true;
        } else if (target.oauthToken) {
          const existingObj = existsSync(grokPath) ? (parseJsonObject(readFileSync(grokPath)) || {}) : {};
          const payload = {
            ...existingObj,
            ...(target.oauthToken.startsWith('xai-')
              ? { apiKey: target.oauthToken, authMode: 'api_key' }
              : {
                access_token: target.oauthToken,
                ...('accessToken' in existingObj ? { accessToken: target.oauthToken } : {}),
                ...(target.refreshToken ? { refresh_token: target.refreshToken } : {}),
              }),
            ...(target.email ? { email: target.email } : {}),
          };
          const cleanBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
          atomicWriteBuffer(grokPath, cleanBuf);
          target.snapshot = { kind: 'file', targetPath: grokPath, payloadBase64: cleanBuf.toString('base64') };
          switchedLocalFile = true;
        }
        if (switchedLocalFile && targetEmail && existsSync(grokPath)) {
          const writtenEmail = extractGrokEmail(parseJsonObject(readFileSync(grokPath)), target.extraMeta?.registryScope);
          if (writtenEmail && writtenEmail !== targetEmail) {
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.grok/auth.json 后回读校验失败：磁盘邮箱与目标不一致。');
          }
        }
      } catch (err) {
        if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
        throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.grok/auth.json 失败，请确认 Grok CLI 未占用配置。');
      }
    } else if (normalizedApp === 'copilot') {
      const hostsPath = allowlistedSwitchTarget('copilot');
      const extractCopilotUser = bufOrObj => {
        const obj = Buffer.isBuffer(bufOrObj) || typeof bufOrObj === 'string' ? parseJsonObject(bufOrObj) : bufOrObj;
        const first = obj ? Object.values(obj)[0] : null;
        return normalizeHandle(first?.user);
      };
      const expectedCopilotHandle = rec => {
        if (normalizeEmail(rec?.email)) return normalizeHandle(rec.email);
        const lbl = cleanText(rec?.label || '', 160);
        if (!lbl || /本机账号|本机配置|本机已登录会话/.test(lbl)) return null;
        return normalizeHandle(lbl);
      };
      if (hostsPath) {
        try {
          if (prevAccount && existsSync(hostsPath)) {
            const diskBuf = readFileSync(hostsPath);
            const diskUser = extractCopilotUser(diskBuf);
            const prevHandle = expectedCopilotHandle(prevAccount);
            if (!prevHandle || (diskUser && diskUser === prevHandle)) {
              const appsP = hostsPath.replace(/hosts\.json$/, 'apps.json');
              prevAccount.snapshot = {
                kind: 'copilot-files',
                targetPath: hostsPath,
                payloadBase64: diskBuf.toString('base64'),
                appsPath: appsP,
                appsBase64: existsSync(appsP) ? readFileSync(appsP).toString('base64') : null,
              };
            }
          }
          const targetHandle = expectedCopilotHandle(target);
          let snapBuf = typeof target.snapshot?.payloadBase64 === 'string' ? Buffer.from(target.snapshot.payloadBase64, 'base64') : null;
          const snapUser = snapBuf ? extractCopilotUser(snapBuf) : null;
          const snapConflict = Boolean(targetHandle && snapUser && snapUser !== targetHandle);
          if (snapConflict && !target.oauthToken) {
            throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Copilot 账号快照与目标用户不一致，已拒绝写入，请重新授权或导入。');
          }
          if (!snapConflict && (target.snapshot?.kind === 'copilot-files' || target.snapshot?.kind === 'file') && snapBuf) {
            atomicWriteBuffer(target.snapshot.targetPath || hostsPath, snapBuf);
            if (target.snapshot.kind === 'copilot-files' && target.snapshot.appsPath && target.snapshot.appsBase64) {
              atomicWriteBuffer(target.snapshot.appsPath, Buffer.from(target.snapshot.appsBase64, 'base64'));
            }
            switchedLocalFile = true;
          } else if (target.oauthToken) {
            const existingHosts = existsSync(hostsPath) ? (parseJsonObject(readFileSync(hostsPath)) || {}) : {};
            const hostKey = Object.keys(existingHosts)[0] || 'github.com';
            const userLabel = cleanText(target.label || target.email || existingHosts[hostKey]?.user || 'github-user', 160);
            const nextHosts = {
              ...existingHosts,
              [hostKey]: {
                ...(existingHosts[hostKey] && typeof existingHosts[hostKey] === 'object' ? existingHosts[hostKey] : {}),
                user: userLabel,
                oauth_token: target.oauthToken,
              },
            };
            const hostsBuf = Buffer.from(JSON.stringify(nextHosts, null, 2), 'utf8');
            atomicWriteBuffer(hostsPath, hostsBuf);

            const appsP = hostsPath.replace(/hosts\.json$/, 'apps.json');
            const existingApps = existsSync(appsP) ? (parseJsonObject(readFileSync(appsP)) || {}) : {};
            const appKey = Object.keys(existingApps)[0] || 'github.com:Iv1.b507a08c87ecfe98';
            const nextApps = {
              ...existingApps,
              [appKey]: {
                ...(existingApps[appKey] && typeof existingApps[appKey] === 'object' ? existingApps[appKey] : { githubAppId: 'Iv1.b507a08c87ecfe98' }),
                user: userLabel,
                oauth_token: target.oauthToken,
              },
            };
            const appsBuf = Buffer.from(JSON.stringify(nextApps, null, 2), 'utf8');
            atomicWriteBuffer(appsP, appsBuf);
            target.snapshot = {
              kind: 'copilot-files',
              targetPath: hostsPath,
              payloadBase64: hostsBuf.toString('base64'),
              appsPath: appsP,
              appsBase64: appsBuf.toString('base64'),
            };
            switchedLocalFile = true;
          }
          if (switchedLocalFile && existsSync(hostsPath)) {
            const verifyObj = parseJsonObject(readFileSync(hostsPath));
            const writtenUser = extractCopilotUser(verifyObj);
            if (targetHandle && writtenUser && writtenUser !== targetHandle) {
              throw fail('ACCOUNT_SWITCH_FAILED', '写入 Copilot hosts.json 后回读校验失败：用户与目标槽位不一致。');
            }
          }
        } catch (err) {
          if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
          throw fail('ACCOUNT_SWITCH_FAILED', '写入 GitHub Copilot 凭据文件失败。');
        }
      }
    } else if (normalizedApp === 'kiro') {
      const kiroTokenPath = allowlistedSwitchTarget('kiro');
      const targetEmail = normalizeEmail(target.email);
      if (kiroTokenPath) {
        try {
          if (prevAccount && existsSync(kiroTokenPath)) {
            const diskBuf = readFileSync(kiroTokenPath);
            const diskObj = parseJsonObject(diskBuf);
            const prevEmail = normalizeEmail(prevAccount.email);
            const matchByEmail = prevEmail ? normalizeEmail(diskObj?.email) === prevEmail : true;
            const matchByArn = !prevEmail && prevAccount.extraMeta?.profileArn
              ? diskObj?.profileArn === prevAccount.extraMeta.profileArn
              : matchByEmail;
            const diskExpMs = parseFlexibleExpiryMs(diskObj?.expiresAt);
            const vaultExpMs = parseFlexibleExpiryMs(prevAccount.tokenExpiry);
            const diskRt = cleanText(diskObj?.refreshToken || '', 4096);
            const { absorb, promoteTokens } = shouldPreferDiskOverVault({
              diskAtExp: diskExpMs,
              vaultAtExp: vaultExpMs,
              diskRt,
              vaultRt: prevAccount.refreshToken,
            });
            if (matchByArn && (!diskObj || diskRt || !prevAccount.refreshToken) && absorb) {
              prevAccount.snapshot = {
                kind: 'file',
                targetPath: kiroTokenPath,
                payloadBase64: diskBuf.toString('base64'),
              };
              if (promoteTokens && diskObj) {
                if (typeof diskObj.accessToken === 'string' && diskObj.accessToken) prevAccount.oauthToken = diskObj.accessToken;
                if (diskRt) prevAccount.refreshToken = diskRt;
                if (diskExpMs !== null) prevAccount.tokenExpiry = new Date(diskExpMs).toISOString();
              }
            }
          }
          const snapBuf = target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string'
            ? Buffer.from(target.snapshot.payloadBase64, 'base64')
            : null;
          const snapObj = snapBuf ? parseJsonObject(snapBuf) : null;
          const snapConflict = targetEmailConflicts(snapObj?.email, target);
          if (snapConflict && !(target.oauthToken || target.refreshToken)) {
            throw fail('ACCOUNT_SWITCH_FAILED', '检测到该 Kiro 账号快照与目标邮箱不一致，已拒绝写入，请重新授权或导入。');
          }
          const mergedKiroBuf = buildMergedKiroBuffer(target);
          if (mergedKiroBuf) {
            atomicWriteBuffer(kiroTokenPath, mergedKiroBuf);
            if (!snapConflict && target.snapshot?.companionPath && target.snapshot?.companionBase64) {
              atomicWriteBuffer(target.snapshot.companionPath, Buffer.from(target.snapshot.companionBase64, 'base64'));
            }
            target.snapshot = {
              kind: 'file',
              targetPath: kiroTokenPath,
              payloadBase64: mergedKiroBuf.toString('base64'),
              ...(!snapConflict && target.snapshot?.companionPath ? { companionPath: target.snapshot.companionPath } : {}),
              ...(!snapConflict && target.snapshot?.companionBase64 ? { companionBase64: target.snapshot.companionBase64 } : {}),
            };
            switchedLocalFile = true;
          } else if (!snapConflict && snapBuf) {
            atomicWriteBuffer(kiroTokenPath, snapBuf);
            if (target.snapshot.companionPath && target.snapshot.companionBase64) {
              atomicWriteBuffer(target.snapshot.companionPath, Buffer.from(target.snapshot.companionBase64, 'base64'));
            }
            switchedLocalFile = true;
          } else if (target.oauthToken || target.refreshToken) {
            const kiroPayload = {
              accessToken: target.oauthToken || '',
              ...(target.refreshToken ? { refreshToken: target.refreshToken } : {}),
              ...(target.tokenExpiry ? { expiresAt: target.tokenExpiry } : {}),
              authMethod: target.extraMeta?.authMethod || target.plan || 'Builder ID',
              region: target.extraMeta?.region || 'us-east-1',
              ...(target.extraMeta?.profileArn ? { profileArn: target.extraMeta.profileArn } : {}),
              ...(target.extraMeta?.startUrl ? { startUrl: target.extraMeta.startUrl } : {}),
              ...(target.email ? { email: target.email } : {}),
            };
            const cleanBuf = Buffer.from(JSON.stringify(kiroPayload, null, 2), 'utf8');
            atomicWriteBuffer(kiroTokenPath, cleanBuf);
            target.snapshot = { kind: 'file', targetPath: kiroTokenPath, payloadBase64: cleanBuf.toString('base64') };
            switchedLocalFile = true;
          }
          if (switchedLocalFile && targetEmail && existsSync(kiroTokenPath)) {
            const writtenEmail = normalizeEmail(parseJsonObject(readFileSync(kiroTokenPath))?.email);
            if (writtenEmail && writtenEmail !== targetEmail) {
              throw fail('ACCOUNT_SWITCH_FAILED', '写入 Kiro 凭据文件后回读校验失败：磁盘邮箱与目标不一致。');
            }
          }
        } catch (err) {
          if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
          throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.aws/sso/cache/kiro-auth-token.json 失败。');
        }
      }
    } else if (normalizedApp === 'claude-desktop') {
      const cfgPath = allowlistedSwitchTarget('claude-desktop');
      if (cfgPath && target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string') {
        try {
          if (prevAccount && existsSync(cfgPath)) {
            const diskBuf = readFileSync(cfgPath);
            const diskObj = parseJsonObject(diskBuf);
            if (diskIdentityMatchesPrevAccount(diskObj?.email || diskObj?.user?.email, prevAccount)) {
              prevAccount.snapshot = { kind: 'file', targetPath: cfgPath, payloadBase64: diskBuf.toString('base64') };
            }
          }
          const snapObj = parseJsonObject(Buffer.from(target.snapshot.payloadBase64, 'base64'));
          if (!targetEmailConflicts(snapObj?.email || snapObj?.user?.email, target)) {
            atomicWriteBuffer(cfgPath, Buffer.from(target.snapshot.payloadBase64, 'base64'));
            switchedLocalFile = true;
          }
        } catch {}
      }
      switchNote = 'Claude Desktop 官方客户端登录态受系统加密 Cookie 保护，如需多账号免重登隔离切换，请使用「Claude」独立安全容器或「Claude Code」。';
    } else if (webContainerApps.has(normalizedApp)) {
      partitionIsolated = true;
    } else if (normalizedApp === 'codex' || normalizedApp === 'codex-desktop') {
      const allowedTargetPath = allowlistedSwitchTarget(normalizedApp);
      const cliTargetPath = path.join(homeDir, '.codex-cli', 'auth.json');
      const finalizeCodexSwitch = () => {
        if (allowedTargetPath) {
          try {
            if (prevAccount && existsSync(allowedTargetPath)) {
              absorbDiskCodexSnapshotToPrevAccount(prevAccount, allowedTargetPath);
            }

            const targetIdPayload = decodeJwtPayload(target.idToken);
            const targetAuthMeta = targetIdPayload?.['https://api.openai.com/auth'];
            const targetEmail = normalizeEmail(target.email);
            const targetAccountId = cleanText(target.extraMeta?.accountId || targetAuthMeta?.chatgpt_account_id || '', 96) || null;
            const mergedBuf = buildMergedCodexAuthBuffer(target);

            if (mergedBuf) {
              atomicWriteBuffer(allowedTargetPath, mergedBuf);
              if (allowedTargetPath !== cliTargetPath && existsSync(cliTargetPath)) {
                try { atomicWriteBuffer(cliTargetPath, mergedBuf); } catch {}
              }
              target.snapshot = {
                kind: 'file',
                targetPath: allowedTargetPath,
                payloadBase64: mergedBuf.toString('base64'),
              };
              switchedLocalFile = true;
            }

            if (switchedLocalFile && existsSync(allowedTargetPath)) {
              const writtenIdentity = extractCodexIdentityFromBuffer(readFileSync(allowedTargetPath));
              if (targetEmail && writtenIdentity.email && writtenIdentity.email !== targetEmail) {
                throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.codex/auth.json 后回读校验失败：磁盘账号与目标邮箱不一致。');
              }
              if (targetAccountId && writtenIdentity.accountId && writtenIdentity.accountId !== targetAccountId) {
                throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.codex/auth.json 后回读校验失败：account_id 与目标不一致。');
              }
            }
          } catch (err) {
            if (err?.code === 'ACCOUNT_SWITCH_FAILED') throw err;
            throw fail('ACCOUNT_SWITCH_FAILED', '写入 ~/.codex/auth.json 失败，请确认 Codex 未占用配置文件。');
          }
        }
        commitActiveAccountState(normalizedApp, target);
        return Object.freeze({
          appId: normalizedApp,
          activeAccountId: id,
          switchedLocalFile,
          ...(switchNote ? { switchNote } : {}),
          account: projectAccount(target, id, state.groups),
        });
      };

      const effectiveExpMs = resolveTokenEffectiveExpMs(target.oauthToken, target.tokenExpiry);
      const needsRefresh = Boolean(
        target.refreshToken && (
          !target.oauthToken
          || (Number.isFinite(effectiveExpMs) && effectiveExpMs - currentMs() < 600_000)
        ),
      );
      const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
      let codexRoute = null;
      try {
        codexRoute = resolveAccountExitRoute({ record: target, assignIfMissing: true, strictDensity: false });
      } catch {
        codexRoute = null;
      }
      const proxyUrl = codexRoute ? codexRoute.proxyUrl : effectiveProxyUrl();
      const allowDirect = effectiveDirectAllowed();
      const exitGeo = codexRoute ? codexRoute.exitGeo : effectiveExitGeo();
      if (needsRefresh && (mode === 'own_network' || proxyUrl)) {
        return (async () => {
          try {
            const refreshed = await refreshCodexToken({
              refreshToken: target.refreshToken,
              proxyUrl,
              allowDirect,
              exitGeo,
              fetchImpl,
            });
            if (refreshed?.accessToken) {
              target.oauthToken = refreshed.accessToken;
              target.refreshToken = refreshed.refreshToken || target.refreshToken;
              target.idToken = refreshed.idToken || target.idToken;
              target.tokenExpiry = refreshed.expiry || target.tokenExpiry;
              syncCodexSnapshotWithTokens(target, { targetPath: allowedTargetPath, syncActiveDisk: false });
            }
          } catch {}
          return finalizeCodexSwitch();
        })();
      }
      return finalizeCodexSwitch();
    } else {
      const allowedTargetPath = allowlistedSwitchTarget(normalizedApp);
      if (allowedTargetPath && target.snapshot?.kind === 'file' && typeof target.snapshot.payloadBase64 === 'string') {
        try {
          if (prevAccount && existsSync(allowedTargetPath)) {
            prevAccount.snapshot = {
              kind: 'file',
              targetPath: allowedTargetPath,
              payloadBase64: readFileSync(allowedTargetPath).toString('base64'),
            };
          }
          atomicWriteBuffer(allowedTargetPath, Buffer.from(target.snapshot.payloadBase64, 'base64'));
          if (target.snapshot.companionPath && target.snapshot.companionBase64) {
            atomicWriteBuffer(target.snapshot.companionPath, Buffer.from(target.snapshot.companionBase64, 'base64'));
          }
          switchedLocalFile = true;
        } catch {
          throw fail('ACCOUNT_SWITCH_FAILED', '写入本机应用凭据目录失败，请确认目标应用未占用配置文件。');
        }
      }
    }

    commitActiveAccountState(normalizedApp, target);

    return Object.freeze({
      appId: normalizedApp,
      activeAccountId: id,
      switchedLocalFile,
      ...(switchNote ? { switchNote } : {}),
      ...(partitionIsolated ? { partitionIsolated: true } : {}),
      account: projectAccount(target, id, state.groups),
    });
  }

  async function refreshSingleAccountQuota(record, ts) {
    // 1. Auto-reprobe before giving up if slot lacks tokens/cookies or was a bare folder placeholder.
    if ((!record.oauthToken && !record.refreshToken && !record.extraMeta?.sessionCookie)
      || record.label === '本机已登录会话'
      || (typeof record.label === 'string' && record.label.includes('尚未登录'))) {
      if (!webContainerApps.has(record.appId)) {
        const probed = await probeLocalApp(record.appId).catch(() => null);
        if (probed) {
          if (probed.email && (!record.email || record.label === '本机已登录会话' || record.label.includes('尚未登录'))) {
            record.email = probed.email;
            record.label = probed.email;
          } else if (probed.label && (record.label === '本机已登录会话' || record.label.includes('尚未登录'))) {
            record.label = probed.label;
          }
          if (probed.plan && !record.plan) record.plan = probed.plan;
          if (probed.oauthToken && !record.oauthToken) record.oauthToken = probed.oauthToken;
          if (probed.refreshToken && !record.refreshToken) record.refreshToken = probed.refreshToken;
          if (probed.idToken && !record.idToken) record.idToken = probed.idToken;
          if (probed.tokenExpiry && !record.tokenExpiry) record.tokenExpiry = probed.tokenExpiry;
          if (probed.snapshot && !record.snapshot) record.snapshot = probed.snapshot;
          if (probed.extraMeta) record.extraMeta = { ...(record.extraMeta || {}), ...probed.extraMeta };
          if (Array.isArray(probed.quotas) && probed.quotas.length) {
            record.quotas = probed.quotas;
            record.credits = probed.credits || [];
            record.quotaState = 'synced';
            record.lastError = null;
            record.lastCheckedAt = ts;
            return true;
          }
        }
      }
    }

    // 2. Pure web containers without external quota APIs verify vault & partition health cleanly (and hydrate email if open).
    if (pureWebContainerApps.has(record.appId)) {
      if (!record.email && typeof webSessionProber === 'function') {
        const probed = await webSessionProber({ appId: record.appId, instanceId: record.id }).catch(() => null);
        if (probed?.email) {
          record.email = cleanText(probed.email, 160);
          if (!record.label || /已授权会话|默认安全容器/i.test(record.label)) record.label = record.email;
        }
      }
      record.lastCheckedAt = ts;
      record.quotaState = 'container_ready';
      record.lastError = null;
      return false;
    }

    const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
    let accountRoute;
    try {
      accountRoute = resolveAccountExitRoute({ record, assignIfMissing: true, strictDensity: false });
    } catch (err) {
      if (err?.code === 'PRIMARY_EXIT_UNAVAILABLE') {
        record.lastCheckedAt = ts;
        record.quotaState = 'refresh_failed';
        record.lastError = cleanText(err.message, 140);
        return false;
      }
      throw err;
    }
    const proxyUrl = accountRoute.proxyUrl;
    const accountExitGeo = accountRoute.exitGeo;
    const reportAndFailQuota = opts => {
      reportAccountTransportResult(accountRoute, {
        ok: false,
        error: opts.refreshErr || Object.assign(new Error(opts.defaultMessage || 'upstream error'), {
          status: opts.status || 0,
          isProxyTransport: !opts.status,
        }),
      });
      return applyQuotaFailureToRecord(record, opts);
    };
    const refreshSuccess = value => {
      if (value) reportAccountTransportResult(accountRoute, { ok: true });
      return value;
    };

    // 2b. For Claude Web / ChatGPT Web / Meta Muse isolated containers, probe persistent Chromium partition first (bypasses Cloudflare JA3 blocks and hydrates real identity + quotas).
    if ((record.appId === 'claude' || record.appId === 'chatgpt' || record.appId === 'metamuse') && typeof webSessionProber === 'function' && (mode === 'own_network' || proxyUrl)) {
      const probed = await webSessionProber({ appId: record.appId, instanceId: record.id }).catch(() => null);
      if (probed) {
        if (probed.email) {
          record.email = cleanText(probed.email, 160);
          if (!record.label || /已授权会话|默认安全容器|^Claude(?:\s+Web)?\s*\(|^ChatGPT\s*\(|^Meta\s*Muse\s*\(/i.test(record.label)) {
            record.label = record.email;
          }
        }
        const probedViewerId = record.appId === 'metamuse'
          ? normalizeMetaMuseViewerId(probed.viewerId ?? probed.viewer_id)
          : null;
        if (probedViewerId) {
          record.extraMeta = { ...(record.extraMeta || {}), viewerId: probedViewerId };
          if (!record.email && (!record.label || /已授权会话|默认安全容器|^Meta\s*Muse\s*\(/i.test(record.label))) {
            record.label = `Meta Muse · ID ${probedViewerId}`;
          }
        }
        if (typeof probed.accessToken === 'string' && probed.accessToken.trim()) {
          record.oauthToken = probed.accessToken.trim();
        }
        if (probed.plan) record.plan = cleanText(probed.plan, 48);
        if (probed.cookieValue || probed.cookieHeader) {
          record.extraMeta = {
            ...(record.extraMeta || {}),
            ...(probed.cookieValue ? { sessionCookie: probed.cookieValue } : {}),
            ...(probed.cookieName ? { cookieName: probed.cookieName } : {}),
            ...(probed.cookieHeader ? { cookieHeader: probed.cookieHeader } : {}),
            ...(Array.isArray(probed.capturedCookies) && probed.capturedCookies.length ? { capturedCookies: probed.capturedCookies } : {}),
          };
        }
        if (probed.usageData && typeof probed.usageData === 'object') {
          let quotas = [];
          if (record.appId === 'claude') {
            quotas = extractAnthropicWindowQuotas(probed.usageData, { includeModels: true });
          } else if (record.appId === 'chatgpt') {
            quotas = extractWhamWindowQuotas(probed.usageData, currentMs());
          } else if (record.appId === 'metamuse') {
            const parsedMuse = extractMetaMuseQuotas(probed.usageData);
            if (parsedMuse.plan) record.plan = cleanText(parsedMuse.plan, 48);
            quotas = parsedMuse.quotas;
          }
          if (quotas.length) {
            record.lastCheckedAt = ts;
            record.status = 'ready';
            record.quotas = quotas;
            record.quotaState = 'synced';
            record.lastError = null;
            return refreshSuccess(true);
          }
        }
        if (probed.sessionVerified || probed.email || probedViewerId) {
          record.lastCheckedAt = ts;
          record.status = 'ready';
          record.lastError = null;
          if (record.appId === 'claude' && String(record.plan || '').toUpperCase() === 'FREE') {
            record.quotas = [
              { id: 'five_hour', label: '5h 限额', remainingPct: null, usedText: '可用', statusHint: '免费版按会话动态限额', resetAt: null, tone: 'neutral' },
              { id: 'seven_day', label: '7d 限额', remainingPct: null, usedText: '—', statusHint: '升级 Pro/Max 解锁周窗口明细', resetAt: null, tone: 'neutral' },
            ];
            record.quotaState = 'synced';
          } else if (!Array.isArray(record.quotas) || !record.quotas.length) {
            record.quotaState = 'container_ready';
          }
          return refreshSuccess(true);
        }
      }
    }

    const hasCredential = Boolean(
      record.oauthToken
      || record.refreshToken
      || record.extraMeta?.sessionCookie
      || record.extraMeta?.cookieHeader
      || (Array.isArray(record.extraMeta?.capturedCookies) && record.extraMeta.capturedCookies.length),
    );

    if (!hasCredential) {
      record.lastCheckedAt = ts;
      if (record.appId === 'metamuse') {
        record.quotaState = 'container_ready';
        record.lastError = null;
        return false;
      }
      record.quotaState = 'session_only';
      record.lastError = '本机暂未检测到有效登录凭据，请先添加账号或重新导入本机凭据';
      return false;
    }
    if (mode === 'safe_tunnel' && !proxyUrl) {
      record.lastCheckedAt = ts;
      record.quotaState = 'proxy_required';
      record.lastError = '安全通道未连接，请先开启底部连接或在设置中切换自有网络';
      return false;
    }

    // Strict per-account isolated Keep-Alive agent helper for multi-step agents
    // (OAuth refresh -> quota query -> 401 retry, or multi-endpoint / multi-step session probes).
    // Reuses TLS tunnel only within THIS single account refresh and destroys immediately in finally.
    const withAccountProxyAgent = async fn => {
      const accountAgent = proxyUrl && typeof createProxyAgentImpl === 'function'
        ? createProxyAgentImpl(proxyUrl, { maxSockets: 2, maxFreeSockets: 1 })
        : null;
      try {
        return await fn(accountAgent);
      } finally {
        if (accountAgent && typeof accountAgent.destroy === 'function') {
          try { accountAgent.destroy(); } catch {}
        }
      }
    };

    try {
      if (record.appId === 'metamuse') {
        const storedCookieHeader = record.extraMeta?.cookieHeader
          || (Array.isArray(record.extraMeta?.capturedCookies) && record.extraMeta.capturedCookies.length
            ? record.extraMeta.capturedCookies.filter(c => c?.name && c?.value).map(c => `${c.name}=${c.value}`).join('; ')
            : (record.extraMeta?.sessionCookie
              ? `${record.extraMeta?.cookieName || 'session'}=${record.extraMeta.sessionCookie}`
              : null));
        const museRes = await withAccountProxyAgent(accountAgent => probeMetaMuseWithFetch({
          fetchFn: async (url, init = {}) => upstreamHttp({
            url,
            method: init.method || 'GET',
            headers: init.headers || {},
            ...(init.body !== undefined ? { body: init.body } : {}),
            proxyUrl,
            proxyAgent: accountAgent,
            allowDirect: effectiveDirectAllowed(),
            exitGeo: accountExitGeo,
            fetchImpl,
          }),
          cookieHeader: storedCookieHeader,
          accessToken: record.oauthToken || null,
        }));
        record.lastCheckedAt = ts;
        if (museRes.unauthenticated) {
          return reportAndFailQuota({
            appLabel: 'Meta Muse',
            status: museRes.status || 401,
            data: null,
            defaultMessage: 'Meta Muse 会话已过期，请重新打开内置容器登录',
          });
        }
        if (museRes.viewerId) {
          record.extraMeta = { ...(record.extraMeta || {}), viewerId: museRes.viewerId };
          if (!record.email && (!record.label || /已授权会话|默认安全容器|^Meta\s*Muse\s*\(/i.test(record.label))) {
            record.label = `Meta Muse · ID ${museRes.viewerId}`;
          }
        }
        if (museRes.accessToken) record.oauthToken = museRes.accessToken;
        if (museRes.plan) record.plan = cleanText(museRes.plan, 48);
        if (museRes.quotas.length) {
          record.status = 'ready';
          record.quotas = museRes.quotas;
          record.quotaState = 'synced';
          record.lastError = null;
          return refreshSuccess(true);
        }
        if (museRes.sessionVerified) {
          record.status = 'ready';
          record.lastError = null;
          if (!Array.isArray(record.quotas) || !record.quotas.length) {
            record.quotaState = 'container_ready';
          }
          return refreshSuccess(true);
        }
        if (!Array.isArray(record.quotas) || !record.quotas.length) {
          record.quotaState = 'container_ready';
        }
        record.lastError = null;
        return false;
      }

      if (record.appId === 'antigravity' || record.appId === 'gemini-cli') {
        const isGeminiCli = record.appId === 'gemini-cli';
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = accountExitGeo;
        return await withAccountProxyAgent(async accountAgent => {
          const doRefresh = () => isGeminiCli
            ? refreshGeminiCliToken({
              refreshToken: record.refreshToken,
              ...(record.extraMeta?.clientId ? { clientId: record.extraMeta.clientId } : {}),
              ...(record.extraMeta?.clientSecret ? { clientSecret: record.extraMeta.clientSecret } : {}),
              proxyUrl,
              proxyAgent: accountAgent,
              allowDirect,
              exitGeo,
              fetchImpl,
            })
            : refreshAntigravityToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });

          let accessToken = record.oauthToken;
          if (record.refreshToken && (!accessToken || isTokenExpiringSoon(record.tokenExpiry, currentMs()))) {
            const refreshed = await doRefresh();
            accessToken = refreshed.accessToken;
            record.oauthToken = refreshed.accessToken;
            record.refreshToken = refreshed.refreshToken || record.refreshToken;
            record.idToken = refreshed.idToken || record.idToken;
            record.tokenExpiry = refreshed.expiry || record.tokenExpiry;
            if (isGeminiCli) syncGeminiCliSnapshotWithTokens(record);
          }
          let qRes;
          try {
            qRes = await fetchAntigravityQuota({ accessToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl, nowMs: currentMs(), onAudit: audit });
          } catch (err) {
            // Only refresh OAuth token and retry on explicit 401 / auth failures; never trigger a second
            // full endpoint scan on network timeouts, 403 forbidden, 429 rate-limit, or 5xx errors.
            if (record.refreshToken && isAntigravityAuthError(err)) {
              const refreshed = await doRefresh();
              accessToken = refreshed.accessToken;
              record.oauthToken = refreshed.accessToken;
              record.refreshToken = refreshed.refreshToken || record.refreshToken;
              record.idToken = refreshed.idToken || record.idToken;
              record.tokenExpiry = refreshed.expiry || record.tokenExpiry;
              if (isGeminiCli) syncGeminiCliSnapshotWithTokens(record);
              qRes = await fetchAntigravityQuota({ accessToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl, nowMs: currentMs(), onAudit: audit });
            } else {
              throw err;
            }
          }
          record.lastCheckedAt = ts;
          record.plan = qRes.plan || record.plan;
          record.projectId = qRes.projectId || record.projectId;
          record.credits = qRes.credits || [];
          record.quotas = preserveValidAntigravityPartnerQuotas(qRes.quotas || [], record.quotas, currentMs());
          record.modelQuotas = [];
          if (qRes.validationRequired) {
            const freshUrl = sanitizeVerificationUrl(qRes.validationUrl) || null;
            const resolvedUrl = freshUrl || sanitizeVerificationUrl(record.verificationUrl) || null;
            record.status = 'verification_required';
            record.verificationUrl = resolvedUrl;
            record.quotaState = 'refresh_failed';
            record.lastError = `${isGeminiCli ? 'Gemini CLI' : 'Antigravity'} 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验`;
            if (freshUrl) markVerificationUrlFresh(record.appId, record.id, freshUrl);
            audit('account_verification_detected', {
              stage: 'refresh_quota',
              status: 200,
              reason: 'VALIDATION_REQUIRED',
              validationRequired: true,
              hasVerificationUrl: Boolean(resolvedUrl),
              ...(resolvedUrl ? { hostname: extractSafeHostname(resolvedUrl) } : {}),
            });
            return false;
          }
          const hasAnyQuota = record.quotas.length > 0 || record.modelQuotas.length > 0;
          if (hasAnyQuota) {
            record.status = 'ready';
            record.verificationUrl = null;
            clearVerificationUrlFresh(record.appId, record.id);
          }
          record.quotaState = hasAnyQuota ? 'synced' : 'refresh_failed';
          record.lastError = hasAnyQuota ? null : '未返回可用模型配额';
          return refreshSuccess(hasAnyQuota);
        });
      }

      if (record.appId === 'claude-code') {
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = accountExitGeo;
        return await withAccountProxyAgent(async accountAgent => {
          const fetchCcUsage = async tok => upstreamHttp({
            url: 'https://api.anthropic.com/api/oauth/usage',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${tok}`,
              'anthropic-beta': 'oauth-2025-04-20',
              'User-Agent': CLAUDE_CODE_USER_AGENT,
            },
            proxyUrl,
            proxyAgent: accountAgent,
            allowDirect,
            exitGeo,
            fetchImpl,
          });
          let tok = record.oauthToken;
          let refreshErr = null;
          if (record.refreshToken && (!tok || isTokenExpiringSoon(record.tokenExpiry, currentMs()))) {
            try {
              const ref = await refreshClaudeCodeToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.tokenExpiry = ref.expiry;
              syncClaudeCodeSnapshotWithTokens(record);
            } catch (err) {
              refreshErr = err;
            }
          }
          let res = tok ? await fetchCcUsage(tok) : { ok: false, status: refreshErr?.status || 401, data: refreshErr?.upstreamData || null };
          if (res.status === 401 && record.refreshToken) {
            try {
              const ref = await refreshClaudeCodeToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.tokenExpiry = ref.expiry;
              syncClaudeCodeSnapshotWithTokens(record);
              refreshErr = null;
              res = await fetchCcUsage(tok);
            } catch (err) {
              refreshErr = err;
            }
          }
          record.lastCheckedAt = ts;
          if (!res.ok || !res.data) {
            return reportAndFailQuota({
              appLabel: 'Claude Code',
              status: res.status,
              data: res.data,
              refreshErr,
              defaultMessage: `Anthropic 用量接口返回状态 ${res.status || 'network'}`,
            });
          }
          const quotas = extractAnthropicWindowQuotas(res.data, { includeModels: true, nowMs: currentMs() });
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'refresh_failed';
          record.lastError = quotas.length ? null : '未返回 Claude Code 用量周期数据';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'claude-desktop' || record.appId === 'claude') {
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = accountExitGeo;
        return await withAccountProxyAgent(async accountAgent => {
          const sessionCookie = record.extraMeta?.sessionCookie
            || (typeof record.oauthToken === 'string' && record.oauthToken.startsWith('sk-ant-sid') ? record.oauthToken : null);
          if (sessionCookie) {
            const cookieHdr = record.extraMeta?.cookieHeader && record.extraMeta.cookieHeader.includes('sessionKey=')
              ? record.extraMeta.cookieHeader
              : `sessionKey=${sessionCookie}`;
            const claudeWebHeaders = {
              Accept: 'application/json',
              Cookie: cookieHdr,
              Referer: 'https://claude.ai/chats',
              'User-Agent': CHROME_WEB_USER_AGENT,
            };
            if (!record.email || /已授权会话|默认安全容器/i.test(record.label || '')) {
              const bootRes = await upstreamHttp({
                url: 'https://claude.ai/api/bootstrap',
                headers: claudeWebHeaders,
                proxyUrl,
                proxyAgent: accountAgent,
                allowDirect,
                exitGeo,
                fetchImpl,
              }).catch(() => null);
              const bootEmail = cleanText(
                bootRes?.data?.account?.email_address
                  || bootRes?.data?.account?.email
                  || bootRes?.data?.user?.email
                  || '',
                160,
              );
              if (bootEmail && bootEmail.includes('@')) {
                record.email = bootEmail;
                if (!record.label || /已授权会话|默认安全容器|^Claude/i.test(record.label)) {
                  record.label = bootEmail;
                }
              }
            }
            const orgRes = await upstreamHttp({
              url: 'https://claude.ai/api/organizations',
              headers: claudeWebHeaders,
              proxyUrl,
              proxyAgent: accountAgent,
              allowDirect,
              exitGeo,
              fetchImpl,
            });
            if (orgRes.ok && Array.isArray(orgRes.data) && orgRes.data.length) {
              const org = orgRes.data[0];
              const orgId = org.uuid || org.id;
              const normalizedPlan = normalizeClaudePlanLabel(org.rate_limit_tier)
                || normalizeClaudePlanLabel(org.organization_type)
                || normalizeClaudePlanLabel(Array.isArray(org.capabilities) ? org.capabilities.join(' ') : '');
              if (normalizedPlan) record.plan = normalizedPlan;
              else if (org.rate_limit_tier || (Array.isArray(org.capabilities) && org.capabilities.length)) {
                record.plan = record.plan || 'FREE';
              }
              const usageRes = await upstreamHttp({
                url: `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/usage`,
                headers: claudeWebHeaders,
                proxyUrl,
                proxyAgent: accountAgent,
                allowDirect,
                exitGeo,
                fetchImpl,
              });
              record.lastCheckedAt = ts;
              if (usageRes.ok && usageRes.data) {
                const quotas = extractAnthropicWindowQuotas(usageRes.data, { includeModels: true, nowMs: currentMs() });
                record.status = 'ready';
                record.quotas = quotas;
                record.quotaState = quotas.length ? 'synced' : 'local_detected';
                record.lastError = quotas.length ? null : '当前组织未返回用量字段';
                return refreshSuccess(quotas.length > 0);
              }
              if (String(record.plan || '').toUpperCase() === 'FREE') {
                record.status = 'ready';
                record.quotas = [
                  { id: 'five_hour', label: '5h 限额', remainingPct: null, usedText: '可用', statusHint: '免费版按会话动态限额', resetAt: null, tone: 'neutral' },
                  { id: 'seven_day', label: '7d 限额', remainingPct: null, usedText: '—', statusHint: '升级 Pro/Max 解锁周窗口明细', resetAt: null, tone: 'neutral' },
                ];
                record.quotaState = 'synced';
                record.lastError = null;
                return refreshSuccess(true);
              }
            }
            record.lastCheckedAt = ts;
            return reportAndFailQuota({
              appLabel: 'Claude',
              status: orgRes.status,
              data: orgRes.data,
              defaultMessage: `claude.ai 会话查询失败 (${orgRes.status || 'network'})`,
            });
          }
          // Fallback: OAuth token supplied (aligned with Claude Code OAuth refresh + full window extraction)
          const callOauthUsage = async tok => upstreamHttp({
            url: 'https://api.anthropic.com/api/oauth/usage',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${tok}`,
              'anthropic-beta': 'oauth-2025-04-20',
              'User-Agent': CLAUDE_CODE_USER_AGENT,
            },
            proxyUrl,
            proxyAgent: accountAgent,
            allowDirect,
            exitGeo,
            fetchImpl,
          });
          let tok = record.oauthToken;
          let refreshErr = null;
          if (record.refreshToken && (!tok || isTokenExpiringSoon(record.tokenExpiry, currentMs()))) {
            try {
              const ref = await refreshClaudeCodeToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.tokenExpiry = ref.expiry;
              syncClaudeCodeSnapshotWithTokens(record);
            } catch (err) {
              refreshErr = err;
            }
          }
          let oauthRes = tok ? await callOauthUsage(tok) : { ok: false, status: refreshErr?.status || 401, data: refreshErr?.upstreamData || null };
          if (oauthRes.status === 401 && record.refreshToken) {
            try {
              const ref = await refreshClaudeCodeToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.tokenExpiry = ref.expiry;
              syncClaudeCodeSnapshotWithTokens(record);
              refreshErr = null;
              oauthRes = await callOauthUsage(tok);
            } catch (err) {
              refreshErr = err;
            }
          }
          record.lastCheckedAt = ts;
          if (!oauthRes.ok || !oauthRes.data) {
            return reportAndFailQuota({
              appLabel: 'Claude',
              status: oauthRes.status,
              data: oauthRes.data,
              refreshErr,
              defaultMessage: `Claude 额度查询失败 (${oauthRes.status || 'network'})`,
            });
          }
          const quotas = extractAnthropicWindowQuotas(oauthRes.data, { includeModels: true, nowMs: currentMs() });
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'refresh_failed';
          record.lastError = quotas.length ? null : '未返回 Claude 配额字段';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'codex' || record.appId === 'codex-desktop') {
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = accountExitGeo;
        return await withAccountProxyAgent(async accountAgent => {
          const callWham = async tok => {
            const headers = {
              Accept: 'application/json',
              Authorization: `Bearer ${tok}`,
              'User-Agent': CODEX_CLI_USER_AGENT,
            };
            const accountId = extractCodexAccountIdFallback(record, tok);
            if (accountId) headers['ChatGPT-Account-Id'] = accountId;
            return upstreamHttp({
              url: 'https://chatgpt.com/backend-api/wham/usage',
              headers,
              proxyUrl,
              proxyAgent: accountAgent,
              allowDirect,
              exitGeo,
              fetchImpl,
            });
          };
          let tok = record.oauthToken;
          let refreshErr = null;
          const codexExpMs = resolveTokenEffectiveExpMs(record.oauthToken, record.tokenExpiry);
          const codexExpiring = codexExpMs !== null
            ? (codexExpMs - currentMs() < 300_000)
            : isTokenExpiringSoon(record.tokenExpiry, currentMs());
          if (record.refreshToken && (!tok || codexExpiring)) {
            try {
              const ref = await refreshCodexToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.idToken = ref.idToken || record.idToken;
              record.tokenExpiry = ref.expiry;
              syncCodexSnapshotWithTokens(record, { syncActiveDisk: true });
            } catch (err) {
              refreshErr = err;
            }
          }
          let res = tok ? await callWham(tok) : { ok: false, status: refreshErr?.status || 401, data: refreshErr?.upstreamData || null };
          if (res.status === 401 && record.refreshToken) {
            try {
              const ref = await refreshCodexToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent: accountAgent, allowDirect, exitGeo, fetchImpl });
              tok = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.idToken = ref.idToken || record.idToken;
              record.tokenExpiry = ref.expiry;
              syncCodexSnapshotWithTokens(record, { syncActiveDisk: true });
              refreshErr = null;
              res = await callWham(tok);
            } catch (err) {
              refreshErr = err;
            }
          }
          record.lastCheckedAt = ts;
          if (!res.ok || !res.data) {
            return reportAndFailQuota({
              appLabel: 'Codex / GPT',
              status: res.status,
              data: res.data,
              refreshErr,
              defaultMessage: `Codex 配额接口返回状态 ${res.status || 'network'}`,
            });
          }
          if (typeof res.data.plan_type === 'string' && res.data.plan_type.trim()) {
            record.plan = cleanText(res.data.plan_type, 48);
          }
          const quotas = extractWhamWindowQuotas(res.data, currentMs());
          const normalizedCredits = normalizeCodexCreditsRecord(res.data);
          if (normalizedCredits) record.credits = normalizedCredits;
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'refresh_failed';
          record.lastError = quotas.length ? null : 'Codex 接口未返回限额窗口';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'cursor') {
        const allowDirect = effectiveDirectAllowed();
        return await withAccountProxyAgent(async accountAgent => {
          const cookieRaw = record.extraMeta?.sessionCookie || '';
          const uid = pickCursorUserId(record.oauthToken, cookieRaw);
          const cookieHeader = cookieRaw
            ? `WorkosCursorSessionToken=${cookieRaw}`
            : (uid && record.oauthToken ? `WorkosCursorSessionToken=${encodeURIComponent(`${uid}::${record.oauthToken}`)}` : '');
          const headers = {
            Accept: 'application/json',
            'User-Agent': CURSOR_CLIENT_USER_AGENT,
            ...(record.oauthToken ? { Authorization: `Bearer ${record.oauthToken}` } : {}),
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          };
          const res = await upstreamHttp({
            url: 'https://cursor.com/api/usage-summary',
            headers,
            proxyUrl,
            proxyAgent: accountAgent,
            allowDirect,
            fetchImpl,
          });
          let mergedData = res.ok && res.data && typeof res.data === 'object' ? { ...res.data } : null;
          let quotas = mergedData ? extractCursorQuotas(mergedData, currentMs()) : [];
          // Cockpit parity: fall back to Cursor Desktop DashboardService/GetCurrentPeriodUsage when
          // usage-summary fails or lacks plan metrics (e.g. unified weekly plans) and an OAuth token exists.
          if (!quotas.length && record.oauthToken) {
            const desktopRes = await upstreamHttp({
              url: 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                Authorization: `Bearer ${record.oauthToken}`,
                'User-Agent': CURSOR_CLIENT_USER_AGENT,
              },
              body: {},
              proxyUrl,
              proxyAgent: accountAgent,
              allowDirect,
              exitGeo: accountExitGeo,
              fetchImpl,
            }).catch(() => null);
            if (desktopRes?.ok && desktopRes.data && typeof desktopRes.data === 'object') {
              mergedData = mergedData ? { ...desktopRes.data, ...mergedData, planUsage: desktopRes.data.planUsage ?? desktopRes.data.plan_usage ?? mergedData.planUsage } : desktopRes.data;
              quotas = extractCursorQuotas(mergedData, currentMs());
            }
          }
          record.lastCheckedAt = ts;
          if (!mergedData) {
            return reportAndFailQuota({
              appLabel: 'Cursor',
              status: res.status,
              data: res.data,
              defaultMessage: `Cursor 用量查询失败 (${res.status || 'network'})`,
            });
          }
          const membership = normalizeCursorMembershipLabel(mergedData.membershipType ?? mergedData.membership_type);
          if (membership) record.plan = membership;
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'refresh_failed';
          record.lastError = quotas.length ? null : 'Cursor 未返回用量指标';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'copilot') {
        const qRes = await fetchCopilotQuota({ accessToken: record.oauthToken, proxyUrl, allowDirect: effectiveDirectAllowed(), exitGeo: accountExitGeo, fetchImpl });
        record.lastCheckedAt = ts;
        record.plan = qRes.plan || record.plan;
        if (qRes.quotas.length) record.status = 'ready';
        record.quotas = qRes.quotas;
        record.quotaState = qRes.quotas.length ? 'synced' : 'refresh_failed';
        record.lastError = qRes.quotas.length ? null : 'Copilot 未返回配额快照';
        return refreshSuccess(qRes.quotas.length > 0);
      }

      if (record.appId === 'windsurf') {
        const allowDirect = effectiveDirectAllowed();
        return await withAccountProxyAgent(async accountAgent => {
          const endpoints = [
            'https://server.self-serve.windsurf.com/exa.seat_management_pb.SeatManagementService/GetUserStatus',
            'https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus',
          ];
          let res = null;
          for (const ep of endpoints) {
            res = await upstreamHttp({
              url: ep,
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'User-Agent': WINDSURF_CLIENT_USER_AGENT,
              },
              body: {
                metadata: {
                  ideName: 'windsurf',
                  extensionName: 'windsurf',
                  apiKey: record.oauthToken,
                },
              },
              proxyUrl,
              proxyAgent: accountAgent,
              allowDirect,
              exitGeo: accountExitGeo,
              fetchImpl,
            }).catch(() => null);
            if (res?.ok && (res.data?.userStatus?.planStatus || res.data?.planStatus)) break;
          }
          record.lastCheckedAt = ts;
          const userStatus = res?.data?.userStatus || res?.data || null;
          const planStatus = userStatus?.planStatus || userStatus?.plan_status || null;
          if (!res?.ok || !planStatus) {
            return reportAndFailQuota({
              appLabel: 'Windsurf',
              status: res?.status || 0,
              data: res?.data || null,
              defaultMessage: `Windsurf 额度查询失败 (${res?.status || 'network'})`,
            });
          }
          const planName = resolveWindsurfPlanLabel(planStatus);
          if (planName) record.plan = planName;
          if (userStatus.email && !record.email) {
            record.email = cleanText(userStatus.email, 160);
            record.label = record.email;
          }
          const quotas = extractWindsurfQuotas(planStatus, currentMs());
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'local_detected';
          record.lastError = quotas.length ? null : 'Windsurf 未返回积分明细';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'kiro') {
        const allowDirect = effectiveDirectAllowed();
        const exitGeo = accountExitGeo;
        return await withAccountProxyAgent(async accountAgent => {
          const region = /^[a-z0-9-]+$/.test(String(record.extraMeta?.region || '')) ? record.extraMeta.region : 'us-east-1';
          let accessToken = record.oauthToken;
          let refreshErr = null;
          const tryRefreshKiro = async () => {
            if (!record.refreshToken) return false;
            try {
              const ref = await refreshKiroToken({
                refreshToken: record.refreshToken,
                clientId: record.extraMeta?.clientId || null,
                clientSecret: record.extraMeta?.clientSecret || null,
                region,
                authMethod: record.extraMeta?.authMethod || record.plan || '',
                proxyUrl,
                proxyAgent: accountAgent,
                allowDirect,
                exitGeo,
                fetchImpl,
              });
              accessToken = ref.accessToken;
              record.oauthToken = ref.accessToken;
              record.refreshToken = ref.refreshToken || record.refreshToken;
              record.tokenExpiry = ref.expiry;
              if (ref.profileArn) {
                record.extraMeta = { ...(record.extraMeta || {}), profileArn: ref.profileArn };
              }
              syncKiroSnapshotWithTokens(record);
              refreshErr = null;
              return true;
            } catch (err) {
              refreshErr = err;
              return false;
            }
          };
          if (record.refreshToken && (!accessToken || isTokenExpiringSoon(record.tokenExpiry, currentMs()))) {
            await tryRefreshKiro();
          }
          const queryKiro = async tok => upstreamHttp({
            url: `https://codewhisperer.${region}.amazonaws.com/`,
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-amz-json-1.0',
              'X-Amz-Target': 'AmazonCodeWhispererService.GetUsageLimits',
              Authorization: `Bearer ${tok}`,
              'User-Agent': KIRO_CLIENT_USER_AGENT,
            },
            body: {
              origin: 'AI_EDITOR',
              resourceType: 'AGENTIC_REQUEST',
              ...(record.extraMeta?.profileArn ? { profileArn: record.extraMeta.profileArn } : {}),
            },
            proxyUrl,
            proxyAgent: accountAgent,
            allowDirect,
            fetchImpl,
          });
          let res = accessToken ? await queryKiro(accessToken) : { ok: false, status: refreshErr?.status || 401, data: refreshErr?.upstreamData || null };
          if (res.status === 401 && await tryRefreshKiro()) {
            res = await queryKiro(accessToken);
          }
          record.lastCheckedAt = ts;
          if (!res.ok || !res.data) {
            return reportAndFailQuota({
              appLabel: 'Kiro',
              status: res.status,
              data: res.data,
              refreshErr,
              defaultMessage: `Kiro 用量查询失败 (${res.status || 'network'})`,
            });
          }
          const subTitle = res.data.subscriptionInfo?.subscriptionName
            || res.data.subscriptionInfo?.subscriptionTitle
            || res.data.subscriptionInfo?.subscriptionType
            || res.data.subscriptionInfo?.type;
          if (typeof subTitle === 'string' && subTitle.trim()) {
            record.plan = cleanText(subTitle, 48);
          }
          const quotas = extractKiroQuotas(res.data, currentMs());
          if (quotas.length) record.status = 'ready';
          record.quotas = quotas;
          record.quotaState = quotas.length ? 'synced' : 'local_detected';
          record.lastError = quotas.length ? null : 'Kiro 未返回 Credits 用量字段';
          return refreshSuccess(quotas.length > 0);
        });
      }

      if (record.appId === 'grok-cli' || record.appId === 'grok') {
        const allowDirect = effectiveDirectAllowed();
        const tok = String(record.oauthToken || '');
        const sessionCookie = record.extraMeta?.sessionCookie || '';
        if (tok.startsWith('xai-')) {
          const keyRes = await upstreamHttp({
            url: 'https://api.x.ai/v1/api-key',
            headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json' },
            proxyUrl,
            allowDirect,
            exitGeo: accountExitGeo,
            fetchImpl,
          });
          record.lastCheckedAt = ts;
          if (!keyRes.ok) {
            record.quotaState = 'refresh_failed';
            record.lastError = `xAI API Key 校验失败 (${keyRes.status || 'network'})`;
            reportAccountTransportResult(accountRoute, {
              ok: false,
              error: Object.assign(new Error(record.lastError), { status: keyRes.status || 0, isProxyTransport: !keyRes.status }),
            });
            return false;
          }
          record.plan = 'API KEY';
          record.quotas = [{
            id: 'xai-key',
            label: 'xAI API Key',
            remainingPct: keyRes.data?.disabled || keyRes.data?.blocked ? 0 : 100,
            usedText: keyRes.data?.disabled ? '已停用' : '有效',
            resetAt: null,
            tone: keyRes.data?.disabled ? 'low' : 'high',
          }];
          record.quotaState = 'synced';
          record.lastError = null;
          return refreshSuccess(true);
        }
        const rateUrl = sessionCookie
          ? 'https://grok.com/rest/rate-limits'
          : 'https://api.x.ai/v1/billing/subscriptions';
        const res = await upstreamHttp({
          url: rateUrl,
          method: sessionCookie ? 'POST' : 'GET',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...(sessionCookie ? { Cookie: sessionCookie.includes('=') ? sessionCookie : `sso=${sessionCookie}` } : {}),
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          ...(sessionCookie ? { body: { requestKind: 'DEFAULT', modelName: 'grok-3' } } : {}),
          proxyUrl,
          allowDirect,
          exitGeo: accountExitGeo,
          fetchImpl,
        });
        record.lastCheckedAt = ts;
        if (!res.ok || !res.data) {
          return reportAndFailQuota({
            appLabel: 'Grok',
            status: res.status,
            data: res.data,
            defaultMessage: `Grok 配额接口返回状态 ${res.status || 'network'}`,
          });
        }
        const quotas = [];
        const rem = Number(res.data.remainingQueries ?? res.data.remainingTokens);
        const total = Number(res.data.totalQueries ?? res.data.totalTokens ?? res.data.limit);
        if (Number.isFinite(rem) && Number.isFinite(total) && total > 0) {
          const pct = clampPct((rem / total) * 100);
          quotas.push({
            id: 'grok-window',
            label: '对话窗口额度',
            remainingPct: pct,
            usedText: `${rem}/${total}`,
            resetAt: res.data.windowEnd || null,
            tone: toneForPct(pct),
          });
        }
        const subs = Array.isArray(res.data.subscriptions) ? res.data.subscriptions : [];
        if (subs[0]?.tier || res.data.subscriptionTier) {
          record.plan = cleanText(String(subs[0]?.tier || res.data.subscriptionTier), 48);
        }
        if (quotas.length === 0 && subs.length > 0) {
          quotas.push({
            id: 'grok-sub',
            label: '订阅状态',
            remainingPct: 100,
            usedText: String(subs[0].status || '有效'),
            resetAt: subs[0].currentPeriodEnd || null,
            tone: 'high',
          });
        }
        record.quotas = quotas;
        record.quotaState = quotas.length ? 'synced' : 'local_detected';
        record.lastError = quotas.length ? null : '未返回 Grok 配额明细';
        return refreshSuccess(quotas.length > 0);
      }

      if (record.appId === 'chatgpt') {
        const allowDirect = effectiveDirectAllowed();
        const cookieVal = record.extraMeta?.sessionCookie || '';
        const headers = {
          Accept: 'application/json',
          'User-Agent': CHROME_WEB_USER_AGENT,
          ...(record.oauthToken ? { Authorization: `Bearer ${record.oauthToken}` } : {}),
          ...(cookieVal ? { Cookie: `__Secure-next-auth.session-token=${cookieVal}` } : {}),
        };
        const res = await upstreamHttp({
          url: record.oauthToken ? 'https://chatgpt.com/backend-api/wham/usage' : 'https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27',
          headers,
          proxyUrl,
          allowDirect,
          exitGeo: accountExitGeo,
          fetchImpl,
        });
        record.lastCheckedAt = ts;
        if (!res.ok || !res.data) {
          return reportAndFailQuota({
            appLabel: 'ChatGPT',
            status: res.status,
            data: res.data,
            defaultMessage: `ChatGPT 状态查询失败 (${res.status || 'network'})`,
          });
        }
        const plan = res.data.plan_type || res.data.accounts?.default?.entitlement?.subscription_plan;
        if (typeof plan === 'string' && plan.trim()) record.plan = cleanText(plan.toUpperCase(), 48);
        const quotas = extractWhamWindowQuotas(res.data, currentMs());
        if (!quotas.length && res.data.accounts) {
          quotas.push({ id: 'chatgpt-session', label: '网页会话状态', remainingPct: 100, usedText: '有效', resetAt: null, tone: 'high' });
        }
        if (quotas.length) record.status = 'ready';
        record.quotas = quotas;
        record.quotaState = quotas.length ? 'synced' : 'local_detected';
        record.lastError = null;
        return refreshSuccess(quotas.length > 0);
      }
    } catch (err) {
      record.lastCheckedAt = ts;
      return reportAndFailQuota({
        appLabel: record.appId === 'antigravity' ? 'Antigravity' : record.appId,
        status: err?.status || 0,
        data: err?.upstreamData || null,
        refreshErr: err,
        defaultMessage: err?.message || '上游配额查询失败',
        onAudit: audit,
        onFreshVerificationUrl: freshUrl => {
          if (freshUrl) markVerificationUrlFresh(record.appId, record.id, freshUrl);
          else clearVerificationUrlFresh(record.appId, record.id);
        },
      });
    }

    record.lastCheckedAt = ts;
    return false;
  }

  async function refreshQuota({ appId = null, accountId = null } = {}) {
    ensureLoaded();
    const filterApp = appId ? assertAppId(appId) : null;
    const filterId = accountId ? assertAlias(accountId) : null;
    const ts = currentIso();
    const targets = state.accounts.filter(item => (!filterApp || item.appId === filterApp) && (!filterId || item.id === filterId));
    let refreshedCount = 0;
    lastQuotaRefreshAt = currentMs();
    quotaRefreshInFlight = true;
    // Strict serial (concurrency = 1, matching Cockpit) with per-account isolated Keep-Alive inside
    // refreshSingleAccountQuota to prevent cross-account socket sharing, contention, or NETWORK_ERROR storms.
    try {
      for (const record of targets) {
        const ok = await refreshSingleAccountQuota(record, ts);
        if (ok) refreshedCount += 1;
      }
      const compacted = targets.length ? deduplicateAccounts({ skipSave: true }) : false;
      if (targets.length || compacted) saveVault();
    } finally {
      quotaRefreshInFlight = false;
      lastQuotaRefreshAt = currentMs();
    }
    const projected = list(filterApp);
    return Object.freeze({
      accounts: projected.accounts,
      activeByApp: projected.activeByApp,
      groups: projected.groups,
      refreshedCount,
    });
  }

  function getLastQuotaRefreshAt() {
    return lastQuotaRefreshAt;
  }

  function isQuotaRefreshInFlight() {
    return quotaRefreshInFlight;
  }

  function isAutoRefreshEligibleRecord(rec) {
    return Boolean(
      rec
      && rec.appId
      && rec.id
      && !pureWebContainerApps.has(rec.appId)
      && rec.status !== 'banned'
      && rec.status !== 'invalid'
      && rec.status !== 'verification_required'
    );
  }

  function getActiveAccountTarget(appId) {
    ensureLoaded();
    const raw = typeof appId === 'string' ? appId.trim() : '';
    if (!raw) return null;
    const norm = canonicalAppId(raw);
    if (!supportedAppSet.has(norm) || pureWebContainerApps.has(norm)) return null;
    const appAccounts = state.accounts.filter(item => item.appId === norm);
    if (!appAccounts.length) return null;
    const activeId = state.activeByApp?.[norm] || null;
    const activeRec = (activeId && appAccounts.find(a => a.id === activeId)) || appAccounts[0];
    return isAutoRefreshEligibleRecord(activeRec) ? Object.freeze({ appId: norm, accountId: activeRec.id }) : null;
  }

  function getAutoRefreshTarget({ preferredAppId = null } = {}) {
    ensureLoaded();
    const firstPreferred = preferredAppId || state.activeAppId || null;
    if (firstPreferred) {
      const activeTarget = getActiveAccountTarget(firstPreferred);
      if (activeTarget) return activeTarget;
    }

    const agTarget = getActiveAccountTarget('antigravity');
    if (agTarget) return agTarget;

    const candidates = [];
    for (const appId of Object.keys(state.activeByApp || {})) {
      if (!appId || pureWebContainerApps.has(appId)) continue;
      const appAccounts = state.accounts.filter(item => item.appId === appId);
      const activeId = state.activeByApp[appId];
      const activeRec = (activeId && appAccounts.find(a => a.id === activeId)) || appAccounts[0];
      if (!isAutoRefreshEligibleRecord(activeRec)) continue;
      const switchedMs = Date.parse(activeRec.lastSwitchedAt || '') || 0;
      const checkedMs = Date.parse(activeRec.lastCheckedAt || '') || 0;
      const updatedMs = Date.parse(activeRec.updatedAt || '') || 0;
      candidates.push({
        appId,
        accountId: activeRec.id,
        sortMs: Math.max(switchedMs, checkedMs, updatedMs),
      });
    }
    candidates.sort((a, b) => b.sortMs - a.sortMs);
    if (candidates.length > 0) {
      return Object.freeze({ appId: candidates[0].appId, accountId: candidates[0].accountId });
    }
    const fallback = state.accounts.find(isAutoRefreshEligibleRecord);
    return fallback ? Object.freeze({ appId: fallback.appId, accountId: fallback.id }) : null;
  }

  async function detectAll() {
    const apps = {};
    for (const appId of SUPPORTED_WORKBENCH_APPS) {
      if (appId === 'codex-cli') continue;
      if (webContainerApps.has(appId)) {
        apps[appId] = { status: 'container', kind: 'app-shell', path: null };
        continue;
      }
      const adapterId = adapterIdForApp(appId, platform);
      if (!adapterId || !launcher || typeof launcher.detect !== 'function') {
        apps[appId] = { status: 'unknown', kind: 'native', path: null };
        continue;
      }
      try {
        const adapter = getBuiltInAgentAdapter(adapterId, platform);
        const result = await launcher.detect(adapter);
        apps[appId] = {
          status: result?.status === 'installed' ? 'installed' : result?.status === 'not-installed' ? 'not-installed' : 'unknown',
          kind: adapter.template.adapter,
          path: typeof result?.path === 'string' ? result.path : null,
        };
      } catch {
        apps[appId] = { status: 'unknown', kind: 'native', path: null };
      }
    }
    return Object.freeze({ apps: Object.freeze(apps) });
  }

  function remove({ appId, accountId, skipRecycle = false } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const idx = state.accounts.findIndex(item => item.appId === normalizedApp && item.id === id);
    if (idx < 0) return Object.freeze({ appId: normalizedApp, accountId: id, removed: false });
    const [removedRecord] = state.accounts.splice(idx, 1);
    if (!skipRecycle) {
      archiveRemovedToRecycleBin([removedRecord]);
    }
    retireSlotAliases(normalizedApp, [id]);
    clearVerificationUrlFresh(normalizedApp, id);
    const accountKey = `${normalizedApp}:${id}`;
    for (const g of state.groups) {
      if (Array.isArray(g.accountKeys)) {
        g.accountKeys = g.accountKeys.filter(k => k !== accountKey);
      }
    }
    if (state.activeByApp[normalizedApp] === id) {
      const fallback = state.accounts.find(item => item.appId === normalizedApp);
      if (fallback) state.activeByApp[normalizedApp] = fallback.id;
      else delete state.activeByApp[normalizedApp];
    }
    saveVault();
    cleanupOrphanVerifyProfileDirs([removedRecord]);
    enqueueContainerPurge(normalizedApp, id);
    return Object.freeze({ appId: normalizedApp, accountId: id, removed: true });
  }

  function recycleList({ appId = null } = {}) {
    ensureLoaded();
    const filterApp = appId ? assertAppId(appId) : null;
    const cutoffMs = currentMs() - RECYCLE_BIN_RETENTION_MS;
    const items = (Array.isArray(state.deletedAccounts) ? state.deletedAccounts : [])
      .filter(entry => entry && entry.record)
      .filter(entry => {
        const ts = Date.parse(entry.deletedAt || '');
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .filter(entry => !filterApp || entry.originalAppId === filterApp)
      .map(entry => {
        const rec = entry.record;
        return Object.freeze({
          deletedId: entry.deletedId,
          deletedAt: entry.deletedAt,
          appId: rec.appId,
          originalId: entry.originalId || rec.id,
          label: cleanText(rec.label || rec.email || rec.id, 120) || rec.id,
          email: rec.email || null,
          plan: rec.plan || null,
          source: rec.source || 'manual',
          credentialHint: credentialHintForRecord(rec),
        });
      });
    return Object.freeze({
      total: (state.deletedAccounts || []).length,
      items: Object.freeze(items),
    });
  }

  function recycleRestore({ deletedId = '' } = {}) {
    ensureLoaded();
    if (typeof deletedId !== 'string' || !/^del_[a-f0-9]{16}$/.test(deletedId.trim())) {
      throw fail('ACCOUNT_NOT_FOUND', '回收站条目标识无效。');
    }
    const cleanId = deletedId.trim();
    const listArr = Array.isArray(state.deletedAccounts) ? state.deletedAccounts : [];
    const idx = listArr.findIndex(item => item?.deletedId === cleanId);
    if (idx < 0) {
      throw fail('ACCOUNT_NOT_FOUND', '回收站中未找到该已删除账号或已过期清理。');
    }
    const entry = listArr[idx];
    const cloned = structuredClone(entry.record);
    const normalizedApp = assertAppId(cloned.appId);
    const sameAppCount = state.accounts.filter(item => item.appId === normalizedApp).length;
    const existingIds = new Set(state.accounts.filter(item => item.appId === normalizedApp).map(item => item.id));
    const retiredIds = new Set(Array.isArray(state.retiredSlotsByApp?.[normalizedApp]) ? state.retiredSlotsByApp[normalizedApp] : []);
    let targetId = cloned.id;
    if (!aliasPattern.test(targetId) || existingIds.has(targetId) || retiredIds.has(targetId)) {
      targetId = allocateAliasCandidate(normalizedApp, cloned, null);
    }
    if (sameAppCount >= MAX_ACCOUNTS_PER_APP) {
      throw fail('ACCOUNT_LIMIT_REACHED', '该应用托管账号已达上限，无法继续恢复。');
    }
    cloned.appId = normalizedApp;
    cloned.id = targetId;
    cloned.updatedAt = currentIso();
    state.accounts.push(cloned);
    if (!state.activeByApp[normalizedApp]) {
      state.activeByApp[normalizedApp] = cloned.id;
    }
    listArr.splice(idx, 1);
    state.deletedAccounts = listArr;
    saveVault();
    return Object.freeze({
      restored: true,
      appId: normalizedApp,
      account: projectAccount(cloned, state.activeByApp[normalizedApp] || null, state.groups),
      ...list(normalizedApp),
    });
  }

  function recyclePurge({ deletedId = '', all = false, appId = null } = {}) {
    ensureLoaded();
    const currentDeleted = Array.isArray(state.deletedAccounts) ? state.deletedAccounts : [];
    const before = currentDeleted.length;
    const purgedEntries = [];
    if (all) {
      const filterApp = appId ? assertAppId(appId) : null;
      const kept = [];
      for (const item of currentDeleted) {
        if (!filterApp || item?.originalAppId === filterApp) purgedEntries.push(item);
        else kept.push(item);
      }
      state.deletedAccounts = kept;
    } else {
      if (typeof deletedId !== 'string' || !/^del_[a-f0-9]{16}$/.test(deletedId.trim())) {
        throw fail('ACCOUNT_NOT_FOUND', '回收站条目标识无效。');
      }
      const cleanId = deletedId.trim();
      const kept = [];
      for (const item of currentDeleted) {
        if (item?.deletedId === cleanId) purgedEntries.push(item);
        else kept.push(item);
      }
      state.deletedAccounts = kept;
    }
    const purgedCount = Math.max(0, before - state.deletedAccounts.length);
    if (purgedCount > 0) saveVault();
    for (const item of purgedEntries) {
      const targetApp = item?.originalAppId || item?.record?.appId;
      const targetSlot = item?.originalId || item?.record?.id;
      if (targetApp && targetSlot) enqueueContainerPurge(targetApp, targetSlot);
    }
    return Object.freeze({ purgedCount, ...recycleList({ appId }) });
  }

  function groupsList() {
    ensureLoaded();
    return Object.freeze({
      groups: Object.freeze(state.groups.map(g => ({ ...g, accountKeys: [...(g.accountKeys || [])] }))),
    });
  }

  function groupsSave({ id = '', name = '', color = 'blue' } = {}) {
    ensureLoaded();
    const cleanName = cleanText(name, 36);
    if (!cleanName) throw fail('ACCOUNT_ALIAS_INVALID', '分组名称不能为空。');
    const safeColor = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan'].includes(color)
      || (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
      ? color
      : 'blue';
    const cleanId = typeof id === 'string' && aliasPattern.test(id)
      ? id
      : sanitizeAliasCandidate(cleanName, 'grp');
    const idx = state.groups.findIndex(g => g.id === cleanId);
    if (idx >= 0) {
      state.groups[idx] = { ...state.groups[idx], name: cleanName, color: safeColor, updatedAt: currentIso() };
    } else {
      if (state.groups.length >= MAX_GROUPS) throw fail('ACCOUNT_LIMIT_REACHED', `最多创建 ${MAX_GROUPS} 个自定义分组。`);
      state.groups.push({ id: cleanId, name: cleanName, color: safeColor, accountKeys: [], createdAt: currentIso(), updatedAt: currentIso() });
    }
    saveVault();
    return groupsList();
  }

  function groupsRemove({ id = '' } = {}) {
    ensureLoaded();
    const before = state.groups.length;
    state.groups = state.groups.filter(g => g.id !== id);
    if (state.groups.length !== before) saveVault();
    return groupsList();
  }

  function groupsAssign({ groupId = '', appId = '', accountId = '', member = true } = {}) {
    ensureLoaded();
    const group = state.groups.find(g => g.id === groupId);
    if (!group) throw fail('ACCOUNT_NOT_FOUND', '目标分组不存在。');
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const key = `${normalizedApp}:${id}`;
    group.accountKeys = Array.isArray(group.accountKeys) ? group.accountKeys.filter(k => k !== key) : [];
    if (member) group.accountKeys.push(key);
    group.updatedAt = currentIso();
    saveVault();
    return Object.freeze({ ...groupsList(), ...list(normalizedApp) });
  }

  function settingsGet() {
    ensureLoaded();
    return Object.freeze({
      autoRefreshMinutes: state.autoRefreshMinutes || 0,
      activeAppId: state.activeAppId || null,
      customDataDirs: Object.freeze({ ...(state.customDataDirs || {}) }),
      webContainerEngine: state.webContainerEngine === 'chrome_app' ? 'chrome_app' : 'electron',
      antigravityComposerCapsule: state.antigravityComposerCapsule === true,
      codexComposerCapsule: state.codexComposerCapsule === true,
      floatingQuotaCard: state.floatingQuotaCard === true,
      strictExitDensityCap: state.strictExitDensityCap === true,
    });
  }

  function settingsUpdate({ autoRefreshMinutes, activeAppId, customDataDir = null, webContainerEngine, antigravityComposerCapsule, codexComposerCapsule, floatingQuotaCard, strictExitDensityCap } = {}) {
    ensureLoaded();
    if (autoRefreshMinutes !== undefined) {
      const mins = Number(autoRefreshMinutes);
      state.autoRefreshMinutes = [0, 2, 5, 10, 15, 30, 60].includes(mins) ? mins : 0;
    }
    if (activeAppId !== undefined) {
      state.activeAppId = activeAppId === null || activeAppId === '' ? null : assertAppId(activeAppId);
    }
    if (customDataDir && typeof customDataDir === 'object') {
      const normApp = assertAppId(customDataDir.appId);
      if (customDataDir.dirPath) {
        state.customDataDirs[normApp] = String(customDataDir.dirPath).slice(0, 512);
      } else {
        delete state.customDataDirs[normApp];
      }
    }
    if (webContainerEngine !== undefined) {
      if (!['electron', 'chrome_app'].includes(webContainerEngine)) {
        throw fail('ACCOUNT_ALIAS_INVALID', 'Web 容器引擎仅支持内置安全容器或隔离 Chrome/Edge。');
      }
      state.webContainerEngine = webContainerEngine;
    }
    if (antigravityComposerCapsule !== undefined) {
      if (typeof antigravityComposerCapsule !== 'boolean') {
        throw fail('ACCOUNT_ALIAS_INVALID', 'Antigravity 输入框胶囊开关参数无效。');
      }
      state.antigravityComposerCapsule = antigravityComposerCapsule;
    }
    if (codexComposerCapsule !== undefined) {
      if (typeof codexComposerCapsule !== 'boolean') {
        throw fail('ACCOUNT_ALIAS_INVALID', 'Codex 聊天底栏胶囊开关参数无效。');
      }
      state.codexComposerCapsule = codexComposerCapsule;
    }
    if (floatingQuotaCard !== undefined) {
      if (typeof floatingQuotaCard !== 'boolean') {
        throw fail('ACCOUNT_ALIAS_INVALID', '桌面悬浮额度卡片开关参数无效。');
      }
      state.floatingQuotaCard = floatingQuotaCard;
    }
    if (strictExitDensityCap !== undefined) {
      if (typeof strictExitDensityCap !== 'boolean') {
        throw fail('ACCOUNT_ALIAS_INVALID', '多出口同平台密度上限开关参数无效。');
      }
      state.strictExitDensityCap = strictExitDensityCap;
    }
    saveVault();
    return settingsGet();
  }

  function getExitPoolStatus() {
    ensureLoaded();
    reconcileStickyExitBindings();
    if (!exitPoolScheduler) {
      return Object.freeze({
        mode: 'single_exit',
        standbyActive: false,
        strictExitDensityCap: state.strictExitDensityCap === true,
        densityThreshold: 3,
        bindingRevision: null,
        configRevision: null,
        exits: Object.freeze([]),
      });
    }
    return exitPoolScheduler.getPoolStatus({
      accounts: state.accounts,
      strictExitDensityCap: state.strictExitDensityCap === true,
    });
  }

  function setExitBinding({ appId, accountId, allocationId = null } = {}) {
    ensureLoaded();
    reconcileStickyExitBindings();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) throw fail('ACCOUNT_NOT_FOUND', '目标账号不存在。');
    let cleanAllocId = allocationId === null || allocationId === undefined || allocationId === ''
      ? null
      : (typeof allocationId === 'string' && EXIT_ALLOCATION_UUID_RE.test(allocationId.trim()) ? allocationId.trim() : null);
    if (allocationId !== null && allocationId !== undefined && allocationId !== '' && !cleanAllocId) {
      throw fail('EXIT_BINDING_INVALID', '目标出口分配标识格式无效。');
    }
    if (exitPoolScheduler) {
      exitPoolScheduler.validateManualPrimaryBinding({
        targetAllocationId: cleanAllocId,
        provider: normalizedApp,
        accountId: id,
        accounts: state.accounts,
        strictExitDensityCap: state.strictExitDensityCap === true,
      });
      if (cleanAllocId === null && exitPoolScheduler.hasExitPool?.()) {
        const pick = exitPoolScheduler.selectPrimaryForNewAccount({
          provider: normalizedApp,
          accounts: state.accounts,
          strictExitDensityCap: state.strictExitDensityCap === true,
          excludeAccountId: id,
        });
        if (pick?.exit?.allocationId) {
          cleanAllocId = pick.exit.allocationId;
        }
      }
    }
    target.boundAllocationId = cleanAllocId;
    target.updatedAt = currentIso();
    saveVault();
    return Object.freeze({
      account: projectOne(target),
      ...list(normalizedApp),
      poolStatus: getExitPoolStatus(),
    });
  }

  function extractRecordCookieSeed(rec, mappedApp) {
    if (!rec || typeof rec !== 'object') return null;
    const cookieValue = typeof rec.extraMeta?.sessionCookie === 'string' && rec.extraMeta.sessionCookie.trim()
      ? rec.extraMeta.sessionCookie.trim()
      : null;
    const cookieHeader = typeof rec.extraMeta?.cookieHeader === 'string' && rec.extraMeta.cookieHeader.trim()
      ? rec.extraMeta.cookieHeader.trim()
      : null;
    const capturedCookies = Array.isArray(rec.extraMeta?.capturedCookies) && rec.extraMeta.capturedCookies.length > 0
      ? rec.extraMeta.capturedCookies.map(c => ({ ...c }))
      : null;
    const localStorageSeed = rec.extraMeta?.localStorageSeed
      && typeof rec.extraMeta.localStorageSeed === 'object'
      && !Array.isArray(rec.extraMeta.localStorageSeed)
      && Object.keys(rec.extraMeta.localStorageSeed).length > 0
      ? { ...rec.extraMeta.localStorageSeed }
      : null;
    if (!cookieValue && !cookieHeader && !capturedCookies && !localStorageSeed) return null;
    return Object.freeze({
      cookieName: typeof rec.extraMeta?.cookieName === 'string' && rec.extraMeta.cookieName.trim()
        ? rec.extraMeta.cookieName.trim()
        : (mappedApp === 'claude' ? 'sessionKey' : null),
      cookieValue,
      cookieHeader,
      ...(capturedCookies ? { capturedCookies } : {}),
      ...(localStorageSeed ? { localStorageSeed } : {}),
    });
  }

  function getSlotCookieSeed({ appId, alias = 'main' } = {}) {
    ensureLoaded();
    const mappedApp = appId === 'gemini' ? 'gemini-web' : canonicalAppId(appId);
    if (!supportedAppSet.has(mappedApp)) return null;
    const normAlias = typeof alias === 'string' && alias.trim() ? alias.trim() : 'main';
    const matching = state.accounts.filter(item => item && item.appId === mappedApp);
    const exactRec = matching.find(item => item.id === normAlias) || null;
    if (exactRec) {
      const seed = extractRecordCookieSeed(exactRec, mappedApp);
      return seed || Object.freeze({ seed: null, slotState: 'empty_registered' });
    }
    const retiredMain = (Array.isArray(state.retiredSlotsByApp?.[mappedApp]) ? state.retiredSlotsByApp[mappedApp] : []).includes('main');
    if (normAlias !== 'main' || retiredMain) {
      return Object.freeze({ seed: null, slotState: 'empty_registered' });
    }
    if (!matching.length) return null;
    const activeId = state.activeByApp[mappedApp] || null;
    const candidates = [
      activeId ? matching.find(item => item.id === activeId) : null,
      matching.find(item => extractRecordCookieSeed(item, mappedApp)),
    ].filter(Boolean);
    for (const rec of candidates) {
      const seed = extractRecordCookieSeed(rec, mappedApp);
      if (seed) return seed;
    }
    return null;
  }

  function totpList() {
    ensureLoaded();
    const nowMs = currentMs();
    return Object.freeze({
      saved: Object.freeze(state.totpEntries.map(e => projectTotpItem(e, nowMs))),
      history: Object.freeze(state.totpHistory.map(e => projectTotpItem(e, nowMs))),
    });
  }

  function totpCompute({ input } = {}) {
    ensureLoaded();
    const parsed = parseTotpInput(input);
    const ts = currentIso();
    const entry = {
      id: `hist-${crypto.createHash('sha256').update(`${parsed.secret}:${parsed.digits}:${parsed.period}`).digest('hex').slice(0, 12)}`,
      ...parsed,
      createdAt: ts,
      lastUsedAt: ts,
    };
    state.totpHistory = [entry, ...state.totpHistory.filter(item => item.id !== entry.id)].slice(0, MAX_TOTP_HISTORY);
    saveVault();
    return Object.freeze({
      result: projectTotpItem(entry, currentMs()),
      ...totpList(),
    });
  }

  function totpSave({ input, name = '' } = {}) {
    ensureLoaded();
    const parsed = parseTotpInput(input, name);
    const ts = currentIso();
    const id = `totp-${crypto.createHash('sha256').update(`${parsed.secret}:${parsed.name}`).digest('hex').slice(0, 12)}`;
    const idx = state.totpEntries.findIndex(item => item.id === id || item.secret === parsed.secret);
    const record = {
      id: idx >= 0 ? state.totpEntries[idx].id : id,
      ...parsed,
      createdAt: idx >= 0 ? state.totpEntries[idx].createdAt : ts,
      lastUsedAt: ts,
    };
    if (idx >= 0) {
      state.totpEntries[idx] = record;
    } else {
      if (state.totpEntries.length >= MAX_TOTP_ENTRIES) {
        throw fail('ACCOUNT_LIMIT_REACHED', `最多可保存 ${MAX_TOTP_ENTRIES} 条 2FA 秘钥。`);
      }
      state.totpEntries.unshift(record);
    }
    saveVault();
    return Object.freeze({
      entry: projectTotpItem(record, currentMs()),
      ...totpList(),
    });
  }

  function totpRemove({ ids = [], target = 'saved' } = {}) {
    ensureLoaded();
    const removeSet = new Set((Array.isArray(ids) ? ids : []).filter(x => typeof x === 'string' && x));
    let removedCount = 0;
    if (target === 'history') {
      const before = state.totpHistory.length;
      state.totpHistory = state.totpHistory.filter(item => !removeSet.has(item.id));
      removedCount = before - state.totpHistory.length;
    } else {
      const before = state.totpEntries.length;
      state.totpEntries = state.totpEntries.filter(item => !removeSet.has(item.id));
      removedCount = before - state.totpEntries.length;
    }
    if (removedCount > 0) saveVault();
    return Object.freeze({ removedCount, ...totpList() });
  }

  function totpExport() {
    ensureLoaded();
    const nowMs = currentMs();
    const entries = state.totpEntries.map(entry => ({
      id: entry.id,
      name: entry.name,
      issuer: entry.issuer || '',
      maskedSecret: maskSecretPreview(entry.secret),
      digits: entry.digits || 6,
      period: entry.period || 30,
      createdAt: entry.createdAt || null,
    }));
    const jsonText = JSON.stringify({
      version: 1,
      kind: 'dingtu-2fa-sanitized',
      exportedAt: new Date(nowMs).toISOString(),
      entries,
    }, null, 2);
    return Object.freeze({ count: entries.length, jsonText });
  }

  function totpImport({ jsonText } = {}) {
    ensureLoaded();
    if (typeof jsonText !== 'string' || !jsonText.trim() || jsonText.length > 256 * 1024) {
      throw fail('JSON_IMPORT_INVALID', '2FA 备份 JSON 内容无效或超出大小限制。');
    }
    let parsed;
    try { parsed = JSON.parse(jsonText); } catch {
      throw fail('JSON_IMPORT_INVALID', '2FA JSON 格式解析失败。');
    }
    const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : []);
    if (!rawList.length) throw fail('JSON_IMPORT_INVALID', '未找到可导入的 2FA 条目（仅支持含原始秘钥或 otpauth 链接的备份）。');
    let importedCount = 0;
    for (const item of rawList) {
      const rawSecret = item?.otpauthUri || item?.uri || item?.secret || '';
      if (!rawSecret || typeof rawSecret !== 'string') continue;
      totpSave({ input: rawSecret, name: cleanText(item?.name || '', 80) });
      importedCount += 1;
    }
    if (!importedCount) throw fail('JSON_IMPORT_INVALID', '备份文件为脱敏清单（不含原始秘钥），无法恢复；请提供含 secret 的 2FA 备份。');
    return Object.freeze({ importedCount, ...totpList() });
  }

  function totpMigrationPayload({ ids = [] } = {}) {
    ensureLoaded();
    const idSet = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    const picked = (idSet
      ? state.totpEntries.filter(e => idSet.has(e.id))
      : state.totpEntries).slice(0, 5);
    if (!picked.length) {
      throw fail('ACCOUNT_NOT_FOUND', '当前没有可导出的已保存 2FA 条目。');
    }
    const listItems = Object.freeze(picked.map(e => ({
      name: e.name,
      issuer: e.issuer || '',
      secret: e.secret,
      algorithm: e.algorithm || 'SHA1',
      digits: e.digits || 6,
    })));
    return Object.freeze({
      count: picked.length,
      items: listItems,
      entries: listItems,
    });
  }

  function computeLegacyVerifyProfileKey(appId, record) {
    return crypto
      .createHash('sha256')
      .update(`${appId}:${record.id}:${String(record.email || '').trim().toLowerCase()}`)
      .digest('hex')
      .slice(0, 24);
  }

  function resolveVerifyProfileKey(appId, record) {
    if (typeof record?.verifyProfileKey === 'string' && VERIFY_PROFILE_KEY_PATTERN.test(record.verifyProfileKey)) {
      return record.verifyProfileKey;
    }
    return computeLegacyVerifyProfileKey(appId, record);
  }

  function resolveVerifyProfileDirFromKey(key) {
    if (typeof verifyProfileRootDir !== 'string' || !verifyProfileRootDir.trim()) return null;
    if (typeof key !== 'string' || !VERIFY_PROFILE_KEY_PATTERN.test(key)) return null;
    const rootResolved = path.resolve(verifyProfileRootDir.trim());
    const dirResolved = path.resolve(rootResolved, key);
    if (!dirResolved.startsWith(rootResolved + path.sep)) return null;
    return dirResolved;
  }

  function computeVerifyProfileDir(appId, record) {
    if (!record) return null;
    return resolveVerifyProfileDirFromKey(resolveVerifyProfileKey(appId, record));
  }

  function cleanupOrphanVerifyProfileDirs(removedRecords = []) {
    if (typeof verifyProfileRootDir !== 'string' || !verifyProfileRootDir.trim()) return;
    if (!Array.isArray(removedRecords) || !removedRecords.length) return;
    const normPath = dir => (platform === 'windows' ? path.resolve(dir).toLowerCase() : path.resolve(dir));
    const inUse = new Set();
    for (const acc of state.accounts) {
      const dir = computeVerifyProfileDir(acc.appId, acc);
      if (dir) inUse.add(normPath(dir));
    }
    for (const rec of removedRecords) {
      if (!rec) continue;
      const candidateDirs = [
        computeVerifyProfileDir(rec.appId, rec),
        resolveVerifyProfileDirFromKey(computeLegacyVerifyProfileKey(rec.appId, rec)),
      ].filter(Boolean);
      for (const dir of candidateDirs) {
        if (!VERIFY_PROFILE_KEY_PATTERN.test(path.basename(dir))) continue;
        if (inUse.has(normPath(dir))) continue;
        try { rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  function getVerifyProfileDir({ appId, alias } = {}) {
    ensureLoaded();
    if (!appId || !alias) return null;
    let normalizedApp;
    let id;
    try {
      normalizedApp = assertAppId(appId);
      id = assertAlias(alias);
    } catch {
      return null;
    }
    if (normalizedApp !== 'antigravity' && normalizedApp !== 'gemini-cli') return null;
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) return null;
    return computeVerifyProfileDir(normalizedApp, target);
  }

  function resolveOAuthProfile({ appId, alias } = {}) {
    ensureLoaded();
    if (typeof verifyProfileRootDir !== 'string' || !verifyProfileRootDir.trim()) return null;
    let normalizedApp;
    let id;
    try {
      normalizedApp = assertAppId(appId);
      id = alias ? assertAlias(alias) : 'main';
    } catch {
      return null;
    }
    if (normalizedApp !== 'antigravity' && normalizedApp !== 'gemini-cli') return null;
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (target) {
      const key = resolveVerifyProfileKey(normalizedApp, target);
      const dir = resolveVerifyProfileDirFromKey(key);
      if (!dir) return null;
      return Object.freeze({ key, dir, isExistingAccount: true });
    }
    const key = crypto.randomBytes(12).toString('hex');
    const dir = resolveVerifyProfileDirFromKey(key);
    if (!dir) return null;
    return Object.freeze({ key, dir, isExistingAccount: false });
  }

  async function probeLiveVerificationUrlForRecord(record, normalizedApp, { route = null } = {}) {
    if (normalizedApp !== 'antigravity' && normalizedApp !== 'gemini-cli') return null;
    const resolvedRoute = route || resolveAccountExitRoute({ record, assignIfMissing: true, strictDensity: false });
    const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
    const proxyUrl = resolvedRoute.proxyUrl;
    if (mode !== 'own_network' && !proxyUrl) return null;

    const isGeminiCli = normalizedApp === 'gemini-cli';
    const allowDirect = effectiveDirectAllowed();
    const exitGeo = resolvedRoute.exitGeo;
    const proxyAgent = (proxyUrl && fetchImpl === globalThis.fetch && typeof createProxyAgentImpl === 'function')
      ? createProxyAgentImpl(proxyUrl)
      : null;

    try {
      const doRefresh = () => isGeminiCli
        ? refreshGeminiCliToken({
          refreshToken: record.refreshToken,
          ...(record.extraMeta?.clientId ? { clientId: record.extraMeta.clientId } : {}),
          ...(record.extraMeta?.clientSecret ? { clientSecret: record.extraMeta.clientSecret } : {}),
          proxyUrl,
          proxyAgent,
          allowDirect,
          exitGeo,
          fetchImpl,
        })
        : refreshAntigravityToken({ refreshToken: record.refreshToken, proxyUrl, proxyAgent, allowDirect, exitGeo, fetchImpl });

      let accessToken = record.oauthToken;
      let tokenUpdated = false;
      if (record.refreshToken && (!accessToken || isTokenExpiringSoon(record.tokenExpiry, currentMs()))) {
        try {
          const refreshed = await doRefresh();
          accessToken = refreshed.accessToken;
          record.oauthToken = refreshed.accessToken;
          record.refreshToken = refreshed.refreshToken || record.refreshToken;
          record.idToken = refreshed.idToken || record.idToken;
          record.tokenExpiry = refreshed.expiry || record.tokenExpiry;
          tokenUpdated = true;
        } catch {
          // Keep existing token if refresh failed transiently
        }
      }
      if (!accessToken) return null;

      let probed = await probeAntigravityValidationUrl({ accessToken, proxyUrl, proxyAgent, allowDirect, exitGeo, fetchImpl, onAudit: audit }).catch(() => null);
      if (probed?.loadStatus === 401 && record.refreshToken) {
        try {
          const refreshed = await doRefresh();
          accessToken = refreshed.accessToken;
          record.oauthToken = refreshed.accessToken;
          record.refreshToken = refreshed.refreshToken || record.refreshToken;
          record.idToken = refreshed.idToken || record.idToken;
          record.tokenExpiry = refreshed.expiry || record.tokenExpiry;
          tokenUpdated = true;
          probed = await probeAntigravityValidationUrl({ accessToken, proxyUrl, proxyAgent, allowDirect, exitGeo, fetchImpl, onAudit: audit }).catch(() => null);
        } catch {}
      }

      const liveUrl = sanitizeVerificationUrl(probed?.validationUrl);
      if (liveUrl || probed?.validationRequired) {
        if (liveUrl) {
          record.verificationUrl = liveUrl;
          markVerificationUrlFresh(normalizedApp, record.id, liveUrl);
        }
        if (probed?.validationRequired) {
          record.status = 'verification_required';
          record.quotaState = 'refresh_failed';
          record.lastError = `${isGeminiCli ? 'Gemini CLI' : 'Antigravity'} 账号需要完成验证（Verify）后才能继续使用，请在定途隔离浏览器中完成核验`;
        }
        record.updatedAt = currentIso();
        saveVault();
        audit('account_verification_detected', {
          stage: 'live_probe',
          ...(probed?.loadStatus ? { status: probed.loadStatus } : {}),
          reason: 'VALIDATION_REQUIRED',
          validationRequired: Boolean(probed?.validationRequired),
          hasVerificationUrl: Boolean(liveUrl),
          ...(liveUrl ? { hostname: extractSafeHostname(liveUrl) } : {}),
        });
      } else if (tokenUpdated) {
        record.updatedAt = currentIso();
        saveVault();
      }
      return liveUrl;
    } finally {
      if (proxyAgent) {
        try { proxyAgent.destroy?.(); } catch {}
      }
    }
  }

  async function openVerification({ appId, accountId, manualUrl = null } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) throw fail('ACCOUNT_NOT_FOUND', '目标账号不存在。');

    let targetUrl = null;
    let source = 'none';
    const verifyRoute = resolveAccountExitRoute({ record: target, assignIfMissing: true, strictDensity: false });
    const rawManual = typeof manualUrl === 'string' ? manualUrl.trim() : '';
    if (rawManual) {
      targetUrl = sanitizeVerificationUrl(rawManual);
      if (!targetUrl) {
        audit('account_verification_open', {
          stage: 'open_verification',
          source: 'manual',
          opened: false,
          needsManualUrl: true,
          hasVerificationUrl: false,
          reason: 'BROWSER_URL_NOT_ALLOWED',
          code: 'BROWSER_URL_NOT_ALLOWED',
        });
        throw fail('BROWSER_URL_NOT_ALLOWED', '该手动验证链接不在 Google / Antigravity 官方允许域名范围内，已拒绝打开。');
      }
      source = 'manual';
    } else {
      // Google Cloud Code verification URLs (e.g. accounts.google.com/v3/signin/continue?plt=...)
      // carry short-lived single-use tokens. If refreshQuota/importToken extracted a fresh URL
      // within verificationUrlFreshWindowMs (<45s) and proxy is ready, open immediately in 0ms;
      // otherwise probe live to mint a fresh URL (falling back to cached only if live fails).
      const cachedUrl = sanitizeVerificationUrl(target.verificationUrl);
      const mode = environmentModeProvider() === 'own_network' ? 'own_network' : 'safe_tunnel';
      const proxyReadyForFastOpen = mode === 'own_network' || Boolean(verifyRoute.proxyUrl);
      if (cachedUrl && proxyReadyForFastOpen && isVerificationUrlFresh(normalizedApp, id, cachedUrl)) {
        targetUrl = cachedUrl;
        source = 'fresh_cache';
      } else {
        let liveUrl = null;
        try {
          liveUrl = await probeLiveVerificationUrlForRecord(target, normalizedApp, { route: verifyRoute });
        } catch {
          liveUrl = null;
        }
        if (liveUrl) {
          targetUrl = liveUrl;
          source = 'live_probe';
        } else if (cachedUrl) {
          targetUrl = cachedUrl;
          source = 'cached';
        }
      }
    }

    if (!targetUrl) {
      audit('account_verification_open', {
        stage: 'open_verification',
        source: 'none',
        opened: false,
        needsManualUrl: true,
        hasVerificationUrl: false,
        reason: 'VALIDATION_URL_UNAVAILABLE',
        code: 'VALIDATION_URL_UNAVAILABLE',
      });
      return Object.freeze({
        opened: false,
        needsManualUrl: true,
        reason: 'VALIDATION_URL_UNAVAILABLE',
        appId: normalizedApp,
        accountId: id,
        url: null,
        source: 'none',
        browser: null,
        proxied: false,
        fallback: false,
      });
    }

    if (typeof openVerificationBrowser !== 'function') {
      audit('account_verification_open', {
        stage: 'open_verification',
        source,
        opened: false,
        needsManualUrl: false,
        hasVerificationUrl: true,
        hostname: extractSafeHostname(targetUrl),
        reason: 'BROWSER_UNAVAILABLE',
        code: 'BROWSER_UNAVAILABLE',
      });
      throw fail('BROWSER_UNAVAILABLE', '隔离验证浏览器未就绪。');
    }

    const profileDir = computeVerifyProfileDir(normalizedApp, target);
    const hasGoogleWebSession = detectProfileGoogleWebSession(profileDir);
    const launchSpec = buildVerificationLaunchUrl(targetUrl, {
      hasGoogleWebSession,
      email: extractRecordEmail(target),
    });
    const launchUrl = launchSpec.url || targetUrl;
    const preAuthWrapped = Boolean(launchSpec.preAuthWrapped);
    let handle;
    try {
      handle = await openVerificationBrowser({
        appId: normalizedApp,
        alias: id,
        accountId: id,
        url: launchUrl,
        allowSystemFallback: false,
        ...(verifyRoute.proxyUrl ? { proxyUrl: verifyRoute.proxyUrl } : {}),
        ...(verifyRoute.exitGeo ? { exitGeo: verifyRoute.exitGeo } : {}),
        ...(profileDir ? { persistentUserDataDir: profileDir } : {}),
      });
    } catch (err) {
      audit('account_verification_open', {
        stage: 'open_verification',
        source,
        opened: false,
        needsManualUrl: false,
        hasVerificationUrl: true,
        preAuthWrapped,
        hasGoogleWebSession,
        hostname: extractSafeHostname(targetUrl),
        reason: 'AUTH_BROWSER_OPEN_FAILED',
        code: err?.code || 'AUTH_BROWSER_OPEN_FAILED',
      });
      throw err;
    }

    // Once handed off to the browser, consume one-shot freshness so any repeat click mints a fresh URL.
    if (source !== 'manual') {
      clearVerificationUrlFresh(normalizedApp, id);
    }

    if (source === 'manual' && target.status === 'verification_required') {
      target.verificationUrl = targetUrl;
      target.updatedAt = currentIso();
      saveVault();
    }

    const browserName = handle?.browser || 'chrome';
    const proxied = Boolean(handle?.proxied);
    const fallback = Boolean(handle?.fallback);
    audit('account_verification_open', {
      stage: 'open_verification',
      source,
      opened: true,
      needsManualUrl: false,
      hasVerificationUrl: true,
      preAuthWrapped,
      hasGoogleWebSession,
      browser: browserName,
      proxied,
      fallback,
      hostname: extractSafeHostname(targetUrl),
      reason: 'OK',
    });

    return Object.freeze({
      opened: true,
      needsManualUrl: false,
      reason: null,
      appId: normalizedApp,
      accountId: id,
      url: targetUrl,
      launchUrl,
      preAuthWrapped,
      hasGoogleWebSession,
      source,
      browser: browserName,
      proxied,
      fallback,
    });
  }

  async function completeVerification({ appId, accountId } = {}) {
    ensureLoaded();
    const normalizedApp = assertAppId(appId);
    const id = assertAlias(accountId);
    const target = state.accounts.find(item => item.appId === normalizedApp && item.id === id);
    if (!target) throw fail('ACCOUNT_NOT_FOUND', '目标账号不存在。');
    const targetEmail = extractRecordEmail(target);
    await refreshQuota({ appId: normalizedApp, accountId: id });
    const updated = state.accounts.find(item => item.appId === normalizedApp && item.id === id)
      || (targetEmail ? state.accounts.find(item => item.appId === normalizedApp && extractRecordEmail(item) === targetEmail) : null);
    const resolvedUpdatedId = updated?.id || id;
    let syncedToLocal = false;
    if (updated?.status === 'ready') {
      const verifiedProfileDir = computeVerifyProfileDir(normalizedApp, updated);
      if (verifiedProfileDir) {
        writeProfileGoogleWebSessionState(verifiedProfileDir, { nowIso: currentIso() });
      }
    }
    if (updated?.status === 'ready'
        && state.activeByApp[normalizedApp] === resolvedUpdatedId
        && (normalizedApp === 'antigravity' || normalizedApp === 'gemini-cli')) {
      try {
        await switchAccount({ appId: normalizedApp, accountId: resolvedUpdatedId });
        syncedToLocal = true;
      } catch {
        syncedToLocal = false;
      }
    }
    const verified = updated?.status === 'ready';
    const needsReauth = updated?.status === 'invalid';
    const stillPending = updated?.status === 'verification_required';
    const nextVerifyUrl = sanitizeVerificationUrl(updated?.verificationUrl);
    audit('account_verification_complete', {
      stage: 'complete_verification',
      verified,
      needsReauth,
      stillPending,
      syncedToLocal,
      hasVerificationUrl: Boolean(nextVerifyUrl),
      ...(nextVerifyUrl ? { hostname: extractSafeHostname(nextVerifyUrl) } : {}),
      reason: verified ? 'OK' : (needsReauth ? 'NEEDS_REAUTH' : (stillPending ? 'STILL_PENDING' : 'VALIDATION_REQUIRED')),
    });
    const projectedList = list(normalizedApp);
    const projectedAccount = projectedList.accounts.find(a => a.id === id) || null;
    return Object.freeze({
      verified,
      needsReauth,
      stillPending,
      syncedToLocal,
      account: projectedAccount,
      accounts: projectedList.accounts,
      activeByApp: projectedList.activeByApp,
      groups: projectedList.groups,
    });
  }

  return Object.freeze({
    list,
    add,
    upsertAuthorizedAccount,
    importLocal,
    importToken,
    importJson,
    exportJson,
    updateMeta,
    batchRemove,
    switchAccount,
    refreshQuota,
    openVerification,
    completeVerification,
    getVerifyProfileDir,
    resolveOAuthProfile,
    getLastQuotaRefreshAt,
    isQuotaRefreshInFlight,
    getActiveAccountTarget,
    getAutoRefreshTarget,
    detectAll,
    remove,
    recycleList,
    recycleRestore,
    recyclePurge,
    groupsList,
    groupsSave,
    groupsRemove,
    groupsAssign,
    settingsGet,
    settingsUpdate,
    resolveAccountExitRoute,
    setExitBinding,
    getExitPoolStatus,
    getSlotCookieSeed,
    onExitPoolUpdated,
    flushPendingPurges,
    totpList,
    totpCompute,
    totpSave,
    totpRemove,
    totpExport,
    totpImport,
    totpMigrationPayload,
  });
}
