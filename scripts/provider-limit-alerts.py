#!/usr/bin/env python3
"""provider-limit-alerts.py — warn when a provider's FREE upstream quota is ~exhausted,
and (AP-5) turn real ledger traffic into a burn-rate forecast written durably into
provider_status, so "the quota is fine" and "we can't tell" are never the same value.

For every provider with a finite free tier (limit_type daily/monthly/hourly/credits/trial),
count real upstream calls (execution_ledger.provider_called=true) in the provider's reset window
and, at >=THRESHOLD% USED, open/update a GitHub issue (unchanged AP-4-era behavior — this stays
the durable log of the alert). Unlimited / rate_limited(0) skip. Runs hourly via cron.

AP-5 additions (~/AUTOPILOT-DESIGN-2026-09-03.md section G3, §4/§5 of the task): same pass also
computes burn_per_hour (calls in the last 3h / 3) and an exhaustion ETA from it, classifies a
`risk` level (NOINFO|NORMAL|ATTENTION|WARNING|CRITICAL|EXHAUSTED — E1's own enum) and writes
pct_remaining/burn_per_hour/exhaustion_eta/risk into the SAME provider_status row AP-3's probe
job reads and updates. That write IS the "emergency-polling flag" the task plan names — E1's own
docstring is explicit that Redis stays a cache in FRONT of provider_status, not a second place of
record, so this task does not invent a parallel Redis key for it.

Fable ruling-1 (attempt 2 REJECT, fixed this attempt):
1. G3.4 emergency mode now HAS a reader: `provider-health.job.ts` (AP-3, already built — the
   dependency existed, so "out of this task's file list" was not a valid reason to leave the flag
   unread) checks `provider_status.risk` before running a `cost_class=paid` probe and, at
   CRITICAL/EXHAUSTED, suppresses it (a real `probe_log` row written BY THAT JOB, not by this
   script) and falls back to a free HEAD check instead — see `probeOne`/`recordEmergencySuppressed`
   there. This script no longer writes its OWN "paid probes suppressed" probe_log row on
   CRITICAL/EXHAUSTED — it never suppressed anything itself, that line was a false record of an
   action that hadn't happened (the exact "two-worlds divergence" this whole project forbids, just inverted).
   It still opens/merges the QUOTA_LOW/QUOTA_EXHAUSTED incident, unchanged.
2. Risk classification now compares the EXACT (unrounded) pct_remaining, not the value already
   rounded for the `provider_status.pct_remaining` INTEGER column — see `compute_risk_for_usage`.
   Rounding first let e.g. 9.5% (lim=1000, remaining=95) round up to 10 and read as WARNING
   instead of CRITICAL (spec: pct<10). Rounding still happens, but only for what gets stored/shown.
3. A QUOTA_LOW/QUOTA_EXHAUSTED incident now has a path OUT of OPEN: when a provider's risk drops
   back below CRITICAL/EXHAUSTED (and is a genuine measurement, not NOINFO), any OPEN QUOTA_*
   incident for it is moved to VERIFYING — see `advance_quota_incidents_if_recovered`. AP-4's
   existing `advance_verifying()` (cron */10) then confirms it via the next real probe and either
   resolves it or bounces it to STUCK, the same F2 path every other incident kind already uses.
   Without this, only VERIFYING (via re-probe) ever reached RESOLVED, and QUOTA_* — never routed
   there by anything — stayed OPEN forever, so a resolved quota crunch and next month's fresh one
   would silently merge into the same stale incident (F2: RESOLVED is terminal, a new episode is a
   new incident).

NOINFO discipline (this task's central law, C0.3): a provider we could not measure this pass
(the ledger query itself failed) must never fall back to "0 used" — that would silently render as
100% remaining / risk=NORMAL, i.e. exactly the "no data == fine" bug the whole autopilot project
exists to prevent. See `usage is None` handling below — pre-AP-5 this script's local `psql()`
helper discarded the subprocess return code entirely, so a query failure WAS silently read as "0
rows" (every provider "at 0% used"). Fixed here by switching to autopilot_common.psql (returns
the exit code) and gating on it explicitly. NOINFO also never counts as "risk recovered" for the
QUOTA_* incident-closing path above (#3) — not knowing is not the same as knowing it's fine.

AP-9 addition (`818-autopilot-score-dashboard-api.md`, ~/AUTOPILOT-DESIGN-2026-09-03.md section
§20): reliability_score. §20's own prose assigns this step to "the limits script" ("a step in
the limits script"); AP-5's own knowledge entry explicitly deferred it here because the P-table's
AP-5 row never mentioned it, and its AP-9 row does ("src/routes/, nginx" — this file isn't listed
there either, but §20's literal instruction plus AP-5's own breadcrumb pointing straight at this
file is a stronger signal than a summary table's cell staying terse, same latitude AP-5 itself
used when it went on to touch `provider-health.job.ts` for G3.4's read side after Fable's ruling).
Computed over a 7-day window (§20's own window) via `compute_reliability_score()` (pure, see
`--selftest`) fed by one combined SQL query (`RELIABILITY_SQL`) joining `execution_ledger` (real
availability + p95 latency of successful real calls), `probe_log` (probe_uptime + the
auth-fail/rate-limit share of probe *errors*, sourced from `http_status` — captured on EVERY probe
kind regardless of its own `result` classification, so this reads real 401/403/429 codes even off
achievability-only HEAD probes) and `incidents` (day-granularity incident-free fraction, the one
component that is NEVER unmeasured — zero incidents in the window is real 0-day data, not a
missing measurement). Unmeasured components (no real traffic, no probes, no probe errors) are
EXCLUDED and the remaining weights renormalized (§20's own "unmeasured does not vote" law,
generalized past its one literal example of availability's weight moving onto probe_uptime when
there's no traffic) — see `compute_reliability_score`'s docstring. A provider with literally
nothing measurable in 7 days gets `reliability_score = NULL`, never a fabricated number.

"Daily calculation" (§20) on an hourly cron: rather than install a second schedule (this whole task
plan's C0.1 posture is "do not invent a new cash register"), a same-UTC-day marker file
(`_reliability_marker_path()`) makes the actual computation a no-op on every run after the first one
each day — the surrounding cron cadence stays exactly what AP-5 already left it at (not installed
in this sandbox either, same boundary every AP-1..AP-8 knowledge entry already documents). No new
`probe_log` row is written per provider for this step (unlike `update_provider_status_risk`'s ~65
finite-limit providers) — this pass runs for every one of the ~386 configured providers, and O's
own "≤5k probe_log rows/day" budget would not survive a 386-row-per-run addition on top of it.
"""
import base64
import calendar
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "autopilot"))
import autopilot_common as ap  # noqa: E402
import ops_issues  # noqa: E402

ROOT = "/home/apibase/apibase"
REPO = ops_issues.OPS_ISSUES_REPO
THRESHOLD = float(os.environ.get("LIMIT_ALERT_PCT", "90"))
LABEL = "limit-alert"

WINDOW = {"hourly": "hourly", "daily": "daily", "monthly": "monthly", "credits": "none", "trial": "none"}

# G3.2, literal thresholds (this project's own convention: constants live ONE place, not
# scattered magic numbers — see autopilot/config.py's F1 thresholds for the sibling example).
RISK_CRITICAL_ETA_H = 6
RISK_CRITICAL_PCT = 10
RISK_WARNING_ETA_H = 24
RISK_WARNING_PCT = 25
RISK_ATTENTION_PCT = 50

QUOTA_INCIDENT_KIND = {"EXHAUSTED": "QUOTA_EXHAUSTED", "CRITICAL": "QUOTA_LOW"}

# §20 reliability score weights, ONE place (same convention as RISK_* above).
RS_W_AVAILABILITY = 0.40
RS_W_PROBE_UPTIME = 0.15
RS_W_LATENCY = 0.10
RS_W_AUTH_OK = 0.10
RS_W_RL_OK = 0.10
RS_W_INCIDENT_FREE = 0.15
RS_LATENCY_FLOOR_MS = 1000.0
RS_LATENCY_SPAN_MS = 4000.0
RS_WINDOW_DAYS = 7

def _reliability_marker_path():
    """Read fresh every call, NOT bound to a module-level constant at import
    time — selftest_db() overrides AUTOPILOT_RELIABILITY_SCORE_MARKER via
    os.environ AFTER this module has already been imported (same reason
    autopilot_common's own PG_CONTAINER etc. need `importlib.reload(ap)` to
    pick up test overrides). A module-level constant here would have quietly
    kept pointing at the real ~/taskloop/state marker for the whole selftest,
    the exact "touched real state from a test" class of bug this project's
    disposable-container convention exists to prevent."""
    return os.environ.get(
        "AUTOPILOT_RELIABILITY_SCORE_MARKER",
        f"{os.environ.get('AUTOPILOT_TASKLOOP_ROOT', '/home/apibase/taskloop')}/state/autopilot-reliability-score.date",
    )


def gh(*args):
    return subprocess.run(["gh", *ops_issues.scrub_gh_args(args)], capture_output=True, text=True, cwd=ROOT)


# ---------------------------------------------------------------------------
# AP-5: burn rate / ETA / risk — pure functions, no I/O, so `--selftest` can
# exercise every branch (including the NOINFO-vs-zero one) without a DB.
# ---------------------------------------------------------------------------
def compute_eta_hours(remaining_count, burn_per_hour):
    """None means "can't say", not "never" and not "now" — both real answers
    on their own. burn_per_hour<=0 (no calls in the last 3h) genuinely means
    "not burning right now", which is also None (no failure implied, just no
    eta to compute — a quota that isn't being spent doesn't have an exhaustion
    date), never coerced to 0 or infinity."""
    if remaining_count is None or burn_per_hour is None:
        return None
    if burn_per_hour <= 0:
        return None
    return remaining_count / burn_per_hour


def classify_risk(pct_remaining, remaining_count, eta_hours):
    """G3.2 literal: EXHAUSTED (remaining=0) | CRITICAL (eta<6h OR pct<10) |
    WARNING (eta<24h OR pct<25) | ATTENTION (pct<50) | NORMAL; missing
    measurement = NOINFO, checked FIRST and never conflated with NORMAL (this
    task's own headline law) or with EXHAUSTED (None is not 0)."""
    if pct_remaining is None or remaining_count is None:
        return "NOINFO"
    if remaining_count <= 0:
        return "EXHAUSTED"
    if (eta_hours is not None and eta_hours < RISK_CRITICAL_ETA_H) or pct_remaining < RISK_CRITICAL_PCT:
        return "CRITICAL"
    if (eta_hours is not None and eta_hours < RISK_WARNING_ETA_H) or pct_remaining < RISK_WARNING_PCT:
        return "WARNING"
    if pct_remaining < RISK_ATTENTION_PCT:
        return "ATTENTION"
    return "NORMAL"


def compute_risk_for_usage(lim, used, burn3h_count):
    """Pure — the actual caller-side computation main() does per provider,
    extracted so its own ordering bug (Fable ruling-1 #2) has a --selftest
    that exercises the real call site, not just classify_risk() in isolation.

    Bug that lived here: `pct_remaining` was rounded to an int for the
    provider_status INTEGER column FIRST, and that already-rounded value was
    what got compared against the CRITICAL/WARNING thresholds. lim=1000,
    used=905 -> remaining=95 -> exact 9.5% -> round() -> 10 -> reads as
    WARNING (pct<25) instead of CRITICAL (pct<10), even though 9.5 is
    genuinely below 10. Fixed by classifying on `pct_remaining_exact` and
    rounding ONLY the copy returned for storage/display.

    Returns (remaining_count, pct_remaining_exact, pct_remaining, burn_per_hour, eta_hours, risk).
    """
    remaining_count = max(0, lim - used)
    pct_remaining_exact = (remaining_count / lim * 100) if lim > 0 else 100.0
    pct_remaining = round(pct_remaining_exact)  # INTEGER column / display only — NOT for classify_risk
    burn_per_hour = burn3h_count / 3.0
    eta_hours = compute_eta_hours(remaining_count, burn_per_hour)
    risk = classify_risk(pct_remaining_exact, remaining_count, eta_hours)
    return remaining_count, pct_remaining_exact, pct_remaining, burn_per_hour, eta_hours, risk


# ---------------------------------------------------------------------------
# AP-9 (§20): reliability score — pure functions, no I/O.
# ---------------------------------------------------------------------------
def _clamp01(x):
    return max(0.0, min(1.0, x))


def latency_score(p95_ms):
    """clamp(1 - (p95-1000ms)/4000ms, 0..1). None (no successful, latency-
    tagged measurement in the window) stays None — never defaulted to 0
    (which would read as "terrible latency", a claim never actually made) or
    1 (which would read as "confirmed fast", also never measured)."""
    if p95_ms is None:
        return None
    return _clamp01(1 - (p95_ms - RS_LATENCY_FLOOR_MS) / RS_LATENCY_SPAN_MS)


def compute_reliability_score(availability, probe_uptime, latency, auth_ok, rl_ok, incident_free):
    """§20 formula: score = 40*availability + 15*probe_uptime + 10*latency +
    10*auth_ok + 10*rl_ok + 15*incident_free (auth_ok/rl_ok are already
    "good" fractions, i.e. 1-auth_fail / 1-rl_pressure — see caller).

    `availability`/`probe_uptime`/`latency`/`auth_ok`/`rl_ok` are each a 0..1
    value or None ("unmeasured this window" — never assumed 0 or 1, §20's own
    "unmeasured does not vote"). `incident_free` is REQUIRED, never None —
    the caller must always be able to answer "how many of the last 7 days had
    an open incident", and zero incidents is real 0-day data, not a missing
    measurement.

    §20's own literal redistribution rule: no real traffic (`availability`
    is None) moves the full 0.40 weight onto `probe_uptime` specifically —
    checked FIRST, before the generic rule below. Every other still-None
    component is then simply dropped and the remaining weights renormalized
    to sum to 1 (the general form of the same law: an unmeasured input
    doesn't get to vote, but its absence also doesn't silently shrink what a
    100 actually means for the providers that DO have full data).

    Returns an int 0..100, or None if literally nothing was measurable this
    window (no traffic AND no probes AND no probe errors) — NOINFO, not a
    fabricated default score. `incident_free` alone is never enough to
    produce a score: an incident-free week says nothing if there is also no
    positive evidence the provider works at all."""
    weights = {
        "availability": RS_W_AVAILABILITY,
        "probe_uptime": RS_W_PROBE_UPTIME,
        "latency": RS_W_LATENCY,
        "auth_ok": RS_W_AUTH_OK,
        "rl_ok": RS_W_RL_OK,
        "incident_free": RS_W_INCIDENT_FREE,
    }
    values = {
        "availability": availability,
        "probe_uptime": probe_uptime,
        "latency": latency,
        "auth_ok": auth_ok,
        "rl_ok": rl_ok,
        "incident_free": incident_free,
    }

    if values["availability"] is None:
        weights["probe_uptime"] += weights.pop("availability")
        values.pop("availability")

    known = {k: v for k, v in values.items() if v is not None}
    if not known:
        return None
    # "carries real availability" gate: at least one of availability/
    # probe_uptime (the two "does it actually work" signals — the ONLY ones
    # that can independently carry the redistributed 0.40+0.15) must be
    # known. Without it, latency/auth_ok/rl_ok/incident_free alone would let
    # a provider that has NEVER been called or probed still score up to 100
    # off pure absence-of-evidence (a fresh/unknown provider is, by
    # definition, incident_free too) — exactly the "silence is not
    # health" law (C0.4) this whole autopilot exists to enforce, just
    # applied to a score instead of a heartbeat. In practice this is mostly
    # theoretical (latency/auth_ok/rl_ok are themselves derived from real
    # traffic/probes, so they're already None whenever this fires for real),
    # but the pure function must not rely on its caller to never pass that
    # combination.
    if "availability" not in known and "probe_uptime" not in known:
        return None
    total_w = sum(weights[k] for k in known)
    if total_w <= 0:
        return None
    score = sum(weights[k] * known[k] for k in known) / total_w * 100
    return round(_clamp01(score / 100) * 100)


# ---------------------------------------------------------------------------
# AP-5: durable writes (provider_status + probe_log + incidents). Gated on
# migration 0009 being deployed (schema_present, same gate incident-engine.py
# uses) — this script also runs the GH-issue path below on hosts that don't
# have the autopilot schema yet, so that legacy behavior must NOT be gated.
# ---------------------------------------------------------------------------
def update_provider_status_risk(provider, pct_remaining, burn_per_hour, eta_hours, risk):
    """Returns True iff a provider_status row existed and was updated. A
    missing row (AP-3 hasn't seeded/probed this provider yet) is logged and
    skipped, never fabricated here — provider_status's other columns (state,
    next_probe_at, probe_interval_s...) are AP-3's to own, not this script's
    to guess defaults for."""
    if eta_hours is not None:
        eta_ts = (datetime.now(timezone.utc) + timedelta(hours=eta_hours)).isoformat()
        eta_sql = f"{ap.sql_literal(eta_ts)}::timestamptz"
    else:
        eta_sql = "NULL"
    pct_sql = str(int(round(pct_remaining))) if pct_remaining is not None else "NULL"
    burn_sql = f"{burn_per_hour:.2f}" if burn_per_hour is not None else "NULL"
    out, rc = ap.psql(
        f"UPDATE provider_status SET pct_remaining = {pct_sql}, burn_per_hour = {burn_sql}, "
        f"exhaustion_eta = {eta_sql}, risk = {ap.sql_literal(risk)}, updated_at = now() "
        f"WHERE provider = {ap.sql_literal(provider)} RETURNING provider"
    )
    if rc != 0:
        ap.notice(f"provider-limit-alerts: risk write failed for {provider}: {out}")
        return False
    if not out:
        ap.notice(f"provider-limit-alerts: no provider_status row for {provider} yet "
                  f"(not probed/seeded by AP-3) — skipping risk write, not fabricating one")
        return False
    return True


def log_probe(provider, kind, result, detail):
    _, rc = ap.psql(
        f"INSERT INTO probe_log (provider, kind, result, detail) VALUES ("
        f"{ap.sql_literal(provider)}, {ap.sql_literal(kind)}, {ap.sql_literal(result)}, "
        f"{ap.sql_literal((detail or '')[:2000] or None)})"
    )
    if rc != 0:
        ap.notice(f"provider-limit-alerts: probe_log insert failed for {provider}/{kind}: {rc}")


WINDOW_TRUNC = {"hourly": "hour", "daily": "day", "monthly": "month"}


def _remaining_within_5pct(prev, cur):
    """T-0574: same episode = remaining_calls within +-5 % of the RESOLVED row's value (a provider
    still being called never has an identical count)."""
    if isinstance(prev, bool) or isinstance(cur, bool):
        return False
    if not isinstance(prev, (int, float)) or not isinstance(cur, (int, float)):
        return False
    return abs(cur - prev) <= 0.05 * abs(prev)


def quota_gate_suppresses(provider, kind, remaining_count, burn_per_hour, lim, lt):
    """T-0237 (QUOTA-LOW-LOOP-0930 ruling-1): episode gate in front of
    open_or_merge_incident. I3 dedup only sees live rows; a RESOLVED QUOTA_*
    whose evidence never changed (trial credits, burn 0) would otherwise
    reopen every hour and cost a fleet run per cycle. Returns True iff an
    incident must NOT be opened; every True is a notices.log line, never
    silence (C0.5). Any query/parse failure returns False (too noisy, never
    silently deduped) after a plain notice."""
    # Gate 1: money already asked for this provider.
    row, rc = ap.psql(
        f"SELECT incident_id, state FROM incidents WHERE provider = {ap.sql_literal(provider)} "
        f"AND kind = 'PAYMENT_REQUIRED' AND state <> 'RESOLVED' LIMIT 1"
    )
    if rc != 0:
        ap.notice(f"provider-limit-alerts: episode gate 1 query failed for {provider} (rc={rc}): "
                  f"{row!r} — opening {kind} anyway")
    elif row:
        inc_id, state = row.split(ap.SEP)[:2]
        ap.notice_dedup(
            inc_id, "QUOTA_MONEY_ASKED",
            f"silent: {kind} {provider} — PAYMENT_REQUIRED INC-{ap.short_id(inc_id)} is {state}, "
            f"quota fact recorded in provider_status/probe_log, no new incident (I1/J1) [QUOTA_MONEY_ASKED]")
        return True

    # Gate 2: same episode as the last RESOLVED incident.
    dk = ap.dedup_key(kind, provider)
    window_sql = ""
    if lt in WINDOW_TRUNC:
        window_sql = f"AND resolved_at >= date_trunc('{WINDOW_TRUNC[lt]}', now() at time zone 'UTC') "
    row, rc = ap.psql(
        f"SELECT incident_id, evidence::text, attempts::text FROM incidents "
        f"WHERE dedup_key = {ap.sql_literal(dk)} AND state = 'RESOLVED' {window_sql}"
        f"ORDER BY resolved_at DESC LIMIT 1"
    )
    if rc != 0:
        ap.notice(f"provider-limit-alerts: episode gate 2 query failed for {provider} (rc={rc}): "
                  f"{row!r} — opening {kind} anyway")
        return False
    if not row:
        return False
    try:
        inc_id, ev_txt, att_txt = row.split(ap.SEP)[:3]
        ev = json.loads(ev_txt)
        attempts = json.loads(att_txt)
        same = (
            ev.get("free_limit") == lim and ev.get("limit_type") == lt
            and _remaining_within_5pct(ev.get("remaining_calls"), remaining_count)
            and any(isinstance(a, dict) and a.get("action") == "resolve-request" for a in attempts)
        )
    except Exception as e:
        ap.notice(f"provider-limit-alerts: episode gate 2 could not parse prior {kind} row for "
                  f"{provider}: {e} — opening anyway")
        return False
    if not same:
        return False
    ap.notice_dedup(
        inc_id, "QUOTA_SAME_EPISODE",
        f"silent: {kind} {provider} — unchanged since INC-{ap.short_id(inc_id)} resolved "
        f"(remaining {remaining_count}/{lim}, within 5 % of the resolved row, fleet verdict recorded), same episode, "
        f"not reopening (F2) [QUOTA_SAME_EPISODE]")
    return True


