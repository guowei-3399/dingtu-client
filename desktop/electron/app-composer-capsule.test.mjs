import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSER_CAPSULE_GLOBAL_KEY,
  allocateLoopbackPort,
  buildComposerDisposeScript,
  buildComposerInjectionScript,
  buildComposerLaunchArgs,
  createAntigravityComposerCapsuleController,
  isAntigravityChatTarget,
  isLoopbackCdpWebSocketUrl,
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
