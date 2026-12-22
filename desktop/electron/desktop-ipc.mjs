import { projectProxyStatus } from './client-projection.mjs';
import {
  projectAuthSnapshot,
  projectClientRead,
  projectTelemetrySyncResult,
  projectTicketList,
  projectTicketDetail,
  projectTicketMutation,
  projectNotificationsList,
  projectNotificationReadResult,
  projectNotificationPreferences,
  projectPublicSiteConfig,
} from './client-projection.mjs';
import { sanitizeRevokeDetails } from './control-client.mjs';
import { ALLOWED_BROWSER_APP_IDS } from './isolated-browser.mjs';
import { ENVIRONMENT_MODES } from './environment-mode.mjs';

export const DESKTOP_CHANNEL = 'noya:desktop';
const MAX_BATCH_ACCOUNT_IDS = 256;
const operations = new Set([
  'auth.status', 'auth.login', 'auth.cancel', 'auth.logout',
  'read',
  'proxy.status', 'proxy.start', 'proxy.stop', 'proxy.environment', 'proxy.mode.set',
  'agent.adapters', 'agent.list', 'agent.inspect', 'agent.create', 'agent.ensure', 'agent.start', 'agent.stop', 'agent.remove', 'agent.closeApp', 'agent.isRunning',
  'agent.pathsList', 'agent.pathPick', 'agent.pathSet', 'agent.pathClear',
  'floatingCard.status', 'floatingCard.toggle', 'floatingCard.refresh', 'floatingCard.focusMain',
  'accounts.list', 'accounts.importLocal', 'accounts.add', 'accounts.switch', 'accounts.refreshQuota', 'accounts.openVerification', 'accounts.completeVerification', 'accounts.remove', 'accounts.recycleList', 'accounts.recycleRestore', 'accounts.recyclePurge', 'accounts.detectAll',
  'accounts.oauthStart', 'accounts.oauthStatus', 'accounts.oauthCopyUrl', 'accounts.oauthCaptureNow', 'accounts.oauthFocusWindow', 'accounts.oauthSubmitCallback', 'accounts.oauthCancel',
  'accounts.importToken', 'accounts.importJson', 'accounts.exportJson',
  'accounts.updateMeta', 'accounts.batchRemove',
  'accounts.groupsList', 'accounts.groupsSave', 'accounts.groupsRemove', 'accounts.groupsAssign',
  'accounts.usageScan', 'accounts.usageSetDir',
  'accounts.wakeupList', 'accounts.wakeupSave', 'accounts.wakeupToggle', 'accounts.wakeupRemove', 'accounts.wakeupRunNow',
  'accounts.settingsGet', 'accounts.settingsUpdate',
  'accounts.setExitBinding', 'accounts.exitPoolStatus',
  'accounts.totpCompute', 'accounts.totpList', 'accounts.totpSave', 'accounts.totpRemove', 'accounts.totpImport', 'accounts.totpExport', 'accounts.totpMigrationPayload',
  'telemetry.status', 'telemetry.sync',
  'tickets.list', 'tickets.create', 'tickets.detail', 'tickets.reply',
  'notifications.list', 'notifications.markRead', 'notifications.markAllRead',
  'notifications.preferencesGet', 'notifications.preferencesUpdate',
  'site.publicConfig', 'site.openDownload',
  'portal.open',
  'browser.open', 'browser.list', 'browser.close',
]);
export const DESKTOP_OPERATIONS = Object.freeze([...operations]);
const NOTIFICATION_CATEGORIES = new Set([
  'exit_ip', 'subscription', 'quota_expiry', 'device_security',
  'ticket', 'enterprise', 'system_announcement',
]);
const NOTIFICATION_PREF_KEYS = [
  'emailTicketUpdates', 'emailSubscriptionNotices', 'emailQuotaWarnings', 'emailEnterpriseNotices',
];
export const ALLOWED_PORTAL_TARGETS = Object.freeze({
  recharge: '/console?tab=orders',
  pricing: '/pricing',
  console: '/console',
  register: '/register',
  renew: '/console?tab=orders&focus=plans',
  topup: '/console?tab=orders&focus=traffic_topup',
  community: '/console?tab=community',
  socialBounty: '/console?tab=community#console-social-bounty-card',
});
const kinds = new Set(['me', 'entitlements', 'members', 'identities', 'overview', 'marketingHub', 'catalog', 'relays', 'devices', 'tunnelStatus']);
export const DESKTOP_READ_KINDS = Object.freeze([...kinds]);
const browserAppSet = new Set(ALLOWED_BROWSER_APP_IDS);
const droppedWorkbenchAppIds = new Set(['trae', 'traework', 'trae-cn', 'traework-cn', 'codebuddy', 'codebuddy-cn', 'qoder', 'zed', 'zcode']);
const safeAppId = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value) && !droppedWorkbenchAppIds.has(value);
const safeRequestId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
const safeError = (code, message, status = 0, requestId = null, details = null) => {
  const safeDetails = sanitizeRevokeDetails(details);
  return { ok: false, error: { code, message, ...(status ? { status } : {}), request_id: safeRequestId(requestId), ...(safeDetails ? { details: safeDetails } : {}) } };
};
const fail = (code, message, status = 0) => Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
function desktopDocumentUrl(url) {
  url.hash = '';
  // Chromium uppercases the drive letter when the portable launcher extracts to Windows TEMP.
  return process.platform === 'win32'
    ? url.href.replace(/^file:\/\/\/([a-z]):\//, (_prefix, drive) => `file:///${drive.toUpperCase()}:/`)
    : url.href;
}

export function matchesDesktopUrl(raw, expected) {
  try {
    const actual = new URL(raw), target = new URL(expected);
    if (!['file:', 'https:', 'http:'].includes(actual.protocol) || actual.username || actual.password) return false;
    const documentUrl = desktopDocumentUrl(actual);
    return !documentUrl.includes('?') && documentUrl === desktopDocumentUrl(target);
  } catch { return false; }
}
const senderMatches = (raw, expected) => Array.isArray(expected) ? expected.some(item => matchesDesktopUrl(raw, item)) : matchesDesktopUrl(raw, expected);
function validRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.operation !== 'string' || !operations.has(value.operation)) throw fail('IPC_MESSAGE_INVALID', '桌面请求无效。');
  const allowed = value.operation === 'read' ? ['operation', 'kind', 'args']
    : value.operation === 'proxy.mode.set' ? ['operation', 'mode']
    : value.operation === 'agent.inspect' || value.operation === 'agent.closeApp' || value.operation === 'agent.isRunning' || value.operation === 'agent.pathPick' || value.operation === 'agent.pathClear' ? ['operation', 'appId']
    : value.operation === 'agent.pathSet' ? ['operation', 'appId', 'filePath']
    : value.operation === 'agent.pathsList' || value.operation === 'floatingCard.status' || value.operation === 'floatingCard.refresh' || value.operation === 'floatingCard.focusMain' ? ['operation']
    : value.operation === 'floatingCard.toggle' ? ['operation', 'visible']
    : value.operation === 'agent.start' ? ['operation', 'instanceId', 'accountId']
    : value.operation === 'agent.stop' || value.operation === 'agent.remove' ? ['operation', 'instanceId']
    : value.operation === 'agent.create' || value.operation === 'agent.ensure' ? ['operation', 'alias', 'appId', 'credentialSlotIds', 'relayId']
    : value.operation === 'accounts.list' || value.operation === 'accounts.recycleList' ? ['operation', 'appId']
    : value.operation === 'accounts.recycleRestore' ? ['operation', 'deletedId']
    : value.operation === 'accounts.recyclePurge' ? ['operation', 'deletedId', 'all', 'appId']
    : value.operation === 'accounts.importLocal' ? ['operation', 'appId', 'alias', 'all', 'silent']
    : value.operation === 'accounts.add' ? ['operation', 'appId', 'alias', 'label', 'email', 'plan', 'source']
    : value.operation === 'accounts.switch' || value.operation === 'accounts.remove' || value.operation === 'accounts.completeVerification' ? ['operation', 'appId', 'accountId']
    : value.operation === 'accounts.openVerification' ? ['operation', 'appId', 'accountId', 'manualUrl']
    : value.operation === 'accounts.refreshQuota' ? ['operation', 'appId', 'accountId']
    : value.operation === 'accounts.detectAll' || value.operation === 'accounts.totpList' || value.operation === 'accounts.totpExport' || value.operation === 'accounts.groupsList' || value.operation === 'accounts.settingsGet' || value.operation === 'accounts.exitPoolStatus' ? ['operation']
    : value.operation === 'accounts.setExitBinding' ? ['operation', 'appId', 'accountId', 'allocationId']
    : value.operation === 'accounts.groupsSave' ? ['operation', 'id', 'name', 'color']
    : value.operation === 'accounts.groupsRemove' || value.operation === 'accounts.wakeupToggle' || value.operation === 'accounts.wakeupRemove' || value.operation === 'accounts.wakeupRunNow' ? (value.operation === 'accounts.wakeupToggle' ? ['operation', 'id', 'enabled'] : ['operation', 'id'])
    : value.operation === 'accounts.groupsAssign' ? ['operation', 'groupId', 'appId', 'accountId', 'member']
    : value.operation === 'accounts.usageScan' ? ['operation', 'appId', 'range', 'granularity', 'sessionType', 'model', 'workspace', 'forceRescan']
    : value.operation === 'accounts.usageSetDir' ? ['operation', 'appId', 'pick', 'reset', 'dirPath']
    : value.operation === 'accounts.wakeupList' ? ['operation', 'appId']
    : value.operation === 'accounts.wakeupSave' ? ['operation', 'id', 'appId', 'accountId', 'name', 'enabled', 'scheduleType', 'intervalMinutes', 'dailyTime', 'action']
    : value.operation === 'accounts.settingsUpdate' ? ['operation', 'autoRefreshMinutes', 'activeAppId', 'webContainerEngine', 'antigravityComposerCapsule', 'codexComposerCapsule', 'floatingQuotaCard', 'strictExitDensityCap']
    : value.operation === 'accounts.totpMigrationPayload' ? ['operation', 'ids']
    : value.operation === 'accounts.oauthStart' ? ['operation', 'appId', 'alias', 'allocationId']
    : value.operation === 'accounts.oauthStatus' || value.operation === 'accounts.oauthCopyUrl' || value.operation === 'accounts.oauthCaptureNow' || value.operation === 'accounts.oauthFocusWindow' || value.operation === 'accounts.oauthCancel' ? ['operation', 'flowId']
    : value.operation === 'accounts.oauthSubmitCallback' ? ['operation', 'flowId', 'callbackUrl']
    : value.operation === 'accounts.importToken' ? ['operation', 'appId', 'alias', 'token', 'refreshToken', 'email', 'plan', 'label', 'tags', 'note']
    : value.operation === 'accounts.importJson' ? ['operation', 'appId', 'jsonText']
    : value.operation === 'accounts.exportJson' ? ['operation', 'appId', 'accountIds', 'mode', 'confirmSensitiveExport']
    : value.operation === 'accounts.updateMeta' ? ['operation', 'appId', 'accountId', 'label', 'plan', 'tags', 'note']
    : value.operation === 'accounts.batchRemove' ? ['operation', 'appId', 'accountIds']
    : value.operation === 'accounts.totpCompute' ? ['operation', 'input']
    : value.operation === 'accounts.totpSave' ? ['operation', 'input', 'name']
    : value.operation === 'accounts.totpRemove' ? ['operation', 'ids', 'target']
    : value.operation === 'accounts.totpImport' ? ['operation', 'jsonText']
    : value.operation === 'browser.open' ? ['operation', 'appId', 'instanceId', 'accountSlot', 'appShell', 'engine']
    : value.operation === 'browser.close' ? ['operation', 'appId', 'instanceId']
    : value.operation === 'telemetry.sync' ? ['operation', 'appIds', 'days']
    : value.operation === 'tickets.list' ? ['operation', 'status', 'limit']
    : value.operation === 'tickets.create' ? ['operation', 'subject', 'category', 'body', 'includeDiagnostics']
    : value.operation === 'tickets.detail' ? ['operation', 'ticketId']
    : value.operation === 'tickets.reply' ? ['operation', 'ticketId', 'body', 'action', 'rating', 'comment']
    : value.operation === 'notifications.list' ? ['operation', 'unreadOnly', 'category', 'limit', 'cursor']
    : value.operation === 'notifications.markRead' ? ['operation', 'notificationId']
    : value.operation === 'notifications.markAllRead' ? ['operation', 'category']
    : value.operation === 'notifications.preferencesUpdate' ? ['operation', ...NOTIFICATION_PREF_KEYS]
    : value.operation === 'portal.open' ? ['operation', 'target']
    : ['operation'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw fail('IPC_MESSAGE_INVALID', '桌面请求无效。');
  if (value.operation === 'portal.open') {
    if (typeof value.target !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOWED_PORTAL_TARGETS, value.target)) {
      throw fail('IPC_MESSAGE_INVALID', '官网页面目标无效。');
    }
    return { operation: value.operation, target: value.target };
  }
  if (value.operation === 'proxy.mode.set') {
    if (!ENVIRONMENT_MODES.includes(value.mode)) throw fail('IPC_MESSAGE_INVALID', '网络环境模式参数无效。');
    return { operation: value.operation, mode: value.mode };
  }
  if (value.operation === 'browser.open') {
    if (!browserAppSet.has(value.appId) || typeof value.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.instanceId)
        || (value.accountSlot !== undefined && (typeof value.accountSlot !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountSlot)))
        || (value.appShell !== undefined && typeof value.appShell !== 'boolean')
        || (value.engine !== undefined && !['electron', 'chrome_app'].includes(value.engine))) throw fail('IPC_MESSAGE_INVALID', '浏览器实例参数无效。');
    const out = { operation: value.operation, appId: value.appId, instanceId: value.instanceId };
    if (value.accountSlot !== undefined) out.accountSlot = value.accountSlot;
    if (value.appShell !== undefined) out.appShell = value.appShell;
    if (value.engine !== undefined) out.engine = value.engine;
    return out;
  }
  if (value.operation === 'browser.close') {
    if (!browserAppSet.has(value.appId) || typeof value.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.instanceId)) throw fail('IPC_MESSAGE_INVALID', '浏览器实例参数无效。');
    return { operation: value.operation, appId: value.appId, instanceId: value.instanceId };
  }
  if (value.operation === 'read') {
    if (!kinds.has(value.kind)) throw fail(value.kind === 'tunnelConfig' ? 'READ_NOT_ALLOWED' : 'IPC_MESSAGE_INVALID', '读取类型不在允许范围内。');
    const args = value.args;
    if (args === undefined || (args && typeof args === 'object' && !Array.isArray(args))) return { operation: 'read', kind: value.kind, args: args ?? {} };
    throw fail('READ_NOT_ALLOWED', '读取参数无效。');
  }
  if (value.operation === 'agent.pathsList' || value.operation === 'floatingCard.status' || value.operation === 'floatingCard.refresh' || value.operation === 'floatingCard.focusMain') {
    return { operation: value.operation };
  }
  if (value.operation === 'floatingCard.toggle') {
    if (value.visible !== undefined && typeof value.visible !== 'boolean') {
      throw fail('IPC_MESSAGE_INVALID', '悬浮卡片参数无效。');
    }
    return { operation: value.operation, ...(value.visible !== undefined ? { visible: value.visible } : {}) };
  }
  if (value.operation === 'agent.inspect' || value.operation === 'agent.closeApp' || value.operation === 'agent.isRunning' || value.operation === 'agent.pathPick' || value.operation === 'agent.pathClear') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId) || droppedWorkbenchAppIds.has(value.appId)) {
      throw fail('IPC_MESSAGE_INVALID', '应用参数无效。');
    }
    return { operation: value.operation, appId: value.appId };
  }
  if (value.operation === 'agent.pathSet') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId) || droppedWorkbenchAppIds.has(value.appId)
      || typeof value.filePath !== 'string' || !value.filePath.trim() || value.filePath.length > 2048 || /[\u0000\r\n]/.test(value.filePath)) {
      throw fail('APP_LAUNCH_PATH_INVALID', '所选可执行文件路径无效。');
    }
    return { operation: value.operation, appId: value.appId, filePath: value.filePath.trim() };
  }
  if (value.operation === 'agent.start' || value.operation === 'agent.stop' || value.operation === 'agent.remove') {
    if (typeof value.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.instanceId)) throw fail('IPC_MESSAGE_INVALID', '应用实例名称无效。');
    if (value.operation === 'agent.start') {
      if (value.accountId !== undefined && value.accountId !== null
        && (typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId))) {
        throw fail('IPC_MESSAGE_INVALID', '账号别名无效。');
      }
      return {
        operation: value.operation,
        instanceId: value.instanceId,
        ...(value.accountId ? { accountId: value.accountId } : {}),
      };
    }
    return { operation: value.operation, instanceId: value.instanceId };
  }
  if (value.operation === 'agent.create' || value.operation === 'agent.ensure') {
    if (typeof value.alias !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.alias) || typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || (value.credentialSlotIds !== undefined && (!Array.isArray(value.credentialSlotIds) || value.credentialSlotIds.length > 32 || !value.credentialSlotIds.every(item => typeof item === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(item))))
      || (value.relayId !== undefined && value.relayId !== null && (typeof value.relayId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value.relayId)))) throw fail('IPC_MESSAGE_INVALID', '应用实例参数无效。');
    const out = { operation: value.operation, alias: value.alias, appId: value.appId, credentialSlotIds: value.credentialSlotIds ?? [] };
    if (value.relayId !== undefined) out.relayId = value.relayId;
    return out;
  }
  if (value.operation === 'accounts.list' || value.operation === 'accounts.recycleList') {
    if (value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId))) throw fail('IPC_MESSAGE_INVALID', '应用参数无效。');
    return { operation: value.operation, appId: value.appId || null };
  }
  if (value.operation === 'accounts.recycleRestore') {
    if (typeof value.deletedId !== 'string' || !/^del_[a-f0-9]{16}$/.test(value.deletedId.trim())) {
      throw fail('IPC_MESSAGE_INVALID', '回收站条目标识无效。');
    }
    return { operation: value.operation, deletedId: value.deletedId.trim() };
  }
  if (value.operation === 'accounts.recyclePurge') {
    const cleanAll = Boolean(value.all);
    if (!cleanAll && (typeof value.deletedId !== 'string' || !/^del_[a-f0-9]{16}$/.test(value.deletedId.trim()))) {
      throw fail('IPC_MESSAGE_INVALID', '回收站清理参数无效。');
    }
    if (value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId))) {
      throw fail('IPC_MESSAGE_INVALID', '应用参数无效。');
    }
    return {
      operation: value.operation,
      deletedId: typeof value.deletedId === 'string' ? value.deletedId.trim() : '',
      all: cleanAll,
      appId: value.appId || null,
    };
  }
  if (value.operation === 'accounts.importLocal') {
    if ((value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)))
      || (value.alias !== undefined && value.alias !== null && (typeof value.alias !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.alias)))
      || (value.all !== undefined && typeof value.all !== 'boolean')
      || (value.silent !== undefined && typeof value.silent !== 'boolean')) throw fail('IPC_MESSAGE_INVALID', '账号导入参数无效。');
    return {
      operation: value.operation,
      appId: value.appId || null,
      alias: value.alias || null,
      all: Boolean(value.all),
      silent: Boolean(value.silent),
    };
  }
  if (value.operation === 'accounts.add') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || (value.alias !== undefined && (typeof value.alias !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.alias)))
      || (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 80))
      || (value.email !== undefined && (typeof value.email !== 'string' || value.email.length > 160))
      || (value.plan !== undefined && (typeof value.plan !== 'string' || value.plan.length > 48))
      || (value.source !== undefined && !['manual', 'local-import', 'isolated-container'].includes(value.source))) {
      throw fail('IPC_MESSAGE_INVALID', '账号参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      alias: value.alias || 'main',
      label: value.label || '',
      email: value.email || '',
      plan: value.plan || '',
      source: value.source || 'manual',
    };
  }
  if (value.operation === 'accounts.switch' || value.operation === 'accounts.remove' || value.operation === 'accounts.completeVerification') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)) {
      throw fail('IPC_MESSAGE_INVALID', '账号操作参数无效。');
    }
    return { operation: value.operation, appId: value.appId, accountId: value.accountId };
  }
  if (value.operation === 'accounts.openVerification') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)) {
      throw fail('IPC_MESSAGE_INVALID', '账号验证参数无效。');
    }
    let cleanManualUrl = null;
    if (value.manualUrl !== undefined && value.manualUrl !== null && value.manualUrl !== '') {
      if (typeof value.manualUrl !== 'string' || value.manualUrl.trim().length > 2048 || /[\u0000-\u001f\u007f]/.test(value.manualUrl)) {
        throw fail('IPC_MESSAGE_INVALID', '手动验证链接无效。');
      }
      const trimmed = value.manualUrl.trim();
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw fail('IPC_MESSAGE_INVALID', '手动验证链接格式无效，仅支持 HTTPS 验证地址。');
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw fail('IPC_MESSAGE_INVALID', '手动验证链接必须为无凭据的 HTTPS 地址。');
      }
      cleanManualUrl = parsed.toString();
    }
    return { operation: value.operation, appId: value.appId, accountId: value.accountId, manualUrl: cleanManualUrl };
  }
  if (value.operation === 'accounts.refreshQuota') {
    if ((value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)))
      || (value.accountId !== undefined && value.accountId !== null && (typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)))) {
      throw fail('IPC_MESSAGE_INVALID', '额度刷新参数无效。');
    }
    return { operation: value.operation, appId: value.appId || null, accountId: value.accountId || null };
  }
  if (value.operation === 'accounts.oauthStart') {
    const allocValid = value.allocationId === undefined || value.allocationId === null || value.allocationId === ''
      || (typeof value.allocationId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.allocationId.trim()));
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || (value.alias !== undefined && (typeof value.alias !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.alias)))
      || !allocValid) {
      throw fail('IPC_MESSAGE_INVALID', 'OAuth 启动参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      alias: value.alias || 'main',
      ...(value.allocationId ? { allocationId: value.allocationId.trim() } : {}),
    };
  }
  if (value.operation === 'accounts.oauthStatus' || value.operation === 'accounts.oauthCopyUrl' || value.operation === 'accounts.oauthCaptureNow' || value.operation === 'accounts.oauthFocusWindow' || value.operation === 'accounts.oauthCancel') {
    if (typeof value.flowId !== 'string' || !/^[a-f0-9]{8,64}$/.test(value.flowId)) {
      throw fail('IPC_MESSAGE_INVALID', 'OAuth 流程标识无效。');
    }
    return { operation: value.operation, flowId: value.flowId };
  }
  if (value.operation === 'accounts.oauthSubmitCallback') {
    if (typeof value.flowId !== 'string' || !/^[a-f0-9]{8,64}$/.test(value.flowId)
      || typeof value.callbackUrl !== 'string' || !value.callbackUrl.trim() || value.callbackUrl.length > 4096) {
      throw fail('IPC_MESSAGE_INVALID', 'OAuth 回调参数无效。');
    }
    return { operation: value.operation, flowId: value.flowId, callbackUrl: value.callbackUrl.trim() };
  }
  if (value.operation === 'accounts.importToken') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || (value.alias !== undefined && (typeof value.alias !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.alias)))
      || (value.token !== undefined && (typeof value.token !== 'string' || value.token.length > 4096))
      || (value.refreshToken !== undefined && (typeof value.refreshToken !== 'string' || value.refreshToken.length > 2048))
      || (value.email !== undefined && (typeof value.email !== 'string' || value.email.length > 160))
      || (value.plan !== undefined && (typeof value.plan !== 'string' || value.plan.length > 48))
      || (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 80))
      || (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 240))
      || (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.length > 10 || !value.tags.every(t => typeof t === 'string' && t.length <= 24)))) {
      throw fail('IPC_MESSAGE_INVALID', 'Token 导入参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      alias: value.alias || 'main',
      token: value.token || '',
      refreshToken: value.refreshToken || '',
      email: value.email || '',
      plan: value.plan || '',
      label: value.label || '',
      tags: value.tags || [],
      note: value.note || '',
    };
  }
  if (value.operation === 'accounts.importJson') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || typeof value.jsonText !== 'string' || !value.jsonText.trim() || value.jsonText.length > 512 * 1024) {
      throw fail('IPC_MESSAGE_INVALID', 'JSON 导入参数无效。');
    }
    return { operation: value.operation, appId: value.appId, jsonText: value.jsonText };
  }
  if (value.operation === 'accounts.exportJson') {
    const mode = value.mode === undefined || value.mode === null ? 'sanitized' : value.mode;
    const confirmSensitiveExport = value.confirmSensitiveExport === undefined ? false : value.confirmSensitiveExport;
    if ((value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)))
      || (value.accountIds !== undefined && value.accountIds !== null && (!Array.isArray(value.accountIds) || value.accountIds.length > MAX_BATCH_ACCOUNT_IDS || !value.accountIds.every(id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id))))
      || !['sanitized', 'credentials', 'cockpit'].includes(mode)
      || typeof confirmSensitiveExport !== 'boolean'
      || (mode !== 'sanitized' && confirmSensitiveExport !== true)) {
      throw fail('IPC_MESSAGE_INVALID', 'JSON 导出参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId || null,
      accountIds: value.accountIds || null,
      mode,
      confirmSensitiveExport,
    };
  }
  if (value.operation === 'accounts.updateMeta') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)
      || (value.label !== undefined && (typeof value.label !== 'string' || value.label.length > 80))
      || (value.plan !== undefined && (typeof value.plan !== 'string' || value.plan.length > 48))
      || (value.note !== undefined && (typeof value.note !== 'string' || value.note.length > 240))
      || (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.length > 10 || !value.tags.every(t => typeof t === 'string' && t.length <= 24)))) {
      throw fail('IPC_MESSAGE_INVALID', '账号标签或备注参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      accountId: value.accountId,
      label: value.label || '',
      plan: value.plan || '',
      tags: value.tags || [],
      note: value.note || '',
    };
  }
  if (value.operation === 'accounts.batchRemove') {
    if (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId)
      || !Array.isArray(value.accountIds) || value.accountIds.length === 0 || value.accountIds.length > MAX_BATCH_ACCOUNT_IDS
      || !value.accountIds.every(id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id))) {
      throw fail('IPC_MESSAGE_INVALID', '批量删除参数无效。');
    }
    return { operation: value.operation, appId: value.appId, accountIds: value.accountIds };
  }
  if (value.operation === 'accounts.totpCompute') {
    if (typeof value.input !== 'string' || !value.input.trim() || value.input.length > 1024) {
      throw fail('IPC_MESSAGE_INVALID', '2FA 秘钥参数无效。');
    }
    return { operation: value.operation, input: value.input.trim() };
  }
  if (value.operation === 'accounts.totpSave') {
    if (typeof value.input !== 'string' || !value.input.trim() || value.input.length > 1024
      || (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 80))) {
      throw fail('IPC_MESSAGE_INVALID', '2FA 保存参数无效。');
    }
    return { operation: value.operation, input: value.input.trim(), name: value.name || '' };
  }
  if (value.operation === 'accounts.totpRemove') {
    if (!Array.isArray(value.ids) || value.ids.length === 0 || value.ids.length > 100
      || !value.ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 64)
      || (value.target !== undefined && !['saved', 'history'].includes(value.target))) {
      throw fail('IPC_MESSAGE_INVALID', '2FA 删除参数无效。');
    }
    return { operation: value.operation, ids: value.ids, target: value.target || 'saved' };
  }
  if (value.operation === 'accounts.totpImport') {
    if (typeof value.jsonText !== 'string' || !value.jsonText.trim() || value.jsonText.length > 256 * 1024) {
      throw fail('IPC_MESSAGE_INVALID', '2FA 备份导入参数无效。');
    }
    return { operation: value.operation, jsonText: value.jsonText };
  }
  if (value.operation === 'accounts.totpMigrationPayload') {
    if (value.ids !== undefined && (!Array.isArray(value.ids) || value.ids.length > 20 || !value.ids.every(x => typeof x === 'string' && x.length <= 64))) {
      throw fail('IPC_MESSAGE_INVALID', '2FA 迁移二维码参数无效。');
    }
    return { operation: value.operation, ids: value.ids || [] };
  }
  if (value.operation === 'accounts.groupsSave') {
    const validColor = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan'].includes(value.color)
      || (typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color));
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 36
      || (value.id !== undefined && (typeof value.id !== 'string' || value.id.length > 32))
      || (value.color !== undefined && !validColor)) {
      throw fail('IPC_MESSAGE_INVALID', '分组参数无效。');
    }
    return { operation: value.operation, id: value.id || '', name: value.name.trim(), color: value.color || 'blue' };
  }
  if (value.operation === 'accounts.groupsRemove') {
    if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 32) {
      throw fail('IPC_MESSAGE_INVALID', '分组标识无效。');
    }
    return { operation: value.operation, id: value.id.trim() };
  }
  if (value.operation === 'accounts.groupsAssign') {
    if (typeof value.groupId !== 'string' || !value.groupId.trim() || value.groupId.length > 32
      || !safeAppId(value.appId)
      || typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)
      || (value.member !== undefined && typeof value.member !== 'boolean')) {
      throw fail('IPC_MESSAGE_INVALID', '分组分配参数无效。');
    }
    return { operation: value.operation, groupId: value.groupId.trim(), appId: value.appId, accountId: value.accountId, member: value.member !== false };
  }
  if (value.operation === 'accounts.usageScan') {
    if ((value.appId !== undefined && !safeAppId(value.appId))
      || (value.range !== undefined && !['1d', 'today', '7d', '30d', 'month', 'all'].includes(value.range))
      || (value.granularity !== undefined && !['hour', 'day', 'week', 'month'].includes(value.granularity))
      || (value.sessionType !== undefined && !['all', 'main', 'swarm', 'subagent'].includes(value.sessionType))
      || (value.model !== undefined && (typeof value.model !== 'string' || value.model.length > 80))
      || (value.workspace !== undefined && (typeof value.workspace !== 'string' || value.workspace.length > 160))
      || (value.forceRescan !== undefined && typeof value.forceRescan !== 'boolean')) {
      throw fail('IPC_MESSAGE_INVALID', '会话用量扫描参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId || 'antigravity',
      range: value.range || '30d',
      granularity: value.granularity || 'day',
      sessionType: value.sessionType || 'all',
      model: value.model || 'all',
      workspace: value.workspace || 'all',
      forceRescan: Boolean(value.forceRescan),
    };
  }
  if (value.operation === 'accounts.usageSetDir') {
    if (!safeAppId(value.appId)
      || (value.pick !== undefined && typeof value.pick !== 'boolean')
      || (value.reset !== undefined && typeof value.reset !== 'boolean')
      || (value.dirPath !== undefined && (typeof value.dirPath !== 'string' || value.dirPath.length > 512 || /[\u0000\r\n]/.test(value.dirPath)))) {
      throw fail('IPC_MESSAGE_INVALID', '数据目录参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      pick: Boolean(value.pick),
      reset: Boolean(value.reset),
      dirPath: value.dirPath || '',
    };
  }
  if (value.operation === 'accounts.wakeupList') {
    if (value.appId !== undefined && value.appId !== null && (typeof value.appId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.appId))) {
      throw fail('IPC_MESSAGE_INVALID', '唤醒任务应用标识无效。');
    }
    return { operation: value.operation, appId: value.appId || null };
  }
  if (value.operation === 'accounts.wakeupSave') {
    if (!safeAppId(value.appId)
      || (value.id !== undefined && (typeof value.id !== 'string' || value.id.length > 48))
      || (value.accountId !== undefined && (typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)))
      || (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 80))
      || (value.enabled !== undefined && typeof value.enabled !== 'boolean')
      || (value.scheduleType !== undefined && !['interval', 'daily'].includes(value.scheduleType))
      || (value.intervalMinutes !== undefined && !Number.isFinite(Number(value.intervalMinutes)))
      || (value.dailyTime !== undefined && (typeof value.dailyTime !== 'string' || value.dailyTime.length > 8))
      || (value.action !== undefined && !['quota_refresh', 'lightweight_ping', 'refresh_quota', 'probe_local'].includes(value.action))) {
      throw fail('IPC_MESSAGE_INVALID', '唤醒任务参数无效。');
    }
    return {
      operation: value.operation,
      id: value.id || '',
      appId: value.appId,
      accountId: value.accountId || 'main',
      name: value.name || '',
      enabled: value.enabled !== false,
      scheduleType: value.scheduleType || 'interval',
      intervalMinutes: Number(value.intervalMinutes || 240),
      dailyTime: value.dailyTime || '08:30',
      action: value.action || 'refresh_quota',
    };
  }
  if (value.operation === 'accounts.wakeupToggle' || value.operation === 'accounts.wakeupRemove' || value.operation === 'accounts.wakeupRunNow') {
    if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 48
      || (value.enabled !== undefined && typeof value.enabled !== 'boolean')) {
      throw fail('IPC_MESSAGE_INVALID', '唤醒任务标识无效。');
    }
    return {
      operation: value.operation,
      id: value.id.trim(),
      ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
    };
  }
  if (value.operation === 'accounts.settingsUpdate') {
    if (value.autoRefreshMinutes === undefined && value.activeAppId === undefined
      && value.webContainerEngine === undefined
      && value.antigravityComposerCapsule === undefined && value.codexComposerCapsule === undefined
      && value.floatingQuotaCard === undefined && value.strictExitDensityCap === undefined) {
      throw fail('IPC_MESSAGE_INVALID', '设置更新参数不能为空。');
    }
    const out = { operation: value.operation };
    if (value.autoRefreshMinutes !== undefined) {
      if (![0, 2, 5, 10, 15, 30, 60].includes(Number(value.autoRefreshMinutes))) {
        throw fail('IPC_MESSAGE_INVALID', '自动刷新间隔仅支持关闭、2、5、10、15、30 或 60 分钟。');
      }
      out.autoRefreshMinutes = Number(value.autoRefreshMinutes);
    }
    if (value.activeAppId !== undefined) {
      if (value.activeAppId !== null && value.activeAppId !== '' && !safeAppId(value.activeAppId)) {
        throw fail('IPC_MESSAGE_INVALID', '当前活跃应用标识无效。');
      }
      out.activeAppId = value.activeAppId === null || value.activeAppId === '' ? null : value.activeAppId;
    }
    if (value.webContainerEngine !== undefined) {
      if (!['electron', 'chrome_app'].includes(value.webContainerEngine)) {
        throw fail('IPC_MESSAGE_INVALID', 'Web 容器引擎仅支持内置安全容器或隔离 Chrome/Edge。');
      }
      out.webContainerEngine = value.webContainerEngine;
    }
    if (value.antigravityComposerCapsule !== undefined) {
      if (typeof value.antigravityComposerCapsule !== 'boolean') {
        throw fail('IPC_MESSAGE_INVALID', 'Antigravity 输入框胶囊开关参数无效。');
      }
      out.antigravityComposerCapsule = value.antigravityComposerCapsule;
    }
    if (value.codexComposerCapsule !== undefined) {
      if (typeof value.codexComposerCapsule !== 'boolean') {
        throw fail('IPC_MESSAGE_INVALID', 'Codex 聊天底栏胶囊开关参数无效。');
      }
      out.codexComposerCapsule = value.codexComposerCapsule;
    }
    if (value.floatingQuotaCard !== undefined) {
      if (typeof value.floatingQuotaCard !== 'boolean') {
        throw fail('IPC_MESSAGE_INVALID', '桌面悬浮额度卡片开关参数无效。');
      }
      out.floatingQuotaCard = value.floatingQuotaCard;
    }
    if (value.strictExitDensityCap !== undefined) {
      if (typeof value.strictExitDensityCap !== 'boolean') {
        throw fail('IPC_MESSAGE_INVALID', '多出口同平台密度上限开关参数无效。');
      }
      out.strictExitDensityCap = value.strictExitDensityCap;
    }
    return out;
  }
  if (value.operation === 'accounts.setExitBinding') {
    const validAlloc = value.allocationId === null || value.allocationId === undefined || value.allocationId === ''
      || (typeof value.allocationId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.allocationId.trim()));
    if (!safeAppId(value.appId)
      || typeof value.accountId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.accountId)
      || !validAlloc) {
      throw fail('IPC_MESSAGE_INVALID', '多出口绑定参数无效。');
    }
    return {
      operation: value.operation,
      appId: value.appId,
      accountId: value.accountId,
      allocationId: value.allocationId ? value.allocationId.trim() : null,
    };
  }
  if (value.operation === 'accounts.exitPoolStatus') {
    return { operation: value.operation };
  }
  if (value.operation === 'telemetry.sync') {
    if ((value.appIds !== undefined && (!Array.isArray(value.appIds) || value.appIds.length > 20 || !value.appIds.every(id => safeAppId(id))))
      || (value.days !== undefined && (!Number.isSafeInteger(value.days) || value.days < 1 || value.days > 90))) {
      throw fail('IPC_MESSAGE_INVALID', '遥测同步参数无效。');
    }
    return {
      operation: value.operation,
      ...(value.appIds !== undefined ? { appIds: value.appIds } : {}),
      ...(value.days !== undefined ? { days: value.days } : {}),
    };
  }
  if (value.operation === 'tickets.list') {
    const validTicketStatuses = new Set(['all', 'submitted', 'acknowledged', 'investigating', 'waiting_user', 'awaiting_ops', 'awaiting_production', 'resolved', 'closed', 'reopened']);
    if ((value.status !== undefined && !validTicketStatuses.has(value.status))
      || (value.limit !== undefined && (!Number.isSafeInteger(value.limit) || value.limit < 1 || value.limit > 100))) {
      throw fail('IPC_MESSAGE_INVALID', '工单列表筛选参数无效。');
    }
    return { operation: value.operation, status: value.status || 'all', limit: value.limit ?? 50 };
  }
  if (value.operation === 'tickets.create') {
    if (typeof value.subject !== 'string' || value.subject.trim().length < 2 || value.subject.trim().length > 160 || /[\r\n]/.test(value.subject)
      || !['connection', 'exit_ip', 'workbench_app', 'account_billing', 'other'].includes(value.category)
      || typeof value.body !== 'string' || !value.body.trim() || value.body.length > 8000
      || (value.includeDiagnostics !== undefined && typeof value.includeDiagnostics !== 'boolean')) {
      throw fail('IPC_MESSAGE_INVALID', '工单提交参数无效。');
    }
    return {
      operation: value.operation,
      subject: value.subject.trim(),
      category: value.category,
      body: value.body.trim(),
      includeDiagnostics: value.includeDiagnostics !== false,
    };
  }
  if (value.operation === 'tickets.detail') {
    if (typeof value.ticketId !== 'string' || !/^tkt_[0-9a-f]{32}$/.test(value.ticketId)) {
      throw fail('IPC_MESSAGE_INVALID', '工单编号无效。');
    }
    return { operation: value.operation, ticketId: value.ticketId };
  }
  if (value.operation === 'tickets.reply') {
    const act = value.action ?? 'reply';
    if (typeof value.ticketId !== 'string' || !/^tkt_[0-9a-f]{32}$/.test(value.ticketId)
      || !['reply', 'reopen', 'close'].includes(act)
      || (value.body !== undefined && typeof value.body !== 'string')
      || (typeof value.body === 'string' && value.body.length > 8000)
      || (act === 'reply' && !String(value.body || '').trim())) {
      throw fail('IPC_MESSAGE_INVALID', '工单回复参数无效。');
    }
    const hasRating = value.rating !== undefined && value.rating !== null;
    const hasComment = value.comment !== undefined && value.comment !== null && String(value.comment).trim() !== '';
    if (act !== 'close' && (hasRating || hasComment)) {
      throw fail('IPC_MESSAGE_INVALID', '仅确认关闭工单时允许提交满意度评分与评价。');
    }
    const out = { operation: value.operation, ticketId: value.ticketId, action: act, body: String(value.body || '').trim() };
    if (act === 'close') {
      if (hasRating) {
        if (!Number.isSafeInteger(value.rating) || value.rating < 1 || value.rating > 5) {
          throw fail('IPC_MESSAGE_INVALID', '满意度评分需为 1–5 的整数。');
        }
        out.rating = value.rating;
      }
      if (value.comment !== undefined && value.comment !== null) {
        if (typeof value.comment !== 'string') throw fail('IPC_MESSAGE_INVALID', '评价说明格式无效。');
        const trimmedComment = value.comment.trim();
        if (trimmedComment.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmedComment)) {
          throw fail('IPC_MESSAGE_INVALID', '评价说明不能超过 500 字。');
        }
        if (trimmedComment && !hasRating) {
          throw fail('IPC_MESSAGE_INVALID', '填写评价说明前需先提供 1–5 星评分。');
        }
        if (trimmedComment) out.comment = trimmedComment;
      }
    }
    return out;
  }
  if (value.operation === 'notifications.list') {
    if ((value.unreadOnly !== undefined && typeof value.unreadOnly !== 'boolean')
      || (value.category !== undefined && value.category !== null && value.category !== 'all' && !NOTIFICATION_CATEGORIES.has(value.category))
      || (value.limit !== undefined && (!Number.isSafeInteger(value.limit) || value.limit < 1 || value.limit > 100))
      || (value.cursor !== undefined && value.cursor !== null && (typeof value.cursor !== 'string' || value.cursor.length > 512 || /[\x00-\x1f\x7f]/.test(value.cursor)))) {
      throw fail('IPC_MESSAGE_INVALID', '消息列表筛选参数无效。');
    }
    return {
      operation: value.operation,
      ...(value.unreadOnly !== undefined ? { unreadOnly: value.unreadOnly } : {}),
      ...(value.category && value.category !== 'all' ? { category: value.category } : {}),
      limit: value.limit ?? 50,
      ...(value.cursor ? { cursor: value.cursor } : {}),
    };
  }
  if (value.operation === 'notifications.markRead') {
    if (typeof value.notificationId !== 'string' || !/^ntf_[0-9a-f]{32}$/.test(value.notificationId)) {
      throw fail('IPC_MESSAGE_INVALID', '消息编号无效。');
    }
    return { operation: value.operation, notificationId: value.notificationId };
  }
  if (value.operation === 'notifications.markAllRead') {
    if (value.category !== undefined && value.category !== null && value.category !== 'all' && !NOTIFICATION_CATEGORIES.has(value.category)) {
      throw fail('IPC_MESSAGE_INVALID', '消息分类无效。');
    }
    return {
      operation: value.operation,
      ...(value.category && value.category !== 'all' ? { category: value.category } : {}),
    };
  }
  if (value.operation === 'notifications.preferencesUpdate') {
    const patch = {};
    for (const key of NOTIFICATION_PREF_KEYS) {
      if (value[key] !== undefined) {
        if (typeof value[key] !== 'boolean') throw fail('IPC_MESSAGE_INVALID', '通知偏好参数无效。');
        patch[key] = value[key];
      }
    }
    if (Object.keys(patch).length === 0) throw fail('IPC_MESSAGE_INVALID', '通知偏好更新参数不能为空。');
    return { operation: value.operation, patch };
  }
  return { operation: value.operation };
}

