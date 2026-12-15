import assert from 'node:assert/strict';
import vm from 'node:vm';
import test, { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dataOwnerStorageKey } from '../../desktop/src/main/dataOwnerPath.ts';
import {
  readLocalWorkerCreationSelection,
  readWorkerCreationPrefs,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  workerModelSelectionScope,
  writeWorkerCreationPrefs,
} from '../../desktop/src/renderer/state/workerCreationPrefs.ts';
import { buildWebShim } from './web-client-build.mjs';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';

const source = await buildWebShim(fileURLToPath(new URL('../../web/shim.js', import.meta.url)));
const cleanups = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function browser(respond = () => ({}), script = source, openEvents = (_url, { signal }) => new Promise((_resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
})) {
  const calls = [];
  const listeners = new Map();
  const redirects = [];
  const opened = [];
  const window = { open: (...args) => opened.push(args), crypto: { randomUUID: () => 'test-id' }, addEventListener(name, listener) { listeners.set(name, listener); } };
  const context = vm.createContext({
    window, navigator: { language: 'en', platform: 'test', clipboard: { writeText() {} } },
    document: { createElement: () => ({ dataset: {} }), head: { appendChild() {} } },
    location: { href: 'http://127.0.0.1:1234/#/cc-agent/old', replace(url) { redirects.push(url); } }, console, TextDecoder, TextEncoder, AbortController, URL, URLSearchParams, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      if (url.startsWith('/events')) return openEvents(url, options);
      const body = JSON.parse(options.body);
      calls.push({ url, body, credentials: options.credentials });
      const result = await respond(url, body);
      if (result instanceof Response) return result;
      return { ok: true, text: async () => JSON.stringify(result) };
    },
  });
  vm.runInContext(script, context);
  calls.length = 0;
  const close = () => listeners.get('pagehide')?.({ persisted: false });
  cleanups.push(close);
  return { api: window.electronAPI, window, calls, redirects, opened, focus: () => listeners.get('focus')?.(), close };
}

test('browser-only task actions preserve synchronous paths and same-origin navigation', async () => {
  const b = browser();
  assert.equal(b.api.getFilePath({ name: 'test.txt' }), '');
  await b.api.maker.openSessionInNewWindow('task/a');
  assert.deepEqual(b.opened, [['http://127.0.0.1:1234/#/cc-agent/task%2Fa', '_blank', 'noopener,noreferrer']]);
  await assert.rejects(b.api.maker.openSessionInNewWindow('task', 'another-device'), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.opened.length, 1);
});

function observeScopeCall(derive, ownerId) {
  const result = derive(ownerId);
  result?.catch?.(() => {});
  return result;
}

