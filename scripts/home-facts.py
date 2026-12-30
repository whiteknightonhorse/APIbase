#!/usr/bin/env python3
"""T-INT-27: homepage / ai.txt / index.md numbers come from one source (sync-counts).

Source: static/.well-known/mcp.json (tools_count, providers_count,
categories_count, price_range_usd), the same baseline sync-counts.sh uses. Tools and providers
phrases are rewritten by sync-counts.sh's own sed pass; this script owns the rest of the shapes
(categories, price range, "N separate provider integrations", JSON-LD low/high price).

  render  rewrite those shapes in place (T-0534 tokens: cache-ttl, appeal-days, doc-date:KEY)
  check   read-only; exit 1 on any disagreement (used by sync-counts.sh in both modes)
  check-bar    STALE_HEADER_BAR: exit 1 if any header bar differs from the generated one
  check-range  STALE_PRICE_RANGE: exit 1 if any static/ file carries another global price range
  lint F  print every number of 2+ digits in F that is neither a token carrying the baseline
          value nor on the allow-list (years, HTTP codes, ids); exit 1 if any
  lint-all     lint every file of LINT_FILES (the homepage, ai.txt, index.md); exit 1 if any finding
"""
import json
import os
import re
import sys

MCP = "static/.well-known/mcp.json"
SITE_FACTS = "static/.well-known/site-facts.json"
FILES = [
    "static/connect.html", "docs/payments.md", "SECURITY.md", "docs/architecture.md",
    "static/index.html", "static/index.md", "static/ai.txt", "static/llms.txt", "static/pricing.html", "static/pricing.md",
    "static/privacy.html", "static/terms.html", "static/policy-moderation.html",
    "static/.well-known/x402-payment.json",
    "static/.well-known/agent-skills/x402-payment.md",
    "static/.well-known/agent-skills/auto-register.md",
    "static/faq.html", "static/faq.md",
]
# T-0341: pages whose header sys-monitor bar is generated (SYSTEM ... sys-cursor), and the pages
# where only the PRICE value of a hand-laid-out bar is generated.
BAR_PAGES = [
    "static/index.html", "static/terms.html", "static/privacy.html", "static/contact.html",
    "static/policy-moderation.html",
]
BAR_PRICE_ONLY = ["static/pricing.html"]
BAR_RE = re.compile(r'<span class="label">SYSTEM</span>.*?(?=<span class="sys-cursor">)', re.S)
BAR_PRICE_RE = re.compile(r'(?<=<span class="label">PRICE:</span><strong>)[^<]*')
INTEGRATOR_BAR = "static/integrator/index.html"
INTEGRATOR_BAR_RE = re.compile(r'<div class="sys-monitor">.*?</div>', re.S)
INTEGRATOR_BAR_HTML = (
    '<div class="sys-monitor"><span class="prompt">></span> <span class="label">MODE:</span>'
    '<strong>integrator</strong>  <span class="label">FEE:</span><strong>{{INTEGRATOR_FEE_PCT}}</strong>'
    '  <span class="label">MIN:</span><strong>{{INTEGRATOR_MIN_ORDER}}</strong>'
    '  <span class="label">RAILS:</span><strong>x402+MPP</strong></div>'
)


def format_usd(x):
    """Python twin of formatUsd (scripts/price-range.ts): trailing zeros trimmed, at least 2 decimals."""
    whole, dec = ("%.6f" % x).split(".")
    return "%s.%s" % (whole, dec.rstrip("0").ljust(2, "0"))


def facts():
    d = json.load(open(MCP))
    pr = d["price_range_usd"]
    return {
        "tools": int(d["tools_count"]),
        "providers": int(d["providers_count"]),
        "categories": int(d["categories_count"]),
        "pmin": "%g" % pr["min"],
        "pmax": "%g" % pr["max"],
        "pmin_prose": format_usd(pr["min"]),
        "pmax_prose": format_usd(pr["max"]),
        "range": pr["text"],
    }


