# hyperdx-oidc

Teams that share observability data often need to let people investigate a site without changing its configuration. This image adds OpenID Connect sign-in to self-hosted HyperDX in ClickStack 2.47.0 and gives one identity-provider group **read-only access** to one site. Readers can query approved ClickHouse data and open existing dashboards and saved searches.

Readers cannot create or edit dashboards, saved searches, alerts or favorites. The API also denies reads of alerts, the team member list and preset dashboard filters. The UI hides the main editing controls. Other controls and direct requests can still reach restricted endpoints, which return HTTP 403. Use a separate instance, OIDC client, MongoDB database and restricted ClickHouse reader for each site. The OpenTelemetry Collector keeps its own credentials.

[Architecture](ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

## Published image

**Before upgrading**, check the [changes to session storage and sign-out](CHANGELOG.md). By default, this release stores eligible refresh tokens encrypted in MongoDB. Confirming sign-out at the identity provider can end sessions in other applications. To keep the earlier behavior, set both `OIDC_REVALIDATE_SESSION=0` and `OIDC_LOGOUT_PROVIDER=0` before updating.

Pin the Linux x86-64 image by digest. This [tested build](https://github.com/f1b0-gh/hyperdx-oidc/actions/runs/52958536276) comes from [`a8cfe709`](https://github.com/f1b0-gh/hyperdx-oidc/commit/a8cfe70905bf627a3eae1d07a98546ebac63637e).

```sh
image=ghcr.io/f1b0-gh/hyperdx-oidc@sha256:7db96e8a105071d6b88c4e23ce3ed5867d23df039daf11ffcf2b59b5cb8648ad
docker pull "$image"
```

The [release record](release.json) identifies the ClickStack version and OIDC revision separately. In `2.47.0-oidc.1`, `2.47.0` is the upstream ClickStack version and `oidc.1` identifies this integration release. The legacy `2.47.0` tag has referred to builds with different defaults.

## Configure a site

Register a confidential web client with the identity provider. Enable authorization code, require S256 PKCE and register exactly one callback, such as `https://observe.example.org/api/oidc/callback`. In Keycloak, map full group paths to a `groups` array in the ID token and enable the standard email and profile scopes.

| Setting | Example or meaning |
| --- | --- |
| `FRONTEND_URL` | `https://observe.example.org` |
| `OIDC_ISSUER` | `https://login.example.org/realms/operations` |
| `OIDC_CLIENT_ID` | `observe` |
| `OIDC_CLIENT_SECRET` | Confidential client secret from the deployment secret store |
| `OIDC_REQUIRED_GROUP` | `/observability-readers` |
| `OIDC_TEAM_ID` | The sole team's 24-character lowercase MongoDB ObjectId, or a new ID chosen once for a fresh database |
| `OIDC_SESSION_MAX_AGE_SECONDS` | Seconds between membership checks. Defaults to 60 and accepts 1–3600 |
| `OIDC_LOGIN_MAX_PER_MINUTE` | Sign-in starts per client IP on each API process. Defaults to 600. Use a positive integer |
| `OIDC_REVALIDATE_SESSION` | Defaults to `1`. Set to `0` to disable [server-side renewal](#session-lifetime-and-sign-out) and storage of new refresh tokens |
| `OIDC_LOGOUT_PROVIDER` | Defaults to `1`. Set to `0` for local logout without [provider sign-out](ARCHITECTURE.md#sign-out) |
| `EXPRESS_SESSION_SECRET` | Random secret of at least 32 characters, shared by this site's replicas |
| `MONGO_URI`, `DEFAULT_CONNECTIONS`, `DEFAULT_SOURCES` | Standard HyperDX configuration. Use a SELECT-only connection restricted to approved views |
| `DASHBOARD_PROVISIONER_DIR` | Optional directory of dashboard JSON files mounted in the container. The [upstream entrypoint](https://github.com/ClickHouse/ClickStack/blob/041c19bc547bca37308aecc17da141c8340e1d35/docker/hyperdx/entry.prod.sh) starts the provisioner on startup |

Use HTTPS on the public origin and the issuer. Forward the original scheme from a trusted proxy. Restrict the API, database ports and OpAMP endpoint to the private network. Configure HyperDX's token encryption key and separate collector credentials. The query proxy forwards SQL, so **ClickHouse must enforce read privileges**. The [test fixture](tests/keycloak/fixture.sql) uses SELECT on one table with `readonly=2` to allow per-query formatting.

## Initialize and sign in

Run a single bootstrap job with the application image, MongoDB configuration and named defaults. Override the container entrypoint with `node` and pass `/app/packages/api/bin/oidc-bootstrap.cjs` as its argument. The job creates the configured team and defaults. You can rerun it after an interrupted bootstrap. For an existing installation, use the ID of its sole team.

Start the application with the default entrypoint and open the UI. Sign in with a verified email and the exact group. A successful login opens Search. HyperDX matches the account by issuer and subject. An email collision with another account requires an administrator to resolve it. [How a request is authorized](ARCHITECTURE.md) traces the login and the first data query.

## Session lifetime and sign-out

Each login attempt uses a separate five-minute cookie. After sign-in, HyperDX can return to Search, saved searches, dashboards, traces and services. A disallowed path or a decoded path longer than 8,192 characters falls back to Search. Proxy request limits can be lower.

HyperDX checks membership on demand, every 60 seconds by default. Keep the provider and API clocks synchronized. If an ID token's issue time is more than five seconds ahead of the API clock, HyperDX refuses sign-in or renewal.

By default, HyperDX can renew access without reloading the page. It stores an encrypted refresh token in MongoDB when the provider supplies one with a session ID (`sid`) and a positive access-token lifetime. Renewal requires a fresh signed ID token with the same identity and session, verified email and current group.

**Renewal stops at the earlier of the original ID-token expiry and the initial access-token expiry.** For example, a five-minute ID token allows at most five minutes before another sign-in. If renewal is unavailable or disabled, the first protected request after the membership window expires requires another sign-in. The UI can reload and Keycloak may reuse its single sign-on session. A provider outage can return 503. Results already on screen can remain visible.

Before rolling out to a team, have a reader run a filtered search and keep a dashboard open in another tab for longer than the initial token lifetime. Run both queries again. Check that the filters and dashboard return, and record any reloads or password prompts that interrupt the investigation.

**On shared devices, confirm sign-out at the identity provider.** HyperDX closes its own session first, then redirects to the provider by default. This can sign you out of other applications. If the provider has no logout endpoint or the redirect is disabled, sign out there separately.

If several readers share an IP address, check that your trusted proxy forwards client addresses correctly. Size `OIDC_LOGIN_MAX_PER_MINUTE` for peak traffic behind the same address. On HTTP 429, wait for the displayed interval and reload the sign-in page.

## Build and test the source

From this checkout, use Node.js 22.12 or newer, npm, Docker with Buildx and Compose, Bash, jq, curl, tar and Python 3.

```sh
npm ci --ignore-scripts
npm test
npm audit
bash tests/release.sh
./build.sh
npm run test:keycloak
```

The build downloads [pinned ClickStack source](https://github.com/ClickHouse/ClickStack/tree/041c19bc547bca37308aecc17da141c8340e1d35), applies [the integration](prepare.py) and builds `hyperdx-oidc:2.47.0`. It prints the temporary checkout path and removes it on exit. ClickStack's TypeScript compiler applies [the read-only UI changes](reader-ui.cjs) during the build. If the component structure changes, the build reports the affected file and the failed match. When upgrading ClickStack, review these matches and the server integration in `prepare.py`.

The [browser suite](tests/keycloak/browser.cjs) runs on a private Compose network with real Keycloak, MongoDB, ClickHouse and Chromium. It checks the defaults and explicit opt-outs, shared IP limits, read-only controls, overlapping sign-ins, callback replay, PKCE, nonce, client binding, logout and withdrawal of group access. A reader must see `lo-observation`, see a count of one on the dashboard tile and receive 403 for the other site's table. The test realm uses a 30-second membership window and a 45-second token lifetime to exercise renewal and the subsequent sign-in. The suite publishes no host ports and removes its containers and volumes on exit.

## License

This repository's integration code is licensed under [Apache-2.0](LICENSE). [ClickStack](https://github.com/ClickHouse/ClickStack/blob/041c19bc547bca37308aecc17da141c8340e1d35/LICENSE) retains its MIT license.
