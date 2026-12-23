// Startup safety: upgrading a pre-timeline database is all or nothing, and
// seeding never adds demo data to a board someone already started.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const tempDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dash-test-')), 'test.db');
const run = (file, dbPath) => spawnSync(process.execPath, [path.join(root, file)],
  { env: { ...process.env, GTD_DB: dbPath }, encoding: 'utf8' });
function query(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

test('an interrupted upgrade changes nothing, and the next start completes it', () => {
  const dbPath = tempDb();
  query(dbPath, db => db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, headline TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '', area_id INTEGER, gtd_list TEXT NOT NULL, project_id INTEGER,
      note TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT, updated_at TEXT, closed_at TEXT);
    CREATE TABLE history (id INTEGER PRIMARY KEY, item_id INTEGER, event_type TEXT, detail TEXT, created_at TEXT);
    INSERT INTO items (headline, gtd_list, note, created_at, updated_at)
      VALUES ('Old item', 'next', 'Old note', '2026-01-01', '2026-01-01');
    INSERT INTO history VALUES (1, 1, 'created', 'Created', '2026-01-01');
    CREATE TABLE items_new (x); -- makes the rebuild fail partway through
  `));
  assert.notStrictEqual(run('db.js', dbPath).status, 0);
  query(dbPath, db => {
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM history').get().n, 1);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM timeline').get().n, 0);
    assert.strictEqual(db.prepare('SELECT note FROM items').get().note, 'Old note');
    db.exec('DROP TABLE items_new');
  });
  for (let i = 0; i < 2; i++) { // the second start must be a no-op
    const out = run('db.js', dbPath);
    assert.strictEqual(out.status, 0, out.stderr);
    query(dbPath, db => {
      assert.strictEqual(db.prepare('SELECT gtd_list FROM items').get().gtd_list, 'doing');
      assert.deepStrictEqual(
        db.prepare('SELECT entry_type, note FROM timeline ORDER BY id').all().map(r => ({ ...r })),
        [{ entry_type: 'created', note: '' }, { entry_type: 'note', note: 'Old note' }]);
    });
  }
});

test('seed fills an empty database once, and skips one that has areas', () => {
  const fresh = tempDb();
  const items = p => query(p, db => db.prepare('SELECT COUNT(*) AS n FROM items').get().n);
  assert.strictEqual(run('seed.js', fresh).status, 0);
  assert.strictEqual(items(fresh), 10);
  run('seed.js', fresh);
  assert.strictEqual(items(fresh), 10);

  const started = tempDb();
  run('db.js', started);
  query(started, db => db.exec("INSERT INTO areas (name) VALUES ('Mine')"));
  assert.match(run('seed.js', started).stdout, /skipping seed/);
  assert.strictEqual(items(started), 0);
});
