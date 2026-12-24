# GTD shared backend: API contract v2 (Phase A → Phase B) and Muse migration

Drafted 2026-12-24 (PT), revised the same day after review (v2). Everything here comes from read-only inspection:
- Muse side: this repo (`BUILD.md`, `BUILD-GROK.md`, `schema.sql`, `server.js`, `db.js`, `METHOD.md`).
- Live side: a deployed Grok Build board (`https://<your-app>.apps.grok.bot`), inspected with GET requests only.

All JSON examples below are **invented example data**, not data from any real board.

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

Example `GET /api/state` shape (invented data):

```json
{ "areas":    [{"id":1,"name":"Home","sort_order":1},{"id":2,"name":"Work","sort_order":2}],
  "projects": [{"id":1,"name":"Example project","status":"active","note":"Example project note","created_at":"2026-01-15 10:00:00"}],
  "items":    [{"id":1,"headline":"Example task","detail":"Example detail","area_id":1,"gtd_list":"done","project_id":1,
                "date":"2026-01-20","sort_order":1,"created_at":"2026-01-15 10:00:00",
                "updated_at":"2026-01-16T10:00:00.000Z","closed_at":"2026-01-16T10:00:00.000Z",
                "tags":[{"id":1,"name":"errand"}],"has_notes":true}],
  "tags": [{"id":1,"name":"errand"},{"id":2,"name":"waiting"}],
  "labels": {"inbox":"Inbox","doing":"Doing","sent":"Sent","delayed":"Delayed","done":"Done","archive":"Archive"},
  "seeded": "custom",
  "counts": {"open":12,"done":4,"archived":0} }
```

Example timeline entry: `{"id":7,"item_id":1,"entry_type":"done","detail":"Moved to done","note":"Example note","created_at":"2026-01-16 10:00:00"}`.

Without a valid key, `/api/state` may answer HTTP 200 with the HTML sign-in page, or redirect to it (`BUILD-GROK.md` §3 describes the redirect). Clients must treat "200 but not JSON" and redirects as a failure; the migration script handles both.

### Exact differences that matter for migration

1. **Same logical schema.** `BUILD-GROK.md` ports `schema.sql` unchanged (identity columns instead of AUTOINCREMENT, UTC text timestamps). Muse Dash data therefore maps column-for-column.
2. **IDs are local.** Muse item/area/project IDs mean nothing on the shared backend. Match areas and projects **by name**, items **by headline**.
3. **Transport.** Muse Dash is driven by Space actions, not necessarily HTTP. Phase A needs Muse to call the shared REST API with a key (or export once, for a one-shot migration).
4. **Timestamp formats are mixed.** `created_at` and timeline `created_at` are `"YYYY-MM-DD HH:MM:SS"` (UTC). `updated_at` can be the same on untouched items and ISO `"…T10:00:00.000Z"` once an item is changed. `updated_at` is **not** a concurrency token (see §3.2.2); parse both forms only for ordering.
5. **Old Muse databases** may still have the pre-timeline layout (`items.note` + `history`). `db.js` upgrades them on start. The migration script reads both layouts.
6. **Provenance lives only in note text** (`Source: …`), which is why an `actor` field is needed.

## 2. Schema mapping (Muse SQLite → shared backend)

