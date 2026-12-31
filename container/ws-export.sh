#!/usr/bin/env bash
# Läuft im Container ohne Netz: schreibt den Stand des Agenten als Git-Bundle
# nach stdout, damit der Host nie git im Repo des Agenten ausführen muss.
# Nicht committete Änderungen kommen als Snapshot mit, ohne Branch und Index
# des Agenten zu verändern. Exit 3 = keine Änderungen.
set -euo pipefail
base="$1"
cd "${LPI_WORKSPACE:-/workspace}"

tip="$(git rev-parse HEAD)"
if [ -n "$(git status --porcelain)" ]; then
    index="$(mktemp -u)"
    trap 'rm -f "$index"' EXIT
    GIT_INDEX_FILE="$index" git read-tree HEAD
    GIT_INDEX_FILE="$index" git add -A >&2
    tree="$(GIT_INDEX_FILE="$index" git write-tree)"
    if [ "$tree" = "$(git rev-parse "$base^{tree}" 2>/dev/null)" ]; then
        tip="$base"
    else
        tip="$(git commit-tree "$tree" -p HEAD -m 'lpi: nicht committete Änderungen des Agenten')"
    fi
fi
[ "$tip" != "$base" ] || exit 3
git update-ref refs/lpi/export "$tip"
if git cat-file -e "$base^{commit}" 2>/dev/null; then
    [ -n "$(git rev-list -n1 "$tip" --not "$base")" ] || exit 3
    git bundle create --quiet - refs/lpi/export --not "$base"
else
    git bundle create --quiet - refs/lpi/export
fi
