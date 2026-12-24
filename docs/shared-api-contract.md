# GTD shared backend: API contract (Phase A → Phase B) and Muse migration

Drafted 2026-12-24 (PT). Everything here comes from read-only inspection:
- Muse side: this repo (`BUILD.md`, `BUILD-GROK.md`, `schema.sql`, `server.js`, `db.js`, `METHOD.md`).
- Live side: a deployed Grok Build board (`https://<your-app>.apps.grok.bot`), inspected with GET requests only.

## 1. What exists today

| | Muse Dash (built from `BUILD.md`) | Live Grok Build board (built from `BUILD-GROK.md`) |
| --- | --- | --- |
| Storage | SQLite file (`schema.sql`: `areas`, `projects`, `items`, `tags`, `item_tags`, `timeline`, `config`) | Postgres, same seven tables and column names |
| Access | Named Space actions that mirror `server.js` | REST `/api/*`, agent calls carry `x-cursor-app-token` |
| Lists | `inbox doing sent delayed done archive` (legacy `next/waiting/someday` migrate to `doing/sent/delayed`) | same |
| Timeline | append-only; `created moved date_changed tag_added tag_removed project_assigned project_status done archived reopened edited refreshed note` | same |
| Read board | get state | `GET /api/state` (also answers on `GET /api/board`) |
| Read history | get timeline | `GET /api/items/:id/timeline` (alias `/history`) |
| Bulk load | none | `POST /api/admin/replace-board` (Grok only; replaces everything, wipes timelines) |
| Export | none | none (`/api/export`, `/api/admin/export`, `/api/snapshot` → 404) |
| Who changed it | not recorded | not recorded |
| Concurrent edits | single writer | writes serialized by `pg_advisory_xact_lock`, but **no version check**: last write wins |

Live `GET /api/state` shape (verified):

```json
{ "areas":    [{"id":1,"name":"Personal","sort_order":1}],
  "projects": [{"id":1,"name":"…","status":"active","note":"…","created_at":"2026-12-24 04:45:08"}],
  "items":    [{"id":1,"headline":"…","detail":"…","area_id":4,"gtd_list":"done","project_id":5,
                "date":"2026-12-24","sort_order":1,"created_at":"2026-12-24 04:45:08",
                "updated_at":"2026-12-24T15:17:00.195Z","closed_at":"2026-12-24T15:17:00.195Z",
                "tags":[{"id":1,"name":"needs-you"}],"has_notes":true}],
  "tags": [{"id":5,"name":"bill"}],
  "labels": {"inbox":"Inbox","doing":"Doing","sent":"Sent","delayed":"Delayed","done":"Done","archive":"Archive"},
  "seeded": "custom",
  "counts": {"open":30,"done":2,"archived":0} }
```

Live timeline entry: `{"id":28,"item_id":1,"entry_type":"done","detail":"Closed by the daily refresh","note":"…","created_at":"2026-12-24 15:17:00"}`.

Without a key, `/api/state` returns HTTP 200 with the HTML sign-in page, so clients must treat "200 but not JSON" as a failure.

### Exact differences that matter for migration

1. **Same logical schema.** `BUILD-GROK.md` ports `schema.sql` unchanged (identity columns instead of AUTOINCREMENT, UTC text timestamps). Muse Dash data therefore maps column-for-column.
2. **IDs are local.** Muse item/area/project IDs mean nothing on the shared backend. Match areas and projects **by name**, items **by headline**.
3. **Transport.** Muse Dash is driven by Space actions, not necessarily HTTP. Phase A needs Muse to call the shared REST API with a key (or export once, for a one-shot migration).
4. **Timestamp formats are mixed on live.** `created_at` and timeline `created_at` are `"YYYY-MM-DD HH:MM:SS"` (UTC). `updated_at` is the same on untouched items but ISO `"…T15:17:00.195Z"` once an item is changed. Compare `updated_at` **as an opaque string** for locking; parse both forms for ordering.
5. **Old Muse databases** may still have the pre-timeline layout (`items.note` + `history`). `db.js` upgrades them on start. The migration script reads both layouts.
6. **Provenance lives only in note text** (`Source: …`), which is why an `actor` field is needed.

## 2. Schema mapping (Muse SQLite → shared backend)

