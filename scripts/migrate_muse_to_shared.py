#!/usr/bin/env python3
"""Migrate a Muse Dash GTD board (built from BUILD.md, SQLite) into the shared
GTD backend (Phase A: a Grok Build board at https://<your-app>.apps.grok.bot, Phase B: any backend that
speaks the same /api contract).

Pure Python 3 standard library.

  Dry run (default, read-only GETs against the target):
    python3 migrate_muse_to_shared.py --source muse.db --target-url https://<your-app>.apps.grok.bot
    python3 migrate_muse_to_shared.py --source muse-export.json --target-url https://<your-app>.apps.grok.bot --dry-run

  Apply (writes; only after the owner approves the dry-run report):
    python3 migrate_muse_to_shared.py --source muse.db --target-url https://<your-app>.apps.grok.bot --apply \
        --approve-report dry-run-report.json [--resolve 5=target] [--resolve 9=muse]

The API key is read from the environment variable named by --token-env
(default GTD_BOARD_API_KEY) and is never printed or written to disk.
"""
import argparse
import datetime as dt
import difflib
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request

DEFAULT_TARGET = None  # no default: pass --target-url https://<your-app>.apps.grok.bot
DEFAULT_TOKEN_ENV = "GTD_BOARD_API_KEY"
TOKEN_HEADER = "x-cursor-app-token"
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_REPORT = os.path.join(HERE, "dry-run-report.json")

GTD_LISTS = ["inbox", "doing", "sent", "delayed", "done", "archive"]
LEGACY_LISTS = {"next": "doing", "waiting": "sent", "someday": "delayed"}
CLOSED = {"done", "archive"}
ACTIONS = ["CREATE", "SKIP_IDENTICAL", "UPDATE_SAFE", "CONFLICT_REVIEW"]
# Fields compared between a Muse item and its target counterpart.
COMPARE_FIELDS = ["headline", "detail", "gtd_list", "date", "area", "project", "tags"]


class MigrationError(Exception):
    pass


