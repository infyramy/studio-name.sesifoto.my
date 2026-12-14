#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

ROOT="${STUDIO_DEPLOY_ROOT:-/home/slug.sesifoto.my}"
LIVE="$ROOT/dist"
RELEASES="$ROOT/releases"
PUBLIC_URL="${STUDIO_PUBLIC_URL:-https://studio-demo.sesifoto.my}"
LOCK_WAIT="${STUDIO_LOCK_WAIT:-300}"
SCRIPT_DIR="$(dirname "$(realpath "$0")")"
MANAGER="$SCRIPT_DIR/manage-releases.py"
DEFAULT_VERIFIER="$SCRIPT_DIR/verify-build.mjs"

CURRENT_STAGE="runtime_initialization"

log() {
  echo "[DEPLOY] $*"
}

fail() {
  echo "[ERROR] (stage=${CURRENT_STAGE}) $*" >&2
  exit 1
}

trap 'rc=$?; echo "[ERROR] Aborted at stage=${CURRENT_STAGE} (exit=${rc})" >&2' ERR

export NVM_DIR="${NVM_DIR:-/root/.nvm}"

node_major_version() {
  if command -v node >/dev/null 2>&1; then
    node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
  fi
}

resolve_node24() {
  local current_major
  current_major="$(node_major_version)"
  if [[ "$current_major" == "24" ]]; then
    log "Runtime check: using Node.js 24 from PATH ($(command -v node))"
    return 0
  fi

  local nvm_nodes_dir="$NVM_DIR/versions/node"
  if [[ -d "$nvm_nodes_dir" ]]; then
    local ver_dir node_bin cand_major
    while IFS= read -r ver_dir; do
      [[ -n "$ver_dir" ]] || continue
      node_bin="$nvm_nodes_dir/$ver_dir/bin/node"
      if [[ -x "$node_bin" ]]; then
        cand_major="$("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
        if [[ "$cand_major" == "24" ]]; then
          export PATH="$nvm_nodes_dir/$ver_dir/bin:$PATH"
          log "Runtime check: using Node.js 24 from NVM ($node_bin)"
          return 0
        fi
      fi
    done < <(
      for d in "$nvm_nodes_dir"/v24.*; do
        [[ -d "$d" ]] || continue
        basename "$d"
      done | sed 's/^v//' | sort -t. -k1,1nr -k2,2nr -k3,3nr | sed 's/^/v/'
    )
  fi

  fail "Node.js 24 is required (PATH node major: ${current_major:-none}; checked $nvm_nodes_dir)"
}

resolve_node24

for cmd in node rsync curl flock python3; do
  command -v "$cmd" >/dev/null ||
    fail "$cmd unavailable"
done

NODE_MAJOR="$(node_major_version)"
[[ "$NODE_MAJOR" == "24" ]] ||
  fail "Node.js 24 is required (found: ${NODE_MAJOR:-none})"

CURRENT_STAGE="lock_validation"
log "Validating deployment root and acquiring exclusive lock"

[[ -d "$ROOT" && ! -L "$ROOT" ]] || fail "Production root missing or symlink"
[[ -d "$LIVE" ]] || fail "Live build missing"
[[ -f "$MANAGER" && ! -L "$MANAGER" ]] || fail "Release manager missing or symlink"
[[ ! -L "$RELEASES" ]] || fail "Releases directory cannot be a symlink"
[[ ! -L "$ROOT/incoming" ]] || fail "Incoming directory cannot be a symlink"
[[ ! -L "$ROOT/deployment-state" ]] || fail "State directory cannot be a symlink"
[[ ! -L "$ROOT/.deploy.lock" ]] || fail "Lock file cannot be a symlink"

if ! python3 - "$ROOT/.deploy.lock" <<'PY' 2>/dev/null
import fcntl, os, sys
from pathlib import Path
lock_path = Path(sys.argv[1])
if lock_path.is_symlink() or not lock_path.is_file():
    raise SystemExit(1)
fd_stat = os.fstat(9)
path_stat = os.stat(lock_path)
if (fd_stat.st_dev, fd_stat.st_ino) != (path_stat.st_dev, path_stat.st_ino):
    raise SystemExit(1)
