#!/usr/bin/env bash
# Resolves the version-matched FlowCatalyst Go framework directory in the module cache
# (or the local workspace checkout when developing inside flowcatalyst-framework).
set -euo pipefail

if dir="$(go list -m -f '{{.Dir}}' seroni.logres.io/go 2>/dev/null)" && [[ -n "${dir}" ]]; then
  if [[ -d "${dir}/docs" ]]; then
    echo "${dir}/docs"
    exit 0
  fi
  echo "${dir}"
  exit 0
fi

# Fallback when invoked inside the framework monorepo itself.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../../.." && pwd)"
if [[ -d "${repo_root}/../flowcatalyst-docs/src/content/docs" ]]; then
  cd "${repo_root}/../flowcatalyst-docs/src/content/docs" && pwd
  exit 0
fi

echo "flowcatalyst: could not locate module seroni.logres.io/go via go list" >&2
exit 1
