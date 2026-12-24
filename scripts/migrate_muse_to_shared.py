#!/usr/bin/env python3
"""Migrate a Muse Dash GTD board (built from BUILD.md, SQLite) into the shared
GTD backend (Phase A: a Grok Build board at https://<your-app>.apps.grok.bot, Phase B: any backend that
speaks the same /api contract). See docs/shared-api-contract.md.

Pure Python 3 standard library.

  Dry run (default, read-only GETs against the target):
    python3 migrate_muse_to_shared.py --source muse.db --target-url https://<your-app>.apps.grok.bot
    python3 migrate_muse_to_shared.py --source muse-export.json --target-url https://<your-app>.apps.grok.bot --dry-run

  Decide: repeat the dry run with one --resolve per decision, so the approved report
  shows exactly what will be written:
    ... --dry-run --resolve 5=target --resolve 9=muse --resolve 7=muse:12

  Apply (writes; only after the owner approves the dry-run report). The --resolve set
  must be the same as in the approved dry run:
    python3 migrate_muse_to_shared.py --source muse.db --target-url https://<your-app>.apps.grok.bot --apply \
        --approve-report ~/.local/state/gtd-migration/dry-run-report.json \
        --resolve 5=target --resolve 9=muse --resolve 7=muse:12

Reports, backups and the source->target id map are written OUTSIDE any git
repository by default: $GTD_MIGRATION_STATE_DIR, else $XDG_STATE_HOME/gtd-migration,
else ~/.local/state/gtd-migration (created with mode 0700). A path inside a git
work tree is refused unless --allow-repo-output is given.

The API key is read from the environment variable named by --token-env
(default GTD_BOARD_API_KEY) and is never printed or written to disk.
"""
import argparse
import contextlib
import datetime as dt
import difflib
import hashlib
import http.client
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
import urllib.parse
import urllib.request
import uuid

SCRIPT_VERSION = "2.1.0"
REPORT_FORMAT = "gtd-migration-report/2"
SNAPSHOT_FORMAT = "gtd-snapshot/1"
DEFAULT_TARGET = None  # no default: pass --target-url https://<your-app>.apps.grok.bot
DEFAULT_TOKEN_ENV = "GTD_BOARD_API_KEY"
DEFAULT_TOKEN_HEADER = "x-cursor-app-token"  # Phase A (Grok Build). Phase B: "Authorization: Bearer <token>"
MIGRATION_ACTOR = "migration"

GTD_LISTS = ["inbox", "doing", "sent", "delayed", "done", "archive"]
LEGACY_LISTS = {"next": "doing", "waiting": "sent", "someday": "delayed"}
CLOSED = {"done", "archive"}
ACTIONS = ["CREATE", "SKIP_IDENTICAL", "SKIP_TARGET_RICHER", "UPDATE_SAFE", "CONFLICT_REVIEW"]
COMPARE_FIELDS = ["headline", "detail", "gtd_list", "date", "area", "project", "tags"]
RESOLVE_CHOICES = ("target", "muse", "both", "skip")

NOTE_PREFIX_RE = re.compile(
    r"^\[migrated from Muse Dash, item (?P<mid>[^,\]]+), (?P<ts>[^,\]]*)(?:, (?P<etype>[^\],]*))?"
    r"(?:: (?P<edetail>.*?))?\]\s*(?P<note>.*)$", re.S)
# "Migrated" marks a card this script created; "Merged" marks an existing card it merged into.
# Version 1 markers have no source, and only version 2 markers carry the creation time.
MARKER_RE = re.compile(
    r"^(?P<verb>Migrated|Merged) from Muse Dash \(item (?P<mid>[^;)]+)(?:; source (?P<src>[A-Za-z0-9_-]{1,64}))?\)"
    r"(?:\. Original created_at (?P<created>.+?)(?:, closed_at .+?)?\.(?=\s|$))?")
SOURCE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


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


def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


def digest(obj):
    return sha256_bytes(canonical(obj).encode("utf-8"))


def normalize_text(s):
    """Loose key for FINDING candidates, never for calling two texts identical (see
    same_text). Close to db.js normalizeText (case, whitespace and punctuation are
    dropped; currency, %, + and a minus sign before a number are kept) with NFKC folding
    on top. Symbols and emoji are dropped, so the result can be empty (callers must
    never match on '')."""
    s = unicodedata.normalize("NFKC", str(s if s is not None else "")).lower()
    out = []
    for i, ch in enumerate(s):
        if ch == "_":
            out.append(" ")
            continue
        if ch == "-":
            prev = s[i - 1] if i > 0 else ""
            nxt = s[i + 1] if i + 1 < len(s) else ""
            out.append("-" if (nxt.isdigit() and not prev.isalnum()) else " ")
            continue
        cat = unicodedata.category(ch)
        if cat[0] in "LN" or cat == "Sc" or ch in "%+":
            out.append(ch)
        else:
            out.append(" ")
    return re.sub(r"\s+", " ", "".join(out)).strip()


def headline_key(s):
    """Match key for headlines: normalized text, or the case-folded raw text when
    normalization leaves nothing (e.g. emoji-only headlines), so '🔥' != '🎉'."""
    n = normalize_text(s)
    if n:
        return n
    raw = unicodedata.normalize("NFKC", str(s or "")).strip().casefold()
    return ("raw:" + raw) if raw else ""


def raw_text(s):
    return unicodedata.normalize("NFC", str(s if s is not None else "")).replace("\r\n", "\n").strip()


def same_text(a, b):
    return raw_text(a) == raw_text(b)


def wording_key(s):
    """Folds only case and spacing. Punctuation, symbols and emoji stay significant
    ('temp < 5' != 'temp > 5', 'C#' != 'C')."""
    return re.sub(r"\s+", " ", raw_text(s)).casefold()


def norm_name(s):
    """Area/project names: trimmed, case-folded, whitespace-collapsed. Punctuation,
    symbols and emoji are significant ('💼' != '🏠', 'C#' != 'C')."""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", str(s or "")).strip().casefold())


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


