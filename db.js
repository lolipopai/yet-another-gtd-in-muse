// Data layer for gtd-dash. SQLite via Node's built-in node:sqlite (Node >= 22.5).
// To move to Supabase/Postgres later, reimplement the functions in this file
// against the Supabase client or pg — the API surface in server.js stays the same.
//
// Unified-timeline model: each item has ONE append-only timeline. Every
// entry is a change (created, moved, date_changed, tag_added, ...) plus an
// optional note explaining it. A pure note is an entry of type 'note'.
// Mutating functions accept an optional `note` that is stored on the
// entry they produce. Notes are never overwritten.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.GTD_DB || path.join(__dirname, 'gtd.db');
const db = new DatabaseSync(DB_PATH);
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

const GTD_LISTS = ['inbox', 'doing', 'sent', 'delayed', 'done', 'archive'];
// Display labels are user-configurable (config table, 'label:<key>' rows);
// the keys above are the stable identity and never change on rename.
const DEFAULT_LABELS = {
  inbox: 'Inbox', doing: 'Doing', sent: 'Sent',
  delayed: 'Delayed', done: 'Done', archive: 'Archive',
};
// Pre-six-list keys, mapped in place by migrate() on startup.
const LEGACY_LISTS = { next: 'doing', waiting: 'sent', someday: 'delayed' };
const CLOSED = new Set(['done', 'archive']);
migrate();

// --- Migration from the pre-timeline schema (items.note + history table) ---
function migrate() {
  // FK enforcement off during migration: rebuilding items would otherwise
  // cascade-delete the timeline rows that reference it.
  db.exec('PRAGMA foreign_keys = OFF');
  const cols = db.prepare("PRAGMA table_info(items)").all().map(c => c.name);
  const hasHistory = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='history'").get();

  if (hasHistory) {
    // Copy history rows into timeline, mapping old event types.
    const rows = db.prepare('SELECT * FROM history ORDER BY id').all();
    const ins = db.prepare(
      'INSERT INTO timeline (item_id, entry_type, detail, note, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) {
      let type = r.event_type;
      if (type === 'tag') type = r.detail.startsWith('Tag removed') ? 'tag_removed' : 'tag_added';
      else if (type === 'project') type = 'project_assigned';
      else if (type === 'archive') type = 'archived';
      ins.run(r.item_id, type, r.detail, '', r.created_at);
    }
    db.exec('DROP TABLE history');
  }

  if (cols.includes('note')) {
    // Turn each item's old single note into a note entry, then rebuild the
    // items table without the note column (and with date).
    const noted = db.prepare("SELECT id, note FROM items WHERE note <> ''").all();
    const ins = db.prepare(
      "INSERT INTO timeline (item_id, entry_type, detail, note) VALUES (?, 'note', '', ?)");
    for (const r of noted) ins.run(r.id, r.note);
    db.exec(`
      CREATE TABLE items_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, headline TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '', area_id INTEGER REFERENCES areas(id),
        gtd_list TEXT NOT NULL DEFAULT 'inbox', project_id INTEGER REFERENCES projects(id),
        date TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT);
      INSERT INTO items_new (id, headline, detail, area_id, gtd_list, project_id, sort_order, created_at, updated_at, closed_at)
        SELECT id, headline, detail, area_id, gtd_list, project_id, sort_order, created_at, updated_at, closed_at FROM items;
      DROP TABLE items;
      ALTER TABLE items_new RENAME TO items;
      CREATE INDEX IF NOT EXISTS idx_items_area ON items(area_id, sort_order);
      CREATE INDEX IF NOT EXISTS idx_items_gtd ON items(gtd_list, sort_order);
    `);
  } else if (!cols.includes('date')) {
    db.exec('ALTER TABLE items ADD COLUMN date TEXT');
  }
  // Six-list migration: next -> doing, waiting -> sent, someday -> delayed.
  // Idempotent: after the first run no legacy keys remain.
  for (const [from, to] of Object.entries(LEGACY_LISTS)) {
    db.prepare('UPDATE items SET gtd_list = ? WHERE gtd_list = ?').run(to, from);
  }
  db.exec('PRAGMA foreign_keys = ON');
}

