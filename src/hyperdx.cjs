'use strict';

const { AdmissionError, authFailure, settings, membership, fresh, readerRoute, returnPath } = require('./policy.cjs');
const { loginState } = require('./login-state.cjs');
const { currentSession, sessionRenewal } = require('./session-renewal.cjs');

const sessionCall = (owner, method, ...args) =>
  new Promise((resolve, reject) => owner[method](...args, err => err ? reject(err) : resolve()));

function install(app, { express, User, Team, localMode, rateLimiter }) {
  if (localMode) throw new Error('OIDC requires the server-backed HyperDX app mode');
  const cfg = settings(process.env);
  const oidc = require('openid-client');
  const pending = User.db.collection('oidc_pending');
  const attempts = loginState(cfg.origin);
  const limitStarts = rateLimiter({
    windowMs: 60_000, max: cfg.loginMaxPerMinute, standardHeaders: true, legacyHeaders: false,
    handler(req, res) {
      const reset = req.rateLimit.resetTime?.getTime() ?? Date.now() + 60_000;
      const seconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
      return res.set({ 'Retry-After': String(seconds), 'Cache-Control': 'no-store' }).status(429)
        .type('text').send('Too many sign-ins from this network. Reload this page in ' + seconds + ' seconds.');
    },
  });
  const router = express.Router();
  const renew = cfg.revalidate ? sessionRenewal(
    cfg, User.db.collection('oidc_session_renewals'),
    async token => oidc.refreshTokenGrant(await client(), token), membership,
  ) : undefined;
  let configured;
  let indexes;

  function client() {
    configured ??= oidc.discovery(new URL(cfg.issuer), cfg.client, cfg.secret,
      oidc.ClientSecretBasic(cfg.secret), {
        timeout: 5,
        execute: cfg.httpTest
          ? [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks]
          : [oidc.enableNonRepudiationChecks],
      }).catch(err => { configured = undefined; throw err; });
    return configured;
  }

  function ensureIndexes() {
    indexes ??= Promise.all([
      pending.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      User.collection.createIndex({ 'oidc.issuer': 1, 'oidc.subject': 1 }, {
        unique: true, partialFilterExpression: { 'oidc.issuer': { $type: 'string' } },
      }),
      User.collection.createIndex({ email: 1 }, { unique: true }),
    ]).catch(err => { indexes = undefined; throw err; });
    return indexes;
  }

  async function resolveUser(grant, claims) {
    // OSS HyperDX has one team per deployment. Bind the configured ID explicitly
    // so a copied or misconfigured metadata database cannot select another team.
    const teams = await Team.find({}).select('_id').limit(2).lean();
    if (teams.length !== 1 || String(teams[0]._id) !== cfg.team) throw new AdmissionError('Site team mismatch');
    const identity = { 'oidc.issuer': grant.issuer, 'oidc.subject': grant.subject };
    const team = teams[0]._id;
    const filter = { ...identity, team, isVirtual: { $ne: true } };
    const seed = new User({ team, email: grant.email }).toObject();
    const update = {
      $setOnInsert: { _id: seed._id, accessKey: seed.accessKey, createdAt: new Date(), isVirtual: false },
      $set: { email: grant.email, name: typeof claims.name === 'string' ? claims.name : grant.email,
        updatedAt: new Date() },
    };
    try {
      await User.collection.updateOne(filter, update, { upsert: true });
    } catch (err) {
      // Concurrent first sign-ins can both observe a missing identity. Retry
      // only the winning identity; never adopt a matching email address.
      if (err.code !== 11000) throw err;
      const result = await User.collection.updateOne(filter, { $set: update.$set });
      if (!result.matchedCount) throw err;
    }
    const row = await User.collection.findOne(filter, { projection: { _id: 1 } });
    return row && User.findById(row._id);
  }

  router.get('/oidc/login', limitStarts, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (attempts.full(req.headers.cookie)) return res.set('Retry-After', String(attempts.lifetime / 1000))
      .status(429).send('Too many pending sign-ins. Finish another sign-in or reload this page in five minutes.');
    try {
      const [config] = await Promise.all([client(), ensureIndexes()]);
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      const target = oidc.buildAuthorizationUrl(config, {
        redirect_uri: cfg.callback, scope: 'openid profile email', response_type: 'code',
        code_challenge_method: 'S256', code_challenge: challenge, state, nonce,
      });
      await pending.insertOne({ _id: state, browser: attempts.start(res, state), nonce, verifier,
        returnTo: returnPath(req.query.returnTo, cfg.origin),
        issuer: cfg.issuer, client: cfg.client, expiresAt: new Date(Date.now() + attempts.lifetime) });
      return res.redirect(303, target.href);
    } catch (error) {
      authFailure('start', error);
      return res.status(503).send('Sign-in is unavailable.');
    }
  });

  router.get('/oidc/callback', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    // Take only the query string from the request. The public redirect URI
    // used for code redemption comes entirely from operator configuration.
    const callback = new URL(cfg.callback);
    callback.search = new URL(req.originalUrl, cfg.origin).search;
    const state = callback.searchParams.get('state');
    if (callback.searchParams.getAll('state').length !== 1) return res.sendStatus(400);
    const browser = attempts.take(res, req.headers.cookie, state);
    if (!browser) return res.sendStatus(400);
    let stage = 'consume login';
    try {
      // Request the pre-image; the pinned HyperDX Mongoose driver returns a
      // ModifyResult, newer drivers may return the document directly.
      const result = await pending.findOneAndDelete({ _id: state, browser,
        issuer: cfg.issuer, client: cfg.client, expiresAt: { $gt: new Date() } });
      const attempt = result?.value ?? result;
      if (!attempt?.verifier) return res.sendStatus(400);
      stage = 'code exchange';
      const tokens = await oidc.authorizationCodeGrant(await client(), callback, {
        expectedState: state, expectedNonce: attempt.nonce, pkceCodeVerifier: attempt.verifier,
        idTokenExpected: true,
      });
      stage = 'site admission';
      const claims = tokens.claims();
      const grant = membership(claims, cfg, Date.now());
      stage = 'site user';
      const user = await resolveUser(grant, claims);
      if (!user || !fresh(grant, cfg, Date.now())) throw new AdmissionError('Missing user or expired grant');
      stage = 'session';
      // Passport is about to replace the session ID. Retire its credential
      // while we still have the old session and its binding.
      await renew?.discard(req);
      await sessionCall(req, 'logIn', user);
      req.session.oidcGrant = { ...grant, user: String(user._id) };
      await renew?.bind(req, claims, tokens);
      await sessionCall(req.session, 'save');
      return res.redirect(303, cfg.origin + returnPath(attempt.returnTo, cfg.origin));
    } catch (error) {
      authFailure(stage, error);
      return res.status(403).send('Sign-in refused.');
    }
  });

  router.get('/logout', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    attempts.clear(res, req.headers.cookie);
    const providerLogout = cfg.providerLogout && req.session.oidcGrant;
    try {
      // Destroy the authoritative login even if removing its separate renewal
      // record fails. A running exchange checks the session store again.
      const removal = renew?.discard(req);
      await Promise.all([sessionCall(req.session, 'destroy'), removal]);
    } catch (error) {
      authFailure('local logout', error);
      return res.sendStatus(503);
    }
    if (providerLogout) {
      try {
        // Let the provider confirm logout. No ID token or browser-supplied return URL.
        return res.redirect(303, oidc.buildEndSessionUrl(await client()).href);
      } catch (error) {
        authFailure('provider logout', error);
      }
    }
    return res.type('html').send('Signed out of HyperDX. Your identity provider may still be signed in. ' +
      'On a shared device, sign out there too. <a href="/api/oidc/login">Sign in</a>');
  });

  router.use(siteReader(cfg, renew?.check));
  app.use(router);
}