def open_quota_incident(provider, risk, pct_remaining, remaining_count, burn_per_hour, eta_hours, lim, lt, used):
    kind = QUOTA_INCIDENT_KIND[risk]
    if quota_gate_suppresses(provider, kind, remaining_count, burn_per_hour, lim, lt):
        return
    eta_str = f"{eta_hours:.1f}h" if eta_hours is not None else "unknown (burn=0 right now)"
    evidence = {
        "risk": risk, "pct_remaining": pct_remaining, "remaining_calls": remaining_count,
        "free_limit": lim, "limit_type": lt, "used_this_window": used,
        "burn_per_hour": round(burn_per_hour, 2) if burn_per_hour is not None else None,
        "exhaustion_eta_hours": round(eta_hours, 2) if eta_hours is not None else None,
    }
    what = (f"{'quota exhausted' if risk == 'EXHAUSTED' else 'quota nearly exhausted'} "
            f"({pct_remaining}% remains, burn {burn_per_hour:.2f}/h, eta {eta_str})")
    try:
        ap.open_or_merge_incident(
            kind=kind, provider=provider, evidence=evidence, detected_by="limits",
            what=what, system_did="burn-rate risk classification (provider-limit-alerts.py, G3.2)",
        )
    except Exception as e:
        ap.notice(f"provider-limit-alerts: failed to open/merge {kind} incident for {provider}: {e}")


QUOTA_KINDS = ("QUOTA_LOW", "QUOTA_EXHAUSTED")


def advance_quota_incidents_if_recovered(provider, risk):
    """Fable ruling-1 #3 / N7 ("risk drops -> RESOLVED"): this script is the
    only place that knows a provider's burn-rate risk just fell back below
    CRITICAL/EXHAUSTED — AP-4's incident-engine only watches
    provider_status.state (F1, reachability), never .risk (G3.2), so nothing
    else will ever route a QUOTA_* incident out of OPEN. Moves any OPEN
    QUOTA_LOW/QUOTA_EXHAUSTED incident for this provider to VERIFYING — the
    SAME state AP-4's existing advance_verifying() (cron */10) already knows
    how to confirm (via the next real probe) into RESOLVED, or bounce to
    STUCK on a fresh failure. This function never resolves anything directly
    — it only proposes the recheck; the actual re-probe is what earns
    RESOLVED (C0.3: a classification pass is not itself a measurement).

    NOINFO is deliberately NOT a recovery signal here (see caller) — "we
    couldn't measure this pass" must never read as "the quota is fine now",
    the same law this whole task exists to enforce, just at the closing end
    of an incident instead of the opening end.
    """
    if risk in ("CRITICAL", "EXHAUSTED", "NOINFO"):
        return
    for kind in QUOTA_KINDS:
        dk = ap.dedup_key(kind, provider)
        row, rc = ap.psql(
            f"SELECT incident_id FROM incidents WHERE dedup_key = {ap.sql_literal(dk)} "
            f"AND (state = 'OPEN' OR (state = 'WAITING_HUMAN' AND operator_file IS NULL))"
        )  # T-0574: a parked QUOTA_* has no other exit (the health exit excludes it)
        if rc != 0 or not row:
            continue
        try:
            ap.transition_state(row, "VERIFYING")
            ap.note_incident(row, "provider-limit-alerts", "risk-recovered",
                              f"risk dropped to {risk} (below CRITICAL/EXHAUSTED) — moved to "
                              f"VERIFYING for re-probe confirmation (F2/N7)")
        except Exception as e:
            ap.notice(f"provider-limit-alerts: failed to advance {kind} incident {row} "
                      f"for {provider} to VERIFYING: {e}")


# ---------------------------------------------------------------------------
# T-11 (2026-09-05) / Fable ruling-1 decision D: a provider whose free tier is
# gone (free_limit=0, paid_balance=true) but who carries a real dollar cap
# (`billing.cap_usd_month` in provider-limits.json, e.g. Zyte's $100/mo PAYG
# plan) is invisible to the free_limit≤0-skips-entirely loop in main() below.
# This is the same risk machinery (compute_risk_for_usage/classify_risk,
# open_quota_incident/advance_quota_incidents_if_recovered), just fed dollars
# spent-vs-capped instead of calls used-vs-free_limit — classify_risk is unit-
# agnostic (a fraction is a fraction), so nothing about the classification
# itself needed to change, only what feeds it.
# ---------------------------------------------------------------------------
API_CONTAINER = os.environ.get("AUTOPILOT_API_CONTAINER", "apibase-api-1")


def get_provider_key(env_var_name):
    """Reads a provider API key from the running api container's OWN
    environment via `docker exec` — same "never read/print a secret in this
    script's own text" boundary as psql-over-docker-exec already applies to
    DB credentials in this file. Returns None (NOINFO upstream, never a
    fabricated empty-string call) if the container isn't running or the var
    isn't set there."""
    out = subprocess.run(
        ["docker", "exec", API_CONTAINER, "sh", "-c", f'printf %s "${env_var_name}"'],
        capture_output=True, text=True,
    )
    val = out.stdout.strip()
    return val or None


def load_billing_config():
    """provider -> billing dict, for providers whose provider-limits.json
    entry carries one (T-11 decision A) — pure file read, no DB."""
    with open(f"{os.path.dirname(os.path.abspath(__file__))}/../src/config/provider-limits.json") as f:
        cfg = json.load(f)
    return {p: c["billing"] for p, c in cfg.items() if isinstance(c.get("billing"), dict)}


ZYTE_STATS_API_KEY_VAR = "PROVIDER_KEY_ZYTE_STATS"


def zyte_billing_period_start(period_start_str, now=None):
    """Given provider-limits.json zyte.billing.period_start (an ISO date from
    the FIRST observed billing period, e.g. "2026-08-30") and the current
    time, return the start date of the billing period `now` falls in.

    Zyte's billing period rolls monthly on the same day-of-month as
    `period_start_str` (the "anchor day"), not on the 1st -- this org's
    period runs 2026-08-30..2026-09-30, so on 2026-09-15 the correct window
    start is still 2026-08-30, and only from 2026-09-30 onward does it become
    2026-09-30. Anchor days beyond a given month's length (e.g. anchor=30,
    February) clamp to that month's last day via calendar.monthrange, same
    as most billing systems -- untested against a real such month for this
    org (anchor=30 is at most 1 day off calendar-end anyway), but it is the
    documented, unsurprising behavior rather than a crash on invalid dates."""
    anchor_day = datetime.fromisoformat(period_start_str).day
    today = (now or datetime.now(timezone.utc)).date()

    def anchor_for(year, month):
        last_day = calendar.monthrange(year, month)[1]
        return datetime(year, month, min(anchor_day, last_day)).date()

    this_month_anchor = anchor_for(today.year, today.month)
    if today >= this_month_anchor:
        return this_month_anchor
    prev_month = today.month - 1 or 12
    prev_year = today.year if today.month > 1 else today.year - 1
    return anchor_for(prev_year, prev_month)


