// Renderer-safe projection for responses returned by the fixed-path control client.
// This module deliberately copies a small contract allowlist. It must never be
// replaced with a generic JSON clone: catalogue templates are operator input.
import { projectRelayDirectory } from './relay-directory.mjs';
import { normalizeExitGeoContext } from './safe-environment.mjs';

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 512, allowEmpty = false) => typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const integer = value => Number.isSafeInteger(value);
const platformSet = new Set(['windows', 'macos', 'linux', 'ios', 'android']);
const statusSet = new Set(['verified', 'beta', 'unverified', 'hidden']);
const adapterSet = new Set(['env-launch', 'electron-launch', 'app-server', 'electron-profile', 'system-proxy', 'tun', 'pac', 'mobile-vpn-app-rule', 'https-web']);
const envKeys = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'WS_PROXY', 'WSS_PROXY']);
const localPlaceholder = /^\{\{local\.(http|https|socks5|host|port|httpProxy|httpsProxy|socks5Proxy|noProxy)\}\}$/;
const accountModes = new Set(['none', 'config-dir', 'app-server-external-token', 'electron-profile']);
const rotations = new Set(['disabled', 'request-boundary']);
const restarts = new Set(['none', 'new-session', 'required']);
const categories = new Set(['coding', 'general', 'task']);
const logoMimes = new Set(['image/png', 'image/svg+xml']);

function ownKeys(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail('INVALID_RESPONSE', '服务返回的数据格式无效。');
}
// §69.5: Forward-compatible object validator that rejects secret-like keys (unless explicitly
// allowlisted for legacy discard) while ignoring benign server-added metadata fields so older
// or mid-rollout clients never explode with diagnostic/read_failed INVALID_RESPONSE.
function assertForwardCompatObject(value, { allowLegacySecretKeys = [] } = {}) {
  if (!object(value)) throw fail('INVALID_RESPONSE', '服务返回的数据格式无效。');
  const legacySet = allowLegacySecretKeys.length ? new Set(allowLegacySecretKeys) : null;
  for (const key of Object.keys(value)) {
    if (secretKeyRe.test(key) && !(legacySet && legacySet.has(key))) {
      throw fail('INVALID_RESPONSE', '服务返回的数据格式无效。');
    }
  }
}
function nullableText(value, max = 512) { return value === null || text(value, max); }
function readOptText(v, max = 1000) {
  return v === null || v === undefined ? null : (text(v, max, true) ? (v.trim() || null) : projectionError());
}
function projectReleaseHotPatch(hp) {
  if (hp === undefined) return undefined;
  if (hp === null) return null;
  if (!object(hp)) projectionError();
  for (const k of Object.keys(hp)) {
    if (secretKeyRe.test(k)) projectionError();
  }
  const hpSha = typeof hp.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(hp.sha256) ? hp.sha256.toLowerCase() : projectionError();
  const hpAsarSha = typeof hp.asarSha256 === 'string' && /^[0-9a-f]{64}$/i.test(hp.asarSha256) ? hp.asarSha256.toLowerCase() : projectionError();
  const hpAbi = typeof hp.runtimeAbiHash === 'string' && /^[0-9a-f]{64}$/i.test(hp.runtimeAbiHash) ? hp.runtimeAbiHash.toLowerCase() : projectionError();
  const hpFilename = text(hp.filename, 200) ? hp.filename.trim() : projectionError();
  const hpBytes = integer(hp.bytes) && hp.bytes > 0 ? hp.bytes : projectionError();
  const hpSig = hp.ed25519Sig === null || hp.ed25519Sig === undefined
    ? null
    : (text(hp.ed25519Sig, 256) ? hp.ed25519Sig.trim() : projectionError());
  return {
    filename: hpFilename,
    bytes: hpBytes,
    sha256: hpSha,
    asarSha256: hpAsarSha,
    runtimeAbiHash: hpAbi,
    ...(hpSig !== null ? { ed25519Sig: hpSig } : {}),
    ...(hp.keyId !== undefined ? { keyId: readOptText(hp.keyId, 80) } : {}),
    ...(hp.href !== undefined ? { href: safeDownloadHref(hp.href) } : {}),
  };
}
function nullableBytes(value) { return value === null || (integer(value) && value >= 0); }
function optionalNullableBytes(value) { return value === undefined || nullableBytes(value); }
function optionalNullableDate(value) { return value === undefined || value === null || (text(value, 100) && date(value)); }
function projectionError() { throw fail('INVALID_RESPONSE', '服务返回的数据格式无效。'); }

function projectUser(user) {
  assertForwardCompatObject(user, { allowLegacySecretKeys: ['accessToken', 'refreshToken', 'cookie', 'token'] });
  if (!text(user.id, 200) || !text(user.email, 254) || !text(user.displayName, 120, true)
    || !['personal', 'enterprise'].includes(user.customerType) || ![null, 'silver', 'gold'].includes(user.level)
    || user.role !== 'customer' || !['owner', 'admin', 'member', null].includes(user.memberRole)
    || typeof user.emailVerified !== 'boolean' || user.status !== 'active') projectionError();
  return { id: user.id, email: user.email, displayName: user.displayName, customerType: user.customerType,
    level: user.level, memberRole: user.memberRole ?? null, role: 'customer', emailVerified: user.emailVerified, status: 'active' };
}

function projectMe(payload) {
  // A defensive server may accidentally include legacy sensitive keys. They
  // are accepted only so the projection can discard them; secret-like unknown
  // keys are still rejected while benign forward-compatible keys are stripped.
  assertForwardCompatObject(payload, { allowLegacySecretKeys: ['csrfToken', 'accessToken', 'cookie', 'refreshToken'] });
  if (payload.csrfToken !== null && !text(payload.csrfToken, 4096)) projectionError();
  if (!date(payload.expiresAt)) projectionError();
  return { user: projectUser(payload.user), csrfToken: payload.csrfToken, expiresAt: new Date(payload.expiresAt).toISOString() };
}

function projectAccountRelay(value) {
  if (value === null || value === undefined) return undefined;
  assertForwardCompatObject(value);
  if (typeof value.enabled !== 'boolean' || !integer(value.threshold5hPercent) || value.threshold5hPercent < 1 || value.threshold5hPercent > 100
    || !integer(value.threshold7dPercent) || value.threshold7dPercent < 1 || value.threshold7dPercent > 100
    || !integer(value.cooldownSeconds) || value.cooldownSeconds < 0 || value.cooldownSeconds > 86400
    || !integer(value.maxAttemptsPerRequest) || value.maxAttemptsPerRequest < 1 || value.maxAttemptsPerRequest > 10
    || !Array.isArray(value.allowedProviders) || value.allowedProviders.length > 32
    || !value.allowedProviders.every(provider => text(provider, 64) && /^[a-z][a-z0-9._-]*$/.test(provider))
    || typeof value.allowTaskContinue !== 'boolean') projectionError();
  return { enabled: value.enabled, threshold5hPercent: value.threshold5hPercent, threshold7dPercent: value.threshold7dPercent,
    cooldownSeconds: value.cooldownSeconds, maxAttemptsPerRequest: value.maxAttemptsPerRequest,
    allowedProviders: [...new Set(value.allowedProviders)], allowTaskContinue: value.allowTaskContinue };
}

