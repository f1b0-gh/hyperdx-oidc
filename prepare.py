"""Apply the native login integration to an isolated, pinned ClickStack checkout."""
import sys
from pathlib import Path


def replace_once(contents, marker, replacement):
    if contents.count(marker) != 1:
        raise ValueError(f"Expected one upstream integration point: {marker!r}")
    return contents.replace(marker, replacement)


def prepare(root):
    api = root / "packages/api/src/api-app.ts"
    proxy = root / "packages/api/src/routers/api/clickhouseProxy.ts"
    frontend = root / "packages/app/src/AuthPage.tsx"
    transport = root / "packages/common-utils/src/clickhouse/browser.ts"
    public_config = root / "packages/app/pages/api/config.ts"
    dockerfile = root / "docker/hyperdx/Dockerfile"
    original = api.read_text()
    session = "app.use(session(sess));"
    api_text = replace_once(original, session, """
// Host-only cookie, isolated from other Observe sites on the same parent domain.
delete sess.cookie.domain;
sess.cookie.secure = new URL(config.FRONTEND_URL).protocol === 'https:';
sess.name = sess.cookie.secure
  ? '__Host-hyperdx.sid' : 'hyperdx.sid';
""" + session)
    mount = "app.use(passport.session());\n}"
    api_text = replace_once(api_text, mount, mount + """
require('/opt/hyperdx-oidc/src/hyperdx.cjs').install(app, {
  express,
  rateLimiter: require('./utils/rateLimiter').default,
  User: require('./models/user').default,
  Team: require('./models/team').default,
  localMode: config.IS_LOCAL_APP_MODE,
});
""")
    if frontend.read_text().count("export default function AuthPage(") != 1:
        raise ValueError("HyperDX login and registration component changed")
    docker = dockerfile.read_text()
    if docker.count(" AS prod\n") != 1 or docker.count(" AS node_base\n") != 1:
        raise ValueError("Upstream image stages changed")
    app_source = "COPY --from=app ./src ./packages/app/src"
    docker = replace_once(docker, app_source, app_source + """
COPY --from=oidc /reader-ui.cjs ./packages/app/reader-ui.cjs
RUN node ./packages/app/reader-ui.cjs ./packages/app/src""")
    config_text = replace_once(public_config.read_text(),
                               "    apiKey: HDX_EXPORTER_ENABLED ? HDX_API_KEY : undefined,\n", "")
    config_text = replace_once(config_text, "  HDX_API_KEY,\n", "")
    config_text = replace_once(config_text, "  HDX_EXPORTER_ENABLED,\n", "")
    transport_text = replace_once(transport.read_text(), "  return fetch(input, init);", """
  return fetch(input, init).then(response => {
    if (response.status === 401 &&
        response.headers.get('X-HyperDX-Reauthenticate') === '1' &&
        !renewingOidcSession) {
      renewingOidcSession = true;
      const start = new URL('/api/oidc/login', window.location.origin);
      start.searchParams.set('returnTo', window.location.pathname + window.location.search + window.location.hash);
      window.location.replace(start.href);
    }
    return response;
  });""")
    transport_text = replace_once(transport_text, "const standardModeFetch:", "let renewingOidcSession = false;\nconst standardModeFetch:")
    upstream = "        observeUpstreamResponse(proxyRes, res);"
    proxy_text = replace_once(proxy.read_text(), upstream, upstream + """
        // ClickHouse reports ACCESS_DENIED as HTTP 500 for a scoped reader.
        if (proxyRes.statusCode === 500 &&
            proxyRes.headers['x-clickhouse-exception-code'] === '497') {
          proxyRes.statusCode = 403;
          proxyRes.statusMessage = 'Forbidden';
        }""")
    proxy.write_text(proxy_text)
    transport.write_text(transport_text)
    public_config.write_text(config_text)
    api.write_text(api_text)
    frontend.write_text("""import { useEffect } from 'react';

export default function AuthPage(_props: { action: 'login' | 'register' }) {
  useEffect(() => {
    const start = new URL('/api/oidc/login', window.location.origin);
    try {
      const destination = sessionStorage.getItem('hdx-login-redirect-url');
      sessionStorage.removeItem('hdx-login-redirect-url');
      if (destination) start.searchParams.set('returnTo', destination);
    } catch { /* Storage is optional for sign-in. */ }
    window.location.replace(start.href);
  }, []);
  return <a href="/api/oidc/login">Sign in with OpenID Connect</a>;
}
""")
    dockerfile.write_text(docker + """
FROM node_base AS oidc_dependencies
WORKDIR /opt/hyperdx-oidc
COPY --from=oidc /package.json /package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM prod AS hyperdx-oidc
LABEL org.opencontainers.image.source="https://github.com/f1b0-gh/hyperdx-oidc" \\
      org.opencontainers.image.title="HyperDX OIDC" \\
      org.opencontainers.image.licenses="MIT AND Apache-2.0"
COPY LICENSE /usr/share/licenses/clickstack/LICENSE
COPY --from=oidc /LICENSE /usr/share/licenses/hyperdx-oidc/LICENSE
COPY --from=oidc_dependencies /opt/hyperdx-oidc/node_modules /opt/hyperdx-oidc/node_modules
COPY --from=oidc /src /opt/hyperdx-oidc/src
COPY --from=oidc /bootstrap.cjs /app/packages/api/bin/oidc-bootstrap.cjs
""")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
