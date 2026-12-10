(function (root) {
  'use strict';

  const NOTIFICATION_CATEGORIES = Object.freeze([
    'exit_ip',
    'subscription',
    'quota_expiry',
    'device_security',
    'ticket',
    'enterprise',
    'system_announcement',
  ]);

  const NOTIFICATION_FILTER_TABS = Object.freeze([
    { id: 'all', label: '全部' },
    { id: 'exit_ip', label: '出口变更' },
    { id: 'subscription_quota', label: '订阅配额' },
    { id: 'device_security', label: '设备安全' },
    { id: 'ticket', label: '工单' },
  ]);

  const NOTIFICATION_CATEGORY_LABELS = Object.freeze({
    exit_ip: '出口变更',
    subscription: '订阅权益',
    quota_expiry: '配额与到期',
    device_security: '设备安全',
    ticket: '工单支持',
    enterprise: '企业协同',
    system_announcement: '系统公告',
  });

  const NOTIFICATION_PREF_FIELDS = Object.freeze([
    {
      key: 'emailTicketUpdates',
      title: '工单回复与解决邮件',
      description: '运营团队回复或解决您的支持工单时发送邮件提醒（关闭后仍保留站内消息）。',
    },
    {
      key: 'emailSubscriptionNotices',
      title: '订阅续费与增购通知',
      description: '套餐续费、流量加量包发放或权益变更时发送邮件确认。',
    },
    {
      key: 'emailQuotaWarnings',
      title: '流量与到期临期预警',
      description: '周期流量达 80% / 95% 或套餐临期（7天/3天/1天）时发送邮件预警。',
    },
    {
      key: 'emailEnterpriseNotices',
      title: '企业协同与成员变动通知',
      description: '企业角色调整或团队协同事件时发送邮件提醒。',
    },
  ]);

  const LOCKED_CATEGORY_META = Object.freeze({
    device_security: {
      label: '设备授权与吊销安全',
      description: '新设备登录授权、异地顶号或设备吊销提醒，强制邮件必达。',
    },
    exit_ip: {
      label: '专属出口 IP 变更',
      description: '专属出口换绑或故障切备变更通知，强制邮件必达。',
    },
    account_security: {
      label: '账号安全变更',
      description: '修改密码、成员停用或账号风险控制提醒，强制邮件必达。',
    },
    subscription_expired: {
      label: '套餐到期与停服通知',
      description: '套餐已过期或停服影响连接时强制邮件必达。',
    },
  });

  const PLATFORM_LABELS = Object.freeze({
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    ios: 'iOS',
    android: 'Android',
  });

  const SUBSCRIPTION_REASONS = Object.freeze([
    'unsubscribed',
    'subscription_expired',
    'account_suspended',
  ]);
  const SUBSCRIPTION_REASON_SET = new Set(SUBSCRIPTION_REASONS);
  const EXPIRY_TIERS = Object.freeze(['24h', '3d', '7d']);
  const SUBSCRIPTION_PROMPT_STORAGE_PREFIX = 'dingtu:sub-prompt:v1:';

  const SEMVER_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

  function parseSemver(raw) {
    if (typeof raw !== 'string') return null;
    const match = SEMVER_RE.exec(raw.trim());
    if (!match) return null;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
    const prerelease = match[4] ? match[4].split('.') : [];
    return { major, minor, patch, prerelease };
  }

  function compareSemver(a, b) {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) return null;
    if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
    if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
    if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
    const aPre = pa.prerelease;
    const bPre = pb.prerelease;
    if (!aPre.length && !bPre.length) return 0;
    if (!aPre.length) return 1;
    if (!bPre.length) return -1;
    const len = Math.max(aPre.length, bPre.length);
    for (let i = 0; i < len; i += 1) {
      if (i >= aPre.length) return -1;
      if (i >= bPre.length) return 1;
      const sa = aPre[i];
      const sb = bPre[i];
      const na = /^[0-9]+$/.test(sa);
      const nb = /^[0-9]+$/.test(sb);
      if (na && nb) {
        const va = Number(sa);
        const vb = Number(sb);
        if (va !== vb) return va > vb ? 1 : -1;
      } else if (na !== nb) {
        return na ? -1 : 1;
      } else if (sa !== sb) {
        return sa > sb ? 1 : -1;
      }
    }
    return 0;
  }

  function evaluateReleaseStatus({ currentVersion = '0.2.6', platform = 'windows', siteConfig = null } = {}) {
    const releases = siteConfig?.releases || null;
    const minimumVersion = typeof releases?.minimumVersion === 'string' && releases.minimumVersion.trim()
      ? releases.minimumVersion.trim()
      : null;
    const platforms = Array.isArray(releases?.platforms) ? releases.platforms : [];
    const entry = platforms.find(item => item && item.platform === platform && item.available && item.release) || null;
    const release = entry?.release || null;
    const latestVersion = typeof release?.version === 'string' && release.version.trim()
      ? release.version.trim()
      : null;
    const minCmp = minimumVersion ? compareSemver(currentVersion, minimumVersion) : null;
    const latestCmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
    const forceUpgrade = minCmp !== null && minCmp < 0;
    const updateAvailable = !forceUpgrade && latestCmp !== null && latestCmp < 0;
    return {
      currentVersion,
      minimumVersion,
      latestVersion,
      forceUpgrade,
      updateAvailable,
      release,
    };
  }

  function announcementDigest(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    const trimmed = text.trim();
    let h = 2166136261;
    for (let i = 0; i < trimmed.length; i += 1) {
      h ^= trimmed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `ann_${(h >>> 0).toString(16)}_${trimmed.length}`;
  }

  function formatPlatformName(platform) {
    if (typeof platform !== 'string') return '';
    return PLATFORM_LABELS[platform.toLowerCase()] || platform;
  }

  function describeDeviceRevocation({ code = null, details = null, message = '' } = {}) {
    const subscriptionReason = typeof details?.subscriptionReason === 'string' && SUBSCRIPTION_REASON_SET.has(details.subscriptionReason)
      ? details.subscriptionReason
      : null;
    if (subscriptionReason === 'unsubscribed') {
      return {
        reason: 'unsubscribed',
        tone: 'warning',
        title: '账号已注册，尚未开通套餐',
        summary: '仅注册账号无法连接代理；开通套餐后方可使用定途沙箱隔离环境并分配独立出口 IP。',
        hint: '前往官网开通套餐后，返回桌面端点击「已完成付款 · 立即刷新」即可自动同步权益与连接。',
        ctaLabel: '立即开通套餐（配独立 IP + 沙箱隔离）',
        ctaAction: 'open_renew',
        secondaryLabel: '已完成付款 · 立即刷新',
        secondaryAction: 'refresh_auth',
        revokedAt: null,
        replacedByPlatform: null,
        replacedByDeviceName: null,
      };
    }
    if (subscriptionReason === 'subscription_expired') {
      return {
        reason: 'subscription_expired',
        tone: 'critical',
        title: '当前订阅套餐已到期',
        summary: '您的定途订阅权益已过有效期，服务端已停止签发隧道连接授权。',
        hint: '续费恢复套餐后，点击刷新状态即可恢复原绑定或分配独立出口。',
        ctaLabel: '立即续费恢复套餐',
        ctaAction: 'open_renew',
        secondaryLabel: '已完成付款 · 立即刷新',
        secondaryAction: 'refresh_auth',
        revokedAt: null,
        replacedByPlatform: null,
        replacedByDeviceName: null,
      };
    }
    if (subscriptionReason === 'account_suspended') {
      return {
        reason: 'account_suspended',
        tone: 'critical',
        title: '账号已停用或授权受限',
        summary: '当前账号已被停用或风控限制，禁止建立隧道连接。',
        hint: '请前往官网用户中心查看状态或联系定途运营支持确认原因，无需重复自助购买。',
        ctaLabel: '前往官网用户中心',
        ctaAction: 'open_console',
        secondaryLabel: '重新登录其他账号',
        secondaryAction: 'relogin',
        revokedAt: null,
        replacedByPlatform: null,
        replacedByDeviceName: null,
      };
    }
    const reason = typeof details?.revokeReason === 'string' ? details.revokeReason : null;
    const effectiveReason = reason
      || (code === 'SUBSCRIPTION_DISABLED' ? 'SUBSCRIPTION_DISABLED'
        : code === 'TRAFFIC_QUOTA_EXHAUSTED' ? 'TRAFFIC_QUOTA_EXHAUSTED'
          : code === 'ACCOUNT_DISABLED' ? 'ACCOUNT_DISABLED'
            : code === 'REFRESH_REPLAY' ? 'REFRESH_REPLAY'
              : null);
    const revokedAt = typeof details?.revokedAt === 'string' && Number.isFinite(Date.parse(details.revokedAt))
      ? new Date(details.revokedAt).toISOString()
      : null;
    const replacedPlatform = formatPlatformName(details?.replacedByPlatform);
    const replacedDeviceName = typeof details?.replacedByDeviceName === 'string' && details.replacedByDeviceName.trim()
      ? details.replacedByDeviceName.trim()
      : '';
    const peerLabel = [replacedPlatform, replacedDeviceName].filter(Boolean).join(' · ');

    switch (effectiveReason) {
      case 'PERSONAL_SINGLE_TERMINAL_SUPERSEDED':
        return {
          reason: effectiveReason,
          tone: 'warning',
          title: '账号已在另一台设备登录（当前设备已下线）',
          summary: peerLabel
            ? `您的个人版账号限制单终端同时在线，当前设备授权已被新设备（${peerLabel}）顶替，本机连接已安全断开。`
            : '您的个人版账号限制单终端同时在线，当前设备授权已被另一台设备顶替，本机连接已安全断开。',
          hint: '如需继续在这台设备使用，请点击下方重新授权（原在线设备将自动下线）；如非本人操作请立即修改主站密码。',
          ctaLabel: '重新授权本设备',
          ctaAction: 'relogin',
          secondaryLabel: '前往主站修改密码',
          secondaryAction: 'open_console',
          revokedAt,
          replacedByPlatform: replacedPlatform || null,
          replacedByDeviceName: replacedDeviceName || null,
        };
      case 'IDLE_DEVICE_EXPIRED':
        return {
          reason: effectiveReason,
          tone: 'info',
          title: '设备因超过 24 小时未活跃已自动回收',
          summary: '为保障账号安全与设备名额不被闲置设备占用，系统已自动吊销连续 24 小时未上报心跳的离线设备授权。',
          hint: '本机安全会话已清空，点击下方一键重新授权即可恢复连接，不会影响您的套餐与本地工作台配置。',
          ctaLabel: '重新一键授权登录',
          ctaAction: 'relogin',
          secondaryLabel: null,
          secondaryAction: null,
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'OWNER_REVOKED':
        return {
          reason: effectiveReason,
          tone: 'warning',
          title: '当前设备授权已被机主/企业管理员撤销',
          summary: '该设备已在用户中心或企业管理端被主动移除授权，本机令牌与隧道转发已立即停止。',
          hint: '如仍需使用本设备，请确认账号权限后重新发起授权登录。',
          ctaLabel: '重新授权登录',
          ctaAction: 'relogin',
          secondaryLabel: null,
          secondaryAction: null,
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'ADMIN_REVOKED':
        return {
          reason: effectiveReason,
          tone: 'critical',
          title: '当前设备授权已被平台运维吊销',
          summary: '平台安全运维已撤销此设备的会话授权，本机连接已强制熔断并清理本地设备令牌。',
          hint: '请检查通知或联系运营确认原因后再重新授权。',
          ctaLabel: '重新授权登录',
          ctaAction: 'relogin',
          secondaryLabel: '查看官网用户中心',
          secondaryAction: 'open_console',
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'SUBSCRIPTION_DISABLED':
        return {
          reason: effectiveReason,
          tone: 'critical',
          title: '当前订阅套餐已到期或暂不可用',
          summary: '您的定途订阅权益已过期、未开通或已被暂停，服务端已停止签发隧道连接授权。',
          hint: '前往官网续费或开通套餐后，系统将全自动恢复出口与连接权限。',
          ctaLabel: '立即续费套餐',
          ctaAction: 'open_recharge',
          secondaryLabel: '刷新账号状态',
          secondaryAction: 'refresh_auth',
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'TRAFFIC_QUOTA_EXHAUSTED':
        return {
          reason: effectiveReason,
          tone: 'critical',
          title: '当前周期流量额度已耗尽（100%）',
          summary: '本周期可用流量已全部用尽，服务端已拒绝新建隧道连接以防止超额。',
          hint: '您可以购买流量加量包或等待下个计费周期重置后立即恢复连接。',
          ctaLabel: '购买加量包 / 续费',
          ctaAction: 'open_recharge',
          secondaryLabel: '刷新额度状态',
          secondaryAction: 'refresh_auth',
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'REFRESH_REPLAY':
      case 'AUTH_CODE_REPLAY':
        return {
          reason: effectiveReason,
          tone: 'critical',
          title: '检测到凭据重放，设备已按安全策略自动吊销',
          summary: '服务端检测到一次性授权凭据被重复使用，已立即吊销当前设备会话并保护账号安全。',
          hint: '请重新完成浏览器授权登录；如怀疑凭据泄露请及时修改主站密码。',
          ctaLabel: '重新授权登录',
          ctaAction: 'relogin',
          secondaryLabel: null,
          secondaryAction: null,
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      case 'MEMBER_DISABLED':
      case 'ACCOUNT_DISABLED':
        return {
          reason: effectiveReason,
          tone: 'critical',
          title: effectiveReason === 'MEMBER_DISABLED' ? '企业成员权限已被停用' : '账号当前不可用',
          summary: effectiveReason === 'MEMBER_DISABLED'
            ? '您所在的企业管理员已停用当前成员权限，本机连接授权已同步终止。'
            : '您的账号尚未开通、已到期或已被停用，无法继续使用隧道连接。',
          hint: '请联系企业管理员或定途运营团队确认状态。',
          ctaLabel: '前往官网用户中心',
          ctaAction: 'open_console',
          secondaryLabel: '重新登录其他账号',
          secondaryAction: 'relogin',
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
      default:
        return {
          reason: code || 'DEVICE_REVOKED',
          tone: 'warning',
          title: code === 'DEVICE_MISMATCH' ? '设备身份校验失败，请重新登录' : '设备授权已失效，请重新登录',
          summary: message || '当前设备的登录会话已被撤销或失效，本地代理转发已安全停止。',
          hint: '点击下方按钮在内置浏览器中重新完成授权即可恢复使用。',
          ctaLabel: '重新授权登录',
          ctaAction: 'relogin',
          secondaryLabel: null,
          secondaryAction: null,
          revokedAt,
          replacedByPlatform: null,
          replacedByDeviceName: null,
        };
    }
  }

  function filterNotificationsByTab(items, tabId = 'all', { unreadOnly = false } = {}) {
    const list = Array.isArray(items) ? items : [];
    return list.filter(item => {
      if (!item || typeof item !== 'object') return false;
      if (unreadOnly && item.read) return false;
      if (tabId === 'all' || !tabId) return true;
      if (tabId === 'subscription_quota') {
        return item.category === 'subscription' || item.category === 'quota_expiry';
      }
      return item.category === tabId;
    });
  }

  function resolveNotificationAction(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.category === 'exit_ip' || item.eventType === 'exit_ip_changed') {
      return { label: '一键出口自检', action: 'exit_self_check' };
    }
    if (item.category === 'quota_expiry' || item.category === 'subscription') {
      return { label: '续费 / 加量包', action: 'open_recharge' };
    }
    if (item.category === 'ticket') {
      const ticketId = typeof item.meta?.ticketId === 'string' && /^tkt_[0-9a-f]{32}$/.test(item.meta.ticketId)
        ? item.meta.ticketId
        : null;
      return { label: '查看工单', action: 'open_ticket', ticketId };
    }
    if (item.category === 'device_security' || item.category === 'enterprise') {
      return { label: '前往我的账号', action: 'open_settings' };
    }
    if (item.category === 'system_announcement') {
      return { label: '查看详情', action: 'open_settings' };
    }
    return null;
  }

  function extractTrafficMetrics({ entitlement = null, overview = null } = {}) {
    const ent = entitlement?.entitlement || null;
    const traffic = overview?.traffic || null;
    const limitBytes = Number.isFinite(ent?.effectiveTrafficQuotaBytes)
      ? ent.effectiveTrafficQuotaBytes
      : (Number.isFinite(ent?.trafficQuotaBytes) ? ent.trafficQuotaBytes : (Number.isFinite(traffic?.limitBytes) ? traffic.limitBytes : null));
    const usedBytes = Number.isFinite(ent?.usedTrafficBytes)
      ? ent.usedTrafficBytes
      : (Number.isFinite(traffic?.usedBytes) ? traffic.usedBytes : null);
    const remainingBytes = Number.isFinite(ent?.remainingTrafficBytes)
      ? ent.remainingTrafficBytes
      : (Number.isFinite(traffic?.remainingBytes) ? traffic.remainingBytes : (limitBytes !== null && usedBytes !== null ? Math.max(0, limitBytes - usedBytes) : null));
    const resetAtRaw = ent?.trafficResetAt || traffic?.resetAt || null;
    const resetAt = typeof resetAtRaw === 'string' && Number.isFinite(Date.parse(resetAtRaw))
      ? new Date(resetAtRaw).toISOString()
      : null;
    return { limitBytes, usedBytes, remainingBytes, resetAt };
  }

  function classifySubscriptionState({ overview = null, entitlement = null, user = null, authError = null, nowMs = Date.now() } = {}) {
    const customerId = overview?.customer?.id || entitlement?.customer?.id || user?.id || null;
    const role = overview?.customer?.role || entitlement?.customer?.memberRole || user?.memberRole || null;
    const ent = entitlement?.entitlement || null;
    const { limitBytes, usedBytes, remainingBytes, resetAt } = extractTrafficMetrics({ entitlement, overview });

    const rawExpires = authError?.details?.expiresAt ?? ent?.expiresAt ?? overview?.subscription?.expiresAt ?? null;
    const expiresMs = typeof rawExpires === 'string' && rawExpires ? Date.parse(rawExpires) : NaN;
    const expiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null;

    const remainingRatio = (limitBytes !== null && limitBytes > 0 && remainingBytes !== null)
      ? Math.max(0, Math.min(1, remainingBytes / limitBytes))
      : null;
    let trafficExhausted = limitBytes !== null && limitBytes > 0 && remainingBytes !== null && remainingBytes <= 0;
    let trafficLow = remainingRatio !== null && remainingRatio <= 0.10;

    let state = 'unknown';
    let expiryTier = null;
    let remainingMs = null;

    if (authError && typeof authError === 'object') {
      const reason = typeof authError.details?.subscriptionReason === 'string' && SUBSCRIPTION_REASON_SET.has(authError.details.subscriptionReason)
        ? authError.details.subscriptionReason
        : null;
      if (reason) {
        state = reason;
      } else if (authError.code === 'TRAFFIC_QUOTA_EXHAUSTED') {
        state = 'active';
        trafficLow = true;
        trafficExhausted = true;
      } else if (authError.code === 'SUBSCRIPTION_DISABLED') {
        state = 'subscription_expired';
      } else if (authError.code === 'DEVICE_LIMIT_NOT_CONFIGURED') {
        state = 'unsubscribed';
      } else if (authError.code === 'ACCOUNT_DISABLED') {
        state = 'account_suspended';
      }
    }

    if (state === 'unknown' && (overview || entitlement)) {
      const subStatus = overview?.subscription?.status || null;
      const primaryQuota = overview?.subscription?.primaryIpQuota;
      const hasNoQuota = (primaryQuota == null || primaryQuota <= 0) && (limitBytes == null || limitBytes <= 0);
      if (subStatus === 'stale' || (Number.isFinite(expiresMs) && expiresMs <= nowMs)) {
        state = 'subscription_expired';
      } else if (role !== 'member' && overview && (subStatus === 'unknown' || (subStatus === 'known' && expiresAt === null && hasNoQuota))) {
        state = 'unsubscribed';
      } else if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
        state = 'active';
        remainingMs = expiresMs - nowMs;
        if (remainingMs <= 86_400_000) expiryTier = '24h';
        else if (remainingMs <= 3 * 86_400_000) expiryTier = '3d';
        else if (remainingMs <= 7 * 86_400_000) expiryTier = '7d';
      }
    }

    if (state === 'active' && remainingMs === null && Number.isFinite(expiresMs) && expiresMs > nowMs) {
      remainingMs = expiresMs - nowMs;
      if (remainingMs <= 86_400_000) expiryTier = '24h';
      else if (remainingMs <= 3 * 86_400_000) expiryTier = '3d';
      else if (remainingMs <= 7 * 86_400_000) expiryTier = '7d';
    }

    return {
      state,
      expiryTier,
      expiresAt,
      remainingMs,
      trafficLow,
      trafficExhausted,
      remainingRatio,
      remainingBytes,
      limitBytes,
      usedBytes,
      resetAt,
      customerId,
      role,
    };
  }

  function decideSubscriptionPrompt({ classified, storage = null, trigger = 'overview', sessionShownKeys = null } = {}) {
    if (!classified || typeof classified !== 'object') {
      return { shouldPrompt: false, mode: null, tier: null, dedupKey: null, persist: false };
    }
    const cust = classified.customerId || 'anonymous';

    if (trigger === 'interception') {
      if (classified.state === 'account_suspended' || classified.state === 'unsubscribed' || classified.state === 'subscription_expired') {
        return { shouldPrompt: true, mode: classified.state, tier: null, dedupKey: null, persist: false };
      }
      if (classified.trafficExhausted || classified.trafficLow) {
        return { shouldPrompt: true, mode: 'traffic_low', tier: null, dedupKey: null, persist: false };
      }
      return { shouldPrompt: false, mode: null, tier: null, dedupKey: null, persist: false };
    }

    if (classified.state === 'account_suspended' || classified.state === 'unsubscribed' || classified.state === 'subscription_expired') {
      const sessionKey = `session:${cust}:${classified.state}:${classified.expiresAt || 'none'}`;
      if (sessionShownKeys instanceof Set && sessionShownKeys.has(sessionKey)) {
        return { shouldPrompt: false, mode: null, tier: null, dedupKey: sessionKey, persist: false };
      }
      return { shouldPrompt: true, mode: classified.state, tier: null, dedupKey: sessionKey, persist: false };
    }

    if (classified.state === 'active' && classified.expiryTier && classified.expiresAt) {
      const dedupKey = `${cust}:${classified.expiresAt}:${classified.expiryTier}`;
      let seen = false;
      try {
        seen = storage?.getItem?.(SUBSCRIPTION_PROMPT_STORAGE_PREFIX + dedupKey) === '1';
      } catch {}
      if (!seen) {
        return {
          shouldPrompt: true,
          mode: `expiring_${classified.expiryTier}`,
          tier: classified.expiryTier,
          dedupKey,
          persist: true,
        };
      }
    }

    if (classified.trafficLow) {
      const cycleKey = classified.resetAt || classified.expiresAt || 'current';
      const dedupKey = `${cust}:${cycleKey}:traffic_low`;
      let seen = false;
      try {
        seen = storage?.getItem?.(SUBSCRIPTION_PROMPT_STORAGE_PREFIX + dedupKey) === '1';
      } catch {}
      if (!seen) {
        return {
          shouldPrompt: true,
          mode: 'traffic_low',
          tier: null,
          dedupKey,
          persist: true,
        };
      }
    }

    return { shouldPrompt: false, mode: null, tier: null, dedupKey: null, persist: false };
  }

  function markSubscriptionPromptShown({ decision, storage = null, sessionShownKeys = null } = {}) {
    if (!decision || !decision.dedupKey) return false;
    if (decision.persist) {
      try {
        storage?.setItem?.(SUBSCRIPTION_PROMPT_STORAGE_PREFIX + decision.dedupKey, '1');
        return true;
      } catch {
        return false;
      }
    }
    if (sessionShownKeys instanceof Set) {
      sessionShownKeys.add(decision.dedupKey);
      return true;
    }
    return false;
  }

  function deriveQuotaExpiryBanner({ notifications = [], entitlement = null, overview = null, user = null, nowMs = Date.now() } = {}) {
    const unreadQuotaNotif = (Array.isArray(notifications) ? notifications : []).find(
      item => item && !item.read && item.category === 'quota_expiry',
    );
    if (unreadQuotaNotif) {
      const criticalEvents = new Set(['quota_exhausted_100', 'subscription_expired', 'subscription_expiring_1d']);
      const tone = unreadQuotaNotif.severity === 'critical' || criticalEvents.has(unreadQuotaNotif.eventType)
        ? 'critical'
        : 'warning';
      return {
        id: 'quota_expiry',
        source: 'notification',
        notificationId: unreadQuotaNotif.notificationId,
        tone,
        title: unreadQuotaNotif.title,
        body: unreadQuotaNotif.body,
        ctaLabel: '立即续费 / 加量包',
        ctaAction: 'open_recharge',
      };
    }

    const classified = classifySubscriptionState({ overview, entitlement, user, nowMs });
    if (classified.state === 'unsubscribed') {
      return {
        id: 'quota_expiry',
        source: 'entitlement',
        notificationId: null,
        tone: 'warning',
        title: '当前账号尚未开通套餐',
        body: '仅完成账号注册无法连接代理；开通套餐后立即分配独立出口 IP 与沙箱隔离环境。',
        ctaLabel: '立即开通套餐',
        ctaAction: 'open_renew',
        portalTarget: 'renew',
        secondaryLabel: '刷新状态',
        secondaryAction: 'refresh_overview',
      };
    }

    const { limitBytes, usedBytes, remainingBytes } = extractTrafficMetrics({ entitlement, overview });
    const ent = entitlement?.entitlement || null;
    const expiresRaw = ent?.expiresAt || overview?.subscription?.expiresAt || null;
    const expiresMs = expiresRaw ? Date.parse(expiresRaw) : NaN;

    if (classified.state === 'subscription_expired' || (Number.isFinite(expiresMs) && expiresMs <= nowMs)) {
      return {
        id: 'quota_expiry',
        source: 'entitlement',
        notificationId: null,
        tone: 'critical',
        title: '您的定途套餐已到期',
        body: '当前套餐已超过有效期，新建连接将受限；续费后立即自动恢复专属出口。',
        ctaLabel: '立即续费套餐',
        ctaAction: 'open_recharge',
        portalTarget: 'renew',
        secondaryLabel: '刷新状态',
        secondaryAction: 'refresh_overview',
      };
    }
    if (limitBytes !== null && limitBytes > 0 && remainingBytes !== null) {
      const usedRatio = (limitBytes - remainingBytes) / limitBytes;
      const remainingRatio = remainingBytes / limitBytes;
      if (remainingBytes <= 0 || usedRatio >= 1) {
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'critical',
          title: '本周期流量额度已耗尽（100%）',
          body: '当前周期流量已全部使用完毕，请购买流量加量包或续费套餐以恢复连接。',
          ctaLabel: '购买加量包 / 续费',
          ctaAction: 'open_recharge',
          portalTarget: 'topup',
        };
      }
      if (remainingRatio <= 0.10 || usedRatio >= 0.90) {
        const pctUsed = Math.min(99, Math.round(usedRatio * 100));
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'critical',
          title: `本周期流量使用已达 ${pctUsed}%（余量不足 10%）`,
          body: '剩余流量不足 10%，建议立即增购流量加量包或升级套餐，避免工作中途连接受限。',
          ctaLabel: '立即增购流量',
          ctaAction: 'open_recharge',
          portalTarget: 'topup',
        };
      }
      if (usedRatio >= 0.8) {
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'warning',
          title: `本周期流量使用已达 ${Math.round(usedRatio * 100)}%`,
          body: '流量余量已低于 20%，可提前前往官网续费或增购流量加量包。',
          ctaLabel: '前往续费 / 加量包',
          ctaAction: 'open_recharge',
          portalTarget: 'topup',
        };
      }
    }
    if (Number.isFinite(expiresMs)) {
      const daysLeft = (expiresMs - nowMs) / 86_400_000;
      if (daysLeft <= 1) {
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'critical',
          title: '套餐将于 24 小时内到期',
          body: '请尽快续费以保持您的专属固定出口 IP 与工作台稳定在线。',
          ctaLabel: '立即续费套餐',
          ctaAction: 'open_recharge',
          portalTarget: 'renew',
        };
      }
      if (daysLeft <= 3) {
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'warning',
          title: `套餐将在 ${Math.ceil(daysLeft)} 天内到期`,
          body: '提前续费可无缝延续当前专属出口绑定与周期权益。',
          ctaLabel: '前往续费',
          ctaAction: 'open_recharge',
          portalTarget: 'renew',
        };
      }
      if (daysLeft <= 7) {
        return {
          id: 'quota_expiry',
          source: 'entitlement',
          notificationId: null,
          tone: 'warning',
          title: `套餐将于 ${Math.ceil(daysLeft)} 天后到期`,
          body: '建议提前续费以保留专属出口 IP 绑定，避免到期中断。',
          ctaLabel: '查看续费方案',
          ctaAction: 'open_recharge',
          portalTarget: 'renew',
        };
      }
    }
    return null;
  }

  function evaluatePriorityBanners({
    siteConfig = null,
    dismissedAnnouncementKey = '',
    dismissedUpdateVersion = '',
    notifications = [],
    bindingChangeNotice = null,
    entitlement = null,
    overview = null,
    currentVersion = '0.2.6',
    platform = 'windows',
    nowMs = Date.now(),
  } = {}) {
    const banners = [];
    const releaseStatus = evaluateReleaseStatus({ currentVersion, platform, siteConfig });

    // 1. System maintenance / announcement (collapsible by announcement content digest)
    const announcementText = typeof siteConfig?.site?.announcement === 'string' && siteConfig.site.announcement.trim()
      ? siteConfig.site.announcement.trim()
      : (typeof siteConfig?.site?.maintenance === 'string' && siteConfig.site.maintenance.trim()
        ? siteConfig.site.maintenance.trim()
        : '');
    const annKey = announcementText ? announcementDigest(announcementText) : '';
    if (announcementText && annKey !== dismissedAnnouncementKey) {
      banners.push({
        id: 'system_announcement',
        tone: siteConfig?.site?.maintenance ? 'warning' : 'info',
        title: siteConfig?.site?.maintenance ? '系统维护公告' : '平台公告',
        body: announcementText,
        dismissKey: annKey,
        dismissLabel: '收起公告',
      });
    }

    // 2. Exit IP changed (unread notification OR live bindingRevision change)
    const unreadExitNotif = (Array.isArray(notifications) ? notifications : []).find(
      item => item && !item.read && (item.eventType === 'exit_ip_changed' || item.category === 'exit_ip'),
    );
    if (unreadExitNotif) {
      banners.push({
        id: 'exit_ip_changed',
        tone: unreadExitNotif.severity === 'critical' ? 'critical' : 'warning',
        notificationId: unreadExitNotif.notificationId,
        title: unreadExitNotif.title || '专属出口 IP 已变更',
        body: unreadExitNotif.body || '服务端已更新您的专属出口绑定，建议立即执行出口与时区自检确认生效。',
        ctaLabel: '一键网络 / 出口自检',
        ctaAction: 'exit_self_check',
      });
    } else if (bindingChangeNotice && bindingChangeNotice.bindingRevision) {
      banners.push({
        id: 'exit_ip_changed',
        tone: 'warning',
        notificationId: null,
        title: '检测到专属出口绑定版本已更新',
        body: bindingChangeNotice.previousBindingRevision
          ? `绑定版本已由 ${bindingChangeNotice.previousBindingRevision} 更新为 ${bindingChangeNotice.bindingRevision}，建议立即执行一次出口与时区自检。`
          : `当前绑定版本已切换为 ${bindingChangeNotice.bindingRevision}，建议立即执行一次出口与时区自检。`,
        ctaLabel: '一键网络 / 出口自检',
        ctaAction: 'exit_self_check',
      });
    }

    // 3. Quota / Subscription expiry warning
    const quotaBanner = deriveQuotaExpiryBanner({ notifications, entitlement, overview, nowMs });
    if (quotaBanner) banners.push(quotaBanner);

    // 4. Mild update available banner (force upgrade is surfaced separately as a blocking card)
    if (releaseStatus.updateAvailable && releaseStatus.latestVersion && releaseStatus.latestVersion !== dismissedUpdateVersion) {
      const sizeText = releaseStatus.release?.sizeLabel ? ` · ${releaseStatus.release.sizeLabel}` : '';
      banners.push({
        id: 'update_available',
        tone: 'info',
        title: `发现新版本定途桌面端 v${releaseStatus.latestVersion}`,
        body: `当前版本 v${releaseStatus.currentVersion} 仍可正常使用${sizeText}，建议及时更新以获得最新稳定性优化。`,
        version: releaseStatus.latestVersion,
        ctaLabel: '前往下载更新',
        ctaAction: 'open_download',
        dismissLabel: '暂不提醒',
      });
    }

    return { releaseStatus, banners };
  }

  function validateTicketClosePayload({ rating = null, comment = '' } = {}) {
    const cleanComment = typeof comment === 'string' ? comment.trim() : '';
    const hasRating = rating !== null && rating !== undefined && rating !== '';
    const parsedRating = hasRating ? Number(rating) : null;
    if (hasRating && (!Number.isSafeInteger(parsedRating) || parsedRating < 1 || parsedRating > 5)) {
      return { ok: false, error: '满意度评分需为 1–5 星整数。' };
    }
    if (cleanComment.length > 500) {
      return { ok: false, error: '评价说明不能超过 500 字。' };
    }
    if (cleanComment && parsedRating === null) {
      return { ok: false, error: '填写评价说明前请先选择 1–5 星满意度评分。' };
    }
    return {
      ok: true,
      payload: {
        action: 'close',
        body: '',
        ...(parsedRating !== null ? { rating: parsedRating } : {}),
        ...(cleanComment ? { comment: cleanComment } : {}),
      },
    };
  }

  const api = Object.freeze({
    NOTIFICATION_CATEGORIES,
    NOTIFICATION_FILTER_TABS,
    NOTIFICATION_CATEGORY_LABELS,
    NOTIFICATION_PREF_FIELDS,
    LOCKED_CATEGORY_META,
    PLATFORM_LABELS,
    SUBSCRIPTION_REASONS,
    EXPIRY_TIERS,
    SUBSCRIPTION_PROMPT_STORAGE_PREFIX,
    parseSemver,
    compareSemver,
    evaluateReleaseStatus,
    announcementDigest,
    describeDeviceRevocation,
    filterNotificationsByTab,
    resolveNotificationAction,
    classifySubscriptionState,
    decideSubscriptionPrompt,
    markSubscriptionPromptShown,
    deriveQuotaExpiryBanner,
    evaluatePriorityBanners,
    validateTicketClosePayload,
  });

  if (root && typeof root === 'object') {
    root.DingtuInteractions = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
