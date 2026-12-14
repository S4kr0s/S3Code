#!/usr/bin/env bash
# Read-only: reports the newest upstream T3 Code nightly, its source commit, and how far
# S3 Code's own branch is from it. It fetches, but never merges, builds, or publishes.
set -euo pipefail

UPSTREAM_REPO="${S3_UPSTREAM_REPO:-pingdotgg/t3code}"
UPSTREAM_REMOTE="${S3_UPSTREAM_REMOTE:-upstream}"
S3_BRANCH="${S3_BRANCH:-s3/main}"

cd "$(git rev-parse --show-toplevel)"

tag="$(gh release list -R "$UPSTREAM_REPO" --limit 30 --json tagName,isPrerelease \
  -q '[.[] | select(.isPrerelease and (.tagName | test("-nightly\\.")))][0].tagName')"
if [ -z "$tag" ]; then
  echo "No nightly release found on $UPSTREAM_REPO." >&2
  exit 1
fi
commit="$(gh release view "$tag" -R "$UPSTREAM_REPO" --json targetCommitish -q .targetCommitish)"

git fetch --quiet "$UPSTREAM_REMOTE" "refs/tags/$tag:refs/tags/$tag"
tag_commit="$(git rev-list -n 1 "$tag")"
if [ "$tag_commit" != "$commit" ]; then
  echo "Warning: release target $commit differs from tag commit $tag_commit." >&2
fi

base="$(git merge-base "$S3_BRANCH" "$tag")"
installed_plist="/Applications/S3 Code.app/Contents/Info.plist"
installed="(not installed)"
if [ -f "$installed_plist" ]; then
  installed="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$installed_plist")"
fi

echo "Newest nightly:      $tag"
echo "Source commit:       $tag_commit"
echo "S3 branch:           $S3_BRANCH ($(git rev-parse --short "$S3_BRANCH"))"
echo "Based on upstream:   $(git rev-parse --short "$base") ($(git describe --tags --match 'v*-nightly.*' "$base" 2>/dev/null || echo 'no nightly tag'))"
echo "Upstream ahead by:   $(git rev-list --count "$base..$tag") commits"
echo "S3 commits on top:   $(git rev-list --count "$base..$S3_BRANCH")"
echo "Installed S3 Code:   $installed"
echo
echo "Dry-run merge (no branch, index or file changes):"
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
if git merge-tree --write-tree --name-only --messages "$S3_BRANCH" "$tag" >"$report" 2>&1; then
  echo "  clean"
else
  echo "  conflicts:"
  sed -n '2,/^$/p' "$report" | sed 's/^/    /'
fi
