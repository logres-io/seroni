#!/usr/bin/env bash
# Build and pack the TypeScript framework (ts/packages) into one tarball per package.
#
# Usage: scripts/pack-ts.sh --out <directory> [--base <URL>] [--version X.Y.Z[-suffix]] [--no-build] [--strict]
#
# The @seroni/* packages are private to the workspace and on no registry: a service names each one by the
# URL of its tarball, an asset of the GitHub release of the tag ts-vX.Y.Z (scripts/release-ts.sh). Inside a
# tarball every dependency on a sibling package is the full URL of the sibling's tarball under --base, so an
# installer needs nothing but the URLs.
#
#   --out       where the tarballs go (made when missing; tarballs already there are replaced)
#   --base      the URL the tarballs will be served under; default: the GitHub release of the version.
#               file:///absolute/directory works, to try an unreleased framework in a service
#   --version   the version to pack; default: the one version every ts/packages/*/package.json has
#   --no-build  pack dist/ as it is; default: `tsc -b` first
#   --strict    fail when a package directory is not in ts/tsconfig.json; default: say so and leave it out
#
# The packages themselves are never changed: each is staged in a temporary directory, with src/ and only
# those files of dist/ that a file in src/ gives (tsc leaves the output of deleted sources behind).
# Needs node and npm (npm pack; no network). Prints the tarballs' paths.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
repository="https://github.com/logres-io/seroni"
out="" base="" version="" build=1 strict=0

usage() {
	echo "usage: scripts/pack-ts.sh --out <directory> [--base <URL>] [--version X.Y.Z[-suffix]] [--no-build] [--strict]" >&2
	exit 2
}

while [ $# -gt 0 ]; do
	case "$1" in
		--out) out="${2:-}"; shift 2 || usage ;;
		--base) base="${2:-}"; shift 2 || usage ;;
		--version) version="${2:-}"; shift 2 || usage ;;
		--no-build) build=0; shift ;;
		--strict) strict=1; shift ;;
		*) usage ;;
	esac
done
[ -n "$out" ] || usage
mkdir -p "$out"
out="$(cd "$out" && pwd)"

if [ "$build" = 1 ]; then
	echo "» tsc -b" >&2
	(cd "$repo_root/ts" && ./node_modules/.bin/tsc -b)
fi

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

REPO_ROOT="$repo_root" STAGE="$stage" BASE="$base" VERSION="$version" STRICT="$strict" REPOSITORY="$repository" \
	node --input-type=module <<'JS'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const { REPO_ROOT, STAGE, BASE, VERSION, STRICT, REPOSITORY } = process.env;
const fail = (message) => {
  console.error(`✗ ${message}`);
  process.exit(1);
};
const ts = join(REPO_ROOT, "ts");
const manifest = (dir) => JSON.parse(readFileSync(join(ts, "packages", dir, "package.json"), "utf8"));
const built = new Set(
  JSON.parse(readFileSync(join(ts, "tsconfig.json"), "utf8")).references
    .map((r) => /^\.\/packages\/([^/]+)$/.exec(r.path)?.[1])
    .filter((d) => d !== undefined),
);
const dirs = [];
for (const d of readdirSync(join(ts, "packages")).sort()) {
  if (!existsSync(join(ts, "packages", d, "package.json"))) continue;
  if (built.has(d)) dirs.push(d);
  else if (STRICT === "1") fail(`ts/packages/${d} is not in ts/tsconfig.json, so nothing builds it`);
  else console.error(`  left out: ts/packages/${d} is not in ts/tsconfig.json`);
}

const packages = new Map(dirs.map((d) => [manifest(d).name, { dir: d, json: manifest(d) }]));
const versions = new Set([...packages.values()].map((p) => p.json.version));
if (versions.size !== 1) fail(`the packages have more than one version: ${[...versions].join(", ")}`);
const version = VERSION !== "" ? VERSION : [...versions][0];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`'${version}' is not X.Y.Z[-suffix]`);
const base = (BASE !== "" ? BASE : `${REPOSITORY}/releases/download/ts-v${version}`).replace(/\/+$/, "");
const tarball = (name) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

const sources = (dir, sub = "") =>
  readdirSync(join(dir, sub), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(dir, join(sub, e.name)) : [join(sub, e.name)],
  );

/** A dependency on a sibling becomes its tarball's URL; a peer dependency its version, which is what it constrains. */
const rewrite = (owner, deps, sibling) =>
  Object.fromEntries(
    Object.entries(deps).map(([name, range]) => {
      if (packages.has(name)) return [name, sibling(name)];
      if (String(range).startsWith("workspace:")) fail(`${owner} depends on ${name}, which is not packed`);
      return [name, range];
    }),
  );

for (const [name, { dir, json }] of packages) {
  const from = join(ts, "packages", dir);
  const to = join(STAGE, dir);
  mkdirSync(to, { recursive: true });
  cpSync(join(from, "src"), join(to, "src"), { recursive: true });
  for (const file of sources(join(from, "src"))) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
    for (const suffix of [".js", ".js.map", ".d.ts", ".d.ts.map"]) {
      const output = file.replace(/\.ts$/, suffix);
      const source = join(from, "dist", output);
      if (!existsSync(source)) fail(`${name}: ts/packages/${dir}/dist/${output} is missing: build first (tsc -b)`);
      mkdirSync(dirname(join(to, "dist", output)), { recursive: true });
      cpSync(source, join(to, "dist", output));
    }
  }
  const url = (dep) => `${base}/${tarball(dep)}`;
  const packed = {
    name,
    version,
    ...(json.description !== undefined ? { description: json.description } : {}),
    type: json.type,
    repository: { type: "git", url: `git+${REPOSITORY}.git`, directory: `ts/packages/${dir}` },
    exports: json.exports,
    ...(json.dependencies !== undefined ? { dependencies: rewrite(name, json.dependencies, url) } : {}),
    ...(json.optionalDependencies !== undefined
      ? { optionalDependencies: rewrite(name, json.optionalDependencies, url) }
      : {}),
    ...(json.peerDependencies !== undefined
      ? { peerDependencies: rewrite(name, json.peerDependencies, () => version) }
      : {}),
    ...(json.peerDependenciesMeta !== undefined ? { peerDependenciesMeta: json.peerDependenciesMeta } : {}),
  };
  writeFileSync(join(to, "package.json"), `${JSON.stringify(packed, null, 2)}\n`);
}
writeFileSync(join(STAGE, "packed.txt"), [...packages.values()].map((p) => `${p.dir}\n`).join(""));
console.error(`» packing ${packages.size} packages at ${version}, dependencies under ${base}`);
JS

rm -f "$out"/seroni-*.tgz
specs=()
while read -r dir; do specs+=("$stage/$dir"); done <"$stage/packed.txt"
(cd "$stage" && npm pack --silent --ignore-scripts --pack-destination "$out" "${specs[@]}" >/dev/null)
packed=("$out"/seroni-*.tgz)
if [ "${#packed[@]}" != "${#specs[@]}" ]; then
	echo "✗ packed ${#packed[@]} tarballs of ${#specs[@]} packages" >&2
	exit 1
fi
printf '%s\n' "${packed[@]}"
