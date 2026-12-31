const test = require('node:test');
const assert = require('node:assert/strict');
const { settings, membership, fresh, readerRoute, returnPath } = require('../src/policy.cjs');

const env = {
  OIDC_ISSUER: 'https://login.example/realms/test',
  OIDC_CLIENT_ID: 'observe-lo', OIDC_CLIENT_SECRET: 'test-secret',
  FRONTEND_URL: 'https://observe.example', OIDC_REQUIRED_GROUP: '/observe-lo-read',
  OIDC_TEAM_ID: '0123456789abcdef01234567', EXPRESS_SESSION_SECRET: 'a'.repeat(32),
};
const cfg = () => settings(env);
const claims = { iss: env.OIDC_ISSUER, sub: 'user-id', iat: 100, exp: 999,
  email: 'operator@example.org', email_verified: true, groups: ['/observe-lo-read'] };

test('only an exact group in a signed membership array grants the site', () => {
  assert.equal(membership(claims, cfg(), 105_000).subject, 'user-id');
  for (const groups of [undefined, '/observe-lo-read', ['/observe-lo-reader'], ['/observe-x-read']]) {
    assert.throws(() => membership({ ...claims, groups }, cfg(), 105_000));
  }
  for (const invalid of [{ iss: 'https://other.example' }, { sub: '' }, { email_verified: false }]) {
    assert.throws(() => membership({ ...claims, ...invalid }, cfg(), 105_000));
  }
});

test('authorization ages from token issue time and expires at the earlier deadline', () => {
  const grant = membership(claims, cfg(), 130_000);
  assert.equal(grant.until, 160_000);
  assert.ok(fresh(grant, cfg(), 159_999));
  assert.equal(fresh(grant, cfg(), 160_000), false);
  assert.equal(fresh(grant, { ...cfg(), group: '/other' }, 130_000), false);
  assert.equal(fresh(undefined, cfg(), 130_000), false);
  assert.equal(membership({ ...claims, exp: 134 }, cfg(), 131_000).until, 134_000);
  assert.throws(() => membership(claims, cfg(), 200_000));
});

test('derive the callback only from a configured public origin', () => {
  assert.equal(cfg().callback, 'https://observe.example/api/oidc/callback');
  for (const url of ['http://example.org', 'https://example.org/extra', 'https://id:pw@example.org']) {
    assert.throws(() => settings({ ...env, FRONTEND_URL: url }));
  }
  assert.throws(() => settings({ ...env, OIDC_SESSION_MAX_AGE_SECONDS: 'NaN' }));
  assert.throws(() => settings({ ...env, OIDC_CLIENT_SECRET: '' }));
});

test('readers can query their configured connection but cannot test arbitrary hosts or manage the team', () => {
  for (const [method, path] of [['GET','/me'], ['GET','/sources'], ['GET','/connections'], ['POST','/clickhouse-proxy/']]) {
    assert.ok(readerRoute(method, path), path);
  }
  for (const [method, path] of [['POST','/clickhouse-proxy/test'], ['POST','/connections'], ['GET','/mcp'], ['GET','/api/v2/dashboards'], ['POST','/team/invitation'], ['GET','/team/invitations']]) {
    assert.equal(readerRoute(method, path), false, path);
  }
});

test('renewal restores a local search or dashboard and defaults to search', () => {
  const origin = 'https://observe.example';
  assert.equal(returnPath('/search?from=123', origin), '/search?from=123');
  assert.equal(returnPath('/dashboards/0123456789abcdef01234567#logs', origin), '/dashboards/0123456789abcdef01234567#logs');
  for (const unsafe of [undefined, '/login', '/api/logout', '//other.example/search', 'https://other.example/search']) {
    assert.equal(returnPath(unsafe, origin), '/search');
  }
});

