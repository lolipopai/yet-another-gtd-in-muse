// Every group — GTD lists, areas, projects — collapses/expands from its
// header: groups start expanded (the done projects section starts folded), each
// toggles independently, and the state is client-side only — nothing
// persisted, no API call. The board opens on the GTD lists: what needs
// doing leads, areas second.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pub = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const demo = name => fs.readFileSync(path.join(__dirname, '..', 'docs', name), 'utf8');

test('groups start expanded and toggle per group, client-side only', () => {
  const js = pub('app.js');
  // Empty set = every group expanded on load.
  assert.match(js, /const collapsedGroups = new Set\(\);/);
  const toggle = js.slice(js.indexOf('function toggleGroup'),
    js.indexOf('const VIEW_LABELS'));
  assert.match(toggle, /isCollapsed\(key, defaultCollapsed\)/);
  assert.match(toggle, /collapsedGroups\.delete\(key\)/);
  assert.match(toggle, /collapsedGroups\.add\(key\)/);
  assert.match(js, /const isCollapsed = \(key, defaultCollapsed = false\) =>/);
  // View state only: no persistence, no server round-trip.
  assert.doesNotMatch(toggle, /localStorage|api\(/);
});

test('group headers are toggles; collapsed groups hide their items', () => {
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

test('GTD lists lead: default view and tab order are GTD, Areas, Projects', () => {
  for (const [js, html] of [[pub('app.js'), pub('index.html')], [demo('app.js'), demo('index.html')]]) {
    assert.match(js, /let view = 'gtd';/);
    assert.ok(html.indexOf('data-view="gtd"') < html.indexOf('data-view="areas"'));
    assert.ok(html.indexOf('data-view="areas"') < html.indexOf('data-view="projects"'));
    assert.match(html, /<button data-view="gtd" class="active">GTD<\/button>/);
  }
});

test('areas fold too; rename (✎) stays on GTD list headers only', () => {
  for (const js of [pub('app.js'), demo('app.js')]) {
    const render = js.slice(js.indexOf('function render()'),
      js.indexOf('async function loadTimeline'));
    // GTD lists: group key + rename. Areas: group key, no rename.
    assert.match(render,
      /column\(label, state\.items\.filter\(i => i\.gtd_list === k\), k, \{ rename: true \}\)/);
    assert.match(render, /column\(a\.name, state\.items\.filter\(i => i\.area_id === a\.id && !closed\(i\)\), `area:\$\{a\.id\}`, \{ scope: 'area' \}\)/);
    assert.strictEqual((render.match(/rename: true/g) || []).length, 1);
    // The ✎ button renders only when rename is set.
    const column = js.slice(js.indexOf('function column('),
      js.indexOf('function projectSection('));
    assert.match(column, /\$\{rename \? `/);
    assert.match(column, /class="group-rename"/);
  }
});

test('projects split Ongoing vs Done & archived; the latter starts folded away', () => {
  for (const js of [pub('app.js'), demo('app.js')]) {
    const render = js.slice(js.indexOf('function render()'),
      js.indexOf('async function loadTimeline'));
    assert.match(render, /projectSection\('Ongoing', ongoing, 'projects:ongoing', false,/);
    assert.match(render, /projectSection\('Done & archived', done, 'projects:done', true\)/);
    assert.match(render, /p\.status !== 'done' && p\.status !== 'archived'/);
    // Expanding a default-folded group is remembered for the session.
    assert.match(js, /const expandedGroups = new Set\(\);/);
    assert.match(js, /expandedGroups\.has\(key\) \? false : collapsedGroups\.has\(key\) \|\| defaultCollapsed/);
  }
});
