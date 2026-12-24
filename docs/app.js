// gtd-dash static demo (GitHub Pages): same UI as the server version, but the
// data layer is localStorage in the visitor's browser instead of the Express
// API + SQLite. The store below mirrors db.js operation-for-operation — same
// validation, same unified-timeline entries (every change plus its optional
// note), same closed_at handling — so the demo behaves exactly like the
// self-hosted app. No network calls are made.
const DEFAULT_LABELS = { inbox: 'Inbox', doing: 'Doing', sent: 'Sent', delayed: 'Delayed', done: 'Done', archive: 'Archive' };
const labels = () => ({ ...DEFAULT_LABELS, ...(state?.labels || {}) });
const ENTRY_LABELS = {
  created: 'Created', moved: 'Moved', date_changed: 'Date changed',
  tag_added: 'Tag added', tag_removed: 'Tag removed',
  project_assigned: 'Project', project_status: 'Project status',
  done: 'Done', archived: 'Archived', reopened: 'Reopened',
  edited: 'Edited', refreshed: 'Refreshed', note: 'Note',
};
let state = null;
let view = 'gtd';
let tagFilter = null;
let searchQuery = '';
let openItemId = null;
// Which groups are collapsed. Client-side view state only — expanded by
// default, nothing persisted. expandedGroups records explicit expansions
// of groups that start folded (the done projects section), so they stay open for the
// session once the user unfolds them.
const collapsedGroups = new Set();
const expandedGroups = new Set();
const isCollapsed = (key, defaultCollapsed = false) =>
  expandedGroups.has(key) ? false : collapsedGroups.has(key) || defaultCollapsed;
function toggleGroup(key, defaultCollapsed = false) {
  if (isCollapsed(key, defaultCollapsed)) {
    collapsedGroups.delete(key);
    expandedGroups.add(key);
  } else {
    expandedGroups.delete(key);
    collapsedGroups.add(key);
  }
  render();
  // render() rebuilt the header that was just pressed: hand focus back so
  // keyboard users keep their place.
  document.querySelector(`[data-group="${key}"]`)?.focus({ preventScroll: true });
}
// Horizontal scroll per project section, by section key. render() rebuilds
// the rows, so the position is saved before and restored after.
const sectionScroll = new Map();

// --- localStorage store (mirrors db.js) ---
const LS_KEY = 'gtd-dash-demo-v2'; // v2: unified timeline (v1 data is discarded)
const GTD_LISTS = ['inbox', 'doing', 'sent', 'delayed', 'done', 'archive'];
const LEGACY_LISTS = { next: 'doing', waiting: 'sent', someday: 'delayed' };
const CLOSED = new Set(['done', 'archive']);
const PROJECT_STATUSES = ['active', 'done', 'archived'];
// moveItem scope -> the item field that defines its column.
const MOVE_COLUMNS = { area: 'area_id', gtd: 'gtd_list', project: 'project_id' };

// SQLite datetime('now') format, so timestamps read the same as the server app.
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function emptyDb() {
  return { areas: [], projects: [], items: [], tags: [], item_tags: [], timeline: [], labels: {},
           seq: { area: 0, project: 0, item: 0, tag: 0, timeline: 0 } };
}

let db; // assigned by loadDb(); declared first because seeding writes to it
db = loadDb();
function loadDb() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Six-list migration for demo data saved by older versions.
      parsed.labels = parsed.labels || {};
      for (const item of parsed.items || []) {
        if (LEGACY_LISTS[item.gtd_list]) item.gtd_list = LEGACY_LISTS[item.gtd_list];
      }
      return parsed;
    }
  } catch (e) { /* storage unavailable or corrupt: fall through to a fresh seed */ }
  const fresh = emptyDb();
  seedDb(fresh);
  saveDb(fresh);
  return fresh;
}
function saveDb(d = db) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(d)); } catch (e) { /* demo still works in-memory */ }
}

function logEntry(itemId, entryType, detail = '', note = '') {
  db.timeline.push({ id: ++db.seq.timeline, item_id: itemId, entry_type: entryType, detail, note: note || '', created_at: nowSql() });
}

function itemWithTags(row) {
  if (!row) return null;
  const tags = db.item_tags.filter(it => it.item_id === row.id)
    .map(it => db.tags.find(t => t.id === it.tag_id))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
  const has_notes = db.timeline.some(e => e.item_id === row.id && (e.entry_type === 'note' || e.note));
  return { ...row, tags, has_notes };
}

