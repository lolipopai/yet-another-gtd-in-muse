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

// Every mutating endpoint accepts an optional `note`: explanation text
// stored on the timeline entry the change produces.
app.post('/api/items', wrap(req => store.createItem(req.body)));
app.patch('/api/items/:id', wrap(req => store.updateItem(+req.params.id, req.body)));
// Daily-refresh path: logs a timeline entry only for a substantive
// change (GTD list/date/next action/area/project); a summary rewrite
// alone writes no entry, an empty date never overwrites an existing
// one, and a date change needs a note citing its source (db.js).
app.post('/api/items/:id/refresh', wrap(req => store.refreshItem(+req.params.id, req.body)));
// Bulk auto-close: { headlines: [...], note } — finished commitments
// move to Done instead of being carried forward or deleted. Returns the
// items closed; a headline with no single open match is skipped.
app.post('/api/refresh/close', wrap(req => store.closeItemsByHeadline(req.body.headlines, req.body.note)));
// Bulk order: { ids: [...], note }, all in one GTD list. Items whose
// position changes get one timeline entry each, carrying the note.
app.post('/api/items/order', wrap(req => store.setOrder(req.body.ids, req.body.note || '')));
app.post('/api/items/:id/move', wrap(req => store.moveItem(+req.params.id, req.body.direction, req.body.scope, req.body.note)));
app.post('/api/items/:id/notes', wrap(req => store.addNote(+req.params.id, req.body.text)));
app.patch('/api/items/:id/date', wrap(req => store.setDate(+req.params.id, req.body.date, req.body.note)));
app.post('/api/items/:id/tags', wrap(req => store.addTag(+req.params.id, req.body.name, req.body.note)));
app.delete('/api/items/:id/tags/:tagId', wrap(req =>
  store.removeTag(+req.params.id, +req.params.tagId, (req.body && req.body.note) || req.query.note)));
app.get('/api/items/:id/timeline', wrap(req => store.getTimeline(+req.params.id)));
app.get('/api/items/:id/history', wrap(req => store.getTimeline(+req.params.id))); // alias

app.post('/api/projects', wrap(req => store.createProject(req.body)));
app.patch('/api/projects/:id', wrap(req => store.updateProject(+req.params.id, req.body)));

app.post('/api/areas', wrap(req => store.createArea(req.body.name)));

// Rename a GTD list's display label (key stays inbox/doing/sent/...).
app.patch('/api/labels/:list', wrap(req => store.setLabel(req.params.list, req.body.label)));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`gtd-dash listening on http://localhost:${PORT}`));
