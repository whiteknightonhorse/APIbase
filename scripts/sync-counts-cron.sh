#!/usr/bin/env bash
# sync-counts-cron.sh — the 05:00 cron entry point for sync-counts.sh (T-75, 2026-09-03, Fable
# ruling on disputes/75-sync-counts-dirties-deploy-tree.q-1.md).
#
# sync-counts.sh self-heal writes TRACKED files. It used to run against the DEPLOY tree
# (/home/apibase/apibase), which dirtied it every morning and made deploy.sh's F2 gate abort
# the next deploy ("[deploy] ABORT: working tree has uncommitted changes"). Worse: since F5
# (static-current / static-releases/<SHA>), the deploy tree's working copy of static/ was never
# even what shipped -- so the cron's writes there were ALSO invisible to production. It edited
# a tree nobody reads and then blocked the tree that matters.
#
# This script runs the same self-heal in the FLEET worktree instead and, if it produced a real
# diff, commits it with an explicit pathspec and pushes to ci-staging -- the only way a change
# to a tracked file reaches production in this repo (commit -> CI -> deploy.sh checkout by SHA).
# sync-counts.sh itself now refuses to self-heal from the deploy tree at all (see the guard
# right after its ROOT/cd lines) so this is the only path left.
#
# Guardrails, in order, ANY failure = exit nonzero, NOTHING committed:
#   0. flock on the fleet worktree's own lock file (T-703: state/worktree-fleet.lock, split off
#      taskloop's scheduler-only state/tick.lock -- this cron never wants the scheduler lock, it
#      only ever wanted the tree) -- the fleet worktree's git index is shared (T-72); cron and a
#      running taskloop task, or (rare, only while ~/apibase-orchestra/.env is still pending its
#      one-time human symlink -- see scripts/night-orchestra/lib.sh's ROOT fallback, T-704) the
#      night orchestra, must never write it at the same time. This lock is held by whichever
#      taskloop TASK is currently executing (up to
#      5400s exec + up to 1800s arbiter + up to 900s fix-pass + up to 1800s second arbiter =
#      ~9900s worst case, see taskloop.sh) -- at 05:00 with a non-empty backlog the lock is MORE
#      likely busy than free. See the retry loop below (T-75 update, 2026-09-03): this is not
#      optional polish, it is the fix for a defect a real dispatcher-triggered run exposed the
#      same morning.
#   1. must be on ci-staging, not detached, not behind origin/ci-staging (T-72 ancestry guard
#      shape -- refuse to build a commit on a base that's already stale).
#   2. every file sync-counts.sh is allowed to touch must be clean BEFORE it runs -- refuses to
#      fold someone else's uncommitted edit into a cron commit.
#   3. after it runs, the actual diff must be a SUBSET of that same allow-list -- refuses to
#      commit if the generator touched something unexpected.
#   4. commit only via explicit pathspec (T-72 shared-index rule -- never bare/`-a`), push
#      without --force.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"
# shellcheck source=lib/counts-ledger.sh
. "$HERE/scripts/lib/counts-ledger.sh"
. "$HERE/scripts/lib/tree-hygiene.sh"   # T-0578

# Every path sync-counts.sh's self-heal pass is known to write (kept in sync with its own
# `for f in ...` loops and hand-written surfaces -- see git blame if this list needs updating).
# T-0173 (ruling-2, attempt-2): static/why.html, static/why.md, static/flight-search-intent.html,
# static/image-generation-intent.html, static/company-research-intent.html were missing here --
# sync-counts.sh's own first self-heal loop (its "for f in ..." at the top of the else branch)
# writes all five, but this list only had them via static/index.md's neighbors, not themselves.
# Found only because ruling-2 asked for the assertion below to actually exist; before that this
# gap was silent (these 5 pages happen not to have carried a stale count recently, so the
# whitelist ABORT at the bottom of this script never fired on them -- it would have, the first
# time one did, and self-heal for ALL files would have aborted with it, not just these 5).
shopt -s nullglob
FILES=(
  static/index.html static/terms.html static/frameworks.html static/contact.html
  static/privacy.html static/dashboard.html static/pricing.html static/connect.html
  static/why.html static/why.md static/flight-search-intent.html
  static/image-generation-intent.html static/company-research-intent.html
  static/llms.txt static/llms-full.txt static/ai.txt static/policy-moderation.html static/index.md README.md
  static/integrator/index.html static/integrator/llms.txt
  static/.well-known/api-catalog static/.well-known/mcp.json
  static/.well-known/mcp/server-card.json static/catalog.html static/sitemap.xml
  static/.well-known/agent.json static/.well-known/ai-capabilities.json
  static/.well-known/ucp static/.well-known/acp.json
  static/.well-known/agent-skills/index.json static/.well-known/agent-skills/discover-tools.md
  static/.well-known/openapi.json static/.well-known/openapi-discovery.json
  scripts/discovery-snapshot.tsv
  static/.well-known/x402-payment.json static/.well-known/agent-skills/x402-payment.md
  static/.well-known/site-facts.json
  provek.json
  SECURITY.md
  docs/*.md packages/*/README.md
)
shopt -u nullglob

