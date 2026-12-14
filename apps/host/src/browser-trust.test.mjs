import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBrowserTrust } from './browser-trust.mjs';
import { createWebAuth } from './web-auth.mjs';

const origin = 'http://127.0.0.1:3456';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'host-pair-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const proof = challenge => ({ publicKey, challenge, signature: sign('sha256', Buffer.from(challenge),
    { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') });
  let scope = 'user-a';
  let time = 0;
  const now = () => time;
  const open = (token = 'fixture-token') => createWebAuth({ now, trust: createBrowserTrust({
    directory, token, owner: () => scope, now,
  }) });
  return { open, publicKey, proof, advance(ms) { time += ms; }, switchTo(value) { scope = value; } };
}

test('browser pairing survives expired sessions but challenges expire and never cross accounts', t => {
  const f = fixture(t);
  const auth = f.open();
  const { session, remembered } = auth.exchangeBrowser(auth.pair(), origin, f.publicKey);
  assert.equal(remembered, true);
  f.advance(12 * 60 * 60_000);
  assert.equal(auth.accepts('cindy_host_web=' + session), false);
  const pending = f.proof(auth.challenge(origin, f.publicKey));
  f.advance(60_000);
  assert.equal(auth.resume(origin, pending), null);
  const another = f.proof(auth.challenge(origin, f.publicKey));
  f.switchTo('user-b');
  assert.equal(auth.resume(origin, another), null);
  assert.equal(auth.challenge(origin, f.publicKey), null);
  f.switchTo('user-a');
  f.advance(5 * 365 * 24 * 60 * 60_000);
  const restarted = f.open();
  assert.equal(restarted.challenge('http://localhost:3456', f.publicKey), null);
  assert.equal(f.open('rotated-token').challenge(origin, f.publicKey), null);
  const restored = restarted.resume(origin, f.proof(restarted.challenge(origin, f.publicKey)));
  assert.ok(restored && restored !== session);
  restarted.clear();
  assert.equal(f.open().challenge(origin, f.publicKey), null);
});

test('a stale pairing grant, missing account or malformed key cannot register a browser', t => {
  const f = fixture(t);
  const auth = f.open();
  const code = auth.pair();
  f.switchTo('user-b');
  assert.equal(auth.exchangeBrowser(code, origin, f.publicKey).remembered, false);
  assert.equal(auth.challenge(origin, f.publicKey), null);
  f.switchTo(null);
  assert.equal(auth.exchangeBrowser(auth.pair(), origin, f.publicKey).remembered, false);
  f.switchTo('user-a');
  assert.equal(auth.exchangeBrowser(auth.pair(), origin, 'X'.repeat(124)).remembered, false);
  assert.equal(auth.challenge(origin, f.publicKey), null);
  const temporary = createWebAuth();
  const session = temporary.exchangeBrowser(temporary.pair(), origin, f.publicKey);
  assert.equal(session.remembered, false);
  assert.ok(temporary.accepts('cindy_host_web=' + session.session));
});
