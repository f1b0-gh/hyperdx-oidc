'use strict';

function required(env, name) {
  const value = env[name];
  if (!value || !value.trim()) throw new Error('Missing ' + name);
  return value;
}

function settings(env) {
  const httpTest = env.OIDC_ALLOW_HTTP_LOOPBACK === '1';
  function url(name) {
    const value = new URL(required(env, name));
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(value.hostname);
    if ((value.protocol !== 'https:' && !(httpTest && local && value.protocol === 'http:')) ||
        value.username || value.password || value.search || value.hash) throw new Error('Invalid ' + name);
    return value;
  }
  const frontend = url('FRONTEND_URL');
  if (frontend.pathname !== '/') throw new Error('FRONTEND_URL must be an origin');
  const issuer = required(env, 'OIDC_ISSUER');
  url('OIDC_ISSUER');
  const team = required(env, 'OIDC_TEAM_ID');
  if (!/^[0-9a-f]{24}$/.test(team)) throw new Error('Invalid OIDC_TEAM_ID');
  const seconds = Number(env.OIDC_SESSION_MAX_AGE_SECONDS ?? '60');
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('Invalid session age');
  if (required(env, 'EXPRESS_SESSION_SECRET').length < 32) throw new Error('Use a random session secret of at least 32 characters');
  return {
    issuer, team, seconds, httpTest, origin: frontend.origin,
    callback: frontend.origin + '/api/oidc/callback',
    client: required(env, 'OIDC_CLIENT_ID'), secret: required(env, 'OIDC_CLIENT_SECRET'),
    group: required(env, 'OIDC_REQUIRED_GROUP'),
  };
}

function membership(claims, cfg, now) {
  if (claims?.iss !== cfg.issuer || typeof claims.sub !== 'string' || !claims.sub ||
      claims.email_verified !== true || typeof claims.email !== 'string' || !claims.email.trim() ||
      !Array.isArray(claims.groups) || !claims.groups.includes(cfg.group) ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) {
    throw new Error('Missing site membership or verified identity');
  }
  const until = Math.min(now + cfg.seconds * 1000, (claims.iat + cfg.seconds) * 1000, claims.exp * 1000);
  if (until <= now) throw new Error('Expired authorization');
  return { issuer: cfg.issuer, subject: claims.sub, client: cfg.client, group: cfg.group,
    team: cfg.team, email: claims.email.trim().toLowerCase(), until };
}

function fresh(grant, cfg, now) {
  return !!grant && grant.until > now && grant.issuer === cfg.issuer &&
    grant.client === cfg.client && grant.group === cfg.group && grant.team === cfg.team;
}

// The database user on each configured connection enforces SQL read privileges.
// Only the query root may forward arbitrary SQL. HyperDX also mounts a host-test
// handler beneath this prefix and accepts connection mutations elsewhere.
function readerRoute(method, path) {
  if (/^\/clickhouse-proxy\/?$/.test(path)) return method === 'POST' || method === 'GET';
  if (method !== 'GET' && method !== 'HEAD') return false;
  return /^\/(?:me|team|connections|sources|favorites|pinned-filters)\/?$/.test(path) ||
    /^\/(?:dashboards|saved-search)(?:\/[a-f0-9]{24})?\/?$/.test(path);
}

function returnPath(path, origin) {
  if (typeof path !== 'string' || path.length > 2048 || !path.startsWith('/')) return '/search';
  try {
    const target = new URL(path, origin);
    if (target.origin === origin && /^\/(?:search|dashboards(?:\/[a-f0-9]{24})?)\/?$/.test(target.pathname)) {
      return target.pathname + target.search + target.hash;
    }
  } catch { /* An invalid browser hint can be discarded. */ }
  return '/search';
}

module.exports = { settings, membership, fresh, readerRoute, returnPath };