def fetch_zyte_stats_spend(organization_id, period_start=None):
    """GET zyte-api-stats.zyte.com — real cumulative spend for this billing
    period. Returns cost_microusd_total/1e6 (USD) or None on ANY failure
    (missing/wrong key, network, bad JSON).

    Fable ruling-4 REJECT: this used to read PROVIDER_KEY_ZYTE (the
    EXTRACTION key) here, and that key is confirmed (2026-09-05 probe, see
    provider-limits.json zyte.billing.stats_api) to 403 against the Stats
    API — Zyte's own docs call this a separate "dashboard API key". Reading
    the wrong variable meant the escalation this file opens (see
    maybe_escalate_billing_cap_noinfo below) was asking a human for a key
    with nowhere to land: even a correct dashboard key set as
    PROVIDER_KEY_ZYTE would have broken the scrape.* adapter, which DOES use
    that name for extraction calls. Fix: a DEDICATED variable name
    (ZYTE_STATS_API_KEY_VAR = "PROVIDER_KEY_ZYTE_STATS", read from the api
    container's own env exactly like every other provider key here) that
    exists ONLY for this Stats API call and nothing else reads or writes —
    the escalation text and provider-limits.json both name this constant
    literally, so "which variable" is never a second question the operator
    has to guess at. Still None (never coerced to 0 spend, which would read
    as "cap is fine" — the NOINFO-vs-0 bug this whole file's docstring is
    about, just for dollars instead of call counts) until that variable is
    actually set.

    T-0124 ruling-1 (2026-09-14) correction: "dashboard API key" is NOT
    anything on the Zyte API "API Access" page — that page only issues
    extraction-class keys, and docs.zyte.com/zyte-api/usage/stats says this
    call needs the credential from the organization's Settings page,
    https://app.zyte.com/o/<org_id>/settings, verbatim "your Zyte dashboard
    API key (not your Zyte API key)". A 2026-09-14 probe tried three
    different API-Access-page keys (ours, the account owner's, garbage) and
    got an identical 403 from all three — that only proves 403 doesn't
    discriminate within that wrong key class, it does NOT mean the endpoint
    refuses every credential. Nobody has yet tried a key copied from
    Settings. See provider-limits.json zyte.billing.stats_api for the full
    trail and the fallback (spend_source: "unmeasurable_external") if a
    genuine Settings-page key also 403s.

    INC-1a390694 human-done follow-up (2026-09-15): ruling-4 CONFIRMED live — a
    key copied from the Settings page (not API Access) got a real 200. That
    exposed this function was STILL wrong, just differently: it read
    `cost_microusd_total` off the response ROOT, but a live 200 body has root
    keys `["page", "page_size", "results", "total_result_count"]` and no
    `cost_microusd_total` at that level at all -- `data.get(...)` silently
    returned None on every real success too, same as every 403 before it, so
    the NOINFO streak would have continued even after auth started working.
    The real field lives at `results[N]["cost_microusd_total"]`, and it is a
    STRING ("233.00"), not a number -- dividing that directly would have
    raised TypeError from inside the try/except above, which only wraps
    urlopen()/json.loads(), not the arithmetic after it, so the first real
    200 would have crashed this whole run instead of degrading to NOINFO.
    Fixed here: sum `float(cost_microusd_total)` over every row in
    `results[]` (organization_id=937578 has returned exactly one row so far,
    but nothing in the docs promises that stays true), and page through
    `page`/`page_size`/`total_result_count` if a response ever spans more
    than one page -- untested against a real multi-page response (this org's
    traffic has never produced one), but `page` is the field name the API
    itself already reports, not a guessed parameter.

    T-11 Fable ruling-1 REJECT of the 2026-09-15 attempt (D3): the "5
    candidate parameters gave byte-identical responses" probe never tried the
    documented name. docs.zyte.com/zyte-api/usage/stats says the endpoint
    accepts `start_time`/`end_time` (ISO 8601) and "start_time ... defaults
    to 7 days in the past" -- that default is exactly why every guessed name
    (start_date, date_from, start, ...) looked like a no-op: the response
    genuinely doesn't change for THOSE names, but `start_time` does. Live
    differentiating control 2026-09-15 (same key, same org, same call):
    start_time=2026-08-30T00:00:00Z -> cost_microusd_total="932.00"/4 rows,
    no start_time (implicit 7-day default) -> "233.00"/1 row,
    start_time=garbage -> HTTP 422
    {"detail":{"query":{"start_time":["Not a valid datetime."]}}}. That is a
    real, working, differentiated parameter, not a guess. Fixed here: pass
    `start_time` = the start of the CURRENT monthly billing period, computed
    from `billing.period_start`'s day-of-month anchor (see
    zyte_billing_period_start below), so spend reported here always matches
    the window `cap_usd_month` applies to -- not the undocumented rolling
    7-day default, which would silently undercount against a monthly cap."""
    key = get_provider_key(ZYTE_STATS_API_KEY_VAR)
    if not key:
        return None
    auth = base64.b64encode(f"{key}:".encode()).decode()
    total_usd = 0.0
    page = 1
    rows_seen = 0
    start_time_param = ""
    if period_start:
        period_start_dt = zyte_billing_period_start(period_start)
        start_time_param = f"&start_time={period_start_dt.isoformat()}T00:00:00Z"
    while True:
        req = urllib.request.Request(
            f"https://zyte-api-stats.zyte.com/api/stats?organization_id={organization_id}&page={page}{start_time_param}",
            headers={"Authorization": f"Basic {auth}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read())
        except (urllib.error.URLError, urllib.error.HTTPError, json.JSONDecodeError, OSError, ValueError):
            return None
        results = data.get("results")
        if not isinstance(results, list):
            return None
        for row in results:
            raw = row.get("cost_microusd_total") if isinstance(row, dict) else None
            if raw is None:
                return None
            try:
                total_usd += float(raw) / 1_000_000.0
            except (TypeError, ValueError):
                return None
        rows_seen += len(results)
        total_count = data.get("total_result_count")
        page_size = data.get("page_size")
        more_pages = (
            results and isinstance(total_count, int) and isinstance(page_size, int)
            and rows_seen < total_count
        )
        if not more_pages:
            break
        page += 1
    return total_usd


def estimate_ledger_spend(rows, monthly_fee_usd):
    """T-NOP1112B: month-to-date dollar spend ESTIMATE for a keyed metered provider.
    rows = [(tool_id, upstream_cost_usd_or_None, calls_mtd)]. Returns None (never 0) when rows is
    empty or ANY row has an unknown cost: an unknown cost is NOINFO, not free. Otherwise
    sum(cost * calls) + monthly_fee_usd. Pure."""
    if not rows:
        return None
    total = 0.0
    for _tool_id, cost, calls in rows:
        if cost is None:
            return None
        total += float(cost) * int(calls)
    return total + float(monthly_fee_usd or 0)


def fetch_ledger_estimate_spend(provider, monthly_fee_usd, since=None):
    """ONE query: per tool of the provider, tools.upstream_cost_usd and the count of execution_ledger
    rows with provider_called = true since the start of the UTC month (every status: a failed call can
    be billed), or since `since` (a date, UTC) when given. Query failure -> None."""
    start = (f"{ap.sql_literal(since.isoformat())}::timestamp" if since
             else "date_trunc('month', now() at time zone 'UTC')")
    out, rc = ap.psql(
        "SELECT t.tool_id, coalesce(t.upstream_cost_usd::text, ''), count(el.tool_id) "
        "FROM tools t LEFT JOIN execution_ledger el ON el.tool_id = t.tool_id "
        "AND el.provider_called = true "
        f"AND el.created_at >= {start} "
        f"WHERE t.provider = {ap.sql_literal(provider)} GROUP BY t.tool_id, t.upstream_cost_usd"
    )
    if rc != 0:
        return None
    rows = []
    for line in out.splitlines():
        if not line:
            continue
        parts = line.split(ap.SEP)
        if len(parts) != 3:
            return None
        try:
            rows.append((parts[0], float(parts[1]) if parts[1] != "" else None, int(parts[2])))
        except ValueError:
            return None
    return estimate_ledger_spend(rows, monthly_fee_usd)


HALF_CAP_FRACTION = 0.5


def maybe_notify_half_cap(prov, spend_usd, lim_usd, now=None):
    """Edge-triggered: one Telegram message per provider per UTC month when the estimate first reaches
    >= 50 % of the cap. State: limit-alerts state file, key `halfcap:<provider>` -> "YYYY-MM". The
    month is recorded only after a successful send, so a failed send retries next run. Returns True
    iff a message was sent."""
    if lim_usd <= 0 or spend_usd < lim_usd * HALF_CAP_FRACTION:
        return False
    month = (now or datetime.now(timezone.utc)).strftime("%Y-%m")
    key = f"halfcap:{prov}"
    if _load_limit_state().get(key) == month:
        return False
    if DRY_RUN:
        return False
    if not ap.tg_send(ap.tg("billing_half_cap", provider=prov, spend=f"{spend_usd:.2f}", cap=f"{lim_usd:g}")):
        return False
    st = _load_limit_state()
    st[key] = month
    _save_limit_state(st)
    return True


# ---------------------------------------------------------------------------
# T-1131 (NIGHT-ONBOARD-1203 ruling-3 Q4): a prepaid balance that does not renew
# (billing.prepaid_usd + billing.prepaid_since, on top of spend_source
# ledger_estimate). Spent = EXHAUSTED, and it stays so over the month boundary:
# the state file holds the episode until prepaid_usd is raised or prepaid_since
# is moved, so neither a re-priced tool nor a dropped old partition restores it.
# ---------------------------------------------------------------------------
RISK_RANK = {"NORMAL": 0, "ATTENTION": 1, "WARNING": 2, "NOINFO": 3, "CRITICAL": 4, "EXHAUSTED": 5}
UNMET_DEMAND_INTERVAL_S = 7 * 24 * 3600
REDIS_CONTAINER = os.environ.get("AUTOPILOT_REDIS_CONTAINER", "apibase-redis-1")
QUOTA_REFUSED_KEY_PREFIX = "quota_refused:"  # written by src/services/quota-demand.service.ts


def prepaid_config(billing):
    """None when the two fields are not both present on a ledger_estimate provider. Otherwise
    (usd, since_date), or (None, None) when a value is unusable (-> NOINFO, never 0)."""
    if billing.get("spend_source") != "ledger_estimate":
        return None
    if billing.get("prepaid_usd") is None or billing.get("prepaid_since") is None:
        return None
    usd, since = billing["prepaid_usd"], billing["prepaid_since"]
    try:
        if isinstance(usd, bool) or not isinstance(usd, (int, float)) or not usd > 0:
            raise ValueError("prepaid_usd")
        return float(usd), datetime.strptime(since, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        return None, None


def _redis(*args):
    """stdout of one command against the live Redis, or None on any failure."""
    try:
        r = subprocess.run(["docker", "exec", REDIS_CONTAINER, "redis-cli", "-e", *args],
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout if r.returncode == 0 else None


def read_quota_refusals(provider):
    """(refused calls, distinct callers) since the episode started, or None when unreadable."""
    out = _redis("HVALS", QUOTA_REFUSED_KEY_PREFIX + provider)
    if out is None:
        return None
    try:
        counts = [int(v) for v in out.split()]
    except ValueError:
        return None
    return sum(counts), len(counts)


def assess_prepaid(prov, billing, now):
    """None = no prepaid balance configured. Otherwise a dict: risk, pct, spent, usd, since.
    Records the start and the end of an exhaustion episode in the state file."""
    cfg = prepaid_config(billing)
    if cfg is None:
        return None
    usd, since = cfg
    res = {"risk": "NOINFO", "pct": None, "spent": None, "usd": usd, "since": since}
    if usd is None:
        ap.notice(f"provider-limit-alerts: {prov} has an unusable prepaid_usd/prepaid_since -> NOINFO")
        return res
    spent = fetch_ledger_estimate_spend(prov, 0, since=since)
    if spent is not None:
        spent = round(spent, 8)
        _rem, _exact, res["pct"], _burn, _eta, res["risk"] = compute_risk_for_usage(usd, spent, 0)
        res["spent"] = spent

    st = _load_limit_state()
    key = f"prepaid:{prov}"
    ent = st.get(key) or {}
    kept = {k: v for k, v in ent.items() if k == "noticed_since"}  # survives the episode
    same_since = ent.get("since") == since.isoformat()
    open_episode = same_since and bool(ent.get("exhausted_at"))
    if open_episode and usd <= float(ent.get("usd", 0)):  # held until usd is raised or since moved
        res.update(risk="EXHAUSTED", pct=0, spent=ent.get("spent") if spent is None else spent)
    elif res["risk"] == "EXHAUSTED":
        if not open_episode:  # a new episode, not a too-small top-up
            ent = {**kept, "exhausted_at": now.timestamp()}
            if _redis("DEL", QUOTA_REFUSED_KEY_PREFIX + prov) is None:
                ap.notice(f"provider-limit-alerts: could not reset the refused-call count of {prov}")
        ent.update(since=since.isoformat(), usd=usd, spent=spent, incidents=[])
        st[key] = ent
        _save_limit_state(st)
    elif res["risk"] != "NOINFO" and ent.get("exhausted_at"):
        st[key] = kept
        _save_limit_state(st)
    return res


def maybe_notify_prepaid_exhausted(prov, bal, now):
    """One Telegram message per provider per prepaid_since value. Marked only after a successful
    send, so a failed query or send retries next run. Returns True iff a message was sent."""
    st = _load_limit_state()
    key = f"prepaid:{prov}"
    ent = st.get(key) or {}
    since = bal["since"].isoformat()
    if ent.get("noticed_since") == since:
        return False
    out, rc = ap.psql(
        "SELECT count(*) FILTER (WHERE el.provider_called), "
        "count(DISTINCT el.agent_id) FILTER (WHERE el.billing_status = 'PAID'), "
        "coalesce(sum(el.cost_usd) FILTER (WHERE el.billing_status = 'PAID'), 0) "
        "FROM execution_ledger el JOIN tools t ON t.tool_id = el.tool_id "
        f"WHERE t.provider = {ap.sql_literal(prov)} "
        f"AND el.created_at >= {ap.sql_literal(since)}::timestamp"
    )
    if rc != 0 or not out:
        ap.notice(f"provider-limit-alerts: prepaid notice query failed for {prov} (rc={rc})")
        return False
    calls, agents, revenue = out.split(ap.SEP)
    exhausted = datetime.fromtimestamp(float(ent.get("exhausted_at") or now.timestamp()), timezone.utc)
    text = ap.tg("billing_prepaid_exhausted", provider=prov, days=(exhausted.date() - bal["since"]).days,
                 calls=int(calls), agents=int(agents), revenue=f"{float(revenue):.2f}",
                 prepaid=f"{bal['usd']:g}")
    if not ap.tg_send(text):
        return False
    ent["noticed_since"] = since
    st[key] = ent
    _save_limit_state(st)
    return True


def maybe_notify_unmet_demand(prov, now):
    """At most one Telegram message per 7 days per exhausted provider: refused calls and distinct
    callers since exhaustion. Nothing when there are none. Returns True iff a message was sent."""
    st = _load_limit_state()
    key = f"prepaid:{prov}"
    ent = st.get(key) or {}
    if not ent.get("exhausted_at"):
        return False
    last = float(ent.get("demand_sent_at") or ent["exhausted_at"])
    if now.timestamp() - last < UNMET_DEMAND_INTERVAL_S:
        return False
    demand = read_quota_refusals(prov)
    if demand is None:
        ap.notice(f"provider-limit-alerts: refused-call count of {prov} is unreadable")
        return False
    calls, callers = demand
    if calls == 0 and callers == 0:
        return False
    exhausted = datetime.fromtimestamp(float(ent["exhausted_at"]), timezone.utc)
    if not ap.tg_send(ap.tg("billing_prepaid_demand", provider=prov, calls=calls, callers=callers,
                            since=exhausted.date().isoformat())):
        return False
    ent["demand_sent_at"] = now.timestamp()
    st[key] = ent
    _save_limit_state(st)
    return True


def open_prepaid_incident_once(prov, bal):
    """A spent balance lasts until someone buys a pack: one incident per episode and risk level, so a
    resolved one is not reopened every hour."""
    st = _load_limit_state()
    key = f"prepaid:{prov}"
    ent = st.get(key) or {}
    seen = ent.get("incidents") or []
    if bal["risk"] in seen:
        return
    open_quota_incident(prov, bal["risk"], bal["pct"], None, 0.0, None, bal["usd"], "prepaid_usd",
                        bal["spent"])
    ent["incidents"] = [*seen, bal["risk"]]
    st[key] = ent
    _save_limit_state(st)


def apply_prepaid_balance(prov, billing, cap_usd, cap_spend, now):
    """With a prepaid balance the provider's risk is the worse of the monthly cap and the balance,
    written once. False = not configured, or the result is NOINFO: the caller's own path writes."""
    bal = assess_prepaid(prov, billing, now)
    if bal is None:
        return False
    cap_risk, cap_pct = "NOINFO", None
    if cap_spend is not None:
        _rem, _exact, cap_pct, _burn, _eta, cap_risk = compute_risk_for_usage(cap_usd, cap_spend, 0)
    from_balance = RISK_RANK[bal["risk"]] >= RISK_RANK[cap_risk]
    risk, pct = (bal["risk"], bal["pct"]) if from_balance else (cap_risk, cap_pct)
    if bal["risk"] == "EXHAUSTED":
        maybe_notify_prepaid_exhausted(prov, bal, now)
        maybe_notify_unmet_demand(prov, now)
    if risk == "NOINFO":
        return False
    update_provider_status_risk(prov, pct, 0.0, None, risk)
    log_probe(prov, "usage_api", "OK",
              f"billing-cap spend_usd={cap_spend}/{cap_usd} prepaid spent={bal['spent']}/"
              f"{bal['usd']} since={bal['since']} pct_remaining={pct} risk={risk}")
    if risk not in ("CRITICAL", "EXHAUSTED"):
        advance_quota_incidents_if_recovered(prov, risk)
    elif from_balance:
        open_prepaid_incident_once(prov, bal)
    else:
        open_quota_incident(prov, risk, pct, None, 0.0, None, cap_usd, "monthly_usd_cap", cap_spend)
    return True


def check_billing_cap_risk(now=None):
    """For every provider with `billing.cap_usd_month` (a real dollar spending
    cap, not a free-call-count limit): fetch spend, classify risk via the
    SAME compute_risk_for_usage/classify_risk main() uses for free tiers, and
    write/incident exactly like main()'s own per-provider loop — this is
    intentionally the same machinery, just a different `used`/`lim` source.

    `now` (zz03-15/T-0215): forwarded untouched to
    maybe_apply_billing_cap_fallback_deadline's live-clock gate. Injectable
    ONLY for tests (main()'s real cron call leaves it None -> the actual
    current UTC time) — same convention as zyte_billing_period_start's own
    `now=None` a few functions up."""
    billing = load_billing_config()
    cap_providers = {p: b for p, b in billing.items() if b.get("cap_usd_month")}
    if not cap_providers:
        return

    schema_ok, missing = ap.schema_present()
    if DRY_RUN:
        schema_ok = False  # --dry-run: no DB writes, no GitHub writes, no state file writes
    elif not schema_ok:
        ap.notice(f"provider-limit-alerts: autopilot schema not deployed yet (missing {missing}) — "
                  f"skipping billing-cap risk writes this run")
        return

    for prov, b in cap_providers.items():
        lim_usd = float(b["cap_usd_month"])
        spend_usd = None
        if prov == "zyte" and b.get("organization_id"):
            spend_usd = fetch_zyte_stats_spend(b["organization_id"], b.get("period_start"))
        elif b.get("spend_source") == "ledger_estimate":
            # T-NOP1112B: calls x tools.upstream_cost_usd (+ monthly fee) from the ledger; None when any
            # cost is unknown or the query failed -> NOINFO below, never 0.
            spend_usd = fetch_ledger_estimate_spend(prov, b.get("monthly_fee_usd", 0))
            if spend_usd is not None and schema_ok:
                maybe_notify_half_cap(prov, spend_usd, lim_usd)
        # Other providers with cap_usd_month but no known fetch method: spend_usd
        # stays None -> NOINFO below, never fabricated as 0.

        # T-1131: a prepaid balance takes over the write; NOINFO falls through to the path below.
        if schema_ok and prepaid_config(b) is not None:
            if apply_prepaid_balance(prov, b, lim_usd, spend_usd, now or datetime.now(timezone.utc)):
                continue
            spend_usd = None

        if spend_usd is None:
            update_provider_status_risk(prov, None, None, None, "NOINFO")
            # zz03-15 / T-0215: distinguishes "the credential was never even
            # supplied, so no HTTP call happened" (no_key) from "a call ran
            # with a real credential and still failed" (attempted) -- see
            # maybe_apply_billing_cap_fallback_deadline below, which must
            # never read silence as a refusal.
            key_var = STATS_API_KEY_VAR_BY_PROVIDER.get(prov)
            probe_state = "attempted" if (key_var and get_provider_key(key_var)) else "no_key"
            # kind='usage_api': probe_log's CHECK constraint (migration 0009) doesn't
            # have a 'billing_cap' kind and this isn't worth its own migration -- this
            # IS a usage-vs-limit measurement, just dollars instead of call counts.
            log_probe(prov, "usage_api", "NOINFO",
                      f"billing-cap spend query failed/unavailable this run ({probe_state})")
            # Fable ruling-3: a PERSISTENT (not one-off) NOINFO streak on the one
            # dollar cap this system tracks must reach a human, not just sit in
            # provider_status.risk where nobody is watching for it going stale.
            streak = billing_cap_noinfo_streak(prov)
            # zz03-15: a named ruling deadline (provider-limits.json
            # billing.spend_source_fallback) fires BEFORE the streak check
            # below re-opens/renews the same WAITING_HUMAN ask forever --
            # once applied, the reason is recorded in code/probe_log, not by
            # silently switching off the reminder.
            fallback_applied = maybe_apply_billing_cap_fallback_deadline(prov, b, probe_state, streak, now=now)
            if streak >= BILLING_CAP_NOINFO_ESCALATION_RUNS and not fallback_applied:
                maybe_escalate_billing_cap_noinfo(prov, b, streak)
            continue

        _remaining, _exact, pct_remaining, burn_per_hour, eta_hours, risk = (
            compute_risk_for_usage(lim_usd, spend_usd, 0)  # no 3h-window spend signal yet -> burn/eta unknown, not 0
        )
        update_provider_status_risk(prov, pct_remaining, burn_per_hour, eta_hours, risk)
        log_probe(prov, "usage_api", "OK",
                  f"billing-cap spend_usd={spend_usd:.4f}/{lim_usd} pct_remaining={pct_remaining} risk={risk}")
        if risk in ("CRITICAL", "EXHAUSTED"):
            open_quota_incident(prov, risk, pct_remaining, None, burn_per_hour, eta_hours,
                                 lim_usd, "monthly_usd_cap", spend_usd)
        else:
            advance_quota_incidents_if_recovered(prov, risk)


# ---------------------------------------------------------------------------
# T-11 (2026-09-05) / Fable ruling-3 REJECT: check_billing_cap_risk() above
# already refuses to fabricate a 0/NORMAL when the spend fetch fails — but it
# wrote NOINFO to provider_status and a probe_log row and stopped there.
# Ruling-3 caught this live in prod: the ONE dollar cap this system tracks
# had been blind every single run since ruling-1, and nothing had ever told
# a human — "MANUAL_REQUIRED" sitting inside a JSON string and a journal
# entry is not a door, it's a note nobody was asked to read. This is the fix:
# a PERSISTENT (not one-off — a single network blip must not page anyone)
# NOINFO streak on a billing-cap provider opens through the SAME door
# email-intake.py's own N.18 "3 consecutive NOINFO days" already uses —
# kind=UNKNOWN, route_class HUMAN_GENERIC (config/autopilot/routing.json) —
# which is WAITING_HUMAN plus a REAL operator file (open_or_merge_incident's
# own OPERATOR_FILE_ROUTE_CLASSES path), not a GitHub issue nobody is on the
# hook to check.
#
# The streak is read from probe_log (kind='usage_api', already written every
# run by check_billing_cap_risk() above) rather than a second JSON state file
# — this project's own "do not invent a new cash register" (C0.1) applies here exactly
# like it did to AP-9's daily-marker choice earlier in this file: the durable
# history this needs to count already exists.
#
# Fable ruling-4 REJECT: the FIRST version of this escalation asked the
# operator for "a working key" without saying where it goes — and the code
# only ever read PROVIDER_KEY_ZYTE (the extraction key, confirmed 403 against
# Stats API), so a correct dashboard key had nowhere to land except a
# variable that would break scrape.* if overwritten. STATS_API_KEY_VAR_BY_PROVIDER
# below maps each billing-cap provider to the DEDICATED variable name its
# fetch function actually reads (see ZYTE_STATS_API_KEY_VAR next to
# fetch_zyte_stats_spend) — the escalation text quotes that literal name, so
# the door this opens has a lock the operator's key actually fits.
# ---------------------------------------------------------------------------
BILLING_CAP_NOINFO_ESCALATION_RUNS = 6  # hourly cron -> ~6h of persistent failure before paging a human

# provider -> the env var name (read via get_provider_key from the api
# container's own env) its spend-fetch function actually uses. A provider
# with a cap_usd_month but no entry here has no known fetch method AT ALL
# yet (not just a missing key) — the escalation text below says that instead
# of naming a variable that doesn't exist.
STATS_API_KEY_VAR_BY_PROVIDER = {"zyte": ZYTE_STATS_API_KEY_VAR}


def billing_cap_noinfo_streak(provider):
    """Trailing run of NOINFO `usage_api` probe_log rows for this provider,
    most-recent-first (same shape as email-intake.py's noinfo_streak — N.18
    — just read from the durable table this script already writes instead of
    a second state file). Fails to 0 (not escalating) on a query failure —
    an escalation is a real WAITING_HUMAN ask with an operator file, so the
    safe failure direction here is under-counting, not over-alerting."""
    rows, rc = ap.psql(
        f"SELECT result FROM probe_log WHERE provider = {ap.sql_literal(provider)} "
        f"AND kind = 'usage_api' ORDER BY ts DESC LIMIT {BILLING_CAP_NOINFO_ESCALATION_RUNS}"
    )
    if rc != 0 or not rows:
        return 0
    streak = 0
    for line in rows.splitlines():
        if line != "NOINFO":
            break
        streak += 1
    return streak


def maybe_escalate_billing_cap_noinfo(provider, billing, streak):
    """Opens (or, idempotently, notes a recurrence on) a WAITING_HUMAN
    incident asking the operator for whatever credential check_billing_cap_risk()
    is missing. Never touches the provider's billing/spend settings itself
    (⛔ boundary, T-11) — this only asks; ap.open_or_merge_incident's own
    dedup_key(kind, provider) makes re-running this every hour while the
    streak holds a no-op past the first WAITING_HUMAN + operator file."""
    key_var = STATS_API_KEY_VAR_BY_PROVIDER.get(provider)
    if key_var:
        reason = (f"billing-cap spend query has no working credential in {key_var} — see "
                  f"provider-limits.json {provider}.billing.stats_api for the specific 403/detail")
        if provider == "zyte":
            # T-0124 ruling-1 (2026-09-14): the prior wording just said "a
            # working key" and the operator understandably issued another
            # key from the Zyte API "API Access" page — that page only ever
            # issues extraction-class keys and none of them can work here
            # (docs.zyte.com/zyte-api/usage/stats requires the "dashboard
            # API key" from the ORGANIZATION SETTINGS page instead, a
            # different object). Name the exact page so this doesn't repeat.
            org_id = billing.get("organization_id", "")
            what_ask = (f"A working key for the Stats API is needed. Put it in the environment variable "
                        f"**{key_var}** in the api container (docker exec / .env); it is SEPARATE from the "
                        f"PROVIDER_KEY_ZYTE variable. PROVIDER_KEY_ZYTE is the extraction key and does not "
                        f"need to change. IMPORTANT (T-0124): this is NOT the key from the API Access page "
                        f"(app.zyte.com/o/{org_id}/api-access) - two different keys from there were already tried, "
                        f"both returned 403. It needs the value of the API key field on the organization Settings page: "
                        f"**https://app.zyte.com/o/{org_id}/settings** (the Zyte documentation calls this "
                        f"\"Zyte dashboard API key\", as opposed to \"Zyte API key\"). See "
                        f"provider-limits.json {provider}.billing.stats_api for details and the verification history.")
        else:
            what_ask = (f"A working key for the Stats API is needed. Put it in the environment variable "
                        f"**{key_var}** in the api container (docker exec / .env); it is SEPARATE from the "
                        f"PROVIDER_KEY_{provider.upper()} variable. PROVIDER_KEY_{provider.upper()} is "
                        f"the extraction key, already confirmed not to work (403 from the Stats API), and does "
                        f"not need to change. See provider-limits.json {provider}.billing.stats_api.")
    else:
        reason = (f"billing-cap spend query has no known fetch method implemented for {provider} "
                  f"yet (not just a missing key) — see provider-limits.json {provider}.billing "
                  f"if a stats_api URL is documented there")
        what_ask = (f"No way to fetch actual spend for the {provider} cap is implemented in code yet "
                    f"(usage_api). A manual check on the development side is needed, "
                    f"not just a key.")
    try:
        ap.open_or_merge_incident(
            kind="UNKNOWN", provider=provider, detected_by="limits",
            evidence={
                "noinfo_streak_runs": streak,
                "escalation_threshold_runs": BILLING_CAP_NOINFO_ESCALATION_RUNS,
                "cap_usd_month": billing.get("cap_usd_month"),
                "organization_id": billing.get("organization_id"),
                "reason": reason,
            },
            what=(f"{provider}: the only dollar cap (${billing.get('cap_usd_month')}/month) "
                  f"in the system has gone unmeasured for {streak} consecutive passes (usage_api probe_log). "
                  f"{what_ask}"),
            system_did="risk for this cap is written as NOINFO every hour (not NORMAL, not 0), "
                       "but before this incident nobody had been explicitly asked for the key (T-11 ruling-3/4)",
            actor="provider-limit-alerts",
        )
    except (AssertionError, RuntimeError) as e:
        ap.notice(f"provider-limit-alerts: failed to open billing-cap NOINFO-streak incident "
                  f"for {provider}: {e}")


# ---------------------------------------------------------------------------
# zz03-15 / T-0215: T-0124 ruling-1 named a hard deadline (2026-09-21) after
# which a billing-cap provider whose Stats API still refuses every credential
# should stop sitting in WAITING_HUMAN forever and flip to a declared
# `unmeasurable_external` state on its own. Fable's review of 0124 flagged
# that nothing was ever assigned to actually DO that flip once the date
# arrived -- maybe_escalate_billing_cap_noinfo above only ever ASKS a human,
# on a loop, with no exit. This is that executor.
#
# Two refusals are load-bearing here, both required by the brief that opened
# this task:
#   - The deadline lives in provider-limits.json as DATA (billing.
#     spend_source_fallback.deadline), and billing_cap_fallback_should_apply
#     below compares it against a LIVE read of the clock at call time
#     (`now=None` defaults to datetime.now(timezone.utc)) -- same injectable-
#     for-tests-only convention as zyte_billing_period_start(now=None)
#     earlier in this file. The gate re-evaluates every hourly run; it never
#     remembers a verdict decided when this code (or the config note) was
#     written ("the gate requires live hours").
#   - It only fires when `probe_state == "attempted"` -- an authenticated
#     call ran THIS run and still failed. A credential that was simply never
#     supplied ("no_key") produces the exact same NOINFO/None spend_usd as a
#     403 one line up in check_billing_cap_risk, so without this distinction
#     "nobody has answered yet" and "we asked and got refused" would be the
#     same input to this gate -- and silence would eventually roll the
#     billing-measurement state over by default, at any date, which is
#     exactly the failure mode boundary #4 of the brief forbids.
#
# Money-shaped facts may never get an AUTO/AUTO_NO_MODEL incident route
# (config/autopilot/routing.json's own LAW, enforced at load time) -- so this
# is deliberately NOT a new incident kind or a fleet task. It is reviewed,
# committed code (REVIEW: fable, same as every other zyte-specific branch in
# this file) taking a single, fully-pre-specified action, the same pattern
# advance_quota_incidents_if_recovered() above already uses to move an
# incident toward VERIFYING on its own recognizance -- never straight to
# RESOLVED (C0.3: a classification pass is not itself a measurement; the
# next real probe earns that).
#
# `spend_source` itself is NOT written into provider-limits.json at runtime.
# That file is human/fable-reviewed source (grep the repo: no script anywhere
# writes to it -- config/autopilot/routing.json's LAW exists for exactly this
# reason, keep money-shaped state out of anything an unattended cron can
# silently rewrite in the deployed tree without a commit). Instead the
# "applied" fact is recorded the same durable, no-new-table way probe_log
# already carries every other measurement (C0.1, "do not invent a new
# cash register"): a marker string in `detail` that zyte_fallback_marker_applied()
# greps for, making the whole thing idempotent across every run after the
# first.
# ---------------------------------------------------------------------------
def billing_cap_fallback_should_apply(fb, probe_state, now=None):
    """Pure gate, no DB -- kept separate from the incident/probe_log side
    effects in maybe_apply_billing_cap_fallback_deadline so the three worlds
    the brief's acceptance criteria names are plain asserts in selftest():
    deadline passed + a real attempted failure -> True; deadline not yet
    reached -> False (regardless of probe_state); no credential ever
    supplied -> False regardless of date. `fb` is the
    billing.spend_source_fallback dict from provider-limits.json (or None/
    absent, e.g. every provider except zyte today) -- no config for this
    provider means this never applies to it."""
    if not fb:
        return False
    if probe_state != "attempted":
        return False
    deadline = datetime.fromisoformat(fb["deadline"]).date()
    today = (now or datetime.now(timezone.utc)).date()
    return today >= deadline


def zyte_fallback_marker_applied(provider):
    """True once maybe_apply_billing_cap_fallback_deadline has already fired
    for this provider in some prior run -- read from probe_log (durable,
    already written every run by check_billing_cap_risk; no new table/column,
    C0.1) rather than a second state file. Fails to False (not idempotent) on
    a query failure, same "safe failure direction is under-counting, not a
    wrong skip" stance billing_cap_noinfo_streak already takes above --
    worst case this re-notes an already-open incident, it never re-fabricates
    a resolved one."""
    rows, rc = ap.psql(
        f"SELECT 1 FROM probe_log WHERE provider = {ap.sql_literal(provider)} "
        f"AND kind = 'usage_api' AND detail LIKE 'spend_source=%' LIMIT 1"
    )
    return rc == 0 and bool(rows.strip())


def maybe_apply_billing_cap_fallback_deadline(provider, billing, probe_state, streak, now=None):
    """Applies T-0124 ruling-1's deadline fallback exactly once, moving the
    provider's open billing-cap incident toward VERIFYING (never straight to
    RESOLVED -- see module comment above) and returning True so the caller
    skips re-opening/re-noting the ask-a-human escalation for a condition
    that's now handled a different way. Returns False whenever the gate
    doesn't apply (no config, deadline not reached, or a bare 'no_key' run) —
    the caller's normal escalation path runs unchanged in that case."""
    fb = billing.get("spend_source_fallback")
    if not billing_cap_fallback_should_apply(fb, probe_state, now):
        return False
    if zyte_fallback_marker_applied(provider):
        return True  # already applied in a prior run -- idempotent, no re-fire
    today = (now or datetime.now(timezone.utc)).date()
    reason = (f"{fb.get('ruling', 'deadline ruling')}: deadline {fb['deadline']} passed (observed "
              f"UTC {today.isoformat()}) with an authenticated Stats API call still failing this "
              f"run ({streak}-run NOINFO streak) -- spend_source={fb['target']} applied "
              f"automatically per the ruling, no human in the loop (zz03-15/T-0215).")
    log_probe(provider, "usage_api", "NOINFO", f"spend_source={fb['target']} {reason}")
    dk = ap.dedup_key("UNKNOWN", provider)
    row, rc = ap.psql(
        f"SELECT incident_id FROM incidents WHERE dedup_key = {ap.sql_literal(dk)} "
        f"AND state IN ('OPEN', 'WAITING_HUMAN')"
    )
    if rc == 0 and row:
        try:
            ap.transition_state(row, "VERIFYING")
            ap.note_incident(row, "provider-limit-alerts", "fallback-deadline-applied", reason)
        except Exception as e:
            ap.notice(f"provider-limit-alerts: failed to advance {provider} fallback incident "
                      f"{row} to VERIFYING: {e}")
    return True


# ---------------------------------------------------------------------------
# T-11 (2026-09-05) / Fable ruling-1 decision C: api2pdf-style auto-recharge —
# real money leaves the card with NO human in the loop each time. The balance
# itself isn't observable (no such endpoint in api2pdf's API/docs), so this
# derives spend from what OUR OWN execution_ledger.upstream_cost_usd captured
# (T-11 decision C.1, provider-call.stage.ts) — "derived, not observed",
# documented as such in every issue this opens. Issue-only: this never touches
# the provider's auto-recharge setting (⛔ boundary), it only tells a human
# spend looks higher than the recharge policy implies is normal.
# ---------------------------------------------------------------------------
def compute_recharge_count(spend_mtd_usd, starting_balance_usd, recharge_amount_usd, trigger_below_usd):
    """floor((spend - starting_balance + 2*trigger_below) / recharge_amount),
    floored at 0. The `2*trigger_below` fudge exists because a recharge fires
    when balance crosses BELOW trigger_below, not at exactly 0 — so the
    balance actually consumed per recharge cycle is `recharge_amount +
    trigger_below` give or take, and this stays a conservative (undercounts
    rather than overcounts) approximation. Never negative — spend below the
    starting balance means zero recharges, not a fabricated negative count."""
    if recharge_amount_usd <= 0:
        return 0
    raw = (spend_mtd_usd - starting_balance_usd + 2 * trigger_below_usd) / recharge_amount_usd
    return max(0, int(raw // 1))


def check_auto_recharge_spend():
    """For every provider with `billing.auto_recharge` (T-11 decision C.3):
    spend_mtd from real ledger data, two thresholds (imminent / over-policy),
    issue only — never an incident kind (no new enum value, per this task's
    own boundary), never a provider-side action."""
    billing = load_billing_config()
    recharge_providers = {p: b for p, b in billing.items() if isinstance(b.get("auto_recharge"), dict)}
    if not recharge_providers:
        return

    for prov, b in recharge_providers.items():
        recharge = b["auto_recharge"]
        starting_balance = float(b.get("starting_balance_usd", 0))
        recharge_amount = float(recharge.get("amount_usd", 0))
        trigger_below = float(recharge.get("trigger_below_usd", 0))
        max_per_month = int(recharge.get("max_per_month", 0))
        # Fable ruling-4 (minor, non-REJECT point #3): execution_ledger.upstream_cost_usd
        # only ever holds PER-CALL cost the provider reported (api2pdf's `cost` field) —
        # it never includes the flat monthly_fee_usd account charge, which is real spend
        # too. Adding it here means the threshold/recharge-count math sees the same total
        # the card actually gets billed, not an amount silently short by $1/mo.
        monthly_fee = float(b.get("monthly_fee_usd", 0))

        rows, rc = ap.psql(
            f"""SELECT COALESCE(SUM(el.upstream_cost_usd), 0) FROM execution_ledger el
                JOIN tools t ON t.tool_id = el.tool_id
                WHERE t.provider = {ap.sql_literal(prov)}
                  AND el.created_at >= date_trunc('month', now() at time zone 'UTC')"""
        )
        if rc != 0:
            ap.notice(f"provider-limit-alerts: spend_mtd query failed for {prov}: {rows!r} — skipping this run")
            continue
        spend_mtd_ledger = float(rows) if rows else 0.0
        spend_mtd = spend_mtd_ledger + monthly_fee

        over_policy_threshold = starting_balance + recharge_amount * max_per_month
        recharges = compute_recharge_count(spend_mtd, starting_balance, recharge_amount, trigger_below)

        if spend_mtd >= over_policy_threshold:
            title = f"Spend: {prov} over policy"
        elif spend_mtd >= starting_balance:
            title = f"Spend: {prov} first recharge imminent"
        else:
            continue

        r = gh("issue", "list", "--repo", REPO, "--state", "open", "--search", f"Spend: {prov} in:title",
               "--limit", "20", "--json", "number,title")
        try:
            existing = {i["title"] for i in json.loads(r.stdout or "[]")}
        except Exception:
            existing = set()
        if title in existing:
            print(f"skip (already open): {title}")
            continue
        body = (
            f"Provider `{prov}`'s spend this month is **${spend_mtd:.4f}** — "
            f"${spend_mtd_ledger:.4f} per-call (`execution_ledger.upstream_cost_usd`, real cost "
            f"the provider itself reported) + ${monthly_fee:.2f}/mo flat account fee — against a "
            f"starting balance of ${starting_balance:.2f} + auto-recharge of ${recharge_amount:.2f} "
            f"per ${trigger_below:.2f}-balance trigger (policy: {max_per_month}/month).\n\n"
            f"Estimated recharges this month: **{recharges}** (derived from spend, NOT observed — "
            f"there is no balance-read endpoint). Auto-recharge is real money leaving the card "
            f"with no human in the loop each time; this issue does not and will not change that "
            f"setting (operator-only). Auto-detected by provider-limit-alerts (hourly)."
        )
        r = gh("issue", "create", "--repo", REPO, "--title", title, "--body", body)
        ok = r.returncode == 0
        print(f"{'created' if ok else 'FAILED'}: {title} -> {(r.stdout or r.stderr).strip().splitlines()[-1] if (r.stdout or r.stderr) else ''}")


# ---------------------------------------------------------------------------
# T-11 (2026-09-05) / Fable ruling-2 REJECT #1: a provider with a `billing`
# block (T-11 decision A -- confirmed real paid billing, see provider-limits.json)
# but NO `cap_usd_month` (e.g. api2pdf: pay-per-use + auto-recharge, no monthly
# dollar ceiling at all) falls into a gap between the two loops above:
#   - main()'s free-tier loop skips it (free_limit<=0, paid_balance=true), and
#   - check_billing_cap_risk() only looks at providers WITH cap_usd_month.
# So a QUOTA_EXHAUSTED incident / provider_status.risk=EXHAUSTED opened back
# when the provider genuinely ran out of FREE calls (before the operator paid)
# has no path out — ruling-2 caught this live in prod for api2pdf (1bb3d14d)
# and zyte would have hit the identical gap were it not for cap_usd_month.
# A provider with confirmed billing and no monthly cap cannot run out the way
# a free-tier counter does — that absence-of-a-ceiling IS a real, current
# measurement (not NOINFO), so it is safe to write risk=NORMAL and let the
# EXISTING advance_quota_incidents_if_recovered/advance_verifying() path (F2)
# close any stale QUOTA_* incident through the normal re-probe confirmation,
# instead of touching incident rows directly here.
# ---------------------------------------------------------------------------
def check_uncapped_billing_recovery():
    billing = load_billing_config()
    uncapped = {p: b for p, b in billing.items() if not b.get("cap_usd_month")}
    if not uncapped:
        return

    schema_ok, missing = ap.schema_present()
    if not schema_ok:
        ap.notice(f"provider-limit-alerts: autopilot schema not deployed yet (missing {missing}) — "
                  f"skipping uncapped-billing recovery writes this run")
        return

    for prov in uncapped:
        update_provider_status_risk(prov, 100, 0.0, None, "NORMAL")
        log_probe(prov, "usage_api", "OK",
                  "confirmed paid billing (provider-limits.json billing block present), "
                  "no monthly $ cap configured -- quota risk NORMAL (T-11 ruling-2 #1)")
        advance_quota_incidents_if_recovered(prov, "NORMAL")


# ---------------------------------------------------------------------------
# AP-9 (§20): reliability score — durable write. Driven off `provider_status`
# (not `tools`/`probe_log`/`incidents` directly) because that's the row this
# writes into, and AP-3's `ensureSeeded()` already guarantees every
# configured provider has one — same "row must already exist, never
# fabricated" posture as `update_provider_status_risk` above.
# ---------------------------------------------------------------------------
RELIABILITY_SQL = f"""
WITH ledger_stats AS (
  SELECT t.provider,
    COUNT(el.execution_id) FILTER (WHERE el.provider_called) AS calls_total,
    COUNT(el.execution_id) FILTER (
      WHERE el.provider_called AND el.status IN ('success','shared_success','provider_success')
    ) AS calls_success,
    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY el.latency_ms) FILTER (
      WHERE el.provider_called AND el.status IN ('success','shared_success','provider_success')
        AND el.latency_ms IS NOT NULL
    ) AS p95_latency_ms
  FROM tools t
  LEFT JOIN execution_ledger el
    ON el.tool_id = t.tool_id AND el.created_at >= now() - interval '{RS_WINDOW_DAYS} days'
  GROUP BY t.provider
),
probe_stats AS (
  SELECT provider,
    COUNT(*) FILTER (WHERE result = 'OK') AS probe_ok,
    COUNT(*) FILTER (WHERE result IN ('FAIL_TRANSIENT','FAIL_DETERMINISTIC')) AS probe_err,
    COUNT(*) FILTER (
      WHERE result IN ('FAIL_TRANSIENT','FAIL_DETERMINISTIC') AND http_status IN (401, 403)
    ) AS auth_fail_n,
    COUNT(*) FILTER (
      WHERE result IN ('FAIL_TRANSIENT','FAIL_DETERMINISTIC') AND http_status = 429
    ) AS rl_n
  FROM probe_log
  WHERE ts >= now() - interval '{RS_WINDOW_DAYS} days'
  GROUP BY provider
)
SELECT
  ps.provider,
  COALESCE(l.calls_total, 0), COALESCE(l.calls_success, 0), l.p95_latency_ms,
  COALESCE(pr.probe_ok, 0), COALESCE(pr.probe_err, 0),
  COALESCE(pr.auth_fail_n, 0), COALESCE(pr.rl_n, 0),
  (
    SELECT COUNT(*) FROM generate_series(
      date_trunc('day', now() - interval '{RS_WINDOW_DAYS - 1} days'), date_trunc('day', now()), interval '1 day'
    ) AS d
    WHERE EXISTS (
      -- Per-day "was this incident open on day d", from timestamps alone --
      -- NOT `i.state <> 'RESOLVED'` (Fable ruling-1 REJECT #2): that read
      -- today's state, so the instant an incident resolves, every day it
      -- was open inside the window vanished from the count retroactively
      -- (score jumps to "incident-free" the moment you fix the thing,
      -- contradicting §20's day-granularity definition). `resolved_at`
      -- IS NULL while still open and gets set exactly once, on the
      -- RESOLVED transition (transition_state()) -- so "open on day d" is
      -- just "existed by day d and wasn't yet resolved as of day d",
      -- true regardless of what the row's CURRENT state is now.
      SELECT 1 FROM incidents i WHERE i.provider = ps.provider
        AND i.created_at <= d + interval '1 day' AND (i.resolved_at IS NULL OR i.resolved_at >= d)
    )
  ) AS open_days
FROM provider_status ps
LEFT JOIN ledger_stats l ON l.provider = ps.provider
LEFT JOIN probe_stats pr ON pr.provider = ps.provider
"""


def compute_and_write_reliability_scores():
    """Runs RELIABILITY_SQL once, computes compute_reliability_score() per
    row, UPSERTs (well, UPDATEs — the row always exists per this section's
    own docstring) provider_status.reliability_score. Returns the number of
    providers successfully written (0 on a query failure, logged via
    ap.notice — never silently skipped)."""
    rows, rc = ap.psql(RELIABILITY_SQL)
    if rc != 0:
        ap.notice(f"provider-limit-alerts: reliability-score query failed (rc={rc}): {rows!r} — "
                  f"skipping this run, not fabricating scores")
        return 0
    n = 0
    for line in rows.splitlines():
        if not line:
            continue
        (provider, calls_total, calls_success, p95, probe_ok, probe_err,
         auth_fail_n, rl_n, open_days) = line.split(ap.SEP)
        calls_total_i, calls_success_i = int(calls_total), int(calls_success)
        probe_ok_i, probe_err_i = int(probe_ok), int(probe_err)

        availability = (calls_success_i / calls_total_i) if calls_total_i > 0 else None
        probe_uptime = (probe_ok_i / (probe_ok_i + probe_err_i)) if (probe_ok_i + probe_err_i) > 0 else None
        latency = latency_score(float(p95)) if p95 else None
        auth_ok = (1 - int(auth_fail_n) / probe_err_i) if probe_err_i > 0 else None
        rl_ok = (1 - int(rl_n) / probe_err_i) if probe_err_i > 0 else None
        incident_free = 1 - min(1.0, int(open_days) / RS_WINDOW_DAYS)

        score = compute_reliability_score(availability, probe_uptime, latency, auth_ok, rl_ok, incident_free)
        score_sql = str(score) if score is not None else "NULL"
        # ZZ-03-03: reliability_calculated_at is set in this SAME UPDATE, every
        # run, whether score_sql came out NULL or a real number -- "we just
        # computed it (and found nothing measurable)" is still a completed
        # calculation, not a missing one, and quality.provider.score_as_of
        # (03-SPECIFICATION.md Q-1) needs to say so rather than staying stuck
        # on whenever this provider last had SOME other column touched.
        _out, urc = ap.psql(
            f"UPDATE provider_status SET reliability_score = {score_sql}, "
            f"reliability_calculated_at = now(), updated_at = now() "
            f"WHERE provider = {ap.sql_literal(provider)}"
        )
        if urc != 0:
            ap.notice(f"provider-limit-alerts: reliability_score write failed for {provider}")
            continue
        n += 1
    return n


def _reliability_score_already_ran_today():
    """§20 says "daily calc"; this script's own cron is hourly (unchanged —
    C0.1's "do not invent a new cash register" argues against a second schedule for
    one more column). A same-UTC-day marker file makes every run after the
    first one each day a cheap no-op instead of recomputing 24x. Fails OPEN
    on any read problem (missing file, bad content, permission error) —
    "unsure whether it ran today" must mean "compute it", never "skip it
    forever", the same asymmetry every other suppression check in this
    module already applies to SKIPPED_BUDGET/etc."""
    try:
        with open(_reliability_marker_path()) as f:
            return f.read().strip() == datetime.now(timezone.utc).date().isoformat()
    except Exception:
        return False


def _mark_reliability_score_ran_today():
    try:
        marker_path = _reliability_marker_path()
        os.makedirs(os.path.dirname(marker_path), exist_ok=True)
        with open(marker_path, "w") as f:
            f.write(datetime.now(timezone.utc).date().isoformat())
    except Exception:
        pass  # non-fatal — worst case this recomputes again next run, never a correctness bug


DRY_RUN = "--dry-run" in sys.argv
COMMENT_MIN_INTERVAL_S = 24 * 3600


def _limit_state_path():
    return os.environ.get(
        "LIMIT_ALERT_STATE",
        f"{os.environ.get('AUTOPILOT_TASKLOOP_ROOT', '/home/apibase/taskloop')}/state/limit-alerts-state.json",
    )


def _load_limit_state():
    try:
        st = json.load(open(_limit_state_path()))
        return st if isinstance(st, dict) else {}
    except Exception:
        return {}


def _save_limit_state(st):
    path = _limit_state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def limit_moot(prov):
    """T-0337: a provider with 0 tools in status <> 'unavailable' has no live quota to protect."""
    return ap.provider_is_retired(prov)


def limit_marker(prov):
    return f"<!-- limit-alert:{prov} -->"


class GhListError(Exception):
    pass


def _gh_json(*args):
    """Parsed JSON list; raises GhListError on a failed gh call so callers never mistake
    an outage for "no open issue" (that is how #362 duplicated #156)."""
    r = gh(*args)
    if r.returncode != 0:
        raise GhListError((r.stderr or "gh failed")[:120])
    try:
        v = json.loads(r.stdout or "[]")
    except Exception as e:
        raise GhListError(f"bad json: {e}")
    if not isinstance(v, list):
        raise GhListError("unexpected gh output")
    return v


def find_open_limit_issue(prov, disp):
    """Open issue for this provider: by body marker first, then by the legacy title shape
    ("Limit <pct>%: <display> (") for issues opened before the marker existed."""
    mk = limit_marker(prov)
    for i in _gh_json("issue", "list", "--repo", REPO, "--state", "open", "--search",
                      f'"limit-alert:{prov}" in:body', "--limit", "100", "--json", "number,body"):
        if mk in (i.get("body") or ""):
            return i["number"]
    for i in _gh_json("issue", "list", "--repo", REPO, "--state", "open", "--search",
                      "Limit in:title", "--limit", "100", "--json", "number,title"):
        t = i.get("title") or ""
        if t.startswith("Limit ") and f"{disp} (" in t:
            return i["number"]
    return None


def sync_limit_issues(alerts, now=None):
    """One open issue per provider, found by body marker. Existing issue -> at most one comment
    per 24 h, never a second issue. used% > 100 (raw counters disagree with the configured
    limit) alerts once per distinct raw values, tracked in the state file."""
    now = time.time() if now is None else now
    st = _load_limit_state()
    for prov, disp, used, lim, lt, pct in alerts:
        raw = f"{used}/{lim}/{lt}"
        ent = st.get(prov) or {}
        if pct > 100 and ent.get("raw") == raw:
            print(f"skip (over 100% on unchanged raw numbers {raw}): {disp}")
            continue
        try:
            found = find_open_limit_issue(prov, disp)
            known = ent.get("issue")
            if not found and known:
                # search index can lag; confirm the remembered issue directly before creating
                r = gh("issue", "view", str(known), "--repo", REPO, "--json", "state")
                if r.returncode != 0:
                    raise GhListError(f"issue view #{known} failed")
                if json.loads(r.stdout or "{}").get("state") == "OPEN":
                    found = known
        except GhListError as e:
            print(f"skip (gh lookup failed, not creating: {e}): {disp}")
            continue
        raw_text = (f"Raw numbers: used={used}, free_limit={lim}, window={lt}. "
                    f"Unit source: src/config/provider-limits.json (free_limit/limit_type) vs "
                    f"execution_ledger rows with provider_called=true in the {lt} window.")
        if found:
            if now - float(ent.get("last_action", 0)) < COMMENT_MIN_INTERVAL_S:
                print(f"skip (commented <24h ago, #{found}): {disp} {pct}%")
                continue
            if DRY_RUN:
                print(f"would comment on #{found}: {disp} {pct}% ({used}/{lim} {lt})")
                continue
            r = gh("issue", "comment", str(found), "--repo", REPO,
                   "--body", f"Update: **{pct}%** ({used} / {lim} calls, {lt} window).\n\n{raw_text}")
            if r.returncode == 0:
                st[prov] = {"raw": raw, "last_action": now, "issue": found}
            print(f"commented on #{found}: {disp} {pct}%")
            continue
        title = f"Limit {pct}%: {disp} ({used}/{lim} {lt})"
        if DRY_RUN:
            print(f"would create: {title}")
            continue
        body = (f"{limit_marker(prov)}\n"
                f"Provider **{disp}** (`{prov}`) free upstream quota is at **{pct}%** "
                f"({used} / {lim} calls, {lt} window).\n\n{raw_text}\n\n"
                + ("Usage is above 100% of the configured limit: the configured limit or the unit is "
                   "probably wrong. This alerts once per distinct raw numbers.\n\n" if pct > 100 else "")
                + "At 100% the upstream starts rejecting / charging. Options: add a paid plan + funds, "
                  "rotate to a backup provider, or throttle. Auto-detected by provider-limit-alerts (hourly). "
                  f"Resets on the {lt} boundary.")
        r = gh("issue", "create", "--repo", REPO, "--title", title, "--body", body)
        if r.returncode == 0:
            m = re.search(r"/issues/(\d+)", r.stdout or "")
            st[prov] = {"raw": raw, "last_action": now, **({"issue": int(m.group(1))} if m else {})}
        print(f"created: {title} -> {r.stdout.strip().splitlines()[-1] if r.stdout else r.stderr[:80]}")
    if not DRY_RUN:
        _save_limit_state(st)


def main():
    cfg = json.load(open(f"{ROOT}/src/config/provider-limits.json"))

    # One pass: per-provider call counts in each window (real upstream hits only).
    # `usage is None` (query failed) is a DISTINCT state from `usage == {}` (query
    # ran fine, found nothing) — the former is NOINFO for every provider, the
    # latter is real "0 calls" data for providers not present in the dict.
    rows, rc = ap.psql("""
      SELECT t.provider,
        count(*) FILTER (WHERE el.created_at >= now() - interval '1 hour') AS h,
        count(*) FILTER (WHERE el.created_at >= now() - interval '3 hours') AS h3,
        count(*) FILTER (WHERE el.created_at >= date_trunc('day',   now() at time zone 'UTC')) AS d,
        count(*) FILTER (WHERE el.created_at >= date_trunc('month', now() at time zone 'UTC')) AS m,
        count(*) AS total
      FROM execution_ledger el JOIN tools t ON t.tool_id = el.tool_id
      WHERE el.provider_called = true
      GROUP BY t.provider
    """)
    if rc != 0:
        ap.notice(f"provider-limit-alerts: usage query failed (rc={rc}): {rows!r} — "
                  f"treating as NOINFO for every provider this run, not silently 0")
        usage = None
    else:
        usage = {}
        for line in rows.splitlines():
            if not line:
                continue
            p, h, h3, d, m, tot = line.split(ap.SEP)
            usage[p] = {"hourly": int(h), "burn3h": int(h3), "daily": int(d),
                        "monthly": int(m), "none": int(tot)}

    schema_ok, missing = ap.schema_present()
    if DRY_RUN:
        schema_ok = False  # --dry-run: no provider_status / probe_log / reliability writes
    elif not schema_ok:
        ap.notice(f"provider-limit-alerts: autopilot schema not deployed yet (missing {missing}) — "
                  f"skipping risk/probe_log/incident writes this run, GH-issue alerting unaffected")

    alerts = []
    finite_providers = 0
    for prov, c in cfg.items():
        lt = c.get("limit_type")
        lim = int(c.get("free_limit") or 0)
        if lt not in WINDOW or lim <= 0:
            continue
        if c.get("retired"):
            ap.notice_dedup(f"retired:{prov}", "RETIRED_SKIP",
                            f"silent: provider-limit-alerts {prov} — retired in provider-limits.json, "
                            f"skipping risk write/probe_log/incident/GH issue (T-0237 gate 3)")
            continue
        if (c.get("billing") or {}).get("spend_source") == "ledger_estimate":
            # T-NOP1112B order proof: the monthly dollar cap (check_billing_cap_risk, later in this run) is
            # the ONLY writer of provider_status.risk for such a provider.
            continue
        finite_providers += 1

        if usage is None:
            if schema_ok:
                update_provider_status_risk(prov, None, None, None, "NOINFO")
                log_probe(prov, "usage_api", "NOINFO", "usage query failed this run — no measurement")
            continue

        row = usage.get(prov)
        used = row[WINDOW[lt]] if row else 0  # genuinely 0 real calls -- real data, not NOINFO
        pct_used = used / lim * 100
        if pct_used >= THRESHOLD:
            if limit_moot(prov):
                print(f"{prov}: limit moot: all tools unavailable")
            else:
                alerts.append((prov, c.get("display_name", prov), used, lim, lt, round(pct_used)))

        remaining_count, _pct_exact, pct_remaining, burn_per_hour, eta_hours, risk = (
            compute_risk_for_usage(lim, used, row["burn3h"] if row else 0)
        )

        if schema_ok:
            update_provider_status_risk(prov, pct_remaining, burn_per_hour, eta_hours, risk)
            log_probe(prov, "usage_api", "OK",
                      f"pct_remaining={pct_remaining} remaining={remaining_count}/{lim} "
                      f"burn/h={burn_per_hour:.2f} eta_h={eta_hours} risk={risk}")
            if risk in ("CRITICAL", "EXHAUSTED"):
                # NOTE: this script does not itself suppress anything — the real
                # suppression (and its own probe_log row) happens in
                # provider-health.job.ts (AP-3), which reads this `risk` write
                # before running a cost_class=paid probe (G3.4, Fable ruling-1 #1).
                # Writing a second "suppressed" row here would be a false record
                # of an action this pass never took.
                open_quota_incident(prov, risk, pct_remaining, remaining_count, burn_per_hour,
                                     eta_hours, lim, lt, used)
            else:
                advance_quota_incidents_if_recovered(prov, risk)

    if usage is not None:
        sync_limit_issues(alerts)

    print(f"limit-alerts: checked {finite_providers} finite-limit providers, "
          f"{len(alerts) if usage is not None else 0} at >={int(THRESHOLD)}% used "
          f"(usage query {'OK' if usage is not None else 'FAILED -- NOINFO this run'})")

    # AP-9 (§20): reliability score, ALL configured providers (not just
    # finite-limit ones — availability/probe_uptime apply to unlimited
    # providers too). Runs once/UTC-day regardless of this script's own
    # (hourly, still not installed in this sandbox) cron cadence.
    if schema_ok:
        if _reliability_score_already_ran_today():
            print("reliability-score: already computed today — skipping (§20 daily cadence)")
        else:
            n = compute_and_write_reliability_scores()
            # Fable ruling-2: only mark today's run done when it actually
            # wrote something. compute_and_write_reliability_scores()
            # returns 0 on a query failure (ap.notice already logged it) —
            # marking the day done anyway would leave every score stuck at
            # yesterday's value for the rest of the day, contradicting this
            # function's own "unsure -> compute" docstring. Leaving the
            # marker unset means the very next hourly tick just retries.
            if n > 0:
                _mark_reliability_score_ran_today()
            print(f"reliability-score: computed for {n} providers"
                  + ("" if n > 0 else " — not marking today done, will retry next run"))
    else:
        print("reliability-score: autopilot schema not deployed yet — skipped")

    # T-11 (2026-09-05) / Fable ruling-1 decision D + C: providers whose free
    # tier is gone (skipped by the free_limit<=0 guard above) but who carry a
    # real dollar cap or an auto-recharge policy. Independent of schema_ok's
    # earlier value up top — each function re-checks it / degrades on its own.
    if DRY_RUN:
        return 0
    check_billing_cap_risk()
    check_auto_recharge_spend()
    check_uncapped_billing_recovery()

    return 0


# ---------------------------------------------------------------------------
# Selftests (AP-5 acceptance criteria: "test: eta math + control 'no
# data != NORMAL'"). Same split as incident-engine.py: --selftest is fast,
# pure logic, no DB; --selftest-db exercises the real provider_status/
# probe_log/incidents writes against a disposable Postgres.
# ---------------------------------------------------------------------------
def selftest():
    # --- eta math ---
    assert compute_eta_hours(120, 20.0) == 6.0, "120 remaining at 20/h burns out in exactly 6h"
    assert compute_eta_hours(0, 5.0) == 0.0, "already at 0 remaining -> eta is now (0h), not None"
    assert compute_eta_hours(100, 0.0) is None, "not burning right now -> no eta to compute, not 0/inf"
    assert compute_eta_hours(100, None) is None, "unmeasured burn -> unmeasured eta"
    assert compute_eta_hours(None, 10.0) is None, "unmeasured remaining -> unmeasured eta"

    # --- risk: the central "no data != NORMAL" control ---
    assert classify_risk(None, None, None) == "NOINFO", "no measurement at all must be NOINFO, not NORMAL"
    assert classify_risk(None, None, None) != "NORMAL"
    assert classify_risk(100, 1000, None) == "NORMAL", "100% remaining, no burn -> genuinely fine"

    # --- risk: EXHAUSTED takes priority over everything else, incl. a stale/odd eta ---
    assert classify_risk(0, 0, 100.0) == "EXHAUSTED", "remaining=0 is EXHAUSTED regardless of eta math"
    assert classify_risk(0, 0, None) == "EXHAUSTED", "remaining=0 with no burn data is still EXHAUSTED, not NOINFO"

    # --- risk: CRITICAL via eta OR via pct (either arm of the OR) ---
    assert classify_risk(50, 500, 5.0) == "CRITICAL", "eta<6h alone must trigger CRITICAL even at pct=50"
    assert classify_risk(9, 9, None) == "CRITICAL", "pct<10 alone must trigger CRITICAL even with no eta"
    assert classify_risk(6, 6, 6.0) == "CRITICAL", "eta==6 is NOT <6 (boundary), but pct=6<10 still is"

    # --- risk: WARNING via eta OR via pct, and boundary exactness ---
    assert classify_risk(50, 500, 23.0) == "WARNING", "eta<24h alone must trigger WARNING"
    assert classify_risk(24, 24, None) == "WARNING", "pct<25 alone must trigger WARNING"
    assert classify_risk(25, 25, 24.0) == "ATTENTION", "pct==25 and eta==24 are both boundary-exclusive -> falls to ATTENTION"

    # --- risk: ATTENTION and the NORMAL boundary ---
    assert classify_risk(49, 49, None) == "ATTENTION"
    assert classify_risk(50, 50, None) == "NORMAL", "pct==50 is boundary-exclusive for ATTENTION -> NORMAL"

    # --- compute_risk_for_usage: rounding-order regression (Fable ruling-1 #2) ---
    # lim=1000, used=905 -> remaining=95 -> exact 9.5% -> rounds to 10 for the
    # display/storage column, but classification must use the EXACT value, so
    # this must still be CRITICAL (pct<10), not WARNING (what round()->10 gives).
    _remaining, exact, rounded, _burn, _eta, risk905 = compute_risk_for_usage(1000, 905, 0)
    assert exact == 9.5
    assert rounded == 10, "sanity check: this case DOES round to 10 for the storage column"
    assert risk905 == "CRITICAL", (
        f"9.5% remaining must classify on the EXACT value, not the rounded display value "
        f"(got risk={risk905} from rounded pct={rounded})"
    )
    # A boundary case that genuinely IS >=10% after rounding must stay non-CRITICAL —
    # proves the fix didn't just make everything CRITICAL.
    _remaining2, exact2, _rounded2, _burn2, _eta2, risk2 = compute_risk_for_usage(1000, 895, 0)
    assert exact2 == 10.5
    assert risk2 != "CRITICAL", "10.5% remaining is genuinely >=10 -> must not be CRITICAL"

    # --- AP-9 (§20): latency_score ---
    assert latency_score(1000) == 1.0, "p95 exactly at the 1000ms floor -> perfect 1.0"
    assert latency_score(5000) == 0.0, "p95 at floor+span (5000ms) -> exactly 0.0"
    assert latency_score(9000) == 0.0, "p95 well past the span -> clamped to 0.0, not negative"
    assert latency_score(500) == 1.0, "p95 BETTER than the floor -> clamped to 1.0, never >1"
    assert latency_score(None) is None, "no measured latency -> None, never defaulted to 0 or 1"

    # --- AP-9: compute_reliability_score — the central "unmeasured does not vote" control ---
    assert compute_reliability_score(None, None, None, None, None, 1.0) is None, (
        "incident_free alone (no traffic, no probes) must NOT produce a score — "
        "an incident-free week says nothing without positive evidence the provider works"
    )
    assert compute_reliability_score(None, None, None, None, None, 0.0) is None, (
        "same as above with incident_free=0 — still nothing measurable, still None"
    )

    # Full data, everything perfect -> 100.
    assert compute_reliability_score(1.0, 1.0, 1.0, 1.0, 1.0, 1.0) == 100

    # Full data, only availability degraded -> exactly 40*0.5 + (15+10+10+10+15) = 80.
    assert compute_reliability_score(0.5, 1.0, 1.0, 1.0, 1.0, 1.0) == 80

    # No real traffic (availability=None) -> its 0.40 weight moves onto
    # probe_uptime specifically (§20 literal), not spread across every term.
    # probe_uptime=0.5, everything else known and perfect:
    # weights become probe_uptime=0.55, latency/auth_ok/rl_ok=0.10 each, incident_free=0.15.
    # score = 0.55*0.5 + 0.10*1 + 0.10*1 + 0.10*1 + 0.15*1 = 0.275+0.30+0.15 = 0.725 -> 72 or 73.
    score_no_traffic = compute_reliability_score(None, 0.5, 1.0, 1.0, 1.0, 1.0)
    assert score_no_traffic == round(0.725 * 100), (
        f"no-traffic redistribution onto probe_uptime computed wrong: got {score_no_traffic}"
    )

    # Neither availability NOR probe_uptime known (the two "does it actually
    # work" signals) -> None even though latency/auth_ok/rl_ok/incident_free
    # are ALL known and would otherwise average out to a suspiciously clean
    # score. C0.4 applied to a score: a provider nobody has ever called or
    # probed does not get to look reliable off pure absence-of-evidence.
    assert compute_reliability_score(None, None, 1.0, 0.0, 1.0, 1.0) is None, (
        "no availability AND no probe_uptime -> None regardless of what else is known"
    )

    # probe_uptime known (gate satisfied) but latency unmeasured -> latency's
    # weight drops out and the rest renormalizes -- generic renormalization
    # exercised on a real-evidence-bearing case, not just the availability-
    # specific special case above. probe_uptime carries availability's
    # redistributed weight too (still no traffic): weights become
    # probe_uptime=0.55, auth_ok=0.10, rl_ok=0.10, incident_free=0.15,
    # summing to 0.90 (latency's 0.10 simply isn't there to redistribute).
    score_partial = compute_reliability_score(None, 0.8, None, 1.0, 1.0, 1.0)
    assert score_partial == round((0.55 * 0.8 + 0.10 * 1 + 0.10 * 1 + 0.15 * 1) / 0.90 * 100), (
        f"generic renormalization (latency dropped, gate satisfied by probe_uptime) computed wrong: "
        f"got {score_partial}"
    )

    # --- T-11 (2026-09-05) / Fable ruling-1 D.1: classify_risk is unit-agnostic —
    # a $100/mo dollar cap classifies exactly like a 100-call free tier at the
    # same fraction spent. Real numbers: zyte cap_usd_month=100, spend=$95 ->
    # remaining=$5 -> 5% remaining -> CRITICAL (pct<10), same as the call-count case.
    _remaining_usd, exact_usd, _rounded_usd, _burn_usd, _eta_usd, risk_usd = (
        compute_risk_for_usage(100.0, 95.0, 0)
    )
    assert exact_usd == 5.0
    assert risk_usd == "CRITICAL", f"dollar-denominated cap at 5% remaining must be CRITICAL, got {risk_usd}"
    # Comfortable spend (50% of cap used) -> ATTENTION boundary, not NORMAL/CRITICAL —
    # confirms this isn't secretly always CRITICAL regardless of input.
    *_, risk_usd_ok = compute_risk_for_usage(100.0, 10.0, 0)
    assert risk_usd_ok == "NORMAL", f"10% of a dollar cap used (90% remaining) must be NORMAL, got {risk_usd_ok}"

    # --- T-11 / Fable ruling-4 REJECT: fetch_zyte_stats_spend() must read the
    # DEDICATED Stats API variable (ZYTE_STATS_API_KEY_VAR), never the
    # extraction key PROVIDER_KEY_ZYTE that's confirmed to 403 against that
    # endpoint — ruling-4 rejected a prior version that asked the operator
    # for a key with nowhere to land. get_provider_key monkeypatched to
    # record which env var name it was actually called with, no docker/
    # network I/O needed for this assertion.
    global get_provider_key
    real_get_provider_key = get_provider_key
    seen_var_names = []
    get_provider_key = lambda name: (seen_var_names.append(name), None)[1]  # noqa: E731
    try:
        assert fetch_zyte_stats_spend("999") is None, "no key configured -> None, never a fabricated spend"
        assert seen_var_names == ["PROVIDER_KEY_ZYTE_STATS"], (
            f"fetch_zyte_stats_spend must read the dedicated PROVIDER_KEY_ZYTE_STATS variable, "
            f"not PROVIDER_KEY_ZYTE (confirmed wrong/403) or anything else — got {seen_var_names!r}"
        )
    finally:
        get_provider_key = real_get_provider_key
    assert ZYTE_STATS_API_KEY_VAR == "PROVIDER_KEY_ZYTE_STATS" != "PROVIDER_KEY_ZYTE", (
        "the Stats API key variable must stay a distinct name from the extraction key's "
        "PROVIDER_KEY_ZYTE — overwriting that one would break the scrape.* adapter"
    )
    print("provider-limit-alerts --selftest: fetch_zyte_stats_spend reads PROVIDER_KEY_ZYTE_STATS: OK")

    # --- INC-1a390694 (2026-09-15) D3: zyte_billing_period_start must roll on the
    # ANCHOR DAY from provider-limits.json billing.period_start (2026-08-30), not
    # the 1st of the month, and must clamp for months shorter than the anchor.
    # Fixture dates chosen to hit all three branches: still-in-period, exactly-on
    # rollover, and post-rollover-into-next-period.
    assert zyte_billing_period_start("2026-08-30", now=datetime(2026, 9, 15, tzinfo=timezone.utc)) == \
        datetime(2026, 8, 30).date(), "mid-period date must resolve to the still-open period's start"
    assert zyte_billing_period_start("2026-08-30", now=datetime(2026, 9, 30, tzinfo=timezone.utc)) == \
        datetime(2026, 9, 30).date(), "date exactly on the anchor must roll into the new period"
    assert zyte_billing_period_start("2026-08-30", now=datetime(2026, 10, 1, tzinfo=timezone.utc)) == \
        datetime(2026, 9, 30).date(), "day after rollover must stay in the new period, not regress"
    # Anchor day 30 has no Feb equivalent — must clamp to Feb's real last day (28,
    # 2027 is not a leap year), never raise ValueError('day is out of range for month').
    assert zyte_billing_period_start("2026-08-30", now=datetime(2027, 3, 1, tzinfo=timezone.utc)) == \
        datetime(2027, 2, 28).date(), "anchor day 30 in February must clamp to Feb's last real day"
    print("provider-limit-alerts --selftest: zyte_billing_period_start anchor-day rollover: OK")

    # --- T-11 decision C: compute_recharge_count (api2pdf-style auto-recharge,
    # "derived, not observed"). Fixture matches the ruling's own literal numbers:
    # starting_balance=$5, recharge_amount=$10, trigger_below=$0.50 (fudge=$1).
    assert compute_recharge_count(4.0, 5.0, 10.0, 0.5) == 0, "spend below starting balance -> 0 recharges"
    assert compute_recharge_count(5.0, 5.0, 10.0, 0.5) == 0, "spend==starting balance, not yet into a recharge cycle"
    assert compute_recharge_count(15.0, 5.0, 10.0, 0.5) == 1, "one full $10 recharge cycle consumed -> 1"
    assert compute_recharge_count(25.0, 5.0, 10.0, 0.5) == 2, "two full recharge cycles consumed -> 2"
    assert compute_recharge_count(100.0, 5.0, 0.0, 0.5) == 0, "recharge_amount=0 (misconfigured) -> 0, never a division error"

    # --- zz03-15 / T-0215: billing_cap_fallback_should_apply -- the pure gate
    # behind maybe_apply_billing_cap_fallback_deadline. Three worlds the task's
    # own acceptance criteria names, plus the differentiating controls proving
    # each clause is load-bearing (flip ONE input, verdict must flip).
    fb = {"deadline": "2026-09-21", "target": "unmeasurable_external", "ruling": "T-0124 ruling-1"}

    # World A: deadline passed (today > deadline) + a real attempted failure -> fires.
    assert billing_cap_fallback_should_apply(
        fb, "attempted", now=datetime(2026, 9, 22, tzinfo=timezone.utc)
    ) is True, "world A: deadline passed + attempted failure must fire"
    # Differentiating control: EXACTLY on the deadline date must also fire
    # (brief says "by 2026-09-21" -- that day counts, not only strictly after it).
    assert billing_cap_fallback_should_apply(
        fb, "attempted", now=datetime(2026, 9, 21, tzinfo=timezone.utc)
    ) is True, "world A2: deadline day itself must fire (boundary is inclusive)"

    # World B: one day BEFORE the deadline, same probe_state -- must NOT fire.
    # Proves world A isn't vacuously true regardless of date.
    assert billing_cap_fallback_should_apply(
        fb, "attempted", now=datetime(2026, 9, 20, tzinfo=timezone.utc)
    ) is False, "world B: deadline not yet reached must not fire"

    # World C: probe was never attempted (credential never supplied) -- must NOT
    # fire even LONG after the deadline. Proves date alone can't trigger this;
    # "couldn't ask" must never read as "asked and got refused" (boundary #4).
    assert billing_cap_fallback_should_apply(
        fb, "no_key", now=datetime(2026, 9, 22, tzinfo=timezone.utc)
    ) is False, "world C: never-probed must not fire regardless of date"
    assert billing_cap_fallback_should_apply(
        fb, "no_key", now=datetime(2099, 1, 1, tzinfo=timezone.utc)
    ) is False, "world C2: never-probed must not fire even years past the deadline"

    # World D: no fallback config at all for this provider (every provider
    # except zyte today) -- must never fire, no matter what probe_state/now are.
    assert billing_cap_fallback_should_apply(None, "attempted", now=datetime(2026, 9, 22, tzinfo=timezone.utc)) is False
    assert billing_cap_fallback_should_apply({}, "attempted", now=datetime(2026, 9, 22, tzinfo=timezone.utc)) is False

    # Live-clock control (⛔ boundary #3): calling with now=None must read the
    # ACTUAL current clock, not silently return a fixed answer -- proven by
    # getting opposite verdicts for a deadline placed before vs after a real
    # datetime.now(timezone.utc) call made right here, no `now=` override on
    # either side.
    live_now = datetime.now(timezone.utc)
    past_deadline_cfg = {**fb, "deadline": (live_now.date().replace(
        year=live_now.year - 1)).isoformat()}
    future_deadline_cfg = {**fb, "deadline": "2099-01-01"}
    assert billing_cap_fallback_should_apply(past_deadline_cfg, "attempted") is True, (
        "live-clock control: a deadline a year in the past must fire when now= is NOT overridden "
        "(i.e. the function actually reads the real clock, not a value fixed at import time)"
    )
    assert billing_cap_fallback_should_apply(future_deadline_cfg, "attempted") is False, (
        "live-clock control: a deadline decades in the future must not fire against the real clock"
    )
    print("provider-limit-alerts --selftest: billing_cap_fallback_should_apply (zz03-15): OK")

    # --- T-NOP1112B: estimate_ledger_spend ---
    assert estimate_ledger_spend([], 0) is None, "no rows -> None, never 0"
    assert estimate_ledger_spend([("a", None, 5)], 0) is None, "one NULL cost -> None, never 0"
    assert estimate_ledger_spend([("a", 0.01, 100)], 0) is not None
    assert abs(estimate_ledger_spend([("a", 0.01, 100)], 0) - 1.0) < 1e-9, "100 calls x 0.01 + 0 fee = 1.0"
    assert abs(estimate_ledger_spend([("a", 0.01, 100)], 1) - 2.0) < 1e-9, "monthly fee is added"
    assert estimate_ledger_spend([("a", 0.01, 10), ("b", None, 0)], 0) is None, "NULL cost with 0 calls is still unknown"
    print("provider-limit-alerts --selftest: estimate_ledger_spend (T-NOP1112B): OK")

    print("provider-limit-alerts --selftest: OK")


def selftest_db():
    """The DB-backed half of AP-5's acceptance criteria: a real UPDATE against
    provider_status, a real probe_log INSERT respecting the CHECK constraints,
    and a real QUOTA_LOW incident opened through autopilot_common's ONE write
    path (I4) — against a disposable postgres:16.2-alpine container, same
    boundary as AP-1/AP-4's own DB selftests (never apibase-postgres-1)."""
    import time

    name = "autopilot-ap5-selftest-pg"
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    print("selftest-db: starting disposable postgres:16.2-alpine ...")
    r = subprocess.run(
        ["docker", "run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=x",
         "-e", "POSTGRES_USER=apibase", "-e", "POSTGRES_DB=apibase", "postgres:16.2-alpine"],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        print(f"selftest-db: could not start container: {r.stderr}")
        return 1
    try:
        ready = False
        for _ in range(60):
            time.sleep(1)
            chk = subprocess.run(
                ["docker", "exec", name, "psql", "-U", "apibase", "-d", "apibase", "-tAc", "SELECT 1"],
                capture_output=True, text=True,
            )
            if chk.returncode == 0 and chk.stdout.strip() == "1":
                ready = True
                break
        if not ready:
            print("selftest-db: postgres never became ready")
            return 1

        migrations_dir = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "..", "prisma", "migrations",
        )
        # AP-1's base schema plus every later migration that touches
        # provider_status -- ZZ-03-03 adds reliability_calculated_at on top
        # of 0009's CREATE TABLE, so world 5's assertions on that column need
        # it applied too, same as 0009 itself.
        for mig_dir in ("0009_autopilot_schema", "0018_provider_status_reliability_calculated_at"):
            migration_path = os.path.join(migrations_dir, mig_dir, "migration.sql")
            with open(migration_path) as f:
                migration_sql = f.read()
            apply = subprocess.run(
                ["docker", "exec", "-i", name, "psql", "-U", "apibase", "-d", "apibase"],
                input=migration_sql, capture_output=True, text=True,
            )
            if apply.returncode != 0:
                print(f"selftest-db: migration {mig_dir} apply failed: {apply.stderr}")
                return 1

        # AP-9: reliability-score's own RELIABILITY_SQL joins tools/execution_ledger
        # (real availability/latency), same minimal stand-ins incident-engine.py's own
        # selftest_db already established for the same two tables.
        subprocess.run(
            ["docker", "exec", "-i", name, "psql", "-U", "apibase", "-d", "apibase"],
            input="CREATE TABLE tools (tool_id text primary key, provider text, "
                  "status text not null default 'healthy'); "
                  "CREATE TABLE execution_ledger (execution_id uuid default gen_random_uuid(), "
                  "tool_id text, provider_called boolean not null default false, "
                  "status text, latency_ms int, created_at timestamptz default now());",
            capture_output=True, text=True,
        )

        os.environ["AUTOPILOT_PG_CONTAINER"] = name
        os.environ["AUTOPILOT_NOTICES_LOG"] = "/tmp/autopilot-ap5-selftest-notices.log"
        os.environ["AUTOPILOT_OPERATOR_DIR"] = "/tmp/autopilot-ap5-selftest-operator"
        os.environ["AUTOPILOT_NOTICE_DEDUP_FILE"] = "/tmp/autopilot-ap5-selftest-notice-dedup.json"
        os.environ["AUTOPILOT_HUMAN_DONE_DIR"] = "/tmp/autopilot-ap5-selftest-human-done"
        os.environ["AUTOPILOT_TG_ENV_PATH"] = "/tmp/autopilot-ap5-selftest-tg-env-does-not-exist"
        # AP-9: never let the reliability-score daily marker touch the real
        # ~/taskloop/state file — same disposable-scratch-path discipline as
        # every override above (_reliability_marker_path() re-reads this env
        # var on every call, so setting it here — AFTER module import — takes
        # effect immediately, unlike a module-level constant would).
        os.environ["AUTOPILOT_RELIABILITY_SCORE_MARKER"] = "/tmp/autopilot-ap9-selftest-reliability-marker.date"
        try:
            os.remove(os.environ["AUTOPILOT_RELIABILITY_SCORE_MARKER"])
        except FileNotFoundError:
            pass
        import importlib
        importlib.reload(ap)
        assert ap.load_tg_env() == {}, "selftest-db: tg.env override failed — refusing to risk a real TG send"

        schema_ok, missing = ap.schema_present()
        assert schema_ok, f"selftest-db: migration didn't create expected tables, missing={missing}"

        # World 1: no provider_status row yet -> risk write must be a no-op + notice,
        # never a fabricated row (this script does not own provider_status's other columns).
        ok1 = update_provider_status_risk("ghostprov", 42, 1.0, 10.0, "WARNING")
        assert ok1 is False, "world 1: missing provider_status row must NOT be silently created"
        row1, _ = ap.psql("SELECT count(*) FROM provider_status WHERE provider = 'ghostprov'")
        assert row1 == "0", "world 1: no row should have been inserted"
        print("world 1 (no row -> skipped, not fabricated): OK")

        # World 2: a real row exists -> risk write updates it, and NOINFO is
        # written distinctly from a computed NORMAL (not defaulted away).
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s) VALUES ('testprov', 'HEALTHY', now(), now(), 3600)"
        )
        ok2 = update_provider_status_risk("testprov", None, None, None, "NOINFO")
        assert ok2 is True
        row2, _ = ap.psql("SELECT risk, pct_remaining, burn_per_hour, exhaustion_eta FROM provider_status "
                           "WHERE provider = 'testprov'")
        risk2, pct2, burn2, eta2 = row2.split(ap.SEP)
        assert risk2 == "NOINFO"
        assert pct2 == "" and burn2 == "" and eta2 == "", (
            f"world 2: NOINFO write must leave the numeric columns NULL, not 0/false, got "
            f"pct={pct2!r} burn={burn2!r} eta={eta2!r}"
        )
        print("world 2 (NOINFO write, numeric columns stay NULL): OK")

        # World 3: a genuinely CRITICAL risk both updates provider_status AND
        # opens exactly one QUOTA_LOW incident (MIXED route -> stays OPEN,
        # per autopilot_common's own AP-6 gap note, not a fabricated
        # REMEDIATION_QUEUED).
        ok3 = update_provider_status_risk("testprov", 5, 50.0, 3.0, "CRITICAL")
        assert ok3 is True
        log_probe("testprov", "usage_api", "OK", "selftest-db world 3")
        open_quota_incident("testprov", "CRITICAL", 5, 5, 50.0, 3.0, 100, "daily", 95)
        inc_row, rc_inc = ap.psql(
            "SELECT incident_id, kind, state FROM incidents WHERE provider = 'testprov' "
            "AND kind = 'QUOTA_LOW'"
        )
        assert rc_inc == 0 and inc_row, "world 3: QUOTA_LOW incident not found"
        inc_id, inc_kind, inc_state = inc_row.split(ap.SEP)
        assert inc_kind == "QUOTA_LOW"
        assert inc_state == "OPEN", f"world 3: MIXED route (no AP-6 yet) must stay OPEN, got {inc_state}"
        print("world 3 (CRITICAL -> provider_status + QUOTA_LOW incident, OPEN): OK")

        # World 3b: a second CRITICAL pass for the SAME provider must MERGE,
        # not open a second incident (I3 dedup, reused via autopilot_common).
        open_quota_incident("testprov", "CRITICAL", 4, 4, 55.0, 2.5, 100, "daily", 96)
        count_row, _ = ap.psql(
            "SELECT count(*) FROM incidents WHERE provider = 'testprov' AND kind = 'QUOTA_LOW'"
        )
        assert count_row == "1", f"world 3b: recurring CRITICAL must merge into the same incident, got count={count_row}"
        print("world 3b (recurring CRITICAL merges, no duplicate): OK")

        # World 4 (Fable ruling-1 #3): risk recovering below CRITICAL/EXHAUSTED
        # must move the still-OPEN QUOTA_LOW incident to VERIFYING — the ONLY
        # path that can ever get it to RESOLVED (AP-4's advance_verifying()
        # confirms VERIFYING via the next re-probe; nothing confirms OPEN).
        advance_quota_incidents_if_recovered("testprov", "WARNING")
        state_row, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id)}")
        assert state_row == "VERIFYING", f"world 4: expected VERIFYING after risk recovery, got {state_row!r}"
        print("world 4a (risk WARNING -> OPEN QUOTA_LOW moves to VERIFYING): OK")

        # World 4b: NOINFO must NOT be treated as a recovery signal — "can't
        # measure this pass" is not "confirmed fine now" (C0.3 at the closing
        # end of an incident, not just the opening end). Re-open a fresh
        # CRITICAL incident to test against, since world 4a already consumed
        # the OPEN one above.
        open_quota_incident("testprov", "EXHAUSTED", 0, 0, 10.0, 0.0, 100, "daily", 100)
        inc_row2, _ = ap.psql(
            "SELECT incident_id FROM incidents WHERE provider = 'testprov' "
            "AND kind = 'QUOTA_EXHAUSTED' AND state = 'OPEN'"
        )
        assert inc_row2, "world 4b: expected a fresh OPEN QUOTA_EXHAUSTED incident"
        advance_quota_incidents_if_recovered("testprov", "NOINFO")
        state_row2, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_row2)}")
        assert state_row2 == "OPEN", f"world 4b: NOINFO must NOT advance an OPEN incident, got {state_row2!r}"
        print("world 4b (risk NOINFO does not advance an OPEN QUOTA_* incident): OK")

        # World 4c (T-0574): a parked QUOTA_* (WAITING_HUMAN, no operator file) leaves only when risk
        # drops below CRITICAL: -> VERIFYING; CRITICAL keeps it parked.
        ap.transition_state(inc_row2, "WAITING_HUMAN", reason="world 4c setup")
        advance_quota_incidents_if_recovered("testprov", "CRITICAL")
        st4c, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_row2)}")
        assert st4c == "WAITING_HUMAN", f"world 4c: CRITICAL keeps WAITING_HUMAN, got {st4c!r}"
        advance_quota_incidents_if_recovered("testprov", "WARNING")
        st4c, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_row2)}")
        assert st4c == "VERIFYING", f"world 4c: risk drop moves parked QUOTA_* to VERIFYING, got {st4c!r}"
        print("world 4c (parked QUOTA_* -> VERIFYING only on risk drop): OK")

        # T-0237 worlds (a)-(f): episode gate in open_quota_incident + retired
        # skip in main(). Fresh provider names so worlds 3/4 rows don't interfere;
        # the notice-dedup state file is a disposable /tmp path, wiped before each
        # assertion that expects a line (else a repeat within the hour is suppressed).
        notices_path = os.environ["AUTOPILOT_NOTICES_LOG"]
        dedup_path = os.environ["AUTOPILOT_NOTICE_DEDUP_FILE"]

        def _notices():
            try:
                return open(notices_path, encoding="utf-8").read()
            except FileNotFoundError:
                return ""

        def _reset(prov):
            ap.psql(f"DELETE FROM incidents WHERE provider = {ap.sql_literal(prov)}")
            try:
                os.remove(dedup_path)
            except FileNotFoundError:
                pass

        def _seed_resolved(prov, kind="QUOTA_LOW", remaining=5, lim=100, lt="credits", burn=0,
                           attempts=None, resolved_sql="now()"):
            ev = {"risk": "CRITICAL", "pct_remaining": remaining, "remaining_calls": remaining,
                  "free_limit": lim, "limit_type": lt, "used_this_window": lim - remaining,
                  "burn_per_hour": burn, "exhaustion_eta_hours": None}
            att = [{"ts": "2026-09-29T00:00:00+00:00", "actor": "fleet", "action": "resolve-request",
                    "result": "not actionable"}] if attempts is None else attempts
            ap.psql(
                "INSERT INTO incidents (dedup_key, provider, kind, severity, state, detected_by, "
                "evidence, attempts, created_at, resolved_at) VALUES ("
                f"{ap.sql_literal(ap.dedup_key(kind, prov))}, {ap.sql_literal(prov)}, "
                f"{ap.sql_literal(kind)}, 'SEV3', 'RESOLVED', 'limits', "
                f"{ap.sql_literal(json.dumps(ev))}::jsonb, {ap.sql_literal(json.dumps(att))}::jsonb, "
                f"now() - interval '2 days', {resolved_sql})"
            )

        def _live_quota(prov):
            n, _ = ap.psql(f"SELECT count(*) FROM incidents WHERE provider = {ap.sql_literal(prov)} "
                           f"AND kind = 'QUOTA_LOW' AND state <> 'RESOLVED'")
            return int(n)

        # (a) no prior row -> opens (world 3 already proved it; re-assert on a fresh provider).
        _reset("epprov")
        open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "credits", 95)
        assert _live_quota("epprov") == 1, "world (a): no prior row must still open an incident"
        print("world (a) (no prior RESOLVED row -> opens as before): OK")

        # (b) gate 2 positive: unchanged evidence + fleet verdict -> suppressed, with a notice.
        _reset("epprov")
        _seed_resolved("epprov")
        before = _notices()
        open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "credits", 95)
        assert _live_quota("epprov") == 0, "world (b): same episode must not reopen"
        gained = _notices()[len(before):]
        assert "[QUOTA_SAME_EPISODE]" in gained and "epprov" in gained, (
            f"world (b): suppression must write a notices.log line, gained {gained!r}")
        print("world (b) (gate 2: same episode -> no incident, notices.log line): OK")

        # (c) gate 2 negatives: each single deviation must open.
        cases = [
            ("consumption (remaining 4)", dict(), dict(remaining=4)),
            ("remaining 20 (outside +-5 %)", dict(), dict(remaining=20)),
            ("prior attempts lack resolve-request", dict(attempts=[{"action": "route"}]), dict()),
            ("prior free_limit 200", dict(lim=200), dict()),
            ("monthly, prior resolved last month", dict(lt="monthly",
                resolved_sql="date_trunc('month', now() at time zone 'UTC') - interval '2 days'"),
             dict(lt="monthly")),
        ]
        for label, seed_kw, call_kw in cases:
            _reset("epprov")
            _seed_resolved("epprov", **seed_kw)
            remaining = call_kw.get("remaining", 5)
            open_quota_incident("epprov", "CRITICAL", remaining, remaining, call_kw.get("burn", 0.0),
                                None, 100, call_kw.get("lt", "credits"), 100 - remaining)
            assert _live_quota("epprov") == 1, f"world (c): {label} must open an incident"
        # T-0574: burn no longer matters; remaining within +-5 % of the resolved row is the same episode.
        _reset("epprov")
        _seed_resolved("epprov", remaining=100, lim=2000)
        open_quota_incident("epprov", "CRITICAL", 103, 103, 2.0, None, 2000, "credits", 1897)
        assert _live_quota("epprov") == 0, "world (c): burn 2.0 with remaining +3 % must still suppress (T-0574)"
        # ...and the monthly control: resolved THIS month with unchanged evidence suppresses.
        _reset("epprov")
        _seed_resolved("epprov", lt="monthly")
        open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "monthly", 95)
        assert _live_quota("epprov") == 0, "world (c): monthly resolved in-window with same evidence must suppress"
        print("world (c) (gate 2 negatives: consumption / burn / no verdict / limit / stale window all open): OK")

        # (d) gate 1: live PAYMENT_REQUIRED -> no QUOTA_LOW; RESOLVED -> opens.
        _reset("epprov")
        ap.psql(
            "INSERT INTO incidents (dedup_key, provider, kind, severity, state, detected_by, evidence) "
            "VALUES ('PAYMENT_REQUIRED:epprov', 'epprov', 'PAYMENT_REQUIRED', 'SEV1', 'WAITING_HUMAN', "
            "'limits', '{}'::jsonb)"
        )
        before = _notices()
        open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "credits", 95)
        assert _live_quota("epprov") == 0, "world (d): live PAYMENT_REQUIRED must suppress QUOTA_LOW"
        assert "[QUOTA_MONEY_ASKED]" in _notices()[len(before):], (
            "world (d): gate 1 suppression must write a notices.log line")
        ap.psql("UPDATE incidents SET state = 'RESOLVED', resolved_at = now() "
                "WHERE provider = 'epprov' AND kind = 'PAYMENT_REQUIRED'")
        open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "credits", 95)
        assert _live_quota("epprov") == 1, "world (d): RESOLVED PAYMENT_REQUIRED must not suppress"
        print("world (d) (gate 1: live PAYMENT_REQUIRED suppresses, RESOLVED does not): OK")

        # (f) failing psql in gate 1 / gate 2 query -> opens anyway, with a notice.
        real_psql = ap.psql
        for label, marker in (("gate 1", "AND kind = 'PAYMENT_REQUIRED'"),
                              ("gate 2", "evidence::text, attempts::text FROM incidents")):
            _reset("epprov")
            if label == "gate 2":
                _seed_resolved("epprov")  # would suppress via gate 2 if its query worked
            ap.psql = lambda sql, *a, _m=marker, **k: ("boom", 1) if _m in sql else real_psql(sql, *a, **k)
            before = _notices()
            try:
                open_quota_incident("epprov", "CRITICAL", 5, 5, 0.0, None, 100, "credits", 95)
            finally:
                ap.psql = real_psql
            assert _live_quota("epprov") == 1, f"world (f): {label} query failure must fall through to opening"
            assert f"episode {label} query failed" in _notices()[len(before):], (
                f"world (f): {label} failure must leave a plain notice")
        print("world (f) (failing psql in gate 1 / gate 2 -> opens, with notice): OK")

        # (e) gate 3: retired provider -> no provider_status change, no probe_log row, no incident;
        # control run with retired removed does all three. main() reads ROOT/src/config/...
        import tempfile, types
        tmp_root = tempfile.mkdtemp(prefix="ap5-t0237-")
        os.makedirs(f"{tmp_root}/src/config")
        ap.psql("INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
                "probe_interval_s) VALUES ('retprov', 'HEALTHY', now(), now(), 3600)")
        ap.psql("INSERT INTO tools (tool_id, provider) VALUES ('retprov.t1', 'retprov')")
        ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status) "
                "SELECT 'retprov.t1', true, 'success' FROM generate_series(1, 95)")
        g = globals()
        saved = {k: g[k] for k in ("ROOT", "gh", "check_billing_cap_risk", "check_auto_recharge_spend",
                                   "check_uncapped_billing_recovery")}
        g["gh"] = lambda *a, **k: types.SimpleNamespace(stdout="[]", stderr="", returncode=0)
        for fn in ("check_billing_cap_risk", "check_auto_recharge_spend", "check_uncapped_billing_recovery"):
            g[fn] = lambda *a, **k: None
        g["ROOT"] = tmp_root
        def _snap():
            r, _ = ap.psql("SELECT risk, coalesce(pct_remaining::text,'-') FROM provider_status WHERE provider = 'retprov'")
            pl, _ = ap.psql("SELECT count(*) FROM probe_log WHERE provider = 'retprov'")
            inc, _ = ap.psql("SELECT count(*) FROM incidents WHERE provider = 'retprov'")
            return r, pl, inc
        try:
            base = _snap()
            for retired, expect_change in ((True, False), (False, True)):
                _reset("retprov")
                json.dump({"retprov": {"limit_type": "credits", "free_limit": 100, "display_name": "Ret",
                                       **({"retired": True} if retired else {})}},
                          open(f"{tmp_root}/src/config/provider-limits.json", "w"))
                before_e = _notices()
                main()
                after = _snap()
                if expect_change:
                    assert after[0] != base[0] and int(after[1]) == 1 and int(after[2]) == 1, (
                        f"world (e): control (not retired) must write risk+probe_log+incident, got {after}")
                else:
                    assert after == base, f"world (e): retired provider must be untouched, got {after} vs {base}"
                    assert "retired in provider-limits.json" in _notices()[len(before_e):], (
                        "world (e): skip must leave a notice")
        finally:
            g.update(saved)
        print("world (e) (gate 3: retired -> no risk write/probe_log/incident; control does all three): OK")

        # probe_log rows must respect the CHECK constraints (real schema, not
        # a mock) — insert failures would have already raised a notice above;
        # confirm the rows actually landed.
        plog_count, _ = ap.psql(
            "SELECT count(*) FROM probe_log WHERE provider = 'testprov' AND kind IN ('usage_api','suppressed')"
        )
        assert int(plog_count) >= 1, "probe_log rows for testprov did not land"
        print("probe_log CHECK-constraint rows: OK")

        # World 5 (AP-9, §20): reliability score — a real end-to-end pass
        # against RELIABILITY_SQL, not just the pure function in isolation.
        # 5a: a provider with real traffic + probes + one resolved (non-open)
        # incident should score high but not need every component present.
        # The incident is inserted for real (Fable ruling-1 REJECT #2 caught
        # this world claiming to cover a resolved incident while inserting
        # none at all) and dated entirely BEFORE the 7-day window --
        # created_at/resolved_at both older than RS_WINDOW_DAYS -- so it
        # must contribute zero open_days and leave the score untouched;
        # world 5a2 below is the complementary case where resolution
        # happens INSIDE the window.
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s) VALUES ('rsprov', 'HEALTHY', now(), now(), 3600) "
            "ON CONFLICT (provider) DO NOTHING"
        )
        ap.psql("INSERT INTO tools (tool_id, provider) VALUES ('rsprov.tool1', 'rsprov')")
        ap.psql(
            "INSERT INTO incidents (dedup_key, provider, kind, severity, state, detected_by, "
            "evidence, created_at, resolved_at) VALUES ("
            "'rsprov:old-resolved', 'rsprov', 'PROVIDER_DOWN', 'SEV2', 'RESOLVED', 'probe', "
            "'{}'::jsonb, now() - interval '20 days', now() - interval '15 days')"
        )
        for i in range(9):
            ap.psql(
                "INSERT INTO execution_ledger (tool_id, provider_called, status, latency_ms, created_at) "
                f"VALUES ('rsprov.tool1', true, 'success', 500, now() - interval '{i} hours')"
            )
        ap.psql(
            "INSERT INTO execution_ledger (tool_id, provider_called, status, created_at) "
            "VALUES ('rsprov.tool1', true, 'failed', now() - interval '1 hours')"
        )
        for _ in range(4):
            log_probe("rsprov", "head", "OK", "selftest-db world 5a")
        n_written = compute_and_write_reliability_scores()
        assert n_written >= 1, "world 5a: expected at least rsprov to be written"
        score_row, _ = ap.psql("SELECT reliability_score FROM provider_status WHERE provider = 'rsprov'")
        assert score_row != "", f"world 5a: reliability_score must be a real number, got NULL ({score_row!r})"
        rsprov_score = int(score_row)
        assert 0 <= rsprov_score <= 100
        # 9/10 real calls succeeded (availability=0.9), 4/4 probes OK
        # (probe_uptime=1.0), p95 latency of the 9 successful 500ms calls is
        # 500ms -> latency_score=1.0, no probe errors -> auth_ok/rl_ok
        # unmeasured (dropped), incident_free=1.0 (the resolved incident is
        # dated entirely before the 7-day window, so it contributes zero
        # open_days -- resolved-and-long-over does not haunt the score).
        # known weights: availability .40 + probe_uptime .15 + latency .10 +
        # incident_free .15 = .80. score = (.40*.9+.15*1+.10*1+.15*1)/.80*100
        # = .76/.80*100 = 95.0 -> 95.
        assert rsprov_score == 95, f"world 5a: expected 95, got {rsprov_score}"
        print(f"world 5a (real traffic+probes -> reliability_score={rsprov_score}, not NULL): OK")

        # ZZ-03-03: reliability_calculated_at must land in the SAME UPDATE as
        # the score itself, not stay NULL/stale — quality.provider.score_as_of
        # reads this column directly.
        calc_at_row, _ = ap.psql(
            "SELECT (reliability_calculated_at > now() - interval '1 minute') "
            "FROM provider_status WHERE provider = 'rsprov'"
        )
        assert calc_at_row == "t", (
            f"world 5a: reliability_calculated_at must be set to ~now() alongside a real "
            f"score, got {calc_at_row!r}"
        )
        print("world 5a (reliability_calculated_at set alongside a real score): OK")

        # 5a2 (Fable ruling-1 REJECT #2): the complementary case -- an
        # incident that was open for real days INSIDE the window and only
        # resolves partway through it. Its CURRENT state is RESOLVED, same
        # as 5a's, but unlike 5a it must still cost incident_free days,
        # because those days really did have an open incident. This is the
        # exact case the old `i.state <> 'RESOLVED'` filter got wrong: it
        # read today's state, not the per-day history, so the moment this
        # incident resolved it would vanish from the count and rsprov2 would
        # wrongly score identically to rsprov (95) despite 3 real open days.
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s) VALUES ('rsprov2', 'HEALTHY', now(), now(), 3600) "
            "ON CONFLICT (provider) DO NOTHING"
        )
        ap.psql("INSERT INTO tools (tool_id, provider) VALUES ('rsprov2.tool1', 'rsprov2')")
        ap.psql(
            "INSERT INTO incidents (dedup_key, provider, kind, severity, state, detected_by, "
            "evidence, created_at, resolved_at) VALUES ("
            "'rsprov2:mid-window-resolved', 'rsprov2', 'PROVIDER_DOWN', 'SEV2', 'RESOLVED', "
            "'probe', '{}'::jsonb, now() - interval '5 days', now() - interval '2 days')"
        )
        for i in range(9):
            ap.psql(
                "INSERT INTO execution_ledger (tool_id, provider_called, status, latency_ms, created_at) "
                f"VALUES ('rsprov2.tool1', true, 'success', 500, now() - interval '{i} hours')"
            )
        ap.psql(
            "INSERT INTO execution_ledger (tool_id, provider_called, status, created_at) "
            "VALUES ('rsprov2.tool1', true, 'failed', now() - interval '1 hours')"
        )
        for _ in range(4):
            log_probe("rsprov2", "head", "OK", "selftest-db world 5a2")
        compute_and_write_reliability_scores()
        score_row2, _ = ap.psql("SELECT reliability_score FROM provider_status WHERE provider = 'rsprov2'")
        assert score_row2 != "", f"world 5a2: reliability_score must be a real number, got NULL ({score_row2!r})"
        rsprov2_score = int(score_row2)
        # Same availability/probe_uptime/latency inputs as rsprov (95), but
        # incident_free must be strictly below 1.0 here (some window days
        # really did have this incident open) -> score must be strictly
        # lower than rsprov's 95, never equal to it.
        assert rsprov2_score < 95, (
            f"world 5a2: a mid-window-resolved incident must still cost incident_free days "
            f"(expected < 95, same inputs as rsprov otherwise), got {rsprov2_score}"
        )
        print(f"world 5a2 (resolved-mid-window incident still costs incident_free -> "
              f"reliability_score={rsprov2_score} < 95): OK")

        # 5b: a provider with NOTHING measurable in the window (no traffic,
        # no probes, no incidents ever) must stay NULL, never a fabricated
        # default — the same NOINFO law as every other column in this table.
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s) VALUES ('ghostrsprov', 'UNKNOWN', now(), now(), 3600) "
            "ON CONFLICT (provider) DO NOTHING"
        )
        compute_and_write_reliability_scores()
        ghost_row, _ = ap.psql("SELECT reliability_score FROM provider_status WHERE provider = 'ghostrsprov'")
        assert ghost_row == "", f"world 5b: expected NULL (empty), got {ghost_row!r}"
        print("world 5b (nothing measurable -> reliability_score stays NULL): OK")

        # ZZ-03-03 MUTATION CONTROL: a NULL score is still a COMPLETED
        # calculation ("we checked, nothing to measure"), not a missing one —
        # reliability_calculated_at must be set to ~now() here too, the exact
        # twin-worlds distinction quality.provider.score_as_of exists to
        # preserve (score=NULL + score_as_of=null would misreport this
        # provider as "never even attempted").
        ghost_calc_at_row, _ = ap.psql(
            "SELECT (reliability_calculated_at > now() - interval '1 minute') "
            "FROM provider_status WHERE provider = 'ghostrsprov'"
        )
        assert ghost_calc_at_row == "t", (
            f"world 5b: reliability_calculated_at must be set to ~now() even when the score "
            f"itself is NULL, got {ghost_calc_at_row!r}"
        )
        print("world 5b (reliability_calculated_at set to ~now() even for a NULL score): OK")

        # 5c: the daily marker makes a second call within the same UTC day a
        # no-op — flip rsprov's real traffic to nothing and confirm the
        # ALREADY-WRITTEN score from 5a does NOT get overwritten to NULL,
        # because the marker (once set) short-circuits main()'s own gate.
        # compute_and_write_reliability_scores() itself is NOT marker-gated
        # (only main()'s call site is) -- this world exercises the marker
        # helpers directly, the actual gate main() uses.
        _mark_reliability_score_ran_today()
        assert _reliability_score_already_ran_today() is True, "world 5c: marker must read back true same-day"
        print("world 5c (same-UTC-day marker read-back): OK")

        # World 6 (T-11 decision D): check_billing_cap_risk() end-to-end against the
        # real schema, calling the REAL function (not a re-implementation) with its
        # two I/O seams monkeypatched -- proves a dollar-cap provider hitting CRITICAL
        # opens a real QUOTA_LOW incident (and that the 'usage_api' probe_log kind fix
        # actually lands a row under the real CHECK constraint), then a recovery moves
        # it to VERIFYING, exactly like the call-count path worlds 3/4a above.
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s) VALUES ('zyte', 'HEALTHY', now(), now(), 3600) "
            "ON CONFLICT (provider) DO NOTHING"
        )
        global load_billing_config, fetch_zyte_stats_spend
        real_load_billing_config = load_billing_config
        real_fetch_zyte_stats_spend = fetch_zyte_stats_spend
        load_billing_config = lambda: {"zyte": {"cap_usd_month": 100.0, "organization_id": "999"}}  # noqa: E731
        fetch_zyte_stats_spend = lambda org_id, period_start=None: 95.0  # noqa: E731 -- 5% remaining -> CRITICAL
        try:
            check_billing_cap_risk()
            inc_row6, _ = ap.psql(
                "SELECT incident_id, state FROM incidents WHERE provider = 'zyte' AND kind = 'QUOTA_LOW'"
            )
            assert inc_row6, "world 6: expected a QUOTA_LOW incident for zyte at 5% remaining"
            inc_id6, inc_state6 = inc_row6.split(ap.SEP)
            assert inc_state6 == "OPEN"
            print("world 6a (dollar-cap CRITICAL -> real QUOTA_LOW incident, OPEN): OK")

            # Recovery: spend drops (or cap effectively raised) -> risk NORMAL -> OPEN moves to VERIFYING
            fetch_zyte_stats_spend = lambda org_id, period_start=None: 10.0  # noqa: E731 -- 90% remaining -> NORMAL
            check_billing_cap_risk()
            state_row6, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id6)}")
            assert state_row6 == "VERIFYING", f"world 6b: expected VERIFYING after dollar-cap recovery, got {state_row6!r}"
            print("world 6b (dollar-cap risk recovers -> OPEN QUOTA_LOW moves to VERIFYING): OK")
        finally:
            load_billing_config = real_load_billing_config
            fetch_zyte_stats_spend = real_fetch_zyte_stats_spend

        # World 7 (T-11 ruling-2 REJECT #1): check_uncapped_billing_recovery() —
        # a provider with a `billing` block but NO cap_usd_month (api2pdf's real
        # shape: pay-per-use + auto_recharge, no monthly $ ceiling) must NOT be
        # stuck with a stale pre-payment QUOTA_EXHAUSTED incident / risk=EXHAUSTED
        # forever, unlike the gap this world reproduces from prod (1bb3d14d).
        ap.psql(
            "INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
            "probe_interval_s, risk) VALUES ('uncappedtest', 'HEALTHY', now(), now(), 3600, "
            "'EXHAUSTED') ON CONFLICT (provider) DO UPDATE SET risk = 'EXHAUSTED'"
        )
        open_quota_incident("uncappedtest", "EXHAUSTED", 0, 0, 0.0, None, 100, "credits", 100)
        inc_row7, _ = ap.psql(
            "SELECT incident_id, state FROM incidents WHERE provider = 'uncappedtest' "
            "AND kind = 'QUOTA_EXHAUSTED'"
        )
        assert inc_row7, "world 7: setup failed, no QUOTA_EXHAUSTED incident seeded for uncappedtest"
        inc_id7, inc_state7 = inc_row7.split(ap.SEP)
        assert inc_state7 == "OPEN", f"world 7: setup expected OPEN, got {inc_state7!r}"

        load_billing_config = lambda: {"uncappedtest": {  # noqa: E731
            "auto_recharge": {"trigger_below_usd": 0.5, "amount_usd": 10, "max_per_month": 1}
        }}
        try:
            check_uncapped_billing_recovery()
            risk_row7, _ = ap.psql("SELECT risk FROM provider_status WHERE provider = 'uncappedtest'")
            assert risk_row7 == "NORMAL", f"world 7a: expected risk=NORMAL, got {risk_row7!r}"
            state_row7, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id7)}")
            assert state_row7 == "VERIFYING", (
                f"world 7b: confirmed billing with no $ cap must move a stale OPEN QUOTA_EXHAUSTED "
                f"to VERIFYING, got {state_row7!r}"
            )
            print("world 7 (uncapped billing, no cap_usd_month -> stale QUOTA_EXHAUSTED unstuck, "
                  "risk NORMAL): OK")
        finally:
            load_billing_config = real_load_billing_config

        # World 8 (Fable ruling-3 REJECT): a billing-cap provider whose spend
        # fetch NEVER resolves (no fetch method known for it, same shape a
        # wrong/missing Stats-API key produces for zyte) must escalate to a
        # real WAITING_HUMAN incident + operator file once the NOINFO streak
        # crosses BILLING_CAP_NOINFO_ESCALATION_RUNS -- and must NOT escalate
        # (or duplicate) before/after that threshold.
        # load_billing_config is already `global` in this function's scope (declared
        # by world 6 above) -- redeclaring it here would itself be a SyntaxError
        # ("used prior to global declaration") since world 7 already assigned it.
        real_load_billing_config = load_billing_config
        load_billing_config = lambda: {"noinfotest": {"cap_usd_month": 50.0}}  # noqa: E731 -- no zyte-only fetch path -> always NOINFO
        try:
            for i in range(BILLING_CAP_NOINFO_ESCALATION_RUNS - 1):
                check_billing_cap_risk()
                pre_row, _ = ap.psql(
                    "SELECT incident_id FROM incidents WHERE provider = 'noinfotest' AND kind = 'UNKNOWN'"
                )
                assert not pre_row, (
                    f"world 8: must NOT escalate before the streak threshold "
                    f"(run {i + 1}/{BILLING_CAP_NOINFO_ESCALATION_RUNS - 1}), got incident {pre_row!r}"
                )
            print(f"world 8a ({BILLING_CAP_NOINFO_ESCALATION_RUNS - 1} NOINFO runs, no escalation yet): OK")

            check_billing_cap_risk()  # the Nth run -> streak hits the threshold
            inc_row8, _ = ap.psql(
                "SELECT incident_id, state FROM incidents WHERE provider = 'noinfotest' AND kind = 'UNKNOWN'"
            )
            assert inc_row8, "world 8b: expected an UNKNOWN incident once the NOINFO streak crossed threshold"
            inc_id8, inc_state8 = inc_row8.split(ap.SEP)
            assert inc_state8 == "WAITING_HUMAN", (
                f"world 8b: UNKNOWN is HUMAN_GENERIC (routing.json) -> must open straight into "
                f"WAITING_HUMAN, got {inc_state8!r}"
            )
            op_file_row, _ = ap.psql(
                f"SELECT operator_file FROM incidents WHERE incident_id = {ap.sql_literal(inc_id8)}"
            )
            assert op_file_row and os.path.isfile(op_file_row), (
                f"world 8b: HUMAN_GENERIC must write a real operator file, got {op_file_row!r}"
            )
            print("world 8b (NOINFO streak crosses threshold -> WAITING_HUMAN + operator file): OK")

            check_billing_cap_risk()  # one more tick with the streak still held
            count_row8, _ = ap.psql(
                "SELECT count(*) FROM incidents WHERE provider = 'noinfotest' AND kind = 'UNKNOWN'"
            )
            assert count_row8 == "1", f"world 8c: repeated NOINFO must merge, not duplicate, got count={count_row8}"
            print("world 8c (streak holding -> merges into the same incident, no duplicate): OK")
        finally:
            load_billing_config = real_load_billing_config

        # World 9 (zz03-15 / T-0215): the deadline-fallback executor end-to-end
        # against the real incidents/probe_log tables -- one incident, walked
        # through every world the task's acceptance criteria names plus the
        # differentiating controls that prove each clause is load-bearing
        # (flip ONE input at a time; the verdict must flip only for the input
        # that clause actually gates on).
        # load_billing_config/fetch_zyte_stats_spend are already `global` in
        # this function's scope (declared by world 6 above) -- redeclaring
        # them here would itself be a SyntaxError, same gotcha world 8's own
        # comment already names. get_provider_key is new to this function.
        global get_provider_key
        real_get_provider_key = get_provider_key
        real_load_billing_config = load_billing_config
        real_fetch_zyte_stats_spend = fetch_zyte_stats_spend
        fallback_cfg = {
            "cap_usd_month": 100.0, "organization_id": "999",
            "spend_source_fallback": {
                "deadline": "2026-09-21", "target": "unmeasurable_external",
                "ruling": "T-0124 ruling-1 (selftest fixture)",
            },
        }
        load_billing_config = lambda: {"zyte": fallback_cfg}  # noqa: E731
        fetch_zyte_stats_spend = lambda org_id, period_start=None: None  # noqa: E731 -- always failing this world
        before_deadline = datetime(2026, 9, 20, tzinfo=timezone.utc)
        try:
            # 9a: credential never supplied (probe_state='no_key') -- build the
            # streak up to WAITING_HUMAN exactly like world 8, but for zyte
            # (which DOES have a spend_source_fallback configured, unlike
            # world 8's noinfotest) so this world proves the ABSENCE of a key
            # blocks the fallback even when a fallback rule genuinely exists.
            get_provider_key = lambda name: None  # noqa: E731 -- 'no_key' every call
            for _ in range(BILLING_CAP_NOINFO_ESCALATION_RUNS):
                check_billing_cap_risk(now=before_deadline)
            inc_row9, _ = ap.psql(
                "SELECT incident_id, state FROM incidents WHERE provider = 'zyte' AND kind = 'UNKNOWN'"
            )
            assert inc_row9, "world 9a: expected an UNKNOWN incident once the streak crossed threshold"
            inc_id9, inc_state9 = inc_row9.split(ap.SEP)
            assert inc_state9 == "WAITING_HUMAN", f"world 9a: expected WAITING_HUMAN, got {inc_state9!r}"
            print("world 9a (no_key streak crosses threshold -> WAITING_HUMAN, same as world 8): OK")

            # 9b (boundary #4 control): jump `now` to decades past the
            # deadline, credential STILL never supplied -- must stay
            # WAITING_HUMAN. If this control were absent, a bug that fires on
            # date alone would pass every other world in this file undetected.
            far_future = datetime(2099, 1, 1, tzinfo=timezone.utc)
            check_billing_cap_risk(now=far_future)
            state_row9b, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id9)}")
            assert state_row9b == "WAITING_HUMAN", (
                f"world 9b: no_key must not fire the fallback even 70+ years past the deadline, "
                f"got {state_row9b!r}"
            )
            no_marker_row9b, _ = ap.psql(
                "SELECT count(*) FROM probe_log WHERE provider = 'zyte' AND kind = 'usage_api' "
                "AND detail LIKE 'spend_source=%'"
            )
            assert no_marker_row9b == "0", (
                f"world 9b: no_key must never write the fallback marker, got count={no_marker_row9b}"
            )
            print("world 9b (no_key + far-future date -> still WAITING_HUMAN, no marker written): OK")

            # 9c (differentiating control for 9d): a credential now present
            # ('attempted') but the deadline NOT yet reached -- must also
            # stay WAITING_HUMAN. Proves 9d below fires because the date
            # crossed, not merely because the credential started existing.
            get_provider_key = lambda name: "fake-stats-key-for-selftest"  # noqa: E731 -- probe_state='attempted'
            check_billing_cap_risk(now=before_deadline)
            state_row9c, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id9)}")
            assert state_row9c == "WAITING_HUMAN", (
                f"world 9c: attempted-but-failing BEFORE the deadline must not fire yet, got {state_row9c!r}"
            )
            print("world 9c (attempted failure, deadline not yet reached -> still WAITING_HUMAN): OK")

            # 9d: cross the deadline with the SAME still-failing 'attempted'
            # probe -- must now move WAITING_HUMAN to VERIFYING (never
            # straight to RESOLVED -- C0.3, same pattern
            # advance_quota_incidents_if_recovered uses above: this function
            # only proposes the recheck, the next real probe earns RESOLVED)
            # and leave exactly one durable probe_log marker.
            after_deadline = datetime(2026, 9, 22, tzinfo=timezone.utc)
            check_billing_cap_risk(now=after_deadline)
            state_row9d, _ = ap.psql(f"SELECT state FROM incidents WHERE incident_id = {ap.sql_literal(inc_id9)}")
            assert state_row9d == "VERIFYING", (
                f"world 9d: deadline passed + attempted failure -> expected VERIFYING, got {state_row9d!r}"
            )
            marker_row9d, _ = ap.psql(
                "SELECT count(*) FROM probe_log WHERE provider = 'zyte' AND kind = 'usage_api' "
                "AND detail LIKE 'spend_source=unmeasurable_external%'"
            )
            assert marker_row9d == "1", f"world 9d: expected exactly one fallback marker row, got {marker_row9d}"
            print("world 9d (deadline crossed, still-attempted failure -> WAITING_HUMAN moves to "
                  "VERIFYING, probe_log marker written): OK")

            # 9e: idempotency -- another run well past the deadline must not
            # duplicate the marker (the incident is no longer OPEN/
            # WAITING_HUMAN, and zyte_fallback_marker_applied() short-circuits
            # before even looking at incidents again).
            check_billing_cap_risk(now=after_deadline)
            marker_row9e, _ = ap.psql(
                "SELECT count(*) FROM probe_log WHERE provider = 'zyte' AND kind = 'usage_api' "
                "AND detail LIKE 'spend_source=unmeasurable_external%'"
            )
            assert marker_row9e == "1", (
                f"world 9e: repeat run past the deadline must not duplicate the marker, got {marker_row9e}"
            )
            print("world 9e (repeat run past deadline -> idempotent, no duplicate marker/note): OK")
        finally:
            get_provider_key = real_get_provider_key
            load_billing_config = real_load_billing_config
            fetch_zyte_stats_spend = real_fetch_zyte_stats_spend

        # World 10 (T-NOP1112B): ledger_estimate monthly cap, end to end through the REAL
        # check_billing_cap_risk / main(). Only load_billing_config, the Telegram send and the state
        # file path are substituted.
        import tempfile as _tf10, types as _types10
        ap.psql("ALTER TABLE tools ADD COLUMN IF NOT EXISTS upstream_cost_usd numeric")
        state10 = _tf10.mktemp(prefix="ap-limit-state10-")
        os.environ["LIMIT_ALERT_STATE"] = state10
        sent10 = []
        real_tg_send = ap.tg_send
        ap.tg_send = lambda text: (sent10.append(text), True)[1]  # noqa: E731
        for prov10 in ("paidtest", "paidnull"):
            ap.psql("INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
                    f"probe_interval_s) VALUES ('{prov10}', 'HEALTHY', now(), now(), 3600) "
                    "ON CONFLICT (provider) DO NOTHING")
        ap.psql("INSERT INTO tools (tool_id, provider, upstream_cost_usd) VALUES "
                "('paidtest.a', 'paidtest', 0.01), ('paidtest.b', 'paidtest', 0.01)")
        ap.psql("INSERT INTO tools (tool_id, provider, upstream_cost_usd) VALUES "
                "('paidnull.a', 'paidnull', 0.01), ('paidnull.b', 'paidnull', NULL)")
        for tid, n in (("paidtest.a", 75), ("paidtest.b", 75), ("paidnull.a", 500), ("paidnull.b", 500)):
            ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status) "
                    f"SELECT '{tid}', true, 'failed' FROM generate_series(1, {n})")
        # an old row and a not-called row must not count
        ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status, created_at) VALUES "
                "('paidtest.a', true, 'success', now() - interval '70 days'), "
                "('paidtest.a', false, 'success', now())")
        paid_billing = {"cap_usd_month": 2, "spend_source": "ledger_estimate", "monthly_fee_usd": 0}
        load_billing_config = lambda: {"paidtest": dict(paid_billing)}  # noqa: E731
        try:
            assert fetch_ledger_estimate_spend("paidtest", 0) is not None
            assert abs(fetch_ledger_estimate_spend("paidtest", 0) - 1.5) < 1e-9, "failed calls count; old/uncalled do not"
            check_billing_cap_risk()
            risk10, _ = ap.psql("SELECT risk FROM provider_status WHERE provider = 'paidtest'")
            assert risk10 not in ("EXHAUSTED", "NOINFO", ""), f"world 10a: 1.5 of 2 must not be EXHAUSTED, got {risk10!r}"
            assert len(sent10) == 1 and "paidtest" in sent10[0], f"world 10a: half-cap notice once, got {sent10}"
            check_billing_cap_risk()
            assert len(sent10) == 1, "world 10a: second run must not send the half-cap notice again"
            print("world 10a (1.5 of 2 -> not EXHAUSTED, half-cap notice once, not again): OK")

            ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status) "
                    "SELECT 'paidtest.a', true, 'success' FROM generate_series(1, 50)")
            check_billing_cap_risk()
            risk10, _ = ap.psql("SELECT risk FROM provider_status WHERE provider = 'paidtest'")
            assert risk10 == "EXHAUSTED", f"world 10b: 2.0 of 2 must be EXHAUSTED, got {risk10!r}"
            inc10, _ = ap.psql("SELECT state FROM incidents WHERE provider = 'paidtest' AND kind = 'QUOTA_EXHAUSTED'")
            assert inc10 == "OPEN", f"world 10b: incident must be opened, got {inc10!r}"
            assert len(sent10) == 1, "world 10b: still one notice this month"
            print("world 10b (200 calls -> EXHAUSTED + incident opened): OK")

            load_billing_config = lambda: {"paidnull": dict(paid_billing)}  # noqa: E731
            assert fetch_ledger_estimate_spend("paidnull", 0) is None, "world 10c: NULL cost -> None"
            check_billing_cap_risk()
            risk10, _ = ap.psql("SELECT risk FROM provider_status WHERE provider = 'paidnull'")
            assert risk10 == "NOINFO", f"world 10c: a tool with NULL cost must be NOINFO, got {risk10!r}"
            assert risk10 != "EXHAUSTED"
            print("world 10c (NULL cost tool -> NOINFO, never EXHAUSTED): OK")

            # World 10d: order. The free-limit loop in main() would write a DIFFERENT risk for this
            # provider (credits, free_limit 100, 60 calls -> 40 % remaining -> WARNING); the cap run must
            # be the last (only) writer: 60 calls x 0.01 = 0.6 of 2 -> NORMAL.
            ap.psql("INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
                    "probe_interval_s) VALUES ('paidorder', 'HEALTHY', now(), now(), 3600) ON CONFLICT (provider) DO NOTHING")
            ap.psql("INSERT INTO tools (tool_id, provider, upstream_cost_usd) VALUES ('paidorder.a', 'paidorder', 0.01)")
            ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status) "
                    "SELECT 'paidorder.a', true, 'success' FROM generate_series(1, 60)")
            load_billing_config = lambda: {"paidorder": dict(paid_billing)}  # noqa: E731
            tmp_root10 = _tf10.mkdtemp(prefix="ap10-order-")
            os.makedirs(f"{tmp_root10}/src/config")
            json.dump({"paidorder": {"limit_type": "credits", "free_limit": 100, "display_name": "Order",
                                     "paid_balance": True, "billing": dict(paid_billing)}},
                      open(f"{tmp_root10}/src/config/provider-limits.json", "w"))
            g10 = globals()
            saved10 = {k: g10[k] for k in ("ROOT", "gh", "check_auto_recharge_spend", "check_uncapped_billing_recovery")}
            g10["gh"] = lambda *a, **k: _types10.SimpleNamespace(stdout="[]", stderr="", returncode=0)
            for fn in ("check_auto_recharge_spend", "check_uncapped_billing_recovery"):
                g10[fn] = lambda *a, **k: None
            g10["ROOT"] = tmp_root10
            try:
                main()
            finally:
                g10.update(saved10)
            risk10, _ = ap.psql("SELECT risk FROM provider_status WHERE provider = 'paidorder'")
            assert risk10 == "NORMAL", f"world 10d: cap run must be the last risk writer (NORMAL), got {risk10!r}"
            wrote10, _ = ap.psql("SELECT count(*) FROM probe_log WHERE provider = 'paidorder' AND detail NOT LIKE 'billing-cap%'")
            assert wrote10 == "0", "world 10d: the free-limit loop must not write for a ledger_estimate provider"
            print("world 10d (order: free-limit loop skips ledger_estimate provider, cap run is the last writer): OK")
        finally:
            load_billing_config = real_load_billing_config
            ap.tg_send = real_tg_send
            os.environ.pop("LIMIT_ALERT_STATE", None)
            try:
                os.remove(state10)
            except OSError:
                pass

        # World 11 (T-1131): a prepaid balance, end to end through the REAL check_billing_cap_risk,
        # with a disposable Redis for the refused-call count. Cap 10, balance 2, cost 0.01.
        import tempfile as _tf11
        redis_name = "autopilot-t1131-selftest-redis"
        subprocess.run(["docker", "rm", "-f", redis_name], capture_output=True)
        rr = subprocess.run(["docker", "run", "-d", "--name", redis_name, "redis:7-alpine"],
                            capture_output=True, text=True)
        assert rr.returncode == 0, f"world 11: could not start redis: {rr.stderr}"
        global REDIS_CONTAINER
        saved_redis, REDIS_CONTAINER = REDIS_CONTAINER, redis_name
        state11 = _tf11.mktemp(prefix="ap-limit-state11-")
        os.environ["LIMIT_ALERT_STATE"] = state11
        sent11 = []
        real_tg_send = ap.tg_send
        ap.tg_send = lambda text: (sent11.append(text), True)[1]  # noqa: E731
        try:
            for _ in range(60):
                if (_redis("PING") or "").strip() == "PONG":
                    break
                time.sleep(0.5)
            ap.psql("ALTER TABLE execution_ledger ADD COLUMN agent_id text, ADD COLUMN billing_status text, "
                    "ADD COLUMN cost_usd numeric")
            ap.psql("INSERT INTO provider_status (provider, state, state_since, next_probe_at, "
                    "probe_interval_s) VALUES ('prepaidtest', 'HEALTHY', now(), now(), 3600)")
            ap.psql("INSERT INTO tools (tool_id, provider, upstream_cost_usd) VALUES "
                    "('prepaidtest.a', 'prepaidtest', 0.01)")
            month_start = datetime.now(timezone.utc).date().replace(day=1)
            since = month_start - timedelta(days=20)
            prepaid = {"cap_usd_month": 10, "spend_source": "ledger_estimate", "monthly_fee_usd": 0,
                       "prepaid_usd": 2, "prepaid_since": since.isoformat()}
            load_billing_config = lambda: {"prepaidtest": dict(prepaid)}  # noqa: E731

            def _calls(n, agent, paid_cost="NULL"):
                status = "'PAID'" if paid_cost != "NULL" else "'REFUNDED'"
                ap.psql("INSERT INTO execution_ledger (tool_id, provider_called, status, agent_id, "
                        "billing_status, cost_usd) SELECT 'prepaidtest.a', true, 'success', "
                        f"'{agent}', {status}, {paid_cost} FROM generate_series(1, {n})")

            def _risk():
                return ap.psql("SELECT risk FROM provider_status WHERE provider = 'prepaidtest'")[0]

            def _incidents():
                return ap.psql("SELECT count(*) FROM incidents WHERE provider = 'prepaidtest' "
                               "AND kind = 'QUOTA_EXHAUSTED'")[0]

            def _demand(*caller_counts):
                for caller, n in caller_counts:
                    _redis("HINCRBY", "quota_refused:prepaidtest", caller, str(n))

            _calls(100, "agent-a", "0.02")
            _calls(50, "agent-b")
            check_billing_cap_risk()
            assert _risk() not in ("EXHAUSTED", "NOINFO", ""), f"world 11a: 1.5 of 2, got {_risk()!r}"
            assert sent11 == [], f"world 11a: no notice yet, got {sent11}"
            print("world 11a (150 calls -> not EXHAUSTED): OK")

            _demand(("stale-caller", 7))  # refusals from before this episode must not be reported
            _calls(50, "agent-c", "0.02")
            check_billing_cap_risk()
            assert _risk() == "EXHAUSTED", f"world 11b: 2.0 of 2 must be EXHAUSTED, got {_risk()!r}"
            expected = ap.tg("billing_prepaid_exhausted", provider="prepaidtest",
                             days=(datetime.now(timezone.utc).date() - since).days, calls=200, agents=2,
                             revenue="3.00", prepaid="2")
            assert sent11 == [expected], f"world 11b: one notice with the numbers, got {sent11}"
            assert _incidents() == "1", "world 11b: incident opened"
            ap.psql("UPDATE incidents SET state = 'RESOLVED', resolved_at = now() WHERE provider = 'prepaidtest'")
            check_billing_cap_risk()
            assert sent11 == [expected], "world 11b: no second notice"
            assert _incidents() == "1", "world 11b: a resolved incident is not reopened in the same episode"
            print("world 11b (200 calls -> EXHAUSTED, one notice, one incident, not repeated): OK")

            ap.psql("UPDATE execution_ledger SET created_at = "
                    f"{ap.sql_literal(month_start.isoformat())}::timestamp - interval '12 hours' "
                    "WHERE tool_id = 'prepaidtest.a'")
            assert fetch_ledger_estimate_spend("prepaidtest", 0) == 0.0, "world 11c: nothing this month"
            os.remove(state11)  # no held episode: the estimate alone must find the balance spent
            ap.psql("UPDATE provider_status SET risk = 'NORMAL' WHERE provider = 'prepaidtest'")
            check_billing_cap_risk()
            assert _risk() == "EXHAUSTED", f"world 11c: previous month still counts, got {_risk()!r}"
            print("world 11c (all calls in the previous month -> still EXHAUSTED): OK")

            ap.psql("UPDATE tools SET upstream_cost_usd = 0.001 WHERE tool_id = 'prepaidtest.a'")
            check_billing_cap_risk()
            assert _risk() == "EXHAUSTED", f"world 11d: a re-price does not restore, got {_risk()!r}"
            ap.psql("UPDATE tools SET upstream_cost_usd = NULL WHERE tool_id = 'prepaidtest.a'")
            check_billing_cap_risk()
            assert _risk() == "EXHAUSTED", f"world 11d: a held episode stays EXHAUSTED, got {_risk()!r}"
            os.remove(state11)
            check_billing_cap_risk()
            assert _risk() == "NOINFO", f"world 11d: unknown cost and no episode -> NOINFO, got {_risk()!r}"
            ap.psql("UPDATE tools SET upstream_cost_usd = 0.01 WHERE tool_id = 'prepaidtest.a'")
            check_billing_cap_risk()
            print("world 11d (held over re-price and unknown cost; unknown cost without episode -> NOINFO): OK")

            sent11.clear()
            later = datetime.now(timezone.utc) + timedelta(days=8)
            check_billing_cap_risk(now=later)
            assert sent11 == [], f"world 11e: 0 refused calls -> nothing sent, got {sent11}"
            _demand(("caller-1", 2), ("caller-2", 1))
            check_billing_cap_risk()
            assert sent11 == [], "world 11e: not before 7 days"
            check_billing_cap_risk(now=later)
            exhausted_day = datetime.now(timezone.utc).date().isoformat()
            expected = ap.tg("billing_prepaid_demand", provider="prepaidtest", calls=3, callers=2,
                             since=exhausted_day)
            assert sent11 == [expected] and " 3," in expected, f"world 11e: 3 calls, 2 callers, got {sent11}"
            check_billing_cap_risk(now=later + timedelta(days=1))
            assert len(sent11) == 1, "world 11e: weekly, not hourly"
            check_billing_cap_risk(now=later + timedelta(days=8))
            assert len(sent11) == 2, "world 11e: again after another week"
            print("world 11e (unmet demand: 3 calls / 2 callers weekly; 0 -> nothing): OK")

            prepaid["prepaid_usd"] = 5
            sent11.clear()
            check_billing_cap_risk()
            assert _risk() == "NORMAL", f"world 11f: 2 of 5 restores, got {_risk()!r}"
            assert sent11 == [], "world 11f: nothing sent on restore"
            state_row, _ = ap.psql("SELECT count(*) FROM incidents WHERE provider = 'prepaidtest' "
                                   "AND state = 'OPEN'")
            assert state_row == "0", "world 11f: no OPEN incident left"
            prepaid["prepaid_usd"] = 2
            check_billing_cap_risk()
            assert _risk() == "EXHAUSTED"
            assert sent11 == [], "world 11f: one notice per prepaid_since value"
            assert read_quota_refusals("prepaidtest") == (0, 0), "world 11f: a new episode counts from zero"
            prepaid["prepaid_since"] = month_start.isoformat()
            check_billing_cap_risk()
            assert _risk() == "NORMAL", f"world 11f: moved prepaid_since restores, got {_risk()!r}"
            print("world 11f (raised prepaid_usd or moved prepaid_since restores): OK")
        finally:
            load_billing_config = real_load_billing_config
            ap.tg_send = real_tg_send
            REDIS_CONTAINER = saved_redis
            os.environ.pop("LIMIT_ALERT_STATE", None)
            subprocess.run(["docker", "rm", "-f", "-v", redis_name], capture_output=True)
            try:
                os.remove(state11)
            except OSError:
                pass

        print("selftest-db: ALL WORLDS OK")
        return 0
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
        raise SystemExit(0)
    if "--selftest-db" in sys.argv:
        raise SystemExit(selftest_db())
    raise SystemExit(main())
