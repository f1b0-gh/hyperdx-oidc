# hyperdx-oidc

Teams that share observability data often need to let people investigate a site without changing its configuration. This image adds OpenID Connect sign-in to self-hosted HyperDX in ClickStack 2.47.0 and gives one identity-provider group **read-only access** to one site. Readers can query approved ClickHouse data and open existing dashboards and saved searches.

Readers cannot create or edit dashboards, saved searches, alerts or favorites. The API also denies reads of alerts, the team member list and preset dashboard filters. HyperDX can still show controls for these operations. They return HTTP 403. Use a separate instance, OIDC client, MongoDB database and restricted ClickHouse reader for each site. The OpenTelemetry Collector keeps its own credentials.

[Architecture](ARCHITECTURE.md)

## Published image

The [December 12 publication](https://github.com/f1b0-gh/hyperdx-oidc/actions/runs/49020953690)
built the Linux x86-64 image from [`029f33c8`](https://github.com/f1b0-gh/hyperdx-oidc/commit/029f33c82b4c7947e6b9481d0baf8229e3be3075).
The registry returned the same manifest for `2.47.0` and
`sha-029f33c82b4c7947e6b9481d0baf8229e3be3075` on December 31, 2026.
The version names the upstream ClickStack release. Use the digest to select this build.

```sh
docker pull ghcr.io/f1b0-gh/hyperdx-oidc@sha256:de9b701f93a38bdbf29cecd72d73b44279019887492fa90d94d34b29e0a3e02a
```

This image supports optional session renewal. The [December 6 build](https://github.com/f1b0-gh/hyperdx-oidc/commit/4977bf7cf3914ee8864dfd98888730cd2908d93b) ignores that setting. The published December 12 build ties pending sign-ins to the Passport session, so overlapping sign-ins can produce HTTP 400. It signs out of HyperDX only. See [the source build](#build-and-test-the-source) for differences.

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
| `OIDC_REVALIDATE_SESSION` | Defaults to off. Set to `1` for [server-side renewal](#session-lifetime-and-sign-out) |
| `EXPRESS_SESSION_SECRET` | Random secret of at least 32 characters, shared by this site's replicas |
| `MONGO_URI`, `DEFAULT_CONNECTIONS`, `DEFAULT_SOURCES` | Standard HyperDX configuration. Use a SELECT-only connection restricted to approved views |
| `DASHBOARD_PROVISIONER_DIR` | Optional directory of dashboard JSON files mounted in the container. The [upstream entrypoint](https://github.com/ClickHouse/ClickStack/blob/041c19bc547bca37308aecc17da141c8340e1d35/docker/hyperdx/entry.prod.sh) starts the provisioner on startup |

Use HTTPS on the public origin and the issuer. Forward the original scheme from a trusted proxy. Restrict the API, database ports and OpAMP endpoint to the private network. Configure HyperDX's token encryption key and separate collector credentials. The query proxy forwards SQL, so **ClickHouse must enforce read privileges**. The [test fixture](tests/keycloak/fixture.sql) uses SELECT on one table with `readonly=2` to allow per-query formatting.

## Initialize and sign in

Run a single bootstrap job with the application image, MongoDB configuration and named defaults. Override the container entrypoint with `node` and pass `/app/packages/api/bin/oidc-bootstrap.cjs` as its argument. The job creates the configured team and defaults. You can rerun it after an interrupted bootstrap. For an existing installation, use the ID of its sole team.

Start the application with the default entrypoint and open the UI. Sign in with a verified email and the exact group. A successful login opens Search. HyperDX matches the account by issuer and subject. An email collision with another account requires an administrator to resolve it. [How a request is authorized](ARCHITECTURE.md) traces the login and the first data query.

## Session lifetime and sign-out

By default, the server retains no refresh token. Authorization ends at ID-token expiry or the configured age from issuance, whichever comes first. The next protected request returns 401 and the UI starts another sign-in. Keycloak may reuse its single sign-on session. The published image restores Search and dashboard URLs up to 2,048 characters and otherwise opens Search. Results already on screen can remain visible.

With `OIDC_REVALIDATE_SESSION=1`, HyperDX can store an encrypted refresh token in MongoDB. The provider must issue a session ID (`sid`), a refresh token and a positive access-token lifetime. Renewal requires a fresh signed ID token with the same identity and session, verified email and current group. The original ID-token expiry and initial access-token lifetime cap renewal. Missing evidence or rejected membership requires another sign-in. A provider outage can return 503.

**On shared devices, sign out at the identity provider too.** Local logout destroys the HyperDX session. Signing back in may take no password.

## Build and test the source

From this checkout, use Node.js 22.12 or newer, npm, Docker with Buildx and Compose, curl, tar and Python 3.

```sh
npm ci --ignore-scripts
npm test
npm audit
./build.sh
npm run test:keycloak
```

The build downloads [pinned ClickStack source](https://github.com/ClickHouse/ClickStack/tree/041c19bc547bca37308aecc17da141c8340e1d35), applies [the integration](prepare.py) and builds `hyperdx-oidc:2.47.0`. It prints the temporary checkout path and removes it on exit. Review the patch points when changing the upstream revision.

This checkout uses a separate five-minute cookie per login attempt, accepts up to five seconds of issuer clock lead, and restores additional reader pages including saved searches, traces and services. The decoded return path limit is 8,192 characters. Proxy request limits can be lower. Set **`OIDC_LOGOUT_PROVIDER=1` on a source build** to offer [provider sign-out](ARCHITECTURE.md#sign-out). The published digest above lacks this option.

The [browser suite](tests/keycloak/browser.cjs) runs on a private Compose network with real Keycloak, MongoDB, ClickHouse and Chromium. It checks both session modes, overlapping sign-ins, callback replay, PKCE, nonce, client binding, logout and withdrawal of group access. A reader must see `lo-observation` and receive 403 for the other site's table. The suite publishes no host ports and removes its containers and volumes on exit.

## License

This repository's integration code is licensed under [Apache-2.0](LICENSE). [ClickStack](https://github.com/ClickHouse/ClickStack/blob/041c19bc547bca37308aecc17da141c8340e1d35/LICENSE) retains its MIT license.
