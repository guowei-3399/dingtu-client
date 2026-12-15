import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const rootAppPath = path.join(repoRoot, 'app.js');
const electronAppPath = path.join(here, 'app.js');

function sliceBalancedBlock(source, startToken) {
  const start = source.indexOf(startToken);
  assert.notEqual(start, -1, `Expected to find ${startToken} in app.js`);
  let searchFrom = start;
  if (startToken.includes('(')) {
    const parenStart = source.indexOf('(', start);
    let parenDepth = 0;
    for (let i = parenStart; i < source.length; i += 1) {
      if (source[i] === '(') parenDepth += 1;
      else if (source[i] === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) {
          searchFrom = i + 1;
          break;
        }
      }
    }
  }
  const braceStart = source.indexOf('{', searchFrom);
  assert.notEqual(braceStart, -1, `Expected '{' after ${startToken}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const end = source[i + 1] === ';' ? i + 2 : i + 1;
        return source.slice(start, end);
      }
    }
  }
  throw new Error(`Unclosed block for ${startToken}`);
}

function createAppHarness({
  platform = 'win32',
  closeAppResult = { ok: true, value: { closedCount: 1, forcedCount: 0, remainingCount: 0, timedOut: false } },
  launchPaths = {},
} = {}) {
  const appSource = fs.readFileSync(rootAppPath, 'utf8');
  const snippets = [
    sliceBalancedBlock(appSource, 'const desktopAdapterIds={'),
    sliceBalancedBlock(appSource, 'const browserShellAppMap={'),
    sliceBalancedBlock(appSource, 'const LOCAL_CREDENTIAL_ACCOUNT_POOL={'),
    sliceBalancedBlock(appSource, 'async function preSwitchLocalAccountIfPresent('),
    sliceBalancedBlock(appSource, 'async function quickLaunchApp('),
    sliceBalancedBlock(appSource, 'async function switchAppAccount('),
    sliceBalancedBlock(appSource, 'function renderAdvancedLaunchPathSection('),
  ].join('\n\n');

  const events = [];
  const notifications = [];
  const domElements = {
    'advanced-app-path-section': { hidden: true },
    'advanced-app-path-body': { innerHTML: '' },
  };
  const apps = [
    { id: 'codex', name: 'Codex' },
    { id: 'codex-desktop', name: 'Codex Desktop' },
    { id: 'antigravity', name: 'Antigravity' },
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'cursor', name: 'Cursor' },
  ];
  const accountsByApp = {
    codex: [{ id: 'cx-cli-1', email: 'cli@dingtu.test', active: true }],
    'codex-desktop': [{ id: 'cx-desk-1', email: 'desk@dingtu.test', active: true }],
    antigravity: [{ id: 'ag-1', email: 'ag@dingtu.test', active: true }],
    'claude-code': [{ id: 'cc-1', email: 'cc@dingtu.test', active: true }],
    cursor: [{ id: 'cur-1', email: 'cur@dingtu.test', active: true }],
  };

  const sandbox = {
    state: { platform, activeWorkspaceApp: 'codex', selectedApp: 'codex' },
    navigator: { platform },
    authState: { user: { id: 'u_test' } },
    workbench: {
      envMode: 'safe_tunnel',
      launchingApp: null,
      switchingAccount: null,
      switchingAndLaunching: null,
      launchPaths,
    },
    isMainSite: false,
    document: {
      getElementById: id => domElements[id] || null,
    },
    availableApps: () => apps,
    selectedApplication: () => apps[0],
    activeAccountForApp: appId => (accountsByApp[appId] || []).find(a => a.active) || null,
    isSafeEnvReady: () => true,
    silentMatchingRelayId: () => null,
    recordLocalEvent: (name, data) => events.push({ kind: 'event', name, data: JSON.parse(JSON.stringify(data ?? null)) }),
    syncDesktopWorkbench: async () => { events.push({ kind: 'sync' }); },
    render: () => {},
    notify: msg => { notifications.push(msg); },
    go: () => {},
    openNotInstalledFallbackDialog: ctx => { events.push({ kind: 'not_installed', ctx: JSON.parse(JSON.stringify(ctx ?? null)) }); },
    openMsixPassthroughDialog: ctx => { events.push({ kind: 'msix_passthrough', ctx: JSON.parse(JSON.stringify(ctx ?? null)) }); },
    escapeHTML: str => String(str ?? ''),
    globalThis: {
      NoyaDesktop: {
        agent: {
          invoke: async (op, payload) => {
            events.push({ kind: 'agent', op, payload: JSON.parse(JSON.stringify(payload ?? null)) });
            if (op === 'agent.inspect') {
              return { ok: true, value: { status: 'installed', appId: payload.appId } };
            }
            if (op === 'agent.ensure') {
              return { ok: true, value: { ok: true } };
            }
            if (op === 'agent.start') {
              return { ok: true, value: { ok: true } };
            }
            if (op === 'agent.closeApp') {
              return typeof closeAppResult === 'function' ? closeAppResult(payload) : closeAppResult;
            }
            throw new Error(`Unexpected agent op: ${op}`);
          },
        },
        accounts: {
          invoke: async (op, payload) => {
            events.push({ kind: 'accounts', op, payload: JSON.parse(JSON.stringify(payload ?? null)) });
            if (op === 'accounts.switch') {
              return { ok: true, value: { account: { email: `${payload.appId}:${payload.accountId}` } } };
            }
            throw new Error(`Unexpected accounts op: ${op}`);
          },
        },
      },
    },
  };
  sandbox.globalThis.navigator = sandbox.navigator;

  vm.runInNewContext(
    `${snippets}\n;globalThis.__exports = { desktopAdapterIds, LOCAL_CREDENTIAL_ACCOUNT_POOL, quickLaunchApp, switchAppAccount, renderAdvancedLaunchPathSection };`,
    sandbox,
  );
  return {
    ...sandbox.globalThis.__exports,
    events,
    notifications,
    domElements,
    state: sandbox.state,
    clearEvents: () => { events.length = 0; },
  };
}

test('app.js & electron/app.js are synced with zero resolveDesktopAdapterId and clean Codex/Codex-Desktop decoupling', () => {
  const rootSrc = fs.readFileSync(rootAppPath, 'utf8');
  const electronSrc = fs.readFileSync(electronAppPath, 'utf8');
  assert.equal(rootSrc, electronSrc, 'app.js and electron/app.js must be synced via sync-renderer.cjs');
  assert.equal(/resolveDesktopAdapterId/.test(rootSrc), false, 'resolveDesktopAdapterId must not remain in app.js');
});

test('Codex (CLI) and Codex Desktop are strictly decoupled across pool, quickLaunchApp, advanced paths, and switchAppAccount (Win & Mac)', async () => {
  for (const platform of ['win32', 'macos']) {
    const h = createAppHarness({
      platform,
      launchPaths: {
        'codex-cli': { path: platform === 'win32' ? 'C:\\npm\\codex.exe' : '/opt/homebrew/bin/codex', source: 'detected' },
        'codex-desktop': { path: platform === 'win32' ? 'C:\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' : '/Applications/Codex.app', source: 'detected' },
      },
    });

    assert.equal(h.LOCAL_CREDENTIAL_ACCOUNT_POOL.codex, 'codex');
    assert.equal(h.LOCAL_CREDENTIAL_ACCOUNT_POOL['codex-cli'], 'codex');
    assert.equal(h.LOCAL_CREDENTIAL_ACCOUNT_POOL['codex-desktop'], 'codex-desktop');

    // 1. Advanced path section keeps codex -> codex-cli and codex-desktop -> codex-desktop
    h.state.activeWorkspaceApp = 'codex';
    h.renderAdvancedLaunchPathSection();
    assert.match(h.domElements['advanced-app-path-body'].innerHTML, /data-adapter-id="codex-cli"/);
    h.state.activeWorkspaceApp = 'codex-desktop';
    h.renderAdvancedLaunchPathSection();
    assert.match(h.domElements['advanced-app-path-body'].innerHTML, /data-adapter-id="codex-desktop"/);

    // 2. quickLaunchApp('codex') launches codex-cli (never codex-desktop), switches codex CLI pool
    h.clearEvents();
    await h.quickLaunchApp('codex');
    const codexInspect = h.events.find(e => e.kind === 'agent' && e.op === 'agent.inspect');
    assert.equal(codexInspect?.payload?.appId, 'codex-cli');
    assert.equal(h.events.some(e => e.kind === 'agent' && e.payload?.appId === 'codex-desktop'), false);
    const codexPreSwitch = h.events.find(e => e.kind === 'accounts' && e.op === 'accounts.switch');
    assert.equal(codexPreSwitch?.payload?.appId, 'codex');
    assert.equal(codexPreSwitch?.payload?.accountId, 'cx-cli-1');

    // 3. quickLaunchApp('codex-desktop') launches codex-desktop and pre-switches from codex-desktop pool
    h.clearEvents();
    await h.quickLaunchApp('codex-desktop');
    const deskInspect = h.events.find(e => e.kind === 'agent' && e.op === 'agent.inspect');
    assert.equal(deskInspect?.payload?.appId, 'codex-desktop');
    const deskPreSwitch = h.events.find(e => e.kind === 'accounts' && e.op === 'accounts.switch');
    assert.equal(deskPreSwitch?.payload?.appId, 'codex-desktop');
    assert.equal(deskPreSwitch?.payload?.accountId, 'cx-desk-1');

    // 4. switchAppAccount('codex-desktop', ..., false) closes old codex-desktop BEFORE accounts.switch
    h.clearEvents();
    await h.switchAppAccount('codex-desktop', 'cx-desk-2', false);
    const pureSeq = h.events.filter(e => e.op === 'agent.closeApp' || e.op === 'accounts.switch');
    assert.deepEqual(pureSeq.map(e => [e.op, e.payload]), [
      ['agent.closeApp', { appId: 'codex-desktop' }],
      ['accounts.switch', { appId: 'codex-desktop', accountId: 'cx-desk-2' }],
    ]);

    // 5. switchAppAccount('codex-desktop', ..., true) closes old codex-desktop BEFORE accounts.switch and relaunches codex-desktop
    h.clearEvents();
    await h.switchAppAccount('codex-desktop', 'cx-desk-2', true);
    const launchSeq = h.events.filter(e => e.op === 'agent.closeApp' || e.op === 'accounts.switch' || e.op === 'agent.start');
    assert.deepEqual(launchSeq.map(e => [e.op, e.payload]), [
      ['agent.closeApp', { appId: 'codex-desktop' }],
      ['accounts.switch', { appId: 'codex-desktop', accountId: 'cx-desk-2' }],
      ['agent.start', { instanceId: 'codex-desktop-main', accountId: 'cx-desk-2' }],
    ]);

    // 6. Codex CLI pure switch does NOT close old CLI processes; switch-and-launch closes 'codex-cli'
    h.clearEvents();
    await h.switchAppAccount('codex', 'cx-cli-2', false);
    assert.equal(h.events.some(e => e.op === 'agent.closeApp'), false);
    assert.ok(h.events.some(e => e.op === 'accounts.switch' && e.payload.appId === 'codex'));

    h.clearEvents();
    await h.switchAppAccount('codex', 'cx-cli-2', true);
    const cliLaunchSeq = h.events.filter(e => e.op === 'agent.closeApp' || e.op === 'accounts.switch');
    assert.deepEqual(cliLaunchSeq.map(e => [e.op, e.payload]), [
      ['agent.closeApp', { appId: 'codex-cli' }],
      ['accounts.switch', { appId: 'codex', accountId: 'cx-cli-2' }],
    ]);

    // 7. Non-Codex apps preserve exact behavior (no closeApp on pure switch; closeApp on switch-and-launch)
    for (const otherApp of ['antigravity', 'claude-code', 'cursor']) {
      h.clearEvents();
      await h.switchAppAccount(otherApp, `${otherApp}-2`, false);
      assert.equal(h.events.some(e => e.op === 'agent.closeApp'), false, `${otherApp} pure switch must not call closeApp`);
      h.clearEvents();
      await h.switchAppAccount(otherApp, `${otherApp}-2`, true);
      const seq = h.events.filter(e => e.op === 'agent.closeApp' || e.op === 'accounts.switch');
      assert.deepEqual(seq.map(e => [e.op, e.payload]), [
        ['agent.closeApp', { appId: otherApp }],
        ['accounts.switch', { appId: otherApp, accountId: `${otherApp}-2` }],
      ]);
    }
  }

  // 8. When closeApp refuses/times out on codex-desktop, accounts.switch is strictly aborted
  const blockedHarness = createAppHarness({
    closeAppResult: { ok: true, value: { closedCount: 0, forcedCount: 0, remainingCount: 1, timedOut: false } },
  });
  await blockedHarness.switchAppAccount('codex-desktop', 'cx-desk-2', false);
  assert.equal(blockedHarness.events.some(e => e.op === 'agent.closeApp' && e.payload.appId === 'codex-desktop'), true);
  assert.equal(blockedHarness.events.some(e => e.op === 'accounts.switch'), false, 'must abort accounts.switch if old Codex Desktop process remains');
});
