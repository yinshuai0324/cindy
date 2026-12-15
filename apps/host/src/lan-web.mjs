import { createServer } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';

const privateNetworks = new BlockList();
privateNetworks.addSubnet('10.0.0.0', 8);
privateNetworks.addSubnet('172.16.0.0', 12);
privateNetworks.addSubnet('192.168.0.0', 16);

function privateAddress(ip) {
  return isIPv4(ip) && privateNetworks.check(ip);
}

export function lanOptions(env) {
  if (!env.CINDY_HOST_LAN_DIR) return;
  const ip = env.CINDY_HOST_LAN_IP;
  const port = Number(env.CINDY_HOST_LAN_PORT);
  const bind = env.CINDY_HOST_LAN_FORWARDED === '1' ? '127.0.0.1' : ip;
  if (!privateAddress(ip) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Invalid private browser address');
  }
  const clients = new BlockList();
  if (bind === '127.0.0.1') {
    clients.addAddress(bind);
  } else {
    const iface = Object.values(networkInterfaces()).flat().find(entry => entry?.address === ip && !entry.internal);
    if (!iface?.cidr) throw new Error('LAN interface unavailable');
    clients.addSubnet(ip, Number(iface.cidr.split('/')[1]));
  }
  const cert = readFileSync(join(env.CINDY_HOST_LAN_DIR, 'cert.pem'));
  const key = readFileSync(join(env.CINDY_HOST_LAN_DIR, 'key.pem'));
  const x509 = new X509Certificate(cert);
  if (!x509.checkIP(ip) || Date.parse(x509.validTo) <= Date.now()) throw new Error('Invalid LAN certificate');
  return { ip, port, bind, clients, cert, key, fingerprint: x509.fingerprint256 };
}

export function startLanWeb(options, webAuth, handle, onError) {
  const { ip, port, bind, clients, cert, key, fingerprint } = options;
  const authority = ip + ':' + port;
  const origin = 'https://' + authority;
  const server = createServer({ cert, key, minVersion: 'TLSv1.2' }, (req, res) => {
    function reject(status = 403) {
      res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' });
      res.end(status === 401 ? '{"error":"unauthorized"}' : '{"error":"forbidden"}');
    }
    const { remoteAddress } = req.socket;
    const { host, origin: source, authorization, cookie } = req.headers;
    if (!isIPv4(remoteAddress) || !clients.check(remoteAddress)
      || (bind !== '127.0.0.1' && !privateAddress(remoteAddress))
      || host !== authority || (source !== undefined && source !== origin)
      || authorization !== undefined || req.headers.upgrade !== undefined
      || Object.keys(req.headers).some(name => name.startsWith('x-cindy-'))) return reject();
    let path;
    try {
      const url = new URL(req.url, origin);
      if (!req.url.startsWith('/') || url.origin !== origin) return reject();
      path = url.pathname;
    } catch { return reject(); }
    const session = /(?:^|;\s*)__Host-cindy_host_web=([A-Za-z0-9_-]{43})(?:;|$)/.exec(cookie ?? '');
    req.headers.cookie = session ? 'cindy_host_web=' + session[1] : '';
    const read = req.method === 'GET' || req.method === 'HEAD';
    const post = req.method === 'POST' && source === origin && /^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '');
    const entry = read && ['/', '/connect', '/connect.js'].includes(path);
    const exchange = post && ['/web/session', '/web/challenge'].includes(path);
    if (!entry && !exchange) {
      const view = read && (path === '/shim.js' || path === '/events' || path.startsWith('/assets/'));
      const action = post && (path === '/chat' || path.startsWith('/api/'));
      if ((!view && !action) || ['/api/auth/enter-local', '/api/auth/exit-local'].includes(path)) return reject();
      if (!webAuth.accepts(req.headers.cookie)) return reject(401);
    }
    return handle(req, res, true);
  });
  server.on('error', onError);
  server.listen(port, bind);
  return {
    address: () => server.listening ? { origin, fingerprint } : undefined,
    close() { server.close(); server.closeAllConnections(); },
  };
}