function projectEntitlements(payload) {
  assertForwardCompatObject(payload);
  if (payload.data_source !== undefined && payload.data_source !== 'real') projectionError();
  const customer = payload.customer;
  assertForwardCompatObject(customer);
  if (!text(customer.id, 200) || !['personal', 'enterprise'].includes(customer.type) || ![null, 'silver', 'gold'].includes(customer.level ?? null)
    || !['owner', 'admin', 'member', null].includes(customer.memberRole)) projectionError();
  const entitlement = payload.entitlement;
  if (entitlement !== null) {
    assertForwardCompatObject(entitlement);
    if (!nullableBytes(entitlement.trafficQuotaBytes)
      || !['monthly', 'lifetime', null].includes(entitlement.trafficResetPeriod)
      || !nullableBytes(entitlement.effectiveTrafficQuotaBytes)
      || !nullableText(entitlement.expiresAt, 100) || (entitlement.expiresAt !== null && !date(entitlement.expiresAt))
      || !optionalNullableBytes(entitlement.usedTrafficBytes)
      || !optionalNullableBytes(entitlement.remainingTrafficBytes)
      || !optionalNullableDate(entitlement.trafficResetAt)
      || !(entitlement.trafficMetered === undefined || typeof entitlement.trafficMetered === 'boolean')
      || !optionalNullableDate(entitlement.trafficLastReportedAt)) projectionError();
  }
  if (customer.memberRole === 'member' && entitlement !== null) projectionError();
  let projectedEntitlement = null;
  if (entitlement !== null) {
    projectedEntitlement = {
      trafficQuotaBytes: entitlement.trafficQuotaBytes,
      trafficResetPeriod: entitlement.trafficResetPeriod,
      effectiveTrafficQuotaBytes: entitlement.effectiveTrafficQuotaBytes,
      expiresAt: entitlement.expiresAt,
    };
    if (entitlement.usedTrafficBytes !== undefined) projectedEntitlement.usedTrafficBytes = entitlement.usedTrafficBytes;
    if (entitlement.remainingTrafficBytes !== undefined) projectedEntitlement.remainingTrafficBytes = entitlement.remainingTrafficBytes;
    if (entitlement.trafficResetAt !== undefined) {
      projectedEntitlement.trafficResetAt = entitlement.trafficResetAt === null ? null : new Date(entitlement.trafficResetAt).toISOString();
    }
    if (entitlement.trafficMetered !== undefined) projectedEntitlement.trafficMetered = entitlement.trafficMetered;
    if (entitlement.trafficLastReportedAt !== undefined) {
      projectedEntitlement.trafficLastReportedAt = entitlement.trafficLastReportedAt === null ? null : new Date(entitlement.trafficLastReportedAt).toISOString();
    }
  }
  const output = { data_source: 'real', customer: { id: customer.id, type: customer.type, level: customer.level ?? null, memberRole: customer.memberRole ?? null },
    entitlement: projectedEntitlement };
  if (payload.applicationAccountSlotLimit !== undefined) {
    if (!integer(payload.applicationAccountSlotLimit) || payload.applicationAccountSlotLimit < 0 || payload.applicationAccountSlotLimit > 1000) projectionError();
    output.applicationAccountSlotLimit = payload.applicationAccountSlotLimit;
  }
  const relay = projectAccountRelay(payload.accountRelay); if (relay !== undefined) output.accountRelay = relay;
  return output;
}

function projectMembers(payload) {
  assertForwardCompatObject(payload);
  if (payload.data_source !== undefined && payload.data_source !== 'real') projectionError();
  if (!Array.isArray(payload.members) || payload.members.length > 200) projectionError();
  const members = payload.members.map(member => {
    assertForwardCompatObject(member);
    if (!text(member.userId, 200) || !nullableText(member.email, 254)
      || !(member.displayName === null || text(member.displayName, 120, true))
      || !['owner', 'admin', 'member'].includes(member.role)
      || !['active', 'disabled'].includes(member.status) || !integer(member.revision) || member.revision < 0 || !date(member.joinedAt)) projectionError();
    return { userId: member.userId, email: member.email, displayName: member.displayName, role: member.role, status: member.status,
      revision: member.revision, joinedAt: new Date(member.joinedAt).toISOString() };
  });
  return { data_source: 'real', members };
}

function projectIdentities(payload) {
  assertForwardCompatObject(payload);
  if (payload.data_source !== undefined && payload.data_source !== 'real') projectionError();
  if (!Array.isArray(payload.identities) || payload.identities.length > 200 || !(payload.nextCursor === null || text(payload.nextCursor, 2048))) projectionError();
  const identities = payload.identities.map(item => {
    assertForwardCompatObject(item, { allowLegacySecretKeys: ['credential'] });
    if (!text(item.id, 200) || !text(item.userId, 200) || !text(item.displayName, 200, true) || !['active', 'provision_pending', 'suspended'].includes(item.desiredStatus)
      || !['active', 'provision_pending', 'suspended', 'unknown'].includes(item.appliedStatus ?? 'unknown')
      || !['active', 'provision_pending', 'suspended', 'unknown'].includes(item.observedStatus ?? 'unknown')
      || !['known', 'unknown'].includes(item.health ?? 'unknown') || !date(item.createdAt)
      || !(item.bindingRevision === undefined || item.bindingRevision === null || text(item.bindingRevision, 128))
      || !(item.configRevision === undefined || item.configRevision === null || integer(item.configRevision) || text(item.configRevision, 128))
      || !(item.lastObservedAt === undefined || item.lastObservedAt === null || date(item.lastObservedAt))
      || !(item.revision === undefined || (integer(item.revision) && item.revision >= 0))
      || !(item.updatedAt === undefined || item.updatedAt === null || date(item.updatedAt))) projectionError();
    if (item.credential !== undefined && item.credential !== null) {
      assertForwardCompatObject(item.credential);
      if (!integer(item.credential.version) || item.credential.version < 1
        || !text(item.credential.protocol, 64)
        || !text(item.credential.status, 64)
        || !nullableText(item.credential.fingerprint, 256)
        || typeof item.credential.delivered !== 'boolean') projectionError();
    }
    if (item.subscription !== undefined && item.subscription !== null) {
      assertForwardCompatObject(item.subscription);
      if (typeof item.subscription.active !== 'boolean'
        || !(item.subscription.expiresAt === null || date(item.subscription.expiresAt))) projectionError();
    }
    return { id: item.id, userId: item.userId, displayName: item.displayName, desiredStatus: item.desiredStatus,
      appliedStatus: item.appliedStatus ?? 'unknown', observedStatus: item.observedStatus ?? 'unknown', bindingRevision: item.bindingRevision ?? null,
      configRevision: item.configRevision ?? (integer(item.revision) ? item.revision : null), lastObservedAt: item.lastObservedAt ? new Date(item.lastObservedAt).toISOString() : null,
      health: item.health ?? 'unknown', createdAt: new Date(item.createdAt).toISOString() };
  });
  if (new Set(identities.map(item => item.id)).size !== identities.length) projectionError();
  return { data_source: 'real', identities, nextCursor: payload.nextCursor ?? null };
}

