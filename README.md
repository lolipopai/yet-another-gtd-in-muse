# Muse-Boosted GTD

**GTD, with an agent doing the upkeep.** A personal Getting Things Done
dashboard where Muse and the GTD method work in 🧘 harmony: Muse keeps the
board current, files what changes, and writes down why — you just talk and
decide. The automation handles the bookkeeping GTD always demanded but
nobody enjoys; the judgment stays yours.

## Built for Muse — your agent runs the dashboard with you

Most task apps fail the same way: you stop updating them, they go stale, and
you stop trusting them. Muse-Boosted GTD is designed around a different split of
labor. **Muse maintains the board; you steer it in chat.**

- **The agent tracks your commitments.** Muse watches the sources you
  already live in — calendars, email, tracked goals — and keeps the board
  reflecting reality: new items filed, dates corrected, finished work
  closed out.
- **You steer in plain language.** No forms, no drag-and-drop sessions. You
  say what changed; the agent updates the calendar, the dash entry, and the
  record — then confirms what it did.
- **Every change carries its reason.** Each item has one timeline: what
  changed, when, and the note explaining why, attached to the change itself.
  It is an audit trail the agent writes as it works and you can read any
  time — no separate notes to reconcile against a separate history.

### How the collaboration flows

```mermaid
flowchart LR
    U(["🧑 <b>You</b><br/>'The class moved<br/>to next Saturday'"])
    M(["🤖 <b>Muse</b><br/>checks calendar, email,<br/>and the board"])
    A["✅ <b>Work done</b><br/>calendar moved · email sent ·<br/>board updated"]
    T["📝 <b>Logged</b><br/>what changed + why,<br/>in a single entry"]
    C(["🤖 <b>Muse replies</b><br/>'Done — here's<br/>what changed'"])
    D[("📋 <b>Your board</b><br/>always current")]

    U ==>|"💬 one message"| M
    M ==>|"⚙️ does the work"| A
    A ==> T
    T ==> C
    C ==>|"🎛️ you stay in control"| U
    T --> D
    D -->|"🔘 Ask Muse button<br/>takes any item back into chat"| U

    classDef you fill:#dbeafe,stroke:#3b82f6,stroke-width:2px,color:#1e3a5f
    classDef agent fill:#ede9fe,stroke:#8b5cf6,stroke-width:2px,color:#3b2a63
    classDef work fill:#dcfce7,stroke:#22c55e,stroke-width:2px,color:#14532d
    classDef log fill:#fef3c7,stroke:#f59e0b,stroke-width:2px,color:#713f12
    classDef board fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#1e293b
    class U you
    class M,C agent
    class A work
    class T log
    class D board
    linkStyle 0,1,2,3,4 stroke:#8b5cf6,stroke-width:2.5px
    linkStyle 5,6 stroke:#94a3b8,stroke-width:1.5px,stroke-dasharray:5 4
```

Read it left to right: **you say what changed, Muse does the legwork
everywhere it needs doing, writes down what changed and why, and reports
back.** You never fill in a form or maintain the board by hand. The board
is where you both meet — Muse keeps it current, you glance at it, and
one tap on **Ask Muse** turns any item back into a conversation.

Behind the scenes, once a day Muse also re-reads your calendars, email,
and goals and reconciles the board against them — your own placements,
notes, and closed items are always preserved, and a timeline entry is
written only when something actually changed. So the board never quietly
goes stale, even on days you say nothing.

