// gtd-dash frontend: vanilla JS, no build step.
const GTD_LABELS = { next: 'Next Actions', waiting: 'Waiting For', someday: 'Someday / Maybe', done: 'Done', archive: 'Archive' };
let state = null;
let view = 'areas';
let tagFilter = null;
let openItemId = null;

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
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const closed = i => i.gtd_list === 'done' || i.gtd_list === 'archive';
const visible = i => !tagFilter || i.tags.some(t => t.name === tagFilter);

function card(item) {
  const el = document.createElement('div');
  el.className = 'card' + (closed(item) ? ' closed' : '');
  const proj = state.projects.find(p => p.id === item.project_id);
  el.innerHTML = `
    <div class="headline">${esc(item.headline)}</div>
    ${item.detail ? `<div class="detail">${esc(item.detail)}</div>` : ''}
    <div class="row">
      <span>${item.tags.map(t => `<span class="chip">${esc(t.name)}</span>`).join('')}
        ${closed(item) ? `<span class="chip closed">${GTD_LABELS[item.gtd_list]}</span>` : ''}
        ${item.note ? '<span class="note-dot">● note</span>' : ''}</span>
      <span class="moves">
        <button data-move="up" title="Move up">↑</button>
        <button data-move="down" title="Move down">↓</button>
      </span>
    </div>
    ${proj ? `<div class="detail">Project: ${esc(proj.name)}</div>` : ''}`;
  el.addEventListener('click', () => openDrawer(item.id));
  el.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', async e => {
    e.stopPropagation();
    await api('POST', `/api/items/${item.id}/move`, { direction: b.dataset.move, scope: view === 'gtd' ? 'gtd' : 'area' });
    refresh();
  }));
  return el;
}

function column(title, items) {
  const col = document.createElement('section');
  col.className = 'column';
  col.innerHTML = `<h2>${esc(title)} (${items.length})</h2>`;
  items.filter(visible).forEach(i => col.appendChild(card(i)));
  return col;
}

function render() {
  document.getElementById('counts').textContent =
    `${state.counts.open} open · ${state.counts.done} done · ${state.counts.archived} archived`;
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('active', b.dataset.view === view));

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
  areaSel.innerHTML = state.areas.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join('');

  const board = document.getElementById('board');
  board.innerHTML = '';
  if (view === 'areas') {
    state.areas.forEach(a => board.appendChild(column(a.name, state.items.filter(i => i.area_id === a.id && !closed(i)))));
    board.appendChild(column('Done', state.items.filter(i => i.gtd_list === 'done')));
    board.appendChild(column('Archive', state.items.filter(i => i.gtd_list === 'archive')));
  } else if (view === 'gtd') {
    Object.entries(GTD_LABELS).forEach(([k, label]) =>
      board.appendChild(column(label, state.items.filter(i => i.gtd_list === k))));
  } else {
    state.projects.forEach(p => {
      const items = state.items.filter(i => i.project_id === p.id);
      board.appendChild(column(`${p.name} [${p.status}]`, items));
    });
    board.appendChild(column('No project', state.items.filter(i => !i.project_id && !closed(i))));
  }
  if (openItemId) fillDrawer(state.items.find(i => i.id === openItemId));
}

async function openDrawer(id) {
  openItemId = id;
  document.getElementById('drawer').hidden = false;
  fillDrawer(state.items.find(i => i.id === id));
  const hist = await api('GET', `/api/items/${id}/history`);
  document.getElementById('d-history').innerHTML = hist.map(h =>
    `<li><time>${esc(h.created_at)}</time><strong>${esc(h.event_type)}</strong> ${esc(h.detail)}</li>`).join('');
}

function fillDrawer(item) {
  if (!item) return;
  document.getElementById('d-headline').textContent = item.headline;
  document.getElementById('d-meta').textContent =
    `Created ${item.created_at}${item.closed_at ? ' · closed ' + item.closed_at : ''}`;
  const actions = document.getElementById('d-actions');
  actions.innerHTML = '';
  const mk = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; actions.appendChild(b); };
  if (!closed(item)) {
    mk('Mark done', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'done' }); refresh(); });
    mk('Archive', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'archive' }); refresh(); });
  } else {
    mk('Reopen', async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: 'next' }); refresh(); });
  }
  const gtd = document.getElementById('d-gtd');
  gtd.innerHTML = Object.entries(GTD_LABELS).map(([k, l]) => `<option value="${k}" ${k === item.gtd_list ? 'selected' : ''}>${l}</option>`).join('');
  gtd.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { gtd_list: gtd.value }); refresh(); };

  const area = document.getElementById('d-area');
  area.innerHTML = state.areas.map(a => `<option value="${a.id}" ${a.id === item.area_id ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  area.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { area_id: +area.value }); refresh(); };

  const proj = document.getElementById('d-project');
  proj.innerHTML = `<option value="">— none —</option>` + state.projects.map(p =>
    `<option value="${p.id}" ${p.id === item.project_id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  proj.onchange = async () => { await api('PATCH', `/api/items/${item.id}`, { project_id: proj.value ? +proj.value : null }); refresh(); };

  const tags = document.getElementById('d-tags');
  tags.innerHTML = '';
  item.tags.forEach(t => {
    const c = document.createElement('span');
    c.className = 'chip'; c.textContent = t.name + ' ×'; c.title = 'Remove tag';
    c.onclick = async () => { await api('DELETE', `/api/items/${item.id}/tags/${t.id}`); refresh(); };
    tags.appendChild(c);
  });

  const note = document.getElementById('d-note');
  if (document.activeElement !== note) note.value = item.note || '';
  document.getElementById('d-save-note').onclick = async () => {
    await api('PATCH', `/api/items/${item.id}`, { note: note.value }); refresh();
  };
}

document.getElementById('drawer-close').onclick = () => {
  document.getElementById('drawer').hidden = true; openItemId = null;
};
document.getElementById('d-tag-form').onsubmit = async e => {
  e.preventDefault();
  const input = document.getElementById('d-tag-input');
  if (input.value.trim()) { await api('POST', `/api/items/${openItemId}/tags`, { name: input.value }); input.value = ''; refresh(); }
};
document.querySelectorAll('#views button').forEach(b => b.onclick = () => { view = b.dataset.view; render(); });
document.getElementById('add-item').onsubmit = async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  await api('POST', '/api/items', { headline: f.get('headline'), area_id: +f.get('area_id'), gtd_list: f.get('gtd_list') });
  e.target.reset(); refresh();
};
document.getElementById('add-project').onsubmit = async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  await api('POST', '/api/projects', { name: f.get('name') });
  e.target.reset(); refresh();
};

refresh();
