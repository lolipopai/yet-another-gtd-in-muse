# Muse-Boosted GTD

**Your agent keeps the book. You can read it.**

![System architecture and trust-boundary diagram: calendar, email threads, and tracked goals pass an evidence boundary, where outside text is treated as evidence and never as commands, into the personal agent's daily refresh and on-demand Q&A, which write to a user-owned six-list GTD board with an append-only audit timeline; you can read, drag, and edit the board directly or steer it by chat](docs/gtd-architecture.png)

GTD works when the system is trusted, and it is trusted only while it is
current. The upkeep — capturing, filing, reviewing, closing — is exactly
the part people drop when life gets busy, and then the list goes stale
and they stop looking at it.

Muse-Boosted GTD splits the labor the way it should be split:
**the agent does the bookkeeping, you do the deciding.** Muse watches
the sources you already live in — calendars, email, tracked goals —
keeps the board reflecting reality, and writes down *why* every change
happened, on the item itself. You steer in plain language and keep the
judgment: what matters, what to drop, what "done" means.

![Chat-driven update: one message moves the item and logs the change with its reason](docs/demo.gif)

*One message in chat — the board updates everywhere it needs to, and
the change lands on the item timeline with its reason attached. That
loop is the product; the board is where you watch it happen. (Staged on
the real board with demo data; the chat bubble and green highlight are
added.)*

## Installation 🚀

Paste this into Muse 👇

> Build me a Muse-Boosted GTD Space from
> https://github.com/lolipopai/yet-another-gtd-in-muse — follow the
> repo's BUILD.md.

The board lives in a **Muse Space** — a small live app inside Muse, no separate install. When Muse finishes building it, the board appears in your sidebar (and in your Library) — and it comes pre-filled: 🪄 Muse seeds it with your existing commitments from the calendar, email threads waiting on a reply, and tracked goals it already has access to, triaged into the six lists. Your real items, classified, not demo data. Daily use still happens in chat, and the board is where you watch it.

![Schematic: the GTD board in Muse's sidebar, opening into the live Space](docs/readme-space.png)

*Schematic, not a screenshot.*

Want to click around first? [Live board preview](https://lolipopai.github.io/yet-another-gtd-in-muse/) — the board UI with demo data, no agent loop and no per-item Ask Muse (that button is in the Muse Space build).

## Four ways to use it 🎛️

| Mode | How |
|---|---|
| 🖱️ **In the Space** | Operate the board directly: move, check off, search, + Add, open an item timeline |
| 💬 **Ask Muse button** | Tap it, paste into chat, finish the sentence — the prompt already names the exact item and its state |
| 🗣️ **Just say it in chat** | "Close the dentist item — booked." Muse finds the item by name and asks if it is ambiguous; fastest when the name is unique |
| 🔄 **Background refresh** | Install sets up a daily scheduled job in Muse that reconciles calendar, email, and goals against the board, logging every change with its reason; the Space itself just stores and shows the board |

## The board 📋

Six lists, nothing more:

**Inbox → Doing → Sent (Waiting For) → Delayed → Done → Archive**

The board opens on what needs you today — finished items are closed for
you, with the reason logged, never pushed back as a review queue. Open
it, and within about ten seconds you can say what today needs.
Worry-free, or it isn't working.

![Muse-Boosted GTD board with an item timeline open](docs/screenshot.png)

*Items grouped by GTD list, one item timeline open — every change and
its reason in a single list. No separate notes to reconcile against a
separate history.*

## Features ✨

| Function | What you get |
|---|---|
| 🗂️ Six GTD lists | Inbox → Doing → Sent (Waiting For) → Delayed → Done → Archive; display names renameable |
| 🔄 Daily auto refresh | Muse re-reads calendar, email, and goals, reconciles the board, logs every change with its reason |
| 🕘 Item timeline | Every change on the item itself, append-only — ask "why is this here?" and get an answer |
| 🔍 Search + tag filter | One box matches headline, detail, tags, Area, and Project; one-click tag filtering |
| ➕ Collapsible + Add | Add an item directly on the board; drafts survive folding, duplicates are blocked |
| 💬 Ask Muse buttons | Global per-tab button copies a context-ready prompt into chat; per-item button in the Muse Space build |
| 📂 Foldable groups | GTD lists, Areas, and Projects fold down; Done projects start folded away |
| 🧭 Areas + Projects views | Same items grouped by life area or by multi-action project; Projects split Ongoing from Done & archived |
| 📅 Dates + move controls | Items carry dates; reorder, switch list/area, Mark done / Archive / Reopen on the board, each change logged |
| 🗣️ Plain-language steering | In Muse chat: "Move that to Sent", "close the dentist item — booked", "what's actually on my plate this week?" — no forms, no manual sorting |

![Sequence diagram with four lifelines, sources, personal agent, GTD board and timeline, and you, across three phases: the daily background refresh reads sources and reconciles the board, you drag an item yourself, and the next refresh sees your placement and does not move it](docs/gtd-sequence.png)

*Refresh, override, and conflict resolution: Muse re-reads your sources
and reconciles the board, logging every change with its reason; when you
move an item yourself, the next refresh respects your placement. The rules, actions API, and data
model live in [METHOD.md](METHOD.md).*

## Why it works 💡

1. **The agent maintains it, not you.** An agent that already reads your
   calendar and mail can carry the capture-and-review load: it notices
   the moved appointment, the unanswered email, the deadline creeping up,
   and keeps the board honest. The aim is a board that stays true without
   a weekly review just to trust it again.
2. **Worry-free by design.** Finished items are closed for you, with the
   reason logged. A passed date alone never closes an item: if something
   can still be done, the agent raises it with you; if the event is
   simply over, it is archived with the reason. The goal is that only a
   handful of real decisions wait for you — needs-you is a budget to
   stay under, not a headline number.
3. **You steer in plain language.** "Move that to Sent", "close the
   dentist item — booked". No forms, no manual sorting, no dragging
   cards. The agent places new and woken items by due date and
   importance and leaves your existing order alone; you only judge.
4. **Nothing is lost, everything is auditable.** Two rules are in the
   code: nothing can be deleted, and a refresh cannot reopen what is
   closed. The rest — including "your placements win" — are instructions
   the agent follows. Every change lands on the item's timeline with its
   reason, so you can ask "why is this here?" and get an answer.
5. **Explicit, and yours.** The rules are public and the six lists are
   yours to read and edit. The data lives inside Muse — that is the
   scope of this project.

The board is the shared surface where the agent's bookkeeping and your
judgment meet.

## Where to run 🖥️

Muse is the default, and what the rest of this README describes.

| Where | What it runs on | How to start |
| --- | --- | --- |
| **Muse** (default, reference implementation) | Node + SQLite, the code in this repo. It also runs directly on your machine with `npm start` ([quick start](METHOD.md#quick-start)), without the agent loop | Paste the line from [Installation](#installation-) into Muse; it builds your Space from [`BUILD.md`](BUILD.md) |
| **Grok Bot + Grok Build** (tested) | Hosted Postgres, private Grok sign-in, and a Grok Bot routine for the daily morning refresh | Give Grok Bot this repo, with [`BUILD.md`](BUILD.md) + [`BUILD-GROK.md`](BUILD-GROK.md); [the prompt is ready to paste](BUILD-GROK.md#1-quickstart-one-prompt) |

Other agents that can build from a spec and run scheduled tasks should be
able to follow the same pattern, but only these two setups have been
tested end to end.

## Go deeper 📚

- **[METHOD.md](METHOD.md)** — how the collaboration flows, the
  worry-free rules, the actions API, self-hosting quick
  start, and the data model.
- **[BUILD.md](BUILD.md)** — the build spec your Muse follows.
- **[BUILD-GROK.md](BUILD-GROK.md)** — the changes to that spec for Grok.

## License ⚖️

MIT. Do what you like with it.
