"""Apply the native login integration to an isolated, pinned ClickStack checkout."""
import sys
from pathlib import Path


def replace_once(contents, marker, replacement):
    if contents.count(marker) != 1:
        raise ValueError(f"Expected one upstream integration point: {marker!r}")
    return contents.replace(marker, replacement)


def configure_database_proxy(contents):
    marker = "const proxyMiddleware: RequestHandler ="
    contents = replace_once(contents, marker, """const databaseTls = require('/opt/hyperdx-oidc/src/reader-tls.cjs').readerTls(process.env);

""" + marker)
    marker = "    changeOrigin: true,"
    contents = replace_once(contents, marker, marker + """
    ...(databaseTls ? { agent: databaseTls.agent, followRedirects: false } : {}),""")
    marker = "      const { searchParams, pathname } = parsedUrl;"
    contents = replace_once(contents, marker, marker + """
      databaseTls?.checkQuery(searchParams);""")
    marker = "      return _req._hdx_connection.host;"
    contents = replace_once(contents, marker,
                            "      return databaseTls ? databaseTls.target(_req._hdx_connection) : _req._hdx_connection.host;")
    marker = "        if (_req.method !== 'POST') {"
    contents = replace_once(contents, marker, "        databaseTls?.setHeaders(proxyReq);\n\n" + marker)
    marker = "        observeUpstreamResponse(proxyRes, res);"
    return replace_once(contents, marker, marker + """
        if (databaseTls && proxyRes.statusCode && proxyRes.statusCode >= 300 && proxyRes.statusCode < 400) {
          delete proxyRes.headers.location;
          proxyRes.statusCode = 502;
        }""")


def prepare(root):
    proxy = root / "packages/api/src/routers/api/clickhouseProxy.ts"
    api = root / "packages/api/src/api-app.ts"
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
  User: require('./models/user').default,
  Team: require('./models/team').default,
  localMode: config.IS_LOCAL_APP_MODE,
});
""")
    if "export default function AuthPage(" not in frontend.read_text():
        raise ValueError("HyperDX login and registration component changed")
    docker = dockerfile.read_text()
    if " AS prod\n" not in docker or " AS node_base\n" not in docker:
        raise ValueError("Upstream image stages changed")
    config_text = replace_once(public_config.read_text(),
                               "    apiKey: HDX_EXPORTER_ENABLED ? HDX_API_KEY : undefined,\n", "")
    config_text = config_text.replace("  HDX_API_KEY,\n", "").replace("  HDX_EXPORTER_ENABLED,\n", "")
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
    proxy.write_text(configure_database_proxy(proxy.read_text()))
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
      org.opencontainers.image.title="HyperDX OIDC"
COPY --from=oidc_dependencies /opt/hyperdx-oidc/node_modules /opt/hyperdx-oidc/node_modules
COPY --from=oidc /src /opt/hyperdx-oidc/src
COPY --from=oidc /bootstrap.cjs /app/packages/api/bin/oidc-bootstrap.cjs
""")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