function projectTemplate(template) {
  if (template === null) return null;
  assertForwardCompatObject(template, { allowLegacySecretKeys: ['secret', 'password', 'token', 'credentials'] });
  const normalizedNotes = template.notes === null || template.notes === undefined ? '' : template.notes;
  if (!statusSet.has(template.status) || !adapterSet.has(template.adapter) || !integer(template.templateRevision) || template.templateRevision < 1 || !text(normalizedNotes, 6000, true)) projectionError();
  let detect = null;
  if (template.detect !== null && template.detect !== undefined) {
    assertForwardCompatObject(template.detect);
    if (!['executable', 'bundle', 'package'].includes(template.detect.kind) || !Array.isArray(template.detect.names) || template.detect.names.length > 32
      || !template.detect.names.every(value => text(value, 160) && !/[\r\n]/.test(value))) projectionError();
    detect = { kind: template.detect.kind, names: [...template.detect.names] };
  }
  let launch = null;
  if (template.launch !== null && template.launch !== undefined) {
    assertForwardCompatObject(template.launch);
    if (template.launch.kind !== 'exec' || !Array.isArray(template.launch.argv) || template.launch.argv.length < 1 || template.launch.argv.length > 64
      || !template.launch.argv.every(value => text(value, 200) && !/[\s\r\n]/.test(value))) projectionError();
    if (!object(template.launch.env)) projectionError();
    const safeEnv = {};
    for (const [key, value] of Object.entries(template.launch.env)) {
      if (!envKeys.has(key)) continue;
      if (!localPlaceholder.test(value)) projectionError();
      safeEnv[key] = value;
    }
    launch = { kind: 'exec', argv: [...template.launch.argv], env: safeEnv };
  }
  let account = null;
  if (template.account !== null && template.account !== undefined) {
    assertForwardCompatObject(template.account);
    if (!text(template.account.provider, 64) || !/^[a-z][a-z0-9._-]*$/.test(template.account.provider) || !accountModes.has(template.account.mode)
      || !rotations.has(template.account.rotation) || !restarts.has(template.account.restart)) projectionError();
    if (template.account.mode === 'none' && (template.account.rotation !== 'disabled' || template.account.restart !== 'none')) projectionError();
    account = { provider: template.account.provider, mode: template.account.mode, rotation: template.account.rotation, restart: template.account.restart };
  }
  if (template.packageName !== null && template.packageName !== undefined && (!text(template.packageName, 200) || /[\s/\\]/.test(template.packageName))) projectionError();
  if (template.openUri !== null && template.openUri !== undefined) { try { const uri = new URL(template.openUri); if (uri.protocol !== 'https:' || uri.username || uri.password || uri.search || uri.hash) projectionError(); } catch { projectionError(); } }
  if (template.verifiedAt !== null && template.verifiedAt !== undefined && !date(template.verifiedAt)) projectionError();
  if (template.verifiedClientVersion !== null && template.verifiedClientVersion !== undefined && !text(template.verifiedClientVersion, 80)) projectionError();
  if (template.status === 'verified' && (!template.verifiedAt || !template.verifiedClientVersion)) projectionError();
  return { status: template.status, adapter: template.adapter, templateRevision: template.templateRevision, detect, launch, account,
    packageName: template.packageName ?? null, openUri: template.openUri ?? null, verifiedAt: template.verifiedAt ? new Date(template.verifiedAt).toISOString() : null,
    verifiedClientVersion: template.verifiedClientVersion ?? null, notes: normalizedNotes };
}

function safeDownloadHref(raw) {
  if (raw === null || raw === undefined) return null;
  if (!text(raw, 1024)) projectionError();
  if (raw.startsWith('/downloads/')) {
    if (/[?#\s\\]|\.\./.test(raw)) projectionError();
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) projectionError();
    return parsed.toString();
  } catch {
    projectionError();
  }
}

function projectClientRelease(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!object(raw)) projectionError();
  for (const key of Object.keys(raw)) {
    if (secretKeyRe.test(key)) projectionError();
  }
  const minimumVersion = readOptText(raw.minimumVersion, 64);
  const updateUrl = safeDownloadHref(raw.updateUrl);
  let latest = null;
  if (raw.latest !== null && raw.latest !== undefined) {
    if (!object(raw.latest)) projectionError();
    for (const key of Object.keys(raw.latest)) {
      if (secretKeyRe.test(key)) projectionError();
    }
    const item = raw.latest;
    latest = {
      href: safeDownloadHref(item.href),
      filename: readOptText(item.filename, 256),
      version: readOptText(item.version, 64),
      channel: readOptText(item.channel, 32),
      arch: readOptText(item.arch, 32),
      commit: readOptText(item.commit, 64),
      buttonLabel: readOptText(item.buttonLabel, 64),
      bytes: item.bytes === null || item.bytes === undefined ? null : (integer(item.bytes) && item.bytes >= 0 ? item.bytes : projectionError()),
      sizeLabel: readOptText(item.sizeLabel, 64),
      sha256: item.sha256 === null || item.sha256 === undefined ? null : (/^[0-9a-f]{64}$/i.test(item.sha256) ? item.sha256.toLowerCase() : projectionError()),
      publishedAt: item.publishedAt === null || item.publishedAt === undefined ? null : (date(item.publishedAt) ? new Date(item.publishedAt).toISOString() : projectionError()),
    };
    if (item.archLabel !== undefined) latest.archLabel = readOptText(item.archLabel, 64);
    if (item.channelLabel !== undefined) latest.channelLabel = readOptText(item.channelLabel, 64);
    if (item.primary !== undefined) {
      if (item.primary !== null && typeof item.primary !== 'boolean') projectionError();
      latest.primary = item.primary;
    }
    if (item.keyId !== undefined) latest.keyId = readOptText(item.keyId, 80);
    if (item.ed25519Sig !== undefined) latest.ed25519Sig = readOptText(item.ed25519Sig, 256);
    if (item.runtimeAbiHash !== undefined) {
      latest.runtimeAbiHash = item.runtimeAbiHash === null
        ? null
        : (typeof item.runtimeAbiHash === 'string' && /^[0-9a-f]{64}$/i.test(item.runtimeAbiHash) ? item.runtimeAbiHash.toLowerCase() : projectionError());
    }
    if (item.hotPatch !== undefined) {
      latest.hotPatch = projectReleaseHotPatch(item.hotPatch);
    }
  }
  return { minimumVersion, updateUrl, latest };
}

function projectCatalog(payload) {
  assertForwardCompatObject(payload);
  const rawRevision = payload.catalogRevision;
  const catalogRevision = typeof rawRevision === 'string' && /^[1-9][0-9]{0,15}$/.test(rawRevision)
    ? Number(rawRevision)
    : rawRevision;
  if (payload.data_source !== 'real' || !integer(catalogRevision) || catalogRevision < 1 || !date(payload.generatedAt)
    || typeof payload.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(payload.checksum) || !platformSet.has(payload.platform)
    || !Array.isArray(payload.apps) || payload.apps.length > 200) projectionError();
  const apps = payload.apps.map(item => {
    assertForwardCompatObject(item);
    if (!text(item.appId, 64) || !/^[a-z0-9-]+$/.test(item.appId) || !text(item.name, 160) || !categories.has(item.category) || typeof item.featured !== 'boolean'
      || !object(item.logo) || !text(item.logo.assetId, 64) || !/^[a-z0-9-]+$/.test(item.logo.assetId) || !/^[0-9a-f]{64}$/.test(item.logo.sha256) || !logoMimes.has(item.logo.mime)
      || !object(item.platforms)) projectionError();
    try { const uri = new URL(item.officialUrl); if (uri.protocol !== 'https:' || uri.username || uri.password || uri.search || uri.hash) projectionError(); } catch { projectionError(); }
    const template = projectTemplate(item.platforms[payload.platform]);
    if (template === undefined) projectionError();
    return { appId: item.appId, name: item.name, category: item.category, featured: item.featured, officialUrl: item.officialUrl,
      logo: { assetId: item.logo.assetId, sha256: item.logo.sha256, mime: item.logo.mime }, platforms: { [payload.platform]: template } };
  });
  if (new Set(apps.map(item => item.id ?? item.appId)).size !== apps.length) projectionError();
  const clientRelease = projectClientRelease(payload.clientRelease);
  const output = { data_source: 'real', catalogRevision, generatedAt: new Date(payload.generatedAt).toISOString(), checksum: payload.checksum,
    platform: payload.platform, apps };
  if (clientRelease !== undefined) output.clientRelease = clientRelease;
  return output;
}

