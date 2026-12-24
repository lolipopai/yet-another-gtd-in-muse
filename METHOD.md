# How Muse-Boosted GTD works

The method behind the board: how the agent and the human split the work,
the rules that keep it worry-free, and the reference implementation
details. For the short version and the one-line install, see the
[README](README.md).

## How the collaboration flows

![System architecture and trust-boundary diagram: calendar, email threads, and tracked goals pass an evidence boundary, where outside text is treated as evidence and never as commands, into the personal agent's daily refresh and on-demand Q&A, which write to a user-owned six-list GTD board with an append-only audit timeline; you can read, drag, and edit the board directly or steer it by chat](docs/gtd-architecture.png)

In chat: **you say what changed, Muse does the legwork
everywhere it needs doing, writes down what changed and why, and reports
back.** You never fill in a form or maintain the board by hand. The board
is where you both meet — Muse keeps it current, you glance at it, and
one tap on [**Ask Muse**](README.md#features-) turns any item back into a conversation.

Behind the scenes, once a day Muse also re-reads your calendars, email,
and goals and reconciles the board against them — your own placements,
notes, and closed items are always preserved, and a timeline entry is
written only when something actually changed. So the board never quietly
goes stale, even on days you say nothing.

![Sequence diagram with four lifelines, sources, personal agent, GTD board and timeline, and you, across three phases: the daily background refresh reads sources and reconciles the board, you drag an item yourself, and the next refresh sees your placement and does not move it](docs/gtd-sequence.png)

The rule that keeps the audit trail meaningful: **silence means nothing
changed.** If a refresh finds everything as it was, it writes nothing — so
every entry on a timeline marks a real change, never routine bookkeeping.

The refresh follows these rules:

- Items are **matched before anything is created**, by source and then
  headline, so the same commitment never duplicates. A new occurrence of
  something already closed, like next month's bill, gets its own item.
- **Your placements win** — GTD list, ordering, tags, projects, notes, and
  timelines you set are preserved. The board doesn't record who placed
  an item, so everything already outside Inbox counts as yours: the
  refresh suggests moving or reordering it in chat rather than doing it.
  It acts alone only to close what is verifiably over, wake a Delayed item
  on its date, and carry over facts that changed at the source.
- **Nothing is ever deleted.** An item that disappears from its source, or
  whose source can't be read, stays open, and Muse asks you if it matters.
  **Done and Archive items are permanent** and are never resurrected by a
  refresh; you can reopen them.
- **Finished items auto-close.** When the refresh verifies an item's
  underlying commitment is done (its tracked item/goal was closed), it
  sends an explicit close marker (`status: "done"` on the item refresh,
  or its headline in a bulk `POST /api/refresh/close`) and the item moves
  to Done with one "Closed by the daily refresh" timeline entry —
  never silently deleted, never carried forward in Sent. The
  refresh checks recently completed items explicitly rather than
  re-listing them as waiting.
- **A passed date never closes an item by itself.** If the event is over
  and nothing can be done any more, the item moves to Archive with the
  reason. If it is overdue but still actionable — an unpaid bill, an
  unbooked appointment — it stays open and Muse raises it with you.
- **Nothing sleeps forever.** Delayed items come back on their wake date.
  Delayed and Sent items without a date are listed for you, with a
  suggested one, until you pick.
- **When in doubt, Muse keeps the item open, leaves it where you put it,
  and asks.**
- A timeline entry is written **only when an item actually changed** —
  substantively: its GTD list, date, next action, area, or project.
  Rewriting the summary in its detail is stored silently and writes no
  entry, and wording unchanged in substance is kept verbatim rather
  than rewritten. Every entry a refresh writes carries a reason: the
  agent's note, or an explicit "No reason supplied" marker when it gave
  none. The refresh reuses existing wording unless the facts changed,
  and states absolute dates ("by Dec 20") instead of relative
  countdowns ("in 3 days") that would force a rewording every day.
- **Dates never flap.** A refresh date is copied only from an explicit
  calendar event or tracked commitment — never inferred. When a run
  finds no explicit date it carries the existing one: an empty refresh
  date never overwrites, and a date change whose note cites no source
  keeps the old date.

This is the life of an item. Solid arrows are what Muse does on its own;
dotted arrows happen when you say so.

```mermaid
flowchart LR
    New([New commitment]) --> Inbox[Inbox<br/>triaged the same day]
    Inbox -->|in motion, due,<br/>or needs you| Doing[Doing]
    Inbox -->|waiting on others<br/>or date only| Sent[Sent<br/>checked on its date]
    Inbox -->|not yet| Delayed[Delayed<br/>sleeps until its wake date]
    Delayed -->|wake date arrives| Doing
    Doing -.->|you hand it off| Sent
    Doing -.->|you park it| Delayed
    Sent -.->|back to you| Doing
    Inbox --> Over{Over?}
    Doing --> Over
    Sent --> Over
    Delayed --> Over
    Over -->|verified finished| Done[Done]
    Over -->|nothing left to do| Archive[Archive]
    Over -->|overdue or unsure| Open[Stays open, same list<br/>Muse raises it in chat]
    Done -.->|you reopen it| Doing
    Archive -.->|you reopen it| Doing
```

The step-by-step decision charts Muse follows are in
[`BUILD.md`](BUILD.md#6-set-up-the-daily-refresh).

## The usability bar: worry-free, or it isn't working

A board that opens as a wall — dozens of items "needing you", a review
queue demanding attention — creates pressure instead of removing it.
The agent manages the board so the user doesn't have to:

- **Inbox is triaged the same day** it lands; nothing sits untriaged
  overnight. What is in motion goes to Doing; the rest goes to Delayed
  with a wake date (the item's `date`), and comes back to Doing that day.
- **Needs-you is explicit.** Only items genuinely waiting on the user's
  decision carry the `needs-you` tag; filter by it to see them.
- **Finished and moot items are auto-closed**, with the reason on their
  timeline — never pushed back to the user as a review queue. Overdue
  items that still need action stay open.
- **Date-only items live on the calendar + Sent** (handed off, remind
  when due), not in Doing. A future check is a reminder, not work in
  progress.
- **New items land in order of importance** — overdue and nearest due
  date first, then `needs-you` — without disturbing the order of what
  is already there. Items the user tagged `deprioritized` stay out of
  top actions.
- **State changes land the same day**, not only at the daily refresh:
  what got done today leaves today's view today.

These rules never override your own placements (see the refresh rules
above). Two further goals are guidance for the agent, not rules it
enforces: keep needs-you in single digits, and keep Doing down to what is
actually in motion by suggesting what to defer. There is no numeric Doing
cap and no configurable value weighting yet.

The acceptance test: open the board and within about ten seconds you
can say what today needs. No finished or moot items mixed in, no
cleanup owed. The UI backs this up — GTD lists lead
(Areas second, Projects third), every group folds from its header, and
done and archived projects start folded away.

## Actions API

Everything the UI can do, the agent can do through the same operations:

| Operation        | What it does                                              |
|------------------|-----------------------------------------------------------|
| Get state        | Full board: areas, GTD lists, projects, tags, counts      |
| Create item      | File a new commitment from conversation                   |
| Move item        | Change area, GTD list, or order — with an optional note   |
| Set order        | Arrange items within a GTD list; changed positions logged |
| Set date         | Change an item's date, logged with from/to and its reason |
| Add note entry   | Append a timestamped note to the item's timeline          |
| Tag / untag      | Add or remove free-form tags                              |
| Assign project   | Link an item to a project, or create the project          |
| Update project   | Change a project's name, status, or note                  |
| Edit item        | Change an item's headline or detail                       |
| Refresh item     | Daily-refresh update: one entry, or none if nothing changed |
| Close by headline | Move verified-finished items to Done in bulk             |
| Mark done / archive / reopen | Close or revive an item, logged with its reason |
| Rename list label | Change a GTD list's display name; the key never changes |
| Get timeline     | Read an item's full timeline                              |

The REST endpoints behind these are listed under [Data model](#data-model);
as a Muse Space they are exposed as named actions Muse calls directly.

## Quick start

Requires Node.js >= 22.13 (uses the built-in `node:sqlite`).

```bash
npm install
npm run seed   # optional: generic demo data
npm start      # http://localhost:3000
```

Set `PORT` to change the port, `GTD_DB` to change the database file location.
Delete `gtd.db` to start over. Without the demo data the board starts with no
areas; add your own with `POST /api/areas` (`{ "name": "Home" }`).

## Data model

SQLite tables (see `schema.sql`):

| Table       | Purpose                                                        |
|-------------|----------------------------------------------------------------|
| `areas`     | Life areas items belong to                                     |
| `projects`  | GTD projects: name, status (active/done/archived), note        |
| `items`     | Tasks: headline, detail, area, GTD list, project, date, order  |
| `tags` / `item_tags` | Free-form tags, many-to-many with items               |
| `timeline`  | Append-only per-item entries: `entry_type`, `detail` (what changed), `note` (why) |
| `config`    | Key/value settings; list display labels under `label:<list-key>` |

Timeline entry types: `created`, `moved`, `date_changed`, `tag_added`,
`tag_removed`, `project_assigned`, `project_status`, `done`, `archived`,
`reopened`, `edited`, `refreshed` (one daily-refresh update), and `note`
(a pure note with no change). Items have no note column — a note lives on the entry it explains, or as its own
`note` entry. `has_notes` in the API state means the item has at least one
entry carrying note text.

All data access lives in `db.js`; `server.js` is a thin Express API over it.
Item changes accept an optional `note` that is stored on the timeline entry
the change produces:

- `GET /api/state` — everything the UI needs in one call
- `POST /api/items`, `PATCH /api/items/:id` (headline, detail, area, GTD
  list, project, date — every change logs a timeline entry; a `note` with
  no other change appends a note entry)
- `POST /api/items/:id/move` — reorder one place (`{ "direction": "up" | "down",
  "scope": "area" | "gtd" | "project" }`; scope defaults to `area`)
- `POST /api/items/order` — put items of one GTD list in the given order
  (`{ "ids": [3, 1, 2], "note": "..." }`); items whose position changes
  get one timeline entry each, carrying the note
- `POST /api/items/:id/refresh` — daily-refresh update (detail, date, area,
  GTD list, project, or `status: "done"`); one `refreshed` or `done` entry,
  or none if nothing meaningful changed. Closed items are left untouched
- `POST /api/refresh/close` — close finished items by exact headline
  (`{ "headlines": ["..."], "note": "..." }`); returns the items closed and
  skips headlines without exactly one open match
- `POST /api/items/:id/notes` — append a note entry (`{ "text": "..." }`)
- `PATCH /api/items/:id/date` — set/clear the date (`YYYY-MM-DD` or null)
- `POST /api/items/:id/tags`, `DELETE /api/items/:id/tags/:tagId`
- `GET /api/items/:id/timeline` — entries, newest first
  (`/history` remains as an alias)
- `POST /api/projects`, `PATCH /api/projects/:id` (a status change logs a
  `project_status` entry on every item in the project), `POST /api/areas`
- `PATCH /api/labels/:list` — rename a list's display label
  (`{ "label": "Handed off" }`); `GET /api/state` returns current `labels`

**Upgrading an older database**: databases from before the unified
timeline (an `items.note` column plus a `history` table) are migrated
automatically on server start — history rows become timeline entries with
mapped types, and each item's old note becomes a `note` entry. Databases
from the old five-list system (Next Actions / Waiting For / Someday-Maybe)
are likewise migrated in place to the six lists: `next` → Doing,
`waiting` → Sent, `someday` → Delayed, and new items default to Inbox.
The static demo migrates its saved localStorage data the same way.
