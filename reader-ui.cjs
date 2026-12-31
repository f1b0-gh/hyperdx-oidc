'use strict';

// Run in ClickStack's builder with its own TypeScript compiler. Match JSX
// structure and props so formatting changes do not change which controls go.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function parse(file, text) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length) {
    throw Error(file + ': ' + tree.parseDiagnostics[0].messageText);
  }
  return tree;
}

function edit(page, configure) {
  const file = path.join(process.argv[2], page + '.tsx');
  let text = fs.readFileSync(file, 'utf8');
  const tree = parse(file, text);
  const nodes = [];
  function visit(node) {
    nodes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const edits = [];
  function match(label, predicate, count = 1) {
    const found = nodes.filter(predicate);
    if (found.length !== count) throw Error(page + ': expected ' + count + ' ' + label + ', found ' + found.length);
    return found;
  }
  function replace(node, value = '') {
    if (!node) throw Error(page + ': upstream component structure changed');
    let end = node.end;
    if (!value && ts.isCallExpression(node.parent)) {
      const next = ts.findNextToken(node, tree, tree);
      if (next?.kind === ts.SyntaxKind.CommaToken) end = next.end;
    }
    edits.push({start: node.getStart(tree), end, value});
  }
  const props = (name, count) => match(name, n => ts.isJsxAttribute(n) && n.name.text === name, count);
  const attr = (name, value) => match(value, n =>
    ts.isJsxAttribute(n) && n.name.text === name && n.initializer?.text === value)[0];
  const id = value => attr('data-testid', value);
  const tag = name => match(name, n => (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
    n.tagName.getText() === name)[0];
  const expression = node => ts.findAncestor(node, ts.isJsxExpression);
  const element = (node, name) => ts.findAncestor(node, n =>
    ts.isJsxElement(n) && n.openingElement.tagName.getText() === name);
  const variable = name => match(name, n => ts.isVariableDeclaration(n) && n.name.getText() === name)[0].initializer;
  const disable = flag => {
    const [option] = match(flag, n => ts.isPropertyAssignment(n) && n.name.getText() === 'enabled' &&
      ts.isPrefixUnaryExpression(n.initializer) && n.initializer.operand.getText() === flag);
    replace(option.initializer, 'false');
  };
  configure({match, replace, props, attr, id, tag, expression, element, variable, disable});

  // Keep the upstream file intact outside the selected syntax nodes.
  let boundary = text.length;
  for (const {start, end, value} of edits.sort((a, b) => b.start - a.start)) {
    if (end > boundary) throw Error(page + ': overlapping edits');
    text = text.slice(0, start) + value + text.slice(end);
    boundary = start;
  }
  parse(file, text);
  fs.writeFileSync(file, text);
}

edit('components/AppNav/AppNav', ({match, replace, tag, attr, expression}) => {
  const [filter] = match('navigation filter', n => ts.isCallExpression(n) && n.expression.getText() === 'NAV_LINKS.filter');
  replace(filter.arguments[0], 'link => !link.cloudOnly');
  for (const label of match('favorites prompts', n => ts.isJsxText(n) && n.text.trim() === 'No favorites. Star on', 2))
    replace(label, 'View all');
  replace(expression(attr('href', '/team')), '{!isCollapsed && <Text size="xs" c="dimmed" px="sm">Read-only access</Text>}');
  replace(tag('OnboardingChecklist'));
});

edit('Spotlights', ({match, replace}) => {
  for (const id of ['new-dashboard', 'alerts']) {
    const [prop] = match(id, n => ts.isPropertyAssignment(n) && n.name.getText() === 'id' && n.initializer.text === id);
    replace(prop.parent);
  }
  replace(match('settings actions', n => ts.isSpreadElement(n) && n.expression.getText() === 'settingsActions')[0]);
});

edit('components/SourceSelect', ({replace, props, variable}) => {
  replace(variable('hasMenu'), '!!onSchemaPreview');
  for (const name of ['onEdit', 'onManageSources', 'onCreate']) replace(props(name)[0]);
});

edit('components/FavoriteButton', ({match, replace}) => {
  const [button] = match('FavoriteButton', n => ts.isFunctionDeclaration(n) && n.name?.text === 'FavoriteButton');
  replace(button.body, '{\n  return null;\n}');
});

edit('DBSearchPage', ({replace, id, element, expression}) => {
  replace(element(id('saved-search-name'), 'Group'), '<Text fw={600}>{savedSearch.name}</Text>');
  replace(expression(id('save-search-button')));
  replace(expression(id('alerts-button')));
});
edit('DBChartPage', ({replace, props}) => replace(props('enableAlerts')[0], 'enableAlerts={false}'));
edit('ServicesDashboardPage/ServicesDashboardPage', ({disable, replace, id, expression}) => {
  disable('IS_LOCAL_MODE');
  replace(expression(id('edit-filters-button')));
});
edit('components/SavedSearches/SavedSearchesListPage', ({replace, props}) => {
  for (const prop of props('onDelete', 3)) replace(prop);
});
edit('components/Dashboards/DashboardsListPage', ({replace, props, id, element}) => {
  for (const prop of props('onDelete', 2)) replace(prop);
  replace(props('actions')[0]);
  replace(element(id('empty-import-dashboard-button'), 'Group'));
});

edit('DBDashboardPage', ({match, replace, id, tag, element, expression, variable, disable}) => {
  replace(variable('dashboardName'), '<Text fw={600}>{dashboard?.name}</Text>');
  for (const name of ['FavoriteButton', 'Tags', 'ResourceTerraformPopover']) replace(expression(tag(name)));
  replace(element(id('toggle-alert-annotations-menu-item'), 'Menu.Item'));
  const dropdown = element(id('export-dashboard-menu-item'), 'Menu.Dropdown');
  const [remove] = match('delete dashboard', n => ts.isJsxAttribute(n) &&
    n.name.text === 'onClick' && n.initializer?.expression?.text === 'handleDeleteDashboard');
  replace(element(tag('IconUpload'), 'Menu.Item'));
  replace(element(id('save-default-query-filters-menu-item'), 'Menu.Item'));
  replace(expression(id('remove-default-query-filters-menu-item')));
  replace(element(remove, 'Menu.Item'));
  const dividers = dropdown.children.filter(n => ts.isJsxSelfClosingElement(n) && n.tagName.getText() === 'Menu.Divider');
  for (const divider of dividers.slice(1)) replace(divider);
  replace(element(id('edit-filters-button'), 'Tooltip'));
  replace(expression(id('temporary-dashboard-banner')));
  replace(expression(id('add-dropdown-button')));
  disable('isKioskMode');
  for (const prop of match('read-only tiles', n => ts.isJsxAttribute(n) &&
    n.name.text === 'readOnly' && n.initializer?.expression?.text === 'isKioskMode', 2)) replace(prop, 'readOnly');
  for (const name of ['isDraggable', 'isResizable', 'onLayoutChange']) {
    const [prop] = match(name, n => ts.isJsxAttribute(n) && n.name.text === name &&
      n.initializer?.expression?.getText().includes('isKioskMode'));
    replace(prop, name === 'onLayoutChange' ? 'onLayoutChange={undefined}' : name + '={false}');
  }
});
