'use strict';

// Only fixed, locally defined messages are safe to include in authentication logs.
class AdmissionError extends Error {}

const providerErrors = new Set([
  'invalid_client', 'invalid_grant', 'invalid_scope', 'invalid_request', 'unauthorized_client',
  'access_denied', 'server_error', 'temporarily_unavailable', 'login_required', 'interaction_required',
]);
const diagnosticCodes = new Set([
  'OAUTH_TIMEOUT', 'OAUTH_ABORT', 'OAUTH_WWW_AUTHENTICATE_CHALLENGE',
  'OAUTH_JWT_CLAIM_COMPARISON_FAILED', 'OAUTH_JWT_TIMESTAMP_CHECK_FAILED',
  'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED', 'OAUTH_KEY_SELECTION_FAILED',
  'OAUTH_INVALID_RESPONSE', 'OAUTH_RESPONSE_IS_NOT_CONFORM', 'OAUTH_RESPONSE_IS_NOT_JSON',
  'OAUTH_MISSING_SERVER_METADATA', 'OAUTH_INVALID_SERVER_METADATA', 'OAUTH_PARSE_ERROR',
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function failureReason(error) {
  if (error instanceof AdmissionError) return error.message;
  if (error?.code === 11000) return 'Account conflict';
  if (providerErrors.has(error?.error)) return error.error;
  // openid-client wraps oauth4webapi's comparison error. Its cause contains
  // the expected nonce and the entire claims object, which must stay private.
  if (error?.code === 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' && error.cause?.cause?.claim === 'nonce')
    return 'Nonce mismatch';
  for (const code of [error?.code, error?.cause?.code]) {
    if (diagnosticCodes.has(code)) return code;
  }
  return 'Request failed';
}

function authFailure(stage, error) {
  console.warn('HyperDX OIDC', stage, failureReason(error));
}

function required(env, name) {
  const value = env[name];
  if (!value || !value.trim()) throw new Error('Missing ' + name);
  return value;
}

function settings(env) {
  const httpTest = env.OIDC_ALLOW_HTTP_LOOPBACK === '1';
  function enabled(name) {
    const value = env[name] ?? '1';
    if (value !== '1' && value !== '0') throw new Error(name + ' must be 0 or 1');
    return value === '1';
  }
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
  const limit = env.OIDC_LOGIN_MAX_PER_MINUTE ?? '600';
  if (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))
    throw new Error('OIDC_LOGIN_MAX_PER_MINUTE must be a positive integer');
  if (required(env, 'EXPRESS_SESSION_SECRET').length < 32) throw new Error('Use a random session secret of at least 32 characters');
  return {
    issuer, team, seconds, httpTest, origin: frontend.origin,
    callback: frontend.origin + '/api/oidc/callback',
    loginMaxPerMinute: Number(limit),
    revalidate: enabled('OIDC_REVALIDATE_SESSION'),
    providerLogout: enabled('OIDC_LOGOUT_PROVIDER'),
    client: required(env, 'OIDC_CLIENT_ID'), secret: required(env, 'OIDC_CLIENT_SECRET'),
    group: required(env, 'OIDC_REQUIRED_GROUP'),
  };
}

function membership(claims, cfg, now) {
  if (claims?.iss !== cfg.issuer || typeof claims.sub !== 'string' || !claims.sub)
    throw new AdmissionError('Invalid issuer or subject');
  if (claims.email_verified !== true || typeof claims.email !== 'string' || !claims.email.trim())
    throw new AdmissionError('Missing or unverified email');
  if (!Array.isArray(claims.groups) || !claims.groups.includes(cfg.group))
    throw new AdmissionError('Missing required group');
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp))
    throw new AdmissionError('Invalid token times');
  // Allow a small issuer clock lead, without adding time to either expiry.
  if (claims.iat > Math.floor(now / 1000) + 5)
    throw new AdmissionError('Token issued too far in the future');
  const until = Math.min(now + cfg.seconds * 1000, (claims.iat + cfg.seconds) * 1000, claims.exp * 1000);
  if (until <= now) throw new AdmissionError('Expired authorization');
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
  if (typeof path !== 'string' || path.length > 8192 || !/^\/[^/\\]/.test(path)) return '/search';
  try {
    const target = new URL(path, origin);
    const page = /^\/(?:search|dashboards)(?:\/(?:list|[a-f0-9]{24}))?\/?$/;
    const view = /^\/(?:trace\/[a-zA-Z0-9_-]+|services|service-map|sessions|kubernetes|chart|llm)\/?$/;
    if (target.origin === origin && (page.test(target.pathname) || view.test(target.pathname))) {
      return target.pathname + target.search + target.hash;
    }
  } catch { /* An invalid browser hint can be discarded. */ }
  return '/search';
}

module.exports = { AdmissionError, authFailure, settings, membership, fresh, readerRoute, returnPath };
