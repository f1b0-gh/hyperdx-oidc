# How HyperDX authorizes a reader

This describes an image built from this checkout. See the [published image](README.md#published-image) for the version available from the registry.

The identity provider owns the account. HyperDX applies the site's [admission policy](src/policy.cjs) before opening a Passport session in the site's MongoDB database. The telemetry collector uses separate credentials.

```mermaid
flowchart TD
    accTitle: Signing in to a site-local HyperDX instance
    accDescr: HyperDX exchanges a code with the provider and checks site policy before storing the reader's session. A denied reader receives HTTP 403.
    U[Browser] -->|HTTPS callback| H[HyperDX API]
    H -->|Redeem code over HTTPS| I[Identity provider]
    I -->|Signed ID token| H
    H -->|Check verified claims| P[Site policy]
    P -->|Accept| S[Passport session]
    P -->|Deny| D[HTTP 403]
    S -->|Persist| M[(Site MongoDB)]
```

[Policy tests](tests/policy.test.cjs) cover missing membership and unverified email. The [browser suite](tests/keycloak/browser.cjs) checks that a rejected login leaves the reader without access.

## From sign-in to a query

1. A reader opens a saved search. The [UI integration](prepare.py) sends the browser to `/api/oidc/login` with the local path. [The login handler](src/hyperdx.cjs) creates a nonce, state and PKCE verifier. MongoDB holds the pending attempt and a digest of a random browser secret. A [host-only, HTTP-only cookie](src/login-state.cjs) carries that secret for five minutes. Each attempt has its own cookie, so two tabs can finish in either order. Anonymous starts do not create Passport sessions.
2. On return, the API atomically consumes the unexpired record matching the state, browser secret, issuer and client. A missing cookie or a replay returns 400. The server uses `openid-client` to redeem the code against its configured callback and verify the ID token. [Site policy](src/policy.cjs) requires a verified email and an exact group. A wrong group, conflicting account or different team returns 403.
3. The server finds or creates the user by issuer and subject in the site's sole team. Passport rotates the session ID. The server saves a grant for this user, client, group and team. On success the browser returns to an allowed page, or to Search if the path is invalid.
4. The reader runs a query. The API checks the grant and the authenticated user before allowing `POST /clickhouse-proxy/`. ClickHouse enforces the connection user's privileges. In the [fixture](tests/keycloak/fixture.sql), a query against `lo.observations` returns the test row. The same reader cannot query `x.observations`. The proxy maps ClickHouse access error 497 to HTTP 403.

Each API process allows 600 login starts per minute per client IP by default. Set `OIDC_LOGIN_MAX_PER_MINUTE` to adjust the limit. The 429 response includes `Retry-After` in seconds. A browser with 12 pending attempts gets 429 until an attempt finishes or expires. Configure the trusted proxy to replace untrusted forwarding headers. Use a shared edge limit when running multiple replicas.

## When the grant expires

The default 60-second grant can expire sooner if the ID token expires. Sign-in and renewal both reject tokens issued more than five seconds in the future. This allowance never extends either deadline. Without renewal, the API returns 401 with `X-HyperDX-Reauthenticate` and the UI starts sign-in again.

By default, [the renewal handler](src/session-renewal.cjs) encrypts the refresh token with a key derived from the confidential client secret. The MongoDB record belongs to one Passport session, site and provider session. Replicas must share the same secret. MongoDB's TTL index removes expired records. Requests also check expiry directly.

Renewal cannot extend the original ID-token or access-token lifetime. Set `OIDC_REVALIDATE_SESSION=0` to disable renewal.

At the next membership check, one replica takes the encrypted credential out of the record before contacting the issuer. Concurrent requests wait for the result. A new signed ID token must advance the issue time and keep the original identity, client, session and membership. The server checks that the Passport session still exists before accepting the result. A successful check updates the renewal record and authorizes the current request without writing an old session back after logout.

When a reader signs in again, HyperDX deletes the previous renewal record before Passport replaces the session ID. Rejected claims require another sign-in. An uncertain exchange returns 503 and the server discards the credential to avoid reusing a possibly consumed token. OIDC diagnostics identify the stage and a fixed local reason or recognized code such as `invalid_client`, `ENOTFOUND` or `OAUTH_TIMEOUT`. Unknown errors log `Request failed`. Provider descriptions, claims and credentials stay out of these messages. [Unit tests](tests/session-renewal.test.cjs) cover concurrent replicas, expiry and logout. The [browser suite](tests/keycloak/browser.cjs) also checks renewal against Keycloak with MongoDB and no page open to follow redirects.

## Sign-out

`/api/logout` clears outstanding login cookies, destroys the local session and removes its renewal record. With `OIDC_LOGOUT_PROVIDER=0`, sign-out ends here. By default HyperDX then redirects the signed-in reader to the provider's discovered [logout endpoint](https://openid.net/specs/openid-connect-rpinitiated-1_0.html). The request sends the client ID without an ID token or a return URL. Confirm sign-out at the provider, which can affect other applications using that session.

If discovery fails or the provider does not advertise an endpoint, HyperDX displays the local sign-out notice. If the provider page is unreachable or the reader cancels, the local session remains closed. On a shared device, verify that the provider session has ended before leaving.

## Image identity

The [publication workflow](.github/workflows/publish.yml) runs the dependency audit, unit tests and browser suite before pushing a commit-specific image. A separate job has permission to request a GitHub Actions identity token. [The signing script](.github/sign-image.sh) compares the registry digest with the push result, signs that digest with Cosign and verifies the signature against the workflow identity on `main`.

The [release record](release.json) pairs an OIDC revision with a digest and its successful build. The manual release job checks that build and its commit-specific registry tag. It verifies the signature before creating the versioned tag. A different digest under an existing version stops the job. The [release tests](tests/release.sh) also check that the README and changelog agree with the record.