// Wording comparison for refresh noise control: text that differs only
// in case, whitespace, or punctuation is the SAME text. A refresh that
// merely rephrases an item must not rewrite the stored wording or earn
// a timeline entry; only a normalized difference is new substance.
function normalizeText(s) {
  return String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function logEntry(itemId, entryType, detail = '', note = '') {
  db.prepare('INSERT INTO timeline (item_id, entry_type, detail, note) VALUES (?, ?, ?, ?)')
    .run(itemId, entryType, detail, note || '');
}

function itemWithTags(row) {
  if (!row) return null;
  const tags = db.prepare(
    `SELECT t.id, t.name FROM tags t JOIN item_tags it ON it.tag_id = t.id
     WHERE it.item_id = ? ORDER BY t.name`).all(row.id);
  const hasNotes = db.prepare(
    `SELECT 1 FROM timeline WHERE item_id = ? AND (entry_type = 'note' OR note <> '') LIMIT 1`)
    .get(row.id) != null;
  return { ...row, tags, has_notes: hasNotes };
}

function getState() {
  const areas = db.prepare('SELECT * FROM areas ORDER BY sort_order, id').all();
  const projects = db.prepare('SELECT * FROM projects ORDER BY id').all();
  const items = db.prepare('SELECT * FROM items ORDER BY sort_order, id').all().map(itemWithTags);
  const tags = db.prepare('SELECT * FROM tags ORDER BY name').all();
  const open = items.filter(i => !CLOSED.has(i.gtd_list));
  return {
    areas, projects, items, tags, labels: getLabels(),
    counts: {
      open: open.length,
      done: items.filter(i => i.gtd_list === 'done').length,
      archived: items.filter(i => i.gtd_list === 'archive').length,
    },
  };
}

function checkDate(date) {
  if (date == null || date === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid date: ${date} (want YYYY-MM-DD)`);
  return date;
}

function createItem({ headline, detail = '', area_id = null, gtd_list = 'inbox', project_id = null, date = null, note = '' }) {
  if (!headline || !headline.trim()) throw new Error('headline is required');
  if (!GTD_LISTS.includes(gtd_list)) throw new Error(`invalid gtd_list: ${gtd_list}`);
  date = checkDate(date);
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM items WHERE area_id IS ?').get(area_id).m;
  const info = db.prepare(
    `INSERT INTO items (headline, detail, area_id, gtd_list, project_id, date, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`).run(headline.trim(), detail, area_id, gtd_list, project_id, date, max + 1);
  logEntry(info.lastInsertRowid, 'created', `Created in ${gtd_list}${date ? ` for ${date}` : ''}`, note);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(info.lastInsertRowid));
}

// Generic patch: headline, detail, area_id, gtd_list, project_id, date.
// `patch.note` is explanation text attached to every timeline entry this
// patch produces; if the patch changes nothing else, it becomes a pure
// note entry. Done/archive set closed_at; reopening clears it.
function updateItem(id, patch) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  const note = patch.note || '';
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  let entries = 0;
  const log = (type, detail) => { logEntry(id, type, detail, note); entries++; };

  if (patch.headline !== undefined && patch.headline !== item.headline) {
    set('headline', patch.headline); log('edited', `Headline: "${item.headline}" -> "${patch.headline}"`);
  }
  if (patch.detail !== undefined && patch.detail !== item.detail) {
    set('detail', patch.detail); log('edited', 'Detail updated');
  }
  if (patch.date !== undefined) {
    const date = checkDate(patch.date);
    if (date !== item.date) {
      set('date', date);
      log('date_changed', `Date: ${item.date ?? 'none'} -> ${date ?? 'none'}`);
    }
  }
  if (patch.area_id !== undefined && patch.area_id !== item.area_id) {
    set('area_id', patch.area_id);
    const name = a => a == null ? 'none' : (db.prepare('SELECT name FROM areas WHERE id = ?').get(a)?.name ?? a);
    log('moved', `Area: ${name(item.area_id)} -> ${name(patch.area_id)}`);
  }
  if (patch.project_id !== undefined && patch.project_id !== item.project_id) {
    set('project_id', patch.project_id);
    const name = p => p == null ? 'none' : (db.prepare('SELECT name FROM projects WHERE id = ?').get(p)?.name ?? p);
    log('project_assigned', `Project: ${name(item.project_id)} -> ${name(patch.project_id)}`);
  }
  if (patch.gtd_list !== undefined && patch.gtd_list !== item.gtd_list) {
    if (!GTD_LISTS.includes(patch.gtd_list)) throw new Error(`invalid gtd_list: ${patch.gtd_list}`);
    set('gtd_list', patch.gtd_list);
    if (CLOSED.has(patch.gtd_list)) {
      set('closed_at', new Date().toISOString());
      log(patch.gtd_list === 'done' ? 'done' : 'archived', `Moved to ${patch.gtd_list}`);
    } else if (CLOSED.has(item.gtd_list)) {
      set('closed_at', null);
      log('reopened', `Reopened to ${patch.gtd_list}`);
    } else {
      log('moved', `GTD list: ${item.gtd_list} -> ${patch.gtd_list}`);
    }
  }
  if (note && !entries) logEntry(id, 'note', '', note);
  if (!sets.length) return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
  set('updated_at', new Date().toISOString());
  db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

// Daily-refresh update for one item. Meaningful changes — date, area,
// GTD list, project — are the ONLY ones that earn a timeline entry: a
// single 'refreshed' entry with the diff spelled out in its detail.
// Pure rewording of `detail` never logs, and wording that is unchanged
// in substance (normalized-equal) is not even written back: the stored
// text stays verbatim. A refresh that changes nothing meaningful
// writes no entry at all — silence means nothing changed. Closed
// (done/archive) items are permanent: refresh leaves them untouched
// and never resurrects them. Manual edits go through updateItem,
// which still logs every exact change.
function refreshItem(id, patch) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  if (CLOSED.has(item.gtd_list)) return itemWithTags(item);
  if (patch.status === 'done' || patch.closed === true) {
    const now = new Date().toISOString();
    db.prepare("UPDATE items SET gtd_list = 'done', closed_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
    logEntry(id, 'done', 'Closed by the daily refresh', patch.note || '');
    return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
  }
  const sets = [], vals = [], diffs = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };

  if (patch.detail !== undefined &&
      normalizeText(patch.detail) !== normalizeText(item.detail)) {
    set('detail', patch.detail); // substantive, but rewording never logs
  }
  if (patch.date !== undefined) {
    const date = checkDate(patch.date);
    if (date !== item.date) {
      set('date', date);
      diffs.push(`date ${item.date ?? 'none'} -> ${date ?? 'none'}`);
    }
  }
  if (patch.area_id !== undefined && patch.area_id !== item.area_id) {
    set('area_id', patch.area_id);
    const name = a => a == null ? 'none' : (db.prepare('SELECT name FROM areas WHERE id = ?').get(a)?.name ?? a);
    diffs.push(`moved to area ${name(patch.area_id)}`);
  }
  if (patch.project_id !== undefined && patch.project_id !== item.project_id) {
    set('project_id', patch.project_id);
    const name = p => p == null ? 'none' : (db.prepare('SELECT name FROM projects WHERE id = ?').get(p)?.name ?? p);
    diffs.push(`project ${name(item.project_id)} -> ${name(patch.project_id)}`);
  }
  if (patch.gtd_list !== undefined && patch.gtd_list !== item.gtd_list) {
    if (!GTD_LISTS.includes(patch.gtd_list)) throw new Error(`invalid gtd_list: ${patch.gtd_list}`);
    set('gtd_list', patch.gtd_list);
    if (CLOSED.has(patch.gtd_list)) set('closed_at', new Date().toISOString());
    diffs.push(`moved to ${patch.gtd_list}`);
  }
  if (!sets.length) return itemWithTags(item); // no change: no entry, no write
  set('updated_at', new Date().toISOString());
  db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  if (diffs.length) {
    logEntry(id, 'refreshed',
      `Updated by the daily refresh: ${diffs.join('; ')}`, patch.note || '');
  }
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

// Bulk auto-close by headline (a refresh snapshot's closedHeadlines):
// each matched OPEN item moves to Done with one 'done' entry; already
// closed or unknown headlines are skipped, nothing is deleted.
function closeItemsByHeadline(headlines, note = '') {
  const closed = [];
  for (const headline of headlines || []) {
    const item = db.prepare('SELECT * FROM items WHERE headline = ?').get(headline);
    if (!item || CLOSED.has(item.gtd_list)) continue;
    closed.push(refreshItem(item.id, { status: 'done', note }));
  }
  return closed;
}

// Append a pure note entry (no change). Notes are never overwritten.
function addNote(itemId, text) {
  if (!text || !text.trim()) throw new Error('note text is required');
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) throw new Error('item not found');
  logEntry(itemId, 'note', '', text.trim());
  return itemWithTags(item);
}

// Change an item's date, logging date_changed with from/to and the note.
function setDate(itemId, date, note = '') {
  return updateItem(itemId, { date, note });
}

// Renumber every item 1..N in its current order. Every view sorts by
// (sort_order, id), so nothing visibly moves; values just become distinct.
function breakOrderTies() {
  const upd = db.prepare('UPDATE items SET sort_order = ? WHERE id = ?');
  db.prepare('SELECT id FROM items ORDER BY sort_order, id').all()
    .forEach((row, i) => upd.run(i + 1, row.id));
}

// Bulk "set order" for the agent: put these items, all from one GTD list,
// in the given order. They trade the positions they already hold, so items
// left out stay where they are. Ordering is not a change to the commitment,
// so unlike the one-step moveItem it writes no timeline entries.
function setOrder(ids) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('ids are required');
  if (new Set(ids).size !== ids.length) throw new Error('ids must be unique');
  const get = db.prepare('SELECT * FROM items WHERE id = ?');
  const rows = () => ids.map(id => get.get(id));
  const items = rows();
  if (items.some(i => !i)) throw new Error('item not found');
  if (items.some(i => i.gtd_list !== items[0].gtd_list)) throw new Error('items must share one GTD list');
  db.exec('BEGIN');
  try {
    breakOrderTies();
    const slots = rows().map(i => i.sort_order).sort((a, b) => a - b);
    const upd = db.prepare('UPDATE items SET sort_order = ? WHERE id = ?');
    ids.forEach((id, i) => upd.run(slots[i], id));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return rows().map(itemWithTags);
}

// Swap sort_order with the neighbor above/below within the same area (scope=area)
// or the same GTD list (scope=gtd). sort_order is assigned per area, so
// neighbors in a GTD list can hold the same value; swapping equal values
// would change nothing, so ties are broken first.
function moveItem(id, direction, scope = 'area', note = '') {
  let item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  const col = scope === 'gtd' ? 'gtd_list' : 'area_id';
  const key = scope === 'gtd' ? item.gtd_list : item.area_id;
  const cmp = direction === 'up' ? '<' : '>';
  const ord = direction === 'up' ? 'DESC' : 'ASC';
  let neighbor = db.prepare(
    `SELECT * FROM items WHERE ${col} IS ? AND (sort_order ${cmp} ? OR (sort_order = ? AND id ${cmp} ?))
     ORDER BY sort_order ${ord}, id ${ord} LIMIT 1`).get(key, item.sort_order, item.sort_order, item.id);
  if (!neighbor) return itemWithTags(item); // already at the edge
  if (neighbor.sort_order === item.sort_order) {
    breakOrderTies();
    const get = db.prepare('SELECT * FROM items WHERE id = ?');
    item = get.get(item.id);
    neighbor = get.get(neighbor.id);
  }
  db.prepare('UPDATE items SET sort_order = ? WHERE id = ?').run(neighbor.sort_order, item.id);
  db.prepare('UPDATE items SET sort_order = ? WHERE id = ?').run(item.sort_order, neighbor.id);
  logEntry(id, 'moved', `Moved ${direction} (${scope})`, note);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

function addTag(itemId, name, note = '') {
  name = (name || '').trim().toLowerCase();
  if (!name) throw new Error('tag name is required');
  db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(name);
  const tag = db.prepare('SELECT * FROM tags WHERE name = ?').get(name);
  const info = db.prepare('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)').run(itemId, tag.id);
  if (info.changes) logEntry(itemId, 'tag_added', `Tag added: ${name}`, note);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(itemId));
}

function removeTag(itemId, tagId, note = '') {
  const tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(tagId);
  const info = db.prepare('DELETE FROM item_tags WHERE item_id = ? AND tag_id = ?').run(itemId, tagId);
  if (info.changes && tag) logEntry(itemId, 'tag_removed', `Tag removed: ${tag.name}`, note);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(itemId));
}

// Timeline, newest first.
function getTimeline(itemId) {
  return db.prepare('SELECT * FROM timeline WHERE item_id = ? ORDER BY id DESC').all(itemId);
}

function createProject({ name, note = '' }) {
  if (!name || !name.trim()) throw new Error('project name is required');
  const info = db.prepare('INSERT INTO projects (name, note) VALUES (?, ?)').run(name.trim(), note);
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
}

// A status change logs a project_status entry on every item in the project.
function updateProject(id, { name, status, note }) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!p) throw new Error('project not found');
  const newStatus = status ?? p.status;
  db.prepare('UPDATE projects SET name = ?, status = ?, note = ? WHERE id = ?')
    .run(name ?? p.name, newStatus, note ?? p.note, id);
  if (newStatus !== p.status) {
    const items = db.prepare('SELECT id FROM items WHERE project_id = ?').all(id);
    for (const it of items) {
      logEntry(it.id, 'project_status',
        `Project "${name ?? p.name}" status: ${p.status} -> ${newStatus}`, note || '');
    }
  }
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

function createArea(name) {
  if (!name || !name.trim()) throw new Error('area name is required');
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM areas').get().m;
  const info = db.prepare('INSERT INTO areas (name, sort_order) VALUES (?, ?)').run(name.trim(), max + 1);
  return db.prepare('SELECT * FROM areas WHERE id = ?').get(info.lastInsertRowid);
}

// --- Configurable list labels -------------------------------------------
// Labels are display-only: items always store the stable list key, so a
// rename touches one config row and nothing else.
function getLabels() {
  const labels = { ...DEFAULT_LABELS };
  for (const row of db.prepare("SELECT key, value FROM config WHERE key LIKE 'label:%'").all()) {
    const list = row.key.slice('label:'.length);
    if (GTD_LISTS.includes(list) && row.value.trim()) labels[list] = row.value;
  }
  return labels;
}

function setLabel(list, label) {
  if (!GTD_LISTS.includes(list)) throw new Error(`invalid gtd_list: ${list}`);
  label = String(label ?? '').trim();
  if (!label) throw new Error('label is required');
  if (label.length > 40) throw new Error('label is too long (max 40 characters)');
  db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(`label:${list}`, label);
  return getLabels();
}

module.exports = {
  db, GTD_LISTS, DEFAULT_LABELS, normalizeText, getState, createItem, updateItem, refreshItem, closeItemsByHeadline, moveItem, setOrder,
  getLabels, setLabel,
  addTag, removeTag, addNote, setDate, getTimeline,
  getHistory: getTimeline, // back-compat alias
  createProject, updateProject, createArea,
};
