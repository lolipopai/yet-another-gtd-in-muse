#!/usr/bin/env python3
"""Synthetic fixtures (invented data only) for the migration script tests."""
import json, os, sqlite3, sys

SCHEMA = next(os.path.join(d, "schema.sql") for d in (os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."),
                                   os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "muse-src"))
     if os.path.exists(os.path.join(d, "schema.sql")))


def build_muse_db(path, areas, projects, items, wal=True):
    """items: dicts headline, detail, area, list, project, date, tags, timeline[(type, detail, note, ts)]"""
    for ext in ("", "-wal", "-shm"):
        if os.path.exists(path + ext):
            os.remove(path + ext)
    con = sqlite3.connect(path)
    con.executescript(open(SCHEMA).read())
    if not wal:
        con.execute("PRAGMA journal_mode=DELETE")
    for n, a in enumerate(areas, 1):
        con.execute("INSERT INTO areas (name, sort_order) VALUES (?, ?)", (a, n))
    for p in projects:
        con.execute("INSERT INTO projects (name, status, note) VALUES (?, ?, ?)", (p[0], p[1], p[2]))
    aid = {r[1]: r[0] for r in con.execute("SELECT id, name FROM areas")}
    pid = {r[1]: r[0] for r in con.execute("SELECT id, name FROM projects")}
    for it in items:
        cur = con.execute(
            "INSERT INTO items (headline, detail, area_id, gtd_list, project_id, date, sort_order, created_at, updated_at, closed_at)"
            " VALUES (?,?,?,?,?,?,?,?,?,?)",
            (it["headline"], it.get("detail", ""), aid.get(it.get("area")), it.get("list", "inbox"),
             pid.get(it.get("project")), it.get("date"), 0, it.get("created", "2026-01-10 09:00:00"),
             it.get("created", "2026-01-10 09:00:00"), it.get("created") if it.get("list") in ("done", "archive") else None))
        iid = cur.lastrowid
        for t in it.get("tags", []):
            con.execute("INSERT OR IGNORE INTO tags (name) VALUES (?)", (t,))
            tid = con.execute("SELECT id FROM tags WHERE name=?", (t,)).fetchone()[0]
            con.execute("INSERT INTO item_tags (item_id, tag_id) VALUES (?,?)", (iid, tid))
        for (etype, det, note, ts) in it.get("timeline", [("created", "Created", "Source: test", "2026-01-10 09:00:00")]):
            con.execute("INSERT INTO timeline (item_id, entry_type, detail, note, created_at) VALUES (?,?,?,?,?)",
                        (iid, etype, det, note, ts))
    con.commit()
    if not wal:
        con.close()
    return con  # keep open so WAL content stays in -wal
