# gtd-dash

A personal GTD (Getting Things Done) dashboard. One Node process, one SQLite
file, no build step. Open it in a browser and run your day from it.

![gtd-dash screenshot](docs/screenshot.png)

## Live demo

**[Try it in your browser](https://lolipopai.github.io/yet-another-gtd-in-muse/)** —
no install, no account. The demo is a static build of the same app: it seeds
generic demo data on first visit and stores everything in your browser's
localStorage, so your changes persist across visits on that device and never
leave it. Use the "Reset demo data" button to start over. For data that
syncs or survives a browser reset, self-host the server version below.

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

## Using it with Muse

gtd-dash was built to be driven from a Muse conversation, not just clicked:

- **As a Muse Space.** Build this app as a Muse web artifact (Space) and
  Muse can operate it through its actions — move items between lists, add
  notes and tags, assign projects, mark things done or archive them — while
  you watch the same board update. Chat becomes the fast input path; the
  dashboard is the shared state.
- **As a connected API.** Host the server (SQLite self-host, or Supabase for
  a hosted database) and connect Muse to its API with a key stored in
  Muse's Secure Vault. Muse can then read your board, file new items from
  conversation, and close things out as you report them done.

Either way, the per-item history timeline doubles as an audit trail: every
change Muse or you makes is timestamped on the item itself.

## Going further: storage options

SQLite is the default and needs no setup. For multi-device or hosted use,
the storage layer is isolated in `db.js`, so swapping in Postgres via
Supabase is a contained change — see the full guide in
[SUPABASE.md](SUPABASE.md) (schema mapping, data-layer replacement,
environment variables, and row-level security).

## License

MIT. Do what you like with it.
