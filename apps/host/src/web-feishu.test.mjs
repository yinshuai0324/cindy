import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebAuth } from './web-auth.mjs';
import { createWebFeishu } from './web-feishu.mjs';

function fixture(t) {
  const webAuth = createWebAuth();
  const headers = { origin: 'http://localhost', 'content-type': 'application/json', cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) };
  const owner = { dataOwnerId: 'test', ownerGeneration: 2 };
  const state = { status: { kind: 'idle' }, service: 'feishu', appId: null };
  const saves = [];
  const requests = [];
  const results = [];
  let now = 0;
  let hold = 0;
  const flow = createWebFeishu({
    webAuth, readSessionOwnerStamp: () => owner, isOwnerReady: () => true, profileHoldGeneration: () => hold,
    webFeishuFetch: async (url, options) => {
      requests.push([new URL(url).hostname, options.body.get('action'), options.redirect]);
      if (options.body.get('action') === 'begin') {
        return Response.json({ user_code: 'fixture', device_code: 'device-only', interval: 1, expires_in: 60 });
      }
      assert.equal(options.body.get('device_code'), 'device-only');
      return Response.json(await results.shift());
    },
    feishuControl: async (input, scope) => {
      if (input.action === 'list') return state;
      scope.assertWritable();
      saves.push([input, scope.onlyIfUnconfigured, scope.nativeClient]);
      Object.assign(state, { status: { kind: 'connected' }, service: input.service, appId: input.appId });
      return { ...state, verdict: 'connected', appSecret: 'host-only', ownerOpenId: 'ou_fixture' };
    },
  }, () => now);
  t.after(flow.clear);
  const post = async (action, fields) => (await flow.handle({ ...owner, action, ...fields }, headers, hold, () => true)).body;
  return {
    saves, requests, results, owner, webAuth, post, changeHold: () => { hold++; },
    begin: (service = 'feishu') => post('begin', { service }),
    poll: (runId, ms = 1000) => { now += ms; return post('poll', { runId }); },
  };
}

const authorized = { client_id: 'cli_0000000000000001', client_secret: 'host-only', user_info: { open_id: 'ou_fixture' } };

test('Feishu registration honors interval, switches to Lark on discovery, saves once and projects status', async t => {
  const f = fixture(t);
  const begin = await f.begin('lark');
  const { runId } = begin;
  assert.equal(new URL(begin.verificationUrl).origin, 'https://open.larksuite.com');
  assert.equal('deviceCode' in begin, false);
  f.results.push({ error: 'authorization_pending' }, { error: 'slow_down' },
    { user_info: { tenant_brand: 'lark' }, error: 'authorization_pending' }, authorized);
  assert.equal((await f.poll(runId)).status, 'pending');
  assert.equal((await f.poll(runId)).retryMs, 6000);
  assert.equal((await f.poll(runId)).retryMs, 5000);
  const result = await f.poll(runId, 5000);
  assert.deepEqual(result, { status: 'success', runId, appId: authorized.client_id, verdict: 'connected' });
  assert.deepEqual(f.requests, [
    ['accounts.feishu.cn', 'begin', 'error'],
    ...Array(3).fill(['accounts.feishu.cn', 'poll', 'error']),
    ['accounts.larksuite.com', 'poll', 'error'],
  ]);
  assert.equal((await f.poll(runId)).status, 'cancelled');
  assert.deepEqual(f.saves, [[{ action: 'connect', appId: authorized.client_id,
    appSecret: 'host-only', ownerOpenId: 'ou_fixture', service: 'lark' }, true, false]]);
  const state = await f.post('state');
  assert.equal(state.hasSecret, true);
  assert.equal(state.status, 'connected');
  assert.equal((await f.begin()).error, 'PRECONDITION_FAILED');
});

test('Feishu requires an identified authorizing account and rejects expired authorization', async t => {
  const f = fixture(t);
  const first = await f.begin();
  f.results.push({ ...authorized, user_info: {} });
  assert.equal((await f.poll(first.runId)).status, 'error');
  const next = await f.begin();
  assert.equal((await f.poll(next.runId, 60000)).status, 'expired');
  assert.deepEqual(f.saves, []);
});

test('Feishu registration sanitizes denials and expiry, and ignores superseded runs', async t => {
  const f = fixture(t);
  const first = await f.begin();
  for (const [error, status] of [['access_denied', 'error'], ['expired_token', 'expired']]) {
    const { runId } = await f.begin();
    assert.equal((await f.poll(first.runId)).status, 'cancelled');
    f.results.push({ error, error_description: 'host-only' });
    assert.deepEqual(await f.poll(runId), { runId, status });
  }
  const { runId } = await f.begin();
  f.results.push({ error: 'host-only', error_description: 'host-only' });
  assert.deepEqual(await f.poll(runId), { error: 'FEISHU_REGISTRATION_FAILED' });
  assert.deepEqual(f.saves, []);
});

for (const reason of ['cancel', 'owner change', 'hold', 'revoked session', 'expiry']) {
  test('Feishu discards late authorization after ' + reason, async t => {
    const f = fixture(t);
    const { runId } = await f.begin();
    const pending = Promise.withResolvers();
    f.results.push(pending.promise);
    const response = f.poll(runId);
    assert.equal((await f.poll(runId)).status, 'pending');
    assert.equal(f.requests.length, 2);
    if (reason === 'cancel') await f.post('cancel', { runId });
    if (reason === 'owner change') f.owner.ownerGeneration++;
    if (reason === 'hold') f.changeHold();
    if (reason === 'revoked session') f.webAuth.clear();
    if (reason === 'expiry') await f.poll(runId, 61000);
    pending.resolve(authorized);
    assert.notEqual((await response).status, 'success');
    assert.deepEqual(f.saves, []);
  });
}
