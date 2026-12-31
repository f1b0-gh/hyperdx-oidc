"""Apply the native login integration to an isolated, pinned ClickStack checkout."""
import sys
from pathlib import Path


def replace_once(contents, marker, replacement):
    if contents.count(marker) != 1:
        raise ValueError(f"Expected one upstream integration point: {marker!r}")
    return contents.replace(marker, replacement)


def reader_ui(src):
    """Keep query and navigation controls. The API independently enforces access."""
    def edit(page, start, replacement="", *, through=None, count=1):
        path = src / (page + ".tsx")
        text = path.read_text()
        if text.count(start) != count:
            raise ValueError(f"Expected {count} matches in {page} for {start!r}")
        if through is not None:
            begin = text.index(start)
            end = text.index(through, begin + len(start))
            start = text[begin:end + len(through)]
        path.write_text(text.replace(start, replacement))

    nav = "components/AppNav/AppNav"
    edit(nav, "!link.cloudOnly || !IS_LOCAL_MODE", "!link.cloudOnly")
    edit(nav, "No favorites. Star on", "View all", count=2)
    edit(nav, "{/* Team Settings (Cloud only) */}",
         '{!isCollapsed && <Text size="xs" c="dimmed" px="sm">Read-only access</Text>}',
         through="            )}")
    edit(nav, "<OnboardingChecklist onAddDataClick={openInstallInstructions} />")
    edit("Spotlights", "...settingsActions,")
    for action in ("new-dashboard", "alerts"):
        edit("Spotlights", "      {\n        id: '" + action + "',", through="\n      },")
    edit("components/SourceSelect", "!!onCreate || !!onEdit || !!onManageSources || ")
    edit("components/SourceSelect", "onEdit={onEdit}", through="onCreate={onCreate}")
    edit("components/FavoriteButton", "  const { isFavorited, toggleFavorite }",
         "  return null;", through="</Tooltip>\n  );")

    edit("DBSearchPage", '<Group justify="space-between" align="flex-end">\n            <InlineNameInput',
         '<Text fw={600}>{savedSearch.name}</Text>', through="\n          </Group>")
    edit("DBSearchPage", '{!savedSearchId ? (\n              <Button\n                data-testid="save-search-button"',
         through="</Group>\n              </Button>\n            )}")
    edit("DBChartPage", "          enableAlerts\n", "          enableAlerts={false}\n")
    services = "ServicesDashboardPage/ServicesDashboardPage"
    edit(services, "enabled: !IS_LOCAL_MODE", "enabled: false")
    edit(services, '{!IS_LOCAL_MODE && (\n              <Tooltip withArrow label="Edit Filters"',
         through="\n            )}")

    dashboards = "components/Dashboards/DashboardsListPage"
    searches = "components/SavedSearches/SavedSearchesListPage"
    for page in (dashboards, searches):
        edit(page, "onDelete={handleDelete}")
    edit(searches, "onDelete={() => handleDelete(s.id)}", count=2)
    edit(dashboards, "onDelete={() => handleDelete(d.id)}")
    edit(dashboards, 'actions={\n          <Group gap="xs" align="center">', through="\n        }")
    edit(dashboards, '<Group>\n                <Button\n                  component={Link}\n                  href="/dashboards/import"',
         through="</Group>")

    # Use the upstream read-only view for dashboard tiles and containers.
    page = "DBDashboardPage"
    edit(page, "const dashboardName = (",
         "const dashboardName = <Text fw={600}>{dashboard?.name}</Text>;",
         through="\n  );")
    edit(page, '{dashboard?.id && (\n        <FavoriteButton', through='      <Menu width={250}>',
         replacement='<Menu width={250}>')
    edit(page, "<Menu.Item\n                    leftSection={<IconTimelineEvent", through="</Menu.Item>")
    edit(page, "<Menu.Item\n            leftSection={<IconUpload", through="Delete Dashboard\n          </Menu.Item>")
    edit(page, '<Tooltip\n        withArrow\n        label="Edit filters and variables"', through="</Tooltip>")
    edit(page, "{!isKioskMode && isLocalDashboard && (", through="\n      )}")
    edit(page, '{!isKioskMode && (\n            <Menu position="top" width={200}>', through="\n          )}")
    edit(page, "readOnly={isKioskMode}", "readOnly", count=2)
    edit(page, "enabled: !isKioskMode", "enabled: false")
    edit(page, "isKioskMode ? undefined : onUngroupedLayoutChange", "undefined")
    edit(page, "isDraggable={!isKioskMode}", "isDraggable={false}")
    edit(page, "isResizable={!isKioskMode}", "isResizable={false}")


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
    reader_ui(frontend.parent)
    docker = dockerfile.read_text()
    if docker.count(" AS prod\n") != 1 or docker.count(" AS node_base\n") != 1:
        raise ValueError("Upstream image stages changed")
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