# T-0697: the literal list above is only the floor. Every generator declares its own write set;
# append all of it at run time so a new generator path (T-0617, T-0664, T-0687, T-0674: four cards
# of the same hole) can never again be missing from the allow-list. A crashing derivation is an
# ABORT, never an empty set. Dedupe, keep first-seen order.
derive_generator_paths() {
  python3 -I - <<'PY'
import importlib.util, os, re, sys

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

out = []
if os.path.isfile("scripts/home-facts.py"):
    m = load("hf", "scripts/home-facts.py")
    out += list(m.FILES) + list(m.BAR_PAGES) + list(m.BAR_PRICE_ONLY) + [m.INTEGRATOR_BAR]
if os.path.isfile("scripts/integrator-facts.py"):
    m = load("itf", "scripts/integrator-facts.py")
    out += list(m.RENDERED) + list(m.TOKEN_FILES) + list(m.HOME_FILES)
if os.path.isfile("scripts/gen-discovery.ts"):
    src = open("scripts/gen-discovery.ts").read()
    # var = resolve(ROOT, 'static/...')
    var = dict(re.findall(r"(\w+)\s*=\s*resolve\(ROOT,\s*'(static/[^']+)'\)", src))
    for call in re.finditer(r"write(?:Text|Json)IfChanged\(", src):
        if src[call.start() - 9:call.start()] == "function ":
            continue
        win = src[call.end():call.end() + 160]
        m1 = re.match(r"\s*resolve\(ROOT,\s*'(static/[^']+)'\)", win)
        m2 = re.match(r"\s*resolve\((\w+),\s*'([^']+)'\)", win)
        m3 = re.match(r"\s*(\w+)\s*,", win)
        if m1:
            out.append(m1.group(1))
        elif m2 and m2.group(1) in var:
            out.append(var[m2.group(1)] + "/" + m2.group(2))
        elif m3 and m3.group(1) in var:
            out.append(var[m3.group(1)])
        else:
            sys.stderr.write("unresolved gen-discovery write target: " + win[:60].replace("\n", " ") + "\n")
            sys.exit(3)
seen = set()
for p in out:
    if p not in seen:
        seen.add(p)
        print(p)
PY
}
GEN_DERIVE_FAIL=0
GEN_PATHS_OUT="$(derive_generator_paths)" || GEN_DERIVE_FAIL=1
while IFS= read -r p; do
  [ -z "$p" ] && continue
  found=0
  for a in "${FILES[@]}"; do [ "$p" = "$a" ] && found=1 && break; done
  [ "$found" = 0 ] && FILES+=("$p")
done <<<"$GEN_PATHS_OUT"
GEN_DERIVED_COUNT="$(printf '%s\n' "$GEN_PATHS_OUT" | grep -c . || true)"

if [ "${1:-}" = "--print-files" ]; then
  [ "$GEN_DERIVE_FAIL" = 1 ] && { echo "sync-counts-cron: cannot derive the generators' write sets" >&2; exit 1; }
  printf '%s\n' "${FILES[@]}"
  exit 0
fi

# Durable logging + alerting, independent of whatever the crontab line redirects stdout to.
# T-75 update (2026-09-03): the crontab's own redirect target
# (apibase-fleet/scripts/night-orchestra/logs/sync-counts.log) lives under a path that's
# entirely .gitignore'd (night-orchestra is a private repo, T-71) -- on a fresh worktree
# checkout that directory DOES NOT EXIST, and bash refuses to even start this script when the
# `>>` target's parent directory is missing (verified live: the whole cron line no-ops with
# "No such file or directory", this script never runs at all). This script therefore never
# depends on that path to make its own critical lines visible: it always also writes to
# $HOME/taskloop/logs, which taskloop.sh itself `mkdir -p`s every single tick and which is
# already what a human/dispatcher greps when something in this system misbehaves.
LOG_DIR="${SYNC_COUNTS_CRON_LOG_DIR:-$HOME/taskloop/logs}"
mkdir -p "$LOG_DIR"
clog(){ echo "$(date -u +%FT%TZ) sync-counts-cron: $*" | tee -a "$LOG_DIR/sync-counts-cron.log" "$LOG_DIR/tick.log" >/dev/null; }
# Best-effort Telegram alert, same shape as taskloop.sh's own tg() (state/tg.env, silently
# no-ops if absent/unconfigured -- never fatal, never blocks the guardrails above/below it).
#
# T-0174 (2026-09-23, 0173 ruling-1 task B): this script used to only ever be launched by the
# daily 05:00 cron entry, so every ABORT here fired at most once a day and dedup was pointless.
# incident-engine.py's own reconcile_sync_counts() (T-0174) can now also launch this script from
# EVERY autopilot tick (as often as every ~10 minutes) whenever the live catalog count disagrees
# with what's published -- if this script itself is what's broken (config missing, wrong branch,
# a stale FILES list, ...), that same disagreement never clears, and an un-deduped calert() would
# page the same cause again on every single tick forever. `$2` (defaults to `$1`) names the CAUSE;
# a marker file under STATE_DIR keyed on (cause, UTC day) makes this at most one Telegram message
# per cause per day -- still catches a NEW cause immediately (different key), still re-alerts the
# NEXT day if the cause is still unfixed, just kills the every-10-minutes cadence for a recurring
# one. Fails safe toward SENDING (mkdir/marker-write failure never blocks the alert itself, only
# the dedup bookkeeping around it) -- the failure direction that matters here is "too noisy", the
# same posture ap.notice_dedup() documents for its own Python-side equivalent.
calert(){
  local msg="$1" cause="${2:-$1}" key marker
  key="$(printf '%s' "$cause" | tr -c 'A-Za-z0-9' '-' | cut -c1-80)"
  marker="$STATE_DIR/.calert-sent-${key}-${TODAY}"
  [ -f "$marker" ] && return 0
  # T-0575: the one sender, ~/taskloop/lib/tg.sh (writes the delivery line); this tenant's own env file.
  ( TG_ENV_FILE="${TG_ENV_FILE:-$HOME/taskloop/state/tg.env}"
    # shellcheck disable=SC1090
    . "${TG_LIB:-$HOME/taskloop/lib/tg.sh}" && tg_send "[sync-counts-cron] $msg" ) >/dev/null 2>&1 || true
  mkdir -p "$STATE_DIR" 2>/dev/null || true
  date -u +%FT%TZ > "$marker" 2>/dev/null || true
}

