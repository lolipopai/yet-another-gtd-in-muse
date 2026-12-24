#!/usr/bin/env python3
"""Tests for scripts/migrate_muse_to_shared.py against the reference server (server.js) and a
version-enforcing one (tests/strict_server.js), run locally with synthetic data. Never contacts a
deployed board. Needs Node >= 22.13 (first on PATH, or named by GTD_TEST_NODE) and `npm ci`."""
import urllib.error
import glob, json, os, re, shutil, socket, sqlite3, subprocess, sys, tempfile, time, unittest, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(ROOT, "scripts", "migrate_muse_to_shared.py")
SERVER_DIR = ROOT
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "scripts"))
from fixtures import build_muse_db  # noqa: E402
import migrate_muse_to_shared as M  # noqa: E402

NODE = os.environ.get("GTD_TEST_NODE", "node")


def node_problem():
    """Why the local servers cannot run here, or None. Checked once instead of timing out per test."""
    try:
        v = subprocess.run([NODE, "--version"], capture_output=True, text=True).stdout.strip()
    except OSError as e:
        return f"cannot run {NODE}: {e}"
    m = re.match(r"v(\d+)\.(\d+)", v)
    if not m or (int(m.group(1)), int(m.group(2))) < (22, 13):
        return f"{NODE} is {v or 'unknown'}; the server needs Node >= 22.13 (set PATH or GTD_TEST_NODE)"
    if not os.path.isdir(os.path.join(ROOT, "node_modules", "express")):
        return "dependencies are missing; run `npm ci` first"
    return None


NODE_PROBLEM = node_problem()

ENV_TOKEN = "TEST_TOKEN_NOT_A_SECRET"


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


class Server:
    def __init__(self, workdir, script="server.js"):
        self.port = free_port()
        self.db = os.path.join(workdir, f"target-{self.port}.db")
        env = dict(os.environ, PORT=str(self.port), GTD_DB=self.db)
        self.p = subprocess.Popen([NODE, script], cwd=SERVER_DIR, env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.url = f"http://127.0.0.1:{self.port}"
        for _ in range(100):
            try:
                self.get("/api/state"); return
            except Exception:
                time.sleep(0.1)
        self.close()
        raise RuntimeError("server did not start")

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(self.url + path, data=data, method=method,
                                   headers={"content-type": "application/json"})
        with urllib.request.urlopen(r, timeout=10) as resp:
            return json.loads(resp.read() or b"null")

    def get(self, p): return self.req("GET", p)
    def post(self, p, b): return self.req("POST", p, b)
    def patch(self, p, b): return self.req("PATCH", p, b)
    def state(self): return self.get("/api/state")
    def timeline(self, i): return self.get(f"/api/items/{i}/timeline")
    def item(self, headline):
        return [i for i in self.state()["items"] if i["headline"] == headline]

    def close(self):
        self.p.terminate(); self.p.wait(timeout=5)


@unittest.skipIf(NODE_PROBLEM, NODE_PROBLEM)
class Base(unittest.TestCase):
    SERVER = "server.js"

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="gtd-test-")
        self.state = os.path.join(self.tmp, "state")
        self.srv = Server(self.tmp, self.SERVER)
        self.cons = []

    def tearDown(self):
        for c in self.cons:
            try: c.close()
            except Exception: pass
        self.srv.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def muse(self, areas, projects, items, name="muse.db", wal=True):
        p = os.path.join(self.tmp, name)
        con = build_muse_db(p, areas, projects, items, wal=wal)
        if wal: self.cons.append(con)
        return p

    def run_script(self, *args, cwd=None):
        env = dict(os.environ, GTD_MIGRATION_STATE_DIR=self.state, TEST_TOKEN=ENV_TOKEN)
        cmd = [sys.executable, SCRIPT, "--target-url", self.srv.url, "--token-env", "TEST_TOKEN", *args]
        return subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=cwd or self.tmp)

    def dry(self, src, *extra, report="dry.json"):
        rp = os.path.join(self.tmp, report)
        r = self.run_script("--source", src, "--dry-run", "--report", rp, *extra)
        rep = json.load(open(rp)) if os.path.exists(rp) else None
        return r, rep, rp

    def apply(self, src, rp, *extra):
        return self.run_script("--source", src, "--apply", "--approve-report", rp, *extra)

    def actions(self, rep):
        return {str(i["muse_id"]): i["action"] for i in rep["items"]}

    def item_rec(self, rep, muse_id=1):
        return next(i for i in rep["items"] if i["muse_id"] == muse_id)

    def migrate(self, src, *extra, report="m.json"):
        """Dry run, approve and apply with the same options; both must succeed."""
        r, rep, rp = self.dry(src, *extra, report=report)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        a = self.apply(src, rp, *extra)
        self.assertEqual(a.returncode, 0, a.stdout + a.stderr)
        return rep, a

    def all_notes(self):
        out = []
        for i in self.srv.state()["items"]:
            out += [e.get("note") or "" for e in self.srv.timeline(i["id"])]
        return out

    def migrated_notes(self):
        return [n for n in self.all_notes() if n.startswith("[migrated from Muse Dash")]


def seed_target(srv):
    home = srv.post("/api/areas", {"name": "Home"})["id"]
    work = srv.post("/api/areas", {"name": "Work"})["id"]
    a = srv.post("/api/items", {"headline": "Water the plants", "area_id": home, "gtd_list": "doing",
                                "detail": "Kitchen herbs too"})
    b = srv.post("/api/items", {"headline": "Renew library card", "area_id": work, "gtd_list": "inbox"})
    return home, work, a, b