probe = os.open(lock_path, os.O_RDWR)
try:
    try:
        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        fcntl.flock(probe, fcntl.LOCK_UN)
        raise SystemExit(1)
finally:
    os.close(probe)
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit(1)
PY
then
  exec 9>"$ROOT/.deploy.lock"
  flock -w "$LOCK_WAIT" 9 || fail "Deployment lock unavailable"
fi

mkdir -p "$RELEASES"

manage_release() {
  STUDIO_DEPLOY_ROOT="$ROOT" python3 "$MANAGER" --lock-fd 9 "$@"
}

read_build_id() {
  local dir="$1"
  [[ ! -L "$dir/version.json" && -f "$dir/version.json" ]] ||
    fail "Invalid version.json in $dir"
  node -e '
    const fs = require("fs");
    const data = JSON.parse(
      fs.readFileSync(process.argv[1], "utf8")
    );
    if (!data.buildId) process.exit(1);
    process.stdout.write(String(data.buildId));
  ' "$dir/version.json"
}

atomic_exchange() {
  python3 - "$1" "$2" "$ROOT" <<'PY'
import ctypes
import os
import sys

path_a = os.fsencode(sys.argv[1])
path_b = os.fsencode(sys.argv[2])
root_dir = sys.argv[3]

libc = ctypes.CDLL(None, use_errno=True)

if sys.platform == "darwin":
    renamex_np = libc.renamex_np
    renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    renamex_np.restype = ctypes.c_int
    result = renamex_np(path_a, path_b, 2)
else:
    renameat2 = libc.renameat2
    renameat2.argtypes = [
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_uint,
    ]
    renameat2.restype = ctypes.c_int
    result = renameat2(-100, path_a, -100, path_b, 2)

if result != 0:
    errno = ctypes.get_errno()
    raise OSError(errno, os.strerror(errno))

fd = os.open(root_dir, os.O_RDONLY)
try:
    os.fsync(fd)
finally:
    os.close(fd)
PY
}

health_check() {
  local expected="$1"
  local attempt
  local attempts="${STUDIO_HEALTH_ATTEMPTS:-5}"
  local delay="${STUDIO_HEALTH_DELAY:-3}"

  for ((attempt = 1; attempt <= attempts; attempt++)); do
    log "Health check attempt $attempt"

    if python3 - "$PUBLIC_URL" "$expected" <<'PY'
import json
import re
import sys
import urllib.request

base = sys.argv[1].rstrip("/")
expected = sys.argv[2]

def fetch(path):
    sep = "&" if "?" in path else "?"
    url = f"{base}{path}{sep}_cb={expected}"
    req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        status = resp.getcode()
        ctype = (resp.headers.get("Content-Type") or "").lower()
        body = resp.read().decode("utf-8", errors="replace")
        return status, ctype, body

def is_js_response(ctype, body):
    if "text/html" in ctype or body.lstrip().startswith("<!DOCTYPE") or body.lstrip().startswith("<html"):
        return False
    return ("javascript" in ctype or "ecmascript" in ctype) or len(body.strip()) > 0

try:
    st, ct, ver_body = fetch("/version.json")
    if st != 200 or ("json" not in ct and not ver_body.lstrip().startswith("{")):
        raise SystemExit(1)
    ver = json.loads(ver_body)
    if ver.get("buildId") != expected:
        raise SystemExit(1)

    st, ct, html_body = fetch("/")
    if st != 200 or "text/html" not in ct or 'id="app"' not in html_body:
        raise SystemExit(1)
    js_match = re.search(r'<script[^>]+src="(/assets/[^"]+\.js)"', html_body)
    if not js_match:
        raise SystemExit(1)
    app_js = js_match.group(1)

    st, ct, js_body = fetch(app_js)
    if st != 200 or not is_js_response(ct, js_body):
        raise SystemExit(1)

    st, ct, sw_body = fetch("/sw.js")
    if st != 200 or not is_js_response(ct, sw_body) or "precacheAndRoute" not in sw_body:
        raise SystemExit(1)
    wb_match = re.search(r'(workbox-[A-Za-z0-9_-]+(?:\.js)?)', sw_body)
    if not wb_match:
        raise SystemExit(1)
    wb_file = wb_match.group(1)
    if not wb_file.endswith(".js"):
        wb_file += ".js"

    st, ct, wb_body = fetch(f"/{wb_file}")
    if st != 200 or not is_js_response(ct, wb_body):
        raise SystemExit(1)

    st, ct, reg_body = fetch("/registerSW.js")
    if st != 200 or not is_js_response(ct, reg_body) or "serviceWorker" not in reg_body:
        raise SystemExit(1)

    st, ct, man_body = fetch("/manifest.webmanifest")
    if st != 200:
        raise SystemExit(1)
    man = json.loads(man_body)
    if not man.get("name") or not isinstance(man.get("icons"), list) or len(man["icons"]) == 0:
        raise SystemExit(1)
except Exception:
    raise SystemExit(1)
PY
    then
      log "Health check passed: $expected"
      return 0
    fi

    if ((attempt < attempts)); then
      sleep "$delay"
    fi
  done

  return 1
}