function projectExitContext(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  try {
    const normalized = normalizeExitGeoContext(raw);
    return {
      countryCode: normalized.countryCode,
      timezone: normalized.timezone,
      locale: normalized.locale,
      regionLabel: normalized.regionLabel,
    };
  } catch {
    projectionError();
  }
}

function projectOverviewTraffic(raw, customerRole) {
  if (raw === undefined) return undefined;
  assertForwardCompatObject(raw);
  if (!['known', 'unknown'].includes(raw.status)
    || !nullableBytes(raw.limitBytes)
    || !nullableBytes(raw.usedBytes)
    || !nullableBytes(raw.remainingBytes)
    || !['monthly', 'lifetime', null].includes(raw.period)
    || !(raw.resetAt === null || (text(raw.resetAt, 100) && date(raw.resetAt)))
    || !(raw.lastReportedAt === null || (text(raw.lastReportedAt, 100) && date(raw.lastReportedAt)))) {
    projectionError();
  }
  if (raw.status === 'unknown' && (raw.usedBytes !== null || raw.remainingBytes !== null)) projectionError();
  if (customerRole === 'member' && (raw.status !== 'unknown' || raw.limitBytes !== null || raw.usedBytes !== null || raw.remainingBytes !== null)) {
    projectionError();
  }
  return {
    status: raw.status,
    limitBytes: raw.limitBytes,
    usedBytes: raw.usedBytes,
    remainingBytes: raw.remainingBytes,
    period: raw.period,
    resetAt: raw.resetAt === null ? null : new Date(raw.resetAt).toISOString(),
    lastReportedAt: raw.lastReportedAt === null ? null : new Date(raw.lastReportedAt).toISOString(),
  };
}

const OVERVIEW_EXIT_TAINT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OVERVIEW_EXIT_TAINT_PROVIDERS = new Set(['google', 'openai', 'anthropic']);

function projectOverviewExitTaints(raw) {
  if (raw === undefined) return undefined;
  if (!object(raw)) projectionError();
  const entries = Object.entries(raw);
  if (entries.length > 128) projectionError();
  const out = {};
  for (const [k, v] of entries) {
    if (!OVERVIEW_EXIT_TAINT_UUID_RE.test(k) || !object(v)) projectionError();
    assertForwardCompatObject(v);
    if (!['clean', 'watch', 'tainted'].includes(v.aiTaintStatus)) projectionError();
    let providers = [];
    if (v.aiTaintProviders !== undefined && v.aiTaintProviders !== null) {
      if (!Array.isArray(v.aiTaintProviders) || v.aiTaintProviders.length > 8
        || !v.aiTaintProviders.every(p => typeof p === 'string' && OVERVIEW_EXIT_TAINT_PROVIDERS.has(p))) {
        projectionError();
      }
      providers = [...new Set(v.aiTaintProviders)];
    }
    if (v.aiTaintScore !== undefined && v.aiTaintScore !== null
      && (typeof v.aiTaintScore !== 'number' || !Number.isFinite(v.aiTaintScore) || v.aiTaintScore < 0 || v.aiTaintScore > 1_000_000)) {
      projectionError();
    }
    if (!optionalNullableDate(v.aiTaintCooldownUntil) || !optionalNullableDate(v.externalRiskCheckedAt)) {
      projectionError();
    }
    if (v.aiTaintSource !== undefined && v.aiTaintSource !== null && !text(v.aiTaintSource, 64)) {
      projectionError();
    }
    let appTosLocks;
    if (v.appTosLocks !== undefined && v.appTosLocks !== null) {
      if (!object(v.appTosLocks)) projectionError();
      const lockEntries = Object.entries(v.appTosLocks);
      if (lockEntries.length > 16) projectionError();
      appTosLocks = {};
      for (const [lockAppId, lockRaw] of lockEntries) {
        if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(lockAppId) || !object(lockRaw)) projectionError();
        assertForwardCompatObject(lockRaw);
        if (!['clean', 'quarantined', 'pending_review'].includes(lockRaw.status)) projectionError();
        if (lockRaw.actualEgressIp !== undefined && lockRaw.actualEgressIp !== null && !text(lockRaw.actualEgressIp, 64)) {
          projectionError();
        }
        if (!optionalNullableDate(lockRaw.lockedUntil)) projectionError();
        if (lockRaw.reason !== undefined && lockRaw.reason !== null && !text(lockRaw.reason, 160)) {
          projectionError();
        }
        appTosLocks[lockAppId.toLowerCase()] = {
          status: lockRaw.status,
          actualEgressIp: lockRaw.actualEgressIp ?? null,
          lockedUntil: lockRaw.lockedUntil ? new Date(lockRaw.lockedUntil).toISOString() : null,
          reason: lockRaw.reason ?? null,
        };
      }
    }
    out[k.toLowerCase()] = {
      aiTaintStatus: v.aiTaintStatus,
      aiTaintProviders: providers,
      aiTaintScore: v.aiTaintScore ?? null,
      aiTaintCooldownUntil: v.aiTaintCooldownUntil ? new Date(v.aiTaintCooldownUntil).toISOString() : null,
      aiTaintSource: v.aiTaintSource ?? null,
      externalRiskCheckedAt: v.externalRiskCheckedAt ? new Date(v.externalRiskCheckedAt).toISOString() : null,
      ...(appTosLocks ? { appTosLocks } : {}),
    };
  }
  return out;
}

function projectOverview(payload) {
  assertForwardCompatObject(payload);
  if (payload.data_source !== 'real' || !date(payload.generatedAt) || !object(payload.customer) || !text(payload.customer.id, 200)
    || !['personal', 'enterprise'].includes(payload.customer.type) || !['owner', 'admin', 'member'].includes(payload.customer.role)) projectionError();
  if (payload.activeEnvironmentMode !== undefined && payload.activeEnvironmentMode !== null
    && !['safe_tunnel', 'own_network'].includes(payload.activeEnvironmentMode)) projectionError();
  for (const key of ['subscription', 'devices', 'egress']) {
    if (!object(payload[key])) projectionError();
  }
  const status = new Set(['known', 'unknown', 'stale', 'unavailable']);
  if (!status.has(payload.subscription.status) || !status.has(payload.devices.status) || !status.has(payload.egress.status) || payload.egress.binding !== 'server') projectionError();
  const count = value => value === null || (integer(value) && value >= 0);
  const sub = payload.subscription, devices = payload.devices, egress = payload.egress;
  if (![sub.primaryIpQuota, sub.standbyIpQuota, devices.authorized, devices.online, devices.limit, egress.primaryAllocated, egress.standbyAllocated].every(count)
    || !(sub.expiresAt === null || date(sub.expiresAt)) || !integer(payload.identitiesTotal) || payload.identitiesTotal < 0
    || typeof payload.identitiesTruncated !== 'boolean' || !Array.isArray(payload.identities) || payload.identities.length > 64) projectionError();
  const identities = projectOverviewIdentities(payload.identities);
  if (identities.length > payload.identitiesTotal || payload.identitiesTruncated !== (payload.identitiesTotal > identities.length)) projectionError();
  const exitContext = projectExitContext(payload.exitContext);
  const traffic = projectOverviewTraffic(payload.traffic, payload.customer.role);
  const exitTaints = projectOverviewExitTaints(payload.exitTaints);
  const output = { data_source: 'real', generatedAt: new Date(payload.generatedAt).toISOString(), customer: { id: payload.customer.id, type: payload.customer.type, role: payload.customer.role },
    subscription: { status: sub.status, primaryIpQuota: sub.primaryIpQuota, standbyIpQuota: sub.standbyIpQuota, expiresAt: sub.expiresAt },
    devices: { status: devices.status, authorized: devices.authorized, online: devices.online, limit: devices.limit },
    egress: { status: egress.status, binding: 'server', primaryAllocated: egress.primaryAllocated, standbyAllocated: egress.standbyAllocated },
    identities, identitiesTotal: payload.identitiesTotal, identitiesTruncated: payload.identitiesTruncated };
  if (exitContext !== undefined) output.exitContext = exitContext;
  if (traffic !== undefined) output.traffic = traffic;
  if (payload.activeEnvironmentMode !== undefined) output.activeEnvironmentMode = payload.activeEnvironmentMode;
  if (exitTaints !== undefined) output.exitTaints = exitTaints;
  return output;
}
function projectOverviewIdentities(list) {
  return list.map(item => {
    assertForwardCompatObject(item);
    if (!text(item.id, 200) || !text(item.assignedUserId, 200) || !text(item.displayName, 200, true) || !['active', 'provision_pending', 'suspended'].includes(item.status) || !date(item.createdAt)) projectionError();
    return { id: item.id, assignedUserId: item.assignedUserId, displayName: item.displayName, status: item.status, createdAt: new Date(item.createdAt).toISOString() };
  });
}