| Muse table.column | Shared field | Rule |
| --- | --- | --- |
| `areas.id` / `name` / `sort_order` | `areas` | map by trimmed, case-folded name (punctuation and emoji are significant); create if missing |
| `projects.id` / `name` / `status` / `note` | `projects` | map by trimmed, case-folded name; create if missing, carrying `note`; status or note difference → reported for review |
| `items.headline` | `items.headline` | match key after migration markers (exact → normalized → fuzzy ≥ 0.88 flagged for review); a difference in punctuation or symbols (`C#` vs `C`) → review, case or spacing only → target kept; never match on an empty normalized value; duplicate headlines are grouped and paired open-with-open / closed-with-closed, leftovers → review |
| `items.detail` | `items.detail` | fill if target empty; if Muse text extends the target on whole lines, extend; both only if the target timeline shows no detail edit, else review; symbols count (`temp < 5` ≠ `temp > 5`); otherwise conflict |
| `items.area_id` | `items.area_id` | via area name map; unresolved or ambiguous → review, never written as null; cleared on the target timeline → review |
| `items.project_id` | `items.project_id` | via project name map; unresolved or ambiguous → review, never written as null; cleared on the target timeline → review |
| `items.gtd_list` | `items.gtd_list` | legacy keys normalized; any difference on a matched item → `CONFLICT_REVIEW` |
| `items.date` | `items.date` | fill if target has none, unless the target timeline shows the date was cleared → review; two different dates → conflict |
| `items.sort_order` | `items.sort_order` | not migrated; shared board keeps its own order (refresh re-ranks) |
| `items.created_at` / `closed_at` | same | recorded in the migration note of created items (the create endpoint sets its own timestamps, including `closed_at` for items created in `done`/`archive`) |
| `tags` + `item_tags` | `items[].tags` | union; tags only on Muse are added, unless the target timeline shows that tag was removed → review |
| `timeline` (entries with a note) | `POST /api/items/:id/notes` | Muse-only notes appended as `[migrated from Muse Dash, item N, <ts>, <entry_type>: <detail>] <note>`; repeated notes are all kept (one target note accounts for at most one Muse note); provenance-only notes (`Source: …`) are not copied |
| `timeline` (change entries) | not replayed | kept in the backup snapshot; replaying would duplicate history |
| `config` `label:<key>` | `labels` | reported if different; not changed automatically |
| n/a | `actor` (new) | `migration` for every write made by the migration script |

## 3. Shared REST contract

**Base rule for both phases:** every client (Muse Dash, Grok routine, web UI, migration script) reads and writes **only** through this HTTP API. Phase B keeps every Phase A path, method and JSON shape. Clients switch by changing `BASE_URL`, the token, **and the auth header** (see §3.4).

### 3.1 Endpoints kept as they are (Phase A today)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/state` | full board (shape above) |
| GET | `/api/items/:id/timeline` | one item's entries, newest first |
| POST | `/api/items` | create (`headline, detail, area_id, gtd_list, project_id, date, note`); sets `closed_at` when created in `done`/`archive` |
| PATCH | `/api/items/:id` | edit / move list / area / project / close / reopen (+ `note`) |
| POST | `/api/items/:id/refresh` | daily-refresh update |
| POST | `/api/refresh/close` | bulk close by exact headline |
| POST | `/api/items/order`, POST `/api/items/:id/move` | ordering |
| POST | `/api/items/:id/notes` | append note `{"text": …}` |
| PATCH | `/api/items/:id/date` | set/clear date |
| POST | `/api/items/:id/tags`, DELETE `/api/items/:id/tags/:tagId` | tags |
| POST | `/api/areas`, POST `/api/projects`, PATCH `/api/projects/:id` | areas/projects |
| PATCH | `/api/labels/:list` | rename list label |
| POST | `/api/admin/replace-board` | first seed only; never for syncing; admin credential only (see §3.2.5) |

Known reference-server behavior that v2 changes: unknown items return `400` (PATCH) or `200 []` (timeline); malformed JSON and unknown routes return HTML; `wrap` maps every exception to 400. v2 requires the error contract in §3.3.

### 3.2 Additions for multi-agent safety and Phase B

The request and response shapes only gain fields, and existing clients keep working during Phase A. One behavior change is not additive: some errors that are `400`, `200` or HTML today get the status codes in §3.3 (for example `404` for unknown items).

#### 3.2.1 `actor` (who wrote it)

- Every mutating request accepts `"actor": "muse" | "grok" | "human" | "migration"`. For requests without a JSON body (DELETE), use the `X-Actor` header or `?actor=`.
- Stored on the timeline entry it produces: new nullable column `timeline.actor`. `items.updated_by` = actor of the last change. `GET /api/items/:id/timeline` returns `actor`; `GET /api/state` items return `updated_by` and `version`.
- Writes that produce no timeline entry (creating areas/projects, renaming labels, refresh detail rewrites) are recorded in a new append-only `events` table (`id, at, actor, op, target_kind, target_id, detail`), so every write has an attributable author.
- Phase A: missing actor → `"unknown"` (old clients keep working), and the server logs it.
- **Phase B: `actor` is bound to the credential.** Each client key maps to one actor; a body/header actor that disagrees with the key is rejected with `403`. Self-asserted actors are informational only.

#### 3.2.2 Optimistic concurrency: per-item `version`

`updated_at` cannot be the concurrency token: in the reference code it does **not** change when tags are added/removed, notes are appended, items are reordered, or a project status change writes to every item of the project; and it is not unique (rapid consecutive edits can share a timestamp).