test('browser voice history returns synchronous copies, honors limits and clears the snapshot on account changes', async () => {
  const boot = { platform: 'linux', auth: { ownerId: 'owner', ownerGeneration: 1 }, voiceInput: {
    settings: { language: 'ja' },
    history: [{ id: 'first', createdAt: 2, text: 'First' }, { id: 'last', createdAt: 1, text: 'Last' }],
  } };
  const b = browser(() => ({ authenticated: true, dataOwnerId: 'other', ownerGeneration: 2 }),
    `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const voice = b.api.voiceInput;
  const history = voice.getHistory();
  assert.ok(Array.isArray(history));
  assert.equal(history.slice(0, 10).length, 2);
  assert.equal(voice.getHistory(1).length, 1);
  assert.equal(voice.getHistory(-1).length, 0);
  assert.equal(voice.getHistory(0).length, 0);
  history[0].text = 'edited';
  assert.equal(voice.getHistory()[0].text, 'First');
  assert.equal(voice.getHistoryForRefinement()[0].text, 'First');
  assert.equal(voice.getDataSnapshot().settings.language, 'ja');
  assert.equal(b.calls.length, 0);
  let changed;
  const unsubscribe = voice.onDataChanged(snapshot => { changed = snapshot; });
  await b.api.authInitialize();
  unsubscribe();
  assert.equal(changed.history.length, 0);
  assert.equal(voice.getDataSnapshot().history.length, 0);
  assert.equal(voice.getHistory().length, 0);
  assert.equal(voice.getHistoryForRefinement().length, 0);
});

test('browser voice settings handle absent or malformed snapshots without requesting native permissions', async () => {
  for (const voiceInput of [undefined, { history: {}, settings: { dictionaryEntries: null } }]) {
    const b = browser(undefined, `window.__cindyBoot = ${JSON.stringify({ voiceInput })};\n${source}`);
    const voice = b.api.voiceInput;
    assert.equal(voice.getHistory().slice(0, 10).length, 0);
    assert.equal(voice.getHistoryForRefinement().length, 0);
    assert.equal(voice.getDataSnapshot().settings.dictionaryEntries.length, 0);
    assert.equal(voice.getDataSnapshot().settings.dictionaryCandidates.length, 0);
    assert.equal(voice.supportsGlobalShortcut, false);
    assert.equal(voice.getMicrophonePermissionCached().ok, false);
    assert.equal(voice.getSystemPermissionsCached().microphone.status, 'unsupported');
    assert.equal((await voice.getSystemPermissions()).microphone.ok, false);
    assert.equal((await voice.speakerFilter.getStatus()).supported, false);
    assert.equal((await voice.localAsr.getStatus()).supported, false);
    assert.equal(b.calls.length, 0);
  }
});

test('browser worker preference scope matches Desktop synchronously without SubtleCrypto or RPC', () => {
  const b = browser();
  const derive = b.api.workerPrefsOwnerScopeKey;
  for (const ownerId of ['浏览器 👩🏻‍💻', 'a'.repeat(256)]) {
    assert.equal(observeScopeCall(derive, ownerId), dataOwnerStorageKey(ownerId));
  }
  for (const ownerId of [null, '', 'a'.repeat(257), { toJSON: () => 'a'.repeat(256) }]) {
    assert.throws(() => observeScopeCall(derive, ownerId), { message: 'Invalid owner id' });
  }
  assert.equal(b.calls.length, 0);
});

test('browser worker preferences migrate old keys and maintain separation on an account switch', () => {
  const b = browser();
  const ownerA = 'fixture-account-a';
  const ownerB = 'fixture-account-b';
  const route = { agent: 'codex', agentDeviceId: null, model: 'fixture-model', effort: 'high', fast: false, providerId: null };
  const legacyModelKey = JSON.stringify([ownerA, 'local']);
  const storage = new Map([['workerCreationPrefs', JSON.stringify({
    modelSelectionByHost: { [legacyModelKey]: route },
    rolesByOwner: {
      [JSON.stringify([ownerA])]: {
        recentRoles: ['Tester'],
        memory: { Tester: { task: 'Old task', modelSelectionByHost: { [legacyModelKey]: route } } },
      },
      [JSON.stringify(['v2', dataOwnerStorageKey(ownerB)])]: {
        recentRoles: ['Reviewer'],
        memory: { Reviewer: { task: 'Other account task' } },
      },
    },
  })]]);
  const previousWindow = globalThis.window;
  globalThis.window = {
    electronAPI: { workerPrefsOwnerScopeKey: ownerId => observeScopeCall(b.api.workerPrefsOwnerScopeKey, ownerId) },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    dispatchEvent() {},
  };
  try {
    const migrated = readWorkerCreationPrefs();
    const role = readWorkerRolePrefs(migrated, ownerA).memory.Tester;
    assert.equal(role?.task, 'Old task');
    assert.deepEqual(role.modelSelectionByHost[workerModelSelectionScope(ownerA, 'local')], route);
    assert.deepEqual(readLocalWorkerCreationSelection(ownerA), route);
    assert.equal(readLocalWorkerCreationSelection(ownerB), null);
    assert.deepEqual(readWorkerRolePrefs(migrated, ownerB).recentRoles, ['Reviewer']);
    assert.ok(!storage.get('workerCreationPrefs').includes(ownerA));

    writeWorkerCreationPrefs(rememberWorkerRoleSubmission(migrated, ownerB, { role: 'Reviewer', task: 'New task' }));
    const saved = readWorkerCreationPrefs();
    assert.equal(readWorkerRolePrefs(saved, ownerB).memory.Reviewer?.task, 'New task');
    assert.deepEqual(readWorkerRolePrefs(saved, ownerA).recentRoles, ['Tester']);
    assert.equal(readWorkerRolePrefs(saved, ownerA).memory.Tester.task, 'Old task');
    assert.equal(b.calls.length, 0);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('a Host with optional agents can show setup without claiming an engine is installed', async () => {
  const b = browser();
  b.window.__cindyBoot = { optionalAgents: true, harness: { 'claude-code': false, codex: false, pi: false } };
  const setup = await b.api.checkEnvironment();
  assert.equal(setup.allPassed, true);
  for (const agent of [setup.claudeCode, setup.codex, setup.pi]) assert.equal(agent.status, 'skipped');
  b.window.__cindyBoot.harness.codex = true;
  assert.equal((await b.api.checkEnvironment()).codex.status, 'passed');
  assert.deepEqual(b.calls, []);
});

test('the startup check passes when any bundled agent is ready', async () => {
  const b = browser();
  for (const [harness, passed] of [
    [{ 'claude-code': false, codex: false, pi: true }, true],
    [{ 'claude-code': true, codex: true, pi: false }, true],
    [{ 'claude-code': false, codex: false, pi: false }, false],
  ]) {
    b.window.__cindyBoot = { harness };
    assert.equal((await b.api.checkEnvironment()).allPassed, passed, JSON.stringify(harness));
  }
});

test('browser startup uses the migration fallback without advertising a native Host observer', async () => {
  const b = browser();
  const migration = b.api.localDb.migration;
  assert.equal(migration.observeHost, undefined);
  const unsubscribe = migration.onStartupProgress(() => {});
  assert.equal(await migration.getStartupProgress(), null);
  unsubscribe();
  assert.equal(b.calls.length, 0);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

test('browser startup reads the default splash synchronously without a desktop cache', () => {
  const b = browser();
  assert.equal(b.api.authGetOrgSplashSync(), null);
  assert.equal(b.calls.length, 0);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

test('remote terminal availability and updates are independent from the Host control switch', async () => {
  let enabled = false;
  const b = browser((_url, body) => {
    if ('remoteTerminalEnabled' in body) enabled = body.remoteTerminalEnabled;
    return { instanceId: 'host', ownerGeneration: 2, remoteControlEnabled: true, remoteTerminalEnabled: enabled,
      linkStatus: 'online', controlledBy: [] };
  });
  b.window.__cindyBoot = { webDeviceControl: true, auth: { ownerId: 'owner' } };
  const api = b.api.deviceLink;
  assert.equal(api.setRemoteTerminalEnabled, undefined);
  b.window.__cindyBoot.webRemoteTerminal = true;
  const updates = [];
  api.onRemoteTerminalEnabledChanged(p => updates.push(p.remoteTerminalEnabled));
  assert.equal((await api.getState()).remoteTerminalEnabled, false);
  await assert.rejects(api.setRemoteTerminalEnabled(1));
  assert.equal((await api.setRemoteTerminalEnabled(true)).remoteTerminalEnabled, true);
  assert.equal((await api.getState()).remoteTerminalEnabled, true);
  assert.equal((await api.setRemoteTerminalEnabled(false)).remoteControlEnabled, true);
  assert.deepEqual(updates, [true, false]);
  assert.deepEqual(b.calls[1].body, { dataOwnerId: 'owner', instanceId: 'host', ownerGeneration: 2, remoteTerminalEnabled: true });
  await assert.rejects(api.setRemotePowerControlEnabled(true), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(b.api.remoteDesktop.enable(true), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.calls.length, 4);
});

test('the web switch reads Host state, sends booleans and publishes relay changes', async () => {
  let enabled = false;
  let status = 'stopped';
  const b = browser((_url, body) => {
    if ('enabled' in body) {
      enabled = body.enabled;
      status = enabled ? 'connecting' : 'stopped';
    }
    return { remoteControlEnabled: enabled, linkStatus: status, controlledBy: [], connectionIssue: null,
      instanceId: 'host', ownerGeneration: 7 };
  });
  b.window.__cindyBoot = { auth: { ownerId: 'owner' }, webDeviceControl: true };
  const api = b.api.deviceLink;
  const changes = [];
  const links = [];
  api.onControlEnabledChanged(p => changes.push(p.remoteControlEnabled));
  api.onStatusChanged(p => links.push(p.status));
  assert.equal((await api.getState()).remoteControlEnabled, false);
  assert.equal((await api.setEnabled(true)).remoteControlEnabled, true);
  status = 'online';
  assert.equal((await api.getState()).linkStatus, 'online');
  await api.setEnabled(false);
  assert.equal((await api.getState()).remoteControlEnabled, false);
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(links, ['connecting', 'online', 'stopped']);
  assert.deepEqual(b.calls.map(c => c.body.enabled), [undefined, true, undefined, false, undefined]);
  assert.ok(b.calls.every(c => c.credentials === 'same-origin' && c.url === '/api/device-link/control'));
  assert.deepEqual(b.calls[1].body, { dataOwnerId: 'owner', ownerGeneration: 7, instanceId: 'host', enabled: true });
});

test('the web switch fails closed on invalid inputs, a rejected write or a stale page', async () => {
  const b = browser((_url, body) => 'enabled' in body
    ? new Response('{}', { status: 409 })
    : { instanceId: 'host', ownerGeneration: 1, remoteControlEnabled: false, linkStatus: 'stopped', controlledBy: [] });
  const api = b.api.deviceLink;
  await assert.rejects(api.setEnabled(true));
  b.window.__cindyBoot = { auth: { ownerId: 'owner' }, webDeviceControl: true };
  await assert.rejects(api.setEnabled('false'));
  assert.equal(b.calls.length, 0);
  await api.getState();
  const changes = [];
  api.onControlEnabledChanged(s => changes.push(s.remoteControlEnabled));
  await assert.rejects(api.setEnabled(true), { code: 'HTTP_409' });
  assert.deepEqual(changes, []);
  b.window.__cindyBoot.auth.ownerId = 'other';
  await assert.rejects(api.setEnabled(true));
  assert.equal(b.calls.length, 2);
});

test('Feishu QR authorization opens only the current link and publishes completion to the settings hooks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const verificationUrl = 'https://open.feishu.cn/page/cli?user_code=fixture&from=xdt-maker';
  const b = browser((_url, body) => {
    if (body.action === 'begin') return { ok: true, runId: 17, verificationUrl, userCode: 'fixture', expiresIn: 60, retryMs: 1000 };
    if (body.action === 'poll') return { status: 'success', runId: body.runId, verdict: 'connected' };
    return { status: 'connected', hasSecret: true };
  }, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const api = b.api.feishuBot;
  const finished = Promise.withResolvers();
  const off = api.onRegistrationStatus(finished.resolve);
  const result = await api.registrationBegin('feishu');
  assert.equal(result.verificationUrl, verificationUrl);
  assert.deepEqual(b.calls[0], { url: '/api/feishu/registration', credentials: 'same-origin',
    body: { dataOwnerId: 'owner', ownerGeneration: 2, service: 'feishu', action: 'begin' } });
  await assert.rejects(b.api.openExternal(verificationUrl + '&redirect=elsewhere'), /HOST_CHANNEL_UNSUPPORTED/);
  await b.api.openExternal(verificationUrl);
  assert.deepEqual(b.opened, [[verificationUrl, '_blank', 'noopener,noreferrer']]);
  t.mock.timers.tick(1000);
  const event = await finished.promise;
  off();
  assert.equal(event.status, 'success');
  assert.equal(event.runId, 17);
  assert.equal(b.calls[1].body.action, 'poll');
  await assert.rejects(b.api.openExternal(verificationUrl), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal((await api.getState()).hasSecret, true);
});

test('Feishu browser cancellation and owner changes stop polling and block stale links', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const verificationUrl = 'https://open.larksuite.com/page/cli?user_code=fixture';
  const b = browser((_url, body) => body.action === 'begin' ? {
    ok: true, runId: 21, verificationUrl, userCode: 'fixture', expiresIn: 60, retryMs: 1000,
  } : { status: 'cancelled' }, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const api = b.api.feishuBot;
  assert.equal((await api.registrationBegin('feishu')).ok, false);
  const result = await api.registrationBegin('lark');
  assert.equal(result.ok, true);
  await api.registrationCancel(result.runId);
  assert.equal(b.calls.at(-1).body.action, 'cancel');
  await assert.rejects(b.api.openExternal(verificationUrl), /HOST_CHANNEL_UNSUPPORTED/);
  await api.registrationBegin('lark');
  b.window.__cindyBoot.auth.ownerGeneration++;
  t.mock.timers.tick(1000);
  assert.equal(b.calls.some(call => call.body.action === 'poll'), false);
  await assert.rejects(b.api.openExternal(verificationUrl), /HOST_CHANNEL_UNSUPPORTED/);
});

test('web storage reads real usage and workspace shapes without accepting paths or running cleanup', async () => {
  const views = {
    database: { databaseBytes: 321 },
    warning: { thresholdGiB: 15, disabled: false },
    media: { success: true, blobs: { totalBytes: 456 } },
    dialogue: { directory: '/fixture/dialogues', isCustomized: false },
    buddy: { directory: '/fixture/bots', isCustomized: false },
    projects: { path: '/fixture/Projects', source: 'default', exists: false },
    exports: { path: null, exists: false, unreadable: false },
  };
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const b = browser((_url, body) => views[body.view], `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const api = b.api;
  assert.equal((await api.dialogueWorkspace.get('/other')).directory, '/fixture/dialogues');
  assert.equal((await api.buddyWorkspace.get()).directory, '/fixture/bots');
  assert.equal((await api.projectsRoot.get()).path, '/fixture/Projects');
  assert.equal((await api.taskExportDirectory.get()).path, null);
  assert.equal((await api.cindyMediaStorage.stats()).blobs.totalBytes, 456);
  assert.equal((await api.localDb.databaseSizeWarning.measure()).databaseBytes, 321);
  assert.equal((await api.localDb.databaseSizeWarning.getSettings()).thresholdGiB, 15);
  assert.deepEqual(b.calls[0], { url: '/api/storage/view', credentials: 'same-origin',
    body: { dataOwnerId: 'owner', ownerGeneration: 2, view: 'dialogue' } });
  await assert.rejects(api.cindyMediaStorage.scan(), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(api.localDb.maintenance.scan(), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.calls.length, 7);
  const read = api.projectsRoot.get();
  b.window.__cindyBoot.auth.ownerGeneration++;
  await assert.rejects(read, /OWNER_CHANGED/);
});

test('browser billing uses the active owner, rejects stale replies and never substitutes arrays for unsupported pages', async () => {
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const b = browser((_url, body) => ({ view: body.view }), `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const api = b.api.billing;
  assert.equal((await api.getCatalog()).view, 'catalog');
  assert.equal((await api.getCurrentSubscription()).view, 'subscription');
  assert.equal((await api.getCreditUsage()).view, 'usage');
  assert.equal((await api.getBalance()).view, 'balance');
  assert.deepEqual(b.calls[0], { url: '/api/billing/view', credentials: 'same-origin',
    body: { dataOwnerId: 'owner', ownerGeneration: 2, view: 'catalog' } });
  await assert.rejects(api.listPaymentHistory({ limit: 10 }), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(api.listPurchasedGiftCards({ limit: 10 }), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(api.createSubscription({}), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.calls.length, 4);
  const read = api.getCatalog();
  b.window.__cindyBoot.auth.ownerGeneration++;
  await assert.rejects(read, /OWNER_CHANGED/);
});

test('browser rename requires the listed self, preserves null resets and rejects failures and account changes', async () => {
  const boot = { webDeviceControl: true, auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const device = { deviceId: 'self', isSelf: true, name: 'Default' };
  const b = browser((url, body) => {
    if (url === '/api/auth/state') return { dataOwnerId: 'other', ownerGeneration: 3, authenticated: true };
    if (body.name === 'fail') return new Response('{}', { status: 409 });
    if ('name' in body) device.name = body.name ?? 'Default';
    return { instanceId: 'host', ownerGeneration: 2, device };
  }, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const api = b.api.deviceLink;
  await assert.rejects(api.renameDevice('self', 'new'));
  const [a, c] = await Promise.all([api.listDevices(), api.listDevices()]);
  assert.equal(a.devices[0].name, 'Default');
  assert.equal(c.devices[0].isSelf, true);
  await assert.rejects(api.renameDevice('other', 'oops'));
  assert.equal(b.calls.length, 1);
  assert.equal((await api.renameDevice('self', 'Ubuntu')).name, 'Ubuntu');
  assert.deepEqual(b.calls[1].body, { dataOwnerId: 'owner', deviceId: 'self', instanceId: 'host', ownerGeneration: 2, name: 'Ubuntu' });
  await assert.rejects(api.renameDevice('self', 'fail'), { code: 'HTTP_409' });
  assert.equal((await api.listDevices()).devices[0].name, 'Ubuntu');
  assert.equal((await api.renameDevice('self', null)).name, 'Default');
  assert.equal(b.calls.at(-1).body.name, null);
  assert.ok(b.calls.every(call => call.url === '/api/device-link/self'));
  await b.api.authInitialize();
  await assert.rejects(api.renameDevice('self', 'stale'));
  assert.equal(b.calls.at(-1).url, '/api/auth/state');
});

test('browser device management can poll an empty peer link snapshot without desktop IPC', async () => {
  const b = browser();
  for (let i = 0; i < 2; i++) {
    const snapshot = await b.api.deviceLink.getPeerLinks();
    assert.ok(Array.isArray(snapshot.links));
    assert.equal(snapshot.links.length, 0);
    assert.equal(snapshot.relayRttMs, null);
  }
  assert.equal(b.calls.length, 0);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

test('browser draft reports return synchronously and keep attachment URLs local', () => {
  const b = browser();
  assert.equal(b.api.cindyMediaStorage.reportDraftUrls(['cindy-media://blobs/draft.png']), undefined);
  assert.equal(b.api.cindyMediaStorage.reportDraftUrls([]), undefined);
  assert.equal(b.calls.length, 0);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

test('browser confirmation window readiness is a local notification on mount and unmount', () => {
  const b = browser();
  assert.equal(b.api.mainConfirmation.notifyReady(true), undefined);
  assert.equal(b.api.mainConfirmation.notifyReady(false), undefined);
  assert.equal(b.calls.length, 0);
  assert.equal(b.window.__cindyRpcFailures?.length ?? 0, 0);
});

test('both auth API shapes use the same Host routes', async () => {
  const b = browser(() => ({ isAuthenticated: true }));
  await b.api.auth.getState();
  await b.api.auth.refresh();
  await b.api.authInitialize();
  await b.api.authRefresh();
  assert.deepEqual(b.calls.map(c => c.url), [
    '/api/auth/state', '/api/auth/refresh', '/api/auth/state', '/api/auth/refresh',
  ]);
  assert.ok(b.calls.every(c => c.credentials === 'same-origin'));
});

test('installation and business confirmations use the authenticated Host routes', async () => {
  const b = browser(() => ({ granted: true, handled: true }));
  await b.api.ghosts.resolveInstallConsent('group-request', true);
  await b.api.ghosts.resolveConfirm('command-request', false);
  assert.deepEqual(b.calls.map(call => ({ url: call.url, body: call.body })), [
    { url: '/api/ghosts/install-consent/resolve', body: { requestId: 'group-request', confirmed: true } },
    { url: '/api/ghosts/confirm/resolve', body: { requestId: 'command-request', confirmed: false } },
  ]);
});

test('browser local entry is unavailable without querying Host auth', async () => {
  const b = browser();
  assert.equal(b.api.hostConnection.client, 'browser');
  await assert.rejects(b.api.authEnterLocal(), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal(b.calls.length, 0);
});

test('initializing auth preserves the actual Host auth verdict', async () => {
  for (const state of [
    { user: { id: 'test-user' }, mode: 'cloud', canEnterApp: true },
    { user: null, mode: 'signed-out', canEnterApp: false },
  ]) {
    const b = browser(() => state);
    assert.deepEqual(JSON.parse(JSON.stringify(await b.api.authInitialize())), state);
  }
});

test('model preferences use the Host generation synchronously at boot and after auth initialization', async () => {
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const b = browser(() => ({ authenticated: true, dataOwnerId: 'owner', ownerGeneration: 7 }),
    `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const claim = b.api.maker.claimLegacyModelVisibilityOwner;
  assert.equal(claim().ownerGeneration, 2);
  assert.equal(b.api.sidebarSettings.loadSnapshot().ownerGeneration, 2);
  assert.equal(claim().canWriteOwnerScoped, true);
  assert.equal(claim().canInitialize, false);
  await b.api.authInitialize();
  assert.equal(claim().ownerGeneration, 7);
  assert.equal(b.api.sidebarSettings.loadSnapshot().ownerGeneration, 7);
  assert.deepEqual(b.calls.map(call => call.url), ['/api/auth/state']);
});

test('model preference snapshots follow reconnect, sign-out and sign-in before notifying listeners', async () => {
  const frames = [
    { seq: 1, type: 'auth_changed', authenticated: false, dataOwnerId: null, ownerGeneration: 3 },
    { seq: 2, type: 'auth_changed', authenticated: true, dataOwnerId: 'next', ownerGeneration: 4 },
  ];
  const first = Promise.withResolvers();
  let reads = 0;
  const b = browser(url => {
    if (url !== '/api/auth/state') return {};
    return ++reads === 1 ? first.promise : { authenticated: true, dataOwnerId: 'owner', ownerGeneration: 2 };
  }, source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  } })));
  const claim = b.api.maker.claimLegacyModelVisibilityOwner;
  assert.equal(claim().canWriteOwnerScoped, false);
  const pending = b.api.authInitialize();
  const seen = [];
  b.api.onAuthStateChange(() => {
    const current = claim();
    seen.push([current.dataOwnerId, current.ownerGeneration, current.canWriteOwnerScoped]);
  });
  for (let n = 0; n < 40; n++) await Promise.resolve();
  first.resolve({ authenticated: true, dataOwnerId: 'owner', ownerGeneration: 2 });
  await pending;
  assert.deepEqual(seen, [['owner', 2, true], [null, 3, false], ['next', 4, true]]);
  assert.equal(claim().dataOwnerId, 'next');
  assert.equal(claim().ownerGeneration, 4);
});