export function projectClientRead(kind, payload) {
  switch (kind) {
    case 'me': return projectMe(payload);
    case 'entitlements': return projectEntitlements(payload);
    case 'members': return projectMembers(payload);
    case 'identities': return projectIdentities(payload);
    case 'catalog': return projectCatalog(payload);
    case 'relays': return projectRelayDirectory(payload);
    case 'overview': return projectOverview(payload);
    case 'marketingHub': return projectMarketingHub(payload);
    case 'devices':
      assertForwardCompatObject(payload); if (!Array.isArray(payload.devices) || payload.devices.length > 200) projectionError();
      return { devices: payload.devices.map(device => {
        assertForwardCompatObject(device);
        if (!text(device.id, 200) || !platformSet.has(device.platform) || !text(device.appVersion, 64) || !date(device.createdAt)
          || !(device.lastSeenAt === null || date(device.lastSeenAt)) || !(device.revokedAt === null || date(device.revokedAt))) projectionError();
        return { id: device.id, platform: device.platform, appVersion: device.appVersion, status: device.revokedAt === null ? 'active' : 'revoked',
          createdAt: new Date(device.createdAt).toISOString(), lastHeartbeatAt: device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : null };
      }) };
    case 'tunnelStatus': {
      assertForwardCompatObject(payload);
      const health = payload.health ?? 'unknown';
      const revoked = payload.revoked ?? false;
      if (!['unknown', 'stopped', 'starting', 'running', 'degraded', 'revoked'].includes(payload.status) || !['unknown', 'active', 'stopped', 'degraded'].includes(payload.desired) || !['unknown', 'active', 'stopped', 'degraded'].includes(payload.applied) || !['unknown', 'active', 'stopped', 'degraded'].includes(payload.observed) || !['known', 'unknown', 'degraded'].includes(health) || !(payload.observedAt === null || payload.observedAt === undefined || date(payload.observedAt)) || !(payload.configRevision === null || payload.configRevision === undefined || integer(payload.configRevision) || text(payload.configRevision, 128)) || !(payload.bindingRevision === null || payload.bindingRevision === undefined || text(payload.bindingRevision, 128)) || typeof revoked !== 'boolean') projectionError();
      const exitContext = projectExitContext(payload.exitContext);
      const output = { status: payload.status, desired: payload.desired, applied: payload.applied, observed: payload.observed, observedAt: payload.observedAt ? new Date(payload.observedAt).toISOString() : null, configRevision: payload.configRevision ?? null, bindingRevision: payload.bindingRevision ?? null, health, revoked, device: null };
      if (exitContext !== undefined) output.exitContext = exitContext;
      return output;
    }
    default: throw fail('INVALID_RESPONSE', '服务返回的数据格式无效。');
  }
}

export function projectAuthSnapshot(value) {
  if (!object(value) || !['authenticated', 'signed_out'].includes(value.status) || !platformSet.has(value.platform)) projectionError();
  const output = { status: value.status, platform: value.platform, device: null };
  if (value.device !== null) {
    assertForwardCompatObject(value.device);
    if (!text(value.device.id, 200) || !platformSet.has(value.device.platform) || !text(value.device.appVersion, 64) || value.device.status !== 'active' || !date(value.device.createdAt)) projectionError();
    output.device = { id: value.device.id, platform: value.device.platform, appVersion: value.device.appVersion, status: value.device.status, createdAt: new Date(value.device.createdAt).toISOString() };
  }
  if (value.status === 'authenticated' && value.accessExpiresAt !== undefined && !date(value.accessExpiresAt)) projectionError();
  if (value.status === 'authenticated' && value.accessExpiresAt !== undefined) output.accessExpiresAt = new Date(value.accessExpiresAt).toISOString();
  return output;
}

const ticketStatuses = new Set(['submitted', 'acknowledged', 'investigating', 'waiting_user', 'awaiting_ops', 'awaiting_production', 'resolved', 'closed', 'reopened']);
const ticketCategories = new Set(['connection', 'exit_ip', 'workbench_app', 'account_billing', 'other']);
const ticketPriorities = new Set(['normal', 'high', 'urgent']);
const ticketAuthorRoles = new Set(['customer', 'ops', 'system']);

export function projectTelemetrySyncResult(payload) {
  assertForwardCompatObject(payload);
  const acceptedLatencySamples = payload.acceptedLatencySamples === undefined ? 0 : payload.acceptedLatencySamples;
  if (!integer(payload.acceptedBuckets) || payload.acceptedBuckets < 0
    || !integer(payload.acceptedEvents) || payload.acceptedEvents < 0
    || !integer(acceptedLatencySamples) || acceptedLatencySamples < 0
    || !date(payload.syncedAt)) {
    projectionError();
  }
  return {
    acceptedBuckets: payload.acceptedBuckets,
    acceptedEvents: payload.acceptedEvents,
    acceptedLatencySamples,
    syncedAt: new Date(payload.syncedAt).toISOString(),
  };
}

function projectTicketRow(item) {
  assertForwardCompatObject(item);
  if (!text(item.ticketId, 64) || !text(item.subject, 200)
    || !ticketCategories.has(item.category)
    || !(item.priority === undefined || ticketPriorities.has(item.priority))
    || !ticketStatuses.has(item.status)
    || !(item.incidentId === undefined || item.incidentId === null || text(item.incidentId, 128))
    || !(item.deviceId === undefined || item.deviceId === null || text(item.deviceId, 200))
    || !(item.userReportId === undefined || item.userReportId === null || text(item.userReportId, 128))
    || !(item.unreadByCustomer === undefined || typeof item.unreadByCustomer === 'boolean')
    || !(item.lastMessageAt === undefined || item.lastMessageAt === null || date(item.lastMessageAt))
    || !(item.customerConfirmedAt === undefined || item.customerConfirmedAt === null || date(item.customerConfirmedAt))
    || !(item.satisfactionRating === undefined || item.satisfactionRating === null || (integer(item.satisfactionRating) && item.satisfactionRating >= 1 && item.satisfactionRating <= 5))
    || !(item.satisfactionComment === undefined || item.satisfactionComment === null || text(item.satisfactionComment, 500, true))
    || !date(item.createdAt) || !date(item.updatedAt)) {
    projectionError();
  }
  return {
    ticketId: item.ticketId,
    subject: item.subject,
    category: item.category,
    priority: item.priority ?? 'normal',
    status: item.status,
    incidentId: item.incidentId ?? null,
    deviceId: item.deviceId ?? null,
    userReportId: item.userReportId ?? null,
    unreadByCustomer: Boolean(item.unreadByCustomer),
    lastMessageAt: item.lastMessageAt ? new Date(item.lastMessageAt).toISOString() : null,
    customerConfirmedAt: item.customerConfirmedAt ? new Date(item.customerConfirmedAt).toISOString() : null,
    satisfactionRating: item.satisfactionRating ?? null,
    satisfactionComment: item.satisfactionComment ?? null,
    createdAt: new Date(item.createdAt).toISOString(),
    updatedAt: new Date(item.updatedAt).toISOString(),
  };
}

