// gtd-dash server: Express + SQLite. Run with `npm start`.
const express = require('express');
const path = require('path');
const store = require('./db');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const wrap = fn => (req, res) => {
  try { res.json(fn(req)); }
  catch (e) { res.status(400).json({ error: e.message }); }
};

app.get('/api/state', wrap(() => store.getState()));

app.post('/api/items', wrap(req => store.createItem(req.body)));
app.patch('/api/items/:id', wrap(req => store.updateItem(+req.params.id, req.body)));
app.post('/api/items/:id/move', wrap(req => store.moveItem(+req.params.id, req.body.direction, req.body.scope)));
app.post('/api/items/:id/tags', wrap(req => store.addTag(+req.params.id, req.body.name)));
app.delete('/api/items/:id/tags/:tagId', wrap(req => store.removeTag(+req.params.id, +req.params.tagId)));
app.get('/api/items/:id/history', wrap(req => store.getHistory(+req.params.id)));

app.post('/api/projects', wrap(req => store.createProject(req.body)));
app.patch('/api/projects/:id', wrap(req => store.updateProject(+req.params.id, req.body)));

app.post('/api/areas', wrap(req => store.createArea(req.body.name)));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`gtd-dash listening on http://localhost:${PORT}`));