def _site_facts():
    try:
        return json.load(open(SITE_FACTS))
    except OSError:
        return None


def _num(n):
    return "{:,}".format(int(n))


PREMIUM_PATH = "/api/v1/tools?tier=premium"


def premium_cell(count):
    if not count:
        return "No tool on sale in this tier today"
    return "%d tools today, listed at %s" % (count, PREMIUM_PATH)


def token_values():
    """T-0532: {{tiers}}, {{rate_limits}}, {{free_tools_count}} rendered between comment markers."""
    d = _site_facts()
    if not d:
        return {}
    t, rl = d["tiers"], d["rate_limits"]
    tiers = (
        "<strong>Micro</strong> (%d of the tools, under $0.01). <strong>Standard</strong> (%d of the tools, $0.01\u2013$0.99). "
        "<strong>Premium</strong> (%d of the tools, $1 and above)."
        % (t["micro"]["count"], t["standard"]["count"], t["premium"]["count"])
    )
    limits = "; ".join(
        "%s: %d requests per second, %s per day" % (k, rl[k]["requests_per_second"], _num(rl[k]["daily_limit"]))
        for k in ("free", "paid", "enterprise")
    )
    vals = {
        "tiers": tiers,
        "tiers:premium": "$1+ (%d tools)" % t["premium"]["count"],
        # T-1229: the third cell of the Premium row of the pricing table.
        "tiers:premium-cell": premium_cell(t["premium"]["count"]),
        "rate-limits": limits,
        "free-tools": str(int(d["free_tools_count"])),
    }
    # T-0539: the alert-rule count, written as "(N alert rules)" so the site-claims regex still reads it.
    if d.get("alert_rules_count") is not None:
        vals["alert-rules"] = "(%d alert rules)" % int(d["alert_rules_count"])
    # T-0534: cache TTL range, appeal window and the legal pages' "Last updated" dates.
    c = d.get("cache_ttl_seconds")
    if c:
        lo = int(c["min"])
        vals["cache-ttl"] = "%d second%s to %g days" % (lo, "" if lo == 1 else "s", c["max_days"])
    w = (d.get("moderation") or {}).get("appeal_window_days")
    if w is not None:
        vals["appeal-days"] = str(int(w))
    for k, v in (d.get("doc_register") or {}).items():
        vals["doc-date:" + k] = v["updated_text"]
    return vals


TOKEN_RE = re.compile(
    r"<!--(tiers(?::premium(?:-cell)?)?|alert-rules|rate-limits|free-tools|cache-ttl|appeal-days|doc-date:[a-z]+)-->.*?"
    r"<!--/(?:tiers|alert-rules|rate-limits|free-tools|cache-ttl|appeal-days|doc-date)-->",
    re.S,
)


# T-0820: .md and .txt files are served raw, so their values carry no comment markers. The value is
# found by the fixed words next to it: one row per (file, token), one capture group around the value.
# .html files keep the <!--token--> markers (a browser hides them). render replaces the group; check
# fails when a row matches zero or more than once (the anchor was edited away).
MD_ANCHORS = [
    ("static/pricing.md", "tiers", r"(?m)^(Micro \(\d+ of the tools, under .*?\$1 and above\)\.)$"),
    ("static/pricing.md", "tiers:premium-cell", r"(?m)^\| Premium \| \$1 and above \| (.+?) \|$"),
    ("static/pricing.md", "cache-ttl", r"cached per its own TTL \((.+?)\)"),
    ("static/pricing.md", "rate-limits", r"(?m)^Rate limits: (free: .*?)\.$"),
    ("static/llms.txt", "tiers:premium", r"tier=premium +# (.+)$"),
    ("static/ai.txt", "free-tools", r"(\d+) platform tools are free"),
    ("static/.well-known/agent-skills/x402-payment.md", "free-tools", r"(\d+) platform tools are free"),
    ("static/.well-known/agent-skills/auto-register.md", "rate-limits", r"(?m)^Limits: (free: .*?)\.$"),
]