function projectTicketMessage(msg) {
  assertForwardCompatObject(msg);
  if (!text(msg.messageId, 128) || !ticketAuthorRoles.has(msg.authorRole)
    || !(msg.authorName === undefined || msg.authorName === null || text(msg.authorName, 120, true))
    || !text(msg.body, 8000, true) || !date(msg.createdAt)) {
    projectionError();
  }
  return {
    messageId: msg.messageId,
    authorRole: msg.authorRole,
    authorName: msg.authorName ?? null,
    body: msg.body,
    createdAt: new Date(msg.createdAt).toISOString(),
  };
}

export function projectTicketList(payload) {
  assertForwardCompatObject(payload);
  if ((payload.data_source !== undefined && payload.data_source !== 'real')
    || !Array.isArray(payload.tickets) || payload.tickets.length > 100
    || !(payload.nextCursor === undefined || payload.nextCursor === null || (text(payload.nextCursor, 512) && !/[\r\n\t]/.test(payload.nextCursor)))) {
    projectionError();
  }
  return {
    data_source: 'real',
    tickets: payload.tickets.map(projectTicketRow),
    nextCursor: payload.nextCursor ?? null,
  };
}

export function projectTicketDetail(payload) {
  assertForwardCompatObject(payload);
  if ((payload.data_source !== undefined && payload.data_source !== 'real')
    || !Array.isArray(payload.messages) || payload.messages.length > 500) {
    projectionError();
  }
  let diagnosticSnapshot = null;
  if (payload.diagnosticSnapshot !== null && payload.diagnosticSnapshot !== undefined) {
    const snap = payload.diagnosticSnapshot;
    assertForwardCompatObject(snap);
    if (!nullableText(snap.appVersion ?? null, 64)
      || (snap.platform !== undefined && snap.platform !== null && !platformSet.has(snap.platform))
      || (snap.environmentMode !== undefined && snap.environmentMode !== null && !['safe_tunnel', 'own_network'].includes(snap.environmentMode))
      || (snap.proxyState !== undefined && snap.proxyState !== null && !text(snap.proxyState, 32))
      || (snap.recentErrorCodes !== undefined && (!Array.isArray(snap.recentErrorCodes) || snap.recentErrorCodes.some(c => !text(c, 64))))
      || (snap.recentRequestIds !== undefined && (!Array.isArray(snap.recentRequestIds) || snap.recentRequestIds.some(r => !text(r, 128))))) {
      projectionError();
    }
    diagnosticSnapshot = {
      appVersion: snap.appVersion ?? null,
      platform: snap.platform ?? null,
      environmentMode: snap.environmentMode ?? null,
      proxyState: snap.proxyState ?? null,
      recentErrorCodes: Array.isArray(snap.recentErrorCodes) ? [...snap.recentErrorCodes] : [],
      recentRequestIds: Array.isArray(snap.recentRequestIds) ? [...snap.recentRequestIds] : [],
    };
  }
  return {
    data_source: 'real',
    ticket: projectTicketRow(payload.ticket),
    diagnosticSnapshot,
    messages: payload.messages.map(projectTicketMessage),
  };
}

export function projectTicketMutation(payload) {
  assertForwardCompatObject(payload);
  return {
    ticket: projectTicketRow(payload.ticket),
    message: payload.message ? projectTicketMessage(payload.message) : null,
  };
}

const notificationCategories = new Set([
  'exit_ip', 'subscription', 'quota_expiry', 'device_security',
  'ticket', 'enterprise', 'system_announcement',
]);
const notificationSeverities = new Set(['info', 'warning', 'critical']);
const notificationIdRe = /^ntf_[0-9a-f]{32}$/;
const secretKeyRe = /secret|token|password|api.?key|cookie|credential|private.?key|vless/i;