class TestDoubleApply(Base):
    def test_second_apply_adds_nothing(self):
        seed_target(self.srv)
        src = self.muse(["Home", "Work"], [("Garden", "active", "Spring plan")], [
            {"headline": "Water the plants", "detail": "Kitchen herbs too", "area": "Home", "list": "doing",
             "timeline": [("created", "Created in doing", "Source: test", "2026-01-10 09:00:00"),
                          ("note", "", "Use the small can for herbs.", "2026-01-11 09:00:00"),
                          ("date_changed", "Date: none -> 2026-01-20", "Moved, soil was wet.", "2026-01-12 09:00:00")]},
            {"headline": "Buy potting soil", "area": "Home", "list": "doing", "project": "Garden", "tags": ["errand"],
             "timeline": [("created", "Created", "", "2026-01-10 09:00:00"),
                          ("note", "", "Ask about peat-free.", "2026-01-10 10:00:00")]},
            {"headline": "Return library books", "area": "Work", "list": "done",
             "timeline": [("created", "Created", "", "2026-01-10 09:00:00"),
                          ("note", "", "Bring the tote bag.", "2026-01-10 10:00:00")]},
        ])
        r, rep, rp = self.dry(src)
        self.assertEqual(r.returncode, 0, r.stderr)
        acts = self.actions(rep)
        self.assertEqual(acts["1"], "UPDATE_SAFE", rep["items"][0])
        self.assertEqual(acts["2"], "CREATE")
        self.assertEqual(acts["3"], "CREATE")
        a1 = self.apply(src, rp)
        self.assertEqual(a1.returncode, 0, a1.stdout + a1.stderr)
        items_after_1 = len(self.srv.state()["items"])
        notes_1 = self.migrated_notes()
        self.assertEqual(len(notes_1), 4, notes_1)
        self.assertEqual(len(set(notes_1)), 4)
        # closed item created directly in done
        self.assertEqual(self.srv.item("Return library books")[0]["gtd_list"], "done")
        # project note preserved
        proj = [p for p in self.srv.state()["projects"] if p["name"] == "Garden"][0]
        self.assertEqual(proj["note"], "Spring plan")

        # second dry run: nothing to create or update
        r2, rep2, rp2 = self.dry(src, report="dry2.json")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        acts2 = self.actions(rep2)
        self.assertFalse([a for a in acts2.values() if a in ("CREATE", "UPDATE_SAFE")], acts2)

        # second apply with a fresh approval: 0 duplicates
        a2 = self.apply(src, rp2)
        self.assertEqual(a2.returncode, 0, a2.stdout + a2.stderr)
        self.assertEqual(len(self.srv.state()["items"]), items_after_1)
        self.assertEqual(sorted(self.migrated_notes()), sorted(notes_1))

        # third round for good measure
        r3, rep3, rp3 = self.dry(src, report="dry3.json")
        a3 = self.apply(src, rp3)
        self.assertEqual(a3.returncode, 0, a3.stdout + a3.stderr)
        self.assertEqual(len(self.srv.state()["items"]), items_after_1)
        self.assertEqual(len(self.migrated_notes()), 4)

    def test_old_v1_prefix_notes_recognised(self):
        _, _, a, _ = seed_target(self.srv)
        self.srv.post(f"/api/items/{a['id']}/notes", {"text": "[migrated from Muse Dash, item 1, 2026-01-11 09:00:00] Old note."})
        src = self.muse(["Home"], [], [
            {"headline": "Water the plants", "detail": "Kitchen herbs too", "area": "Home", "list": "doing",
             "timeline": [("note", "", "Old note.", "2026-01-11 09:00:00")]}])
        r, rep, rp = self.dry(src)
        self.assertEqual(rep["items"][0]["muse_only_notes"], [])
        self.assertIn(rep["items"][0]["action"], ("SKIP_IDENTICAL", "SKIP_TARGET_RICHER"))


class TestApproval(Base):
    def base_src(self):
        seed_target(self.srv)
        return self.muse(["Home"], [], [{"headline": "Buy stamps", "area": "Home", "list": "doing"}])

    def test_wal_change_detected(self):
        src = self.base_src()
        r, rep, rp = self.dry(src)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.exists(src + "-wal"), "fixture should be in WAL mode")
        main_before = open(src, "rb").read()
        con = self.cons[-1]
        con.execute("INSERT INTO items (headline, gtd_list) VALUES ('Unreviewed WAL item', 'doing')")
        con.commit()
        self.assertEqual(open(src, "rb").read(), main_before, "change should live in the WAL only")
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 2, a.stdout + a.stderr)
        self.assertIn("source changed", a.stderr)
        self.assertEqual(self.srv.item("Unreviewed WAL item"), [])
        self.assertEqual(self.srv.item("Buy stamps"), [])

    def test_fuzzy_change_detected(self):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [{"headline": "Water the plant", "area": "Home", "list": "doing"}])
        r, rep, rp = self.dry(src)
        a = self.apply(src, rp, "--fuzzy", "0.5")
        self.assertEqual(a.returncode, 2, a.stdout + a.stderr)
        self.assertIn("--fuzzy", a.stderr)

    def test_not_a_dry_run_report_refused(self):
        src = self.base_src()
        r, rep, rp = self.dry(src)
        d = json.load(open(rp)); d["mode"] = "post-apply"; json.dump(d, open(rp, "w"))
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 2)
        self.assertIn("not a dry run", a.stderr)

    def test_target_change_detected(self):
        src = self.base_src()
        r, rep, rp = self.dry(src)
        self.srv.post("/api/items", {"headline": "Something new on target"})
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 2)
        self.assertIn("target changed", a.stderr)

    def test_dry_run_is_read_only(self):
        src = self.base_src()
        before = self.srv.state()
        r, rep, rp = self.dry(src)
        self.assertEqual(r.returncode, 0)
        self.assertEqual({q["method"] for q in rep["verification"]["http_requests"]}, {"GET"})
        self.assertEqual(before["items"], self.srv.state()["items"])


class TestResolve(Base):
    def test_skip_on_create_and_unknown_id(self):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [{"headline": "Buy stamps", "area": "Home", "list": "doing"},
                                       {"headline": "Book dentist", "area": "Home", "list": "doing"}])
        r, rep, rp = self.dry(src)
        self.assertEqual(self.actions(rep), {"1": "CREATE", "2": "CREATE"})
        self.migrate(src, "--resolve", "1=skip")
        self.assertEqual(self.srv.item("Buy stamps"), [])
        self.assertEqual(len(self.srv.item("Book dentist")), 1)
        r, rep, _ = self.dry(src, "--resolve", "999=skip", report="d2.json")
        self.assertEqual(r.returncode, 2)
        self.assertIn("no Muse item", r.stderr)
        self.assertIsNone(rep, "an invalid --resolve must not leave a report to approve")

    def test_muse_without_target_rejected(self):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [{"headline": "Buy stamps", "area": "Home", "list": "doing"}])
        r, _, _ = self.dry(src, "--resolve", "1=muse")
        self.assertEqual(r.returncode, 2)
        self.assertIn("no target item is paired", r.stderr)
        self.assertEqual(self.srv.item("Buy stamps"), [])


