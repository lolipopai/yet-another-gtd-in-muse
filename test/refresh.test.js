// Refresh noise control: a no-change refresh writes no timeline entry,
// pure rewording is suppressed, and a meaningful change logs exactly
// one 'refreshed' entry carrying the diff.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.GTD_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'test.db');
const store = require('../db');

test('refresh: reword-only and no-change write no timeline entry', () => {
  const item = store.createItem({
    headline: 'Account review', detail: 'Keep $100 until Jan 20, 2027.',
    date: '2027-01-20',
  });
  const before = store.getTimeline(item.id).length;

  // Same substance, different case/punctuation/whitespace: kept verbatim.
  let out = store.refreshItem(item.id, {
    detail: 'keep  $100 until jan 20 2027', date: '2027-01-20',
  });
  assert.strictEqual(out.detail, 'Keep $100 until Jan 20, 2027.');
  assert.strictEqual(store.getTimeline(item.id).length, before);

  // Substantively new wording updates the detail AND logs one entry:
  // a rewrite is a change, and it must leave a trace with a reason.
  out = store.refreshItem(item.id, { detail: 'Review posted; close after Jan 20, 2027.' });
  assert.strictEqual(out.detail, 'Review posted; close after Jan 20, 2027.');
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.match(entries[0].detail, /detail updated/);
  assert.strictEqual(entries[0].note, 'No reason supplied');
});

test('refresh: meaningful change logs one refreshed entry with diff', () => {
  const item = store.createItem({ headline: 'Pay water bill', date: '2027-01-01' });
  const before = store.getTimeline(item.id).length;

  store.refreshItem(item.id, { date: '2027-01-05', gtd_list: 'sent' });
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.strictEqual(entries[0].entry_type, 'refreshed');
  assert.match(entries[0].detail, /date 2027-01-01 -> 2027-01-05/);
  assert.match(entries[0].detail, /moved to sent/);
});

test('refresh: closed items are left untouched', () => {
  const item = store.createItem({ headline: 'Old task', date: '2026-12-01' });
  store.updateItem(item.id, { gtd_list: 'done' });
  const before = store.getTimeline(item.id).length;

  const out = store.refreshItem(item.id, { date: '2027-02-01', gtd_list: 'doing' });
  assert.strictEqual(out.gtd_list, 'done');
  assert.strictEqual(out.date, '2026-12-01');
  assert.strictEqual(store.getTimeline(item.id).length, before);
});