merge_release_assets() {
  local source_release="$1"
  local dest_release="$2"

  [[ ! -L "$source_release" && -d "$source_release" ]] ||
    fail "Unexpected release source: $source_release"
  [[ ! -L "$dest_release" && -d "$dest_release" ]] ||
    fail "Unexpected release destination: $dest_release"

  python3 - "$source_release" "$dest_release" <<'PY'
import hashlib
import os
import pathlib
import re
import shutil
import sys
import tempfile

src_root = pathlib.Path(sys.argv[1])
dst_root = pathlib.Path(sys.argv[2])
workbox_re = re.compile(r"^workbox-[A-Za-z0-9_-]+\.js$")

def check_no_symlink_components(root_dir, rel_path):
    current = root_dir
    if current.is_symlink():
        raise RuntimeError(f"Unexpected symlink: {current}")
    for part in rel_path.parts:
        current = current / part
        if current.is_symlink():
            raise RuntimeError(f"Unexpected symlink: {current}")

def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()

def publish(file_path, rel_path):
    check_no_symlink_components(src_root, rel_path)
    check_no_symlink_components(dst_root, rel_path)
    target = dst_root / rel_path
    if target.exists():
        if not target.is_file() or digest(file_path) != digest(target):
            raise RuntimeError(f"Asset collision: {target}")
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".asset-", dir=target.parent)
    os.close(fd)
    try:
        shutil.copy2(file_path, temporary)
        tmp_path = pathlib.Path(temporary)
        with tmp_path.open("rb") as tmp_file:
            os.fsync(tmp_file.fileno())
        if digest(file_path) != digest(tmp_path):
            raise RuntimeError(f"Asset checksum mismatch: {target}")
        os.link(temporary, target)
        fsync_dir(target.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

assets_dir = src_root / "assets"
if assets_dir.is_symlink():
    raise RuntimeError(f"Unexpected asset symlink: {assets_dir}")
if assets_dir.is_dir():
    for file in assets_dir.rglob("*"):
        if file.is_symlink():
            raise RuntimeError(f"Unexpected asset symlink: {file}")
        if file.is_file():
            publish(file, file.relative_to(src_root))

for item in src_root.iterdir():
    if workbox_re.fullmatch(item.name):
        if item.is_symlink() or not item.is_file():
            raise RuntimeError(f"Unexpected workbox entry: {item}")
        publish(item, pathlib.Path(item.name))
PY
}

select_verifier() {
  local release_id="$1"
  local tooling_dir="$ROOT/tooling/releases/$release_id"
  local incoming_dir="$ROOT/incoming/$release_id"
  local current_tooling="$ROOT/tooling/current"

  if [[ ! -L "$tooling_dir" && -f "$tooling_dir/verify-build.mjs" && ! -L "$tooling_dir/verify-build.mjs" ]]; then
    printf '%s' "$tooling_dir/verify-build.mjs"
  elif [[ ! -L "$incoming_dir" && -f "$incoming_dir/verify-build.mjs" && ! -L "$incoming_dir/verify-build.mjs" ]]; then
    printf '%s' "$incoming_dir/verify-build.mjs"
  elif [[ -f "$current_tooling/verify-build.mjs" && ! -L "$current_tooling/verify-build.mjs" ]]; then
    printf '%s' "$current_tooling/verify-build.mjs"
  elif [[ -f "$DEFAULT_VERIFIER" && ! -L "$DEFAULT_VERIFIER" ]]; then
    printf '%s' "$DEFAULT_VERIFIER"
  else
    fail "Build verifier missing or symlink"
  fi
}

