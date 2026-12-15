import { randomInt } from 'node:crypto';
import { requestFeishuAppRegistration, pollFeishuAppRegistration } from '@cindy/im';

const ok = body => ({ status: 200, body });
const failure = (status, error) => ({ status, body: { error } });
const stale = () => failure(409, 'PRECONDITION_FAILED');
const allowedErrors = new Set(['authorization_pending', 'slow_down', 'access_denied', 'expired_token', 'invalid_grant']);

function validBody(body) {
  if (!body || typeof body !== 'object') return false;
  const keys = Object.keys(body).sort().join(',');
  switch (body.action) {
    case 'state': return keys === 'action,dataOwnerId,ownerGeneration';
    case 'begin': return keys === 'action,dataOwnerId,ownerGeneration,service'
      && (body.service === 'feishu' || body.service === 'lark');
    case 'cancel':
    case 'poll': return keys === 'action,dataOwnerId,ownerGeneration,runId' && Number.isSafeInteger(body.runId);
    default: return false;
  }
}

export function createWebFeishu(deps, now = Date.now) {
  const runs = new Map();

  function release(caller) {
    const entry = runs.get(caller);
    if (!entry) return;
    runs.delete(caller);
    clearTimeout(entry.timer);
    entry.controller.abort();
  }

  async function handle(body, headers, hold, current) {
    const { origin, cookie } = headers;
    const caller = deps.webAuth.caller?.(cookie);
    if (!caller || !origin || headers.authorization !== undefined || !deps.webAuth.accepts(cookie)
      || !deps.feishuControl || !/^application\/json(?:;|$)/i.test(headers['content-type'] ?? '')) {
      return failure(403, 'PERMISSION_DENIED');
    }
    if (!validBody(body)) return failure(400, 'INVALID_PARAMS');
    const valid = () => {
      const owner = deps.readSessionOwnerStamp?.();
      return current() && !deps.profileHold?.() && deps.profileHoldGeneration?.() === hold
        && deps.webAuth.accepts(cookie) && deps.isOwnerReady?.() === true
        && !!owner?.dataOwnerId && owner.dataOwnerId === body.dataOwnerId && owner.ownerGeneration === body.ownerGeneration;
    };
    if (!valid()) return stale();

    let entry = runs.get(caller);
    const matches = () => entry && entry.origin === origin && entry.hold === hold
      && entry.owner === body.dataOwnerId && entry.generation === body.ownerGeneration && runs.get(caller) === entry;
    const assertWritable = () => {
      if (!valid() || !matches() || now() >= entry.deadline) throw new Error('CANCELLED');
    };
    const post = async (url, form) => {
      assertWritable();
      const response = await (deps.webFeishuFetch ?? fetch)(url, {
        method: 'POST', body: form, redirect: 'error',
        signal: AbortSignal.any([entry.controller.signal, AbortSignal.timeout(12000)]),
      });
      const data = await response.json();
      assertWritable();
      if (!data || (data.error && !allowedErrors.has(data.error)) || (!response.ok && !data.error)) {
        throw new Error('REGISTRATION_FAILED');
      }
      return { status: response.status, body: data };
    };
    const pending = () => ok({ status: 'pending', runId: entry.runId, retryMs: Math.max(250, entry.next - now()) });
    try {
      if (body.action === 'state' || body.action === 'begin') {
        const state = await deps.feishuControl({ action: 'list' }, { nativeClient: false, assertWritable: () => { throw new Error('READ_ONLY'); } });
        if (!valid()) return stale();
        if (body.action === 'state') {
          return ok({ service: state.service, appId: state.appId, hasSecret: Boolean(state.appId),
            status: state.status.kind, ownerOpenId: null, lifecycleAnnouncement: true });
        }
        if (state.appId || runs.get(caller) !== entry) return stale();
        release(caller);
        entry = { origin, hold, owner: body.dataOwnerId, generation: body.ownerGeneration,
          runId: randomInt(1, 2 ** 47), controller: new AbortController(), deadline: now() + 15000 };
        runs.set(caller, entry);
        const begin = await requestFeishuAppRegistration(post, body.service);
        assertWritable();
        const expiresIn = Math.min(900, begin.expiresIn);
        if (expiresIn <= 0) throw new Error('EXPIRED');
        entry.deviceCode = begin.deviceCode;
        entry.brand = 'feishu';
        entry.interval = Math.min(60, Math.max(1, begin.interval));
        entry.next = now() + entry.interval * 1000;
        entry.deadline = now() + expiresIn * 1000;
        entry.timer = setTimeout(() => release(caller), expiresIn * 1000);
        entry.timer.unref();
        return ok({ ok: true, runId: entry.runId, verificationUrl: begin.verificationUrl,
          userCode: begin.userCode, expiresIn, retryMs: entry.interval * 1000 });
      }

      const { runId } = body;
      if (!matches() || entry.runId !== runId) return ok({ runId, status: 'cancelled' });
      if (now() >= entry.deadline) {
        release(caller);
        return ok({ runId, status: 'expired' });
      }
      if (body.action === 'cancel') {
        release(caller);
        return ok({ runId, status: 'cancelled' });
      }
      if (entry.busy || entry.next > now()) return pending();
      entry.busy = true;
      let result = await pollFeishuAppRegistration(post, entry.brand, entry.deviceCode, entry.interval);
      assertWritable();
      const brand = result.status === 'success' ? result.result.tenantBrand : result.tenantBrand;
      if (entry.brand === 'feishu' && brand === 'lark') {
        entry.brand = 'lark';
        result = await pollFeishuAppRegistration(post, entry.brand, entry.deviceCode, entry.interval);
        assertWritable();
      }
      if (result.status === 'pending' || result.status === 'slow_down'
        || (result.status === 'success' && !result.result.clientSecret)) {
        if (result.status === 'slow_down') entry.interval = result.interval;
        entry.next = now() + entry.interval * 1000;
        entry.busy = false;
        return pending();
      }
      if (result.status !== 'success') {
        release(caller);
        return ok({ runId, status: result.status === 'expired' ? 'expired' : 'error' });
      }
      const { clientId, clientSecret, ownerOpenId, tenantBrand } = result.result;
      if (!ownerOpenId) {
        release(caller);
        return ok({ runId, status: 'error' });
      }
      const saved = await deps.feishuControl({
        action: 'connect', appId: clientId, appSecret: clientSecret, service: tenantBrand ?? entry.brand, ownerOpenId,
      }, { nativeClient: false, onlyIfUnconfigured: true, assertWritable });
      if (!valid() || !matches()) return stale();
      release(caller);
      return saved.appId === clientId
        ? ok({ status: 'success', runId, appId: clientId, verdict: saved.verdict })
        : ok({ status: 'error', runId, error: 'CREDENTIAL_SAVE_FAILED' });
    } catch {
      if (matches() && (body.action === 'poll' || (body.action === 'begin' && !entry.deviceCode))) release(caller);
      return valid() ? failure(502, 'FEISHU_REGISTRATION_FAILED') : stale();
    }
  }
  return { handle, release, clear() { for (const caller of runs.keys()) release(caller); } };
}
