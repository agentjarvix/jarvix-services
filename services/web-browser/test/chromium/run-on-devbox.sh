#!/bin/bash
# Runs the tests that need Chromium on fraga, inside the `test` stage of the service's Dockerfile.
#
# The build is devops' step: devbox-run.sh owns the lanes and no image is built through it. So the two steps are run apart,
# from the root of a clean checkout, and this script, which does both, is not started inside a ticket of devbox-run.sh:
#   1. devops builds:  docker --context devbox-fraga build --target test -f services/web-browser/Dockerfile \
#                        -t ab-chromium-test:<commit> .
#   2. QA runs:        DEVBOX_LANES=fraga devbox-run.sh <owner> docker run --rm --init --name ab-chromium-test-<commit> \
#                        --shm-size 1g -e WEB_BROWSER_SANDBOX=off ab-chromium-test:<commit>
#   3. devops removes the image. The container goes away with the run (--rm).
#
# The script builds from a copy of the files of this checkout, tracked or not, without ignored ones, then runs the image
# through devbox-run.sh. Its image, ab-chromium-test, also stays until devops removes it. From anywhere:
#   services/web-browser/test/chromium/run-on-devbox.sh [off]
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
