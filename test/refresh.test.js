// Refresh noise control: a no-change refresh writes no timeline entry,
// pure rewording is suppressed, a summary rewrite is stored silently,
// and only a substantive change (list/date/next action) logs exactly
// one 'refreshed' entry carrying the diff. Dates never flap: an empty
// date never overwrites, and a change needs a note citing its source.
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

  // A summary rewrite updates the detail but logs nothing: the
  // timeline records substantive changes, not rephrasing.
  out = store.refreshItem(item.id, { detail: 'Review posted; close after Jan 20, 2027.' });
  assert.strictEqual(out.detail, 'Review posted; close after Jan 20, 2027.');
  assert.strictEqual(store.getTimeline(item.id).length, before);
});

test('refresh: meaningful change logs one refreshed entry with diff', () => {
  const item = store.createItem({ headline: 'Pay water bill', date: '2027-01-01' });
  const before = store.getTimeline(item.id).length;

  store.refreshItem(item.id, {
    date: '2027-01-05', gtd_list: 'sent',
    note: 'Source: calendar event moved to 2027-01-05',
  });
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

test('refresh: an empty date never overwrites an existing date', () => {
  const item = store.createItem({ headline: 'Dated', date: '2027-02-01' });
  const before = store.getTimeline(item.id).length;
  for (const date of [null, '']) {
    // Even with a source-citing note, empty means "no date found",
    // not "clear it" — clearing is a manual edit, not a refresh.
    const out = store.refreshItem(item.id, { date, note: 'Source: calendar has no event' });
    assert.strictEqual(out.date, '2027-02-01');
  }
  assert.strictEqual(store.getTimeline(item.id).length, before);
});

test('refresh: a date change without a source-citing note keeps the old date', () => {
  const item = store.createItem({ headline: 'Flappy', date: '2027-02-01' });
  const before = store.getTimeline(item.id).length;
  // No note, and a note that cites no source: both keep the old date.
  assert.strictEqual(store.refreshItem(item.id, { date: '2027-02-10' }).date, '2027-02-01');
  assert.strictEqual(
    store.refreshItem(item.id, { date: '2027-02-10', note: 'looks like next week' }).date,
    '2027-02-01');
  assert.strictEqual(store.getTimeline(item.id).length, before);
  // Citing the explicit source applies it, with one entry.
  const out = store.refreshItem(item.id, {
    date: '2027-02-10', note: 'Source: tracking item due 2027-02-10',
  });
  assert.strictEqual(out.date, '2027-02-10');
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.match(entries[0].detail, /date 2027-02-01 -> 2027-02-10/);
});

test('refresh: setting a first date also needs a source citation', () => {
  const item = store.createItem({ headline: 'Undated' });
  assert.strictEqual(store.refreshItem(item.id, { date: '2027-03-01' }).date, null);
  assert.strictEqual(store.refreshItem(item.id, {
    date: '2027-03-01', note: 'Source: calendar invite on 2027-03-01',
  }).date, '2027-03-01');
});

test('refresh: an uncited date is dropped, other changes still apply', () => {
  const item = store.createItem({ headline: 'Bundled', date: '2027-02-01' });
  const before = store.getTimeline(item.id).length;
  const out = store.refreshItem(item.id, { date: '2027-09-09', gtd_list: 'sent' });
  assert.strictEqual(out.date, '2027-02-01');
  assert.strictEqual(out.gtd_list, 'sent');
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.match(entries[0].detail, /moved to sent/);
  assert.doesNotMatch(entries[0].detail, /2027-09-09/);
});

test('refresh: a next-action change logs one entry, summary around it does not', () => {
  const item = store.createItem({
    headline: 'Renew permit',
    detail: 'Permit expires in spring.\nNext: call the office',
  });
  const before = store.getTimeline(item.id).length;
  // Summary rewrite, same next action: silent.
  store.refreshItem(item.id, {
    detail: 'Spring expiry; paperwork started.\nNext: call the office',
  });
  assert.strictEqual(store.getTimeline(item.id).length, before);
  // The next action itself changes: one entry naming it.
  store.refreshItem(item.id, {
    detail: 'Spring expiry; paperwork started.\nNext action: email the form',
    note: 'Office replied',
  });
  const entries = store.getTimeline(item.id);
  assert.strictEqual(entries.length, before + 1);
  assert.strictEqual(entries[0].entry_type, 'refreshed');
  assert.match(entries[0].detail, /next action updated/);
  assert.doesNotMatch(entries[0].detail, /detail updated/);
});