function projectNotificationMeta(meta) {
  if (meta === undefined || meta === null) return {};
  if (!object(meta)) projectionError();
  const out = {};
  const entries = Object.entries(meta);
  if (entries.length > 32) projectionError();
  for (const [k, v] of entries) {
    if (!text(k, 64) || secretKeyRe.test(k)) continue;
    if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      out[k] = v;
    } else if (typeof v === 'string' && text(v, 512, true) && !/(?:nda_|ndr_|pah_|Bearer\s)/i.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

function projectNotificationItem(item) {
  assertForwardCompatObject(item);
  if (!text(item.notificationId, 64) || !notificationIdRe.test(item.notificationId)
    || !notificationCategories.has(item.category)
    || !text(item.eventType, 64)
    || !notificationSeverities.has(item.severity)
    || !text(item.title, 160)
    || !text(item.body, 2000)
    || typeof item.read !== 'boolean'
    || !(item.readAt === null || item.readAt === undefined || date(item.readAt))
    || !date(item.createdAt)) {
    projectionError();
  }
  return {
    notificationId: item.notificationId,
    category: item.category,
    eventType: item.eventType,
    severity: item.severity,
    title: item.title,
    body: item.body,
    meta: projectNotificationMeta(item.meta),
    read: item.read,
    readAt: item.readAt ? new Date(item.readAt).toISOString() : null,
    createdAt: new Date(item.createdAt).toISOString(),
  };
}

export function projectNotificationsList(payload) {
  assertForwardCompatObject(payload);
  const unreadTicketCount = payload.unreadTicketCount === undefined ? 0 : payload.unreadTicketCount;
  if ((payload.data_source !== undefined && payload.data_source !== 'real')
    || !integer(payload.unreadCount) || payload.unreadCount < 0
    || !integer(unreadTicketCount) || unreadTicketCount < 0
    || !Array.isArray(payload.items) || payload.items.length > 100
    || !(payload.nextCursor === undefined || payload.nextCursor === null || text(payload.nextCursor, 512))) {
    projectionError();
  }
  return {
    data_source: 'real',
    unreadCount: payload.unreadCount,
    unreadTicketCount,
    items: payload.items.map(projectNotificationItem),
    nextCursor: payload.nextCursor ?? null,
  };
}

export function projectNotificationReadResult(payload) {
  assertForwardCompatObject(payload);
  if (payload.ok !== true || !integer(payload.unreadCount) || payload.unreadCount < 0
    || (payload.markedCount !== undefined && (!integer(payload.markedCount) || payload.markedCount < 0))) {
    projectionError();
  }
  return {
    ok: true,
    unreadCount: payload.unreadCount,
    ...(payload.markedCount !== undefined ? { markedCount: payload.markedCount } : {}),
  };
}

export function projectNotificationPreferences(payload) {
  assertForwardCompatObject(payload);
  if ((payload.data_source !== undefined && payload.data_source !== 'real')
    || !object(payload.preferences)
    || !Array.isArray(payload.lockedCategories) || payload.lockedCategories.length > 16) {
    projectionError();
  }
  const prefs = payload.preferences;
  assertForwardCompatObject(prefs);
  if (typeof prefs.emailTicketUpdates !== 'boolean'
    || typeof prefs.emailSubscriptionNotices !== 'boolean'
    || typeof prefs.emailQuotaWarnings !== 'boolean'
    || typeof prefs.emailEnterpriseNotices !== 'boolean') {
    projectionError();
  }
  const locked = payload.lockedCategories.map(cat => {
    if (!text(cat, 64) || !/^[a-z][a-z0-9_]{0,63}$/.test(cat)) projectionError();
    return cat;
  });
  return {
    data_source: 'real',
    preferences: {
      emailTicketUpdates: prefs.emailTicketUpdates,
      emailSubscriptionNotices: prefs.emailSubscriptionNotices,
      emailQuotaWarnings: prefs.emailQuotaWarnings,
      emailEnterpriseNotices: prefs.emailEnterpriseNotices,
    },
    lockedCategories: [...new Set(locked)],
  };
}

export function projectPublicSiteConfig(payload) {
  if (!object(payload)) projectionError();
  for (const key of Object.keys(payload)) {
    if (secretKeyRe.test(key)) projectionError();
  }
  if (payload.data_source !== undefined && payload.data_source !== 'real') projectionError();
  const rawSite = object(payload.site) ? payload.site : {};
  const site = {
    brand: readOptText(rawSite.brand, 120),
    announcement: readOptText(rawSite.announcement, 2000),
    maintenance: readOptText(rawSite.maintenance, 2000),
    supportEmail: readOptText(rawSite.supportEmail, 254),
  };
  const rawReleases = object(payload.releases) ? payload.releases : {};
  const minimumVersion = readOptText(rawReleases.minimumVersion, 64);
  const updatedAt = rawReleases.updatedAt === null || rawReleases.updatedAt === undefined
    ? null
    : (date(rawReleases.updatedAt) ? new Date(rawReleases.updatedAt).toISOString() : projectionError());
  const rawPlatforms = Array.isArray(rawReleases.platforms) ? rawReleases.platforms : [];
  if (rawPlatforms.length > 16) projectionError();
  const platforms = rawPlatforms.map(entry => {
    if (!object(entry) || !platformSet.has(entry.platform)) projectionError();
    let release = null;
    if (entry.release !== null && entry.release !== undefined) {
      if (!object(entry.release)) projectionError();
      const item = entry.release;
      for (const k of Object.keys(item)) {
        if (secretKeyRe.test(k)) projectionError();
      }
      release = {
        href: safeDownloadHref(item.href),
        filename: readOptText(item.filename, 256),
        version: readOptText(item.version, 64),
        channel: readOptText(item.channel, 32),
        arch: readOptText(item.arch, 32),
        commit: readOptText(item.commit, 64),
        buttonLabel: readOptText(item.buttonLabel, 64),
        bytes: item.bytes === null || item.bytes === undefined ? null : (integer(item.bytes) && item.bytes >= 0 ? item.bytes : projectionError()),
        sizeLabel: readOptText(item.sizeLabel, 64),
        sha256: item.sha256 === null || item.sha256 === undefined ? null : (/^[0-9a-f]{64}$/i.test(item.sha256) ? item.sha256.toLowerCase() : projectionError()),
        publishedAt: item.publishedAt === null || item.publishedAt === undefined ? null : (date(item.publishedAt) ? new Date(item.publishedAt).toISOString() : projectionError()),
      };
      if (item.keyId !== undefined) {
        release.keyId = readOptText(item.keyId, 80);
      }
      if (item.ed25519Sig !== undefined) {
        release.ed25519Sig = readOptText(item.ed25519Sig, 256);
      }
      if (item.hotPatch !== undefined) {
        release.hotPatch = projectReleaseHotPatch(item.hotPatch);
      }
    }
    return {
      platform: entry.platform,
      name: readOptText(entry.name, 80) || entry.platform,
      available: Boolean(entry.available),
      status: readOptText(entry.status, 120),
      release,
    };
  });
  return {
    data_source: 'real',
    site,
    releases: {
      minimumVersion,
      updatedAt,
      platforms,
    },
  };
}

const marketingForbiddenKeyRe = /token|secret|cookie|password/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;

function assertNoMarketingSecrets(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoMarketingSecrets(item, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (marketingForbiddenKeyRe.test(k)) projectionError();
    assertNoMarketingSecrets(v, depth + 1);
  }
}

function sanitizeMarketingHttpsUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!text(raw, 2048)) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeMarketingQrUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.length <= 262144 && SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.length <= 2048 && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return sanitizeMarketingHttpsUrl(trimmed);
}

/**
 * Defensive renderer projection for `/api/v1/client/marketing-hub` (§52.2 item 5).
 * Rejects unauthorized secret/token/cookie/password keys while ignoring unknown
 * forward-compatible fields and validating image/join URLs.
 */
