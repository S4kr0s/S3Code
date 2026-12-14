#!/usr/bin/env bash
# Builds S3 Code for this Mac (arm64) from this checkout, installs it as /Applications/S3 Code.app
# with source updates enabled, and on the first run seeds ~/.s3/userdata from T3 Code's
# ~/.t3/userdata. Re-runnable.
#
#   s3code/scripts/install-s3-app.sh [--skip-build] [--no-install] [--seed-only] [--checkout-dir <dir>]
#     [--publish-repo <owner/repo> --notary-profile <notarytool keychain profile>]
#
# With --publish-repo and --notary-profile the build is signed with the Developer ID certificate,
# notarized, published as a GitHub release of HEAD, and the app's update button publishes every
# later update the same way.
#
# Never writes to ~/.t3: files are copied, the database through SQLite's read-only backup.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MAIN_CHECKOUT="$(git -C "$REPO_ROOT" worktree list --porcelain 2>/dev/null | awk '/^worktree /{print substr($0, 10); exit}')"
CHECKOUT_DIR="${MAIN_CHECKOUT:-$REPO_ROOT}"
SOURCE_DIR="${T3_SOURCE_USERDATA:-$HOME/.t3/userdata}"
S3_HOME="$HOME/.s3"
TARGET_DIR="$S3_HOME/userdata"
APP_NAME="S3 Code"
APP_ID="dev.s3code.app"
INSTALL_PATH="/Applications/$APP_NAME.app"
OUTPUT_DIR="$REPO_ROOT/release/s3"

skip_build=0
install=1
seed_only=0
PUBLISH_REPO=""
NOTARY_PROFILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-build) skip_build=1 ;;
    --no-install) install=0 ;;
    --seed-only) seed_only=1 ;;
    --checkout-dir)
      shift
      [ "$#" -gt 0 ] || { echo "missing value for --checkout-dir" >&2; exit 2; }
      CHECKOUT_DIR="$1"
      ;;
    --publish-repo)
      shift
      [ "$#" -gt 0 ] || { echo "missing value for --publish-repo" >&2; exit 2; }
      PUBLISH_REPO="$1"
      ;;
    --notary-profile)
      shift
      [ "$#" -gt 0 ] || { echo "missing value for --notary-profile" >&2; exit 2; }
      NOTARY_PROFILE="$1"
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
if { [ -n "$PUBLISH_REPO" ] && [ -z "$NOTARY_PROFILE" ]; } || { [ -z "$PUBLISH_REPO" ] && [ -n "$NOTARY_PROFILE" ]; }; then
  echo "--publish-repo and --notary-profile go together" >&2
  exit 2
fi

CURRENT_TAG="$(python3 - "$REPO_ROOT" <<'PY'
import re, subprocess, sys
repo = sys.argv[1]
proc = subprocess.run(
    ["git", "-C", repo, "tag", "--merged", "HEAD", "--list", "v*"],
    capture_output=True, text=True, check=False,
)
pattern = re.compile(r"^v(\d+)\.(\d+)\.(\d+)(?:-nightly\.(\d{8})\.(\d+))?$")
best = None
for raw in proc.stdout.splitlines():
    tag = raw.strip()
    m = pattern.match(tag)
    if not m:
        continue
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    is_stable = 1 if m.group(4) is None else 0
    day = int(m.group(4) or 0)
    build = int(m.group(5) or 0)
    key = (major, minor, patch, is_stable, day, build)
    if best is None or key > best[0]:
        best = (key, tag)
if best is not None:
    print(best[1])
PY
)"
BUILD_VERSION="${CURRENT_TAG#v}"
CURRENT_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"

