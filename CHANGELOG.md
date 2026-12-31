# HyperDX OIDC changelog

Use the digest for deployments. Each OIDC release has its own revision within the pinned ClickStack version. The first numbered release identifies the existing tested image.

## 2.47.0-oidc.1

Released build from [December 31, 2026](https://github.com/f1b0-gh/hyperdx-oidc/actions/runs/52958536276) at [`a8cfe709`](https://github.com/f1b0-gh/hyperdx-oidc/commit/a8cfe70905bf627a3eae1d07a98546ebac63637e).

```text
ghcr.io/f1b0-gh/hyperdx-oidc@sha256:7db96e8a105071d6b88c4e23ce3ed5867d23df039daf11ffcf2b59b5cb8648ad
```

### Upgrade decisions

| Change | How to retain the previous behavior |
| --- | --- |
| Server-side renewal now stores eligible refresh tokens encrypted in MongoDB. The original ID and access token lifetimes still cap renewal. | Set `OIDC_REVALIDATE_SESSION=0`. |
| Sign-out now redirects to the provider when supported. Confirming it can sign the reader out of other applications. | Set `OIDC_LOGOUT_PROVIDER=0` for local sign-out. |
| Each API process now accepts 600 sign-in starts per minute from one IP address. | Set `OIDC_LOGIN_MAX_PER_MINUTE=60` for the previous limit. |

### Other changes

- The main read-only views hide editing, alert and favorite controls. The API continues to deny writes.
- HTTP 429 responses tell readers when to retry. Authentication logs distinguish known provider and network errors without logging token contents.

See [session lifetime and sign-out](README.md#session-lifetime-and-sign-out) before rolling out the image.

## Earlier unnumbered build

The [December 31 build from `4f26707d`](https://github.com/f1b0-gh/hyperdx-oidc/actions/runs/52950962776) supported overlapping sign-ins. Session renewal and provider sign-out were opt-in. The legacy `2.47.0` tag alone cannot identify those defaults.

```text
ghcr.io/f1b0-gh/hyperdx-oidc@sha256:3bea8b6d8df27df6eec075650b8325db0ba5f98356b1ad535551eaa25e2e48ee
```
