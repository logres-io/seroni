#!/usr/bin/env bash
# Cut a release of the Go server-rendered UI module (go/ui).
#
# Usage: scripts/release-go-ui.sh <patch|minor|major|X.Y.Z[-suffix]>
#        (or: make -C go release-go-ui BUMP=...)
#
# A Go module is versioned by its tag alone: seroni.logres.io/go/ui
# at vX.Y.Z is the tag go/ui/vX.Y.Z of this repository (the tag prefix is the module's
# directory). There is no VERSION file; the bump base is the highest plain go/ui/vX.Y.Z
# tag. On confirm this tags HEAD and pushes main and the tag; consumers (the platform)
# then `go get seroni.logres.io/go/ui@vX.Y.Z`.
#
# Refused when: the tree is dirty, HEAD is not main, main is behind origin/main, go.mod
# declares another module path or has a replace directive (consumers ignore replace, so
# the published module would not build), go/ui requires a framework module (it must
# stand alone, ui-templ-plan GU6), or ui-verify or the module's tests fail.
#
# RELEASE_DRY_RUN=1 runs every check and prints the tag, without tagging or pushing.
set -euo pipefail

bump="${1:-}"
[ -n "$bump" ] || { echo "usage: scripts/release-go-ui.sh <patch|minor|major|X.Y.Z[-suffix]>" >&2; exit 2; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

module="seroni.logres.io/go/ui"
prefix="go/ui"
gomod="go/ui/go.mod"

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
if ! git merge-base --is-ancestor origin/main HEAD; then
	echo "✗ main is behind or has diverged from origin/main. Pull first." >&2
	exit 1
fi

have="$(awk '/^module[[:space:]]/ {print $2; exit}' "$gomod")"
if [ "$have" != "$module" ]; then
	echo "✗ $gomod declares '$have'; it must be '$module'." >&2
	exit 1
fi
if grep -Eq '^[[:space:]]*replace([[:space:]]|\()' "$gomod"; then
	echo "✗ $gomod has a replace directive; a consumer ignores it, so the published module would not build." >&2
	exit 1
fi
if grep -Eq 'seroni\.logres\.io/go([[:space:]]|/)' <(grep -v '^module' "$gomod"); then
	echo "✗ $gomod requires a framework module; go/ui must stand alone (fwui is its own module)." >&2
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
if [ -n "$last_tag" ] && git diff --quiet "$last_tag" HEAD -- go/ui ':!go/ui/fwui'; then
	echo "✗ go/ui has not changed since $last_tag." >&2
	exit 1
fi

echo "» checks: ui-verify and the module's tests"
make -C go ui-verify
(cd go/ui && go test -count=1 ./...)

echo
echo "  module:  $module"
echo "  current: ${last_tag:-(none)}"
echo "  new:     $tag at $(git rev-parse --short HEAD)"
if [ -n "$last_tag" ]; then
	echo "  changes since $last_tag:"
	git log --oneline "$last_tag"..HEAD -- go/ui ':!go/ui/fwui' | sed 's/^/    /'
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

git tag -a "$tag" -m "go/ui v$new"
git push origin HEAD:main "$tag"
echo "✓ $tag pushed. Consumers: go get $module@v$new"