| Muse table.column | Shared field | Rule |
| --- | --- | --- |
| `areas.id` / `name` / `sort_order` | `areas` | map by case-insensitive trimmed name; create if missing |
| `projects.id` / `name` / `status` / `note` | `projects` | map by name; create if missing; status difference → review |
| `items.headline` | `items.headline` | match key (exact → normalized → fuzzy ≥ 0.88 flagged for review) |
| `items.detail` | `items.detail` | fill if target empty; if Muse text contains target text, extend; otherwise conflict |
| `items.area_id` | `items.area_id` | via area name map |
| `items.project_id` | `items.project_id` | via project name map |
| `items.gtd_list` | `items.gtd_list` | legacy keys normalized; any difference on a matched item → `CONFLICT_REVIEW` |
| `items.date` | `items.date` | fill if target has none; two different dates → conflict |
| `items.sort_order` | `items.sort_order` | not migrated; shared board keeps its own order (refresh re-ranks) |
| `items.created_at` / `updated_at` / `closed_at` | same | kept for reference; new rows get server timestamps |
| `tags` + `item_tags` | `items[].tags` | union; tags only on Muse are added (additive) |
| `timeline` (entries with a note) | `POST /api/items/:id/notes` | Muse-only notes appended as `[migrated from Muse Dash, item N, <ts>] <note>` |
| `timeline` (change entries) | not replayed | kept in the backup snapshot; replaying would duplicate history |
| `config` `label:<key>` | `labels` | reported if different; not changed automatically |
| n/a | `actor` (new) | `muse` for migrated rows |

## 3. Shared REST contract

**Base rule for both phases:** every client (Muse Dash, Grok routine, web UI, migration script) reads and writes **only** through this HTTP API. Phase B keeps every Phase A path, method and JSON shape, so clients switch by changing `BASE_URL` and the token only.

### 3.1 Endpoints kept as they are (Phase A today)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | full board (shape above) |
| GET | `/api/items/:id/timeline` | one item's entries, newest first |
| POST | `/api/items` | create (`headline, detail, area_id, gtd_list, project_id, date, note`) |
| PATCH | `/api/items/:id` | edit / move list / area / project / close / reopen (+ `note`) |
| POST | `/api/items/:id/refresh` | daily-refresh update |
| POST | `/api/refresh/close` | bulk close by exact headline |
| POST | `/api/items/order`, POST `/api/items/:id/move` | ordering |
| POST | `/api/items/:id/notes` | append note `{"text": …}` |
| PATCH | `/api/items/:id/date` | set/clear date |
| POST | `/api/items/:id/tags`, DELETE `/api/items/:id/tags/:tagId` | tags |
| POST | `/api/areas`, POST `/api/projects`, PATCH `/api/projects/:id` | areas/projects |
| PATCH | `/api/labels/:list` | rename list label |
| POST | `/api/admin/replace-board` | first seed only; never for syncing |

### 3.2 Minimal additions for multi-agent safety and Phase B

All additive; existing clients keep working.

