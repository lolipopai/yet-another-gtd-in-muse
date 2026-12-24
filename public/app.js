// gtd-dash frontend: vanilla JS, no build step.
// Display labels come from the API (state.labels) so users can rename
// lists; these defaults only cover the moment before state loads. The
// underlying keys (inbox/doing/sent/delayed/done/archive) never change.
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

const api = async (method, url, body) => {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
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
searchClear.addEventListener('click', () => {
  searchInput.value = '';
  searchInput.focus(); // before the button hides, so focus is never dropped
  applySearch();
});
document.getElementById('ask-Muse').onclick = async e => {
  const btn = e.currentTarget;
  const ok = await copyPrompt(askPrompt());
  btn.textContent = ok ? 'Copied — paste into chat' : 'Copy failed';
  setTimeout(updateAskButton, 2000);
};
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

// A failed action must say so instead of looking like nothing happened.
window.addEventListener('unhandledrejection', e => alert(`That didn't work: ${e.reason?.message || e.reason}`));

refresh();
