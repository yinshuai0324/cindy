import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { checkServerIdentity } from 'node:tls';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { lanOptions } from './lan-web.mjs';
import { createHostServer } from './server.mjs';

const ip = '192.168.90.22';

test('LAN requires an explicit private interface or a loopback forward', () => {
  assert.equal(lanOptions({}), undefined);
  for (const address of ['0.0.0.0', '127.0.0.1', '8.8.8.8', '172.32.1.2', '::', 'example.org']) {
    assert.throws(() => lanOptions({ CINDY_HOST_LAN_DIR: '/unused', CINDY_HOST_LAN_IP: address,
      CINDY_HOST_LAN_PORT: '3458', CINDY_HOST_LAN_FORWARDED: '1' }), /Invalid private/);
  }
});

test('LAN grants only paired browser access with the configured HTTPS origin', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'host-lan-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=' + ip, '-addext', 'subjectAltName=IP:' + ip,
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' });
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const authority = ip + ':' + port;
  const origin = 'https://' + authority;
  const lan = lanOptions({ CINDY_HOST_LAN_DIR: dir, CINDY_HOST_LAN_IP: ip,
    CINDY_HOST_LAN_PORT: String(port), CINDY_HOST_LAN_FORWARDED: '1' });
  const server = createHostServer({ lan, token: 'fixture-token', instanceId: 'fixture',
    probe: () => ({}), isOwnerReady: () => true, service: async () => ({ status: 200, body: { ok: true } }), logout: async () => ({ signedOut: true }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const local = 'http://127.0.0.1:' + server.address().port;
  const headers = { authorization: 'Bearer fixture-token' };
  const meta = await (await fetch(local + '/health', { headers })).json();
  assert.equal(meta.lan.origin, origin);
  assert.equal((await (await fetch(local + '/health')).json()).lan, undefined);
  const grant = await (await fetch(local + '/web/pair', { method: 'POST', headers })).json();
  const send = (path, method = 'GET', extra = {}, data) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, ca: lan.cert, method, path, agent: false,
      checkServerIdentity: (_, cert) => checkServerIdentity(ip, cert),
      headers: { host: authority, ...extra } }, response => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers }));
    });
    req.on('error', reject);
    req.end(data && JSON.stringify(data));
  });
  assert.equal((await send('/connect')).status, 200);
  assert.equal((await send('/connect', 'GET', { host: 'localhost' })).status, 403);
  assert.equal((await send('/health')).status, 403);
  assert.equal((await send('/web/pair', 'POST', headers)).status, 403);
  const json = { origin, 'content-type': 'application/json' };
  assert.equal((await send('/api/auth/state', 'POST', json, {})).status, 401);
  assert.equal((await send('/web/session', 'POST', { ...json, origin: 'https://other.example' }, grant)).status, 403);
  assert.equal((await send('/web/session', 'POST', { 'content-type': 'application/json' }, grant)).status, 403);
  const session = await send('/web/session', 'POST', json, grant);
  assert.equal(session.status, 200);
  const [header] = session.headers['set-cookie'];
  assert.match(header, /^__Host-cindy_host_web=.*; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure$/);
  const cookie = header.split(';')[0];
  assert.equal((await send('/web/session', 'POST', json, grant)).status, 401);
  assert.equal((await send('/api/auth/state', 'POST', { ...json, cookie }, {})).status, 200);
  assert.equal((await send('/control/remote', 'POST', { ...json, cookie }, {})).status, 403);
  assert.equal((await send('/api/auth/enter-local', 'POST', { ...json, cookie }, {})).status, 403);
  assert.equal((await send('/api/auth/state', 'POST', { ...json, cookie, ...headers }, {})).status, 403);
  const logout = await send('/api/auth/logout', 'POST', { ...json, cookie }, {});
  assert.match(logout.headers['set-cookie'][0], /^__Host-cindy_host_web=; .*Max-Age=0; Secure$/);
  assert.equal((await send('/api/auth/state', 'POST', { ...json, cookie }, {})).status, 401);
});
