#!/bin/sh
# Copies a service written by `make -C go template-edit DIR=...` back into the template: every file
# but those fw writes from elsewhere (CLAUDE.md, the skills, the lint tools, .fw/template.json) and
# those no repository holds (bin/, .env.local). go.mod and go.sum become go.mod.tmpl and
# go.sum.tmpl. A file deleted in DIR is not deleted here: remove it from the template by hand.
set -eu
src=${1:?usage: template-save.sh <directory written by template-edit>}
dst=$(cd "$(dirname "$0")" && pwd)/_template/go-service
cd "$src"
find . -type f \
  -not -path './bin/*' -not -path './.agents/*' -not -path './.claude/*' -not -path './tools/lint/*' \
  -not -path './.git/*' -not -name CLAUDE.md -not -path './.fw/template.json' \
  -not -path './.env.local' | while read -r f; do
  case $f in
    ./go.mod) to=go.mod.tmpl ;;
    ./go.sum) to=go.sum.tmpl ;;
    *) to=${f#./} ;;
  esac
  mkdir -p "$dst/$(dirname "$to")"
  cp "$f" "$dst/$to"
done
echo "template-save: copied $src into $dst"
