// Reordering: sort_order is assigned per area, so items from different
// areas tie inside one GTD list. A move must still move, and is logged only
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
  assert.strictEqual(a.sort_order, b.sort_order); // the tie under test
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

test('setOrder arranges items in bulk and writes no timeline entries', () => {
  const [x, y, z] = ['X', 'Y', 'Z'].map(headline =>
    store.createItem({ headline, gtd_list: 'delayed' }));
  const count = () => [x, y, z].reduce((n, i) => n + store.getTimeline(i.id).length, 0);
  const before = count();
  store.setOrder([z.id, x.id, y.id]);
  assert.deepStrictEqual(inList('delayed'), ['Z', 'X', 'Y']);
  // A subset trades places; the item left out keeps its position.
  store.setOrder([y.id, z.id]);
  assert.deepStrictEqual(inList('delayed'), ['Y', 'X', 'Z']);
  assert.strictEqual(count(), before);

  const other = store.createItem({ headline: 'Other', gtd_list: 'inbox' });
  assert.throws(() => store.setOrder([x.id, other.id]), /share one GTD list/);
  assert.throws(() => store.setOrder([x.id, x.id]), /unique/);
  assert.throws(() => store.setOrder([x.id, 9999]), /not found/);
  assert.throws(() => store.setOrder([]), /ids are required/);
  assert.deepStrictEqual(inList('delayed'), ['Y', 'X', 'Z']);
});
