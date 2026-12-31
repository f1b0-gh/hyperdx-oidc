'use strict';

const { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { AdmissionError, authFailure } = require('./policy.cjs');

const observation = Symbol('oidcSessionObservation');
const revalidate = Symbol('oidcSessionCheck');

function evidenceDeadline(grant) {
  return grant?.evidence?.expiresAt ?? grant?.until;
}

function principal(sessionID, grant) {
  const values = [sessionID, grant.issuer, grant.client, grant.subject, grant.user, grant.team,
    grant.group, grant.evidence.id, grant.evidence.sid, grant.evidence.expiresAt];
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// The observation belongs to one request. It never mutates the Passport session
// and cannot restore a session that a concurrent logout removed from its store.
function effectiveSession(req, grant, now = Date.now()) {
  const seen = req[observation];
  if (!grant?.evidence || !seen || now >= seen.until || seen.owner !== principal(req.sessionID, grant)) return grant;
  return { ...grant, until: seen.until };
}

async function currentSession(req, saved, now = Date.now(), check = req[revalidate]) {
  const grant = effectiveSession(req, saved, now);
  if (!grant || grant.until > now || !check) return grant;
  const status = await check(req);
  if (status === 503) throw Error('OIDC renewal unavailable');
  return status === 200 ? effectiveSession(req, saved) : undefined;
}

function clientAudience(claims, client) {
  const list = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  return list.includes(client) && (claims.azp === undefined ? list.length === 1 : claims.azp === client);
}

function sessionRenewal(cfg, store, refresh, membership, clock = Date.now) {
  const key = Buffer.from(hkdfSync('sha256', cfg.secret, '', 'HyperDX OIDC refresh v1', 32));
  const flights = new Map();
  let index;

  function seal(owner, token) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(owner));
    const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  function open(owner, value) {
    const data = Buffer.from(value, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(owner));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
  }

  async function bind(req, claims, tokens) {
    const grant = req.session.oidcGrant;
    if (!clientAudience(claims, cfg.client) || typeof claims.sid !== 'string' || !claims.sid ||
        typeof tokens.refresh_token !== 'string' || !tokens.refresh_token ||
        !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0) return;
    const expiresAt = Math.min(claims.exp * 1000, clock() + tokens.expires_in * 1000);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= grant.until) return;
    const evidence = { id: randomUUID(), sid: claims.sid, expiresAt };
    const owner = principal(req.sessionID, {...grant, evidence});
    index ??= store.createIndex({expiresAt: 1}, {expireAfterSeconds: 0}).catch(error => {
      index = undefined;
      throw error;
    });
    await index;
    await store.insertOne({ _id: owner, revision: 0, until: grant.until, iat: claims.iat,
      expiresAt: new Date(expiresAt), sealed: seal(owner, tokens.refresh_token) });
    grant.evidence = evidence;
  }

  function discard(req) {
    const grant = req.session?.oidcGrant;
    if (grant?.evidence) return store.deleteOne({_id: principal(req.sessionID, grant)});
  }

  async function stillBound(req, owner) {
    const saved = await new Promise((ok, no) => req.sessionStore.get(req.sessionID,
      (error, value) => error ? no(error) : ok(value?.oidcGrant)));
    return !!saved?.evidence && principal(req.sessionID, saved) === owner;
  }

  function renewedUntil(grant, claims, tokens, previousIat) {
    const now = clock();
    if (!clientAudience(claims, cfg.client) || claims.iss !== grant.issuer || claims.sub !== grant.subject ||
        claims.sid !== grant.evidence.sid) throw new AdmissionError('Token does not match the session');
    if (!Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0 ||
        typeof tokens.access_token !== 'string' || !tokens.access_token)
      throw new AdmissionError('Invalid access token response');
    const identity = membership(claims, cfg, now);
    if (claims.iat <= previousIat) throw new AdmissionError('Token issue time did not advance');
    if (identity.team !== grant.team || identity.group !== grant.group || identity.client !== grant.client)
      throw new AdmissionError('Site configuration changed');
    return Math.min(identity.until, now + tokens.expires_in * 1000, evidenceDeadline(grant));
  }

  async function rotate(req, owner, row) {
    // Remove the credential before issuing the token request. A second replica,
    // a timeout, or a crash cannot replay a potentially consumed refresh token.
    const held = { _id: owner, revision: row.revision, lease: randomUUID() };
    const won = await store.updateOne({_id: owner, revision: row.revision, sealed: row.sealed},
      {$set: {lease: held.lease, pendingUntil: clock() + 10000}, $unset: {sealed: ''}});
    if (!won.matchedCount) return;
    try {
      if (!await stillBound(req, owner)) { await store.deleteOne(held); return {status: 401}; }
      const previous = open(owner, row.sealed);
      const tokens = await refresh(previous);
      const claims = tokens.claims();
      const until = renewedUntil(req.session.oidcGrant, claims, tokens, row.iat);
      if (!(until > clock())) throw new AdmissionError('Session expired during renewal');
      if (!await stillBound(req, owner)) { await store.deleteOne(held); return {status: 401}; }
      const next = tokens.refresh_token ?? previous;
      if (typeof next !== 'string' || !next) throw new AdmissionError('Empty refresh token');
      const updated = await store.updateOne(held, {$set: {
        until, iat: claims.iat, revision: row.revision + 1, sealed: seal(owner, next),
      }, $unset: {lease: '', pendingUntil: ''}});
      return updated.matchedCount ? {status: 200, until} : {status: 401};
    } catch (error) {
      authFailure('session renewal', error);
      await store.deleteOne(held);
      return {status: error instanceof AdmissionError || error?.error === 'invalid_grant' ? 401 : 503};
    }
  }

  async function verify(req, owner) {
    const deadline = performance.now() + 5500;
    while (performance.now() < deadline) {
      const row = await store.findOne({_id: owner, expiresAt: {$gt: new Date(clock())}});
      if (!row) return {status: 401};
      if (row.until > clock()) return {status: 200, until:row.until};
      if (row.sealed) {
        const result = await rotate(req, owner, row);
        if (result) return result;
      } else {
        if (!(row.pendingUntil > clock())) return {status: 401};
        await delay(50);
      }
    }
    return {status: 503};
  }

  async function check(req) {
    req[revalidate] = check;
    const grant = req.session?.oidcGrant;
    if (!req.user || !grant || !req.sessionID || grant.issuer !== cfg.issuer || grant.client !== cfg.client ||
        grant.team !== cfg.team || grant.team !== String(req.user.team) || grant.user !== String(req.user._id)) return 401;
    const now = clock();
    if (grant.until > now) return 200;
    if (!grant.evidence || !(grant.evidence.expiresAt > now)) return 401;
    const owner = principal(req.sessionID, grant);
    try {
      let flight = flights.get(owner);
      if (!flight) {
        flight = verify(req, owner).finally(() => flights.delete(owner));
        flights.set(owner, flight);
      }
      const result = await flight;
      if (result.status !== 200) return result.status;
      if (!(result.until > clock()) || !await stillBound(req, owner)) return 401;
      req[observation] = {owner, until: result.until};
      return 200;
    } catch (error) {
      authFailure('renewal store', error);
      return 503;
    }
  }

  return {bind, check, discard};
}

module.exports = {currentSession, effectiveSession, evidenceDeadline, sessionRenewal};
