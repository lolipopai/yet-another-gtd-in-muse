// Test double for a contract v2 backend (docs/shared-api-contract.md §3.2-3.3): the
// reference store behind strict per-item versions and idempotency keys. Every write needs an
// Idempotency-Key (else 428), every write to an existing item or project needs a
// current expected_version (else 428/409), and a reused key with another body gets 422.
// Versions live in memory. Used by tests/test_migration.py only.
const path = require('path');
const root = path.join(__dirname, '..');
const express = require(path.join(root, 'node_modules', 'express'));
const store = require(path.join(root, 'db.js'));

const versions = { item: new Map(), project: new Map(), area: new Map() };
const get = (kind, id) => versions[kind].get(id) ?? 1;
const bump = (kind, id) => versions[kind].set(id, get(kind, id) + 1);
const withVersion = (kind, row) => ({ ...row, version: get(kind, row.id) });
const replies = new Map();

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const key = req.get('idempotency-key');
  if (!key) return res.status(428).json({ error: 'key required', code: 'idempotency_key_required' });
  const scope = `${req.method} ${req.path} ${key}`, body = JSON.stringify(req.body);
  const seen = replies.get(scope);
  if (seen) {
    if (seen.body !== body) return res.status(422).json({ error: 'key reused', code: 'idempotency_key_reused' });
    return res.set('Idempotent-Replayed', 'true').json(seen.out);
  }
  res.reply = out => { replies.set(scope, { body, out }); res.json(out); };
  next();
});

const write = (kind, fn) => (req, res) => {
  const id = +req.params.id;
  if (id) {
    const want = req.body.expected_version;
    if (want == null) return res.status(428).json({ error: 'version required', code: 'version_required' });
    if (want !== get(kind, id)) {
      return res.status(409).json({ error: `stale: got ${want} have ${get(kind, id)}`, code: 'stale_version' });
    }
  }
  try {
    const row = fn(req, id);
    if (id) bump(kind, id);
    res.reply(withVersion(kind, row));
  } catch (e) { res.status(400).json({ error: e.message, code: 'invalid_field' }); }
};

app.get('/api/state', (req, res) => {
  const s = store.getState();
  res.json({ ...s, items: s.items.map(i => withVersion('item', i)), projects: s.projects.map(p => withVersion('project', p)) });
});
app.get('/api/items/:id/timeline', (req, res) => res.json(store.getTimeline(+req.params.id)));
app.post('/api/items', write('item', req => store.createItem(req.body)));
app.patch('/api/items/:id', write('item', (req, id) => store.updateItem(id, req.body)));
app.post('/api/items/:id/notes', write('item', (req, id) => store.addNote(id, req.body.text)));
app.post('/api/items/:id/tags', write('item', (req, id) => store.addTag(id, req.body.name, req.body.note)));
app.post('/api/areas', write('area', req => store.createArea(req.body.name)));
app.post('/api/projects', write('project', req => store.createProject(req.body)));
app.patch('/api/projects/:id', write('project', (req, id) => {
  const row = store.updateProject(id, req.body);
  store.getState().items.filter(i => i.project_id === id).forEach(i => bump('item', i.id));
  return row;
}));

app.listen(process.env.PORT, '127.0.0.1');