```mermaid
flowchart LR
    S["🗂️ <b>Your sources</b><br/>calendars · email · goals"]
    R(["🤖 <b>Muse re-reads</b><br/>once a day"])
    U["🔄 <b>Reconcile</b><br/>match items by source and headline,<br/>no duplicates"]
    Q{"Did anything<br/>actually change?"}
    Y["📝 <b>Update + log</b><br/>one timeline entry,<br/>with the reason"]
    N["🤫 <b>Leave it alone</b><br/>no timeline noise"]
    D[("📋 <b>Your board</b><br/>placements, notes &<br/>Done/Archive preserved")]

    S ==> R
    R ==> U
    U ==> Q
    Q ==>|"yes"| Y
    Q -->|"no"| N
    Y ==> D
    N --> D
    D -->|"tomorrow, again"| R

    classDef src fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#1e293b
    classDef agent fill:#ede9fe,stroke:#8b5cf6,stroke-width:2px,color:#3b2a63
    classDef work fill:#dcfce7,stroke:#22c55e,stroke-width:2px,color:#14532d
    classDef log fill:#fef3c7,stroke:#f59e0b,stroke-width:2px,color:#713f12
    classDef quiet fill:#f8fafc,stroke:#cbd5e1,stroke-width:2px,color:#475569
    class S src
    class R agent
    class U work
    class Q log
    class Y log
    class N quiet
    class D src
    linkStyle 0,1,2,3,5 stroke:#8b5cf6,stroke-width:2.5px
    linkStyle 4,6,7 stroke:#94a3b8,stroke-width:1.5px,stroke-dasharray:5 4
```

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
  meaningfully: its date, area, GTD list, or project. A refresh that
  merely rewords an item's detail writes no entry, and wording that is
  unchanged in substance is kept verbatim rather than rewritten. The
  refresh reuses existing wording unless the facts changed, and states
  absolute dates ("by Dec 20") instead of relative countdowns ("in 3
  days") that would force a rewording every day.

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

### Watch it work

![Chat-driven update: one message moves the item and logs the change with its reason](docs/demo.gif)

*One message in chat — the board updates everywhere it needs to, and the
change lands on the item's timeline with its reason attached. That loop
is the product; the board is where you watch it happen.*

Want to click around the board itself? The
**[live board preview](https://lolipopai.github.io/yet-another-gtd-in-muse/)**
is a static build of the same UI with generic demo data, stored only in
your browser — the board without the agent loop, which is the part you
get when you build it with Muse below.

### Chat-driven updates

The board is shared state between you and the agent, so updating it looks
like conversation:

> **You:** The Saturday makeup class moved to next week — there's a
> performance this week.
> **Muse:** Done. Calendar moved to Sat 13:30–15:30 next week, the board
> entry now shows the new date, and the change is logged on the item with
> your reason attached. This Saturday is clear for the performance.

> **You:** I sent the email to the organizer, cc'd my kid.
> **Muse:** Logged. The item is now in Sent with a note recording
> the send; I'll check for a reply on Wednesday and draft the follow-up
> when it lands.

> **You:** What's actually on my plate this week?
> **Muse:** Three things need you: the trip booking decision (refundable
> until Monday), the school reply (waiting on your kid's answer first),
> and the invoice check on Friday. Everything else is waiting on other
> people.

![Muse-Boosted GTD board with an item timeline open](docs/screenshot.png)

*The board preview: items grouped by GTD list, with one item's
timeline open — every change and its reason in a single list.*

### Ask Muse buttons

At the top of the board, next to the tab bar, a global **Ask Muse**
button names the tab currently open — **Ask Muse — GTD lists**,
**Ask Muse — Areas**, or **Ask Muse — Projects**. One tap copies a
ready-to-send prompt naming that tab (and the active tag filter, when
one is set) — `About my Muse Dash — GTD lists tab, I want to chat:` — so
you paste it into chat and finish the sentence, and the conversation
starts with the right context. In the Muse Space build, every item's
detail view has its own **Ask Muse** button doing the same for one
entry: `About my board item "Book dentist appointment", I want to update:`.

## Why an agent + GTD

GTD works when the system is trusted, and it is trusted only while it is
current. The capture-and-review discipline that keeps it current is exactly
the part people drop when life gets busy. An agent that already reads your
calendar and mail can carry that maintenance load: it notices the moved
class, the unanswered email, the deadline creeping up, and keeps the board
honest. You keep the part that should stay human — deciding what matters,
what to drop, and what "done" means. The dashboard becomes the shared
surface where the agent's bookkeeping and your judgment meet.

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

## Use it with Muse

Don't copy a spec by hand — point Muse at this repo. The repo ships a
[`BUILD.md`](BUILD.md) written *for Muse*: it tells your agent to fetch
the reference implementation, reproduce the schema, actions, and UI as a
fullstack Space, seed the board with your real commitments (not demo
data), set up the daily refresh, and verify the build before reporting
done. All you paste into Muse is one line:

> Build me a Muse-Boosted GTD Space from
> https://github.com/lolipopai/yet-another-gtd-in-muse — follow the
> repo's BUILD.md.

Once built, updates are just conversation: "move that to Sent",
"add a note that the vendor replied", "close the trip item — booked".

## Actions API

Everything the UI can do, the agent can do through the same operations:

| Operation        | What it does                                              |
|------------------|-----------------------------------------------------------|
| Get state        | Full board: areas, GTD lists, projects, tags, counts      |
| Create item      | File a new commitment from conversation                   |
| Move item        | Change area, GTD list, or order — with an optional note   |
| Set order        | Arrange items within a GTD list in one call; not logged   |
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

## Features

- **Items** grouped two ways: by **Areas** (Personal, Work, Home, …) and by
  **GTD lists** — Inbox, Doing, Sent, Delayed, Done, Archive.
- **Renameable list labels**: the six lists (Inbox, Doing, Sent, Delayed,
  Done, Archive) are stable keys; their display names are yours to change —
  click the ✎ next to a group header in the GTD view, or
  `PATCH /api/labels/:list`. Renaming touches one config row, never items.
- **GTD lists lead**: the board opens on the GTD view — what needs doing
  first, Areas second, Projects third.
- **Collapsible groups everywhere**: tapping any group's header (chevron,
  name, item count) — GTD list, area, or project — hides or shows its
  items, so a long board folds down to what matters. Groups start
  expanded, except the Done & archived projects section; each toggles on
  its own, and the state is client-side only — nothing is saved.
- **Projects**: outcomes that need multiple actions. Items link to a
  project; the Projects view splits **Ongoing** from **Done & archived**,
  which starts folded away so finished work doesn't compete for
  attention. Its header counts any items still open inside.
- **Tags**: multiple free-form tags per item, with one-click tag filtering.
- **One timeline per item**: every change — created, moved, date changed,
  tags changed, project assigned, done / archived / reopened — is a
  timestamped entry, and each change can carry a note explaining why. A
  pure note is just an entry of its own. Notes are append-only, never
  overwritten, so "what changed and why" is always one list to read.
- **Dates**: items can carry a date; changing it logs a `date_changed`
  entry with the old and new dates.
- **Move controls**: reorder within a list (↑/↓), switch area or GTD list,
  Mark done / Archive / Reopen — each with an optional note that attaches
  to the change.
- **Closed items are permanent**: Done and Archive items leave the open
  counts and are never deleted by the app.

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
  (`{ "ids": [3, 1, 2] }`); writes no timeline entries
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

## License

MIT. Do what you like with it.
