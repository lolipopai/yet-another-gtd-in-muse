# gtd-dash

A personal GTD (Getting Things Done) dashboard. One Node process, one SQLite
file, no build step. Open it in a browser and run your day from it.

## Features

- **Items** grouped two ways: by **Areas** (Personal, Work, Home, …) and by
  **GTD lists** — Next Actions, Waiting For, Someday / Maybe, Done, Archive.
- **Projects**: outcomes that need multiple actions. Items link to a project;
  the Projects view shows each project's items and status.
- **Tags**: multiple free-form tags per item, with one-click tag filtering.
- **Notes**: an editable free-text note on every item.
- **History**: every item carries a timestamped timeline — created, moved,
  note edited, tags changed, project assigned, done / archived / reopened.
- **Move controls**: reorder within a list (↑/↓), switch area or GTD list,
  Mark done / Archive / Reopen.
- **Closed items are permanent**: Done and Archive items leave the open
  counts and are never deleted by the app.

## Quick start

Requires Node.js >= 22.5 (uses the built-in `node:sqlite`).

```bash
npm install
npm run seed   # optional: generic demo data
npm start      # http://localhost:3000
```

Set `PORT` to change the port, `GTD_DB` to change the database file location.
Delete `gtd.db` to start over.

## Data model

SQLite tables (see `schema.sql`):

| Table       | Purpose                                                        |
|-------------|----------------------------------------------------------------|
| `areas`     | Life areas items belong to                                     |
| `projects`  | GTD projects: name, status (active/done/archived), note        |
| `items`     | Tasks: headline, detail, area, GTD list, project, note, order  |
| `tags` / `item_tags` | Free-form tags, many-to-many with items               |
| `history`   | Append-only per-item event log (the timeline)                  |

All data access lives in `db.js`; `server.js` is a thin Express API over it:

- `GET /api/state` — everything the UI needs in one call
- `POST /api/items`, `PATCH /api/items/:id` (headline, detail, note, area,
  GTD list, project — every change logs history)
- `POST /api/items/:id/move` — reorder up/down
- `POST /api/items/:id/tags`, `DELETE /api/items/:id/tags/:tagId`
- `GET /api/items/:id/history`
- `POST /api/projects`, `PATCH /api/projects/:id`, `POST /api/areas`

## Moving to Supabase later

The storage layer is isolated in `db.js`, so swapping SQLite for
Supabase/Postgres is a contained change:

1. Create the same tables in Supabase (the SQL in `schema.sql` is close to
   valid Postgres; swap `AUTOINCREMENT` for `GENERATED ALWAYS AS IDENTITY`
   and `datetime('now')` for `now()`).
2. Reimplement the functions in `db.js` with the Supabase client
   (`@supabase/supabase-js`) or `pg`, keeping the same function signatures.
3. Put the Supabase URL and service key in environment variables — never in
   the repo.

The API and frontend need no changes.

## License

MIT. Do what you like with it.
