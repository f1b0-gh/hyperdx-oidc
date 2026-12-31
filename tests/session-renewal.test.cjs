'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionRenewal, currentSession, effectiveSession, evidenceDeadline } = require('../src/session-renewal.cjs');
const { fresh, membership } = require('../src/policy.cjs');
const renewalStore = require('./renewal-store.cjs');

const cfg = {issuer:'https://idp.invalid/realm', client:'app', group:'readers', team:'site-a',
  secret:'example-confidential-client-secret', seconds:60};
const claims = {iss:cfg.issuer, aud:cfg.client, sub:'user', sid:'idp-session', groups:[cfg.group],
  iat:100, exp:395, email:'fixture@example.invalid', email_verified:true};
async function setup(respond) {
  let now=100000;
  const store=renewalStore();
  const tokens=[];
  const refresh = async token => {
    tokens.push(token);
    const next={...claims,iat:Math.floor(now/1000),exp:Math.floor(now/1000)+295};
    return respond ? respond(next,tokens.length) :
      {claims:()=>next, refresh_token:'rotated-'+tokens.length, access_token:'new-access', expires_in:295};
  };
  const makeReplica=()=>sessionRenewal(cfg,store,refresh,membership,()=>now);
  const grant={...membership(claims,cfg,now),user:'user-id'};
  const req={sessionID:'browser',session:{oidcGrant:grant},user:{_id:grant.user,team:cfg.team}};
  let saved=req.session;
  req.sessionStore={get:(_sid,done)=>done(null,saved)};
  const renewal=makeReplica();
  await renewal.bind(req,claims,{refresh_token:'fixture-refresh',access_token:'access',expires_in:300});
  return {req,renewal,makeReplica,store,tokens,advance:value=>{now=value;},destroy:()=>{saved=null;},
    freshNow:r=>fresh(effectiveSession(r,r.session.oidcGrant,now),cfg,now)};
}

test('two signed exchanges rotate the credential across replicas and stop at original hard expiry',async()=>{
  const s=await setup();
  assert.equal(evidenceDeadline(s.req.session.oidcGrant),395000);
  assert.doesNotMatch(JSON.stringify(s.req.session)+JSON.stringify(s.store.snapshot()),/fixture-refresh|new-access/);
  for (const [at,count] of [[151000,0],[162000,1],[202000,1],[224000,2]]) {
    s.advance(at);
    const r={...s.req};
    assert.equal(await s.makeReplica().check(r),200);
    assert.ok(s.freshNow(r));
    assert.equal(s.tokens.length,count);
    assert.equal(s.req.session.oidcGrant.until,160000);
  }
  assert.deepEqual(s.tokens,['fixture-refresh','rotated-1']);
  s.advance(396000);
  assert.equal(await s.renewal.check({...s.req}),401);
  assert.equal(s.tokens.length,2);
});

test('a later check on the same request revalidates the saved grant and honors logout', async t => {
  const s = await setup();
  const saved = s.req.session.oidcGrant;
  assert.equal(await s.renewal.check(s.req), 200);
  let now = 162000;
  t.mock.method(Date, 'now', () => now);
  s.advance(now);
  assert.equal((await currentSession(s.req, saved)).until, 222000);
  assert.equal(saved.until, 160000);
  assert.equal(evidenceDeadline(saved), 395000);
  s.destroy();
  now = 222000;
  s.advance(now);
  assert.equal(await currentSession(s.req, saved), undefined);
  assert.equal(s.tokens.length, 1);
});

test('rejects mismatched SID, subject, issuer, audience, site admission and expired or stale issued-at',async()=>{
  for (const edit of [{sub:'other'}, {sid:undefined}, {sid:'other'}, {iss:'https://else.invalid'},
    {aud:'other'}, {azp:'other'}, {groups:[]}, {exp:150}, {iat:100}, {iat:999}]) {
    const s=await setup(async next=>({claims:()=>({...next,...edit}),access_token:'fresh',expires_in:200}));
    s.advance(162000);
    assert.equal(await s.renewal.check(s.req),401);
    assert.equal(s.freshNow(s.req),false);
  }
  const s=await setup();s.advance(162000);
  assert.equal(await s.renewal.check({...s.req,sessionID:'another-browser'}),401);
  assert.equal(await s.renewal.check({...s.req,user:{...s.req.user,team:'another-site'}}),401);
  assert.equal(s.tokens.length,0);
});

test('overlapping readers on two replicas rotate only once; concurrent logout never recreates the SID',async()=>{
  for(const logout of [false,true]) {
    let finish;
    const s=await setup(async next=>new Promise(ok=>{finish=()=>ok({claims:()=>next,refresh_token:'rotated',access_token:'fresh',expires_in:250});}));
    s.advance(162000);
    const one={...s.req},two={...s.req};
    const first=s.renewal.check(one),second=s.makeReplica().check(two);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(s.tokens,['fixture-refresh']);
    if(logout) {s.destroy();await s.renewal.discard(s.req);}
    finish();
    assert.deepEqual(await Promise.all([first,second]),logout?[401,401]:[200,200]);
    assert.deepEqual(s.tokens,['fixture-refresh']);
    assert.equal(s.freshNow(one),!logout);
    if(logout) assert.equal(s.store.snapshot(),undefined);
  }
});

test('invalid_grant refuses the session; an uncertain exchange fails closed without replaying the credential',async()=>{
  for(const denied of [true,false]) {
    const s=await setup(async()=>{throw Object.assign(Error('test'),denied?{error:'invalid_grant'}:{});});
    s.advance(162000);
    assert.equal(await s.renewal.check(s.req),denied?401:503);
    assert.equal(await s.renewal.check(s.req),401);
    assert.equal(s.freshNow(s.req),false);
    assert.deepEqual(s.tokens,['fixture-refresh']);
  }
});

test('small issuer clock skew cannot extend the local window or the original deadline', async t => {
  const log = t.mock.method(console, 'warn', () => {});
  for (const skew of [1, 5, 6]) {
    const s = await setup(async next => ({
      claims: () => ({ ...next, iat: next.iat + skew }),
      access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 300,
    }));
    s.advance(162000);
    assert.equal(await s.renewal.check(s.req), skew > 5 ? 401 : 200);
    if (skew > 5) {
      assert.equal(s.store.snapshot(), undefined);
      continue;
    }
    assert.equal(s.store.snapshot().until, 222000);
    s.advance(380000);
    assert.equal(await s.renewal.check(s.req), 200);
    assert.equal(s.store.snapshot().until, 395000);
  }
  const lines = log.mock.calls.map(call => call.arguments.join(' '));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /future/i);
  assert.doesNotMatch(lines[0], /private-|fixture-|@|idp-session/);
});

test('renewal failures log only a local reason, even for an issuer error containing secrets', async t => {
  const log = t.mock.method(console, 'warn', () => {});
  const s = await setup(async () => { throw Object.assign(Error('secret'), {code:'secret', name:'secret'}); });
  s.advance(162000);
  assert.equal(await s.renewal.check(s.req), 503);
  assert.equal(await s.renewal.check(s.req), 401);
  assert.equal(log.mock.calls.length, 1);
  const line = log.mock.calls[0].arguments.join(' ');
  assert.match(line, /renewal/i);
  assert.doesNotMatch(line, /secret|fixture-|@|idp-session/);
});