seed_userdata() {
  if [ -e "$TARGET_DIR" ]; then
    echo "seed: $TARGET_DIR exists, leaving it alone"
    return
  fi
  if [ ! -d "$SOURCE_DIR" ]; then
    echo "seed: no $SOURCE_DIR, S3 Code starts with empty data"
    return
  fi
  local staging="$S3_HOME/userdata.seeding"
  rm -rf "$staging"
  mkdir -p "$staging"
  chmod 700 "$S3_HOME" "$staging"

  # Configuration. Identity files (environment-id, device/, anonymous-id, clerk/) are left out
  # so S3 Code is its own environment, and runtime state (logs, caches, locks,
  # server-runtime.json, server-owner.sqlite) is never copied.
  local file
  for file in settings.json client-settings.json desktop-settings.json keybindings.json \
    keybindings-migrations model-manifest.json cli-command-first-launch saved-environments.json; do
    if [ -f "$SOURCE_DIR/$file" ]; then cp -p "$SOURCE_DIR/$file" "$staging/$file"; fi
  done
  for dir in themes attachments speech; do
    if [ -d "$SOURCE_DIR/$dir" ]; then cp -Rp "$SOURCE_DIR/$dir" "$staging/$dir"; fi
  done
  if [ -d "$SOURCE_DIR/providers" ]; then
    rsync -a --exclude 'cache/' --exclude 'log/' --exclude 'logs/' --exclude 'crashes/' \
      --exclude 'daemon/' --exclude '*.lock' --exclude '*.sock' --exclude '*.pid' \
      "$SOURCE_DIR/providers/" "$staging/providers/" || [ $? -eq 24 ] # 24: a live file vanished
  fi

  # Secrets: copied, never read. Only what existing threads need (secret-request refs and their
  # stored values). Signing keys and the T3 Connect key pair are regenerated, so sessions, MCP
  # tokens and the cloud link of T3 Code are not valid against S3 Code.
  mkdir -p "$staging/secrets"
  chmod 700 "$staging/secrets"
  if [ -f "$SOURCE_DIR/secrets/secret-request-salt.bin" ]; then
    cp -p "$SOURCE_DIR/secrets/secret-request-salt.bin" "$staging/secrets/"
  fi
  if [ -d "$SOURCE_DIR/secrets/files" ]; then
    cp -Rp "$SOURCE_DIR/secrets/files" "$staging/secrets/files"
  fi

  # The live WAL database, read-only on the source.
  if [ -f "$SOURCE_DIR/statev2.sqlite" ]; then
    echo "seed: backing up statev2.sqlite (read-only source)"
    sqlite3 -readonly "$SOURCE_DIR/statev2.sqlite" ".backup '$staging/statev2.sqlite'"
    sqlite3 "$staging/statev2.sqlite" "PRAGMA integrity_check;" | head -1
  fi

  # Turns that were running in T3 Code are copied as running. Without this, S3 Code's first start
  # would continue them as duplicate agents next to T3 Code. Re-enable in Settings if wanted.
  if [ -f "$staging/settings.json" ]; then
    python3 - "$staging/settings.json" <<'PY'
import json, sys
path = sys.argv[1]
with open(path) as handle:
    settings = json.load(handle)
settings["continueThreadsAfterServerUpdate"] = False
settings["autoResumeLimitedThreads"] = False
for overrides in settings.get("projectSettingsOverrides", {}).values():
    if isinstance(overrides, dict) and "continueThreadsAfterServerUpdate" in overrides:
        overrides["continueThreadsAfterServerUpdate"] = False
with open(path, "w") as handle:
    json.dump(settings, handle, indent=2)
    handle.write("\n")
PY
  fi

  mv "$staging" "$TARGET_DIR"
  echo "seed: $TARGET_DIR ready"
}

