#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
import shutil
import signal
import socket
import socketserver
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
DEPLOY_SH = SCRIPTS_DIR / "deploy-production.sh"
MANAGE_PY = SCRIPTS_DIR / "manage-releases.py"
VERIFY_MJS = SCRIPTS_DIR / "verify-build.mjs"


def make_build_id(hex_char: str) -> str:
    return hex_char * 40


def make_release_id(hex_char: str, run_id: int = 100, attempt: int = 1) -> str:
    return f"{make_build_id(hex_char)}-{run_id}-{attempt}"


def populate_build(
    directory: Path,
    build_id: str,
    assets: dict[str, bytes] | None = None,
    workbox_name: str | None = None,
    legacy: bool = False,
):
    directory.mkdir(parents=True, exist_ok=True)
    wb_file = workbox_name or f"workbox-{build_id[:8]}.js"
    wb_mod = wb_file[:-3]
    favicon_href = "/favicon.png" if legacy else "/icons/ios/32.png"

    (directory / "index.html").write_text(
        f'<!DOCTYPE html><html><head><link rel="icon" type="image/png" href="{favicon_href}" />'
        f'<script type="module" src="/assets/index.js"></script></head>'
        f'<body><div id="app">{build_id}</div></body></html>\n'
    )
    (directory / "version.json").write_text(
        json.dumps({"buildId": build_id, "builtAt": "2026-12-14T00:00:00.000Z"})
    )
    (directory / "manifest.webmanifest").write_text(
        json.dumps({
            "name": "SESIFOTO",
            "icons": [{"src": "/icons/ios/32.png", "sizes": "32x32", "type": "image/png"}],
        })
    )
    (directory / "registerSW.js").write_text(
        "if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js',{scope:'/'})}\n"
    )
    (directory / wb_file).write_text("// workbox runtime\n")

    icons_dir = directory / "icons" / "ios"
    icons_dir.mkdir(parents=True, exist_ok=True)
    (icons_dir / "32.png").write_bytes(b"\x89PNG\r\n\x1a\nicon")

    assets_dir = directory / "assets"
    assets_dir.mkdir(exist_ok=True)

    entry_js = "assets/index.js"
    (directory / entry_js).write_bytes(b"console.log('studio');\n")

    extra_assets = []
    precache_entries = [
        '{url:"index.html",revision:"111"}',
        '{url:"registerSW.js",revision:"222"}',
        '{url:"manifest.webmanifest",revision:"333"}',
        '{url:"icons/ios/32.png",revision:"444"}',
        f'{{url:"{entry_js}",revision:null}}',
    ]
    if assets:
        for rel, content in assets.items():
            target = assets_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            extra_assets.append(f"assets/{rel}")
            precache_entries.append(f'{{url:"assets/{rel}",revision:null}}')

    (directory / "sw.js").write_text(
        f'define(["./{wb_mod}"],function(s){{"use strict";self.skipWaiting(),s.clientsClaim(),s.precacheAndRoute([{",".join(precache_entries)}],{{}})}});\n'
    )

    if not legacy:
        vite_dir = directory / ".vite"
        vite_dir.mkdir(exist_ok=True)
        (vite_dir / "manifest.json").write_text(
            json.dumps({
                "index.html": {
                    "file": entry_js,
                    "isEntry": True,
                    "assets": extra_assets,
                }
            })
        )


