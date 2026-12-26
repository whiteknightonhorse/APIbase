#!/usr/bin/env bash
# T-1096: run claim-book (src/refunds/claim-book.ts, compiled into the image as
# dist/refunds/claim-book.js) inside the running worker container, with that container's own
# environment. No value is read, printed or passed by this wrapper.
#
#   scripts/refunds/claim-book.sh (--receipt <id> | --tx <hash>) --ref <reference> [--book]
#
# Arguments go through unchanged; no default flag is added (no --book means nothing is written).
# rc 2 with one line on stderr when the container is not running or the compiled script is absent.
set -u
SCRIPT_JS="dist/refunds/claim-book.js"

# The compose project defaults to the production stack; other stacks on this host also run a
# `worker` service, so the project label is part of the filter and ambiguity is refused.
PROJECT="${CLAIM_BOOK_COMPOSE_PROJECT:-apibase}"
cids="$(docker ps -q --filter 'label=com.docker.compose.service=worker' \
  --filter "label=com.docker.compose.project=$PROJECT" --filter 'status=running')"
if [ -z "$cids" ]; then
  echo "claim-book: worker container is not running (compose project $PROJECT)" >&2
  exit 2
fi
if [ "$(printf '%s\n' "$cids" | wc -l)" -gt 1 ]; then
  echo "claim-book: more than one worker container matches compose project $PROJECT" >&2
  exit 2
fi
cid="$cids"
if ! docker exec "$cid" test -f "$SCRIPT_JS"; then
  echo "claim-book: compiled script $SCRIPT_JS is absent in the worker container (image predates T-1096)" >&2
  exit 2
fi
exec docker exec "$cid" node "$SCRIPT_JS" "$@"
