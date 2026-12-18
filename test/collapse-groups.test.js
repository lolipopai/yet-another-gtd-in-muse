// GTD-list groups collapse/expand from their header: groups start
// expanded, each toggles independently, and the state is client-side
// only — nothing persisted, no API call.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pub = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

test('groups start expanded and toggle per group, client-side only', () => {
  const js = pub('app.js');
  // Empty set = every group expanded on load.
  assert.match(js, /const collapsedGroups = new Set\(\);/);
  const toggle = js.slice(js.indexOf('function toggleGroup'),
    js.indexOf('const VIEW_LABELS'));
  assert.match(toggle, /collapsedGroups\.has\(key\)/);
  assert.match(toggle, /collapsedGroups\.delete\(key\)/);
  assert.match(toggle, /collapsedGroups\.add\(key\)/);
  // View state only: no persistence, no server round-trip.
  assert.doesNotMatch(toggle, /localStorage|api\(/);
});

test('GTD group headers are toggles; collapsed groups hide their items', () => {
  const js = pub('app.js');
  const column = js.slice(js.indexOf('function column('),
    js.indexOf('function render()'));
  // Whole header — chevron, name, count — is the button.
  assert.match(column, /class="group-toggle"/);
  assert.match(column, /aria-expanded="\$\{!collapsed\}"/);
  assert.match(column, /aria-label="\$\{collapsed \? 'Expand' : 'Collapse'\} group:/);
  assert.match(column, /collapsed \? '▸' : '▾'/);
  assert.match(column, /\$\{esc\(title\)\} \(\$\{items\.length\}\)/);
  assert.match(column, /onclick = \(\) => toggleGroup\(groupKey\)/);
  // Collapsed: return before any card is appended.
  assert.ok(column.indexOf('if (collapsed) return col;') <
    column.indexOf('items.filter(visible)'));
});

test('only the GTD view passes a group key', () => {
  const js = pub('app.js');
  const render = js.slice(js.indexOf('function render()'),
    js.indexOf('async function loadTimeline'));
  // Next Actions … Archive each get their list key as the group key.
  assert.match(render,
    /column\(label, state\.items\.filter\(i => i\.gtd_list === k\), k\)/);
  // Areas and Projects columns stay plain headers (no group key):
  // exactly one column() call in render passes a third argument.
  assert.match(render, /column\(a\.name, state\.items\.filter\(i => i\.area_id === a\.id && !closed\(i\)\)\)/);
  assert.match(render, /column\(`\$\{p\.name\} \[\$\{p\.status\}\]`, items\)/);
  assert.strictEqual((render.match(/, k\)\)/g) || []).length, 1);
});