def md_anchor_rows(path):
    return [(tok, re.compile(rx, re.M)) for p, tok, rx in MD_ANCHORS if p == path]


def render_md_anchors(s, path):
    vals = token_values()
    for tok, rx in md_anchor_rows(path):
        if tok not in vals:
            continue
        v = re.sub(r"</?strong>", "", vals[tok])
        s = rx.sub(lambda m, v=v: m.group(0)[: m.start(1) - m.start()] + v + m.group(0)[m.end(1) - m.start():], s)
    return s


def check_md_anchors():
    """Every anchor row must match exactly once in its file; names the file and the token."""
    problems = []
    for path, tok, rx in MD_ANCHORS:
        if not os.path.exists(path):
            problems.append("%s: anchor for %s: file missing" % (path, tok))
            continue
        n = len(re.findall(rx, open(path).read(), re.M))
        if n != 1:
            problems.append("%s: anchor for token %s matches %d times (want 1); the words around the value were edited" % (path, tok, n))
    return problems


def render_tokens(s, path):
    vals = token_values()
    if not vals:
        return s
    # Files with anchor rows (served .md/.txt under static/) use word anchors; GitHub docs such as
    # SECURITY.md and docs/architecture.md have no rows and keep their <!--token--> markers.
    if md_anchor_rows(path):
        return render_md_anchors(s, path)

    def sub(m):
        v = vals[m.group(1)]
        if m.group(1) == "tiers:premium-cell":  # only the HTML marker form links the path
            v = v.replace(PREMIUM_PATH, '<a href="%s">%s</a>' % (PREMIUM_PATH, PREMIUM_PATH))
        return "<!--%s-->%s<!--/%s-->" % (m.group(1), v, m.group(1).split(":")[0])

    return TOKEN_RE.sub(sub, s)


def html_range(f):
    return f["range"].replace("<", "&lt;")


def canonical_bar(f):
    """The one header bar: PRV / TOOLS / PRICE / PAY, generated from the baseline."""
    return (
        '<span class="label">SYSTEM</span>  <span class="label">PRV:</span><strong>%d</strong>'
        '  <span class="label">TOOLS:</span><strong>%d</strong>'
        '  <span class="label">PRICE:</span><strong>%s</strong>'
        '  <span class="label">PAY:</span><strong>x402+MPP</strong>'
    ) % (f["providers"], f["tools"], html_range(f))


def money(x):
    return "$%s" % x


# (regex, callable(facts, match) -> replacement); each regex isolates the number(s) it owns.
def _price(f, m):
    star = "**" if m.group(0).startswith("**") else ""
    return "%s%s%s%s" % (star, money(f["pmin_prose"]), m.group(1), money(f["pmax_prose"]))


# "$a–$b per call" with its optional parenthetical (p90 clause, or the retired "most tools" one).
RANGE_FULL = (
    r"\$0\.\d+–\$\d+(?:\.\d+)? per call"
    r"(?: \((?:(?:90% of tools (?:<=|&lt;=)|p90) \$\d+(?:\.\d+)?|most tools \$\d+(?:\.\d+)?–\$\d+(?:\.\d+)?)\))?"
)


def _range_full(f, m):
    return html_range(f) if "&lt;" in m.group(0) else f["range"]


