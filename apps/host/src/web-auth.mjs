import { connectBrowser } from '../../web/browser-pairing.mjs';
import { createHash, randomBytes } from 'node:crypto';

export function createWebAuth({ now = Date.now, trust } = {}) {
  const codes = new Map();
  const sessions = new Map();
  const pendingKeys = new Map();
  const revocations = new Set();
  const sessionRevocations = new Set();
  const fromCookie = cookie => /(?:^|;\s*)cindy_host_web=([^;]+)/.exec(cookie ?? '')?.[1];
  const callerId = token => `web:${createHash('sha256').update(token).digest('hex')}`;
  function revokeSession(token) {
    if (!sessions.delete(token)) return;
    pendingKeys.delete(token);
    for (const listener of sessionRevocations) listener(callerId(token));
  }
  function prune() {
    for (const [key, { expires }] of codes) if (expires <= now()) codes.delete(key);
    for (const [key, expires] of sessions) if (expires <= now()) revokeSession(key);
  }
  function issueSession() {
    const session = randomBytes(32).toString('base64url');
    sessions.set(session, now() + 12 * 60 * 60_000);
    return session;
  }
  function exchangeBrowser(code, origin, publicKey) {
    prune();
    const grant = codes.get(code);
    if (!grant || !codes.delete(code)) return null;
    if (grant.owner !== trust?.owner()) return { session: null, remembered: false };
    const remembered = trust?.remember(grant.owner, origin, publicKey) ?? false;
    const session = issueSession();
    if (origin && !grant.owner) pendingKeys.set(session, { origin, publicKey });
    return { session, remembered };
  }
  return {
    pair() {
      prune();
      if (codes.size >= 32) throw new Error('too many pending browser connections');
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { expires: now() + 60_000, owner: trust?.owner() });
      return code;
    },
    exchange(code) { return exchangeBrowser(code)?.session ?? null; },
    exchangeBrowser,
    canLogin(cookie, origin) {
      prune();
      return Boolean(origin) && pendingKeys.get(fromCookie(cookie))?.origin === origin;
    },
    finishLogin(cookie, origin) {
      prune();
      const token = fromCookie(cookie);
      const pending = pendingKeys.get(token);
      if (!pending || pending.origin !== origin || !sessions.has(token)) return;
      trust?.remember(trust.owner(), origin, pending.publicKey);
      codes.clear();
      for (const other of sessions.keys()) revokeSession(other);
      return issueSession();
    },
    challenge(origin, key) { return trust?.challenge(origin, key) ?? null; },
    resume(origin, proof) {
      prune();
      return trust?.redeem(origin, proof) ? issueSession() : null;
    },
    accepts(cookie) {
      prune();
      const token = fromCookie(cookie);
      return sessions.has(token) && !(pendingKeys.has(token) && trust?.owner());
    },
    caller(cookie) {
      prune();
      const token = fromCookie(cookie);
      return sessions.has(token) ? callerId(token) : null;
    },
    onRevoke(listener) { revocations.add(listener); return () => revocations.delete(listener); },
    onSessionRevoke(listener) { sessionRevocations.add(listener); return () => sessionRevocations.delete(listener); },
    clear() {
      codes.clear();
      try { trust?.clear(); }
      finally {
        for (const token of sessions.keys()) revokeSession(token);
        for (const listener of revocations) listener();
      }
    },
  };
}

export function isLoopbackRequest(request) {
  try {
    const host = new URL(`http://${request.headers.host}`);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)) return false;
    if (request.headers.origin && request.headers.origin !== host.origin) return false;
    return true;
  } catch { return false; }
}

export const CONNECT_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cindy Host</title><meta name="color-scheme" content="light dark"></head><body><main><h1>Cindy Host</h1><p id="status">Open this page using pnpm host:open on the Host computer.</p><script src="/connect.js"></script></main></body></html>`;
export function buildConnectScript(remember) {
  return `(() => {
  const connect = ${connectBrowser.toString()};
  const status = document.getElementById('status');
  const zh = navigator.language.startsWith('zh');
  const code = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (code) history.replaceState(null, '', location.pathname);
  status.textContent = zh ? '正在连接…' : 'Connecting…';
  connect({ code, remember: ${Boolean(remember)} })
    .then(connected => {
      if (!connected) throw new Error();
      if (typeof BroadcastChannel !== 'undefined') {
        const notice = new BroadcastChannel('cindy-host-pairing');
        notice.postMessage('paired'); notice.close();
      }
      if (location.pathname === '/') location.reload();
      else location.replace('/');
    })
    .catch(() => {
      status.textContent = zh ? '请在运行 Host 的终端执行 cindy-host pair，用新链接配对。'
        : 'Run cindy-host pair on the Host computer and open the new pairing link.';
    });
})();`;
}