# Overridable only for the mutation-control tests in T-75's own writeup (a real cron/taskloop
# run always uses the default -- this must be the SAME file taskloop.sh flocks for the fleet
# worktree, that's the whole point of the lock). T-703: this used to point at taskloop's old
# single lock file; renamed to state/worktree-fleet.lock when taskloop split its scheduler
# lock from its tree lock.
LOCK="${SYNC_COUNTS_CRON_LOCK:-$HOME/taskloop/state/worktree-fleet.lock}"
mkdir -p "$(dirname "$LOCK")"
STATE_DIR="${SYNC_COUNTS_CRON_STATE_DIR:-$HOME/taskloop/state}"
mkdir -p "$STATE_DIR"
TODAY="$(date -u +%F)"
MISS_FLAG="$STATE_DIR/.sync-counts-cron-missed-$TODAY"

# T-705 (2026-09-03, ~/FLEET-LOCKS-AND-AUTH-2026-09-03.md §2/§6): the wait ceiling used to be a
# second hardcoded literal (10800s) eyeballed from taskloop.sh's worst case. T-703 already put
# that worst case in exactly one place -- config.env's TASK_TIMEOUT -- so this derives from it
# instead of restating a second guessed number that would silently drift the moment TASK_TIMEOUT
# changes and this literal doesn't (LAW #ONE-PLACE / a-guessed-constant).
CONFIG_ENV="${SYNC_COUNTS_CRON_CONFIG_ENV:-$HOME/taskloop/config.env}"
if [ ! -f "$CONFIG_ENV" ]; then
  clog "REFUSAL -- $CONFIG_ENV missing, cannot derive the lock-wait ceiling"
  calert "🔴 sync-counts-cron: $CONFIG_ENV отсутствует -- отказ прибора, счётчики НЕ синхронизированы." "config-missing"
  exit 1
fi
. "$CONFIG_ENV"
case "${TASK_TIMEOUT:-}" in
  ''|*[!0-9]*)
    clog "REFUSAL -- TASK_TIMEOUT in $CONFIG_ENV is not a positive integer ('${TASK_TIMEOUT:-}')"
    calert "🔴 sync-counts-cron: TASK_TIMEOUT в $CONFIG_ENV не число -- отказ прибора." "task-timeout-invalid"
    exit 1
    ;;
esac
# 2*(TASK_TIMEOUT+600): a single worst-case taskloop task holds worktree-fleet.lock for at most
# TASK_TIMEOUT+600 (exec timeout + the same pull/verdict/mv grace taskloop.sh itself uses for
# every lock-hold ceiling); doubling it survives two such tasks back to back. A daily 05:00 cron
# has no reason to be in a hurry, so this WAITS for real via flock's own -w timeout, rather than
# the plain `flock -n` immediate-skip this used to be (that version exited 0 on a busy lock and
# promised "next cron tick will retry" on a cron that only runs once a day -- both false).
MAX_WAIT_S="${SYNC_COUNTS_CRON_MAX_WAIT_S:-$((2*(TASK_TIMEOUT+600)))}"

# T-05 (2026-09-04, ruling-1): a SECOND flock, taken BEFORE the wait above, coalesces concurrent
# launches into at most one waiter. AP-8's trigger_sync_counts() now fires at most once per tick
# (see incident-engine.py's own T-05 fix), but the daily 05:00 cron can still overlap an
# AP-8-triggered run, and a live incident recorded ~15 instances of this script starting within
# one minute before that fix -- each one would otherwise queue up its OWN up-to-MAX_WAIT_S wait,
# and whichever won the race would read a DB state the others had already made stale by the time
# THEY got the lock. `flock -n` (non-blocking): at most one process holds this pending slot; every
# other launch that shows up while it's held reads the SAME OR NEWER DB state once the holder (or
# its successor) finishes, so it has nothing useful left to do and exits immediately instead of
# joining the queue for worktree-fleet.lock. Released the moment the real lock (fd 9) is held, so
# the NEXT launch after this one is free to queue as its own pending waiter.
PENDING_LOCK="$LOCK.pending"
exec 8>"$PENDING_LOCK"
if ! flock -n 8; then
  clog "COALESCED -- another sync-counts-cron already queued (holds $PENDING_LOCK), it will read the same or newer DB state; not joining the queue"
  exit 0