function getState() {
  const areas = [...db.areas].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const projects = [...db.projects].sort((a, b) => a.id - b.id);
  const items = [...db.items].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map(itemWithTags);
  const tags = [...db.tags].sort((a, b) => a.name.localeCompare(b.name));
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
  const max = db.items.reduce((m, i) => Math.max(m, i.sort_order), 0);
  const item = {
    id: ++db.seq.item, headline: headline.trim(), detail, area_id, gtd_list, project_id, date,
    sort_order: max + 1, created_at: nowSql(), updated_at: nowSql(),
    closed_at: CLOSED.has(gtd_list) ? new Date().toISOString() : null,
  };
  db.items.push(item);
  logEntry(item.id, 'created', `Created in ${gtd_list}${date ? ` for ${date}` : ''}`, note);
  return itemWithTags(item);
}

// Generic patch: headline, detail, area_id, gtd_list, project_id, date.
// patch.note attaches to every timeline entry this patch produces; with no
// other change it becomes a pure note entry. Done/archive set closed_at,
// reopening clears it.
function updateItem(id, patch) {
  const item = db.items.find(i => i.id === id);
  if (!item) throw new Error('item not found');
  // Validate before touching anything: a rejected patch must leave no trace.
  if (patch.headline !== undefined && !String(patch.headline ?? '').trim()) throw new Error('headline is required');
  if (patch.date !== undefined) checkDate(patch.date);
  if (patch.gtd_list !== undefined && !GTD_LISTS.includes(patch.gtd_list)) {
    throw new Error(`invalid gtd_list: ${patch.gtd_list}`);
  }
  const note = patch.note || '';
  let changed = false, entries = 0;
  const set = (col, v) => { item[col] = v; changed = true; };
  const log = (type, detail) => { logEntry(id, type, detail, note); entries++; };

  if (patch.headline !== undefined && patch.headline !== item.headline) {
    log('edited', `Headline: "${item.headline}" -> "${patch.headline}"`); set('headline', patch.headline);
  }
  if (patch.detail !== undefined && patch.detail !== item.detail) {
    set('detail', patch.detail); log('edited', 'Detail updated');
  }
  if (patch.date !== undefined) {
    const date = checkDate(patch.date);
    if (date !== item.date) {
      log('date_changed', `Date: ${item.date ?? 'none'} -> ${date ?? 'none'}`);
      set('date', date);
    }
  }
  if (patch.area_id !== undefined && patch.area_id !== item.area_id) {
    const name = a => a == null ? 'none' : (db.areas.find(x => x.id === a)?.name ?? a);
    log('moved', `Area: ${name(item.area_id)} -> ${name(patch.area_id)}`);
    set('area_id', patch.area_id);
  }
  if (patch.project_id !== undefined && patch.project_id !== item.project_id) {
    const name = p => p == null ? 'none' : (db.projects.find(x => x.id === p)?.name ?? p);
    log('project_assigned', `Project: ${name(item.project_id)} -> ${name(patch.project_id)}`);
    set('project_id', patch.project_id);
  }
  if (patch.gtd_list !== undefined && patch.gtd_list !== item.gtd_list) {
    if (CLOSED.has(patch.gtd_list)) {
      set('closed_at', new Date().toISOString());
      log(patch.gtd_list === 'done' ? 'done' : 'archived', `Moved to ${patch.gtd_list}`);
    } else if (CLOSED.has(item.gtd_list)) {
      set('closed_at', null);
      log('reopened', `Reopened to ${patch.gtd_list}`);
    } else {
      log('moved', `GTD list: ${item.gtd_list} -> ${patch.gtd_list}`);
    }
    set('gtd_list', patch.gtd_list);
  }
  if (note && !entries) logEntry(id, 'note', '', note);
  if (!changed) return itemWithTags(item);
  item.updated_at = new Date().toISOString();
  return itemWithTags(item);
}

function addNote(itemId, text) {
  if (!text || !text.trim()) throw new Error('note text is required');
  const item = db.items.find(i => i.id === itemId);
  if (!item) throw new Error('item not found');
  logEntry(itemId, 'note', '', text.trim());
  return itemWithTags(item);
}

function setDate(itemId, date, note = '') {
  return updateItem(itemId, { date, note });
}

// Renumber every item 1..N in its current order. Every view sorts by
// (sort_order, id), so nothing visibly moves; values just become distinct.
function breakOrderTies() {
  [...db.items].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .forEach((it, i) => { it.sort_order = i + 1; });
}

