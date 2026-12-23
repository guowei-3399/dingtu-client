import fs from 'node:fs/promises';
import path from 'node:path';

export const AUTH_AUDIT_EVENTS = Object.freeze([
  'session_restored', 'session_restore_failed', 'secure_store_unavailable',
  'session_invalidated', 'refresh_started', 'refresh_failed', 'refresh_succeeded',
  'login_started', 'callback_received', 'session_exchange_succeeded', 'session_persisted',
  'login_failed', 'logout_started', 'logout_completed', 'account_read_started',
  'account_read_succeeded', 'account_read_failed',
  'tunnel_authorization_received', 'tunnel_authorization_reauthorized', 'tunnel_heartbeat_failed', 'proxy_start_requested', 'production_config_verified', 'proxy_start_failed',
  'proxy_renewal_started', 'proxy_renewal_succeeded', 'proxy_renewal_retry_scheduled', 'proxy_renewal_failed',
  'proxy_supervisor_recycle', 'proxy_supervisor_recycle_succeeded', 'proxy_supervisor_recycle_failed',
  'proxy_fast_renewal_triggered', 'proxy_exit_probe_failed', 'proxy_isp_dpi_reset_detected',
  'proxy_process_exited', 'proxy_resume_renewal', 'proxy_lease_expired',
  'proxy_network_topology_changed', 'proxy_resume_auto_reconnect_started',
  'proxy_resume_auto_reconnect_succeeded', 'proxy_resume_auto_reconnect_failed',
  'environment_mode_changed', 'ipc_operation_failed', 'process_exception',
  'clock_skew_detected',
  'device_session_response', 'account_response',
  'antigravity_quota_probe', 'account_verification_detected',
  'account_verification_open', 'account_verification_complete',
  'oauth_browser_open', 'account_credentials_exported',
  'msix_passthrough_unavailable', 'codex_token_refresh_failed', 'oauth_token_exchange_failed',
]);
const events = new Set(AUTH_AUDIT_EVENTS);
const ACCOUNT_VERIFY_AUDIT_EVENTS = new Set([
  'antigravity_quota_probe',
  'account_verification_detected',
  'account_verification_open',
  'account_verification_complete',
  'oauth_browser_open',
]);
const codes = new Set([
  'AUTH_REQUIRED', 'SESSION_INVALID', 'REFRESH_REPLAY', 'AUTH_IN_PROGRESS',
  'ACCOUNT_DISABLED', 'AUTHORIZATION_CODE_INVALID', 'DEVICE_LIMIT_NOT_CONFIGURED', 'REFRESH_INVALID',
  'AUTH_BROWSER_OPEN_FAILED', 'AUTHORIZATION_CANCELLED', 'AUTH_FAILED',
  'AUTHORIZATION_TIMEOUT', 'AUTHORIZATION_DENIED', 'CALLBACK_INVALID',
  'SECURE_STORE_UNAVAILABLE', 'SECURE_STORE_OPERATION_FAILED', 'DEVICE_SESSION_INVALID',
  'INVALID_RESPONSE', 'REQUEST_TIMEOUT', 'NETWORK_ERROR', 'REQUEST_FAILED',
  'DEVICE_LIMIT_REACHED', 'DEVICE_REVOKED', 'DEVICE_MISMATCH', 'TRAFFIC_QUOTA_EXHAUSTED', 'FORBIDDEN', 'IDENTITY_UNAVAILABLE', 'INSUFFICIENT_SCOPE',
  'VALIDATION_ERROR', 'VALIDATION_REQUIRED', 'VALIDATION_URL_UNAVAILABLE',
  'BROWSER_URL_NOT_ALLOWED', 'BROWSER_UNAVAILABLE', 'QUOTA_FETCH_FAILED',
  'RATE_LIMITED', 'INTERNAL_ERROR', 'AUTH_UNAVAILABLE',
  'CONFIG_AUTHORIZATION_INVALID', 'SUBSCRIPTION_DISABLED', 'PRODUCTION_MAPPING_NOT_READY',
  'BRIDGE_UNAVAILABLE', 'PRODUCTION_LEASE_UNAVAILABLE', 'PROXY_CONFIG_INVALID',
  'PROXY_CONFIG_UNAVAILABLE', 'PROXY_CONFIG_WRITE_FAILED', 'PROXY_START_CANCELLED',
  'PROXY_PORT_IN_USE', 'PROXY_BINARY_UNAVAILABLE', 'PROXY_START_FAILED', 'PROXY_CONTROL_FAILED',
  'PROXY_START_PENDING', 'PROXY_LEASE_EXPIRED', 'PROXY_FRONTEND_EXITED',
  'PROXY_ACCESS_DENIED', 'PROXY_DNS_ERROR', 'PROXY_ROUTE_ERROR',
  'PROXY_SPAWN_ERROR', 'PROXY_LISTEN_TIMEOUT', 'PROXY_CONNECT_FAILED',
  'UPSTREAM_SLOT_DEAD', 'EXIT_PROBE_FAILED', 'ISP_TLS_HANDSHAKE_RESET',
  'DATA_PLANE_UPSTREAM_REFUSED', 'DATA_PLANE_UPSTREAM_EOF', 'DATA_PLANE_UPSTREAM_RESET',
  'DATA_PLANE_UPSTREAM_TIMEOUT', 'DATA_PLANE_UPSTREAM_TLS_ERROR',
  'THIRD_PARTY_TUN_CONFLICT', 'LOCAL_PROXY_NOT_READY', 'MSIX_PROXY_PASSTHROUGH_UNAVAILABLE',
  'DESKTOP_OPERATION_FAILED', 'AGENT_STOP_FAILED', 'AGENT_STOP_UNAVAILABLE',
  'JS_TYPE_ERROR', 'JS_RANGE_ERROR', 'JS_REFERENCE_ERROR', 'JS_SYNTAX_ERROR',
  'IPC_UNCAUGHT', 'IPC_MESSAGE_INVALID', 'AGENT_ADAPTER_UNKNOWN',
  'UNCAUGHT_EXCEPTION', 'UNHANDLED_REJECTION', 'RENDERER_PROCESS_GONE',
  'PROFILE_INVALID', 'PROFILE_TEMPLATE_INVALID', 'SAFE_ENV_INVALID',
  'SENSITIVE_EXPORT_UNCONFIRMED', 'EXPORT_MODE_INVALID',
]);
const VERIFY_REASONS = new Set([
  'VALIDATION_REQUIRED', 'VALIDATION_URL_UNAVAILABLE', 'SUBSCRIPTION_REQUIRED',
  'PERMISSION_DENIED', 'OK', 'NEEDS_REAUTH', 'STILL_PENDING',
  'AUTH_BROWSER_OPEN_FAILED', 'BROWSER_URL_NOT_ALLOWED', 'BROWSER_UNAVAILABLE',
  'LOCAL_PROXY_NOT_READY', 'THIRD_PARTY_TUN_CONFLICT',
  'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'ECONNRESET', 'PROXY_CONNECT_FAILED', 'AUTH_REQUIRED',
]);
const VERIFY_STAGES = new Set([
  'load_code_assist', 'fetch_models', 'quota_summary', 'refresh_quota',
  'import_token', 'oauth_complete', 'open_verification', 'complete_verification', 'live_probe',
]);
const VERIFY_SOURCES = new Set([
  'manual', 'fresh_cache', 'cached', 'live_probe', 'none', 'chrome', 'edge', 'chromium', 'system',
]);
const VERIFY_BROWSERS = new Set(['chrome', 'edge', 'chromium', 'system']);
const AUDIT_ENV_MODES = new Set(['safe_tunnel', 'own_network']);
const VERIFY_BOOL_KEYS = [
  'hasVerificationUrl', 'validationRequired', 'opened', 'needsManualUrl',
  'proxied', 'fallback', 'verified', 'syncedToLocal', 'needsReauth', 'stillPending',
  'proxyReady', 'systemProxyConflict', 'handedOff', 'handoffDetected', 'isolatedFallback',
  'preAuthWrapped', 'hasGoogleWebSession',
];
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function sanitizeAuditHostname(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let candidate = trimmed.toLowerCase();
  if (candidate.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      candidate = parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  if (!candidate || candidate.length > 253 || !HOSTNAME_PATTERN.test(candidate)) return null;
  return candidate;
}

function isValidProbeStatus(value) {
  return Number.isSafeInteger(value) && (value === 0 || (value >= 100 && value <= 599));
}

function sanitizeAuditExcerpt(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  cleaned = cleaned
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/gi, '<USER_DIR>')
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, '<USER_DIR>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer <REDACTED>')
    .replace(/\b[A-Fa-f0-9]{48,}\b/g, '<HEX_REDACTED>');
  return cleaned.slice(0, 512);
}