- Add `items.version INTEGER NOT NULL DEFAULT 1`. It is incremented **in the same transaction** by every write that changes the item, its tags, its order, or its timeline: field edits, list/status changes, date changes, tag add/remove, note append, refresh, reorder/`move` (every item whose position changes), project assignment, and project status changes (every item in the project).
- Every write to an existing item accepts `expected_version` (integer): in the JSON body, or for DELETE as the `If-Match-Version` header or `?expected_version=`.
- Mismatch → **`409 Conflict`**, nothing is written (no timeline entry, version unchanged), body as in §3.3 with `"current"` = the current server representation of the item (including `version`, tags).
- Success responses return the item with its new `version`. Clients carry that version into their next write.
- **Bulk endpoints** (`POST /api/refresh/close`, `POST /api/items/order`, `POST /api/items/:id/move`): accept `"expected_versions": {"<item_id>": <version>, …}`. The call is **all-or-nothing**: if any listed item is stale, nothing is written and the response is `409` with `"current"` listing each stale item. Items not listed are unchecked in Phase A.
- **Areas, projects, labels** get their own `version` and accept `expected_version` the same way.
- Missing `expected_version`: allowed but logged in Phase A (UI unchanged); agents should start sending it before the end of Phase A; **required for agent keys in Phase B** (`428 Precondition Required` if missing).
- On `409`: re-read the item, re-decide, and send a new request with the new version and a **new** `Idempotency-Key`. Never blindly resend.

#### 3.2.3 `Idempotency-Key` on every mutating request

- Supported on **every** POST/PATCH/DELETE under `/api/`. Optional for the UI in Phase A; **required for agents in Phase B**.
- Scope: per credential (client key) + method + path. Keys are stored **in the same transaction as the write**, with a hash of the request body, for at least 24 hours.
- Replay with the same key and same body → the original status and body are returned, and nothing is written again. The response carries `Idempotent-Replayed: true`.
- Same key with a different body → `422` (`code: "idempotency_key_reused"`).
- A replay still in progress → `409` (`code: "idempotency_in_progress"`); retry later with the same key.
- The key is checked **before** the version check, so a retry after a lost response returns the original success instead of a `409` caused by the client's own first write.
- The migration script sends a deterministic `Idempotency-Key` on every write (derived from source id + approval hash + operation + request body, so a request with a new version is a new key), and relies on its own markers and id map until servers implement this.

#### 3.2.4 Timeline rules

- Timelines are **append-only**. There is no endpoint to edit or delete a timeline entry, and none will be added. Corrections are new entries.
- Items are not hard-deleted through the API; closing means moving to `done`/`archive`.
- Therefore every duplicate write is permanent, which is why idempotency keys, migration markers and the approval checks matter.

#### 3.2.5 Full JSON snapshot export / import

- `GET /api/admin/export` → one JSON document with every table, timelines included, read in a single `REPEATABLE READ` transaction:
  ```json
  { "format": "gtd-snapshot/1", "exported_at": "2026-01-16T10:00:00Z", "base_url": "https://<your-app>.example",
    "areas": [], "projects": [], "items": [], "tags": [], "item_tags": [], "timeline": [], "config": [],
    "events": [], "counts": {"areas": 0, "projects": 0, "items": 0, "tags": 0, "item_tags": 0, "timeline": 0, "config": 0},
    "checksum": "<sha256, see below>" }
  ```
  `checksum` is the lowercase hex SHA-256 of the UTF-8 JSON of one object holding exactly the seven tables `areas, projects, items, tags, item_tags, timeline, config`, with object keys sorted, no whitespace between tokens, non-ASCII characters unescaped, and rows in document order. `events` is not covered, so client-side snapshots use the same rule.
  `items` include `version` and `updated_by`; `timeline` includes `actor`. This is the backup before any migration, and the way to move Phase A → Phase B.
- `POST /api/admin/import` takes the same document, keeps original ids, timestamps, actors and versions, and runs all-or-nothing.
  - Allowed on an **empty** board with an admin credential.
  - `"overwrite": true` replaces all data and erases history: it requires the separate admin credential, first writes an automatic export, and is refused for routine agent keys. The same applies to `POST /api/admin/replace-board`.
  - **Sequence reset:** after inserting original ids, reset every identity sequence (Postgres: `SELECT setval(pg_get_serial_sequence('<table>','id'), COALESCE(MAX(id), 0) + 1, false)`) so later creates cannot collide with imported ids.
  - Body limit: at least 10 MB (the Express default is 100 KB).
