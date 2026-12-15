import { randomUUID } from 'node:crypto';

const failure = code => ({ success: false, code, state: null });
const superseded = () => failure('AUTH_FLOW_SUPERSEDED');

export function createWebLogin(deps, available) {
  const entries = new Map();

  function release(caller) {
    const entry = entries.get(caller);
    if (!entry) return;
    entries.delete(caller);
    clearTimeout(entry.timer);
    if (!entry.flow.isCommitSealed()) entry.flow.dispose();
    entry.attempt?.ready.resolve();
  }

  function open(caller, origin, cookie) {
    const entry = { origin };
    const current = () => available() && entries.get(caller) === entry
      && deps.webAuth.caller(cookie) === caller;
    entry.flow = deps.createWebLoginFlow({
      current,
      openBrowser: async url => {
        if (!current() || !entry.attempt || new URL(url).protocol !== 'https:') throw new Error('BROWSER_OPEN_FAILED');
        const pending = entry.attempt;
        pending.show({ browserUrl: url, attempt: pending.id });
        await pending.ready.promise;
        if (!current() || entry.attempt !== pending) throw new Error('AUTH_FLOW_SUPERSEDED');
      },
    });
    entries.set(caller, entry);
    return entry;
  }

  async function handle(path, body, headers) {
    const { origin, cookie } = headers;
    if (!origin || headers.authorization !== undefined || !/^application\/json(?:;|$)/i.test(headers['content-type'] ?? '')) return;
    const caller = deps.webAuth.caller(cookie);
    if (!caller || !deps.createWebLoginFlow || !deps.webAuth.canLogin(cookie, origin) || !available()) return;
    let entry = entries.get(caller);
    if (entry && origin !== entry.origin) return;
    if (path === 'state' && !entry && deps.isCleanlySignedOutIdle?.()) entry = open(caller, origin, cookie);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => release(caller), 10 * 60_000);
    entry.timer.unref?.();
    let result;
    if (path === 'wait') {
      const pending = entry.attempt;
      if (!pending || pending.id !== body.attempt || pending.waiting) return;
      pending.waiting = true;
      pending.ready.resolve();
      result = await pending.result;
      if (entry.attempt !== pending) return { body: superseded() };
      entry.attempt = undefined;
    } else {
      if (!deps.isCleanlySignedOutIdle?.()) return;
      if (path === 'state') return { body: await entry.flow.getState() };
      if (path === 'captcha') return { body: entry.flow.getCaptchaChallengeUrl() };
      if (path !== 'action') return;
      const action = body.action;
      if (action?.type === 'start-browser') {
        if (entry.attempt) return { body: failure('LOGIN_BUSY') };
        const pending = { id: randomUUID(), ready: Promise.withResolvers() };
        entry.attempt = pending;
        const opened = new Promise(resolve => { pending.show = resolve; });
        pending.result = entry.flow.dispatchAction(action).catch(() => failure('AUTH_REQUEST_FAILED'));
        result = await Promise.race([opened, pending.result]);
        if (entry.attempt !== pending) return { body: superseded() };
        if (result.browserUrl) return { body: result };
        entry.attempt = undefined;
      } else {
        if (action?.type === 'back' || action?.type === 'cancel-browser') {
          entry.attempt?.ready.resolve();
          entry.attempt = undefined;
        }
        result = await entry.flow.dispatchAction(action);
      }
    }
    if (!available() || entries.get(caller) !== entry) return { body: superseded() };
    if (result.success && result.state?.step === 'completed') {
      const session = deps.webAuth.finishLogin(cookie, origin);
      release(caller);
      if (!session) return { body: superseded() };
      return { body: { success: true, state: { step: 'completed' } }, session };
    }
    return { body: result };
  }
  return { handle, release, clear() { for (const caller of entries.keys()) release(caller); } };
}
