'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { credentials } = require('./reader-credentials.cjs');
const test = require('node:test');
const { readerTls } = require('../src/reader-tls.cjs');

const config = {
  CLICKHOUSE_MTLS_ORIGIN: 'https://db.test:18443',
  CLICKHOUSE_MTLS_USER: 'observe_lo_reader',
  CLICKHOUSE_MTLS_DIRECTORY: '/run/credentials/reader',
};

test('password-only installations keep their existing transport', () => {
  assert.equal(readerTls({}), undefined);
  for (const key of Object.keys(config)) {
    assert.throws(() => readerTls({ ...config, [key]: undefined }));
  }
});

test('the enrolled reader accepts only its exact HTTPS origin and database principal', () => {
  const tls = readerTls(config);
  const c = {host: config.CLICKHOUSE_MTLS_ORIGIN, username: config.CLICKHOUSE_MTLS_USER};
  assert.equal(tls.target(c), c.host);
  for (const host of ['http://db.test:18443', 'https://db.test', 'https://else.test:18443',
    c.host + '/other', c.host + '?user=admin', 'https://user@db.test:18443']) {
    assert.throws(() => tls.target({...c, host}));
    if (new URL(host).pathname !== '/' || new URL(host).search || new URL(host).username || host.startsWith('http:')) {
      assert.throws(() => readerTls({...config, CLICKHOUSE_MTLS_ORIGIN: host}));
    }
  }
  assert.throws(() => tls.target({...c, username: 'admin'}));
  assert.throws(() => tls.target({...c, password: 'stored-password'}));
  for (const q of ['user=root', 'password=x', 'UsEr=root']) {
    assert.throws(() => tls.checkQuery(new URLSearchParams(q)));
  }
  tls.checkQuery(new URLSearchParams('query=SELECT+1&default_format=JSON'));
  const headers = new Map(Object.entries({
    host: 'db.test:18443', 'content-type': 'text/plain', cookie: 'browser-session',
    authorization: 'Basic fake', 'x-clickhouse-key': 'fake', 'x-clickhouse-user': 'root',
    'x-clickhouse-ssl-certificate-auth': 'off', 'x-forwarded-user': 'other',
  }));
  tls.setHeaders({getHeaderNames: () => [...headers.keys()], removeHeader: k => headers.delete(k),
    setHeader: (k,v) => headers.set(k.toLowerCase(),v)});
  assert.deepEqual(Object.fromEntries(headers), {host: 'db.test:18443', 'content-type': 'text/plain',
    'x-clickhouse-user':'observe_lo_reader','x-clickhouse-ssl-certificate-auth':'on'});
});

test('each new TLS request uses the current generation, verifies the server, and refuses another destination', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperdx-reader-tls-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  credentials(dir);
  const read = file => fs.readFileSync(path.join(dir,file));
  const options = {ca:read('ca.pem'),key:read('server/key.pem'),cert:read('server/cert.pem'),
    minVersion:'TLSv1.3',requestCert:true,rejectUnauthorized:true};
  let admitted = 'first';
  const seen = [];
  const server = https.createServer(options,(req,res) => {
    const cn = req.socket.getPeerCertificate().subject.CN;
    seen.push(cn);
    res.writeHead(cn===admitted ? 200 : 403).end();
  });
  const decoy = https.createServer(options);
  let decoyConnections=0;
  decoy.on('connection', () => { decoyConnections++; });
  async function listen(srv) {
    await new Promise(resolve => srv.listen(0,'127.0.0.1',resolve));
    t.after(() => new Promise(resolve => {srv.close(resolve); srv.closeAllConnections();}));
    return 'https://127.0.0.1:'+srv.address().port;
  }
  const origin=await listen(server), other=await listen(decoy);
  const active=path.join(dir,'active');
  fs.symlinkSync('first',active);
  const tls=readerTls({...config,CLICKHOUSE_MTLS_ORIGIN:origin,CLICKHOUSE_MTLS_DIRECTORY:active});
  function get(url, agent=tls.agent) {
    return new Promise((resolve,reject) => https.get(url,{agent},res => {
      res.resume(); res.on('end',()=>resolve(res.statusCode));
    }).on('error',reject));
  }
  assert.equal(await get(origin),200);
  admitted='next';
  assert.equal(await get(origin),403);
  fs.symlinkSync('next',path.join(dir,'switch'));
  fs.renameSync(path.join(dir,'switch'),active);
  assert.equal(await get(origin),200);
  await assert.rejects(get(other));
  assert.equal(decoyConnections,0);
  assert.deepEqual(seen,['first','first','next']);
  fs.chmodSync(path.join(dir,'next','ca.pem'),0o600);
  fs.writeFileSync(path.join(dir,'next','ca.pem'),read('first/cert.pem'));
  await assert.rejects(get(origin));
  assert.deepEqual(seen,['first','first','next']);
});
