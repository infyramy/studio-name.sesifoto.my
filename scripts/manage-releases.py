#!/usr/bin/env python3

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import tarfile
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(os.environ.get("STUDIO_DEPLOY_ROOT", "/home/slug.sesifoto.my"))
RELEASES = ROOT / "releases"
STATE = ROOT / "deployment-state"

KEEP_RELEASES = 5
FAILED_ASSET_DAYS = 7
FAILED_INCOMING_HOURS = 24
ORPHAN_RELEASE_HOURS = 24

RELEASE_ID_RE = re.compile(r"^[a-f0-9]{40}-[0-9]+-[0-9]+$")
WORKBOX_FILE_RE = re.compile(r"^workbox-[A-Za-z0-9_-]+\.js$")

VALID_STATUSES = {
    "prepared",
    "activated",
    "successful",
    "failed",
}


def now():
    return datetime.now(timezone.utc).isoformat()


def fsync_dir(path: Path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def ensure_real_dir(path: Path, create=False):
    if path.is_symlink():
        raise RuntimeError(f"Unexpected symlink directory: {path}")
    if create:
        path.mkdir(parents=True, exist_ok=True)
    if not path.is_dir():
        raise RuntimeError(f"Missing required directory: {path}")


def verify_inherited_lock(lock_fd: int, lock_path: Path):
    if lock_fd < 0:
        raise RuntimeError("Invalid lock file descriptor")
    if lock_path.is_symlink() or not lock_path.is_file():
        raise RuntimeError(f"Invalid lock file: {lock_path}")

    fd_stat = os.fstat(lock_fd)
    path_stat = os.stat(lock_path)
    if (fd_stat.st_dev, fd_stat.st_ino) != (path_stat.st_dev, path_stat.st_ino):
        raise RuntimeError("Inherited lock descriptor does not match deployment lock file")

    probe_fd = os.open(lock_path, os.O_RDWR)
    try:
        try:
            fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            fcntl.flock(probe_fd, fcntl.LOCK_UN)
            raise RuntimeError("Inherited lock descriptor does not hold exclusive lock")
    finally:
        os.close(probe_fd)

    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as exc:
        raise RuntimeError("Inherited lock descriptor does not own exclusive lock") from exc


@contextmanager
def deploy_lock(lock_fd: int | None = None):
    ensure_real_dir(ROOT, create=True)
    lock_path = ROOT / ".deploy.lock"
    if lock_path.is_symlink():
        raise RuntimeError(f"Unexpected lock symlink: {lock_path}")

    if lock_fd is not None:
        verify_inherited_lock(lock_fd, lock_path)
        yield
        return

    wait_seconds = int(os.environ.get("STUDIO_LOCK_WAIT", "300"))
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        deadline = time.monotonic() + max(0, wait_seconds)
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("Deployment lock unavailable")
                time.sleep(0.1)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def validate_id(release_id):
    if not RELEASE_ID_RE.fullmatch(release_id):
        raise ValueError("Invalid release ID")


def metadata_path(release_id):
    validate_id(release_id)
    return STATE / f"{release_id}.json"


def load_metadata(release_id):
    ensure_real_dir(STATE)
    path = metadata_path(release_id)

    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Invalid metadata file: {path}")

    data = json.loads(path.read_text())

    if data.get("releaseId") != release_id:
        raise RuntimeError(f"Metadata releaseId mismatch: {release_id}")

    if data.get("buildId") != release_id.split("-")[0]:
        raise RuntimeError(f"Metadata buildId mismatch: {release_id}")

    if data.get("status") not in VALID_STATUSES:
        raise RuntimeError(f"Invalid metadata status: {release_id}")

    return data


def save_metadata(data):
    ensure_real_dir(STATE, create=True)

    target = metadata_path(data["releaseId"])

    fd, temporary = tempfile.mkstemp(
        prefix=".metadata-",
        dir=STATE,
    )

    try:
        with os.fdopen(fd, "w") as file:
            json.dump(data, file, indent=2)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())

        os.replace(temporary, target)
        fsync_dir(STATE)

    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def inventory_assets(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise RuntimeError(f"Invalid release directory: {directory}")

    assets = directory / "assets"
    inventory = []

    if not assets.is_dir() or assets.is_symlink():
        raise RuntimeError("Invalid assets directory")

    for path in sorted(assets.rglob("*")):
        if path.is_symlink():
            raise RuntimeError(f"Unexpected symlink: {path}")

        if not path.is_file():
            continue

        rel = path.relative_to(directory)
        safe_asset_path(directory, rel.as_posix())

        with path.open("rb") as file:
            checksum = hashlib.file_digest(file, "sha256").hexdigest()

        inventory.append({
            "path": rel.as_posix(),
            "sha256": checksum,
            "size": path.stat().st_size,
        })

    # Also inventory hashed Workbox runtime files (workbox-*.js) at release root
    # so previous service workers keep resolving their Workbox dependencies.
    for path in sorted(directory.iterdir()):
        if not WORKBOX_FILE_RE.fullmatch(path.name):
            continue
        if path.is_symlink() or not path.is_file():
            raise RuntimeError(f"Invalid workbox file: {path}")
        safe_asset_path(directory, path.name)
        with path.open("rb") as file:
            checksum = hashlib.file_digest(file, "sha256").hexdigest()
        inventory.append({
            "path": path.name,
            "sha256": checksum,
            "size": path.stat().st_size,
        })

    return inventory


def prepare(release_id, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)
        ensure_real_dir(RELEASES)

        directory = RELEASES / release_id

        if not directory.is_dir() or directory.is_symlink():
            raise RuntimeError("Release directory missing")

        if metadata_path(release_id).exists():
            raise RuntimeError("Metadata already exists")

        build_id = release_id.split("-")[0]

        version_file = directory / "version.json"
        if version_file.is_symlink() or not version_file.is_file():
            raise RuntimeError("Invalid version.json")

        version = json.loads(version_file.read_text())

        if version.get("buildId") != build_id:
            raise RuntimeError("Build ID mismatch")

        live = ROOT / "dist"
        if live.is_symlink():
            prev_release_id = resolve_active_release()
            prev_ver = RELEASES / prev_release_id / "version.json"
            if prev_ver.is_symlink() or not prev_ver.is_file():
                raise RuntimeError("Invalid previous release version.json")
            prev_build_id = json.loads(prev_ver.read_text()).get("buildId")
            legacy_migration = False
        elif live.is_dir():
            prev_release_id = None
            prev_ver = live / "version.json"
            if prev_ver.is_symlink() or not prev_ver.is_file():
                raise RuntimeError("Invalid legacy live version.json")
            prev_build_id = json.loads(prev_ver.read_text()).get("buildId")
            legacy_migration = True
        else:
            raise RuntimeError("Live build missing")

        data = {
            "releaseId": release_id,
            "buildId": build_id,
            "previousReleaseId": prev_release_id,
            "previousBuildId": prev_build_id,
            "legacyMigration": legacy_migration,
            "status": "prepared",
            "createdAt": now(),
            "activatedAt": None,
            "completedAt": None,
            "originalAssets": inventory_assets(directory),
        }

        save_metadata(data)

        print(
            f"[STATE] Prepared {release_id}: "
            f"{len(data['originalAssets'])} original assets"
        )


def update_status(release_id, status, lock_fd=None):
    if status not in VALID_STATUSES:
        raise ValueError("Invalid release status")

    with deploy_lock(lock_fd=lock_fd):
        data = load_metadata(release_id)

        transitions = {
            "prepared": {"activated", "failed"},
            "activated": {"successful", "failed"},
            "successful": set(),
            "failed": set(),
        }

        current = data["status"]

        if status == current:
            return

        if status not in transitions[current]:
            raise RuntimeError(
                f"Invalid transition: {current} -> {status}"
            )

        data["status"] = status

        if status == "activated":
            data["activatedAt"] = now()

        if status in {"successful", "failed"}:
            data["completedAt"] = now()

        save_metadata(data)

        print(f"[STATE] {release_id}: {status}")


def mark_ready(release_id, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)
        incoming_root = ROOT / "incoming"
        ensure_real_dir(incoming_root)
        incoming = incoming_root / release_id
        ensure_real_dir(incoming)

        dist_dir = incoming / "dist"
        verifier = incoming / "verify-build.mjs"
        if dist_dir.is_symlink() or not dist_dir.is_dir():
            raise RuntimeError("Incoming dist missing or symlink")
        if verifier.is_symlink() or not verifier.is_file():
            raise RuntimeError("Incoming verifier missing or symlink")

        ready_file = incoming / ".ready"
        if ready_file.is_symlink():
            raise RuntimeError("Unexpected symlink at .ready marker")

        payload = {
            "releaseId": release_id,
            "buildId": release_id.split("-")[0],
            "readyAt": now(),
        }

        fd, temporary = tempfile.mkstemp(prefix=".ready-", dir=incoming)
        try:
            with os.fdopen(fd, "w") as file:
                json.dump(payload, file, indent=2)
                file.write("\n")
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, ready_file)
            fsync_dir(incoming)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

        print(f"[UPLOAD] Ready marker published: {release_id}")


