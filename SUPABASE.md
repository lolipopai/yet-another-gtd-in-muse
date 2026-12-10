# Moving gtd-dash to Supabase

gtd-dash ships with SQLite: one file, zero setup, perfect for a single
machine. Move to Supabase (hosted Postgres) when you want the same data
reachable from multiple devices, a hosted deployment, or other tools reading
and writing the same tables.

The swap is contained by design: **all data access lives in `db.js`**, and
`server.js` is a thin Express API over it. You reimplement the functions in
`db.js` against Postgres and keep the same signatures — the API routes and the
frontend need no changes.

## 1. Create the schema in Postgres

`schema.sql` is close to valid Postgres. The mapping is mechanical:

| SQLite | Postgres |
|--------|----------|
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY` |
| `TEXT` | `text` (unchanged) |
| `DEFAULT (datetime('now'))` | `DEFAULT now()` — or `DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')` if you want to keep the text timestamp format the UI displays |
| `PRAGMA journal_mode / foreign_keys` | drop (Postgres enforces foreign keys natively) |
| `CREATE INDEX ...` | unchanged |

Resulting DDL:

```sql
create table areas (
  id         bigint generated always as identity primary key,
  name       text not null,
  sort_order integer not null default 0
);

create table projects (
  id         bigint generated always as identity primary key,
  name       text not null,
  status     text not null default 'active',   -- active | done | archived
  note       text not null default '',
  created_at timestamptz not null default now()
);

create table items (
  id         bigint generated always as identity primary key,
  headline   text not null,
  detail     text not null default '',
  area_id    bigint references areas(id),
  gtd_list   text not null default 'next',     -- next | waiting | someday | done | archive
  project_id bigint references projects(id),
  date       text,                             -- optional YYYY-MM-DD (or use a date column)
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at  timestamptz                        -- set when moved to done/archive
);

create table tags (
  id   bigint generated always as identity primary key,
  name text not null unique
);

create table item_tags (
  item_id bigint not null references items(id) on delete cascade,
  tag_id  bigint not null references tags(id) on delete cascade,
  primary key (item_id, tag_id)
);

-- The item timeline: append-only. One row per change; `note` carries the
-- optional explanation attached to that change. entry_type = 'note' is a
-- pure note with no change.
create table timeline (
  id         bigint generated always as identity primary key,
  item_id    bigint not null references items(id) on delete cascade,
  entry_type text not null,  -- created | moved | date_changed | tag_added | tag_removed
                             -- | project_assigned | project_status | done | archived
                             -- | reopened | edited | note
  detail     text not null default '',  -- what changed
  note       text not null default '',  -- why (optional)
  created_at timestamptz not null default now()
);

create index idx_items_area    on items(area_id, sort_order);
create index idx_items_gtd     on items(gtd_list, sort_order);
create index idx_timeline_item on timeline(item_id, id);
```

Two format notes:

- **Timestamps.** The SQLite version stores `created_at` as UTC text
  (`YYYY-MM-DD HH:MM:SS`) and `closed_at`/`updated_at` as ISO strings; the UI
  just prints them. With `timestamptz` columns, Postgres returns ISO strings
  through both PostgREST and `pg`, which display fine. If you prefer the exact
  old text format, keep `text` columns with the `to_char(...)` default above.