RULES = [
    (re.compile(r"\d+\+?(?= (?:more )?categories)"), lambda f, m: str(f["categories"])),
    (re.compile(r"(?<=ategories \()\d+(?=\))"), lambda f, m: str(f["categories"])),
    (re.compile(r"\d+(?= separate provider integrations)"), lambda f, m: str(f["providers"])),
    (re.compile(RANGE_FULL), _range_full),
    (re.compile(r"(?<=from )(?:\*\*)?\$\d+(?:\.\d+)?(–| to )\$\d+(?:\.\d+)?"), _price),
    (re.compile(r'(?<="min_usd": ")[0-9.]+'), lambda f, m: f["pmin"]),
    (re.compile(r'(?<="max_usd": ")[0-9.]+'), lambda f, m: f["pmax"]),
    (re.compile(r'(?<="lowPrice":")[0-9.]+'), lambda f, m: f["pmin"]),
    (re.compile(r'(?<="highPrice":")[0-9.]+'), lambda f, m: f["pmax"]),
]
# tools/providers phrases sync-counts.sh maintains: lint only verifies their value.
COUNT_RULES = [
    (re.compile(r"\d+(?= tools\b)"), "tools"),
    (re.compile(r"\d+(?= providers\b)"), "providers"),
    (re.compile(r"(?<=Tools: )\d+"), "tools"),
    (re.compile(r"(?<=PRV: <strong>)\d+"), "providers"),
    (re.compile(r"(?<=TOOLS: <strong>)\d+"), "tools"),
    (re.compile(r"(?<=TOOLS: )\d+"), "tools"),
    (re.compile(r'(?<="offerCount":")\d+'), "tools"),
]


def rendered(s, f, path=""):
    for rx, fn in RULES:
        s = rx.sub(lambda m, fn=fn: fn(f, m), s)
    s = render_tokens(s, path)
    if path in BAR_PAGES:
        s = BAR_RE.sub(lambda m: canonical_bar(f), s)
    if path in BAR_PRICE_ONLY:
        s = BAR_PRICE_RE.sub(lambda m: html_range(f), s)
    if path == INTEGRATOR_BAR:
        s = INTEGRATOR_BAR_RE.sub(lambda m: INTEGRATOR_BAR_HTML, s, count=1)
    return s


def rendered_files():
    return [p for p in FILES + BAR_PAGES + BAR_PRICE_ONLY + [INTEGRATOR_BAR] if os.path.exists(p)]


def render():
    f = facts()
    for path in dict.fromkeys(rendered_files()):
        s = open(path).read()
        n = rendered(s, f, path)
        if n != s:
            open(path, "w").write(n)
            print("  updated %s (home facts)" % path)


def check():
    f = facts()
    problems = check_md_anchors()
    for path in FILES:
        if not os.path.exists(path):
            continue
        s = open(path).read()
        if rendered(s, f, path) != s:
            problems.append("%s: categories/price/provider-integration numbers differ from mcp.json" % path)
    if problems:
        print("\n".join(problems))
        sys.exit(1)


def check_bar():
    """STALE_HEADER_BAR: every generated bar must equal the canonical one."""
    f = facts()
    problems = []
    for path in BAR_PAGES + BAR_PRICE_ONLY + [INTEGRATOR_BAR]:
        s = open(path).read()
        if rendered(s, f, path) != s:
            problems.append("%s: header bar differs from the generated one" % path)
    if problems:
        print("\n".join(problems))
        sys.exit(1)


RANGE_ANY = re.compile(r"\$(0\.\d+)\s?(?:–|&ndash;|-| to )\s?\$(\d+(?:\.\d+)?)")


def check_range():
    """STALE_PRICE_RANGE: no static/ file may carry a global range other than the generated one."""
    f = facts()
    pmin, pmax = float(f["pmin"]), float(f["pmax"])
    problems = []
    for root, _dirs, names in os.walk("static"):
        for name in names:
            path = os.path.join(root, name)
            if not name.endswith((".html", ".md", ".txt", ".json", ".xml")) and name != "ucp":
                continue
            try:
                s = open(path, encoding="utf-8").read()
            except (UnicodeDecodeError, OSError):
                continue
            for m in RANGE_ANY.finditer(s):
                lo, hi = float(m.group(1)), float(m.group(2))
                if lo <= max(pmin, 0.001) and (lo != pmin or hi != pmax):
                    problems.append("%s: %s != generated $%s–$%s" % (path, m.group(0), f["pmin"], f["pmax"]))
    if problems:
        print("\n".join(problems))
        sys.exit(1)


