export async function connectBrowser({ code, remember, signal }) {
  const encode = data => btoa(String.fromCharCode(...new Uint8Array(data)));
  const post = (route, body) => fetch(route, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), credentials: 'same-origin', redirect: 'error', signal,
  });
  async function browserKey() {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('cindy-host-pairing', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('keys');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const stored = await new Promise((resolve, reject) => {
        const get = db.transaction('keys').objectStore('keys').get('browser');
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      });
      if (stored || !code) return stored;
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const key = { publicKey: encode(await crypto.subtle.exportKey('spki', pair.publicKey)), privateKey: pair.privateKey };
      await new Promise((resolve, reject) => {
        const tx = db.transaction('keys', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.objectStore('keys').put(key, 'browser');
      });
      return key;
    } finally { db.close(); }
  }
  const key = remember ? await browserKey().catch(() => null) : null;
  if (code) return (await post('/web/session', { code, publicKey: key?.publicKey })).ok;
  if (!key) return false;
  const { publicKey, privateKey } = key;
  let reply = await post('/web/challenge', { publicKey });
  for (let retries = 0; reply.status === 409 && retries < 30 && !signal?.aborted; retries++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    reply = await post('/web/challenge', { publicKey });
  }
  if (!reply.ok) return false;
  const { challenge } = await reply.json();
  if (typeof challenge !== 'string' || !/^cindy-web-v1\.[A-Za-z0-9_-]{43}$/.test(challenge)) return false;
  const signature = encode(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(challenge),
  ));
  return (await post('/web/session', { publicKey, challenge, signature })).ok;
}