// Swap sort_order with the neighbor above/below in the same column: the same
// area (scope=area), GTD list (scope=gtd), or project (scope=project). Area
// and "No project" columns don't mix open and closed items, so a move there
// skips the ones not shown beside it. Older saved data can hold equal
// sort_order values; swapping those would change nothing, so ties are
// broken first.
function moveItem(id, direction, scope = 'area', note = '') {
  if (direction !== 'up' && direction !== 'down') throw new Error(`invalid direction: ${direction}`);
  if (!Object.hasOwn(MOVE_COLUMNS, scope)) throw new Error(`invalid scope: ${scope}`);
  const item = db.items.find(i => i.id === id);
  if (!item) throw new Error('item not found');
  const key = MOVE_COLUMNS[scope];
  const sameState = scope === 'area' || (scope === 'project' && item[key] == null);
  const siblings = db.items.filter(i => i[key] === item[key]
    && (!sameState || CLOSED.has(i.gtd_list) === CLOSED.has(item.gtd_list)))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const idx = siblings.findIndex(i => i.id === id);
  const neighbor = direction === 'up' ? siblings[idx - 1] : siblings[idx + 1];
  if (!neighbor) { // already at the edge: nothing moves, but keep the note
    if (note) logEntry(id, 'note', '', note);
    return itemWithTags(item);
  }
  if (item.sort_order === neighbor.sort_order) breakOrderTies();
  [item.sort_order, neighbor.sort_order] = [neighbor.sort_order, item.sort_order];
  logEntry(id, 'moved', `Moved ${direction} (${scope})`, note);
  return itemWithTags(item);
}

function addTag(itemId, name, note = '') {
  name = (name || '').trim().toLowerCase();
  if (!name) throw new Error('tag name is required');
  let tag = db.tags.find(t => t.name === name);
  if (!tag) { tag = { id: ++db.seq.tag, name }; db.tags.push(tag); }
  if (!db.item_tags.some(it => it.item_id === itemId && it.tag_id === tag.id)) {
    db.item_tags.push({ item_id: itemId, tag_id: tag.id });
    logEntry(itemId, 'tag_added', `Tag added: ${name}`, note);
  } else if (note) {
    logEntry(itemId, 'note', '', note); // already tagged: keep the note
  }
  return itemWithTags(db.items.find(i => i.id === itemId));
}

function removeTag(itemId, tagId, note = '') {
  const tag = db.tags.find(t => t.id === tagId);
  const before = db.item_tags.length;
  db.item_tags = db.item_tags.filter(it => !(it.item_id === itemId && it.tag_id === tagId));
  if (db.item_tags.length !== before && tag) logEntry(itemId, 'tag_removed', `Tag removed: ${tag.name}`, note);
  else if (note) logEntry(itemId, 'note', '', note); // wasn't tagged: keep the note
  return itemWithTags(db.items.find(i => i.id === itemId));
}

function getTimeline(itemId) {
  return db.timeline.filter(e => e.item_id === itemId).sort((a, b) => b.id - a.id);
}

function createProject({ name, note = '' }) {
  if (!name || !name.trim()) throw new Error('project name is required');
  const p = { id: ++db.seq.project, name: name.trim(), status: 'active', note, created_at: nowSql() };
  db.projects.push(p);
  return p;
}

function updateProject(id, { name, status, note }) {
  const p = db.projects.find(x => x.id === id);
  if (!p) throw new Error('project not found');
  if (name != null && !name.trim()) throw new Error('project name is required');
  if (status != null && !PROJECT_STATUSES.includes(status)) throw new Error(`invalid project status: ${status}`);
  const newStatus = status ?? p.status;
  if (name != null) p.name = name;
  if (note != null) p.note = note;
  if (newStatus !== p.status) {
    const old = p.status;
    p.status = newStatus;
    db.items.filter(i => i.project_id === id).forEach(it =>
      logEntry(it.id, 'project_status', `Project "${p.name}" status: ${old} -> ${newStatus}`, note || ''));
  }
  return p;
}

function createArea(name) {
  if (!name || !name.trim()) throw new Error('area name is required');
  const max = db.areas.reduce((m, a) => Math.max(m, a.sort_order), 0);
  const a = { id: ++db.seq.area, name: name.trim(), sort_order: max + 1 };
  db.areas.push(a);
  return a;
}

function getLabels() {
  const out = { ...DEFAULT_LABELS };
  for (const [k, v] of Object.entries(db.labels || {})) {
    if (GTD_LISTS.includes(k) && String(v).trim()) out[k] = v;
  }
  return out;
}

function setLabel(list, label) {
  if (!GTD_LISTS.includes(list)) throw new Error(`invalid gtd_list: ${list}`);
  label = String(label ?? '').trim();
  if (!label) throw new Error('label is required');
  if (label.length > 40) throw new Error('label is too long (max 40 characters)');
  db.labels = db.labels || {};
  db.labels[list] = label;
  return getLabels();
}

