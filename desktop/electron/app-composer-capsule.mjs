import net from 'node:net';

export const COMPOSER_CAPSULE_GLOBAL_KEY = '__dingtuAntigravityComposer';

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Validates that a CDP WebSocket debugger URL strictly points to the expected local loopback port.
 * Rejects any remote, LAN, non-ws, credentialed, or mismatched-port URL to prevent SSRF.
 */
export function isLoopbackCdpWebSocketUrl(rawUrl, expectedPort) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  if (!isValidPort(Number(expectedPort))) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:' || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) return false;
  const urlPort = parsed.port ? Number(parsed.port) : null;
  return urlPort === Number(expectedPort);
}

/**
 * Checks whether a /json/list target represents an Antigravity local renderer page
 * with a verified loopback CDP WebSocket debugger URL on `expectedPort`.
 */
export function isAntigravityChatTarget(target, expectedPort) {
  if (!target || typeof target !== 'object') return false;
  if (target.type !== 'page') return false;
  if (!isLoopbackCdpWebSocketUrl(target.webSocketDebuggerUrl, expectedPort)) return false;
  if (typeof target.url !== 'string' || !target.url.trim()) return false;
  let pageUrl;
  try {
    pageUrl = new URL(target.url.trim());
  } catch {
    return false;
  }
  if (pageUrl.protocol !== 'https:') return false;
  return ALLOWED_LOOPBACK_HOSTS.has(pageUrl.hostname.toLowerCase());
}

/**
 * Allocates an ephemeral TCP port bound strictly to 127.0.0.1.
 */
export async function allocateLoopbackPort({ createServer = net.createServer } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref?.();
    server.once('error', err => {
      try { server.close(); } catch {}
      reject(err);
    });
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? Number(addr.port) : 0;
      server.close(closeErr => {
        if (closeErr) return reject(closeErr);
        if (!isValidPort(port)) return reject(new Error('LOOPBACK_PORT_ALLOCATION_FAILED'));
        return resolve(port);
      });
    });
  });
}

/**
 * Returns loopback-only Chrome/Electron remote debugging launch flags for an allocated port.
 */