# ----------------------------------------------------------------- helpers
def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def stamp():
    return now_utc().strftime("%Y%m%dT%H%M%SZ")


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def normalize_text(s):
    """Same idea as db.js normalizeText: case/whitespace/punctuation-insensitive."""
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    s = re.sub(r"[^\w\s$€£¥%+-]|_", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_name(s):
    return normalize_text(s)


def norm_list(v):
    v = (v or "inbox").strip().lower()
    return LEGACY_LISTS.get(v, v)


def norm_tag(t):
    return str(t or "").strip().lower()


def canon_ts(v):
    """Return a comparable UTC ISO string for 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO-8601."""
    if not v:
        return None
    s = str(v).strip()
    try:
        if "T" in s:
            d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
            if d.tzinfo is None:
                d = d.replace(tzinfo=dt.timezone.utc)
        else:
            d = dt.datetime.strptime(s[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc)
        return d.astimezone(dt.timezone.utc).isoformat()
    except ValueError:
        return s


def tags_of(item):
    out = []
    for t in item.get("tags") or []:
        name = t.get("name") if isinstance(t, dict) else t
        n = norm_tag(name)
        if n and n not in out:
            out.append(n)
    return sorted(out)


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


# ----------------------------------------------------------------- source
def _rows(con, table):
    try:
        cur = con.execute(f"SELECT * FROM {table}")
    except sqlite3.OperationalError:
        return None
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def load_sqlite_source(path):
    """Open the Muse DB read-only. Copies it (+ -wal/-shm) to a temp dir first so
    the original file is never touched, while WAL content is still visible."""
    tmpdir = tempfile.mkdtemp(prefix="muse-source-")
    base = os.path.join(tmpdir, "muse.db")
    shutil.copy2(path, base)
    for ext in ("-wal", "-shm"):
        if os.path.exists(path + ext):
            shutil.copy2(path + ext, base + ext)
    con = sqlite3.connect(base)
    try:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "items" not in tables:
            raise MigrationError(f"{path}: no 'items' table; not a Muse BUILD.md database")
        data = {t: (_rows(con, t) or []) for t in
                ["areas", "projects", "items", "tags", "item_tags", "timeline", "config"]}
        legacy = {"history": _rows(con, "history"), "items_note": any("note" in i for i in data["items"])}
    finally:
        con.close()
        shutil.rmtree(tmpdir, ignore_errors=True)
    model = model_from_tables(data, legacy)
    model["source_format"] = "sqlite"
    return model


def model_from_tables(data, legacy=None):
    areas = [{"id": a.get("id"), "name": a.get("name"), "sort_order": a.get("sort_order", 0)}
             for a in data.get("areas") or []]
    projects = [{"id": p.get("id"), "name": p.get("name"), "status": p.get("status", "active"),
                 "note": p.get("note", "") or "", "created_at": p.get("created_at")}
                for p in data.get("projects") or []]
    tagname = {t.get("id"): t.get("name") for t in data.get("tags") or []}
    item_tags = {}
    for r in data.get("item_tags") or []:
        item_tags.setdefault(r.get("item_id"), []).append(tagname.get(r.get("tag_id")))
    timelines = {}
    for e in data.get("timeline") or []:
        timelines.setdefault(e.get("item_id"), []).append(dict(e))
    # Pre-timeline Muse databases: history table + items.note column.
    if legacy and legacy.get("history"):
        for h in legacy["history"]:
            timelines.setdefault(h.get("item_id"), []).append({
                "id": h.get("id"), "item_id": h.get("item_id"),
                "entry_type": h.get("event_type") or "edited", "detail": h.get("detail") or "",
                "note": "", "created_at": h.get("created_at")})
    items = []
    for i in data.get("items") or []:
        it = dict(i)
        if "tags" not in it or it.get("tags") is None:
            it["tags"] = [t for t in item_tags.get(i.get("id"), []) if t]
        if legacy and legacy.get("items_note") and (i.get("note") or "").strip():
            timelines.setdefault(i.get("id"), []).append({
                "item_id": i.get("id"), "entry_type": "note", "detail": "",
                "note": i.get("note"), "created_at": i.get("updated_at")})
        items.append(it)
    labels = {}
    for c in data.get("config") or []:
        k = str(c.get("key", ""))
        if k.startswith("label:"):
            labels[k[6:]] = c.get("value")
    return {"areas": areas, "projects": projects, "items": items,
            "timelines": {str(k): v for k, v in timelines.items()}, "labels": labels,
            "legacy": bool(legacy and (legacy.get("history") or legacy.get("items_note")))}


def load_json_source(path):
    with open(path, encoding="utf-8") as f:
        raw = json.load(f)
    timelines = {}
    if isinstance(raw, list):
        raw = {"items": raw}
    if not isinstance(raw, dict):
        raise MigrationError("JSON export must be an object or a list of items")
    for key in ("tables", "board", "state", "data"):
        if key in raw and isinstance(raw[key], dict) and "items" in raw[key]:
            outer = {k: v for k, v in raw.items() if k != key}
            raw = dict(raw[key])
            for k, v in outer.items():
                raw.setdefault(k, v)
            break
    if "items" not in raw:
        raise MigrationError("JSON export has no 'items'")
    fmt = "json"
    if "item_tags" in raw or ("timeline" in raw and isinstance(raw["timeline"], list)):
        # Table dump: same shape as the SQLite tables.
        model = model_from_tables(raw, {"history": raw.get("history"),
                                        "items_note": any("note" in i for i in raw["items"] if isinstance(i, dict))})
        fmt = "json-table-dump"
    else:
        areas = raw.get("areas") or []
        areas = [{"id": a.get("id"), "name": a.get("name"), "sort_order": a.get("sort_order", n)}
                 if isinstance(a, dict) else {"id": None, "name": a, "sort_order": n}
                 for n, a in enumerate(areas, 1)]
        projects = raw.get("projects") or []
        projects = [{"id": p.get("id"), "name": p.get("name"), "status": p.get("status", "active"),
                     "note": p.get("note", "") or "", "created_at": p.get("created_at")}
                    if isinstance(p, dict) else {"id": None, "name": p, "status": "active", "note": ""}
                    for p in projects]
        items = [dict(i) for i in raw["items"]]
        tl = raw.get("timelines") or raw.get("timeline") or {}
        if isinstance(tl, list):
            for e in tl:
                timelines.setdefault(str(e.get("item_id")), []).append(e)
        elif isinstance(tl, dict):
            timelines = {str(k): v for k, v in tl.items()}
        for it in items:
            if "timeline" in it and isinstance(it["timeline"], list):
                timelines.setdefault(str(it.get("id")), it["timeline"])
        labels = raw.get("labels") or {}
        model = {"areas": areas, "projects": projects, "items": items,
                 "timelines": timelines, "labels": labels, "legacy": False}
    model["source_format"] = fmt
    return model


def load_source(path):
    if not os.path.exists(path):
        raise MigrationError(f"source not found: {path}")
    with open(path, "rb") as f:
        magic = f.read(16)
    model = load_sqlite_source(path) if magic.startswith(b"SQLite format 3") else load_json_source(path)
    normalize_model(model)
    model["source_path"] = os.path.abspath(path)
    model["source_sha256"] = sha256_file(path)
    return model


def normalize_model(m):
    area_by_id = {a["id"]: a["name"] for a in m["areas"] if a.get("id") is not None}
    proj_by_id = {p["id"]: p["name"] for p in m["projects"] if p.get("id") is not None}
    for n, it in enumerate(m["items"], 1):
        if it.get("id") is None:
            it["id"] = f"json-{n}"
        if "gtd_list" not in it and "list" in it:
            it["gtd_list"] = it["list"]
        it["gtd_list_raw"] = it.get("gtd_list")
        it["gtd_list"] = norm_list(it.get("gtd_list"))
        if it.get("area") is None and it.get("area_id") is not None:
            it["area"] = area_by_id.get(it["area_id"])
        if isinstance(it.get("area"), dict):
            it["area"] = it["area"].get("name")
        if it.get("project") is None and it.get("project_id") is not None:
            it["project"] = proj_by_id.get(it["project_id"])
        if isinstance(it.get("project"), dict):
            it["project"] = it["project"].get("name")
        it["tags"] = tags_of(it)
        it["detail"] = it.get("detail") or ""
        it["date"] = it.get("date") or None
        it["headline"] = (it.get("headline") or "").strip()
    for k, v in m["timelines"].items():
        v.sort(key=lambda e: (canon_ts(e.get("created_at")) or "", e.get("id") or 0))


# ----------------------------------------------------------------- target
class Target:
    def __init__(self, base_url, token_env, allow_writes=False, log=None):
        self.base = base_url.rstrip("/")
        self.token_env = token_env
        self.allow_writes = allow_writes
        self.log = log or (lambda *a: None)
        self.requests = []

    def _token(self):
        tok = os.environ.get(self.token_env)
        if not tok:
            raise MigrationError(f"environment variable {self.token_env} is not set")
        return tok

    def request(self, method, path, body=None):
        method = method.upper()
        if method != "GET" and not self.allow_writes:
            raise MigrationError(f"refusing {method} {path}: writes are only allowed with --apply")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header(TOKEN_HEADER, self._token())
        req.add_header("accept", "application/json")
        if data is not None:
            req.add_header("content-type", "application/json")

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            with opener.open(req, timeout=30) as r:
                status, ctype, text = r.status, r.headers.get("content-type", ""), r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            status, ctype, text = e.code, e.headers.get("content-type", ""), e.read().decode("utf-8", "replace")
        self.requests.append({"method": method, "path": path, "status": status})
        if status != 200 or "json" not in ctype:
            # A refused key looks like a 200 HTML sign-in page (BUILD-GROK.md §3).
            raise MigrationError(f"{method} {path} failed: HTTP {status}, content-type {ctype or '-'}")
        return json.loads(text) if text else None

    def get(self, path):
        return self.request("GET", path)

    def snapshot(self, with_timelines=True):
        state = self.get("/api/state")
        tls = {}
        if with_timelines:
            for it in state.get("items", []):
                tls[str(it["id"])] = self.get(f"/api/items/{it['id']}/timeline")
        return {"fetched_at": now_utc().isoformat(), "base_url": self.base, "state": state, "timelines": tls}


def snapshot_fingerprint(snap):
    s = snap["state"]
    blob = json.dumps({"areas": s.get("areas"), "projects": s.get("projects"), "items": s.get("items"),
                       "tags": s.get("tags"), "labels": s.get("labels"), "timelines": snap.get("timelines")},
                      sort_keys=True, ensure_ascii=False)
    return sha256_bytes(blob.encode())


def target_view(snap):
    s = snap["state"]
    area_by_id = {a["id"]: a["name"] for a in s.get("areas", [])}
    proj_by_id = {p["id"]: p["name"] for p in s.get("projects", [])}
    items = []
    for i in s.get("items", []):
        it = dict(i)
        it["area"] = area_by_id.get(i.get("area_id"))
        it["project"] = proj_by_id.get(i.get("project_id"))
        it["tags"] = tags_of(i)
        it["gtd_list"] = norm_list(i.get("gtd_list"))
        it["detail"] = i.get("detail") or ""
        it["date"] = i.get("date") or None
        items.append(it)
    return {"areas": s.get("areas", []), "projects": s.get("projects", []), "items": items,
            "tags": s.get("tags", []), "labels": s.get("labels", {}), "counts": s.get("counts", {}),
            "timelines": snap.get("timelines", {})}


# ----------------------------------------------------------------- matching
def match_items(src_items, tgt_items, fuzzy=0.88):
    """Return {src_id: (tgt_item, how)} and ambiguous notes."""
    matches, ambiguous = {}, {}
    used = set()
    tgt_exact = {}
    for t in tgt_items:
        tgt_exact.setdefault(t["headline"].strip(), []).append(t)
    # pass 1: exact headline
    for s in src_items:
        c = [t for t in tgt_exact.get(s["headline"], []) if t["id"] not in used]
        if len(c) == 1:
            matches[s["id"]] = (c[0], "exact headline")
            used.add(c[0]["id"])
        elif len(c) > 1:
            ambiguous[s["id"]] = [t["id"] for t in c]
    # pass 2: normalized headline
    tgt_norm = {}
    for t in tgt_items:
        tgt_norm.setdefault(normalize_text(t["headline"]), []).append(t)
    for s in src_items:
        if s["id"] in matches or s["id"] in ambiguous:
            continue
        c = [t for t in tgt_norm.get(normalize_text(s["headline"]), []) if t["id"] not in used]
        if len(c) == 1:
            matches[s["id"]] = (c[0], "normalized headline")
            used.add(c[0]["id"])
        elif len(c) > 1:
            ambiguous[s["id"]] = [t["id"] for t in c]
    # pass 3: fuzzy headline
    for s in src_items:
        if s["id"] in matches or s["id"] in ambiguous:
            continue
        best, score = None, 0.0
        ns = normalize_text(s["headline"])
        for t in tgt_items:
            if t["id"] in used:
                continue
            r = difflib.SequenceMatcher(None, ns, normalize_text(t["headline"])).ratio()
            if r > score:
                best, score = t, r
        if best is not None and score >= fuzzy:
            matches[s["id"]] = (best, f"fuzzy headline ({score:.2f})")
            used.add(best["id"])
    return matches, ambiguous


def field_diff(s, t):
    diffs = {}
    for f in COMPARE_FIELDS:
        a, b = s.get(f), t.get(f)
        if f in ("detail", "headline"):
            same = normalize_text(a) == normalize_text(b)
        elif f in ("area", "project"):
            same = norm_name(a) == norm_name(b)
        else:
            same = a == b
        if not same:
            diffs[f] = {"muse": a, "target": b}
    return diffs


def detail_relation(a, b):
    na, nb = normalize_text(a), normalize_text(b)
    if na == nb:
        return "same"
    if not na:
        return "muse_empty"
    if not nb:
        return "target_empty"
    if na in nb:
        return "muse_subset"
    if nb in na:
        return "target_subset"
    return "different"


def notes_of(entries):
    out = []
    for e in entries or []:
        n = (e.get("note") or "").strip()
        if n:
            out.append({"created_at": e.get("created_at"), "entry_type": e.get("entry_type"),
                        "detail": e.get("detail") or "", "note": n})
    return out


def reconcile(src, tgt, fuzzy=0.88):
    s_items, t_items = src["items"], tgt["items"]
    matches, ambiguous = match_items(s_items, t_items, fuzzy)
    results = []
    for s in s_items:
        s_tl = src["timelines"].get(str(s["id"]), [])
        rec = {"muse_id": s["id"], "headline": s["headline"],
               "muse": {f: s.get(f) for f in ["gtd_list", "date", "area", "project", "tags", "detail",
                                             "updated_at", "closed_at"]},
               "muse_timeline_entries": len(s_tl), "muse_notes": notes_of(s_tl)}
        if s["gtd_list"] not in GTD_LISTS:
            rec.update(action="CONFLICT_REVIEW", reasons=[f"unknown gtd_list '{s.get('gtd_list_raw')}'"], diff={})
            results.append(rec)
            continue
        if s["id"] in ambiguous:
            rec.update(action="CONFLICT_REVIEW", target_candidates=ambiguous[s["id"]],
                       reasons=["headline matches several target items; pick one manually"], diff={})
            results.append(rec)
            continue
        if s["id"] not in matches:
            rec.update(action="CREATE", reasons=["no target item with this headline"], diff={})
            results.append(rec)
            continue
        t, how = matches[s["id"]]
        t_tl = tgt["timelines"].get(str(t["id"]), [])
        t_notes = notes_of(t_tl)
        t_note_texts = {normalize_text(n["note"]) for n in t_notes}
        muse_only_notes = [n for n in rec["muse_notes"] if normalize_text(n["note"]) not in t_note_texts]
        diffs = field_diff(s, t)
        rec.update(target_id=t["id"], match=how,
                   target={f: t.get(f) for f in ["headline", "gtd_list", "date", "area", "project", "tags",
                                                "detail", "updated_at", "closed_at"]},
                   target_updated_at=t.get("updated_at"),
                   target_notes=t_notes, muse_only_notes=muse_only_notes, diff=diffs)
        reasons, conflicts, additive = [], [], []
        fuzzy_match = how.startswith("fuzzy")
        if fuzzy_match:
            conflicts.append(f"matched only by similar headline (target #{t['id']}: \"{t['headline']}\")")
        sl, tl_ = s["gtd_list"], t["gtd_list"]
        if sl != tl_:
            if sl in CLOSED and tl_ not in CLOSED:
                conflicts.append(f"list differs: Muse '{sl}' (closed) vs target '{tl_}' (open) — closed on Muse, still open on target")
            elif tl_ in CLOSED and sl not in CLOSED:
                conflicts.append(f"list differs: Muse '{sl}' (open) vs target '{tl_}' (closed) — closed on target, still open on Muse")
            else:
                conflicts.append(f"list differs: Muse '{sl}' vs target '{tl_}'")
        if "date" in diffs:
            if s["date"] and t["date"]:
                conflicts.append(f"date differs: Muse {s['date']} vs target {t['date']}")
            elif s["date"] and not t["date"]:
                additive.append(f"date only on Muse: {s['date']}")
            else:
                reasons.append(f"date only on target ({t['date']}); kept")
        if "detail" in diffs:
            rel = detail_relation(s["detail"], t["detail"])
            if rel == "target_empty":
                additive.append("detail only on Muse")
            elif rel == "target_subset":
                additive.append("Muse detail extends target detail")
            elif rel in ("muse_empty", "muse_subset"):
                reasons.append("target detail is richer; kept")
            elif rel == "different":
                conflicts.append("detail text differs on both sides")
        for f in ("area", "project"):
            if f in diffs:
                if s.get(f) and t.get(f):
                    conflicts.append(f"{f} differs: Muse '{s[f]}' vs target '{t[f]}'")
                elif s.get(f):
                    additive.append(f"{f} only on Muse: '{s[f]}'")
                else:
                    reasons.append(f"{f} only on target ('{t[f]}'); kept")
        if "headline" in diffs and not fuzzy_match:
            reasons.append("headline wording differs only in case/punctuation; target kept")
        muse_tags, tgt_tags = set(s["tags"]), set(t["tags"])
        if muse_tags - tgt_tags:
            additive.append("tags only on Muse: " + ", ".join(sorted(muse_tags - tgt_tags)))
        if tgt_tags - muse_tags:
            reasons.append("tags only on target (kept): " + ", ".join(sorted(tgt_tags - muse_tags)))
        if muse_only_notes:
            additive.append(f"{len(muse_only_notes)} timeline note(s) only on Muse")
        if conflicts:
            action = "CONFLICT_REVIEW"
        elif additive:
            action = "UPDATE_SAFE"
        else:
            action = "SKIP_IDENTICAL"
            if not reasons:
                reasons.append("same list, date, area, project, detail, tags; no new Muse notes")
        rec.update(action=action, reasons=conflicts + additive + reasons)
        results.append(rec)
    return results, matches


def map_named(src_list, tgt_list, kind, referenced):
    tgt_by = {}
    for t in tgt_list:
        tgt_by.setdefault(norm_name(t["name"]), []).append(t)
    out = []
    for s in src_list:
        c = tgt_by.get(norm_name(s["name"]), [])
        row = {"muse_id": s.get("id"), "name": s["name"], "referenced_by_items": referenced.get(norm_name(s["name"]), 0)}
        if len(c) == 1:
            row.update(action="MAP", target_id=c[0]["id"], target_name=c[0]["name"])
            if kind == "project":
                row["muse_status"], row["target_status"] = s.get("status"), c[0].get("status")
                if (s.get("status") or "active") != (c[0].get("status") or "active"):
                    row["status_note"] = "project status differs; review"
        elif len(c) > 1:
            row.update(action="AMBIGUOUS", target_ids=[x["id"] for x in c])
        else:
            row.update(action="CREATE" if row["referenced_by_items"] or kind == "area" else "CREATE_UNUSED")
            if kind == "project":
                row["muse_status"] = s.get("status")
        out.append(row)
    tgt_names = {norm_name(t["name"]) for t in tgt_list}
    target_only = [{"target_id": t["id"], "name": t["name"]} for t in tgt_list
                   if norm_name(t["name"]) not in {norm_name(s["name"]) for s in src_list}]
    return out, target_only


# ----------------------------------------------------------------- report
def build_report(args, src, snap, mode):
    tgt = target_view(snap)
    results, matches = reconcile(src, tgt, args.fuzzy)
    ref_area, ref_proj = {}, {}
    for s in src["items"]:
        if s.get("area"):
            ref_area[norm_name(s["area"])] = ref_area.get(norm_name(s["area"]), 0) + 1
        if s.get("project"):
            ref_proj[norm_name(s["project"])] = ref_proj.get(norm_name(s["project"]), 0) + 1
    areas, areas_target_only = map_named(src["areas"], tgt["areas"], "area", ref_area)
    projects, projects_target_only = map_named(src["projects"], tgt["projects"], "project", ref_proj)
    known_areas = {norm_name(a["name"]) for a in src["areas"]}
    for s in src["items"]:  # areas referenced by items but missing from the areas table
        if s.get("area") and norm_name(s["area"]) not in known_areas:
            known_areas.add(norm_name(s["area"]))
            extra, _ = map_named([{"id": None, "name": s["area"]}], tgt["areas"], "area", ref_area)
            areas.extend(extra)
    tgt_tags = {norm_tag(t["name"]) for t in tgt["tags"]}
    src_tags = sorted({tg for s in src["items"] for tg in s["tags"]})
    matched_t = {r["target_id"] for r in results if "target_id" in r}
    counts = {a: sum(1 for r in results if r["action"] == a) for a in ACTIONS}
    by_list = {}
    for s in src["items"]:
        by_list[s["gtd_list"]] = by_list.get(s["gtd_list"], 0) + 1
    report = {
        "generated_at": now_utc().isoformat(),
        "mode": mode,
        "source": {"path": src["source_path"], "format": src["source_format"], "sha256": src["source_sha256"],
                   "legacy_schema": src.get("legacy", False),
                   "counts": {"areas": len(src["areas"]), "projects": len(src["projects"]),
                              "items": len(src["items"]), "items_by_list": by_list,
                              "timeline_entries": sum(len(v) for v in src["timelines"].values())}},
        "target": {"url": args.target_url, "fingerprint": snapshot_fingerprint(snap),
                   "counts": {"areas": len(tgt["areas"]), "projects": len(tgt["projects"]),
                              "items": len(tgt["items"]), "tags": len(tgt["tags"]), **tgt["counts"]},
                   "contract_features": {
                       "actor_field": any("actor" in i for i in tgt["items"]),
                       "export_endpoint": None}},
        "summary": {"muse_items": len(src["items"]), **counts,
                    "target_only_items": len([t for t in tgt["items"] if t["id"] not in matched_t])},
        "areas": {"mapping": areas, "target_only": areas_target_only},
        "projects": {"mapping": projects, "target_only": projects_target_only},
        "tags": {"muse": src_tags, "new_on_target": [t for t in src_tags if t not in tgt_tags]},
        "labels": {"muse": src.get("labels", {}), "target": tgt["labels"],
                   "differ": {k: {"muse": v, "target": tgt["labels"].get(k)}
                              for k, v in (src.get("labels") or {}).items() if tgt["labels"].get(k) != v}},
        "items": results,
        "target_only_items": [{"target_id": t["id"], "headline": t["headline"], "gtd_list": t["gtd_list"]}
                              for t in tgt["items"] if t["id"] not in matched_t],
        "apply_plan": plan_from_results(results, areas, projects),
    }
    return report


def plan_from_results(results, areas, projects):
    plan = []
    for a in areas:
        if a["action"].startswith("CREATE"):
            plan.append({"op": "POST /api/areas", "name": a["name"]})
    for p in projects:
        if p["action"].startswith("CREATE"):
            plan.append({"op": "POST /api/projects", "name": p["name"]})
    for r in results:
        if r["action"] == "CREATE":
            plan.append({"op": "POST /api/items", "muse_id": r["muse_id"], "headline": r["headline"]})
        elif r["action"] == "UPDATE_SAFE":
            plan.append({"op": f"PATCH /api/items/{r['target_id']} (+tags/notes)", "muse_id": r["muse_id"],
                         "headline": r["headline"], "changes": r["reasons"]})
        elif r["action"] == "CONFLICT_REVIEW":
            plan.append({"op": "HOLD (needs --resolve)", "muse_id": r["muse_id"], "headline": r["headline"],
                         "reasons": r["reasons"]})
    return plan


def short(v, n=60):
    s = "" if v is None else (", ".join(v) if isinstance(v, list) else str(v))
    s = s.replace("\n", " ")
    return s if len(s) <= n else s[: n - 1] + "…"


def print_summary(rep):
    s, t = rep["source"], rep["target"]
    print(f"GTD migration {'DRY RUN (read-only)' if rep['mode'] == 'dry-run' else rep['mode'].upper()}")
    print(f"  source : {s['path']}  [{s['format']}]  areas={s['counts']['areas']} projects={s['counts']['projects']} "
          f"items={s['counts']['items']} timeline={s['counts']['timeline_entries']}")
    print(f"  target : {t['url']}  areas={t['counts']['areas']} projects={t['counts']['projects']} "
          f"items={t['counts']['items']} tags={t['counts']['tags']}")
    print()
    print("Areas:    " + "; ".join(f"{a['name']} -> {a['action']}" + (f" #{a['target_id']}" if a.get("target_id") else "")
                                   for a in rep["areas"]["mapping"]))
    print("Projects: " + "; ".join(f"{p['name']} -> {p['action']}" + (f" #{p['target_id']}" if p.get("target_id") else "")
                                   for p in rep["projects"]["mapping"]))
    if rep["tags"]["new_on_target"]:
        print("New tags: " + ", ".join(rep["tags"]["new_on_target"]))
    print()
    hdr = f"{'Muse#':<6} {'Action':<14} {'Target#':<8} {'Headline':<52} Reason"
    print(hdr)
    print("-" * len(hdr))
    for r in rep["items"]:
        print(f"{str(r['muse_id']):<6} {r['action']:<14} {('#' + str(r['target_id'])) if r.get('target_id') else '-':<8} "
              f"{short(r['headline'], 52):<52} {short('; '.join(r['reasons']), 110)}")
        for f, d in (r.get("diff") or {}).items():
            print(f"{'':<6} {'':<14} {'':<8}   · {f}: muse={short(d['muse'], 70)!r} | target={short(d['target'], 70)!r}")
        for n in r.get("muse_only_notes") or []:
            print(f"{'':<6} {'':<14} {'':<8}   · muse-only note ({n['created_at']}): {short(n['note'], 90)}")
    sm = rep["summary"]
    print()
    print("Summary: " + "  ".join(f"{a}={sm[a]}" for a in ACTIONS)
          + f"  | muse items={sm['muse_items']}  target-only items={sm['target_only_items']}")
    if rep["mode"] == "dry-run":
        print("No writes were made to the target.")


# ----------------------------------------------------------------- apply
def parse_resolutions(vals):
    out = {}
    for v in vals or []:
        m = re.match(r"^(.+?)=(target|muse|both|skip)$", v.strip())
        if not m:
            raise MigrationError(f"bad --resolve '{v}', want MUSE_ID=target|muse|both|skip")
        out[m.group(1)] = m.group(2)
    return out


def apply_plan(args, src, target, rep, resolutions, logf):
    def log(msg):
        line = f"{now_utc().isoformat()} {msg}"
        logf.write(line + "\n")
        logf.flush()
        print(line)

    tgt = target_view(target.snapshot(with_timelines=False))
    area_id = {norm_name(a["name"]): a["id"] for a in tgt["areas"]}
    proj_id = {norm_name(p["name"]): p["id"] for p in tgt["projects"]}
    src_by_id = {str(s["id"]): s for s in src["items"]}
    stats = {"areas_created": 0, "projects_created": 0, "items_created": 0, "items_updated": 0,
             "notes_added": 0, "tags_added": 0, "held": 0, "skipped": 0, "errors": 0}

    for a in rep["areas"]["mapping"]:
        if a["action"].startswith("CREATE") and norm_name(a["name"]) not in area_id:
            r = target.request("POST", "/api/areas", {"name": a["name"]})
            area_id[norm_name(a["name"])] = r["id"]
            stats["areas_created"] += 1
            log(f"created area '{a['name']}' -> #{r['id']}")
    for p in rep["projects"]["mapping"]:
        if p["action"].startswith("CREATE") and norm_name(p["name"]) not in proj_id:
            body = {"name": p["name"]}
            r = target.request("POST", "/api/projects", body)
            proj_id[norm_name(p["name"])] = r["id"]
            if p.get("muse_status") and p["muse_status"] != "active":
                target.request("PATCH", f"/api/projects/{r['id']}", {"status": p["muse_status"]})
            stats["projects_created"] += 1
            log(f"created project '{p['name']}' -> #{r['id']}")

    def add_notes(item_id, notes, muse_id):
        for n in notes:
            text = f"[migrated from Muse Dash, item {muse_id}, {n['created_at']}] {n['note']}"
            target.request("POST", f"/api/items/{item_id}/notes", {"text": text})
            stats["notes_added"] += 1
            log(f"  note -> target #{item_id}")

    def add_tags(item_id, names, muse_id, why):
        for n in names:
            target.request("POST", f"/api/items/{item_id}/tags", {"name": n, "note": why})
            stats["tags_added"] += 1
            log(f"  tag '{n}' -> target #{item_id}")

    for r in rep["items"]:
        mid = str(r["muse_id"])
        s = src_by_id[mid]
        action = r["action"]
        res = resolutions.get(mid)
        try:
            if action == "CONFLICT_REVIEW":
                if res is None:
                    stats["held"] += 1
                    log(f"HOLD muse #{mid} '{s['headline']}': conflict not resolved")
                    continue
                if res in ("target", "skip"):
                    stats["skipped"] += 1
                    log(f"SKIP muse #{mid}: conflict resolved as '{res}' (target kept)")
                    continue
                if r.get("target_id") is None:
                    res = "both"  # nothing to merge into; create
            if action == "SKIP_IDENTICAL":
                stats["skipped"] += 1
                log(f"SKIP muse #{mid} == target #{r.get('target_id')} (identical)")
                continue
            mig_note = f"Migrated from Muse Dash (item {mid}); Source: Muse Dash export."
            if action == "CREATE" or (action == "CONFLICT_REVIEW" and res == "both"):
                body = {"headline": s["headline"], "detail": s["detail"],
                        "area_id": area_id.get(norm_name(s.get("area"))) if s.get("area") else None,
                        "project_id": proj_id.get(norm_name(s.get("project"))) if s.get("project") else None,
                        "gtd_list": "doing" if s["gtd_list"] in CLOSED else s["gtd_list"],
                        "date": s["date"], "note": mig_note}
                created = target.request("POST", "/api/items", body)
                nid = created["id"]
                stats["items_created"] += 1
                log(f"CREATE muse #{mid} -> target #{nid} '{s['headline']}'")
                add_tags(nid, s["tags"], mid, mig_note)
                add_notes(nid, r["muse_notes"], mid)
                if s["gtd_list"] in CLOSED:  # close after notes so history is kept
                    target.request("PATCH", f"/api/items/{nid}", {"gtd_list": s["gtd_list"], "note": mig_note})
                continue
            # UPDATE_SAFE, or CONFLICT_REVIEW resolved as 'muse'
            tid = r["target_id"]
            cur = target.get("/api/state")
            cur_item = next((i for i in cur["items"] if i["id"] == tid), None)
            if cur_item is None:
                raise MigrationError(f"target item #{tid} disappeared")
            if cur_item.get("updated_at") != r.get("target_updated_at"):
                stats["held"] += 1
                log(f"HOLD muse #{mid}: target #{tid} changed since the dry run "
                    f"({r.get('target_updated_at')} -> {cur_item.get('updated_at')})")
                continue
            why = f"Merged from Muse Dash (item {mid}); Source: Muse Dash export."
            d = r.get("diff") or {}
            patch = {}
            if s["date"] and not cur_item.get("date"):
                patch["date"] = s["date"]
            if s["detail"] and detail_relation(s["detail"], cur_item.get("detail")) in ("target_empty", "target_subset", "different"):
                if action == "UPDATE_SAFE" and detail_relation(s["detail"], cur_item.get("detail")) == "different":
                    pass
                else:
                    patch["detail"] = s["detail"]
            if s.get("area") and cur_item.get("area_id") is None:
                patch["area_id"] = area_id.get(norm_name(s["area"]))
            if s.get("project") and cur_item.get("project_id") is None:
                patch["project_id"] = proj_id.get(norm_name(s["project"]))
            if action == "CONFLICT_REVIEW" and res == "muse":
                patch["gtd_list"] = s["gtd_list"]
                if s["date"]:
                    patch["date"] = s["date"]
                if s.get("area"):
                    patch["area_id"] = area_id.get(norm_name(s["area"]))
                if s.get("project"):
                    patch["project_id"] = proj_id.get(norm_name(s["project"]))
            if "actor" in cur_item:
                patch["actor"] = "migration"
            if patch:
                # expected_updated_at is honored once the backend supports optimistic locking;
                # older backends ignore unknown fields.
                patch["note"] = why
                patch["expected_updated_at"] = r.get("target_updated_at")
                target.request("PATCH", f"/api/items/{tid}", patch)
                log(f"UPDATE target #{tid} from muse #{mid}: {sorted(k for k in patch if k not in ('note', 'expected_updated_at'))}")
            cur_tags = set(tags_of(cur_item))
            add_tags(tid, [x for x in s["tags"] if x not in cur_tags], mid, why)
            add_notes(tid, r.get("muse_only_notes") or [], mid)
            stats["items_updated"] += 1
        except (MigrationError, urllib.error.URLError) as e:
            stats["errors"] += 1
            log(f"ERROR muse #{mid}: {e}")
    return stats


# ----------------------------------------------------------------- main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", required=True, help="Muse BUILD.md SQLite .db file or JSON export")
    ap.add_argument("--target-url", default=DEFAULT_TARGET, required=DEFAULT_TARGET is None)
    ap.add_argument("--token-env", default=DEFAULT_TOKEN_ENV)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", help="read-only comparison (default)")
    g.add_argument("--apply", action="store_true", help="write the planned changes to the target")
    ap.add_argument("--report", default=None, help=f"JSON report path (default {DEFAULT_REPORT} for dry runs)")
    ap.add_argument("--approve-report", help="dry-run report the owner approved; --apply refuses if source or target changed since")
    ap.add_argument("--resolve", action="append", help="CONFLICT_REVIEW decision: MUSE_ID=target|muse|both|skip")
    ap.add_argument("--fuzzy", type=float, default=0.88, help="fuzzy headline match threshold (default 0.88)")
    ap.add_argument("--backup-dir", default=os.path.join(HERE, "backups"))
    args = ap.parse_args(argv)
    mode = "apply" if args.apply else "dry-run"

    try:
        resolutions = parse_resolutions(args.resolve)
        src = load_source(args.source)
        target = Target(args.target_url, args.token_env, allow_writes=False)
        before = target.snapshot(with_timelines=True)
        rep = build_report(args, src, before, mode)

        if mode == "dry-run":
            after = target.snapshot(with_timelines=True)
            rep["verification"] = {
                "target_fingerprint_before": snapshot_fingerprint(before),
                "target_fingerprint_after": snapshot_fingerprint(after),
                "target_unchanged": snapshot_fingerprint(before) == snapshot_fingerprint(after),
                "http_requests": target.requests,
                "http_methods_used": sorted({q["method"] for q in target.requests}),
            }
            path = args.report or DEFAULT_REPORT
            write_json(path, rep)
            print_summary(rep)
            print(f"Report: {path}")
            print(f"Target unchanged during dry run: {rep['verification']['target_unchanged']} "
                  f"(methods used: {', '.join(rep['verification']['http_methods_used'])}, "
                  f"{len(target.requests)} requests)")
            return 0 if rep["verification"]["target_unchanged"] else 3

        # ---- apply
        if not args.approve_report:
            raise MigrationError("--apply requires --approve-report <dry-run-report.json> that the owner approved")
        with open(args.approve_report, encoding="utf-8") as f:
            approved = json.load(f)
        if approved.get("source", {}).get("sha256") != src["source_sha256"]:
            raise MigrationError("source changed since the approved dry run; re-run the dry run")
        if approved.get("target", {}).get("fingerprint") != snapshot_fingerprint(before):
            raise MigrationError("target changed since the approved dry run; re-run the dry run")
        unresolved = [r for r in rep["items"] if r["action"] == "CONFLICT_REVIEW" and str(r["muse_id"]) not in resolutions]
        ts = stamp()
        bdir = os.path.join(args.backup_dir, ts)
        os.makedirs(bdir, exist_ok=True)
        shutil.copy2(args.source, os.path.join(bdir, "source-" + os.path.basename(args.source)))
        for ext in ("-wal", "-shm"):
            if os.path.exists(args.source + ext):
                shutil.copy2(args.source + ext, os.path.join(bdir, "source-" + os.path.basename(args.source) + ext))
        write_json(os.path.join(bdir, "source-normalized.json"),
                   {k: src[k] for k in ("areas", "projects", "items", "timelines", "labels")})
        write_json(os.path.join(bdir, "target-before.json"), before)
        write_json(os.path.join(bdir, "pre-apply-report.json"), rep)
        print(f"Backups saved in {bdir}" + (f" ({len(unresolved)} unresolved conflicts will be held)" if unresolved else ""))
        target.allow_writes = True
        with open(os.path.join(bdir, "apply-log.txt"), "w", encoding="utf-8") as logf:
            stats = apply_plan(args, src, target, rep, resolutions, logf)
        after = Target(args.target_url, args.token_env).snapshot(with_timelines=True)
        write_json(os.path.join(bdir, "target-after.json"), after)
        rep_after = build_report(args, src, after, "post-apply")
        write_json(os.path.join(bdir, "post-apply-report.json"), rep_after)
        print("Apply stats: " + json.dumps(stats))
        print_summary(rep_after)
        return 0 if stats["errors"] == 0 else 4
    except MigrationError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