fi

exec 9>"$LOCK"
clog "waiting for worktree-fleet.lock, up to ${MAX_WAIT_S}s (2*(TASK_TIMEOUT+600), TASK_TIMEOUT=$TASK_TIMEOUT from $CONFIG_ENV) -- this cron is DAILY, no reason to hurry"
if ! flock -w "$MAX_WAIT_S" 9; then
  date -u +%FT%TZ > "$MISS_FLAG"
  clog "SKIPPED after ${MAX_WAIT_S}s -- worktree-fleet.lock still held by another writer. This cron is DAILY: today's self-heal is skipped, the next attempt is the ordinary tomorrow 05:00 firing, not \"the next tick\". Marked $MISS_FLAG."
  calert "🔴 sync-counts-cron: суточный self-heal ПРОПУЩЕН после ${MAX_WAIT_S}s ожидания (worktree-fleet.lock busy) -- следующий штатный запуск завтра в 05:00 (или раньше, если реконсилер тика найдёт живой дрейф)." "lock-busy-skip"
  exit 1
fi
clog "worktree-fleet.lock acquired"
flock -u 8 2>/dev/null || true  # release the pending slot -- the next launch may now queue its own
if [ -f "$MISS_FLAG" ]; then
  clog "lock acquired -- clearing yesterday's/earlier miss marker"
  rm -f "$MISS_FLAG"
fi
echo "$$" > "$LOCK.pid"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != "ci-staging" ]; then
  clog "ABORT -- fleet worktree is not on ci-staging (on '$BRANCH')"
  calert "🔴 sync-counts-cron: рабочее дерево не на ci-staging (на '$BRANCH') -- отказ прибора." "wrong-branch"
  exit 1
fi

# T-708 (~/FLEET-LOCKS-AND-AUTH-2026-09-03.md §2): every git op that runs while a lock is held
# gets its own bound -- an unbounded fetch/push here would hold worktree-fleet.lock hostage
# forever, exactly the next deadlock after the one T-705's wait-with-timeout already fixed on the
# ACQUIRE side. `set -e` above still exits nonzero on a timeout (rc=124), this just names it.
timeout 300 git fetch origin ci-staging --quiet \
  || { clog "ABORT -- git fetch origin ci-staging timed out or failed (300s bound)"; calert "🔴 sync-counts-cron: git fetch origin ci-staging упал/завис (300s) -- отказ прибора." "fetch-failed"; exit 1; }
# >>> branch-block: tests/bash/tree-hygiene.test.sh evals the lines between this line and the closing marker. Keep both markers; keep commit, push and sync-counts.sh calls outside.
LOCAL_SHA="$(git rev-parse HEAD)"
REMOTE_SHA="$(git rev-parse origin/ci-staging)"
if [ "$LOCAL_SHA" != "$REMOTE_SHA" ]; then
  if git merge-base --is-ancestor "$LOCAL_SHA" "$REMOTE_SHA"; then
    # T-0578: HEAD is strictly behind origin/ci-staging -- not a divergence. Fast-forward when the
    # tree is clean (or holds only formatter MM pairs with an empty net diff), then proceed.
    BEHIND_N="$(git rev-list --count "$LOCAL_SHA..$REMOTE_SHA")"
    tree_clear_mm_pairs clog
    if [ -n "$(git status --porcelain)" ]; then
      clog "ABORT -- HEAD is behind origin/ci-staging by $BEHIND_N but the tree is dirty, cannot fast-forward"
      calert "🔴 sync-counts-cron: HEAD отстаёт от origin/ci-staging на $BEHIND_N, но дерево грязное -- fast-forward невозможен, отказ прибора." "behind-dirty"
      exit 1
    fi
    git merge --ff-only origin/ci-staging --quiet \
      || { clog "ABORT -- behind by $BEHIND_N but git merge --ff-only failed"; calert "🔴 sync-counts-cron: отстаём на $BEHIND_N, fast-forward не удался -- отказ прибора." "ff-failed"; exit 1; }
    clog "behind by $BEHIND_N, fast-forwarded to $(git rev-parse --short HEAD)"
  else
    clog "ABORT -- HEAD ($LOCAL_SHA) has diverged from origin/ci-staging ($REMOTE_SHA), refusing to commit on a stale/diverged base"
    calert "🔴 sync-counts-cron: HEAD разошёлся с origin/ci-staging (diverged, есть локальные коммиты, которых нет на origin) -- отказ прибора, коммит на устаревшей базе запрещён." "diverged"
    exit 1
  fi
fi
# <<< branch-block


