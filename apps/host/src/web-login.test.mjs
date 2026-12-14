import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHostLoginFlow } from './auth/login-flow.ts';
import { createHostServer } from './server.mjs';

const providers = { region: 'cn', phoneCode: { enabled: true }, emailCode: { enabled: false }, social: ['wechat', 'apple'] };
const social = { type: 'start-browser', kind: 'social', providerOrConnectionId: 'wechat', label: '微信' };
const path = '/api/auth/web-login/';

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'host-browser-login-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const auth = Promise.withResolvers();
  let owner = null;
  const client = {
    getProviders: async () => providers,
    buildAuthorizeUrl: () => 'https://auth.example.invalid/authorize',
    pollDesktopAuthorization: async (_, { signal }) => Promise.race([
      auth.promise,
      new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'error', error: 'USER_CANCELLED' }), { once: true })),
    ]),
    exchangeAuthorizationCode: async () => ({
      status: 'ok', membership: { id: 'test-id', kind: 'personal', email: null },
      accessToken: 'fixture-private-access', refreshToken: 'fixture-private-refresh',
    }),
  };
  const server = createHostServer({
    token: 'local-fixture', browserTrustDir: directory, isOwnerReady: () => !!owner,
    readSessionOwnerStamp: () => ({ dataOwnerId: owner }), isCleanlySignedOutIdle: () => !owner,
    getAuthState: () => ({ authenticated: !!owner }),
    createWebLoginFlow: ({ current, openBrowser }) => createHostLoginFlow({
      buildRegion: 'cn', isProfileHeld: () => false, createAuthClient: () => client, openBrowser,
      getEndpoints: () => ({ authApiBaseUrl: 'https://auth.example.invalid', authDesktopCallbackUrl: 'https://auth.example.invalid/callback' }),
      completeLogin: async ({ outcome }) => {
        assert.equal(current(), true);
        assert.equal(owner, null);
        owner = outcome.membership.id;
      },
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function post(route, cookie = '', body = {}, extra = {}) {
    const response = await fetch(origin + route, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', ...extra },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function pair() {
    const { code } = (await post('/web/pair', '', {}, { authorization: 'Bearer local-fixture' })).body;
    return (await post('/web/session', '', { code, publicKey })).cookie;
  }
  return { post, pair, auth, publicKey, keys };
}

test('browser login requires pairing and cannot use the native account controller', async t => {
  const { post, pair } = await fixture(t);
  assert.equal((await post(path + 'state')).status, 401);
  const cookie = await pair();
  assert.equal((await post(path + 'state', cookie, {}, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post('/api/auth/accounts/add/begin', cookie)).status, 403);
  const state = (await post(path + 'state', cookie)).body.state;
  assert.equal(state.step, 'identifier');
  assert.deepEqual(state.providers, providers);
  const result = (await post(path + 'action', cookie, { action: social })).body;
  assert.equal(result.browserUrl, 'https://auth.example.invalid/authorize');
  const other = await pair();
  await post(path + 'state', other);
  assert.equal((await post(path + 'wait', other, { attempt: result.attempt })).status, 403);
  const cancel = (await post(path + 'action', cookie, { action: { type: 'cancel-browser' } })).body;
  assert.equal(cancel.state.step, 'identifier');
  assert.equal((await post(path + 'wait', cookie, { attempt: result.attempt })).status, 403);
});

test('completed sign-in rotates the browser session, revokes other temporary grants and remembers only the signed-in browser', async t => {
  const { post, pair, auth, publicKey, keys } = await fixture(t);
  const cookie = await pair();
  const other = await pair();
  await post(path + 'state', cookie);
  const { attempt } = (await post(path + 'action', cookie, { action: social })).body;
  const result = post(path + 'wait', cookie, { attempt });
  auth.resolve({ status: 'ok', code: 'fixture-code' });
  const completed = await result;
  assert.deepEqual(completed.body, { success: true, state: { step: 'completed' } });
  assert.ok(completed.cookie && completed.cookie !== cookie);
  assert.equal((await post('/api/auth/state', cookie)).status, 401);
  assert.equal((await post('/api/auth/state', other)).status, 401);
  assert.equal((await post('/api/auth/state', completed.cookie)).body.authenticated, true);
  assert.equal((await post(path + 'state', completed.cookie)).status, 403);
  const { challenge } = (await post('/web/challenge', '', { publicKey })).body;
  const signature = sign('sha256', Buffer.from(challenge), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  assert.equal((await post('/web/session', '', { publicKey, challenge, signature })).status, 200);
});