def publish_tooling(release_id, source_dir: Path | None = None, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)
        tooling_root = ROOT / "tooling"
        tooling_releases = tooling_root / "releases"
        ensure_real_dir(tooling_root, create=True)
        ensure_real_dir(tooling_releases, create=True)

        target_dir = tooling_releases / release_id
        if target_dir.is_symlink():
            raise RuntimeError(f"Unexpected symlink at tooling dir: {target_dir}")

        src = source_dir or Path(__file__).resolve().parent
        required_files = ("deploy-production.sh", "manage-releases.py", "verify-build.mjs")
        for name in required_files:
            f = src / name
            if f.is_symlink() or not f.is_file():
                raise RuntimeError(f"Missing or symlinked tooling file: {f}")

        if not target_dir.exists():
            tmp_dir = Path(tempfile.mkdtemp(prefix=f".tooling-{release_id}-", dir=tooling_releases))
            try:
                for name in required_files:
                    dst = tmp_dir / name
                    shutil.copy2(src / name, dst)
                    if name.endswith((".sh", ".py")):
                        os.chmod(dst, 0o755)
                    else:
                        os.chmod(dst, 0o644)
                    with dst.open("rb") as f_obj:
                        os.fsync(f_obj.fileno())
                fsync_dir(tmp_dir)
                os.replace(tmp_dir, target_dir)
                fsync_dir(tooling_releases)
            finally:
                if tmp_dir.exists():
                    shutil.rmtree(tmp_dir, ignore_errors=True)

        plan = retention_plan()
        other_unresolved = set(plan["unresolved"]) - {release_id}
        if not other_unresolved:
            current_link = tooling_root / "current"
            tmp_link = tooling_root / f".current-{os.getpid()}"
            if tmp_link.is_symlink() or tmp_link.exists():
                tmp_link.unlink()
            os.symlink(target_dir, tmp_link)
            os.replace(tmp_link, current_link)
            fsync_dir(tooling_root)

        print(f"[TOOLING] Published recovery tooling: {target_dir}")


