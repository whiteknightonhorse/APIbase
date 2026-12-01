#!/usr/bin/env bash
# T-0986: run the human moderation verdict (moderation-human.ts, compiled into the image as
# dist-tools/scripts/shop/moderation-human.js) inside the running api container, with that
# container's own DATABASE_URL. The URL is never read, printed or passed by this wrapper.
#
#   scripts/shop/moderation-human.sh --merchant <uuid> [--product <uuid>] \
#       --verdict ok|reject:<slug> --note "<text>" [--apply]
#
# Arguments go through unchanged; no default flag is added (no --apply means nothing is written).
# rc 2 with one line on stderr when the container is not running or the compiled script is absent.
set -u
SCRIPT_JS="dist-tools/scripts/shop/moderation-human.js"

# The compose project defaults to the production stack; sandbox/orchestra/fleet stacks also run an
# `api` service on this host, so the project label is part of the filter and ambiguity is refused.
PROJECT="${MODERATION_COMPOSE_PROJECT:-apibase}"
cids="$(docker ps -q --filter 'label=com.docker.compose.service=api' \
  --filter "label=com.docker.compose.project=$PROJECT" --filter 'status=running')"
if [ -z "$cids" ]; then
  echo "moderation-human: api container is not running (compose project $PROJECT)" >&2
  exit 2
fi
if [ "$(printf '%s\n' "$cids" | wc -l)" -gt 1 ]; then
  echo "moderation-human: more than one api container matches compose project $PROJECT" >&2
  exit 2
fi
cid="$cids"
if ! docker exec "$cid" test -f "$SCRIPT_JS"; then
  echo "moderation-human: compiled script $SCRIPT_JS is absent in the api container (image predates T-0986)" >&2
  exit 2
fi
exec docker exec "$cid" node "$SCRIPT_JS" "$@"
