#!/bin/bash
# Runs the tests that need Chromium on fraga, inside the `test` stage of the service's Dockerfile: the image is built there
# from a copy of the files of this checkout, tracked or not, without ignored ones, and the run goes through devbox-run.sh, which owns the lanes. Both the image
# and the container are named with this script's own prefix, and the container goes away with the run (--rm); the image
# stays until devops removes it. Run from anywhere:   services/web-browser/test/chromium/run-on-devbox.sh [off]
# The optional argument turns Chromium's own sandbox off (WEB_BROWSER_SANDBOX=off), as the pod may need. The devbox is fraga's
# unless DEVBOX=arm is set, for the days that fraga is down: the image is then built and run on arm.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
context=${TMPDIR:?TMPDIR must name a scratch folder}/ab-context-$$
image=ab-chromium-test
devbox=${DEVBOX:-fraga}
trap 'rm -rf "$context"' EXIT
mkdir -p "$context"
(cd "$root" && git ls-files --cached --others --exclude-standard -z -- package.json pnpm-lock.yaml pnpm-workspace.yaml config services/web-browser | tar -c --null -T -) | tar -x -C "$context"
docker --context "devbox-$devbox" build --target test -f "$context/services/web-browser/Dockerfile" -t "$image" "$context"
sandbox=on
[ "${1:-}" = off ] && sandbox=off
DEVBOX_LANES="$devbox" "${DEVBOX_RUN:?DEVBOX_RUN must name the devbox runner}" services docker run --rm --init --name ab-chromium-test-$$ --shm-size 1g \
  -e WEB_BROWSER_SANDBOX="$sandbox" "$image"
