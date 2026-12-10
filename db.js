// Data layer for gtd-dash. SQLite via Node's built-in node:sqlite (Node >= 22.5).
// To move to Supabase/Postgres later, reimplement the functions in this file
// against the Supabase client or pg — the API surface in server.js stays the same.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.GTD_DB || path.join(__dirname, 'gtd.db');
const db = new DatabaseSync(DB_PATH);
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

const GTD_LISTS = ['next', 'waiting', 'someday', 'done', 'archive'];
const CLOSED = new Set(['done', 'archive']);

function logHistory(itemId, eventType, detail = '') {
  db.prepare('INSERT INTO history (item_id, event_type, detail) VALUES (?, ?, ?)')
    .run(itemId, eventType, detail);
}

function itemWithTags(row) {
  if (!row) return null;
  const tags = db.prepare(
    `SELECT t.id, t.name FROM tags t JOIN item_tags it ON it.tag_id = t.id
     WHERE it.item_id = ? ORDER BY t.name`).all(row.id);
  return { ...row, tags };
}

function getState() {
  const areas = db.prepare('SELECT * FROM areas ORDER BY sort_order, id').all();
  const projects = db.prepare('SELECT * FROM projects ORDER BY id').all();
  const items = db.prepare('SELECT * FROM items ORDER BY sort_order, id').all().map(itemWithTags);
  const tags = db.prepare('SELECT * FROM tags ORDER BY name').all();
  const open = items.filter(i => !CLOSED.has(i.gtd_list));
  return {
    areas, projects, items, tags,
    counts: {
      open: open.length,
      done: items.filter(i => i.gtd_list === 'done').length,
      archived: items.filter(i => i.gtd_list === 'archive').length,
    },
  };
}

function createItem({ headline, detail = '', area_id = null, gtd_list = 'next', project_id = null }) {
  if (!headline || !headline.trim()) throw new Error('headline is required');
  if (!GTD_LISTS.includes(gtd_list)) throw new Error(`invalid gtd_list: ${gtd_list}`);
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM items WHERE area_id IS ?').get(area_id).m;
  const info = db.prepare(
    `INSERT INTO items (headline, detail, area_id, gtd_list, project_id, sort_order)
     VALUES (?, ?, ?, ?, ?, ?)`).run(headline.trim(), detail, area_id, gtd_list, project_id, max + 1);
  logHistory(info.lastInsertRowid, 'created', `Created in ${gtd_list}`);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(info.lastInsertRowid));
}

// Generic patch: headline, detail, note, area_id, gtd_list, project_id.
// Every change writes a history entry; done/archive set closed_at, reopening clears it.
function updateItem(id, patch) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };

  if (patch.headline !== undefined && patch.headline !== item.headline) {
    set('headline', patch.headline); logHistory(id, 'edited', `Headline: "${item.headline}" -> "${patch.headline}"`);
  }
  if (patch.detail !== undefined && patch.detail !== item.detail) {
    set('detail', patch.detail); logHistory(id, 'edited', 'Detail updated');
  }
  if (patch.note !== undefined && patch.note !== item.note) {
    set('note', patch.note); logHistory(id, 'note', patch.note ? 'Note updated' : 'Note cleared');
  }
  if (patch.area_id !== undefined && patch.area_id !== item.area_id) {
    set('area_id', patch.area_id);
    const name = a => a == null ? 'none' : (db.prepare('SELECT name FROM areas WHERE id = ?').get(a)?.name ?? a);
    logHistory(id, 'moved', `Area: ${name(item.area_id)} -> ${name(patch.area_id)}`);
  }
  if (patch.project_id !== undefined && patch.project_id !== item.project_id) {
    set('project_id', patch.project_id);
    const name = p => p == null ? 'none' : (db.prepare('SELECT name FROM projects WHERE id = ?').get(p)?.name ?? p);
    logHistory(id, 'project', `Project: ${name(item.project_id)} -> ${name(patch.project_id)}`);
  }
  if (patch.gtd_list !== undefined && patch.gtd_list !== item.gtd_list) {
    if (!GTD_LISTS.includes(patch.gtd_list)) throw new Error(`invalid gtd_list: ${patch.gtd_list}`);
    set('gtd_list', patch.gtd_list);
    if (CLOSED.has(patch.gtd_list)) {
      set('closed_at', new Date().toISOString());
      logHistory(id, patch.gtd_list === 'done' ? 'done' : 'archive', `Moved to ${patch.gtd_list}`);
    } else if (CLOSED.has(item.gtd_list)) {
      set('closed_at', null);
      logHistory(id, 'reopened', `Reopened to ${patch.gtd_list}`);
    } else {
      logHistory(id, 'moved', `GTD list: ${item.gtd_list} -> ${patch.gtd_list}`);
    }
  }
  if (!sets.length) return itemWithTags(item);
  set('updated_at', new Date().toISOString());
  db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