class TestDuplicates(Base):
    def test_duplicate_headline_pairing(self):
        self.srv.post("/api/items", {"headline": "Pay rent", "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Pay rent", "list": "done"},
                                 {"headline": "Pay rent", "list": "doing"}])
        r, rep, rp = self.dry(src)
        acts = self.actions(rep)
        self.assertEqual(acts["2"], "SKIP_IDENTICAL", rep["items"])
        self.assertNotEqual(acts["1"], "CREATE", rep["items"])
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 0, a.stdout + a.stderr)
        rents = self.srv.item("Pay rent")
        self.assertEqual(len([i for i in rents if i["gtd_list"] == "doing"]), 1, rents)

    def test_choose_target_id(self):
        t1 = self.srv.post("/api/items", {"headline": "Call plumber", "gtd_list": "doing"})
        t2 = self.srv.post("/api/items", {"headline": "Call plumber", "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Call plumber", "list": "doing",
                                  "timeline": [("note", "", "Ask about the valve.", "2026-01-11 09:00:00")]}])
        r, rep, rp = self.dry(src)
        self.assertEqual(rep["items"][0]["action"], "CONFLICT_REVIEW")
        self.assertEqual(sorted(rep["items"][0]["target_candidates"]), sorted([t1["id"], t2["id"]]))
        self.migrate(src, "--resolve", f"1=muse:{t2['id']}")
        self.assertEqual(len(self.srv.item("Call plumber")), 2)
        self.assertTrue(any("Ask about the valve." in (e.get("note") or "") for e in self.srv.timeline(t2["id"])))
        self.assertFalse(any("Ask about the valve." in (e.get("note") or "") for e in self.srv.timeline(t1["id"])))


class TestMatching(Base):
    def test_emoji_headlines_do_not_match(self):
        self.srv.post("/api/items", {"headline": "🎉", "gtd_list": "doing"})
        self.srv.post("/api/areas", {"name": "🏠"})
        src = self.muse(["💼"], [], [{"headline": "🔥", "list": "doing", "area": "💼"}])
        r, rep, rp = self.dry(src)
        self.assertEqual(rep["items"][0]["action"], "CREATE")
        self.assertEqual(rep["areas"]["mapping"][0]["action"], "CREATE")

    def test_substring_detail_is_not_containment(self):
        self.srv.post("/api/items", {"headline": "Pay invoice", "detail": "do not pay $500", "gtd_list": "doing"})
        self.srv.post("/api/items", {"headline": "Call office", "detail": "Call at 5", "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Pay invoice", "detail": "pay $50", "list": "doing"},
                                 {"headline": "Call office", "detail": "Do not call at 500 Main", "list": "doing"}])
        r, rep, rp = self.dry(src)
        acts = self.actions(rep)
        self.assertEqual(acts["1"], "CONFLICT_REVIEW", rep["items"])
        self.assertEqual(acts["2"], "CONFLICT_REVIEW", rep["items"])

    def test_deliberate_removals_go_to_review(self):
        it = self.srv.post("/api/items", {"headline": "Submit form", "gtd_list": "doing", "date": "2026-02-01"})
        self.srv.patch(f"/api/items/{it['id']}/date", {"date": None, "note": "dropped on purpose"})
        self.srv.post(f"/api/items/{it['id']}/tags", {"name": "waiting"})
        tag = [t for t in self.srv.item("Submit form")[0]["tags"] if t["name"] == "waiting"][0]
        self.srv.req("DELETE", f"/api/items/{it['id']}/tags/{tag['id']}")
        src = self.muse([], [], [{"headline": "Submit form", "list": "doing", "date": "2026-02-01", "tags": ["waiting"]}])
        r, rep, rp = self.dry(src)
        self.assertEqual(rep["items"][0]["action"], "CONFLICT_REVIEW", rep["items"][0])
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 0, a.stdout + a.stderr)
        cur = self.srv.item("Submit form")[0]
        self.assertIsNone(cur["date"])
        self.assertEqual(cur["tags"], [])

    def test_invalid_source_values_flagged_in_dry_run(self):
        src = self.muse([], [], [{"headline": "Bad date", "list": "doing", "date": "2026-02-31"},
                                 {"headline": "", "list": "doing"}])
        r, rep, rp = self.dry(src)
        self.assertEqual(self.actions(rep), {"1": "CONFLICT_REVIEW", "2": "CONFLICT_REVIEW"})


class TestProjects(Base):
    def test_ambiguous_project_never_clears_target(self):
        p1 = self.srv.post("/api/projects", {"name": "Dup"})
        p2 = self.srv.post("/api/projects", {"name": "dup"})
        it = self.srv.post("/api/items", {"headline": "Plan trip", "gtd_list": "doing", "project_id": p1["id"]})
        src = self.muse([], [("Dup", "active", "")], [{"headline": "Plan trip", "list": "sent", "project": "Dup"}])
        r, rep, rp = self.dry(src)
        self.assertEqual(rep["items"][0]["action"], "CONFLICT_REVIEW", rep["items"][0])
        self.migrate(src, "--resolve", "1=muse")
        self.assertEqual(self.srv.item("Plan trip")[0]["project_id"], p1["id"])

    def test_undeclared_project_created(self):
        src = os.path.join(self.tmp, "muse.json")
        json.dump({"areas": [], "projects": [], "items": [
            {"id": 1, "headline": "Fix sink", "gtd_list": "doing", "project": "Kitchen repair"}]}, open(src, "w"))
        r, rep, rp = self.dry(src)
        self.assertEqual(r.returncode, 0, r.stderr)
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 0, a.stdout + a.stderr)
        projs = {p["name"]: p["id"] for p in self.srv.state()["projects"]}
        self.assertIn("Kitchen repair", projs)
        self.assertEqual(self.srv.item("Fix sink")[0]["project_id"], projs["Kitchen repair"])


