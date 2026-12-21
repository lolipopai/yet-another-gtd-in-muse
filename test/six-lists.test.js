// Six-list system: old five-list databases migrate in place
// (next->doing, waiting->sent, someday->delayed), new items default to
// Inbox, and list display labels are user-configurable without ever
// changing the underlying list key.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// Build a pre-six-list database BEFORE requiring db.js, so its startup
// migration is what upgrades it.
const dbPath = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'old.db');
{
  const old = new DatabaseSync(dbPath);
  old.exec(`
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, headline TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '', area_id INTEGER,
      gtd_list TEXT NOT NULL DEFAULT 'next', project_id INTEGER,
      date TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT);`);
  const ins = old.prepare('INSERT INTO items (headline, gtd_list) VALUES (?, ?)');
  ins.run('Was next', 'next');
  ins.run('Was waiting', 'waiting');
  ins.run('Was someday', 'someday');
  ins.run('Was done', 'done');
  old.close();
}
process.env.GTD_DB = dbPath;
const store = require('../db');

test('migration maps legacy lists to the six-list keys', () => {
  const byHeadline = Object.fromEntries(
    store.getState().items.map(i => [i.headline, i.gtd_list]));
  assert.strictEqual(byHeadline['Was next'], 'doing');
  assert.strictEqual(byHeadline['Was waiting'], 'sent');
  assert.strictEqual(byHeadline['Was someday'], 'delayed');
  assert.strictEqual(byHeadline['Was done'], 'done');
  assert.deepStrictEqual(store.GTD_LISTS,
    ['inbox', 'doing', 'sent', 'delayed', 'done', 'archive']);
});

test('new items default to inbox; legacy keys are rejected', () => {
  const item = store.createItem({ headline: 'Fresh capture' });
  assert.strictEqual(item.gtd_list, 'inbox');
  assert.throws(() => store.createItem({ headline: 'x', gtd_list: 'next' }),
    /invalid gtd_list/);
});

test('labels default, rename persists, and the key never changes', () => {
  assert.deepStrictEqual(store.getState().labels, {
    inbox: 'Inbox', doing: 'Doing', sent: 'Sent',
    delayed: 'Delayed', done: 'Done', archive: 'Archive',
  });
  const item = store.createItem({ headline: 'Sent thing', gtd_list: 'sent' });
  const labels = store.setLabel('sent', 'Handed off');
  assert.strictEqual(labels.sent, 'Handed off');
  assert.strictEqual(store.getLabels().sent, 'Handed off');
  assert.strictEqual(store.getState().labels.sent, 'Handed off');
  // The item still stores the stable key, not the display label.
  assert.strictEqual(
    store.getState().items.find(i => i.id === item.id).gtd_list, 'sent');
  assert.throws(() => store.setLabel('next', 'Nope'), /invalid gtd_list/);
  assert.throws(() => store.setLabel('sent', '  '), /label is required/);
  store.setLabel('sent', 'Sent'); // restore for other tests
});
