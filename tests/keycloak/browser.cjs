'use strict';

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { setTimeout: delay } = require('node:timers/promises');
const site = 'http://127.0.0.1:8080';
const kc = 'http://127.0.0.1:8180';
const realm = 'hyperdx-test';
const callback = site + '/api/oidc/callback';
const authorization = kc + '/realms/' + realm + '/protocol/openid-connect/auth';
const revalidate = process.env.OIDC_REVALIDATE_SESSION !== '0';
const providerLogout = process.env.OIDC_LOGOUT_PROVIDER !== '0';
const noRedirect = { maxRedirects: 0 };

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
    // Preserve the short-lived login cookie while changing the outbound request.
    const start = await context.request.get(site + '/api/oidc/login', { maxRedirects: 0 });
    assert.equal(start.status(), 303);
    const cookies = await context.cookies(site);
    assert.ok(cookies.some(c => c.name.startsWith('hyperdx.oidc.') && c.httpOnly && c.sameSite === 'Lax'));
    assert.ok(!cookies.some(c => c.name === 'hyperdx.sid'));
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

async function checkSession(browser) {
  const { context, page } = await login(browser, 'lo-reader', 303);
  await page.close(); // Exclude background UI requests from the expiry check.
  const http = context.request;
  const sid = async () => (await context.cookies(site)).find(c => c.name === 'hyperdx.sid')?.value;
  const before = await sid();
  assert.ok(before);
  // Start both attempts before either tab follows the provider's SSO redirects.
  const paths = ['/services?from=123', '/search/0123456789abcdef01234567?q=error'];
  const starts = [];
  for (const path of paths) {
    const start = await http.get(site + '/api/oidc/login?returnTo=' + encodeURIComponent(path), noRedirect);
    assert.equal(start.status(), 303);
    starts.push(new URL(start.headers().location));
  }
  const stranger = await browser.newContext();
  const foreign = callback + '?state=' + starts[0].searchParams.get('state');
  assert.equal((await stranger.request.get(foreign, noRedirect)).status(), 400);
  await stranger.close();
  const originalCookies = await context.cookies(site);
  const tabs = await Promise.all([context.newPage(), context.newPage()]);
  let firstCallback;
  for (const [i, tab] of tabs.entries()) {
    const [result] = await Promise.all([
      tab.waitForResponse(r => r.url().startsWith(callback + '?')),
      tab.goto(starts[i].href, {waitUntil: 'commit'}),
    ]);
    assert.equal(result.status(), 303);
    assert.equal(result.headers().location, site + paths[i]);
    assert.ok((await sid()) !== before);
    firstCallback ??= result.url();
    await tab.close();
  }
  assert.ok(!(await context.cookies(site)).some(c => c.name.startsWith('hyperdx.oidc.')));
  const replay = await browser.newContext();
  await replay.addCookies(originalCookies);
  assert.equal((await replay.request.get(firstCallback, noRedirect)).status(), 400);
  await replay.close();
  console.log('Both tabs returned to their own pages. Cross-browser and replayed callbacks were refused.');

  if (revalidate) {
    const original = await sid();
    await delay(31_000);
    // No browser page or redirects can mask a failed refresh with a new code flow.
    const reads = await Promise.all([1, 2].map(() => http.get(site + '/api/me', noRedirect)));
    for (const response of reads) {
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).email, 'lo@example.test');
    }
    assert.ok((await sid()) === original);
    console.log('Concurrent reads renewed the existing session after the 30-second window.');

    // The test realm has a 45-second token lifetime. A successful refresh
    // must not give this session a second full 30-second grant.
    await delay(15_000);
    const expired = await http.get(site + '/api/me', noRedirect);
    assert.equal(expired.status(), 401);
    assert.equal(expired.headers()['x-hyperdx-reauthenticate'], '1');
    const tab = await context.newPage();
    const returnTo = '/search?isLive=false';
    const [redirect] = await Promise.all([
      tab.waitForResponse(r => r.url().startsWith(callback + '?')),
      tab.goto(site + '/api/oidc/login?returnTo=' + encodeURIComponent(returnTo)),
    ]);
    assert.equal(redirect.status(), 303);
    assert.equal(redirect.headers().location, site + returnTo);
    assert.ok((await sid()) !== original);
    await tab.close();
    console.log('At the original expiry Keycloak restored the filtered search without a password prompt.');
  }

  await http.get(site + '/api/oidc/login', noRedirect);
  const logout = await http.get(site + '/api/logout', noRedirect);
  assert.equal((await http.get(site + '/api/me', noRedirect)).status(), 401);
  assert.ok(!(await context.cookies(site)).some(c => c.name.startsWith('hyperdx.oidc.')));
  if (providerLogout) {
    assert.equal(logout.status(), 303);
    const target = new URL(logout.headers().location);
    assert.equal(target.origin + target.pathname, kc + '/realms/' + realm + '/protocol/openid-connect/logout');
    assert.equal(target.search, '?client_id=observe-lo');
    const confirm = await context.newPage();
    await confirm.goto(target.href);
    await confirm.locator('#kc-logout').click();
    await confirm.goto(site + '/api/oidc/login');
    await confirm.locator('#username').waitFor();
  } else {
    assert.equal(logout.status(), 200);
    assert.match(await logout.text(), /identity provider may still be signed in/);
  }
  await context.close();
  console.log('Logout passed with provider logout ' + (providerLogout ? 'enabled' : 'disabled') + '.');
}