const ALLOWED_PROXY_EXIT_CATEGORIES = new Set([
  'PROXY_DNS_ERROR', 'PROXY_ACCESS_DENIED', 'PROXY_ROUTE_ERROR',
  'PROXY_PORT_IN_USE', 'PROXY_CONFIG_INVALID', 'PROXY_SPAWN_ERROR', 'PROXY_LISTEN_TIMEOUT',
  'PROXY_FRONTEND_EXITED',
]);

function projectHostConflict(topology) {
  if (!topology || typeof topology !== 'object') return null;
  const thirdPartyTunDetected = Boolean(topology.thirdPartyTun?.detected);
  const thirdPartyTunInterfaces = Array.isArray(topology.thirdPartyTun?.interfaces)
    ? topology.thirdPartyTun.interfaces
      .filter(name => typeof name === 'string' && name.trim().length > 0 && name.length <= 64 && !/[\u0000-\u001f\u007f]/.test(name))
      .slice(0, 4)
    : [];
  const fakeIpDetected = Boolean(topology.thirdPartyTun?.fakeIpDetected);
  const systemProxyDetected = Boolean(topology.systemProxy?.detected);
  const rawEndpoint = typeof topology.systemProxy?.endpoint === 'string' ? topology.systemProxy.endpoint.trim() : '';
  const systemProxyEndpoint = systemProxyDetected && /^(?:127\.0\.0\.1|external):\d{1,5}$/.test(rawEndpoint) ? rawEndpoint : null;
  const suspectedClash = Boolean(topology.systemProxy?.suspectedClash || thirdPartyTunInterfaces.some(n => /meta|clash|mihomo/i.test(n)));
  const physicalInterfaceDetected = typeof topology.physicalInterface === 'string' && topology.physicalInterface.trim().length > 0;
  return {
    thirdPartyTunDetected,
    thirdPartyTunInterfaces,
    fakeIpDetected,
    systemProxyDetected,
    systemProxyEndpoint,
    suspectedClash,
    physicalInterfaceDetected,
  };
}
function projectEnvironmentSnapshot(value) {
  if (!value || typeof value !== 'object' || !ENVIRONMENT_MODES.includes(value.mode)) throw fail('PROXY_CONTROL_FAILED', '网络环境状态无效。');
  const exitGeo = value.exitGeo && typeof value.exitGeo === 'object'
    && typeof value.exitGeo.countryCode === 'string' && typeof value.exitGeo.timezone === 'string' && typeof value.exitGeo.locale === 'string'
    ? {
        countryCode: value.exitGeo.countryCode,
        timezone: value.exitGeo.timezone,
        locale: value.exitGeo.locale,
        regionLabel: typeof value.exitGeo.regionLabel === 'string' ? value.exitGeo.regionLabel : null,
      }
    : null;
  const hostConflict = value.hostConflict ? projectHostConflict(value.hostConflict) : null;
  return {
    mode: value.mode,
    requiresTunnel: Boolean(value.requiresTunnel),
    dnsProtection: typeof value.dnsProtection === 'string' ? value.dnsProtection : 'basic_proxy',
    webrtcProtection: typeof value.webrtcProtection === 'string' ? value.webrtcProtection : 'browser_default',
    processSandbox: typeof value.processSandbox === 'string' ? value.processSandbox : 'proxy_17899_basic',
    tunInterface: null,
    exitGeo,
    ...(hostConflict ? { hostConflict } : {}),
    ...(value.concurrency && typeof value.concurrency === 'object' ? {
      concurrency: {
        customerType: value.concurrency.customerType === 'enterprise' ? 'enterprise' : 'personal',
        multiInstanceAllowed: Boolean(value.concurrency.multiInstanceAllowed),
        multiLoginAllowed: Boolean(value.concurrency.multiLoginAllowed),
        maxConcurrentInstances: Number.isSafeInteger(value.concurrency.maxConcurrentInstances) ? value.concurrency.maxConcurrentInstances : 1,
        canonicalPersonalInstanceId: typeof value.concurrency.canonicalPersonalInstanceId === 'string' ? value.concurrency.canonicalPersonalInstanceId : 'main',
      },
    } : {}),
  };
}
function projectAgentRecord(value) {
  if (!value || typeof value !== 'object') throw fail('AGENT_CONTROL_FAILED', '应用实例状态无效。');
  const profileId = typeof value.profileId === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value.profileId) ? value.profileId : typeof value.id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value.id) ? value.id : null;
  const status = ['ready', 'starting', 'running', 'stopping', 'stopped', 'failed', 'template-update-required'].includes(value.status) ? value.status : 'unknown';
  if (!profileId) throw fail('AGENT_CONTROL_FAILED', '应用实例状态无效。');
  const record = {
    profileId,
    status,
    pid: Number.isSafeInteger(value.pid) ? value.pid : null,
    activation: value.activation === 'restart-required' ? 'restart-required' : 'immediate',
    error: typeof value.error === 'string' && /^[a-z0-9_:-]{1,64}$/.test(value.error) ? value.error : null,
  };
  if (typeof value.appId === 'string' && /^[a-z0-9-]{1,64}$/.test(value.appId)) record.appId = value.appId;
  if (typeof value.appName === 'string' && value.appName.length <= 160) record.appName = value.appName;
  if (value.relayId === null || (typeof value.relayId === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value.relayId))) record.relayId = value.relayId;
  return record;
}
function projectAgentInspection(value) {
  if (!value || typeof value !== 'object' || typeof value.appId !== 'string') throw fail('AGENT_CONTROL_FAILED', '应用检测结果无效。');
  const status = ['installed', 'not-installed', 'unknown'].includes(value.status) ? value.status : 'unknown';
  const activation = value.activation === 'restart-required' ? 'restart-required' : 'immediate';
  const command = typeof value.command === 'string' && value.command.length <= 1024 ? value.command : null;
  const path = typeof value.path === 'string' && value.path.length <= 2048 ? value.path : null;
  const source = value.source === 'manual' || value.source === 'detected' ? value.source : null;
  const kind = value.kind === 'appx' || value.kind === 'exe' ? value.kind : null;
  return {
    appId: value.appId,
    status,
    activation,
    command,
    path,
    ...(source ? { source } : {}),
    ...(kind ? { kind } : {}),
  };
}
function projectWorkbenchAdapter(value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.id)) throw fail('AGENT_CONTROL_FAILED', '适配器元数据无效。');
  return {
    id: value.id,
    name: typeof value.name === 'string' && value.name.length <= 160 ? value.name : value.id,
    category: ['coding', 'general', 'task'].includes(value.category) ? value.category : 'coding',
    adapter: ['env-launch', 'electron-launch'].includes(value.adapter) ? value.adapter : 'env-launch',
    relayProtocol: ['anthropic', 'openai', 'openai-responses', 'gemini', 'xai'].includes(value.relayProtocol) ? value.relayProtocol : null,
  };
}
function projectBrowserRecord(value) {
  if (!value || typeof value !== 'object' || !browserAppSet.has(value.appId) || typeof value.instanceId !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.instanceId)) {
    throw fail('BROWSER_UNAVAILABLE', '隔离容器列表无效。');
  }
  return {
    appId: value.appId,
    name: typeof value.name === 'string' && value.name.length <= 80 ? value.name : value.appId,
    instanceId: value.instanceId,
    appShell: Boolean(value.appShell),
    ...(value.engine === 'chrome_app' || value.engine === 'electron' ? { engine: value.engine } : {}),
    ...(value.browser === 'chrome' || value.browser === 'edge' ? { browser: value.browser } : {}),
    mode: value.mode === 'own_network' ? 'own_network' : 'safe_tunnel',
    status: 'opened',
  };
}
function senderAllowed(event, win, portalUrl) {
  const frame = event?.senderFrame;
  const contents = win?.webContents;
  const sameContents = !!event?.sender && !!contents
    && (event.sender === contents
      || (Number.isInteger(event.sender.id) && Number.isInteger(contents.id) && event.sender.id === contents.id));
  const mainFrame = !!frame && (frame === contents?.mainFrame || frame.parent == null);
  const frameUrl = frame?.url || '';
  const currentUrl = typeof contents?.getURL === 'function' ? contents.getURL() : '';
  const allowedUrl = senderMatches(frameUrl, portalUrl)
    || (frameUrl === 'about:blank' && currentUrl && senderMatches(currentUrl, portalUrl));
  return sameContents && mainFrame && allowedUrl
    && !win.isDestroyed?.() && !event.sender.isDestroyed?.();
}