// Swap sort_order with the neighbor above/below within the same area (scope=area)
// or the same GTD list (scope=gtd).
function moveItem(id, direction, scope = 'area') {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new Error('item not found');
  const col = scope === 'gtd' ? 'gtd_list' : 'area_id';
  const key = scope === 'gtd' ? item.gtd_list : item.area_id;
  const cmp = direction === 'up' ? '<' : '>';
  const ord = direction === 'up' ? 'DESC' : 'ASC';
  const neighbor = db.prepare(
    `SELECT * FROM items WHERE ${col} IS ? AND (sort_order ${cmp} ? OR (sort_order = ? AND id ${cmp} ?))
     ORDER BY sort_order ${ord}, id ${ord} LIMIT 1`).get(key, item.sort_order, item.sort_order, item.id);
  if (!neighbor) return itemWithTags(item); // already at the edge
  db.prepare('UPDATE items SET sort_order = ? WHERE id = ?').run(neighbor.sort_order, item.id);
  db.prepare('UPDATE items SET sort_order = ? WHERE id = ?').run(item.sort_order, neighbor.id);
  logHistory(id, 'moved', `Moved ${direction} (${scope})`);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

function addTag(itemId, name) {
  name = (name || '').trim().toLowerCase();
  if (!name) throw new Error('tag name is required');
  db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(name);
  const tag = db.prepare('SELECT * FROM tags WHERE name = ?').get(name);
  const info = db.prepare('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)').run(itemId, tag.id);
  if (info.changes) logHistory(itemId, 'tag', `Tag added: ${name}`);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(itemId));
}

function removeTag(itemId, tagId) {
  const tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(tagId);
  const info = db.prepare('DELETE FROM item_tags WHERE item_id = ? AND tag_id = ?').run(itemId, tagId);
  if (info.changes && tag) logHistory(itemId, 'tag', `Tag removed: ${tag.name}`);
  return itemWithTags(db.prepare('SELECT * FROM items WHERE id = ?').get(itemId));
}

function getHistory(itemId) {
  return db.prepare('SELECT * FROM history WHERE item_id = ? ORDER BY id DESC').all(itemId);
}

function createProject({ name, note = '' }) {
  if (!name || !name.trim()) throw new Error('project name is required');
  const info = db.prepare('INSERT INTO projects (name, note) VALUES (?, ?)').run(name.trim(), note);
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
}

function updateProject(id, { name, status, note }) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!p) throw new Error('project not found');
  db.prepare('UPDATE projects SET name = ?, status = ?, note = ? WHERE id = ?')
    .run(name ?? p.name, status ?? p.status, note ?? p.note, id);
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

function createArea(name) {
  if (!name || !name.trim()) throw new Error('area name is required');
  const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM areas').get().m;
  const info = db.prepare('INSERT INTO areas (name, sort_order) VALUES (?, ?)').run(name.trim(), max + 1);
  return db.prepare('SELECT * FROM areas WHERE id = ?').get(info.lastInsertRowid);
}

module.exports = {
  db, GTD_LISTS, getState, createItem, updateItem, moveItem,
  addTag, removeTag, getHistory, createProject, updateProject, createArea,
};
