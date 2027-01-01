#!/usr/bin/env python3
"""outside-payer-alerts.py - one Telegram line when a wallet outside the internal list pays for a
tool call (T-1250, MARKET-SIGNALS-APIBASE-1222 ruling-5 B). Scheduled hourly.

Reads the PAID execution_ledger rows of the last 24 hours as fleet_ro. A wallet pages when it is
new, or was last present more than 30 days ago; a payer value that is not a wallet address (a
label) pages once per UTC day. Telegram text: outside_payer_* keys of tg-strings.ru.json.
Run: no args = tick; --selftest = pure-logic checks (no DB, no network).
"""
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import refund_common as rc  # noqa: E402

STATE_FILE = os.environ.get("OUTSIDE_PAYER_STATE", rc.STATE_DIR + "/outside-payer-alerts.json")
WALLET_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
REPAGE_AFTER_DAYS = 30
FORGET_AFTER_DAYS = 90
MAX_WALLET_LINES = 10
MAX_TOOLS_CHARS = 120
QUERY = (
    "SELECT json_build_object('payer', payer, 'n', count(*), 'total', sum(cost_usd), "
    "'first', to_char(min(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI'), "
    "'tools', string_agg(DISTINCT tool_id, ', ')) FROM execution_ledger "
    "WHERE billing_status = 'PAID' AND payer IS NOT NULL "
    "AND created_at >= now() - interval '24 hours' GROUP BY payer"
)


def age_days(then, day):
    return (date.fromisoformat(day) - date.fromisoformat(then)).days


def is_wallet(payer):
    return WALLET_RE.match(payer) is not None


def classify(rows, internal, seen, labels, day):
    """Pure. Returns (new wallet rows, new label rows). internal holds lowercase addresses."""
    new_payers, new_labels = [], []
    for r in rows:
        payer = r["payer"]
        if payer.lower() in internal:
            continue
        if is_wallet(payer):
            last = seen.get(payer.lower())
            if last is None or age_days(last, day) > REPAGE_AFTER_DAYS:
                new_payers.append(r)
        elif labels.get(payer) != day:
            new_labels.append(r)
    return new_payers, new_labels


def render(new_payers, new_labels, tg):
    """Pure. One line per new wallet (capped) and per new label."""
    lines = [
        tg["outside_payer_new"].format(payer=r["payer"], n=r["n"], total=rc.fmt(r["total"]),
                                       first=r["first"], tools=r["tools"][:MAX_TOOLS_CHARS])
        for r in new_payers[:MAX_WALLET_LINES]
    ]
    if len(new_payers) > MAX_WALLET_LINES:
        lines.append(f"+{len(new_payers) - MAX_WALLET_LINES} more")
    lines += [
        tg["outside_payer_label"].format(label=r["payer"], n=r["n"], tools=r["tools"][:MAX_TOOLS_CHARS])
        for r in new_labels
    ]
    return "\n".join(lines)


def tick():
    tg = rc.load_tg_strings()
    # Raises on a missing or broken list: never page every wallet as outside.
    internal = {a.lower() for a in rc.load_internal_wallets()}
    day = rc.utc_day(datetime.now(timezone.utc))
    raw, code = rc.sql(QUERY, role="fleet_ro")
    if code != 0:
        print("outside-payer-alerts: query failed")
        return 1
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    state = rc.load_json_state(STATE_FILE)
    seen, labels = state.get("seen", {}), state.get("labels", {})
    new_payers, new_labels = classify(rows, internal, seen, labels, day)
    outside = [r["payer"].lower() for r in rows if is_wallet(r["payer"]) and r["payer"].lower() not in internal]
    message = render(new_payers, new_labels, tg)
    if message and not rc.tg_send(message):
        print("FAILED to send; retried next tick")
    else:
        # Every outside wallet present is refreshed, so a steady payer never ages out.
        seen.update({w: day for w in outside})
        labels.update({r["payer"]: day for r in new_labels})
        seen = {w: d for w, d in seen.items() if age_days(d, day) <= FORGET_AFTER_DAYS}
        rc.save_json_state(STATE_FILE, {"seen": seen, "labels": labels})
    print(f"outside-payer-alerts: {len(new_payers)} new wallets, {len(new_labels)} labels, "
          f"{len(outside)} outside wallets in 24 h")
    return 0


def selftest():
    tg = rc.load_tg_strings()
    day = "2026-11-03"

    def ago(n):
        return (date.fromisoformat(day) - timedelta(days=n)).isoformat()

    def row(payer):
        return {"payer": payer, "n": 2, "total": 0.002, "first": "2026-11-03 10:00", "tools": "t.x, " * 60}

    mixed, wallet = "0x" + "AbCd" * 10, "0x" + "b" * 40
    assert classify([row(mixed)], {mixed.lower()}, {}, {}, day) == ([], []), "internal, mixed case"
    assert classify([row(wallet)], set(), {}, {}, day) == ([row(wallet)], []), "unseen wallet is new"
    assert classify([row(wallet)], set(), {wallet: ago(1)}, {}, day) == ([], []), "seen yesterday"
    assert classify([row(wallet)], set(), {wallet: ago(30)}, {}, day) == ([], []), "30 days is not new"
    assert classify([row(wallet)], set(), {wallet: ago(31)}, {}, day)[0], "31 days ago pages again"
    assert classify([row(mixed)], set(), {mixed.lower(): ago(1)}, {}, day) == ([], []), "seen is lowercase"
    label = "unknown-mpp-payer"
    assert classify([row(label)], set(), {}, {}, day) == ([], [row(label)]), "a label, never a wallet"
    assert classify([row(label)], set(), {}, {label: day}, day) == ([], []), "once per day"
    assert classify([row(label)], set(), {}, {label: ago(1)}, day)[1], "a new day pages the label again"
    many = [row(f"0x{i:040x}") for i in range(12)]
    lines = render(many, [], tg).split("\n")
    assert len(lines) == 11 and lines[-1] == "+2 more", "10 wallet lines and the rest counted"
    text = render([row(wallet)], [row(label)], tg)
    assert "{" not in text and wallet in text and label in text and "$0.002" in text
    assert ("t.x, " * 60)[:MAX_TOOLS_CHARS + 1] not in text, "tools are cut"
    print("selftest ok")
    return 0


if __name__ == "__main__":
    sys.exit(selftest() if "--selftest" in sys.argv else tick())
