// Nothing gets lost: every way an item could be stranded, a note dropped,
// or the timeline made to claim something that did not happen.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.GTD_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'test.db');
const store = require('../db');

const item = id => store.getState().items.find(i => i.id === id);
const latest = id => store.getTimeline(id)[0];

test('dates must be real calendar days, or a Delayed item would never wake', () => {
  for (const date of ['2026-02-31', '2026-13-45', '2027-02-29', '20260101', 'soon']) {
    assert.throws(() => store.createItem({ headline: 'x', date }), /invalid date/, date);
  }
  assert.strictEqual(store.createItem({ headline: 'Leap', date: '2028-02-29' }).date, '2028-02-29');
});

test('a rejected patch leaves neither changes nor timeline entries', () => {
  const { id } = store.createItem({ headline: 'Atomic' });
  const before = store.getTimeline(id).length;
  assert.throws(() => store.updateItem(id, { date: '2027-01-01', gtd_list: 'next' }), /invalid gtd_list/);
  assert.throws(() => store.updateItem(id, { date: '2027-01-01', area_id: 9999 }));
  assert.strictEqual(item(id).date, null);
  assert.strictEqual(store.getTimeline(id).length, before);
  store.updateItem(id, { date: '2027-01-01' }); // the store still works afterwards
  assert.strictEqual(item(id).date, '2027-01-01');
});

test('bulk close reaches the open occurrence behind a closed one', () => {
  const old = store.createItem({ headline: 'Pay water bill' });
  store.updateItem(old.id, { gtd_list: 'done' });
  const open = store.createItem({ headline: 'Pay water bill' });
  const oldEntries = store.getTimeline(old.id).length;
  const closed = store.closeItemsByHeadline(['Pay water bill'], 'Payment confirmed');
  assert.deepStrictEqual(closed.map(i => i.id), [open.id]);
  assert.strictEqual(latest(open.id).note, 'Payment confirmed');
  assert.strictEqual(store.getTimeline(old.id).length, oldEntries);
});

test('bulk close does not guess between open items sharing a headline', () => {
  const a = store.createItem({ headline: 'Call plumber' });
  const b = store.createItem({ headline: 'Call plumber' });
  assert.deepStrictEqual(store.closeItemsByHeadline(['Call plumber']), []);
  assert.deepStrictEqual([item(a.id).gtd_list, item(b.id).gtd_list], ['inbox', 'inbox']);
});

test('refresh rejects a status it does not support instead of ignoring it', () => {
  const { id } = store.createItem({ headline: 'Moot' });
  assert.throws(() => store.refreshItem(id, { status: 'archive' }), /invalid status/);
  assert.strictEqual(item(id).gtd_list, 'inbox');
});

test('refresh never leaves a Delayed item without a wake date', () => {
  const { id } = store.createItem({ headline: 'Later' });
  assert.throws(() => store.refreshItem(id, { gtd_list: 'delayed' }), /wake date/);
  // An uncited date does not count as a wake date either.
  assert.throws(
    () => store.refreshItem(id, { gtd_list: 'delayed', date: '2027-03-01' }), /wake date/);
  store.refreshItem(id, {
    gtd_list: 'delayed', date: '2027-03-01', note: 'Source: tracking wake date',
  });
  // An empty refresh date never clears the wake date (and so cannot
  // strand the item): it is ignored, date and timeline untouched.
  const dated = store.getTimeline(id).length;
  store.refreshItem(id, { date: null });
  assert.strictEqual(item(id).date, '2027-03-01');
  assert.strictEqual(item(id).gtd_list, 'delayed');
  assert.strictEqual(store.getTimeline(id).length, dated);

  // Users may park without a date; refresh leaves that alone.
  const parked = store.createItem({ headline: 'Someday', gtd_list: 'delayed' });
  const before = store.getTimeline(parked.id).length;
  store.refreshItem(parked.id, { detail: 'More context' });
  assert.strictEqual(item(parked.id).gtd_list, 'delayed');
  assert.strictEqual(item(parked.id).detail, 'More context');
  assert.strictEqual(store.getTimeline(parked.id).length, before); // summary rewrite is silent
});

test('waking restores the due date in one entry, and re-running is silent', () => {
  const { id } = store.createItem({ headline: 'Renew passport', detail: 'Due 2027-04-30', gtd_list: 'delayed', date: '2027-03-01' });
  const before = store.getTimeline(id).length;
  const wake = {
    gtd_list: 'doing', date: '2027-04-30',
    note: 'Source: Due line in detail; wake date arrived',
  };
  store.refreshItem(id, wake);
  store.refreshItem(id, wake);
  assert.strictEqual(store.getTimeline(id).length, before + 1);
  assert.match(latest(id).detail, /date 2027-03-01 -> 2027-04-30; moved to doing/);
});

test('a note survives when the change it rode on was a no-op', () => {
  const { id } = store.createItem({ headline: 'Alone', gtd_list: 'sent' });
  store.addTag(id, 'calls');
  store.addTag(id, 'calls', 'tag reason');
  assert.deepStrictEqual([latest(id).entry_type, latest(id).note], ['note', 'tag reason']);
  store.removeTag(id, 9999, 'untag reason');
  assert.deepStrictEqual([latest(id).entry_type, latest(id).note], ['note', 'untag reason']);
  store.moveItem(id, 'up', 'gtd', 'move reason');
  assert.deepStrictEqual([latest(id).entry_type, latest(id).note], ['note', 'move reason']);
});

test('updates reject blank names and unknown project statuses', () => {
  const { id } = store.createItem({ headline: 'Named' });
  assert.throws(() => store.updateItem(id, { headline: '  ' }), /headline is required/);
  assert.strictEqual(item(id).headline, 'Named');
  const project = store.createProject({ name: 'Shed' });
  assert.throws(() => store.updateProject(project.id, { status: 'completed' }), /invalid project status/);
  assert.throws(() => store.updateProject(project.id, { name: '' }), /name is required/);
  assert.strictEqual(store.updateProject(project.id, { status: 'done' }).status, 'done');
});

test('refresh saves a detail whose currency or sign changed', () => {
  const { id } = store.createItem({ headline: 'Budget', detail: 'Pay $50, balance 20' });
  for (const detail of ['Pay €50, balance 20', 'Pay €50, balance -20', 'Pay €50, balance 20%']) {
    store.refreshItem(id, { detail });
    assert.strictEqual(item(id).detail, detail);
  }
  store.refreshItem(id, { detail: 'pay €50 - balance: 20%' }); // punctuation only
  assert.strictEqual(item(id).detail, 'Pay €50, balance 20%');
});

test('an item created in a closed list gets closed_at, an open one does not', () => {
  assert.ok(store.createItem({ headline: 'Born done', gtd_list: 'done' }).closed_at);
  assert.ok(store.createItem({ headline: 'Born archived', gtd_list: 'archive' }).closed_at);
  assert.strictEqual(store.createItem({ headline: 'Born open' }).closed_at, null);
});