def stage_bundle(release_id, archive_path_str: str, expected_sha256: str, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)
        if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
            raise ValueError("Invalid expected SHA-256 digest")

        archive_path = Path(archive_path_str)
        if archive_path.is_symlink() or not archive_path.is_file():
            raise RuntimeError(f"Invalid archive file: {archive_path}")

        actual_sha256 = asset_digest(archive_path)
        if actual_sha256 != expected_sha256:
            raise RuntimeError(
                f"Archive SHA-256 mismatch: expected {expected_sha256}, got {actual_sha256}"
            )

        ensure_real_dir(RELEASES, create=True)
        if (RELEASES / release_id).exists() or (RELEASES / release_id).is_symlink():
            raise RuntimeError(f"Release already exists: {release_id}")
        if (ROOT / f".dist-exchange-{release_id}").exists() or (ROOT / f".dist-exchange-{release_id}").is_symlink():
            raise RuntimeError(f"Exchange path already exists: {release_id}")

        incoming_root = ROOT / "incoming"
        ensure_real_dir(incoming_root, create=True)
        incoming = incoming_root / release_id
        if incoming.exists() or incoming.is_symlink():
            raise RuntimeError(f"Incoming release already exists: {release_id}")

        allowed_scripts = {
            "scripts/deploy-production.sh": "deploy-production.sh",
            "scripts/manage-releases.py": "manage-releases.py",
            "scripts/verify-build.mjs": "verify-build.mjs",
        }

        tmp_incoming = Path(tempfile.mkdtemp(prefix=f".stage-{release_id}-", dir=incoming_root))
        try:
            seen_entries = set()
            with tarfile.open(archive_path, "r:gz") as tf:
                members = tf.getmembers()
                if not members:
                    raise RuntimeError("Empty release archive")

                for member in members:
                    if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo() or member.isdev():
                        raise RuntimeError(f"Unsafe tar member type: {member.name}")

                    rel = Path(member.name)
                    if rel.is_absolute() or ".." in rel.parts or not rel.parts:
                        raise RuntimeError(f"Unsafe tar member path: {member.name}")

                    norm = rel.as_posix()
                    if norm in seen_entries:
                        raise RuntimeError(f"Duplicate archive entry: {norm}")
                    seen_entries.add(norm)
                    if norm == "dist" or norm.startswith("dist/"):
                        dest = tmp_incoming / rel
                    elif norm == "scripts":
                        continue
                    elif norm in allowed_scripts:
                        dest = tmp_incoming / allowed_scripts[norm]
                    else:
                        raise RuntimeError(f"Unexpected tar member: {member.name}")

                    if member.isdir():
                        dest.mkdir(parents=True, exist_ok=True)
                    elif member.isfile():
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        src_f = tf.extractfile(member)
                        if src_f is None:
                            raise RuntimeError(f"Unable to read tar member: {member.name}")
                        with src_f, dest.open("wb") as out_f:
                            shutil.copyfileobj(src_f, out_f)
                            out_f.flush()
                            os.fsync(out_f.fileno())
                        if norm in allowed_scripts and norm.endswith((".sh", ".py")):
                            os.chmod(dest, 0o755)
                        else:
                            os.chmod(dest, 0o644)
                    else:
                        raise RuntimeError(f"Unsupported tar member: {member.name}")

            if not (tmp_incoming / "dist").is_dir() or not (tmp_incoming / "verify-build.mjs").is_file():
                raise RuntimeError("Archive missing required dist/ or verify-build.mjs")

            fsync_dir(tmp_incoming)
            os.replace(tmp_incoming, incoming)
            fsync_dir(incoming_root)
        finally:
            if tmp_incoming.exists():
                shutil.rmtree(tmp_incoming, ignore_errors=True)

        publish_tooling(release_id, source_dir=incoming, lock_fd=lock_fd)
        mark_ready(release_id, lock_fd=lock_fd)
        print(f"[UPLOAD] Staged and verified bundle: {release_id}")