validate_managed_release() {
  local rel_path="$1"
  local expected_id="${2:-}"
  local rel_name

  [[ -d "$rel_path" && ! -L "$rel_path" ]] ||
    fail "Release directory invalid: $rel_path"

  case "$rel_path" in
    "$RELEASES/"*) ;;
    *) fail "Unexpected release path: $rel_path" ;;
  esac

  rel_name="$(basename "$rel_path")"
  if [[ -n "$expected_id" && "$rel_name" != "$expected_id" ]]; then
    fail "Release ID mismatch: expected $expected_id, got $rel_name"
  fi

  python3 - "$ROOT" "$rel_name" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
rel_id = sys.argv[2]
meta_path = root / "deployment-state" / f"{rel_id}.json"
if meta_path.is_symlink() or not meta_path.is_file():
    raise SystemExit(f"Missing metadata for {rel_id}")
data = json.loads(meta_path.read_text())
if data.get("releaseId") != rel_id or data.get("status") != "successful":
    raise SystemExit(f"Release {rel_id} is not successful (status={data.get('status')})")
ver_path = root / "releases" / rel_id / "version.json"
if ver_path.is_symlink() or not ver_path.is_file():
    raise SystemExit(f"Invalid version.json for {rel_id}")
ver = json.loads(ver_path.read_text())
if ver.get("buildId") != data.get("buildId"):
    raise SystemExit(f"Build ID mismatch for {rel_id}")
PY
}