- **Cutover (Phase A → Phase B):** put Phase A into read-only mode (`503` with `code: "read_only"` for writes) → export → import into Phase B → verify per-table counts and checksum → switch every client → keep Phase A read-only as an archive.
- Until export exists, the migration script builds the same `gtd-snapshot/1` document client-side (`GET /api/state` + one `GET /api/items/:id/timeline` per item), saves it before `--apply`, and re-reads it to verify its checksum. `events` is not included in client-side snapshots.
- Optional: `GET /api/items/:id` to read one item with its `version` without fetching the whole board.

### 3.3 Error contract

Every error response is JSON: `{"error": "<human message>", "code": "<machine_code>", …}`. Never HTML for `/api/*`.

| Status | `code` (examples) | When | Client action |
| --- | --- | --- | --- |
| 400 | `invalid_json`, `invalid_field`, `invalid_date` | malformed JSON, bad field value | fix the request |
| 401 | `unauthenticated` | missing/invalid key | stop; fix credentials |
| 403 | `forbidden`, `actor_mismatch` | key lacks permission (e.g. admin endpoint), actor disagrees with key | stop |
| 404 | `not_found` | unknown item/area/project/tag/route (including timeline of an unknown item) | re-read state |
| 409 | `stale_version` | `expected_version` mismatch; body adds `"current": <item>` | re-read, re-decide, new key |
| 409 | `idempotency_in_progress` | same key still executing | retry later, same key |
| 413 | `payload_too_large` | body over the limit | split or raise limit |
| 422 | `idempotency_key_reused`, `semantic_error` | same key with different body; well-formed but not applicable | fix the request |
| 428 | `version_required`, `idempotency_key_required` | Phase B agent write missing a required header/field | add it |
| 429 | `rate_limited` | too many requests; `Retry-After` header | back off, retry with the **same** key |
| 503 | `read_only` | board frozen for cutover | retry later or stop |
| 5xx | `internal_error` | server failure | retry with the **same** key |

Success statuses: `200` for reads and updates, `200` or `201` for creates, `200` or `204` for deletes. Clients must accept any 2xx.

Endpoints that accept a request but apply nothing (e.g. `/refresh` on a closed item, or a refresh date change without a cited source) return `200` with `"ignored": ["<field>", …]` and the unchanged item.

### 3.4 Authentication and security boundary

- **Phase A (Grok Build):** requests carry `x-cursor-app-token`. This is a **personal Grok key scoped to the user, not to this board**: it opens every Grok Build app its owner can open (`BUILD-GROK.md` §3), and any holder can call `replace-board`. Giving it to a second agent (for example Muse) exposes more than this board.
  - Treat direct use of this key by a second client as a **trusted personal test only**.
  - Preferred until scoped keys exist: keep the one-shot export/migration path, or put a narrow authenticating proxy in front of the board that holds the platform key server-side and issues **per-agent, separately revocable** tokens limited to `/api/*` of this board (no admin endpoints).
- **Phase B (neutral host):** clients authenticate with `Authorization: Bearer <token>`. **Never** `x-cursor-app-token`. Tokens are per agent, board-scoped, separately revocable, and bound to an `actor` (§3.2.1). Admin endpoints (import with overwrite, replace-board) need a separate admin credential.
- Clients should make the auth header configurable. The migration script takes `--token-header` (default `x-cursor-app-token`) and `--auth-scheme` (e.g. `Bearer`), and refuses plain HTTP except for loopback hosts.

### 3.5 Phase B notes

- Same contract on a neutral host (Supabase / Neon / Cloudflare D1 / self-hosted). Serve `/api/*` exactly as above.
- Per-agent keys → `actor`; require `expected_version` and `Idempotency-Key` for agents.
- Cut over as described in §3.2.5.

## 4. Migration script (v2)

`scripts/migrate_muse_to_shared.py` (Python 3 stdlib only, script version 2.1.0).