export function resolvePortalTargetUrl(portalBaseUrl, target, { production = false } = {}) {
  if (typeof target !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOWED_PORTAL_TARGETS, target)) {
    throw fail('IPC_MESSAGE_INVALID', '官网页面目标无效。');
  }
  if (typeof portalBaseUrl !== 'string' || !portalBaseUrl.trim()) {
    throw fail('PORTAL_OPEN_FAILED', '官网地址尚未配置。');
  }
  let parsed;
  try {
    parsed = new URL(portalBaseUrl.trim());
  } catch {
    throw fail('PORTAL_OPEN_FAILED', '官网地址配置无效。');
  }
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase());
  const allowedProtocol = production
    ? parsed.protocol === 'https:'
    : (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback));
  if (!allowedProtocol || parsed.username || parsed.password) {
    throw fail('PORTAL_OPEN_FAILED', '官网地址协议不符合安全要求。');
  }
  return `${parsed.origin}${ALLOWED_PORTAL_TARGETS[target]}`;
}

export function registerDesktopIpc({ ipcMain, getWindow, portalUrl, portalBaseUrl = null, production = false, openExternalUrl = null, host, agents, proxy, browser, environment, relayCache, concurrency, accountScope = null, accounts, oauth, usageScanner, wakeup, pickDirectory, pickExecutable = null, launchPaths = null, floatingCard = null, telemetry, processRestarter = null, hostNetworkTopology = null, composerCapsule = null, onAccountSwitched = null, writeClipboardText = null, onAudit = null, onSyncUnhealthyPool = null, proxyStartingWaitMs = 3000 } = {}) {
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.removeHandler !== 'function' || typeof getWindow !== 'function' || !(typeof portalUrl === 'string' || (Array.isArray(portalUrl) && portalUrl.every(item => typeof item === 'string'))) || !host) throw fail('IPC_CONFIGURATION_INVALID', '桌面桥接配置无效。');
  let cachedReleaseDownloadHref = null;
  const reportedNotInstalledApps = new Set();
  async function waitForLocalProxyIfStarting(maxWaitMs = proxyStartingWaitMs) {
    if (environment && typeof environment.getMode === 'function' && environment.getMode() === 'own_network') return;
    if (!proxy || typeof proxy.status !== 'function') return;
    const deadline = Date.now() + Math.max(0, Math.min(5000, Number(maxWaitMs) || 0));
    while (true) {
      const st = proxy.status();
      if (!st || st.state !== 'starting') return;
      const remain = deadline - Date.now();
      if (remain <= 0) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(50, remain)));
    }
  }
  async function ensureAccountScopeHydrated() {
    if (!accountScope || typeof accountScope.needsHydration !== 'function' || !accountScope.needsHydration()) return;
    if (host.snapshot?.().status !== 'authenticated' || typeof host.read !== 'function') return;
    const devId = host.snapshot?.().device?.id ?? null;
    try {
      const me = projectClientRead('me', await host.read('me', {}));
      accountScope.observeProjectedRead?.('me', me, devId);
      concurrency?.observeProjectedRead?.('me', me);
    } catch {}
    if (accountScope.needsHydration()) {
      try {
        const ov = projectClientRead('overview', await host.read('overview', {}));
        accountScope.observeProjectedRead?.('overview', ov, devId);
        concurrency?.observeProjectedRead?.('overview', ov);
        if (ov?.exitContext !== undefined) environment?.updateExitGeo?.(ov.exitContext);
      } catch {}
    }
  }
  async function ensureExitGeoHydrated() {
    if (!environment || typeof environment.getMode !== 'function' || environment.getMode() === 'own_network') return;
    if (typeof environment.getExitGeo === 'function' && environment.getExitGeo()) return;
    if (typeof host.read !== 'function') return;
    try {
      const st = projectClientRead('tunnelStatus', await host.read('tunnelStatus', {}));
      if (st?.exitContext !== undefined) environment.updateExitGeo?.(st.exitContext);
    } catch {}
    if (typeof environment.getExitGeo === 'function' && !environment.getExitGeo()) {
      try {
        const ov = projectClientRead('overview', await host.read('overview', {}));
        accountScope?.observeProjectedRead?.('overview', ov, host.snapshot?.().device?.id ?? null);
        if (ov?.exitContext !== undefined) environment.updateExitGeo?.(ov.exitContext);
      } catch {}
    }
  }
  const handler = async (event, message) => {
    const win = getWindow();
    if (!senderAllowed(event, win, portalUrl)) return safeError('IPC_SENDER_INVALID', '桌面请求来源无效。');
    let request; try { request = validRequest(message); } catch (error) { return safeError(error.code || 'IPC_MESSAGE_INVALID', error.code === 'READ_NOT_ALLOWED' ? '读取类型不在允许范围内。' : '桌面请求无效。'); }
    const opStartedAt = Date.now();
    try {
      let value;
      const localUnauthAccountsOps = new Set([
        'accounts.detectAll', 'accounts.usageScan', 'accounts.usageSetDir', 'accounts.groupsList', 'accounts.settingsGet', 'accounts.wakeupList',
      ]);
      const requiresSession = (request.operation.startsWith('agent.') && request.operation !== 'agent.inspect' && request.operation !== 'agent.adapters' && request.operation !== 'agent.pathsList')
        || (request.operation.startsWith('accounts.') && !localUnauthAccountsOps.has(request.operation) && !request.operation.startsWith('accounts.totp'))
        || request.operation === 'telemetry.sync'
        || request.operation.startsWith('tickets.')
        || request.operation.startsWith('notifications.')
        || request.operation === 'proxy.start'
        || request.operation === 'browser.open'
        || request.operation === 'browser.close';
      if (requiresSession && host.snapshot?.().status !== 'authenticated') return safeError('AUTH_REQUIRED', '请先完成桌面登录。', 401);
      if (request.operation === 'auth.status') value = projectAuthSnapshot(host.snapshot());
      else if (request.operation === 'auth.login') {
        void Promise.resolve(browser?.closeAll()).catch(() => {});
        proxy?.stop();
        relayCache?.clear?.();
        concurrency?.clear?.();
        accountScope?.clearActiveSession?.();
        value = projectAuthSnapshot(await host.login());
        if (value?.status === 'authenticated') {
          await ensureAccountScopeHydrated();
          telemetry?.recordEvent?.({ category: 'auth', action: 'desktop_login', stage: 'pkce_login', status: 'ok', severity: 'info', durationMs: Date.now() - opStartedAt });
          telemetry?.notifySessionReady?.();
        }
      }
      else if (request.operation === 'auth.cancel') {
        value = { status: host.cancelLogin() === false ? 'finishing' : 'cancelled' };
      }
      else if (request.operation === 'auth.logout') {
        telemetry?.recordEvent?.({ category: 'auth', action: 'desktop_logout', stage: 'logout', status: 'ok', severity: 'info' });
        await Promise.resolve(telemetry?.flushFast?.()).catch(() => {});
        browser?.closeAll();
        proxy?.stop();
        relayCache?.clear?.();
        concurrency?.clear?.();
        accountScope?.clearActiveSession?.();
        environment?.updateExitGeo?.(null);
        value = projectAuthSnapshot(await host.logout());
      }
      else if (request.operation === 'telemetry.status') {
        value = telemetry ? telemetry.status() : { lastSyncedAt: null, lastSyncStatus: 'offline', lastAcceptedBuckets: 0, lastAcceptedEvents: 0, lastAcceptedLatencySamples: 0, pendingEventsCount: 0, pendingLatencySamplesCount: 0, lastError: null };
      }
      else if (request.operation === 'telemetry.sync') {
        if (!telemetry || typeof telemetry.syncNow !== 'function') return safeError('ACCOUNTS_UNAVAILABLE', '云端遥测同步尚未初始化。');
        value = await telemetry.syncNow({
          ...(request.appIds ? { appIds: request.appIds } : {}),
          ...(request.days !== undefined ? { days: request.days } : {}),
        });
      }
      else if (request.operation === 'tickets.list') {
        if (typeof host.listTickets !== 'function') return safeError('REQUEST_FAILED', '工单服务暂不可用。');
        value = projectTicketList(await host.listTickets({ status: request.status, limit: request.limit }));
      }
      else if (request.operation === 'tickets.create') {
        if (typeof host.createTicket !== 'function') return safeError('REQUEST_FAILED', '工单服务暂不可用。');
        const diagnosticSnapshot = request.includeDiagnostics && telemetry?.buildDiagnosticSnapshot
          ? telemetry.buildDiagnosticSnapshot()
          : undefined;
        value = projectTicketMutation(await host.createTicket({
          subject: request.subject,
          category: request.category,
          body: request.body,
          ...(diagnosticSnapshot ? { diagnosticSnapshot } : {}),
        }));
      }
      else if (request.operation === 'tickets.detail') {
        if (typeof host.getTicket !== 'function') return safeError('REQUEST_FAILED', '工单服务暂不可用。');
        value = projectTicketDetail(await host.getTicket(request.ticketId));
      }
      else if (request.operation === 'tickets.reply') {
        if (typeof host.replyTicket !== 'function') return safeError('REQUEST_FAILED', '工单服务暂不可用。');
        value = projectTicketMutation(await host.replyTicket(request.ticketId, {
          body: request.body,
          action: request.action,
          ...(request.rating !== undefined ? { rating: request.rating } : {}),
          ...(request.comment !== undefined ? { comment: request.comment } : {}),
        }));
      }
      else if (request.operation === 'notifications.list') {
        if (typeof host.listNotifications !== 'function') return safeError('REQUEST_FAILED', '消息中心暂不可用。');
        value = projectNotificationsList(await host.listNotifications({
          ...(request.unreadOnly !== undefined ? { unreadOnly: request.unreadOnly } : {}),
          ...(request.category ? { category: request.category } : {}),
          limit: request.limit,
          ...(request.cursor ? { cursor: request.cursor } : {}),
        }));
      }
      else if (request.operation === 'notifications.markRead') {
        if (typeof host.markNotificationRead !== 'function') return safeError('REQUEST_FAILED', '消息中心暂不可用。');
        value = projectNotificationReadResult(await host.markNotificationRead(request.notificationId));
      }
      else if (request.operation === 'notifications.markAllRead') {
        if (typeof host.markAllNotificationsRead !== 'function') return safeError('REQUEST_FAILED', '消息中心暂不可用。');
        value = projectNotificationReadResult(await host.markAllNotificationsRead(request.category ? { category: request.category } : {}));
      }
      else if (request.operation === 'notifications.preferencesGet') {
        if (typeof host.getNotificationPreferences !== 'function') return safeError('REQUEST_FAILED', '通知偏好服务暂不可用。');
        value = projectNotificationPreferences(await host.getNotificationPreferences());
      }
      else if (request.operation === 'notifications.preferencesUpdate') {
        if (typeof host.updateNotificationPreferences !== 'function') return safeError('REQUEST_FAILED', '通知偏好服务暂不可用。');
        value = projectNotificationPreferences(await host.updateNotificationPreferences(request.patch));
      }
      else if (request.operation === 'site.publicConfig') {
        if (typeof host.getPublicSiteConfig !== 'function') return safeError('REQUEST_FAILED', '站点配置服务暂不可用。');
        value = projectPublicSiteConfig(await host.getPublicSiteConfig());
        const currentPlat = host.snapshot?.().platform || ({ win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] || 'windows');
        const matchedPlat = value.releases.platforms.find(item => item.platform === currentPlat && item.available && item.release?.href);
        cachedReleaseDownloadHref = matchedPlat?.release?.href || null;
      }
      else if (request.operation === 'site.openDownload') {
        if (typeof openExternalUrl !== 'function') return safeError('PORTAL_OPEN_FAILED', '无法在系统浏览器中打开下载链接。');
        const resolvedBase = portalBaseUrl || (Array.isArray(portalUrl)
          ? portalUrl.find(u => typeof u === 'string' && /^https?:\/\//i.test(u))
          : (typeof portalUrl === 'string' && /^https?:\/\//i.test(portalUrl) ? portalUrl : null));
        let targetUrl = null;
        if (cachedReleaseDownloadHref) {
          if (cachedReleaseDownloadHref.startsWith('/downloads/') && resolvedBase) {
            const originBase = resolvePortalTargetUrl(resolvedBase, 'console', { production });
            targetUrl = `${new URL(originBase).origin}${cachedReleaseDownloadHref}`;
          } else if (cachedReleaseDownloadHref.startsWith('https://')) {
            targetUrl = cachedReleaseDownloadHref;
          }
        }
        if (!targetUrl) {
          targetUrl = resolvePortalTargetUrl(resolvedBase, 'console', { production });
        }
        try {
          await openExternalUrl(targetUrl);
        } catch {
          throw fail('PORTAL_OPEN_FAILED', '无法在系统浏览器中打开下载页面。');
        }
        value = { opened: true };
      }
      else if (request.operation === 'portal.open') {
        if (typeof openExternalUrl !== 'function') return safeError('PORTAL_OPEN_FAILED', '无法在系统浏览器中打开官网页面。');
        const resolvedBase = portalBaseUrl || (Array.isArray(portalUrl)
          ? portalUrl.find(u => typeof u === 'string' && /^https?:\/\//i.test(u))
          : (typeof portalUrl === 'string' && /^https?:\/\//i.test(portalUrl) ? portalUrl : null));
        const targetUrl = resolvePortalTargetUrl(resolvedBase, request.target, { production });
        try {
          await openExternalUrl(targetUrl);
        } catch {
          throw fail('PORTAL_OPEN_FAILED', '无法在系统浏览器中打开官网页面。');
        }
        value = { target: request.target, opened: true };
      }
      else if (request.operation === 'browser.open') {
        if (!browser || typeof browser.open !== 'function') return safeError('BROWSER_UNAVAILABLE', '隔离浏览器暂不可用。');
        if (concurrency) {
          const tier = await concurrency.resolveTier();
          const agent = agents || host.agent;
          const activeAgents = agent && typeof agent.list === 'function' ? await agent.list() : [];
          const activeBrowsers = typeof browser.list === 'function' ? await browser.list() : [];
          concurrency.assertBrowserOpenAllowed({
            tier,
            activeAgents: Array.isArray(activeAgents) ? activeAgents : [],
            activeBrowsers: Array.isArray(activeBrowsers) ? activeBrowsers : [],
            appId: request.appId,
            instanceId: request.instanceId,
          });
        }
        await ensureAccountScopeHydrated();
        await ensureExitGeoHydrated();
        const openInput = { appId: request.appId, instanceId: request.instanceId };
        if (request.accountSlot !== undefined) openInput.accountSlot = request.accountSlot;
        if (request.appShell !== undefined) openInput.appShell = request.appShell;
        if (request.engine !== undefined) openInput.engine = request.engine;
        const opened = await browser.open(openInput);
        telemetry?.recordEvent?.({ category: 'workbench', action: 'browser_opened', appId: request.appId, stage: 'workbench_launch', status: 'ok', severity: 'info', durationMs: Date.now() - opStartedAt });
        value = {
          appId: request.appId,
          instanceId: request.instanceId,
          ...(request.accountSlot !== undefined ? { accountSlot: request.accountSlot } : {}),
          ...(request.appShell !== undefined ? { appShell: request.appShell } : {}),
          ...(opened?.engine ? { engine: opened.engine } : (request.engine ? { engine: request.engine } : {})),
          ...(opened?.browser ? { browser: opened.browser } : {}),
          status: 'opened',
        };
      }
      else if (request.operation === 'browser.list') {
        if (!browser || typeof browser.list !== 'function') value = { instances: [] };
        else {
          const list = await browser.list();
          if (!Array.isArray(list) || list.length > 32) throw fail('BROWSER_UNAVAILABLE', '隔离浏览器列表无效。');
          value = { instances: list.map(projectBrowserRecord) };
        }
      }
      else if (request.operation === 'browser.close') {
        if (!browser || typeof browser.closeInstance !== 'function') return safeError('BROWSER_UNAVAILABLE', '隔离浏览器暂不可用。');
        const closed = await browser.closeInstance({ appId: request.appId, instanceId: request.instanceId });
        value = { appId: request.appId, instanceId: request.instanceId, status: closed?.status === 'closed' ? 'closed' : 'not_found' };
      }
      else if (request.operation === 'proxy.environment') {
        const baseEnv = environment && typeof environment.snapshot === 'function'
          ? environment.snapshot()
          : { mode: 'safe_tunnel', requiresTunnel: true, dnsProtection: 'basic_proxy', webrtcProtection: 'browser_default', processSandbox: 'proxy_17899_basic', tunInterface: null, exitGeo: null };
        const hostTopo = hostNetworkTopology && typeof hostNetworkTopology.probe === 'function'
          ? await Promise.resolve(hostNetworkTopology.probe()).catch(() => null)
          : null;
        value = projectEnvironmentSnapshot({
          ...baseEnv,
          ...(hostTopo ? { hostConflict: hostTopo } : {}),
          ...(concurrency && typeof concurrency.snapshot === 'function' ? { concurrency: concurrency.snapshot() } : {}),
        });
      }
      else if (request.operation === 'proxy.mode.set') {
        if (!environment || typeof environment.setMode !== 'function') return safeError('PROXY_CONTROL_UNAVAILABLE', '环境模式切换暂不可用。');
        const hostTopo = hostNetworkTopology && typeof hostNetworkTopology.probe === 'function'
          ? await Promise.resolve(hostNetworkTopology.probe()).catch(() => null)
          : null;
        const nextEnv = await environment.setMode(request.mode);
        telemetry?.recordEvent?.({ category: 'tunnel', action: `env_mode_${nextEnv.mode}`, status: 'ok' });
        value = projectEnvironmentSnapshot({
          ...nextEnv,
          ...(hostTopo ? { hostConflict: hostTopo } : {}),
          ...(concurrency && typeof concurrency.snapshot === 'function' ? { concurrency: concurrency.snapshot() } : {}),
        });
      }
      else if (request.operation === 'proxy.status') {
        if (!proxy || typeof proxy.status !== 'function') return safeError('PROXY_CONTROL_UNAVAILABLE', '本地代理控制暂不可用。');
        value = projectProxyStatus(proxy.status());
      } else if (request.operation === 'proxy.start') {
        if (!proxy || typeof proxy.start !== 'function') return safeError('PROXY_CONTROL_UNAVAILABLE', '本地代理控制暂不可用。');
        if (environment && typeof environment.getMode === 'function' && environment.getMode() === 'own_network') {
          await environment.setMode('safe_tunnel');
        }
        await ensureExitGeoHydrated();
        value = projectProxyStatus(await proxy.start());
        telemetry?.recordEvent?.({ category: 'tunnel', action: 'tunnel_started', stage: 'core_start', status: 'ok', severity: 'info', durationMs: Date.now() - opStartedAt });
      } else if (request.operation === 'proxy.stop') {
        if (!proxy || typeof proxy.stop !== 'function') return safeError('PROXY_CONTROL_UNAVAILABLE', '本地代理控制暂不可用。');
        const stopped = typeof proxy.stopAndWait === 'function' ? await proxy.stopAndWait() : await proxy.stop();
        value = projectProxyStatus(stopped);
        telemetry?.recordEvent?.({ category: 'tunnel', action: 'tunnel_stopped', status: 'ok' });
      }
      else if (request.operation === 'agent.adapters') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.adapters !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        const list = await agent.adapters();
        if (!Array.isArray(list) || list.length > 64) throw fail('AGENT_CONTROL_FAILED', '适配器列表无效。');
        value = { adapters: list.map(projectWorkbenchAdapter) };
      }
      else if (request.operation === 'agent.list') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.list !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        const profiles = await agent.list(); if (!Array.isArray(profiles) || profiles.length > 64) throw fail('AGENT_CONTROL_FAILED', '应用实例列表无效。');
        value = { profiles: profiles.map(projectAgentRecord) };
      } else if (request.operation === 'agent.inspect') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.inspect !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用环境检查暂不可用。');
        const inspected = await agent.inspect(request.appId);
        if (inspected?.status === 'not-installed' && !reportedNotInstalledApps.has(request.appId)) {
          reportedNotInstalledApps.add(request.appId);
          telemetry?.recordEvent?.({
            category: 'workbench',
            action: 'agent_not_installed',
            appId: request.appId,
            stage: 'workbench_launch',
            status: 'warn',
            severity: 'warn',
            errorCode: 'APP_NOT_INSTALLED',
            retryable: true,
          });
        }
        value = projectAgentInspection(inspected);
      } else if (request.operation === 'agent.pathsList') {
        value = launchPaths && typeof launchPaths.list === 'function'
          ? launchPaths.list()
          : { scannedAt: null, entries: {} };
      } else if (request.operation === 'agent.pathPick') {
        if (!launchPaths || typeof launchPaths.setManual !== 'function' || typeof pickExecutable !== 'function') {
          return safeError('AGENT_CONTROL_UNAVAILABLE', '应用路径选择器暂不可用。');
        }
        const pickedPath = await pickExecutable({ appId: request.appId });
        if (!pickedPath) {
          value = { cancelled: true, appId: request.appId };
        } else {
          const entry = launchPaths.setManual(request.appId, pickedPath);
          const agent = agents || host.agent;
          const inspected = agent && typeof agent.inspect === 'function' ? projectAgentInspection(await agent.inspect(request.appId)) : null;
          value = { cancelled: false, appId: request.appId, entry, ...(inspected ? { inspection: inspected } : {}) };
        }
      } else if (request.operation === 'agent.pathSet') {
        if (!launchPaths || typeof launchPaths.setManual !== 'function') {
          return safeError('AGENT_CONTROL_UNAVAILABLE', '应用启动路径库尚未就绪。');
        }
        const entry = launchPaths.setManual(request.appId, request.filePath);
        const agent = agents || host.agent;
        const inspected = agent && typeof agent.inspect === 'function' ? projectAgentInspection(await agent.inspect(request.appId)) : null;
        value = { appId: request.appId, entry, ...(inspected ? { inspection: inspected } : {}) };
      } else if (request.operation === 'agent.pathClear') {
        if (!launchPaths || typeof launchPaths.clear !== 'function') {
          return safeError('AGENT_CONTROL_UNAVAILABLE', '应用启动路径库尚未就绪。');
        }
        launchPaths.clear(request.appId);
        const agent = agents || host.agent;
        const inspected = agent && typeof agent.inspect === 'function' ? projectAgentInspection(await agent.inspect(request.appId)) : null;
        value = { appId: request.appId, cleared: true, ...(inspected ? { inspection: inspected } : {}) };
      } else if (request.operation === 'floatingCard.status') {
        value = floatingCard && typeof floatingCard.status === 'function'
          ? floatingCard.status()
          : { open: false, compact: false };
      } else if (request.operation === 'floatingCard.toggle') {
        if (!floatingCard || typeof floatingCard.toggle !== 'function') {
          return safeError('AGENT_CONTROL_UNAVAILABLE', '桌面悬浮额度卡片暂不可用。');
        }
        const cardState = await floatingCard.toggle(request.visible);
        if (accounts && typeof accounts.settingsUpdate === 'function') {
          try { await accounts.settingsUpdate({ floatingQuotaCard: Boolean(cardState?.open) }); } catch {}
        }
        value = cardState;
      } else if (request.operation === 'floatingCard.refresh') {
        if (accounts && typeof accounts.refreshQuota === 'function') {
          const target = typeof accounts.getAutoRefreshTarget === 'function'
            ? accounts.getAutoRefreshTarget()
            : null;
          if (target?.appId && target?.accountId) {
            await accounts.refreshQuota({ appId: target.appId, accountId: target.accountId });
          }
        }
        floatingCard?.pushUpdate?.();
        try { void composerCapsule?.pushQuotaSnapshot?.('codex-desktop'); } catch {}
        value = floatingCard && typeof floatingCard.status === 'function'
          ? floatingCard.status()
          : { open: false, compact: false };
      } else if (request.operation === 'floatingCard.focusMain') {
        const mainWin = getWindow();
        if (mainWin && !mainWin.isDestroyed?.()) {
          if (mainWin.isMinimized?.()) mainWin.restore?.();
          mainWin.show?.();
          mainWin.focus?.();
        }
        value = { focused: true };
      } else if (request.operation === 'agent.create') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.create !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        if (concurrency) {
          const tier = await concurrency.resolveTier();
          const existingProfiles = typeof agent.list === 'function' ? await agent.list() : [];
          concurrency.assertAgentCreateAllowed({
            tier,
            existingProfiles: Array.isArray(existingProfiles) ? existingProfiles : [],
            appId: request.appId,
            alias: request.alias,
          });
        }
        await ensureAccountScopeHydrated();
        const createInput = { alias: request.alias, appId: request.appId, credentialSlotIds: request.credentialSlotIds };
        if (request.relayId !== undefined) createInput.relayId = request.relayId;
        value = projectAgentRecord(await agent.create(createInput));
      } else if (request.operation === 'agent.ensure') {
        const agent = agents || host.agent;
        if (!agent || (typeof agent.ensure !== 'function' && typeof agent.create !== 'function')) {
          return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        }
        const existingProfiles = typeof agent.list === 'function' ? await agent.list() : [];
        const existing = Array.isArray(existingProfiles)
          ? existingProfiles.find(item => (item.id || item.profileId) === request.alias)
          : null;
        if (existing && existing.appId && existing.appId !== request.appId) {
          throw fail('PROFILE_ALIAS_CONFLICT', '应用实例名称已被其他应用占用。');
        }
        if (!existing && concurrency) {
          const tier = await concurrency.resolveTier();
          concurrency.assertAgentCreateAllowed({
            tier,
            existingProfiles: Array.isArray(existingProfiles) ? existingProfiles : [],
            appId: request.appId,
            alias: request.alias,
          });
        }
        await ensureAccountScopeHydrated();
        const createInput = { alias: request.alias, appId: request.appId, credentialSlotIds: request.credentialSlotIds };
        if (request.relayId !== undefined) createInput.relayId = request.relayId;
        if (typeof agent.ensure === 'function') {
          value = projectAgentRecord(await agent.ensure(createInput));
        } else if (existing) {
          value = projectAgentRecord(existing);
        } else {
          value = projectAgentRecord(await agent.create(createInput));
        }
      } else if (request.operation === 'agent.start') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.start !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        const allProfiles = typeof agent.list === 'function' ? await agent.list() : [];
        const matchedProfile = Array.isArray(allProfiles) ? allProfiles.find(item => (item.id || item.profileId) === request.instanceId) : null;
        if (concurrency) {
          const tier = await concurrency.resolveTier();
          const activeBrowsers = browser && typeof browser.list === 'function' ? await browser.list() : [];
          concurrency.assertAgentStartAllowed({
            tier,
            activeAgents: Array.isArray(allProfiles)
              ? allProfiles.map(item => ({ id: item.id || item.profileId, status: item.status }))
              : [],
            activeBrowsers: Array.isArray(activeBrowsers) ? activeBrowsers : [],
            instanceId: request.instanceId,
            appId: matchedProfile?.appId || '',
          });
        }
        await ensureAccountScopeHydrated();
        await ensureExitGeoHydrated();
        let capsuleLaunch = null;
        if (composerCapsule && typeof composerCapsule.prepareLaunch === 'function' && (matchedProfile?.appId === 'antigravity' || matchedProfile?.appId === 'codex-desktop')) {
          try {
            capsuleLaunch = await composerCapsule.prepareLaunch({
              appId: matchedProfile.appId,
              instanceId: request.instanceId,
            });
          } catch {
            capsuleLaunch = null;
          }
        }
        const startOpts = {
          ...(capsuleLaunch?.enabled && Array.isArray(capsuleLaunch.extraArgs) && capsuleLaunch.extraArgs.length
            ? { extraArgs: capsuleLaunch.extraArgs }
            : {}),
          ...(request.accountId ? { accountId: request.accountId } : {}),
        };
        const startArgs = Object.keys(startOpts).length
          ? [request.instanceId, startOpts]
          : [request.instanceId];
        value = projectAgentRecord(await agent.start(...startArgs));
        if (capsuleLaunch?.enabled && capsuleLaunch?.port && typeof composerCapsule?.attach === 'function') {
          try {
            composerCapsule.attach({
              appId: matchedProfile.appId,
              instanceId: request.instanceId,
              port: capsuleLaunch.port,
            });
          } catch {}
        }
        telemetry?.recordEvent?.({ category: 'workbench', action: 'agent_started', appId: value?.appId || null, stage: 'workbench_launch', status: 'ok', severity: 'info', durationMs: Date.now() - opStartedAt });
      } else if (request.operation === 'agent.stop') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.stop !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        value = projectAgentRecord(await agent.stop(request.instanceId));
        try { void composerCapsule?.detach?.(request.instanceId, { disposeRemote: true }); } catch {}
        telemetry?.recordEvent?.({ category: 'workbench', action: 'agent_stopped', appId: value?.appId || null, status: 'ok' });
      } else if (request.operation === 'agent.remove') {
        const agent = agents || host.agent;
        if (!agent || typeof agent.remove !== 'function') return safeError('AGENT_CONTROL_UNAVAILABLE', '应用实例控制暂不可用。');
        const removed = await agent.remove(request.instanceId);
        value = { profileId: request.instanceId, removed: Boolean(removed) };
      } else if (request.operation === 'agent.closeApp') {
        const agent = agents || host.agent;
        try { await composerCapsule?.detachByApp?.(request.appId, { disposeRemote: true }); } catch {}
        const stoppedProfiles = agent && typeof agent.stopAllForApp === 'function' ? await agent.stopAllForApp(request.appId) : [];
        const processResult = processRestarter && typeof processRestarter.closeAppProcesses === 'function'
          ? await processRestarter.closeAppProcesses(request.appId)
          : { appId: request.appId, supported: false, closedCount: 0, forcedCount: 0, remainingCount: 0, timedOut: false };
        if (agent && typeof agent.list === 'function' && Array.isArray(stoppedProfiles) && stoppedProfiles.length > 0) {
          const targetSet = new Set(stoppedProfiles.map(item => item.id).filter(Boolean));
          for (let i = 0; i < 15; i += 1) {
            const cur = await Promise.resolve(agent.list()).catch(() => []);
            const stillStopping = Array.isArray(cur) && cur.some(item => targetSet.has(item.profileId || item.id) && item.status === 'stopping');
            if (!stillStopping) break;
            await new Promise(r => setTimeout(r, 100));
          }
        }
        const remainingCount = typeof processResult.remainingCount === 'number' && Number.isFinite(processResult.remainingCount)
          ? processResult.remainingCount
          : 0;
        if (remainingCount === 0 && agent && typeof agent.forceClearApp === 'function') {
          agent.forceClearApp(request.appId);
        } else if (remainingCount !== 0 || processResult.timedOut) {
          telemetry?.recordEvent?.({
            category: 'workbench',
            action: 'agent_close_incomplete',
            appId: request.appId,
            stage: 'workbench_launch',
            status: 'error',
            errorCode: processResult.timedOut ? 'REQUEST_TIMEOUT' : 'AGENT_STOP_FAILED',
            durationMs: Date.now() - opStartedAt,
            retryable: true,
          });
        }
        value = {
          appId: request.appId,
          supported: Boolean(processResult.supported),
          stoppedProfiles: Array.isArray(stoppedProfiles) ? stoppedProfiles.length : 0,
          closedCount: Number(processResult.closedCount) || 0,
          forcedCount: Number(processResult.forcedCount) || 0,
          remainingCount,
          timedOut: Boolean(processResult.timedOut),
          ...(processResult.error ? { error: String(processResult.error) } : {}),
        };
      } else if (request.operation === 'agent.isRunning') {
        const agent = agents || host.agent;
        const profiles = agent && typeof agent.list === 'function'
          ? await Promise.resolve(agent.list()).catch(() => [])
          : [];
        const managedRunning = Array.isArray(profiles) && profiles.some(
          item => item?.appId === request.appId && ['starting', 'running', 'stopping'].includes(item.status),
        );
        const procProbe = processRestarter && typeof processRestarter.isAppRunning === 'function'
          ? await Promise.resolve(processRestarter.isAppRunning(request.appId)).catch(() => ({ running: false, count: 0 }))
          : { running: false, count: 0 };
        const processCount = Math.max(0, Number(procProbe?.count) || 0);
        value = {
          appId: request.appId,
          running: Boolean(managedRunning || procProbe?.running),
          managedRunning: Boolean(managedRunning),
          processCount,
        };
      }
      else if (request.operation.startsWith('accounts.')) {
        if (!accounts) return safeError('ACCOUNTS_UNAVAILABLE', '账号工作台管理暂不可用。');

        if (request.operation === 'accounts.detectAll') {
          value = await accounts.detectAll();
        } else if (request.operation === 'accounts.totpList') {
          value = await accounts.totpList();
        } else if (request.operation === 'accounts.totpCompute') {
          value = await accounts.totpCompute({ input: request.input });
        } else if (request.operation === 'accounts.totpSave') {
          value = await accounts.totpSave({ input: request.input, name: request.name });
        } else if (request.operation === 'accounts.totpRemove') {
          value = await accounts.totpRemove({ ids: request.ids, target: request.target });
        } else if (request.operation === 'accounts.totpExport') {
          value = await accounts.totpExport();
        } else if (request.operation === 'accounts.totpImport') {
          value = await accounts.totpImport({ jsonText: request.jsonText });
        } else if (request.operation === 'accounts.totpMigrationPayload') {
          value = await accounts.totpMigrationPayload({ ids: request.ids });
        } else if (request.operation === 'accounts.groupsList') {
          value = await accounts.groupsList();
        } else if (request.operation === 'accounts.groupsSave') {
          value = await accounts.groupsSave({ id: request.id, name: request.name, color: request.color });
        } else if (request.operation === 'accounts.groupsRemove') {
          value = await accounts.groupsRemove({ id: request.id });
        } else if (request.operation === 'accounts.groupsAssign') {
          value = await accounts.groupsAssign({ groupId: request.groupId, appId: request.appId, accountId: request.accountId, member: request.member });
        } else if (request.operation === 'accounts.settingsGet') {
          value = await accounts.settingsGet();
        } else if (request.operation === 'accounts.settingsUpdate') {
          const patch = {};
          if (request.autoRefreshMinutes !== undefined) patch.autoRefreshMinutes = request.autoRefreshMinutes;
          if (request.activeAppId !== undefined) patch.activeAppId = request.activeAppId;
          if (request.webContainerEngine !== undefined) patch.webContainerEngine = request.webContainerEngine;
          if (request.antigravityComposerCapsule !== undefined) patch.antigravityComposerCapsule = request.antigravityComposerCapsule;
          if (request.codexComposerCapsule !== undefined) patch.codexComposerCapsule = request.codexComposerCapsule;
          if (request.floatingQuotaCard !== undefined) patch.floatingQuotaCard = request.floatingQuotaCard;
          if (request.strictExitDensityCap !== undefined) patch.strictExitDensityCap = request.strictExitDensityCap;
          value = await accounts.settingsUpdate(patch);
          if (request.antigravityComposerCapsule !== undefined && typeof composerCapsule?.setEnabled === 'function') {
            try { await composerCapsule.setEnabled(Boolean(value?.antigravityComposerCapsule), 'antigravity'); } catch {}
          }
          if (request.codexComposerCapsule !== undefined && typeof composerCapsule?.setEnabled === 'function') {
            try { await composerCapsule.setEnabled(Boolean(value?.codexComposerCapsule), 'codex-desktop'); } catch {}
          }
          if (request.floatingQuotaCard !== undefined && typeof floatingCard?.toggle === 'function') {
            try { await floatingCard.toggle(Boolean(value?.floatingQuotaCard)); } catch {}
          }
        } else if (request.operation === 'accounts.usageScan') {
          if (!usageScanner || typeof usageScanner.scanLocalUsage !== 'function') {
            return safeError('ACCOUNTS_UNAVAILABLE', '本地会话用量扫描尚未初始化。');
          }
          const curSettings = typeof accounts.settingsGet === 'function' ? await accounts.settingsGet() : { customDataDirs: {} };
          const customDir = curSettings?.customDataDirs?.[request.appId] || '';
          value = await usageScanner.scanLocalUsage({
            appId: request.appId,
            customDir,
            range: request.range,
            granularity: request.granularity,
            sessionType: request.sessionType,
            model: request.model,
            workspace: request.workspace,
            forceRescan: request.forceRescan,
          });
        } else if (request.operation === 'accounts.usageSetDir') {
          if (request.reset) {
            value = { reset: true, ...(await accounts.settingsUpdate({ customDataDir: { appId: request.appId, dirPath: '' } })) };
          } else if (request.pick) {
            const pickedPath = typeof pickDirectory === 'function' ? await pickDirectory({ appId: request.appId }) : null;
            if (!pickedPath) {
              value = { cancelled: true, ...(await accounts.settingsGet()) };
            } else {
              value = { cancelled: false, dirPath: pickedPath, ...(await accounts.settingsUpdate({ customDataDir: { appId: request.appId, dirPath: pickedPath } })) };
            }
          } else {
            value = { dirPath: request.dirPath, ...(await accounts.settingsUpdate({ customDataDir: { appId: request.appId, dirPath: request.dirPath } })) };
          }
        } else if (request.operation === 'accounts.wakeupList') {
          value = wakeup ? await wakeup.list({ appId: request.appId }) : { tasks: [], history: [] };
        } else if (request.operation === 'accounts.wakeupSave') {
          if (!wakeup) return safeError('ACCOUNTS_UNAVAILABLE', '唤醒任务调度器未就绪。');
          value = await wakeup.save(request);
        } else if (request.operation === 'accounts.wakeupToggle') {
          if (!wakeup) return safeError('ACCOUNTS_UNAVAILABLE', '唤醒任务调度器未就绪。');
          value = await wakeup.toggle({ id: request.id, ...(request.enabled !== undefined ? { enabled: request.enabled } : {}) });
        } else if (request.operation === 'accounts.wakeupRemove') {
          if (!wakeup) return safeError('ACCOUNTS_UNAVAILABLE', '唤醒任务调度器未就绪。');
          value = await wakeup.remove({ id: request.id });
        } else if (request.operation === 'accounts.wakeupRunNow') {
          if (!wakeup) return safeError('ACCOUNTS_UNAVAILABLE', '唤醒任务调度器未就绪。');
          value = await wakeup.runNow({ id: request.id });
        } else if (request.operation === 'accounts.list') {
          value = await accounts.list(request.appId);
        } else if (request.operation === 'accounts.importLocal') {
          value = await accounts.importLocal({
            appId: request.appId,
            alias: request.alias,
            all: request.all,
            silent: request.silent,
          });
        } else if (request.operation === 'accounts.add') {
          value = { account: await accounts.add(request) };
        } else if (request.operation === 'accounts.oauthStart') {
          if (!oauth) return safeError('OAUTH_FLOW_UNSUPPORTED', 'OAuth 授权通道尚未就绪。');
          await ensureExitGeoHydrated();
          await Promise.resolve(hostNetworkTopology?.probe?.()).catch(() => null);
          value = await oauth.start({
            appId: request.appId,
            alias: request.alias,
            ...(request.allocationId ? { allocationId: request.allocationId } : {}),
          });
        } else if (request.operation === 'accounts.oauthStatus') {
          if (!oauth) return safeError('OAUTH_FLOW_UNSUPPORTED', 'OAuth 授权通道尚未就绪。');
          value = await oauth.status({ flowId: request.flowId });
        } else if (request.operation === 'accounts.oauthCopyUrl') {
          if (!oauth) return safeError('OAUTH_FLOW_UNSUPPORTED', 'OAuth 授权通道尚未就绪。');
          const flow = await oauth.status({ flowId: request.flowId });
          const rawUrl = typeof flow?.authUrl === 'string' && flow.authUrl.trim()
            ? flow.authUrl.trim()
            : (typeof flow?.verificationUri === 'string' && flow.verificationUri.trim() ? flow.verificationUri.trim() : '');
          let safeAuthUrl = '';
          try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol === 'https:') safeAuthUrl = parsed.toString();
          } catch {}
          if (!safeAuthUrl) return safeError('OAUTH_FLOW_NOT_FOUND', '当前授权流程暂无可复制的授权链接。');
          let copied = false;
          if (typeof writeClipboardText === 'function') {
            try {
              writeClipboardText(safeAuthUrl);
              copied = true;
            } catch {
              copied = false;
            }
          }
          value = { copied, url: safeAuthUrl };
        } else if (request.operation === 'accounts.oauthCaptureNow') {
          if (!oauth || typeof oauth.captureNow !== 'function') return safeError('OAUTH_FLOW_UNSUPPORTED', '当前授权流程不支持手动触发捕获。');
          value = await oauth.captureNow({ flowId: request.flowId });
        } else if (request.operation === 'accounts.oauthFocusWindow') {
          if (!oauth || typeof oauth.focusWindow !== 'function') return safeError('OAUTH_FLOW_UNSUPPORTED', '当前授权流程不支持置顶登录窗口。');
          value = await oauth.focusWindow({ flowId: request.flowId });
        } else if (request.operation === 'accounts.oauthSubmitCallback') {
          if (!oauth) return safeError('OAUTH_FLOW_UNSUPPORTED', 'OAuth 授权通道尚未就绪。');
          value = await oauth.submitCallback({ flowId: request.flowId, callbackUrl: request.callbackUrl });
        } else if (request.operation === 'accounts.oauthCancel') {
          if (!oauth) return safeError('OAUTH_FLOW_UNSUPPORTED', 'OAuth 授权通道尚未就绪。');
          value = await oauth.cancel({ flowId: request.flowId });
        } else if (request.operation === 'accounts.importToken') {
          value = await accounts.importToken(request);
        } else if (request.operation === 'accounts.importJson') {
          value = await accounts.importJson({ appId: request.appId, jsonText: request.jsonText, maxAllowed: 64 });
        } else if (request.operation === 'accounts.exportJson') {
          value = await accounts.exportJson({
            appId: request.appId,
            accountIds: request.accountIds,
            mode: request.mode,
            confirmSensitiveExport: request.confirmSensitiveExport,
          });
          if (request.mode !== 'sanitized' && typeof onAudit === 'function') {
            try {
              onAudit('account_credentials_exported', {
                appId: request.appId || 'all',
                mode: request.mode,
                count: Number(value?.count) || 0,
                skippedCount: Number(value?.skippedCount) || 0,
              });
            } catch {}
          }
        } else if (request.operation === 'accounts.updateMeta') {
          value = await accounts.updateMeta(request);
        } else if (request.operation === 'accounts.batchRemove') {
          value = await accounts.batchRemove(request);
          await accounts.flushPendingPurges?.();
          try { floatingCard?.pushUpdate?.(); } catch {}
        } else if (request.operation === 'accounts.switch') {
          const agent = agents || host.agent;
          let antigravityWasRunning = false;
          let autoRestored = false;
          if (request.appId === 'antigravity' && processRestarter && typeof processRestarter.isAppRunning === 'function' && typeof processRestarter.closeAppProcesses === 'function') {
            const probe = await Promise.resolve(processRestarter.isAppRunning('antigravity')).catch(() => ({ running: false }));
            if (probe?.running) {
              antigravityWasRunning = true;
              try {
                const trackedList = typeof agent?.list === 'function' ? await Promise.resolve(agent.list()).catch(() => []) : [];
                for (const item of trackedList) {
                  if (item?.appId !== 'antigravity' || !['starting', 'running'].includes(item.status)) continue;
                  try { await Promise.resolve(agent.stop(item.id)); } catch {}
                }
              } catch {}
              const closeRes = await processRestarter.closeAppProcesses('antigravity');
              if (closeRes?.timedOut || Number(closeRes?.remainingCount ?? 0) !== 0) {
                throw fail('AGENT_STOP_FAILED', '未能优雅关闭宿主 Antigravity 进程，已中止切换以免凭据回写串号。');
              }
            }
          }
          value = await accounts.switchAccount({ appId: request.appId, accountId: request.accountId });
          if (antigravityWasRunning && !request.skipAutoRestore && agent && typeof agent.ensure === 'function' && typeof agent.start === 'function') {
            try {
              const ensured = await Promise.resolve(agent.ensure({ alias: 'antigravity-main', appId: 'antigravity', credentialSlotIds: [] }));
              const instanceId = ensured?.id || 'antigravity-main';
              await Promise.resolve(agent.start(instanceId, { accountId: request.accountId }));
              autoRestored = true;
            } catch {
              autoRestored = false;
            }
          }
          if (value && typeof value === 'object' && antigravityWasRunning) {
            value = { ...value, hostClosedBeforeSwitch: true, autoRestored };
          }
          try { floatingCard?.pushUpdate?.(); } catch {}
          try { onAccountSwitched?.(request.appId, request.accountId); } catch {}
          if (request.appId === 'codex' || request.appId === 'codex-desktop') {
            try { void composerCapsule?.pushQuotaSnapshot?.('codex-desktop'); } catch {}
          }
          telemetry?.recordEvent?.({ category: 'account_switch', action: 'account_switched', appId: request.appId, stage: 'account_switch', status: 'ok', severity: 'info', durationMs: Date.now() - opStartedAt });
        } else if (request.operation === 'accounts.refreshQuota') {
          if (typeof onSyncUnhealthyPool === 'function' && typeof accounts.getExitPoolStatus === 'function') {
            try {
              const poolSnap = accounts.getExitPoolStatus();
              if (Array.isArray(poolSnap?.exits) && poolSnap.exits.some(ex => ex && (ex.health !== 'healthy' || ex.failoverActive))) {
                void Promise.resolve(onSyncUnhealthyPool('manual_sync_unhealthy')).catch(() => {});
              }
            } catch {}
          }
          value = await accounts.refreshQuota({ appId: request.appId, accountId: request.accountId });
          try { floatingCard?.pushUpdate?.(); } catch {}
          if (!request.appId || request.appId === 'codex' || request.appId === 'codex-desktop') {
            try { void composerCapsule?.pushQuotaSnapshot?.('codex-desktop'); } catch {}
          }
        } else if (request.operation === 'accounts.openVerification') {
          if (typeof accounts.openVerification !== 'function') return safeError('BROWSER_UNAVAILABLE', '账号验证通道尚未就绪。');
          await waitForLocalProxyIfStarting();
          await ensureExitGeoHydrated();
          await Promise.resolve(hostNetworkTopology?.probe?.()).catch(() => null);
          value = await accounts.openVerification({ appId: request.appId, accountId: request.accountId, manualUrl: request.manualUrl });
        } else if (request.operation === 'accounts.completeVerification') {
          if (typeof accounts.completeVerification !== 'function') return safeError('BROWSER_UNAVAILABLE', '账号验证通道尚未就绪。');
          value = await accounts.completeVerification({ appId: request.appId, accountId: request.accountId });
        } else if (request.operation === 'accounts.remove') {
          value = await accounts.remove({ appId: request.appId, accountId: request.accountId });
          await accounts.flushPendingPurges?.();
          try { floatingCard?.pushUpdate?.(); } catch {}
        } else if (request.operation === 'accounts.recycleList') {
          if (typeof accounts.recycleList !== 'function') return safeError('ACCOUNTS_UNAVAILABLE', '回收站功能尚未初始化。');
          value = await accounts.recycleList({ appId: request.appId });
        } else if (request.operation === 'accounts.recycleRestore') {
          if (typeof accounts.recycleRestore !== 'function') return safeError('ACCOUNTS_UNAVAILABLE', '回收站功能尚未初始化。');
          value = await accounts.recycleRestore({ deletedId: request.deletedId });
          try { floatingCard?.pushUpdate?.(); } catch {}
        } else if (request.operation === 'accounts.recyclePurge') {
          if (typeof accounts.recyclePurge !== 'function') return safeError('ACCOUNTS_UNAVAILABLE', '回收站功能尚未初始化。');
          value = await accounts.recyclePurge({ deletedId: request.deletedId, all: request.all, appId: request.appId });
          await accounts.flushPendingPurges?.();
        } else if (request.operation === 'accounts.setExitBinding') {
          if (typeof accounts.setExitBinding !== 'function') return safeError('EXIT_BINDING_UNAVAILABLE', '多出口调度功能尚未初始化。');
          value = await accounts.setExitBinding({
            appId: request.appId,
            accountId: request.accountId,
            allocationId: request.allocationId ?? null,
          });
        } else if (request.operation === 'accounts.exitPoolStatus') {
          value = typeof accounts.getExitPoolStatus === 'function'
            ? await accounts.getExitPoolStatus()
            : { mode: 'single_exit', standbyActive: false, strictExitDensityCap: false, densityThreshold: 3, exits: [] };
          if (typeof onSyncUnhealthyPool === 'function' && Array.isArray(value?.exits) && value.exits.some(ex => ex && (ex.health !== 'healthy' || ex.failoverActive))) {
            try { void Promise.resolve(onSyncUnhealthyPool('manual_sync_unhealthy')).catch(() => {}); } catch {}
          }
        }
      }
      else {
        value = projectClientRead(request.kind, await host.read(request.kind, request.args));
        concurrency?.observeProjectedRead?.(request.kind, value);
        accountScope?.observeProjectedRead?.(request.kind, value, host.snapshot?.().device?.id ?? null);
        if (request.kind === 'relays') relayCache?.update?.(value);
        if ((request.kind === 'overview' || request.kind === 'tunnelStatus') && value?.exitContext !== undefined) {
          environment?.updateExitGeo?.(value.exitContext);
        }
      }
      if (!senderAllowed(event, getWindow(), portalUrl)) return safeError('IPC_SENDER_INVALID', '桌面请求来源无效。');
      return { ok: true, value };
    } catch (error) {
      const exposedCode = ['ACCOUNT_DISABLED','DEVICE_LIMIT_REACHED','DEVICE_LIMIT_NOT_CONFIGURED','DEVICE_REVOKED','DEVICE_MISMATCH','TRAFFIC_QUOTA_EXHAUSTED','NOT_FOUND','IDENTITY_UNAVAILABLE','SESSION_INVALID','REFRESH_REPLAY','AUTHORIZATION_CODE_INVALID','AUTHORIZATION_TIMEOUT','AUTHORIZATION_DENIED','PORTAL_OPEN_FAILED','BROWSER_UNAVAILABLE','BROWSER_OPEN_FAILED','BROWSER_LOAD_FAILED','BROWSER_PROXY_FAILED','BROWSER_URL_NOT_ALLOWED','SAFE_ENV_GEO_INVALID','SAFE_ENV_LOCALE_INVALID','SAFE_ENV_TIMEZONE_INVALID','SAFE_ENV_PROFILE_DIR_INVALID','SAFE_ENV_SCOPE_INVALID','SAFE_ENV_INSTANCE_INVALID','SAFE_ENV_MODE_INVALID','SAFE_ENV_RELAY_INVALID','SAFE_ENV_AUGMENTATION_INVALID','RELAY_NOT_AVAILABLE','PERSONAL_MULTI_LOGIN_FORBIDDEN','PERSONAL_SINGLE_OPEN_LIMIT','LOCAL_INSTANCE_LIMIT_REACHED','AGENT_ACTIVE','ACCOUNT_NOT_FOUND','LOCAL_ACCOUNT_NOT_FOUND','ACCOUNT_LIMIT_REACHED','ACCOUNT_SWITCH_FAILED','ACCOUNT_APP_UNSUPPORTED','ACCOUNT_ALIAS_INVALID','OAUTH_FLOW_UNSUPPORTED','OAUTH_FLOW_NOT_FOUND','OAUTH_TOKEN_EXCHANGE_FAILED','TOKEN_INVALID','JSON_IMPORT_INVALID','SENSITIVE_EXPORT_UNCONFIRMED','EXPORT_MODE_INVALID','CREDENTIAL_WRITE_FAILED','ANTIGRAVITY_CREDENTIAL_TOO_LARGE','TOTP_SECRET_INVALID','PROXY_CONNECT_FAILED','QUOTA_FETCH_FAILED','AUTH_FAILED','CALLBACK_LISTEN_FAILED','TELEMETRY_PRIVACY_VIOLATION','TICKET_NOT_FOUND','TICKET_STATE_CONFLICT','REQUEST_FAILED','FORBIDDEN','INSUFFICIENT_SCOPE','RATE_LIMITED','INTERNAL_ERROR','VALIDATION_ERROR','AUTH_UNAVAILABLE','UPSTREAM_UNAVAILABLE','SERVICE_UNAVAILABLE','CONTRACT_MISMATCH','PRODUCTION_MAPPING_NOT_READY','BRIDGE_UNAVAILABLE','CONFIG_AUTHORIZATION_INVALID','SUBSCRIPTION_DISABLED','PRODUCTION_LEASE_UNAVAILABLE','THIRD_PARTY_TUN_CONFLICT','PROXY_DNS_ERROR','PROXY_ACCESS_DENIED','PROXY_ROUTE_ERROR','PROXY_SPAWN_ERROR','PROXY_LISTEN_TIMEOUT','PROXY_FRONTEND_EXITED','PROXY_START_PENDING','LAUNCH_FAILED','AGENT_START_FAILED','MSIX_PROXY_PASSTHROUGH_UNAVAILABLE','APP_LAUNCH_PATH_INVALID','APP_LAUNCH_PATH_UNSUPPORTED_APP','APP_NOT_INSTALLED','PRIMARY_EXIT_UNAVAILABLE','EXIT_DENSITY_CAP_REACHED','EXIT_BINDING_INVALID','EXIT_BINDING_UNAVAILABLE','EPERM','EACCES','ENOENT','TEMPLATE_INVALID'].includes(error?.code);
      const code = exposedCode ? error.code : error?.status === 401 ? 'AUTH_REQUIRED' : ['AUTH_REQUIRED', 'AUTH_IN_PROGRESS', 'AUTH_BROWSER_OPEN_FAILED', 'AUTHORIZATION_CANCELLED', 'SECURE_STORE_UNAVAILABLE', 'SECURE_STORE_OPERATION_FAILED', 'READ_NOT_ALLOWED', 'INVALID_RESPONSE', 'REQUEST_TIMEOUT', 'NETWORK_ERROR', 'PROXY_CONTROL_UNAVAILABLE', 'PROXY_CONTROL_FAILED', 'PROXY_CONFIG_UNAVAILABLE', 'PROXY_CONFIG_INVALID', 'PROXY_CONFIG_WRITE_FAILED', 'PROXY_BINARY_UNAVAILABLE', 'PROXY_PORT_IN_USE', 'PROXY_START_CANCELLED', 'PROXY_START_FAILED', 'PROXY_ALREADY_RUNNING', 'AGENT_CONTROL_FAILED', 'AGENT_ALREADY_RUNNING', 'AGENT_INSTANCE_NOT_FOUND', 'AGENT_STOP_FAILED', 'AGENT_STOP_UNAVAILABLE', 'LOCAL_PROXY_NOT_READY', 'PROFILE_ALIAS_CONFLICT', 'PROFILE_INPUT_NOT_ALLOWED'].includes(error?.code) ? error.code : 'DESKTOP_OPERATION_FAILED';
      let auditCode = null;
      if (code === 'DESKTOP_OPERATION_FAILED') {
        const rawCode = typeof error?.code === 'string' ? error.code : '';
        const errName = typeof error?.name === 'string' ? error.name : '';
        auditCode = ['AGENT_ADAPTER_UNKNOWN', 'PROFILE_INVALID', 'PROFILE_TEMPLATE_INVALID', 'IPC_MESSAGE_INVALID'].includes(rawCode)
          ? rawCode
          : rawCode.startsWith('SAFE_ENV_')
            ? 'SAFE_ENV_INVALID'
            : errName === 'TypeError'
              ? 'JS_TYPE_ERROR'
              : errName === 'RangeError'
                ? 'JS_RANGE_ERROR'
                : errName === 'ReferenceError'
                  ? 'JS_REFERENCE_ERROR'
                  : errName === 'SyntaxError'
                    ? 'JS_SYNTAX_ERROR'
                    : 'IPC_UNCAUGHT';
        if (typeof onAudit === 'function') {
          try { onAudit('ipc_operation_failed', { code: auditCode }); } catch {}
        }
      }
      const safeCredDetails = code === 'CREDENTIAL_WRITE_FAILED' && error?.details && typeof error.details === 'object'
        ? {
            ...(typeof error.details.engine === 'string' && /^[a-z0-9_]{1,32}$/.test(error.details.engine) ? { engine: error.details.engine } : {}),
            ...(typeof error.details.stage === 'string' && /^[a-z0-9_]{1,24}$/.test(error.details.stage) ? { stage: error.details.stage } : {}),
            ...(typeof error.details.reason === 'string' && /^[A-Z0-9_]{1,48}$/.test(error.details.reason) ? { reason: error.details.reason } : {}),
            ...(Number.isInteger(error.details.win32Code) ? { win32Code: error.details.win32Code } : {}),
          }
        : null;
      if (safeCredDetails && Object.keys(safeCredDetails).length > 0 && typeof onAudit === 'function') {
        try { onAudit('credential_write_failed', safeCredDetails); } catch {}
      }
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 0;
      if (telemetry && typeof telemetry.recordEvent === 'function' && !error?._telemetryRecorded) {
        const op = request.operation;
        let mapped = null;
        if (op === 'auth.login') mapped = { category: 'auth', stage: 'pkce_login' };
        else if (op === 'auth.logout') mapped = { category: 'auth', stage: 'logout' };
        else if (op === 'proxy.mode.set') mapped = { category: 'tunnel', stage: 'core_start' };
        else if (op === 'proxy.start') mapped = { category: 'tunnel', stage: 'core_start' };
        else if (op === 'browser.open' || op === 'agent.create' || op === 'agent.ensure' || op === 'agent.start' || op === 'agent.stop' || op === 'agent.closeApp') {
          mapped = { category: 'workbench', stage: 'workbench_launch' };
        } else if (op === 'accounts.switch' || op === 'accounts.oauthStart' || op === 'accounts.oauthSubmitCallback' || op === 'accounts.importToken' || op === 'accounts.refreshQuota' || op === 'accounts.openVerification' || op === 'accounts.completeVerification') {
          mapped = { category: 'account_switch', stage: 'account_switch' };
        } else if (code === 'DESKTOP_OPERATION_FAILED') {
          mapped = { category: 'diagnostic', stage: 'core_crash', severity: 'fatal' };
        } else if (op === 'portal.open' || op.startsWith('tickets.') || (op === 'read' && code !== 'AUTH_REQUIRED')) {
          mapped = { category: 'diagnostic', stage: null };
        }
        if (mapped) {
          const isWarn = ['AUTHORIZATION_CANCELLED', 'THIRD_PARTY_TUN_CONFLICT', 'PROXY_START_CANCELLED', 'PERSONAL_SINGLE_OPEN_LIMIT', 'LOCAL_INSTANCE_LIMIT_REACHED', 'PERSONAL_MULTI_LOGIN_FORBIDDEN'].includes(code)
            || (op === 'agent.create' && code === 'PROFILE_ALIAS_CONFLICT');
          try {
            telemetry.recordEvent({
              category: mapped.category,
              action: code === 'DESKTOP_OPERATION_FAILED' ? `${op.replace(/\./g, '_')}_uncaught` : `${op.replace(/\./g, '_')}_failed`,
              appId: typeof request.appId === 'string' ? request.appId : null,
              ...(mapped.stage ? { stage: mapped.stage } : {}),
              status: isWarn ? 'warn' : 'error',
              ...(mapped.severity ? { severity: mapped.severity } : {}),
              errorCode: code === 'DESKTOP_OPERATION_FAILED' ? (auditCode || 'IPC_UNCAUGHT') : code,
              httpStatus: status || null,
              durationMs: Math.max(0, Date.now() - opStartedAt),
              requestId: error?.requestId || null,
            });
          } catch {}
        }
      }
      const messages = { PRIMARY_EXIT_UNAVAILABLE:'该账号绑定的主出口节点暂不可用，且当前没有可用的健康备选兜底出口（standby），已按隔离红线拒绝回落至其他主出口。', EXIT_DENSITY_CAP_REACHED:'当前同平台所有主出口均已达到 3 个账号上限（已开启严格上限限制），请先调整绑定的账号或关闭限制后重试。', EXIT_BINDING_INVALID:'所选出口绑定目标无效（仅支持绑定主出口 primary 节点）。', EXIT_BINDING_UNAVAILABLE:'当前为单出口模式，暂不支持绑定多出口节点。', PORTAL_OPEN_FAILED:'无法在系统浏览器中打开官网页面，请检查默认浏览器设置。', DEVICE_REVOKED:'当前设备授权已被撤销，请重新登录。', DEVICE_MISMATCH:'设备身份校验失败，请重新登录。', TRAFFIC_QUOTA_EXHAUSTED:'当前周期流量额度已耗尽，请充值或购买加量包后重试。', NOT_FOUND:'目标资源不存在或无权访问。', LAUNCH_FAILED:'应用进程未能启动，请确认客户端已正确安装。', AGENT_START_FAILED:'应用实例未能启动，请检查客户端安装状态后重试。', MSIX_PROXY_PASSTHROUGH_UNAVAILABLE:'商店版桌面应用代理透传通道暂不可用，请手动指定传统桌面安装包、切换「自有网络」，或前往官网下载完整版。', APP_LAUNCH_PATH_INVALID:'所选文件不是有效的应用可执行文件，请重新选择。', APP_LAUNCH_PATH_UNSUPPORTED_APP:'该应用暂不支持手动指定本机路径。', APP_NOT_INSTALLED:'本机尚未检测到该客户端安装，请手动指定可执行路径或安装官方客户端。', AGENT_STOP_FAILED:'应用旧进程停止未完成，请稍后重试。', AGENT_STOP_UNAVAILABLE:'应用旧进程句柄已失效，请稍后重试。', EPERM:'系统权限阻止了直接启动该应用（如商店版受保护目录），请重新检测后通过受控方式启动。', EACCES:'当前权限不足，无法访问目标应用可执行文件。', ENOENT:'未在本机找到目标应用可执行文件，请检查安装路径。', TEMPLATE_INVALID:'应用启动模板无效，请刷新应用目录后重试。', SAFE_ENV_AUGMENTATION_INVALID:'安全沙箱启动环境变量校验未通过，请重试或升级客户端。', SAFE_ENV_GEO_INVALID:'出口地理环境参数无效。', SAFE_ENV_LOCALE_INVALID:'出口语言区域标识不受支持或格式无效。', SAFE_ENV_TIMEZONE_INVALID:'出口时区标识无效，已拒绝注入非标准时区。', SAFE_ENV_PROFILE_DIR_INVALID:'应用隔离配置目录路径无效，请检查目录设置。', SAFE_ENV_SCOPE_INVALID:'安全沙箱账号作用域参数无效，请重新选择账号后重试。', SAFE_ENV_INSTANCE_INVALID:'应用实例参数无效，请刷新应用工作台后重试。', SAFE_ENV_MODE_INVALID:'网络隔离模式参数无效，请重新切换网络模式后重试。', SAFE_ENV_RELAY_INVALID:'中转站地址或协议配置无效，请检查中转站设置后重试。', THIRD_PARTY_TUN_CONFLICT:'检测到宿主机存在第三方 TUN 代理冲突，请检查系统网络或切换接入方式。', PROXY_DNS_ERROR:'sing-box DNS 初始化失败，请检查网络设置后重试。', PROXY_ACCESS_DENIED:'本地代理启动权限不足，请检查系统权限后重试。', PROXY_ROUTE_ERROR:'本地代理路由初始化失败，请检查本机网络后重试。', PROXY_SPAWN_ERROR:'无法拉起内置 sing-box.exe 代理内核，请检查安全软件拦截（安全中心保护历史记录还原允许）后直接点击连接重试。', PROXY_LISTEN_TIMEOUT:'sing-box 启动超时，未能监听 127.0.0.1:17899，请重试。', PROXY_FRONTEND_EXITED:'本机代理内核意外退出，请重新连接或查看连接诊断。', PROXY_START_PENDING:'本机代理正在初始化，请稍候。', INTERNAL_ERROR:'运营端服务暂遇内部错误，请稍后重试。', VALIDATION_ERROR:'请求参数不符合服务契约，请刷新后重试。', AUTH_UNAVAILABLE:'主站认证服务暂时不可用，请稍后重试。', TELEMETRY_PRIVACY_VIOLATION:'遥测上报包含敏感字段，已被拒绝。', TICKET_NOT_FOUND:'工单不存在或无权查看。', TICKET_STATE_CONFLICT:'当前工单状态不允许执行该操作。', CONFIG_AUTHORIZATION_INVALID:'本次连接授权已失效，请重新连接。', SUBSCRIPTION_DISABLED:'当前权益暂不可用，请联系运营。', PRODUCTION_LEASE_UNAVAILABLE:'生产连接暂未就绪，请稍后重试。', PROXY_START_CANCELLED:'已取消本地连接。', REQUEST_FAILED:'主站暂时无法完成请求，请检查运营端接口和 request_id。', FORBIDDEN:'当前设备没有执行此操作的权限。', INSUFFICIENT_SCOPE:'当前设备授权范围不足，请重新授权。', RATE_LIMITED:'请求过于频繁，请稍后重试。', UPSTREAM_UNAVAILABLE:'生产端服务暂时不可用，请稍后重试。', SERVICE_UNAVAILABLE:'服务暂时不可用，请稍后重试。', CONTRACT_MISMATCH:'生产端返回格式与契约不一致。', PRODUCTION_MAPPING_NOT_READY:'生产绑定尚未准备完成，请联系运营确认。', BRIDGE_UNAVAILABLE:'生产端连接桥暂时不可用，请稍后重试。', ACCOUNT_DISABLED:'账号尚未开通、已到期或已停用，请联系运营确认权益。', DEVICE_LIMIT_REACHED:'已达到套餐设备上限，请先管理已有设备。', DEVICE_LIMIT_NOT_CONFIGURED:'账号设备额度尚未配置，请联系运营确认。', IDENTITY_UNAVAILABLE:'当前没有可用连接身份，请联系运营确认。', SESSION_INVALID:'设备会话已失效，请重新授权。', REFRESH_REPLAY:'设备会话已撤销，请重新授权。', AUTHORIZATION_CODE_INVALID:'授权码无效或已过期，请重新发起授权。', AUTHORIZATION_TIMEOUT:'等待浏览器授权超时，请重新发起。', AUTHORIZATION_DENIED:'已取消浏览器授权。', BROWSER_UNAVAILABLE:'隔离浏览器暂不可用。', BROWSER_OPEN_FAILED:'隔离浏览器打开失败，请检查连接。', BROWSER_LOAD_FAILED:'容器加载失败，请检查网络环境或目标站点。', BROWSER_PROXY_FAILED:'容器代理准备失败，请先重新连接定途。', RELAY_NOT_AVAILABLE:'所选定途自有中转站暂不可用，请先同步运营端中转站目录。', PERSONAL_MULTI_LOGIN_FORBIDDEN:'个人版限制为单终端唯一连接，本机已开放多账号分区。', PERSONAL_SINGLE_OPEN_LIMIT:'个人版限制为单终端唯一连接，本机已开放多应用并行。', LOCAL_INSTANCE_LIMIT_REACHED:'本机同时运行的应用与容器已达上限（16 个），请先关闭部分实例后重试。', AGENT_ACTIVE:'应用实例仍在运行，请先停止后再移除。', ACCOUNT_NOT_FOUND:'目标应用账号不存在。', LOCAL_ACCOUNT_NOT_FOUND:'未在本机检测到该应用的已登录配置，可先打开应用登录或添加账号槽位。', ACCOUNT_LIMIT_REACHED:'单个应用最多支持 64 个托管账号。', ACCOUNT_SWITCH_FAILED:'切换本机应用凭据失败，请确认目标应用已关闭且该账号凭据与目标邮箱一致（如异常请重新导入或重新授权）。', ACCOUNT_APP_UNSUPPORTED:'暂不支持该应用标识。', ACCOUNT_ALIAS_INVALID:'账号标识只能使用小写字母、数字、下划线或短横线。', OAUTH_FLOW_UNSUPPORTED:'该应用暂不支持网页 OAuth，请使用 Token 或本机导入。', OAUTH_FLOW_NOT_FOUND:'授权会话不存在或已结束。', OAUTH_TOKEN_EXCHANGE_FAILED:'OAuth 授权兑换或 Refresh Token 刷新失败，请检查网络与令牌有效性。', TOKEN_INVALID:'请输入有效的账号 Token 或 Refresh Token。', JSON_IMPORT_INVALID:'JSON 导入数据无效或格式不受支持。', SENSITIVE_EXPORT_UNCONFIRMED:'导出敏感凭据前需明确确认风险。', EXPORT_MODE_INVALID:'不支持的账号导出模式。', CREDENTIAL_WRITE_FAILED:'写入系统凭据管理器失败，请确认权限后重试。', ANTIGRAVITY_CREDENTIAL_TOO_LARGE:'Antigravity 凭据体积超出 Windows 凭据管理器上限（2560 字节）。', TOTP_SECRET_INVALID:'2FA 秘钥无效，请输入 Base32 秘钥或 otpauth:// 链接。', PROXY_CONNECT_FAILED:'安全通道上游握手未完成，请确认连接已开启。', QUOTA_FETCH_FAILED:'上游配额查询未成功，请稍后刷新重试。', AUTH_FAILED:'桌面登录未完成，请重新点击浏览器登录。', CALLBACK_LISTEN_FAILED:'本机授权接收器无法启动，请关闭重复运行的定途后重试。', BROWSER_URL_NOT_ALLOWED:'该浏览器地址不被允许。', AUTH_REQUIRED: '请先完成桌面登录。', AUTH_IN_PROGRESS: '登录已经在进行中。', AUTH_BROWSER_OPEN_FAILED: '无法打开定途隔离授权浏览器，请确认本机已安装 Chrome 或 Edge 后重试。', AUTHORIZATION_CANCELLED: '已取消登录。', SECURE_STORE_UNAVAILABLE: '本机安全存储不可用。', SECURE_STORE_OPERATION_FAILED: '本机安全存储读写失败，请检查系统密钥库状态后重试。', READ_NOT_ALLOWED: '读取类型不在允许范围内。', INVALID_RESPONSE: '服务返回的数据格式无效。', REQUEST_TIMEOUT: '服务响应超时。', NETWORK_ERROR: '暂时无法连接主站。', PROXY_CONTROL_UNAVAILABLE: '本地代理控制暂不可用。', PROXY_CONTROL_FAILED: '本地代理状态无效。', PROXY_CONFIG_UNAVAILABLE: '服务端隧道配置暂不可用。', PROXY_CONFIG_INVALID: '服务端隧道配置无效。', PROXY_CONFIG_WRITE_FAILED: '本地隧道配置无法安全写入。', PROXY_BINARY_UNAVAILABLE: '内置代理内核 sing-box.exe 已被本机安全软件（Windows Defender / 360 / 火绒）拦截或清理。请打开「Windows 安全中心 → 病毒和威胁防护 → 保护历史记录」还原允许，建议将定途应用数据目录加入排除项后直接点击连接重试。', PROXY_PORT_IN_USE: '本机 17899 端口已被占用，请关闭占用端口的应用后重试。', PROXY_START_FAILED: '本机代理启动失败。', PROXY_ALREADY_RUNNING: '本机代理已经在运行。', AGENT_CONTROL_FAILED: '应用实例状态无效。', AGENT_ALREADY_RUNNING: '应用实例已经在运行。', AGENT_INSTANCE_NOT_FOUND: '应用实例不存在。', LOCAL_PROXY_NOT_READY: '本机 17899 代理尚未就绪。', PROFILE_ALIAS_CONFLICT: '应用实例名称已经存在，请更换其他名称或直接启动已有实例。', PROFILE_INPUT_NOT_ALLOWED: '应用实例参数无效。', DESKTOP_OPERATION_FAILED: '桌面操作未完成。' };
      const safeDetails = sanitizeRevokeDetails(error?.details);
      const subscriptionReasonMessage = ['ACCOUNT_DISABLED', 'SUBSCRIPTION_DISABLED', 'DEVICE_LIMIT_NOT_CONFIGURED'].includes(code)
        ? (safeDetails?.subscriptionReason === 'unsubscribed'
          ? '账号尚未开通套餐，付款开通后即可分配独立出口 IP 并使用定途沙箱隔离环境。'
          : safeDetails?.subscriptionReason === 'subscription_expired'
            ? '当前订阅套餐已到期，请续费恢复套餐后再连接。'
            : safeDetails?.subscriptionReason === 'account_suspended'
              ? '账号已被停用或授权受限，请联系运营支持确认。'
              : null)
        : null;
      const credWriteReasonMessage = code === 'CREDENTIAL_WRITE_FAILED'
        ? (error?.details?.reason === 'AMSI_BLOCKED' || error?.details?.reason === 'CONSTRAINED_LANGUAGE'
          ? '写入 Antigravity 系统凭据被本机安全软件或系统策略拦截，请将定途加入信任区后重试。'
          : (error?.details?.win32Code === 5 || error?.details?.win32Code === 1312
            ? '当前 Windows 登录会话无权访问系统凭据管理器，请重新登录系统或以当前桌面用户运行后重试。'
            : (typeof error?.message === 'string' && /缺少 refresh_token/.test(error.message)
              ? '该 Antigravity 账号缺少 refresh_token，无法写入本机，请重新授权或导入完整凭据。'
              : null)))
        : null;
      return safeError(code, subscriptionReasonMessage || credWriteReasonMessage || messages[code], status, error?.requestId, safeDetails);
    }
  };
  ipcMain.handle(DESKTOP_CHANNEL, handler);
  return () => ipcMain.removeHandler(DESKTOP_CHANNEL);
}