test('browser provider order starts from the full Host list and saves only explicit changes for the current owner', async () => {
  const auth = { ownerId: 'first', ownerGeneration: 2 };
  const snapshot = { dataOwnerId: 'first', ownerGeneration: 2, providerOrder: ['b'],
    providers: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
  const storage = new Map();
  const b = browser(url => url === '/api/providers' ? snapshot : { authenticated: true, ...snapshot },
    `window.__cindyBoot = ${JSON.stringify({ auth })};\n${source}`);
  b.window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  const order = async () => Array.from((await b.api.maker.listProviders()).providerOrder);
  assert.deepEqual(await order(), ['b', 'a', 'c']);
  assert.equal(storage.size, 0);
  const save = b.api.maker.setProviderOrder;
  await assert.rejects(save('first', 1, ['a', 'b']));
  await assert.rejects(save('first', 2, ['a', 'missing']));
  assert.equal(storage.size, 0);
  assert.equal((await save('first', 2, ['c', 'b'])).ok, true);
  assert.deepEqual(await order(), ['c', 'a', 'b']);
  snapshot.dataOwnerId = 'second';
  snapshot.ownerGeneration = 3;
  await b.api.authInitialize();
  await assert.rejects(save('first', 2, ['b', 'c']));
  assert.deepEqual(await order(), ['b', 'a', 'c']);
  assert.ok(b.calls.every(call => ['/api/providers', '/api/auth/state'].includes(call.url)));
  b.window.localStorage.setItem = () => { throw new Error('No space'); };
  await assert.rejects(save('second', 3, ['a', 'b']), /No space/);
});

test('active task queries retain their options object', async () => {
  const b = browser(() => ({ format: 'active-sessions-v2', sessions: [] }));
  const result = await b.api.maker.listActive({ includeRemote: false });
  assert.deepEqual(b.calls[0].body, { options: { includeRemote: false } });
  assert.equal(result.format, 'active-sessions-v2');
});

test('history events reach the browser preload subscribers exactly once', async () => {
  const frames = [
    { seq: 1, type: 'message_deleted', sessionId: 'task', clientId: 'draft', clientIds: ['draft'] },
    { seq: 2, type: 'error_persisted', sessionId: 'task', persistId: 'err' },
    { seq: 3, type: 'subagent_runs_changed', sessionId: 'task' },
    { seq: 4, type: 'task_tags_changed', payload: { tags: [{ id: 'tag', name: 'Review', color: 'blue' }] }, ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } },
    { seq: 5, type: 'input_receipt', sessionId: 'task', inputClientId: 'stopped', clientId: 'stopped', status: 'interrupted' },
    { seq: 6, type: 'text', sessionId: 'task', inputClientId: 'next', data: { text: 'next reply' } },
  ];
  const b = browser(() => ({}), source, () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
  } })));
  const received = [];
  const agentEvents = [];
  b.api.maker.onEvent(event => agentEvents.push(event));
  b.api.localDb.messages.onDeleted(event => received.push(event));
  b.api.localDb.messages.onErrorPersisted(event => received.push(event));
  b.api.localDb.subagentRuns.onChanged(event => received.push(event));
  b.api.localDb.taskTags.onChanged((payload, ownerStamp) => received.push({ payload, ownerStamp }));
  for (let n = 0; n < 40; n++) await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [
    frames[0], { sessionId: 'task', persistId: 'err' }, frames[2],
    { payload: frames[3].payload, ownerStamp: frames[3].ownerStamp },
  ]);
  assert.equal(agentEvents.length, 1);
  assert.equal(agentEvents[0].event.type, 'text');
  assert.equal(agentEvents[0].event.data.text, 'next reply');
  b.close();
});

