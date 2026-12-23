#!/usr/bin/env python3
"""contact-review.py — T-1084: operator review of contact messages (host script).

  contact-review.py list
  contact-review.py replied <message_id>
  contact-review.py spam <message_id>
  contact-review.py spam-ip <ip_address> --expect <n>
  contact-review.py --selftest

Writes contact_messages.status only, and only on a row whose status is new. spam-ip writes nothing
unless the address has exactly <n> new rows.
"""
import contextlib
import io
import json
import re
import subprocess
import sys

STATUSES = ("replied", "spam")
ID_RE = re.compile(r"cm_[0-9a-f]{12}")
IP_RE = re.compile(r"[0-9a-fA-F:.]+")


def sql_str(s):
    return "'" + str(s).replace("'", "''") + "'"


def build_update(status, message_id):
    return (
        f"UPDATE contact_messages SET status = {sql_str(STATUSES[STATUSES.index(status)])} "
        f"WHERE message_id = {sql_str(message_id)} AND status = 'new' RETURNING message_id"
    )


def build_count_ip(ip):
    return f"SELECT count(*) FROM contact_messages WHERE ip_address = {sql_str(ip)} AND status = 'new'"


def build_update_ip(ip, expect):
    # The count is repeated inside the UPDATE (same snapshot), so a message that arrives after the
    # SELECT makes this write nothing instead of one row more than expected.
    return (
        f"UPDATE contact_messages SET status = 'spam' WHERE ip_address = {sql_str(ip)} AND status = 'new' "
        f"AND ({build_count_ip(ip)}) = {int(expect)} RETURNING message_id"
    )


# One JSON object per line: a message body with newlines cannot split a row.
LIST_SQL = (
    "SELECT row_to_json(t) FROM (SELECT message_id, "
    "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS created_at, ip_address, email, message "
    "FROM contact_messages WHERE status = 'new' ORDER BY contact_messages.created_at) t"
)


def psql(sql):
    r = subprocess.run(
        ["docker", "exec", "apibase-postgres-1", "psql", "-U", "apibase", "-d", "apibase", "-tA", "-F", " | ", "-c", sql],
        capture_output=True, text=True,
    )
    return r.stdout.strip(), r.returncode, r.stderr.strip()


def clean(text):
    """One printable line: the fields come from an anonymous form and reach the operator's terminal."""
    return "".join(c for c in " ".join(text.split()) if c.isprintable())


def render_list(out):
    lines = []
    # split("\n"), not splitlines(): U+2028 inside a JSON string is not a row boundary.
    for line in out.split("\n"):
        if not line:
            continue
        row = json.loads(line)
        lines.append(" | ".join([
            row["message_id"], row["created_at"], row["ip_address"], clean(row["email"]), clean(row["message"])[:80],
        ]))
    return "\n".join(lines)


def returned_ids(out):
    """RETURNING rows without psql's "UPDATE n" command tag."""
    return [line for line in out.split("\n") if ID_RE.fullmatch(line)]


def set_status(status, message_id):
    if not ID_RE.fullmatch(message_id):
        print(f"refused: {message_id!r} is not a message id")
        return 1
    out, rc, err = psql(build_update(status, message_id))
    if rc != 0:
        print(err)
        return rc
    if not returned_ids(out):
        print(f"refused: {message_id} is not new")
        return 1
    print(f"{message_id} -> {status}")
    return 0


def spam_ip(ip, expect):
    if not IP_RE.fullmatch(ip):
        print(f"refused: {ip!r} is not an ip address")
        return 1
    out, rc, err = psql(build_count_ip(ip))
    if rc != 0:
        print(err)
        return rc
    if int(out) != expect:
        print(f"refused: {out} new rows from {ip}, expected {expect}")
        return 1
    out, rc, err = psql(build_update_ip(ip, expect))
    if rc != 0:
        print(err)
        return rc
    written = len(returned_ids(out))
    if written != expect:
        print(f"refused: rows from {ip} changed during the run, {written} written, expected {expect}")
        return 1
    print(written)
    return 0


def selftest():
    q = build_update("replied", "a'b")
    assert "message_id = 'a''b'" in q and "status = 'replied'" in q and "AND status = 'new'" in q
    q = build_update_ip("a'b", 3)
    assert q.count("ip_address = 'a''b'") == 2 and q.count("status = 'new'") == 2 and "= 3 RETURNING" in q
    row = {"message_id": "cm_0123456789ab", "created_at": "2026-12-23 00:00", "ip_address": "::1",
           "email": "a@example.com", "message": "one\r\n\ttwo\u2028" + "x" * 100}
    shown = render_list(json.dumps(row, ensure_ascii=False))
    body = shown.split(" | ")[4]
    assert "\n" not in shown and body == "one two " + "x" * 72 and len(body) == 80
    selftest_writes()
    print("OK")


def selftest_writes():
    """psql is replaced by canned output: a differing count and a row that is not new write nothing."""
    global psql
    real, sent = psql, []

    def fake(sql):
        sent.append(sql)
        return ("3" if sql.startswith("SELECT") else "UPDATE 0"), 0, ""

    psql = fake
    try:
        with contextlib.redirect_stdout(io.StringIO()) as said:
            assert spam_ip("198.51.100.7", 2) == 1 and len(sent) == 1 and sent[0].startswith("SELECT count(*)")
            assert set_status("spam", "cm_0123456789ab") == 1
        assert "refused: 3 new rows from 198.51.100.7, expected 2" in said.getvalue()
        assert "refused: cm_0123456789ab is not new" in said.getvalue()
    finally:
        psql = real


def main(argv):
    if argv == ["--selftest"]:
        selftest()
        return 0
    if argv == ["list"]:
        out, rc, err = psql(LIST_SQL)
        if rc != 0:
            print(err)
        elif out:
            print(render_list(out))
        return rc
    if len(argv) == 2 and argv[0] in STATUSES:
        return set_status(argv[0], argv[1])
    if len(argv) == 4 and argv[0] == "spam-ip" and argv[2] == "--expect" and re.fullmatch(r"[0-9]+", argv[3]):
        return spam_ip(argv[1], int(argv[3]))
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