# T-0173 (ruling-2, attempt-2): FILES above is hand-maintained prose ("kept in sync with its own
# for loops"), which is exactly how the 5 paths above went missing without anyone noticing --
# a human has to remember to update this array every time sync-counts.sh's self-heal branch
# gains a new write target, and nothing ever checked that they'd actually done it. This turns
# that into a standing assertion: re-derive every literal path sync-counts.sh's self-heal (the
# `else` branch of its own `if [ "$CHECK" = "1" ]`) branch can write, straight from its source,
# and refuse to run at all if FILES is not a superset. A stale FILES array now fails loud here
# instead of silently letting self-heal write an untracked-by-this-script surface that the
# whitelist ABORT below would only catch the day that specific surface actually drifted.
SELF_HEAL_PATHS="$(awk '/^else$/{p=1} p&&/^fi$/{exit} p' scripts/sync-counts.sh \
  | grep -vE '^\s*#' \
  | grep -oE '(static/[A-Za-z0-9_./-]+|README\.md|scripts/discovery-snapshot\.tsv)' \
  | sort -u)"
MISSING_FROM_FILES=""
while IFS= read -r p; do
  [ -z "$p" ] && continue
  found=0
  for a in "${FILES[@]}"; do [ "$p" = "$a" ] && found=1 && break; done
  [ "$found" = 0 ] && MISSING_FROM_FILES="$MISSING_FROM_FILES $p"
done <<<"$SELF_HEAL_PATHS"
if [ -n "$MISSING_FROM_FILES" ]; then
  clog "ABORT -- sync-counts.sh's self-heal branch writes path(s) missing from this script's FILES allow-list, refusing to run (FILES is stale, update it first):$MISSING_FROM_FILES"
  calert "🔴 sync-counts-cron: FILES отстаёт от sync-counts.sh self-heal, отказ прибора -- see log." "files-stale"
  exit 1
fi

# T-0664: the self-heal check above only sees LITERAL paths. sync-counts.sh also walks the
# GitHub-side doc surfaces by glob (its `for f in provek.json SECURITY.md docs/*.md ...` loop, and
# home-facts.py renders SECURITY.md and docs/*.md pages). Re-expand that loop's patterns here and
# refuse when any expanded path is missing from FILES (same ABORT text).
GLOB_PATTERNS="$(grep -E '^for f in .*(SECURITY\.md|docs/\*\.md).*; do' scripts/sync-counts.sh \
  | head -n1 | sed -E 's/^for f in //; s/; do.*$//')"
GLOB_MISSING=""
if [ -n "$GLOB_PATTERNS" ]; then
  shopt -s nullglob
  # shellcheck disable=SC2086
  for p in $GLOB_PATTERNS; do
    found=0
    for a in "${FILES[@]}"; do [ "$p" = "$a" ] && found=1 && break; done
    [ "$found" = 0 ] && GLOB_MISSING="$GLOB_MISSING $p"
  done
  shopt -u nullglob
fi
if [ -n "$GLOB_MISSING" ]; then
  clog "ABORT -- sync-counts.sh's self-heal branch writes path(s) missing from this script's FILES allow-list, refusing to run (FILES is stale, update it first):$GLOB_MISSING"
  calert "🔴 sync-counts-cron: FILES отстаёт от sync-counts.sh self-heal, отказ прибора -- see log." "files-stale"
  exit 1
fi

# T-0697 third assertion: the generators' declared write sets (re-derived here, independently of the
# array built above) must all be in the final FILES, and the derivation must have succeeded.
if [ "$GEN_DERIVE_FAIL" = 1 ]; then
  clog "ABORT -- cannot derive the generators' write sets, refusing to run (FILES is stale, update it first): derivation failed"
  calert "🔴 sync-counts-cron: FILES отстаёт от sync-counts.sh self-heal, отказ прибора -- see log." "files-stale"
  exit 1
fi
GEN_MISSING=""
while IFS= read -r p; do
  [ -z "$p" ] && continue
  found=0
  for a in "${FILES[@]}"; do [ "$p" = "$a" ] && found=1 && break; done
  [ "$found" = 0 ] && GEN_MISSING="$GEN_MISSING $p"
done < <(derive_generator_paths 2>/dev/null || true)
if [ -n "$GEN_MISSING" ]; then
  clog "ABORT -- generator write path(s) missing from this script's FILES allow-list, refusing to run (FILES is stale, update it first):$GEN_MISSING"
  calert "🔴 sync-counts-cron: FILES отстаёт от sync-counts.sh self-heal, отказ прибора -- see log." "files-stale"
  exit 1
fi
clog "FILES: ${#FILES[@]} paths (${GEN_DERIVED_COUNT} declared by generators)"