recover_deployment() {
  local requested_id="${1:-}"
  if [[ -n "$requested_id" ]]; then
    [[ "$requested_id" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] ||
      fail "Invalid release ID"
  fi

  local plan_json
  plan_json="$(manage_release plan)"

  local unresolved_info
  unresolved_info="$(python3 - "$ROOT" "$requested_id" "$plan_json" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
requested_id = sys.argv[2]
plan = json.loads(sys.argv[3])
unresolved = plan.get("unresolved", [])

if len(unresolved) > 1:
    raise SystemExit(f"Ambiguous state: multiple unresolved deployments: {unresolved}")

if len(unresolved) == 0:
    active_id = plan.get("activeRelease")
    if active_id:
        meta = json.loads((root / "deployment-state" / f"{active_id}.json").read_text())
        if meta.get("status") != "successful":
            raise SystemExit(f"Inconsistent active release {active_id} has status {meta.get('status')}")
    if requested_id:
        meta_path = root / "deployment-state" / f"{requested_id}.json"
        if meta_path.is_symlink() or not meta_path.is_file():
            raise SystemExit(f"Unknown release ID: {requested_id}")
    print("NONE")
    raise SystemExit(0)

target_id = unresolved[0]
if requested_id and requested_id != target_id:
    raise SystemExit(f"Requested release {requested_id} does not match unresolved {target_id}")

meta = json.loads((root / "deployment-state" / f"{target_id}.json").read_text())
prev_id = meta.get("previousReleaseId") or ""
prev_bid = meta.get("previousBuildId") or ""
legacy_mig = "1" if meta.get("legacyMigration") else "0"
print(f"{target_id}|{meta['status']}|{meta['buildId']}|{prev_id}|{prev_bid}|{legacy_mig}")
PY
)" || fail "Unable to inspect unresolved deployment state"

  if [[ "$unresolved_info" == "NONE" ]]; then
    log "[RECOVERY] No unresolved deployments"
    return 0
  fi

  local target_id target_status target_build_id expected_prev_id expected_prev_bid legacy_mig
  IFS='|' read -r target_id target_status target_build_id expected_prev_id expected_prev_bid legacy_mig <<< "$unresolved_info"
  local new_release="$RELEASES/$target_id"
  local exchange_path="$ROOT/.dist-exchange-$target_id"
  local verifier
  verifier="$(select_verifier "$target_id")"

  log "[RECOVERY] Found unresolved deployment: $target_id (status=$target_status)"

  local live_points_to_new=0
  if [[ -L "$LIVE" ]] && [[ "$(readlink "$LIVE")" == "$new_release" ]]; then
    live_points_to_new=1
  fi

  if [[ "$target_status" == "prepared" ]]; then
    if [[ "$live_points_to_new" -eq 1 ]]; then
      fail "Inconsistent state: prepared release $target_id is active at $LIVE"
    fi
    if [[ -e "$exchange_path" || -L "$exchange_path" ]]; then
      fail "Inconsistent state: unexpected exchange path $exchange_path for prepared release"
    fi
  elif [[ "$target_status" == "activated" ]]; then
    :
  else
    fail "Unexpected unresolved status: $target_status"
  fi

  local prev_build_id=""

  if [[ "$live_points_to_new" -eq 1 ]]; then
    log "[RECOVERY] Activation occurred; inspecting exchange path $exchange_path"

    if [[ ! -e "$exchange_path" && ! -L "$exchange_path" ]]; then
      fail "Inconsistent state: exchange path $exchange_path missing while $LIVE points to $target_id"
    fi

    if [[ -L "$exchange_path" ]]; then
      local prev_release
      prev_release="$(readlink -f "$exchange_path")" ||
        fail "Broken exchange symlink: $exchange_path"

      if [[ "$prev_release" == "$new_release" ]]; then
        fail "Inconsistent state: exchange path points to interrupted release $target_id"
      fi

      validate_managed_release "$prev_release" "$expected_prev_id"
      prev_build_id="$(read_build_id "$prev_release")"
    elif [[ -d "$exchange_path" ]]; then
      if [[ -n "$expected_prev_id" ]]; then
        fail "Recovery target identity mismatch: expected managed release $expected_prev_id, found physical directory"
      fi
      python3 - "$ROOT" "$target_id" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
target_id = sys.argv[2]
legacy_path = root / "deployment-state" / "legacy.json"
if legacy_path.is_symlink() or not legacy_path.is_file():
    raise SystemExit("Legacy metadata missing for physical dist recovery")
data = json.loads(legacy_path.read_text())
if data.get("migrationReleaseId") != target_id:
    raise SystemExit(f"Legacy migrationReleaseId mismatch: {data.get('migrationReleaseId')} != {target_id}")
PY
      prev_build_id="$(read_build_id "$exchange_path")"
    else
      fail "Inconsistent exchange path type: $exchange_path"
    fi

    [[ "$prev_build_id" =~ ^[a-f0-9]{40}$ ]] ||
      fail "Invalid previous build ID in exchange path"

    if [[ -n "$expected_prev_bid" && "$prev_build_id" != "$expected_prev_bid" ]]; then
      fail "Recovery target build ID mismatch: expected $expected_prev_bid, got $prev_build_id"
    fi

    log "[RECOVERY] Verifying previous release build before restoring"
    if [[ -L "$exchange_path" ]]; then
      BUILD_ID="$prev_build_id" node "$verifier" "$(readlink -f "$exchange_path")"
    else
      BUILD_ID="$prev_build_id" node "$verifier" --legacy "$exchange_path"
    fi

    log "[RECOVERY] Atomically restoring previous release"
    atomic_exchange "$LIVE" "$exchange_path" ||
      fail "Atomic rollback exchange failed"
  else
    log "[RECOVERY] Live path does not point to interrupted release $target_id"

    if [[ -e "$exchange_path" || -L "$exchange_path" ]]; then
      if [[ ! -L "$exchange_path" ]] || [[ "$(readlink "$exchange_path")" != "$new_release" ]]; then
        fail "Inconsistent state: unexpected exchange path $exchange_path"
      fi
    fi

    if [[ -L "$LIVE" ]]; then
      local current_live
      current_live="$(readlink -f "$LIVE")" ||
        fail "Broken live symlink: $LIVE"
      if [[ "$current_live" == "$new_release" ]]; then
        fail "Inconsistent live symlink target"
      fi
      validate_managed_release "$current_live" "$expected_prev_id"
      prev_build_id="$(read_build_id "$current_live")"
    elif [[ -d "$LIVE" ]]; then
      if [[ -n "$expected_prev_id" ]]; then
        fail "Recovery target identity mismatch: expected managed release $expected_prev_id, found physical directory"
      fi
      python3 - "$ROOT" "$target_id" "$target_status" <<'PY'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
target_id = sys.argv[2]
target_status = sys.argv[3]
legacy_path = root / "deployment-state" / "legacy.json"
if legacy_path.exists():
    if legacy_path.is_symlink() or not legacy_path.is_file():
        raise SystemExit("Invalid legacy metadata")
    data = json.loads(legacy_path.read_text())
    mig_id = data.get("migrationReleaseId")
    if mig_id != target_id:
        if target_status == "prepared":
            prev_meta = root / "deployment-state" / f"{mig_id}.json"
            if prev_meta.is_file():
                prev_status = json.loads(prev_meta.read_text()).get("status")
                if prev_status == "failed":
                    raise SystemExit(0)
        raise SystemExit(f"Legacy migrationReleaseId mismatch: {mig_id} != {target_id}")
PY
      prev_build_id="$(read_build_id "$LIVE")"
    else
      fail "Live path missing or invalid: $LIVE"
    fi

    [[ "$prev_build_id" =~ ^[a-f0-9]{40}$ ]] ||
      fail "Invalid previous build ID at live path"

    if [[ -n "$expected_prev_bid" && "$prev_build_id" != "$expected_prev_bid" ]]; then
      fail "Recovery target build ID mismatch: expected $expected_prev_bid, got $prev_build_id"
    fi
  fi

  log "[RECOVERY] Verifying restored live build"
  if [[ -L "$LIVE" ]]; then
    BUILD_ID="$prev_build_id" node "$verifier" "$(readlink -f "$LIVE")"
  else
    BUILD_ID="$prev_build_id" node "$verifier" --legacy "$LIVE"
  fi

  log "[RECOVERY] Running HTTP health check for restored build: $prev_build_id"
  health_check "$prev_build_id" ||
    fail "Restored build failed HTTP health check; preserving unresolved state"

  manage_release status "$target_id" failed ||
    fail "Failed to mark recovered deployment as failed"

  log "[RECOVERY] Recovery complete for $target_id; restored build $prev_build_id"
}