function siteReader(cfg, check) {
  return async (req, res, next) => {
    const path = req.path;
    if (req.method === 'GET' && ['/health', '/ready', '/installation'].includes(path)) return next();
    if (!readerRoute(req.method, path)) return res.sendStatus(403);
    let grant = req.session.oidcGrant;
    if (check && (!req.headers.origin || req.headers.origin === cfg.origin) &&
        req.headers['sec-fetch-site'] !== 'cross-site') {
      try {
        grant = await currentSession(req, grant, Date.now(), check);
      } catch {
        return res.set('Cache-Control', 'no-store').sendStatus(503);
      }
    }
    if (!fresh(grant, cfg, Date.now()) || !req.user ||
        grant.user !== String(req.user._id) || String(req.user.team) !== cfg.team) {
      res.set({ 'X-HyperDX-Reauthenticate': '1', 'Cache-Control': 'no-store' });
      return res.sendStatus(401);
    }
    res.set('Cache-Control', 'no-store');
    // These OSS read endpoints also return reusable credentials. Keep them out
    // of the browser while preserving the original response shape for the UI.
    if (/^\/(?:me|team|connections)\/?$/.test(path)) {
      const json = res.json.bind(res);
      res.json = value => json(JSON.parse(JSON.stringify(value, (key, field) =>
        ['accessKey', 'apiKey', 'hookId', 'password'].includes(key) ? undefined : field)));
    }
    return next();
  };
}

module.exports = { install, siteReader };