def list_releases():
    if not STATE.exists():
        print("[STATE] No deployment metadata")
        return

    ensure_real_dir(STATE)
    for path in sorted(STATE.glob("*-*-*.json")):
        if not RELEASE_ID_RE.fullmatch(path.stem):
            continue
        data = load_metadata(path.stem)

        print(
            data["releaseId"],
            data["status"],
            f"assets={len(data['originalAssets'])}",
        )


def resolve_active_release():
    live = ROOT / "dist"
    if not live.is_symlink():
        return None

    ensure_real_dir(RELEASES)
    target = live.resolve(strict=True)
    releases_root = RELEASES.resolve(strict=True)
    if target.parent != releases_root:
        raise RuntimeError(f"Unexpected live release path: {target}")
    validate_id(target.name)
    return target.name


def load_legacy_migration_id():
    legacy_file = STATE / "legacy.json"
    if not legacy_file.exists():
        return None
    if legacy_file.is_symlink() or not legacy_file.is_file():
        raise RuntimeError("Invalid legacy metadata file")
    data = json.loads(legacy_file.read_text())
    migration_id = data.get("migrationReleaseId")
    validate_id(migration_id)
    return migration_id


def retention_plan():
    current_time = datetime.now(timezone.utc)
    ensure_real_dir(ROOT)
    active_id = resolve_active_release()
    load_legacy_migration_id() if STATE.exists() else None

    records = []
    record_map = {}

    if STATE.exists():
        ensure_real_dir(STATE)

        for path in sorted(STATE.glob("*-*-*.json")):
            if not RELEASE_ID_RE.fullmatch(path.stem):
                raise RuntimeError(f"Invalid metadata filename: {path.name}")

            data = load_metadata(path.stem)
            records.append(data)
            record_map[data["releaseId"]] = data

    successful = sorted(
        (
            item for item in records
            if item["status"] == "successful"
        ),
        key=lambda item: datetime.fromisoformat(
            item["completedAt"]
        ),
        reverse=True,
    )

    retained_ordered = []
    active_record = record_map.get(active_id) if active_id else None
    if active_record and active_record["status"] == "successful":
        top_ids = [item["releaseId"] for item in successful[:KEEP_RELEASES]]
        if active_id not in top_ids:
            top_ids = [item["releaseId"] for item in successful[:KEEP_RELEASES - 1]] + [active_id]
        retained_set = set(top_ids)
        retained_ordered = [
            item["releaseId"] for item in successful if item["releaseId"] in retained_set
        ]
    else:
        retained_ordered = [item["releaseId"] for item in successful[:KEEP_RELEASES]]

    retained_set = set(retained_ordered)

    protected_failed = set()
    unresolved = set()
    expired_releases = set()
    expired_incoming = set()

    for item in records:
        release_id = item["releaseId"]
        status = item["status"]

        if status in {"prepared", "activated"}:
            unresolved.add(release_id)
            continue

        completed = datetime.fromisoformat(
            item["completedAt"]
        )

        age = current_time - completed

        if status == "successful":
            expired_incoming.add(release_id)

            if release_id not in retained_set:
                expired_releases.add(release_id)

        elif status == "failed":
            if age >= timedelta(
                hours=FAILED_INCOMING_HOURS
            ):
                expired_incoming.add(release_id)

            if (
                item["activatedAt"]
                and age < timedelta(days=FAILED_ASSET_DAYS)
            ):
                protected_failed.add(release_id)

            elif age >= timedelta(
                hours=FAILED_INCOMING_HOURS
            ):
                expired_releases.add(release_id)

    if active_id:
        expired_releases.discard(active_id)
    expired_releases -= retained_set
    expired_releases -= protected_failed
    expired_releases -= unresolved

    orphan_releases = set()
    if RELEASES.exists():
        ensure_real_dir(RELEASES)
        for entry in sorted(RELEASES.iterdir()):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if not RELEASE_ID_RE.fullmatch(entry.name):
                continue
            if entry.name in record_map:
                continue
            if entry.name == active_id:
                continue
            mtime = datetime.fromtimestamp(
                entry.stat().st_mtime,
                tz=timezone.utc,
            )
            if (current_time - mtime) >= timedelta(hours=ORPHAN_RELEASE_HOURS):
                orphan_releases.add(entry.name)

    incoming_root = ROOT / "incoming"
    if incoming_root.exists():
        ensure_real_dir(incoming_root)
        for entry in sorted(incoming_root.iterdir()):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if not RELEASE_ID_RE.fullmatch(entry.name):
                continue
            if entry.name in record_map or entry.name == active_id:
                continue
            mtime = datetime.fromtimestamp(
                entry.stat().st_mtime,
                tz=timezone.utc,
            )
            if (current_time - mtime) >= timedelta(hours=FAILED_INCOMING_HOURS):
                expired_incoming.add(entry.name)

    obsolete_exchanges = set()
    if not unresolved and ROOT.exists():
        prefix = ".dist-exchange-"
        for entry in sorted(ROOT.iterdir()):
            if not entry.name.startswith(prefix):
                continue
            rel_id = entry.name[len(prefix):]
            if not RELEASE_ID_RE.fullmatch(rel_id):
                continue
            if not entry.is_symlink():
                continue
            rec = record_map.get(rel_id)
            if rec is None or rec["status"] in {"successful", "failed"}:
                obsolete_exchanges.add(entry.name)

    protected_tooling = set(retained_set) | protected_failed | unresolved
    if active_id:
        protected_tooling.add(active_id)
    current_tooling_link = ROOT / "tooling" / "current"
    if current_tooling_link.is_symlink():
        try:
            protected_tooling.add(current_tooling_link.resolve(strict=True).name)
        except OSError:
            pass

    expired_tooling = set()
    tooling_releases = ROOT / "tooling" / "releases"
    if tooling_releases.exists() and not tooling_releases.is_symlink():
        for entry in sorted(tooling_releases.iterdir()):
            if entry.is_symlink() or not entry.is_dir():
                continue
            if not RELEASE_ID_RE.fullmatch(entry.name):
                continue
            if entry.name not in protected_tooling:
                expired_tooling.add(entry.name)

    return {
        "mode": "dry-run",
        "activeRelease": active_id,
        "protectedActive": active_id,
        "retainedSuccessful": retained_ordered,
        "protectedFailed": sorted(protected_failed),
        "unresolved": sorted(unresolved),
        "cleanupBlocked": bool(unresolved),
        "expiredReleaseCandidates": sorted(expired_releases),
        "expiredIncomingCandidates": sorted(expired_incoming),
        "orphanReleaseCandidates": sorted(orphan_releases),
        "obsoleteExchangeSymlinks": sorted(obsolete_exchanges),
        "expiredToolingCandidates": sorted(expired_tooling),
    }