// Same generic demo data as seed.js, built through the store functions so
// timeline entries exist from the start.
function seedDb(fresh) {
  db = fresh;
  const personal = createArea('Personal');
  const work = createArea('Work');
  const home = createArea('Home');
  const kitchen = createProject({ name: 'Kitchen remodel', note: 'Demo project' });
  const spanish = createProject({ name: 'Learn Spanish', note: 'Demo project' });
  const add = (headline, opts = {}) => {
    const item = createItem({ headline, ...opts });
    (opts.tags || []).forEach(t => addTag(item.id, t));
    return item;
  };
  const dentist = add('Book dentist appointment', { area_id: personal.id, gtd_list: 'doing', date: '2026-12-18', tags: ['calls', 'health'] });
  setDate(dentist.id, '2026-12-21', 'Clinic only had morning slots that week; moved to the following Monday.');
  addNote(dentist.id, 'Ask about the chipped molar while booking.');
  add('Renew library card', { area_id: personal.id, gtd_list: 'delayed', date: '2027-01-11', tags: ['errands'] });
  add('Prepare quarterly report draft', { area_id: work.id, gtd_list: 'doing', tags: ['writing'] });
  add('Waiting on vendor quote for laptops', { area_id: work.id, gtd_list: 'sent', tags: ['waiting-on'] });
  add('Measure kitchen cabinets', { area_id: home.id, gtd_list: 'doing', project_id: kitchen.id, tags: ['errands'] });
  add('Get three contractor bids', { area_id: home.id, gtd_list: 'sent', project_id: kitchen.id });
  add('Practice Spanish 15 minutes', { area_id: personal.id, gtd_list: 'doing', project_id: spanish.id, tags: ['daily'] });
  add('Fix leaky faucet', { area_id: home.id, gtd_list: 'inbox', tags: ['errands'] });
  const done = add('File last month\'s receipts', { area_id: personal.id, gtd_list: 'doing' });
  updateItem(done.id, { gtd_list: 'done', note: 'Filed with the December expenses.' });
  // A finished project, so the Projects view's done section has something in it.
  const garage = createProject({ name: 'Garage cleanout', note: 'Demo project' });
  const shelves = add('Put up garage shelves', { area_id: home.id, gtd_list: 'doing', project_id: garage.id });
  updateItem(shelves.id, { gtd_list: 'done' });
  updateProject(garage.id, { status: 'done' });
}

// --- API shim: same routes as server.js, dispatched to the store above.
// Returns deep clones, like JSON over HTTP, so the UI can never mutate
// the store by reference.
const api = async (method, url, body) => {
  let result;
  const itemMatch = url.match(/^\/api\/items\/(\d+)(\/.*)?$/);
  const projMatch = url.match(/^\/api\/projects\/(\d+)$/);
  const labelMatch = url.match(/^\/api\/labels\/(\w+)$/);
  if (method === 'GET' && url === '/api/state') result = getState();
  else if (method === 'POST' && url === '/api/items') result = createItem(body || {});
  else if (method === 'POST' && url === '/api/projects') result = createProject(body || {});
  else if (method === 'POST' && url === '/api/areas') result = createArea((body || {}).name);
  else if (itemMatch) {
    const id = +itemMatch[1], rest = itemMatch[2] || '';
    const tagMatch = rest.match(/^\/tags\/(\d+)$/);
    if (method === 'PATCH' && !rest) result = updateItem(id, body || {});
    else if (method === 'POST' && rest === '/move') result = moveItem(id, body.direction, body.scope, body.note);
    else if (method === 'POST' && rest === '/notes') result = addNote(id, body.text);
    else if (method === 'PATCH' && rest === '/date') result = setDate(id, body.date, body.note);
    else if (method === 'POST' && rest === '/tags') result = addTag(id, body.name, body.note);
    else if (method === 'DELETE' && tagMatch) result = removeTag(id, +tagMatch[1], body && body.note);
    else if (method === 'GET' && (rest === '/timeline' || rest === '/history')) result = getTimeline(id);
  } else if (method === 'PATCH' && projMatch) result = updateProject(+projMatch[1], body || {});
  else if (method === 'PATCH' && labelMatch) result = setLabel(labelMatch[1], (body || {}).label);
  if (result === undefined) throw new Error(`unknown route: ${method} ${url}`);
  saveDb();
  return JSON.parse(JSON.stringify(result));
};