class TestOutputs(Base):
    def test_default_outputs_outside_repo(self):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [{"headline": "Buy stamps", "area": "Home", "list": "doing"}])
        repo = os.path.join(self.tmp, "repo", "scripts")
        os.makedirs(repo); os.makedirs(os.path.join(self.tmp, "repo", ".git"))
        env_state = os.path.join(self.tmp, "elsewhere")
        env = dict(os.environ, GTD_MIGRATION_STATE_DIR=env_state, TEST_TOKEN=ENV_TOKEN)
        r = subprocess.run([sys.executable, SCRIPT, "--source", src, "--target-url", self.srv.url,
                            "--token-env", "TEST_TOKEN", "--dry-run"], capture_output=True, text=True, env=env, cwd=repo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.exists(os.path.join(env_state, "dry-run-report.json")))
        self.assertEqual(oct(os.stat(env_state).st_mode & 0o777), "0o700")
        self.assertEqual(sorted(os.listdir(repo)), [])
        r = subprocess.run([sys.executable, SCRIPT, "--source", src, "--target-url", self.srv.url,
                            "--token-env", "TEST_TOKEN", "--dry-run", "--report", os.path.join(repo, "r.json")],
                           capture_output=True, text=True, env=env, cwd=repo)
        self.assertEqual(r.returncode, 2)
        self.assertIn("git work tree", r.stderr)

    def test_backup_is_snapshot_v1(self):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [{"headline": "Buy stamps", "area": "Home", "list": "doing"}])
        r, rep, rp = self.dry(src)
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 0, a.stdout + a.stderr)
        bdir = os.path.join(self.state, "backups")
        runs = os.listdir(bdir)
        self.assertEqual(len(runs), 1)
        snap = json.load(open(os.path.join(bdir, runs[0], "target-before.snapshot.json")))
        self.assertEqual(snap["format"], "gtd-snapshot/1")
        for t in ("areas", "projects", "items", "tags", "item_tags", "timeline", "config"):
            self.assertIn(t, snap)
        self.assertTrue(os.path.exists(os.path.join(bdir, runs[0], "RESTORE.txt")))
        self.assertTrue(os.path.exists(os.path.join(bdir, runs[0], "target-after.snapshot.json")))
        self.assertEqual(snap["checksum"], M.snapshot_checksum(snap))
        self.assertFalse(os.path.exists(os.path.join(ROOT, "scripts", "backups")))


