#!/usr/bin/env bash
# Holt neue Commits vom Host (als Bundle) in den Arbeitsklon des Agenten.
# Exit 3 = geholt, aber Merge nicht möglich (Konflikt oder offene Änderungen).
set -euo pipefail
cd "${LPI_WORKSPACE:-/workspace}"
git fetch --quiet "${LPI_BUNDLE:-/run/lpi.bundle}" HEAD
git merge --no-edit FETCH_HEAD || exit 3
