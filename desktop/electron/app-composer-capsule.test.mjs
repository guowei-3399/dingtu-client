import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  CODEX_COMPOSER_CAPSULE_GLOBAL_KEY,
  COMPOSER_CAPSULE_GLOBAL_KEY,
  allocateLoopbackPort,
  buildCodexComposerDisposeScript,
  buildCodexComposerInjectionScript,
  buildComposerDisposeScript,
  buildComposerInjectionScript,
  buildComposerLaunchArgs,
  createAntigravityComposerCapsuleController,
  isAntigravityChatTarget,
  isCodexChatTarget,
  isLoopbackCdpWebSocketUrl,
  resolveCodexCapsulePlacement,
} from './app-composer-capsule.mjs';

test('composer capsule defaults off with zero debugging args and allocates loopback-only port when enabled', async () => {
  let enabled = false;
  let allocatedCount = 0;
  const controller = createAntigravityComposerCapsuleController({
    isEnabledProvider: () => enabled,
    allocatePortImpl: async () => {
      allocatedCount += 1;
      return 39123;
    },
  });

  // Disabled -> zero port allocation and zero --remote-debugging flags
  const offAg = await controller.prepareLaunch({ appId: 'antigravity', instanceId: 'main' });
  assert.equal(offAg.enabled, false);
  assert.equal(offAg.port, null);
  assert.deepEqual(offAg.extraArgs, []);
  assert.equal(allocatedCount, 0);

  // Enabled for non-antigravity -> also zero debugging flags
  enabled = true;
  const onCodex = await controller.prepareLaunch({ appId: 'codex-desktop', instanceId: 'codex-desktop-main' });
  assert.equal(onCodex.enabled, false);
  assert.equal(allocatedCount, 0);

  // Enabled for antigravity -> allocates loopback port and passes strictly 127.0.0.1 args
  const onAg = await controller.prepareLaunch({ appId: 'antigravity', instanceId: 'main' });
  assert.equal(onAg.enabled, true);
  assert.equal(onAg.port, 39123);
  assert.deepEqual(onAg.extraArgs, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=39123']);
  assert.equal(allocatedCount, 1);

  // Real loopback port allocator returns a valid ephemeral TCP port
  const realPort = await allocateLoopbackPort();
  assert.ok(Number.isInteger(realPort) && realPort >= 1024 && realPort <= 65535);
  assert.deepEqual(buildComposerLaunchArgs(realPort), [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${realPort}`,
  ]);
  assert.throws(() => buildComposerLaunchArgs(0), /COMPOSER_CDP_PORT_INVALID/);
});

test('composer CDP URL & target validators block non-loopback SSRF and mismatched ports', () => {
  assert.equal(isLoopbackCdpWebSocketUrl('ws://127.0.0.1:9222/devtools/page/ABC', 9222), true);
  assert.equal(isLoopbackCdpWebSocketUrl('ws://localhost:9222/devtools/page/ABC', 9222), true);
  assert.equal(isLoopbackCdpWebSocketUrl('ws://192.168.1.10:9222/devtools/page/ABC', 9222), false);
  assert.equal(isLoopbackCdpWebSocketUrl('ws://evil.example:9222/devtools/page/ABC', 9222), false);
  assert.equal(isLoopbackCdpWebSocketUrl('ws://127.0.0.1:9999/devtools/page/ABC', 9222), false);
  assert.equal(isLoopbackCdpWebSocketUrl('wss://127.0.0.1:9222/devtools/page/ABC', 9222), false);
  assert.equal(isLoopbackCdpWebSocketUrl('ws://user:pass@127.0.0.1:9222/devtools/page/ABC', 9222), false);

  assert.equal(isAntigravityChatTarget({
    type: 'page',
    url: 'https://127.0.0.1:41901/workbench.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
  }, 9222), true);
  assert.equal(isAntigravityChatTarget({
    type: 'page',
    url: 'https://evil.example/chat',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
  }, 9222), false);
  assert.equal(isAntigravityChatTarget({
    type: 'background_page',
    url: 'https://127.0.0.1:41901/bg.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
  }, 9222), false);
});

test('composer capsule injection script uses same-origin LanguageServer RPC only and controller cleanly detaches/disposes', async () => {
  const expr = buildComposerInjectionScript();
  assert.ok(expr.includes(COMPOSER_CAPSULE_GLOBAL_KEY));
  assert.ok(expr.includes('/exa.language_server_pb.LanguageServerService/'));
  assert.ok(expr.includes('RetrieveUserQuotaSummary'));
  assert.ok(expr.includes('GetUserStatus'));
  assert.ok(expr.includes('GetCascadeTrajectory'));
  assert.ok(expr.includes('GetCascadeTrajectoryGeneratorMetadata'));
  assert.ok(expr.includes('[data-agent-composer-root].agy-composer-footer'));
  assert.doesNotMatch(expr, /https:\/\/[^\s'"]+\.(?:com|google|cn|net|io|dev)/i);
  assert.ok(buildComposerDisposeScript().includes(COMPOSER_CAPSULE_GLOBAL_KEY));

  let enabled = true;
  const evalCalls = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.handlers = new Map();
      queueMicrotask(() => {
        for (const fn of this.handlers.get('open') || []) fn();
      });
    }
    addEventListener(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    send(raw) {
      const payload = JSON.parse(raw);
      evalCalls.push({ url: this.url, expression: payload?.params?.expression || '' });
      queueMicrotask(() => {
        const reply = JSON.stringify({ id: payload.id, result: { result: { value: true } } });
        for (const fn of this.handlers.get('message') || []) fn({ data: reply });
      });
    }
    close() {}
  }

  const controller = createAntigravityComposerCapsuleController({
    isEnabledProvider: () => enabled,
    WebSocketImpl: FakeWebSocket,
    pollIntervalMs: 60_000,
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:42111/json/list');
      return {
        ok: true,
        json: async () => [
          {
            type: 'page',
            url: 'https://127.0.0.1:50001/index.html',
            webSocketDebuggerUrl: 'ws://127.0.0.1:42111/devtools/page/MAIN',
          },
          {
            type: 'page',
            url: 'https://attacker.example/phish',
            webSocketDebuggerUrl: 'ws://evil.example:42111/devtools/page/EVIL',
          },
        ],
      };
    },
  });

  assert.equal(controller.attach({ appId: 'antigravity', instanceId: 'main', port: 42111 }), true);
  assert.equal(controller.status().activeCount, 1);

  const polled = await controller.pollSession('main');
  assert.equal(polled, true);
  assert.equal(evalCalls.length, 1);
  assert.equal(evalCalls[0].url, 'ws://127.0.0.1:42111/devtools/page/MAIN');
  assert.ok(evalCalls[0].expression.includes('RetrieveUserQuotaSummary'));

  // Disabling sends remote dispose script and clears active sessions
  enabled = false;
  await controller.setEnabled(false);
  assert.equal(controller.status().activeCount, 0);
  assert.equal(evalCalls.length, 2);
  assert.ok(evalCalls[1].expression.includes('dispose'));
});

test('composer capsule supports codex-desktop target matching, injection/dispose scripts, and pushQuotaSnapshot', async () => {
  assert.equal(isCodexChatTarget({ type: 'page', url: 'https://127.0.0.1:51234/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:42222/devtools/page/1' }, 42222), true);
  assert.equal(isCodexChatTarget({ type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:42222/devtools/page/2' }, 42222), true);
  assert.equal(isCodexChatTarget({ type: 'page', url: 'https://chatgpt.com/codex', webSocketDebuggerUrl: 'ws://127.0.0.1:42222/devtools/page/3' }, 42222), true);
  assert.equal(isCodexChatTarget({ type: 'page', url: 'https://evil.example/phish', webSocketDebuggerUrl: 'ws://127.0.0.1:42222/devtools/page/4' }, 42222), false);
  assert.equal(isCodexChatTarget({ type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:49999/devtools/page/5' }, 42222), false);

  const codexExpr = buildCodexComposerInjectionScript({ pct5h: 84, pct7d: 62, label: 'cx@dingtu.test' });
  assert.match(codexExpr, /tok\/s/);
  assert.match(codexExpr, /__DINGTU/i);
  assert.doesNotMatch(codexExpr, /https:\/\/[^\s'"]+\.(?:com|google|cn|net|io|dev)/i);
  assert.match(buildCodexComposerDisposeScript(), /__DINGTU/i);

  let codexEnabled = true;
  const sentExpressions = [];
  class CodexFakeWs {
    constructor(url) {
      this.url = url;
      this.handlers = new Map();
      queueMicrotask(() => {
        for (const fn of this.handlers.get('open') || []) fn();
      });
    }
    addEventListener(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    send(raw) {
      const payload = JSON.parse(raw);
      sentExpressions.push(payload?.params?.expression || '');
      queueMicrotask(() => {
        const reply = JSON.stringify({ id: payload.id, result: { result: { value: true } } });
        for (const fn of this.handlers.get('message') || []) fn({ data: reply });
      });
    }
    close() {}
  }

  const controller = createAntigravityComposerCapsuleController({
    isAppEnabledProvider: appId => (appId === 'codex-desktop' ? codexEnabled : false),
    codexQuotaProvider: () => ({ pct5h: 84, pct7d: 62, label: 'cx@dingtu.test' }),
    allocatePortImpl: async () => 42222,
    WebSocketImpl: CodexFakeWs,
    pollIntervalMs: 60_000,
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:42222/json/list');
      return {
        ok: true,
        json: async () => [
          { type: 'page', url: 'https://127.0.0.1:51234/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:42222/devtools/page/CX' },
        ],
      };
    },
  });

  const offPrep = await controller.prepareLaunch({ appId: 'antigravity', instanceId: 'ag-1' });
  assert.equal(offPrep.enabled, false);
  const cxPrep = await controller.prepareLaunch({ appId: 'codex-desktop', instanceId: 'cx-main' });
  assert.equal(cxPrep.enabled, true);
  assert.equal(cxPrep.port, 42222);

  assert.equal(controller.attach({ appId: 'codex-desktop', instanceId: 'cx-main', port: 42222 }), true);
  assert.equal(await controller.pollSession('cx-main'), true);
  assert.match(sentExpressions.at(-1), /__DINGTU/i);

  const pushed = await controller.pushQuotaSnapshot('codex-desktop');
  assert.ok(pushed >= 1);
  assert.ok(sentExpressions.at(-1).includes('84'));

  codexEnabled = false;
  await controller.setEnabled(false, 'codex-desktop');
  assert.equal(controller.status('codex-desktop').activeCount, 0);
  assert.ok(sentExpressions.at(-1).includes('dispose'));
});

test('buildCodexComposerInjectionScript breaks MutationObserver->render loop, ignores own mutations, throttles external bursts, and cancels on dispose', async () => {
  const script = buildCodexComposerInjectionScript({
    label: 'cx@dingtu.test',
    plan: 'Plus',
    pct5h: 88,
    pctWeekly: 72,
  });

  const observers = [];
  const makeNode = (tagName = 'div') => {
    const node = {
      tagName: tagName.toUpperCase(),
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      style: { left: '', top: '', cssText: '' },
      hidden: false,
      offsetWidth: 180,
      offsetHeight: 28,
      parentElement: null,
      _textContent: '',
      replaceChildrenCalls: 0,
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === 'object') {
            n.parentElement = this;
            this.children.push(n);
          }
        }
        notifyObservers([{ type: 'childList', target: this, addedNodes: nodes, removedNodes: [] }]);
      },
      replaceChildren(...nodes) {
        this.replaceChildrenCalls += 1;
        const removed = [...this.children];
        this.children = [];
        for (const n of nodes) {
          if (n && typeof n === 'object') {
            n.parentElement = this;
            this.children.push(n);
          }
        }
        notifyObservers([{ type: 'childList', target: this, addedNodes: nodes, removedNodes: removed }]);
      },
      contains(target) {
        if (!target) return false;
        if (target === this) return true;
        return this.children.some(c => typeof c.contains === 'function' && c.contains(target));
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter(c => c !== this);
          notifyObservers([{ type: 'childList', target: this.parentElement, addedNodes: [], removedNodes: [this] }]);
          this.parentElement = null;
        }
      },
      addEventListener(ev, fn) {
        const list = this.listeners.get(ev) || [];
        list.push(fn);
        this.listeners.set(ev, list);
      },
      closest() { return this; },
      getBoundingClientRect() {
        return { left: 100, right: 600, top: 300, bottom: 380, width: 500, height: 80 };
      },
    };
    Object.defineProperty(node, 'textContent', {
      get() { return node._textContent; },
      set(val) {
        node._textContent = String(val ?? '');
        notifyObservers([{ type: 'characterData', target: node, oldValue: '' }]);
      },
    });
    return node;
  };

  function notifyObservers(mutations) {
    if (!mutations.length) return;
    // Queue microtask like native DOM MutationObserver to surface any feedback loop immediately
    queueMicrotask(() => {
      for (const obs of observers) {
        if (obs.active) obs.callback(mutations, obs);
      }
    });
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.active = false;
      observers.push(this);
    }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }

  let rafSeq = 0;
  let rafScheduledCount = 0;
  let rafCancelledCount = 0;
  const rafQueue = new Map();
  let timerSeq = 0;
  const timers = new Map();
  let fakeNowMs = 1_000_000;

  const head = makeNode('head');
  const body = makeNode('body');
  const form = makeNode('form');
  const streamText = { nodeValue: '', _old: '' };
  body.append(form);
  // Drain pre-mount DOM setup microtask before injecting the script
  await Promise.resolve();

  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    requestAnimationFrame(fn) {
      rafSeq += 1;
      rafScheduledCount += 1;
      const id = rafSeq;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      if (rafQueue.delete(id)) rafCancelledCount += 1;
    },
  };
  windowObj.top = windowObj;
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    document: {
      head,
      body,
      createElement: tag => makeNode(tag),
      querySelector: () => form,
    },
    MutationObserver: FakeMutationObserver,
    AbortController,
    Date: { now: () => fakeNowMs, parse: Date.parse },
    setTimeout: (fn, delay) => {
      timerSeq += 1;
      const id = timerSeq;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
  };

  const mounted = vm.runInNewContext(script, sandbox);
  assert.equal(mounted, true);

  const capsule = body.children.find(n => n.getAttribute('data-dingtu-cx-capsule') !== null);
  const details = body.children.find(n => n.getAttribute('data-dingtu-cx-details') !== null);
  const style = head.children.find(n => n.getAttribute('data-dingtu-cx-style') !== null);
  assert.ok(capsule && details && style);
  assert.equal(capsule.replaceChildrenCalls, 1, 'initial render populates capsule once');

  // Drain microtasks triggered by document.body.append & capsule.replaceChildren: MUST NOT loop or schedule render
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(capsule.replaceChildrenCalls, 1);
  assert.equal(rafScheduledCount, 0, 'own DOM append/replaceChildren must not schedule render');
  assert.equal(timers.size, 0);

  // Repeating updateSnapshot with identical values must NOT touch capsule.replaceChildren
  const root = Object.values(windowObj).find(v => v && typeof v.updateSnapshot === 'function');
  assert.ok(root);
  root.updateSnapshot({ pct5h: 88, pctWeekly: 72, label: 'cx@dingtu.test', plan: 'Plus' });
  await Promise.resolve();
  assert.equal(capsule.replaceChildrenCalls, 1, 'dirty-check skips identical snapshot DOM churn');

  // Direct mutation inside capsule / details / style MUST be ignored by domObserver
  notifyObservers([
    { type: 'childList', target: capsule, addedNodes: [makeNode('span')], removedNodes: [] },
    { type: 'characterData', target: details, oldValue: 'a' },
    { type: 'characterData', target: style, oldValue: 'b' },
  ]);
  await Promise.resolve();
  assert.equal(rafScheduledCount, 0);
  assert.equal(timers.size, 0);

  // External streaming burst (20 mutations within 50ms) MUST coalesce via throttle timer/RAF
  fakeNowMs += 50;
  for (let i = 1; i <= 20; i += 1) {
    streamText.nodeValue = 'x'.repeat(i * 40);
    notifyObservers([{ type: 'characterData', target: streamText, oldValue: 'x'.repeat((i - 1) * 40) }]);
  }
  await Promise.resolve();
  assert.equal(timers.size, 1, 'rapid external burst schedules one bounded throttle timer');
  assert.equal(capsule.replaceChildrenCalls, 1, 'throttle prevents synchronous per-mutation DOM thrash');

  // Advance clock past 120ms and flush timer -> RAF -> render runs once cleanly
  fakeNowMs += 130;
  const firstTimer = [...timers.values()][0];
  timers.clear();
  firstTimer.fn();
  assert.equal(rafQueue.size, 1);
  const rafFn = [...rafQueue.values()][0];
  rafQueue.clear();
  rafFn();
  assert.equal(capsule.replaceChildrenCalls, 2, 'coalesced stream burst renders once after interval');

  // Schedule another external mutation then call root.dispose() -> pending RAF must be cancelled and never run
  fakeNowMs += 200;
  notifyObservers([{ type: 'childList', target: form, addedNodes: [makeNode('span')], removedNodes: [] }]);
  await Promise.resolve();
  assert.equal(rafQueue.size, 1);
  assert.equal(root.dispose(), true);
  assert.ok(rafCancelledCount >= 1);
  assert.equal(rafQueue.size, 0);
  assert.equal(timers.size, 0);
});

test('buildComposerInjectionScript avoids steps.length offset overflow in long conversations, retries offset 0, preserves fields, and resets on cascade switch', async () => {
  const script = buildComposerInjectionScript();

  const makeDomNode = (tag = 'div', rect = { left: 100, right: 600, top: 300, bottom: 380, width: 500, height: 80 }) => {
    const attrs = new Map();
    const styleProps = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      hidden: false,
      children: [],
      parentElement: null,
      textContent: '',
      style: {
        left: '',
        top: '',
        bottom: '',
        setProperty(k, v) { styleProps.set(k, String(v)); },
        getPropertyValue(k) { return styleProps.get(k) || ''; },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener() {},
      contains(target) {
        if (!target) return false;
        if (target === this) return true;
        return this.children.some(c => typeof c.contains === 'function' && c.contains(target));
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n && typeof n === 'object') {
            n.parentElement = this;
            this.children.push(n);
          }
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter(c => c !== this);
          this.parentElement = null;
        }
      },
      getBoundingClientRect: () => rect,
      querySelector(sel) {
        const matchKey = sel.match(/\[data-dingtu-metric-key="([^"]+)"\]/);
        if (matchKey) {
          return this.children.find(c => c.getAttribute?.('data-dingtu-metric-key') === matchKey[1]) || null;
        }
        if (sel === '[data-testid="model-selector-trigger"]') {
          return picker;
        }
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    return node;
  };

  let currentCascadeId = 'cascade-long';
  const head = makeDomNode('head');
  const body = makeDomNode('body');
  const footer = makeDomNode('div', { left: 100, right: 700, top: 680, bottom: 720, width: 600, height: 40 });
  const picker = makeDomNode('button', { left: 110, right: 200, top: 684, bottom: 716, width: 90, height: 32 });
  picker.textContent = 'Gemini 3.1 Pro';
  const view = {
    getAttribute: k => (k === 'data-cascade-id' ? currentCascadeId : null),
  };

  const intervals = new Map();
  let intervalSeq = 0;
  let trajFullCalls = 0;
  const genOffsetsByCascade = [];
  let scenario = 'long-initial';

  const makeGenEntry = ({ used, max, respTokens, thinkTokens, streamSec, ttftSec }) => ({
    chatModel: {
      ...(Number.isFinite(used) ? { chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: used, maxContextTokens: max } } } : {}),
      ...(Number.isFinite(respTokens) ? { usage: { responseOutputTokens: respTokens, thinkingOutputTokens: thinkTokens || 0 } } : {}),
      ...(streamSec ? { streamingDuration: `${streamSec}s` } : {}),
      ...(ttftSec ? { timeToFirstToken: `${ttftSec}s` } : {}),
    },
  });

  const fakeFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const payload = JSON.parse(init?.body || '{}');
    if (method === 'RetrieveUserQuotaSummary' || method === 'GetUserStatus') {
      return { ok: true, json: async () => ({}) };
    }
    if (method === 'GetCascadeTrajectory') {
      trajFullCalls += 1;
      if (payload.cascadeId === 'cascade-long') {
        return {
          ok: true,
          json: async () => ({ trajectory: { steps: Array.from({ length: 250 }, () => ({})) } }),
        };
      }
      if (payload.cascadeId === 'cascade-empty') {
        return { ok: true, json: async () => ({ trajectory: { steps: [] } }) };
      }
      if (payload.cascadeId === 'cascade-b') {
        return {
          ok: true,
          json: async () => ({ numTotalGeneratorMetadata: 30, trajectory: { steps: Array.from({ length: 60 }, () => ({})) } }),
        };
      }
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      genOffsetsByCascade.push({
        cascadeId: payload.cascadeId,
        offset: payload.generatorMetadataOffset,
        scenario,
      });
      if (payload.cascadeId === 'cascade-long') {
        if (scenario === 'long-initial') {
          if (payload.generatorMetadataOffset === 0) {
            const entries = Array.from({ length: 18 }, (_, idx) => (idx === 17
              ? makeGenEntry({ used: 42000, max: 200000, respTokens: 240, thinkTokens: 60, streamSec: 3, ttftSec: 0.5 })
              : makeGenEntry({ used: 1000 + idx, max: 200000 })));
            return { ok: true, json: async () => ({ generatorMetadata: entries }) };
          }
          return { ok: true, json: async () => ({ generatorMetadata: [] }) };
        }
        if (scenario === 'long-partial-no-speed') {
          return {
            ok: true,
            json: async () => ({
              generatorMetadata: Array.from({ length: 12 }, (_, idx) => (idx === 11
                ? makeGenEntry({ used: 50000, max: 200000 })
                : makeGenEntry({ used: 2000 + idx, max: 200000 }))),
            }),
          };
        }
        if (scenario === 'long-overflow-retry') {
          if (payload.generatorMetadataOffset > 0) {
            return { ok: true, json: async () => ({ generatorMetadata: [] }) };
          }
          return {
            ok: true,
            json: async () => ({
              generatorMetadata: Array.from({ length: 5 }, (_, idx) => (idx === 4
                ? makeGenEntry({ used: 10000, max: 200000, respTokens: 100, thinkTokens: 0, streamSec: 2, ttftSec: 0.4 })
                : makeGenEntry({ used: 2000 + idx, max: 200000 }))),
            }),
          };
        }
      }
      if (payload.cascadeId === 'cascade-empty') {
        return { ok: true, json: async () => ({ generatorMetadata: [] }) };
      }
      if (payload.cascadeId === 'cascade-b') {
        return {
          ok: true,
          json: async () => ({
            generatorMetadata: [makeGenEntry({ used: 12000, max: 200000, respTokens: 160, thinkTokens: 0, streamSec: 2, ttftSec: 0.2 })],
          }),
        };
      }
    }
    return { ok: false, json: async () => null };
  };

  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
  };
  windowObj.top = windowObj;
  windowObj.window = windowObj;

  const sandbox = {
    window: windowObj,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    localStorage: { getItem: () => 'csrf-tok' },
    document: {
      head,
      body,
      createElement: tag => makeDomNode(tag),
      addEventListener() {},
      querySelector(sel) {
        if (sel === '[data-agent-composer-root].agy-composer-footer') return footer;
        if (sel === '[data-testid="conversation-view"][data-cascade-id]') return view;
        if (sel === '[data-testid="model-selector-trigger"]') return picker;
        return null;
      },
    },
    fetch: fakeFetch,
    AbortController,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    Date,
    setInterval: (fn, ms) => {
      intervalSeq += 1;
      const id = intervalSeq;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: id => { intervals.delete(id); },
  };

  const mounted = vm.runInNewContext(script, sandbox);
  assert.equal(mounted, true);

  const flushAsync = async () => {
    for (let i = 0; i < 3; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  };

  // 1. Initial mount poll on cascade-long (250 steps, 18 metadata entries): MUST use offset 0 (never 238)
  await flushAsync();
  const root = windowObj[COMPOSER_CAPSULE_GLOBAL_KEY];
  assert.ok(root);
  assert.equal(root.activeCascadeId, 'cascade-long');
  assert.equal(genOffsetsByCascade.some(c => c.offset === 238), false, 'must never compute offset from steps.length - 12');
  assert.equal(genOffsetsByCascade[0].offset, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(root.active.context)), { used: 42000, max: 200000 });
  assert.equal(root.active.speed?.streamingRate, 100);

  const trajInterval = [...intervals.values()].find(entry => entry.ms === 1_500);
  assert.ok(trajInterval, '1500ms pollTrajectory interval should be registered');

  // 2. Subsequent poll uses cached metadata count (18 -> offset 6) WITHOUT re-fetching full GetCascadeTrajectory!
  scenario = 'long-partial-no-speed';
  const callsAfterInitial = trajFullCalls;
  await trajInterval.fn();
  await flushAsync();
  assert.equal(trajFullCalls, callsAfterInitial, 'steady-state pollTrajectory must NOT re-fetch full GetCascadeTrajectory');
  assert.equal(genOffsetsByCascade.at(-1).offset, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(root.active.context)), { used: 50000, max: 200000 });
  assert.equal(root.active.speed?.streamingRate, 100, 'speed must stay preserved when tail metadata temporarily lacks speed');

  // 3. Cached offset > 0 returning [] triggers automatic self-healing retry at offset 0 (still zero full GetCascadeTrajectory unless empty >30s)
  scenario = 'long-overflow-retry';
  const beforeRetryIdx = genOffsetsByCascade.length;
  await trajInterval.fn();
  await flushAsync();
  assert.equal(trajFullCalls, callsAfterInitial, 'retry at offset 0 succeeds without full GetCascadeTrajectory');
  const retryCalls = genOffsetsByCascade.slice(beforeRetryIdx);
  assert.equal(retryCalls.length, 2);
  assert.ok(retryCalls[0].offset > 0);
  assert.equal(retryCalls[1].offset, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(root.active.context)), { used: 10000, max: 200000 });
  assert.equal(root.active.speed?.streamingRate, 50);

  // 4. Switching data-cascade-id clears old active metrics before applying new cascade
  currentCascadeId = 'cascade-empty';
  await trajInterval.fn();
  await flushAsync();
  assert.equal(root.activeCascadeId, 'cascade-empty');
  assert.equal(root.active, null);

  // 5. Switching to cascade-b with numTotalGeneratorMetadata=30 starts directly at offset 18 (30 - 12)
  currentCascadeId = 'cascade-b';
  await trajInterval.fn();
  await flushAsync();
  assert.equal(root.activeCascadeId, 'cascade-b');
  assert.equal(genOffsetsByCascade.at(-1).cascadeId, 'cascade-b');
  assert.equal(genOffsetsByCascade.at(-1).offset, 18);
  assert.deepEqual(JSON.parse(JSON.stringify(root.active.context)), { used: 12000, max: 200000 });
  assert.equal(root.active.speed?.streamingRate, 80);

  assert.equal(root.dispose(), true);
  assert.equal(intervals.size, 0);
});

test('Antigravity capsule host throttles WS re-injection within 15s without Emulation CDP overrides, and skips double pollQuota on refresh', async () => {
  let fakeNowMs = 1_000_000;
  const sentMethods = [];
  class GeoFakeWs {
    constructor(url) {
      this.url = url;
      this.handlers = new Map();
      queueMicrotask(() => {
        for (const fn of this.handlers.get('open') || []) fn();
      });
    }
    addEventListener(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    send(raw) {
      const payload = JSON.parse(raw);
      sentMethods.push({ id: payload.id, method: payload.method, params: payload.params });
      queueMicrotask(() => {
        if (payload.method === 'Runtime.evaluate') {
          const reply = JSON.stringify({ id: payload.id, result: { result: { value: true } } });
          for (const fn of this.handlers.get('message') || []) fn({ data: reply });
        }
      });
    }
    close() {}
  }

  let fetchCount = 0;
  const controller = createAntigravityComposerCapsuleController({
    isEnabledProvider: () => true,
    environmentModeProvider: () => 'safe_tunnel',
    WebSocketImpl: GeoFakeWs,
    pollIntervalMs: 60_000,
    antigravityReinjectIntervalMs: 15_000,
    now: () => fakeNowMs,
    fetchImpl: async () => {
      fetchCount += 1;
      return {
        ok: true,
        json: async () => [
          { type: 'page', url: 'https://127.0.0.1:50002/workbench.html', webSocketDebuggerUrl: 'ws://127.0.0.1:42333/devtools/page/AG1' },
        ],
      };
    },
  });

  controller.attach({ appId: 'antigravity', instanceId: 'main', port: 42333 });
  assert.equal(await controller.pollSession('main'), true);
  assert.equal(sentMethods.filter(m => String(m.method || '').startsWith('Emulation.')).length, 0);
  assert.equal(sentMethods.filter(m => m.method === 'Runtime.evaluate').length, 1);

  // Within 15s -> WS must NOT be opened again
  fakeNowMs += 2_000;
  assert.equal(await controller.pollSession('main'), true);
  assert.equal(fetchCount, 2);
  assert.equal(sentMethods.filter(m => m.method === 'Runtime.evaluate').length, 1, 'host pollSession skips redundant WS re-injection within 15s');

  // After 15s -> keep-alive reinjection runs ONCE with zero Emulation overrides
  fakeNowMs += 15_001;
  assert.equal(await controller.pollSession('main'), true);
  assert.equal(sentMethods.filter(m => m.method === 'Runtime.evaluate').length, 2);
  assert.equal(sentMethods.filter(m => String(m.method || '').startsWith('Emulation.')).length, 0);

  await controller.dispose();

  // Renderer root.refresh() must skip pollQuota() within 25s
  let quotaCalls = 0;
  const timers = new Map();
  let timerSeq = 0;
  const observers = [];
  let rafSeq = 0;
  const rafQueue = new Map();
  const makeNode = (tag = 'div', rect = { left: 100, right: 600, top: 680, bottom: 720, width: 500, height: 40 }) => {
    const attrs = new Map();
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      children: [],
      parentElement: null,
      textContent: 'Gemini',
      style: { left: '', top: '', bottom: '', visibility: '', setProperty() {}, getPropertyValue() { return ''; } },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener() {},
      contains(target) { return target === this || this.children.some(c => c.contains?.(target)); },
      append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') { n.parentElement = this; this.children.push(n); } } },
      replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
      remove() {},
      getBoundingClientRect: () => rect,
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
  };
  const head = makeNode('head');
  const body = makeNode('body');
  const footer = makeNode('div');
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    requestAnimationFrame(fn) { rafSeq += 1; rafQueue.set(rafSeq, fn); return rafSeq; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
  };
  windowObj.top = windowObj;
  windowObj.window = windowObj;
  const sandbox = {
    window: windowObj,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    localStorage: { getItem: () => 'tok' },
    document: {
      head, body, createElement: tag => makeNode(tag), addEventListener() {},
      querySelector: sel => (sel === '[data-agent-composer-root].agy-composer-footer' ? footer : null),
    },
    fetch: async url => {
      if (String(url).includes('RetrieveUserQuotaSummary')) quotaCalls += 1;
      return { ok: true, json: async () => ({}) };
    },
    AbortController,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} disconnect() {} },
    Date: { now: () => fakeNowMs, parse: Date.parse },
    setInterval: (fn, ms) => { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq; },
    clearInterval: id => { timers.delete(id); },
    setTimeout: (fn, ms) => { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq; },
    clearTimeout: id => { timers.delete(id); },
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
  };
  assert.equal(vm.runInNewContext(buildComposerInjectionScript(), sandbox), true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(quotaCalls, 1);
  const agRoot = windowObj[COMPOSER_CAPSULE_GLOBAL_KEY];
  // Calling refresh within 25s does NOT trigger extra pollQuota
  fakeNowMs += 2_000;
  agRoot.refresh({ title: 'Updated' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(quotaCalls, 1, 'root.refresh skips double pollQuota within 25s');

  // Own capsule mutation is ignored by MutationObserver
  const agCapsule = body.children.find(n => n.getAttribute('data-dingtu-ag-capsule') !== null);
  const rafBefore = rafSeq;
  observers[0].cb([{ type: 'childList', target: agCapsule, addedNodes: [makeNode('span')], removedNodes: [] }]);
  assert.equal(rafSeq, rafBefore, 'own capsule mutations must not schedule render');

  agRoot.dispose();
});

test('Codex composer capsule uses inline toolbar gap in wide/fullscreen layouts and degrades cleanly above outer shell in narrow windows with zero overlap', () => {
  const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

  // 1. Wide / fullscreen pure geometry check
  const wideShell = { left: 20, top: 680, right: 1080, bottom: 784, width: 1060, height: 104 };
  const wideEditor = { left: 32, top: 690, right: 1068, bottom: 734, width: 1036, height: 44 };
  const wideControls = [
    { left: 32, top: 744, right: 60, bottom: 772, width: 28, height: 28 }, // +
    { left: 820, top: 744, right: 940, bottom: 772, width: 120, height: 28 }, // GPT-5.2 Sol Light
    { left: 948, top: 744, right: 976, bottom: 772, width: 28, height: 28 }, // mic
    { left: 984, top: 744, right: 1016, bottom: 772, width: 32, height: 28 }, // blue send button
  ];
  const widePlaced = resolveCodexCapsulePlacement({
    shellRect: wideShell,
    toolbarControls: wideControls,
    obstacles: [wideEditor],
    capsuleWidth: 164,
    capsuleHeight: 24,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(widePlaced.strategy, 'toolbar_inline');
  assert.equal(widePlaced.compact, false);
  assert.equal(widePlaced.left, Math.round((60 + 820 - 164) / 2));
  assert.equal(widePlaced.top, 758 - 12);
  const wideCapsuleBox = { left: widePlaced.left, top: widePlaced.top, right: widePlaced.left + 164, bottom: widePlaced.top + 24 };
  for (const r of [...wideControls, wideEditor]) {
    assert.equal(overlaps(wideCapsuleBox, r), false, `wide inline capsule must never overlap ${JSON.stringify(r)}`);
  }

  // 1b. Real Codex Desktop DOM edge cases: overlapping ProseMirror bottom padding, wide wrapper [role="button"], compact mid-width fallback, and top header bar avoidance
  const overlappingEditor = { left: 32, top: 690, right: 1068, bottom: 778, width: 1036, height: 88 };
  const wideWrapperControl = { left: 24, top: 738, right: 1040, bottom: 776, width: 1016, height: 38 };
  const realShapePlaced = resolveCodexCapsulePlacement({
    shellRect: wideShell,
    toolbarControls: [wideWrapperControl, ...wideControls, { left: 64, top: 744, right: 174, bottom: 772, width: 110, height: 28 }],
    obstacles: [overlappingEditor],
    headerObstacles: [{ left: 32, top: 642, right: 260, bottom: 672, width: 228, height: 30 }],
    capsuleWidth: 184,
    compactCapsuleWidth: 112,
    capsuleHeight: 24,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(realShapePlaced.strategy, 'toolbar_inline');
  assert.equal(realShapePlaced.left, Math.round((174 + 820 - 184) / 2));
  assert.equal(realShapePlaced.top, 758 - 12);

  // Medium gap (between 174 and 360 = 186px, minus 16px margin = 170px) fits compact 112px instead of full 200px without jumping above composer
  const mediumControls = [
    { left: 32, top: 744, right: 60, bottom: 772, width: 28, height: 28 },
    { left: 64, top: 744, right: 174, bottom: 772, width: 110, height: 28 },
    { left: 360, top: 744, right: 470, bottom: 772, width: 110, height: 28 },
    { left: 478, top: 744, right: 512, bottom: 772, width: 34, height: 28 },
  ];
  const mediumPlaced = resolveCodexCapsulePlacement({
    shellRect: { left: 20, top: 680, right: 524, bottom: 784, width: 504, height: 104 },
    toolbarControls: mediumControls,
    obstacles: [],
    capsuleWidth: 200,
    compactCapsuleWidth: 112,
    capsuleHeight: 24,
    viewportWidth: 640,
    viewportHeight: 800,
  });
  assert.equal(mediumPlaced.strategy, 'toolbar_inline');
  assert.equal(mediumPlaced.compact, true);
  assert.equal(mediumPlaced.left, Math.round((174 + 360 - 112) / 2));

  // 2. Narrow window fallback above outer shellRect
  const narrowShell = { left: 16, top: 610, right: 344, bottom: 760, width: 328, height: 150 };
  const narrowEditor = { left: 24, top: 618, right: 336, bottom: 700, width: 312, height: 82 };
  const narrowControls = [
    { left: 24, top: 716, right: 52, bottom: 744, width: 28, height: 28 },
    { left: 170, top: 716, right: 270, bottom: 744, width: 100, height: 28 },
    { left: 276, top: 716, right: 304, bottom: 744, width: 28, height: 28 },
    { left: 310, top: 716, right: 336, bottom: 744, width: 26, height: 28 },
  ];
  const narrowPlaced = resolveCodexCapsulePlacement({
    shellRect: narrowShell,
    toolbarControls: narrowControls,
    obstacles: [narrowEditor],
    capsuleWidth: 164,
    capsuleHeight: 24,
    viewportWidth: 360,
    viewportHeight: 780,
  });
  assert.equal(narrowPlaced.strategy, 'above_composer');
  assert.equal(narrowPlaced.top, narrowShell.top - 24 - 6);
  const narrowCapsuleBox = { left: narrowPlaced.left, top: narrowPlaced.top, right: narrowPlaced.left + 164, bottom: narrowPlaced.top + 24 };
  for (const r of [...narrowControls, narrowEditor]) {
    assert.equal(overlaps(narrowCapsuleBox, r), false, `narrow above_composer capsule must never overlap ${JSON.stringify(r)}`);
  }

  // 3. End-to-end injected DOM script locates outer shell (ignoring inner wrapper), places inline on wide screen, and repositions above on resize/fullscreenchange
  let viewportW = 1280;
  let viewportH = 800;
  let shellRect = { left: 20, top: 670, right: 1080, bottom: 780, width: 1060, height: 110 };
  let innerWrapRect = { left: 32, top: 678, right: 1068, bottom: 730, width: 1036, height: 52 };
  let editorRect = { left: 36, top: 682, right: 1064, bottom: 726, width: 1028, height: 44 };
  let ctlLeftRect = { left: 32, top: 740, right: 60, bottom: 768, width: 28, height: 28 };
  let ctlModelRect = { left: 820, top: 740, right: 940, bottom: 768, width: 120, height: 28 };
  let ctlMicRect = { left: 948, top: 740, right: 976, bottom: 768, width: 28, height: 28 };
  let ctlSendRect = { left: 984, top: 740, right: 1016, bottom: 768, width: 32, height: 28 };

  const makeDomNode = (tag, rectGetter, selectorMap = {}) => {
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      hidden: false,
      children: [],
      parentElement: null,
      textContent: '',
      offsetWidth: 164,
      offsetHeight: 24,
      style: { left: '', top: '' },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener() {},
      contains(target) { return target === node || node.children.some(c => c.contains?.(target)); },
      append(...items) { for (const x of items) { if (x && typeof x === 'object') { x.parentElement = node; node.children.push(x); } } },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      remove() {},
      getBoundingClientRect: () => rectGetter(),
      querySelectorAll: sel => selectorMap[sel] || [],
    };
    return node;
  };

  const editorEl = makeDomNode('textarea', () => editorRect);
  const innerWrapEl = makeDomNode('div', () => innerWrapRect);
  innerWrapEl.append(editorEl);
  const plusBtn = makeDomNode('button', () => ctlLeftRect);
  const modelBtn = makeDomNode('button', () => ctlModelRect);
  const micBtn = makeDomNode('button', () => ctlMicRect);
  const sendBtn = makeDomNode('button', () => ctlSendRect);
  const ctrlSel = 'button, [role="button"], [role="combobox"], [aria-haspopup]';
  const shellEl = makeDomNode('div', () => shellRect, {
    [ctrlSel]: [plusBtn, modelBtn, micBtn, sendBtn],
    'textarea, [contenteditable="true"], [role="textbox"], input': [editorEl],
  });
  shellEl.append(innerWrapEl, plusBtn, modelBtn, micBtn, sendBtn);
  const headerProjectBtn = makeDomNode('button', () => ({
    left: shellRect.left + 12,
    top: shellRect.top - 36,
    right: shellRect.right - 8,
    bottom: shellRect.top - 4,
    width: Math.max(80, shellRect.width - 20),
    height: 32,
  }));
  const outerWrapEl = makeDomNode('div', () => ({
    left: shellRect.left,
    top: shellRect.top - 40,
    right: shellRect.right,
    bottom: shellRect.bottom,
    width: shellRect.width,
    height: shellRect.height + 40,
  }), {
    [ctrlSel]: [headerProjectBtn, plusBtn, modelBtn, micBtn, sendBtn],
    'textarea, [contenteditable="true"], [role="textbox"], input': [editorEl],
  });
  outerWrapEl.append(headerProjectBtn, shellEl);
  const mainEl = makeDomNode('main', () => ({ left: 0, top: 0, right: viewportW, bottom: viewportH, width: viewportW, height: viewportH }));
  mainEl.append(outerWrapEl);
  const bodyEl = makeDomNode('body', () => ({ left: 0, top: 0, right: viewportW, bottom: viewportH, width: viewportW, height: viewportH }));
  bodyEl.append(mainEl);
  const headEl = makeDomNode('head', () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }));

  const winListeners = new Map();
  const docListeners = new Map();
  let nextRaf = 1;
  const winObj = {
    get innerWidth() { return viewportW; },
    get innerHeight() { return viewportH; },
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    requestAnimationFrame(fn) { fn(); return nextRaf++; },
    cancelAnimationFrame() {},
  };
  winObj.top = winObj;
  winObj.window = winObj;

  const sandbox = {
    window: winObj,
    document: {
      head: headEl,
      body: bodyEl,
      documentElement: makeDomNode('html', () => ({ left: 0, top: 0, right: viewportW, bottom: viewportH, width: viewportW, height: viewportH })),
      createElement: tag => makeDomNode(tag, () => ({
        left: parseFloat(sandbox.__capNode?.style?.left || '0') || 0,
        top: parseFloat(sandbox.__capNode?.style?.top || '0') || 0,
        right: (parseFloat(sandbox.__capNode?.style?.left || '0') || 0) + 164,
        bottom: (parseFloat(sandbox.__capNode?.style?.top || '0') || 0) + 24,
        width: 164,
        height: 24,
      })),
      addEventListener(ev, fn) { docListeners.set(ev, fn); },
      querySelectorAll: sel => (sel.includes('textarea') ? [editorEl] : []),
    },
    AbortController,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    Date,
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: winObj.requestAnimationFrame,
    cancelAnimationFrame: winObj.cancelAnimationFrame,
  };
  const origCreate = sandbox.document.createElement;
  sandbox.document.createElement = tag => {
    const el = origCreate(tag);
    if (tag === 'button') sandbox.__capNode = el;
    return el;
  };

  assert.equal(
    vm.runInNewContext(buildCodexComposerInjectionScript({ pct5h: 92, pctWeekly: 80 }), sandbox),
    true,
  );
  const cxCapsule = bodyEl.children.find(n => n.getAttribute('data-dingtu-cx-capsule') !== null);
  assert.ok(cxCapsule);
  const wideCssLeft = parseFloat(cxCapsule.style.left);
  const wideCssTop = parseFloat(cxCapsule.style.top);
  assert.equal(wideCssLeft, Math.round((60 + 820 - 164) / 2));
  assert.equal(wideCssTop, 754 - 12);

  // Switch to narrow window -> fire fullscreenchange/resize -> must climb to shellEl and move above outer shell
  viewportW = 360;
  viewportH = 780;
  shellRect = { left: 16, top: 610, right: 344, bottom: 760, width: 328, height: 150 };
  innerWrapRect = { left: 24, top: 618, right: 336, bottom: 700, width: 312, height: 82 };
  editorRect = { left: 28, top: 622, right: 332, bottom: 696, width: 304, height: 74 };
  ctlLeftRect = { left: 24, top: 716, right: 52, bottom: 744, width: 28, height: 28 };
  ctlModelRect = { left: 170, top: 716, right: 270, bottom: 744, width: 100, height: 28 };
  ctlMicRect = { left: 276, top: 716, right: 304, bottom: 744, width: 28, height: 28 };
  ctlSendRect = { left: 310, top: 716, right: 336, bottom: 744, width: 26, height: 28 };

  docListeners.get('fullscreenchange')?.();
  const narrowCssTop = parseFloat(cxCapsule.style.top);
  assert.equal(narrowCssTop, (610 - 36) - 24 - 6, 'narrow above_composer fallback avoids top header project bar');
  winObj[CODEX_COMPOSER_CAPSULE_GLOBAL_KEY].dispose();
});

test('composer capsule schedules fast initial probe on attach, auto-detaches after empty polls post-connect or 90s cold-start timeout', async () => {
  let fakeNow = 1000;
  let returnTargets = false;
  let fetchCalls = 0;
  const evalCalls = [];

  const ctl = createAntigravityComposerCapsuleController({
    isAppEnabledProvider: () => true,
    pollIntervalMs: 5000,
    initialPollDelayMs: 50,
    maxEmptyPollsAfterConnect: 3,
    coldStartGraceMs: 90_000,
    now: () => fakeNow,
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        async json() {
          return returnTargets
            ? [{ id: 'p1', type: 'page', title: 'ChatGPT', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/page/p1' }]
            : [];
        },
      };
    },
    evaluateTargetImpl: async ({ websocketUrl }) => {
      evalCalls.push(websocketUrl);
      return true;
    },
  });

  // 1. Initial quick probe fires shortly after attach (~50ms < pollIntervalMs 5000ms)
  assert.equal(ctl.attach({ appId: 'codex-desktop', instanceId: 'cx-1', port: 41234 }), true);
  await new Promise(r => setTimeout(r, 120));
  assert.ok(fetchCalls >= 1, 'initial probe must fire before main pollIntervalMs');
  assert.equal(ctl.status().activeCount, 1, 'cold-start empty poll must NOT detach before coldStartGraceMs');

  // 2. Once connected, maxEmptyPollsAfterConnect (3) consecutive empty polls auto-detach
  returnTargets = true;
  assert.equal(await ctl.pollSession('cx-1'), true);
  assert.equal(evalCalls.length, 1);

  returnTargets = false;
  assert.equal(await ctl.pollSession('cx-1'), false);
  assert.equal(ctl.status().activeCount, 1);
  assert.equal(await ctl.pollSession('cx-1'), false);
  assert.equal(ctl.status().activeCount, 1);
  assert.equal(await ctl.pollSession('cx-1'), false);
  assert.equal(ctl.status().activeCount, 0, '3 consecutive empty polls after connect must auto-detach');

  // 3. Never connected past coldStartGraceMs (90s) auto-detaches
  fakeNow = 10_000;
  assert.equal(ctl.attach({ appId: 'codex-desktop', instanceId: 'cx-cold', port: 41235 }), true);
  fakeNow = 100_000;
  assert.equal(await ctl.pollSession('cx-cold'), false);
  assert.equal(ctl.status().activeCount, 0, 'exceeding coldStartGraceMs without connect must auto-detach');

  await ctl.dispose();
});