class TestActorAndHttp(Base):
    def test_actor_sent_on_every_write(self):
        # proxy that records bodies
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        seed_target(self.srv)
        src = self.muse(["Home", "Garden"], [], [
            {"headline": "Water the plants", "detail": "Kitchen herbs too", "area": "Home", "list": "doing",
             "timeline": [("note", "", "Use the small can.", "2026-01-11 09:00:00")]},
            {"headline": "Buy seeds", "area": "Garden", "list": "doing", "tags": ["errand"]}])
        seen = []
        upstream = self.srv.url

        class P(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def fwd(self):
                n = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(n) if n else None
                if self.command != "GET":
                    seen.append({"method": self.command, "path": self.path,
                                 "body": json.loads(body or b"{}"), "idem": self.headers.get("Idempotency-Key")})
                rq = urllib.request.Request(upstream + self.path, data=body, method=self.command,
                                            headers={"content-type": "application/json"})
                try:
                    with urllib.request.urlopen(rq) as resp:
                        code, data, ct = resp.status, resp.read(), resp.headers.get("content-type")
                except urllib.error.HTTPError as e:
                    code, data, ct = e.code, e.read(), e.headers.get("content-type")
                self.send_response(code); self.send_header("content-type", ct or "application/json")
                self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)
            do_GET = do_POST = do_PATCH = do_DELETE = fwd
        port = free_port()
        proxy = ThreadingHTTPServer(("127.0.0.1", port), P)
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        try:
            env = dict(os.environ, GTD_MIGRATION_STATE_DIR=self.state, TEST_TOKEN=ENV_TOKEN)
            rp = os.path.join(self.tmp, "p.json")
            base = [sys.executable, SCRIPT, "--source", src, "--target-url", f"http://127.0.0.1:{port}", "--token-env", "TEST_TOKEN"]
            r = subprocess.run(base + ["--dry-run", "--report", rp], capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            r = subprocess.run(base + ["--apply", "--approve-report", rp], capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        finally:
            proxy.shutdown()
        self.assertGreaterEqual(len(seen), 4, seen)
        for w in seen:
            self.assertEqual(w["body"].get("actor"), "migration", w)
            self.assertTrue(w["idem"], w)

    def test_plain_http_remote_refused(self):
        src = self.muse([], [], [{"headline": "x"}])
        env = dict(os.environ, GTD_MIGRATION_STATE_DIR=self.state, TEST_TOKEN=ENV_TOKEN)
        r = subprocess.run([sys.executable, SCRIPT, "--source", src, "--target-url", "http://example.invalid",
                            "--token-env", "TEST_TOKEN"], capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2)
        self.assertIn("plain HTTP", r.stderr)

    def test_connection_refused_clean_error(self):
        src = self.muse([], [], [{"headline": "x"}])
        env = dict(os.environ, GTD_MIGRATION_STATE_DIR=self.state, TEST_TOKEN=ENV_TOKEN)
        r = subprocess.run([sys.executable, SCRIPT, "--source", src, "--target-url", f"http://127.0.0.1:{free_port()}",
                            "--token-env", "TEST_TOKEN"], capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2)
        self.assertNotIn("Traceback", r.stderr)
        self.assertIn("ERROR", r.stderr)



class FaultProxy:
    """Forwards to the reference server; can drop the response of the Nth matching write
    after the upstream has processed it, or rewrite its status code."""
    def __init__(self, upstream):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.upstream = upstream
        self.rules = []  # dict(method, path_suffix, nth, action)
        self.counts = {}
        self.writes = []
        outer = self

        class P(BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def fwd(self):
                n = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(n) if n else None
                drop, status_override = False, None
                if self.command != "GET":
                    outer.writes.append((self.command, self.path))
                    for i, r in enumerate(outer.rules):
                        if r["method"] == self.command and self.path.endswith(r["suffix"]) and \
                                (r.get("path") is None or self.path == r["path"]):
                            outer.counts[i] = outer.counts.get(i, 0) + 1
                            if outer.counts[i] == r["nth"]:
                                drop = r["action"] == "drop"
                                status_override = r.get("status")
                                if r["action"] == "fail":
                                    data = b'{"error": "injected failure"}'
                                    self.send_response(500); self.send_header("content-type", "application/json")
                                    self.send_header("content-length", str(len(data))); self.end_headers()
                                    self.wfile.write(data)
                                    return
                rq = urllib.request.Request(outer.upstream + self.path, data=body, method=self.command,
                                            headers={"content-type": "application/json"})
                try:
                    with urllib.request.urlopen(rq) as resp:
                        code, data, ct = resp.status, resp.read(), resp.headers.get("content-type")
                except urllib.error.HTTPError as e:
                    code, data, ct = e.code, e.read(), e.headers.get("content-type")
                if drop:
                    self.close_connection = True
                    try: self.connection.close()
                    except Exception: pass
                    return
                self.send_response(status_override or code)
                self.send_header("content-type", ct or "application/json")
                self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)
            do_GET = do_POST = do_PATCH = do_DELETE = fwd
        self.port = free_port()
        self.httpd = ThreadingHTTPServer(("127.0.0.1", self.port), P)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.port}"

    def close(self):
        self.httpd.shutdown()


class TestPartialFailure(Base):
    def run_via(self, proxy, *args):
        env = dict(os.environ, GTD_MIGRATION_STATE_DIR=self.state, TEST_TOKEN=ENV_TOKEN)
        return subprocess.run([sys.executable, SCRIPT, "--target-url", proxy.url, "--token-env", "TEST_TOKEN", *args],
                              capture_output=True, text=True, env=env, cwd=self.tmp)

    def scenario(self, rule):
        seed_target(self.srv)
        src = self.muse(["Home"], [], [
            {"headline": "Buy seeds", "area": "Home", "list": "doing", "tags": ["errand"],
             "timeline": [("note", "", "Heirloom only.", "2026-01-10 10:00:00")]},
            {"headline": "File taxes", "area": "Home", "list": "done",
             "timeline": [("note", "", "Use last year's folder.", "2026-01-10 10:00:00")]},
        ])
        proxy = FaultProxy(self.srv.url)
        proxy.rules = [rule]
        try:
            rp = os.path.join(self.tmp, "f.json")
            r = self.run_via(proxy, "--source", src, "--dry-run", "--report", rp)
            self.assertEqual(r.returncode, 0, r.stderr)
            a1 = self.run_via(proxy, "--source", src, "--apply", "--approve-report", rp)
            self.assertNotIn("Traceback", a1.stderr + a1.stdout)
            bdir = os.path.join(self.state, "backups")
            run = os.listdir(bdir)[0]
            self.assertTrue(os.path.exists(os.path.join(bdir, run, "target-after.snapshot.json")),
                            "after-snapshot must be written even after a failure")
            # resume: fresh dry run + apply
            rp2 = os.path.join(self.tmp, "f2.json")
            r2 = self.run_via(proxy, "--source", src, "--dry-run", "--report", rp2)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            a2 = self.run_via(proxy, "--source", src, "--apply", "--approve-report", rp2)
            self.assertEqual(a2.returncode, 0, a2.stdout + a2.stderr)
        finally:
            proxy.close()
        self.assertEqual(len(self.srv.item("Buy seeds")), 1, self.srv.state()["items"])
        self.assertEqual(len(self.srv.item("File taxes")), 1)
        self.assertEqual(self.srv.item("File taxes")[0]["gtd_list"], "done")
        notes = self.migrated_notes()
        self.assertEqual(len(notes), 2, notes)
        self.assertEqual(len(set(notes)), 2)

    def test_dropped_create_response(self):
        self.scenario({"method": "POST", "suffix": "", "path": "/api/items", "nth": 1, "action": "drop"})

    def test_201_created_is_success(self):
        self.scenario({"method": "POST", "suffix": "", "path": "/api/items", "nth": 1, "action": "status", "status": 201})

    def test_dropped_note_response(self):
        self.scenario({"method": "POST", "suffix": "/notes", "nth": 1, "action": "drop"})


class TestResolveBinding(Base):
    """Apply writes exactly what the approved report shows, --resolve included."""

    def test_different_resolve_rejected(self):
        src = self.muse([], [], [{"headline": "Buy stamps", "list": "doing"}, {"headline": "Book dentist", "list": "doing"}])
        for approved, applied in ((["1=skip"], []), ([], ["1=skip"]), (["1=skip"], ["2=skip"]),
                                  (["1=skip"], ["1=target"]), (["1=skip"], ["1=skip", "2=skip"])):
            with self.subTest(approved=approved, applied=applied):
                flags = lambda xs: [y for x in xs for y in ("--resolve", x)]
                r, rep, rp = self.dry(src, *flags(approved))
                self.assertEqual(r.returncode, 0, r.stderr)
                a = self.apply(src, rp, *flags(applied))
                self.assertEqual(a.returncode, 2, a.stdout + a.stderr)
                self.assertIn("--resolve differs from the approved dry run", a.stderr)
                self.assertEqual(self.srv.state()["items"], [])

    def test_resolve_is_in_plan_and_hash_and_order_does_not_matter(self):
        src = self.muse([], [], [{"headline": "Buy stamps", "list": "doing"}, {"headline": "Book dentist", "list": "doing"}])
        _, plain, _ = self.dry(src)
        r, rep, rp = self.dry(src, "--resolve", "1=skip", "--resolve", "2=target", report="r.json")
        self.assertNotEqual(plain["approval"]["approval_hash"], rep["approval"]["approval_hash"])
        self.assertEqual({p["op"] for p in rep["apply_plan"]}, {"SKIP (nothing written)"})
        a = self.apply(src, rp, "--resolve", "2=target", "--resolve", "1=skip")
        self.assertEqual(a.returncode, 0, a.stderr)
        self.assertEqual(self.srv.state()["items"], [])

    def test_resolve_that_changes_another_item_needs_new_approval(self):
        t = self.srv.post("/api/items", {"headline": "Renew the car insurance", "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Totally other thing", "list": "doing"},
                                 {"headline": "Renew car insurance", "list": "doing"}])
        r, rep, rp = self.dry(src)
        self.assertEqual(self.actions(rep), {"1": "CREATE", "2": "CONFLICT_REVIEW"})
        a = self.apply(src, rp, "--resolve", f"1=muse:{t['id']}")
        self.assertEqual(a.returncode, 2, a.stdout + a.stderr)
        self.assertEqual(len(self.srv.state()["items"]), 1)
        _, rep, _ = self.dry(src, "--resolve", f"1=muse:{t['id']}", report="d2.json")
        self.assertEqual(self.item_rec(rep, 2)["planned_op"], "CREATE", "the side effect is visible before approval")

    def test_edited_approval_rejected(self):
        src = self.muse([], [], [{"headline": "Buy stamps", "list": "doing"}])
        _, rep, rp = self.dry(src, "--resolve", "1=skip")
        rep["options"]["resolve"] = rep["approval"]["options"]["resolve"] = []
        with open(rp, "w") as f:
            json.dump(rep, f)
        a = self.apply(src, rp)
        self.assertEqual(a.returncode, 2, a.stdout + a.stderr)
        self.assertEqual(self.srv.state()["items"], [])


