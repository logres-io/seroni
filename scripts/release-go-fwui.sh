#!/usr/bin/env bash
# Cut a release of the Go framework wiring of the server-rendered UI (go/ui/fwui).
#
# Usage: scripts/release-go-fwui.sh <patch|minor|major|X.Y.Z[-suffix]>
#        (or: make -C go release-go-fwui BUMP=...; the first release: BUMP=0.1.0)
#
# A Go module is versioned by its tag alone: seroni.logres.io/go/ui/fwui
# at vX.Y.Z is the tag go/ui/fwui/vX.Y.Z of this repository. There is no VERSION file;
# the bump base is the highest plain go/ui/fwui/vX.Y.Z tag.
#
# go.mod keeps `replace` lines for the core module (../..) and go/ui (..) so the module
# builds against this checkout. A consumer ignores them and resolves both by the versions
# go.mod requires, so this script checks the module the way a consumer sees it: the replaces
# stripped (a temporary -modfile), each required version a released tag (go/vX.Y.Z and
# go/ui/vX.Y.Z) that is an ancestor of HEAD with nothing of that module changed since, and
# the build, vet and tests passing against them. Release the core module and go/ui first.
#
# Refused when: the tree is dirty, HEAD is not main, main is behind origin/main, go.mod
# declares another module path, requires an unreleased core or go/ui version (v0.0.0 or
# untagged), either changed since its tag, or the consumer-view build or tests fail.
#
# RELEASE_DRY_RUN=1 runs every check and prints the tag, without tagging or pushing.
set -euo pipefail

bump="${1:-}"
[ -n "$bump" ] || { echo "usage: scripts/release-go-fwui.sh <patch|minor|major|X.Y.Z[-suffix]>" >&2; exit 2; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

module="seroni.logres.io/go/ui/fwui"
core="seroni.logres.io/go"
ui="seroni.logres.io/go/ui"
prefix="go/ui/fwui"
dir="go/ui/fwui"
gomod="$dir/go.mod"

if [ -n "$(git status --porcelain)" ]; then
	echo "✗ Working tree is dirty. Commit first." >&2
	git status --short
	exit 1
fi

branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "$branch" != "main" ]; then
	echo "✗ On '$branch'; releases are cut from main." >&2
	exit 1
fi

git fetch -q origin main
git fetch -q --tags origin
if ! git merge-base --is-ancestor origin/main HEAD; then
	echo "✗ main is behind or has diverged from origin/main. Pull first." >&2
	exit 1
fi

have="$(awk '/^module[[:space:]]/ {print $2; exit}' "$gomod")"
if [ "$have" != "$module" ]; then
	echo "✗ $gomod declares '$have'; it must be '$module'." >&2
	exit 1
fi

core_version="$(awk -v m="$core" '$1 == m && $2 ~ /^v/ {print $2; exit}' "$gomod")"
if [ -z "$core_version" ] || [ "$core_version" = "v0.0.0" ]; then
	echo "✗ $gomod requires $core ${core_version:-(nothing)}; it must require a released version." >&2
	exit 1
fi
core_tag="go/$core_version"
if ! git rev-parse -q --verify "refs/tags/$core_tag" >/dev/null; then
	echo "✗ $gomod requires $core $core_version, but there is no tag $core_tag." >&2
	exit 1
fi
if ! git merge-base --is-ancestor "$core_tag" HEAD; then
	echo "✗ $core_tag is not an ancestor of HEAD." >&2
	exit 1
fi
# Only what the core module ships counts: build tooling and docs in go/ are not part of it.
if ! git diff --quiet "$core_tag" HEAD -- go ':!go/logres' ':!go/ui' ':!go/fwcli' ':!go/Makefile' ':!go/tools' ':!go/**/*.md' ':!go/*.md'; then
	echo "✗ the core module changed since $core_tag: release it first (make -C go release-go), then require the new version." >&2
	exit 1
fi

ui_version="$(awk -v m="$ui" '$1 == m && $2 ~ /^v/ {print $2; exit}' "$gomod")"
if [ -z "$ui_version" ] || [ "$ui_version" = "v0.0.0" ]; then
	echo "✗ $gomod requires $ui ${ui_version:-(nothing)}; it must require a released version." >&2
	exit 1
