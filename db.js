// Data layer for gtd-dash. SQLite via Node's built-in node:sqlite (Node >= 22.13).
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
const PROJECT_STATUSES = ['active', 'done', 'archived'];
// moveItem scope -> the item field that defines its column.
const MOVE_COLUMNS = { area: 'area_id', gtd: 'gtd_list', project: 'project_id' };
migrate();

// --- Migration from the pre-timeline schema (items.note + history table) ---
function migrate() {
  // FK enforcement off during migration: rebuilding items would otherwise
  // cascade-delete the timeline rows that reference it.
  db.exec('PRAGMA foreign_keys = OFF');
  // One transaction: an interrupted upgrade must leave the old database
  // intact, never half-copied. (The pragma has no effect inside one.)
  db.exec('BEGIN IMMEDIATE');
  try {
    migrateTables();
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  db.exec('PRAGMA foreign_keys = ON');
}

function migrateTables() {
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
}

// Wording comparison for refresh noise control: text that differs only
// in case, whitespace, or punctuation is the SAME text. A refresh that
// merely rephrases an item must not rewrite the stored wording or earn
// a timeline entry; only a normalized difference is new substance.
// Currency, percent, plus, and a minus sign before a number carry meaning
// ($50 is not €50), so they are kept.
function normalizeText(s) {
  return String(s ?? '').toLowerCase()
    .replace(/[^\p{L}\p{N}\p{Sc}%+-]|(?<=[\p{L}\p{N}])-|-(?!\p{N})/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Run a mutation as one transaction. The change and the timeline entry that
// records it land together or not at all, so a rejected patch can never
// leave an entry for something that did not happen. Applied at the exports;
// functions in this file call each other unwrapped, so it never nests.
const atomic = fn => (...args) => {
  db.exec('BEGIN');
  try {
    const out = fn(...args);
    db.exec('COMMIT');
    return out;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
};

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
  // Must be a real calendar day: an impossible date (2026-02-31) would never
  // compare as arrived, so a Delayed item carrying one would never wake.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
  if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    throw new Error(`invalid date: ${date} (want a real YYYY-MM-DD day)`);
  }
  return date;
}

function createItem({ headline, detail = '', area_id = null, gtd_list = 'inbox', project_id = null, date = null, note = '' }) {
  if (!headline || !headline.trim()) throw new Error('headline is required');
  if (!GTD_LISTS.includes(gtd_list)) throw new Error(`invalid gtd_list: ${gtd_list}`);
  date = checkDate(date);
  // Board-wide maximum, so a new item lands last in every view.
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM items').get().m;
  const info = db.prepare(
    `INSERT INTO items (headline, detail, area_id, gtd_list, project_id, date, sort_order, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(headline.trim(), detail, area_id, gtd_list, project_id, date, max + 1,
    CLOSED.has(gtd_list) ? new Date().toISOString() : null);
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
  if (patch.headline !== undefined && !String(patch.headline ?? '').trim()) throw new Error('headline is required');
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

// A refresh date must be copied from an explicit source, never inferred:
// the caller's note has to cite that source ("Source: calendar …",
// "Source: tracking …", or the item's own Due line / timeline for a wake).
// A date change without such a citation keeps the old date — that is what
// stops dates flapping between runs that read different sources, or none.
const SOURCE_NOTE = /(source\s*:|\bcalendar\b|\btracking\b|\btracked\b|\bdue line\b|\btimeline\b)/i;
const citesSource = note => SOURCE_NOTE.test(String(note ?? ''));

// The one part of `detail` whose change is substantive on its own: an
// explicit "Next:" / "Next action:" line. Rewriting the summary around
// it is not a timeline event.
function nextAction(detail) {
  const m = String(detail ?? '').match(/^\s*next(?: action)?\s*[:\-]\s*(.+)$/im);
  return m ? normalizeText(m[1]) : '';
}

// Daily-refresh update for one item. Substantive changes — GTD list,
// date, next action, area, project — earn a single 'refreshed' entry
// with the diff spelled out in its detail. A summary rewrite of
// `detail` is stored but logs nothing: timelines record what changed
// about the commitment, not how it was rephrased. Wording that is
// unchanged in substance (normalized-equal) is not even written back:
// the stored text stays verbatim. A refresh that changes nothing
// substantive writes no entry at all — silence means nothing changed.
// Every entry a refresh writes carries a reason: the caller's `note`,
// or an explicit marker when none was supplied, so a missing reason is
// visible instead of silent. Closed (done/archive) items are
// permanent: refresh leaves them untouched and never resurrects them.
// Manual edits go through updateItem, which still logs every exact
// change (including clearing a date on purpose).
// Guards keep a refresh from losing an item or its date: `status`
// accepts only 'done' (a moot item is archived with
// gtd_list: 'archive'); an empty date (null/'') never overwrites an
// existing one; a date change without a note citing its source keeps
// the old date; and a refresh may not leave an item in Delayed
// without the date that brings it back.
function refreshItem(id, patch) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  if (patch.status != null && patch.status !== 'done') {
    throw new Error(`invalid status: ${patch.status} (only 'done'; to archive, send gtd_list: 'archive')`);
  }
  if (CLOSED.has(item.gtd_list)) return itemWithTags(item);
  if (patch.status === 'done' || patch.closed === true) {
    const now = new Date().toISOString();
    db.prepare("UPDATE items SET gtd_list = 'done', closed_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
    logEntry(id, 'done', 'Closed by the daily refresh', patch.note || 'No reason supplied');
    return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
  }
  const sets = [], vals = [], diffs = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };

  if (patch.detail !== undefined &&
      normalizeText(patch.detail) !== normalizeText(item.detail)) {
    set('detail', patch.detail);
    if (nextAction(patch.detail) !== nextAction(item.detail)) {
      diffs.push('next action updated');
    }
    // Otherwise a summary rewrite: stored, but no timeline entry.
  }
  // Empty never overwrites, and an uncited change keeps the old date;
  // other fields in the same patch still apply.
  let effectiveDate = item.date;
  if (patch.date !== undefined) {
    const date = checkDate(patch.date);
    if (date && date !== item.date && citesSource(patch.note)) {
      set('date', date);
      effectiveDate = date;
      diffs.push(`date ${item.date ?? 'none'} -> ${date}`);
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
  const nextList = patch.gtd_list ?? item.gtd_list;
  if (nextList === 'delayed' && !effectiveDate && (item.gtd_list !== 'delayed' || item.date)) {
    throw new Error('a refresh cannot leave a Delayed item without a wake date');
  }
  if (!sets.length) return itemWithTags(item); // no change: no entry, no write
  set('updated_at', new Date().toISOString());
  db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  if (diffs.length) {
    logEntry(id, 'refreshed',
      `Updated by the daily refresh: ${diffs.join('; ')}`,
      patch.note || 'No reason supplied');
  }
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

// Bulk auto-close by exact headline: the one OPEN item with that headline
// moves to Done with one 'done' entry. Closed items sharing the headline
// (last month's bill) are ignored. Unknown headlines are skipped, and so
// are headlines matching several open items, since guessing could close the
// wrong commitment. Returns the items closed; callers compare to spot skips.
function closeItemsByHeadline(headlines, note = '') {
  const closed = [];
  for (const headline of headlines || []) {
    const open = db.prepare('SELECT * FROM items WHERE headline = ?').all(headline)
      .filter(i => !CLOSED.has(i.gtd_list));
    if (open.length !== 1) continue;
    closed.push(refreshItem(open[0].id, { status: 'done', note }));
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
// left out stay where they are. Items whose position actually changes get
// one 'moved' timeline entry each, carrying the caller's note (or an
// explicit marker when none was supplied); unchanged positions stay silent.
function setOrder(ids, note = '') {
  if (!Array.isArray(ids) || !ids.length) throw new Error('ids are required');
  if (new Set(ids).size !== ids.length) throw new Error('ids must be unique');
  const get = db.prepare('SELECT * FROM items WHERE id = ?');
  const rows = () => ids.map(id => get.get(id));
  const items = rows();
  if (items.some(i => !i)) throw new Error('item not found');
  if (items.some(i => i.gtd_list !== items[0].gtd_list)) throw new Error('items must share one GTD list');
  breakOrderTies();
  const before = new Map(rows().map(i => [i.id, i.sort_order]));
  const slots = rows().map(i => i.sort_order).sort((a, b) => a - b);
  const upd = db.prepare('UPDATE items SET sort_order = ? WHERE id = ?');
  ids.forEach((id, i) => {
    upd.run(slots[i], id);
    if (before.get(id) !== slots[i]) {
      logEntry(id, 'moved', 'Reordered within its GTD list', note || 'No reason supplied');
    }
  });
  return rows().map(itemWithTags);
}

// Swap sort_order with the neighbor above/below in the same column: the same
// area (scope=area), GTD list (scope=gtd), or project (scope=project). Area
// and "No project" columns don't mix open and closed items, so a move there
// skips the ones not shown beside it. Older databases can hold equal
// sort_order values; swapping those would change nothing, so ties are
// broken first.
function moveItem(id, direction, scope = 'area', note = '') {
  if (direction !== 'up' && direction !== 'down') throw new Error(`invalid direction: ${direction}`);
  if (!Object.hasOwn(MOVE_COLUMNS, scope)) throw new Error(`invalid scope: ${scope}`);
  let item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  const col = MOVE_COLUMNS[scope];
  const key = item[col];
  const sameState = scope === 'area' || (scope === 'project' && key == null)
    ? `AND gtd_list ${CLOSED.has(item.gtd_list) ? 'IN' : 'NOT IN'} ('done', 'archive')` : '';
  const cmp = direction === 'up' ? '<' : '>';
  const ord = direction === 'up' ? 'DESC' : 'ASC';
  let neighbor = db.prepare(
    `SELECT * FROM items WHERE ${col} IS ? ${sameState} AND (sort_order ${cmp} ? OR (sort_order = ? AND id ${cmp} ?))
     ORDER BY sort_order ${ord}, id ${ord} LIMIT 1`).get(key, item.sort_order, item.sort_order, item.id);
  if (!neighbor) { // already at the edge: nothing moves, but keep the note
    if (note) logEntry(id, 'note', '', note);
    return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
  }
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
  else if (note) logEntry(itemId, 'note', '', note); // already tagged: keep the note
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(itemId));
}

function removeTag(itemId, tagId, note = '') {
  const tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(tagId);
  const info = db.prepare('DELETE FROM item_tags WHERE item_id = ? AND tag_id = ?').run(itemId, tagId);
  if (info.changes && tag) logEntry(itemId, 'tag_removed', `Tag removed: ${tag.name}`, note);
  else if (note) logEntry(itemId, 'note', '', note); // wasn't tagged: keep the note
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
  if (name != null && !name.trim()) throw new Error('project name is required');
  if (status != null && !PROJECT_STATUSES.includes(status)) throw new Error(`invalid project status: ${status}`);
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
  db, GTD_LISTS, DEFAULT_LABELS, normalizeText, getState,
  createItem: atomic(createItem), updateItem: atomic(updateItem), refreshItem: atomic(refreshItem),
  closeItemsByHeadline: atomic(closeItemsByHeadline), moveItem: atomic(moveItem), setOrder: atomic(setOrder),
  getLabels, setLabel,
  addTag: atomic(addTag), removeTag: atomic(removeTag), addNote, setDate: atomic(setDate), getTimeline,
  getHistory: getTimeline, // back-compat alias
  createProject, updateProject: atomic(updateProject), createArea,
};