def print_retention_plan():
    print(json.dumps(retention_plan(), indent=2))


def asset_digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def safe_asset_path(directory, relative):
    if directory.is_symlink() or not directory.is_dir():
        raise RuntimeError(f"Invalid asset root directory: {directory}")

    path = Path(relative)

    if path.is_absolute() or ".." in path.parts:
        raise RuntimeError(f"Invalid asset path: {relative}")

    is_assets_subpath = len(path.parts) >= 2 and path.parts[0] == "assets"
    is_workbox_root = len(path.parts) == 1 and bool(WORKBOX_FILE_RE.fullmatch(path.parts[0]))
    if not (is_assets_subpath or is_workbox_root):
        raise RuntimeError(f"Invalid asset path: {relative}")

    target = directory

    for part in path.parts:
        target = target / part

        if target.is_symlink():
            raise RuntimeError(f"Unexpected symlink: {target}")

    return target


def publish_asset(source, target, checksum):
    if source.is_symlink() or not source.is_file():
        raise RuntimeError(f"Missing source asset: {source}")

    if asset_digest(source) != checksum:
        raise RuntimeError(f"Source checksum mismatch: {source}")

    if target.is_symlink():
        raise RuntimeError(f"Unexpected target symlink: {target}")

    if target.exists():
        if not target.is_file() or asset_digest(target) != checksum:
            raise RuntimeError(f"Asset collision: {target}")

        return False

    target.parent.mkdir(parents=True, exist_ok=True)

    fd, temporary = tempfile.mkstemp(
        prefix=".asset-",
        dir=target.parent,
    )

    os.close(fd)

    try:
        shutil.copy2(source, temporary)

        tmp_path = Path(temporary)
        with tmp_path.open("rb") as tmp_file:
            os.fsync(tmp_file.fileno())

        if asset_digest(tmp_path) != checksum:
            raise RuntimeError(f"Copy checksum mismatch: {target}")

        os.link(temporary, target)
        fsync_dir(target.parent)

    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

    return True