async function checkSharedAddress() {
  // Independent browsers behind one proxy. Don't carry an attempt cookie
  // between requests or follow the redirect to Keycloak.
  const limit = Number(process.env.OIDC_LOGIN_MAX_PER_MINUTE ?? 600);
  for (let i = 0; i <= 2 * limit; i++) {
    const response = await fetch(site + '/api/oidc/login', { redirect: 'manual' });
    const body = await response.text();
    assert.equal(response.headers.get('ratelimit-limit'), String(limit));
    if (response.status === 429) {
      assert.ok(i >= 61);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const seconds = Number(response.headers.get('retry-after'));
      assert.ok(seconds > 0 && seconds <= 60);
      assert.match(body, /Reload this page/);
      return;
    }
    assert.equal(response.status, 303);
    if (i === 60 && !process.env.OIDC_LOGIN_MAX_PER_MINUTE) return;
  }
  assert.fail('Configured login limit did not take effect');
}

async function run() {
  await Promise.all([waitReady(kc + '/realms/' + realm + '/.well-known/openid-configuration'),
    waitReady(site + '/api/installation')]);
  const browser = await chromium.launch();
  try {
    const browserConfig = await (await fetch(site + '/api/config')).json();
    assert.equal(browserConfig.apiKey, undefined);
    await checkSession(browser);
    await login(browser, 'x-reader', 403);
    await login(browser, 'lo-reader', 403, 'verifier');
    await login(browser, 'lo-reader', 403, 'nonce');
    await login(browser, 'lo-reader', 403, 'client');
    const { context, page, replay } = await login(browser, 'lo-reader', 303);
    await page.getByTestId('search-submit-button').click();
    await page.getByTestId('search-results-table').getByText('lo-observation', { exact: true }).first().waitFor();
    for (const id of ['save-search-button', 'update-search-button', 'alerts-button', 'favorite-button']) {
      assert.equal(await page.getByTestId(id).count(), 0, id);
    }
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
    assert.equal((await http.post(site + '/api/saved-search')).status(), 403);
    assert.equal((await http.post(site + '/api/dashboards')).status(), 403);
    const dashboard = await context.newPage();
    await dashboard.goto(site + '/dashboards/list');
    await dashboard.getByTestId('dashboards-list-page').waitFor();
    for (const id of ['new-dashboard-button', 'import-dashboard-button', 'favorite-button']) {
      assert.equal(await dashboard.getByTestId(id).count(), 0, id);
    }
    await dashboard.goto(site + '/dashboards/67527aff0000000000000002');
    await dashboard.getByText('Reader dashboard', { exact: true }).first().waitFor();
    const tile = dashboard.getByTestId('dashboard-tile-events');
    await tile.getByTestId('number-chart-value').filter({ hasText: /^1$/ }).waitFor();
    await tile.hover();
    for (const action of ['actions', 'alerts', 'edit', 'duplicate', 'delete']) {
      const id = 'tile-' + action + '-button-events';
      assert.equal(await dashboard.getByTestId(id).count(), 0, id);
    }
    // react-grid-layout keeps a disabled handle in the DOM and hides it with CSS.
    assert.equal(await tile.locator('.react-resizable-handle:visible').count(), 0, 'visible resize handle');
    assert.equal((await http.patch(site + '/api/dashboards/67527aff0000000000000002',
      { data: { tiles: [] } })).status(), 403);
    console.log('The dashboard tile counted one observation and denied edits.');
    await dashboard.getByTestId('dashboard-menu-button').click();
    await dashboard.getByTestId('enter-kiosk-mode-menu-item').waitFor();
    for (const id of ['dashboard-name-input', 'add-dropdown-button', 'edit-filters-button',
      'save-default-query-filters-menu-item', 'favorite-button']) {
      assert.equal(await dashboard.getByTestId(id).count(), 0, id);
    }
    await dashboard.close();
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
    await checkSharedAddress();
    console.log('Keycloak PKCE, named session, scoped reads and membership withdrawal passed.');
  } finally { await browser.close(); }
}

run().catch(err => { console.error(err.message); process.exitCode = 1; });