if [[ "${1:-}" == "recover" ]]; then
  shift
  recover_deployment "${1:-}"
  exit 0
fi

if [[ "${1:-}" == "cleanup" ]]; then
  shift
  manage_release cleanup "$@"
  exit 0
fi

if [[ "${1:-}" == "mark-ready" ]]; then
  shift
  b_id="${1:?Build ID is required}"
  r_id="${2:?Release ID is required}"
  [[ "$b_id" =~ ^[a-f0-9]{40}$ ]] || fail "Invalid build ID"
  [[ "$r_id" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] && [[ "$r_id" == "$b_id"-* ]] || fail "Invalid release ID"
  manage_release mark-ready "$r_id"
  exit 0
fi

STREAM_BUNDLE_SHA256=""
if [[ "${1:-}" == "deploy-bundle" ]]; then
  shift
  BUILD_ID="${1:?Build ID is required}"
  RELEASE_ID="${2:?Release ID is required}"
  STREAM_BUNDLE_SHA256="${3:?Bundle SHA-256 is required}"
else
  BUILD_ID="${1:?Build ID is required}"
  RELEASE_ID="${2:?Release ID is required}"
fi

[[ "$BUILD_ID" =~ ^[a-f0-9]{40}$ ]] ||
  fail "Invalid build ID"

[[ "$RELEASE_ID" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] &&
[[ "$RELEASE_ID" == "$BUILD_ID"-* ]] ||
  fail "Invalid release ID"

if [[ -n "$STREAM_BUNDLE_SHA256" ]]; then
  CURRENT_STAGE="bundle_staging"
  log "Staging verified bundle into incoming/$RELEASE_ID"
  [[ "$STREAM_BUNDLE_SHA256" =~ ^[a-f0-9]{64}$ ]] ||
    fail "Invalid bundle SHA-256"
  mkdir -p "$ROOT/incoming"
  TMP_BUNDLE="$(mktemp "$ROOT/incoming/.upload-$RELEASE_ID.XXXXXX.tar.gz")"
  trap 'rm -f "$TMP_BUNDLE"' EXIT
  cat > "$TMP_BUNDLE"
  manage_release stage-bundle "$RELEASE_ID" "$TMP_BUNDLE" "$STREAM_BUNDLE_SHA256"
  rm -f "$TMP_BUNDLE"
  trap - EXIT
fi

INCOMING="$ROOT/incoming/$RELEASE_ID"
NEW_RELEASE="$RELEASES/$RELEASE_ID"
VERIFIER="$INCOMING/verify-build.mjs"
READY_MARKER="$INCOMING/.ready"
EXCHANGE_PATH="$ROOT/.dist-exchange-$RELEASE_ID"

COMMITTED=0
ACTIVATION_STARTED=0
METADATA_CREATED=0
ROLLBACK_VERIFIED=0
PREVIOUS_BUILD_ID=""

CURRENT_STAGE="pending_state_check"
log "Checking previous deployment state"

manage_release check-pending ||
  fail "Unresolved deployment state"

on_exit() {
  local status=$?

  trap - EXIT
  trap '' INT TERM
  set +e

  if [[ "$METADATA_CREATED" -eq 1 ]]; then
    if python3 - "$ROOT" "$RELEASE_ID" <<'PY_STATE'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
release_id = sys.argv[2]

path = root / "deployment-state" / f"{release_id}.json"

try:
    data = json.loads(path.read_text())

    committed = (
        data["releaseId"] == release_id
        and data["status"] == "successful"
        and (root / "dist").resolve(strict=True)
        == (root / "releases" / release_id).resolve(strict=True)
    )

except Exception:
    committed = False

sys.exit(0 if committed else 1)
PY_STATE
    then
      COMMITTED=1
      log "Persisted commit confirmed; skipping rollback"
    fi
  fi

  if [[ "$status" -ne 0 &&
        "$COMMITTED" -eq 0 &&
        "$ACTIVATION_STARTED" -eq 1 ]]; then
    log "Deployment failed"

    if [[ -L "$LIVE" ]] &&
       [[ "$(readlink "$LIVE")" == "$NEW_RELEASE" ]]; then

      log "Rolling back activation"

      if [[ -e "$EXCHANGE_PATH" || -L "$EXCHANGE_PATH" ]] &&
         atomic_exchange "$LIVE" "$EXCHANGE_PATH"; then

        if health_check "$PREVIOUS_BUILD_ID"; then
          ROLLBACK_VERIFIED=1
          log "Rollback successful"
        else
          echo "[CRITICAL] Rollback health check failed" >&2
        fi
      else
        echo "[CRITICAL] Automatic rollback failed" >&2
      fi
    elif [[ ! -L "$LIVE" ]] || [[ "$(readlink "$LIVE")" != "$NEW_RELEASE" ]]; then
      if [[ -n "$PREVIOUS_BUILD_ID" ]] && health_check "$PREVIOUS_BUILD_ID"; then
        ROLLBACK_VERIFIED=1
      fi
    fi
  fi

  if [[ "$status" -ne 0 &&
        "$COMMITTED" -eq 0 &&
        "$METADATA_CREATED" -eq 1 ]]; then

    if [[ -L "$LIVE" ]] &&
       [[ "$(readlink "$LIVE")" == "$NEW_RELEASE" ]]; then

      echo "[CRITICAL] Unresolved activation; preserving state" >&2

    elif [[ "$ACTIVATION_STARTED" -eq 1 && "$ROLLBACK_VERIFIED" -ne 1 ]]; then

      echo "[CRITICAL] Rollback could not be verified; preserving unresolved state" >&2

    else
      manage_release status "$RELEASE_ID" failed ||
        echo "[WARNING] Failed to update metadata" >&2
    fi
  fi

  exit "$status"
}

trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ ! -e "$NEW_RELEASE" && ! -L "$NEW_RELEASE" ]] ||
  fail "Release already exists"

