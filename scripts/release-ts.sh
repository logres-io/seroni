#!/usr/bin/env bash
# Cut a release of the TypeScript framework (ts/): the tag ts-vX.Y.Z of this repository and a GitHub
# release with one tarball per package.
#
# Usage: scripts/release-ts.sh <patch|minor|major|X.Y.Z[-suffix]>
#        (or: make -C go release-ts BUMP=...)
#
# The @seroni/* packages are on no registry. A service names each one by the URL of its tarball:
#
#   "@seroni/core": "https://github.com/logres-io/seroni/releases/download/ts-vX.Y.Z/seroni-core-X.Y.Z.tgz"
#
# and scripts/pack-ts.sh writes the same URLs into the tarballs for their dependencies on each other.
#
# One version covers every package: `version` in ts/packages/*/package.json. The bump base is the highest
# plain ts-vX.Y.Z tag; with none it is 0.0.0, and the first release is cut with an explicit version (0.1.0).
#
# Two runs make a release:
#
#   1. When the packages do not say the new version yet, this writes it into each package.json and into
#      ts/bun.lock, and stops. Commit and push that change like any other, wait for CI.
#   2. Run again: it checks, packs, asks, tags HEAD, pushes the tag (main is already pushed) and creates
#      the GitHub release with the tarballs.
#
# Refused when: the tree is dirty, HEAD is not main, main is not origin/main, the tag exists, ts/ has not
# changed since the last release, the workflow `ts` has not succeeded on a pushed commit that holds the last
# change to what it builds, or the release check fails: the service `seroni new --lang ts` writes, installed
# from tarballs of this commit, built and tested on Bun and on Node (make -C go ts-template-check).
# Needs gh, go, bun, node, the packages installed in ts/ and Docker or FW_TEST_DATABASE_URL.
#
# RELEASE_DRY_RUN=1 runs every check, packs and lists the tarballs, without writing, tagging, pushing or
# creating a release.
set -euo pipefail

bump="${1:-}"
[ -n "$bump" ] || { echo "usage: scripts/release-ts.sh <patch|minor|major|X.Y.Z[-suffix]>" >&2; exit 2; }

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

prefix="ts-v"
repository="https://github.com/logres-io/seroni"
# What the workflow `ts` builds: its own path filter (.github/workflows/ts.yml).
ci_paths=(ts conformance go/fwcli scripts/pack-ts.sh .github/workflows/ts.yml)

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

have="$(node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version' <ts/packages/core/package.json)"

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
if [ -n "$last_tag" ] && git diff --quiet "$last_tag" HEAD -- ts; then
	echo "✗ ts/ has not changed since $last_tag." >&2
	exit 1
fi

# Every package says one version: the script that packs them refuses two, and so does this, first.
for manifest in ts/packages/*/package.json; do
	v="$(node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version' <"$manifest")"
	if [ "$v" != "$have" ]; then
		echo "✗ $manifest says $v and ts/packages/core/package.json $have: the packages have one version." >&2
		exit 1
	fi
done

# Run 1: the packages do not say the version yet.
if [ "$have" != "$new" ]; then
	if [ "${RELEASE_DRY_RUN:-}" = "1" ]; then
		echo "✓ dry run: ts/packages/*/package.json say $have; a real run would write $new there and stop for a commit."
		exit 0
	fi
	echo "» writing version $new (was $have) to ts/packages/*/package.json and ts/bun.lock"
	HAVE="$have" NEW="$new" node --input-type=module <<'JS'
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const { HAVE, NEW } = process.env;
const line = `"version": "${HAVE}"`;
let lock = readFileSync("ts/bun.lock", "utf8");
const manifests = []; // written together, once nothing is wrong
for (const dir of readdirSync("ts/packages").sort()) {
  const path = `ts/packages/${dir}/package.json`;
  const text = readFileSync(path, "utf8");
  if (text.split(line).length !== 2) throw new Error(`${path} must hold ${line} once`);
  manifests.push([path, text.replace(line, `"version": "${NEW}"`)]);
  // the lock file repeats a workspace package's version right after its name
  const owner = `"name": "${JSON.parse(text).name}",\n      `;
  if (!lock.includes(owner + line)) throw new Error(`ts/bun.lock has no ${dir} at ${HAVE}: run bun install in ts/`);
  lock = lock.replace(owner + line, `${owner}"version": "${NEW}"`);
}
for (const [path, text] of manifests) writeFileSync(path, text);
writeFileSync("ts/bun.lock", lock);
JS
	git --no-pager diff --stat -- ts
	echo
	echo "  Next: commit these files, push main, wait for the workflow 'ts' to pass,"
	echo "  then run this again with the same argument to tag $tag."
	exit 0
