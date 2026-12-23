// Ask Muse button: global, at the top of the page next to the tab bar,
// and tab-aware — its label and the copied prompt name the open tab
// (and the active tag filter, when one is set).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const pub = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

test('ask Muse button sits in the header, not the footer', () => {
  const html = pub('index.html');
  const header = html.slice(html.indexOf('<header>'), html.indexOf('</header>'));
  assert.match(header, /id="ask-Muse"/);
  assert.match(header, /Ask Muse — GTD lists/); // GTD is the default tab
  // After the tab bar, before the filters/board.
  assert.ok(header.indexOf('id="views"') < header.indexOf('id="ask-Muse"'));
  assert.ok(html.indexOf('id="ask-Muse"') < html.indexOf('id="filters"'));
});

test('ask Muse label and prompt follow the open tab and tag filter', () => {
  const js = pub('app.js');
  assert.match(js, /VIEW_LABELS = \{ areas: 'Areas', gtd: 'GTD lists', projects: 'Projects' \}/);
  assert.match(js, /About my Muse Dash — \$\{VIEW_LABELS\[view\]\} tab/);
  assert.match(js, /filtered by tag/);
  assert.match(js, /Ask Muse — \$\{VIEW_LABELS\[view\]\}/);
  // Re-rendering (tab switch, tag filter) refreshes the button.
  const renderBody = js.slice(js.indexOf('function render()'));
  assert.ok(renderBody.indexOf('updateAskButton();') <
    renderBody.indexOf("document.getElementById('tag-filters')"));
});