class TestBothAfterMerge(Base):
    def test_both_creates_new_card_and_leaves_merged_one_alone(self):
        t = self.srv.post("/api/items", {"headline": "Call bank", "gtd_list": "doing", "date": "2026-02-01"})
        src = self.muse([], [], [{"headline": "Call bank", "list": "doing", "date": "2026-02-01", "tags": ["phone"]}])
        self.migrate(src)
        merged = self.srv.item("Call bank")
        self.assertEqual([x["name"] for x in merged[0]["tags"]], ["phone"])
        self.srv.req("DELETE", f"/api/items/{t['id']}/tags/{merged[0]['tags'][0]['id']}")
        self.srv.patch(f"/api/items/{t['id']}/date", {"date": "2026-03-01"})
        before, tl_before = self.srv.item("Call bank")[0], self.srv.timeline(t["id"])

        self.migrate(src, "--resolve", "1=both", report="m2.json")
        cards = {i["id"]: i for i in self.srv.item("Call bank")}
        self.assertEqual(len(cards), 2)
        self.assertEqual(cards.pop(t["id"]), before, "the merged card must not change")
        self.assertEqual(self.srv.timeline(t["id"]), tl_before)
        new = list(cards.values())[0]
        self.assertEqual((new["date"], [x["name"] for x in new["tags"]]), ("2026-02-01", ["phone"]))

        # the new card is now this item's own card: repeating 'both' writes nothing
        self.srv.req("DELETE", f"/api/items/{new['id']}/tags/{new['tags'][0]['id']}")
        for n, extra in enumerate(([], ["--resolve", "1=both"])):
            rep, _ = self.migrate(src, *extra, report=f"again{n}.json")
            self.assertEqual(self.item_rec(rep)["target_id"], new["id"])
            self.assertEqual(len(self.srv.item("Call bank")), 2)
            self.assertEqual(self.srv.item("Call bank")[1]["tags"], [])


class StrictBase(Base):
    SERVER = "tests/strict_server.js"

    def req(self, method, path, body, version=None):
        """A write by the board's owner, following the contract."""
        r = urllib.request.Request(self.srv.url + path, method=method, headers={
            "content-type": "application/json", "idempotency-key": os.urandom(8).hex()},
            data=json.dumps({**body, **({"expected_version": version} if version else {})}).encode())
        with urllib.request.urlopen(r, timeout=10) as resp:
            return json.loads(resp.read())


class TestVersionedBackend(StrictBase):
    def test_sequential_writes_carry_the_version(self):
        self.req("POST", "/api/items", {"headline": "Plan party", "gtd_list": "doing"})
        notes = [("note", "", f"Idea {n}", f"2026-01-1{n} 09:00:00") for n in range(1, 4)]
        src = self.muse(["Home"], [("Old", "done", "Kept note")], [
            {"headline": "Plan party", "list": "doing", "detail": "Balloons", "tags": ["a", "b", "c"], "timeline": notes},
            {"headline": "Fresh card", "list": "done", "area": "Home", "project": "Old", "tags": ["a", "b"], "timeline": notes}])
        rep, a = self.migrate(src)
        self.assertEqual(self.actions(rep), {"1": "UPDATE_SAFE", "2": "CREATE"})
        self.assertNotIn("ERROR", a.stdout)
        self.assertEqual([x["name"] for x in self.srv.item("Plan party")[0]["tags"]], ["a", "b", "c"])
        self.assertEqual([x["name"] for x in self.srv.item("Fresh card")[0]["tags"]], ["a", "b"])
        self.assertEqual(len(self.migrated_notes()), 6)
        self.assertEqual(self.srv.state()["projects"][0]["status"], "done")
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(set(self.actions(rep).values()), {"SKIP_IDENTICAL"}, rep["items"])

    def test_repeated_identical_notes_are_not_replayed(self):
        same = ("note", "", "Left voicemail", "2026-01-11 09:00:00")
        src = self.muse([], [], [{"headline": "Call office", "list": "doing", "timeline": [same, same]}])
        self.migrate(src)
        self.assertEqual(len(self.migrated_notes()), 2)


