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
loop is the product; the board is where you watch it happen.*

## The board

Six lists, nothing more:

**Inbox → Doing → Sent → Delayed → Done → Archive**

*Sent* is the one classic GTD misses: handed off, waiting on someone
else, out of your attention until it is due. The board opens on what
needs you today — finished and moot items are closed for you, with the
reason logged, never pushed back as a review queue. Open it, and within
about ten seconds you can say what today needs. Worry-free, or it
isn't working.

![Muse-Boosted GTD board with an item timeline open](docs/screenshot.png)

*Items grouped by GTD list, one item timeline open — every change and
its reason in a single list. No separate notes to reconcile against a
separate history.*

## Use it

Don't copy a spec by hand — point Muse at this repo. The repo ships a
[`BUILD.md`](BUILD.md) written *for Muse*: it tells your agent to
fetch the reference implementation, reproduce the schema, actions, and
UI as a fullstack Space, seed the board with your real commitments (not
demo data), set up the daily refresh, and verify the build before
reporting done. All you paste into Muse is one line:

> Build me a Muse-Boosted GTD Space from
> https://github.com/lolipopai/yet-another-gtd-in-muse — follow the
> repo's BUILD.md.

Once built, updates are just conversation: "move that to Sent",
"add a note that the vendor replied", "close the trip item — booked".

Want to click around first? The
**[live board preview](https://lolipopai.github.io/yet-another-gtd-in-muse/)**
is a static build of the same UI with generic demo data, stored only in
your browser — the board without the agent loop, which is the part you
get when you build it with Muse.

## How it works

![The daily refresh: sources, agent re-reads, reconcile, board](docs/readme-refresh.png)

That is the whole method in two pictures — who does what (top), and how
the board stays current by itself (above). The rules behind them, the
actions API, and the data model live in **[METHOD.md](METHOD.md)**.

## Go deeper

- **[METHOD.md](METHOD.md)** — how the collaboration flows, the
  worry-free rules, the actions API, features, self-hosting quick
  start, and the data model.
- **[BUILD.md](BUILD.md)** — the build spec your Muse follows.

## License

MIT. Do what you like with it.