- **IDs.** `db.js` uses `lastInsertRowid` after inserts. In Postgres use
  `returning id` (or the Supabase client's `.select()` after insert) to get
  the new id.

## 2. Replace the data layer in `db.js`

Keep every exported function and signature; change only the bodies. Two
options:

### Option A — Supabase client (PostgREST)

```js
const { createClient } = require('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
```

Each function becomes a small query chain. Examples:

```js
async function getState() {
  const [areas, projects, items, tags] = await Promise.all([
    supabase.from('areas').select('*').order('sort_order').order('id'),
    supabase.from('projects').select('*').order('id'),
    supabase.from('items').select('*, tags:item_tags(tags(id, name))')
      .order('sort_order').order('id'),
    supabase.from('tags').select('*').order('name'),
  ]);
  // ...flatten the embedded tags to {id, name} arrays, compute counts as before
}

async function logEntry(itemId, entryType, detail = '', note = '') {
  await supabase.from('timeline').insert({ item_id: itemId, entry_type: entryType, detail, note });
}
```

Watch for these translations from the SQLite code:

- `INSERT OR IGNORE INTO tags` → `.upsert({ name }, { onConflict: 'name', ignoreDuplicates: true })`,
  then select the row.
- `INSERT OR IGNORE INTO item_tags` → upsert with `onConflict: 'item_id,tag_id'`;
  check whether a row was actually inserted before logging the timeline entry
  (the SQLite version logs only when `info.changes` is non-zero).
- The neighbor lookup in `moveItem` (same area/GTD list, ordered by
  `sort_order, id`) → fetch the sibling list ordered the same way and pick the
  adjacent row in JS, then swap the two `sort_order` values with two updates.
- All functions become `async`; `server.js`'s `wrap` helper needs an `await`
  (make the handler `async` and `res.json(await fn(req))`).

### Option B — Direct Postgres with `pg`

If you'd rather write SQL than query-builder chains, `pg` maps almost 1:1
from the current `db.js`: the queries are already standard SQL apart from the
`INSERT OR IGNORE` cases (→ `insert ... on conflict do nothing`) and
`lastInsertRowid` (→ `returning id`). Use the connection string from the
Supabase dashboard (Project Settings → Database) with a connection pool.

Either way, the timeline rules stay identical: every patch that changes a
field writes its entry with the patch's `note` attached, done/archive set
`closed_at`, reopening clears it, and `has_notes` is "exists a timeline row
for the item with `entry_type = 'note'` or a non-empty `note`".

## 3. Environment variables

Never commit keys to the repo. The server reads:

| Variable | Value |
|----------|-------|
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_SERVICE_KEY` | service-role key (server-side only) |
| `SUPABASE_ANON_KEY` | anon key (only if the browser talks to Supabase directly — see RLS below) |
| `DATABASE_URL` | Postgres connection string (Option B only) |
| `PORT` | unchanged |

Locally, put them in a `.env` file (already covered by `.gitignore` patterns
for db files — add `.env` if you create one) or export them in your shell.
On a host (Fly.io, Render, a VPS, …) use the platform's secret store.

## 4. Row-level security

Supabase enables Row Level Security (RLS) per table, and **with RLS on and no
policies, the anon and authenticated roles can read and write nothing**. How
that interacts with gtd-dash depends on which key your server uses:

- **Service-role key (recommended for this app).** The service role bypasses
  RLS entirely. Since `server.js` is the only client and it runs on your
  server, keep RLS enabled with no policies and let the service key do the
  work. This is the safest default: the tables are unreachable from the
  public internet except through your API.
- **Anon key from the browser.** Only relevant if you drop the Express server
  and let the frontend call Supabase directly. Then you must add policies,
  e.g. permissive ones for a single-user personal deployment:

  ```sql
  alter table items enable row level security;
  create policy "personal full access" on items
    for all using (true) with check (true);
  -- repeat for areas, projects, tags, item_tags, timeline
  ```

  Understand what that means: anyone who has your anon key (it ships in the
  page source) can read and modify everything. For anything beyond a personal
  demo, gate it behind Supabase Auth and scope policies to the signed-in user
  (`using (auth.uid() = user_id)` with a `user_id` column on each table).

For a personal dashboard, the service-key-behind-your-own-server shape keeps
the original threat model — your API is the only door — and is the path this
guide recommends.

## 5. Migrating existing data

If you already have a `gtd.db` with real items:

1. Create the Postgres schema (step 1).
2. Dump each table to CSV: `sqlite3 gtd.db ".mode csv" ".headers on" "select * from items;" > items.csv`
   (repeat for `areas`, `projects`, `tags`, `item_tags`, `timeline`).
3. Import in dependency order (areas → projects → tags → items → item_tags →
   timeline) via the Supabase table editor's CSV import or
   `\copy` in psql. Importing explicit ids is fine; afterwards reset each
   identity sequence: `select setval(pg_get_serial_sequence('items','id'), max(id)) from items;`
4. Point the server at Supabase, restart, and confirm `/api/state` returns
   your items with counts intact.

Because `timeline` is append-only and `item_tags` is a pure join table, the
migration is lossless. (Coming from a pre-timeline SQLite database? Start
the SQLite server once first — it migrates `items.note` + `history` into
`timeline` automatically — then dump.)