PRE_DIRTY="$(git status --porcelain -- "${FILES[@]}")"
if [ -n "$PRE_DIRTY" ]; then
  # T-05 (2026-09-04, ruling-1): this is the ONE case this script cannot self-heal -- dirt on an
  # allow-listed path that predates THIS run (a killed prior run's leftovers, or a real
  # in-progress hand-edit). Both look identical to `git status`; a human has to tell them apart.
  # The trap below (installed after this check passes) auto-reverts what THIS run itself dirties,
  # but it can't run for dirt that was already here when we started -- so give whoever reads this
  # log enough to decide without re-deriving it by hand: each path's mtime (a killed run's files
  # all share one mtime cluster from whenever it died; a real hand-edit in progress usually
  # doesn't) next to the timestamp of the last time this exact ABORT fired, plus the exact command
  # to discard them if they turn out to be orphaned.
  DIRTY_PATHS="$(echo "$PRE_DIRTY" | cut -c4-)"
  MTIMES="$(while IFS= read -r p; do [ -f "$p" ] && stat -c '%y %n' "$p" 2>/dev/null; done <<<"$DIRTY_PATHS")"
  LAST_ABORT_TS="$(grep -m1 'ABORT -- target file' "$LOG_DIR/sync-counts-cron.log" 2>/dev/null | awk '{print $1}' || true)"
  clog "ABORT -- target file(s) already have uncommitted changes, refusing to fold them into a cron commit: $(echo "$PRE_DIRTY" | tr '\n' ';')"
  clog "ABORT detail -- mtimes: $(echo "$MTIMES" | tr '\n' '; ') | previous ABORT at: ${LAST_ABORT_TS:-none recorded} | if these mtimes predate/cluster around a killed run (not a real in-progress edit), confirm then discard with: git -C '$HERE' checkout -- $DIRTY_PATHS"
  calert "🔴 sync-counts-cron: целевые файлы уже грязные (не этим прогоном) -- отказ прибора, see log." "pre-dirty"
  exit 1
fi

# Whole-tree baseline, NOT scoped to FILES -- the whitelist check below has to see everything
# sync-counts.sh touches, including a brand new untracked path, or it can never actually catch
# one (a pathspec-scoped `git diff -- FILES` is blind to anything outside FILES by
# construction -- caught live in this task's own mutation test: a stub that wrote an extra file
# outside FILES got committed anyway because the check was filtering before it could see it).
PRE_STATUS="$(git status --porcelain)"
# T-0697: md5 of every path dirty at start (inside or outside FILES). A run that rewrites one of
# them would build a commit from uncommitted inputs (the 19:11Z pricing.md case); ABORT below.
declare -A PRE_DIRTY_MD5=()
while IFS= read -r line; do
  [ -z "$line" ] && continue
  dp="${line:3}"
  if [ -f "$dp" ]; then PRE_DIRTY_MD5["$dp"]="$(md5sum "$dp" | cut -d' ' -f1)"; else PRE_DIRTY_MD5["$dp"]="-"; fi
done <<<"$PRE_STATUS"

# T-05 (2026-09-04, ruling-1): owns cleanup of dirt THIS run produces if it dies before
# committing (killed mid-run, a generator crash, an unhandled error) -- the class of "orphaned
# dirty tree" this task exists to fix. PRE_DIRTY above already proved every FILES path was clean
# at this exact moment under the exclusive worktree-fleet.lock; anything in FILES that's dirty
# when we exit was written by OUR OWN child process (sync-counts.sh) this run, so reverting it is
# safe -- unlike the flotilla cycle's "dirty at start" detector, this owns dirt whose origin it
# just proved, not dirt of unknown origin. Anything outside FILES is left alone and only logged --
# this script has never claimed ownership of the whole tree, only of FILES. Cleared right after a
# successful commit (the changes are safe once committed, not just when the tree is clean).
cleanup_orphaned_dirt() {
  local post
  post="$(git status --porcelain)"
  [ "$post" = "$PRE_STATUS" ] && return 0
  local new_lines to_revert=() path allowed a
  mapfile -t new_lines < <(comm -13 <(echo "$PRE_STATUS" | sort) <(echo "$post" | sort))
  for line in "${new_lines[@]}"; do
    path="${line:3}"
    allowed=0
    for a in "${FILES[@]}"; do [ "$path" = "$a" ] && allowed=1 && break; done
    [ "$allowed" = 1 ] && to_revert+=("$path")
  done
  if [ "${#to_revert[@]}" -gt 0 ]; then
    clog "cleanup: run exited without committing -- reverting ${#to_revert[@]} allow-listed path(s) this run itself dirtied: ${to_revert[*]}"
    git checkout -- "${to_revert[@]}" 2>>"$LOG_DIR/sync-counts-cron.log" || clog "cleanup: git checkout -- failed for one or more paths, tree may still be dirty"
  fi
  local still
  still="$(git status --porcelain)"
  if [ "$still" != "$PRE_STATUS" ]; then
    clog "cleanup: dirt remains outside FILES after cleanup, NOT touched (not this script's to revert): $(echo "$still" | tr '\n' ';')"
  fi
}
trap cleanup_orphaned_dirt EXIT ERR INT TERM

