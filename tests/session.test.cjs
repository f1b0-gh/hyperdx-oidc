const test = require('node:test');
const assert = require('node:assert/strict');
const { siteReader } = require('../src/hyperdx.cjs');

const cfg = { issuer: 'https://issuer.test', group: '/lo', team: 'lo-team', client: 'lo-site' };
const user = { _id: 'lo-user', team: 'lo-team' };
const grant = { ...cfg, user: 'lo-user', until: Date.now() + 60_000 };
function request(path, method, oidcGrant, userDocument) {
  const result = {};
  const req = { path, method, session: { oidcGrant }, user: userDocument };
  const res = {
    sendStatus(status) { result.status = status; },
    set() {},
    json(body) { result.body = body; },
  };
  siteReader(cfg)(req, res, () => { result.status = 200; });
  return { result, res };
}

test('the native gate rejects a local Passport user without an OIDC grant', () => {
  assert.equal(request('/me', 'GET', null, user).result.status, 401);
  assert.equal(request('/me', 'GET', grant, { ...user, _id: 'other' }).result.status, 401);
  assert.equal(request('/me', 'GET', grant, { ...user, team: 'other' }).result.status, 401);
  assert.equal(request('/me', 'GET', { ...grant, until: Date.now() }, user).result.status, 401);
});

test('the browser receives its named identity and no reusable credentials', () => {
  const { result, res } = request('/me', 'GET', grant, user);
  assert.equal(result.status, 200);
  res.json({ name: 'Operator', accessKey: 'key', team: { name: 'LO', apiKey: 'api', hookId: 'hook' } });
  assert.deepEqual(result.body, { name: 'Operator', team: { name: 'LO' } });
});

test('health remains public and password enrollment is refused on the API itself', () => {
  assert.equal(request('/health', 'GET').result.status, 200);
  for (const path of ['/login/password', '/register/password', '/team/setup/token']) {
    assert.equal(request(path, 'POST', grant, user).result.status, 403);
  }
});