fi
ui_tag="go/ui/$ui_version"
if ! git rev-parse -q --verify "refs/tags/$ui_tag" >/dev/null; then
	echo "✗ $gomod requires $ui $ui_version, but there is no tag $ui_tag." >&2
	exit 1
fi
if ! git merge-base --is-ancestor "$ui_tag" HEAD; then
	echo "✗ $ui_tag is not an ancestor of HEAD." >&2
	exit 1
fi
if ! git diff --quiet "$ui_tag" HEAD -- go/ui ':!go/ui/fwui'; then
	echo "✗ go/ui changed since $ui_tag: release it first (make -C go release-go-ui), then require the new version." >&2
	exit 1
fi

clean_re='^[0-9]+\.[0-9]+\.[0-9]+$'
current="$(git tag --list "$prefix/v*" \
	| sed "s|^$prefix/v||" \
	| awk -F. '/^[0-9]+\.[0-9]+\.[0-9]+$/ { printf "%010d%010d%010d %s\n", $1, $2, $3, $0 }' \
	| sort -r | awk 'NR==1 {print $2}')"
current="${current:-0.0.0}"

case "$bump" in
	patch) new="$(echo "$current" | awk -F. -v OFS=. '{$3++; print}')" ;;
	minor) new="$(echo "$current" | awk -F. -v OFS=. '{$2++; $3=0; print}')" ;;
	major) new="$(echo "$current" | awk -F. -v OFS=. '{$1++; $2=0; $3=0; print}')" ;;
	*)
		if [[ "$bump" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
			new="$bump"
		else
			echo "✗ '$bump' is not patch|minor|major|X.Y.Z[-suffix]" >&2
			exit 1
		fi
		;;
esac
[[ "$current" =~ $clean_re ]] || { echo "✗ cannot bump from '$current'" >&2; exit 1; }

tag="$prefix/v$new"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
	echo "✗ tag $tag already exists." >&2
	exit 1
fi

last_tag=""
[ "$current" != "0.0.0" ] && last_tag="$prefix/v$current"
if [ -n "$last_tag" ] && git diff --quiet "$last_tag" HEAD -- "$dir"; then
	echo "✗ $dir has not changed since $last_tag." >&2
	exit 1
fi

echo "» checks: build, vet and tests as a consumer sees the module ($core $core_version, $ui $ui_version, no replace)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cp "$gomod" "$tmp/consumer.mod"
# Drop every replace, single-line or in a block, as a consumer's build ignores them.
for old in $(cd "$dir" && go mod edit -json | awk '/"Old": \{/ {o=1; next} o && /"Path":/ {gsub(/[",]/, "", $2); print $2; o=0}'); do
	go mod edit -dropreplace="$old" "$tmp/consumer.mod"
done
if grep -Eq '^[[:space:]]*replace([[:space:]]|\()' "$tmp/consumer.mod"; then
	echo "✗ could not strip the replace directives of $gomod." >&2
	exit 1
fi
cp "$dir/go.sum" "$tmp/consumer.sum"
(cd "$dir" && GOWORK=off GOFLAGS=-mod=mod go build -modfile="$tmp/consumer.mod" ./... \
	&& GOWORK=off GOFLAGS=-mod=mod go vet -modfile="$tmp/consumer.mod" ./... \
	&& GOWORK=off GOFLAGS=-mod=mod go test -count=1 -modfile="$tmp/consumer.mod" ./...)

echo
echo "  module:  $module"
echo "  core:    $core $core_version"
echo "  ui:      $ui $ui_version"
echo "  current: ${last_tag:-(none)}"
echo "  new:     $tag at $(git rev-parse --short HEAD)"
if [ -n "$last_tag" ]; then
	echo "  changes since $last_tag:"
	git log --oneline "$last_tag"..HEAD -- "$dir" | sed 's/^/    /'
fi

if [ "${RELEASE_DRY_RUN:-}" = "1" ]; then
	echo "✓ dry run: nothing tagged or pushed."
	exit 0
fi

read -r -p "Tag $tag and push main and the tag? [y/N] " confirm || confirm="n"
case "$confirm" in
	y|Y|yes) ;;
	*) echo "aborted."; exit 1 ;;
esac

git tag -a "$tag" -m "go/ui/fwui v$new"
git push origin HEAD:main "$tag"
echo "✓ $tag pushed. Consumers: go get $module@v$new"