def merge_inventory(source_id, destination):
    data = load_metadata(source_id)
    source = RELEASES / source_id

    if not source.is_dir() or source.is_symlink():
        raise RuntimeError(f"Invalid source release: {source}")

    copied = 0

    for asset in data["originalAssets"]:
        relative = asset["path"]

        source_file = safe_asset_path(source, relative)
        target_file = safe_asset_path(destination, relative)

        if publish_asset(
            source_file,
            target_file,
            asset["sha256"],
        ):
            copied += 1

    print(f"[ASSETS] {source_id}: {copied} assets added")


def merge_retained(release_id, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)
        ensure_real_dir(RELEASES)

        destination = RELEASES / release_id
        current = load_metadata(release_id)

        if not destination.is_dir() or destination.is_symlink():
            raise RuntimeError("Invalid destination release")

        if current["status"] != "prepared":
            raise RuntimeError("Destination must be prepared")

        plan = retention_plan()

        unresolved = set(plan["unresolved"]) - {release_id}

        if unresolved:
            raise RuntimeError(
                f"Unresolved deployments: {sorted(unresolved)}"
            )

        active_id = plan["activeRelease"]

        if active_id:
            if not metadata_path(active_id).is_file():
                raise RuntimeError("Active release metadata missing")

            if load_metadata(active_id)["status"] != "successful":
                raise RuntimeError("Active release is not successful")

        retained_list = []
        if active_id and active_id != release_id:
            retained_list.append(active_id)

        for rid in plan["retainedSuccessful"]:
            if rid == release_id or rid in retained_list:
                continue
            if len(retained_list) >= KEEP_RELEASES - 1:
                break
            retained_list.append(rid)

        retained = set(retained_list)
        retained.update(plan["protectedFailed"])
        retained.discard(release_id)

        for source_id in sorted(retained):
            if not metadata_path(source_id).is_file():
                raise RuntimeError(
                    f"Missing retained release metadata: {source_id}"
                )

            merge_inventory(source_id, destination)

        merge_legacy(destination)

        print("[ASSETS] Retained asset merge completed")


