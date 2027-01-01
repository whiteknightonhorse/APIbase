#!/usr/bin/env python3
"""onboard-review.py — T-SITE-D: operator review of /onboard submissions (host script).

  onboard-review.py list
  onboard-review.py accept <id> --note "..."
  onboard-review.py reject <id> --note "..."
  onboard-review.py waitlist <id> --note "..."
  onboard-review.py --selftest

Writes status + moderation_result = {decision, note, by:"operator", at}. accept, reject and waitlist refuse an id that is not pending or waitlisted; waitlist on a wait-listed row replaces its note and time.
"""
import json
import subprocess
import sys
from datetime import datetime, timezone

STATUS = {"accept": "accepted", "reject": "rejected", "waitlist": "waitlisted"}


def sql_str(s):
    return "'" + str(s).replace("'", "''") + "'"


def moderation_json(decision, note, now):
    return json.dumps({"decision": decision, "note": note, "by": "operator", "at": now.strftime("%Y-%m-%dT%H:%M:%SZ")})


def build_update(decision, sub_id, note, now):
    return (
        f"UPDATE onboarding_submissions SET status = {sql_str(STATUS[decision])}, "
        f"moderation_result = {sql_str(moderation_json(decision, note, now))}::jsonb "
        f"WHERE submission_id = {sql_str(sub_id)} AND status IN ('pending', 'waitlisted') RETURNING submission_id"
    )


LIST_SQL = (
    "SELECT submission_id, created_at::date, company_name, category, COALESCE(pay_model, '-'), COALESCE(upstream_consent, '-'), api_url, contact_email "
    "FROM onboarding_submissions WHERE status = 'pending' ORDER BY created_at"
)


def psql(sql):
    r = subprocess.run(
        ["docker", "exec", "apibase-postgres-1", "psql", "-U", "apibase", "-d", "apibase", "-tA", "-F", " | ", "-c", sql],
        capture_output=True, text=True,
    )
    return r.stdout.strip(), r.returncode, r.stderr.strip()


def render_list(out):
    """Label the pay_model (5th) and upstream_consent (6th) columns in each printed row."""
    lines = []
    for line in out.splitlines():
        cols = line.split(" | ")
        if len(cols) >= 6:
            cols[4] = "pay_model=" + cols[4]
            cols[5] = "consent=" + cols[5]
        lines.append(" | ".join(cols))
    return "\n".join(lines)


def list_row_sql_has_pay_model():
    return "pay_model" in LIST_SQL


def selftest():
    assert list_row_sql_has_pay_model()
    assert "COALESCE(pay_model, '-')" in LIST_SQL and 'x402_upstream' not in LIST_SQL
    assert "COALESCE(pay_model, '-'), COALESCE(upstream_consent, '-')" in LIST_SQL
    row = "s1 | 2026-10-14 | Acme | other | x402_upstream | 1 | https://a.example | a@example.com"
    assert "pay_model=x402_upstream" in render_list(row)
    assert "consent=1 | https://a.example" in render_list(row)
    assert "consent=- |" in render_list(row.replace(" | 1 | ", " | - | "))
    assert "pay_model=-" in render_list(row.replace("x402_upstream", "-"))
    now = datetime(2026, 10, 14, 12, 0, 0, tzinfo=timezone.utc)
    m = json.loads(moderation_json("accept", "it's ok", now))
    assert m == {"decision": "accept", "note": "it's ok", "by": "operator", "at": "2026-10-14T12:00:00Z"}
    q = build_update("reject", "s'1", "no", now)
    assert "status = 'rejected'" in q and "'s''1'" in q and "status IN ('pending', 'waitlisted')" in q
    assert "status IN ('pending', 'waitlisted')" in build_update("accept", "s1", "", now)
    wq = build_update("waitlist", "s1", "", now)
    assert "status IN ('pending', 'waitlisted')" in wq and "status = 'waitlisted'" in wq
    assert "status = 'accepted'" in build_update("accept", "s1", "", now)
    print("onboard-review selftest OK")


def main(argv):
    if "--selftest" in argv:
        selftest()
        return 0
    if argv and argv[0] == "list":
        out, rc, err = psql(LIST_SQL)
        print((render_list(out) or "no pending submissions") if rc == 0 else err)
        return rc
    if len(argv) >= 2 and argv[0] in STATUS:
        note = argv[argv.index("--note") + 1] if "--note" in argv and argv.index("--note") + 1 < len(argv) else ""
        out, rc, err = psql(build_update(argv[0], argv[1], note, datetime.now(timezone.utc)))
        if rc != 0:
            print(err)
            return rc
        if not out.startswith(argv[1]):
            print(f"refused: {argv[1]} is not a pending or waitlisted submission")
            return 1
        print(f"{argv[1]} -> {STATUS[argv[0]]}")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