test('task tags and conversation search reach the Host business service', async () => {
  const requests = [];
  const tags = { tags: [{ id: 'tag', name: 'Review', color: 'blue' }], sessions: [] };
  const search = { query: 'needle', results: [{ sessionId: 'task' }], vectorUsed: false };
  const service = createHostService({
    executeTaskTags: request => { requests.push(request); return tags; },
    searchConversations: request => { requests.push(request); return search; },
  });
  const b = browser(async (route, body) => (await service(route, body)).body);
  const tagRequest = { action: 'get', sessionIds: ['task'] };
  const searchRequest = { query: 'needle', filters: { status: 'active' } };
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.taskTags.execute(tagRequest))), tags);
  assert.deepEqual(JSON.parse(JSON.stringify(await b.api.localDb.conversations.search(searchRequest))), search);
  assert.deepEqual(requests, [tagRequest, searchRequest]);
});

test('unsupported web actions cannot report a successful save or execution', async () => {
  const b = browser();
  for (const action of [
    () => b.api.maker.schedule.create({ prompt: 'test' }),
    () => b.api.maker.createCustomMcpServer({ name: 'test' }),
    () => b.api.maker.setGoal('test-session', { text: 'test' }),
    () => b.api.localDb.sessionImport.start({}),
    () => b.api.profileUpdate({ name: 'test' }),
    () => b.api.authSwitchAccount('another-account'),
    () => b.api.browserBackend.setKind('chrome'),
    () => b.api.maker.plugins.setEnabled(true),
    () => b.api.maker.android.setAdbPath('/adb'),
    () => b.api.maker.memoryReset(),
    () => b.api.setAutoUpdateSettings({ autoUpdate: true }),
    () => b.api.localDb.maintenance.schedule({}),
    () => b.api.mainConfirmation.answer('request', 'confirm'),
    () => b.api.cindyMediaStorage.cleanup(),
    () => b.api.discordBot.setConfig({}),
    () => b.api.maker.piKernel.install(),
    () => b.api.remoteDesktop.enable(),
    () => b.api.agentIsland.setEnabled(true),
  ]) {
    await assert.rejects(action(), { code: 'HOST_CHANNEL_UNSUPPORTED' });
  }
  assert.equal(b.calls.length, 0);
});

