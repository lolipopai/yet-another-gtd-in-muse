# Muse-Boosted GTD

**Your agent keeps the book. You can read it.**

![Who does what: you talk and decide, your agent keeps the board current, the board shows six GTD lists](docs/readme-overview.png)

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

## Why it works

1. **The agent maintains it, not you.** Capturing, filing, reviewing,
   closing — the upkeep that kills every GTD system — is the agent's job.
   It re-reads your calendar, email, and goals daily. The aim is a board
   that stays true without a weekly review just to trust it again.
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
5. **Explicit now, portable next.** The rules are public and the six
   lists are yours to read and edit. The data still lives inside Muse;
   making it readable by another vendor's agent is next.

## The board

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

## Installation

Don't copy a spec by hand — point Muse at this repo. The repo ships a
[`BUILD.md`](BUILD.md) written *for Muse*: it tells your agent to
fetch the reference implementation, reproduce the schema, actions, and
UI as a fullstack Space, seed the board with your real commitments (not
demo data), set up the daily refresh, and verify the build before
reporting done. All you paste into Muse is one line:

> Build me a Muse-Boosted GTD Space from
> https://github.com/lolipopai/yet-another-gtd-in-muse — follow the
> repo's BUILD.md.

Want to click around first? The
**[live board preview](https://lolipopai.github.io/yet-another-gtd-in-muse/)**
is a static build of the same UI with generic demo data, stored only in
your browser — the board without the agent loop, which is the part you
get when you build it with Muse.

## Usage

Daily use happens in Muse chat; the board is where you watch it.

**Steer in Muse chat.** Updates are plain language: "move that to Sent",
"the dentist moved to next Thursday", "add a note that the vendor
replied", "close the dentist item — booked", "what's actually on my
plate this week?"

**Browse and capture on the board.** The search box matches headline,
detail, tags, Area, and Project; a tag filter is one click; and the
collapsible `+ Add` panel is there when you want to add an item
directly.

**Ask Muse buttons.** Next to the tab bar, a global **Ask Muse** button
names the open tab — **Ask Muse — GTD lists**, **Ask Muse — Areas**, or
**Ask Muse — Projects** — and copies a context-ready prompt, including
any active tag filter. In the Muse Space build, each item's detail view
has its own **Ask Muse** button for one entry. Paste into Muse chat and
finish the sentence.

**Hands-off daily refresh.** Once a day Muse re-reads your calendar,
email, and goals, reconciles changes with reasons logged, and leaves
your placements and closed items untouched.

## Where to run

Muse is the default, and what the rest of this README describes.

| Where | What it runs on | How to start |
| --- | --- | --- |
| **Muse** (default, reference implementation) | Node + SQLite, the code in this repo. It also runs directly on your machine with `npm start` ([quick start](METHOD.md#quick-start)), without the agent loop | Paste the line from [Installation](#installation) into Muse; it builds your Space from [`BUILD.md`](BUILD.md) |
| **Grok Bot + Grok Build** (tested) | Hosted Postgres, private Grok sign-in, and a Grok Bot routine for the daily morning refresh | Give Grok Bot this repo, with [`BUILD.md`](BUILD.md) + [`BUILD-GROK.md`](BUILD-GROK.md); [the prompt is ready to paste](BUILD-GROK.md#1-quickstart-one-prompt) |

Other agents that can build from a spec and run scheduled tasks should be
able to follow the same pattern, but only these two setups have been
tested end to end.

## How it works

![The daily refresh: sources, agent re-reads, reconcile, board](docs/readme-refresh.png)

That is the whole method in two pictures — who does what (top), and how
the board is kept current (above). The rules behind them, the
actions API, and the data model live in **[METHOD.md](METHOD.md)**.

## Go deeper

- **[METHOD.md](METHOD.md)** — how the collaboration flows, the
  worry-free rules, the actions API, features, self-hosting quick
  start, and the data model.
- **[BUILD.md](BUILD.md)** — the build spec your Muse follows.
- **[BUILD-GROK.md](BUILD-GROK.md)** — the changes to that spec for Grok.

## License

MIT. Do what you like with it.
