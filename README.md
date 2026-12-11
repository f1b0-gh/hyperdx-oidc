# hyperdx-oidc

Native OpenID Connect sign-in for the self-hosted HyperDX UI and API in ClickStack 2.47.0. Each site runs its own instance, OIDC client, MongoDB database and scoped ClickHouse reader. HyperDX uses its existing Passport session after sign-in. The OpenTelemetry Collector keeps its own credentials.

## Published image

The Linux x86-64 image for ClickStack **2.47.0** was published on December 6,
2026 from [`4977bf7cf391`](https://github.com/f1b0-gh/hyperdx-oidc/commit/4977bf7cf3914ee8864dfd98888730cd2908d93b). The `2.47.0` and
`sha-4977bf7cf3914ee8864dfd98888730cd2908d93b` tags resolved to the same
manifest in the [publication run](https://github.com/f1b0-gh/hyperdx-oidc/actions/runs/47640690353).
Pull by digest for a reproducible installation.

```sh
docker pull ghcr.io/f1b0-gh/hyperdx-oidc@sha256:afb70ea792ad15044f0d2b09c259f2e284c6415d4d7e536529d6bd592f75c27c
```

## Configure a site

Register a confidential web client with the identity provider. Enable authorization code, require S256 PKCE, and register exactly one callback. For Observe LO it is `https://observe-lo.gnappy.org/api/oidc/callback`. In Keycloak, map full group paths to a `groups` array in the ID token and enable the standard email and profile scopes.

| Setting | Observe LO value or meaning |
| --- | --- |
| `FRONTEND_URL` | `https://observe-lo.gnappy.org` |
| `OIDC_ISSUER` | `https://login.gnappy.org/realms/testarchi` |
| `OIDC_CLIENT_ID` | `observe-lo` |
| `OIDC_CLIENT_SECRET` | Site client secret from the deployment secret store |
| `OIDC_REQUIRED_GROUP` | `/observe-lo-read` |
| `OIDC_TEAM_ID` | The existing site team’s 24-character lowercase MongoDB ObjectId, or a new ID chosen once for a fresh database |
| `OIDC_SESSION_MAX_AGE_SECONDS` | Defaults to 60. The supported range is 1–3600 |
| `EXPRESS_SESSION_SECRET` | A random secret of at least 32 characters, shared by this site's replicas |
| `MONGO_URI`, `DEFAULT_CONNECTIONS`, `DEFAULT_SOURCES` | Standard HyperDX configuration. Give the connection user SELECT on the site's approved views and enforce read-only SQL in ClickHouse. The fixture uses a SELECT-only user with `readonly=2` so HyperDX can set per-query output formatting |

Use HTTPS on the public origin and the issuer. Forward the original HTTPS scheme from the trusted proxy and restrict the API, database ports and OpAMP endpoint to the private network. Configure HyperDX's usual token encryption key and separate collector credentials.

## Use a database reader certificate

Configure these three variables on the API process to enable certificate authentication on the SQL proxy.

| Setting | Example |
| --- | --- |
| `CLICKHOUSE_MTLS_ORIGIN` | `https://clickhouse:18443`, the single enrolled HTTPS origin |
| `CLICKHOUSE_MTLS_USER` | `observe_lo_reader`, the ClickHouse certificate user with SELECT on the site's approved views |
| `CLICKHOUSE_MTLS_DIRECTORY` | `/run/site-reader/active`, an absolute path to the active credential generation |

Give the saved HyperDX connection the same origin and username and leave the password empty. Keep the private key in a read-only workload mount. Each generation contains `ca.pem` for authenticating the database server, `cert.pem` for the reader certificate chain, and `key.pem` accessible only to the API service. Include the configured hostname or IP in the server certificate's SAN. The SQL proxy uses TLS 1.3, verifies the server, sets the certificate-authentication headers, and refuses a different origin, reader or upstream redirect. These credentials belong to the database connection. Keycloak uses its own keys.

Mount the **parent** of the active symlink. Write the three files to a new generation directory, authorize its distinct client subject in ClickHouse, then atomically replace the symlink. The next query opens a new TLS connection and reads the selected generation. Keep the old directory through in-flight handshakes. Remove the retired subject from the database user and test its leaf separately. A shared authorized CN would allow both leaves. A query already in progress can finish under its original authorization.

## Build and initialize

Run `./build.sh` with Docker Buildx, curl, tar and Python 3 available. It downloads the source archive for upstream commit `041c19bc547bca37308aecc17da141c8340e1d35`, applies the HyperDX changes and builds `hyperdx-oidc:2.47.0`. It prints the temporary checkout path and removes it on exit.

On a new installation, run a single bootstrap job with this image and the application's MongoDB and defaults configuration. The command inside the container is `node /app/packages/api/bin/oidc-bootstrap.cjs`. Set the entrypoint to `node` when overriding the image's normal entrypoint. The job creates the configured team with HyperDX defaults. You can rerun it after an interrupted bootstrap. For an existing installation, point `OIDC_TEAM_ID` at its sole team.

Start the application using the image's default entrypoint. Visiting the UI sends the browser to the issuer. The operator must have verified email and the exact site group. Identity is keyed by issuer and subject. An email collision with a pre-existing account refuses sign-in and requires an administrator to resolve the conflict.

## What access lasts

The server uses panva’s `openid-client` for discovery, S256 PKCE and code redemption. It checks the ID token with the issuer's signing keys and requires the expected audience, nonce and browser-bound state. A callback transaction can be consumed once and expires in five minutes. [openid-client](https://github.com/panva/openid-client)

The read-only UI admits a protected request until the earlier of ID-token expiry and the configured maximum age from token issuance. At that deadline the API returns 401 and the UI starts another code flow. Keycloak can reuse its SSO session and must issue a fresh membership claim. No refresh token is retained. The bound applies to new requests. A previously downloaded result can remain on screen. New sign-ins during an issuer outage fail closed. Local passwords, enrollment, invitations, connection administration and bearer-key API access are closed on this image.

## Verify

`npm test` runs the local authorization policy checks. After building the image, run `npm run test:keycloak` to launch a private Compose network with real Keycloak, MongoDB, ClickHouse and Chromium. The suite drives the normal HyperDX login page, challenges the PKCE, nonce and client binding, replays a callback, reads a known LO row, attempts a cross-site read, and withdraws a group while a session is open. The fixture uses disposable credentials, publishes no host ports and removes its containers and volumes on exit.

Run `npm run test:reader-tls` after the build to repeat the browser scenario against a certificate-only database reader. It also checks client identity and redirect handling in the built SQL proxy. `npm test` exercises rotation, withdrawal and destination binding with synthetic P-384 certificates.
