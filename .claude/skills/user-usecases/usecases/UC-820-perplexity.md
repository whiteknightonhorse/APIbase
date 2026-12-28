# UC-820: Perplexity Search API

| Field | Value |
|---|---|
| ID | UC-820 |
| Provider | perplexity (https://docs.perplexity.ai) |
| Category | search |
| Date | 2026-12-28 |
| Status | integrated (local commit, push by the batch pusher) |

## Credentials
`PROVIDER_KEY_PERPLEXITY`, sent as `Authorization: Bearer`. Prepaid 10 USD, auto-recharge off; the operator cap is 10 USD per month (confirmed 2026-11-23).

## Upstream
`POST https://api.perplexity.ai/search`, billed per successful request (up to 5 queries are one unit). Rate limit 50 query units/s.
Only web search is sold: no chat, sonar, reasoning, deep-research, Agent API or Fast Search, and `search_type` is never sent.
Health probe: `GET /v1/models` (not a priced endpoint; `observe: true` until a 200 with the live key is measured).

## Tool mapping
| Tool | MCP name | Upstream |
|---|---|---|
| perplexity.search | perplexity.search.web | POST /search |

## Input schema
`query` (string or 1-5 strings), `max_results` (1-20, default 10), `max_tokens_per_page` (1-4096, default 1024; the ceiling keeps responses under the adapter size limit), `country`, `search_domain_filter`, `search_language_filter`, `search_recency_filter`, `search_after_date_filter`, `search_before_date_filter`.

## Pricing Rationale
| Tool | Upstream cost | Price | Margin |
|---|---|---|---|
| perplexity.search | $0.005 | $0.007 | 1.4x |

Source: https://docs.perplexity.ai/getting-started/pricing - "Search API: per successful request.", $5.00 per 1K requests, read 2026-12-28.

## Resale terms
Unknown: the API terms page answers 403 and no permitting sentence was read. The operator accepted the resale risk on 2026-11-18.

## Files
`src/adapters/perplexity/`, `src/schemas/perplexity.schema.ts`, registry, schema index, tool definitions, env schema, pricing config, provider limits, `scripts/test-perplexity.sh`.
