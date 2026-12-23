// Auto-close: a refresh that finds the underlying commitment finished
// closes the board item explicitly (status:'done' / closedHeadlines),
// moving it to Done with exactly one entry — never deleted, never
// carried forward. Already-closed and unknown headlines are skipped.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.GTD_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'test.db');
const store = require('../db');

test('refresh status:done closes an open item with one done entry', () => {
  const item = store.createItem({ headline: 'Trader Joe complaint', gtd_list: 'sent' });
  const before = store.getTimeline(item.id).length;
  const out = store.refreshItem(item.id, { status: 'done', note: 'Check arrived' });
  assert.strictEqual(out.gtd_list, 'done');
  assert.ok(out.closed_at);
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.strictEqual(entries[0].entry_type, 'done');
  assert.match(entries[0].detail, /Closed by the daily refresh/);
  // Idempotent: refreshing again writes nothing.
  store.refreshItem(item.id, { status: 'done' });
  assert.strictEqual(store.getTimeline(item.id).length, before + 1);
});

test('closeItemsByHeadline closes open matches, skips closed/unknown', () => {
  const a = store.createItem({ headline: 'Close me', gtd_list: 'sent' });
  const b = store.createItem({ headline: 'Already done' });
  store.updateItem(b.id, { gtd_list: 'done' });
  const bBefore = store.getTimeline(b.id).length;
  const closed = store.closeItemsByHeadline(['Close me', 'Already done', 'Nope']);
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].id, a.id);
  assert.strictEqual(closed[0].gtd_list, 'done');
  assert.strictEqual(store.getTimeline(b.id).length, bBefore);
  assert.strictEqual(store.getState().items.length >= 3, true); // nothing deleted
});

test('refresh keeps an overdue item open unless told it is finished', () => {
  const item = store.createItem({ headline: 'Pay water bill', gtd_list: 'doing', date: '2020-01-01' });
  const before = store.getTimeline(item.id).length;
  const out = store.refreshItem(item.id, { date: '2020-01-01' });
  assert.strictEqual(out.gtd_list, 'doing');
  assert.strictEqual(out.closed_at, null);
  assert.strictEqual(store.getTimeline(item.id).length, before);
});

test('refresh archives a moot item with its reason, not as done', () => {
  const item = store.createItem({ headline: 'RSVP to open house', gtd_list: 'doing', date: '2020-01-01' });
  const before = store.getTimeline(item.id).length;
  const out = store.refreshItem(item.id, { gtd_list: 'archive', note: 'Event has passed' });
  assert.strictEqual(out.gtd_list, 'archive');
  assert.ok(out.closed_at);
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.strictEqual(entries[0].note, 'Event has passed');
  assert.match(entries[0].detail, /moved to archive/);
});
