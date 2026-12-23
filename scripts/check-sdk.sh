#!/usr/bin/env sh
# Typechecks and tests a scratch copy of the plugin against another @getpaseo/plugin version.
# The pinned version in package.json is checked by `npm run typecheck && npm test` as usual.
#
#   npm run check:sdk              # the current stable SDK (npm dist-tag "latest")
#   npm run check:sdk -- 0.22.3    # a specific version
#   KEEP=1 npm run check:sdk       # keep the scratch folder for a closer look
set -eu
version="${1:-latest}"
plugin="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/project-artifacts-sdk-XXXXXX")"
if [ "${KEEP:-}" != "1" ]; then trap 'rm -rf "$scratch"' EXIT; fi

cd "$plugin"
# Tracked and new files (tests and scripts too), without ignored ones such as node_modules.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files --cached --others --exclude-standard | while IFS= read -r file; do
    [ -f "$file" ] || continue
    mkdir -p "$scratch/$(dirname "$file")"
    cp "$file" "$scratch/$file"
  done
else
  tar --exclude=node_modules -cf - . | (cd "$scratch" && tar -xf -)
fi

cd "$scratch"
# Resolve a tag or range to one version first: with the lockfile, npm would keep the pinned one.
wanted="$(npm view "@getpaseo/plugin@$version" version | tail -n 1 | sed "s/.* '\{0,1\}\([^' ]*\)'\{0,1\}$/\1/")"
npm pkg set "devDependencies.@getpaseo/plugin=$wanted" >/dev/null
npm install --no-audit --no-fund --ignore-scripts --loglevel=error >/dev/null
resolved="$(node -p 'JSON.parse(require("fs").readFileSync("node_modules/@getpaseo/plugin/package.json", "utf8")).version')"
if [ "$resolved" != "$wanted" ]; then
  echo "Installed @getpaseo/plugin $resolved, expected $wanted" >&2
  exit 1
fi
echo "== @getpaseo/plugin $resolved in $scratch"
npm run --silent typecheck
echo "== typecheck passed"
npm test
