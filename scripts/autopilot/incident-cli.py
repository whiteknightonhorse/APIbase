#!/usr/bin/env python3
"""incident-cli.py — AP-4 (I4): the ONLY write handle for agents/other
scripts. A fleet agent must never write incidents.* directly (M: "a fleet
agent oversteps its bounds"); it calls this. Future producers (AP-5's
limits alert, AP-7's email intake, AP-8's tool-status job, the mcp-protocol-
tester) also go through here rather than each re-implementing dedup/enum
validation — see autopilot_common.py for why (I4, "a wrapper over SQL with
enum validation").

Commands:
  incident-cli.py open --kind K --provider P [--tool-id T] --detected-by D
                        --evidence '<json>' [--tool-count N] [--revenue-pct F]
                        [--what "..."] [--system-did "..."]
      Idempotent: merges into the existing open incident with the same
      dedup_key instead of erroring (I3). Prints "opened <id>" or
      "merged <id>" and exits 0.

  incident-cli.py note --id ID --actor A --action ACT --result "..."
      Appends one {ts, actor, action, result} entry to attempts. This is
      "what was already tried" (I2) — a fleet agent working a REMEDIATION_QUEUED
      incident calls this to record progress.

  incident-cli.py resolve-request --id ID --actor A --result "..."
      Fleet agent's ONLY path toward closing an incident. Does NOT set
      RESOLVED — and, as of T-09 ruling-1, does NOT itself set VERIFYING
      either when the incident has a fleet_task_id: this call happens
      INSIDE the fleet task's own run, before taskloop.sh's knowledge-gate
      check has decided whether that same task lands in done/ or stuck/.
      Trusting this self-report to flip the state let a task that later
      died in stuck/ leave its incident stranded in VERIFYING forever
      (nothing ever re-checked it). So for a fleet-owned incident this only
      records the note; the transition to VERIFYING happens exclusively in
      advance_remediation_queued() once it sees the REAL outcome in done/.
      For an incident with no fleet_task_id (I4's manual path: a human
      resolved an OPEN or, as of T-0108, WAITING_HUMAN incident by hand)
      this remains the only way out of that state, so it still transitions
      straight to VERIFYING there. The engine closes VERIFYING after a
      green re-probe (I4: "Prune only after the consumer"). Refuses (exit
      1) if the incident isn't in a state a fleet agent could legitimately
      be finishing work on.
      T-0108 (2026-09-08): WAITING_HUMAN added because a HUMAN_KEY incident
      whose bridge_key_incident() already ran once (idempotent guard,
      autopilot_common.py) never gets a generic operator_file and is
      therefore permanently invisible to incident-engine.py's
      advance_waiting_human() human-done watcher (that gate is `route in
      OPERATOR_FILE_ROUTE_CLASSES or operator_file`, neither true here) —
      without this, such an incident (measured live: INC-fdac7d) had NO
      path out of WAITING_HUMAN at all, ever, even after the operator
      answered. Same manual "a human resolved it by hand" story as OPEN,
      reused rather than duplicated (LAW #ONE-PLACE).

  incident-cli.py wait --id ID --actor A --until <ISO-8601 UTC> --reason "..."
      T-0263 (REMEDIATION-MODEL-1005 ruling-1): the ONLY legitimate "waiting for
      the provider". From REMEDIATION_QUEUED or OPEN only; --until must be within
      [now+1h, now+72h] (else exit 1, no write). One UPDATE: next_recheck_at,
      attempts entry action="wait" result="until <ISO>: <reason>", state ->
      VERIFYING. advance_verifying() then leaves the incident alone until the
      deadline; after it, OK -> RESOLVED, FAIL -> one auto-extension of 24h
      (total of 2 `wait` entries), then STUCK.
      T-0734: also accepted from VERIFYING as a repeat verdict, iff fleet_task_id is
      set and the incident has fewer than WAIT_MAX_NOTES (2) action="wait" entries
      (an earlier attempt or the engine already put it there): re-stamps
      next_recheck_at, note "wait re-issued (attempt repeat): until <ISO>: <reason>".
      At or above the ceiling it refuses ("wait ceiling reached; the engine's
      re-probe decides"), so a wait cannot be extended forever.

  Every --id (and `show ID`, close --superseded-by) also accepts INC-<hex6+> or a
  bare <hex6+> prefix (T-0734): a unique prefix resolves, unknown or ambiguous
  refuses with exit 1.

  incident-cli.py propose-fix --id ID --actor A --cause "..." --repro "<cmd>" --paths P[,P]
                              --fix "..." --proof <abs path>
      T-0265 (REMEDIATION-MODEL-1005 ruling-1): phase A's (haiku) only way to ask for code work.
      From REMEDIATION_QUEUED only. Every --paths entry must lie under REMEDIATION_PATH_ALLOWLIST
      (== REVIEW_TIER_ALLOWLIST, read from taskloop's config at call time), else rc=1 "path
      outside remediation allowlist, open BLOCKED instead". Writes ONE note action="propose-fix"
      result=JSON {cause, repro, paths, fix, proof}; state unchanged. incident-engine's
      advance_remediation_queued() files the single phase-B (sonnet) task from the LAST such note
      once the phase-A task lands in done/. No propose-fix (wait / BLOCKED) -> no phase B.

  incident-cli.py list [--state S] [--severity S] [--provider P]
      Read-only, tab-separated.

  incident-cli.py show ID
      Read-only, full incident as JSON (unlike `list`'s summary row, this
      includes the full `attempts` array). T-11: build_operator_file /
      build_remediation_task_body / build_human_followup_task_body now embed
      only the last 20 attempts (autopilot_common._attempts_md) and point
      here for the rest — this command is what makes that pointer real.

  incident-cli.py reopen --id ID --actor A --result "..."
      T-11: hands a STUCK incident back to AP-6's route_auto_incidents() by
      setting state=OPEN and clearing fleet_task_id (that function's own
      WHERE clause is `state = 'OPEN' AND fleet_task_id IS NULL` — nothing
      else in this file produces that pair; `resolve-request` both refuses
      STUCK outright and, on its no-fleet_task_id path, lands on VERIFYING,
      not OPEN). Added because none of the pre-existing verbs did this and
      I4 makes this file the ONLY write handle — no caller may UPDATE
      incidents.* directly, including to annul a poisoned fleet task's own
      incident. Refuses (exit 1) outside STUCK: reopening a live incident
      out from under whatever state machine already owns it is not this
      command's job.

  incident-cli.py retire --id ID --actor A --reason "..."
      T-0152a (ruling-1 on 0152-gdelt-deprecation-assess-and-plan, Answer 2):
      the only path that moves an incident to RESOLVED from ANY non-RESOLVED
      state, including STUCK — deliberately wider than `resolve-request`
      (OPEN/REMEDIATION_QUEUED/WAITING_HUMAN only), because the whole point
      is closing STUCK incidents belonging to a provider that will never
      probe green again on its own. Guarded: refuses (exit 1, no write at
      all) unless provider-limits.json marks the incident's provider
      `retired` — without that guard this would be a general, ungated STUCK
      escape hatch for ANY incident, which is exactly the hole I3/I4 exist to
      close. Records a `retire` attempts entry (via note_incident) before
      transitioning, same order as resolve-request. Does not introduce a new
      `incidents_state_check` value — "closed because the provider was
      retired" lives entirely in RESOLVED + the attempts text.

  incident-cli.py close --id ID --actor A --reason "..."
                        (--superseded-by INCIDENT_ID | --provider-healthy | --human-decided
                         | --no-probe-source)
      T-0235 (ruling HUMAN-CLOSE-STUCK-0929, "Task 0234 spec"): the operator's
      exit for a STUCK incident that is neither worth reopening nor tied to a
      retired provider. Exists because the runbook's old "resolve-request"
      exit for STUCK never existed in code (resolve-request refuses STUCK
      since T-11). STUCK-only; refuses (exit 1, no write at all) unless the
      code itself verifies exactly one ground against the engine's own tables:
        --superseded-by ID   ID exists, is a different incident of the SAME
                             provider, and is live (OPEN/REMEDIATION_QUEUED/
                             WAITING_HUMAN/VERIFYING) -- a STUCK/RESOLVED target
                             cannot launder a live one.
        --provider-healthy   provider_status is HEALTHY, last_probe_result OK
                             and last_probe_at is newer than the ts of the
                             newest incident-engine fleet-stuck/verify-failed
                             attempts entry (no such entry = NOINFO = refuse).
                             T-1171: a self-reported source (email-intake) with no provider_status
                             row holds it by an OK run record dated after that entry's UTC day.
        --no-probe-source    T-1171: the source has no provider_status row, no provider-limits.json
                             entry, no run record, and no fleet task in queue/ or active/.
        --human-decided     T-0709 (TESTER-REDS-1104 ruling-2 c): the operator's answer
                             to a kind whose answer IS the resolution (the engine's
                             _HUMAN_DECISION_KINDS) is already recorded as an
                             operator/human-done attempts entry, yet the incident is
                             STUCK (a fleet task was filed from that answer before
                             T-0709 and could only BLOCK). Refuses unless the kind is
                             in that set, the human-done entry exists, and the incident's
                             fleet task is neither in queue/ nor active/. The close
                             note quotes the entry's ts: "operator decision recorded
                             <ts>: <reason>".
      Records `close` (and, for superseded-by, `absorbs` on the target) notes
      before transitioning to RESOLVED, same order as retire. Operator/
      dispatcher tool: fleet executors are not pointed at it.

  incident-cli.py hold --provider P --actor A --reason "..."
  incident-cli.py release --provider P --actor A
      T-0998 (APIBASE-KEYS-1201 ruling-1): hold takes every tool of provider P off sale
      (tools.status='unavailable', status_source='manual' -- the manual LAW sync_tool_status
      never overwrites); release hands them back to the engine (status_source='autopilot').
      release never sells by itself: sync_tool_status promotes the rows on its next tick from
      the measured provider_status (price-floor guard included). Not `retired`; not provider_status.

  incident-cli.py --selftest
      Pure-logic checks (enum validation, dedup_key shape, SQL-literal
      escaping, and — T-0152a — the `retire` guard exercised in-process
      against fake incident/DB functions). No DB needed — see
      incident-engine.py --selftest-db for the 3-world lifecycle test that
      DOES need a (disposable) Postgres.
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import autopilot_common as ap  # noqa: E402


def cmd_open(a):
    try:
        evidence = json.loads(a.evidence) if a.evidence else {}
    except json.JSONDecodeError as e:
        print(f"--evidence must be valid JSON: {e}", file=sys.stderr)
        return 2
    ok, missing = ap.schema_present()
    if not ok:
        print(f"NOINFO: autopilot schema not deployed yet (missing: {missing})", file=sys.stderr)
        return 3
    try:
        incident_id, created = ap.open_or_merge_incident(
            kind=a.kind, provider=a.provider, evidence=evidence, detected_by=a.detected_by,
            tool_id=a.tool_id, tool_count=a.tool_count, revenue_pct=a.revenue_pct,
            what=a.what, system_did=a.system_did, docs_url=a.docs_url,
            actor=a.actor or "incident-cli",
        )
    except AssertionError as e:
        print(f"invalid input: {e}", file=sys.stderr)
        return 2
    except RuntimeError as e:
        print(f"DB write failed: {e}", file=sys.stderr)
        return 1
    print(f"{'opened' if created else 'merged'} {incident_id}")
    return 0


def cmd_note(a):
    try:
        ap.note_incident(a.id, a.actor, a.action, a.result)
    except RuntimeError as e:
        print(f"DB write failed: {e}", file=sys.stderr)
        return 1
    print(f"noted {a.id}")
    return 0


def cmd_resolve_request(a):
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    # I4: a fleet agent may request verification from REMEDIATION_QUEUED (the
    # normal "I did the fix" case) or from OPEN (an AUTO-classified incident
    # someone worked by hand before AP-6 existed — still a legitimate path,
    # not a state a fleet agent can invent its way INTO, only finish FROM).
    # T-0108 (2026-09-08): also from WAITING_HUMAN — see this file's module
    # docstring for why (INC-fdac7d had no other way out).
    if inc["state"] not in ("REMEDIATION_QUEUED", "OPEN", "WAITING_HUMAN"):
        print(f"refusing: incident {a.id} is in state {inc['state']}, not something "
              f"a fleet agent's resolve-request can act on", file=sys.stderr)
        return 1
    ap.note_incident(a.id, a.actor, "resolve-request", a.result)
    if inc["fleet_task_id"]:
        # T-09 ruling-1: this call runs INSIDE the fleet task, before
        # taskloop.sh's own knowledge-gate check has run -- the task can
        # still die into stuck/ after this returns, self-reporting "done"
        # that never actually completed. The only place allowed to move a
        # fleet-owned incident into VERIFYING is advance_remediation_queued(),
        # reading the REAL outcome (done/ vs stuck/) taskloop.sh produces.
        print(f"{a.id}: note recorded, state unchanged ({inc['state']}) — "
              f"engine will transition once it sees this fleet task's real outcome in done/")
        return 0
    # No fleet_task_id: I4's manual path (a human resolved an OPEN incident
    # by hand before AP-6 existed, or — T-0108 — a WAITING_HUMAN incident a
    # normal automated route can never pick back up) -- nothing else watches
    # this incident, so resolve-request is the only way it ever leaves
    # that state.
    ap.transition_state(a.id, "VERIFYING")
    print(f"{a.id} -> VERIFYING (engine will confirm on next tick's re-probe)")
    return 0


def cmd_retire(a):
    """T-0152a: RESOLVE an incident because its provider was retired, from
    ANY non-RESOLVED state (including STUCK — see module docstring). Guard
    lives in the middle `if`: refuses unless provider-limits.json marks
    `inc["provider"]` retired, using the SAME cached loader
    (`ap._provider_limits()`) incident-engine.py's detect skip and
    connected_db.py's other provider-limits.json readers already use — no
    second loader to keep in sync (autopilot_common.py's own module
    docstring: this file is safe to read directly, tracked, not a secret)."""
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    if inc["state"] == "RESOLVED":
        print(f"refusing: incident {a.id} is already RESOLVED", file=sys.stderr)
        return 1
    if not ap._provider_limits().get(inc["provider"], {}).get("retired"):
        print(
            f"refusing: provider {inc['provider']!r} is not marked `retired` in "
            f"provider-limits.json — retire only closes incidents for a provider the "
            f"operator has actually retired, never a general STUCK escape hatch",
            file=sys.stderr,
        )
        return 1
    ap.note_incident(a.id, a.actor, "retire", a.reason)
    ap.transition_state(a.id, "RESOLVED", extra_set=", next_recheck_at = NULL")
    print(f"{a.id} -> RESOLVED (provider {inc['provider']} retired)")
    return 0


WAIT_MIN = timedelta(hours=1)
WAIT_MAX = timedelta(hours=72)
WAIT_FROM_STATES = ("REMEDIATION_QUEUED", "OPEN")
# T-0734: duplicate of incident-engine.py's WAIT_MAX_NOTES; --selftest asserts equality.
WAIT_MAX_NOTES = 2

# T-0265: sha256 of the API_CHANGED task body (fix.md bullets pinned, filename-derived id masked) as
# generated BEFORE the two-phase split -- single-phase kinds must stay byte-identical. Re-pinned by
# ENGLISH-ONLY-B (language-only change of the body text, same structure).
# T-0644: re-pinned; the pin was already stale at HEAD (body text moved with T-0515/T-0585), this card does not change the API_CHANGED body.
# T-1288: re-pinned for the DOCS header line and the `DOCS: none` boundary bullet, nothing else.
API_CHANGED_BODY_SHA256 = "69496398f79206853b3cda5bfb10976e2ce979b357382ee3c5f342732efaefd2"


def parse_wait_until(raw, now=None):
    """Returns (utc_datetime, None) or (None, error_text). Pure: the 1h/72h
    window and the UTC requirement live here so --selftest can hit them."""
    now = now or datetime.now(timezone.utc)
    try:
        s = raw.strip()
        dt = datetime.fromisoformat(s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s)
    except (ValueError, AttributeError):
        return None, f"--until {raw!r} is not an ISO-8601 timestamp (e.g. 2026-10-07T12:00:00Z)"
    if dt.tzinfo is None:
        return None, f"--until {raw!r} has no timezone; give UTC explicitly (trailing Z or +00:00)"
    dt = dt.astimezone(timezone.utc)
    if dt < now + WAIT_MIN:
        return None, f"--until {raw} is sooner than now+1h ({(now + WAIT_MIN).strftime('%Y-%m-%dT%H:%M:%SZ')}): a wait is 1-72h"
    if dt > now + WAIT_MAX:
        return None, f"--until {raw} is later than now+72h ({(now + WAIT_MAX).strftime('%Y-%m-%dT%H:%M:%SZ')}): a wait is 1-72h"
    return dt, None


def _wait_count(inc):
    return sum(1 for e in inc.get("attempts") or [] if e.get("action") == "wait")


def cmd_wait(a):
    """T-0263: see module docstring. Every refusal returns 1 with zero writes."""
    until, err = parse_wait_until(a.until)
    if err:
        return _refuse(err)
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    from_states = WAIT_FROM_STATES
    reissue = False
    if inc["state"] == "VERIFYING":
        # T-0734 (FLEET-DEBTS-1109 ruling-1 s10): a fleet card's earlier attempt (or the engine) may already have
        # put the incident in VERIFYING; `wait` there re-stamps the deadline, bounded by the engine's ceiling.
        if not inc.get("fleet_task_id"):
            return _refuse(f"incident {a.id} is in state VERIFYING without a fleet task; wait is only allowed from "
                           f"{'/'.join(WAIT_FROM_STATES)}")
        if _wait_count(inc) >= WAIT_MAX_NOTES:
            return _refuse(f"incident {a.id} is in state VERIFYING; wait is only allowed from "
                           f"{'/'.join(WAIT_FROM_STATES)}; wait ceiling reached; the engine's re-probe decides")
        from_states, reissue = ("VERIFYING",), True
    elif inc["state"] not in WAIT_FROM_STATES:
        return _refuse(f"incident {a.id} is in state {inc['state']}; wait is only allowed from "
                       f"{'/'.join(WAIT_FROM_STATES)}")
    until_iso = until.strftime("%Y-%m-%dT%H:%M:%SZ")
    note = f"until {until_iso}: {a.reason}"
    if reissue:
        note = f"wait re-issued (attempt repeat): {note}"
    try:
        done = ap.wait_incident(a.id, a.actor, until_iso, note, from_states)
    except RuntimeError as e:
        print(f"DB write failed: {e}", file=sys.stderr)
        return 1
    if not done:
        return _refuse(f"incident {a.id} changed state concurrently; nothing written")
    print(f"{a.id} -> VERIFYING, waiting until {until_iso} (engine will not touch it before then)")
    return 0


def cmd_propose_fix(a):
    """T-0265: phase A's evidence-backed proposal. Validates --paths against the remediation
    allowlist (REVIEW_TIER_ALLOWLIST read from taskloop's own config, never restated here), then
    ONE note action="propose-fix". State is NOT changed. Every refusal returns 1 with zero writes."""
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    if inc["state"] != "REMEDIATION_QUEUED":
        return _refuse(f"incident {a.id} is in state {inc['state']}; propose-fix is only allowed "
                       f"from REMEDIATION_QUEUED")
    paths = [x.strip() for x in a.paths.split(",") if x.strip()]
    if not paths:
        return _refuse("--paths is empty")
    allowlist = ap.remediation_path_allowlist()
    for pth in paths:
        if ap.path_outside_allowlist(pth, allowlist):
            return _refuse(f"path outside remediation allowlist, open BLOCKED instead: {pth}")
    for name in ("cause", "repro", "fix"):
        if not getattr(a, name).strip():
            return _refuse(f"--{name} is empty")
    if not os.path.isabs(a.proof):
        return _refuse("--proof must be an absolute path")
    result = json.dumps({"cause": a.cause, "repro": a.repro, "paths": paths, "fix": a.fix,
                         "proof": a.proof}, ensure_ascii=False)
    try:
        ap.note_incident(a.id, a.actor, "propose-fix", result)
    except RuntimeError as e:
        print(f"DB write failed: {e}", file=sys.stderr)
        return 1
    print(f"proposed fix noted for {a.id} (state unchanged; engine files phase B after this task lands in done/)")
    return 0


_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_SHORT_RE = re.compile(r"^(?:INC-)?([0-9a-f]{6,32})$", re.I)


def resolve_incident_id(raw, lookup=None):
    """T-0734: full uuid as is; `INC-<hex6+>` or bare `<hex6+>` -> unique prefix of incidents.incident_id.
    Returns (uuid, None) or (None, error_text). `lookup(prefix) -> [uuid, ...]` is injectable for --selftest."""
    if not isinstance(raw, str):
        return None, "no such incident: (not a string)"
    raw = raw.strip()
    if _UUID_RE.match(raw):
        return raw.lower(), None
    m = _SHORT_RE.match(raw)
    if not m:
        return None, f"no such incident: {raw}"
    prefix = m.group(1).lower()
    if lookup is None:
        def lookup(pfx):
            out, rc = ap.psql(f"SELECT incident_id FROM incidents WHERE "
                              f"replace(incident_id::text, '-', '') LIKE {ap.sql_literal(pfx + '%')} "
                              f"ORDER BY created_at DESC LIMIT 20")
            return [x for x in out.splitlines() if x] if rc == 0 and out else []
    hits = lookup(prefix)
    if not hits:
        return None, f"no such incident: {raw}"
    if len(hits) > 1:
        return None, f"ambiguous incident id {raw}: matches {', '.join(hits)}; give more hex digits or the full uuid"
    return hits[0], None


LIVE_TARGET_STATES = ("OPEN", "REMEDIATION_QUEUED", "WAITING_HUMAN", "VERIFYING")


def _refuse(msg):
    print(f"refusing: {msg}", file=sys.stderr)
    return 1


# T-0709: duplicate of incident-engine.py's _HUMAN_DECISION_KINDS; --selftest asserts equality.
HUMAN_DECISION_KINDS = frozenset({"MODERATION_FLAG", "DISPUTE_UNANSWERED", "REFUND_OVERDUE"})


def _close_human_decided(a, inc):
    """T-0709: STUCK is already checked by the caller. Every refusal returns 1 before any write."""
    if inc["kind"] not in HUMAN_DECISION_KINDS:
        return _refuse(f"kind {inc['kind']} is not a human-decision kind "
                       f"({'/'.join(sorted(HUMAN_DECISION_KINDS))})")
    done = [e for e in inc["attempts"] if e.get("actor") == "operator" and e.get("action") == "human-done"]
    if not done:
        return _refuse(f"incident {a.id} has no operator human-done attempts entry (no recorded answer)")
    loc = ap.fleet_task_location(inc.get("fleet_task_id"))
    if loc in ("queue", "active"):
        return _refuse(f"fleet task {inc.get('fleet_task_id')} is still in {loc}/ and owns the incident")
    ts = done[-1].get("ts")
    ap.note_incident(a.id, a.actor, "close", f"operator decision recorded {ts}: {a.reason}")
    ap.transition_state(a.id, "RESOLVED")
    print(f"{a.id} -> RESOLVED (operator decision of {ts})")
    return 0


def _close_self_reported(a, inc, anchor):
    """T-1171: --provider-healthy for a source that is never probed. The run record is per UTC
    day, so only a day strictly after the anchor's proves a run after STUCK."""
    provider = inc["provider"]
    ok_date = ap.self_reported_ok(provider)
    if not ok_date:
        return _refuse(f"source {provider!r} not verified healthy: its run record has no newest OK entry")
    anchor_date = datetime.fromisoformat(anchor).astimezone(timezone.utc).strftime("%Y-%m-%d")
    if ok_date <= anchor_date:
        return _refuse(f"source {provider!r} not verified healthy: OK date {ok_date} is not after "
                       f"STUCK anchor {anchor}")
    ap.note_incident(a.id, a.actor, "close",
                     f"source self-report OK {ok_date} after STUCK at {anchor}: {a.reason}")
    ap.transition_state(a.id, "RESOLVED")
    print(f"{a.id} -> RESOLVED (source {provider} self-report OK {ok_date})")
    return 0


def _close_no_probe_source(a, inc):
    """T-1171: STUCK is already checked by the caller. Every refusal returns 1 before any write."""
    provider = inc["provider"]
    out, rc = ap.psql(f"SELECT 1 FROM provider_status WHERE provider = {ap.sql_literal(provider)}")
    if rc != 0:
        return _refuse(f"provider_status query failed: {out}")
    if out:
        return _refuse(f"{provider!r} has a provider_status row; use --provider-healthy")
    limits = ap._provider_limits()
    if not limits:  # unreadable file reads as {}: absence would prove nothing
        return _refuse("provider-limits.json is unreadable or empty")
    if provider in limits:
        return _refuse(f"{provider!r} is a provider in provider-limits.json")
    if provider in ap.SELF_REPORTED_SOURCES:
        return _refuse(f"{provider!r} reports its own runs; use --provider-healthy")
    loc = ap.fleet_task_location(inc.get("fleet_task_id"))
    if loc in ("queue", "active"):
        return _refuse(f"fleet task {inc.get('fleet_task_id')} is still in {loc}/ and owns the incident")
    ap.note_incident(a.id, a.actor, "close", f"no probe exists for source {provider}: {a.reason}")
    ap.transition_state(a.id, "RESOLVED")
    print(f"{a.id} -> RESOLVED (no probe exists for source {provider})")
    return 0


def cmd_close(a):
    """T-0235: RESOLVE a STUCK incident on a code-verified ground (see module
    docstring). Every refusal returns 1 before any note/transition is written."""
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    if inc["state"] != "STUCK":
        return _refuse(f"incident {a.id} is in state {inc['state']}, not STUCK -- close only "
                       f"closes a STUCK incident on a verified ground")
    if a.superseded_by:
        if a.superseded_by == a.id:
            return _refuse("--superseded-by names the incident itself")
        tgt = ap.get_incident(a.superseded_by)
        if tgt is None:
            return _refuse(f"superseding incident {a.superseded_by} does not exist")
        if tgt["incident_id"] == inc["incident_id"]:
            return _refuse("--superseded-by resolves to the incident itself")
        if tgt["provider"] != inc["provider"]:
            return _refuse(f"superseding incident is provider {tgt['provider']!r}, "
                           f"not {inc['provider']!r}")
        if tgt["state"] not in LIVE_TARGET_STATES:
            return _refuse(f"superseding incident {a.superseded_by} is {tgt['state']}, not live "
                           f"({'/'.join(LIVE_TARGET_STATES)})")
        ap.note_incident(a.id, a.actor, "close",
                         f"superseded by {tgt['incident_id']} ({tgt['kind']}/{tgt['state']}): {a.reason}")
        ap.note_incident(tgt["incident_id"], a.actor, "absorbs",
                         f"INC-{inc['incident_id'][:6]} ({inc['kind']}) closed as superseded: {a.reason}")
        ap.transition_state(a.id, "RESOLVED")
        print(f"{a.id} -> RESOLVED (superseded by {tgt['incident_id']})")
        return 0

    if getattr(a, "human_decided", False):
        return _close_human_decided(a, inc)

    if getattr(a, "no_probe_source", False):
        return _close_no_probe_source(a, inc)

    anchor = None
    for e in reversed(inc["attempts"]):
        if e.get("actor") == "incident-engine" and e.get("action") in ("fleet-stuck", "verify-failed"):
            anchor = e.get("ts")
            break
    if not anchor:
        return _refuse(f"incident {a.id} has no incident-engine fleet-stuck/verify-failed "
                       f"attempts entry to anchor on (NOINFO is not evidence)")
    out, rc = ap.psql(
        f"SELECT state, COALESCE(last_probe_result, ''), COALESCE(last_probe_at::text, ''), "
        f"COALESCE(last_probe_at > {ap.sql_literal(anchor)}::timestamptz, false) "
        f"FROM provider_status WHERE provider = {ap.sql_literal(inc['provider'])}"
    )
    if rc != 0:
        return _refuse(f"provider_status query failed: {out}")
    if not out:
        if inc["provider"] in ap.SELF_REPORTED_SOURCES:
            return _close_self_reported(a, inc, anchor)
        return _refuse(f"no provider_status row for {inc['provider']!r}")
    state, result, probe_at, newer = (out.split(ap.SEP) + ["", "", "", ""])[:4]
    failed = []
    if state != "HEALTHY":
        failed.append(f"state is {state}, not HEALTHY")
    if result != "OK":
        failed.append(f"last_probe_result is {result or 'NULL'}, not OK")
    if newer not in ("t", "true", "True"):
        failed.append(f"last_probe_at {probe_at or 'NULL'} is not after STUCK anchor {anchor}")
    if failed:
        return _refuse(f"provider {inc['provider']!r} not verified healthy: " + "; ".join(failed))
    ap.note_incident(a.id, a.actor, "close",
                     f"provider HEALTHY, probe {probe_at} after STUCK at {anchor}: {a.reason}")
    ap.transition_state(a.id, "RESOLVED")
    print(f"{a.id} -> RESOLVED (provider {inc['provider']} HEALTHY, probe after STUCK)")
    return 0


def cmd_list(a):
    where = []
    if a.state:
        where.append(f"state = {ap.sql_literal(a.state)}")
    if a.severity:
        where.append(f"severity = {ap.sql_literal(a.severity)}")
    if a.provider:
        where.append(f"provider = {ap.sql_literal(a.provider)}")
    clause = f"WHERE {' AND '.join(where)}" if where else ""
    out, rc = ap.psql(
        f"SELECT incident_id, kind, severity, state, provider, created_at "
        f"FROM incidents {clause} ORDER BY created_at DESC LIMIT 200"
    )
    if rc != 0:
        print(f"query failed: {out}", file=sys.stderr)
        return 1
    if not out:
        print("(no incidents match)")
        return 0
    for line in out.splitlines():
        print(line.replace(ap.SEP, "\t"))
    return 0


def cmd_show(a):
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    print(json.dumps(inc, ensure_ascii=False, indent=2))
    return 0


def cmd_reopen(a):
    inc = ap.get_incident(a.id)
    if inc is None:
        print(f"no such incident: {a.id}", file=sys.stderr)
        return 1
    if inc["state"] != "STUCK":
        print(f"refusing: incident {a.id} is in state {inc['state']}, not STUCK — reopen only "
              f"hands a STUCK incident back to AP-6's route_auto_incidents()", file=sys.stderr)
        return 1
    ap.note_incident(a.id, a.actor, "reopen", a.result)
    ap.transition_state(a.id, "OPEN", extra_set=", fleet_task_id = NULL")
    print(f"{a.id} -> OPEN, fleet_task_id cleared — AP-6 will file a fresh fleet task next tick")
    return 0


HOLD_PREFIX = "operator hold "
HOLD_REASON_MAX = 160


def hold_statement(provider, reason, date):
    """T-0998 (pure, no I/O): the one UPDATE that puts a provider's tools on operator hold.
    Same WHERE shape as incident-engine.py retired_tools_statements(): rows already
    unavailable with a manual/NULL source are left alone (audit trail, idempotent)."""
    text = f"{HOLD_PREFIX}{date}: {reason}"
    return (
        "UPDATE tools SET status='unavailable', status_source='manual', "
        f"status_changed_at=now(), status_reason={ap.sql_literal(text)} "
        f"WHERE provider={ap.sql_literal(provider)} "
        "AND (status <> 'unavailable' OR status_source IN ('autopilot','seed')) "
        "RETURNING tool_id"
    )


def release_statements(provider, actor, date):
    """T-0998 (pure, no I/O): [held-rows UPDATE, provider_status UPDATE], in this order.
    Only rows whose reason is an unreleased operator hold are touched (a `retired` row, or
    any other manual row, stays as it is). Status stays 'unavailable'; sync_tool_status
    promotes it from provider_status."""
    text = f"{HOLD_PREFIX}released {date} by {actor}"
    prov = ap.sql_literal(provider)
    return [
        "UPDATE tools SET status_source='autopilot', status_changed_at=now(), "
        f"status_reason={ap.sql_literal(text)} "
        f"WHERE provider={prov} AND status_source='manual' "
        f"AND status_reason LIKE {ap.sql_literal(HOLD_PREFIX + '%')} "
        f"AND status_reason NOT LIKE {ap.sql_literal(HOLD_PREFIX + 'released %')} "
        "RETURNING tool_id",
        "UPDATE provider_status SET deterministic_paused_until=NULL, next_probe_at=now(), "
        f"updated_at=now() WHERE provider={prov}",
    ]


def _ascii_text_error(name, value, max_len=None):
    if not isinstance(value, str) or not value.strip():
        return f"--{name} is empty"
    if max_len and len(value) > max_len:
        return f"--{name} is longer than {max_len} characters"
    if not (value.isascii() and value.isprintable()):
        return f"--{name} must be printable ASCII"
    return None


def _hold_common(a):
    """Shared refusals for hold/release; returns an error text or None."""
    for name in ("provider", "actor"):
        err = _ascii_text_error(name, getattr(a, name, None))
        if err:
            return err
    out, rc = ap.psql(f"SELECT count(*) FROM tools WHERE provider = {ap.sql_literal(a.provider)}")
    if rc != 0:
        return f"tools query failed: {out}"
    if not out or int(out) == 0:
        return f"provider {a.provider!r} has no tools rows"
    if ap._provider_limits().get(a.provider, {}).get("retired"):
        return (f"provider {a.provider!r} is marked `retired` in provider-limits.json; "
                f"hold/release is not for retired providers")
    return None


def _hold_note(provider, actor, action, text):
    """Best-effort journal into the provider's newest non-RESOLVED incident; never re-raises."""
    try:
        inc, rc = ap.psql(f"SELECT incident_id FROM incidents WHERE provider = {ap.sql_literal(provider)} "
                          f"AND state != 'RESOLVED' ORDER BY created_at DESC LIMIT 1")
        if rc == 0 and inc:
            ap.note_incident(inc, actor, action, text)
    except Exception as e:
        ap.notice(f"operator-hold: note_incident failed for {provider}: {e}")


def cmd_hold(a):
    """T-0998: see module docstring. Every refusal returns 1 with zero writes; a repeat run
    changes 0 rows and returns 0."""
    err = _ascii_text_error("reason", a.reason, HOLD_REASON_MAX) or _hold_common(a)
    if err:
        return _refuse(err)
    date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    out, rc = ap.psql(hold_statement(a.provider, a.reason, date))
    if rc != 0:
        print(f"DB write failed: {out}", file=sys.stderr)
        return 1
    ids = [x for x in out.splitlines() if x]
    for tid in ids:
        print(tid)
    if not ids:
        print(f"{a.provider}: already held, 0 rows changed")
        return 0
    ap.notice(f"operator-hold: {a.provider} -> unavailable ({len(ids)} tool(s)) by {a.actor}: {a.reason}")
    _hold_note(a.provider, a.actor, "operator-hold", f"{len(ids)} tool(s) -> unavailable (manual): {a.reason}")
    return 0


def cmd_release(a):
    """T-0998: see module docstring."""
    err = _hold_common(a)
    if err:
        return _refuse(err)
    date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    held_sql, probe_sql = release_statements(a.provider, a.actor, date)
    out, rc = ap.psql(held_sql)
    if rc != 0:
        print(f"DB write failed: {out}", file=sys.stderr)
        return 1
    ids = [x for x in out.splitlines() if x]
    if not ids:
        print(f"{a.provider}: nothing held", file=sys.stderr)
        return 1
    for tid in ids:
        print(tid)
    out2, rc2 = ap.psql(probe_sql)
    if rc2 != 0:
        print(f"WARNING: provider_status reset failed: {out2}", file=sys.stderr)
    ap.notice(f"operator-hold: {a.provider} released ({len(ids)} tool(s)) by {a.actor}")
    _hold_note(a.provider, a.actor, "operator-release",
               f"{len(ids)} tool(s) handed back to the engine (status_source=autopilot)")
    return 0


def selftest():
    # dedup_key shape
    assert ap.dedup_key("PROVIDER_DOWN", "openweathermap") == "PROVIDER_DOWN:openweathermap"
    assert ap.dedup_key("AUTH_FAILED", "x", "tool.y") == "AUTH_FAILED:x:tool.y"
    # T-0140 Ch-3 (2026-09-21, Fable ruling-1): the opus tier is wired for exactly the kinds the
    # ruling named — read-only diagnosis (PROVIDER_DOWN/DEGRADED_QUALITY) and narrow adapter/
    # probe-config edits (API_CHANGED/ENDPOINT_CHANGED) — and EMAIL_NOTICE stays on fable
    # unconditionally (untrusted inbound text that can claim a price/ToS change is money-and-
    # public-claims-shaped, never the cheap tier's job). Locks the routing.json values in code,
    # not just prose, so a future edit that silently reverts one kind fails THIS assertion.
    for _k in ("PROVIDER_DOWN", "API_CHANGED", "ENDPOINT_CHANGED", "DEGRADED_QUALITY"):
        assert ap.REVIEW_FOR_KIND[_k] == "opus", f"{_k} must route to the opus tier (T-0140 Ch-3)"
    assert ap.REVIEW_FOR_KIND["EMAIL_NOTICE"] == "opus", \
        "EMAIL_NOTICE routes to opus (T-0644, REVIEW-ROUTING-1102); fable is never a generated REVIEW"
    assert "fable" not in ap.REVIEW_FOR_KIND.values(), "no routing.json review may be fable (T-0644)"
    # build_remediation_task_body's own MAX_ATTEMPTS must give review=opus the SAME ceiling as
    # review=fable (ruling-1: "the REJECT cycle exists for this tier too") -- checked on the actual generated
    # task body, not just the formula, so a refactor that forgets the "opus" branch is caught.
    # T-1288: every render below takes a task number; keep it off the real taskloop sequence.
    import tempfile as _tf
    _seq_tmp = _tf.TemporaryDirectory()
    _orig_root, _orig_seq_file = ap.TASKLOOP_ROOT, ap.TASK_SEQ_FILE
    ap.TASKLOOP_ROOT = _seq_tmp.name
    ap.TASK_SEQ_FILE = os.path.join(_seq_tmp.name, "state", "autopilot-task-seq")
    _opus_incident = {
        "kind": "PROVIDER_DOWN", "provider": "__t0140_selftest_provider__", "severity": "SEV3",
        "incident_id": "00000000-0000-0000-0000-00000000t140", "evidence": {}, "attempts": [],
    }
    _fname, _content = ap.build_remediation_task_body(_opus_incident)
    assert "REVIEW: opus" in _content, "PROVIDER_DOWN task body must carry REVIEW: opus"
    # T-0265: PROVIDER_DOWN is now a phase-A (haiku, measure-only) task: MAX_ATTEMPTS 2, REVIEW as routed.
    assert "MAX_ATTEMPTS: 2" in _content and "MODEL: haiku" in _content, "phase A: haiku, 2 attempts (T-0265)"
    assert "ALLOWED:" not in _content, "phase A body must carry no fix.md ALLOWED bullets (T-0265)"
    assert "propose-fix" in _content and "incident-cli.py wait" in _content and "VERDICT: BLOCKED" in _content
    assert "\u0447\u0438\u043d\u0438\u0442\u044c" not in _content and "\u043f\u0440\u0435\u0434\u043b\u043e\u0436\u0438\u0442\u044c \u0444\u0438\u043a\u0441" not in _content  # legacy Russian "fix" / "propose a fix" phrases must be absent
    for _pa in sorted(ap.PHASE_A_KINDS):
        _pf, _pc = ap.build_remediation_task_body(dict(_opus_incident, kind=_pa))
        assert "ALLOWED:" not in _pc and "propose-fix" in _pc and "MAX_ATTEMPTS: 2" in _pc and "MODEL: haiku" in _pc, _pa
        assert _pf[:1].isdigit() and "-autopilot-remediation-" in _pf, _pf
    # review=opus ceiling (T-0140 Ch-3) is now checked on a single-phase opus kind.
    _api_incident = dict(_opus_incident, kind="API_CHANGED")
    _fname_api, _content_api = ap.build_remediation_task_body(_api_incident)
    assert "REVIEW: opus" in _content_api
    assert "MAX_ATTEMPTS: 4" in _content_api, "review=opus must get the same MAX_ATTEMPTS: 4 ceiling as review=fable (T-0140 Ch-3)"
    # T-0265 snapshot: single-phase kinds are byte-identical to before (fix.md text pinned, filename-derived id masked).
    import hashlib as _hl
    import argparse as _argparse
    _orig_fb = ap._fix_boundaries
    ap._fix_boundaries = lambda: "- ALLOWED: x\n- FORBIDDEN: y"
    try:
        _fn_s, _c_s = ap.build_remediation_task_body(dict(_api_incident, provider="__t0265_snapshot__",
                          incident_id="00000000-0000-0000-0000-00000000t265", evidence={"probe": "401"}))
    finally:
        ap._fix_boundaries = _orig_fb
    _c_s = _c_s.replace(_fn_s[:-3], "<TID>")
    assert _hl.sha256(_c_s.encode()).hexdigest() == API_CHANGED_BODY_SHA256, \
        "API_CHANGED task body changed (T-0265 must leave single-phase kinds untouched)"
    # propose-fix allowlist (path outside -> rc=1, zero writes). Allowlist is read from a fixture file.
    with _tf.TemporaryDirectory() as _d:
        _cfgp = os.path.join(_d, "config.env")
        open(_cfgp, "w").write("X=1\nREVIEW_TIER_ALLOWLIST=src/adapters/,tests/unit/adapters/,src/config/provider-limits.json\n")
        _al = ap.remediation_path_allowlist(_cfgp)
        assert _al == ["src/adapters/", "tests/unit/adapters/", "src/config/provider-limits.json"], _al
        assert ap.remediation_path_allowlist(os.path.join(_d, "missing")) == [], "fail closed"
        for _ok in ("src/adapters/foo/x.ts", "src/config/provider-limits.json"):
            assert not ap.path_outside_allowlist(_ok, _al), _ok
        for _bad in ("docker-compose.yml", ".env", "src/adapters/../../.env", "/src/adapters/x", "../src/adapters/x", "", "src/other/x.ts"):
            assert ap.path_outside_allowlist(_bad, _al), _bad
    _pf_calls = []
    _orig_gi, _orig_ni, _orig_al = ap.get_incident, ap.note_incident, ap.remediation_path_allowlist
    try:
        ap.get_incident = lambda iid: {"incident_id": iid, "state": "REMEDIATION_QUEUED"}
        ap.note_incident = lambda *args: _pf_calls.append(args)
        ap.remediation_path_allowlist = lambda *a, **k: ["src/adapters/", "tests/unit/adapters/", "src/config/provider-limits.json"]
        def _pf(paths, proof="/tmp/proof.txt"):
            return cmd_propose_fix(_argparse.Namespace(id="pf", actor="fleet", cause="c", repro="curl -si x",
                                                       paths=paths, fix="f", proof=proof))
        assert _pf("docker-compose.yml") == 1 and _pf_calls == [], "path outside allowlist must refuse with no write"
        assert _pf("src/adapters/a.ts,.env") == 1 and _pf_calls == [], "one bad path among good ones refuses all"
        assert _pf("src/adapters/a.ts", proof="rel/proof") == 1 and _pf_calls == [], "proof must be absolute"
        assert _pf("src/adapters/a.ts,tests/unit/adapters/a.test.ts") == 0 and len(_pf_calls) == 1
        _args = _pf_calls[0]
        assert _args[2] == "propose-fix" and json.loads(_args[3])["paths"] == ["src/adapters/a.ts", "tests/unit/adapters/a.test.ts"]
        assert set(json.loads(_args[3])) == {"cause", "repro", "paths", "fix", "proof"}
    finally:
        ap.get_incident, ap.note_incident, ap.remediation_path_allowlist = _orig_gi, _orig_ni, _orig_al
    # phase B body: data in a fence, reproduce-first demand, ALLOWED bullets, sonnet, 4 attempts.
    _bf, _bc = ap.build_phase_b_task_body(_opus_incident, {"cause": "c ```x", "repro": "curl -si u", "paths": ["src/adapters/a.ts"],
                                                           "fix": "f", "proof": "/tmp/p"})
    assert "-autopilot-fix-PROVIDER_DOWN-" in _bf and _bf[:1].isdigit()
    assert "MODEL: sonnet" in _bc and "MAX_ATTEMPTS: 4" in _bc and "REVIEW: opus" in _bc and "ALLOWED:" in _bc
    assert "cause not reproduced" in _bc and "````json" in _bc, "reproduce-first demand + longer fence for embedded backticks"
    _email_incident = dict(_opus_incident, kind="EMAIL_NOTICE")
    _fname2, _content2 = ap.build_remediation_task_body(_email_incident)
    assert "REVIEW: opus" in _content2, "EMAIL_NOTICE task body must carry REVIEW: opus"
    assert "MAX_ATTEMPTS: 4" in _content2

    # T-1288: every non-haiku card carries a DOCS line that the real taskloop gate accepts.
    import subprocess as _sp
    _cards = {k: ap.build_remediation_task_body(dict(_opus_incident, kind=k))[1] for k in sorted(ap.FLEET_TASK_KINDS)}
    _human = next(k for k, v in sorted(ap.ROUTE_CLASS.items()) if v == "HUMAN_GENERIC")
    _all_cards = dict(_cards, phase_b=_bc,
                      followup=ap.build_human_followup_task_body(dict(_opus_incident, kind=_human), "x")[1])
    for _name, _card in _all_cards.items():
        _lines = _card.split("\n")
        if "MODEL: haiku" in _lines:
            continue
        _head = _lines[:next(i for i, ln in enumerate(_lines) if ln.startswith("# "))]
        _docs = [i for i, ln in enumerate(_head) if ln.startswith("DOCS: ")]
        assert len(_docs) == 1 and _head[_docs[0]].startswith("DOCS: none - ") \
            and _head[_docs[0] - 1].startswith("MAX_ATTEMPTS: "), f"D2: {_name} header {_head}"
    assert ap.DOCS_LINE_MEASURE in _cards["EMAIL_NOTICE"].split("\n"), "D3: EMAIL_NOTICE"
    assert ap.DOCS_LINE_FIX in _cards["API_CHANGED"].split("\n"), "D3: API_CHANGED"
    _gate = os.path.expanduser("~/taskloop/lib/docs-law.sh")
    if os.path.isfile(_gate):
        for _name, _card in _all_cards.items():
            _path = os.path.join(_seq_tmp.name, f"{_name}.md")
            with open(_path, "w", encoding="utf-8") as _f:
                _f.write(_card)
            _r = _sp.run(["bash", "-c", '. "$1"; docs_line_check "$2"', "_", _gate, _path],
                         capture_output=True, text=True, timeout=30)
            assert _r.returncode == 0 and _r.stdout == "", f"D4: {_name} rc={_r.returncode} {_r.stdout}{_r.stderr}"
        print(f"D4: docs_line_check accepted {len(_all_cards)} card bodies")
    else:
        print("D4 skipped: docs-law.sh not present")
    ap.TASKLOOP_ROOT, ap.TASK_SEQ_FILE = _orig_root, _orig_seq_file
    _seq_tmp.cleanup()

    # every kind classified, no silent gaps
    assert set(ap.ROUTE_CLASS) == ap.KINDS
    # closed HUMAN-ONLY list per J1 — payment is never AUTO, by construction
    assert ap.ROUTE_CLASS["PAYMENT_REQUIRED"] == "HUMAN_ONLY"
    assert "PAYMENT_REQUIRED" not in (k for k, v in ap.ROUTE_CLASS.items() if v in ("AUTO", "AUTO_NO_MODEL"))
    # AP-6: test on ABSENCE against the SHIPPED config/autopilot/routing.json
    # file directly (raw JSON, bypassing ap.ROUTE_CLASS's own loader/guard) —
    # proves the artifact itself is safe, not just the code that reads it.
    _raw_routing = json.loads(open(ap.ROUTING_PATH, encoding="utf-8").read())
    _raw_routing = {k: v for k, v in _raw_routing.items() if not k.startswith("_")}
    assert "PAYMENT_REQUIRED" in _raw_routing
    assert _raw_routing["PAYMENT_REQUIRED"]["route_class"] not in ("AUTO", "AUTO_NO_MODEL")
    assert not any(v.get("route_class") in ("AUTO", "AUTO_NO_MODEL") and k == "PAYMENT_REQUIRED"
                   for k, v in _raw_routing.items())
    assert set(_raw_routing) == ap.KINDS, "routing.json on disk must cover every incident kind"
    # sql_literal escaping
    assert ap.sql_literal("it's") == "'it''s'"
    assert ap.sql_literal(None) == "NULL"
    # severity: PAYMENT_REQUIRED always SEV1, unmeasured PROVIDER_DOWN is SEV2 not SEV1
    assert ap.classify_severity("PAYMENT_REQUIRED") == "SEV1"
    assert ap.classify_severity("PROVIDER_DOWN", tool_count=None, revenue_pct=None) == "SEV2"
    assert ap.classify_severity("PROVIDER_DOWN", tool_count=11, revenue_pct=None) == "SEV1"
    # J2 message shape (exact fields present, human-only line included for HUMAN classes)
    msg = ap.format_tg_message({
        "incident_id": "a1b2c3d4-0000-0000-0000-000000000000", "kind": "PAYMENT_REQUIRED",
        "severity": "SEV1", "provider": "openweathermap", "state": "WAITING_HUMAN",
        "evidence": {}, "created_at": "2026-09-03 06:40 UTC", "tool_count": 11,
        "revenue_pct": 4.2, "what": "quota exhausted, the plan requires a top-up",
        "system_did": "lowered probe to emergency",
    })
    assert "SEV1 INC-a1b2c3 PAYMENT_REQUIRED" in msg
    assert ap.tg("line_need_from_you", text="").strip() in msg and ap.tg("line_after_you", text="").strip() in msg
    assert ap.tg("line_why_not_auto", text="").strip() in msg
    # AUTO-classified incident's message admits AP-6 is missing, doesn't fake a queued task
    msg2 = ap.format_tg_message({
        "incident_id": "deadbeef-0000-0000-0000-000000000000", "kind": "PROVIDER_DOWN",
        "severity": "SEV2", "provider": "x", "state": "OPEN", "evidence": {},
    })
    assert "AP-6" in msg2 and ap.tg("line_need_from_you", text="").strip() not in msg2
    # T-0483: the "need from you" line follows the operator_file column, never a route coercion
    _base = {"incident_id": "7ce77f00-0000-0000-0000-000000000000", "kind": "PROVIDER_DOWN",
             "severity": "SEV2", "provider": "x", "state": "WAITING_HUMAN", "evidence": {},
             "attempts": [{"ts": "t", "actor": "a", "action": "FLAPPING", "result": "flap-reason-marker"}]}
    msg3 = ap.format_tg_message({**_base, "operator_file": None})
    assert ap.OPERATOR_DIR not in msg3 and "/INC-" not in msg3.replace("INC-7ce77f", "")
    assert ap.tg("need_from_you.NO_FILE", incident_id=_base["incident_id"]) in msg3
    assert ap.tg("after_you.NO_FILE") in msg3 and "flap-reason-marker" in msg3
    msg3b = ap.format_tg_message({**_base, "attempts": []})
    assert ap.tg("parked_why_missing") in msg3b
    _real = "/tmp/operator-selftest/INC-7ce77f.md"
    msg4 = ap.format_tg_message({**_base, "operator_file": _real})
    assert _real in msg4 and ap.tg("need_from_you.NO_FILE", incident_id=_base["incident_id"]) not in msg4
    msg5 = ap.format_tg_message({**_base, "kind": "AUTH_FAILED", "route": "HUMAN_KEY", "operator_file": None})
    assert ap.tg("need_from_you.HUMAN_KEY") in msg5 and ap.tg("after_you.HUMAN_KEY") in msg5
    # human-done parsing: marker required, empty-after-marker is "not filled yet"
    assert ap.parse_human_done("/nonexistent/path") is None
    # T-07/A5 (Fable ruling-1): DAILY_TASK_CAP is derived from taskloop's own
    # DAILY_CAP (config.env), not a bare literal — floor(cap*0.25/4), clamped
    # [3, 12]. A temp config.env per case, never the real one (LAW: this is a
    # pure-logic selftest, no fleet state touched).
    import tempfile as _tempfile
    def _cfg(content):
        fd, p = _tempfile.mkstemp(suffix=".cfg")
        with os.fdopen(fd, "w") as f:
            f.write(content)
        return p
    _p15 = _cfg("DAILY_CAP=15\n")
    _p300 = _cfg("DAILY_CAP=300\n")
    try:
        assert ap._compute_daily_task_cap(_p15) == 3, "DAILY_CAP=15 must floor to the 3 minimum"
        assert ap._compute_daily_task_cap(_p300) == 12, "DAILY_CAP=300 must ceiling-clamp to 12"
        assert ap._compute_daily_task_cap("/nonexistent/config-missing") == 3, \
            "missing config.env must fail CLOSED to the floor, never an open/unbounded guess"
    finally:
        os.unlink(_p15)
        os.unlink(_p300)

    # T-07/A7: notice_dedup — same (incident, reason) suppressed within the
    # interval, a DIFFERENT reason for the same incident fires immediately,
    # and the interval elapsing lets the SAME reason fire again.
    import tempfile as _tempfile2
    _orig_notices_log, _orig_dedup_file = ap.NOTICES_LOG, ap.NOTICE_DEDUP_FILE
    _log_fd, _log_path = _tempfile2.mkstemp(suffix=".log")
    os.close(_log_fd)
    os.unlink(_log_path)  # notice() creates it fresh — proves it isn't relying on pre-existence
    _dedup_fd, _dedup_path = _tempfile2.mkstemp(suffix=".json")
    os.close(_dedup_fd)
    os.unlink(_dedup_path)

    def _log_line_count():
        return len(open(ap.NOTICES_LOG, encoding="utf-8").read().splitlines()) if os.path.exists(ap.NOTICES_LOG) else 0

    try:
        ap.NOTICES_LOG = _log_path
        ap.NOTICE_DEDUP_FILE = _dedup_path
        ap.notice_dedup("inc-1", "I1_AGE_GATE", "first sighting")
        assert _log_line_count() == 1, "first sighting of a (incident, reason) pair must always fire"
        ap.notice_dedup("inc-1", "I1_AGE_GATE", "same reason, next tick")
        assert _log_line_count() == 1, "same reason within the interval must be suppressed, not repeated"
        ap.notice_dedup("inc-1", "DAILY_CAP", "different reason, same incident")
        assert _log_line_count() == 2, "a DIFFERENT reason for the same incident is new information, must fire"
        ap.notice_dedup("inc-1", "DAILY_CAP", "same reason again, still within interval")
        assert _log_line_count() == 2, "still the same reason, still within the interval -> still suppressed"
        # simulate the interval having elapsed by backdating the stored last_ts
        _state = json.loads(open(_dedup_path, encoding="utf-8").read())
        _backdated = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        _state["inc-1"]["last_ts"] = _backdated
        with open(_dedup_path, "w", encoding="utf-8") as f:
            json.dump(_state, f)
        ap.notice_dedup("inc-1", "DAILY_CAP", "same reason, interval elapsed")
        assert _log_line_count() == 3, "same reason but the interval elapsed -> must fire again, not stay suppressed forever"

        # T-03: a SUPPRESSED call must not reset the interval clock. Caught
        # live 2026-09-05 — every 10-minute tick that hit the same reason
        # kept stamping last_ts to "now" even when it didn't fire, so the
        # interval-elapsed check (now - last_ts >= interval_s) was compared
        # against a last_ts that was always ~10 minutes old and NEVER
        # actually reached interval_s: DAILY_CAP for INC-564ce1/INC-8e77a4
        # fired once at 07:50:34Z and then went silent for the rest of that
        # day despite the condition recurring every tick. The pre-existing
        # "interval elapsed" case above force-backdates last_ts right before
        # the firing call, which masks this bug entirely (it overwrites
        # whatever an intervening suppressed call already wrote) — this
        # asserts the stored last_ts directly instead of backdating it.
        ap.notice_dedup("inc-2", "DAILY_CAP", "inc-2 first sighting")
        _ts_after_first = json.loads(open(_dedup_path, encoding="utf-8").read())["inc-2"]["last_ts"]
        ap.notice_dedup("inc-2", "DAILY_CAP", "inc-2 suppressed, same reason, within interval")
        _ts_after_suppressed = json.loads(open(_dedup_path, encoding="utf-8").read())["inc-2"]["last_ts"]
        assert _ts_after_suppressed == _ts_after_first, (
            "a suppressed call must not touch last_ts -- doing so resets the interval clock on "
            "every tick, degrading 'at most once per interval_s' into 'once, ever, then silence'"
        )
    finally:
        ap.NOTICES_LOG, ap.NOTICE_DEDUP_FILE = _orig_notices_log, _orig_dedup_file
        for _p in (_log_path, _dedup_path):
            if os.path.exists(_p):
                os.unlink(_p)

    # T-0152a: `retire`'s guard — refuses unless provider-limits.json marks
    # the incident's provider `retired`. Exercised fully in-process:
    # get_incident/note_incident/transition_state are monkeypatched to fake
    # functions (same style as NOTICES_LOG/NOTICE_DEDUP_FILE above) so this
    # needs no live Postgres, and PROVIDER_LIMITS_PATH points at a temp fixture
    # (never the real provider-limits.json — LAW: this task ships zero
    # changes to any real provider's entry).
    import argparse as _argparse
    _retired_limits_path = _cfg(json.dumps({
        "retired-fixture-provider": {
            "display_name": "Retired Fixture", "health_url": "https://example.test/health",
            "limit_type": "unlimited", "free_limit": 0, "reset_period": "none",
            "retired": {"since": "2026-09-21", "task": "T-0152a", "reason": "selftest fixture"},
        },
        "live-fixture-provider": {
            "display_name": "Live Fixture", "health_url": "https://example2.test/health",
            "limit_type": "unlimited", "free_limit": 0, "reset_period": "none",
        },
    }))
    _orig_limits_path = ap.PROVIDER_LIMITS_PATH
    _orig_limits_cache = ap._provider_limits_cache
    _orig_get_incident, _orig_note_incident, _orig_transition_state = (
        ap.get_incident, ap.note_incident, ap.transition_state,
    )
    _fake_incidents = {
        "inc-retired": {"incident_id": "inc-retired", "provider": "retired-fixture-provider", "state": "STUCK"},
        "inc-live": {"incident_id": "inc-live", "provider": "live-fixture-provider", "state": "STUCK"},
        "inc-already-resolved": {
            "incident_id": "inc-already-resolved", "provider": "retired-fixture-provider", "state": "RESOLVED",
        },
    }
    _notes, _transitions = [], []
    try:
        ap.PROVIDER_LIMITS_PATH = _retired_limits_path
        ap._provider_limits_cache = None
        ap.get_incident = lambda iid: _fake_incidents.get(iid)
        ap.note_incident = lambda iid, actor, action, result: _notes.append((iid, actor, action, result))
        ap.transition_state = lambda iid, new_state, extra_set="": _transitions.append((iid, new_state))

        # World (a) — success: retired provider's STUCK incident -> RESOLVED,
        # with a 'retire' attempts entry recorded first.
        rc_ok = cmd_retire(_argparse.Namespace(id="inc-retired", actor="selftest", reason="provider retired"))
        assert rc_ok == 0, "retire on a retired provider's incident must succeed"
        assert _transitions == [("inc-retired", "RESOLVED")], "must transition to RESOLVED, nothing else"
        assert len(_notes) == 1 and _notes[0][:3] == ("inc-retired", "selftest", "retire"), (
            "must record exactly one 'retire' attempts entry before transitioning"
        )

        # World (b) — refusal: same call shape, but the incident's provider is
        # NOT marked retired. This is the guard itself — without it `retire`
        # would be a general, ungated STUCK escape hatch for ANY incident.
        _notes.clear()
        _transitions.clear()
        rc_refused = cmd_retire(
            _argparse.Namespace(id="inc-live", actor="selftest", reason="trying to sneak out of STUCK")
        )
        assert rc_refused != 0, "retire on a NON-retired provider's incident must refuse"
        assert _notes == [] and _transitions == [], (
            "a refused retire must not write an attempts entry or move state at all"
        )

        # Bonus boundary (contract, not a separate "world"): already-RESOLVED
        # refuses too, even for a retired provider — retire is an entry into
        # RESOLVED, not a no-op re-affirmation of it.
        rc_already = cmd_retire(
            _argparse.Namespace(id="inc-already-resolved", actor="selftest", reason="double retire")
        )
        assert rc_already != 0, "retire on an already-RESOLVED incident must refuse"
        assert _notes == [] and _transitions == [], "refusing an already-RESOLVED retire must not write anything"
    finally:
        ap.PROVIDER_LIMITS_PATH = _orig_limits_path
        ap._provider_limits_cache = _orig_limits_cache
        ap.get_incident, ap.note_incident, ap.transition_state = (
            _orig_get_incident, _orig_note_incident, _orig_transition_state,
        )
        os.unlink(_retired_limits_path)

    # T-0235: `close` worlds (a)-(f). Same monkeypatch style as retire above;
    # ap.psql is faked for the provider-healthy grounds.
    _orig_psql = ap.psql
    _anchor = "2026-09-29T05:12:45+00:00"
    _stuck_attempts = [{"ts": _anchor, "actor": "incident-engine", "action": "verify-failed", "result": "x"}]

    def _inc(iid, state="STUCK", provider="p1", kind="DEGRADED_QUALITY", attempts=None):
        return {"incident_id": iid, "provider": provider, "state": state, "kind": kind,
                "attempts": _stuck_attempts if attempts is None else attempts}

    _fake_incidents = {
        "src": _inc("src"),
        "src-noanchor": _inc("src-noanchor", attempts=[]),
        "src-open": _inc("src-open", state="OPEN"),
        "src-resolved": _inc("src-resolved", state="RESOLVED"),
        "t-live": _inc("t-live", state="VERIFYING", kind="PROVIDER_DOWN"),
        "t-resolved": _inc("t-resolved", state="RESOLVED"),
        "t-stuck": _inc("t-stuck", state="STUCK"),
        "t-other": _inc("t-other", state="OPEN", provider="p2"),
    }
    _notes, _transitions = [], []
    _psql_calls = []

    def _fake_psql_factory(row):
        def _f(sql):
            _psql_calls.append(sql)
            return (ap.SEP.join(row) if row else ""), 0
        return _f

    def _close(iid, sup=None, healthy=False):
        return cmd_close(_argparse.Namespace(id=iid, actor="op", reason="order",
                                             superseded_by=sup, provider_healthy=healthy))

    def _assert_no_write(rc, what):
        assert rc == 1, f"{what}: must refuse with exit 1"
        assert _notes == [] and _transitions == [], f"{what}: a refused close must write nothing"

    try:
        ap.get_incident = lambda iid: _fake_incidents.get(iid)
        ap.note_incident = lambda iid, actor, action, result: _notes.append((iid, actor, action, result))
        ap.transition_state = lambda iid, new_state, extra_set="": _transitions.append((iid, new_state))

        # (a) superseded success: close note, absorbs note, then RESOLVED
        assert _close("src", sup="t-live") == 0
        assert [(n[0], n[2]) for n in _notes] == [("src", "close"), ("t-live", "absorbs")]
        assert _notes[0][3] == "superseded by t-live (PROVIDER_DOWN/VERIFYING): order"
        assert _notes[1][3] == "INC-src (DEGRADED_QUALITY) closed as superseded: order"
        assert _transitions == [("src", "RESOLVED")]

        # (b) superseded refusals, zero writes each
        for _sup, _what in (("t-resolved", "target RESOLVED"), ("t-stuck", "target STUCK"),
                            ("t-other", "target other provider"), ("src", "target == source"),
                            ("t-missing", "target missing")):
            _notes.clear(); _transitions.clear()
            _assert_no_write(_close("src", sup=_sup), _what)

        # (c) provider-healthy success
        _notes.clear(); _transitions.clear()
        ap.psql = _fake_psql_factory(("HEALTHY", "OK", "2026-09-29 07:00:00+00", "t"))
        assert _close("src", healthy=True) == 0
        assert [(n[0], n[2]) for n in _notes] == [("src", "close")]
        assert _notes[0][3] == f"provider HEALTHY, probe 2026-09-29 07:00:00+00 after STUCK at {_anchor}: order"
        assert _transitions == [("src", "RESOLVED")]
        assert _anchor in _psql_calls[-1] and "::timestamptz" in _psql_calls[-1], "comparison must be done in SQL"

        # (d) provider-healthy refusals, zero writes each
        for _row, _what in ((("HEALTHY", "OK", "2026-09-29 05:00:00+00", "f"), "probe older than anchor"),
                            (("DOWN", "OK", "2026-09-29 07:00:00+00", "t"), "state DOWN"),
                            (("HEALTHY", "FAIL_TRANSIENT", "2026-09-29 07:00:00+00", "t"), "probe not OK"),
                            (None, "no provider_status row")):
            _notes.clear(); _transitions.clear()
            ap.psql = _fake_psql_factory(_row)
            _assert_no_write(_close("src", healthy=True), _what)
        _notes.clear(); _transitions.clear()
        ap.psql = _fake_psql_factory(("HEALTHY", "OK", "2026-09-29 07:00:00+00", "t"))
        _assert_no_write(_close("src-noanchor", healthy=True), "no STUCK anchor in attempts")

        # (e) source not STUCK, (f) source already RESOLVED
        for _src in ("src-open", "src-resolved"):
            for _kw in ({"sup": "t-live"}, {"healthy": True}):
                _notes.clear(); _transitions.clear()
                _assert_no_write(_close(_src, **_kw), f"source {_src}")
    finally:
        ap.psql = _orig_psql
        ap.get_incident, ap.note_incident, ap.transition_state = (
            _orig_get_incident, _orig_note_incident, _orig_transition_state,
        )

    # T-1171: self_reported_ok + the two close modes for a source with no provider_status row.
    # Fixture state file and provider-limits; ap.psql faked (no row); fleet_task_location faked.
    _saved1171 = (ap.EMAIL_STATE_PATH, ap.PROVIDER_LIMITS_PATH, ap._provider_limits_cache, ap.psql,
                  ap.get_incident, ap.note_incident, ap.transition_state, ap.fleet_task_location)
    with _tf.TemporaryDirectory() as _d:
        _state_path = os.path.join(_d, "email-state.json")
        _limits_path = os.path.join(_d, "provider-limits.json")
        with open(_limits_path, "w", encoding="utf-8") as _f:
            json.dump({"limits-prov": {}}, _f)

        def _hist(*entries, raw=None):
            with open(_state_path, "w", encoding="utf-8") as f:
                f.write(raw if raw is not None else
                        json.dumps({"history": [{"date": d, "result": r} for d, r in entries]}))

        try:
            ap.EMAIL_STATE_PATH = _state_path
            ap.PROVIDER_LIMITS_PATH = _limits_path
            ap._provider_limits_cache = None
            # self_reported_ok
            assert ap.self_reported_ok("email-intake") is None, "missing state file"
            _hist(("2026-09-05", "NOINFO"), ("2026-09-30", "OK"))
            assert ap.self_reported_ok("email-intake") == "2026-09-30"
            assert ap.self_reported_ok("p1") is None, "another provider"
            _hist(("2026-09-30", "OK"), ("2026-10-01", "NOINFO"))
            assert ap.self_reported_ok("email-intake") is None, "newest NOINFO"
            for _raw in ('{"history": []}', '{}', '[]', 'not json', '{"history": [{"result": "OK"}]}'):
                _hist(raw=_raw)
                assert ap.self_reported_ok("email-intake") is None, _raw

            _rows = {}  # provider -> faked provider_status output
            ap.psql = lambda sql: (next((v for p, v in _rows.items() if f"'{p}'" in sql), ""), 0)
            _locs = {}
            ap.fleet_task_location = lambda tid: _locs.get(tid)
            _notes, _transitions = [], []
            ap.note_incident = lambda iid, actor, action, result: _notes.append((iid, actor, action, result))
            ap.transition_state = lambda iid, new_state, extra_set="": _transitions.append((iid, new_state))

            def _run(flag, provider="email-intake", state="STUCK", attempts=None, task=None):
                _notes.clear()
                _transitions.clear()
                ap.get_incident = lambda iid: {
                    "incident_id": iid, "provider": provider, "state": state, "kind": "UNKNOWN",
                    "fleet_task_id": task, "attempts": _stuck_attempts if attempts is None else attempts}
                ns = _argparse.Namespace(id="s", actor="op", reason="order", superseded_by=None,
                                         provider_healthy=False, human_decided=False, no_probe_source=False)
                setattr(ns, flag, True)
                return cmd_close(ns)

            def _closes(rc, note):
                assert rc == 0 and _transitions == [("s", "RESOLVED")], (rc, _transitions)
                assert _notes == [("s", "op", "close", note)], _notes

            # --provider-healthy, self-reported source (_anchor is 2026-09-29T05:12:45+00:00)
            _hist(("2026-09-30", "OK"))
            _closes(_run("provider_healthy"), f"source self-report OK 2026-09-30 after STUCK at {_anchor}: order")
            _assert_no_write(_run("provider_healthy", attempts=[]), "self-report without anchor")
            _hist(("2026-09-29", "OK"))
            _assert_no_write(_run("provider_healthy"), "OK entry of the anchor's own day")
            _hist(("2026-09-30", "OK"), ("2026-10-01", "NOINFO"))
            _assert_no_write(_run("provider_healthy"), "newest entry NOINFO")

            # --no-probe-source
            _note = "no probe exists for source night-orchestra: order"
            _closes(_run("no_probe_source", provider="night-orchestra"), _note)
            _closes(_run("no_probe_source", provider="night-orchestra", task="t.md"), _note)
            _rows["p1"] = "1"
            _assert_no_write(_run("no_probe_source", provider="p1"), "provider with a provider_status row")
            _assert_no_write(_run("no_probe_source", provider="limits-prov"), "provider-limits key")
            _assert_no_write(_run("no_probe_source"), "self-reported source")
            for _loc in ("queue", "active"):
                _locs["t.md"] = _loc
                _assert_no_write(_run("no_probe_source", provider="night-orchestra", task="t.md"),
                                 f"fleet task in {_loc}/")
            for _st in ("OPEN", "VERIFYING", "WAITING_HUMAN", "RESOLVED"):
                _assert_no_write(_run("no_probe_source", provider="night-orchestra", state=_st), _st)
            ap.PROVIDER_LIMITS_PATH = os.path.join(_d, "missing.json")
            ap._provider_limits_cache = None
            _assert_no_write(_run("no_probe_source", provider="night-orchestra"), "unreadable provider-limits")
        finally:
            (ap.EMAIL_STATE_PATH, ap.PROVIDER_LIMITS_PATH, ap._provider_limits_cache, ap.psql,
             ap.get_incident, ap.note_incident, ap.transition_state, ap.fleet_task_location) = _saved1171

    # T-0263: `wait` window + state gate. Faked get_incident/wait_incident: no DB.
    _now = datetime(2026, 10, 5, 12, 0, 0, tzinfo=timezone.utc)
    _iso = lambda d: (_now + d).strftime("%Y-%m-%dT%H:%M:%SZ")
    assert parse_wait_until(_iso(timedelta(hours=1)), _now)[1] is None, "exactly now+1h is allowed"
    assert parse_wait_until(_iso(timedelta(hours=72)), _now)[1] is None, "exactly now+72h is allowed"
    assert parse_wait_until(_iso(timedelta(minutes=59, seconds=59)), _now)[1], "now+59m59s must refuse"
    assert parse_wait_until(_iso(timedelta(hours=72, seconds=1)), _now)[1], "now+72h1s must refuse"
    assert parse_wait_until(_iso(-timedelta(hours=1)), _now)[1], "past must refuse"
    assert parse_wait_until("2026-10-06T12:00:00", _now)[1], "naive timestamp must refuse"
    assert parse_wait_until("tomorrow", _now)[1], "garbage must refuse"
    assert parse_wait_until("2026-10-06T15:00:00+03:00", _now)[1] is None, "offset form normalised to UTC"

    _wcalls = []
    _orig_wait = ap.wait_incident
    _wstates = {"w-q": "REMEDIATION_QUEUED", "w-open": "OPEN", "w-ver": "VERIFYING", "w-stuck": "STUCK",
                "w-wh": "WAITING_HUMAN", "w-res": "RESOLVED"}
    _real_dt = datetime
    _soon = (_real_dt.now(timezone.utc) + timedelta(hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _far = (_real_dt.now(timezone.utc) + timedelta(hours=100)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        ap.get_incident = lambda iid: ({"incident_id": iid, "state": _wstates[iid]} if iid in _wstates else None)
        ap.wait_incident = lambda *args: (_wcalls.append(args), True)[1]
        def _w(iid, until):
            return cmd_wait(_argparse.Namespace(id=iid, actor="fleet", until=until, reason="provider maintenance"))
        for _ok in ("w-q", "w-open"):
            _wcalls.clear()
            assert _w(_ok, _soon) == 0 and len(_wcalls) == 1, f"wait from {_ok} must write exactly once"
            assert _wcalls[0][3].startswith("until ") and _wcalls[0][3].endswith(": provider maintenance")
        for _bad in ("w-ver", "w-stuck", "w-wh", "w-res", "w-missing"):
            _wcalls.clear()
            assert _w(_bad, _soon) == 1 and _wcalls == [], f"wait from {_bad} must refuse with no write"
        _wcalls.clear()
        assert _w("w-q", _far) == 1 and _wcalls == [], "window violation must refuse with no write"
    finally:
        ap.get_incident, ap.wait_incident = _orig_get_incident, _orig_wait

    # T-0709: the duplicated decision set equals the engine's literal.
    import re as _re
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "incident-engine.py"), encoding="utf-8") as _f:
        _m = _re.search(r"^_HUMAN_DECISION_KINDS = frozenset\(\{([^}]*)\}\)", _f.read(), _re.M)
    assert _m and set(_re.findall(r'"([A-Z_]+)"', _m.group(1))) == set(HUMAN_DECISION_KINDS), (
        "HUMAN_DECISION_KINDS drifted from incident-engine.py _HUMAN_DECISION_KINDS")

    # T-0734: WAIT_MAX_NOTES mirrors the engine's literal.
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "incident-engine.py"), encoding="utf-8") as _f:
        _mw = _re.search(r"^WAIT_MAX_NOTES = (\d+)", _f.read(), _re.M)
    assert _mw and int(_mw.group(1)) == WAIT_MAX_NOTES, "WAIT_MAX_NOTES drifted from incident-engine.py"
    # T-0734: wait from VERIFYING (repeat verdict), bounded.
    _wc = []
    _orig_gi, _orig_wi = ap.get_incident, ap.wait_incident
    _fut = (datetime.now(timezone.utc) + timedelta(hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        ap.wait_incident = lambda *args: (_wc.append(args), True)[1]
        def _wait_inc(n_waits, fleet_task="9749-x.md", state="VERIFYING"):
            ap.get_incident = lambda iid: {"incident_id": iid, "state": state, "fleet_task_id": fleet_task,
                                           "attempts": [{"action": "wait"}] * n_waits + [{"action": "note"}]}
            return cmd_wait(_argparse.Namespace(id="w", actor="fleet", until=_fut, reason="r"))
        assert _wait_inc(1) == 0 and len(_wc) == 1, "VERIFYING with one wait entry accepts wait"
        assert _wc[0][4] == ("VERIFYING",) and _wc[0][3] == f"wait re-issued (attempt repeat): until {_fut}: r", _wc[0]
        assert _wait_inc(2) == 1 and len(_wc) == 1, "two wait entries -> refused, zero writes"
        assert _wait_inc(1, fleet_task=None) == 1 and len(_wc) == 1, "VERIFYING without fleet_task_id refused"
        assert _wait_inc(0, state="STUCK") == 1 and len(_wc) == 1
        assert _wait_inc(0, state="OPEN") == 0 and _wc[-1][4] == WAIT_FROM_STATES and _wc[-1][3] == f"until {_fut}: r"
    finally:
        ap.get_incident, ap.wait_incident = _orig_gi, _orig_wi
    # T-0734: short ids.
    _u1, _u2 = "70284a11-1111-4111-8111-111111111111", "70284a22-2222-4222-8222-222222222222"
    _db = [_u1, _u2]
    _lk = lambda pfx: [u for u in _db if u.replace("-", "").startswith(pfx)]
    assert resolve_incident_id(_u1, _lk) == (_u1, None), "full uuid as is"
    assert resolve_incident_id("INC-70284a1", _lk) == (_u1, None) and resolve_incident_id("70284A2", _lk) == (_u2, None)
    _r, _e = resolve_incident_id("INC-70284a", _lk)
    assert _r is None and _u1 in _e and _u2 in _e and "ambiguous" in _e
    _r, _e = resolve_incident_id("INC-ffffff", _lk)
    assert _r is None and "no such incident" in _e
    assert resolve_incident_id("INC-12", _lk)[0] is None and resolve_incident_id(["x"], _lk)[0] is None
    # T-0734: the WAITING_HUMAN Telegram line names the commands that work, with the full uuid.
    _ask = ap.tg("need_from_you.NO_FILE", incident_id=_u1)
    assert _u1 in _ask and "resolve-request" in _ask and "retire" in _ask and "reopen" in _ask, _ask
    assert "close " + "INC-" not in _ask
    assert ap.human_ask({"incident_id": _u1}, "HUMAN_ONLY")[0] == _ask

    # T-0998: hold/release statements are pure; the DB behaviour is in --selftest-db.
    _h = hold_statement("p'x", "why", "2026-12-01")
    assert "status_source='manual'" in _h and "'operator hold 2026-12-01: why'" in _h and "p''x" in _h
    assert _h.endswith("RETURNING tool_id") and "IN ('autopilot','seed')" in _h
    _r1, _r2 = release_statements("p", "op", "2026-12-01")
    assert "LIKE 'operator hold %'" in _r1 and "NOT LIKE 'operator hold released %'" in _r1
    assert "'operator hold released 2026-12-01 by op'" in _r1 and "status_source='autopilot'" in _r1
    assert "deterministic_paused_until=NULL" in _r2 and "next_probe_at=now()" in _r2

    print("incident-cli --selftest: OK")


def selftest_db():
    """T-0998: hold/release against a throwaway postgres (same pattern as
    drill-incident-lifecycle.py). Touches no real table."""
    import subprocess
    import tempfile
    import time
    name = "autopilot-t0998-hold-pg"
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

    def sh(cmd, **kw):
        return subprocess.run(cmd, capture_output=True, text=True, **kw)

    def q(sql):
        r = sh(["docker", "exec", "-i", name, "psql", "-U", "apibase", "-d", "apibase", "-tAqF", ap.SEP, "-c", sql])
        assert r.returncode == 0, r.stderr
        return r.stdout.strip("\n")

    sh(["docker", "rm", "-f", name])
    r = sh(["docker", "run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=x", "-e", "POSTGRES_USER=apibase",
            "-e", "POSTGRES_DB=apibase", "postgres:16.2-alpine"])
    if r.returncode != 0:
        print(f"cannot start postgres: {r.stderr}", file=sys.stderr)
        return 2
    limits_path = None
    saved = (ap.PG_CONTAINER, ap.NOTICES_LOG, ap.PROVIDER_LIMITS_PATH, ap._provider_limits_cache)
    try:
        for _ in range(60):
            time.sleep(1)
            c = sh(["docker", "exec", name, "psql", "-h", "127.0.0.1", "-U", "apibase", "-d", "apibase", "-tAc", "SELECT 1"])
            if c.returncode == 0 and c.stdout.strip() == "1":
                break
        else:
            print("postgres never became ready", file=sys.stderr)
            return 2
        for mig in ("0009_autopilot_schema", "0010_provider_status_pause_anchor"):
            with open(os.path.join(root, "prisma", "migrations", mig, "migration.sql")) as f:
                m = sh(["docker", "exec", "-i", name, "psql", "-U", "apibase", "-d", "apibase"], input=f.read())
            assert m.returncode == 0, m.stderr
        q("CREATE TABLE tools (tool_id text primary key, provider text, status text not null default 'healthy', "
          "status_source text, status_changed_at timestamptz, status_reason text)")
        retired_reason = "retired 2026-09-21: T-0152b selftest fixture"
        q("INSERT INTO tools VALUES ('a.one','prov','healthy','autopilot',NULL,NULL),"
          "('a.two','prov','healthy',NULL,NULL,NULL),"
          f"('a.old','prov','unavailable','manual','2026-09-21 00:00:00+00','{retired_reason}'),"
          "('r.one','retprov','healthy','autopilot',NULL,NULL)")
        q("INSERT INTO provider_status (provider,state,state_since,next_probe_at,probe_interval_s,"
          "deterministic_paused_until) VALUES ('prov','DOWN',now(),now() + interval '1 day',600,"
          "now() + interval '1 day')")
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as lf:
            json.dump({"retprov": {"retired": {"since": "2026-09-21", "task": "T-0152b", "reason": "x"}}}, lf)
            limits_path = lf.name
        ap.PG_CONTAINER = name
        ap.NOTICES_LOG = limits_path + ".notices"
        ap.PROVIDER_LIMITS_PATH = limits_path
        ap._provider_limits_cache = None

        def rows():
            return q("SELECT tool_id, status, status_source, COALESCE(status_reason,''), status_changed_at::text "
                     "FROM tools WHERE provider='prov' ORDER BY tool_id")

        ns = argparse.Namespace
        old_before = [x for x in rows().splitlines() if x.startswith("a.old")][0]
        # refusals: unknown provider, retired provider, bad reason; zero writes
        before = rows()
        assert cmd_hold(ns(provider="nope", actor="op", reason="r")) == 1
        assert cmd_hold(ns(provider="retprov", actor="op", reason="r")) == 1
        assert cmd_release(ns(provider="retprov", actor="op")) == 1
        for bad in ("café", "", "x" * 161, "tab\there"):
            assert cmd_hold(ns(provider="prov", actor="op", reason=bad)) == 1, repr(bad)
        assert rows() == before, "refusals must write nothing"
        assert cmd_release(ns(provider="prov", actor="op")) == 1, "release with nothing held refuses"
        # hold
        assert cmd_hold(ns(provider="prov", actor="op", reason="keys dead")) == 0
        got = {x.split(ap.SEP)[0]: x.split(ap.SEP) for x in rows().splitlines()}
        for t in ("a.one", "a.two"):
            assert got[t][1:3] == ["unavailable", "manual"], got[t]
            assert got[t][3].startswith("operator hold ") and got[t][3].endswith(": keys dead"), got[t]
        assert ap.SEP.join(got["a.old"]) == old_before, "retired row must stay byte-for-byte unchanged"
        held = rows()
        assert cmd_hold(ns(provider="prov", actor="op", reason="keys dead")) == 0 and rows() == held, \
            "hold is idempotent"
        # release
        assert cmd_release(ns(provider="prov", actor="op")) == 0
        got = {x.split(ap.SEP)[0]: x.split(ap.SEP) for x in rows().splitlines()}
        for t in ("a.one", "a.two"):
            assert got[t][1:3] == ["unavailable", "autopilot"], got[t]
            assert got[t][3].startswith("operator hold released ") and got[t][3].endswith(" by op"), got[t]
        assert ap.SEP.join(got["a.old"]) == old_before, "retired row must stay unchanged after release"
        assert q("SELECT deterministic_paused_until IS NULL FROM provider_status WHERE provider='prov'") == "t"
        assert cmd_release(ns(provider="prov", actor="op")) == 1, "a released hold is not held again"
        print("incident-cli --selftest-db: OK")
        return 0
    finally:
        ap.PG_CONTAINER, ap.NOTICES_LOG, ap.PROVIDER_LIMITS_PATH, ap._provider_limits_cache = saved
        for pth in (limits_path, (limits_path or "") + ".notices"):
            if pth and os.path.exists(pth):
                os.unlink(pth)
        sh(["docker", "rm", "-f", name])


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--selftest", action="store_true")
    p.add_argument("--selftest-db", action="store_true",
                   help="T-0998: hold/release against a disposable postgres (needs docker)")
    sub = p.add_subparsers(dest="cmd")

    po = sub.add_parser("open")
    po.add_argument("--kind", required=True, choices=sorted(ap.KINDS))
    po.add_argument("--provider", required=True)
    po.add_argument("--tool-id", default=None)
    po.add_argument("--detected-by", required=True, choices=sorted(ap.DETECTED_BY))
    po.add_argument("--evidence", default="{}")
    po.add_argument("--tool-count", type=int, default=None)
    po.add_argument("--revenue-pct", type=float, default=None)
    po.add_argument("--what", default=None)
    po.add_argument("--system-did", default=None)
    po.add_argument("--docs-url", default=None)
    po.add_argument("--actor", default=None)
    po.set_defaults(func=cmd_open)

    pn = sub.add_parser("note")
    pn.add_argument("--id", required=True)
    pn.add_argument("--actor", required=True)
    pn.add_argument("--action", required=True)
    pn.add_argument("--result", required=True)
    pn.set_defaults(func=cmd_note)

    pr = sub.add_parser("resolve-request")
    pr.add_argument("--id", required=True)
    pr.add_argument("--actor", required=True)
    pr.add_argument("--result", required=True)
    pr.set_defaults(func=cmd_resolve_request)

    pl = sub.add_parser("list")
    pl.add_argument("--state", default=None)
    pl.add_argument("--severity", default=None)
    pl.add_argument("--provider", default=None)
    pl.set_defaults(func=cmd_list)

    psh = sub.add_parser("show")
    psh.add_argument("id")
    psh.set_defaults(func=cmd_show)

    pro = sub.add_parser("reopen")
    pro.add_argument("--id", required=True)
    pro.add_argument("--actor", required=True)
    pro.add_argument("--result", required=True)
    pro.set_defaults(func=cmd_reopen)

    pret = sub.add_parser("retire")
    pret.add_argument("--id", required=True)
    pret.add_argument("--actor", required=True)
    pret.add_argument("--reason", required=True)
    pret.set_defaults(func=cmd_retire)

    pw = sub.add_parser("wait")
    pw.add_argument("--id", required=True)
    pw.add_argument("--actor", required=True)
    pw.add_argument("--until", required=True)
    pw.add_argument("--reason", required=True)
    pw.set_defaults(func=cmd_wait)

    ppf = sub.add_parser("propose-fix")
    ppf.add_argument("--id", required=True)
    ppf.add_argument("--actor", required=True)
    ppf.add_argument("--cause", required=True)
    ppf.add_argument("--repro", required=True)
    ppf.add_argument("--paths", required=True)
    ppf.add_argument("--fix", required=True)
    ppf.add_argument("--proof", required=True)
    ppf.set_defaults(func=cmd_propose_fix)

    pcl = sub.add_parser("close")
    pcl.add_argument("--id", required=True)
    pcl.add_argument("--actor", required=True)
    pcl.add_argument("--reason", required=True)
    g = pcl.add_mutually_exclusive_group(required=True)
    g.add_argument("--superseded-by", default=None)
    g.add_argument("--provider-healthy", action="store_true")
    g.add_argument("--human-decided", action="store_true")
    g.add_argument("--no-probe-source", action="store_true")
    pcl.set_defaults(func=cmd_close)

    ph = sub.add_parser("hold")
    ph.add_argument("--provider", required=True)
    ph.add_argument("--actor", required=True)
    ph.add_argument("--reason", required=True)
    ph.set_defaults(func=cmd_hold)

    prl = sub.add_parser("release")
    prl.add_argument("--provider", required=True)
    prl.add_argument("--actor", required=True)
    prl.set_defaults(func=cmd_release)

    args = p.parse_args()
    if args.selftest:
        selftest()
        return 0
    if args.selftest_db:
        return selftest_db()
    if not getattr(args, "func", None):
        p.print_help()
        return 2
    for _attr in ("id", "superseded_by"):  # T-0734: every incident id argument accepts INC-<short>
        if getattr(args, _attr, None):
            full, err = resolve_incident_id(getattr(args, _attr))
            if err:
                print(err, file=sys.stderr)
                return 1
            setattr(args, _attr, full)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
