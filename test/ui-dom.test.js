// Runs the real UI scripts in jsdom: the server UI against a stubbed
// /api/state, and the static demo against its own localStorage store.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

async function boot(dir, fetchState) {
  const html = read(dir, 'index.html').replace('<script src="app.js"></script>', '');
  const { window } = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  if (fetchState) {
    window.fetch = async () => ({ ok: true, json: async () => structuredClone(fetchState) });
  }
  // Expose the store/render hooks the tests drive directly.
  window.eval(`${read(dir, 'app.js')}\n;window.app = { refresh, getState: () => state,
    store: typeof updateProject === 'function' ? { createItem, updateItem, getTimeline } : null };`);
  await settle();
  const $ = sel => window.document.querySelector(sel);
  return {
    window, $, app: window.app,
    toggle: key => $(`[data-group="${key}"]`),
    view: name => $(`#views [data-view="${name}"]`).click(),
    // Headlines of the cards under a group's header.
    cards: key => [...$(`[data-group="${key}"]`).closest('section').querySelectorAll('.card .headline')]
      .map(e => e.textContent),
  };
}
const settle = () => new Promise(r => setTimeout(r, 10));

// The demo's seeded state, plus an item left open in the done project, is
// also the server UI's fixture, so both run the same assertions.
async function bootBoth() {
  const demo = await boot('docs');
  const done = demo.app.getState().projects.find(p => p.status === 'done');
  assert.ok(done, 'the demo seeds a done project');
  demo.app.store.createItem({ headline: 'Left open', project_id: done.id, gtd_list: 'doing' });
  await demo.app.refresh();
  const server = await boot('public', JSON.parse(JSON.stringify(demo.app.getState())));
  return { uis: [demo, server], done };
}

test('open items without an area still show in the Areas view', async () => {
  const { uis } = await bootBoth();
  for (const ui of uis) {
    ui.view('areas');
    assert.deepStrictEqual(ui.cards('area:none'), ['Left open']);
  }
});

test('groups fold and unfold, keep state across views, and keep focus', async () => {
  const { uis } = await bootBoth();
  for (const ui of uis) {
    assert.ok(ui.cards('doing').length > 0);
    ui.toggle('doing').click();
    assert.strictEqual(ui.toggle('doing').getAttribute('aria-expanded'), 'false');
    assert.deepStrictEqual(ui.cards('doing'), []);
    assert.strictEqual(ui.window.document.activeElement, ui.toggle('doing'));
    ui.view('areas');
    ui.view('gtd');
    assert.deepStrictEqual(ui.cards('doing'), []);
    ui.toggle('doing').click();
    assert.ok(ui.cards('doing').length > 0);
  }
});

test('rename button appears on GTD headers only', async () => {
  const { uis } = await bootBoth();
  for (const ui of uis) {
    const count = () => ui.window.document.querySelectorAll('.group-rename').length;
    assert.strictEqual(count(), 6);
    ui.view('areas');
    assert.strictEqual(count(), 0);
    ui.view('projects');
    assert.strictEqual(count(), 0);
  }
});

test('done projects start folded, signal open items, and open in one step', async () => {
  const { uis, done } = await bootBoth();
  for (const ui of uis) {
    ui.view('projects');
    const header = ui.toggle('projects:done');
    assert.strictEqual(header.getAttribute('aria-expanded'), 'false');
    assert.match(header.textContent, /Done & archived \(1\) · 1 open item$/);
    assert.match(header.getAttribute('aria-label'), /1 open item$/);
    assert.strictEqual(ui.toggle(`project:${done.id}`), null);
    header.click();
    assert.ok(ui.cards(`project:${done.id}`).includes('Left open'));
  }
});

test('Projects keeps each row\'s horizontal scroll across renders', async () => {
  const { uis, done } = await bootBoth();
  for (const ui of uis) {
    ui.view('projects');
    const row = () => ui.$('.project-columns[data-section="projects:ongoing"]');
    row().scrollLeft = 120;
    const old = row();
    ui.toggle('project:none').click();
    assert.notStrictEqual(row(), old); // rebuilt
    assert.strictEqual(row().scrollLeft, 120);
    ui.toggle('projects:done').click();
    assert.strictEqual(row().scrollLeft, 120);
    assert.strictEqual(ui.$('.project-columns[data-section="projects:done"]').scrollLeft, 0);
    ui.view('gtd');
    ui.view('projects');
    assert.strictEqual(row().scrollLeft, 120);
  }
});

test('demo: ↓ moves the first Doing item even when sort_order ties', async () => {
  const demo = await boot('docs');
  const [first, second] = demo.cards('doing');
  const item = demo.app.getState().items.find(i => i.headline === first);
  const before = demo.app.store.getTimeline(item.id).length;
  demo.toggle('doing').closest('section').querySelector('[data-move="down"]').click();
  await settle();
  assert.deepStrictEqual(demo.cards('doing').slice(0, 2), [second, first]);
  assert.strictEqual(demo.app.store.getTimeline(item.id).length, before + 1);
});
