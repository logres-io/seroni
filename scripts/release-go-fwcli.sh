#!/usr/bin/env bash
# Cut a release of the fw command and the application template (go/fwcli).
#
# Usage: scripts/release-go-fwcli.sh <patch|minor|major|X.Y.Z[-suffix]>
#        (or: make -C go release-go-fwcli BUMP=...; the first release needs BUMP=0.1.0)
#
# seroni.logres.io/go/fwcli at vX.Y.Z is the tag go/fwcli/vX.Y.Z of this
# repository; `go run seroni.logres.io/go/fwcli/cmd/seroni@vX.Y.Z new ...` then needs
# no checkout. The module itself requires nothing, but the template it writes requires the four
# framework modules by version: each must be a released tag that is an ancestor of HEAD, and the
# template must build and pass its own checks against those releases as the module proxy serves
# them (make template-release-check).
#
# Refused when: the tree is dirty, HEAD is not main, main is behind origin/main, go.mod declares
# another module path or requires a module, the template requires an untagged version, or the
# build, vet, tests or the template check fail.
#
# RELEASE_DRY_RUN=1 runs every check and prints the tag, without tagging or pushing.
set -euo pipefail

bump="${1:-}"
[ -n "$bump" ] || { echo "usage: scripts/release-go-fwcli.sh <patch|minor|major|X.Y.Z[-suffix]>" >&2; exit 2; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

module="seroni.logres.io/go/fwcli"
prefix="go/fwcli"
dir="go/fwcli"
gomod="$dir/go.mod"
template_mod="$dir/_template/go-service/go.mod.tmpl"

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
if grep -Eq '^[[:space:]]*(require|replace)' "$gomod"; then
	echo "✗ $gomod requires or replaces a module; fw is meant to need none." >&2
	exit 1
fi

# The framework modules the template requires: module path -> tag prefix.
while read -r path version; do
	case "$path" in
		seroni.logres.io/go) tag="go/$version" ;;
		seroni.logres.io/go/*) tag="go/${path#seroni.logres.io/go/}/$version" ;;
		*) continue ;;
	esac
	if ! git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
		echo "✗ the template requires $path $version, but there is no tag $tag." >&2
		exit 1
	fi
	if ! git merge-base --is-ancestor "$tag" HEAD; then
		echo "✗ $tag is not an ancestor of HEAD." >&2
		exit 1
	fi
	echo "  template requires $path $version ($tag)"
done < <(awk '$1 ~ /^github.com\/flowcatalyst\/framework\/go/ && $2 ~ /^v[0-9]/ {print $1, $2}' "$template_mod")

clean_re='^[0-9]+\.[0-9]+\.[0-9]+$'
current="$(git tag --list "$prefix/v*" \
	| sed "s|^$prefix/v||" \
	| awk -F. '/^[0-9]+\.[0-9]+\.[0-9]+$/ { printf "%010d%010d%010d %s\n", $1, $2, $3, $0 }' \
	| sort -r | awk 'NR==1 {print $2}')"
current="${current:-0.0.0}"
if [ "$current" = "0.0.0" ] && ! [[ "$bump" =~ ^[0-9] ]]; then
	echo "✗ there is no $prefix release yet: give the first version explicitly (BUMP=0.1.0)." >&2
	exit 1
fi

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

echo "» checks: build, vet and tests of $dir, then the template against the released modules"
(cd "$dir" && GOWORK=off go build ./... && GOWORK=off go vet ./... && GOWORK=off go test -count=1 ./...)
make -C go template-release-check

echo
echo "  module:  $module"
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

git tag -a "$tag" -m "go/fwcli v$new"
git push origin HEAD:main "$tag"
echo "✓ $tag pushed. Use: go run $module/cmd/fw@v$new new <directory> ..."