export function sanitizeAuthAudit(event, details = {}) {
  if (!events.has(event)) return null;
  const safeDetails = details && typeof details === 'object' ? details : {};
  const record = { event };
  if (Number.isSafeInteger(safeDetails.status) && safeDetails.status >= 100 && safeDetails.status <= 599) record.status = safeDetails.status;
  if (codes.has(safeDetails.code)) record.code = safeDetails.code;
  const requestId = safeDetails.request_id ?? safeDetails.requestId;
  if (typeof requestId === 'string' && /^req_[A-Za-z0-9._:-]{1,120}$/.test(requestId)) record.request_id = requestId;
  if (event === 'production_config_verified' || event === 'proxy_renewal_succeeded') {
    if (typeof safeDetails.configRevision === 'string' && /^cfg-[0-9a-f]{64}$/.test(safeDetails.configRevision)) record.config_revision = safeDetails.configRevision;
    if (typeof safeDetails.bindingRevision === 'string' && /^binding-[1-9][0-9]{0,15}$/.test(safeDetails.bindingRevision)) record.binding_revision = safeDetails.bindingRevision;
  }
  if (ACCOUNT_VERIFY_AUDIT_EVENTS.has(event)) {
    if (VERIFY_REASONS.has(safeDetails.reason)) record.reason = safeDetails.reason;
    if (VERIFY_STAGES.has(safeDetails.stage)) record.stage = safeDetails.stage;
    if (VERIFY_SOURCES.has(safeDetails.source)) record.source = safeDetails.source;
    if (VERIFY_BROWSERS.has(safeDetails.browser)) record.browser = safeDetails.browser;
    if (AUDIT_ENV_MODES.has(safeDetails.environmentMode)) record.environmentMode = safeDetails.environmentMode;
    for (const boolKey of VERIFY_BOOL_KEYS) {
      if (typeof safeDetails[boolKey] === 'boolean') record[boolKey] = safeDetails[boolKey];
    }
    const host = sanitizeAuditHostname(safeDetails.hostname ?? safeDetails.host);
    if (host) record.hostname = host;
    if (event === 'antigravity_quota_probe') {
      if (isValidProbeStatus(safeDetails.loadStatus)) record.loadStatus = safeDetails.loadStatus;
      if (isValidProbeStatus(safeDetails.modelsStatus)) record.modelsStatus = safeDetails.modelsStatus;
      if (isValidProbeStatus(safeDetails.summaryStatus)) record.summaryStatus = safeDetails.summaryStatus;
    }
  }
  if (event === 'account_credentials_exported') {
    if (typeof safeDetails.appId === 'string' && /^[a-z0-9-]{1,32}$/.test(safeDetails.appId)) record.appId = safeDetails.appId;
    if (['sanitized', 'credentials', 'cockpit'].includes(safeDetails.mode)) record.mode = safeDetails.mode;
    if (Number.isSafeInteger(safeDetails.count) && safeDetails.count >= 0 && safeDetails.count <= 1000) record.count = safeDetails.count;
    if (Number.isSafeInteger(safeDetails.skippedCount) && safeDetails.skippedCount >= 0 && safeDetails.skippedCount <= 1000) record.skippedCount = safeDetails.skippedCount;
  }
  if (event === 'clock_skew_detected') {
    const skew = safeDetails.clock_skew_ms ?? safeDetails.clockSkewMs;
    if (Number.isSafeInteger(skew) && skew >= -365 * 86_400_000 && skew <= 365 * 86_400_000) {
      record.clock_skew_ms = skew;
    }
  }
  return record;
}

/** Bounded main-process diagnostics. No full URL, query, email, message, account id or secret is accepted. */
export function createAuthAuditLogger({ directory, maxBytes = 128 * 1024, now = Date.now } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || !Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > 1024 * 1024) throw new Error('AUTH_AUDIT_CONFIGURATION_INVALID');
  const filename = path.join(directory, 'noya-auth.log');
  let pending = Promise.resolve();
  function write(event, details = {}) {
    const record = sanitizeAuthAudit(event, details);
    if (!record) return;
    const line = JSON.stringify({ at: new Date(now()).toISOString(), ...record }) + '\n';
    pending = pending.then(async () => {
      await fs.mkdir(directory, { recursive: true });
      const size = await fs.stat(filename).then(value => value.size, error => { if (error.code === 'ENOENT') return 0; throw error; });
      if (size + Buffer.byteLength(line) > maxBytes) {
        await fs.rm(filename + '.1', { force: true });
        await fs.rename(filename, filename + '.1');
      }
      await fs.appendFile(filename, line, { encoding: 'utf8', mode: 0o600 });
    }).catch(() => {});
  }
  return Object.freeze({ write, flush: () => pending });
}