test('the model groups API routes through the Host contract endpoints', async () => {
  const b = browser((url) => (url === '/api/model-groups/get' ? { version: 3, routes: [] } : { ok: true, unbound: true }));
  const config = await b.api.modelGroups.get({ includeSourceRoutes: true });
  assert.deepEqual(JSON.parse(JSON.stringify(config)), { version: 3, routes: [] });
  assert.equal(b.calls[0].url, '/api/model-groups/get');
  assert.deepEqual(JSON.parse(JSON.stringify(b.calls[0].body)), { includeSourceRoutes: true });
  const unbound = await b.api.modelGroups.unbindSession({ sessionId: 'task-1' });
  assert.deepEqual(JSON.parse(JSON.stringify(unbound)), { ok: true, unbound: true });
  assert.equal(b.calls[1].url, '/api/model-groups/unbind-session');
});

test('desktop presentation hooks do not reject during the web task lifecycle', async () => {
  const b = browser();
  await assert.doesNotReject(async () => {
    await b.api.agentIsland.setVisibleSession('task-1');
    await b.api.notificationShowSessionEvent({ sessionId: 'task-1', title: 'test', kind: 'done' });
    await b.api.agentIsland.setVisibleSession(null);
  });
  assert.equal(b.calls.length, 0);
});