RUN_OUT="$(ROOT="$HERE" bash scripts/sync-counts.sh 2>&1)" && RUN_RC=0 || RUN_RC=$?
echo "$RUN_OUT"
if [ "$RUN_RC" != 0 ]; then
  # T-1163: one alert per cause per day. The cause is the label of the first failure line of
  # sync-counts.sh; its status line "live active" and closing "FAILED" line are not causes.
  CAUSE=""; DETAIL=""
  CAUSE_N="$(awk '/^sync-counts: / && !/^sync-counts: (FAILED|live active)/ {print NR; exit}' <<<"$RUN_OUT")"
  if [ -n "$CAUSE_N" ]; then
    CAUSE="$(sed -n "${CAUSE_N}{s/^sync-counts: //;s/ — .*//;s/ -- .*//;s/:.*//;p;}" <<<"$RUN_OUT" | tr -c 'A-Za-z0-9\n' '-')"
    DETAIL="$(sed -n "$((CAUSE_N + 1))p" <<<"$RUN_OUT" | cut -c1-200)"
  fi
  CAUSE="${CAUSE:-unknown}"
  clog "ABORT -- sync-counts.sh exited $RUN_RC ($CAUSE): $DETAIL"
  calert "🔴 sync-counts-cron: sync-counts.sh упал с кодом $RUN_RC, причина $CAUSE -- отказ прибора, see log." "sync-counts-failed-$CAUSE"
  exit 1
fi
COUNTS_MSG="$(echo "$RUN_OUT" | grep -m1 'live active' || true)"
# T-0619 (Fable ruling 0597 ruling-2): site-facts.json is derived from the files the counts step
# just rewrote; tests/unit/site-facts.test.ts runs gen-site-facts --check, so without this
# regeneration every counts sync turns the deploy gate red. The generator, never typed numbers.
# SYNC_COUNTS_CRON_GEN_CMD is overridable only so the parity test can run in a bare temp tree.
GEN_OUT="$(${SYNC_COUNTS_CRON_GEN_CMD:-npx tsx scripts/gen-site-facts.ts} 2>&1)" && GEN_RC=0 || GEN_RC=$?
if [ "$GEN_RC" != 0 ]; then
  clog "ABORT -- gen-site-facts.ts exited $GEN_RC, nothing committed: $(printf '%s\n' "$GEN_OUT" | tail -n 3 | tr '\n' ';')"
  calert "🔴 sync-counts-cron: gen-site-facts упал с кодом $GEN_RC -- отказ прибора, ничего не закоммичено, see log." "site-facts-failed"
  exit 1
fi

# T-0645 (0601 ruling-2 item 1): home-facts.py render reads site-facts.json (tiers, bar, range),
# but sync-counts.sh runs it BEFORE gen-site-facts.ts above, so it rendered from the previous
# run's facts and ci-staging oscillated (H4 / price-range jest reds). Render again now that
# site-facts.json is current, then verify; red = ABORT, the EXIT trap reverts the generated files.
# SYNC_COUNTS_CRON_HOME_CMD is overridable only so the test can run in a bare temp tree.
HOME_CMD="${SYNC_COUNTS_CRON_HOME_CMD:-python3 scripts/home-facts.py}"
for sub in render check check-bar check-range lint-all; do
  HF_OUT="$($HOME_CMD $sub 2>&1)" && HF_RC=0 || HF_RC=$?
  if [ "$HF_RC" != 0 ]; then
    clog "ABORT -- home-facts.py $sub exited $HF_RC after gen-site-facts, nothing committed: $(printf '%s\n' "$HF_OUT" | tail -n 3 | tr '\n' ';')"
    calert "🔴 sync-counts-cron: home-facts $sub упал с кодом $HF_RC после gen-site-facts -- ничего не закоммичено, see log." "home-facts-red"
    exit 1
  fi
done

# T-0697: llms-full.txt embeds pricing.md and the other rendered pages; rebuild it after the LAST
# render so it never carries a previous generation. SYNC_COUNTS_CRON_LLMS_CMD overridable for tests.
LLMS_OUT="$(${SYNC_COUNTS_CRON_LLMS_CMD:-npx tsx scripts/llms-full.ts} 2>&1)" && LLMS_RC=0 || LLMS_RC=$?
if [ "$LLMS_RC" != 0 ]; then
  clog "ABORT -- llms-full.ts exited $LLMS_RC, nothing committed: $(printf '%s\n' "$LLMS_OUT" | tail -n 3 | tr '\n' ';')"
  calert "🔴 sync-counts-cron: llms-full упал с кодом $LLMS_RC -- ничего не закоммичено, see log." "llms-full-failed"
  exit 1
fi

TOOLS="$(echo "$COUNTS_MSG" | grep -oE '[0-9]+ tools' | grep -oE '[0-9]+')"
PROV="$(echo "$COUNTS_MSG" | grep -oE '[0-9]+ providers' | grep -oE '[0-9]+')"

# T-1151: the same read-only check CI runs, after the last writer and before the commit. Commit
# 2134bacf shipped a skills index whose sha256 did not match x402-payment.md.
# SYNC_COUNTS_CRON_DISCOVERY_CMD is overridable only so the test can run in a bare temp tree.
DISC_OUT="$(${SYNC_COUNTS_CRON_DISCOVERY_CMD:-env SYNC_COUNTS_SNAPSHOT=scripts/discovery-snapshot.tsv npx tsx scripts/gen-discovery.ts --check} 2>&1)" && DISC_RC=0 || DISC_RC=$?
if [ "$DISC_RC" != 0 ]; then
  clog "ABORT -- gen-discovery --check is red on the regenerated tree, nothing committed: $(printf '%s\n' "$DISC_OUT" | tail -n 3 | tr '\n' ';')"
  calert "🔴 sync-counts-cron: gen-discovery --check красный на перегенерированном дереве -- отказ прибора, ничего не закоммичено, see log." "discovery-drift"
  exit 1
fi

# CI-RED-PP2-1019 (ruling-1): a cron commit must pass the same offline gates CI will run on it.
# a2f177f0 was committed and pushed with "Lint + Typecheck + Test" red (page-parity PP2) because
# the FILES allow-list was the only gate between the generators and ci-staging, and every later
# task inherited the red parent. --render reads static/ only (app-rendered and DB pages print
# PARITY_SKIP), so this needs no DB and no jest. On red nothing is committed; the EXIT trap
# (cleanup_orphaned_dirt) reverts the generated files.
PARITY_OUT="$(ROOT="$HERE" python3 -I scripts/page-parity.py --render 2>&1)" && PARITY_RC=0 || PARITY_RC=$?
if [ "$PARITY_RC" != 0 ]; then
  PARITY_LAST="$LOG_DIR/page-parity-last.txt"
  printf '%s\n' "$PARITY_OUT" > "$PARITY_LAST" || true
  clog "ABORT -- page-parity --render is red on the regenerated tree, nothing committed: $(printf '%s\n' "$PARITY_OUT" | grep -c PARITY_FAIL) failure(s), first 5: $(printf '%s\n' "$PARITY_OUT" | grep -m5 PARITY_FAIL | tr '\n' ';') full list: $PARITY_LAST"
  calert "🔴 sync-counts-cron: page-parity (PP2) красный на перегенерированном дереве -- отказ прибора, ничего не закоммичено, see log." "page-parity-red"
  exit 1
fi

for dp in "${!PRE_DIRTY_MD5[@]}"; do
  if [ -f "$dp" ]; then now="$(md5sum "$dp" | cut -d' ' -f1)"; else now="-"; fi
  if [ "$now" != "${PRE_DIRTY_MD5[$dp]}" ]; then
    clog "ABORT -- pre-dirty path rewritten by this run: $dp (nothing committed)"
    calert "🔴 sync-counts-cron: путь, грязный до запуска, переписан этим прогоном ($dp) -- отказ прибора, ничего не закоммичено." "pre-dirty-rewritten"
    exit 1
  fi
done

POST_STATUS="$(git status --porcelain)"
if [ "$PRE_STATUS" = "$POST_STATUS" ]; then
  clog "0 drift, nothing committed ($TOOLS tools / $PROV providers)"
  exit 0
fi
# Lines present after the run but not before -- i.e. exactly what THIS run introduced, not any
# unrelated pre-existing dirt elsewhere in the tree (which PRE_DIRTY above didn't check, on
# purpose: this script only owns FILES, not the whole working copy).
mapfile -t NEW_LINES < <(comm -13 <(echo "$PRE_STATUS" | sort) <(echo "$POST_STATUS" | sort))
mapfile -t CHANGED < <(printf '%s\n' "${NEW_LINES[@]}" | cut -c4-)

for f in "${CHANGED[@]}"; do
  allowed=0
  for a in "${FILES[@]}"; do
    [ "$f" = "$a" ] && allowed=1 && break
  done
  if [ "$allowed" != 1 ]; then
    clog "ABORT -- sync-counts.sh touched an unexpected path outside the allow-list, refusing to commit anything this run: $f"
    calert "🔴 sync-counts-cron: sync-counts.sh тронул путь вне allow-list ($f) -- отказ прибора, ничего не закоммичено." "unexpected-path"
    exit 1
  fi
done

git commit -m "counts: sync ${TOOLS:-?} tools / ${PROV:-?} providers (sync-counts-cron $(date -u +%FT%H:%MZ))" -- "${CHANGED[@]}"
# Committed -- these changes are safe now (tracked in git history, not just clean working tree),
# so cleanup_orphaned_dirt must stop reverting anything on exit from here on. A push failure below
# still exits nonzero, but the commit itself stays (see its own comment) -- nothing left to revert.
trap - EXIT ERR INT TERM
# T-708: same 300s bound as the fetch above. A timed-out push here leaves the commit sitting
# local (never lost, never force-pushed) -- tomorrow's run re-fetches, sees HEAD ahead of
# origin/ci-staging (still an ancestor, so the divergence guard above does not ABORT it), and the
# next successful push carries it along.
timeout 300 git push origin HEAD:ci-staging \
  || { clog "ABORT -- git push origin HEAD:ci-staging timed out or failed (300s bound); commit $(git rev-parse --short HEAD) stays local, will push next run"; calert "🔴 sync-counts-cron: git push упал/завис (300s) -- коммит остался локальным, попробует снова следующим запуском." "push-failed"; exit 1; }
# T-0467: the push succeeded (the || branch above exits) -- record the pushed SHA so promote_staging
# (T-0461 accepted-prefix) promotes this code-generated commit. Never reached on no-op or push failure.
counts_ledger_append "$(git rev-parse HEAD)" || clog "WARN -- could not write COUNTS ledger line for $(git rev-parse --short HEAD); promotion will wait"
clog "committed and pushed $(git rev-parse --short HEAD) (${#CHANGED[@]} file(s): ${CHANGED[*]})"