```bash
# Dry run (default): read-only GETs against the target
python3 scripts/migrate_muse_to_shared.py --source <muse.db | muse-export.json> --target-url https://<your-app>.apps.grok.bot --dry-run

# Decide: repeat the dry run with the decisions, so the report shows exactly what will be written
python3 scripts/migrate_muse_to_shared.py --source <file> --target-url https://<your-app>.apps.grok.bot --dry-run \
    --resolve <muse_id>=<choice> ...

# Apply, only after the owner approves that report; pass the same --resolve set
python3 scripts/migrate_muse_to_shared.py --source <file> --target-url https://<your-app>.apps.grok.bot --apply \
    --approve-report ~/.local/state/gtd-migration/dry-run-report.json --resolve <muse_id>=<choice> ...
```

**Private outputs stay outside the repository.** Reports, backups and the source→target id map default to `$GTD_MIGRATION_STATE_DIR`, else `$XDG_STATE_HOME/gtd-migration`, else `~/.local/state/gtd-migration/` (created with mode 0700, files 0600). `--report`, `--backup-dir` or `--state-dir` pointing inside a git work tree, also through a symlink, are refused unless `--allow-repo-output` is given. Never commit exports, reports or backups.

- `--source`: a `BUILD.md` SQLite `.db` (read from a file copy that is checked for changes while copying; the original is never opened with SQLite, its folder is untouched and uncheckpointed WAL content is included; old `history`/`items.note` layouts handled), or JSON: a table dump, a `GET /api/state`-style export, or `gtd-snapshot/1`.
- `--target-url` (required), `--token-env` (default `GTD_BOARD_API_KEY`), `--token-header`, `--auth-scheme`. The key is never printed or written.
- `--source-id`: a stable id for this Muse board. By default the id is derived from the board's content, so it changes with every new export. Pass the id printed by the first dry run (or any fixed id, from the first run on) to keep migrated items linked across exports.
- Without `--apply`, any non-GET request is refused inside the client.
- Each Muse item is classified as:
  - `CREATE`: no target item with this headline.
  - `SKIP_IDENTICAL`: same headline, list, date, area, project, detail and tags, and no new Muse notes. Text must match exactly after trimming.
  - `SKIP_TARGET_RICHER`: differences exist only where the target has more data, was renamed since the migration, or differs only in case or spacing (kept, and shown in the report).
  - `UPDATE_SAFE`: only additive differences (a tag, date, area, project or detail that only Muse has, or Muse-only notes), and the target timeline does not show that value being removed on purpose.
  - `CONFLICT_REVIEW`: the list differs, both sides have different dates, areas, projects or details, the match is fuzzy only, the headline is duplicated and cannot be paired uniquely, an area/project cannot be resolved, text differs in punctuation or symbols, restoring a deliberately removed date/tag/area/project/detail, an item that was probably migrated from an earlier export but has another headline now, a source problem (invalid date, empty headline, duplicate id), or an unknown list key.
