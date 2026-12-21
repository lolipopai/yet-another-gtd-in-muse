-- gtd-dash schema (SQLite). Applied automatically on server start.
-- Unified-timeline model: each item has ONE timeline; every entry is a
-- change plus an optional note explaining it. There is no separate note
-- field on items. db.js migrates pre-timeline databases (items.note +
-- history table) on startup.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS areas (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projects (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active',   -- active | done | archived
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  headline   TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  area_id    INTEGER REFERENCES areas(id),
  gtd_list   TEXT NOT NULL DEFAULT 'inbox',    -- inbox | doing | sent | delayed | done | archive
  project_id INTEGER REFERENCES projects(id),
  date       TEXT,                             -- optional YYYY-MM-DD
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at  TEXT                              -- set when moved to done/archive
);

CREATE TABLE IF NOT EXISTS tags (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS item_tags (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, tag_id)
);

-- The item timeline: append-only. One row per change; `note` carries the
-- optional explanation attached to that change. A row with
-- entry_type = 'note' is a pure note (no change).
CREATE TABLE IF NOT EXISTS timeline (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL,  -- created | moved | date_changed | tag_added | tag_removed
                             -- | project_assigned | project_status | done | archived
                             -- | reopened | edited | refreshed | note
  detail     TEXT NOT NULL DEFAULT '',  -- what changed, e.g. "Date: 2026-12-12 -> 2026-12-19"
  note       TEXT NOT NULL DEFAULT '',  -- optional explanation attached to the change
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- User settings as key/value rows. List display labels live here under
-- 'label:<list-key>' (e.g. 'label:sent'); renaming a label never changes
-- the underlying gtd_list key. Missing rows mean the default label.
CREATE TABLE IF NOT EXISTS config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_area    ON items(area_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_items_gtd     ON items(gtd_list, sort_order);
CREATE INDEX IF NOT EXISTS idx_timeline_item ON timeline(item_id, id);