async function refresh() {
  state = await api('GET', '/api/state');
  render();
  if (openItemId) await loadTimeline(openItemId);
}

// Stay fresh without a reload (issue #18): the agent and other tabs
// change the board behind this page, so refetch the board — and the
// open item's timeline/history, via refresh() — every 30s, and again
// whenever the window regains focus or the tab becomes visible.
// Background refetches never alert: a failure keeps the last board
// and the next poll retries. They also skip while a select or the
// date picker is being used, so a rebuild can't eat that edit;
// text inputs live outside the rebuilt board/drawer fields and keep
// their drafts across a refetch.
let refetching = false;
async function refetch() {
  if (refetching || document.hidden) return;
  const el = document.activeElement;
  if (el && (el.tagName === 'SELECT' || el.type === 'date')) return;
  refetching = true;
  try { await refresh(); } catch { /* keep the last board */ }
  finally { refetching = false; }
}
const refetchTimer = setInterval(refetch, 30000);
refetchTimer?.unref?.(); // Node/jsdom tests; a browser returns a number
window.addEventListener('focus', refetch);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refetch();
});

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const closed = i => i.gtd_list === 'done' || i.gtd_list === 'archive';
const matchesSearch = i => {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return true;
  // An item with no area or project (or an unknown id) just adds no name.
  const area = state.areas.find(a => a.id === i.area_id);
  const project = state.projects.find(p => p.id === i.project_id);
  const hay = [i.headline, i.detail, ...(i.tags || []).map(t => t.name), area?.name, project?.name]
    .filter(Boolean).join(' ').toLowerCase();
  return q.split(/\s+/).every(term => hay.includes(term));
};
const visible = i => (!tagFilter || i.tags.some(t => t.name === tagFilter)) && matchesSearch(i);

// Optional explanation typed in the drawer; rides on the next change's
// timeline entry, then clears.
function takeChangeNote() {
  const el = document.getElementById('d-change-note');
  const v = el.value.trim();
  el.value = '';
  return v || undefined;
}

// `scope` is the kind of column the card sits in, so ↑/↓ trade places with
// the neighbor shown there.
function card(item, scope) {
  const el = document.createElement('div');
  el.className = 'card' + (closed(item) ? ' closed' : '');
  const proj = state.projects.find(p => p.id === item.project_id);
  el.innerHTML = `
    <div class="headline">${esc(item.headline)}</div>
    ${item.detail ? `<div class="detail">${esc(item.detail)}</div>` : ''}
    <div class="row">
      <span>${item.tags.map(t => `<span class="chip">${esc(t.name)}</span>`).join('')}
        ${item.date ? `<span class="chip date">${esc(item.date)}</span>` : ''}
        ${closed(item) ? `<span class="chip closed">${esc(labels()[item.gtd_list])}</span>` : ''}
        ${item.has_notes ? '<span class="note-dot">● notes</span>' : ''}</span>
      <span class="moves">
        <button data-move="up" title="Move up">↑</button>
        <button data-move="down" title="Move down">↓</button>
      </span>
    </div>
    ${proj ? `<div class="detail">Project: ${esc(proj.name)}</div>` : ''}`;
  el.addEventListener('click', () => openDrawer(item.id));
  el.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', async e => {
    e.stopPropagation();
    await api('POST', `/api/items/${item.id}/move`, { direction: b.dataset.move, scope });
    refresh();
  }));
  return el;
}

// Every column header (chevron, name, count) is a collapse/expand toggle
// that hides or shows its items — GTD lists, areas, and projects alike,
// so a long board folds down to what matters. The rename (✎) button is
// GTD-list only: list labels are renameable, area/project names are not
// renamed from here.
function column(title, items, groupKey = null, { rename = false, scope = 'gtd' } = {}) {
  const col = document.createElement('section');
  col.className = 'column';
  if (!groupKey) {
    col.innerHTML = `<h2>${esc(title)} (${items.length})</h2>`;
  } else {
    const collapsed = isCollapsed(groupKey);
    col.innerHTML = `<h2><button type="button" class="group-toggle" data-group="${esc(groupKey)}"
      aria-expanded="${!collapsed}"
      aria-label="${collapsed ? 'Expand' : 'Collapse'} group: ${esc(title)}">
      <span class="chevron" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
      ${esc(title)} (${items.length})</button>${rename ? `
      <button type="button" class="group-rename" title="Rename this list"
        aria-label="Rename list: ${esc(title)}">✎</button>` : ''}</h2>`;
    col.querySelector('.group-toggle').onclick = () => toggleGroup(groupKey);
    if (rename) {
      col.querySelector('.group-rename').onclick = async () => {
        const label = prompt(`Rename list "${title}" to:`, title);
        if (label && label.trim() && label.trim() !== title) {
          await api('PATCH', `/api/labels/${groupKey}`, { label: label.trim() });
          refresh();
        }
      };
    }
    if (collapsed) return col;
  }
  items.filter(visible).forEach(i => col.appendChild(card(i, scope)));
  return col;
}