export function projectMarketingHub(payload) {
  if (!object(payload) || (payload.data_source !== undefined && payload.data_source !== 'real')) {
    projectionError();
  }
  assertNoMarketingSecrets(payload);

  const optTextOrNull = (val, max = 256) => {
    if (val === undefined || val === null) return null;
    if (!text(val, max, true)) projectionError();
    const trimmed = val.trim();
    return trimmed || null;
  };
  const nonNegIntOrZero = val => {
    if (val === undefined || val === null) return 0;
    if (!integer(val) || val < 0) projectionError();
    return val;
  };
  const nonNegNumOrZero = val => {
    if (val === undefined || val === null) return 0;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) projectionError();
    return val;
  };
  const optNullableNonNegNum = val => {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) projectionError();
    return val;
  };

  let referralCode = '';
  if (payload.referralCode !== undefined && payload.referralCode !== null) {
    if (!text(payload.referralCode, 64, true)) projectionError();
    referralCode = payload.referralCode.trim();
  }
  const pendingRewardDays = nonNegNumOrZero(payload.pendingRewardDays);

  let referralConfig = {
    enabled: false,
    friendDiscountPercent: 0,
    inviterRewardDays: 0,
    inviterRewardTrafficGib: 0,
  };
  if (payload.referralConfig !== undefined && payload.referralConfig !== null) {
    if (!object(payload.referralConfig)) projectionError();
    const rc = payload.referralConfig;
    if (rc.enabled !== undefined && typeof rc.enabled !== 'boolean') projectionError();
    const pct = rc.friendDiscountPercent === undefined || rc.friendDiscountPercent === null
      ? 0
      : (integer(rc.friendDiscountPercent) && rc.friendDiscountPercent >= 0 && rc.friendDiscountPercent <= 99
        ? rc.friendDiscountPercent
        : projectionError());
    referralConfig = {
      enabled: Boolean(rc.enabled),
      friendDiscountPercent: pct,
      inviterRewardDays: nonNegIntOrZero(rc.inviterRewardDays),
      inviterRewardTrafficGib: nonNegNumOrZero(rc.inviterRewardTrafficGib),
    };
  }

  let stats = {
    totalInvited: 0,
    pendingCount: 0,
    rewardedCount: 0,
    totalRewardedDays: 0,
    totalRewardedBytes: 0,
  };
  if (payload.stats !== undefined && payload.stats !== null) {
    if (!object(payload.stats)) projectionError();
    const st = payload.stats;
    stats = {
      totalInvited: nonNegIntOrZero(st.totalInvited),
      pendingCount: nonNegIntOrZero(st.pendingCount),
      rewardedCount: nonNegIntOrZero(st.rewardedCount),
      totalRewardedDays: nonNegNumOrZero(st.totalRewardedDays),
      totalRewardedBytes: nonNegNumOrZero(st.totalRewardedBytes),
    };
  }

  let bountyCampaigns = [];
  if (payload.bountyCampaigns !== undefined && payload.bountyCampaigns !== null) {
    if (!Array.isArray(payload.bountyCampaigns) || payload.bountyCampaigns.length > 32) projectionError();
    bountyCampaigns = payload.bountyCampaigns.map(camp => {
      if (!object(camp) || !text(camp.id, 128) || !text(camp.title, 200) || !text(camp.status, 32) || !text(camp.rewardKind, 64)) {
        projectionError();
      }
      if (!Array.isArray(camp.allowedPlatforms) || camp.allowedPlatforms.length > 32
        || !camp.allowedPlatforms.every(p => text(p, 64))) {
        projectionError();
      }
      if (camp.eligibleForCustomer !== undefined && typeof camp.eligibleForCustomer !== 'boolean') {
        projectionError();
      }
      return {
        id: camp.id.trim(),
        slug: optTextOrNull(camp.slug, 128) || '',
        title: camp.title.trim(),
        status: camp.status.trim(),
        allowedPlatforms: camp.allowedPlatforms.map(p => p.trim()),
        approvalMode: optTextOrNull(camp.approvalMode, 32) || 'manual',
        rewardKind: camp.rewardKind.trim(),
        rewardPlanCode: optTextOrNull(camp.rewardPlanCode, 64),
        rewardPlanDisplayName: optTextOrNull(camp.rewardPlanDisplayName, 120),
        rewardDays: optNullableNonNegNum(camp.rewardDays),
        rewardTrafficGib: optNullableNonNegNum(camp.rewardTrafficGib),
        rewardTrafficValidDays: optNullableNonNegNum(camp.rewardTrafficValidDays),
        maxClaimsPerCustomer: nonNegIntOrZero(camp.maxClaimsPerCustomer),
        utmCampaign: optTextOrNull(camp.utmCampaign, 128) || '',
        myUsedClaims: nonNegIntOrZero(camp.myUsedClaims),
        eligibleForCustomer: camp.eligibleForCustomer !== false,
      };
    });
  }

  let qqGroup = null;
  let wechatGroup = null;
  if (payload.communities !== undefined && payload.communities !== null) {
    if (!object(payload.communities)) projectionError();
    const rawQq = payload.communities.qqGroup;
    if (rawQq !== undefined && rawQq !== null) {
      if (!object(rawQq)) projectionError();
      if (rawQq.enabled !== undefined && typeof rawQq.enabled !== 'boolean') projectionError();
      qqGroup = {
        enabled: Boolean(rawQq.enabled),
        groupName: optTextOrNull(rawQq.groupName, 120),
        groupNumber: optTextOrNull(rawQq.groupNumber, 64),
        joinUrl: sanitizeMarketingHttpsUrl(rawQq.joinUrl),
        qrImageUrl: sanitizeMarketingQrUrl(rawQq.qrImageUrl),
        verifyTip: optTextOrNull(rawQq.verifyTip, 256),
        perkTitle: optTextOrNull(rawQq.perkTitle, 120),
        perkPromoCode: optTextOrNull(rawQq.perkPromoCode, 64),
      };
    }
    const rawWx = payload.communities.wechatGroup;
    if (rawWx !== undefined && rawWx !== null) {
      if (!object(rawWx)) projectionError();
      if (rawWx.enabled !== undefined && typeof rawWx.enabled !== 'boolean') projectionError();
      wechatGroup = {
        enabled: Boolean(rawWx.enabled),
        groupName: optTextOrNull(rawWx.groupName, 120),
        qrImageUrl: sanitizeMarketingQrUrl(rawWx.qrImageUrl),
        fallbackId: optTextOrNull(rawWx.fallbackId, 64),
        qrExpiresNote: optTextOrNull(rawWx.qrExpiresNote, 200),
      };
    }
  }

  return {
    data_source: 'real',
    referralCode,
    pendingRewardDays,
    referralConfig,
    stats,
    bountyCampaigns,
    communities: {
      qqGroup,
      wechatGroup,
    },
  };
}

export const ALLOWED_PROXY_EXIT_CATEGORIES = Object.freeze([
  'PROXY_DNS_ERROR', 'PROXY_WINTUN_ERROR', 'PROXY_ACCESS_DENIED', 'PROXY_ROUTE_ERROR',
  'PROXY_PORT_IN_USE', 'PROXY_CONFIG_INVALID', 'PROXY_SPAWN_ERROR', 'PROXY_LISTEN_TIMEOUT',
  'PROXY_FRONTEND_EXITED', 'PROXY_BACKEND_EXITED',
]);
const ALLOWED_PROXY_EXIT_CATEGORY_SET = new Set(ALLOWED_PROXY_EXIT_CATEGORIES);

export function projectProxyStatus(value) {
  if (!value || typeof value !== 'object' || !['stopped', 'starting', 'running', 'reloading', 'stopping', 'failed'].includes(value.state)) {
    throw fail('PROXY_CONTROL_FAILED', '本地代理状态无效。');
  }
  const projectedState = value.state === 'reloading' ? 'starting' : value.state;
  const lastExitCategory = typeof value.lastExitCategory === 'string' && ALLOWED_PROXY_EXIT_CATEGORY_SET.has(value.lastExitCategory)
    ? value.lastExitCategory
    : null;
  const localConflictHint = value.localConflictHint && typeof value.localConflictHint === 'object'
    && value.localConflictHint.code === 'THIRD_PARTY_TUN_HIJACK'
    ? {
        code: 'THIRD_PARTY_TUN_HIJACK',
        clientToOriginMs: typeof value.localConflictHint.clientToOriginMs === 'number' && Number.isFinite(value.localConflictHint.clientToOriginMs)
          ? Math.max(0, Math.min(1000, Math.round(value.localConflictHint.clientToOriginMs)))
          : 0,
      }
    : null;
  const ispDpiResetDetected = projectedState === 'running' && value.ispDpiResetDetected === true;
  const lastErrorCode = ispDpiResetDetected && value.lastErrorCode === 'ISP_TLS_HANDSHAKE_RESET'
    ? 'ISP_TLS_HANDSHAKE_RESET'
    : null;
  const rawSysProxy = value.systemProxyConflict && typeof value.systemProxyConflict === 'object' && value.systemProxyConflict.detected === true
    ? value.systemProxyConflict
    : null;
  const systemProxyConflict = rawSysProxy
    ? {
        detected: true,
        code: 'SYSTEM_PROXY_CONFLICT_DETECTED',
        endpoint: typeof rawSysProxy.endpoint === 'string' && /^(?:127\.0\.0\.1|external):\d{1,5}$/.test(rawSysProxy.endpoint.trim())
          ? rawSysProxy.endpoint.trim()
          : null,
        suspectedClash: Boolean(rawSysProxy.suspectedClash),
      }
    : null;
  return {
    state: projectedState,
    host: value.host === '127.0.0.1' ? value.host : '127.0.0.1',
    port: value.port === 17899 ? 17899 : 17899,
    lastExit: typeof value.lastExit === 'string' && /^[a-z0-9:_-]{1,64}$/i.test(value.lastExit) ? value.lastExit : null,
    ...(lastExitCategory ? { lastExitCategory } : {}),
    ...(localConflictHint ? { localConflictHint } : {}),
    ...(ispDpiResetDetected ? { ispDpiResetDetected: true } : {}),
    ...(lastErrorCode ? { lastErrorCode } : {}),
    ...(systemProxyConflict ? { systemProxyConflict } : {}),
  };
}
