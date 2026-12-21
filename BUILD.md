# Build instructions for Muse

**You are Muse, and your user asked you to build this project as one of
their Spaces. This file is your build spec. Follow it end to end.**

The goal: a fullstack Muse Space named **Muse-Boosted GTD** (or the name
your user prefers) that reproduces this repo's app — same data model, same
actions, same behavior — seeded with *your user's own* commitments, plus a
daily refresh that keeps the board reconciled with their calendars, email,
and tracked goals.

## 1. Read the reference implementation

Fetch this repo (https://github.com/lolipopai/yet-another-gtd-in-muse) and
read, in this order:

- `schema.sql` — the exact tables. Reuse them verbatim.
- `db.js` — all data access and every behavior rule (timeline entries,
  note-on-change, permanent closed items). Port this logic; do not reinvent
  it.
- `server.js` — the API surface your Space actions must mirror.
- `public/app.js` + `public/index.html` — the UI to reproduce.
- `seed.js` — generic demo data. Use it only as a shape reference (see §5).

## 2. Create the Space

Create a **fullstack** Space with the tables from `schema.sql`:
`areas`, `projects`, `items`, `tags`, `item_tags`, `timeline`, `config`.

Non-negotiable data rules (from `db.js`):

- One timeline per item. Every mutation appends exactly one entry:
  `entry_type`, `detail` (what changed), optional `note` (why). A pure note
  is a `note` entry. Notes are append-only — never overwrite, never store a
  note column on the item.
- Every mutating action accepts an optional `note` that rides on the entry
  the change produces. This is the core design: *change + reason = one
  entry*, never two logs for one update.
- Date changes log `date_changed` with old → new in `detail`.
- Done/Archive items are permanent: they leave open counts and are never
  deleted or resurrected by refresh.
- GTD list keys are stable (`inbox`/`doing`/`sent`/`delayed`/`done`/
  `archive`); display labels are user-configurable via the `config` table
  (`label:<key>` rows, defaults Inbox/Doing/Sent/Delayed/Done/Archive).
  Renaming a label never changes items. New items default to Inbox;
  reopening goes to Doing. Older five-list data migrates in place:
  next→doing, waiting→sent, someday→delayed.

## 3. Expose these actions

Mirror `server.js` as named Space actions (names may follow your Space
conventions, semantics must match):

| Action | Semantics |
| --- | --- |
| get state | Full board: areas, GTD lists, projects, tags, counts, per-item `has_notes` |
| create item | File a new commitment (headline, detail, area, GTD list, optional date/project/tags) |
| move item | Change area / GTD list / order; optional `note` |
| set item date | Set or clear the date (`YYYY-MM-DD` or null); optional `note` |
| add note entry | Append a timestamped `note` entry to the timeline |
| tag / untag | Add or remove free-form tags; optional `note` |
| assign project | Link an item to a project, or create the project |
| mark done / archive / reopen | Close or revive an item; optional `note` |
| get timeline | One item's entries, newest first |
| rename list label | Change a list's display name; the key never changes |

These actions are how *you*, the agent, will operate the board from chat
after the build. If an action is missing, the collaboration loop in the
README breaks.

## 4. Build the UI

Reproduce `public/` behavior:

- **Three views**: Areas (grouped by life area), GTD (Inbox, Doing, Sent,
  Delayed, Done, Archive — labels renameable via the ✎ on each group
  header), Projects. Plus a tag
  filter.
- **Item detail sheet**: headline, detail, date (editable), area/GTD list,
  project, tags, move controls (↑/↓, Mark done / Archive / Reopen), and
  the **timeline** — newest first, each entry showing what changed and its
  note.
- **"Note for the next change (optional)"** field in the item sheet: text
  entered there attaches to the next move/date/tag/project/close action as
  that entry's note, then clears. A separate **Add a note** form appends a
  pure `note` entry.
- **Ask Muse buttons** (English labels): each item sheet has an
  **Ask Muse** button that copies
  `About my board item "<headline>", I want to update: ` to the clipboard
  (copied state: "Copied — paste it in chat"), and the board footer has a
  **Chat with Muse** entry copying `About my GTD board, I want to chat: `.
  Spaces cannot open chat directly; copy-paste is the mechanism. Include a
  manual-copy fallback when the clipboard API is unavailable.
- Closed items render struck-through with a Done/Archive chip and leave
  the open views and counts.

## 5. Seed with your user's real commitments

Do **not** seed the repo's demo data as if it were your user's life.
Instead:

1. Ask your user which areas they want (default suggestion: Personal,
   Work, Home, Family — adjust to what you know about them).
2. Build the initial board from sources you already have access to with
   their permission: upcoming calendar events that need action, open
   tracked goals/commitments, waiting-on-reply threads. One item per real
   commitment, headline written the way your user would say it.
3. If you have no sources yet, seed the generic demo data from `seed.js`
   and tell your user plainly that it is placeholder data to replace.

## 6. Set up the daily refresh

Schedule a daily job (early morning, user's timezone) that:

1. Re-reads the sources from §5.
2. **Upserts by headline** — the same commitment never duplicates.
3. **Preserves user placements**: GTD list, ordering, tags, projects,
   notes, and timelines the user set are never overwritten by a refresh.
4. Removes open items that vanished upstream; **never deletes or
   resurrects Done/Archive items**.
5. Writes a timeline entry **only when an item actually changed** — at
   most one "refreshed" entry per changed item per run. Silence means
   nothing changed; keep the audit trail meaningful.

## 7. Verify before you report done

- Open the Space: three views render, counts match the data.
- Move an item with a note attached → exactly one timeline entry appears,
  carrying both the change and the note.
- Change an item's date with a reason → one `date_changed` entry, old →
  new, reason attached.
- Mark an item done → it leaves open counts, stays retrievable, and a
  refresh does not bring it back.
- Tap **Ask Muse** on an item → the clipboard holds the prompt naming
  that item.
- Run the refresh once manually → no duplicates, no placement loss, no
  timeline entries for unchanged items.

Then tell your user, in one short message: the board is live, how to steer
it ("just tell me what changed"), and that the daily refresh is on.
