#!/usr/bin/env bash
# Cut a release of the Rust framework (rust/): the tag rust-vX.Y.Z of this repository.
#
# Usage: scripts/release-rust.sh <patch|minor|major|X.Y.Z[-suffix]>
#        (or: make -C go release-rust BUMP=...)
#
# The Rust crates are released by git tag and consumed as git dependencies, never from crates.io
# (docs/contracts/rust-build.md section 7):
#
#   seroni-core = { git = "https://github.com/logres-io/seroni", tag = "rust-vX.Y.Z" }
#
# One version covers the whole workspace: `version` in [workspace.package] of rust/Cargo.toml. The
# bump base is the highest plain rust-vX.Y.Z tag; with none it is 0.0.0, and the first release is
# cut with an explicit version (0.1.0). The repository's vX.Y.Z tags are the Java release and the
# go/... tags the Go modules'; they do not count.
#
# Two runs make a release:
#
#   1. When rust/Cargo.toml does not say the new version yet, this writes it there and in
#      rust/Cargo.lock, and stops. Commit and push that change like any other, wait for CI.
#   2. Run again: it checks, asks, tags HEAD and pushes the tag (main is already pushed).
#
# Refused when: the tree is dirty, HEAD is not main, main is not origin/main, the tag exists, rust/
# has not changed since the last release, the workflow `rust` has not succeeded on a pushed commit
# that holds the last change to what it builds (a release is never tagged on a red or missing run;
# needs `gh`), or the release check fails: the service `fw new --lang rust` writes, built and tested
# against this commit as a git dependency (make -C go rust-template-git-check; needs Go, cargo and
# Docker or FW_TEST_DATABASE_URL).
#
# RELEASE_DRY_RUN=1 runs every check and prints the tag, without writing, tagging or pushing.
set -euo pipefail

bump="${1:-}"
[ -n "$bump" ] || { echo "usage: scripts/release-rust.sh <patch|minor|major|X.Y.Z[-suffix]>" >&2; exit 2; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

prefix="rust-v"
manifest="rust/Cargo.toml"
repository="https://github.com/logres-io/seroni"
# What the workflow `rust` builds: its own path filter (.github/workflows/rust.yml).
ci_paths=(rust conformance go/fwcli .github/workflows/rust.yml)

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

if [ "$(grep -c '^version = "' "$manifest")" != "1" ]; then
	echo "✗ $manifest must have exactly one top-level 'version = \"...\"' line (in [workspace.package])." >&2
	exit 1
fi
have="$(awk -F'"' '/^version = "/ {print $2; exit}' "$manifest")"

clean_re='^[0-9]+\.[0-9]+\.[0-9]+$'
current="$(git tag --list "${prefix}*" \
	| sed "s|^$prefix||" \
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

tag="$prefix$new"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
	echo "✗ tag $tag already exists." >&2
	exit 1
fi

last_tag=""
[ "$current" != "0.0.0" ] && last_tag="$prefix$current"
if [ -n "$last_tag" ] && git diff --quiet "$last_tag" HEAD -- rust; then
	echo "✗ rust/ has not changed since $last_tag." >&2
	exit 1
fi

# Run 1: the manifest does not say the version yet.
if [ "$have" != "$new" ]; then
	if [ "${RELEASE_DRY_RUN:-}" = "1" ]; then
		echo "✓ dry run: $manifest says $have; a real run would write $new there and stop for a commit."
		exit 0
	fi
	echo "» writing version $new (was $have) to $manifest and rust/Cargo.lock"
	sed -i.bak -E "s|^version = \"[^\"]*\"|version = \"$new\"|" "$manifest" && rm -f "$manifest.bak"
	(cd rust && { cargo update --workspace --offline >/dev/null 2>&1 || cargo update --workspace >/dev/null; })
	git --no-pager diff --stat -- "$manifest" rust/Cargo.lock
	echo
	echo "  Next: commit these two files, push main, wait for the workflow 'rust' to pass,"
	echo "  then run this again with the same argument to tag $tag."
	exit 0
fi

# Run 2: the manifest says the version; everything from here is a check, then the tag.
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
	echo "✗ HEAD is ahead of origin/main. Push main first: the tag must be on a commit CI has seen." >&2
	exit 1
fi

command -v gh >/dev/null || { echo "✗ gh is needed to read the CI result (https://cli.github.com)." >&2; exit 1; }
last_change="$(git log -1 --format=%H -- "${ci_paths[@]}")"
covered=""
while read -r sha; do
	[ -n "$sha" ] || continue
	git cat-file -e "$sha^{commit}" 2>/dev/null || continue
	if git merge-base --is-ancestor "$last_change" "$sha" && git merge-base --is-ancestor "$sha" HEAD; then
		covered="$sha"
		break
	fi
done < <(gh run list --workflow rust.yml --branch main --status success --limit 50 --json headSha --jq '.[].headSha')
if [ -z "$covered" ]; then
	echo "✗ the workflow 'rust' has not succeeded on a commit that holds $(git rev-parse --short "$last_change")," >&2
	echo "  the last change to what it builds. Wait for the run, or fix it: gh run list --workflow rust.yml" >&2
	exit 1
fi
echo "» CI: the workflow 'rust' succeeded on $(git rev-parse --short "$covered")"

echo "» release check: the generated service against $(git rev-parse --short HEAD) as a git dependency"
make -C go rust-template-git-check REV="$(git rev-parse HEAD)"

echo
echo "  version: $new ($manifest)"
echo "  current: ${last_tag:-(none)}"
echo "  new:     $tag at $(git rev-parse --short HEAD)"
if [ -n "$last_tag" ]; then
	echo "  changes since $last_tag:"
	git log --oneline "$last_tag"..HEAD -- rust | sed 's/^/    /'
fi

if [ "${RELEASE_DRY_RUN:-}" = "1" ]; then
	echo "✓ dry run: nothing tagged or pushed."
	exit 0
fi

read -r -p "Tag $tag and push the tag? [y/N] " confirm || confirm="n"
case "$confirm" in
	y|Y|yes) ;;
	*) echo "aborted."; exit 1 ;;
esac

git tag -a "$tag" -m "rust v$new"
git push origin "$tag"
echo "✓ $tag pushed. A service depends on it with:"
echo "    seroni-core = { git = \"$repository\", tag = \"$tag\" }"
echo "  Next: move the application template to the tag (go/fwcli/_template/rust-service/Cargo.toml.tmpl),"
echo "  run make -C go rust-template-release-check, and release fwcli (make -C go release-go-fwcli)."