test('interaction and steer results preserve rejection, matching the preload contract', async () => {
  for (const accepted of [true, false]) {
    const b = browser(url => url.endsWith('/respond') ? { accepted, ok: true } : { ok: accepted });
    const decision = { behavior: 'allow' };
    const answer = await b.api.maker.resolveInteraction('req-1', decision);
    assert.equal(answer.accepted, accepted);
    assert.deepEqual(b.calls[0].body, { requestId: 'req-1', decision });
    assert.equal(await b.api.maker.input.steer('task-1', { text: 'next' }), accepted);
  }
});

test('pricing and history use the Host instead of placeholders or losing pagination', async () => {
  const b = browser(() => ({ source: 'host' }));
  for (const get of [
    () => b.api.maker.usage.getModelPricing(),
    () => b.api.maker.usage.getModelPricingV2(),
    () => b.api.maker.usage.getReferenceModelPricing(),
  ]) assert.equal((await get()).source, 'host');
  assert.deepEqual(b.calls.map(c => c.url), [
    '/api/usage/model-pricing', '/api/usage/model-pricing', '/api/usage/reference-model-pricing',
  ]);
  await b.api.localDb.messages.list('task-1', { before: 'm-2', limit: 20 });
  assert.deepEqual(b.calls.at(-1).body, { sessionId: 'task-1', before: 'm-2', limit: 20 });
  assert.equal((await b.api.maker.listTurnChangeSets('task-1')).source, 'host');
  assert.deepEqual(b.calls.at(-1), {
    url: '/api/turn-change-sets/list', body: { sessionId: 'task-1' }, credentials: 'same-origin',
  });
});

test('a successful auth check cannot turn a signed-out state into a signed-in result', async () => {
  const b = browser(() => ({ ok: true, isAuthenticated: false, authenticated: false }));
  assert.equal(await b.api.authRefresh(), false);
  assert.equal(await b.api.auth.refresh(), false);
});

test('a failed capabilities request can recover without reloading the page', async () => {
  let attempt = 0;
  const b = browser(url => {
    if (url === '/api/ghosts') return [];
    if (++attempt === 1) throw new Error('temporarily disconnected');
    return { agentKind: 'codex', capabilities: { streaming: true } };
  });
  await assert.rejects(b.api.maker.getCapabilities('codex'), /disconnected/);
  const recovered = await b.api.maker.getCapabilities('codex');
  assert.equal(recovered.streaming, true);
  assert.equal(recovered.agentKind, 'codex');
  assert.equal(await b.api.maker.getCapabilities('codex'), recovered);
  assert.equal(attempt, 2);
});