// Projects view section (Ongoing / Done & archived): a foldable heading
// over a row of project columns. Done & archived starts folded away —
// finished work should not compete for attention — and expands on tap.
// Closing a project does not close its items, so the heading of that
// section counts any still open: folding must not hide unfinished work.
function projectSection(title, projects, sectionKey, defaultCollapsed, extraColumn = null) {
  const section = document.createElement('section');
  section.className = 'project-section';
  const collapsed = isCollapsed(sectionKey, defaultCollapsed);
  const ids = new Set(projects.map(p => p.id));
  const open = defaultCollapsed
    ? state.items.filter(i => ids.has(i.project_id) && !closed(i)).length : 0;
  const openLabel = open ? ` · ${open} open item${open === 1 ? '' : 's'}` : '';
  section.innerHTML = `<h2><button type="button" class="group-toggle" data-group="${esc(sectionKey)}"
    aria-expanded="${!collapsed}"
    aria-label="${collapsed ? 'Expand' : 'Collapse'} section: ${esc(title)}${openLabel}">
    <span class="chevron" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
    ${esc(title)} (${projects.length})${openLabel}</button></h2>`;
  section.querySelector('.group-toggle').onclick = () => toggleGroup(sectionKey, defaultCollapsed);
  if (!collapsed) {
    const row = document.createElement('div');
    row.className = 'project-columns';
    row.dataset.section = sectionKey;
    projects.forEach(p => {
      const items = state.items.filter(i => i.project_id === p.id);
      row.appendChild(column(`${p.name} [${p.status}]`, items, `project:${p.id}`, { scope: 'project' }));
    });
    if (extraColumn) row.appendChild(extraColumn);
    section.appendChild(row);
  }
  return section;
}

const VIEW_LABELS = { areas: 'Areas', gtd: 'GTD lists', projects: 'Projects' };

// The top-of-page Ask Muse prompt names the tab currently open (and the
// tag filter, when one is set) so the chat starts with that context.
// The board can't open the chat directly, so the button copies a
// ready-made prompt to paste instead.
const askPrompt = () =>
  `About my Muse Dash — ${VIEW_LABELS[view]} tab${tagFilter ? `, filtered by tag "${tagFilter}"` : ''}, I want to chat: `;