[[ ! -e "$EXCHANGE_PATH" && ! -L "$EXCHANGE_PATH" ]] ||
  fail "Exchange path already exists"

[[ ! -L "$INCOMING" && -d "$INCOMING" ]] ||
  fail "Incoming directory missing or symlink"

[[ ! -L "$INCOMING/dist" && -d "$INCOMING/dist" ]] ||
  fail "Incoming build missing or symlink"

[[ ! -L "$VERIFIER" && -f "$VERIFIER" ]] ||
  fail "Build verifier missing or symlink"

[[ ! -L "$READY_MARKER" && -f "$READY_MARKER" ]] ||
  fail "Incomplete upload: ready marker missing"

python3 - "$READY_MARKER" "$BUILD_ID" "$RELEASE_ID" <<'PY'
import json
import sys
from pathlib import Path

marker = Path(sys.argv[1])
build_id = sys.argv[2]
release_id = sys.argv[3]
data = json.loads(marker.read_text())
if data.get("releaseId") != release_id or data.get("buildId") != build_id:
    raise SystemExit("Ready marker identity mismatch")
PY

CURRENT_STAGE="incoming_validation"
log "Validating incoming build"

BUILD_ID="$BUILD_ID" \
  node "$VERIFIER" "$INCOMING/dist"