test('the Host serves an executable browser bundle with shared RPC routes', async (t) => {
  const server = createHostServer({
    token: 'test-token',
    webDir: 'unused-by-shim-route',
    shimPath: fileURLToPath(new URL('../../web/shim.js', import.meta.url)),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/shim.js`, {
    headers: { authorization: 'Bearer test-token' },
  });
  assert.equal(response.status, 200);
  const b = browser(() => ({ accepted: false, ok: true }), await response.text());
  assert.equal((await b.api.maker.resolveInteraction('r1', { behavior: 'allow' })).accepted, false);
  assert.equal(b.calls[0].url, '/api/interactions/respond');
});

test('local setting writes and resets invalidate their synchronous snapshots', async () => {
  const b = browser(url => url.includes('/reset') ? { value: 'reset' } : { value: 'saved' });
  for (const [get, write, reset, unwrap] of [
    [() => b.api.layout.getStateSync(), () => b.api.layout.set({}), () => b.api.layout.reset(), x => x.layout],
    [() => b.api.appearanceSettings.getSync(), () => b.api.appearanceSettings.setPatch({}), () => b.api.appearanceSettings.reset(), x => x],
  ]) {
    get(); await write(); assert.equal(unwrap(get()).value, 'saved');
    await reset(); assert.equal(unwrap(get()).value, 'reset');
  }
});

test('an expired browser pairing keeps the page and can reconnect after pairing again', async t => {
  let authorized = false;
  const b = browser(url => {
    if (url === '/api/ghosts') return [];
    if (!authorized) return new Response('pair again', { status: 401 });
    return { dataOwnerId: 'owner', user: { id: 'user' }, isAuthenticated: true };
  }, source, () => {
    if (!authorized) return new Response(null, { status: 401 });
    return new Response(new ReadableStream({ start(controller) {
      for (const phase of ['start', 'ready']) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
          type: 'host_stream', phase, runtime: 'restarted', seq: 0, reason: 'initial',
        }) + '\n\n'));
      }
    } }), { headers: { 'x-cindy-event-protocol': '2' } });
  });
  t.after(b.close);
  const states = [];
  const auth = [];
  b.api.hostConnection.onStateChanged(state => states.push(state));
  b.api.onAuthStateChange(state => auth.push(state));
  for (let n = 0; n < 30; n++) await Promise.resolve();
  assert.equal(states.at(-1).status, 'authorization-required');
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'HTTP_401' });
  assert.deepEqual(b.redirects, []);
  authorized = true;
  b.focus();
  for (let n = 0; n < 60; n++) await Promise.resolve();
  assert.equal(states.at(-1).status, 'connected');
  assert.equal(states.at(-1).recovery, 1);
  assert.equal(auth.at(-1).dataOwnerId, 'owner');
  assert.ok(b.calls.every(c => !c.url.includes('/enqueue')));
  assert.deepEqual(b.redirects, []);
});

let tapdbSdk;
async function loadTapdbSdk() {
  const { build: bundle } = await import('esbuild');
  tapdbSdk ??= (await bundle({
    entryPoints: [fileURLToPath(new URL('../../desktop/src/renderer/vendor/tapdb/tapdb.esm.min.js', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'TapDBLib', platform: 'browser', logLevel: 'silent',
  })).outputFiles[0].text;
}
const COLLECTOR = { cn: 'https://e.tapdb.com/event', global: 'https://e.tapdb.ap-sg.tapapis.com/event' };

function analyticsPage(auth, frames = [], authState = { authenticated: Boolean(auth), realm: auth?.realm ?? 'global' }) {
  const sent = [];
  class FakeXhr {
    open(method, url) { this.url = url; }
    setRequestHeader() {}
    send() { sent.push(['xhr', this.url]); }
  }
  class FakeImage {}
  Object.defineProperty(FakeImage.prototype, 'src', { configurable: true, set(value) { sent.push(['img', value]); }, get() { return ''; } });
  const storage = new Map();
  const timers = [];
  const window = { addEventListener() {}, removeEventListener() {}, crypto: { randomUUID: () => 'test-id' }, __cindyBoot: { auth } };
  const context = vm.createContext({
    window, console, URL, URLSearchParams, TextDecoder, AbortController, JSON, Math, Date, encodeURIComponent, decodeURIComponent,
    XMLHttpRequest: FakeXhr, HTMLImageElement: FakeImage, Image: FakeImage,
    navigator: { language: 'en', languages: ['en', 'en'], userAgent: 'test', platform: 'test', clipboard: { writeText() {} },
      sendBeacon: (url) => { sent.push(['beacon', url]); return true; } },
    document: { referrer: '', title: 't', URL: 'http://127.0.0.1:1234/', cookie: '', addEventListener() {},
      createElement: () => ({ dataset: {} }), getElementsByTagName: () => [], head: { appendChild() {} } },
    location: { href: 'http://127.0.0.1:1234/', protocol: 'http:', host: '127.0.0.1:1234', hostname: '127.0.0.1', pathname: '/', search: '', hash: '', replace() {} },
    screen: { width: 1, height: 1 },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    TextEncoder, ReadableStream, Response,
    fetch: (url) => {
      if (String(url).startsWith('/api/auth/state')) {
        return Promise.resolve({ ok: true, text: async () => JSON.stringify({ ...authState, user: null, dataOwnerId: null }) });
      }
      if (String(url).startsWith('/events')) {
        return Promise.resolve(new Response(new ReadableStream({ start(controller) {
          if (frames.length) controller.enqueue(new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
        } })));
      }
      return new Promise(() => {});
    },
  });
  for (const key of ['XMLHttpRequest', 'HTMLImageElement', 'Image', 'navigator', 'document', 'location', 'localStorage', 'sessionStorage', 'screen']) window[key] = context[key];
  vm.runInContext(source, context);
  vm.runInContext(`${tapdbSdk};globalThis.__tapdb = TapDBLib.default;`, context);
  return { sent, tapdb: context.__tapdb, beacon: (url) => context.navigator.sendBeacon(url), pixel: (url) => { new FakeImage().src = url; } };
}

test('Host web usage statistics leave only for the signed-in account region', async () => {
  await loadTapdbSdk();
  const signedOut = { seq: 1, type: 'auth_changed', authenticated: false, user: null, dataOwnerId: null, realm: 'global' };
  for (const [label, auth, renderer, leaves, frames] of [
    ['same region', { realm: 'global' }, 'global', true],
    ['same region (cn)', { realm: 'cn' }, 'cn', true],
    ['account cn, renderer global', { realm: 'cn' }, 'global', false],
    ['account global, renderer cn', { realm: 'global' }, 'cn', false],
    ['no signed-in account', undefined, 'global', false],
    ['signed out after boot', { realm: 'global' }, 'global', false, [signedOut]],
  ]) {
    const page = analyticsPage(auth, frames);
    for (let n = 0; n < 40; n++) await Promise.resolve();
    page.tapdb.init({ appId: 'fixture-app', serverUrl: COLLECTOR[renderer], send_method: 'ajax', textContent: 'form',
      isInitDeviceLogin: true, autoTrack: { pageShow: false, pageHide: false } });
    page.tapdb.optInTracking();
    page.tapdb.setUser('fixture-member');
    page.tapdb.track('fixture_event');
    page.beacon(COLLECTOR[renderer]);
    page.pixel(COLLECTOR[renderer]);
    const toCollector = page.sent.filter(([, url]) => String(url).startsWith(new URL(COLLECTOR[renderer]).origin));
    if (leaves) {
      assert.ok(toCollector.some(([kind]) => kind === 'xhr'), `${label}: the SDK reports through XHR`);
      assert.ok(toCollector.some(([kind]) => kind === 'beacon') && toCollector.some(([kind]) => kind === 'img'), label);
    } else {
      assert.deepEqual(toCollector, [], `${label}: nothing reaches the other region's collector`);
    }
    page.beacon('https://example.invalid/collect');
    assert.deepEqual(page.sent.at(-1), ['beacon', 'https://example.invalid/collect'], label);
  }
});

test('typed Host errors reach the renderer as [CODE] message; other failures as before', async () => {
  let reply;
  const b = browser(() => reply());
  const answer = (status, body) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const running = '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.';
  reply = answer(409, { error: 'PRECONDITION_FAILED', message: running });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'PRECONDITION_FAILED', message: running });
  reply = answer(409, { error: 'NOT_FOUND', message: 'Source task is unavailable' });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'NOT_FOUND', message: '[NOT_FOUND] Source task is unavailable' });
  reply = answer(409, { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Quit that app, then restart the Host.' });
  await assert.rejects(b.api.localDb.sessions.list(), { code: 'PRECONDITION_FAILED',
    message: '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.' });
  for (const [status, body] of [[409, { error: 'owner_runtime_unavailable' }], [500, { error: 'internal_error', message: 'Unexpected error' }],
    [502, 'Bad gateway'], [409, { error: 'PRECONDITION_FAILED' }]]) {
    reply = answer(status, body);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    await assert.rejects(b.api.localDb.sessions.list(), { code: `HTTP_${status}`, message: text });
  }
});