async function copyPrompt(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function updateAskButton() {
  const btn = document.getElementById('ask-Muse');
  btn.textContent = `Ask Muse — ${VIEW_LABELS[view]}`;
  btn.setAttribute('aria-label',
    `Ask Muse: copy a prompt about the ${VIEW_LABELS[view]} tab to paste into chat`);
}

function render() {
  document.getElementById('counts').textContent =
    `${state.counts.open} open · ${state.counts.done} done · ${state.counts.archived} archived`;
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  updateAskButton();

  const tf = document.getElementById('tag-filters');
  tf.innerHTML = '';
  state.tags.forEach(t => {
    const c = document.createElement('span');
    c.className = 'chip' + (tagFilter === t.name ? ' active' : '');
    c.textContent = t.name;
    c.onclick = () => { tagFilter = tagFilter === t.name ? null : t.name; render(); };
    tf.appendChild(c);
  });

  const areaSel = document.getElementById('add-area');
  const areaValue = areaSel.value;
  areaSel.innerHTML = state.areas.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join('');
  if (areaValue) areaSel.value = areaValue;

  const addGtd = document.getElementById('add-gtd');
  const addGtdValue = addGtd.value;
  addGtd.innerHTML = ['inbox', 'doing', 'sent', 'delayed']
    .map(k => `<option value="${k}">${esc(labels()[k])}</option>`).join('');
  if (addGtdValue) addGtd.value = addGtdValue;

  const board = document.getElementById('board');
  board.querySelectorAll('.project-columns').forEach(r => sectionScroll.set(r.dataset.section, r.scrollLeft));
  board.innerHTML = '';
  board.className = view === 'projects' ? 'projects-view' : '';
  if (view === 'areas') {
    state.areas.forEach(a => board.appendChild(column(a.name, state.items.filter(i => i.area_id === a.id && !closed(i)), `area:${a.id}`, { scope: 'area' })));
    // Items with no area would otherwise be missing from this view entirely.
    const noArea = state.items.filter(i => i.area_id == null && !closed(i));
    if (noArea.length) board.appendChild(column('No area', noArea, 'area:none', { scope: 'area' }));
    board.appendChild(column(labels().done, state.items.filter(i => i.gtd_list === 'done'), 'area:done'));
    board.appendChild(column(labels().archive, state.items.filter(i => i.gtd_list === 'archive'), 'area:archive'));
  } else if (view === 'gtd') {
    Object.entries(labels()).forEach(([k, label]) =>
      board.appendChild(column(label, state.items.filter(i => i.gtd_list === k), k, { rename: true })));
  } else {
    const ongoing = state.projects.filter(p => p.status !== 'done' && p.status !== 'archived');
    const done = state.projects.filter(p => p.status === 'done' || p.status === 'archived');
    board.appendChild(projectSection('Ongoing', ongoing, 'projects:ongoing', false,
      column('No project', state.items.filter(i => !i.project_id && !closed(i)), 'project:none', { scope: 'project' })));
    board.appendChild(projectSection('Done & archived', done, 'projects:done', true));
    board.querySelectorAll('.project-columns').forEach(r => { r.scrollLeft = sectionScroll.get(r.dataset.section) || 0; });
  }
  if (openItemId) fillDrawer(state.items.find(i => i.id === openItemId));
}

async function loadTimeline(id) {
  const entries = await api('GET', `/api/items/${id}/timeline`);
  document.getElementById('d-timeline').innerHTML = entries.map(e => `
    <li>
      <time>${esc(e.created_at)}</time>
      <strong>${esc(ENTRY_LABELS[e.entry_type] || e.entry_type)}</strong>
      ${e.detail ? `<span>${esc(e.detail)}</span>` : ''}
      ${e.note ? `<div class="entry-note">${esc(e.note)}</div>` : ''}
    </li>`).join('');
}

// Unsent text belongs to the item it was typed on: clear it when the drawer
// changes item, or it would be saved permanently on the wrong one.
function clearDrawerInputs() {
  ['d-change-note', 'd-note-input', 'd-tag-input'].forEach(i => { document.getElementById(i).value = ''; });
}

async function openDrawer(id) {
  if (id !== openItemId) clearDrawerInputs();
  openItemId = id;
  document.getElementById('drawer').hidden = false;
  fillDrawer(state.items.find(i => i.id === id));
  loadTimeline(id);
}

function fillDrawer(item) {
  if (!item) return;
  document.getElementById('d-headline').textContent = item.headline;
  document.getElementById('d-meta').textContent =
    `Created ${item.created_at}${item.date ? ' · date ' + item.date : ''}${item.closed_at ? ' · closed ' + item.closed_at : ''}`;
  const actions = document.getElementById('d-actions');
  actions.innerHTML = '';
  const mk = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; actions.appendChild(b); };
  if (!closed(item)) {
    mk('Mark done', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'done', note: takeChangeNote() }); refresh(); });
    mk('Archive', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'archive', note: takeChangeNote() }); refresh(); });
  } else {
    mk('Reopen', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'doing', note: takeChangeNote() }); refresh(); });
  }
  const gtd = document.getElementById('d-gtd');
  gtd.innerHTML = Object.entries(labels()).map(([k, l]) => `<option value="${k}" ${k === item.gtd_list ? 'selected' : ''}>${esc(l)}</option>`).join('');
  gtd.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: gtd.value, note: takeChangeNote() }); refresh(); };

  const area = document.getElementById('d-area');
  area.innerHTML = (item.area_id == null ? '<option value="" selected disabled>— none —</option>' : '') + state.areas.map(a => `<option value="${a.id}" ${a.id === item.area_id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  area.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { area_id: +area.value, note: takeChangeNote() }); refresh(); };

  const proj = document.getElementById('d-project');
  proj.innerHTML = `<option value="">— none —</option>` + state.projects.map(p =>
    `<option value="${p.id}" ${p.id === item.project_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  proj.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { project_id: proj.value ? +proj.value : null, note: takeChangeNote() }); refresh(); };

  const date = document.getElementById('d-date');
  if (document.activeElement !== date) date.value = item.date || '';
  date.onchange = async () => {
    await api('PATCH', `/api/items/${item.id}/date`, { date: date.value || null, note: takeChangeNote() });
    refresh();
  };

  const tags = document.getElementById('d-tags');
  tags.innerHTML = '';
  item.tags.forEach(t => {
    const c = document.createElement('span');
    c.className = 'chip'; c.textContent = t.name + ' ×'; c.title = 'Remove tag';
    c.onclick = async () => { await api('DELETE', `/api/items/${item.id}/tags/${t.id}`, { note: takeChangeNote() }); refresh(); };
    tags.appendChild(c);
  });
}

