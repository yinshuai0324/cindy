import { createHostChannelHandlers, unsupportedHostChannel } from '@cindy/maker-shared/host-channel-contract';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { TAPDB_EVENT_URL_BY_REGION } from '../desktop/src/shared/endpoints.ts';
import { applyProviderOrderIds, mergeVisibleProviderOrder, normalizeProviderOrder } from '../desktop/src/shared/providerOrder.ts';
import { compactVoiceInputHistoryIfNeeded, normalizeVoiceInputDataSnapshot } from '../desktop/src/shared/voiceInputData.ts';
import { connectBrowser } from './browser-pairing.mjs';
import { createFeishuRegistration } from './feishu-registration.mjs';
import { installAnalyticsRegionGuard } from './analytics-region-guard.js';

(function installCindyHostShim() {
  if (typeof window !== 'undefined') {
    if (!window.crypto) {
      window.crypto = {};
    }
    if (typeof window.crypto.randomUUID !== 'function') {
      window.crypto.randomUUID = function() {
        if (typeof window.crypto.getRandomValues === 'function') {
          return '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, function(c) {
            return (+c ^ (window.crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16);
          });
        }
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
          var r = (Math.random() * 16) | 0;
          var v = c === 'x' ? r : (r & 0x3) | 0x8;
          return v.toString(16);
        });
      };
    }
  }

  if (typeof navigator !== 'undefined') {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        const fallbackClipboard = {
          writeText: function(text) {
            return new Promise(function(resolve, reject) {
              try {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                var ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (ok) resolve();
                else reject(new Error('copy_command_failed'));
              } catch (e) {
                reject(e);
              }
            });
          }
        };
        try {
          Object.defineProperty(navigator, 'clipboard', {
            value: fallbackClipboard,
            configurable: true,
            writable: true,
          });
        } catch {
          navigator.clipboard = fallbackClipboard;
        }
      }
    } catch {}
  }

  const pending = new Map();

  const boot = window.__cindyBoot ??= {};
  installAnalyticsRegionGuard({
    target: window,
    eventUrlByRegion: TAPDB_EVENT_URL_BY_REGION,
    readRealm: () => window.__cindyBoot?.auth?.realm ?? null,
  });
  const settingsMirror = {
    appearance: boot.appearance ?? {},
    layout: boot.layout ?? null,
    analytics: boot.analytics ?? {},
    appShortcuts: boot.appShortcuts ?? { overrides: {}, platform: 'linux' },
    sidebar: boot.sidebar ?? { pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] },
    voiceInput: normalizeVoiceInputDataSnapshot(boot.voiceInput, boot.platform),
  };
  function voiceHistory(limit, refine = false) {
    const { history } = settingsMirror.voiceInput;
    const entries = refine ? compactVoiceInputHistoryIfNeeded(history) : history;
    const page = typeof limit === 'number' ? entries.slice(0, Math.max(0, limit)) : entries;
    return page.map(entry => ({ ...entry }));
  }
  const ownerStamp = () => ({
    dataOwnerId: boot.auth?.ownerId ?? null,
    ownerGeneration: boot.auth?.ownerGeneration ?? 0,
  });
  function applyHostAuth(state) {
    if (boot.auth?.ownerId !== state.dataOwnerId || boot.auth?.ownerGeneration !== state.ownerGeneration) {
      feishuRegistration.reset();
      selfDevice = undefined;
      selfRead = undefined;
      settingsMirror.voiceInput = normalizeVoiceInputDataSnapshot(null, boot.platform);
      delete boot.voiceInput;
      syncSnapshots.delete('voiceInput.getDataSnapshot\u0000[]');
      emit('voiceInput.onDataChanged', settingsMirror.voiceInput);
      syncSnapshots.delete('maker.claimLegacyModelVisibilityOwner\u0000[]');
      syncSnapshots.delete('sidebarSettings.loadSnapshot\u0000[]');
    }
    boot.auth = {
      user: state.user, ownerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration,
      realm: signedInRealm(state),
    };
  }
  async function initializeAuth() {
    const previous = boot.auth;
    const state = await hostChannels['auth.getState']();
    if (previous === boot.auth || state.ownerGeneration > boot.auth?.ownerGeneration) applyHostAuth(state);
    return state;
  }
  const pinnedOrder = () => Array.from(settingsMirror.sidebar.pinnedOrder ?? []);
  function saveSidebar(change) {
    return rpc('/settings/sidebar/set', { value: { ...change, dataOwnerId: ownerStamp().dataOwnerId } }).then((saved) => {
      if (saved && typeof saved === 'object') settingsMirror.sidebar = saved;
      return settingsMirror.sidebar;
    });
  }
  function requireOwner() {
    if (!ownerStamp().dataOwnerId) throw new Error('sidebar settings require an active account');
  }

  function typedHostError(detail) {
    let body;
    try { body = JSON.parse(detail); } catch { return null; }
    if (!body || typeof body !== 'object') return null;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (body.error === 'owner_runtime_unavailable' && body.reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
      return Object.assign(new Error(`[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: ${message || 'a Cindy desktop app uses this data'}`),
        { code: 'PRECONDITION_FAILED' });
    }
    if (typeof body.error !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(body.error) || !message) return null;
    const prefix = `[${body.error}]`;
    return Object.assign(new Error(message.startsWith(prefix) ? message : `${prefix} ${message}`), { code: body.error });
  }

  async function requestHost(path, args, method = 'POST', signal) {
    const headers = { 'content-type': 'application/json' };
    const response = await fetch(path, {
      method,
      signal,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(args ?? null),
      credentials: 'same-origin',
    });
    if (!response.ok) {
      if (response.status === 401) eventConnection?.authorizationRequired();
      const detail = await response.text().catch(() => '');
      const typed = typedHostError(detail);
      if (typed) throw typed;
      throw Object.assign(new Error(detail || `host ${path} failed`), { code: `HTTP_${response.status}` });
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  const loginPath = '/api/auth/web-login/';
  async function browserLoginState() {
    const result = await requestHost(loginPath + 'state', {});
    if (boot.webLogin && connectionState.status !== 'connected') {
      connectionState = { status: 'connected', connection: 1, recovery: 0 };
      emit('hostConnection.onStateChanged', connectionState);
    }
    return result;
  }

  async function dispatchBrowserLogin(action) {
    let popup;
    let fallback;
    if (action?.type === 'start-browser') {
      popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
    }
    try {
      let result = await requestHost(loginPath + 'action', { action });
      if (result?.browserUrl) {
        const url = new URL(result.browserUrl);
        if (url.protocol !== 'https:' || !result.attempt) throw new Error('BROWSER_OPEN_FAILED');
        if (popup && !popup.closed) {
          popup.location.replace(url.href);
        } else {
          fallback = document.createElement('a');
          fallback.href = url.href;
          fallback.rel = 'noopener noreferrer';
          fallback.target = '_blank';
          fallback.textContent = navigator.language.startsWith('zh') ? '打开官方授权页' : 'Open sign-in page';
          fallback.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);padding:12px 22px;background:#30343a;color:white;border-radius:24px;z-index:2147483647';
          document.body.appendChild(fallback);
        }
        result = await requestHost(loginPath + 'wait', { attempt: result.attempt });
      }
      if (result?.success && result.state?.step === 'completed') location.replace('/');
      return result;
    } finally {
      fallback?.remove();
      popup?.close();
    }
  }

  const rpc = (path, args) => requestHost(`/api${path}`, args);
  const feishuRegistration = createFeishuRegistration({ rpc, ownerStamp, emit });
  const hostChannels = createHostChannelHandlers(requestHost);
  const orderKey = ownerId => `cindy:web:provider-order:v1:${bytesToHex(sha256(ownerId))}`;
  const readBilling = view => readSettingsView('/billing/view', view);
  const readStorage = view => readSettingsView('/storage/view', view);
  const readSetting = (view, ...params) => readSettingsView('/settings/view', view, params);
  async function readSettingsView(path, view, params) {
    const owner = ownerStamp();
    if (!owner.dataOwnerId) throw new Error('ACCOUNT_REAUTH_REQUIRED');
    const result = await rpc(path, { ...owner, view, ...(params && { params }) });
    const current = ownerStamp();
    if (owner.dataOwnerId !== current.dataOwnerId || owner.ownerGeneration !== current.ownerGeneration) {
      throw new Error('OWNER_CHANGED');
    }
    return result;
  }
  async function browserProviders() {
    const snapshot = await hostChannels['maker.listProviders']();
    const { dataOwnerId, ownerGeneration } = ownerStamp();
    if (!dataOwnerId || snapshot.dataOwnerId !== dataOwnerId || snapshot.ownerGeneration !== ownerGeneration) return snapshot;
    const ids = snapshot.providers.map(provider => provider.id);
    const base = applyProviderOrderIds(ids, snapshot.providerOrder ?? []);
    let saved = [];
    try {
      saved = normalizeProviderOrder(JSON.parse(window.localStorage.getItem(orderKey(dataOwnerId))));
    } catch {}
    const available = new Set(ids);
    return { ...snapshot, providerOrder: mergeVisibleProviderOrder(base, saved.filter(id => available.has(id))) };
  }
  async function setBrowserProviderOrder([ownerId, generation, ids]) {
    const catalog = await browserProviders();
    const current = ownerStamp();
    if (!ownerId || ownerId !== current.dataOwnerId || generation !== current.ownerGeneration
      || ownerId !== catalog.dataOwnerId || generation !== catalog.ownerGeneration) throw new Error('OWNER_CHANGED');
    const order = catalog.providerOrder;
    const available = new Set(order);
    const normalized = normalizeProviderOrder(ids);
    if (!normalized.length || normalized.length !== ids.length || normalized.some(id => !available.has(id))) {
      throw new Error('INVALID_PROVIDER_ORDER');
    }
    const next = mergeVisibleProviderOrder(order, normalized);
    window.localStorage.setItem(orderKey(ownerId), JSON.stringify(next));
    emit('maker.onProvidersChanged');
    return { ok: true };
  }

  let deviceState;
  let deviceQueue = Promise.resolve();
  let deviceRead;
  let deviceTimer;
  let deviceClosed = false;
  let selfDevice;
  let selfRead;
  let selfQueue = Promise.resolve();

  function requestSelfDevice(change) {
    const { dataOwnerId, ownerGeneration } = ownerStamp();
    const current = () => !deviceClosed && boot.webDeviceControl && dataOwnerId
      && boot.auth?.ownerId === dataOwnerId && boot.auth.ownerGeneration === ownerGeneration;
    const task = selfQueue.then(async () => {
      if (!current()) throw new Error('Device identity unavailable');
      if (change && (!selfDevice || selfDevice.dataOwnerId !== dataOwnerId || selfDevice.ownerGeneration !== ownerGeneration
        || selfDevice.deviceId !== change.deviceId || (change.name !== null && typeof change.name !== 'string'))) {
        throw new Error('Read the current device before renaming it');
      }
      const result = await rpc('/device-link/self', {
        dataOwnerId, ...(change && { ...change, instanceId: selfDevice.instanceId, ownerGeneration }),
      });
      if (!current() || !result?.instanceId || result.ownerGeneration !== ownerGeneration) throw new Error('Stale device');
      const device = result.device;
      if (change) {
        if (result.instanceId !== selfDevice.instanceId || device?.deviceId !== change.deviceId
          || typeof device.name !== 'string' || !device.name.trim()) throw new Error('Invalid device name response');
        return device;
      }
      if (device && (!device.isSelf || !device.deviceId || typeof device.name !== 'string')) throw new Error('Invalid device');
      selfDevice = device && { deviceId: device.deviceId, dataOwnerId, ownerGeneration, instanceId: result.instanceId };
      return { devices: device ? [device] : [] };
    });
    selfQueue = task.catch(() => {});
    return task;
  }

  function listWebDevices() {
    if (!boot.webDeviceControl || !boot.auth?.ownerId) return STATIC.deviceLinkDevices;
    if (!selfRead) {
      const task = requestSelfDevice().finally(() => { if (selfRead === task) selfRead = undefined; });
      selfRead = task;
    }
    return selfRead;
  }

  function pollDeviceState() {
    clearTimeout(deviceTimer);
    if (deviceClosed || !deviceState?.remoteControlEnabled) return;
    deviceTimer = setTimeout(() => {
      readDeviceState().catch(pollDeviceState);
    }, deviceState.linkStatus === 'connecting' ? 2000 : 8000);
  }

  function requestDeviceState(change) {
    const dataOwnerId = window.__cindyBoot?.auth?.ownerId;
    const write = change !== undefined;
    const task = deviceQueue.then(async () => {
      const current = () => !deviceClosed && window.__cindyBoot?.auth?.ownerId === dataOwnerId;
      if (!current() || !dataOwnerId || !window.__cindyBoot?.webDeviceControl) {
        throw new Error('Device control is unavailable');
      }
      const previous = deviceState?.dataOwnerId === dataOwnerId ? deviceState : undefined;
      if (write && !previous) throw new Error('Read the current device state before changing it');
      const result = await rpc('/device-link/control', {
        dataOwnerId,
        ...(write && { ...change, instanceId: previous.instanceId, ownerGeneration: previous.ownerGeneration }),
      });
      if (!current() || !result?.instanceId || !Number.isInteger(result.ownerGeneration)
        || typeof result.remoteControlEnabled !== 'boolean'
        || (change?.enabled !== undefined && result.remoteControlEnabled !== change.enabled)
        || (change?.remoteTerminalEnabled !== undefined && result.remoteTerminalEnabled !== change.remoteTerminalEnabled)
        || !['stopped', 'connecting', 'online'].includes(result.linkStatus)) {
        throw new Error('Invalid or stale Host device state');
      }
      const { instanceId, ownerGeneration, ...snapshot } = result;
      const state = { ...STATIC.deviceLinkState, ...snapshot };
      deviceState = { ...state, dataOwnerId, instanceId, ownerGeneration };
      pollDeviceState();
      if (previous && previous.remoteControlEnabled !== state.remoteControlEnabled) {
        emit('deviceLink.onControlEnabledChanged', { remoteControlEnabled: state.remoteControlEnabled });
      }
      if (previous && previous.remoteTerminalEnabled !== state.remoteTerminalEnabled) {
        emit('deviceLink.onRemoteTerminalEnabledChanged', { remoteTerminalEnabled: state.remoteTerminalEnabled });
      }
      if (previous && previous.linkStatus !== state.linkStatus) {
        emit('deviceLink.onStatusChanged', { status: state.linkStatus });
      }
      if (previous && previous.connectionIssue?.kind !== state.connectionIssue?.kind) {
        emit('deviceLink.onConnectionIssue', { issue: state.connectionIssue });
      }
      if (previous && JSON.stringify(previous.controlledBy) !== JSON.stringify(state.controlledBy)) {
        emit('deviceLink.onControlledState', { controllers: state.controlledBy });
      }
      return state;
    });
    deviceQueue = task.catch(() => {});
    return task;
  }

  function readDeviceState() {
    if (!window.__cindyBoot?.webDeviceControl || !window.__cindyBoot.auth?.ownerId) return Promise.resolve(STATIC.deviceLinkState);
    if (!deviceRead) {
      const task = requestDeviceState().finally(() => { if (deviceRead === task) deviceRead = undefined; });
      deviceRead = task;
    }
    return deviceRead;
  }

  const STATIC = Object.freeze({
    remoteDesktopState: Object.freeze({ enabled: false, active: null }),
    ghosts: Object.freeze({ ghosts: [] }),
    ghostRecommendations: Object.freeze({ items: [] }),
    layout: Object.freeze({ layout: null }),
    sidebarSettings: Object.freeze({
      dataOwnerId: null, ownerGeneration: 0,
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: Object.freeze([]), hiddenProjectKeys: Object.freeze([]),
      hiddenMainViewGhostIds: Object.freeze([]),
    }),
    pluginRuns: Object.freeze({ runs: [] }),
    emptyList: Object.freeze([]),
    gitSafetyOff: Object.freeze({ mode: 'off' }),
    claimDenied: Object.freeze({ claimed: false }),
    emptyOverrides: Object.freeze({}),
    emptyRecord: Object.freeze({}),
    botGroupsEmpty: Object.freeze({ ok: true, groups: Object.freeze([]) }),
    deviceLinkState: Object.freeze({
      remoteControlEnabled: false, keepAwake: false, linkStatus: 'stopped',
      connectionIssue: null, standby: false,
      controlledBy: Object.freeze([]), revokedControllers: Object.freeze([]),
      disabledControlDeviceIds: Object.freeze([]), unresponsiveDeviceIds: Object.freeze([]),
    }),
    voiceNotReady: Object.freeze({
      ok: false, serviceMode: 'cindy', provider: 'openai-realtime-whisper',
      providerModel: '', auth: 'api-key', settingsTab: 'api-keys', error: 'not_available_on_host',
    }),
    voicePermissions: Object.freeze({
      microphone: Object.freeze({ ok: false, status: 'unsupported', error: 'not_available_on_host' }),
      inputMonitoring: Object.freeze({ ok: true, status: 'not-required' }),
      accessibility: Object.freeze({ ok: true, status: 'not-required' }),
    }),
    rightSidebarTabs: Object.freeze({ tabs: Object.freeze([]), activeTabId: null }),
    localThemes: Object.freeze({ success: true, themes: Object.freeze([]), diagnostics: Object.freeze([]) }),
    ghostsUnread: Object.freeze({ entries: Object.freeze([]) }),
    ghostRecentUsage: Object.freeze({ ids: Object.freeze([]) }),
    companionCloud: Object.freeze({ enabled: false, selfDeviceId: null, humanActorId: null, actors: Object.freeze([]), demotedBotIds: Object.freeze([]) }),
    pluginMarketSnapshot: Object.freeze({ items: Object.freeze([]), unavailableReason: null, customSourceNames: Object.freeze([]), unavailableCustomSourceNames: Object.freeze([]), organizationAccessError: null }),
    workdirPrefs: Object.freeze({ disabled: Object.freeze([]) }),
    localCliDetections: Object.freeze({ detections: Object.freeze([]) }),
    llamaCppStatus: Object.freeze({ installed: false, supported: false, running: false, models: Object.freeze([]) }),
    localModelStatus: Object.freeze({ runtime: 'ollama', kind: 'not-installed', appInstalled: false }),
    deviceLinkDevices: Object.freeze({ devices: Object.freeze([]) }),
    deviceLinkPeerLinks: Object.freeze({ links: Object.freeze([]), relayRttMs: null }),
    remoteSshHosts: Object.freeze({ hosts: Object.freeze([]) }),
    usageHistory: Object.freeze({
      generatedAt: Date.now(),
      todayKey: '2026-11-06',
      estimatesPending: false,
      days: Object.freeze([]),
      modelDaily: Object.freeze([]),
      models: Object.freeze([]),
      streak: Object.freeze({ current: 0, longest: 0 }),
      totals: Object.freeze({
        today: Object.freeze({ currency: 'CNY', amount: 0, text: '¥0.00' }),
        last30Days: Object.freeze({ currency: 'CNY', amount: 0, text: '¥0.00' }),
        last30DaysWithEstimatedValue: Object.freeze({ currency: 'CNY', amount: 0, text: '¥0.00' }),
        last30DaysEstimatedValue: Object.freeze({ currency: 'CNY', amount: 0, text: '¥0.00' }),
        todayTokens: 0,
        last30DaysTokens: 0,
      }),
      anomaly: Object.freeze({ isAnomalous: false, trailing7DayAvg: null }),
      devices: Object.freeze([]),
      taskDaily: Object.freeze([]),
      tasks: Object.freeze([]),
    }),
    piKernelState: Object.freeze({
      currentVersion: null,
      restartRequired: false,
      official: Object.freeze({ release: null, checkedAt: null, error: false }),
      upstream: Object.freeze({ release: null, checkedAt: null, error: false }),
      operation: null,
    }),
    voiceModelSelection: Object.freeze({
      selection: null, asrProfiles: Object.freeze([]), refinerProfiles: Object.freeze([]),
      readiness: null, customAsrApiKeyConfigured: false,
    }),
    appShortcuts: Object.freeze({ overrides: Object.freeze({}), platform: 'linux', globalFailures: Object.freeze([]) }),
  });

  function accountSwitcherSnapshot() {
    const user = window.__cindyBoot?.auth?.user;
    if (!user) return { accounts: [], mutationAllowed: false };
    return {
      accounts: [{
        accountKey: String(user.id ?? 'owner'),
        displayName: user.name ?? 'Cindy',
        email: user.email ?? null,
        avatarUrl: user.avatar ?? null,
        kind: user.membershipKind === 'org' ? 'org' : 'personal',
        orgName: user.orgName ?? null,
        orgLogoUrl: user.orgLogoUrl ?? null,
        isCurrent: true,
      }],
      mutationAllowed: false,
    };
  }

  const routes = {
    'getFilePath': () => '',
    'workerPrefsOwnerScopeKey': ([ownerId]) => {
      if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 256) throw new Error('Invalid owner id');
      return bytesToHex(sha256(ownerId)).slice(0, 20);
    },
    'maker.openSessionInNewWindow': ([sessionId, deviceId]) => {
      if (typeof sessionId !== 'string' || !sessionId || deviceId) {
        return unsupported('maker.openSessionInNewWindow');
      }
      const url = new URL(location.href);
      url.hash = `/cc-agent/${encodeURIComponent(sessionId)}`;
      window.open(url.href, '_blank', 'noopener,noreferrer');
    },
    ...hostChannels,
    'maker.listProviders': browserProviders,
    'maker.setProviderOrder': setBrowserProviderOrder,
    'hostConnection.retry': () => eventConnection?.reconnect(),
    'logToMain': (args) => {
      const [, scope, message] = args ?? [];
      window.__cindyErrors?.push(`${scope}: ${String(message).slice(0, 400)}`);
      return undefined;
    },
    'reportStartupGateStall': () => undefined,
    'voiceInput.getDataSnapshot': () => settingsMirror.voiceInput,
    'maker.send': async (args) => {
      const [sessionId, message, createOpts] = args ?? [];
      const prompt = typeof message === 'string' ? message : (message?.content ?? '');
      const body = {
        prompt: typeof prompt === 'string' ? prompt : JSON.stringify(prompt),
        sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        workDir: createOpts?.workingDir,
        model: createOpts?.model,
        agentKind: createOpts?.agentKind ?? 'claude-code',
      };
      const headers = { 'content-type': 'application/json' };
        const response = await fetch('/chat', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'same-origin',
      });
      if (!response.ok || !response.body) return { accepted: false, reason: `HTTP_${response.status}` };
      void (async () => {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const chunk = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const payload = line.slice(6);
            if (payload === '{}') continue;
            try { emit('maker.onEvent', JSON.parse(payload)); } catch { }
          }
        }
      })();
      return { accepted: true };
    },
    'providerShare.command': (args) => {
      const action = args?.[0]?.action ?? '';
      switch (action) {
        case 'owned':
          return { ready: false, shares: [] };
        case 'received':
          return [];
        case 'shared-provider-ids':
          return { ready: false, providerIds: [] };
        default: {
          const error = new Error(`provider sharing is not available on cindy-host yet (${action})`);
          error.code = 'HOST_CHANNEL_UNSUPPORTED';
          return Promise.reject(error);
        }
      }
    },
    'maker.getCapabilities': (args) => {
      const key = String(args?.[0] ?? '');
      capabilitiesCache ??= new Map();
      if (!capabilitiesCache.has(key)) {
        capabilitiesCache.set(
          key,
          hostChannels['maker.getCapabilities']([key]).catch(error => {
            capabilitiesCache.delete(key);
            throw error;
          }),
        );
      }
      return capabilitiesCache.get(key);
    },
    'maker.input.getProjection': (args) => {
      if (window.__noProjection === true) return Promise.reject(new Error('projection disabled for diagnosis'));
      return hostChannels['maker.input.getProjection'](args);
    },
    'maker.input.enqueue': (args) => {
      ensureEventStream();
      return hostChannels['maker.input.enqueue'](args);
    },
    'maker.input.updateContent': (args) => rpc('/input/update-content', { sessionId: args?.[0], clientId: args?.[1], item: args?.[2] }),
    'maker.input.updateText': (args) => rpc('/input/update-text', { sessionId: args?.[0], clientId: args?.[1], newText: args?.[2] }),
    'maker.input.move': (args) => rpc('/input/move', { sessionId: args?.[0], clientId: args?.[1], targetIndex: args?.[2], opts: args?.[3] }),
    'maker.input.setExpanded': (args) => rpc('/input/set-expanded', { sessionId: args?.[0], expanded: args?.[1] }),
    'maker.input.setInteractionLock': (args) => rpc('/input/set-interaction-lock', { sessionId: args?.[0], lockId: args?.[1], locked: args?.[2] }),
    'maker.input.setEditLock': (args) => rpc('/input/set-edit-lock', { sessionId: args?.[0], clientId: args?.[1], locked: args?.[2] }),
    'maker.input.clearSession': (args) => rpc('/input/clear-session', { sessionId: args?.[0] }),
    'maker.setPermissionMode': (args) => rpc('/sessions/set-permission-mode', { sessionId: args?.[0], mode: args?.[1] }),
    'maker.setModel': (args) => {
      const [sessionId, model, providerId, revision, selection] = args ?? [];
      if (!sessionId) return Promise.resolve({ deferred: false });
      return rpc('/sessions/set-model', { sessionId, model, providerId, revision, selection });
    },
    'maker.switchSessionAgent': async (args) => {
      const [sessionId, targetAgentKind, model, providerId, effort, fastMode, options, thinking] = args ?? [];
      if (!sessionId || !model) {
        return { switched: false, agentKind: targetAgentKind, model, engineReady: true };
      }
      return rpc('/sessions/switch-agent', {
        sessionId,
        targetAgentKind,
        model,
        providerId: providerId ?? null,
        effort,
        fastMode,
        options,
        thinking,
      });
    },
    'maker.setEffort': (args) => rpc('/sessions/set-effort', { sessionId: args?.[0], effort: args?.[1] }),
    'maker.setFastMode': (args) => rpc('/sessions/set-fast-mode', { sessionId: args?.[0], fastMode: args?.[1] }),
    'maker.setPlanMode': (args) => rpc('/sessions/set-plan-mode', { sessionId: args?.[0], enabled: args?.[1] }),
    'maker.setThinkingEnabled': (args) => rpc('/sessions/set-thinking-enabled', { sessionId: args?.[0], enabled: args?.[1] }),
    'maker.listDesktopCommands': () => ({ success: true, commands: STATIC.emptyList }),
    'maker.claimLegacyModelVisibilityOwner': () => ({
      ...ownerStamp(),
      canWriteOwnerScoped: Boolean(boot.auth?.ownerId) && Number.isSafeInteger(boot.auth.ownerGeneration)
        && boot.auth.ownerGeneration >= 0,
      claimed: false,
      claimedByOtherOwner: false,
      canInitialize: false,
      profileOrigin: 'existing',
    }),
    'maker.syncModelVisibility': () => undefined,
    'ghosts.listPickerModels': () => STATIC.emptyList,
    'maker.memoryGetSettings': () => readSetting('memory'),
    'maker.memoryGetSettingsState': () => readSetting('memory'),
    'maker.memoryEntries.scopes': () => readSetting('memoryScopes'),
    'maker.memoryEntries.list': ([scope, query]) => readSetting('memoryList', scope, query),
    'maker.memoryEntries.read': ([scope, name]) => readSetting('memoryEntry', scope, name),
    'maker.codexCompactionGet': () => readSetting('codexCompaction'),
    'maker.listPiPackages': () => readSetting('piPackages'),
    'maker.listMcpDuplicates': () => readSetting('duplicates'),
    'maker.listProviderPresets': () => readSetting('providerPresets'),
    'maker.subagentModelSettingsGet': () => readSetting('subagents'),
    'maker.auxiliaryModelSettingsGet': () => readSetting('auxiliary'),
    'maker.auxiliaryModelHealthGet': () => readSetting('auxiliaryHealth'),
    'maker.auxiliaryModelRouteHealthGet': () => readSetting('auxiliaryRoute'),
    'terminal.getDefaultShellPref': () => rpc('/terminal/get-default-shell-pref', { owner: ownerStamp() }),
    'terminal.listAvailableShells': () => rpc('/terminal/list-available-shells', { owner: ownerStamp() }),
    'webSettings.catalog': ([kind, query, cursor]) => {
      if (!['installed', 'plugins', 'skills', 'localSkills'].includes(kind)) throw new TypeError('Unknown catalog');
      return readSetting(kind, query, cursor);
    },
    'maker.memoryGet': async ([agent]) => {
      const settings = await readSetting('memory');
      return { enabled: settings[agent === 'claude-code' ? 'claudeCode' : agent], source: 'host-runtime' };
    },
    'maker.memorySet': () => unsupported('maker.memorySet'),
    'maker.memoryReset': () => unsupported('maker.memoryReset'),
    'maker.makerMemorySetEnabled': () => unsupported('maker.makerMemorySetEnabled'),
    'maker.makerMemoryReset': () => unsupported('maker.makerMemoryReset'),
    'maker.memoryPreserveLegacyMakerDisabled': () => unsupported('maker.memoryPreserveLegacyMakerDisabled'),
    'voiceInput.getReadinessCached': () => STATIC.voiceNotReady,
    'voiceInput.getMicrophonePermissionCached': () => STATIC.voicePermissions.microphone,
    'voiceInput.getSystemPermissionsCached': () => STATIC.voicePermissions,
    'voiceInput.getSystemPermissions': () => STATIC.voicePermissions,
    'voiceInput.speakerFilter.getStatus': () => ({
      supported: false, enrolled: false, modelState: 'missing', downloadedBytes: 0, totalBytes: 0,
    }),
    'voiceInput.localAsr.getStatus': () => ({
      supported: false, modelState: 'missing', downloadedBytes: 0, totalBytes: 0,
    }),
    'voiceInput.getReadiness': () => STATIC.voiceNotReady,
    'voiceInput.getHistory': ([limit]) => voiceHistory(limit),
    'voiceInput.getHistoryForRefinement': () => voiceHistory(undefined, true),
    'voiceInput.getModelSelection': () => STATIC.voiceModelSelection,
    'voiceInput.onDataChanged': () => () => {},
    'accessibilitySupport.getSync': () => false,
    'ghosts.unreadSync': () => STATIC.ghostsUnread,
    'ghosts.recentUsageSync': () => STATIC.ghostRecentUsage,
    'ghosts.noteSessionFocused': () => undefined,
    'ghosts.markUsed': () => undefined,
    'voiceInput.cancel': () => undefined,
    'rightSidebarWindow.setContext': () => undefined,
    'notificationSetDesktopEnabled': () => undefined,
    'takePendingDeepLink': () => null,
    'safeStorageRead': () => null,
    'providerGroup.command': (args) => {
      const action = args?.[0]?.action ?? '';
      if (action === 'list') return STATIC.emptyRecord;
      if (action === 'candidates') return STATIC.emptyList;
      if (action === 'session-group') return null;
      const error = new Error(`provider groups are not available on cindy-host yet (${action})`);
      error.code = 'HOST_CHANNEL_UNSUPPORTED';
      return Promise.reject(error);
    },
    'maker.listBotGroups': () => STATIC.botGroupsEmpty,
    'maker.botGroupOutbox': () => STATIC.emptyList,
    'maker.schedule.listSidebarIndexRuns': () => STATIC.emptyList,
    'deviceLink.getState': readDeviceState,
    'deviceLink.setEnabled': ([enabled]) => {
      if (typeof enabled !== 'boolean') return Promise.reject(new TypeError('Expected a boolean'));
      deviceRead = undefined;
      return requestDeviceState({ enabled });
    },
    'deviceLink.setRemoteTerminalEnabled': ([remoteTerminalEnabled]) => {
      if (typeof remoteTerminalEnabled !== 'boolean') return Promise.reject(new TypeError('Expected a boolean'));
      deviceRead = undefined;
      return requestDeviceState({ remoteTerminalEnabled });
    },
    'deviceLink.listDevices': listWebDevices,
    'deviceLink.renameDevice': ([deviceId, name]) => {
      selfRead = undefined;
      return requestSelfDevice({ deviceId, name });
    },
    'deviceLink.getPeerLinks': () => STATIC.deviceLinkPeerLinks,
    'deviceLink.mirrorCache.getSessionList': () => STATIC.emptyList,
    'deviceLink.mirrorCache.putSessionList': () => undefined,
    'localDb.sessions.setPinnedCardSummaries': () => undefined,
    'localDb.bots.workbench.followScopes': () => STATIC.emptyList,
    'sharedTask.account': () => STATIC.emptyList,
    'sharedTask.host': () => null,
    'companionImport.sources': () => STATIC.emptyList,
    'localDb.sessionImport.scan': () => ({
      candidates: STATIC.emptyList,
      hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 },
      sources: STATIC.emptyList,
      sourceErrors: STATIC.emptyList,
      scannedAt: Date.now(),
    }),
    'localDb.sessionImport.start': () => unsupported('localDb.sessionImport.start'),
    'localDb.sessionImport.status': () => null,
    'localDb.sessionImport.cancel': () => null,
    'localDb.sessionImport.relocate': () => null,
    'maker.gitSafetyGet': () => STATIC.gitSafetyOff,
    'maker.gitSafetySet': () => unsupported('maker.gitSafetySet'),
    'localDb.ensureReady': () => ({ ready: true }),
    'authEnterLocal': () => unsupported('authEnterLocal'),
    'authExitLocal': () => routes['authInitialize'](),
    'openExternal': ([url]) => {
      if (!/^https:\/\/cindy\.(?:cn|app)\/(?:terms|privacy)$/.test(url)
        && url !== 'https://open.feishu.cn/app' && url !== 'https://open.larksuite.com/app'
        && url !== 'https://share.cindy.com.cn/g/cindy' && url !== 'https://share.cindy.app/g/cindy'
        && url !== 'https://x.com/making_cindy' && url !== 'https://xhslink.com/m/XmfveHjLlL'
        && !feishuRegistration.canOpen(url)) return unsupported('openExternal');
      window.open(url, '_blank', 'noopener,noreferrer');
      return { success: true };
    },
    'authGetLoginState': browserLoginState,
    'authDispatchLoginAction': ([action]) => dispatchBrowserLogin(action),
    'authGetCaptchaChallengeUrl': () => requestHost(loginPath + 'captcha', {}),
    'authInitialize': initializeAuth,
    'authRefresh': () => hostChannels['auth.refresh'](),
    'checkEnvironment': () => {
      const harness = window.__cindyBoot?.harness ?? {};
      const optional = window.__cindyBoot?.optionalAgents === true;
      const missing = () => optional ? { status: 'skipped' } : { status: 'failed', error: 'not installed' };
      const entry = (ready) => (ready ? { status: 'passed' } : missing());
      const allPassed = optional || Boolean(harness['claude-code'] || harness.codex || harness.pi);
      return {
        claudeCode: entry(harness['claude-code']),
        codex: entry(harness.codex),
        pi: harness.pi ? { status: 'passed' } : { status: 'skipped' },
        ripgrep: harness.ripgrep ? { status: 'passed' } : { status: 'skipped' },
        allPassed,
        platform: window.__cindyBoot?.platform ?? navigator.platform,
      };
    },
    'localThemes.listSync': () => STATIC.localThemes,
    'authHasPersistedSessionHintSync': () => Boolean(boot.auth?.user),
    'authGetOrgSplashSync': () => null,
    'appearanceSettings.getSync': () => settingsMirror.appearance,
    'appearanceSettings.get': () => Promise.resolve({ value: settingsMirror.appearance, overrides: {} }),
    'appearanceSettings.setPatch': async (args) => {
      settingsMirror.appearance = await hostChannels['appearanceSettings.setPatch'](args);
      emit('appearanceSettings.onChanged', settingsMirror.appearance);
      return settingsMirror.appearance;
    },
    'appearanceSettings.reset': async () => {
      settingsMirror.appearance = await hostChannels['appearanceSettings.reset']();
      emit('appearanceSettings.onChanged', settingsMirror.appearance);
      return settingsMirror.appearance;
    },
    'getAnalyticsSettings': () => ({
      ...settingsMirror.analytics,
      allowed:
        settingsMirror.analytics?.privacyConsentAccepted === true &&
        settingsMirror.analytics?.analyticsEnabled === true,
      analyticsEnabledCustomized: false,
    }),
    'voiceInput.setGlobalShortcut': () => ({ ok: false }),
    'worktreeListAll': () => STATIC.emptyList,
    'localDb.bots.list': () => STATIC.emptyList,
    'localDb.bots.getModelChainSettings': () => ({ chain: [] }),
    'maker.silentEncryptedRetryGet': () => ({ enabled: true }),
    'maker.chatEmbeddingGet': () => ({ enabled: false }),
    'maker.lspModeGet': () => ({ enabled: false }),
    'rsbBrowserBridge.snapshot': () => ({ tabs: [], activeTabId: null }),
    'localDb.maintenance.getStartupProgress': () => null,
    'localDb.migration.getStartupProgress': () => null,
    'legacyMigration.getState': () => ({ status: 'none' }),
    'getUpdateStatus': () => ({ status: 'idle' }),
    'checkAppUpdate': () => ({ hasUpdate: false }),
    'modelFavoritesHost.ready': () => undefined,
    'modelFavoritesHost.changed': () => () => {},
    'gitContext.listAllPrRefs': () => [],
    'gitContext.getForSession': () => ({ workdir: null, head: null, source: null }),
    'gitContext.listPrRefs': () => [],
    'gitContext.findLinkedWorktree': () => null,
    'gitContext.watch': () => undefined,
    'gitContext.unwatch': () => undefined,
    'gitContext.onChanged': () => () => {},
    'layout.getStateSync': () => ({ layout: settingsMirror.layout }),
    'layout.set': async (args) => {
      const { layout } = await hostChannels['layout.set'](args);
      settingsMirror.layout = layout;
      emit('layout.onChanged', { layout });
      return { layout, persisted: true };
    },
    'layout.reset': async () => {
      const { layout } = await hostChannels['layout.reset']();
      settingsMirror.layout = layout;
      emit('layout.onChanged', { layout });
      return { layout, persisted: true };
    },
    'ghosts.listSync': () => ({ ghosts: ghostsCache ?? [] }),
    'ghosts.recommendationsSync': () => STATIC.ghostRecommendations,
    'sidebarSettings.loadSnapshot': () => ({
      ...ownerStamp(),
      pinnedOrderIsAuthoritative: true,
      pinnedOrder: pinnedOrder(),
      hiddenProjectKeys: Array.from(settingsMirror.sidebar.hiddenProjectKeys ?? []),
      hiddenMainViewGhostIds: Array.from(settingsMirror.sidebar.hiddenMainViewGhostIds ?? []),
    }),
    'sidebarSettings.mutatePinnedOrder': async (args) => {
      requireOwner();
      const saved = await saveSidebar({ op: 'pinnedOrder', mutation: args?.[0] ?? {} });
      const order = Array.from(saved.pinnedOrder ?? []);
      emit('sidebarSettings.onPinnedOrderChanged', order, ownerStamp());
      return order;
    },
    'sidebarSettings.setProjectHidden': async (args) => {
      requireOwner();
      const projectKey = typeof args?.[0] === 'string' ? args[0] : '';
      const hidden = args?.[1] === true;
      if (!projectKey) return false;
      const saved = await saveSidebar({ op: 'projectHidden', projectKey, hidden });
      emit('sidebarSettings.onHiddenProjectKeysChanged', Array.from(saved.hiddenProjectKeys ?? []), ownerStamp());
      return hidden;
    },
    'sidebarSettings.setMainViewHidden': async (args) => {
      requireOwner();
      const ghostId = typeof args?.[0] === 'string' ? args[0] : '';
      const hidden = args?.[1] === true;
      if (!ghostId) return Array.from(settingsMirror.sidebar.hiddenMainViewGhostIds ?? []);
      const saved = await saveSidebar({ op: 'mainViewHidden', ghostId, hidden });
      const ids = Array.from(saved.hiddenMainViewGhostIds ?? []);
      emit('sidebarSettings.onHiddenMainViewGhostIdsChanged', ids, ownerStamp());
      return ids;
    },
    'appShortcuts.getState': () => settingsMirror.appShortcuts,
    'appShortcuts.setOverride': async (args) => {
      settingsMirror.appShortcuts = await rpc('/settings/shortcuts/set', { op: 'set', id: args?.[0], combo: args?.[1] ?? null });
      emit('appShortcuts.onChanged', settingsMirror.appShortcuts);
      return { overrides: settingsMirror.appShortcuts.overrides ?? {} };
    },
    'appShortcuts.clearOverride': async (args) => {
      settingsMirror.appShortcuts = await rpc('/settings/shortcuts/set', { op: 'clear', id: args?.[0] });
      emit('appShortcuts.onChanged', settingsMirror.appShortcuts);
      return { overrides: settingsMirror.appShortcuts.overrides ?? {} };
    },
    'appShortcuts.resetAll': async () => {
      settingsMirror.appShortcuts = await rpc('/settings/shortcuts/set', { op: 'reset' });
      emit('appShortcuts.onChanged', settingsMirror.appShortcuts);
      return { overrides: {} };
    },
    'sidebarSettings.claimLegacyRendererOwner': () => STATIC.claimDenied,
    'setUpdateRelaunchTheme': () => undefined,
    'theme.applyVibrancy': () => undefined,
    'syncWorkerCreationPrefs': () => undefined,
    'syncDesktopCcPrefs': () => undefined,
    'syncNewMakerDraft': () => undefined,
    'syncProviderModelMemory': () => undefined,
    'setClassicalReplyStyle': () => undefined,
    'setApplicationMenuLocale': () => undefined,
    'localDb.sessions.delete': (args) => rpc('/sessions/delete', { sessionId: args?.[0] }),
    'localDb.sessions.messages': async (args) => rpc('/sessions/messages', args),
    'localDb.rightSidebarTabs.list': () => STATIC.rightSidebarTabs,
    'localDb.messages.workDetails': (args) => rpc('/messages/work-details', { sessionId: args?.[0], ref: args?.[1], after: args?.[2]?.after ?? null }),
    'voiceConversation.publishCallStatus': () => undefined,
    'voiceConversation.callStatus': () => null,
    'voiceInput.prewarm': () => undefined,
    'voiceInput.consumeShortcutRecoveryFailure': () => ({ failed: false }),
    'maker.schedule.list': () => STATIC.emptyList,
    'maker.schedule.getRuntimeState': () => ({ state: 'idle', activeRunCount: 0 }),
    'maker.browser.status': () => ({ running: false, available: false }),
    'browserBackend.getState': () => ({ mode: 'none', backend: 'none' }),
    'browserBackend.getHealth': () => ({ ready: false }),
    'browserBackend.setKind': () => unsupported('browserBackend.setKind'),
    'browserBackend.setUseRealProfile': () => unsupported('browserBackend.setUseRealProfile'),
    'browserBackend.recover': () => unsupported('browserBackend.recover'),
    'browserBackend.probeSourceRead': () => ({ ok: false }),
    'maker.computer.status': () => ({ available: false, running: false, error: null, permissions: {} }),
    'maker.computer.restart': () => undefined,
    'maker.computer.checkUpdate': () => ({ updateAvailable: false }),
    'maker.computer.installDriver': () => ({ ok: false }),
    'maker.computer.updateDriver': () => ({ ok: false }),
    'maker.computer.cancelPermissionGrant': () => undefined,
    'maker.computer.grantPermissions': () => ({ ok: false }),
    'maker.android.getConfig': () => ({
      value: { defaultDeviceSerial: null, adbPathOverride: null },
      defaults: { defaultDeviceSerial: null, adbPathOverride: null },
      isCustomized: false,
      customizedKeys: [],
    }),
    'maker.android.setDefaultDevice': () => unsupported('maker.android.setDefaultDevice'),
    'maker.android.setAdbPath': () => unsupported('maker.android.setAdbPath'),
    'maker.android.prepareAdb': () => ({
      supported: true,
      ready: false,
      platform: window.__cindyBoot?.platform ?? navigator.platform,
      path: null,
      source: null,
    }),
    'maker.android.status': () => ({
      adb_available: false,
      devices: [],
      default_device: null,
      active_device: null,
      configured: false,
      running: false,
    }),
    'maker.plugins.getState': () => ({ activePlugins: [], effectiveEnabled: false }),
    'maker.plugins.list': () => STATIC.emptyList,
    'maker.plugins.setEnabled': () => unsupported('maker.plugins.setEnabled'),
    'maker.plugins.setProjectEnabled': () => unsupported('maker.plugins.setProjectEnabled'),
    'maker.plugins.clearEnabled': () => unsupported('maker.plugins.clearEnabled'),
    'maker.plugins.clearProjectEnabled': () => unsupported('maker.plugins.clearProjectEnabled'),
    'billing.getBalance': () => readBilling('balance'),
    'billing.getCreditUsage': () => readBilling('usage'),
    'billing.getCatalog': () => readBilling('catalog'),
    'billing.getCurrentSubscription': () => readBilling('subscription'),
    'authListAccounts': () => accountSwitcherSnapshot(),
    'authSyncAccounts': () => accountSwitcherSnapshot(),
    'authSwitchAccount': () => unsupported('authSwitchAccount'),
    'authBeginAddAccount': () => ({ success: false, code: 'NOT_SUPPORTED', state: null }),
    'authCancelAddAccount': () => undefined,
    'authLogout': async () => { const result = await hostChannels['auth.logout'](); location.replace('/connect'); return result; },
    'authGetAccountDeletionAvailability': () => ({ success: true, value: { available: false, reason: 'not_supported' } }),
    'authRequestAccountDeletionChallenge': () => ({ success: false, code: 'NOT_SUPPORTED' }),
    'authConfirmAccountDeletion': () => ({ success: false, code: 'NOT_SUPPORTED' }),
    'authGetAccountDeletionStatus': () => ({ success: true, value: { status: 'none' } }),
    'authClearAccountDeletionReceipt': () => undefined,
    'authConsumeAccountDeletionRestoredNotice': () => false,
    'profileGetState': () => {
      const user = window.__cindyBoot?.auth?.user;
      return {
        name: user?.name ?? 'Cindy',
        avatarUrl: user?.avatar ?? null,
      };
    },
    'profileChooseAvatar': () => ({ canceled: true }),
    'profileUpdate': () => unsupported('profileUpdate'),
    'windowBehavior.getLinuxCloseBehavior': () => 'minimize',
    'sidebarSettings.getProjectOrder': () => STATIC.emptyList,
    'workLouderCodex.publishTasks': () => undefined,
    'notificationClearSessionAttention': () => undefined,
    'notificationMarkSessionAttention': () => undefined,
    'notificationShowSessionEvent': () => undefined,
    'maker.autoTitle': (args) => rpc('/sessions/auto-title', args?.[0] ?? {}),
    'notificationSetAppAttentionCount': () => undefined,
    'menubarSetDeviceIconPrefs': () => undefined,
    'localDb.orcaWorkflows.getCollaborationSettings': () => ({ enabled: false }),
    'maker.agentResourceSettingsGet': () => ({ maxProcesses: 4, memoryLimitMb: 4096 }),
    'remoteSsh.list': () => STATIC.remoteSshHosts,
    'remoteSsh.ccMgrListPendingUpgrades': () => STATIC.emptyList,
    'localDb.databaseSizeWarning.getSettings': () => readStorage('warning'),
    'localDb.databaseSizeWarning.getStatus': () => readStorage('database'),
    'localDb.databaseSizeWarning.measure': () => readStorage('database'),
    'localThemes.list': () => [],
    'workLouderCodex.getState': () => ({ available: false, connected: false, tasks: [] }),
    'workLouderCodex.probe': () => ({ available: false, connected: false }),
    'workLouderCodex.setEnabled': () => unsupported('workLouderCodex.setEnabled'),
    'xboxGamepad.getState': () => ({ available: false, connected: false }),
    'xboxGamepad.probe': () => ({ available: false, connected: false }),
    'xboxGamepad.setEnabled': () => unsupported('xboxGamepad.setEnabled'),
    'selfHostedRelay.command': () => ({ ok: false, unsupported: true }),
    'buddyWorkspace.get': () => readStorage('buddy'),
    'taskExportDirectory.get': () => readStorage('exports'),
    'dialogueWorkspace.get': () => readStorage('dialogue'),
    'dialogueWorkspace.set': () => unsupported('dialogueWorkspace.set'),
    'projectsRoot.get': () => readStorage('projects'),
    'projectsRoot.set': () => unsupported('projectsRoot.set'),
    'worktreeRecycle.list': () => [],
    'worktreeRecycle.clean': () => unsupported('worktreeRecycle.clean'),
    'worktreeRecycle.restore': () => unsupported('worktreeRecycle.restore'),
    'getAutoUpdateSettings': () => ({ autoUpdate: false, channel: 'stable' }),
    'setAutoUpdateSettings': () => unsupported('setAutoUpdateSettings'),
    'ccSetDebugNet': () => undefined,
    'getLogUploadSettings': () => ({ enabled: false }),
    'setLogUploadSettings': () => unsupported('setLogUploadSettings'),
    'worktreeRecycle.empty': () => unsupported('worktreeRecycle.empty'),
    'remoteSsh.listHosts': () => [],
    'localDb.maintenance.getLastResult': () => null,
    'localDb.maintenance.chooseBackupDirectory': () => unsupported('localDb.maintenance.chooseBackupDirectory'),
    'localDb.maintenance.scan': () => unsupported('localDb.maintenance.scan'),
    'localDb.maintenance.schedule': () => unsupported('localDb.maintenance.schedule'),
    'localDb.maintenance.openLastBackupDirectory': () => unsupported('localDb.maintenance.openLastBackupDirectory'),
    'cindyMediaStorage.stats': () => readStorage('media'),
    'cindyMediaStorage.scan': () => unsupported('cindyMediaStorage.scan'),
    'cindyMediaStorage.cleanup': () => unsupported('cindyMediaStorage.cleanup'),
    'cindyMediaStorage.reconcile': () => unsupported('cindyMediaStorage.reconcile'),
    'cindyMediaStorage.openLegacyImagesDir': () => unsupported('cindyMediaStorage.openLegacyImagesDir'),
    'cindyMediaStorage.clearLegacyImagesDir': () => unsupported('cindyMediaStorage.clearLegacyImagesDir'),
    'cindyMediaStorage.openChatAttachmentsDir': () => unsupported('cindyMediaStorage.openChatAttachmentsDir'),
    'cindyMediaStorage.clearChatAttachmentsDir': () => unsupported('cindyMediaStorage.clearChatAttachmentsDir'),
    'getUpdateChannelSettings': () => ({ channel: 'stable', autoUpdate: false }),
    'maker.chatDisplayCache': () => STATIC.emptyRecord,
    'agentIsland.setCompanionChats': () => undefined,
    'agentIsland.setRemoteSessions': () => undefined,
    'agentIsland.setVisibleSession': () => undefined,
    'pluginContributions.reviewUpdates': () => STATIC.emptyList,
    'pluginMarket.snapshot': () => STATIC.pluginMarketSnapshot,
    'ghosts.workdirPrefsSync': () => STATIC.workdirPrefs,
    'ghosts.workdirPrefs': () => STATIC.workdirPrefs,
    'worktreeRestoreStatus': () => ({}),
    'feishuBot.getState': feishuRegistration.state,
    'feishuBot.save': () => unsupported('feishuBot.save'),
    'feishuBot.clear': () => unsupported('feishuBot.clear'),
    'feishuBot.reconnect': () => unsupported('feishuBot.reconnect'),
    'feishuBot.setLifecycleAnnouncement': () => unsupported('feishuBot.setLifecycleAnnouncement'),
    'feishuBot.registrationBegin': feishuRegistration.begin,
    'feishuBot.registrationCancel': feishuRegistration.cancel,
    'dingtalkBot.getState': () => ({ appKey: null, hasSecret: false, ownerUserId: null, status: { kind: 'idle' } }),
    'dingtalkBot.save': () => unsupported('dingtalkBot.save'),
    'dingtalkBot.reconnect': () => unsupported('dingtalkBot.reconnect'),
    'dingtalkBot.clear': () => unsupported('dingtalkBot.clear'),
    'discordBot.getStatus': () => ({ status: { kind: 'idle' }, ownerUserId: '', lifecycleAnnouncement: true }),
    'discordBot.setConfig': () => unsupported('discordBot.setConfig'),
    'discordBot.reconnect': () => unsupported('discordBot.reconnect'),
    'discordBot.disconnect': () => unsupported('discordBot.disconnect'),
    'discordBot.setLifecycleAnnouncement': () => unsupported('discordBot.setLifecycleAnnouncement'),
    'discordBot.listChannels': () => ({ status: { kind: 'idle' }, guilds: [] }),
    'discordBot.getChannelAccess': () => ({ channels: [] }),
    'discordBot.setChannelAccess': () => unsupported('discordBot.setChannelAccess'),
    'telegramBot.getStatus': () => ({ status: { kind: 'idle' }, ownerUserId: '', botUsername: null }),
    'telegramBot.setConfig': () => unsupported('telegramBot.setConfig'),
    'telegramBot.disconnect': () => unsupported('telegramBot.disconnect'),
    'telegramBot.setOnline': () => unsupported('telegramBot.setOnline'),
    'wecomBot.getStatus': () => ({ status: { kind: 'idle' }, botId: '', ownerUserId: '' }),
    'wecomBot.setConfig': () => unsupported('wecomBot.setConfig'),
    'wecomBot.reconnect': () => unsupported('wecomBot.reconnect'),
    'wecomBot.disconnect': () => unsupported('wecomBot.disconnect'),
    'wechatBot.getState': () => ({ status: 'idle', botAccount: null, loginQrCode: null }),
    'wechatBot.getChannelSettings': () => ({ defaultAgentKind: 'claude-code', defaultModel: '', defaultWorkingDir: null, companionBotId: null }),
    'wechatBot.authorize': () => ({ success: false }),
    'wechatBot.cancelAuthorization': () => undefined,
    'wechatBot.unbind': () => unsupported('wechatBot.unbind'),
    'wechatBot.chooseWorkingDirectory': () => undefined,
    'wechatBot.resetWorkingDirectory': () => unsupported('wechatBot.resetWorkingDirectory'),
    'wechatBot.setCompanion': () => unsupported('wechatBot.setCompanion'),
    'maker.imDefaultSettingsGet': () => ({
      agentKind: 'claude-code',
      agents: {
        'claude-code': { model: '' },
        'codex': { model: '' },
        'pi': { model: '' },
      },
    }),
    'maker.imDefaultSettingsSet': () => unsupported('maker.imDefaultSettingsSet'),
    'wecomGroupNotification.getState': () => ({ enabled: false }),
    'maker.projectAutomation.listPendingImports': () => STATIC.emptyList,
    'appearanceSettings.ensureWallpaperImage': () => null,
    'appReadyForBot': () => true,
    'sidebarTabWindow.getState': () => ({ visible: false }),
    'rightSidebarWindow.getState': () => ({ visible: false }),
    'performanceTrace.command': () => ({ phase: 'idle', startedAt: null, reportId: null, uploaded: false, partial: false, durationMs: 0 }),
    'maker.listSessionBackgroundActivity': () => STATIC.emptyList,
    'getCindyMakeState': () => ({ active: false }),
    'ghosts.uiPrompts': () => STATIC.emptyList,
    'ghosts.takePendingInstall': () => ({ filePath: null }),
    'fetchReleaseNotes': () => ({
      version: appVersion,
      date: '2026-11-06',
      contributors: ['Cindy Team'],
      topics: [{
        title: 'Cindy Host Web',
        text: '通过 Web 界面远程控制 Cindy 智能体服务。',
        contributors: ['Cindy Team'],
      }],
    }),
    'fetchReleaseNotesIndex': () => [appVersion],
    'pluginMarket.consumeRemovalNotice': () => null,
    'regionScreenshotCompose.take': () => null,
    'binding.listAttached': () => STATIC.emptyList,
    'maker.getCompanionCloudState': () => STATIC.companionCloud,
    'ghosts.legacyRecoveryStatus': () => ({ inProgress: false }),
    'maker.requestProviderModelsAutoRefresh': () => undefined,
    'maker.scanLocalCli': () => STATIC.localCliDetections,
    'maker.llamaCppStatus': () => STATIC.llamaCppStatus,
    'maker.localModelStatus': () => STATIC.localModelStatus,
    'maker.prewarmSession': () => undefined,
    'maker.piKernel.getState': () => STATIC.piKernelState,
    'maker.piKernel.install': () => unsupported('maker.piKernel.install'),
    'maker.agent.getBinaryVersion': ([kind]) => readSetting('version', kind),
    'maker.getGoalStatus': () => null,
    'maker.setGoal': () => unsupported('maker.setGoal'),
    'maker.clearGoal': () => unsupported('maker.clearGoal'),
    'maker.pauseGoal': () => unsupported('maker.pauseGoal'),
    'maker.resumeGoal': () => unsupported('maker.resumeGoal'),
    'maker.listCustomMcpServers': () => ({ servers: STATIC.emptyList }),
    'maker.createCustomMcpServer': () => unsupported('maker.createCustomMcpServer'),
    'maker.updateCustomMcpServer': () => unsupported('maker.updateCustomMcpServer'),
    'maker.deleteCustomMcpServer': () => unsupported('maker.deleteCustomMcpServer'),
    'maker.refreshCustomMcpCodex': () => unsupported('maker.refreshCustomMcpCodex'),
    'prepareHarnessUpdate': () => unsupported('prepareHarnessUpdate'),
    'anyActivityBlockingRelaunch': () => false,
    'relaunchForHarnessUpdate': () => unsupported('relaunchForHarnessUpdate'),
    'maker.updateGoal': () => unsupported('maker.updateGoal'),
    'localAgent.developerConnection': () => ({ state: 'stopped' }),
    'localAgent.connections': () => STATIC.emptyList,
    'localAgent.answerConfirmation': () => unsupported('localAgent.answerConfirmation'),
    'localAgent.setCreateVisibleSessions': () => unsupported('localAgent.setCreateVisibleSessions'),
    'localAgent.revoke': () => unsupported('localAgent.revoke'),
    'remoteDesktop.state': () => ({ enabled: false, active: null, overlay: false, permissionGuide: false, windowsSupport: 'unavailable' }),
    'remoteDesktop.permissions': () => ({ screen: 'granted', accessibility: 'granted', inputMonitoring: 'granted' }),
    'remoteDesktop.openPermission': () => undefined,
    'remoteDesktop.dismissPermissionGuide': () => undefined,
    'remoteDesktop.enable': () => unsupported('remoteDesktop.enable'),
    'remoteDesktop.windowsSupport': () => undefined,
    'remoteDesktop.stop': () => unsupported('remoteDesktop.stop'),
    'maker.usage.getHistory': () => ({
      ...STATIC.usageHistory,
      todayKey: new Date().toISOString().slice(0, 10),
    }),
    'maker.usage.getToday': () => null,
    'maker.usage.getAccount': () => null,
    'maker.usage.getCodexRateLimits': () => ({ available: false }),
    'maker.usage.getClaudeSubscription': () => null,
    'maker.usage.getXaiSubscription': () => null,
    'maker.getSessionAgentSwitchIntent': (args) => (
      rpc('/sessions/agent-switch-intent', { sessionId: args?.[0] })
    ),
    'maker.getSessionContextWindowBounds': () => null,
    'maker.getModelContextLimit': () => null,
    'maker.getSessionTurnActive': () => ({ active: false }),
    'maker.listSessionBackgroundTasks': () => [],
    'maker.getSessionBackgroundActivity': () => null,
    'maker.listSideChats': () => [],
    'binding.resolveSession': () => null,
    'resolvePathBatch': () => [],
    'maker.claudeOAuthStatus': () => ({ connected: false }),
    'maker.claudeSessionRouteGet': () => null,
    'learn.listRuns': () => [],
  };

  const SYNC_CHANNEL = /(Sync$|getSync$|listSync$|getDataSnapshot$)/;
  const SYNC_CHANNELS = {
    'getFilePath': true,
    'workerPrefsOwnerScopeKey': true,
    'sidebarSettings.loadSnapshot': true,
    'layout.getStateSync': true,
    'appearanceSettings.getSync': true,
    'appShortcuts.getState': true,
    'voiceInput.getReadinessCached': true,
    'voiceInput.getMicrophonePermissionCached': true,
    'voiceInput.getHistory': true,
    'voiceInput.getHistoryForRefinement': true,
    'voiceInput.getSystemPermissionsCached': true,
  };

  function unsupported(path) {
    (window.__cindyRpcFailures ??= []).push({ path, error: 'unsupported' });
    if (window.__cindyRpcFailures.length > 200) window.__cindyRpcFailures.shift();
    if (path === 'previewManualLogUpload' || path === 'remoteSsh.listLocalKeys'
      || path.startsWith('billing.') || path.startsWith('cindyMediaStorage.') || path.startsWith('localDb.maintenance.')) {
      return Promise.reject(unsupportedHostChannel(path));
    }
    const method = path.split('.').at(-1);
    if (/^(list|get|load|read|fetch|find|search|scan|query|check|status|state|preview|connections|hosts|devices|models|items|tabs|providers|records)/i.test(method)) {
      if (/(list|all|items|rows|history|notes|channels|devices|tasks|runs|sessions|plugins|commands|skills|refs|scopes|candidates|prompts|updates|shares|connections|hosts|tabs|records)/i.test(path)) {
        return Promise.resolve([]);
      }
      if (/(status|state|config|settings|info)/i.test(path)) {
        return Promise.resolve({});
      }
      return Promise.resolve(null);
    }
    return Promise.reject(unsupportedHostChannel(path));
  }

  const appVersion = window.__cindyBoot?.appVersion ?? '0.1.124';
  const SYNC_VALUES = {
    platform: window.__cindyBoot?.platform ?? navigator.platform,
    windowBackdropMaterial: 'none',
    appVersion,
    isPackaged: true,
    locale: window.__cindyBoot?.locale ?? navigator.language,
  };

  let eventConnection = null;
  const signedInRealm = (state) => (state?.authenticated === true ? state.realm ?? null : null);
  let connectionState = { status: 'connecting', connection: 0, recovery: 0 };
  function ensureEventStream() {
    if (eventConnection || boot.webLogin) return;
    eventConnection = startHostEventStream({
      confirmations: true,
      open: async (query, signal) => {
        const open = () => fetch(`/events${query}`, { credentials: 'same-origin', signal });
        const response = await open();
        if (response.status !== 401 || !boot.rememberBrowser) return response;
        const restored = await connectBrowser({ remember: true, signal }).catch(() => false);
        return restored ? open() : response;
      },
      beforeEvents: async (signal) => {
        const auth = await requestHost('/api/auth/state', null, 'POST', signal);
        if (signal.aborted) return;
        applyHostAuth(auth);
        emit('onAuthStateChange', auth);
      },
      onState: (state) => {
        connectionState = state;
        emit('hostConnection.onStateChanged', state);
      },
      onEvent: (parsed) => {
        (window.__hostEvents ??= []).push(parsed);
        if (window.__hostEvents.length > 200) window.__hostEvents.shift();
        if (parsed.type === 'auth_changed') {
          applyHostAuth(parsed);
          emit('onAuthStateChange', parsed);
        } else if (parsed.type === 'interaction_request') {
          emit('maker.onInteractionRequest', { sessionId: parsed.sessionId, request: parsed.request });
        } else if (parsed.type === 'interaction_dismissed') {
          emit('maker.onInteractionDismissed', {
            sessionId: parsed.sessionId,
            requestId: parsed.requestId,
            reason: parsed.reason,
          });
        } else if (parsed.type === 'plugin_push') {
          const subscriber = {
            'ghosts:changed': 'ghosts.onChanged',
            'ghosts:runtime-changed': 'ghosts.onRuntimeChanged',
            'ghosts:card-updated': 'ghosts.onCardUpdated',
            'ghosts:notify': 'ghosts.onNotify',
            'ghosts:user-message-blocked': 'ghosts.onUserMessageBlocked',
            'ghosts:user-message-rewritten': 'ghosts.onUserMessageRewritten',
            'ghosts:hook-fused': 'ghosts.onHookFused',
            'ghosts:confirm-request': 'ghosts.onConfirmRequest',
            'ghosts:confirm-dismissed': 'ghosts.onConfirmDismissed',
            'ghosts:install-consent:request': 'ghosts.onInstallConsentRequest',
            'ghosts:install-consent:dismissed': 'ghosts.onInstallConsentDismissed',
            'maker:auth:state-changed': 'maker.auth.onStateChanged',
            'maker:auth:login-progress': 'maker.auth.onLoginProgress',
            'model-access:status-change': 'modelAccess.onStatusChange',
            'maker:codex-runtime-route-changed': 'maker.onCodexRuntimeRouteChanged',
            'maker:session-credential-switch-applied': 'maker.onSessionCredentialSwitchApplied',
            'maker:session-credential-switch-failed': 'maker.onSessionCredentialSwitchFailed',
            'maker:draft-pref:apply': 'onMakerDraftPrefApply',
            'local-db:recent-workdirs:changed': 'localDb.recentWorkdirs.onChanged',
          }[parsed.channel];
          if (subscriber) emit(subscriber, parsed.payload);
        } else if (parsed.type === 'settings_changed') {
          if (parsed.domain === 'appearance') {
            settingsMirror.appearance = parsed.value;
            emit('appearanceSettings.onChanged', parsed.value);
          } else if (parsed.domain === 'layout') {
            settingsMirror.layout = parsed.value;
            emit('layout.onChanged', { layout: parsed.value });
          } else if (parsed.domain === 'shortcuts') {
            settingsMirror.appShortcuts = parsed.value;
            emit('appShortcuts.onChanged', parsed.value);
          } else if (parsed.domain === 'sidebar') {
            settingsMirror.sidebar = parsed.value;
            syncSnapshots.delete('sidebarSettings.loadSnapshot\u0000[]');
            if (Array.isArray(parsed.value?.pinnedOrder)) {
              emit('sidebarSettings.onPinnedOrderChanged', parsed.value.pinnedOrder, ownerStamp());
            }
            if (Array.isArray(parsed.value?.hiddenProjectKeys)) {
              emit('sidebarSettings.onHiddenProjectKeysChanged', parsed.value.hiddenProjectKeys, ownerStamp());
            }
          }
        } else if (parsed.type === 'appearance_changed') {
          settingsMirror.appearance = parsed.appearance;
          emit('appearanceSettings.onChanged', parsed.appearance);
        } else if (parsed.type === 'task_tags_changed') {
          emit('localDb.taskTags.onChanged', parsed.payload, parsed.ownerStamp);
        } else if (parsed.type === 'session_changed') {
          if (parsed.action === 'create') {
            emit('localDb.sessions.onCreated', parsed.session);
          } else if (parsed.action === 'update' || parsed.patch) {
            emit('localDb.sessions.onPatched', { sessionId: parsed.sessionId, patch: parsed.patch });
          } else if (parsed.action === 'discard_provisional' || parsed.status === 'deleted') {
            emit('localDb.sessions.onPatched', { sessionId: parsed.sessionId, patch: { status: 'deleted' } });
          } else if (parsed.status) {
            emit('localDb.sessions.onPatched', { sessionId: parsed.sessionId, patch: { status: parsed.status } });
          }
        } else if (parsed.type === 'message_created') {
          emit('localDb.messages.onCreated', { sessionId: parsed.sessionId, message: parsed.message });
        } else if (parsed.type === 'message_deleted') {
          emit('localDb.messages.onDeleted', parsed);
        } else if (parsed.type === 'error_persisted') {
          emit('localDb.messages.onErrorPersisted', { sessionId: parsed.sessionId, persistId: parsed.persistId });
        } else if (parsed.type === 'subagent_runs_changed') {
          emit('localDb.subagentRuns.onChanged', parsed);
        } else if (parsed.type === 'input_projection') {
          emit('maker.onInputProjection', parsed.projection);
        } else if (parsed.type === 'input_receipt') {
          return;
        } else if (parsed.type === 'project_aliases_changed') {
          emit('localDb.projectAliases.onChanged');
        } else {
          const event = parsed.event ?? {
            type: parsed.type,
            data: parsed.data,
            source: parsed.source,
            agentMeta: parsed.agentMeta,
            turnContinuationId: parsed.turnContinuationId,
            turnScope: parsed.turnScope,
            turnOrigin: parsed.turnOrigin,
          };
          emit('maker.onEvent', {
            sessionId: parsed.sessionId,
            event,
            persistId: parsed.persistId,
            resolvedContent: parsed.resolvedContent,
          });
          if (event.type === 'status' && event.data?.status === 'closed') {
            emit('maker.onStatusChanged', { sessionId: parsed.sessionId, status: 'closed' });
          }
        }
      },
    });
  }

  const listeners = new Map();
  function emit(channel, ...args) {
    const snapshot = channel === 'appearanceSettings.onChanged' ? 'appearanceSettings.getSync'
      : channel === 'layout.onChanged' ? 'layout.getStateSync'
        : channel === 'appShortcuts.onChanged' ? 'appShortcuts.getState'
          : channel.startsWith('sidebarSettings.on') ? 'sidebarSettings.loadSnapshot' : null;
    if (snapshot) syncSnapshots.delete(`${snapshot}\u0000[]`);
    for (const cb of listeners.get(channel) ?? []) {
      try { cb(...args); } catch (error) { console.error('[cindy-web] listener failed', channel, error); }
    }
  }

  const syncSnapshots = new Map();
  let ghostsCache = null;
  void (async () => {
    try {
      const installed = await hostChannels['ghosts.listSync']();
      ghostsCache = Array.isArray(installed) ? installed : [];
    } catch {
      ghostsCache = [];
    }
  })();
  let capabilitiesCache = null;

  const VALUE_CHANNELS = Object.freeze({
    'hostConnection.client': 'browser',
    'appShortcuts.setRecording': () => undefined,
    'voiceInput.supportsGlobalShortcut': false,
    'restoreDisplayLanguage': undefined,
    'saveDisplayLanguage': undefined,
    'cloudSettings': undefined,
    'companionWallpapers': undefined,
    'setupMigration': undefined,
    'localDb.migration.observeHost': undefined,
    'localDb.sessions.interruptedAwaitingAnswer': undefined,
    'maker.botGroupOutboxCommand': undefined,
    'maker.memoryTidyStatus': undefined,
    'maker.getModelImageInputOverride': undefined,
    'maker.setModelImageInputOverride': undefined,
    'maker.memoryTidySetCadence': undefined,
    'appearanceSettings.wallpaperPlaylist': undefined,
    'providerShare.readReceivedNotes': undefined,
    'botImConnection.list': undefined,
    'botImConnection.getPersonalReplyTarget': undefined,
    'hookControl.getSharedProjectPrefs': undefined,
    'previewStructuredDiagnostics': undefined,
    'cindyMediaStorage.reportDraftUrls': () => undefined,
    'mainConfirmation.notifyReady': () => undefined,
    'osRelease': window.__cindyBoot?.osRelease ?? '',
    'clientEndpoints.websiteUrl': 'https://cindy.app',
    'appDisplayVersion': appVersion,
    'appDisplayVersionDetail': `cindy-host (${appVersion})`,
    'preferredSystemLocale': 'zh-CN',
  });

  const nodeCache = new Map();

  function makeNode(path) {
    if (nodeCache.has(path)) return nodeCache.get(path);
    const node = function shimCall(...args) {
      window.__cindyCalls?.push(path);
      const handler = routes[path];
      if (!handler) return unsupported(path);
      const sync = SYNC_CHANNEL.test(path) || SYNC_CHANNELS[path] === true
        || path === 'maker.claimLegacyModelVisibilityOwner';
      const cacheKey = sync && path !== 'workerPrefsOwnerScopeKey' && path !== 'voiceInput.getHistory'
        && path !== 'voiceInput.getHistoryForRefinement' ? `${path}\u0000${JSON.stringify(args)}` : null;
      if (cacheKey !== null && syncSnapshots.has(cacheKey)) return syncSnapshots.get(cacheKey);
      let value;
      try {
        value = handler(args);
        (window.__cindyRpc ??= []).push({ path, ok: true });
        if (window.__cindyRpc.length > 200) window.__cindyRpc.shift();
      } catch (error) {
        (window.__cindyRpcFailures ??= []).push({ path, error: String(error && error.message ? error.message : error) });
        if (window.__cindyRpcFailures.length > 200) window.__cindyRpcFailures.shift();
        throw error;
      }
      if (cacheKey !== null) syncSnapshots.set(cacheKey, value);
      return sync ? value : Promise.resolve(value);
    };
    const proxy = new Proxy(node, {
      get(_target, prop) {
        if (path === '' && prop in SYNC_VALUES) return SYNC_VALUES[prop];
        const full = path ? `${path}.${String(prop)}` : String(prop);
        if (full === 'deviceLink.setRemoteTerminalEnabled' && !window.__cindyBoot?.webRemoteTerminal) return undefined;
        if (full in VALUE_CHANNELS && path !== '') return VALUE_CHANNELS[full];
        if (path === '' && full in VALUE_CHANNELS) return VALUE_CHANNELS[full];
        if (prop === 'then') return undefined;
        if (typeof prop === 'symbol') return undefined;
        if (prop === 'call' || prop === 'apply' || prop === 'bind' || prop === 'name' || prop === 'length') {
          return Reflect.get(_target, prop, _target);
        }
        if (prop.startsWith('on') && prop.length > 2 && prop[2] === prop[2].toUpperCase()) {
          const channel = path ? `${path}.${String(prop)}` : String(prop);
          return (callback) => {
            ensureEventStream();
            const set = listeners.get(channel) ?? new Set();
            set.add(callback);
            listeners.set(channel, set);
            if (channel === 'hostConnection.onStateChanged') callback(connectionState);
            return () => set.delete(callback);
          };
        }
        return makeNode(path ? `${path}.${String(prop)}` : String(prop));
      },
    });
    nodeCache.set(path, proxy);
    return proxy;
  }

  window.electronAPI = makeNode('');
  window.__cindyShim = true;
  window.__CINDY_HOST_WEB__ = true;
  {
    const style = document.createElement('style');
    style.dataset.cindyHostWeb = 'window-controls';
    style.textContent = [
      '[data-tooltip-exempt="windows-system-control"]{display:none!important}',
    ].join('\n');
    document.head.appendChild(style);
  }
  window.__cindyCalls = [];
  window.__cindyErrors = [];
  window.addEventListener('error', (event) => {
    window.__cindyErrors.push(String(event.message ?? event.error ?? 'error'));
  });
  window.addEventListener('unhandledrejection', (event) => {
    window.__cindyErrors.push('rejection: ' + String(event.reason));
  });

  window.addEventListener('error', (event) => {
    console.error('[cindy-web] renderer error', event.error ?? event.message);
  });
  window.addEventListener('focus', () => {
    if (connectionState.status === 'authorization-required') eventConnection?.reconnect();
  });
  if (typeof BroadcastChannel !== 'undefined') {
    const pairing = new BroadcastChannel('cindy-host-pairing');
    pairing.onmessage = () => {
      if (connectionState.status === 'authorization-required') eventConnection?.reconnect();
    };
    window.addEventListener('pagehide', event => { if (!event.persisted) pairing.close(); });
  }
  window.addEventListener('pagehide', event => {
    clearTimeout(deviceTimer);
    if (!event.persisted) {
      feishuRegistration.reset();
      deviceClosed = true;
      eventConnection?.stop();
    }
  });
  window.addEventListener('pageshow', event => { if (event.persisted) eventConnection?.reconnect(); });
  ensureEventStream();
  void pending;
})();