def record_legacy(release_id, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        validate_id(release_id)

        live = ROOT / "dist"
        target = STATE / "legacy.json"

        if live.is_symlink() or not live.is_dir():
            raise RuntimeError("Expected physical legacy dist")

        ensure_real_dir(STATE, create=True)

        data = {
            "migrationReleaseId": release_id,
            "createdAt": now(),
            "originalAssets": inventory_assets(live),
        }

        if target.exists():
            if target.is_symlink() or not target.is_file():
                raise RuntimeError("Invalid legacy metadata file")
            existing = json.loads(target.read_text())
            previous_id = existing["migrationReleaseId"]
            previous = load_metadata(previous_id)

            if previous["status"] != "failed":
                raise RuntimeError(
                    "Previous legacy migration is unresolved"
                )

            for asset in existing["originalAssets"]:
                source = safe_asset_path(live, asset["path"])

                if not source.is_file():
                    raise RuntimeError(
                        f"Missing legacy asset: {source}"
                    )

                if asset_digest(source) != asset["sha256"]:
                    raise RuntimeError(
                        f"Legacy asset checksum mismatch: {source}"
                    )

            data["originalAssets"] = existing["originalAssets"]
            data["createdAt"] = existing["createdAt"]

            print("[LEGACY] Reusing original inventory")

        fd, temporary = tempfile.mkstemp(
            prefix=".legacy-",
            dir=STATE,
        )

        try:
            with os.fdopen(fd, "w") as file:
                json.dump(data, file, indent=2)
                file.flush()
                os.fsync(file.fileno())

            os.replace(temporary, target)
            fsync_dir(STATE)

        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

        print("[LEGACY] Original asset inventory recorded")


def merge_legacy(destination):
    metadata = STATE / "legacy.json"

    if not metadata.exists():
        return

    if metadata.is_symlink() or not metadata.is_file():
        raise RuntimeError("Invalid legacy metadata file")

    data = json.loads(metadata.read_text())
    migration_id = data["migrationReleaseId"]

    validate_id(migration_id)

    migration = load_metadata(migration_id)

    if migration["status"] != "successful":
        raise RuntimeError("Legacy migration is unresolved")

    completed = datetime.fromisoformat(
        migration["completedAt"]
    )

    age = datetime.now(timezone.utc) - completed

    if age >= timedelta(days=FAILED_ASSET_DAYS):
        print("[LEGACY] Asset retention expired")
        return

    source = ROOT / f".dist-exchange-{migration_id}"

    if not source.is_dir() or source.is_symlink():
        raise RuntimeError("Legacy backup missing")

    copied = 0

    for asset in data["originalAssets"]:
        if publish_asset(
            safe_asset_path(source, asset["path"]),
            safe_asset_path(destination, asset["path"]),
            asset["sha256"],
        ):
            copied += 1

    print(f"[LEGACY] {copied} assets retained")


def check_pending():
    plan = retention_plan()

    if plan["unresolved"]:
        for release_id in plan["unresolved"]:
            data = load_metadata(release_id)

            print(
                f"[RECOVERY] {release_id}: "
                f"{data['status']}"
            )

        raise RuntimeError(
            "Unresolved deployment detected. "
            "Manual recovery required."
        )

    active_id = plan["activeRelease"]

    if active_id:
        data = load_metadata(active_id)

        if data["status"] != "successful":
            raise RuntimeError(
                "Active release is not marked successful"
            )

    print("[RECOVERY] No unresolved deployments")


def cleanup_releases(apply=False, lock_fd=None):
    with deploy_lock(lock_fd=lock_fd):
        check_pending()

        plan = retention_plan()

        if plan["cleanupBlocked"]:
            raise RuntimeError("Cleanup blocked")

        live = ROOT / "dist"

        if not live.is_symlink():
            raise RuntimeError(
                "Cleanup requires a managed active release"
            )

        active = live.resolve(strict=True)

        if active.parent != RELEASES.resolve(strict=True):
            raise RuntimeError("Unexpected active release path")

        if load_metadata(active.name)["status"] != "successful":
            raise RuntimeError("Active release is not successful")

        legacy_migration_id = load_legacy_migration_id()
        legacy_backup = (
            (ROOT / f".dist-exchange-{legacy_migration_id}").resolve()
            if legacy_migration_id
            and (ROOT / f".dist-exchange-{legacy_migration_id}").exists()
            and not (ROOT / f".dist-exchange-{legacy_migration_id}").is_symlink()
            else None
        )

        dir_candidates = []

        for release_id in plan["expiredReleaseCandidates"]:
            validate_id(release_id)

            directory = RELEASES / release_id

            if directory.resolve() == active:
                raise RuntimeError("Refusing to remove active release")

            dir_candidates.append(directory)

        for release_id in plan["orphanReleaseCandidates"]:
            validate_id(release_id)

            directory = RELEASES / release_id

            if metadata_path(release_id).exists():
                raise RuntimeError(f"Refusing to remove non-orphan: {release_id}")

            if directory.resolve() == active:
                raise RuntimeError("Refusing to remove active release")

            dir_candidates.append(directory)

        for release_id in plan["expiredIncomingCandidates"]:
            validate_id(release_id)
            dir_candidates.append(ROOT / "incoming" / release_id)

        for release_id in plan.get("expiredToolingCandidates", []):
            validate_id(release_id)
            dir_candidates.append(ROOT / "tooling" / "releases" / release_id)

        for directory in dir_candidates:
            if directory.is_symlink():
                raise RuntimeError(
                    f"Unexpected cleanup symlink: {directory}"
                )

            if directory.parent.is_symlink():
                raise RuntimeError(
                    f"Unexpected parent symlink: {directory.parent}"
                )

            if directory.exists() and not directory.is_dir():
                raise RuntimeError(
                    f"Unexpected cleanup target: {directory}"
                )

            if directory.resolve() == active:
                raise RuntimeError("Active release protected")

            if legacy_backup and directory.resolve() == legacy_backup:
                raise RuntimeError("Legacy backup protected")

        exchange_symlinks = []
        for name in plan["obsoleteExchangeSymlinks"]:
            entry = ROOT / name
            if not entry.is_symlink():
                raise RuntimeError(
                    f"Refusing to remove non-symlink exchange path: {entry}"
                )
            exchange_symlinks.append(entry)

        for directory in dir_candidates:
            if not directory.exists():
                continue

            if not apply:
                print(f"[DRY-RUN] Would remove: {directory}")
                continue

            shutil.rmtree(directory)
            fsync_dir(directory.parent)
            print(f"[CLEANUP] Removed: {directory}")

        for symlink in exchange_symlinks:
            if not symlink.is_symlink():
                continue

            if not apply:
                print(f"[DRY-RUN] Would unlink: {symlink}")
                continue

            symlink.unlink()
            fsync_dir(ROOT)
            print(f"[CLEANUP] Unlinked: {symlink}")

        print(
            "[CLEANUP] Completed"
            if apply
            else "[CLEANUP] Dry-run completed"
        )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--lock-fd",
        type=int,
        default=None,
    )

    commands = parser.add_subparsers(
        dest="command",
        required=True,
    )

    prepare_parser = commands.add_parser("prepare")
    prepare_parser.add_argument("release_id")

    status_parser = commands.add_parser("status")
    status_parser.add_argument("release_id")
    status_parser.add_argument(
        "status",
        choices=sorted(VALID_STATUSES),
    )

    mark_ready_parser = commands.add_parser("mark-ready")
    mark_ready_parser.add_argument("release_id")

    publish_tooling_parser = commands.add_parser("publish-tooling")
    publish_tooling_parser.add_argument("release_id")

    stage_bundle_parser = commands.add_parser("stage-bundle")
    stage_bundle_parser.add_argument("release_id")
    stage_bundle_parser.add_argument("archive_path")
    stage_bundle_parser.add_argument("expected_sha256")

    commands.add_parser("list")
    commands.add_parser("plan")
    commands.add_parser("check-pending")

    cleanup_parser = commands.add_parser("cleanup")
    cleanup_parser.add_argument(
        "--apply",
        action="store_true",
    )

    legacy_parser = commands.add_parser("record-legacy")
    legacy_parser.add_argument("release_id")

    merge_parser = commands.add_parser("merge-retained")
    merge_parser.add_argument("release_id")

    args = parser.parse_args()

    if args.command == "prepare":
        prepare(args.release_id, lock_fd=args.lock_fd)

    elif args.command == "status":
        update_status(args.release_id, args.status, lock_fd=args.lock_fd)

    elif args.command == "mark-ready":
        mark_ready(args.release_id, lock_fd=args.lock_fd)

    elif args.command == "publish-tooling":
        publish_tooling(args.release_id, lock_fd=args.lock_fd)

    elif args.command == "stage-bundle":
        stage_bundle(args.release_id, args.archive_path, args.expected_sha256, lock_fd=args.lock_fd)

    elif args.command == "list":
        list_releases()

    elif args.command == "plan":
        print_retention_plan()

    elif args.command == "check-pending":
        check_pending()

    elif args.command == "cleanup":
        cleanup_releases(apply=args.apply, lock_fd=args.lock_fd)

    elif args.command == "record-legacy":
        record_legacy(args.release_id, lock_fd=args.lock_fd)

    elif args.command == "merge-retained":
        merge_retained(args.release_id, lock_fd=args.lock_fd)


if __name__ == "__main__":
    main()