1. **`actor` (who wrote it).**
   - Every mutating request accepts `"actor": "muse" | "grok" | "human"` (plus `"migration"` for the one-shot import).
   - Stored on the timeline entry it produces: new nullable column `timeline.actor`. Also keep `items.updated_by` = actor of the last change.
   - `GET /api/items/:id/timeline` returns `actor`; `GET /api/state` items return `updated_by`.
   - Missing actor → `"unknown"` (don't reject old clients during Phase A).
   - Later (Phase B), give each agent its own key and derive `actor` from the key, so an agent can't claim to be another.

2. **Optimistic concurrency on `updated_at`.**
   - Every `PATCH`/`POST` that changes an existing item accepts optional `"expected_updated_at"`: the `updated_at` the client read from `GET /api/state`.
   - If it differs from the stored value → **`409 Conflict`** with `{"error":"stale","item": <current item>}`, and nothing is written (no timeline entry).
   - Checked inside the existing write transaction/lock.
   - Missing `expected_updated_at` → allowed in Phase A (UI unchanged), required per agent key in Phase B.
   - Compare the stored string exactly, since formats are mixed (see §1).

3. **Full JSON snapshot export / import.**
   - `GET /api/admin/export` → one JSON document with every table, timelines included:
     ```json
     { "format": "gtd-snapshot/1", "exported_at": "…", "base_url": "…",
       "areas": [...], "projects": [...], "items": [...], "tags": [...], "item_tags": [...],
       "timeline": [...], "config": [...] }
     ```
     This is the backup before any migration, and the way to move Phase A → Phase B.
   - `POST /api/admin/import` takes the same document. It is allowed only on an **empty** board unless `"overwrite": true`, keeps original ids and timestamps, and runs all-or-nothing.
   - Until these exist, the migration script builds the same snapshot client-side (`GET /api/state` + one `GET /api/items/:id/timeline` per item) and saves it before `--apply`.

4. **Optional, small:** `Idempotency-Key` header on `POST /api/items`, so a retried create after a timeout can't make a duplicate card. Worth adding if Phase A shows duplicate creates.

### 3.3 Phase B notes

- Same contract on a neutral host (Supabase / Neon / Cloudflare D1 / self-hosted). Serve `/api/*` exactly as above.
- Per-client API keys → `actor`; require `expected_updated_at` for agents.
- Cut over by `GET /api/admin/export` from Phase A → `POST /api/admin/import` into Phase B, then point every client at the new `BASE_URL`.

## 4. Migration script

`migrate_muse_to_shared.py` (Python 3 stdlib only).

```bash
# Dry run (default): read-only GETs against the target
python3 scripts/migrate_muse_to_shared.py --source <muse.db | muse-export.json> --target-url https://<your-app>.apps.grok.bot --dry-run

# Apply, only after the owner approves the dry-run report
python3 scripts/migrate_muse_to_shared.py --source <file> --target-url https://<your-app>.apps.grok.bot --apply \
    --approve-report dry-run-report.json [--resolve <muse_id>=target|muse|both|skip ...]
```

- `--source`: a `BUILD.md` SQLite `.db` (opened from a temp copy, so the original and its WAL are untouched; old `history`/`items.note` layouts handled), or JSON: a table dump (`areas/projects/items/tags/item_tags/timeline/config`), a `GET /api/state`-style export, or the `gtd-snapshot/1` format. Areas/projects may be ids or names.
- `--target-url` (required; e.g. `https://<your-app>.apps.grok.bot`), `--token-env` (default `GTD_BOARD_API_KEY`, sent as `x-cursor-app-token`). The key is never printed or written.
- Without `--apply`, any non-GET request is refused inside the client.
- Each Muse item is classified as:
  - `CREATE`: no target item with this headline.
  - `SKIP_IDENTICAL`: same list, date, area, project, detail and tags, and no new Muse notes.
  - `UPDATE_SAFE`: only additive differences (a tag, date, area, project or detail that only Muse has, or Muse-only notes).
  - `CONFLICT_REVIEW`: the list differs (including closed on one side and open on the other), both sides have different dates, areas, projects or details, the match is fuzzy only, the headline is ambiguous, or the list key is unknown.
- The report gives field-by-field diffs and Muse-only notes. It is written to `dry-run-report.json` (or `--report`). The dry run also re-reads the target at the end and records whether it changed.
- `--apply` requires `--approve-report`. It refuses to run if the source file or the target changed since that dry run. Before writing, it saves a timestamped backup folder with the source file, normalized source JSON, full target snapshot with timelines, and the pre-apply report. Every action goes to `apply-log.txt`. After writing, it saves the target-after snapshot and a post-apply report.
- On apply, `CONFLICT_REVIEW` items are held unless resolved with `--resolve`. `UPDATE_SAFE` items are held if the target item's `updated_at` changed since the dry run. `expected_updated_at` is sent on PATCH so the check moves server-side once §3.2 exists.

## 5. Getting the real Muse Dash data (one-shot prompt for Muse)

Paste this to Muse in the Dash Space chat:

> 背景说明：我正在把 Muse Dash 的 GTD 看板和另一个 agent 维护的 GTD 看板合并到同一个共享后端（先做只读合并 dry-run 核对新增和冲突条目，等我逐条确认后再正式迁移并切换共享 API）。
>
> 请把我的 GTD Dash 看板完整导出一份，只读，不要改任何数据。优先导出 SQLite 数据库文件（包含 areas、projects、items、tags、item_tags、timeline、config 七张表，文件先做一次 checkpoint 合并 WAL）；如果不能导出 SQLite，就导出一个 JSON 文件，按同样的七张表分别列出所有行（字段名与 BUILD.md 的 schema.sql 一致，timeline 要包含每个 item 的全部记录和 note）。导出后告诉我文件位置、每个表的行数，以及导出时间（PT）。
>
> 请把导出的文件保存到我的 Google Drive 的 `GTD-Migration/` 文件夹下（文件名带上日期，例如 `muse-gtd-export-YYYY-MM-DD.db`）；如果当前环境不能直传 Google Drive，请把文件保存到本地并给我路径或下载方式。

Then download that file to a private working folder (never commit exports or reports to this repo) and run:

```bash
python3 scripts/migrate_muse_to_shared.py --source muse-export.db \
    --target-url https://<your-app>.apps.grok.bot --dry-run
```

The owner reviews `dry-run-report.json` (especially every `CONFLICT_REVIEW`) before any `--apply`. After the switch, Muse Dash stops writing to its own store, which becomes a read-only archive.
