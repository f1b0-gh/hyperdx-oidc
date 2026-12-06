'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const load = require('node:module').createRequire('/app/packages/api/build/api-app.js');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return '127.0.0.1:' + server.address().port;
}

async function main() {
  const read = name => fs.readFileSync('/run/server-tls/' + name);
  const decoy = http.createServer();
  let foreignConnections = 0;
  decoy.on('connection', () => { foreignConnections++; });
  const foreign = await listen(decoy);
  const requests = [];
  const peer = https.createServer({
    cert: read('cert.pem'), key: read('key.pem'), ca: read('ca.pem'),
    requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
  }, (req, res) => {
    requests.push({ leaf: req.socket.getPeerCertificate().subject.CN, headers: req.headers });
    if (new URL(req.url, 'https://localhost').pathname === '/redirect') {
      res.writeHead(307, { location: 'http://' + foreign }).end();
    } else {
      res.end('1');
    }
  });
  const origin = 'https://' + await listen(peer);
  Object.assign(process.env, {
    CLICKHOUSE_MTLS_ORIGIN: origin,
    CLICKHOUSE_MTLS_USER: 'reader',
    CLICKHOUSE_MTLS_DIRECTORY: '/run/reader-tls',
  });
  const router = load('/app/packages/api/build/routers/api/clickhouseProxy.js').default;
  const route = router.stack.find(layer => layer.route?.methods.post && layer.route.path === '/*');
  const app = load('express')();
  let saved = { host: origin, username: 'reader' };
  // Supply the connection normally resolved from MongoDB. Exercise the built middleware.
  app.post('/*', (req, res, next) => { req._hdx_connection = saved; next(); },
    ...route.route.stack.slice(-2).map(layer => layer.handle));
  app.use((err, req, res, next) => { res.sendStatus(400); });
  const local = http.createServer(app);
  try {
    const url = 'http://' + await listen(local);
    const send = async path => {
      const response = await fetch(url + path, { method: 'POST', redirect: 'manual', headers: {
        'X-ClickHouse-User': 'foreign', 'X-ClickHouse-Key': 'disposable',
        'Authorization': 'Basic fixture', 'Cookie': 'dummy=fixture',
      } });
      await response.text();
      return response;
    };
    assert.equal((await send('/')).status, 200);
    assert.equal(requests[0].leaf, 'first');
    const headers = requests[0].headers;
    assert.equal(headers['x-clickhouse-user'], 'reader');
    assert.equal(headers['x-clickhouse-ssl-certificate-auth'], 'on');
    for (const key of ['authorization', 'cookie', 'x-clickhouse-key']) assert.equal(headers[key], undefined);
    const redirect = await send('/redirect');
    assert.equal(redirect.status, 502);
    assert.equal(redirect.headers.get('location'), null);
    assert.ok((await send('/?user=foreign')).status >= 400);
    saved = { ...saved, host: 'https://' + foreign };
    assert.ok((await send('/')).status >= 400);
    assert.equal(requests.length, 2);
    assert.equal(foreignConnections, 0);
    console.log('The SQL proxy rejected a foreign connection, redirect and identity override.');
  } finally {
    for (const server of [local, peer, decoy]) { server.closeAllConnections(); server.close(); }
  }
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