fi

# Run 2: the packages say the version; everything from here is a check, then the tag.
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
	echo "✗ HEAD is ahead of origin/main. Push main first: the tag must be on a commit CI has seen." >&2
	exit 1
fi

command -v gh >/dev/null || { echo "✗ gh is needed to read the CI result and to create the release (https://cli.github.com)." >&2; exit 1; }
last_change="$(git log -1 --format=%H -- "${ci_paths[@]}")"
covered=""
while read -r sha; do
	[ -n "$sha" ] || continue
	git cat-file -e "$sha^{commit}" 2>/dev/null || continue
	if git merge-base --is-ancestor "$last_change" "$sha" && git merge-base --is-ancestor "$sha" HEAD; then
		covered="$sha"
		break
	fi
done < <(gh run list --workflow ts.yml --branch main --status success --limit 50 --json headSha --jq '.[].headSha')
if [ -z "$covered" ]; then
	echo "✗ the workflow 'ts' has not succeeded on a commit that holds $(git rev-parse --short "$last_change")," >&2
	echo "  the last change to what it builds. Wait for the run, or fix it: gh run list --workflow ts.yml" >&2
	exit 1
fi
echo "» CI: the workflow 'ts' succeeded on $(git rev-parse --short "$covered")"

tarballs="$(mktemp -d)"
scripts/pack-ts.sh --out "$tarballs" --strict >/dev/null

echo "» release check: the generated service against tarballs of $(git rev-parse --short HEAD)"
make -C go ts-template-check

echo
echo "  version:  $new (ts/packages/*/package.json)"
echo "  current:  ${last_tag:-(none)}"
echo "  new:      $tag at $(git rev-parse --short HEAD)"
echo "  tarballs: $(ls "$tarballs" | wc -l | tr -d ' ') in $tarballs"
ls "$tarballs" | sed 's/^/    /'
if [ -n "$last_tag" ]; then
	echo "  changes since $last_tag:"
	git log --oneline "$last_tag"..HEAD -- ts | sed 's/^/    /'
fi

if [ "${RELEASE_DRY_RUN:-}" = "1" ]; then
	echo "✓ dry run: nothing tagged, pushed or released."
	exit 0
fi

read -r -p "Tag $tag, push the tag and create the GitHub release with these tarballs? [y/N] " confirm || confirm="n"
case "$confirm" in
	y|Y|yes) ;;
	*) echo "aborted."; exit 1 ;;
esac

git tag -a "$tag" -m "ts v$new"
git push origin "$tag"
release=(gh release create "$tag" --verify-tag --title "TypeScript v$new" --notes "The @seroni/* packages of $tag, one tarball each." "$tarballs"/seroni-*.tgz)
if ! "${release[@]}"; then
	# The tag is out: the release is what is missing, and it can be created again as it is.
	echo "✗ $tag is pushed but the release was not created. The tarballs are in $tarballs; run:" >&2
	printf '   %q' "${release[@]}" >&2
	echo >&2
	exit 1
fi
echo "✓ $tag released. A service depends on it with:"
echo "    \"@seroni/core\": \"$repository/releases/download/$tag/seroni-core-$new.tgz\""
echo "  Next: move the application template to the release (go/fwcli/_template/ts-service/package.json and"
echo "  TestTSTemplatePinsFrameworkRelease), run make -C go ts-template-release-check, and release fwcli"
echo "  (make -C go release-go-fwcli)."
