'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { setTimeout: delay } = require('node:timers/promises');
const site = 'http://127.0.0.1:8080';
const kc = 'http://127.0.0.1:8180';
const realm = 'hyperdx-test';
const callback = site + '/api/oidc/callback';
const authorization = kc + '/realms/' + realm + '/protocol/openid-connect/auth';

async function waitReady(url) {
  for (let i = 0; i < 180; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return; } catch {}
    await delay(1000);
  }
  throw new Error('Unready endpoint: ' + url);
}

async function removeMembership() {
  const token = await fetch(kc + '/realms/master/protocol/openid-connect/token', {
    method: 'POST', body: new URLSearchParams({ client_id: 'admin-cli', grant_type: 'password',
      username: 'test-admin', password: 'isolated-admin' }),
  });
  assert.equal(token.status, 200);
  const headers = { Authorization: 'Bearer ' + (await token.json()).access_token };
  const admin = kc + '/admin/realms/' + realm;
  const [user] = await (await fetch(admin + '/users?username=lo-reader&exact=true', { headers })).json();
  const [group] = await (await fetch(admin + '/groups?search=observe-lo-read&exact=true', { headers })).json();
  const response = await fetch(admin + '/users/' + user.id + '/groups/' + group.id, { method: 'DELETE', headers });
  assert.equal(response.status, 204);
}

async function login(browser, username, expectedStatus, tamper) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('response', r => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && path.startsWith('/api/')) console.log(r.status(), path);
  });
  const otherCallback = site + '/test/other-client-callback';
  let url;
  if (tamper) {
    // Preserve the browser's session cookie while changing the outbound request.
    const start = await context.request.get(site + '/api/oidc/login', { maxRedirects: 0 });
    assert.equal(start.status(), 303);
    url = new URL(start.headers().location);
  } else {
    const outbound = page.waitForRequest(r => r.url().startsWith(authorization + '?'));
    await page.goto(site + '/login');
    url = new URL((await outbound).url());
  }
  assert.equal(url.origin + url.pathname, authorization);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), callback);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(url.searchParams.get('state') && url.searchParams.get('nonce'));
  if (tamper === 'verifier') url.searchParams.set('code_challenge', 'x'.repeat(43));
  if (tamper === 'nonce') url.searchParams.set('nonce', 'an-unrelated-nonce');
  if (tamper === 'client') {
    url.searchParams.set('client_id', 'observe-x');
    url.searchParams.set('redirect_uri', otherCallback);
  }
  if (tamper) await page.goto(url.href);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('isolated-user');
  const destination = tamper === 'client' ? otherCallback : callback;
  const [navigation] = await Promise.all([
    page.waitForResponse(r => r.url().startsWith(destination + '?')),
    page.locator('#kc-login').click(),
  ]);
  const result = tamper === 'client'
    ? await context.request.get(callback + new URL(navigation.url()).search, { maxRedirects: 0 })
    : navigation;
  assert.equal(result.status(), expectedStatus);
  if (expectedStatus !== 303) {
    assert.equal((await context.request.get(site + '/api/me')).status(), 401);
    await context.close();
    return;
  }
  assert.equal(result.headers().location, site + '/search');
  await page.waitForURL(site + '/search**');
  return { context, page, replay: result.url() };
}

async function run() {
  await Promise.all([waitReady(kc + '/realms/' + realm + '/.well-known/openid-configuration'),
    waitReady(site + '/api/installation')]);
  const browser = await chromium.launch();
  try {
    const browserConfig = await (await fetch(site + '/api/config')).json();
    assert.equal(browserConfig.apiKey, undefined);
    await login(browser, 'x-reader', 403);
    await login(browser, 'lo-reader', 403, 'verifier');
    await login(browser, 'lo-reader', 403, 'nonce');
    await login(browser, 'lo-reader', 403, 'client');
    const { context, page, replay } = await login(browser, 'lo-reader', 303);
    await page.getByTestId('search-submit-button').click();
    await page.getByTestId('search-results-table').getByText('lo-observation', { exact: true }).first().waitFor();
    const http = context.request;
    assert.equal((await http.get(replay)).status(), 400);
    const me = await http.get(site + '/api/me');
    assert.equal(me.status(), 200);
    const user = await me.json();
    assert.equal(user.email, 'lo@example.test');
    assert.equal(user.accessKey, undefined);
    assert.equal(user.team.apiKey, undefined);
    const connections = await (await http.get(site + '/api/connections')).json();
    assert.equal(connections.length, 1);
    assert.equal(connections[0].password, undefined);
    const query = sql => http.post(site + '/api/clickhouse-proxy/', {
      headers: { 'x-hyperdx-connection-id': connections[0].id, 'content-type': 'text/plain' }, data: sql,
    });
    const good = await query('SELECT marker FROM lo.observations FORMAT TabSeparated');
    assert.equal(good.status(), 200);
    assert.equal((await good.text()).trim(), 'lo-observation');
    const wrongSite = await query('SELECT marker FROM x.observations');
    assert.equal(wrongSite.status(), 403);
    assert.match(await wrongSite.text(), /ACCESS_DENIED|Not enough privileges/i);
    assert.equal((await http.post(site + '/api/register/password')).status(), 403);
    assert.equal((await http.post(site + '/api/login/password')).status(), 403);
    assert.equal((await http.post(site + '/api/team/setup/forged')).status(), 403);
    assert.equal((await http.post(site + '/api/connections')).status(), 403);
    const anonymous = await browser.newContext();
    assert.equal((await anonymous.request.get(site + '/api/me', {
      headers: { 'X-Forwarded-User': user.email },
    })).status(), 401);
    await anonymous.close();
    // An existing Keycloak SSO session can obtain another grant and return
    // to the exact browser path without another password prompt.
    const returnTo = '/search?isLive=false';
    const [renewed] = await Promise.all([
      page.waitForResponse(r => r.url().startsWith(callback + '?')),
      page.goto(site + '/api/oidc/login?returnTo=' + encodeURIComponent(returnTo)),
    ]);
    assert.equal(renewed.status(), 303);
    assert.equal(renewed.headers().location, site + returnTo);
    await page.getByTestId('search-submit-button').waitFor();
    const rejectedRenewal = page.waitForResponse(r => r.url().startsWith(callback + '?') && r.status() === 403,
      { timeout: 75_000 });
    await removeMembership();
    const deadline = Date.now() + 30_000;
    async function checkWithdrawal() {
      while (Date.now() < deadline) {
        const status = (await http.get(site + '/api/me')).status();
        if (status === 401) return;
        assert.equal(status, 200);
        await delay(Math.min(250, Math.max(0, deadline - Date.now())));
      }
      assert.equal((await http.get(site + '/api/me')).status(), 401);
    }
    await Promise.all([login(browser, 'lo-reader', 403), checkWithdrawal()]);
    assert.equal((await query('SELECT 1')).status(), 401);
    if (new URL(page.url()).pathname === '/search') {
      await page.getByTestId('search-submit-button').click();
    }
    await rejectedRenewal;
    await context.close();
    console.log('Keycloak PKCE, named session, scoped reads and membership withdrawal passed.');
  } finally { await browser.close(); }
}

run().catch(err => { console.error(err.message); process.exitCode = 1; });