export function buildComposerLaunchArgs(port) {
  const num = Number(port);
  if (!isValidPort(num)) {
    throw new Error('COMPOSER_CDP_PORT_INVALID');
  }
  return Object.freeze([
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${num}`,
  ]);
}

const CAPSULE_CSS = `
[data-dingtu-ag-capsule],[data-dingtu-ag-details]{
  --dt-text-primary:var(--foreground,#1e293b);
  --dt-text-secondary:var(--muted-foreground,#64748b);
  --dt-surface-primary:var(--background,#ffffff);
  --dt-surface-secondary:var(--secondary,#f1f5f9);
  --dt-border:var(--border,rgba(127,127,127,.18));
  --dt-quota-high:var(--success,#16a34a);
  --dt-quota-medium:var(--foreground,#334155);
  --dt-quota-low:var(--warning,#d97706);
  --dt-quota-critical:var(--destructive,#dc2626);
}
[data-dingtu-ag-capsule]{
  appearance:none;-webkit-appearance:none;position:fixed;transform:translate(-50%,-50%);z-index:30;
  display:inline-flex;align-items:center;justify-content:center;gap:0;width:max-content;height:24px;
  box-sizing:border-box;font:inherit;font-size:12px;font-weight:500;line-height:17px;
  color:var(--dt-text-secondary);background:var(--dt-surface-primary);border:1px solid var(--dt-border);
  border-radius:9px;padding:0 6px;margin:0;white-space:nowrap;pointer-events:auto;cursor:pointer;box-shadow:none;
}
[data-dingtu-ag-capsule]::before{
  content:"";width:4px;height:4px;flex:0 0 4px;align-self:center;margin-inline:3px 4px;
  border-radius:50%;background:#8b7cdf;box-shadow:0 0 0 2px rgba(139,124,223,.12);
}
[data-dingtu-ag-capsule]:hover{background:var(--dt-surface-secondary)}
[data-dingtu-ag-capsule]:focus-visible{outline:2px solid var(--dt-text-primary);outline-offset:2px}
[data-dingtu-ag-capsule][hidden],[data-dingtu-ag-capsule] [hidden],[data-dingtu-ag-details][hidden]{display:none}
[data-dingtu-ag-capsule] [data-dingtu-metric]{
  display:inline-flex;align-items:baseline;justify-content:center;gap:4px;box-sizing:border-box;
  border:0;padding:0 5px;background:transparent;color:var(--dt-text-primary);font-variant-numeric:tabular-nums;
}
[data-dingtu-ag-capsule] [data-dingtu-metric-label]{font-size:11px;font-weight:400;color:var(--dt-text-secondary)}
[data-dingtu-ag-capsule] [data-dingtu-metric-value]{font-size:12px;font-weight:500}
[data-dingtu-ag-capsule] [data-dingtu-quota-tone="high"] [data-dingtu-metric-value]{color:var(--dt-quota-high)}
[data-dingtu-ag-capsule] [data-dingtu-quota-tone="medium"] [data-dingtu-metric-value]{color:var(--dt-quota-medium)}
[data-dingtu-ag-capsule] [data-dingtu-quota-tone="low"] [data-dingtu-metric-value]{color:var(--dt-quota-low)}
[data-dingtu-ag-capsule] [data-dingtu-quota-tone="critical"] [data-dingtu-metric-value]{color:var(--dt-quota-critical)}
[data-dingtu-ag-capsule] [data-dingtu-metric-key="context"]{
  border-inline-start:1px solid rgba(127,127,127,.22);margin-inline-start:3px;padding-inline-start:8px;
}
[data-dingtu-ag-capsule] [data-dingtu-metric-key="speed"]{
  border-inline-start:1px solid rgba(127,127,127,.22);margin-inline-start:3px;padding-inline-start:8px;
}
[data-dingtu-ag-capsule] [data-dingtu-metric-key="context"]:not([hidden])+[data-dingtu-metric-key="speed"]{
  border-inline-start:0;margin-inline-start:0;padding-inline-start:5px;
}
[data-dingtu-ag-capsule] [data-dingtu-context-ring]{position:relative;align-items:center}
[data-dingtu-ag-capsule] [data-dingtu-context-ring]::before{
  content:"";width:16px;height:16px;border-radius:50%;color:var(--dt-text-secondary);
  background:conic-gradient(currentColor var(--dingtu-context-fill,0%),rgba(127,127,127,.25) 0);
  -webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.5px));
  mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 1.5px));
}
[data-dingtu-ag-capsule] [data-dingtu-context-ring][data-dingtu-metric-unknown]::before{
  box-sizing:border-box;background:none;border:2px dashed currentColor;-webkit-mask:none;mask:none;
}
[data-dingtu-ag-details]{
  position:fixed;z-index:31;overflow:auto;max-width:calc(100vw - 24px);width:max-content;
  max-height:calc(100vh - 24px);box-sizing:border-box;border:1px solid var(--dt-border);
  border-radius:.75rem;padding:.625rem .75rem;background:var(--dt-surface-primary);
  color:var(--dt-text-primary);font:inherit;font-size:12px;box-shadow:0 8px 24px rgba(15,23,42,.12);
}
[data-dingtu-ag-details] header{display:flex;justify-content:space-between;align-items:center;gap:.75rem;margin-bottom:.5rem}
[data-dingtu-ag-details] button{
  appearance:none;font:inherit;color:var(--dt-text-primary);border:1px solid var(--dt-border);
  border-radius:.375rem;padding:.125rem .45rem;background:var(--dt-surface-primary);cursor:pointer;
}
[data-dingtu-ag-details] button:hover{background:var(--dt-surface-secondary)}
[data-dingtu-ag-details] dl{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:.25rem .75rem;margin:0}
[data-dingtu-ag-details] dt{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dt-text-secondary)}
[data-dingtu-ag-details] dd{margin:0;overflow-wrap:anywhere;text-align:end;font-variant-numeric:tabular-nums}
`.trim();

/**
 * Generates a self-contained, idempotent renderer injection expression.
 * Strictly zero external network calls: only invokes same-origin /exa.language_server_pb.LanguageServerService/* RPCs.
 */
export function buildComposerInjectionScript(settings = {}) {
  const safeSettings = {
    title: typeof settings.title === 'string' ? settings.title : '定途 · Antigravity 状态',
    quotaLabel: typeof settings.quotaLabel === 'string' ? settings.quotaLabel : '当前模型额度',
    fiveHourLabel: typeof settings.fiveHourLabel === 'string' ? settings.fiveHourLabel : '5h',
    weeklyLabel: typeof settings.weeklyLabel === 'string' ? settings.weeklyLabel : '周',
    contextLabel: typeof settings.contextLabel === 'string' ? settings.contextLabel : '上下文窗口',
    responseSpeedLabel: typeof settings.responseSpeedLabel === 'string' ? settings.responseSpeedLabel : '正文速度',
    overallSpeedLabel: typeof settings.overallSpeedLabel === 'string' ? settings.overallSpeedLabel : '含思考总速度',
    streamingSpeedLabel: typeof settings.streamingSpeedLabel === 'string' ? settings.streamingSpeedLabel : '流式速度',
    firstTokenLabel: typeof settings.firstTokenLabel === 'string' ? settings.firstTokenLabel : '首字耗时',
    closeLabel: typeof settings.closeLabel === 'string' ? settings.closeLabel : '关闭',
    noDataLabel: typeof settings.noDataLabel === 'string' ? settings.noDataLabel : '暂无',
  };

  const fnSource = (cfg, cssText, globalKey) => {
    if (window.top !== window || location.protocol !== 'https:' || (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost')) {
      return false;
    }
    if (window[globalKey] && typeof window[globalKey].refresh === 'function') {
      return window[globalKey].refresh(cfg);
    }
    const footerSelector = '[data-agent-composer-root].agy-composer-footer';
    if (!document.body || !document.querySelector(footerSelector)) return false;
    const pickerSelector = '[data-testid="model-selector-trigger"]';
    const viewSelector = '[data-testid="conversation-view"][data-cascade-id]';
    const controlSelector = 'button, a[href], input, [role="button"], [role="combobox"]';

    const root = { settings: cfg, quota: { summary: null, status: null, lastAt: 0 }, active: null };
    const lifecycle = new AbortController();
    window[globalKey] = root;

    const style = document.createElement('style');
    style.setAttribute('data-dingtu-ag-style', '');
    style.textContent = cssText;
    document.head.append(style);

    const capsule = document.createElement('button');
    capsule.type = 'button';
    capsule.hidden = true;
    capsule.setAttribute('data-dingtu-ag-capsule', '');
    capsule.setAttribute('aria-haspopup', 'dialog');
    capsule.setAttribute('aria-controls', 'dingtu-ag-composer-details');
    capsule.setAttribute('aria-expanded', 'false');

    const details = document.createElement('div');
    details.id = 'dingtu-ag-composer-details';
    details.hidden = true;
    details.setAttribute('data-dingtu-ag-details', '');
    details.setAttribute('role', 'dialog');
    const header = document.createElement('header');
    const titleEl = document.createElement('strong');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    const rowsEl = document.createElement('dl');
    header.append(titleEl, closeBtn);
    details.append(header, rowsEl);
    document.body.append(capsule, details);

    const rpcServicePrefix = '/exa.language_server_pb.LanguageServerService/';
    function readCsrfToken() {
      try {
        return window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || '';
      } catch {
        return '';
      }
    }

    async function callSameOriginRpc(method, payload) {
      const csrf = readCsrfToken();
      const res = await fetch(rpcServicePrefix + method, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          ...(csrf ? { 'x-codeium-csrf-token': csrf } : {}),
        },
        body: JSON.stringify(payload || {}),
        signal: lifecycle.signal,
      });
      if (!res.ok) return null;
      return res.json().catch(() => null);
    }

    function isRetiredArgonModel(nameOrId) {
      const s = String(nameOrId || '').toLowerCase();
      return s.includes('argon') || s.includes('placeholder_m18');
    }

    function classifyGroup(labelOrId) {
      const s = String(labelOrId || '').toLowerCase();
      if (s.includes('gemini') && s.includes('flash')) return 'gemini_flash';
      if (s.includes('gemini') && s.includes('pro')) return 'gemini_pro';
      if (s.includes('gemini')) return 'gemini_pro';
      if (s.includes('claude') || s.includes('gpt') || s.includes('oss')) return 'claude_3p';
      if (s.includes('carbon')) return 'carbon';
      return 'claude_3p';
    }

    function pickModelGroup(selectedLabel) {
      const clean = String(selectedLabel || '').replace(/^Orchestrator\s+/i, '').trim();
      return clean ? classifyGroup(clean) : null;
    }

    function quotaTone(pct) {
      if (!Number.isFinite(pct)) return 'neutral';
      if (pct >= 50) return 'high';
      if (pct >= 20) return 'medium';
      if (pct > 5) return 'low';
      return 'critical';
    }

    function parseDurationSec(raw) {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      if (typeof raw === 'string') {
        const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)s$/i);
        if (m) return Number(m[1]);
      }
      if (raw && typeof raw === 'object' && (raw.seconds !== undefined || raw.nanos !== undefined)) {
        return Number(raw.seconds || 0) + Number(raw.nanos || 0) / 1e9;
      }
      return null;
    }

    function extractQuotaWindows(summary, status, selectedLabel) {
      const buckets = [];
      const fromConfigs = summary?.quotaInfo?.modelQuotaConfigs || status?.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
      const targetGroup = pickModelGroup(selectedLabel);
      for (const cfgItem of Array.isArray(fromConfigs) ? fromConfigs : []) {
        const label = cfgItem?.label || cfgItem?.modelOrAlias?.model || cfgItem?.model || '';
        if (!label || isRetiredArgonModel(label)) continue;
        const group = classifyGroup(label);
        if (targetGroup && group !== targetGroup) continue;
        const qi = cfgItem?.quotaInfo || {};
        const frac = Number(qi.remainingFraction ?? qi.remaining_fraction);
        if (!Number.isFinite(frac)) continue;
        const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
        const resetAt = qi.resetTime || qi.reset_time || null;
        buckets.push({
          period: qi.quotaWindowDuration?.includes?.('604800') || String(label).toLowerCase().includes('week') ? 'weekly' : '5h',
          percent: pct,
          reset: resetAt,
        });
      }
      if (!buckets.length) {
        const credits = summary?.quotaWindows || summary?.windows || [];
        for (const w of Array.isArray(credits) ? credits : []) {
          const pct = Number(w?.remainingPct ?? w?.remainingPercent);
          if (!Number.isFinite(pct)) continue;
          buckets.push({
            period: w?.period === 'weekly' || String(w?.id || '').includes('week') ? 'weekly' : '5h',
            percent: Math.max(0, Math.min(100, Math.round(pct))),
            reset: w?.resetAt || null,
          });
        }
      }
      const dedup = [];
      const seenPeriod = new Set();
      for (const item of buckets) {
        if (seenPeriod.has(item.period)) continue;
        seenPeriod.add(item.period);
        dedup.push(item);
      }
      return dedup.slice(0, 2);
    }

    function formatResetCountdown(iso) {
      if (!iso) return '';
      const target = Date.parse(iso);
      if (!Number.isFinite(target)) return '';
      const diffMin = Math.max(0, Math.round((target - Date.now()) / 60_000));
      if (diffMin < 60) return diffMin + 'm';
      const h = Math.floor(diffMin / 60);
      if (h < 24) return h + 'h' + (diffMin % 60 ? (diffMin % 60) + 'm' : '');
      const d = Math.floor(h / 24);
      return d + 'd' + (h % 24 ? (h % 24) + 'h' : '');
    }

    function formatSpeedNumber(v) {
      return Number.isFinite(v) ? (Math.round(v * 10) / 10).toFixed(1) : null;
    }

    function computeTrajectoryMetrics(stepsList) {
      if (!Array.isArray(stepsList) || !stepsList.length) return null;
      let contextUsed = null;
      let contextMax = null;
      let latestSpeed = null;
      for (let i = stepsList.length - 1; i >= 0; i -= 1) {
        const meta = stepsList[i]?.chatModel || stepsList[i]?.generatorMetadata?.chatModel || stepsList[i];
        const ctx = meta?.chatStartMetadata?.contextWindowMetadata || meta?.contextWindowMetadata;
        if (contextUsed === null && ctx && Number.isFinite(Number(ctx.estimatedTokensUsed)) && Number.isFinite(Number(ctx.maxContextTokens))) {
          contextUsed = Number(ctx.estimatedTokensUsed);
          contextMax = Number(ctx.maxContextTokens);
        }
        const usage = meta?.usage || stepsList[i]?.usage;
        const streamSec = parseDurationSec(meta?.streamingDuration || stepsList[i]?.streamingDuration);
        const ttftSec = parseDurationSec(meta?.timeToFirstToken || stepsList[i]?.timeToFirstToken);
        const respTokens = Number(usage?.responseOutputTokens ?? usage?.outputTokens);
        const thinkTokens = Number(usage?.thinkingOutputTokens || 0);
        const totalOut = Number.isFinite(respTokens) ? respTokens + (Number.isFinite(thinkTokens) ? thinkTokens : 0) : null;
        if (!latestSpeed && Number.isFinite(streamSec) && streamSec > 0 && Number.isFinite(totalOut) && totalOut > 0) {
          const totalDuration = Number.isFinite(ttftSec) && ttftSec > 0 ? streamSec + ttftSec : streamSec;
          latestSpeed = {
            streamingRate: totalOut / streamSec,
            overallRate: totalDuration > 0 ? totalOut / totalDuration : null,
            rate: Number.isFinite(respTokens) && respTokens > 0 ? respTokens / streamSec : totalOut / streamSec,
            first: ttftSec,
            totalTokens: totalOut,
            streamingSeconds: streamSec,
          };
        }
        if (contextUsed !== null && latestSpeed) break;
      }
      return {
        context: contextUsed !== null ? { used: contextUsed, max: contextMax } : null,
        speed: latestSpeed,
      };
    }

    function chatScope() {
      const footer = document.querySelector(footerSelector);
      if (!footer) return null;
      const picker = footer.querySelector(pickerSelector) || document.querySelector(pickerSelector);
      const view = document.querySelector(viewSelector);
      return {
        footer,
        model: picker?.textContent?.trim() || '',
        cascadeId: view?.getAttribute('data-cascade-id') || '',
      };
    }

    let lastRenderedSig = '';
    let observedFooter = null;

    function buildMetricSpan(kind, labelText, valueText, tone, tooltip) {
      const wrap = document.createElement('span');
      wrap.setAttribute('data-dingtu-metric', '');
      wrap.setAttribute('data-dingtu-metric-key', kind);
      if (tone) wrap.setAttribute('data-dingtu-quota-tone', tone);
      if (tooltip) wrap.setAttribute('title', tooltip);
      if (kind === 'context') {
        wrap.setAttribute('data-dingtu-context-ring', '');
        if (!valueText) wrap.setAttribute('data-dingtu-metric-unknown', '');
        else wrap.style.setProperty('--dingtu-context-fill', valueText);
      } else {
        if (!valueText) wrap.setAttribute('data-dingtu-metric-unknown', '');
        if (labelText) {
          const l = document.createElement('span');
          l.setAttribute('data-dingtu-metric-label', '');
          l.textContent = labelText;
          wrap.append(l);
        }
        const v = document.createElement('span');
        v.setAttribute('data-dingtu-metric-value', '');
        v.textContent = valueText || root.settings.noDataLabel;
        wrap.append(v);
      }
      return wrap;
    }

    function positionCapsule(scope) {
      if (!scope?.footer) return false;
      const fRect = scope.footer.getBoundingClientRect();
      if (!fRect.width || !fRect.height) return false;
      const controls = Array.from(scope.footer.querySelectorAll(controlSelector)).filter(el => el !== capsule && el.getBoundingClientRect().width > 0);
      let leftEdge = fRect.left + 8;
      let rightEdge = fRect.right - 8;
      const midX = fRect.left + fRect.width / 2;
      for (const el of controls) {
        const r = el.getBoundingClientRect();
        if (r.right <= midX && r.right + 8 > leftEdge) leftEdge = r.right + 8;
        if (r.left >= midX && r.left - 8 < rightEdge) rightEdge = r.left - 8;
      }
      const gap = rightEdge - leftEdge;
      if (gap < 90) {
        capsule.hidden = true;
        return false;
      }
      capsule.hidden = false;
      capsule.style.left = Math.round((leftEdge + rightEdge) / 2) + 'px';
      capsule.style.top = Math.round(fRect.top + fRect.height / 2) + 'px';
      const speedEl = capsule.querySelector('[data-dingtu-metric-key="speed"]');
      const ctxEl = capsule.querySelector('[data-dingtu-metric-key="context"]');
      if (speedEl) speedEl.hidden = false;
      if (ctxEl) ctxEl.hidden = false;
      if (capsule.getBoundingClientRect().width > gap && speedEl) speedEl.hidden = true;
      if (capsule.getBoundingClientRect().width > gap && ctxEl) ctxEl.hidden = true;
      if (capsule.getBoundingClientRect().width > gap) {
        capsule.hidden = true;
        return false;
      }
      return true;
    }

    function renderDetails(windows, metrics) {
      titleEl.textContent = root.settings.title;
      closeBtn.textContent = root.settings.closeLabel;
      const pairs = [];
      for (const w of windows) {
        const resetStr = formatResetCountdown(w.reset);
        const keyLabel = w.period === 'weekly' ? root.settings.weeklyLabel + '额度' : root.settings.fiveHourLabel + '额度';
        pairs.push([keyLabel, w.percent + '%' + (resetStr ? ' · ' + resetStr : '')]);
      }
      if (!windows.length) pairs.push([root.settings.quotaLabel, root.settings.noDataLabel]);
      const ctx = metrics?.context;
      const ctxPct = ctx && ctx.max > 0 ? Math.round(Math.min(1, ctx.used / ctx.max) * 100) + '%' : root.settings.noDataLabel;
      const ctxDetail = ctx && ctx.max > 0 ? `${ctxPct} (${ctx.used.toLocaleString()} / ${ctx.max.toLocaleString()})` : root.settings.noDataLabel;
      pairs.push([root.settings.contextLabel, ctxDetail]);
      const sp = metrics?.speed;
      const fmtRate = v => (formatSpeedNumber(v) ? formatSpeedNumber(v) + ' tok/s' : root.settings.noDataLabel);
      pairs.push([root.settings.responseSpeedLabel, fmtRate(sp?.rate)]);
      pairs.push([root.settings.overallSpeedLabel, fmtRate(sp?.overallRate)]);
      pairs.push([root.settings.streamingSpeedLabel, fmtRate(sp?.streamingRate)]);
      if (Number.isFinite(sp?.first)) pairs.push([root.settings.firstTokenLabel, (Math.round(sp.first * 100) / 100) + ' s']);
      rowsEl.replaceChildren(...pairs.flatMap(([k, v]) => {
        const dt = document.createElement('dt');
        const dd = document.createElement('dd');
        dt.textContent = k;
        dd.textContent = v;
        return [dt, dd];
      }));
      const rect = capsule.getBoundingClientRect();
      const dWidth = details.getBoundingClientRect().width || 240;
      details.style.left = Math.max(12, Math.min((rect.left + rect.right - dWidth) / 2, innerWidth - dWidth - 12)) + 'px';
      details.style.bottom = (innerHeight - rect.top + 8) + 'px';
    }

    function setOpen(open) {
      details.hidden = !open;
      capsule.setAttribute('aria-expanded', String(Boolean(open)));
      if (open) {
        const scope = chatScope();
        const windows = extractQuotaWindows(root.quota.summary, root.quota.status, scope?.model || '');
        renderDetails(windows, root.active);
      }
    }

    function render() {
      const scope = chatScope();
      if (observedFooter !== scope?.footer) {
        layoutObserver.disconnect();
        observedFooter = scope?.footer || null;
        if (observedFooter) layoutObserver.observe(observedFooter);
      }
      if (!scope) {
        capsule.hidden = true;
        setOpen(false);
        return;
      }
      const windows = extractQuotaWindows(root.quota.summary, root.quota.status, scope.model);
      const metrics = root.active;
      const ctx = metrics?.context;
      const ctxPct = ctx && ctx.max > 0 ? Math.round(Math.min(1, ctx.used / ctx.max) * 100) + '%' : '';
      const sp = metrics?.speed;
      const dispRate = Number.isFinite(sp?.streamingRate) ? sp.streamingRate : (Number.isFinite(sp?.rate) ? sp.rate : null);
      const rateStr = formatSpeedNumber(dispRate);
      const parts = windows.map(w => ['quota', w.period === 'weekly' ? root.settings.weeklyLabel : root.settings.fiveHourLabel, w.percent + '%', quotaTone(w.percent), '']);
      if (!parts.length) parts.push(['quota', root.settings.fiveHourLabel, '--', 'neutral', root.settings.quotaLabel]);
      parts.push(['context', '', ctxPct, null, ctxPct ? `${root.settings.contextLabel} ${ctxPct}` : root.settings.contextLabel]);
      parts.push(['speed', '', rateStr ? rateStr + ' tok/s' : '-- tok/s', null, root.settings.streamingSpeedLabel]);
      const sig = JSON.stringify(parts);
      if (sig !== lastRenderedSig) {
        capsule.replaceChildren(...parts.map(args => buildMetricSpan(...args)));
        lastRenderedSig = sig;
      }
      positionCapsule(scope);
      if (!details.hidden) renderDetails(windows, metrics);
    }

    let quotaInFlight = false;
    let trajInFlight = false;
    async function pollQuota() {
      if (quotaInFlight || lifecycle.signal.aborted) return;
      quotaInFlight = true;
      try {
        const [summary, status] = await Promise.all([
          callSameOriginRpc('RetrieveUserQuotaSummary', {}).catch(() => null),
          callSameOriginRpc('GetUserStatus', {}).catch(() => null),
        ]);
        if (summary) root.quota.summary = summary;
        if (status) root.quota.status = status;
        root.quota.lastAt = Date.now();
        render();
      } finally {
        quotaInFlight = false;
      }
    }

    async function pollTrajectory() {
      const scope = chatScope();
      if (!scope?.cascadeId || trajInFlight || lifecycle.signal.aborted) return;
      trajInFlight = true;
      try {
        const traj = await callSameOriginRpc('GetCascadeTrajectory', { cascadeId: scope.cascadeId }).catch(() => null);
        const totalSteps = Number(traj?.trajectory?.steps?.length || traj?.numTotalSteps || 0);
        const offset = Math.max(0, totalSteps - 12);
        const gen = await callSameOriginRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: scope.cascadeId,
          generatorMetadataOffset: offset,
          includeMessages: false,
        }).catch(() => null);
        const list = Array.isArray(gen?.generatorMetadata) ? gen.generatorMetadata : (Array.isArray(traj?.trajectory?.steps) ? traj.trajectory.steps.slice(-12) : []);
        const computed = computeTrajectoryMetrics(list);
        if (computed) root.active = computed;
        render();
      } finally {
        trajInFlight = false;
      }
    }

    capsule.addEventListener('click', ev => {
      ev.stopPropagation();
      setOpen(details.hidden);
    }, { signal: lifecycle.signal });
    closeBtn.addEventListener('click', () => setOpen(false), { signal: lifecycle.signal });
    document.addEventListener('click', ev => {
      if (!details.hidden && !details.contains(ev.target) && !capsule.contains(ev.target)) setOpen(false);
    }, { capture: true, signal: lifecycle.signal });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !details.hidden) setOpen(false);
    }, { signal: lifecycle.signal });
    window.addEventListener('resize', render, { signal: lifecycle.signal });

    const layoutObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(render)
      : { observe() {}, disconnect() {} };
    const mutObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(render)
      : { observe() {}, disconnect() {} };
    mutObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-model-label', 'data-cascade-id', 'aria-hidden'],
    });

    const quotaTimer = setInterval(() => { void pollQuota(); }, 30_000);
    const trajTimer = setInterval(() => { void pollTrajectory(); }, 1_500);

    root.refresh = nextSettings => {
      root.settings = { ...root.settings, ...(nextSettings && typeof nextSettings === 'object' ? nextSettings : {}) };
      render();
      void pollQuota();
      void pollTrajectory();
      return true;
    };
    root.dispose = () => {
      clearInterval(quotaTimer);
      clearInterval(trajTimer);
      lifecycle.abort();
      layoutObserver.disconnect();
      mutObserver.disconnect();
      capsule.remove();
      details.remove();
      style.remove();
      delete window[globalKey];
      return true;
    };

    return root.refresh(cfg);
  };

  return `(${fnSource.toString()})(${JSON.stringify(safeSettings)}, ${JSON.stringify(CAPSULE_CSS)}, ${JSON.stringify(COMPOSER_CAPSULE_GLOBAL_KEY)})`;
}

export function buildComposerDisposeScript() {
  return `(() => Boolean(window[${JSON.stringify(COMPOSER_CAPSULE_GLOBAL_KEY)}]?.dispose?.()))()`;
}

async function defaultEvaluateOverCdp({
  WebSocketImpl,
  websocketUrl,
  expression,
  timeoutMs = 2000,
}) {
  if (typeof WebSocketImpl !== 'function') return null;
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let ws = null;
    const finish = val => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws?.close?.(); } catch {}
      resolve(val);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      ws = new WebSocketImpl(websocketUrl);
    } catch {
      finish(null);
      return;
    }
    const handleMessage = rawData => {
      try {
        const text = typeof rawData === 'string'
          ? rawData
          : (typeof rawData?.data === 'string' ? rawData.data : Buffer.from(rawData?.data || rawData || '').toString('utf8'));
        const msg = JSON.parse(text);
        if (msg?.id === 3) {
          finish(msg?.result?.result?.value ?? null);
        }
      } catch {}
    };
    const handleOpen = () => {
      try {
        ws.send(JSON.stringify({
          id: 3,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: false },
        }));
      } catch {
        finish(null);
      }
    };
    const handleError = () => finish(null);
    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', handleOpen);
      ws.addEventListener('message', handleMessage);
      ws.addEventListener('error', handleError);
      ws.addEventListener('close', () => finish(null));
    } else if (typeof ws.on === 'function') {
      ws.on('open', handleOpen);
      ws.on('message', handleMessage);
      ws.on('error', handleError);
      ws.on('close', () => finish(null));
    } else {
      finish(null);
    }
  });
}

/**
 * Manages optional loopback CDP attachment for Antigravity's in-app composer capsule.
 * When disabled (the default), zero debugging ports are opened and zero CDP args are injected.
 */
export function createAntigravityComposerCapsuleController({
  isEnabledProvider = () => false,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  allocatePortImpl = allocateLoopbackPort,
  evaluateTargetImpl = null,
  pollIntervalMs = 2000,
  disposeTimeoutMs = 550,
  onAudit = null,
} = {}) {
  const sessions = new Map();
  const audit = (event, details) => { try { onAudit?.(event, details); } catch {} };

  async function queryMatchingTargets(port) {
    if (typeof fetchImpl !== 'function' || !isValidPort(Number(port))) return [];
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), Math.min(2000, disposeTimeoutMs * 3)) : null;
    timer?.unref?.();
    try {
      const res = await fetchImpl(`http://127.0.0.1:${Number(port)}/json/list`, {
        method: 'GET',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res || !res.ok) return [];
      const list = await res.json().catch(() => null);
      if (!Array.isArray(list)) return [];
      return list.filter(t => isAntigravityChatTarget(t, Number(port)));
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function evalTarget(target, port, expression, timeoutMs) {
    const wsUrl = target?.webSocketDebuggerUrl;
    if (!isLoopbackCdpWebSocketUrl(wsUrl, port)) return null;
    if (typeof evaluateTargetImpl === 'function') {
      return evaluateTargetImpl({ websocketUrl: wsUrl, target, expression, timeoutMs });
    }
    return defaultEvaluateOverCdp({
      WebSocketImpl,
      websocketUrl: wsUrl,
      expression,
      timeoutMs,
    });
  }

  async function pollSession(instanceId) {
    const session = sessions.get(instanceId);
    if (!session || session.polling || !isEnabledProvider()) return false;
    session.polling = true;
    try {
      const targets = await queryMatchingTargets(session.port);
      if (!targets.length) return false;
      const expr = buildComposerInjectionScript();
      for (const target of targets) {
        session.lastTargets.set(target.webSocketDebuggerUrl, target);
        await evalTarget(target, session.port, expr, Math.min(2000, Math.max(disposeTimeoutMs, 1000))).catch(() => null);
      }
      return true;
    } finally {
      session.polling = false;
    }
  }

  async function prepareLaunch({ appId, instanceId } = {}) {
    if (appId !== 'antigravity' || isEnabledProvider() !== true) {
      return Object.freeze({ enabled: false, port: null, extraArgs: Object.freeze([]) });
    }
    const port = await allocatePortImpl();
    if (!isValidPort(Number(port))) {
      return Object.freeze({ enabled: false, port: null, extraArgs: Object.freeze([]) });
    }
    return Object.freeze({
      enabled: true,
      port: Number(port),
      extraArgs: buildComposerLaunchArgs(Number(port)),
      instanceId: instanceId || 'main',
    });
  }

  function attach({ appId, instanceId, port } = {}) {
    if (appId !== 'antigravity' || !instanceId || !isValidPort(Number(port)) || isEnabledProvider() !== true) {
      return false;
    }
    const existing = sessions.get(instanceId);
    if (existing?.timer) {
      clearInterval(existing.timer);
    }
    const session = {
      appId,
      instanceId,
      port: Number(port),
      lastTargets: new Map(),
      polling: false,
      timer: null,
    };
    const interval = Math.max(50, Number(pollIntervalMs) || 2000);
    session.timer = setInterval(() => {
      void pollSession(instanceId).catch(() => {});
    }, interval);
    session.timer.unref?.();
    sessions.set(instanceId, session);
    audit('composer_capsule_attached', { appId });
    return true;
  }

  async function detach(instanceId, { disposeRemote = true } = {}) {
    const session = sessions.get(instanceId);
    if (!session) return false;
    if (session.timer) {
      clearInterval(session.timer);
      session.timer = null;
    }
    const targets = [...session.lastTargets.values()];
    sessions.delete(instanceId);
    if (disposeRemote && targets.length > 0) {
      const disposeExpr = buildComposerDisposeScript();
      await Promise.allSettled(
        targets.map(t => evalTarget(t, session.port, disposeExpr, disposeTimeoutMs)),
      );
    }
    return true;
  }

  async function detachByApp(appId, { disposeRemote = true } = {}) {
    const ids = [];
    for (const [id, session] of sessions.entries()) {
      if (session.appId === appId) ids.push(id);
    }
    await Promise.allSettled(ids.map(id => detach(id, { disposeRemote })));
    return ids.length;
  }

  async function setEnabled(enabled) {
    if (enabled === true) return true;
    const ids = [...sessions.keys()];
    await Promise.allSettled(ids.map(id => detach(id, { disposeRemote: true })));
    return false;
  }

  async function dispose() {
    const ids = [...sessions.keys()];
    await Promise.allSettled(ids.map(id => detach(id, { disposeRemote: true })));
  }

  function status() {
    return Object.freeze({
      enabled: Boolean(isEnabledProvider()),
      activeCount: sessions.size,
      sessions: Object.freeze([...sessions.values()].map(s => Object.freeze({
        instanceId: s.instanceId,
        port: s.port,
      }))),
    });
  }

  return Object.freeze({
    prepareLaunch,
    attach,
    pollSession,
    detach,
    detachByApp,
    setEnabled,
    dispose,
    status,
  });
}
