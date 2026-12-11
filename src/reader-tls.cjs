'use strict';

const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { validateHeaderValue } = require('node:http');

function databaseOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash) {
    throw new Error('Expected an HTTPS database origin');
  }
  return url;
}

function readerTls(env) {
  const origin = env.CLICKHOUSE_MTLS_ORIGIN;
  const username = env.CLICKHOUSE_MTLS_USER;
  const directory = env.CLICKHOUSE_MTLS_DIRECTORY;
  if ([origin, username, directory].every(v => v === undefined)) return undefined;
  if (!origin || !username || !directory || !path.isAbsolute(directory)) {
    throw new Error('The database TLS origin, reader and absolute credential directory are required together');
  }
  validateHeaderValue('X-ClickHouse-User', username);
  const target = databaseOrigin(origin);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const port = Number(target.port || 443);

  // A generation consists of three immutable files behind one atomic directory symlink.
  // Read once per handshake. Disabling socket and TLS-session reuse also makes withdrawal
  // effective on the next query, independently of the browser session's lifetime.
  class ReaderAgent extends https.Agent {
    createConnection(options, done) {
      try {
        if (options.host !== host || Number(options.port) !== port) {
          throw new Error('The reader credential is bound to another database origin');
        }
        const generation = fs.realpathSync(directory);
        const load = name => fs.readFileSync(path.join(generation, name));
        return super.createConnection({
          ...options, host, port, servername: net.isIP(host) ? '' : host,
          ca: load('ca.pem'), cert: load('cert.pem'), key: load('key.pem'),
          checkServerIdentity: tls.checkServerIdentity, rejectUnauthorized: true, minVersion: 'TLSv1.3',
        }, done);
      } catch {
        process.nextTick(done, new Error('Cannot open the enrolled database connection'));
      }
    }
  }

  return {
    agent: new ReaderAgent({keepAlive: false, maxCachedSessions: 0}),
    target(connection) {
      if (databaseOrigin(connection.host).origin !== target.origin ||
          connection.username !== username || connection.password) {
        throw new Error('Saved connection does not match the enrolled database reader');
      }
      return target.origin;
    },
    checkQuery(params) {
      for (const key of params.keys()) {
        if (['user', 'password'].includes(key.toLowerCase())) {
          throw new Error('Database authentication is managed by the site');
        }
      }
    },
    setHeaders(req) {
      // Keep HTTP body framing and negotiation. Browser cookies, proxy authorization
      // and caller-provided ClickHouse identities have no place on the SQL hop.
      const retained = new Set(['host','connection','transfer-encoding','accept','accept-encoding',
        'content-type','content-length','content-encoding','user-agent']);
      for (const key of req.getHeaderNames()) {
        if (!retained.has(key.toLowerCase())) req.removeHeader(key);
      }
      req.setHeader('X-ClickHouse-User', username);
      req.setHeader('X-ClickHouse-SSL-Certificate-Auth', 'on');
    },
  };
}

module.exports = { readerTls };
