# Signing in to a site-local HyperDX instance

An operator signs in through an OpenID Connect provider and uses the existing HyperDX session for later requests. Each site keeps its own client, session data and scoped database reader.

## One operation

The [HyperDX integration](src/hyperdx.cjs) connects the sign-in flow to Passport. The [policy implementation](src/policy.cjs) evaluates the identity for this site. Accepted identities enter a site session. Later requests can trigger a session renewal.

```mermaid
flowchart TD
    U[Browser] -->|Sign in| H[HyperDX]
    H -->|OIDC| I[Identity provider]
    I -->|Identity| P[Site policy]
    P -->|Accept| S[Passport session]
    S -->|Persist| M[(Site MongoDB)]
```

## State and failure handling

The [renewal code](src/session-renewal.cjs) coordinates session updates with the site’s persistent store. The identity provider owns the account. The application owns the local session and its access decision. The telemetry collector uses separate credentials.

A rejected identity must not open a session. The [policy tests](tests/policy.test.cjs) exercise admission and the [renewal tests](tests/session-renewal.test.cjs) cover what happens when an existing session needs a new decision.