NUM = re.compile(r"(?<![\w.])\d+(?:,\d{3})*(?:\.\d+)?\+?")
ALLOW_CTX = [  # numbers legitimately outside the counters
    r"HTTP 402", r"402 Payment Required", r"402 payment", r"\b20\d\d(?:-\d\d-\d\d)?\b", r"chain 4217",
    r"32 hex", r"\{32hex\}", r"eip155:8453", r"0x[0-9a-fA-F]+", r"v\d+(?:\.\d+)*",
    r"https?://\S+", r"/[A-Za-z0-9_./-]*\d[A-Za-z0-9_./-]*", r"RFC \d+", r"SEP-\d+",
    r"OpenAPI 3\.1", r"p\d\d(?:/p\d\d)?", r"Merchants connected so far: \d+",
    r"mppx >= 0\.6\.16", r"\(0\.4 clients", r"403 credential_replayed",  # T-0426 MPP client facts
]


def lint(path):
    f = facts()
    s = open(path).read()
    s = re.sub(r"<style\b.*?</style>", " ", s, flags=re.S)
    s = re.sub(r"<!--.*?-->", " ", s, flags=re.S)
    # scripts: only prose-like numbers ("1389 tools", "$0.001"), not timers/pixel math
    s = re.sub(
        r"<script\b.*?</script>",
        lambda m: " ".join(re.findall(r"\$\d[\d.]*(?:(?:–| to )\$\d[\d.]*)?|\d[\d.,]*\+? (?:more )?[A-Za-z]+", m.group(0))),
        s, flags=re.S,
    )
    s = re.sub(r"<(?!/?(?:strong|code)\b)[A-Za-z/!][^>]*>", " ", s)  # drop tag attributes (urls, css, ids)
    bad = []
    spans = []  # (start, end) of accepted tokens
    for rx, key in COUNT_RULES:
        for m in rx.finditer(s):
            spans.append((m.start(), m.end()))
            if int(m.group(0)) != f[key]:
                bad.append("%s: %s != baseline %s (%s)" % (path, m.group(0), f[key], key))
    for rx, fn in RULES:
        for m in rx.finditer(s):
            spans.append((m.start(), m.end()))
            if fn(f, m) != m.group(0):
                bad.append("%s: %r != baseline %r" % (path, m.group(0), fn(f, m)))
    # A value rendered through MD_ANCHORS is accepted by the same table that renders it.
    vals = token_values()
    for tok, rx in md_anchor_rows(path):
        if tok not in vals:
            continue  # no baseline value: the number stays untokenized
        want = re.sub(r"</?strong>", "", vals[tok])
        for m in rx.finditer(s):
            spans.append((m.start(1), m.end(1)))
            got = re.sub(r"</?strong>", "", m.group(1))
            if got != want:
                bad.append("%s: %r != baseline %r (%s)" % (path, got, want, tok))
    for rx in ALLOW_CTX:
        for m in re.finditer(rx, s):
            spans.append((m.start(), m.end()))
    for m in NUM.finditer(s):
        digits = re.sub(r"\D", "", m.group(0))
        if len(digits) < 2:
            continue
        if any(a <= m.start() and m.end() <= b for a, b in spans):
            continue
        bad.append("%s: untokenized number %r near %r" % (path, m.group(0), s[max(0, m.start() - 25):m.end() + 15].replace("\n", " ")))
    return bad


LINT_FILES = ["static/index.html", "static/ai.txt", "static/index.md"]


def lint_main(paths):
    bad = [line for p in paths for line in lint(p)]
    if bad:
        print("\n".join(bad))
        sys.exit(1)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "render":
        render()
    elif cmd == "check":
        check()
    elif cmd == "check-bar":
        check_bar()
    elif cmd == "check-range":
        check_range()
    elif cmd == "lint" and len(sys.argv) > 2:
        lint_main([sys.argv[2]])
    elif cmd == "lint-all":
        lint_main(LINT_FILES)
    else:
        print(__doc__)
        sys.exit(2)