- Source validation runs in the dry run: invalid dates, empty headlines, duplicate ids and dangling area/project ids are reported as `CONFLICT_REVIEW`.
- **`--resolve MUSE_ID=CHOICE`** works for any Muse item, not only conflicts:
  - `target` or `skip`: keep the target as it is; write nothing for this item (a `CREATE` is not created).
  - `muse`: merge Muse values into the paired target (list, a differing headline, and Muse's date/area/project/detail where Muse has a value; target-only values are never cleared).
  - `both`: create a separate card from the Muse item (skipped if an earlier run already created a card for this item; a card it was only *merged* into does not count and is not touched).
  - `target:TARGET_ID` / `muse:TARGET_ID`: pick the target item among duplicates, then keep it / merge Muse values.
  - Unknown ids, `muse` without a paired target, or choices that do not apply stop the dry run without writing a report.
- **Approval binding.** The dry-run report stores `approval`: a fingerprint of the source content including uncheckpointed WAL (hash of a consistent SQLite snapshot), the target fingerprint, the options that affect the plan (`--fuzzy`, `--target-url`, `--source-id`, and the full `--resolve` set), the script version, and a digest of all item decisions (with resolutions) and area/project mappings. `--apply` refuses unless the report is a v2 dry run whose `target_unchanged` is true, and the recomputed source, target, options and decisions all match. **A missing, extra or different `--resolve` is refused**: run the dry run again with the new set and approve that report. The order of the flags does not matter.
- **Before writing**, `--apply` saves a timestamped backup folder: the source file (+ `-wal`/`-shm`), normalized source JSON, `target-before.snapshot.json` (`gtd-snapshot/1`, checksum recomputed after re-reading), the pre-apply report, and `RESTORE.txt`. Every action goes to `apply-log.txt`. The after-snapshot and post-apply report are written even if the apply fails partway.
- **Re-runs and resume.** Every created item carries `Migrated from Muse Dash (item N; source S)` in its creation note, cards it merged into carry `Merged from Muse Dash (…)`, and a Muse→target id map (`created` or `merged`) is saved in the state dir after every item. Items are paired by marker first and then compared as usual, so a renamed card is neither created again nor hides later Muse changes. In a new export without `--source-id`, a marker with the same item id and creation time is used if the headline still matches, and otherwise goes to review. Before adding notes the script re-reads the timeline. A second dry run after a clean apply shows no `CREATE`/`UPDATE_SAFE`, and a second apply writes nothing new. Lost responses and any 2xx status are handled, and a project status that an interrupted run did not set is set by the next one. Closed items are created directly in `done`/`archive`; a backend that does not set `closed_at` on create is reported in the log and stats.
- `actor: "migration"` is sent on every write, and `expected_version` is sent on every item and project change when the target returns `version`; each response's version is carried into the next write. Until the backend enforces versions, **pause other writers (UI, routines, agents) during `--apply`**.
- An item is held if its target changed since the dry run (by `version` when available, else `updated_at`).
- When `--resolve <id>=muse` overwrites a target detail, the previous target detail is copied into the PATCH note, and it is also in the backup snapshot.

### Tests

`npm ci`, then `python3 -m unittest discover -s tests` with Node >= 22.13 first on `PATH` (or named by `GTD_TEST_NODE`). The tests run the reference server and a strict version-enforcing one (`tests/strict_server.js`) on loopback with invented data. They never contact a deployed board.

## 5. Getting the real Muse Dash data (one-shot prompt for Muse)

Paste this to Muse in the Dash Space chat:

> 背景说明：我正在把 Muse Dash 的 GTD 看板和另一个 agent 维护的 GTD 看板合并到同一个共享后端（先做只读合并 dry-run 核对新增和冲突条目，等我逐条确认后再正式迁移并切换共享 API）。
>
> 请把我的 GTD Dash 看板完整导出一份，只读，不要改任何数据。优先导出 SQLite 数据库文件（包含 areas、projects、items、tags、item_tags、timeline、config 七张表，文件先做一次 checkpoint 合并 WAL）；如果不能导出 SQLite，就导出一个 JSON 文件，按同样的七张表分别列出所有行（字段名与 BUILD.md 的 schema.sql 一致，timeline 要包含每个 item 的全部记录和 note）。导出后告诉我文件位置、每个表的行数，以及导出时间（PT）。
>
> 请把导出的文件保存到我的 Google Drive 的 `GTD-Migration/` 文件夹下（文件名带上日期，例如 `muse-gtd-export-YYYY-MM-DD.db`）；如果当前环境不能直传 Google Drive，请把文件保存到本地并给我路径或下载方式。

English version:

> Context: I am merging the Muse Dash GTD board and another agent's GTD board onto one shared backend. First we run a read-only merge dry run to check new and conflicting items; only after I confirm each item do we migrate and switch to the shared API.
>
> Please export my GTD Dash board in full, read-only, without changing any data. Prefer the SQLite database file (all seven tables: areas, projects, items, tags, item_tags, timeline, config; checkpoint the WAL first). If SQLite export is not possible, export one JSON file listing every row of the same seven tables, with field names as in BUILD.md's schema.sql, including every timeline record and note. Then tell me the file location, the row count of each table, and the export time.
>
> Save the export to the `GTD-Migration/` folder in my Google Drive, with the date in the file name (for example `muse-gtd-export-YYYY-MM-DD.db`). If this environment cannot upload to Google Drive, save it locally and give me the path or download method.

Then download that file to a private working folder (never commit exports or reports to this repo) and run:

```bash
python3 scripts/migrate_muse_to_shared.py --source muse-export.db \
    --target-url https://<your-app>.apps.grok.bot --dry-run
```

The owner reviews the dry-run report in `~/.local/state/gtd-migration/dry-run-report.json` (especially every `CONFLICT_REVIEW`), decides with `--resolve` in a second dry run, and approves that report before any `--apply`. After the switch, Muse Dash stops writing to its own store, which becomes a read-only archive.
