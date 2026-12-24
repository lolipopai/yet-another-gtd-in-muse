// Reordering: databases from before sort_order was board-wide hold equal
// values inside one GTD list. A move must still move, and is logged only
// when it does. setOrder arranges a list in bulk without timeline noise.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.GTD_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'test.db');
const store = require('../db');

const inList = list => store.getState().items.filter(i => i.gtd_list === list).map(i => i.headline);
const inArea = id => store.getState().items.filter(i => i.area_id === id).map(i => i.headline);

test('move reorders items whose sort_order ties across areas', () => {
  const home = store.createArea('Home');
  const work = store.createArea('Work');
  const a = store.createItem({ headline: 'A', area_id: home.id, gtd_list: 'doing' });
  const b = store.createItem({ headline: 'B', area_id: work.id, gtd_list: 'doing' });
  store.createItem({ headline: 'A2', area_id: home.id, gtd_list: 'sent' });
  store.createItem({ headline: 'B2', area_id: work.id, gtd_list: 'sent' });
  store.db.exec('UPDATE items SET sort_order = 1'); // the tie under test
  const before = store.getTimeline(a.id).length;

  store.moveItem(a.id, 'down', 'gtd');
  assert.deepStrictEqual(inList('doing'), ['B', 'A']);
  assert.strictEqual(store.getTimeline(a.id).length, before + 1);
  // Breaking the tie leaves every other order alone.
  assert.deepStrictEqual(inList('sent'), ['A2', 'B2']);
  assert.deepStrictEqual(inArea(home.id), ['A', 'A2']);
  assert.deepStrictEqual(inArea(work.id), ['B', 'B2']);

  // Already at the bottom: nothing moves, nothing is logged.
  store.moveItem(a.id, 'down', 'gtd');
  assert.deepStrictEqual(inList('doing'), ['B', 'A']);
  assert.strictEqual(store.getTimeline(a.id).length, before + 1);

  store.moveItem(a.id, 'up', 'gtd');
  assert.deepStrictEqual(inList('doing'), ['A', 'B']);
});

test('setOrder arranges items in bulk and logs only positions that change', () => {
  const [x, y, z] = ['X', 'Y', 'Z'].map(headline =>
    store.createItem({ headline, gtd_list: 'delayed' }));
  const count = () => [x, y, z].reduce((n, i) => n + store.getTimeline(i.id).length, 0);
  const before = count();
  store.setOrder([z.id, x.id, y.id], 'Nearest due first');
  assert.deepStrictEqual(inList('delayed'), ['Z', 'X', 'Y']);
  // All three positions changed: one 'moved' entry each, with the reason.
  assert.strictEqual(count(), before + 3);
  assert.strictEqual(store.getTimeline(z.id)[0].note, 'Nearest due first');
  // A subset trades places; the item left out keeps its position and
  // gets no entry. Only the two swapped items are logged.
  store.setOrder([y.id, z.id]);
  assert.deepStrictEqual(inList('delayed'), ['Y', 'X', 'Z']);
  assert.strictEqual(count(), before + 5);

  const other = store.createItem({ headline: 'Other', gtd_list: 'inbox' });
  assert.throws(() => store.setOrder([x.id, other.id]), /share one GTD list/);
  assert.throws(() => store.setOrder([x.id, x.id]), /unique/);
  assert.throws(() => store.setOrder([x.id, 9999]), /not found/);
  assert.throws(() => store.setOrder([]), /ids are required/);
  assert.deepStrictEqual(inList('delayed'), ['Y', 'X', 'Z']);
});

test('a new item lands last in its GTD list, whatever its area', () => {
  const area = store.createArea('Brand new');
  store.createItem({ headline: 'Newest', area_id: area.id, gtd_list: 'delayed' });
  assert.strictEqual(inList('delayed').at(-1), 'Newest');
});

test('area moves skip closed items; project moves stay in the project', () => {
  const area = store.createArea('Garden');
  const [p, q] = ['P', 'Q'].map(name => store.createProject({ name }));
  const add = (headline, project_id) =>
    store.createItem({ headline, area_id: area.id, project_id, gtd_list: 'doing' });
  const one = add('one', p.id);
  const shut = add('shut', q.id);
  add('two', q.id);
  add('three', p.id);
  store.updateItem(shut.id, { gtd_list: 'done' });
  const open = () => store.getState().items
    .filter(i => i.area_id === area.id && i.gtd_list === 'doing').map(i => i.headline);

  store.moveItem(one.id, 'down', 'area');
  assert.deepStrictEqual(open(), ['two', 'one', 'three']);
  store.moveItem(one.id, 'down', 'project');
  assert.deepStrictEqual(open(), ['two', 'three', 'one']);
  // Last open item in the area: nothing moves, nothing is logged.
  const before = store.getTimeline(one.id).length;
  store.moveItem(one.id, 'down', 'area');
  assert.strictEqual(store.getTimeline(one.id).length, before);
});

test('move rejects an unknown direction or scope', () => {
  const { id } = store.createItem({ headline: 'Stay' });
  const before = store.getTimeline(id).length;
  assert.throws(() => store.moveItem(id), /invalid direction/);
  assert.throws(() => store.moveItem(id, 'up', 'toString'), /invalid scope/);
  assert.strictEqual(store.getTimeline(id).length, before);
});