class TestNotes(Base):
    VM = [("note", "", "Left voicemail", f"2026-01-{d} 09:00:00") for d in (11, 15)]

    def test_native_note_accounts_for_only_one(self):
        t = self.srv.post("/api/items", {"headline": "Call office", "gtd_list": "doing"})
        for text in ("Left voicemail", "👎"):
            self.srv.post(f"/api/items/{t['id']}/notes", {"text": text})
        src = self.muse([], [], [{"headline": "Call office", "list": "doing",
                                  "timeline": self.VM + [("note", "", "👍", "2026-01-16 09:00:00")]}])
        rep, _ = self.migrate(src)
        self.assertEqual([n["note"] for n in self.item_rec(rep)["muse_only_notes"]], ["Left voicemail", "👍"])
        self.assertEqual(len(self.migrated_notes()), 2)
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.item_rec(rep)["action"], "SKIP_IDENTICAL")

    def test_same_note_and_time_on_two_entries(self):
        # one edit that changed two fields leaves two entries with the same note and time
        src = self.muse([], [], [{"headline": "Call office", "list": "doing", "timeline": [
            ("date_changed", "Date: none -> 2026-02-01", "They moved it", "2026-01-11 09:00:00"),
            ("moved", "GTD list: inbox -> doing", "They moved it", "2026-01-11 09:00:00")] + [self.VM[0]] * 2}])
        self.migrate(src)
        self.assertEqual(len(self.migrated_notes()), 4)
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.item_rec(rep)["muse_only_notes"], [])
        self.assertEqual(len(self.migrated_notes()), 4)

    def test_resume_after_dropped_first_of_two_same_notes(self):
        src = self.muse([], [], [{"headline": "Call office", "list": "doing", "timeline": self.VM}])
        proxy = FaultProxy(self.srv.url)
        proxy.rules = [{"method": "POST", "suffix": "/notes", "nth": 1, "action": "drop"}]
        self.addCleanup(proxy.close)
        direct, self.srv.url = self.srv.url, proxy.url
        _, _, rp = self.dry(src)
        self.assertEqual(self.apply(src, rp).returncode, 4)
        self.migrate(src, report="m2.json")
        self.srv.url = direct
        notes = self.migrated_notes()
        self.assertEqual((len(notes), len(set(notes))), (2, 2), notes)


class TestSymbols(Base):
    def test_symbol_only_differences_are_not_identical(self):
        for h, d in (("Mood", ""), ("Learn C", ""), ("Alert", "temp > 5"), ("Limits", "temp > 5\nCall me"), ("Tidy Up", "")):
            self.srv.post("/api/items", {"headline": h, "detail": d, "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Mood", "detail": "🔥", "list": "doing"}, {"headline": "Learn C#", "list": "doing"},
                                 {"headline": "Alert", "detail": "temp < 5", "list": "doing"},
                                 {"headline": "Limits", "detail": "temp < 5\nCall me\nToday", "list": "doing"},
                                 {"headline": "Tidy up", "list": "doing"}])
        r, rep, _ = self.dry(src)
        self.assertEqual(self.actions(rep), {"1": "UPDATE_SAFE", "2": "CONFLICT_REVIEW", "3": "CONFLICT_REVIEW",
                                             "4": "CONFLICT_REVIEW", "5": "SKIP_TARGET_RICHER"})
        for i, field in ((1, "detail"), (2, "headline"), (3, "detail"), (5, "headline")):
            self.assertIn(field, self.item_rec(rep, i)["diff"])

    def test_muse_choice_takes_the_muse_wording(self):
        self.srv.post("/api/items", {"headline": "Learn C", "gtd_list": "doing"})
        src = self.muse([], [], [{"headline": "Learn C#", "list": "doing"}])
        self.migrate(src, "--resolve", "1=muse")
        self.assertEqual([i["headline"] for i in self.srv.state()["items"]], ["Learn C#"])
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.item_rec(rep)["action"], "SKIP_IDENTICAL")


class TestIdentity(Base):
    SOIL = {"headline": "Buy soil", "list": "doing"}

    def renamed_after_migration(self, *extra):
        self.migrate(self.muse([], [], [self.SOIL]), *extra)
        t = self.srv.item("Buy soil")[0]
        self.srv.patch(f"/api/items/{t['id']}", {"headline": "Garden centre trip"})
        return t

    def test_reexport_after_target_rename_is_reviewed_not_created(self):
        t = self.renamed_after_migration()
        src = self.muse([], [], [self.SOIL, {"headline": "New item", "list": "doing"}], name="m2.db")
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.actions(rep), {"1": "CONFLICT_REVIEW", "2": "CREATE"})
        self.assertEqual(self.item_rec(rep)["target_candidates"], [t["id"]])
        self.assertEqual(self.srv.item("Buy soil"), [])
        self.assertEqual(len(self.srv.state()["items"]), 2)

    def test_reexport_with_stable_source_id_stays_linked(self):
        t = self.renamed_after_migration("--source-id", "my-board")
        src = self.muse([], [], [self.SOIL, {"headline": "New item", "list": "doing"}], name="m2.db")
        rep, _ = self.migrate(src, "--source-id", "my-board", report="m2.json")
        self.assertEqual((self.item_rec(rep)["action"], self.item_rec(rep)["target_id"]), ("SKIP_TARGET_RICHER", t["id"]))
        self.assertEqual(self.srv.item("Buy soil"), [])

    def test_rename_after_merge_is_not_created_again(self):
        t = self.srv.post("/api/items", {"headline": "Buy soil", "gtd_list": "doing"})
        src = self.muse([], [], [{**self.SOIL, "tags": ["errand"]}])
        self.migrate(src)
        self.srv.patch(f"/api/items/{t['id']}", {"headline": "Garden centre trip"})
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.item_rec(rep)["target_id"], t["id"])
        self.assertEqual(len(self.srv.state()["items"]), 1)

    def test_same_ids_on_an_unrelated_board_do_not_link(self):
        self.migrate(self.muse([], [], [self.SOIL]))
        other = self.muse([], [], [{"headline": "Unrelated", "list": "doing", "created": "2025-05-05 05:05:05"}], name="o.db")
        _, rep, _ = self.dry(other, report="o.json")
        self.assertEqual(self.item_rec(rep)["action"], "CREATE")

    def test_renamed_item_still_shows_later_muse_changes(self):
        t = self.renamed_after_migration()
        con = self.cons[-1]
        con.execute("UPDATE items SET date='2026-05-01', detail='very important', gtd_list='done'")
        con.execute("INSERT INTO timeline (item_id, entry_type, note) VALUES (1, 'note', 'new note')")
        con.commit()
        _, rep, _ = self.dry(os.path.join(self.tmp, "muse.db"), report="m2.json")
        rec = self.item_rec(rep)
        self.assertEqual((rec["action"], rec["target_id"]), ("CONFLICT_REVIEW", t["id"]))
        self.assertEqual(set(rec["diff"]), {"headline", "date", "detail", "gtd_list"})
        self.assertEqual(len(rec["muse_only_notes"]), 1)
        self.assertEqual(rep["target_only_items"], [])

    def test_identical_muse_headlines_settle(self):
        src = self.muse([], [], [self.SOIL, self.SOIL])
        self.migrate(src)
        rep, _ = self.migrate(src, report="m2.json")
        self.assertEqual(self.actions(rep), {"1": "SKIP_IDENTICAL", "2": "SKIP_IDENTICAL"})
        self.assertEqual(len(self.srv.item("Buy soil")), 2)


