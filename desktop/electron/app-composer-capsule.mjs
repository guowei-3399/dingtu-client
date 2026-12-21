import net from 'node:net';
import { isTunnelEnvironmentMode } from './environment-mode.mjs';

export const COMPOSER_CAPSULE_GLOBAL_KEY = '__dingtuAntigravityComposer';
export const CODEX_COMPOSER_CAPSULE_GLOBAL_KEY = '__dingtuCodexComposer';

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
 * Checks whether a /json/list target represents a Codex Desktop renderer page
 * with a verified loopback CDP WebSocket debugger URL on `expectedPort`.
 */
export function isCodexChatTarget(target, expectedPort) {
  if (!target || typeof target !== 'object') return false;
  if (target.type !== 'page') return false;
  if (!isLoopbackCdpWebSocketUrl(target.webSocketDebuggerUrl, expectedPort)) return false;
  if (typeof target.url !== 'string' || !target.url.trim()) return false;
  const raw = target.url.trim();
  if (/^(?:app|file):\/\//i.test(raw)) return true;
  let pageUrl;
  try {
    pageUrl = new URL(raw);
  } catch {
    return false;
  }
  if ((pageUrl.protocol === 'http:' || pageUrl.protocol === 'https:') && ALLOWED_LOOPBACK_HOSTS.has(pageUrl.hostname.toLowerCase())) {
    return true;
  }
  return pageUrl.protocol === 'https:' && /(?:^|\.)(?:chatgpt\.com|openai\.com)$/i.test(pageUrl.hostname);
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

    const root = { settings: cfg, quota: { summary: null, status: null, lastAt: 0 }, active: null, lastTrajectoryPollAt: 0 };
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
    let lastPosSig = '';
    let observedFooter = null;
    let renderTimerId = null;
    let renderRafId = null;
    let lastRenderAtMs = 0;
    let disposed = false;
    let mountedRendered = false;

    const MIN_RENDER_INTERVAL_MS = 120;
    const isOwnNode = node => Boolean(
      node && (
        node === style
        || node === capsule
        || node === details
        || (typeof capsule.contains === 'function' && capsule.contains(node))
        || (typeof details.contains === 'function' && details.contains(node))
      ),
    );
    const hasOnlyOwnNodes = list => {
      if (!list || !list.length) return true;
      for (const node of list) {
        if (!isOwnNode(node)) return false;
      }
      return true;
    };
    const cancelScheduledRender = () => {
      if (renderTimerId !== null && typeof clearTimeout === 'function') {
        clearTimeout(renderTimerId);
      }
      renderTimerId = null;
      if (renderRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(renderRafId);
      }
      renderRafId = null;
    };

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

    function positionCapsule(scope, forceMeasure = false) {
      if (!scope?.footer) return false;
      const fRect = scope.footer.getBoundingClientRect();
      if (!fRect.width || !fRect.height) return false;
      let leftEdge = fRect.left + 8;
      let rightEdge = fRect.right - 8;
      const midX = fRect.left + fRect.width / 2;
      for (const el of scope.footer.querySelectorAll(controlSelector)) {
        if (el === capsule) continue;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0)) continue;
        if (r.right <= midX && r.right + 8 > leftEdge) leftEdge = r.right + 8;
        if (r.left >= midX && r.left - 8 < rightEdge) rightEdge = r.left - 8;
      }
      const gap = rightEdge - leftEdge;
      if (gap < 90) {
        if (!capsule.hidden) capsule.hidden = true;
        lastPosSig = '';
        return false;
      }
      const centerX = Math.round((leftEdge + rightEdge) / 2);
      const centerY = Math.round(fRect.top + fRect.height / 2);
      const posSig = `${centerX}|${centerY}|${Math.round(gap)}|${lastRenderedSig}`;
      if (!forceMeasure && posSig === lastPosSig && !capsule.hidden) {
        return true;
      }
      if (capsule.hidden && capsule.style) {
        capsule.style.visibility = 'hidden';
      }
      if (capsule.hidden) capsule.hidden = false;
      const leftPx = centerX + 'px';
      const topPx = centerY + 'px';
      if (capsule.style.left !== leftPx) capsule.style.left = leftPx;
      if (capsule.style.top !== topPx) capsule.style.top = topPx;
      const speedEl = capsule.querySelector('[data-dingtu-metric-key="speed"]');
      const ctxEl = capsule.querySelector('[data-dingtu-metric-key="context"]');
      if (speedEl && speedEl.hidden) speedEl.hidden = false;
      if (ctxEl && ctxEl.hidden) ctxEl.hidden = false;
      if (speedEl && capsule.getBoundingClientRect().width > gap) speedEl.hidden = true;
      if (ctxEl && capsule.getBoundingClientRect().width > gap) ctxEl.hidden = true;
      if (capsule.getBoundingClientRect().width > gap) {
        capsule.hidden = true;
        if (capsule.style?.visibility) capsule.style.visibility = '';
        lastPosSig = '';
        return false;
      }
      if (capsule.style?.visibility) capsule.style.visibility = '';
      lastPosSig = posSig;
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
      if (disposed || lifecycle.signal.aborted) return;
      cancelScheduledRender();
      lastRenderAtMs = Date.now();
      mountedRendered = true;
      const scope = chatScope();
      if (observedFooter !== scope?.footer) {
        layoutObserver.disconnect();
        observedFooter = scope?.footer || null;
        if (observedFooter) layoutObserver.observe(observedFooter);
      }
      if (!scope) {
        if (!capsule.hidden) capsule.hidden = true;
        lastPosSig = '';
        if (!details.hidden) setOpen(false);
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
      const contentChanged = sig !== lastRenderedSig;
      if (contentChanged) {
        capsule.replaceChildren(...parts.map(args => buildMetricSpan(...args)));
        lastRenderedSig = sig;
      }
      positionCapsule(scope, contentChanged);
      if (!details.hidden) renderDetails(windows, metrics);
    }

    function scheduleNextFrame() {
      if (disposed || lifecycle.signal.aborted || renderRafId !== null || renderTimerId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        renderRafId = requestAnimationFrame(() => {
          renderRafId = null;
          if (!disposed && !lifecycle.signal.aborted) render();
        });
      } else if (typeof setTimeout === 'function') {
        renderTimerId = setTimeout(() => {
          renderTimerId = null;
          if (!disposed && !lifecycle.signal.aborted) render();
        }, 16);
      } else {
        render();
      }
    }

    function scheduleRender() {
      if (disposed || lifecycle.signal.aborted || renderTimerId !== null || renderRafId !== null) return;
      if (typeof setTimeout !== 'function' && typeof requestAnimationFrame !== 'function') {
        render();
        return;
      }
      const elapsed = Date.now() - lastRenderAtMs;
      const waitMs = elapsed >= MIN_RENDER_INTERVAL_MS ? 0 : (MIN_RENDER_INTERVAL_MS - elapsed);
      if (waitMs > 0 && typeof setTimeout === 'function') {
        renderTimerId = setTimeout(() => {
          renderTimerId = null;
          scheduleNextFrame();
        }, waitMs);
        return;
      }
      scheduleNextFrame();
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
        scheduleRender();
      } finally {
        quotaInFlight = false;
      }
    }

    const genMetaCountByCascade = new Map();
    const seededCascadeAt = new Map();
    function rememberGenMetaCount(cascadeId, count) {
      if (!cascadeId || !Number.isFinite(count) || count <= 0) return;
      if (genMetaCountByCascade.has(cascadeId)) genMetaCountByCascade.delete(cascadeId);
      genMetaCountByCascade.set(cascadeId, count);
      while (genMetaCountByCascade.size > 32) {
        const oldest = genMetaCountByCascade.keys().next().value;
        genMetaCountByCascade.delete(oldest);
      }
    }
    function rememberSeededCascade(cascadeId, ts = Date.now()) {
      if (!cascadeId) return;
      if (seededCascadeAt.has(cascadeId)) seededCascadeAt.delete(cascadeId);
      seededCascadeAt.set(cascadeId, ts);
      while (seededCascadeAt.size > 32) {
        const oldest = seededCascadeAt.keys().next().value;
        seededCascadeAt.delete(oldest);
      }
    }

    async function pollTrajectory() {
      const scope = chatScope();
      if (!scope?.cascadeId || trajInFlight || lifecycle.signal.aborted) return;
      const cascadeId = scope.cascadeId;
      trajInFlight = true;
      root.lastTrajectoryPollAt = Date.now();
      try {
        if (root.activeCascadeId !== cascadeId) {
          root.active = null;
          root.activeCascadeId = cascadeId;
        }
        const nowMs = Date.now();
        const hasCachedCount = genMetaCountByCascade.has(cascadeId);
        const lastSeedMs = seededCascadeAt.get(cascadeId) || 0;
        const shouldSeedTrajectory = !hasCachedCount && (!lastSeedMs || (nowMs - lastSeedMs) >= 30_000);
        let traj = null;
        let embeddedMeta = [];
        let totalMetaFromTraj = 0;
        if (shouldSeedTrajectory) {
          rememberSeededCascade(cascadeId, nowMs);
          traj = await callSameOriginRpc('GetCascadeTrajectory', { cascadeId }).catch(() => null);
          embeddedMeta = Array.isArray(traj?.trajectory?.generatorMetadata) ? traj.trajectory.generatorMetadata : [];
          totalMetaFromTraj = Number(traj?.numTotalGeneratorMetadata) > 0
            ? Number(traj.numTotalGeneratorMetadata)
            : (embeddedMeta.length > 0 ? embeddedMeta.length : 0);
        }

        let offset = 0;
        if (totalMetaFromTraj > 0) {
          offset = Math.max(0, totalMetaFromTraj - 12);
        } else if (hasCachedCount) {
          offset = Math.max(0, Number(genMetaCountByCascade.get(cascadeId)) - 12);
        }
        let gen = await callSameOriginRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId,
          generatorMetadataOffset: offset,
          includeMessages: false,
        }).catch(() => null);
        let genList = Array.isArray(gen?.generatorMetadata) ? gen.generatorMetadata : [];
        if (genList.length === 0 && offset > 0) {
          offset = 0;
          gen = await callSameOriginRpc('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId,
            generatorMetadataOffset: 0,
            includeMessages: false,
          }).catch(() => null);
          genList = Array.isArray(gen?.generatorMetadata) ? gen.generatorMetadata : [];
          if (genList.length === 0 && !traj && (!lastSeedMs || (Date.now() - lastSeedMs) >= 30_000)) {
            rememberSeededCascade(cascadeId, Date.now());
            traj = await callSameOriginRpc('GetCascadeTrajectory', { cascadeId }).catch(() => null);
            embeddedMeta = Array.isArray(traj?.trajectory?.generatorMetadata) ? traj.trajectory.generatorMetadata : [];
          }
        }
        // Advance cleanly if an unexpectedly large page boundary clipped the tail
        if (genList.length >= 50) {
          const nextOffset = offset + genList.length - 12;
          const tailGen = await callSameOriginRpc('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId,
            generatorMetadataOffset: nextOffset,
            includeMessages: false,
          }).catch(() => null);
          const tailList = Array.isArray(tailGen?.generatorMetadata) ? tailGen.generatorMetadata : [];
          if (tailList.length > 0) {
            offset = nextOffset;
            genList = tailList;
          }
        }
        if (genList.length > 0) {
          rememberGenMetaCount(cascadeId, offset + genList.length);
        } else if (offset === 0) {
          genMetaCountByCascade.delete(cascadeId);
        }
        const list = genList.length > 0
          ? genList
          : (embeddedMeta.length > 0
            ? embeddedMeta.slice(-12)
            : (Array.isArray(traj?.trajectory?.steps) ? traj.trajectory.steps.slice(-24) : []));
        const latestCascadeId = chatScope()?.cascadeId || '';
        if (latestCascadeId && latestCascadeId !== cascadeId) {
          scheduleRender();
          return;
        }
        const computed = computeTrajectoryMetrics(list);
        if (computed) {
          const prev = root.activeCascadeId === cascadeId ? root.active : null;
          const nextContext = computed.context ?? prev?.context ?? null;
          const nextSpeed = computed.speed ?? prev?.speed ?? null;
          root.active = (nextContext || nextSpeed) ? { context: nextContext, speed: nextSpeed } : null;
        }
        scheduleRender();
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
    window.addEventListener('resize', scheduleRender, { signal: lifecycle.signal });
    lifecycle.signal.addEventListener?.('abort', cancelScheduledRender);

    const layoutObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(scheduleRender)
      : { observe() {}, disconnect() {} };
    const mutObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(mutations => {
        if (disposed || lifecycle.signal.aborted) return;
        let hasExternalMutation = false;
        for (const m of mutations) {
          if (!m || isOwnNode(m.target)) continue;
          if (m.type === 'childList'
              && hasOnlyOwnNodes(m.addedNodes)
              && hasOnlyOwnNodes(m.removedNodes)) {
            continue;
          }
          hasExternalMutation = true;
          break;
        }
        if (hasExternalMutation) {
          scheduleRender();
        }
      })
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
      if (!mountedRendered) {
        render();
      } else {
        scheduleRender();
      }
      const nowMs = Date.now();
      if (!root.quota.lastAt || (nowMs - root.quota.lastAt) >= 25_000) {
        void pollQuota();
      }
      if (!root.lastTrajectoryPollAt || (nowMs - root.lastTrajectoryPollAt) >= 1_200) {
        void pollTrajectory();
      }
      return true;
    };
    root.dispose = () => {
      disposed = true;
      cancelScheduledRender();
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

const CODEX_CAPSULE_CSS = `
[data-dingtu-cx-capsule],[data-dingtu-cx-details]{
  --dt-text-primary:var(--text-primary,#1e293b);
  --dt-text-secondary:var(--text-secondary,#64748b);
  --dt-surface-primary:var(--surface-primary,#ffffff);
  --dt-surface-secondary:var(--surface-secondary,#f1f5f9);
  --dt-border:var(--border-subtle,rgba(127,127,127,.22));
  --dt-quota-high:#16a34a;
  --dt-quota-medium:#334155;
  --dt-quota-low:#d97706;
  --dt-quota-critical:#dc2626;
}
[data-dingtu-cx-capsule]{
  appearance:none;-webkit-appearance:none;position:fixed;z-index:2147483000;
  display:inline-flex;align-items:center;justify-content:center;gap:0;width:max-content;height:24px;
  box-sizing:border-box;font:inherit;font-size:12px;font-weight:500;line-height:17px;
  color:var(--dt-text-secondary);background:var(--dt-surface-primary);border:1px solid var(--dt-border);
  border-radius:999px;padding:0 8px;margin:0;white-space:nowrap;pointer-events:auto;cursor:pointer;box-shadow:0 2px 8px rgba(15,23,42,.06);
}
[data-dingtu-cx-capsule]::before{
  content:"";width:5px;height:5px;flex:0 0 5px;align-self:center;margin-inline:2px 6px;
  border-radius:50%;background:#10a37f;box-shadow:0 0 0 2px rgba(16,163,127,.16);
}
[data-dingtu-cx-capsule]:hover{background:var(--dt-surface-secondary)}
[data-dingtu-cx-capsule] [data-dingtu-metric]{
  display:inline-flex;align-items:baseline;gap:4px;padding:0 5px;color:var(--dt-text-primary);font-variant-numeric:tabular-nums;
}
[data-dingtu-cx-capsule] [data-dingtu-metric-label]{font-size:11px;font-weight:400;color:var(--dt-text-secondary)}
[data-dingtu-cx-capsule] [data-dingtu-metric-value]{font-size:12px;font-weight:600}
[data-dingtu-cx-capsule] [data-dingtu-quota-tone="high"] [data-dingtu-metric-value]{color:var(--dt-quota-high)}
[data-dingtu-cx-capsule] [data-dingtu-quota-tone="medium"] [data-dingtu-metric-value]{color:var(--dt-quota-medium)}
[data-dingtu-cx-capsule] [data-dingtu-quota-tone="low"] [data-dingtu-metric-value]{color:var(--dt-quota-low)}
[data-dingtu-cx-capsule] [data-dingtu-quota-tone="critical"] [data-dingtu-metric-value]{color:var(--dt-quota-critical)}
[data-dingtu-cx-capsule] [data-dingtu-metric-key="speed"]{
  border-inline-start:1px solid rgba(127,127,127,.22);margin-inline-start:3px;padding-inline-start:8px;
}
[data-dingtu-cx-capsule][data-dingtu-compact="1"] [data-dingtu-metric-key="speed"]{display:none}
[data-dingtu-cx-details]{
  position:fixed;z-index:2147483001;overflow:auto;max-width:calc(100vw - 24px);width:260px;
  box-sizing:border-box;border:1px solid var(--dt-border);border-radius:12px;padding:10px 12px;
  background:var(--dt-surface-primary);color:var(--dt-text-primary);font:inherit;font-size:12px;box-shadow:0 10px 28px rgba(15,23,42,.15);
}
[data-dingtu-cx-details] header{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
[data-dingtu-cx-details] dl{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;margin:0}
[data-dingtu-cx-details] dt{color:var(--dt-text-secondary)}
[data-dingtu-cx-details] dd{margin:0;text-align:end;font-variant-numeric:tabular-nums}
`.trim();

/**
 * Computes collision-free fixed coordinates for the Codex Desktop composer capsule.
 * Strategy A embeds the capsule inline inside the bottom composer toolbar gap (centered
 * between the left controls such as `+ Ask for approval` and the right controls such as
 * model selector / mic / send). If the full capsule is slightly wider than the gap, it
 * retries with compact width (quota-only). Only when horizontal space cannot fit inline
 * does Strategy B place it above the composer card while avoiding top header controls.
 */
export function resolveCodexCapsulePlacement({
  shellRect,
  toolbarControls = [],
  obstacles = [],
  headerObstacles = [],
  capsuleWidth = 160,
  compactCapsuleWidth = null,
  capsuleHeight = 24,
  viewportWidth = 1280,
  viewportHeight = 800,
} = {}) {
  const clamp = (val, min, max) => Math.max(min, Math.min(max, val));
  const validRect = r => Boolean(
    r && Number.isFinite(r.left) && Number.isFinite(r.right)
    && Number.isFinite(r.top) && Number.isFinite(r.bottom)
    && (r.right - r.left) > 0 && (r.bottom - r.top) > 0,
  );
  const overlaps = (a, b, pad = 2) => Boolean(
    a.left - pad < b.right && a.right + pad > b.left
    && a.top - pad < b.bottom && a.bottom + pad > b.top,
  );

  const cw = Math.max(40, Math.round(Number(capsuleWidth) || 160));
  const compactW = (Number.isFinite(Number(compactCapsuleWidth)) && Number(compactCapsuleWidth) >= 40 && Number(compactCapsuleWidth) < cw)
    ? Math.round(Number(compactCapsuleWidth))
    : null;
  const ch = Math.max(18, Math.round(Number(capsuleHeight) || 24));
  const vw = Math.max(120, Math.round(Number(viewportWidth) || 1280));
  const vh = Math.max(120, Math.round(Number(viewportHeight) || 800));
  const makeBox = (left, top, width = cw) => ({ left, top, right: left + width, bottom: top + ch });

  if (!validRect(shellRect)) {
    return {
      left: Math.round(Math.max(12, vw - Math.max(170, cw) - 24)),
      top: Math.round(Math.max(12, vh - ch - 14)),
      strategy: 'viewport_fallback',
      compact: false,
    };
  }

  const shellW = Math.max(1, shellRect.right - shellRect.left);
  const allControls = (Array.isArray(toolbarControls) ? toolbarControls : [])
    .filter(r => validRect(r) && (r.bottom - r.top) <= 56 && (r.right - r.left) < shellW * 0.65);
  const allObstacles = Array.isArray(obstacles) ? obstacles.filter(validRect) : [];
  const allHeaders = Array.isArray(headerObstacles) ? headerObstacles.filter(validRect) : [];
  const blockers = [...allControls, ...allObstacles, ...allHeaders];

  const bandControls = allControls
    .filter(c => c.bottom >= shellRect.bottom - 64 && c.top <= shellRect.bottom + 8);

  if (bandControls.length >= 1) {
    // Focus on the bottom-most horizontal control row inside the composer footer.
    const maxCenterY = bandControls.reduce((acc, c) => Math.max(acc, (c.top + c.bottom) / 2), -Infinity);
    const rowControls = bandControls
      .filter(c => Math.abs(((c.top + c.bottom) / 2) - maxCenterY) <= 18)
      .sort((a, b) => a.left - b.left || a.right - b.right);

    const rowCenterY = rowControls.reduce((acc, c) => acc + (c.top + c.bottom) / 2, 0) / rowControls.length;
    const rowTop = rowControls.reduce((acc, c) => Math.min(acc, c.top), Infinity);

    // Merge overlapping/nested control spans into disjoint horizontal clusters.
    const clusters = [];
    for (const c of rowControls) {
      const last = clusters[clusters.length - 1];
      if (last && c.left <= last.right + 4) {
        last.left = Math.min(last.left, c.left);
        last.right = Math.max(last.right, c.right);
      } else {
        clusters.push({ left: c.left, right: c.right });
      }
    }

    const interiorGaps = [];
    for (let i = 0; i < clusters.length - 1; i += 1) {
      interiorGaps.push({
        left: clusters[i].right,
        right: clusters[i + 1].left,
        width: clusters[i + 1].left - clusters[i].right,
        isInterior: true,
      });
    }
    const edgeGaps = [
      { left: shellRect.left + 8, right: clusters[0].left, width: clusters[0].left - (shellRect.left + 8), isInterior: false },
      { left: clusters[clusters.length - 1].right, right: shellRect.right - 8, width: (shellRect.right - 8) - clusters[clusters.length - 1].right, isInterior: false },
    ];
    const candidateGaps = [
      ...interiorGaps.sort((a, b) => b.width - a.width),
      ...edgeGaps.sort((a, b) => b.width - a.width),
    ].filter(g => g.width > 0);

    const tryInlineWidth = (targetW, isCompact) => {
      for (const gap of candidateGaps) {
        if ((gap.width - 16) < targetW) continue;
        // Ignore ancestor/editor wrappers that start above the toolbar row and span across the full gap behind buttons.
        const inlineBlockers = [
          ...rowControls,
          ...allObstacles.filter(o => !(o.top < rowTop - 4 && o.left <= gap.left + 4 && o.right >= gap.right - 4)),
        ];
        const minLeft = Math.max(12, Math.round(gap.left + 8));
        const maxLeft = Math.min(Math.max(12, vw - targetW - 12), Math.round(gap.right - targetW - 8));
        if (maxLeft < minLeft) continue;
        const candLeft = Math.round(clamp((gap.left + gap.right - targetW) / 2, minLeft, maxLeft));
        const candTop = Math.round(clamp(rowCenterY - ch / 2, 12, Math.max(12, vh - ch - 12)));
        const candBox = makeBox(candLeft, candTop, targetW);
        if (!inlineBlockers.some(b => overlaps(candBox, b, 1))) {
          return { left: candLeft, top: candTop, strategy: 'toolbar_inline', compact: isCompact };
        }
      }
      return null;
    };

    const fullInline = tryInlineWidth(cw, false);
    if (fullInline) return fullInline;
    if (compactW) {
      const compactInline = tryInlineWidth(compactW, true);
      if (compactInline) return compactInline;
    }
  }

  let fbLeft = Math.round(clamp(shellRect.right - cw - 8, 12, Math.max(12, vw - cw - 12)));
  let fbTop = Math.round(Math.max(12, shellRect.top - ch - 6));

  for (let pass = 0; pass < 6; pass += 1) {
    const box = makeBox(fbLeft, fbTop, cw);
    const hit = blockers.find(b => overlaps(box, b, 2));
    if (!hit) break;
    const aboveTop = Math.round(hit.top - ch - 6);
    const leftGap = Math.round(hit.left - cw - 8);
    if (aboveTop >= 12) {
      fbTop = aboveTop;
    } else if (leftGap >= 12 && !blockers.some(b => overlaps(makeBox(leftGap, fbTop, cw), b, 2))) {
      fbLeft = leftGap;
      break;
    } else {
      break;
    }
  }

  return { left: fbLeft, top: fbTop, strategy: 'above_composer', compact: false };
}

/**
 * Builds a strictly sanitized, non-invasive read-only CDP capsule script for Codex Desktop.
 * Zero external network calls and zero token exposure: quota metrics are pushed over 127.0.0.1 CDP
 * from the parent process and output speed is measured purely via local DOM text mutations.
 */
export function buildCodexComposerInjectionScript(snapshot = null) {
  const safeSnap = snapshot && typeof snapshot === 'object' ? {
    label: typeof snapshot.label === 'string' ? snapshot.label.slice(0, 80) : null,
    plan: typeof snapshot.plan === 'string' ? snapshot.plan.slice(0, 32) : null,
    pct5h: Number.isFinite(Number(snapshot.pct5h)) ? Math.max(0, Math.min(100, Math.round(Number(snapshot.pct5h)))) : null,
    reset5h: typeof snapshot.reset5h === 'string' ? snapshot.reset5h.slice(0, 64) : null,
    pctWeekly: Number.isFinite(Number(snapshot.pctWeekly)) ? Math.max(0, Math.min(100, Math.round(Number(snapshot.pctWeekly)))) : null,
    resetWeekly: typeof snapshot.resetWeekly === 'string' ? snapshot.resetWeekly.slice(0, 64) : null,
    updatedAt: typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt.slice(0, 64) : null,
  } : { label: null, plan: null, pct5h: null, reset5h: null, pctWeekly: null, resetWeekly: null, updatedAt: null };

  const fnSource = (snap, cssText, globalKey, placeCapsule) => {
    if (window.top !== window) return false;
    if (window[globalKey] && typeof window[globalKey].updateSnapshot === 'function') {
      return window[globalKey].updateSnapshot(snap);
    }
    if (!document.body) return false;
    const root = { snap, speedTokPerSec: null, streamStartMs: 0, streamChars: 0, lastStreamEndMs: 0, lastTextLen: 0 };
    const lifecycle = new AbortController();
    window[globalKey] = root;

    const style = document.createElement('style');
    style.setAttribute('data-dingtu-cx-style', '');
    style.textContent = cssText;
    document.head.append(style);

    const capsule = document.createElement('button');
    capsule.type = 'button';
    capsule.hidden = true;
    capsule.setAttribute('data-dingtu-cx-capsule', '');
    capsule.setAttribute('aria-haspopup', 'dialog');
    capsule.setAttribute('aria-expanded', 'false');

    const details = document.createElement('div');
    details.hidden = true;
    details.setAttribute('data-dingtu-cx-details', '');
    details.setAttribute('role', 'dialog');
    const hdr = document.createElement('header');
    const hdrTitle = document.createElement('strong');
    hdrTitle.textContent = '定途 · Codex 状态';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '关闭';
    closeBtn.style.cssText = 'border:1px solid var(--dt-border);border-radius:6px;padding:2px 8px;background:transparent;color:inherit;cursor:pointer;';
    const dl = document.createElement('dl');
    hdr.append(hdrTitle, closeBtn);
    details.append(hdr, dl);
    document.body.append(capsule, details);

    const MIN_RENDER_INTERVAL_MS = 120;
    let lastCapsuleSig = null;
    let lastDetailsSig = null;
    let lastPosSig = null;
    let lastDetailsPosSig = null;
    let renderRafId = null;
    let renderTimerId = null;
    let lastRenderAtMs = 0;
    let disposed = false;
    let observedShellEl = null;

    const isOwnNode = node => Boolean(
      node && (
        node === style
        || node === capsule
        || node === details
        || (typeof capsule.contains === 'function' && capsule.contains(node))
        || (typeof details.contains === 'function' && details.contains(node))
      ),
    );
    const hasOnlyOwnNodes = list => {
      if (!list || !list.length) return true;
      for (const node of list) {
        if (!isOwnNode(node)) return false;
      }
      return true;
    };

    const toneFor = pct => (!Number.isFinite(pct) ? 'neutral' : pct >= 50 ? 'high' : pct >= 20 ? 'medium' : pct > 5 ? 'low' : 'critical');
    const fmtReset = iso => {
      if (!iso) return '—';
      const ms = Date.parse(iso) - Date.now();
      if (!Number.isFinite(ms) || ms <= 0) return '即将重置';
      const mins = Math.round(ms / 60000);
      if (mins < 60) return `${mins}m`;
      const hrs = Math.floor(mins / 60);
      const rem = mins % 60;
      return hrs < 24 ? `${hrs}h${rem ? ` ${rem}m` : ''}` : `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
    };

    const toPlainRect = rect => (rect ? {
      left: Number(rect.left) || 0,
      top: Number(rect.top) || 0,
      right: Number(rect.right) || 0,
      bottom: Number(rect.bottom) || 0,
      width: Number(rect.width) || 0,
      height: Number(rect.height) || 0,
    } : null);

    const isVisibleEl = el => {
      if (!el || isOwnNode(el)) return false;
      if (el.getAttribute?.('aria-hidden') === 'true') return false;
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
        } catch {}
      }
      return true;
    };

    const collectCompactControls = (rootEl, filterFn = null) => {
      if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return [];
      const raw = Array.from(rootEl.querySelectorAll('button, [role="button"], [role="combobox"], [aria-haspopup]'))
        .filter(isVisibleEl);
      const leaf = raw.filter(el => !raw.some(other => other !== el && typeof el.contains === 'function' && el.contains(other)));
      return leaf.filter(el => {
        const r = toPlainRect(el.getBoundingClientRect?.());
        if (!r || r.width <= 0 || r.height <= 0) return false;
        return filterFn ? filterFn(el, r) : true;
      });
    };

    function findComposerShell() {
      const queried = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
        : (typeof document.querySelector === 'function'
          ? [document.querySelector('form textarea, form [contenteditable="true"], [data-testid*="composer"], main form')].filter(Boolean)
          : []);
      const inputs = queried
        .filter(el => el && !isOwnNode(el))
        .map(el => ({ el, rect: toPlainRect(el.getBoundingClientRect?.()) }))
        .filter(item => item.rect && item.rect.width >= 160 && item.rect.height > 0);
      if (!inputs.length) return null;
      inputs.sort((a, b) => b.rect.bottom - a.rect.bottom);
      const editor = inputs[0].el;

      const maxH = Math.min(420, (window.innerHeight || 800) * 0.65);
      const maxW = window.innerWidth || 1280;
      let cur = editor;
      let bestWithToolbar = null;
      let bestCount = 0;
      let bestFallback = editor.parentElement || editor;
      for (let depth = 0; depth < 8 && cur && cur.parentElement; depth += 1) {
        const parent = cur.parentElement;
        const tag = String(parent.tagName || '').toLowerCase();
        if (!parent || tag === 'main' || tag === 'body' || tag === 'html') break;
        const pRect = toPlainRect(parent.getBoundingClientRect?.());
        if (!pRect || pRect.width <= 0 || pRect.height <= 0) break;
        if (pRect.height > maxH || pRect.width > maxW) break;
        bestFallback = parent;
        const btns = collectCompactControls(
          parent,
          (_el, r) => r.height <= 56 && r.width < pRect.width * 0.65 && r.bottom >= pRect.bottom - 64 && r.top <= pRect.bottom + 8,
        );
        // Only climb to an outer ancestor if it discovers MORE bottom-band toolbar controls.
        if (btns.length > bestCount) {
          bestWithToolbar = parent;
          bestCount = btns.length;
        }
        cur = parent;
      }
      return bestWithToolbar || bestFallback || editor;
    }

    const shellResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!disposed) scheduleRender();
        })
      : null;

    function syncShellObserver(shellEl) {
      if (!shellResizeObserver) return;
      if (observedShellEl && observedShellEl !== shellEl) {
        try { shellResizeObserver.unobserve?.(observedShellEl); } catch {}
      }
      if (shellEl && shellEl !== observedShellEl) {
        try { shellResizeObserver.observe?.(shellEl); } catch {}
      }
      observedShellEl = shellEl || null;
    }

    function makeMetric(key, label, value, tone = null) {
      const span = document.createElement('span');
      span.setAttribute('data-dingtu-metric', '');
      span.setAttribute('data-dingtu-metric-key', key);
      if (tone) span.setAttribute('data-dingtu-quota-tone', tone);
      const l = document.createElement('span');
      l.setAttribute('data-dingtu-metric-label', '');
      l.textContent = label;
      const v = document.createElement('span');
      v.setAttribute('data-dingtu-metric-value', '');
      v.textContent = value;
      span.append(l, v);
      return span;
    }

    function cancelScheduledRender() {
      if (renderTimerId !== null) {
        clearTimeout(renderTimerId);
        renderTimerId = null;
      }
      if (renderRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(renderRafId);
        renderRafId = null;
      }
    }

    function render() {
      if (disposed) return;
      cancelScheduledRender();
      lastRenderAtMs = Date.now();
      const s = root.snap || {};
      const entries = [];
      if (Number.isFinite(s.pct5h)) entries.push(['5h', '5h', `${s.pct5h}%`, toneFor(s.pct5h)]);
      if (Number.isFinite(s.pctWeekly)) entries.push(['week', '周', `${s.pctWeekly}%`, toneFor(s.pctWeekly)]);
      const speedText = Number.isFinite(root.speedTokPerSec) && root.speedTokPerSec > 0 ? `${root.speedTokPerSec.toFixed(1)} tok/s` : '—';
      entries.push(['speed', '○', speedText, '']);
      if (!entries.length) {
        if (!capsule.hidden) capsule.hidden = true;
        lastCapsuleSig = '';
        return;
      }
      const capsuleSig = entries.map(item => item.join('\x1f')).join('\x1e');
      if (capsuleSig !== lastCapsuleSig) {
        capsule.replaceChildren(...entries.map(([key, label, value, tone]) => makeMetric(key, label, value, tone || null)));
        lastCapsuleSig = capsuleSig;
      }
      if (capsule.hidden) capsule.hidden = false;

      const shellEl = findComposerShell();
      syncShellObserver(shellEl);
      const shellRect = shellEl ? toPlainRect(shellEl.getBoundingClientRect?.()) : null;
      const toolbarControls = collectCompactControls(shellEl)
        .map(el => toPlainRect(el.getBoundingClientRect?.()))
        .filter(Boolean);
      const obstacles = shellEl && typeof shellEl.querySelectorAll === 'function'
        ? Array.from(shellEl.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], input'))
            .filter(isVisibleEl)
            .map(el => toPlainRect(el.getBoundingClientRect?.()))
            .filter(r => r && r.width > 0 && r.height > 0)
        : [];
      const headerRoot = shellEl?.parentElement || document.body;
      const headerObstacles = (shellRect && headerRoot)
        ? collectCompactControls(
            headerRoot,
            (_el, r) => r.bottom <= shellRect.top + 8 && r.top >= shellRect.top - 56 && r.right >= shellRect.left - 12 && r.left <= shellRect.right + 12,
          ).map(el => toPlainRect(el.getBoundingClientRect?.())).filter(Boolean)
        : [];

      const wasCompact = capsule.getAttribute('data-dingtu-compact') === '1';
      if (wasCompact) capsule.removeAttribute?.('data-dingtu-compact');
      const capRect = toPlainRect(capsule.getBoundingClientRect?.());
      const measuredW = (Number.isFinite(capsule.offsetWidth) && capsule.offsetWidth > 0)
        ? capsule.offsetWidth
        : (capRect && capRect.width > 0 ? capRect.width : 160);
      const measuredH = (Number.isFinite(capsule.offsetHeight) && capsule.offsetHeight > 0)
        ? capsule.offsetHeight
        : (capRect && capRect.height > 0 ? capRect.height : 24);
      const speedEl = typeof capsule.querySelector === 'function'
        ? capsule.querySelector('[data-dingtu-metric-key="speed"]')
        : null;
      const speedW = speedEl
        ? ((Number.isFinite(speedEl.offsetWidth) && speedEl.offsetWidth > 0)
          ? speedEl.offsetWidth
          : (toPlainRect(speedEl.getBoundingClientRect?.())?.width || 0))
        : 0;
      const compactW = speedW > 12 && (measuredW - speedW) >= 48 ? Math.round(measuredW - speedW) : null;

      const placed = placeCapsule({
        shellRect,
        toolbarControls,
        obstacles,
        headerObstacles,
        capsuleWidth: measuredW,
        compactCapsuleWidth: compactW,
        capsuleHeight: measuredH,
        viewportWidth: window.innerWidth || 1280,
        viewportHeight: window.innerHeight || 800,
      });
      if (placed.compact) {
        capsule.setAttribute('data-dingtu-compact', '1');
      } else {
        capsule.removeAttribute?.('data-dingtu-compact');
      }
      const posSig = `${placed.left}|${placed.top}|${placed.compact ? 1 : 0}`;
      if (posSig !== lastPosSig) {
        capsule.style.left = `${placed.left}px`;
        capsule.style.top = `${placed.top}px`;
        lastPosSig = posSig;
      }
      if (!details.hidden) {
        const r = capsule.getBoundingClientRect();
        const detailsLeft = Math.max(12, Math.min(window.innerWidth - 272, r.left));
        const detailsTop = Math.max(12, r.top - (Number.isFinite(details.offsetHeight) ? details.offsetHeight : 0) - 8);
        const detailsPosSig = `${detailsLeft}|${detailsTop}`;
        if (detailsPosSig !== lastDetailsPosSig) {
          details.style.left = `${detailsLeft}px`;
          details.style.top = `${detailsTop}px`;
          lastDetailsPosSig = detailsPosSig;
        }
        const rows = [
          ['账号', s.label || '当前 Codex 账号'],
          ['套餐', s.plan || '—'],
          ['5h 剩余', Number.isFinite(s.pct5h) ? `${s.pct5h}% (${fmtReset(s.reset5h)})` : '—'],
          ['周剩余', Number.isFinite(s.pctWeekly) ? `${s.pctWeekly}% (${fmtReset(s.resetWeekly)})` : '—'],
          ['输出速度', speedText],
        ];
        const detailsSig = rows.map(row => row.join('\x1f')).join('\x1e');
        if (detailsSig !== lastDetailsSig) {
          dl.replaceChildren(...rows.flatMap(([k, v]) => {
            const dt = document.createElement('dt'); dt.textContent = k;
            const dd = document.createElement('dd'); dd.textContent = v;
            return [dt, dd];
          }));
          lastDetailsSig = detailsSig;
        }
      }
    }

    function scheduleNextFrame() {
      if (disposed || renderRafId !== null || renderTimerId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        renderRafId = requestAnimationFrame(() => {
          renderRafId = null;
          if (!disposed) render();
        });
      } else {
        renderTimerId = setTimeout(() => {
          renderTimerId = null;
          if (!disposed) render();
        }, 16);
      }
    }

    function scheduleRender() {
      if (disposed || renderTimerId !== null || renderRafId !== null) return;
      const elapsed = Date.now() - lastRenderAtMs;
      const waitMs = elapsed >= MIN_RENDER_INTERVAL_MS ? 0 : (MIN_RENDER_INTERVAL_MS - elapsed);
      if (waitMs > 0) {
        renderTimerId = setTimeout(() => {
          renderTimerId = null;
          scheduleNextFrame();
        }, waitMs);
        return;
      }
      scheduleNextFrame();
    }

    const docResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!disposed) scheduleRender();
        })
      : null;
    if (docResizeObserver && document.documentElement) {
      try { docResizeObserver.observe(document.documentElement); } catch {}
    }

    const domObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(mutations => {
          if (disposed) return;
          let hasExternalMutation = false;
          let deltaChars = 0;
          for (const m of mutations) {
            if (!m || isOwnNode(m.target)) continue;
            if (m.type === 'childList' && (m.addedNodes?.length || m.removedNodes?.length)
                && hasOnlyOwnNodes(m.addedNodes) && hasOnlyOwnNodes(m.removedNodes)) {
              continue;
            }
            hasExternalMutation = true;
            if (m.type === 'characterData' && typeof m.target?.nodeValue === 'string') {
              deltaChars += Math.min(200, Math.abs(m.target.nodeValue.length - (m.oldValue ? m.oldValue.length : 0)));
            } else if (m.type === 'childList' && m.addedNodes?.length) {
              for (const n of m.addedNodes) {
                if (n && !isOwnNode(n) && n.textContent) deltaChars += Math.min(400, n.textContent.length);
              }
            }
          }
          if (!hasExternalMutation) return;
          if (deltaChars > 0 && deltaChars < 2000) {
            const nowMs = Date.now();
            if (!root.streamStartMs || (nowMs - root.lastStreamEndMs > 4000)) {
              root.streamStartMs = nowMs;
              root.streamChars = 0;
            }
            root.streamChars += deltaChars;
            root.lastStreamEndMs = nowMs;
            const elapsedSec = Math.max(0.25, (nowMs - root.streamStartMs) / 1000);
            root.speedTokPerSec = Math.min(999, (root.streamChars / 4) / elapsedSec);
          }
          scheduleRender();
        })
      : { observe() {}, disconnect() {} };
    domObserver.observe(document.body, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });

    capsule.addEventListener('click', ev => {
      ev.stopPropagation();
      details.hidden = !details.hidden;
      capsule.setAttribute('aria-expanded', String(!details.hidden));
      render();
    }, { signal: lifecycle.signal });
    closeBtn.addEventListener('click', () => {
      details.hidden = true;
      capsule.setAttribute('aria-expanded', 'false');
    }, { signal: lifecycle.signal });
    window.addEventListener?.('resize', scheduleRender, { signal: lifecycle.signal });
    document.addEventListener?.('fullscreenchange', scheduleRender, { signal: lifecycle.signal });

    root.updateSnapshot = nextSnap => {
      root.snap = { ...(root.snap || {}), ...(nextSnap && typeof nextSnap === 'object' ? nextSnap : {}) };
      render();
      return true;
    };
    root.dispose = () => {
      disposed = true;
      cancelScheduledRender();
      lifecycle.abort();
      domObserver.disconnect();
      try { docResizeObserver?.disconnect?.(); } catch {}
      try { shellResizeObserver?.disconnect?.(); } catch {}
      observedShellEl = null;
      capsule.remove();
      details.remove();
      style.remove();
      delete window[globalKey];
      return true;
    };
    return root.updateSnapshot(snap);
  };

  return `(${fnSource.toString()})(${JSON.stringify(safeSnap)}, ${JSON.stringify(CODEX_CAPSULE_CSS)}, ${JSON.stringify(CODEX_COMPOSER_CAPSULE_GLOBAL_KEY)}, ${resolveCodexCapsulePlacement.toString()})`;
}

export function buildCodexComposerDisposeScript() {
  return `(() => Boolean(window[${JSON.stringify(CODEX_COMPOSER_CAPSULE_GLOBAL_KEY)}]?.dispose?.()))()`;
}

async function defaultEvaluateOverCdp({
  WebSocketImpl,
  websocketUrl,
  expression,
  cdpCommands = [],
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
        if (Array.isArray(cdpCommands)) {
          let cmdId = 100;
          for (const cmd of cdpCommands) {
            if (!cmd || typeof cmd.method !== 'string') continue;
            cmdId += 1;
            ws.send(JSON.stringify({
              id: cmdId,
              method: cmd.method,
              params: cmd.params || {},
            }));
          }
        }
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
 * Manages optional loopback CDP attachment for Antigravity / Codex Desktop composer capsules
 * and tunnel-mode CDP timezone/locale alignment.
 * When disabled (the default), zero debugging ports are opened and zero CDP args are injected.
 */
export function createAntigravityComposerCapsuleController({
  isEnabledProvider = () => false,
  isAppEnabledProvider = null,
  codexQuotaProvider = null,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  allocatePortImpl = allocateLoopbackPort,
  evaluateTargetImpl = null,
  pollIntervalMs = 2000,
  initialPollDelayMs = 500,
  maxEmptyPollsAfterConnect = 10,
  coldStartGraceMs = 90_000,
  antigravityReinjectIntervalMs = 15_000,
  disposeTimeoutMs = 550,
  now = Date.now,
  onAudit = null,
} = {}) {
  const sessions = new Map();
  const audit = (event, details) => { try { onAudit?.(event, details); } catch {} };
  const currentMs = () => (typeof now === 'function' ? Number(now()) : Number(now)) || Date.now();
  const isAppEnabled = appId => {
    if (typeof isAppEnabledProvider === 'function') {
      return Boolean(isAppEnabledProvider(appId));
    }
    return appId === 'antigravity' && Boolean(isEnabledProvider());
  };

  async function queryMatchingTargets(port, appId = 'antigravity') {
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
      const matcher = appId === 'codex-desktop' ? isCodexChatTarget : isAntigravityChatTarget;
      return list.filter(t => matcher(t, Number(port)));
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function evalTarget(target, port, expression, timeoutMs, cdpCommands = []) {
    const wsUrl = target?.webSocketDebuggerUrl;
    if (!isLoopbackCdpWebSocketUrl(wsUrl, port)) return null;
    if (typeof evaluateTargetImpl === 'function') {
      return evaluateTargetImpl({ websocketUrl: wsUrl, target, expression, cdpCommands, timeoutMs });
    }
    return defaultEvaluateOverCdp({
      WebSocketImpl,
      websocketUrl: wsUrl,
      expression,
      cdpCommands,
      timeoutMs,
    });
  }

  async function pollSession(instanceId, { force = false } = {}) {
    const session = sessions.get(instanceId);
    if (!session || session.polling || !isAppEnabled(session.appId)) return false;
    session.polling = true;
    try {
      const targets = await queryMatchingTargets(session.port, session.appId);
      if (!targets.length) {
        session.consecutiveEmptyPolls = (session.consecutiveEmptyPolls || 0) + 1;
        const emptyThreshold = Math.max(1, Number(maxEmptyPollsAfterConnect) || 10);
        const coldGrace = Math.max(0, Number(coldStartGraceMs) || 90_000);
        const expired = session.everConnected
          ? session.consecutiveEmptyPolls >= emptyThreshold
          : (currentMs() - (session.attachedAt || 0)) >= coldGrace;
        if (expired) {
          void detach(instanceId, { disposeRemote: false }).catch(() => {});
        }
        return false;
      }
      session.everConnected = true;
      session.consecutiveEmptyPolls = 0;
      const activeUrls = new Set(targets.map(t => t.webSocketDebuggerUrl));
      for (const staleUrl of [...session.injectedTargets.keys()]) {
        if (!activeUrls.has(staleUrl)) {
          session.injectedTargets.delete(staleUrl);
        }
      }
      const expr = session.appId === 'codex-desktop'
        ? buildCodexComposerInjectionScript(typeof codexQuotaProvider === 'function' ? codexQuotaProvider() : null)
        : buildComposerInjectionScript();
      const configHash = session.appId === 'codex-desktop' ? 'codex-capsule-v1' : 'ag-capsule-v1';
      const nowMs = currentMs();
      const reinjectWindowMs = Math.max(0, Number(antigravityReinjectIntervalMs) || 15_000);
      for (const target of targets) {
        const wsUrl = target.webSocketDebuggerUrl;
        session.lastTargets.set(wsUrl, target);
        const prev = session.injectedTargets.get(wsUrl);
        if (
          session.appId === 'antigravity'
          && !force
          && prev
          && prev.configHash === configHash
          && reinjectWindowMs > 0
          && (nowMs - prev.injectedAt) < reinjectWindowMs
        ) {
          continue;
        }
        const evalRes = await evalTarget(
          target,
          session.port,
          expr,
          Math.min(2000, Math.max(disposeTimeoutMs, 1000)),
          [],
        ).catch(() => null);
        if (evalRes === true) {
          session.injectedTargets.set(wsUrl, {
            injectedAt: currentMs(),
            configHash,
          });
        }
      }
      return true;
    } finally {
      session.polling = false;
    }
  }

  async function pushQuotaSnapshot(targetAppId = 'codex-desktop') {
    const ids = [];
    for (const [id, session] of sessions.entries()) {
      if (session.appId === targetAppId) ids.push(id);
    }
    if (!ids.length) return 0;
    let pushed = 0;
    for (const id of ids) {
      if (await pollSession(id, { force: true }).catch(() => false)) pushed += 1;
    }
    return pushed;
  }

  async function prepareLaunch({ appId, instanceId } = {}) {
    if ((appId !== 'antigravity' && appId !== 'codex-desktop') || isAppEnabled(appId) !== true) {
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
    if ((appId !== 'antigravity' && appId !== 'codex-desktop') || !instanceId || !isValidPort(Number(port)) || isAppEnabled(appId) !== true) {
      return false;
    }
    const existing = sessions.get(instanceId);
    if (existing?.initialTimer) {
      clearTimeout(existing.initialTimer);
    }
    if (existing?.timer) {
      clearInterval(existing.timer);
    }
    const interval = Math.max(50, Number(pollIntervalMs) || 2000);
    const firstProbeDelay = Math.max(0, Math.min(Number(initialPollDelayMs) ?? 500, interval));
    const session = {
      appId,
      instanceId,
      port: Number(port),
      attachedAt: currentMs(),
      everConnected: false,
      consecutiveEmptyPolls: 0,
      lastTargets: new Map(),
      injectedTargets: new Map(),
      polling: false,
      initialTimer: null,
      timer: null,
    };
    session.initialTimer = setTimeout(() => {
      session.initialTimer = null;
      if (sessions.get(instanceId) !== session) return;
      void pollSession(instanceId).catch(() => {});
    }, firstProbeDelay);
    session.initialTimer.unref?.();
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
    if (session.initialTimer) {
      clearTimeout(session.initialTimer);
      session.initialTimer = null;
    }
    if (session.timer) {
      clearInterval(session.timer);
      session.timer = null;
    }
    const targets = [...session.lastTargets.values()];
    const targetAppId = session.appId;
    sessions.delete(instanceId);
    if (disposeRemote && targets.length > 0) {
      const disposeExpr = targetAppId === 'codex-desktop'
        ? buildCodexComposerDisposeScript()
        : buildComposerDisposeScript();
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

  async function setEnabled(enabled, appId = null) {
    if (enabled === true) return true;
    if (appId) {
      await detachByApp(appId, { disposeRemote: true });
      return false;
    }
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
      enabled: isAppEnabled('antigravity'),
      codexEnabled: isAppEnabled('codex-desktop'),
      activeCount: sessions.size,
      sessions: Object.freeze([...sessions.values()].map(s => Object.freeze({
        appId: s.appId,
        instanceId: s.instanceId,
        port: s.port,
      }))),
    });
  }

  return Object.freeze({
    prepareLaunch,
    attach,
    pollSession,
    pushQuotaSnapshot,
    detach,
    detachByApp,
    setEnabled,
    dispose,
    status,
  });
}

export const createAppComposerCapsuleController = createAntigravityComposerCapsuleController;
