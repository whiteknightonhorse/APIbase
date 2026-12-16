#!/usr/bin/env python3
"""COURSE-E2E-LANE-1216/1: the meter api-e2e for runs that do not pass api-call (meter lanes).

Subcommands: precheck | meter | record. Stdlib only. No network call, no child process, no key file.
Refusal = exit 75 with one line `api-e2e refused: <reason>` on stderr.
Usage is read from transcript *jsonl files and priced at the full rate (never the batch rate).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I does not put the script directory on sys.path
from api_credits import (ID_RE, LEDGER_DIR, append_ledger, load_config, now, read_cycle,  # noqa: E402
                         read_ledger, refuse, tenant_name, totals)

PROG = "api-e2e"


def fail(reason):
    return refuse(reason, PROG)


def halted():
    try:
        names = os.listdir(LEDGER_DIR)
    except OSError:
        return False
    return any(n == "HALT" or n.startswith("HALT-") for n in names)


def parse_flags(argv, allowed):
    out = {}
    i = 0
    while i < len(argv):
        if argv[i] in allowed and i + 1 < len(argv) and argv[i] not in out:
            out[argv[i]] = argv[i + 1]
            i += 2
            continue
        return None
    return out


def num(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else 0


def sum_run(directory):
    """Returns {message group key: {model, i, o, cr, cw, w1h}}: every *jsonl under directory, grouped by message.id, max per field."""
    groups = {}
    anon = 0
    for root, _dirs, files in os.walk(directory):
        for fn in sorted(files):
            if not fn.endswith("jsonl"):
                continue
            try:
                f = open(os.path.join(root, fn), encoding="utf-8", errors="replace")
            except OSError:
                continue
            with f:
                try:
                    for line in f:
                        try:
                            o = json.loads(line)
                        except (ValueError, RecursionError):
                            continue
                        msg = o.get("message") if isinstance(o, dict) else None
                        u = msg.get("usage") if isinstance(msg, dict) else None
                        if not isinstance(u, dict):
                            continue
                        mid = msg.get("id")
                        anon += 1
                        key = mid if isinstance(mid, str) and mid else ("anon", anon)
                        cc = u.get("cache_creation")
                        w1h = num(cc.get("ephemeral_1h_input_tokens")) if isinstance(cc, dict) else 0
                        vals = {"i": num(u.get("input_tokens")), "o": num(u.get("output_tokens")),
                                "cr": num(u.get("cache_read_input_tokens")),
                                "cw": num(u.get("cache_creation_input_tokens")), "w1h": w1h}
                        g = groups.setdefault(key, {"model": "", "i": 0, "o": 0, "cr": 0, "cw": 0, "w1h": 0})
                        for k, v in vals.items():
                            g[k] = max(g[k], v)
                        if not g["model"] and isinstance(msg.get("model"), str):
                            g["model"] = msg["model"]
                except OSError:
                    continue
    for g in groups.values():
        g["cw"] = max(g["cw"], g["w1h"])  # a one-hour part larger than the total is never dropped
    return dict((k, g) for k, g in groups.items() if g["i"] or g["o"] or g["cr"] or g["cw"])


def price_groups(cfg, groups):
    """Returns rows keyed by model: tokens, cost, n_messages, unpriced."""
    pricing = cfg["pricing"]
    fallback = max(pricing, key=lambda m: pricing[m]["output"])
    mult = cfg.get("cache_write_1h_multiplier", 2)
    rows = {}
    for g in groups.values():
        model = g["model"] or "unknown"
        unpriced = model not in pricing
        p = pricing[fallback if unpriced else model]
        if "long" in p and g["i"] + g["cr"] + g["cw"] > cfg.get("long_prompt_tokens", 100000):
            p = p["long"]
        w5 = g["cw"] - g["w1h"]
        usd = (g["i"] * p["input"] + g["o"] * p["output"] + g["cr"] * p["cache_read"]
               + w5 * p["cache_write"] + g["w1h"] * p["input"] * mult) / 1e6
        r = rows.setdefault(model, {"input_tokens": 0, "output_tokens": 0, "cache_read": 0, "cache_write": 0,
                                    "cache_write_1h": 0, "cost": 0.0, "n": 0, "unpriced": False})
        r["input_tokens"] += g["i"]
        r["output_tokens"] += g["o"]
        r["cache_read"] += g["cr"]
        r["cache_write"] += g["cw"]
        r["cache_write_1h"] += g["w1h"]
        r["cost"] += usd
        r["n"] += 1
        r["unpriced"] = r["unpriced"] or unpriced
    return rows


def lane_budget(cfg, lane, rows):
    lanes, total = totals(rows)
    return min(cfg["per_unit_caps"][lane], cfg["lane_caps"][lane] - lanes.get(lane, 0.0)), total


def parse_common(argv, need_run):
    allowed = ("--lane", "--run", "--dir") if need_run else ("--lane",)
    fl = parse_flags(argv, allowed)
    if fl is None:
        return None, fail("bad argument")
    cfg = load_config()
    lane = fl.get("--lane")
    if (not isinstance(lane, str) or lane not in cfg.get("meter_lanes", [])
            or lane not in cfg.get("lane_caps", {}) or lane not in cfg.get("per_unit_caps", {})):
        return None, fail("unknown meter lane")
    if need_run:
        run, d = fl.get("--run"), fl.get("--dir")
        if not run or not ID_RE.match(run):
            return None, fail("--run must match [A-Za-z0-9_-]{1,64}")
        if not d or not os.path.isdir(d):
            return None, fail("--dir must be an existing directory")
    return (cfg, lane, fl), None


def cmd_precheck(argv):
    ctx, rc = parse_common(argv, False)
    if ctx is None:
        return rc
    cfg, lane, _fl = ctx
    if halted():
        return fail("HALT marker present")
    cyc = read_cycle()
    if cyc is None:
        return fail("cycle file missing or invalid")
    if not (cyc[0] <= now() < cyc[1]):
        return fail("outside the credit cycle window")
    budget, total = lane_budget(cfg, lane, read_ledger(cyc[0]))
    if total >= cfg["non_overflow_total_stop"]:
        return fail("total ledger at or above $%s" % cfg["non_overflow_total_stop"])
    if budget < 1:
        return fail("budget $%.2f under $1 for lane %s" % (budget, lane))
    print("budget %.2f" % budget)
    return 0


def cmd_meter(argv):
    ctx, rc = parse_common(argv, True)
    if ctx is None:
        return rc
    cfg, lane, fl = ctx
    if halted():
        return fail("HALT marker present")
    cyc = read_cycle()
    if cyc is None:
        return fail("cycle file missing or invalid")
    budget, _total = lane_budget(cfg, lane, read_ledger(cyc[0]))
    usd = sum(r["cost"] for r in price_groups(cfg, sum_run(fl["--dir"])).values())
    print("run %s $%.4f of $%.2f" % (fl["--run"], usd, budget))
    return 75 if usd >= budget else 0


def cmd_record(argv):
    ctx, rc = parse_common(argv, True)
    if ctx is None:
        return rc
    cfg, lane, fl = ctx
    cyc = read_cycle()
    if cyc is None:
        return fail("cycle file missing or invalid")
    run = fl["--run"]
    already = any(r.get("kind") == "e2e" and r.get("request_id") == run for r in read_ledger(cyc[0]))
    if already:
        print("api-e2e: run already recorded; ledger unchanged")
        return 0
    rows = price_groups(cfg, sum_run(fl["--dir"]))
    ts = now().strftime("%Y-%m-%dT%H:%M:%SZ")
    base = {"ts": ts, "tenant": tenant_name(), "kind": "e2e", "lane": lane, "request_id": run}
    if not rows:
        rows = {"none": {"input_tokens": 0, "output_tokens": 0, "cache_read": 0, "cache_write": 0,
                         "cache_write_1h": 0, "cost": 0.0, "n": 0, "unpriced": False}}
    n, usd = 0, 0.0
    for model in sorted(rows):
        r = rows[model]
        row = dict(base)
        row.update({"model": model, "input_tokens": r["input_tokens"], "output_tokens": r["output_tokens"],
                    "cache_read": r["cache_read"], "cache_write": r["cache_write"],
                    "cache_write_1h": r["cache_write_1h"], "cost_usd": round(r["cost"], 6), "n_messages": r["n"]})
        if r["unpriced"]:
            row["unpriced"] = True
        append_ledger(cyc[0], row)
        n += r["n"]
        usd += row["cost_usd"]
    print("recorded %d messages, cost $%.6f" % (n, usd))
    return 0


def main():
    cmds = {"precheck": cmd_precheck, "meter": cmd_meter, "record": cmd_record}
    if len(sys.argv) < 2 or sys.argv[1] not in cmds:
        return fail("usage: api-e2e precheck|meter|record --lane L [--run ID --dir DIR]")
    return cmds[sys.argv[1]](sys.argv[2:])


if __name__ == "__main__":
    sys.exit(main())