test('shortcut changes reach the Host as single operations, never as the page mirror', async () => {
  const combo = { code: 'KeyJ', meta: true, ctrl: false, alt: false, shift: false };
  const boot = { appShortcuts: { overrides: { 'rename-task': { ...combo, alt: true } }, platform: 'darwin' } };
  const b = browser(() => ({ overrides: {}, platform: 'darwin' }), `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  assert.equal(b.api.appShortcuts.setRecording(true), undefined);
  assert.equal(b.api.appShortcuts.setRecording(false), undefined);
  assert.equal(b.calls.length, 0);
  await b.api.appShortcuts.setOverride('toggle-sidebar', combo);
  await b.api.appShortcuts.clearOverride('toggle-sidebar');
  await b.api.appShortcuts.resetAll();
  assert.deepEqual(b.calls.map(call => [call.url, call.body]), [
    ['/api/settings/shortcuts/set', { op: 'set', id: 'toggle-sidebar', combo }],
    ['/api/settings/shortcuts/set', { op: 'clear', id: 'toggle-sidebar' }],
    ['/api/settings/shortcuts/set', { op: 'reset' }],
  ]);
});

test('sidebar changes reach the Host as single operations, never as the page mirror', async () => {
  const saved = { pinnedOrder: ['local:/p'], hiddenProjectKeys: ['local:/a'], hiddenMainViewGhostIds: ['g'] };
  const boot = { auth: { ownerId: 'owner-1' }, sidebar: { pinnedOrder: ['local:/stale'], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] } };
  const b = browser(() => saved, `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const stamp = b.api.sidebarSettings.loadSnapshot();
  const mutation = { kind: 'reorder', baseOrder: ['local:/stale'], order: ['local:/p'] };
  assert.deepEqual(Array.from(await b.api.sidebarSettings.mutatePinnedOrder(mutation, stamp)), saved.pinnedOrder);
  assert.equal(await b.api.sidebarSettings.setProjectHidden('/a', true, stamp), true);
  assert.deepEqual(Array.from(await b.api.sidebarSettings.setMainViewHidden('g', true, stamp)), saved.hiddenMainViewGhostIds);
  assert.deepEqual(b.calls.map(call => [call.url, call.body.value]), [
    ['/api/settings/sidebar/set', { op: 'pinnedOrder', mutation, dataOwnerId: 'owner-1' }],
    ['/api/settings/sidebar/set', { op: 'projectHidden', projectKey: '/a', hidden: true, dataOwnerId: 'owner-1' }],
    ['/api/settings/sidebar/set', { op: 'mainViewHidden', ghostId: 'g', hidden: true, dataOwnerId: 'owner-1' }],
  ]);
  assert.deepEqual(Array.from(b.api.sidebarSettings.loadSnapshot().hiddenProjectKeys), saved.hiddenProjectKeys);
});

test('web login renders actual providers, waits for the interactive action, and returns to the app', async () => {
  const popup = { location: { replace: url => opened.push(url) }, close() { this.closed = true; } };
  const opened = [];
  const b = browser((url, body) => {
    if (url === '/api/auth/web-login/state') return { success: true, state: { step: 'identifier', providers: { social: ['wechat'] } } };
    if (url === '/api/auth/web-login/action' && body.action.providerOrConnectionId === 'wechat') {
      return { attempt: 'attempt-1', browserUrl: 'https://auth.example.invalid/authorize' };
    }
    if (url === '/api/auth/web-login/wait' && body.attempt === 'attempt-1') return { success: true, state: { step: 'completed' } };
    throw new Error('unexpected login request');
  });
  b.window.open = () => popup;
  const state = await b.api.authGetLoginState();
  assert.equal(state.state.providers.social[0], 'wechat');
  await b.api.authDispatchLoginAction({ type: 'start-browser', providerOrConnectionId: 'wechat', kind: 'social', label: '微信' });
  assert.equal(popup.opener, null);
  assert.deepEqual(opened, ['https://auth.example.invalid/authorize']);
  assert.equal(popup.closed, true);
  assert.deepEqual(b.redirects, ['/']);
  assert.ok(b.calls.every(call => call.credentials === 'same-origin'));
});

test('browser settings read real host data and discard replies when the owner changes', async () => {
  const boot = { auth: { ownerId: 'owner', ownerGeneration: 2 } };
  const b = browser((_url, body) => ({ view: body?.view }), `window.__cindyBoot = ${JSON.stringify(boot)};\n${source}`);
  const { maker, terminal, webSettings } = b.api;
  assert.equal((await maker.memoryEntries.list('user', 'query')).view, 'memoryList');
  assert.deepEqual(b.calls[0], { url: '/api/settings/view', credentials: 'same-origin',
    body: { view: 'memoryList', dataOwnerId: 'owner', ownerGeneration: 2, params: ['user', 'query'] } });
  assert.equal((await maker.memoryEntries.scopes()).view, 'memoryScopes');
  assert.equal((await maker.memoryEntries.read('user', 'test.md')).view, 'memoryEntry');
  assert.equal((await maker.listPiPackages()).view, 'piPackages');
  assert.equal((await maker.codexCompactionGet()).view, 'codexCompaction');
  assert.equal((await maker.listMcpDuplicates()).view, 'duplicates');
  assert.equal((await maker.agent.getBinaryVersion('codex')).view, 'version');
  assert.equal((await maker.listProviderPresets()).view, 'providerPresets');
  assert.equal((await maker.auxiliaryModelSettingsGet()).view, 'auxiliary');
  for (const view of ['installed', 'plugins', 'localSkills', 'skills']) {
    assert.equal((await webSettings.catalog(view, '', null)).view, view);
  }
  assert.throws(() => webSettings.catalog('memoryEntry'), /Unknown catalog/);
  await terminal.listAvailableShells();
  await terminal.getDefaultShellPref();
  assert.deepEqual(b.calls.slice(-2).map(call => call.url),
    ['/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref']);
  assert.deepEqual(b.calls.at(-1).body.owner, { dataOwnerId: 'owner', ownerGeneration: 2 });
  const read = maker.listPiPackages();
  b.window.__cindyBoot.auth.ownerGeneration++;
  await assert.rejects(read, /OWNER_CHANGED/);
  b.window.__cindyBoot.auth.ownerId = null;
  await assert.rejects(maker.memoryEntries.scopes(), /ACCOUNT_REAUTH_REQUIRED/);
});

test('browser settings use local language storage and skip optional desktop services', () => {
  const b = browser();
  assert.equal(b.api.restoreDisplayLanguage, undefined);
  assert.equal(b.api.saveDisplayLanguage, undefined);
  assert.equal(b.api.cloudSettings, undefined);
  assert.equal(b.api.companionWallpapers, undefined);
  assert.equal(b.calls.length, 0);
});

test('desktop-only settings never fabricate previews, SSH keys or writable sharing limits', async () => {
  const b = browser();
  assert.equal((await b.api.companionImport.sources()).length, 0);
  assert.equal(b.api.maker.memoryTidyStatus, undefined);
  assert.equal(b.api.appearanceSettings.wallpaperPlaylist, undefined);
  await assert.rejects(b.api.previewManualLogUpload(), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(b.api.remoteSsh.listLocalKeys(), /HOST_CHANNEL_UNSUPPORTED/);
  await assert.rejects(b.api.providerShare.command({ action: 'get-run-limits' }), { code: 'HOST_CHANNEL_UNSUPPORTED' });
  await assert.rejects(b.api.openExternal('https://share.cindy.com.cn/g/cindy?redirect=elsewhere'), /HOST_CHANNEL_UNSUPPORTED/);
  assert.equal((await b.api.openExternal('https://share.cindy.com.cn/g/cindy')).success, true);
  assert.equal(b.opened.length, 1);
  assert.equal(b.calls.length, 0);
});