class TestRemovedFields(Base):
    def test_cleared_project_area_and_detail_go_to_review(self):
        pr, ar = self.srv.post("/api/projects", {"name": "Trip"}), self.srv.post("/api/areas", {"name": "Home"})
        full = {"gtd_list": "doing", "project_id": pr["id"], "area_id": ar["id"], "detail": "old detail"}
        cases = (("Clear project", "project_id", None), ("Clear area", "area_id", None), ("Clear detail", "detail", ""))
        for headline, field, empty in cases:
            t = self.srv.post("/api/items", {"headline": headline, **full})
            self.srv.patch(f"/api/items/{t['id']}", {field: empty, "note": "removed on purpose"})
        src = self.muse(["Home"], [("Trip", "active", "")], [
            {"headline": h, "list": "doing", "project": "Trip", "area": "Home", "detail": "old detail"} for h, _, _ in cases])
        before = self.srv.state()["items"]
        rep, _ = self.migrate(src)
        self.assertEqual(set(self.actions(rep).values()), {"CONFLICT_REVIEW"}, self.actions(rep))
        self.assertEqual(self.srv.state()["items"], before)


class TestInterruptedNames(Base):
    def run_with(self, rule):
        src = self.muse(["Home"], [("Old", "done", "pn")], [{"headline": "Sort papers", "list": "doing", "project": "Old"}])
        proxy = FaultProxy(self.srv.url)
        proxy.rules = [rule]
        self.addCleanup(proxy.close)
        direct, self.srv.url = self.srv.url, proxy.url
        try:
            _, _, rp = self.dry(src)
            first = self.apply(src, rp)
            rep, _ = self.migrate(src, report="m2.json")
        finally:
            self.srv.url = direct
        state = self.srv.state()
        self.assertEqual([(p["name"], p["status"]) for p in state["projects"]], [("Old", "done")])
        self.assertEqual(len(state["items"]), 1)
        return first, rep

    def test_dropped_project_response_keeps_status(self):
        first, _ = self.run_with({"method": "POST", "suffix": "/api/projects", "nth": 1, "action": "drop"})
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)

    def test_failed_status_change_is_finished_by_the_next_run(self):
        first, rep = self.run_with({"method": "PATCH", "suffix": "/api/projects/1", "nth": 1, "action": "fail"})
        self.assertEqual(first.returncode, 4)
        self.assertEqual(rep["projects"]["mapping"][0]["action"], "MAP_SET_STATUS")


class TestFiles(Base):
    def test_closed_item_has_closed_at(self):
        self.migrate(self.muse([], [], [{"headline": "File taxes", "list": "done"}, {"headline": "Open one", "list": "doing"}]))
        self.assertTrue(self.srv.item("File taxes")[0]["closed_at"])
        self.assertIsNone(self.srv.item("Open one")[0]["closed_at"])

    def test_previous_detail_is_noted_once(self):
        t = self.srv.post("/api/items", {"headline": "Plan", "detail": "TARGET TEXT", "gtd_list": "doing"})
        self.migrate(self.muse([], [], [{"headline": "Plan", "detail": "muse text", "list": "doing", "tags": ["a", "b"]}]),
                     "--resolve", "1=muse")
        self.assertEqual(sum("TARGET TEXT" in (e["note"] or "") for e in self.srv.timeline(t["id"])), 1)

    def test_state_dir_and_symlink_into_repo_refused(self):
        repo = os.path.join(self.tmp, "repo")
        os.makedirs(os.path.join(repo, ".git")); os.makedirs(os.path.join(repo, "out"))
        link = os.path.join(self.tmp, "link")
        os.symlink(os.path.join(repo, "out"), link)
        src = self.muse([], [], [{"headline": "Buy stamps", "list": "doing"}])
        r, _, _ = self.dry(src, "--state-dir", os.path.join(repo, "state"))
        self.assertEqual(r.returncode, 2)
        self.assertIn("git work tree", r.stderr)
        r = self.run_script("--source", src, "--report", os.path.join(link, "r.json"))
        self.assertEqual(r.returncode, 2)
        self.assertIn("git work tree", r.stderr)
        self.assertEqual((os.listdir(os.path.join(repo, "out")), os.path.exists(os.path.join(repo, "state"))), ([], False))

    def test_private_modes_and_source_folder_untouched(self):
        folder = os.path.join(self.tmp, "export")
        os.makedirs(folder)
        src = self.muse([], [], [{"headline": "Buy stamps", "list": "doing"}], name="export/muse.db")
        self.cons.pop().close()  # cleanly closed WAL database: no -wal/-shm left
        self.assertEqual(os.listdir(folder), ["muse.db"])
        self.migrate(src)
        self.assertEqual(os.listdir(folder), ["muse.db"])
        files = glob.glob(os.path.join(self.state, "backups", "*", "*")) + glob.glob(os.path.join(self.state, "id-maps", "*"))
        self.assertGreaterEqual(len(files), 8)
        self.assertEqual({oct(os.stat(f).st_mode & 0o777) for f in files}, {"0o600"}, files)



if __name__ == "__main__":
    unittest.main(verbosity=2)