PREVIOUS_BUILD_ID="$(read_build_id "$LIVE")"

[[ "$PREVIOUS_BUILD_ID" =~ ^[a-f0-9]{40}$ ]] ||
  fail "Invalid previous build ID"

if [[ -L "$LIVE" ]]; then
  PREVIOUS_RELEASE="$(readlink -f "$LIVE")"

  case "$PREVIOUS_RELEASE" in
    "$RELEASES/"*) ;;
    *) fail "Unexpected live release path" ;;
  esac
else
  PREVIOUS_RELEASE="$LIVE"
fi

CURRENT_STAGE="live_validation"
log "Checking current live build"

if [[ -L "$LIVE" ]]; then
  BUILD_ID="$PREVIOUS_BUILD_ID" \
    node "$VERIFIER" "$(readlink -f "$LIVE")"
else
  BUILD_ID="$PREVIOUS_BUILD_ID" \
    node "$VERIFIER" --legacy "$LIVE"
fi

health_check "$PREVIOUS_BUILD_ID" ||
  fail "Existing deployment is unhealthy"

CURRENT_STAGE="release_preparation"
log "Preparing new release"

mkdir "$NEW_RELEASE"

rsync -a --no-owner --no-group \
  "$INCOMING/dist/" "$NEW_RELEASE/"

if [[ "${EUID:-$(id -u)}" -eq 0 && "${STUDIO_SKIP_CHOWN:-0}" != "1" ]]; then
  chown -R root:root "$NEW_RELEASE"
fi

log "Recording original asset inventory"

manage_release prepare "$RELEASE_ID"
METADATA_CREATED=1
manage_release publish-tooling "$RELEASE_ID"

log "Retaining previous assets"

if [[ -L "$LIVE" ]]; then
  manage_release merge-retained "$RELEASE_ID"
else
  log "First deployment: preserving legacy assets"

  manage_release record-legacy "$RELEASE_ID"

  merge_release_assets "$PREVIOUS_RELEASE" "$NEW_RELEASE"
fi

BUILD_ID="$BUILD_ID" node "$VERIFIER" "$NEW_RELEASE"

log "Preserving new assets for rollback"

merge_release_assets "$NEW_RELEASE" "$PREVIOUS_RELEASE"

CURRENT_STAGE="activation"
log "Recording activation intent"

manage_release status "$RELEASE_ID" activated

log "Activating release: $RELEASE_ID"

ln -s "$NEW_RELEASE" "$EXCHANGE_PATH"

ACTIVATION_STARTED=1
atomic_exchange "$LIVE" "$EXCHANGE_PATH" ||
  fail "Atomic activation failed"

CURRENT_STAGE="health_check"
health_check "$BUILD_ID" ||
  fail "Deployment health check failed"

CURRENT_STAGE="commit"
manage_release status "$RELEASE_ID" successful
COMMITTED=1

CURRENT_STAGE="cleanup"
log "Running post-deploy cleanup"
if ! manage_release cleanup --apply; then
  log "[WARNING] Post-deploy cleanup failed; deployment remains committed"
fi

CURRENT_STAGE="completed"

log "Deployment successful"
log "Active release: $NEW_RELEASE"
log "Previous deployment preserved at: $EXCHANGE_PATH"