def valid_date(s):
    if not isinstance(s, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        return False
    try:
        return dt.date.fromisoformat(s).isoformat() == s
    except ValueError:
        return False


def tags_of(item):
    out = []
    for t in item.get("tags") or []:
        name = t.get("name") if isinstance(t, dict) else t
        n = norm_tag(name)
        if n and n not in out:
            out.append(n)
    return sorted(out)


def open_private(path, mode="w"):
    """Open for writing with file mode 0600, also when the file already existed."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    return os.fdopen(fd, mode) if "b" in mode else os.fdopen(fd, mode, encoding="utf-8")


def copy_private(src, dest):
    with open(src, "rb") as fin, open_private(dest, "wb") as fout:
        shutil.copyfileobj(fin, fout)


def write_json(path, obj):
    tmp = path + ".tmp"
    with open_private(tmp) as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def makedirs_private(path):
    os.makedirs(path, mode=0o700, exist_ok=True)


def default_state_dir():
    env = os.environ.get("GTD_MIGRATION_STATE_DIR")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    xdg = os.environ.get("XDG_STATE_HOME")
    base = xdg if xdg else os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.abspath(os.path.join(os.path.expanduser(base), "gtd-migration"))


def inside_git_work_tree(path):
    p = os.path.realpath(path)  # a symlink into a repository counts as inside it
    while not os.path.exists(p) and os.path.dirname(p) != p:
        p = os.path.dirname(p)
    if os.path.isfile(p):
        p = os.path.dirname(p)
    while True:
        if os.path.exists(os.path.join(p, ".git")):
            return p
        parent = os.path.dirname(p)
        if parent == p:
            return None
        p = parent


def check_output_path(path, allow_repo, what):
    root = inside_git_work_tree(path)
    if root and not allow_repo:
        raise MigrationError(f"refusing to write {what} inside the git work tree {root}: {path}. "
                             "Use a private folder outside the repository (the default is "
                             "~/.local/state/gtd-migration) or pass --allow-repo-output.")


# ----------------------------------------------------------------- source
def _rows(con, table):
    try:
        cur = con.execute(f"SELECT * FROM {table}")
    except sqlite3.OperationalError:
        return None
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def sqlite_consistent_copy(path, dest):
    """Copy the DB (main + WAL content) into one consistent SQLite file at dest. The
    original is only ever read as plain files, never opened with SQLite: even a read-only
    connection can leave -wal/-shm files beside it. A copy counts only if the files did
    not change while they were being copied."""
    real = os.path.realpath(path)  # SQLite keeps -wal/-journal beside the real file
    exts = ("", "-wal", "-journal")

    def state():
        return [sha256_file(real + e) if os.path.exists(real + e) else None for e in exts]
    tmpdir = tempfile.mkdtemp(prefix="muse-source-")
    try:
        base = os.path.join(tmpdir, "muse.db")
        for attempt in range(5):
            if attempt:
                time.sleep(0.2)
            try:
                before = state()
                for e in exts:
                    if os.path.exists(base + e):
                        os.remove(base + e)
                    if os.path.exists(real + e):
                        shutil.copyfile(real + e, base + e)
                stable = state() == before
            except FileNotFoundError:  # a -wal/-journal file vanished: a writer is active
                stable = False
            if stable:
                break
        else:
            raise MigrationError(f"{path} keeps changing while it is read; stop its writers and try again")
        with contextlib.closing(sqlite3.connect(base)) as con, contextlib.closing(sqlite3.connect(dest)) as dst:
            con.backup(dst)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
    return "stable-copy"


def source_fingerprint(path):
    """Content fingerprint of the source. For SQLite this covers the main file AND
    uncheckpointed WAL content (via a consistent snapshot); for JSON, the file bytes."""
    with open(path, "rb") as f:
        magic = f.read(16)
    if not magic.startswith(b"SQLite format 3"):
        return {"kind": "file", "sha256": sha256_file(path)}
    tmpdir = tempfile.mkdtemp(prefix="muse-fp-")
    try:
        snap = os.path.join(tmpdir, "snap.db")
        how = sqlite_consistent_copy(path, snap)
        con = sqlite3.connect(snap)
        try:  # normalize to a rollback-journal file so the bytes are deterministic
            con.execute("PRAGMA journal_mode=DELETE")
            con.execute("VACUUM")
        finally:
            con.close()
        parts = {ext: (sha256_file(path + ext) if os.path.exists(path + ext) else None)
                 for ext in ("", "-wal")}
        return {"kind": "sqlite-snapshot", "sha256": sha256_file(snap), "method": how,
                "main_sha256": parts[""], "wal_sha256": parts["-wal"],
                "wal_bytes": os.path.getsize(path + "-wal") if os.path.exists(path + "-wal") else 0}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def load_sqlite_source(path):
    """Read the Muse DB from a consistent snapshot copy; the original is never touched."""
    tmpdir = tempfile.mkdtemp(prefix="muse-source-")
    base = os.path.join(tmpdir, "muse.db")
    try:
        sqlite_consistent_copy(path, base)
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
    finally:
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


def load_source(path, source_id=None):
    if not os.path.exists(path):
        raise MigrationError(f"source not found: {path}")
    with open(path, "rb") as f:
        magic = f.read(16)
    try:
        model = load_sqlite_source(path) if magic.startswith(b"SQLite format 3") else load_json_source(path)
    except sqlite3.DatabaseError as e:
        raise MigrationError(f"cannot read source {path}: {e}")
    except json.JSONDecodeError as e:
        raise MigrationError(f"cannot parse JSON source {path}: {e}")
    normalize_model(model)
    model["source_path"] = os.path.abspath(path)
    model["source_fingerprint"] = source_fingerprint(path)
    model["source_sha256"] = model["source_fingerprint"]["sha256"]
    model["source_validation"] = validate_source(model)
    model["source_id"] = source_id or compute_source_id(model)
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
            if it["area"] is None:
                it["area_ref_missing"] = it["area_id"]
        if isinstance(it.get("area"), dict):
            it["area"] = it["area"].get("name")
        if it.get("project") is None and it.get("project_id") is not None:
            it["project"] = proj_by_id.get(it["project_id"])
            if it["project"] is None:
                it["project_ref_missing"] = it["project_id"]
        if isinstance(it.get("project"), dict):
            it["project"] = it["project"].get("name")
        it["tags"] = tags_of(it)
        it["detail"] = it.get("detail") or ""
        it["date"] = it.get("date") or None
        it["headline"] = (it.get("headline") or "").strip()
    for k, v in m["timelines"].items():
        v.sort(key=lambda e: (canon_ts(e.get("created_at")) or "", e.get("id") or 0))


def validate_source(m):
    """Up-front checks: empty headlines, invalid dates, duplicate ids, dangling refs."""
    problems = {}
    seen = {}
    for it in m["items"]:
        p = []
        if not it["headline"]:
            p.append("empty headline")
        if it["date"] is not None and not valid_date(str(it["date"])):
            p.append(f"invalid date '{it['date']}' (want a real YYYY-MM-DD day)")
        k = str(it["id"])
        if k in seen:
            p.append(f"duplicate item id {k}")
        seen[k] = True
        if it.get("area_ref_missing") is not None:
            p.append(f"area_id {it['area_ref_missing']} is not in the areas table")
        if it.get("project_ref_missing") is not None:
            p.append(f"project_id {it['project_ref_missing']} is not in the projects table")
        if p:
            problems[k] = p
    return problems


def compute_source_id(m):
    """Short deterministic id of this Muse board's content, embedded in migration
    markers so items migrated from two different boards are not confused. It changes when
    the Muse board changes; pass --source-id to keep one id across exports."""
    basis = {"items": sorted([[str(i["id"]), i["headline"], i.get("created_at") or ""] for i in m["items"]], key=str),
             "areas": sorted(norm_name(a["name"]) for a in m["areas"]),
             "projects": sorted(norm_name(p["name"]) for p in m["projects"])}
    return digest(basis)[:12]


# ----------------------------------------------------------------- target
class Target:
    def __init__(self, base_url, token_env, allow_writes=False, token_header=DEFAULT_TOKEN_HEADER,
                 auth_scheme=None, run_id=None):
        self.base = base_url.rstrip("/")
        self.token_env = token_env
        self.allow_writes = allow_writes
        self.token_header = token_header
        self.auth_scheme = auth_scheme
        self.run_id = run_id or uuid.uuid4().hex[:12]
        self.requests = []
        u = urllib.parse.urlsplit(self.base)
        if u.scheme not in ("http", "https") or not u.hostname:
            raise MigrationError(f"--target-url must be an http(s) URL, got '{base_url}'")
        if u.scheme == "http" and u.hostname not in ("localhost", "127.0.0.1", "::1"):
            raise MigrationError("refusing plain HTTP for a non-loopback target: the API key would be sent unencrypted")

    def _token(self):
        tok = os.environ.get(self.token_env)
        if not tok:
            raise MigrationError(f"environment variable {self.token_env} is not set")
        return tok

    def request(self, method, path, body=None, idem_key=None):
        method = method.upper()
        if method != "GET" and not self.allow_writes:
            raise MigrationError(f"refusing {method} {path}: writes are only allowed with --apply")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        tok = self._token()
        req.add_header(self.token_header, f"{self.auth_scheme} {tok}" if self.auth_scheme else tok)
        req.add_header("accept", "application/json")
        if data is not None:
            req.add_header("content-type", "application/json")
        if method != "GET":
            # Honored once the backend implements Idempotency-Key (contract v2); ignored before.
            req.add_header("Idempotency-Key", idem_key or f"mig-{self.run_id}-{uuid.uuid4().hex[:12]}")

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            with opener.open(req, timeout=30) as r:
                status, ctype, text = r.status, r.headers.get("content-type", ""), r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            status = e.code
            ctype = e.headers.get("content-type", "") if e.headers else ""
            try:
                text = e.read().decode("utf-8", "replace")
            except Exception:
                text = ""
        except (OSError, http.client.HTTPException) as e:  # refused, reset, timeout, dropped response
            self.requests.append({"method": method, "path": path, "status": None, "error": type(e).__name__})
            raise MigrationError(f"{method} {path} failed: {type(e).__name__}: {e}")
        self.requests.append({"method": method, "path": path, "status": status})
        if not (200 <= status < 300) or (text and "json" not in ctype):
            # A refused key looks like a 200 HTML sign-in page or a redirect (BUILD-GROK.md §3).
            msg = ""
            try:
                j = json.loads(text)
                if isinstance(j, dict) and j.get("error"):
                    msg = f", error: {str(j.get('error'))[:200]}"
            except ValueError:
                pass
            raise MigrationError(f"{method} {path} failed: HTTP {status}, content-type {ctype or '-'}{msg}")
        if not text:
            return None
        try:
            return json.loads(text)
        except ValueError:
            raise MigrationError(f"{method} {path}: response is not valid JSON")

    def get(self, path):
        return self.request("GET", path)

    def snapshot(self, with_timelines=True):
        state = self.get("/api/state")
        if not isinstance(state, dict) or "items" not in state:
            raise MigrationError("GET /api/state did not return a board object")
        tls = {}
        if with_timelines:
            for it in state.get("items", []):
                tls[str(it["id"])] = self.get(f"/api/items/{it['id']}/timeline") or []
        return {"fetched_at": now_utc().isoformat(), "base_url": self.base, "state": state, "timelines": tls}


def snapshot_fingerprint(snap):
    s = snap["state"]
    blob = canonical({"areas": s.get("areas"), "projects": s.get("projects"), "items": s.get("items"),
                      "tags": s.get("tags"), "labels": s.get("labels"), "timelines": snap.get("timelines")})
    return sha256_bytes(blob.encode())


SNAPSHOT_TABLES = ("areas", "projects", "items", "tags", "item_tags", "timeline", "config")


def snapshot_checksum(doc):
    """SHA-256 of the canonical JSON of the seven tables (contract 3.2.5)."""
    return digest({t: doc.get(t) for t in SNAPSHOT_TABLES})


def to_snapshot_v1(snap):
    """Convert {state, timelines} into the restorable gtd-snapshot/1 document (contract §3.2)."""
    s = snap["state"]
    items, item_tags = [], []
    for i in s.get("items", []):
        row = {k: v for k, v in i.items() if k not in ("tags", "has_notes")}
        items.append(row)
        for t in i.get("tags") or []:
            if isinstance(t, dict) and t.get("id") is not None:
                item_tags.append({"item_id": i["id"], "tag_id": t["id"]})
    timeline = []
    for k, entries in (snap.get("timelines") or {}).items():
        for e in entries or []:
            timeline.append(dict(e))
    timeline.sort(key=lambda e: (e.get("id") if isinstance(e.get("id"), int) else 0))
    config = [{"key": f"label:{k}", "value": v} for k, v in sorted((s.get("labels") or {}).items())]
    tables = {"areas": s.get("areas", []), "projects": s.get("projects", []), "items": items,
              "tags": s.get("tags", []), "item_tags": item_tags, "timeline": timeline, "config": config}
    return {"format": SNAPSHOT_FORMAT, "exported_at": snap.get("fetched_at"), "base_url": snap.get("base_url"),
            "note": "Built client-side from GET /api/state + GET /api/items/:id/timeline. "
                    "items carry version/updated_by when the backend returns them.",
            **tables,
            "counts": {k: len(v) for k, v in tables.items()},
            "checksum": snapshot_checksum(tables)}


RESTORE_README = """Restore notes (gtd-snapshot/1)
==============================

Files in this folder:
  target-before.snapshot.json  the target board before any write (gtd-snapshot/1, all seven tables)
  target-after.snapshot.json   the target board after the apply (written even if the apply failed)
  source-*                     the Muse source file(s) as read
  source-normalized.json       the normalized Muse model
  pre-apply-report.json        the plan that was applied
  apply-log.txt                every action taken
  id-map.json                  Muse item id -> target item id written by this run

How to restore the target to its pre-apply state:
  1. Stop all writers (UI, routines, agents).
  2. Preferred: POST target-before.snapshot.json to POST /api/admin/import with
     "overwrite": true, using the separate admin credential (contract v2 §3.2).
     Verify per-table counts and the checksum afterwards.
  3. If /api/admin/import does not exist yet, restore by hand from
     target-before.snapshot.json. Do NOT use POST /api/admin/replace-board:
     it wipes timelines.
  4. Items created by the migration can be identified by the timeline note
     "Migrated from Muse Dash (item N; source S)".
"""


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


def migration_markers(tgt):
    """Every marker this script left on the target, one dict per marked timeline note."""
    out = []
    for t in tgt["items"]:
        for e in tgt["timelines"].get(str(t["id"]), []) or []:
            m = MARKER_RE.match((e.get("note") or "").strip())
            if m:
                created = m.group("created")
                out.append({"target_id": t["id"], "how": "created" if m.group("verb") == "Migrated" else "merged",
                            "muse_id": m.group("mid").strip(), "source_id": m.group("src"),
                            "created_at": canon_ts(created) if created and created != "unknown" else None})
    return out


def link_index(src, tgt, prior_map=None):
    """Earlier migrations of each Muse item: {muse_id: {created, merged, weak, weak_created}},
    each a set of target ids. created/merged carry this source's marker. weak links are
    only good enough to ask the owner: a marker from another export with the same item id
    and creation time, a version 1 marker, or an entry in the local id map."""
    by_mid = {}
    for mk in migration_markers(tgt):
        by_mid.setdefault(mk["muse_id"], []).append(mk)
    on_target = {t["id"] for t in tgt["items"]}
    out = {}
    for s in src["items"]:
        mid, created_at = str(s["id"]), canon_ts(s.get("created_at"))
        ln = {"created": set(), "merged": set(), "weak": set(), "weak_created": set()}
        for mk in by_mid.get(mid, []):
            both_known = bool(mk["created_at"] and created_at)
            same_time = both_known and mk["created_at"] == created_at
            own = mk["source_id"] == src.get("source_id")
            if own and (same_time or not both_known):
                ln[mk["how"]].add(mk["target_id"])
            elif own or same_time or (mk["source_id"] is None and not both_known):
                ln["weak"].add(mk["target_id"])
                if mk["how"] == "created" and same_time:
                    ln["weak_created"].add(mk["target_id"])
        known = (prior_map or {}).get(mid)
        if known and known["target_id"] in on_target:
            ln["weak"].add(known["target_id"])
        ln["weak"] -= ln["created"] | ln["merged"]
        out[mid] = ln
    return out


def target_supports_v2(tgt):
    return any("version" in i or "updated_by" in i for i in tgt["items"])


# ----------------------------------------------------------------- matching
def _status_class(it):
    return "closed" if it["gtd_list"] in CLOSED else "open"


def match_items(src_items, tgt_items, fuzzy=0.88, forced=None, links=None):
    """Pair Muse items with target items.

    Returns (matches {src_id: (tgt_item, how)}, review {src_id: {"candidates": [...], "reason": str}}).
    Duplicate headlines are grouped on both sides: candidates pair open-with-open and
    closed-with-closed first; anything left over goes to review instead of CREATE.
    forced maps str(src_id) -> target id chosen by --resolve ID=...:TARGET_ID.
    links is link_index(): an item migrated earlier is paired by its marker before any
    headline is compared, so a rename on either side does not lose it.
    """
    matches, review = {}, {}
    used = set()
    forced = forced or {}
    tgt_by_id = {t["id"]: t for t in tgt_items}
    pending = []
    for s in src_items:
        f = forced.get(str(s["id"]))
        if f is not None:
            t = tgt_by_id.get(f)
            if t is None:
                review[s["id"]] = {"candidates": [], "reason": f"--resolve points at target #{f}, which does not exist"}
            elif t["id"] in used:
                review[s["id"]] = {"candidates": [t["id"]], "reason": f"target #{f} is already paired with another Muse item"}
            else:
                matches[s["id"]] = (t, f"chosen by --resolve (target #{f})")
                used.add(t["id"])
            continue
        pending.append(s)

    by_marker, pending = pending, []
    for s in by_marker:
        ln = (links or {}).get(str(s["id"])) or {}
        own = ln.get("created") or ln.get("merged") or set()  # its own card wins over a merged one
        ids = sorted(own - used)
        if len(ids) > 1:
            ids = [i for i in ids if headline_key(tgt_by_id[i].get("headline")) == headline_key(s["headline"])] or ids
        if len(ids) == 1:
            matches[s["id"]] = (tgt_by_id[ids[0]], "migration marker")
            used.add(ids[0])
        elif ids:
            review[s["id"]] = {"candidates": ids, "reason": "several target items carry this item's migration marker"}
            used.update(ids)
        else:
            pending.append(s)
    by_marker, pending = pending, []
    for s in by_marker:
        ids = sorted(((links or {}).get(str(s["id"])) or {}).get("weak", set()) - used)
        key = headline_key(s["headline"])
        same = [i for i in ids if key and headline_key(tgt_by_id[i].get("headline")) == key]
        if len(same) == 1:
            matches[s["id"]] = (tgt_by_id[same[0]], "earlier migration, same headline")
            used.add(same[0])
        elif ids and not same:
            twins = [t["id"] for t in tgt_items if key and t["id"] not in used and headline_key(t.get("headline")) == key]
            review[s["id"]] = {"candidates": ids + twins,
                               "reason": f"probably migrated earlier as target #{', #'.join(map(str, ids))} (same Muse item "
                                         "id), but the headline differs now; pick it with --resolve ID=target:TARGET_ID "
                                         "or ID=muse:TARGET_ID, or ID=both for a new card. --source-id keeps items "
                                         "linked across exports"}
            used.update(ids)
        else:
            pending.append(s)

    def group_pass(keyfn_s, keyfn_t, label):
        nonlocal pending
        groups_t = {}
        for t in tgt_items:
            k = keyfn_t(t)
            if k:
                groups_t.setdefault(k, []).append(t)
        groups_s = {}
        for s in pending:
            k = keyfn_s(s)
            if k:
                groups_s.setdefault(k, []).append(s)
        claimed_s = set()
        for k, ss in groups_s.items():
            tt_all = groups_t.get(k, [])
            tt = [t for t in tt_all if t["id"] not in used]
            if not tt_all:
                continue
            for s in ss:
                claimed_s.add(s["id"])
            if not tt:
                for s in ss:
                    review[s["id"]] = {"candidates": [t["id"] for t in tt_all],
                                       "reason": "every target item with this headline (ignoring punctuation) is already paired with another Muse item"}
                continue
            if len(ss) == 1 and len(tt) == 1:
                matches[ss[0]["id"]] = (tt[0], label)
                used.add(tt[0]["id"])
                continue
            # duplicates on at least one side
            left_s, left_t = list(ss), list(tt)
            for cls in ("open", "closed"):
                gs = [s for s in left_s if _status_class(s) == cls]
                gt = [t for t in left_t if _status_class(t) == cls]
                if len(gs) == 1 and len(gt) == 1:
                    matches[gs[0]["id"]] = (gt[0], label + f", duplicate headline paired by status ({cls})")
                    used.add(gt[0]["id"])
                    left_s.remove(gs[0])
                    left_t.remove(gt[0])
            if len(left_s) == 1 and len(left_t) == 1:
                matches[left_s[0]["id"]] = (left_t[0], label + ", duplicate headline, only remaining pair")
                used.add(left_t[0]["id"])
                left_s, left_t = [], []
            for s in left_s:
                cands = [t["id"] for t in left_t] or [t["id"] for t in tt]
                review[s["id"]] = {"candidates": cands,
                                   "reason": "duplicate headline: cannot pair uniquely; pick a target with "
                                             "--resolve ID=target:TARGET_ID (keep target), ID=muse:TARGET_ID "
                                             "(merge Muse values) or ID=both (create a separate card)"}
        pending = [s for s in pending if s["id"] not in claimed_s]

    group_pass(lambda s: s["headline"], lambda t: (t.get("headline") or "").strip(), "exact headline")
    group_pass(lambda s: headline_key(s["headline"]), lambda t: headline_key(t.get("headline")), "normalized headline")

    # fuzzy pass (never on empty keys)
    for s in pending:
        ns = normalize_text(s["headline"])
        if not ns:
            continue
        best, score, ties = None, 0.0, []
        for t in tgt_items:
            if t["id"] in used:
                continue
            nt = normalize_text(t.get("headline"))
            if not nt:
                continue
            r = difflib.SequenceMatcher(None, ns, nt).ratio()
            if r > score + 1e-9:
                best, score, ties = t, r, [t]
            elif abs(r - score) <= 1e-9 and best is not None:
                ties.append(t)
        if best is not None and score >= fuzzy:
            if len(ties) > 1:
                review[s["id"]] = {"candidates": [t["id"] for t in ties],
                                   "reason": f"several target items are equally similar ({score:.2f})"}
            else:
                matches[s["id"]] = (best, f"fuzzy headline ({score:.2f})")
                used.add(best["id"])
    return matches, review


def field_diff(s, t):
    diffs = {}
    for f in COMPARE_FIELDS:
        a, b = s.get(f), t.get(f)
        if f in ("detail", "headline"):
            same = same_text(a, b)
        elif f in ("area", "project"):
            same = norm_name(a) == norm_name(b)
        else:
            same = a == b
        if not same:
            diffs[f] = {"muse": a, "target": b}
    return diffs


def _lines(s):
    return [k for k in map(wording_key, str(s or "").splitlines()) if k]


def _contains_lines(hay, needle):
    if not needle or len(needle) > len(hay):
        return False
    return any(hay[i:i + len(needle)] == needle for i in range(len(hay) - len(needle) + 1))


def detail_relation(a, b):
    """Compare details. Containment counts only on whole lines, so 'pay $50' is not
    treated as contained in 'do not pay $500', and symbols are significant."""
    if same_text(a, b):
        return "same"
    if not raw_text(a):
        return "muse_empty"
    if not raw_text(b):
        return "target_empty"
    if wording_key(a) == wording_key(b):
        return "wording"
    la, lb = _lines(a), _lines(b)
    if _contains_lines(lb, la):
        return "muse_subset"
    if _contains_lines(la, lb):
        return "target_subset"
    return "different"


# Provenance-only notes ("Source: ...") are not migrated as notes; they record where an item came from.
PROVENANCE_NOTE_RE = re.compile(r"^source\s*:", re.I)


def notes_of(entries):
    out = []
    for e in entries or []:
        n = (e.get("note") or "").strip()
        if n and not PROVENANCE_NOTE_RE.match(n):
            out.append({"created_at": e.get("created_at"), "entry_type": e.get("entry_type"),
                        "detail": e.get("detail") or "", "note": n})
    return out


def migrated_note_text(n, muse_id):
    """Deterministic text written for a migrated Muse note (marker carries Muse item id,
    original timestamp, entry type and detail, so context such as a date change survives)."""
    ts = n.get("created_at") or ""
    et = n.get("entry_type") or "note"
    det = (n.get("detail") or "").replace("]", ")").strip()
    head = f"[migrated from Muse Dash, item {muse_id}, {ts}, {et}" + (f": {det}" if det and et != "note" else "") + "]"
    return f"{head} {n['note']}"


def muse_only_notes(muse_notes, target_entries, muse_id):
    """Muse notes that are not on the target yet. Each target note accounts for at most one
    Muse note, so repeated notes survive. A note with our prefix matches only the exact
    entry it was copied from; a native target note matches on its exact text."""
    left = []
    for e in target_entries or []:
        text = raw_text(e.get("note"))
        if text:
            left.append((text, canon_ts(e.get("created_at")), NOTE_PREFIX_RE.match(text)))

    def v1_copy(n, text, ts, m):
        return (m is not None and m.group("etype") is None and m.group("mid").strip() == str(muse_id)
                and canon_ts(m.group("ts").strip()) == canon_ts(n.get("created_at"))
                and same_text(m.group("note"), n["note"]))
    rules = (lambda n, text, ts, m: text == raw_text(migrated_note_text(n, muse_id)),
             v1_copy,
             lambda n, text, ts, m: text == raw_text(n["note"]) and ts == canon_ts(n.get("created_at")),
             lambda n, text, ts, m: text == raw_text(n["note"]))
    todo = list(muse_notes)
    for rule in rules:  # the most specific matches claim their target note first
        missing = []
        for n in todo:
            hit = next((i for i, x in enumerate(left) if rule(n, *x)), None)
            if hit is None:
                missing.append(n)
            else:
                del left[hit]
        todo = missing
    return todo


def target_removed_date(entries):
    for e in entries or []:
        if e.get("entry_type") == "date_changed" and re.search(r"->\s*none\s*$", e.get("detail") or ""):
            return True
    return False


def target_cleared(entries, kind):
    """The timeline shows this area/project being cleared (kind is 'Area' or 'Project')."""
    pat = re.compile(rf"(?:^{kind}: .*->\s*none\s*$)|"
                     + (r"moved to area none(?:;|$)" if kind == "Area" else r"\bproject [^;]*-> none(?:;|$)"))
    return any(pat.search(e.get("detail") or "") for e in entries or [])


def target_edited_detail(entries):
    """The detail was edited on the target by someone other than this migration."""
    return any(e.get("entry_type") == "edited" and (e.get("detail") or "").startswith("Detail updated")
               and not MARKER_RE.match((e.get("note") or "").strip()) for e in entries or [])


def target_renamed_from(entries, headline):
    """The target was renamed away from exactly this headline."""
    return any((e.get("detail") or "").startswith(f'Headline: "{headline}" -> ') for e in entries or [])


def target_removed_tags(entries):
    out = set()
    for e in entries or []:
        d = e.get("detail") or ""
        if e.get("entry_type") == "tag_removed" or d.startswith("Tag removed"):
            m = re.match(r"Tag removed:\s*(.+)$", d)
            if m:
                out.add(norm_tag(m.group(1)))
    return out


def map_named(src_list, tgt_list, kind, referenced, pending_status=None):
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
                row["muse_note"], row["target_note"] = s.get("note") or "", c[0].get("note") or ""
                if (s.get("status") or "active") != (c[0].get("status") or "active"):
                    row["status_note"] = "project status differs; review"
                    # A run that created this project stopped before it could set its status.
                    if (pending_status or {}).get(norm_name(s["name"])) == s.get("status") \
                            and c[0].get("status") == "active":
                        row.update(action="MAP_SET_STATUS", status_note="an earlier run created this project but did "
                                                                        "not get to set its status; this run will")
                if row["muse_note"] and not same_text(row["muse_note"], row["target_note"]):
                    row["note_note"] = "project note differs; not changed automatically"
        elif len(c) > 1:
            row.update(action="AMBIGUOUS", target_ids=[x["id"] for x in c])
        else:
            row.update(action="CREATE" if row["referenced_by_items"] or kind == "area" else "CREATE_UNUSED")
            if kind == "project":
                row["muse_status"] = s.get("status")
                row["muse_note"] = s.get("note") or ""
        out.append(row)
    src_names = {norm_name(s["name"]) for s in src_list}
    target_only = [{"target_id": t["id"], "name": t["name"]} for t in tgt_list if norm_name(t["name"]) not in src_names]
    return out, target_only


# ----------------------------------------------------------------- reconcile
def build_name_maps(src, tgt, pending_status=None):
    ref_area, ref_proj = {}, {}
    for s in src["items"]:
        if s.get("area"):
            ref_area[norm_name(s["area"])] = ref_area.get(norm_name(s["area"]), 0) + 1
        if s.get("project"):
            ref_proj[norm_name(s["project"])] = ref_proj.get(norm_name(s["project"]), 0) + 1
    areas, areas_target_only = map_named(src["areas"], tgt["areas"], "area", ref_area)
    projects, projects_target_only = map_named(src["projects"], tgt["projects"], "project", ref_proj, pending_status)
    known_areas = {norm_name(a["name"]) for a in src["areas"]}
    known_projects = {norm_name(p["name"]) for p in src["projects"]}
    for s in src["items"]:  # names referenced by items but missing from the areas/projects tables
        if s.get("area") and norm_name(s["area"]) not in known_areas:
            known_areas.add(norm_name(s["area"]))
            extra, _ = map_named([{"id": None, "name": s["area"]}], tgt["areas"], "area", ref_area)
            areas.extend(extra)
        if s.get("project") and norm_name(s["project"]) not in known_projects:
            known_projects.add(norm_name(s["project"]))
            extra, _ = map_named([{"id": None, "name": s["project"], "status": "active", "note": ""}],
                                 tgt["projects"], "project", ref_proj)
            extra[0]["undeclared"] = "named by items but missing from the Muse projects table"
            projects.extend(extra)
    return areas, areas_target_only, projects, projects_target_only


def reconcile(src, tgt, fuzzy=0.88, forced=None, name_maps=None, prior_map=None):
    s_items, t_items = src["items"], tgt["items"]
    links = link_index(src, tgt, prior_map)
    matches, review = match_items(s_items, t_items, fuzzy, forced, links)
    area_map = {norm_name(a["name"]): a for a in (name_maps or {}).get("areas", [])}
    proj_map = {norm_name(p["name"]): p for p in (name_maps or {}).get("projects", [])}
    validation = src.get("source_validation", {})
    results = []
    for s in s_items:
        mid = str(s["id"])
        s_tl = src["timelines"].get(mid, [])
        rec = {"muse_id": s["id"], "headline": s["headline"],
               "muse": {f: s.get(f) for f in ["gtd_list", "date", "area", "project", "tags", "detail",
                                             "updated_at", "closed_at", "created_at"]},
               "muse_timeline_entries": len(s_tl), "muse_notes": notes_of(s_tl)}
        problems = list(validation.get(mid, []))
        if s["gtd_list"] not in GTD_LISTS:
            problems.append(f"unknown gtd_list '{s.get('gtd_list_raw')}'")
        for kind, mp in (("area", area_map), ("project", proj_map)):
            if s.get(kind):
                row = mp.get(norm_name(s[kind]))
                if row is None:
                    problems.append(f"{kind} '{s[kind]}' cannot be mapped")
                elif row["action"] == "AMBIGUOUS":
                    problems.append(f"{kind} '{s[kind]}' matches several target {kind}s {row['target_ids']}")
        if problems:
            rec.update(action="CONFLICT_REVIEW", reasons=["source problem: " + p for p in problems], diff={},
                       source_problem=True,
                       source_invalid=bool(validation.get(mid)) or s["gtd_list"] not in GTD_LISTS)
            if s["id"] in matches:
                t = matches[s["id"]][0]
                rec.update(target_id=t["id"], target_updated_at=t.get("updated_at"), target_version=t.get("version"))
            results.append(rec)
            continue
        if s["id"] in review:
            rv = review[s["id"]]
            rec.update(action="CONFLICT_REVIEW", target_candidates=rv["candidates"], reasons=[rv["reason"]], diff={},
                       own_card=bool(links[mid]["created"]))
            results.append(rec)
            continue
        if s["id"] not in matches:
            taken = sorted(links[mid]["created"] | links[mid]["merged"])
            if taken:
                rec.update(action="CONFLICT_REVIEW", target_candidates=taken, own_card=bool(links[mid]["created"]), diff={},
                           reasons=[f"already migrated to target #{', #'.join(map(str, taken))}, which is now paired "
                                    "with another Muse item"])
            else:
                rec.update(action="CREATE", reasons=["no target item with this headline"], diff={})
            results.append(rec)
            continue
        t, how = matches[s["id"]]
        t_tl = tgt["timelines"].get(str(t["id"]), [])
        ln = links[mid]
        missing_notes = muse_only_notes(rec["muse_notes"], t_tl, mid)
        diffs = field_diff(s, t)
        rec.update(target_id=t["id"], match=how,
                   target={f: t.get(f) for f in ["headline", "gtd_list", "date", "area", "project", "tags",
                                                "detail", "updated_at", "closed_at"]},
                   target_updated_at=t.get("updated_at"), target_version=t.get("version"),
                   target_notes=notes_of(t_tl), muse_only_notes=missing_notes, diff=diffs,
                   own_card=t["id"] in ln["created"] | ln["weak_created"], headline_conflict=False)
        reasons, conflicts, additive, richer = ([f"paired by {how}"] if "migration" in how else []), [], [], []
        fuzzy_match = how.startswith("fuzzy")
        if fuzzy_match:
            conflicts.append(f"matched only by similar headline (target #{t['id']}: \"{t['headline']}\")")
            rec["headline_conflict"] = True
        elif "headline" in diffs:
            if wording_key(s["headline"]) == wording_key(t["headline"]):
                richer.append("headline differs only in case or spacing; target kept")
            elif target_renamed_from(t_tl, s["headline"]):
                richer.append(f"renamed on the target (now \"{t['headline']}\"); target kept")
            else:
                rec["headline_conflict"] = True
                conflicts.append("headline differs only in punctuation or symbols, which can change its meaning"
                                 if headline_key(s["headline"]) == headline_key(t["headline"])
                                 else f"headline differs: Muse \"{s['headline']}\" vs target \"{t['headline']}\"")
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
                if target_removed_date(t_tl):
                    conflicts.append(f"date only on Muse ({s['date']}), but the target timeline shows its date was "
                                     "cleared on purpose; review")
                else:
                    additive.append(f"date only on Muse: {s['date']}")
            else:
                richer.append(f"date only on target ({t['date']}); kept")
        if "detail" in diffs:
            rel = detail_relation(s["detail"], t["detail"])
            rec["detail_relation"] = rel
            if rel in ("target_empty", "target_subset") and target_edited_detail(t_tl):
                conflicts.append("detail " + ("only on Muse" if rel == "target_empty" else "is longer on Muse")
                                 + ", but the target timeline shows its detail was edited; the text may have been "
                                   "removed on purpose")
            elif rel == "target_empty":
                additive.append("detail only on Muse")
            elif rel == "target_subset":
                additive.append("Muse detail extends target detail (whole lines)")
            elif rel == "wording":
                richer.append("detail differs only in case or spacing; target kept")
            elif rel in ("muse_empty", "muse_subset"):
                richer.append("target detail is richer; kept")
            elif rel == "different":
                conflicts.append("detail differs only in punctuation or symbols, which can change its meaning"
                                 if normalize_text(s["detail"]) == normalize_text(t["detail"])
                                 else "detail text differs on both sides")
        for f in ("area", "project"):
            if f in diffs:
                if s.get(f) and t.get(f):
                    conflicts.append(f"{f} differs: Muse '{s[f]}' vs target '{t[f]}'")
                elif s.get(f) and target_cleared(t_tl, f.capitalize()):
                    conflicts.append(f"{f} only on Muse ('{s[f]}'), but the target timeline shows its {f} was "
                                     "cleared on purpose; review")
                elif s.get(f):
                    additive.append(f"{f} only on Muse: '{s[f]}'")
                else:
                    richer.append(f"{f} only on target ('{t[f]}'); kept")
        muse_tags, tgt_tags = set(s["tags"]), set(t["tags"])
        removed = target_removed_tags(t_tl)
        new_tags = sorted(muse_tags - tgt_tags)
        deliberate = sorted(x for x in new_tags if x in removed)
        fresh = sorted(x for x in new_tags if x not in removed)
        if fresh:
            additive.append("tags only on Muse: " + ", ".join(fresh))
        if deliberate:
            conflicts.append("tags removed on the target on purpose (see its timeline): " + ", ".join(deliberate))
        if tgt_tags - muse_tags:
            richer.append("tags only on target (kept): " + ", ".join(sorted(tgt_tags - muse_tags)))
        if missing_notes:
            additive.append(f"{len(missing_notes)} timeline note(s) only on Muse")
        if conflicts:
            action = "CONFLICT_REVIEW"
        elif additive:
            action = "UPDATE_SAFE"
        elif richer:
            action = "SKIP_TARGET_RICHER"
        else:
            action = "SKIP_IDENTICAL"
            reasons.append("same headline, list, date, area, project, detail, tags; no new Muse notes")
        rec.update(action=action, reasons=conflicts + additive + richer + reasons)
        results.append(rec)
    return results


def planned_op(r, choice=None):
    """What apply does with one plan record: CREATE, UPDATE, HOLD or SKIP. The report and
    the apply step both use this, so the approved report shows exactly what is written."""
    if choice in ("skip", "target"):
        return "SKIP"
    if choice == "both" and r.get("own_card"):
        return "SKIP"  # it already has a card of its own; a second one would be a duplicate
    if r.get("source_problem"):
        return "HOLD"
    if choice == "both":
        return "CREATE"
    if choice == "muse":
        return "UPDATE"
    return {"CREATE": "CREATE", "UPDATE_SAFE": "UPDATE", "CONFLICT_REVIEW": "HOLD"}.get(r["action"], "SKIP")


# ----------------------------------------------------------------- report
def plan_options(args):
    """Every option that affects the plan. All of them are part of the approval."""
    return {"fuzzy": args.fuzzy,
            "target_url": args.target_url.rstrip("/"),
            "source_id": args.source_id,
            "resolve": sorted(f"{mid}={r['choice']}" + (f":{r['target_id']}" if r["target_id"] is not None else "")
                              for mid, r in parse_resolutions(args.resolve).items())}


def decisions_digest(rep):
    return digest({
        "items": [[str(r["muse_id"]), r["action"], r.get("resolution"), r["planned_op"], r.get("target_id"), r.get("target_candidates"),
                   sorted(r.get("reasons") or []),
                   [[n.get("created_at"), n.get("note")] for n in r.get("muse_only_notes") or []],
                   r.get("diff")] for r in rep["items"]],
        "areas": [[a["name"], a["action"], a.get("target_id")] for a in rep["areas"]["mapping"]],
        "projects": [[p["name"], p["action"], p.get("target_id"), p.get("muse_status")] for p in rep["projects"]["mapping"]],
    })


def build_report(args, src, snap, mode, resolutions=None):
    resolutions = resolutions or {}
    tgt = target_view(snap)
    prior = load_prior_map(args.state_dir, args.target_url, src["source_id"])
    areas, areas_target_only, projects, projects_target_only = build_name_maps(src, tgt, prior["pending_project_status"])
    results = reconcile(src, tgt, args.fuzzy, forced_targets(resolutions), {"areas": areas, "projects": projects},
                        prior["items"])
    for r in results:
        res = resolutions.get(str(r["muse_id"]))
        r["resolution"] = res["choice"] if res else None
        r["planned_op"] = planned_op(r, r["resolution"])
    tgt_tags = {norm_tag(t["name"]) for t in tgt["tags"]}
    src_tags = sorted({tg for s in src["items"] for tg in s["tags"]})
    matched_t = {r["target_id"] for r in results if "target_id" in r}
    counts = {a: sum(1 for r in results if r["action"] == a) for a in ACTIONS}
    by_list = {}
    for s in src["items"]:
        by_list[s["gtd_list"]] = by_list.get(s["gtd_list"], 0) + 1
    fp = src["source_fingerprint"]
    report = {
        "report_format": REPORT_FORMAT,
        "script_version": SCRIPT_VERSION,
        "generated_at": now_utc().isoformat(),
        "mode": mode,
        "options": plan_options(args),
        "source": {"path": src["source_path"], "format": src["source_format"], "sha256": src["source_sha256"],
                   "fingerprint": fp, "source_id": src["source_id"],
                   "legacy_schema": src.get("legacy", False),
                   "validation_problems": src.get("source_validation", {}),
                   "counts": {"areas": len(src["areas"]), "projects": len(src["projects"]),
                              "items": len(src["items"]), "items_by_list": by_list,
                              "timeline_entries": sum(len(v) for v in src["timelines"].values())}},
        "target": {"url": args.target_url, "fingerprint": snapshot_fingerprint(snap),
                   "counts": {"areas": len(tgt["areas"]), "projects": len(tgt["projects"]),
                              "items": len(tgt["items"]), "tags": len(tgt["tags"]), **tgt["counts"]},
                   "contract_features": {
                       "version_or_updated_by": target_supports_v2(tgt),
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
    report["approval"] = {
        "source_fingerprint": fp["sha256"],
        "target_fingerprint": report["target"]["fingerprint"],
        "options": report["options"],
        "script_version": SCRIPT_VERSION,
        "decisions_digest": decisions_digest(report),
    }
    report["approval"]["approval_hash"] = digest(report["approval"])
    return report


def plan_from_results(results, areas, projects):
    plan = []
    for a in areas:
        if a["action"].startswith("CREATE"):
            plan.append({"op": "POST /api/areas", "name": a["name"]})
    for p in projects:
        if p["action"].startswith("CREATE"):
            plan.append({"op": "POST /api/projects", "name": p["name"], "note": p.get("muse_note") or ""})
        elif p["action"] == "MAP_SET_STATUS":
            plan.append({"op": f"PATCH /api/projects/{p['target_id']}", "name": p["name"], "status": p["muse_status"]})
    for r in results:
        row = {"muse_id": r["muse_id"], "headline": r["headline"]}
        if r.get("resolution"):
            row["resolution"] = r["resolution"]
        if r["planned_op"] == "CREATE":
            plan.append({"op": "POST /api/items", **row})
        elif r["planned_op"] == "UPDATE":
            plan.append({"op": f"PATCH /api/items/{r.get('target_id')} (+tags/notes)", **row, "changes": r["reasons"]})
        elif r["planned_op"] == "HOLD":
            plan.append({"op": "HOLD (source problem)" if r.get("source_problem") else "HOLD (needs --resolve)", **row,
                         "reasons": r["reasons"]})
        elif r.get("resolution"):
            plan.append({"op": "SKIP (nothing written)", **row})
    return plan


def short(v, n=60):
    s = "" if v is None else (", ".join(map(str, v)) if isinstance(v, list) else str(v))
    s = s.replace("\n", " ")
    return s if len(s) <= n else s[: n - 1] + "…"


def print_summary(rep):
    s, t = rep["source"], rep["target"]
    print(f"GTD migration {'DRY RUN (read-only)' if rep['mode'] == 'dry-run' else rep['mode'].upper()}"
          f"  [script {rep.get('script_version')}]")
    print(f"  source : {s['path']}  [{s['format']}]  areas={s['counts']['areas']} projects={s['counts']['projects']} "
          f"items={s['counts']['items']} timeline={s['counts']['timeline_entries']}  source_id={s.get('source_id')}")
    print(f"  target : {t['url']}  areas={t['counts']['areas']} projects={t['counts']['projects']} "
          f"items={t['counts']['items']} tags={t['counts']['tags']}")
    print()
    print("Areas:    " + "; ".join(f"{a['name']} -> {a['action']}" + (f" #{a['target_id']}" if a.get("target_id") else "")
                                   for a in rep["areas"]["mapping"]))
    print("Projects: " + "; ".join(f"{p['name']} -> {p['action']}" + (f" #{p['target_id']}" if p.get("target_id") else "")
                                   + (" (note differs)" if p.get("note_note") else "")
                                   for p in rep["projects"]["mapping"]))
    if rep["tags"]["new_on_target"]:
        print("New tags: " + ", ".join(rep["tags"]["new_on_target"]))
    print()
    hdr = f"{'Muse#':<6} {'Action':<18} {'Target#':<8} {'Headline':<52} Reason"
    print(hdr)
    print("-" * len(hdr))
    for r in rep["items"]:
        tid = ('#' + str(r['target_id'])) if r.get('target_id') else (
            '?' + ','.join(map(str, r['target_candidates'])) if r.get('target_candidates') else '-')
        print(f"{str(r['muse_id']):<6} {r['action']:<18} {tid:<8} "
              f"{short(r['headline'], 52):<52} {short('; '.join(r['reasons']), 110)}")
        if r.get("resolution"):
            print(f"{'':<6} {'':<18} {'':<8}   · resolved as '{r['resolution']}': {r['planned_op']}")
        for f, d in (r.get("diff") or {}).items():
            print(f"{'':<6} {'':<18} {'':<8}   · {f}: muse={short(d['muse'], 70)!r} | target={short(d['target'], 70)!r}")
        for n in r.get("muse_only_notes") or []:
            print(f"{'':<6} {'':<18} {'':<8}   · muse-only note ({n['created_at']}): {short(n['note'], 90)}")
    sm = rep["summary"]
    print()
    print("Summary: " + "  ".join(f"{a}={sm[a]}" for a in ACTIONS)
          + f"  | muse items={sm['muse_items']}  target-only items={sm['target_only_items']}")
    if rep["mode"] == "dry-run":
        print("No writes were made to the target.")


# ----------------------------------------------------------------- resolutions
def parse_resolutions(vals):
    """--resolve MUSE_ID=CHOICE, CHOICE in target|muse|both|skip, or target:TID|muse:TID|both:TID."""
    out = {}
    for v in vals or []:
        m = re.match(r"^(.+?)=(target|muse|both|skip)(?::(\d+))?$", v.strip())
        if not m:
            raise MigrationError(f"bad --resolve '{v}', want MUSE_ID=target|muse|both|skip or MUSE_ID=target:TARGET_ID|muse:TARGET_ID")
        mid, choice, tid = m.group(1).strip(), m.group(2), m.group(3)
        if choice == "skip" and tid:
            raise MigrationError(f"bad --resolve '{v}': skip takes no target id")
        if mid in out:
            raise MigrationError(f"--resolve given twice for Muse item {mid}")
        out[mid] = {"choice": choice, "target_id": int(tid) if tid else None}
    return out


def forced_targets(resolutions):
    return {mid: r["target_id"] for mid, r in resolutions.items() if r["target_id"] is not None
            and r["choice"] in ("target", "muse")}


def check_resolutions(resolutions, rep):
    """Fail before any write on unknown ids or choices that do not apply."""
    by_id = {str(r["muse_id"]): r for r in rep["items"]}
    errs = []
    for mid, r in resolutions.items():
        rec = by_id.get(mid)
        if rec is None:
            errs.append(f"--resolve {mid}: no Muse item with this id")
            continue
        ch, tid = r["choice"], r["target_id"]
        if rec.get("source_invalid") and ch not in ("skip", "target"):
            errs.append(f"--resolve {mid}={ch}: item has a source problem; only skip/target are allowed")
        has_target = rec.get("target_id") is not None
        if tid is not None and ch == "both":
            errs.append(f"--resolve {mid}: both creates a separate card and takes no target id")
        elif tid is not None and not has_target and rec.get("target_candidates") is not None:
            errs.append(f"--resolve {mid}: cannot pair with target #{tid}: {'; '.join(rec['reasons'])}")
        elif ch == "muse" and not has_target:
            errs.append(f"--resolve {mid}=muse: no target item is paired; use muse:TARGET_ID, both or skip")
        if ch == "both" and has_target and rec["action"] != "CONFLICT_REVIEW" and not rec.get("own_card"):
            errs.append(f"--resolve {mid}=both: only for CONFLICT_REVIEW items")
    if errs:
        raise MigrationError("invalid --resolve:\n  " + "\n  ".join(errs))


# ----------------------------------------------------------------- apply
class Applier:
    def __init__(self, args, src, target, rep, logf, bdir):
        self.args, self.src, self.target, self.rep = args, src, target, rep
        self.bdir = bdir
        self.logf = logf
        self.stats = {"areas_created": 0, "projects_created": 0, "items_created": 0, "items_updated": 0,
                      "notes_added": 0, "tags_added": 0, "held": 0, "skipped": 0, "errors": 0,
                      "already_migrated": 0, "closed_without_closed_at": 0}
        self.id_map = {}
        self.prior = load_prior_map(args.state_dir, args.target_url, src["source_id"])
        self.versions = {}  # target item id -> version to expect on the next write
        self.src_by_id = {str(s["id"]): s for s in src["items"]}

    def log(self, msg):
        line = f"{now_utc().isoformat()} {msg}"
        self.logf.write(line + "\n")
        self.logf.flush()
        print(line)

    def save_map(self):
        write_json(os.path.join(self.bdir, "id-map.json"), self.id_map)
        save_prior_map(self.args.state_dir, self.args.target_url, self.src["source_id"], self.prior)

    def record(self, mid, tid, how):
        """Save after every item, so a killed run loses nothing."""
        self.id_map[mid] = self.prior["items"][mid] = {"target_id": tid, "how": how}
        self.save_map()

    # -- helpers
    def refresh_maps(self):
        snap = self.target.snapshot(with_timelines=True)
        tgt = target_view(snap)
        self.tgt = tgt
        self.area_ids, self.area_amb = {}, set()
        for a in tgt["areas"]:
            k = norm_name(a["name"])
            if k in self.area_ids:
                self.area_amb.add(k)
            self.area_ids[k] = a["id"]
        self.proj_ids, self.proj_amb = {}, set()
        for p in tgt["projects"]:
            k = norm_name(p["name"])
            if k in self.proj_ids:
                self.proj_amb.add(k)
            self.proj_ids[k] = p["id"]
        return snap

    def lookup(self, kind, name):
        """Return (id, problem). Never returns None silently for a named area/project."""
        if not name:
            return None, None
        ids, amb = (self.area_ids, self.area_amb) if kind == "area" else (self.proj_ids, self.proj_amb)
        k = norm_name(name)
        if k in amb:
            return None, f"{kind} '{name}' is ambiguous on the target"
        if k not in ids:
            return None, f"{kind} '{name}' not found on the target"
        return ids[k], None

    def write(self, method, path, body, idem, item_id=None):
        body = dict(body or {})
        body["actor"] = MIGRATION_ACTOR  # older backends ignore unknown fields
        if self.versions.get(item_id) is not None:
            body["expected_version"] = self.versions[item_id]
        # Same approved plan, operation and body -> same key. A new version or a new
        # approval is a new request and gets a new key.
        key = "mig-" + digest([self.src["source_id"], self.rep["approval"]["approval_hash"], idem, body])[:32]
        out = self.target.request(method, path, body, idem_key=key)
        if item_id is not None:
            self.track(item_id, out)
        return out

    def track(self, item_id, item):
        """Carry the version of the latest response into the next write to this item."""
        if isinstance(item, dict) and item.get("id") == item_id and item.get("version") is not None:
            self.versions[item_id] = item["version"]
        elif self.versions.get(item_id) is not None:  # a versioned backend that did not return the item
            self.versions[item_id] = (self.item_now(item_id) or {}).get("version")

    def item_now(self, tid):
        st = self.target.get("/api/state")
        return next((i for i in st["items"] if i["id"] == tid), None)

    def timeline_now(self, tid):
        return self.target.get(f"/api/items/{tid}/timeline") or []

    def add_notes(self, item_id, notes, muse_id):
        if not notes:
            return
        present = self.timeline_now(item_id)  # re-check right before writing (resume safety)
        for k, n in enumerate(muse_only_notes(notes, present, muse_id)):
            text = migrated_note_text(n, muse_id)
            self.write("POST", f"/api/items/{item_id}/notes", {"text": text},
                       f"note|{item_id}|{muse_id}|{k}", item_id)  # k keeps repeated identical notes apart
            self.stats["notes_added"] += 1
            self.log(f"  note -> target #{item_id}")

    def add_tags(self, item_id, names, have, why):
        for n in names:
            if n in have:
                continue
            self.write("POST", f"/api/items/{item_id}/tags", {"name": n, "note": why}, f"tag|{item_id}|{n}", item_id)
            self.stats["tags_added"] += 1
            self.log(f"  tag '{n}' -> target #{item_id}")

    def marker(self, verb, s, mid):
        return (f"{verb} from Muse Dash (item {mid}; source {self.src['source_id']}). "
                f"Original created_at {s.get('created_at') or 'unknown'}"
                + (f", closed_at {s.get('closed_at')}" if s.get("closed_at") else "") + ".")

    # -- main
    def run(self):
        self.refresh_maps()
        try:
            self.ensure_named()
        except (MigrationError, OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as e:
            self.stats["errors"] += 1
            self.log(f"ERROR creating areas/projects: {e}")
            return self.stats
        for r in self.rep["items"]:
            mid = str(r["muse_id"])
            try:
                self.apply_item(r, mid)
            except (MigrationError, OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as e:
                self.stats["errors"] += 1
                self.log(f"ERROR muse #{mid}: {type(e).__name__}: {e}")
        self.save_map()
        return self.stats

    def create_named(self, kind, name, body):
        """Create an area or project; if the response was lost, find what was created."""
        k = norm_name(name)
        try:
            return self.write("POST", f"/api/{kind}s", body, f"{kind}|{k}")
        except MigrationError as e:
            self.refresh_maps()
            row = next((x for x in self.tgt[f"{kind}s"] if norm_name(x["name"]) == k), None)
            if row is None:
                raise
            self.log(f"  recovered {kind} '{name}': created as #{row['id']} despite error ({e})")
            return row

    def set_project_status(self, p, row):
        body = {"status": p["muse_status"]}
        if row.get("version") is not None:
            body["expected_version"] = row["version"]
        self.write("PATCH", f"/api/projects/{row['id']}", body, f"project-status|{norm_name(p['name'])}")
        self.prior["pending_project_status"].pop(norm_name(p["name"]), None)
        self.save_map()
        self.log(f"set project '{p['name']}' (#{row['id']}) to {p['muse_status']}")

    def ensure_named(self):
        for a in self.rep["areas"]["mapping"]:
            k = norm_name(a["name"])
            if a["action"].startswith("CREATE") and k not in self.area_ids:
                r = self.create_named("area", a["name"], {"name": a["name"]})
                self.area_ids[k] = r["id"]
                self.stats["areas_created"] += 1
                self.log(f"created area '{a['name']}' -> #{r['id']}")
        for p in self.rep["projects"]["mapping"]:
            k = norm_name(p["name"])
            if p["action"].startswith("CREATE") and k not in self.proj_ids:
                body = {"name": p["name"]}
                if p.get("muse_note"):
                    body["note"] = p["muse_note"]
                needs_status = bool(p.get("muse_status")) and p["muse_status"] != "active"
                if needs_status:  # remembered first, so a later run can finish an interrupted one
                    self.prior["pending_project_status"][k] = p["muse_status"]
                    self.save_map()
                r = self.create_named("project", p["name"], body)
                self.proj_ids[k] = r["id"]
                self.stats["projects_created"] += 1
                self.log(f"created project '{p['name']}' -> #{r['id']}"
                         + (" (with note)" if p.get("muse_note") else ""))
                if needs_status:
                    self.set_project_status(p, r)
            elif p["action"] == "MAP_SET_STATUS":
                self.set_project_status(p, next(x for x in self.tgt["projects"] if x["id"] == p["target_id"]))

    def resolve_refs(self, s):
        aid, pa = self.lookup("area", s.get("area"))
        pid, pp = self.lookup("project", s.get("project"))
        probs = [x for x in (pa, pp) if x]
        return aid, pid, probs

    def create_item(self, s, mid, r):
        aid, pid, probs = self.resolve_refs(s)
        if probs:
            self.stats["held"] += 1
            self.log(f"HOLD muse #{mid}: " + "; ".join(probs))
            return
        mig_note = self.marker("Migrated", s, mid)
        body = {"headline": s["headline"], "detail": s["detail"], "area_id": aid, "project_id": pid,
                "gtd_list": s["gtd_list"], "date": s["date"], "note": mig_note}
        try:
            created = self.write("POST", "/api/items", body, f"create|{mid}")
        except MigrationError as e:
            # The response may have been lost after the server created the item: look for the
            # marker. The plan had no card with it, so one that exists now is ours.
            self.refresh_maps()
            found = sorted(link_index(self.src, self.tgt)[mid]["created"])
            if not found:
                raise
            created = next(t for t in self.tgt["items"] if t["id"] == found[0])
            self.log(f"  recovered muse #{mid}: created as target #{found[0]} despite error ({e})")
        nid = created["id"]
        self.record(mid, nid, "created")
        self.stats["items_created"] += 1
        self.log(f"CREATE muse #{mid} -> target #{nid} '{s['headline']}' ({s['gtd_list']})")
        if "version" not in created:  # not a versioned backend, or a create that returns only the id
            created = self.item_now(nid) or created
        self.versions[nid] = created.get("version")
        if s["gtd_list"] in CLOSED and not created.get("closed_at"):
            self.stats["closed_without_closed_at"] += 1
            self.log(f"  WARNING: target #{nid} is {s['gtd_list']} but has no closed_at: this backend does not set it "
                     f"on create. Its original closed_at ({s.get('closed_at') or 'unknown'}) is in the creation note")
        self.add_tags(nid, s["tags"], set(), mig_note)
        self.add_notes(nid, r["muse_notes"], mid)

    def apply_item(self, r, mid):
        s, op, choice = self.src_by_id[mid], r["planned_op"], r.get("resolution")
        if op == "CREATE":
            self.create_item(s, mid, r)
        elif op == "UPDATE":
            self.update_item(r, s, mid, choice)
        elif op == "HOLD":
            self.stats["held"] += 1
            self.log(f"HOLD muse #{mid} '{s['headline']}': "
                     + ("; ".join(r["reasons"]) if r.get("source_problem") else "conflict not resolved"))
        elif choice == "both":
            self.stats["already_migrated"] += 1
            self.log(f"SKIP muse #{mid}: 'both' already created its own card; nothing written")
        elif choice:
            self.stats["skipped"] += 1
            self.log(f"SKIP muse #{mid}: resolved as '{choice}' (target kept)")
        else:
            self.stats["skipped"] += 1
            self.log(f"SKIP muse #{mid} == target #{r.get('target_id')} "
                     f"({'identical' if r['action'] == 'SKIP_IDENTICAL' else 'target is richer'})")

    def update_item(self, r, s, mid, choice):
        tid = r.get("target_id")
        if tid is None:
            raise MigrationError("no paired target item to update")
        cur = self.item_now(tid)
        if cur is None:
            raise MigrationError(f"target item #{tid} disappeared")
        muse_wins = choice == "muse"
        if cur.get("version") is not None and r.get("target_version") is not None:
            changed = cur.get("version") != r.get("target_version")
        else:
            changed = cur.get("updated_at") != r.get("target_updated_at")
        if changed:
            self.stats["held"] += 1
            self.log(f"HOLD muse #{mid}: target #{tid} changed since the dry run")
            return
        self.versions[tid] = cur.get("version")
        why = self.marker("Merged", s, mid)
        patch, patch_note = {}, why
        if muse_wins and r.get("headline_conflict") and s["headline"]:
            patch["headline"] = s["headline"]
        if s["date"] and (not cur.get("date") or (muse_wins and s["date"] != cur.get("date"))):
            patch["date"] = s["date"]
        rel = detail_relation(s["detail"], cur.get("detail"))
        if rel in ("target_empty", "target_subset") or (rel == "different" and muse_wins):
            patch["detail"] = s["detail"]
            if cur.get("detail"):
                patch_note += f" Previous target detail: {cur.get('detail')}"
        aid, pid, probs = self.resolve_refs(s)
        if probs:
            self.stats["held"] += 1
            self.log(f"HOLD muse #{mid}: " + "; ".join(probs) + " (nothing written)")
            return
        if aid is not None and aid != cur.get("area_id") and (cur.get("area_id") is None or muse_wins):
            patch["area_id"] = aid
        if pid is not None and pid != cur.get("project_id") and (cur.get("project_id") is None or muse_wins):
            patch["project_id"] = pid
        if muse_wins and s["gtd_list"] != norm_list(cur.get("gtd_list")):
            patch["gtd_list"] = s["gtd_list"]
        before = self.stats["tags_added"] + self.stats["notes_added"]
        if patch:
            self.write("PATCH", f"/api/items/{tid}", {**patch, "note": patch_note}, f"patch|{mid}|{tid}", tid)
            self.log(f"UPDATE target #{tid} from muse #{mid}: {sorted(patch)}")
        # The plan never adds a deliberately removed tag unless the owner chose 'muse'.
        self.add_tags(tid, s["tags"], set(tags_of(cur)), why)
        self.add_notes(tid, r["muse_notes"], mid)
        if patch or self.stats["tags_added"] + self.stats["notes_added"] > before:
            self.stats["items_updated"] += 1
        else:
            self.stats["skipped"] += 1
            self.log(f"SKIP muse #{mid}: target #{tid} already has everything planned")
        self.record(mid, tid, "created" if r.get("own_card") else "merged")


def _map_path(state_dir, target_url, source_id):
    key = sha256_bytes((target_url.rstrip("/") + "|" + source_id).encode())[:16]
    return os.path.join(state_dir, "id-maps", f"{key}.json")


def load_prior_map(state_dir, target_url, source_id):
    """{"items": {muse_id: {target_id, how}}, "pending_project_status": {name: status}}."""
    try:
        with open(_map_path(state_dir, target_url, source_id), encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError):
        doc = {}
    if "items" not in doc:  # version 2.0.0: {muse_id: target_id}, created and merged not told apart
        doc = {"items": {str(k): {"target_id": v, "how": "unknown"} for k, v in doc.items()}}
    doc.setdefault("pending_project_status", {})
    return doc


def save_prior_map(state_dir, target_url, source_id, doc):
    p = _map_path(state_dir, target_url, source_id)
    makedirs_private(os.path.dirname(p))
    write_json(p, doc)


# ----------------------------------------------------------------- main
def verify_approval(approved, args, src, before, rep_now):
    if not isinstance(approved, dict) or approved.get("report_format") != REPORT_FORMAT:
        raise MigrationError("the approved report is not a v2 dry-run report from this script version; re-run the dry run")
    if approved.get("mode") != "dry-run":
        raise MigrationError(f"the approved report is not a dry run (mode={approved.get('mode')!r})")
    if not (approved.get("verification") or {}).get("target_unchanged"):
        raise MigrationError("the approved dry run did not confirm that the target stayed unchanged; re-run the dry run")
    if approved.get("script_version") != SCRIPT_VERSION:
        raise MigrationError("the approved report was made by a different script version; re-run the dry run")
    if (approved.get("source", {}).get("fingerprint") or {}).get("sha256") != src["source_fingerprint"]["sha256"]:
        raise MigrationError("source changed since the approved dry run (including uncheckpointed WAL content); "
                             "re-run the dry run")
    if approved.get("target", {}).get("fingerprint") != snapshot_fingerprint(before):
        raise MigrationError("target changed since the approved dry run; re-run the dry run")
    ao, no = approved.get("options") or {}, plan_options(args)
    for k in no:
        if ao.get(k) != no[k]:
            raise MigrationError(f"option --{k.replace('_', '-')} differs from the approved dry run "
                                 f"({ao.get(k)!r} vs {no[k]!r}); re-run the dry run with the options you want, "
                                 "then approve that report")
    if (approved.get("approval") or {}).get("decisions_digest") != rep_now["approval"]["decisions_digest"]:
        raise MigrationError("the recomputed plan differs from the approved dry-run plan; re-run the dry run")
    if approved["approval"] != rep_now["approval"]:
        raise MigrationError("the approved report's approval section does not match the recomputed one (edited report?)")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", required=True, help="Muse BUILD.md SQLite .db file or JSON export")
    ap.add_argument("--target-url", default=DEFAULT_TARGET, required=DEFAULT_TARGET is None)
    ap.add_argument("--token-env", default=DEFAULT_TOKEN_ENV)
    ap.add_argument("--token-header", default=DEFAULT_TOKEN_HEADER,
                    help="header carrying the API key (default x-cursor-app-token for Phase A; "
                         "use Authorization with --auth-scheme Bearer for Phase B)")
    ap.add_argument("--auth-scheme", default=None, help="optional scheme prefix, e.g. Bearer")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--dry-run", action="store_true", help="read-only comparison (default)")
    g.add_argument("--apply", action="store_true", help="write the planned changes to the target")
    ap.add_argument("--state-dir", default=None, help="private folder for reports, backups and id maps "
                    "(default ~/.local/state/gtd-migration)")
    ap.add_argument("--report", default=None, help="JSON report path for dry runs (default <state-dir>/dry-run-report.json)")
    ap.add_argument("--approve-report", help="dry-run report the owner approved; --apply refuses if the source "
                    "(incl. WAL), target, options (incl. --resolve) or plan changed since")
    ap.add_argument("--resolve", action="append",
                    help="decision for any Muse item: MUSE_ID=target|muse|both|skip, or MUSE_ID=target:TARGET_ID / "
                         "muse:TARGET_ID to pick among duplicates. target/skip = keep target, write nothing; "
                         "muse = merge Muse values into the paired target; both = create a separate card. "
                         "Pass the same set to the dry run and to --apply")
    ap.add_argument("--source-id", default=None,
                    help="stable id of this Muse board, so a later export is recognised as the same board "
                         "(default: derived from the content; the dry run prints it, reuse that value)")
    ap.add_argument("--fuzzy", type=float, default=0.88, help="fuzzy headline match threshold (default 0.88)")
    ap.add_argument("--backup-dir", default=None, help="backup root (default <state-dir>/backups)")
    ap.add_argument("--allow-repo-output", action="store_true",
                    help="allow reports/backups inside a git work tree (not recommended)")
    args = ap.parse_args(argv)
    mode = "apply" if args.apply else "dry-run"
    args.state_dir = os.path.abspath(os.path.expanduser(args.state_dir)) if args.state_dir else default_state_dir()

    try:
        resolutions = parse_resolutions(args.resolve)
        if args.source_id is not None and not SOURCE_ID_RE.match(args.source_id):
            raise MigrationError("--source-id must be 1-64 letters, digits, '-' or '_'")
        check_output_path(args.state_dir, args.allow_repo_output, "the id map and other state")
        src = load_source(args.source, args.source_id)
        target = Target(args.target_url, args.token_env, allow_writes=False,
                        token_header=args.token_header, auth_scheme=args.auth_scheme)
        before = target.snapshot(with_timelines=True)
        rep = build_report(args, src, before, mode, resolutions)
        check_resolutions(resolutions, rep)

        if mode == "dry-run":
            path = os.path.abspath(os.path.expanduser(args.report)) if args.report else \
                os.path.join(args.state_dir, "dry-run-report.json")
            check_output_path(path, args.allow_repo_output, "the dry-run report")
            makedirs_private(os.path.dirname(path))
            after = target.snapshot(with_timelines=True)
            rep["verification"] = {
                "target_fingerprint_before": snapshot_fingerprint(before),
                "target_fingerprint_after": snapshot_fingerprint(after),
                "target_unchanged": snapshot_fingerprint(before) == snapshot_fingerprint(after),
                "http_requests": target.requests,
                "http_methods_used": sorted({q["method"] for q in target.requests}),
            }
            write_json(path, rep)
            print_summary(rep)
            if resolutions:
                print("Pass the same --resolve set to --apply: " + " ".join(rep["options"]["resolve"]))
            print(f"Report: {path}")
            print(f"Approval hash: {rep['approval']['approval_hash']}")
            print(f"Target unchanged during dry run: {rep['verification']['target_unchanged']} "
                  f"(methods used: {', '.join(rep['verification']['http_methods_used'])}, "
                  f"{len(target.requests)} requests)")
            return 0 if rep["verification"]["target_unchanged"] else 3

        # ---- apply
        if not args.approve_report:
            raise MigrationError("--apply requires --approve-report <dry-run-report.json> that the owner approved")
        try:
            with open(args.approve_report, encoding="utf-8") as f:
                approved = json.load(f)
        except (OSError, ValueError) as e:
            raise MigrationError(f"cannot read --approve-report: {e}")
        verify_approval(approved, args, src, before, rep)
        backup_root = os.path.abspath(os.path.expanduser(args.backup_dir)) if args.backup_dir else \
            os.path.join(args.state_dir, "backups")
        check_output_path(backup_root, args.allow_repo_output, "backups")
        makedirs_private(backup_root)
        bdir = os.path.join(backup_root, f"{stamp()}-{uuid.uuid4().hex[:6]}")
        os.mkdir(bdir, 0o700)  # never share a folder with another run
        for ext in ("", "-wal", "-shm"):
            if os.path.exists(args.source + ext):
                copy_private(args.source + ext, os.path.join(bdir, "source-" + os.path.basename(args.source) + ext))
        write_json(os.path.join(bdir, "source-normalized.json"),
                   {k: src[k] for k in ("areas", "projects", "items", "timelines", "labels")})
        snap_before = to_snapshot_v1(before)
        write_json(os.path.join(bdir, "target-before.snapshot.json"), snap_before)
        with open(os.path.join(bdir, "target-before.snapshot.json"), encoding="utf-8") as f:
            reread = json.load(f)
        if not reread.get("checksum") == snap_before["checksum"] == snapshot_checksum(reread):
            raise MigrationError("backup snapshot verification failed; nothing was written")
        write_json(os.path.join(bdir, "pre-apply-report.json"), rep)
        with open_private(os.path.join(bdir, "RESTORE.txt")) as f:
            f.write(RESTORE_README)
        unresolved = [r for r in rep["items"] if r["planned_op"] == "HOLD"]
        print(f"Backups saved in {bdir}" + (f" ({len(unresolved)} unresolved items will be held)" if unresolved else ""))
        print("Pause other writers (UI, routines, agents) during --apply: until the backend enforces "
              "expected_version, concurrent edits cannot be fully prevented.")
        target.allow_writes = True
        stats = None
        try:
            with open_private(os.path.join(bdir, "apply-log.txt")) as logf:
                ap_ = Applier(args, src, target, rep, logf, bdir)
                stats = ap_.run()
        finally:
            try:
                after = Target(args.target_url, args.token_env, token_header=args.token_header,
                               auth_scheme=args.auth_scheme).snapshot(with_timelines=True)
                write_json(os.path.join(bdir, "target-after.snapshot.json"), to_snapshot_v1(after))
                rep_after = build_report(args, src, after, "post-apply")
                write_json(os.path.join(bdir, "post-apply-report.json"), rep_after)
                print("Apply stats: " + json.dumps(stats))
                print_summary(rep_after)
            except MigrationError as e:
                print(f"WARNING: could not save the after-snapshot: {e}", file=sys.stderr)
        return 0 if stats is not None and stats["errors"] == 0 else 4
    except MigrationError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2
    except (OSError, http.client.HTTPException) as e:
        print(f"ERROR: {type(e).__name__}: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