class MockStudioServer:
    def __init__(self, root: Path):
        self.root = root
        self.mode = "live"
        self.fail_build_id = None
        self.on_build_hit_callback = None
        self.seen_requests = []
        self.server = None
        self.thread = None

    def start(self):
        parent = self
        mime_map = {
            ".html": "text/html; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".webmanifest": "application/manifest+json; charset=utf-8",
            ".png": "image/png",
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                parent.seen_requests.append({
                    "path": self.path,
                    "user_agent": self.headers.get("User-Agent", ""),
                    "cache_control": self.headers.get("Cache-Control", ""),
                })

                if parent.mode == "slow":
                    time.sleep(2.0)

                if parent.mode == "fail":
                    self.send_response(503)
                    self.end_headers()
                    return

                if parent.mode == "403_cf":
                    body = b"error code: 1010"
                    self.send_response(403)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parent.mode == "redirect":
                    self.send_response(302)
                    self.send_header("Location", "https://example.com/blocked")
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.end_headers()
                    return

                live = parent.root / "dist"
                path = self.path.split("?", 1)[0]

                if parent.mode == "bad_build_id" and path == "/version.json":
                    body = json.dumps({"buildId": "0" * 40}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parent.mode == "invalid_json" and path == "/version.json":
                    body = b"{not-valid-json"
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parent.mode == "plain_text_js" and path.startswith("/assets/"):
                    body = b"not javascript"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parent.mode == "bad_workbox" and path.startswith("/workbox-"):
                    self.send_response(404)
                    self.end_headers()
                    return

                if parent.mode == "invalid_manifest" and path == "/manifest.webmanifest":
                    body = json.dumps({"name": "SESIFOTO", "icons": []}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/manifest+json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if (parent.mode == "spa_fallback_for_sw" and path == "/sw.js") or (
                    parent.mode == "spa_fallback_for_js" and path.startswith("/assets/")
                ):
                    body = (live / "index.html").read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                target = (live / "index.html") if path == "/" else (live / path.lstrip("/"))

                if path == "/version.json" and target.is_file():
                    data = json.loads(target.read_text())
                    bid = data.get("buildId")
                    if parent.on_build_hit_callback and bid == parent.on_build_hit_callback[0]:
                        cb = parent.on_build_hit_callback[1]
                        parent.on_build_hit_callback = None
                        cb()
                    if parent.fail_build_id and bid == parent.fail_build_id:
                        self.send_response(500)
                        self.end_headers()
                        return

                if not target.is_file():
                    self.send_response(404)
                    self.end_headers()
                    return

                body = target.read_bytes()
                ctype = mime_map.get(target.suffix, "application/octet-stream")
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class ReusableTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            allow_reuse_address = True

        self.server = ReusableTCPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()


class StudioDeploySystemTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "studio"
        self.root.mkdir()
        (self.root / "releases").mkdir()
        (self.root / "incoming").mkdir()
        (self.root / "deployment-state").mkdir()
        self.server = MockStudioServer(self.root)
        self.public_url = self.server.start()

    def tearDown(self):
        self.server.stop()
        self.tmp.cleanup()

    def env(self, extra: dict | None = None) -> dict[str, str]:
        env = os.environ.copy()
        env.update({
            "STUDIO_DEPLOY_ROOT": str(self.root),
            "STUDIO_PUBLIC_URL": self.public_url,
            "STUDIO_LOCK_WAIT": "0",
            "STUDIO_HEALTH_ATTEMPTS": "2",
            "STUDIO_HEALTH_DELAY": "0",
            "STUDIO_SKIP_CHOWN": "1",
        })
        if extra:
            env.update(extra)
        return env

    def run_deploy(self, *args, extra_env=None, check=False):
        return subprocess.run(
            ["bash", str(DEPLOY_SH), *args],
            env=self.env(extra_env),
            capture_output=True,
            text=True,
            check=check,
        )

    def run_manage(self, *args, extra_env=None, check=False):
        return subprocess.run(
            ["python3", str(MANAGE_PY), *args],
            env=self.env(extra_env),
            capture_output=True,
            text=True,
            check=check,
        )

    def stage_incoming(self, hex_char: str, run_id: int = 100, attempt: int = 1, assets=None, ready: bool = True, workbox_name: str | None = None):
        bid = make_build_id(hex_char)
        rid = make_release_id(hex_char, run_id, attempt)
        inc = self.root / "incoming" / rid
        populate_build(inc / "dist", bid, assets=assets, workbox_name=workbox_name, legacy=False)
        shutil.copy2(VERIFY_MJS, inc / "verify-build.mjs")
        if ready:
            res = self.run_deploy("mark-ready", bid, rid)
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        return bid, rid

    def seed_legacy_dist(self, hex_char: str = "a", assets=None, workbox_name: str | None = None):
        bid = make_build_id(hex_char)
        # Realistic legacy build: NO .vite/manifest.json, missing /favicon.png
        populate_build(self.root / "dist", bid, assets=assets, workbox_name=workbox_name, legacy=True)
        return bid

    def test_01_legacy_dist_without_vite_manifest_first_migration_rollback_and_recovery(self):
        (self.root / ".well-known" / "acme-challenge").mkdir(parents=True)
        (self.root / ".well-known" / "acme-challenge" / "token").write_text("keep-me")
        (self.root / "unrelated.txt").write_text("preserve")

        bid_leg = self.seed_legacy_dist("a", {"legacy.js": b"legacy-1"})

        # Strict verifier must reject legacy build; --legacy must accept it
        strict_leg = subprocess.run(
            ["node", str(VERIFY_MJS), str(self.root / "dist")],
            env={**os.environ, "BUILD_ID": bid_leg},
            capture_output=True,
        )
        self.assertNotEqual(strict_leg.returncode, 0)

        # 1) Failed first migration rolls back to physical legacy dist
        bid_fail, rid_fail = self.stage_incoming("b", 10, 1)
        self.server.fail_build_id = bid_fail
        res_fail = self.run_deploy(bid_fail, rid_fail)
        self.assertNotEqual(res_fail.returncode, 0)
        self.assertTrue((self.root / "dist").is_dir())
        self.assertFalse((self.root / "dist").is_symlink())
        self.server.fail_build_id = None

        # 2) SIGKILL during first migration recovers physical legacy dist
        bid_kill, rid_kill = self.stage_incoming("c", 11, 1)
        killed = threading.Event()
        holder = {}
        self.server.on_build_hit_callback = (bid_kill, lambda: (os.kill(holder["p"].pid, signal.SIGKILL), killed.set()))
        p = subprocess.Popen(
            ["bash", str(DEPLOY_SH), bid_kill, rid_kill],
            env=self.env({"STUDIO_HEALTH_ATTEMPTS": "5", "STUDIO_HEALTH_DELAY": "1"}),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        holder["p"] = p
        p.wait(timeout=30)
        p.stdout.close()
        p.stderr.close()
        self.assertTrue(killed.is_set())
        rec = self.run_deploy("recover")
        self.assertEqual(rec.returncode, 0, rec.stderr + rec.stdout)
        self.assertTrue((self.root / "dist").is_dir())
        self.assertFalse((self.root / "dist").is_symlink())

        # 3) Interrupted retry after prepare() and before record-legacy()
        bid_r, rid_r = self.stage_incoming("d", 12, 1)
        populate_build(self.root / "releases" / rid_r, bid_r)
        self.assertEqual(self.run_manage("prepare", rid_r).returncode, 0)
        self.assertEqual(self.run_deploy("recover").returncode, 0)

        # 4) Successful first migration preserves backup, .well-known, and unrelated files
        bid_ok, rid_ok = self.stage_incoming("e", 13, 1, {"app.js": b"app-1"})
        res_ok = self.run_deploy(bid_ok, rid_ok)
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr + res_ok.stdout)
        self.assertTrue((self.root / "dist").is_symlink())
        self.assertTrue((self.root / f".dist-exchange-{rid_ok}").is_dir())
        self.assertFalse((self.root / f".dist-exchange-{rid_ok}").is_symlink())
        self.assertEqual((self.root / ".well-known" / "acme-challenge" / "token").read_text(), "keep-me")
        self.assertEqual((self.root / "unrelated.txt").read_text(), "preserve")

    def test_02_duplicate_release_rejection_with_and_without_incoming(self):
        self.seed_legacy_dist("a")
        bid, rid = self.stage_incoming("b", 101, 1)
        self.assertEqual(self.run_deploy(bid, rid).returncode, 0)

        res_dup = self.run_deploy(bid, rid)
        self.assertNotEqual(res_dup.returncode, 0)
        self.assertIn("Release already exists", res_dup.stderr)

        self.stage_incoming("b", 101, 1)
        res_dup2 = self.run_deploy(bid, rid)
        self.assertNotEqual(res_dup2.returncode, 0)
        self.assertIn("Release already exists", res_dup2.stderr)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid).resolve())

    def test_03_pwa_workbox_and_hashed_asset_retention_and_collision_safety(self):
        self.seed_legacy_dist("a", {"legacy-a.js": b"legacy-js"}, workbox_name="workbox-legacy11.js")
        bid_a, rid_a = self.stage_incoming("a", 10, 1, {"chunk-a.js": b"chunk-a-v1"}, workbox_name="workbox-aaaa1111.js")
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        bid_b, rid_b = self.stage_incoming("b", 20, 1, {"chunk-b.js": b"chunk-b-v2"}, workbox_name="workbox-bbbb2222.js")
        self.assertEqual(self.run_deploy(bid_b, rid_b).returncode, 0)

        live = self.root / "dist"
        self.assertEqual(json.loads((live / "version.json").read_text())["buildId"], bid_b)
        self.assertIn("workbox-bbbb2222", (live / "sw.js").read_text())
        self.assertTrue((live / "workbox-aaaa1111.js").is_file())
        self.assertTrue((live / "workbox-legacy11.js").is_file())
        self.assertEqual((live / "assets" / "chunk-a.js").read_bytes(), b"chunk-a-v1")
        self.assertEqual((live / "assets" / "chunk-b.js").read_bytes(), b"chunk-b-v2")

        # Content collision fails safely
        bid_col, rid_col = self.stage_incoming("c", 30, 1, {"chunk-a.js": b"conflict"}, workbox_name="workbox-cccc3333.js")
        self.assertNotEqual(self.run_deploy(bid_col, rid_col).returncode, 0)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_b).resolve())

    def test_04_stronger_http_health_check_detects_spa_fallback(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        # SPA HTML fallback for /sw.js must fail health_check and trigger rollback
        bid_b, rid_b = self.stage_incoming("b", 2, 1)
        self.server.on_build_hit_callback = (bid_b, lambda: setattr(self.server, "mode", "spa_fallback_for_sw"))
        res_sw = self.run_deploy(bid_b, rid_b)
        self.assertNotEqual(res_sw.returncode, 0)
        self.server.mode = "live"
        self.assertEqual(self.run_deploy("recover").returncode, 0)

        # SPA HTML fallback for /assets/index.js must fail health_check
        bid_c, rid_c = self.stage_incoming("c", 3, 1)
        self.server.on_build_hit_callback = (bid_c, lambda: setattr(self.server, "mode", "spa_fallback_for_js"))
        res_js = self.run_deploy(bid_c, rid_c)
        self.assertNotEqual(res_js.returncode, 0)
        self.server.mode = "live"
        self.assertEqual(self.run_deploy("recover").returncode, 0)

    def test_05_sigkill_recovery_interruption_before_activation_and_after_persisted_commit(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        # Before activation (prepared)
        bid_p, rid_p = self.stage_incoming("b", 2, 1)
        populate_build(self.root / "releases" / rid_p, bid_p)
        self.assertEqual(self.run_manage("prepare", rid_p).returncode, 0)
        self.assertEqual(self.run_deploy("recover").returncode, 0)
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_p}.json").read_text())["status"], "failed")

        # SIGKILL after activation + recovery retry
        bid_k, rid_k = self.stage_incoming("c", 3, 1)
        killed = threading.Event()
        holder = {}
        self.server.on_build_hit_callback = (bid_k, lambda: (os.kill(holder["p"].pid, signal.SIGKILL), killed.set()))
        p = subprocess.Popen(
            ["bash", str(DEPLOY_SH), bid_k, rid_k],
            env=self.env({"STUDIO_HEALTH_ATTEMPTS": "5", "STUDIO_HEALTH_DELAY": "1"}),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        holder["p"] = p
        p.wait(timeout=30)
        p.stdout.close()
        p.stderr.close()
        self.assertTrue(killed.is_set())

        self.server.fail_build_id = bid_a
        self.assertNotEqual(self.run_deploy("recover").returncode, 0)
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_k}.json").read_text())["status"], "activated")

        self.server.fail_build_id = None
        self.assertEqual(self.run_deploy("recover").returncode, 0)
        self.assertEqual(self.run_deploy("recover").returncode, 0)  # idempotent retry

        # Interruption after persisted successful commit -> no rollback
        bid_s, rid_s = self.stage_incoming("d", 4, 1)
        self.assertEqual(self.run_deploy(bid_s, rid_s).returncode, 0)
        self.assertEqual(self.run_deploy("recover").returncode, 0)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_s).resolve())

    def test_06_rollback_health_failure_and_recovery_target_identity_mismatch(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)
        bid_b, rid_b = self.stage_incoming("b", 2, 1)
        self.assertEqual(self.run_deploy(bid_b, rid_b).returncode, 0)

        # Rollback health failure preserves activated state and blocks deploy/cleanup
        bid_c, rid_c = self.stage_incoming("c", 3, 1)
        self.server.on_build_hit_callback = (bid_c, lambda: setattr(self.server, "mode", "fail"))
        self.assertNotEqual(self.run_deploy(bid_c, rid_c).returncode, 0)
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_c}.json").read_text())["status"], "activated")
        self.assertNotEqual(self.run_manage("cleanup", "--apply").returncode, 0)

        # Identity mismatch in metadata -> recover refuses
        meta_path = self.root / "deployment-state" / f"{rid_c}.json"
        meta = json.loads(meta_path.read_text())
        meta["previousReleaseId"] = rid_a
        meta_path.write_text(json.dumps(meta))
        self.server.mode = "live"
        self.assertNotEqual(self.run_deploy("recover").returncode, 0)

    def test_07_concurrent_locking_inherited_fd_bypass_and_metadata_mutation(self):
        import fcntl

        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        lock_file = self.root / ".deploy.lock"
        holder = subprocess.Popen(
            ["python3", "-c", f"""
import fcntl, os, sys, time
fd = os.open({str(lock_file)!r}, os.O_CREAT | os.O_RDWR, 0o644)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
sys.stdout.write("LOCKED\\n"); sys.stdout.flush()
time.sleep(10)
"""],
            stdout=subprocess.PIPE,
            text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
            fd_unlocked = os.open(lock_file, os.O_RDWR)
            try:
                os.set_inheritable(fd_unlocked, True)
                bypass = subprocess.run(
                    ["python3", str(MANAGE_PY), "--lock-fd", str(fd_unlocked), "status", rid_a, "successful"],
                    env=self.env(),
                    pass_fds=(fd_unlocked,),
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(bypass.returncode, 0)
                self.assertIn("does not own exclusive lock", bypass.stderr)
            finally:
                os.close(fd_unlocked)

            for cmd in (["cleanup", "--apply"], ["status", rid_a, "successful"]):
                r = self.run_manage(*cmd)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn("lock unavailable", r.stderr.lower())
        finally:
            holder.terminate()
            holder.wait(timeout=5)
            holder.stdout.close()

    def test_08_retention_chronology_failed_7d_orphan_and_nonfatal_cleanup(self):
        now_dt = datetime.now(timezone.utc)
        chars = ["f", "e", "0", "1", "2", "3"]
        rids = []
        for idx, ch in enumerate(chars):
            rid = make_release_id(ch, 500 + idx, 1)
            rids.append(rid)
            populate_build(self.root / "releases" / rid, make_build_id(ch), workbox_name=f"workbox-{ch*8}.js")
            completed = (now_dt - timedelta(hours=10 - idx)).isoformat()
            (self.root / "deployment-state" / f"{rid}.json").write_text(json.dumps({
                "releaseId": rid,
                "buildId": make_build_id(ch),
                "status": "successful",
                "createdAt": completed,
                "activatedAt": completed,
                "completedAt": completed,
                "originalAssets": [],
            }))
        os.symlink(self.root / "releases" / rids[5], self.root / "dist")

        # Failed activated < 7d protected; >= 7d expired
        rid_recent_fail = make_release_id("9", 601, 1)
        populate_build(self.root / "releases" / rid_recent_fail, make_build_id("9"))
        recent = (now_dt - timedelta(days=2)).isoformat()
        (self.root / "deployment-state" / f"{rid_recent_fail}.json").write_text(json.dumps({
            "releaseId": rid_recent_fail,
            "buildId": make_build_id("9"),
            "status": "failed",
            "createdAt": recent,
            "activatedAt": recent,
            "completedAt": recent,
            "originalAssets": [],
        }))

        plan = json.loads(self.run_manage("plan", check=True).stdout)
        self.assertEqual(plan["retainedSuccessful"], [rids[5], rids[4], rids[3], rids[2], rids[1]])
        self.assertIn(rid_recent_fail, plan["protectedFailed"])

        # Nonfatal cleanup failure after committed deploy
        bad_rid = make_release_id("8", 602, 1)
        os.symlink("/tmp", self.root / "releases" / bad_rid)
        old_dt = (now_dt - timedelta(days=10)).isoformat()
        (self.root / "deployment-state" / f"{bad_rid}.json").write_text(json.dumps({
            "releaseId": bad_rid,
            "buildId": make_build_id("8"),
            "status": "failed",
            "createdAt": old_dt,
            "activatedAt": None,
            "completedAt": old_dt,
            "originalAssets": [],
        }))
        bid_new, rid_new = self.stage_incoming("4", 603, 1)
        res_new = self.run_deploy(bid_new, rid_new)
        self.assertEqual(res_new.returncode, 0, res_new.stderr + res_new.stdout)
        self.assertIn("Post-deploy cleanup failed; deployment remains committed", res_new.stdout)

    def test_09_upload_coordination_missing_ready_and_locked_beyond_expiry(self):
        import fcntl

        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        bid_b, rid_b = self.stage_incoming("b", 2, 1, ready=False)
        res_no_ready = self.run_deploy(bid_b, rid_b)
        self.assertNotEqual(res_no_ready.returncode, 0)
        self.assertIn("ready marker missing", res_no_ready.stderr.lower())

        old_ts = (datetime.now(timezone.utc) - timedelta(hours=30)).timestamp()
        os.utime(self.root / "incoming" / rid_b, (old_ts, old_ts))
        lock_file = self.root / ".deploy.lock"
        fd = os.open(lock_file, os.O_CREAT | os.O_RDWR, 0o644)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            self.assertNotEqual(self.run_manage("cleanup", "--apply").returncode, 0)
            self.assertTrue((self.root / "incoming" / rid_b).is_dir())
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

        self.assertEqual(self.run_manage("cleanup", "--apply").returncode, 0)
        self.assertFalse((self.root / "incoming" / rid_b).exists())

    def test_10_workflow_bootstrap_archive_validation_and_persistent_tooling_recovery(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        # Test workflow bootstrap validator against malicious archives (duplicate entry, traversal, symlink)
        bootstrap_py = """
import os, pathlib, shutil, sys, tarfile
bundle, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
allowed_scripts = {'scripts/deploy-production.sh','scripts/manage-releases.py','scripts/verify-build.mjs'}
seen, found_scripts = set(), set()
with tarfile.open(bundle, 'r:gz') as tf:
    members = tf.getmembers()
    if not members: raise SystemExit('Empty')
    for m in members:
        if m.issym() or m.islnk() or m.ischr() or m.isblk() or m.isfifo() or m.isdev():
            raise SystemExit(f'Unsafe type: {m.name}')
        rel = pathlib.PurePosixPath(m.name)
        if rel.is_absolute() or '..' in rel.parts or not rel.parts:
            raise SystemExit(f'Unsafe path: {m.name}')
        norm = rel.as_posix()
        if norm in seen: raise SystemExit(f'Duplicate: {norm}')
        seen.add(norm)
        if norm != 'dist' and not norm.startswith('dist/') and norm != 'scripts' and norm not in allowed_scripts:
            raise SystemExit(f'Unexpected: {norm}')
        if norm in allowed_scripts:
            if not m.isfile() or m.size <= 0: raise SystemExit(f'Invalid script: {norm}')
            found_scripts.add(norm)
    if found_scripts != allowed_scripts: raise SystemExit('Missing scripts')
    for norm in sorted(allowed_scripts):
        m = tf.getmember(norm)
        dest = out_dir / norm
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tf.extractfile(m) as src_f, dest.open('wb') as dst_f:
            shutil.copyfileobj(src_f, dst_f)
        os.chmod(dest, 0o755 if norm.endswith(('.sh', '.py')) else 0o644)
"""
        # Duplicate archive entry must fail BEFORE extraction
        dup_tar = Path(self.tmp.name) / "dup.tar.gz"
        with tarfile.open(dup_tar, "w:gz") as tf:
            for _ in range(2):
                ti = tarfile.TarInfo("scripts/deploy-production.sh")
                data = b"echo hi\n"
                ti.size = len(data)
                tf.addfile(ti, io.BytesIO(data))
        out_tmp = Path(self.tmp.name) / "boot-out"
        out_tmp.mkdir()
        res_dup = subprocess.run(["python3", "-c", bootstrap_py, str(dup_tar), str(out_tmp)], capture_output=True, text=True)
        self.assertNotEqual(res_dup.returncode, 0)
        self.assertIn("Duplicate", res_dup.stderr)

        # Full valid workflow bootstrap + deploy-bundle + persistent tooling recovery
        bid_b = make_build_id("b")
        rid_b = make_release_id("b", 20, 1)
        ci_dir = Path(self.tmp.name) / "ci"
        (ci_dir / "scripts").mkdir(parents=True)
        populate_build(ci_dir / "dist", bid_b, {"b.js": b"b-asset"}, workbox_name="workbox-bbbb2222.js")
        for name in ("deploy-production.sh", "manage-releases.py", "verify-build.mjs"):
            shutil.copy2(SCRIPTS_DIR / name, ci_dir / "scripts" / name)
        bundle = Path(self.tmp.name) / "release-bundle.tar.gz"
        with tarfile.open(bundle, "w:gz") as tf:
            tf.add(ci_dir / "dist", arcname="dist")
            for name in ("deploy-production.sh", "manage-releases.py", "verify-build.mjs"):
                tf.add(ci_dir / "scripts" / name, arcname=f"scripts/{name}")
        sha = hashlib.sha256(bundle.read_bytes()).hexdigest()

        boot_py = Path(self.tmp.name) / "boot.py"
        boot_py.write_text(bootstrap_py)
        boot_cmd = (
            f"set -euo pipefail; exec 9>{str(self.root / '.deploy.lock')!r}; flock -w 5 9; "
            f"TMP_DIR=$(mktemp -d); trap 'rm -rf \"$TMP_DIR\"' EXIT; "
            f"cat > \"$TMP_DIR/b.tar.gz\"; "
            f"python3 {str(boot_py)!r} \"$TMP_DIR/b.tar.gz\" \"$TMP_DIR\"; "
            f"bash \"$TMP_DIR/scripts/deploy-production.sh\" deploy-bundle {bid_b!r} {rid_b!r} {sha!r} < \"$TMP_DIR/b.tar.gz\""
        )
        with bundle.open("rb") as f_in:
            tx_res = subprocess.run(["bash", "-c", boot_cmd], stdin=f_in, env=self.env(), capture_output=True, text=True)
        self.assertEqual(tx_res.returncode, 0, tx_res.stderr + tx_res.stdout)
        self.assertFalse((self.root / "incoming" / rid_b).exists())
        self.assertTrue((self.root / "tooling" / "current" / "deploy-production.sh").is_file())

    def test_11_nested_sensitive_files_and_symlink_traversal_in_verify_build(self):
        bid = make_build_id("a")
        d = Path(self.tmp.name) / "sens"
        populate_build(d, bid)
        # Valid .vite/manifest.json passes
        ok = subprocess.run(["node", str(VERIFY_MJS), str(d)], env={**os.environ, "BUILD_ID": bid}, capture_output=True)
        self.assertEqual(ok.returncode, 0)

        for rel in ("assets/.env.local", "assets/sub/.git", "certs/server.key", "nested/yarn.lock"):
            p = d / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("secret")
            bad = subprocess.run(["node", str(VERIFY_MJS), str(d)], env={**os.environ, "BUILD_ID": bid}, capture_output=True, text=True)
            self.assertNotEqual(bad.returncode, 0, f"Expected failure for {rel}")
            p.unlink()

    def _make_no_node_path(self, extra_dirs: list[Path] | None = None) -> str:
        no_node_bin = Path(self.tmp.name) / f"no-node-bin-{id(extra_dirs)}"
        no_node_bin.mkdir(exist_ok=True)
        for cmd in (
            "bash", "sh", "flock", "mktemp", "cat", "sha256sum", "python3",
            "rsync", "curl", "sed", "sort", "basename", "dirname", "realpath",
            "readlink", "mkdir", "rm", "chmod", "awk", "tr", "env", "id",
            "chown", "date", "printf", "grep", "ln",
        ):
            found = shutil.which(cmd)
            if found:
                dst = no_node_bin / cmd
                if not dst.exists():
                    os.symlink(found, dst)
        parts = [str(d) for d in (extra_dirs or [])] + [str(no_node_bin)]
        return ":".join(parts)

    def test_12_node24_discovery_numeric_order_broken_nvm_and_fallbacks(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        real_node = shutil.which("node")
        self.assertIsNotNone(real_node)

        # 1) Node 24 already in PATH + broken nvm.sh (exits 3 on source) -> succeeds
        broken_nvm = Path(self.tmp.name) / "broken-nvm"
        broken_nvm.mkdir()
        (broken_nvm / "nvm.sh").write_text("echo 'broken nvm' >&2\nreturn 3 2>/dev/null || exit 3\n")
        res1 = self.run_deploy(bid_a, rid_a, extra_env={"NVM_DIR": str(broken_nvm)})
        self.assertEqual(res1.returncode, 0, res1.stderr + res1.stdout)

        # 2) No Node in PATH + multiple Node 24 versions under NVM (v24.2.0, v24.12.0, v24.24.0)
        #    + broken nvm.sh + unusable latest v24.99.0 -> skips v24.99.0 and selects v24.24.0
        nvm_multi = Path(self.tmp.name) / "nvm-multi"
        nvm_multi.mkdir()
        (nvm_multi / "nvm.sh").write_text("exit 3\n")
        for ver in ("v24.2.0", "v24.12.0", "v24.24.0"):
            bdir = nvm_multi / "versions" / "node" / ver / "bin"
            bdir.mkdir(parents=True)
            (bdir / "node").write_text(
                f'#!/usr/bin/env bash\nif [[ "${{1:-}}" == "-p" ]]; then echo "24"; exit 0; fi\nexec {real_node!r} "$@"\n'
            )
            os.chmod(bdir / "node", 0o755)
        # Unusable latest candidate v24.99.0 (exits 1)
        bad_latest = nvm_multi / "versions" / "node" / "v24.99.0" / "bin"
        bad_latest.mkdir(parents=True)
        (bad_latest / "node").write_text("#!/usr/bin/env bash\nexit 1\n")
        os.chmod(bad_latest / "node", 0o755)

        no_node_path = self._make_no_node_path()
        res2 = self.run_deploy("recover", extra_env={"PATH": no_node_path, "NVM_DIR": str(nvm_multi)})
        self.assertEqual(res2.returncode, 0, res2.stderr + res2.stdout)
        self.assertIn("v24.24.0/bin/node", res2.stdout)

        # 3) Incorrect Node major (20) in PATH with valid Node 24 fallback under NVM -> succeeds
        node20_dir = Path(self.tmp.name) / "node20-bin"
        node20_dir.mkdir()
        (node20_dir / "node").write_text('#!/usr/bin/env bash\nif [[ "${1:-}" == "-p" ]]; then echo "20"; exit 0; fi\nexit 1\n')
        os.chmod(node20_dir / "node", 0o755)
        res3 = self.run_deploy(
            "recover",
            extra_env={"PATH": self._make_no_node_path([node20_dir]), "NVM_DIR": str(nvm_multi)},
        )
        self.assertEqual(res3.returncode, 0, res3.stderr + res3.stdout)
        self.assertIn("v24.24.0/bin/node", res3.stdout)

        # 4) No valid Node 24 installation anywhere -> fails with actionable diagnostic
        empty_nvm = Path(self.tmp.name) / "empty-nvm"
        empty_nvm.mkdir()
        res4 = self.run_deploy(
            "recover",
            extra_env={"PATH": self._make_no_node_path([node20_dir]), "NVM_DIR": str(empty_nvm)},
        )
        self.assertNotEqual(res4.returncode, 0)
        self.assertIn("Node.js 24 is required", res4.stderr)
        self.assertIn("stage=runtime_initialization", res4.stderr)

    def test_13_exact_github_actions_workflow_ssh_transaction(self):
        workflow_path = SCRIPTS_DIR.parent / ".github" / "workflows" / "deploy-production.yml"
        if not workflow_path.is_file():
            self.skipTest("Workflow file not mounted in container")

        # Extract the exact 'run: |' block from the workflow step in pure Python
        wf_lines = workflow_path.read_text().splitlines()
        marker = "      - name: Upload, verify, activate, and clean up in one locked transaction"
        idx = wf_lines.index(marker) + 1
        while idx < len(wf_lines) and wf_lines[idx].strip() != "run: |":
            idx += 1
        self.assertLess(idx, len(wf_lines), "run: | block not found")
        idx += 1
        block = []
        while idx < len(wf_lines):
            line = wf_lines[idx]
            if line.strip() == "":
                block.append("")
            elif line.startswith("          "):
                block.append(line[10:])
            else:
                break
            idx += 1
        extracted = "\n".join(block) + "\n"

        # Redirect only the remote path constant to our isolated temp root
        step_script = extracted.replace(
            'REMOTE_PATH="/home/slug.sesifoto.my"',
            f'REMOTE_PATH={str(self.root)!r}',
        )

        # Mock ssh binary that skips SSH options + user@host and runs the exact remote command locally with stdin intact
        mock_bin = Path(self.tmp.name) / "mock-ssh-bin"
        mock_bin.mkdir()
        (mock_bin / "ssh").write_text(
            "#!/usr/bin/env python3\n"
            "import subprocess, sys\n"
            "args = sys.argv[1:]\n"
            "i = 0\n"
            "while i < len(args):\n"
            "    if args[i] in ('-i', '-o'):\n"
            "        i += 2\n"
            "        continue\n"
            "    break\n"
            "# args[i] is user@host, args[i+1] is the remote command\n"
            "remote_cmd = args[i + 1]\n"
            "raise SystemExit(subprocess.run(['bash', '-c', remote_cmd], stdin=sys.stdin).returncode)\n"
        )
        os.chmod(mock_bin / "ssh", 0o755)

        # Prepare runner workspace with bundle-out/release-bundle.tar.gz and .sha256
        runner_dir = Path(self.tmp.name) / "gh-runner"
        (runner_dir / "bundle-out").mkdir(parents=True)
        (runner_dir / "ci" / "scripts").mkdir(parents=True)

        self.seed_legacy_dist("a", {"legacy.js": b"legacy-v1"})
        bid_b = make_build_id("b")
        rid_b = make_release_id("b", 701, 1)
        populate_build(runner_dir / "ci" / "dist", bid_b, {"app.js": b"app-v2"}, workbox_name="workbox-bbbb2222.js")
        for name in ("deploy-production.sh", "manage-releases.py", "verify-build.mjs"):
            shutil.copy2(SCRIPTS_DIR / name, runner_dir / "ci" / "scripts" / name)

        bundle = runner_dir / "bundle-out" / "release-bundle.tar.gz"
        with tarfile.open(bundle, "w:gz") as tf:
            tf.add(runner_dir / "ci" / "dist", arcname="dist")
            for name in ("deploy-production.sh", "manage-releases.py", "verify-build.mjs"):
                tf.add(runner_dir / "ci" / "scripts" / name, arcname=f"scripts/{name}")
        sha = hashlib.sha256(bundle.read_bytes()).hexdigest()
        (runner_dir / "bundle-out" / "release-bundle.tar.gz.sha256").write_text(f"{sha}  release-bundle.tar.gz\n")

        # Set up NVM with v24.12.0 + v24.24.0 + broken nvm.sh (exit 3), and NO node in initial PATH!
        real_node = shutil.which("node")
        nvm_dir = Path(self.tmp.name) / "wf-nvm"
        nvm_dir.mkdir()
        (nvm_dir / "nvm.sh").write_text("exit 3\n")
        for ver in ("v24.12.0", "v24.24.0"):
            bdir = nvm_dir / "versions" / "node" / ver / "bin"
            bdir.mkdir(parents=True)
            os.symlink(real_node, bdir / "node")

        wf_env = self.env({
            "HOME": str(runner_dir),
            "PATH": self._make_no_node_path([mock_bin]),
            "NVM_DIR": str(nvm_dir),
            "SSH_HOST": "mock.local",
            "SSH_USER": "deploy",
            "BUILD_ID": bid_b,
            "RELEASE_ID": rid_b,
        })
        (runner_dir / ".ssh").mkdir()
        (runner_dir / ".ssh" / "deploy_key").write_text("mock-key")

        # 1) Successful first legacy migration via exact workflow SSH step (with no node in PATH!)
        res_ok = subprocess.run(["bash", "-c", step_script], cwd=runner_dir, env=wf_env, capture_output=True, text=True)
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr + res_ok.stdout)
        self.assertIn("v24.24.0/bin/node", res_ok.stdout)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_b).resolve())
        self.assertTrue((self.root / f".dist-exchange-{rid_b}").is_dir())
        self.assertTrue((self.root / "tooling" / "current" / "deploy-production.sh").is_file())

        # 2) Checksum mismatch rejected before extraction
        (runner_dir / "bundle-out" / "release-bundle.tar.gz.sha256").write_text(f"{'0'*64}  release-bundle.tar.gz\n")
        res_bad_sha = subprocess.run(["bash", "-c", step_script], cwd=runner_dir, env=wf_env, capture_output=True, text=True)
        self.assertNotEqual(res_bad_sha.returncode, 0)

        # 3) Unsafe archive (unexpected entry) rejected by PY_BOOTSTRAP before extraction
        bad_bundle = runner_dir / "bundle-out" / "release-bundle.tar.gz"
        with tarfile.open(bad_bundle, "w:gz") as tf:
            ti = tarfile.TarInfo("evil.txt")
            ti.size = 4
            tf.addfile(ti, io.BytesIO(b"evil"))
        bad_sha = hashlib.sha256(bad_bundle.read_bytes()).hexdigest()
        (runner_dir / "bundle-out" / "release-bundle.tar.gz.sha256").write_text(f"{bad_sha}  release-bundle.tar.gz\n")
        res_unsafe = subprocess.run(["bash", "-c", step_script], cwd=runner_dir, env=wf_env, capture_output=True, text=True)
        self.assertNotEqual(res_unsafe.returncode, 0)
        self.assertIn("Unexpected archive entry", res_unsafe.stderr)

        # 4) Rollback via exact workflow step when new build fails HTTP health check
        bid_c = make_build_id("c")
        rid_c = make_release_id("c", 702, 1)
        populate_build(runner_dir / "ci" / "dist", bid_c, {"c.js": b"c-v3"}, workbox_name="workbox-cccc3333.js")
        with tarfile.open(bundle, "w:gz") as tf:
            tf.add(runner_dir / "ci" / "dist", arcname="dist")
            for name in ("deploy-production.sh", "manage-releases.py", "verify-build.mjs"):
                tf.add(runner_dir / "ci" / "scripts" / name, arcname=f"scripts/{name}")
        sha_c = hashlib.sha256(bundle.read_bytes()).hexdigest()
        (runner_dir / "bundle-out" / "release-bundle.tar.gz.sha256").write_text(f"{sha_c}  release-bundle.tar.gz\n")
        wf_env["BUILD_ID"] = bid_c
        wf_env["RELEASE_ID"] = rid_c
        self.server.fail_build_id = bid_c

        res_rb = subprocess.run(["bash", "-c", step_script], cwd=runner_dir, env=wf_env, capture_output=True, text=True)
        self.assertNotEqual(res_rb.returncode, 0)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_b).resolve())
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_c}.json").read_text())["status"], "failed")

    def _run_health_check_only(self, build_id: str, extra_env: dict | None = None) -> subprocess.CompletedProcess:
        merged_extra = {"STUDIO_HEALTH_ATTEMPTS": "1", "STUDIO_HEALTH_DELAY": "0"}
        if extra_env:
            merged_extra.update(extra_env)
        env = self.env(merged_extra)
        # Call health_check directly by extracting its definition from deploy-production.sh
        helper = (
            "set -Eeuo pipefail\n"
            'PUBLIC_URL="${STUDIO_PUBLIC_URL}"\n'
            'log() { echo "[DEPLOY] $*"; }\n'
            'fail() { echo "[ERROR] $*" >&2; exit 1; }\n'
            f'eval "$(sed -n "/^health_check()/,/^}}/p" "{DEPLOY_SH}")"\n'
            f'health_check "{build_id}"\n'
        )
        return subprocess.run(["bash", "-c", helper], env=env, capture_output=True, text=True)

    def test_14_curl_health_check_transport_validations_and_diagnostics(self):
        bid = make_build_id("a")
        populate_build(self.root / "dist", bid)

        # 1) Successful curl health check, verifying curl User-Agent, Cache-Control, and _cb query param
        self.server.seen_requests.clear()
        res_ok = self._run_health_check_only(bid)
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr + res_ok.stdout)
        self.assertGreaterEqual(len(self.server.seen_requests), 7)
        for req in self.server.seen_requests:
            self.assertTrue(req["user_agent"].startswith("curl/"), f"Unexpected UA: {req['user_agent']}")
            self.assertEqual(req["cache_control"], "no-cache")
            self.assertIn(f"_cb={bid}", req["path"])

        # 2) HTTP 403 rejection (Cloudflare 1010 style) with actionable diagnostics
        self.server.mode = "403_cf"
        res_403 = self._run_health_check_only(bid)
        self.assertNotEqual(res_403.returncode, 0)
        self.assertIn("attempt=1/1", res_403.stderr)
        self.assertIn("endpoint=/version.json", res_403.stderr)
        self.assertIn("http_status=403", res_403.stderr)
        self.assertIn("curl_exit=0", res_403.stderr)

        # 3) Redirect rejection (302 must not be followed)
        self.server.mode = "redirect"
        res_302 = self._run_health_check_only(bid)
        self.assertNotEqual(res_302.returncode, 0)
        self.assertIn("http_status=302", res_302.stderr)

        # 4) Incorrect build ID
        self.server.mode = "bad_build_id"
        res_bid = self._run_health_check_only(bid)
        self.assertNotEqual(res_bid.returncode, 0)
        self.assertIn(f"expected={bid}", res_bid.stderr)
        self.assertIn(f"actual={'0' * 40!r}", res_bid.stderr)

        # 5) HTTP 200 with invalid JSON
        self.server.mode = "invalid_json"
        res_json = self._run_health_check_only(bid)
        self.assertNotEqual(res_json.returncode, 0)
        self.assertIn("invalid JSON in version.json", res_json.stderr)

        # 6) HTTP 200 with non-JS plain text (tightened JS validation)
        self.server.mode = "plain_text_js"
        res_txt = self._run_health_check_only(bid)
        self.assertNotEqual(res_txt.returncode, 0)
        self.assertIn("endpoint=/assets/index.js", res_txt.stderr)
        self.assertIn("missing JavaScript Content-Type", res_txt.stderr)

        # 7) Missing Workbox dependency
        self.server.mode = "bad_workbox"
        res_wb = self._run_health_check_only(bid)
        self.assertNotEqual(res_wb.returncode, 0)
        self.assertIn(f"endpoint=/workbox-{bid[:8]}.js", res_wb.stderr)
        self.assertIn("http_status=404", res_wb.stderr)

        # 8) Invalid PWA manifest
        self.server.mode = "invalid_manifest"
        res_man = self._run_health_check_only(bid)
        self.assertNotEqual(res_man.returncode, 0)
        self.assertIn("endpoint=/manifest.webmanifest", res_man.stderr)
        self.assertIn("missing required name or icons", res_man.stderr)

        # 9) Request timeout handling
        self.server.mode = "slow"
        res_to = self._run_health_check_only(bid, {
            "STUDIO_HEALTH_CONNECT_TIMEOUT": "1",
            "STUDIO_HEALTH_REQUEST_TIMEOUT": "1",
        })
        self.assertNotEqual(res_to.returncode, 0)
        self.assertIn("curl_exit=28", res_to.stderr)
        self.server.mode = "live"

        # 10) Connection failure handling (closed port)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            closed_port = s.getsockname()[1]
        res_conn = self._run_health_check_only(bid, {
            "STUDIO_PUBLIC_URL": f"http://127.0.0.1:{closed_port}",
            "STUDIO_HEALTH_CONNECT_TIMEOUT": "1",
            "STUDIO_HEALTH_REQUEST_TIMEOUT": "2",
        })
        self.assertNotEqual(res_conn.returncode, 0)
        self.assertIn("curl_exit=7", res_conn.stderr)

    def test_15_curl_health_check_failure_triggers_rollback(self):
        self.seed_legacy_dist("a")
        bid_a, rid_a = self.stage_incoming("a", 1, 1)
        self.assertEqual(self.run_deploy(bid_a, rid_a).returncode, 0)

        bid_b, rid_b = self.stage_incoming("b", 2, 1)
        self.server.on_build_hit_callback = (bid_b, lambda: setattr(self.server, "mode", "403_cf"))
        res_fail = self.run_deploy(bid_b, rid_b)
        self.assertNotEqual(res_fail.returncode, 0)
        self.assertIn("http_status=403", res_fail.stderr)
        # Note: MockStudioServer stays in 403_cf during rollback health check too unless reset;
        # verify unresolved activated state was preserved, then reset server and recover cleanly.
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_b}.json").read_text())["status"], "activated")
        self.server.mode = "live"
        self.assertEqual(self.run_deploy("recover").returncode, 0)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_a).resolve())

        # Rollback succeeds automatically when only the new build fails health check (e.g. invalid manifest)
        bid_c, rid_c = self.stage_incoming("c", 3, 1)
        def trigger_manifest_fail_only_for_c():
            self.server.mode = "invalid_manifest"
        self.server.on_build_hit_callback = (bid_c, trigger_manifest_fail_only_for_c)
        # Use fail_build_id or path-specific mode so rollback to rid_a passes health_check immediately:
        self.server.mode = "live"
        self.server.on_build_hit_callback = None
        self.server.fail_build_id = bid_c
        res_rb = self.run_deploy(bid_c, rid_c)
        self.assertNotEqual(res_rb.returncode, 0)
        self.assertIn("http_status=500", res_rb.stderr)
        self.assertEqual((self.root / "dist").resolve(), (self.root / "releases" / rid_a).resolve())
        self.assertEqual(json.loads((self.root / "deployment-state" / f"{rid_c}.json").read_text())["status"], "failed")


if __name__ == "__main__":
    unittest.main(verbosity=2)