test('sign-in restores read-only UI links with filters while excluding redirects and mutations', () => {
  const origin = 'https://observe.example';
  const id = '0123456789abcdef01234567';
  for (const path of ['/search/' + id + '?q=error#row', '/search/list', '/dashboards/list',
    '/trace/trace-123?source=abc', '/services?from=1', '/service-map', '/sessions',
    '/search?q=' + 'x'.repeat(3000)]) {
    assert.equal(returnPath(path, origin), path);
  }
  for (const path of ['/api/oidc/login', '/dashboards/import', '/search/not-an-id',
    '/trace/a/b', '//observe.example/services', '/search?q=' + 'x'.repeat(8192)]) {
    assert.equal(returnPath(path, origin), '/search');
  }
});

test('admission distinguishes local reasons without putting claim values in diagnostics', () => {
  const invalid = [
    [{ email_verified: false }, /unverified email/i],
    [{ groups: ['private-group'] }, /required group/i],
    [{ iat: 111 }, /future/i],
  ];
  for (const [changes, reason] of invalid) {
    assert.throws(() => membership({ ...claims, ...changes }, cfg(), 105_000), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /operator@|private-group|user-id/);
      return true;
    });
  }
});

test('shared address limit is configurable and session options default on with explicit opt-outs', () => {
  assert.equal(cfg().loginMaxPerMinute, 600);
  assert.equal(settings({ ...env, OIDC_LOGIN_MAX_PER_MINUTE: '1200' }).loginMaxPerMinute, 1200);
  for (const value of ['0', '-1', '1.2', '', 'NaN', '1e3', '9007199254740992']) {
    assert.throws(() => settings({ ...env, OIDC_LOGIN_MAX_PER_MINUTE: value }), /OIDC_LOGIN_MAX_PER_MINUTE/);
  }
  for (const [name, field] of [['OIDC_REVALIDATE_SESSION', 'revalidate'], ['OIDC_LOGOUT_PROVIDER', 'providerLogout']]) {
    assert.equal(cfg()[field], true);
    assert.equal(settings({ ...env, [name]: '0' })[field], false);
    assert.equal(settings({ ...env, [name]: '1' })[field], true);
    assert.throws(() => settings({ ...env, [name]: 'false' }), new RegExp(name));
  }
});

test('first login allows five seconds of clock lead without extending the local grant', () => {
  assert.equal(membership({ ...claims, iat: 110 }, cfg(), 105_000).until, 165_000);
  assert.throws(() => membership({ ...claims, iat: 111 }, cfg(), 105_000), /future/);
  assert.throws(() => membership({ ...claims, iat: 110, exp: 105 }, cfg(), 105_000), /Expired/);
});

test('provider diagnostics report only known codes and never include arbitrary provider data', t => {
  const { authFailure } = require('../src/policy.cjs');
  const log = t.mock.method(console, 'warn', () => {});
  for (const [cause, reason] of [
    [{error: 'invalid_client', error_description: 'private'}, 'invalid_client'],
    [{error: 'invalid_grant'}, 'invalid_grant'],
    [{code: 'OAUTH_TIMEOUT'}, 'OAUTH_TIMEOUT'],
    [{cause: {code: 'ENOTFOUND', hostname: 'private'}}, 'ENOTFOUND'],
    [{cause: {code: 'CERT_HAS_EXPIRED'}}, 'CERT_HAS_EXPIRED'],
    [{code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED', cause: {cause: {claim: 'nonce', expected: 'private'}}}, 'Nonce mismatch'],
    [{code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED', cause: {cause: {claim: 'private'}}}, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
    [{code: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE', status: 401}, 'OAUTH_WWW_AUTHENTICATE_CHALLENGE'],
    [{error: 'private', code: 'ERR_TLS_private', cause: {code: 'private'}}, 'Request failed'],
    [{code: '__proto__', error: 'constructor'}, 'Request failed'],
  ]) {
    authFailure('code exchange', Object.assign(new Error('private'), {name: 'private'}, cause));
    assert.deepEqual(log.mock.calls.at(-1).arguments, ['HyperDX OIDC', 'code exchange', reason]);
  }
});
