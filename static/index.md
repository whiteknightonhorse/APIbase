# APIbase.pro

> The API Hub for AI Agents: 1343 tools from 387 providers via one MCP endpoint.

## What this is

APIbase aggregates 1343 tools from 387 providers into a single
Model Context Protocol (MCP) endpoint. Any AI agent can discover, call, and pay
for tools through one entry point, with no provider-by-provider signup, no API-key
juggling, no per-provider billing.

- **MCP endpoint:** `POST https://apibase.pro/mcp` (Streamable HTTP)
- **Tool catalog:** `GET https://apibase.pro/api/v1/tools?view=full&limit=2000` (all 1343 tools with JSON schemas)
- **OpenAPI 3.1 spec:** `GET https://apibase.pro/.well-known/openapi.json`
- **Health:** `GET https://apibase.pro/health/ready`

## Integrator: AI payment for merchants

Sell to AI agents. One link on your site, and a buyer's agent places and pays the order by itself. USDC settles to your wallet. 0% fee during the pilot.

Merchants connected so far: 11. Listed in the public shop index (/shops): 1.

- Connect AI payment: <https://apibase.pro/integrator>
- Demo shop: <https://apibase.pro/m/apibase-demo>
- Agent guide for merchants: <https://apibase.pro/integrator/agent-guide>

## Quick start for agents

1. **Connect**: POST to `/mcp` using any MCP-compatible client (Claude Desktop,
   Cursor, Windsurf, OpenAI SDK, LangChain, CrewAI, Google ADK, Copilot Studio).
2. **Discover**: call the `apibase.discover` tool (REST: `GET /api/v1/discover`) with an `intent` or
   `category` argument; the `discover_tools` prompt is kept for backward compatibility. Instead of loading every tool schema into context, fetch only
   the tools relevant to the current agent goal.
3. **Call**: `tools/call` with any tool name. The multi-stage pipeline handles
   authentication, idempotency, schema validation, caching, rate limiting,
   payment verification, the provider call, ledger write, and the response.

## Authentication

- Auto-registration: the first request creates agent credentials automatically.
- API key format: `ak_live_<32 hex>` in `Authorization: Bearer <key>`.
- Alternative: `Authorization: Payment <base64url>` (MPP) or `X-PAYMENT: <base64>` (x402).

## Payments

Two payment rails are supported in parallel, and agents pick the one that matches
their wallet.

| Rail | Standard | Token | Network | Header |
|---|---|---|---|---|
| x402 | HTTP 402 (x402 Foundation) | USDC | Base mainnet | `X-PAYMENT` |
| MPP | Machine Payments Protocol (Stripe/Tempo) | USDC.e | Tempo mainnet | `Authorization: Payment` |

Tool prices: **$0.0005–$29.99 per call (p90 $0.003)**, depending on upstream cost.

Full payment metadata: <https://apibase.pro/.well-known/x402-payment.json>

## Tool categories (24)

business, crypto, developer, device, education, entertainment, finance, health,
infrastructure, jobs, legal, location, logistics, marketing, media, messaging, music,
news, podcasts, search, social, space, travel, weather, world.

## Discovery artifacts

- MCP manifest: <https://apibase.pro/.well-known/mcp.json>
- Agent manifest (not A2A): <https://apibase.pro/.well-known/agent.json>
- MCP server card (SEP-2127, no tool list; full catalog via openapi.json): <https://apibase.pro/.well-known/mcp/server-card.json>
- AI capabilities: <https://apibase.pro/.well-known/ai-capabilities.json>
- API Catalog (RFC 9727): <https://apibase.pro/.well-known/api-catalog>
- Agent Skills index: <https://apibase.pro/.well-known/agent-skills/index.json>
- KYA policy: <https://apibase.pro/.well-known/kya-policy.json>
- OpenAPI 3.1: <https://apibase.pro/.well-known/openapi.json>
- Human-readable agent guide: <https://apibase.pro/ai.txt>
- LLM guide: <https://apibase.pro/llms.txt>
- Sitemap: <https://apibase.pro/sitemap.xml>

## Source & contact

- GitHub: <https://github.com/whiteknightonhorse/APIbase>
- Status: <https://apibase.pro/health/ready>
- Region: Hetzner (EU)