build_app() {
  cd "$REPO_ROOT"
  # Homebrew's rustup keeps cargo here (the build compiles the resource monitor); pnpm exec puts vp
  # on PATH.
  export PATH="/opt/homebrew/opt/rustup/bin:$PATH"
  local version_args=()
  if [ -n "$BUILD_VERSION" ]; then
    version_args=(--build-version "$BUILD_VERSION")
  fi
  rm -rf "$OUTPUT_DIR"
  if [ -z "$PUBLISH_REPO" ]; then
    # No publish feed: the installed app updates from source through s3-update.json only.
    env -u T3CODE_DESKTOP_UPDATE_REPOSITORY -u GITHUB_REPOSITORY -u T3CODE_HOME \
      corepack pnpm exec node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 \
      "${version_args[@]}" --output-dir "$OUTPUT_DIR"
    return
  fi
  if [ -z "$BUILD_VERSION" ]; then
    echo "publish: HEAD contains no T3 Code release tag to version the release by" >&2
    exit 1
  fi
  env -u GITHUB_REPOSITORY -u T3CODE_HOME \
    T3CODE_DESKTOP_UPDATE_REPOSITORY="$PUBLISH_REPO" APPLE_KEYCHAIN_PROFILE="$NOTARY_PROFILE" \
    RUSTFLAGS="--remap-path-prefix=$HOME=~" \
    corepack pnpm exec node scripts/build-desktop-artifact.ts --platform mac --target dmg --signed \
    --arch arm64 "${version_args[@]}" --output-dir "$OUTPUT_DIR"
  local zip
  zip="$(find "$OUTPUT_DIR" -maxdepth 1 -name '*.zip' | head -1)"
  [ -n "$zip" ] || { echo "publish: no release zip under $OUTPUT_DIR" >&2; exit 1; }
  ditto -x -k "$zip" "$OUTPUT_DIR/local"
  local built="$OUTPUT_DIR/local/$APP_NAME.app"
  xcrun stapler validate "$built"
  spctl -a -vv "$built"
  node s3code/scripts/publish-s3-release.ts --repo "$PUBLISH_REPO" --version "$BUILD_VERSION" \
    --output-dir "$OUTPUT_DIR" --commit "$CURRENT_COMMIT" --checkout-dir "$REPO_ROOT" \
    --upstream-tag "$CURRENT_TAG"
}

resolve_signing_identity() {
  if [ -n "${S3_CODESIGN_IDENTITY:-}" ]; then
    printf '%s\n' "$S3_CODESIGN_IDENTITY"
    return
  fi
  local found
  found="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"Developer ID Application: \([^"]*\)".*/Developer ID Application: \1/p' | head -1)"
  if [ -n "$found" ]; then
    printf '%s\n' "$found"
    return
  fi
  found="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"Apple Development: \([^"]*\)".*/Apple Development: \1/p' | head -1)"
  if [ -n "$found" ]; then
    printf '%s\n' "$found"
    return
  fi
  printf '%s\n' "-"
}

sign_app_bundle() {
  local built="$1"
  local identity
  identity="$(resolve_signing_identity)"
  echo "sign: $identity"
  if ! codesign --force --deep --sign "$identity" "$built" 2>/dev/null; then
    codesign --force --deep --timestamp=none --sign "$identity" "$built"
  fi
  codesign --verify --deep --strict "$built"
}

write_s3_update_manifest() {
  local built="$1"
  python3 - "$built/Contents/Resources/s3-update.json" "$CHECKOUT_DIR" "$CURRENT_TAG" "$CURRENT_COMMIT" \
    "$PUBLISH_REPO" "$NOTARY_PROFILE" <<'PY'
import json, sys
out_path, checkout_dir, current_tag, current_commit, publish_repo, notary_profile = sys.argv[1:7]
payload = {
    "checkoutDir": checkout_dir,
    "upstreamRepo": "pingdotgg/t3code",
    "upstreamRemote": "upstream",
    "workBranch": "voice-chat",
    "releaseBranch": "s3/main",
}
if current_tag:
    payload["currentTag"] = current_tag
if current_commit:
    payload["currentCommit"] = current_commit
if publish_repo and notary_profile:
    payload["publishRepo"] = publish_repo
    payload["notaryProfile"] = notary_profile
with open(out_path, "w") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
PY
}

install_app() {
  local built
  built="$(find "$OUTPUT_DIR" -maxdepth 2 -name "$APP_NAME.app" -type d | head -1)"
  [ -n "$PUBLISH_REPO" ] && built="$OUTPUT_DIR/local/$APP_NAME.app"
  if [ -z "$built" ] || [ ! -d "$built" ]; then
    echo "install: no $APP_NAME.app under $OUTPUT_DIR" >&2
    exit 1
  fi
  if [ "$(osascript -e "application id \"$APP_ID\" is running")" = "true" ]; then
    echo "install: quit $APP_NAME first" >&2
    exit 1
  fi
  write_s3_update_manifest "$built"
  sign_app_bundle "$built"
  rm -rf "$INSTALL_PATH"
  ditto "$built" "$INSTALL_PATH"
  echo "install: $INSTALL_PATH"
}

seed_userdata
[ "$seed_only" = 1 ] && exit 0
[ "$skip_build" = 1 ] || build_app
[ "$install" = 1 ] && install_app
exit 0
