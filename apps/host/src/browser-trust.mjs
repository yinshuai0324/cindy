import { createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BROWSERS = 32;
const CHALLENGE_TTL = 60_000;

function parseKey(encoded) {
  if (typeof encoded !== 'string' || encoded.length !== 124) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return key.export({ type: 'spki', format: 'der' }).toString('base64') === encoded ? key : null;
  } catch { return null; }
}

export function createBrowserTrust({ directory, token, owner, now = Date.now }) {
  const file = path.join(directory, 'host-web-browsers.json');
  const pending = new Map();
  const id = (scope, origin, publicKey) => createHmac('sha256', token)
    .update(JSON.stringify(['cindy-web-browser-v1', scope, origin, publicKey])).digest('hex');
  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 4096 || stat.nlink !== 1) return [];
      const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(entries) && entries.length <= MAX_BROWSERS
        && entries.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)) ? entries : [];
    } catch { return []; }
  }
  function remember(scope, origin, publicKey) {
    if (!scope || scope !== owner() || !origin || !parseKey(publicKey)) return false;
    const fingerprint = id(scope, origin, publicKey);
    const entries = read();
    if (entries.includes(fingerprint)) return true;
    const temp = file + '.' + randomBytes(12).toString('hex');
    try {
      const updated = [...entries, fingerprint].slice(-MAX_BROWSERS);
      fs.writeFileSync(temp, JSON.stringify(updated), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, file);
      return true;
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      return false;
    }
  }
  function challenge(origin, publicKey) {
    const scope = owner();
    if (!scope || !origin || !parseKey(publicKey)) return null;
    const fingerprint = id(scope, origin, publicKey);
    if (!read().includes(fingerprint)) return null;
    for (const [key, value] of pending) if (value.expires <= now()) pending.delete(key);
    if (pending.size >= 64) return null;
    const nonce = 'cindy-web-v1.' + randomBytes(32).toString('base64url');
    pending.set(nonce, { fingerprint, expires: now() + CHALLENGE_TTL });
    return nonce;
  }
  function redeem(origin, { publicKey, challenge, signature }) {
    const grant = pending.get(challenge);
    if (!grant) return false;
    pending.delete(challenge);
    const scope = owner();
    if (!scope || !origin || grant.expires <= now() || typeof signature !== 'string' || signature.length !== 88) return false;
    const key = parseKey(publicKey);
    if (!key || grant.fingerprint !== id(scope, origin, publicKey) || !read().includes(grant.fingerprint)) return false;
    return verify('sha256', Buffer.from(challenge), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64'));
  }
  function clear() {
    pending.clear();
    fs.rmSync(file, { force: true });
  }
  return { owner, remember, challenge, redeem, clear };
}