document.getElementById('drawer-close').onclick = () => {
  document.getElementById('drawer').hidden = true; openItemId = null;
  clearDrawerInputs();
};
document.getElementById('d-tag-form').onsubmit = async e => {
  e.preventDefault();
  const input = document.getElementById('d-tag-input');
  if (input.value.trim()) { await api('POST', `/api/items/${openItemId}/tags`, { name: input.value, note: takeChangeNote() }); input.value = ''; refresh(); }
};
document.getElementById('d-note-form').onsubmit = async e => {
  e.preventDefault();
  const input = document.getElementById('d-note-input');
  if (input.value.trim()) { await api('POST', `/api/items/${openItemId}/notes`, { text: input.value }); input.value = ''; refresh(); }
};
document.querySelectorAll('#views button').forEach(b => b.onclick = () => { view = b.dataset.view; render(); });
// Bound once here, not in render(): render() runs on every keystroke. Text
// typed before the first load is applied by the render that follows it.
const searchInput = document.getElementById('search');
const searchClear = document.getElementById('search-clear');
function applySearch() {
  searchQuery = searchInput.value;
  searchClear.hidden = !searchQuery;
  if (state) render();
}
searchInput.addEventListener('input', applySearch);
document.getElementById('ask-Muse').onclick = async e => {
  const btn = e.currentTarget;
  const ok = await copyPrompt(askPrompt());
  btn.textContent = ok ? 'Copied — paste into chat' : 'Copy failed';
  setTimeout(updateAskButton, 2000);
};
searchClear.addEventListener('click', () => {
  searchInput.value = '';
  searchInput.focus(); // before the button hides, so focus is never dropped
  applySearch();
});
// Add panel: closed by default, bound once here like the search box. Closing
// only hides it, so a half-typed draft is still there when it reopens. It
// stays open after an add, ready for the next one.
const addToggle = document.getElementById('add-toggle');
const addBar = document.getElementById('add-bar');
const addStatus = document.getElementById('add-status');
const addItemForm = document.getElementById('add-item');
const addProjectForm = document.getElementById('add-project');
function setAddOpen(open) {
  addBar.hidden = !open;
  addToggle.setAttribute('aria-expanded', String(open));
  addStatus.textContent = '';
  (open ? addItemForm.elements.headline : addToggle).focus();
}
addToggle.addEventListener('click', () => setAddOpen(addBar.hidden));
document.getElementById('add-close').addEventListener('click', () => setAddOpen(false));
[addToggle, addBar].forEach(el => el.addEventListener('keydown', e => {
  // While composing (e.g. Chinese or Japanese input), Escape belongs to the IME.
  // Safari can end composition before the keydown; keyCode 229 still marks it.
  if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !addBar.hidden) setAddOpen(false);
}));
// One add at a time per form, so a second Enter on a slow connection can't
// post a duplicate. A draft typed while the request runs is not wiped.
function bindAdd(form, field, send) {
  let busy = false;
  form.onsubmit = async e => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    addStatus.textContent = ''; // or a failure would sit beside the last "Added"
    const f = new FormData(form);
    const input = form.elements[field];
    // Before the request: iOS only keeps the keyboard up for focus set in the tap.
    input.focus();
    try { await send(f); } finally { busy = false; }
    if (input.value === f.get(field)) form.reset();
    addStatus.textContent = `Added ${form === addProjectForm ? 'project ' : ''}“${f.get(field).trim()}”${f.has('gtd_list') ? ` to ${labels()[f.get('gtd_list')]}` : ''}`;
    refresh();
  };
}
bindAdd(addItemForm, 'headline', f => api('POST', '/api/items', { headline: f.get('headline'), area_id: f.get('area_id') ? +f.get('area_id') : null, gtd_list: f.get('gtd_list') }));
bindAdd(addProjectForm, 'name', f => api('POST', '/api/projects', { name: f.get('name') }));


document.getElementById('reset-demo').onclick = () => {
  if (confirm('Reset the demo? Your changes in this browser will be replaced with the original demo data.')) {
    localStorage.removeItem(LS_KEY);
    localStorage.removeItem('gtd-dash-demo-v1');
    location.reload();
  }
};
// A failed action must say so instead of looking like nothing happened.
window.addEventListener('unhandledrejection', e => alert(`That didn't work: ${e.reason?.message || e.reason}`));

refresh();
