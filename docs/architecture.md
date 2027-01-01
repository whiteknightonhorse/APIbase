# Architecture

APIbase is a single Node.js/TypeScript API server in front of a 16-container Docker stack
(API, Worker, Outbox, PostgreSQL, Redis, Nginx, Prometheus, Grafana, Loki, Promtail,
Alertmanager, exporters) on a single Hetzner server, with automated health checks, graceful
shutdown, and Prometheus alerting <!--alert-rules-->(51 alert rules)<!--/alert-rules-->. PostgreSQL is the append-only source of truth for
every financial record; Redis is cache, rate limiting, and single-flight deduplication only —
it holds nothing that would need to survive a restart. Every tool call passes through the same
14-stage pipeline in a fixed order:

```
AUTH → IDEMPOTENCY → CONTENT_NEG → SCHEMA_VALIDATION → TOOL_STATUS →
CACHE_OR_SINGLE_FLIGHT → RATE_LIMIT → ESCROW → MODERATION → PROVIDER_CALL →
ESCROW_FINALIZE → LEDGER_WRITE → CACHE_SET → RESPONSE
```

- **Schema-validated**: SCHEMA_VALIDATION validates integer parameters as JavaScript safe integers (|n| <= 9007199254740991); larger values are rejected with 400 `too_big` instead of being forwarded to the provider.
- **Quota-aware catalog**: a tool whose provider's free upstream quota is exhausted is withdrawn (`status_reason = quota_exhausted`) from `/api/v1/tools` and MCP `tools/list`; TOOL_STATUS answers a call to it with 503 `tool_unavailable` and `retry_after` before ESCROW, so no 402 challenge is issued and nothing is settled. It returns automatically once the quota resets and the provider probes healthy.
- **Discovery**: `GET /api/v1/tools/manifest` lists definition_sha256 per tool (also in MCP tools/list `_meta`); compare to detect changed definitions
- **Tool safety hints**: `destructiveHint` is true when a call can commit or move money, delete, revoke or invalidate existing data, deliver something to a third party that cannot be recalled (email, SMS, chat message, device command), or invoke another tool that does; `false` and `readOnlyHint: true` are declared only for calls that merely add or change nothing a later call can observe. Hints are declared per tool in `src/mcp/tool-definitions.ts` and `src/shop/tools/*` and enforced by `tests/unit/tool-annotation-policy.test.ts`.
- **Discovery order**: categories, then discover, then the one tool; see [llms.txt, Progressive Disclosure](https://apibase.pro/llms.txt#progressive-disclosure).
- **MCP list views**: `https://apibase.pro/mcp` lists only the discovery tools by default (`?tools=lean` is the same list), `?tools=all` lists everything, every tool stays callable by name; the REST lists `/api/tools` and `/api/v1/tools` answer the compact page of 100 rows unless `view=full` is sent; see [llms.txt, Progressive Disclosure](https://apibase.pro/llms.txt#progressive-disclosure).
- **Validate before you charge**: both rails run the same pre-payment check (tool status, schema, circuit breaker) before a 402 is issued or an MPP credential is charged. The response fields (`status_reason`, `retry_after`) are described in the [`tool_unavailable` entry of the agent guide](https://apibase.pro/integrator/agent-guide).
- **Escrow-first**: funds are reserved before the provider call. <!-- refund-truth: see /pricing#refunds -->x402: not settled on failure; Refunds owed by APIbase are automatic on both rails ([details](https://apibase.pro/pricing#refunds)).
- **Upstream-paid adapters (T-0655)**: providers that are themselves paid per call over x402 or MPP are served by one adapter kind (`src/adapters/_upstream-402/`) that pays the provider's own 402 inside PROVIDER_CALL from a dedicated, capped payer wallet (`src/payments/upstream-payer.ts`), only after the buyer's payment was verified (x402) or settled (MPP); the buyer's price stays the tool's fixed `price_usd` ([rules and call order](payments.md#upstream-paid-providers)).
- **Streamable HTTP transport**: a GET on /mcp without a session and without Accept: text/event-stream returns a 200 JSON server card for health checkers; MCP clients must initialize with POST and send Mcp-Session-Id.
- **Idempotent**: same request + same key = same result, no double charges.
- **Cache**: per-tool TTL (as short as 5s for stock prices, days for slow-changing data).
- **Fail-closed**: Redis down: payment, cache and rate-limit stages reject; the idempotency stage lets the request through (payment nonces still prevent a double charge).
- **Content-moderated**: MODERATION runs after escrow (so a paid request's payment already
  exists before a block is decided — enables settle-on-block: a blocked paid request keeps
  the charge and returns an `appeal_url` instead of silently keeping the money with no
  recourse) and before the provider call.
- **Catalog reject memory (Integrator)**: a layer-3/human product reject is remembered per merchant by a SHA-256 of the normalised title, description and instant payload, so renaming the SKU or deleting and re-listing does not clear it; layer 1 scans the instant payload and runs instruction rules on the normalised text too (policy: [/policy/moderation](https://apibase.pro/policy/moderation#merchant-catalogs)).
- **Layer-3 catalog review**: an independent nightly job (`scripts/moderation/layer3-review.sh`, haiku, hard cap 60 items per night, oldest first) that does not stop with the orchestra or the generic fleet pause; the time of the newest review is `moderation.last_llm_review_at` on `/api/v1/dashboard` (policy: [/policy/moderation](https://apibase.pro/policy/moderation#merchant-catalogs)).
- **Dashboard truth (T-0586)**: on `/api/v1/dashboard` a provider's `health.status` comes from the Postgres `provider_status.state` alone and is `green` only while `probe_age_s` is at most 7200, otherwise `stale`; a provider that was never probed has `health.measured: false` and is counted in `totals.providers_unmeasured`, not `providers_down`; the Redis check only adds `health.latency_status`, and a disagreement shows as `health.conflict: true`. `limits.used` counts real upstream calls (cache hits excluded) inside `limits.window` (`hourly`, `daily`, `monthly`, `lifetime`), is `null` for unlimited providers, and turns red at 10 % remaining or less. Open incidents of subsystems without a `provider_status` row are listed in `system_incidents`. Every worker cron job is started through `registerJob`, which writes its `worker_job_runs` row at startup (`last_*` columns NULL until the first run), so monthly jobs such as `shop-fee-invoice` are visible before they first fire. The answer is built by one request at a time; a request that arrives while it is 60 to 900 seconds old gets that answer at once (its `generated_at` and the `Age` header say how old) and starts the rebuild, an older or missing answer makes the request wait for the build, and the route allows 60 requests a minute per address (429 beyond) (page: [/dashboard](https://apibase.pro/dashboard)).
- **Sign-up IP country (UC-22)**: merchant registration looks up the caller's IP country in-process in a monthly-refreshed DB-IP Country Lite database (country level, refreshed by the worker job `geo-db-refresh`); a trusted edge header overrides it, and a missing database means the IP rule is not applied (policy: [/legal/aup](https://apibase.pro/legal/aup)).
- **Wallet screening (T-0570)**: one module (`src/shop/moderation/wallet-screen.ts`, `screenWallet`) checks the OFAC SDN list and the platform's own wallets (including the facilitator operator signer) on registration, identity change, payout change and payout apply; after each daily `ofac-sdn-sync` update every non-deactivated merchant is re-screened, a match suspends the merchant (`sanctions_match`) and opens the human-only `SANCTIONS_HIT` incident, and money never moves automatically (policy: [/legal/aup](https://apibase.pro/legal/aup)).
- **Status-reason lift (T-0707)**: `status_reason` `unresponsive` or `disputes` is cleared only by an operator (`scripts/shop/merchant-status.ts --clear-reason`, event `shop.merchant.reason_cleared`, `shop_merchants.status_reason_cleared_at`); the sweeper's late-streak check and the 2 % dispute suspension then count only orders settled after the lift, while the published reputation stays all-time (canonical statement: [/integrator/docs.md](https://apibase.pro/integrator/docs.md)).
- **Legal registry hashes (T-0669)**: every sha256 in `/legal/index.json` is reproducible from the bytes at the entry's `source_url` (`/legal/<id>.src.md?version=<v>` for registry documents, `/legal/<page>.body.txt` for `/terms` and `/privacy`); versions with a future `effective_from` are listed at `/legal/index.next.json`, shown on `/legal` and on the document page (a line outside the hashed bytes), and queued once per active merchant per version by the daily `legal-notice` job (`email_events.msg_id` = `legal-notice:<merchant_id>:<doc_id>:<version>`) (routes: [integrator docs](https://apibase.pro/integrator/docs#legal-documents)).

- **Autopilot incident exit (T-0574)**: an incident parked in `WAITING_HUMAN` with no operator file leaves it only on evidence about its own kind. Reachability kinds (`PROVIDER_DOWN`, `DEGRADED_QUALITY`) auto-close when the provider is HEALTHY, the last probe is OK and no `FAIL_*` probe is newer than 72 h; `QUOTA_LOW` and `QUOTA_EXHAUSTED` ignore probe health and move to `VERIFYING` only when the quota risk drops below CRITICAL (or a human file arrives). A reopened incident keeps its original `created_at` and records `evidence.episode_started_at`; a flapping incident sends one Telegram message on entering `FLAPPING` and none for later reopens or its auto-close.
- **Autopilot probing (T-0585)**: DOWN providers are re-probed at most every 6 h (the DOWN backoff doubles from 1 h and is capped at 6 h, so down-to-healthy latency is at most 6 h; healthy intervals are unchanged). A SEV1 incident in `STUCK` does not collect daily recurrence notes: the engine writes one `human-done/INC-<id>.ask.md` (retire the provider, or provide a key or plan), sends one Telegram line, and later ticks go to `notices.log` only.
- **Issue tracker split (T-0581)**: operational issues (orchestra, autopilot, tester, health, margin and limit alerts) live in the private repository `apibase-internal`, set by one constant `OPS_ISSUES_REPO` with host details scrubbed from every body (`config/autopilot/redact.json`); public GitHub issues are for users.
- **CI tests (T-0597)**: the test workflow (`.github/workflows/test.yml`) runs unit + DB suites on a disposable Postgres service (`TEST_DATABASE_URL`); the jest reporter prints `DB suites skipped: N` and fails the job when N is above 0 while `TEST_DATABASE_URL` is set (the deploy workflow has no Postgres and keeps skipping).
- **OpenAPI security (T-0651)**: `/.well-known/openapi.json` and the compact `/openapi.json` are generated by `scripts/generate-openapi.ts`. The OpenAPI documents declare payment as the security requirement (x402Payment, mppPayment; BearerAuth optional) on every operation.

## Documentation sync

Every fact a page, the README or `llms.txt` states beyond the counts is read from one generated file,
`/.well-known/site-facts.json` (`scripts/gen-site-facts.ts`: values imported from the code, plus
anchored manual facts in `config/site-facts.manual.json`). `config/site-claims.tsv` lists what each
surface says about those facts; `scripts/site-facts.py check` compares them offline, and
`scripts/site-sync-check.sh` runs `check-live` against production daily at 06:30 UTC and once after each deploy
(`scripts/live-check-after-deploy.sh`, cron) (claims, page metadata crawl, link and
GenLayer probes, agent-ready checks, and the `payTo` of the live x402 offer against `/.well-known/x402-payment.json`). A claims mismatch (`DOCS:drift`) reaches the operator through fleet-check and opens a
docs-drift card; a page, link, GenLayer, agent-ready or `PAY:x402` finding reaches the operator through fleet-check only (no card).
A `family` count written `N+` in `config/pages-to-monitor.txt` is a floor, used for page families that grow without a deploy (guides, listed shops). The offline check is blocking from 2026-11-02: `scripts/sync-counts.sh --check` (and the
CI job that runs it) fails with `STALE_SITE_FACTS` on any drift.

Payment settlement (self-hosted x402 facilitator, MPP dual-rail, auth, error codes): see
[`payments.md`](payments.md) (Base RPC: public primary with an optional reserve host, see there). Self-hosting your own instance: see
[`self-hosting.md`](self-hosting.md).
