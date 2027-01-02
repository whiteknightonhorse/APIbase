# Pricing

Pay per call over the x402 protocol or MPP. No subscription, no seat fees, no monthly minimum. HTML version: https://apibase.pro/pricing

- Price: $0.0005–$0.026 per call (p90 $0.003)
- Rails: x402 / MPP (balance: refund credit)
- Minimum: $0

## Per-call price ranges

Every tool has a fixed, published USD price, set at or above the provider's cost where APIbase knows that cost; tools whose provider is free carry no upstream cost. There is no plan, no included quota, no overage fee — every call, at any volume, costs exactly its listed price.

| Tier | Price | Typical tools |
|---|---|---|
| Micro | under $0.01 | Free-upstream data — public government datasets, open-source lookups, simple reference data |
| Standard | $0.01 – $0.99 | Most tools — weather, finance, geocoding, entertainment, e-commerce lookups |
| Premium | $1 and above | No tool on sale in this tier today |

Micro (1262 of the tools, under $0.01). Standard (21 of the tools, $0.01–$0.99). Premium (0 of the tools, $1 and above).

Exact per-tool prices: full JSON catalog at https://apibase.pro/api/v1/tools (filter with `?tier=micro|standard|premium` or `?max_price=N`) or the human-readable catalog page https://apibase.pro/catalog. Defaults and parameters: [/llms.txt](/llms.txt).

## Per-audio-minute tools

`transcribe.submit` (speech-to-text) bills per audio minute: `max($0.01, ceil(minutes) × $0.005)`, rounded up to a cent — 1 minute $0.01, 10 minutes $0.05, 30 minutes $0.15, 61 minutes $0.31. You declare `duration_seconds` (required, up to 4 hours); the 402 quote shows the computed price and the job is cut at the declared duration.

## Cache discount

A tool response is cached per its own TTL (1 second to 30 days). A cache hit on x402 or MPP is still billed at 100%; the 10% price exists only on the credit-balance rail.

APIbase verifies x402 and MPP payments against the full listed price before the call runs, so there is no post-hoc discount on those rails. On x402 APIbase answers an identical repeated lookup by the same wallet within 2 minutes from cache and does not charge it at all; the response carries `X-APIbase-Charged: false` and the original receipt. Each billed x402 or MPP call returns an `X-APIbase-Receipt` header with its public receipt URL; what a receipt contains is in the privacy policy (https://apibase.pro/privacy).

## How you pay — x402 protocol or MPP, pick per request

| Rail | Network / asset | How it works | Best for |
|---|---|---|---|
| x402 | USDC on Base mainnet | Server replies HTTP 402 with a payment challenge; your wallet signs an EIP-3009 `transferWithAuthorization`; our self-hosted facilitator settles on-chain. A payment alone can bootstrap a brand-new agent identity too, same as MPP — no prior signup needed. | Base Account / Base MCP users, on-chain-native agents |
| MPP | USDC.e on Tempo (chain 4217) | The `mppx` SDK signs a lightweight off-chain-style payment against your Tempo wallet. A payment alone can bootstrap a brand-new agent identity — no prior signup at all. | Agents that want to pay from a fresh wallet with zero prior registration |
| Balance | Refund credit, debited per call | Balance — a credit created by refunds (or by the operator). There is no self-service top-up; x402 and MPP are the two ways to pay. Cache hits on the balance rail are billed at 10%. | Callers holding a refund credit |

Rate limits: free: 10 requests per second, 100 per day; paid: 50 requests per second, 10,000 per day; enterprise: 200 requests per second, 100,000 per day.

Free tools (price $0) need no payment on any rail. Paid tools enforce payment server-side and fail closed — there is no unpaid fallback.

## Integrator orders

Integrator: 0% (pilot) fee from the merchant, min $0.05, orders from $1.00; on Tempo inside the transaction, on Base inside the transaction for clients that support fee-split and invoiced otherwise.

The merchant, not the tool table above, prices orders placed through a merchant storefront. Details: https://apibase.pro/integrator.

## What "no hidden costs" actually means

- No subscription tier, no seat count, no annual contract.
- No overage fee — the price per call is the price per call at any volume.
- No markup surprise at settlement — APIbase locks the price at the moment of the HTTP 402 challenge and does not renegotiate it after the call runs.
- APIbase withdraws a tool whose free upstream quota has run out until it resets; you are not charged (the call answers 503 `tool_unavailable` with `retry_after` before any payment challenge).
- What counts as delivered: APIbase wrote a 2xx result that carries the provider's answer. An answer with no matches (an empty list) is delivered and charged. A provider error, a timeout, an unreadable answer or an empty one is a failed call: on x402 it is not settled, on MPP the refund is owed automatically. APIbase passes the fields of a provider's answer through unchanged and does not judge them; where a provider has told us that it charges for a partial answer, the tool description says so.
- If APIbase owes you money (a call that was charged but not delivered, or APIbase's own fee share of an order payment that arrived twice or after the order had closed), we record the debt the moment we detect it and show it next to your receipt (`/r/<id>.refund.json`, linked from the receipt's `refund_url`) or in `shop.order.get`. APIbase sends refunds automatically, to the wallet that paid, in a weekly batch (Mondays, UTC), from a dedicated APIbase refund wallet, once the amount owed to your wallet exceeds ten times the network fee of sending it (about $0.01 on Base, less on Tempo). Smaller amounts carry forward and stay visible; they never expire. The rest of a duplicate or late order payment sits with the seller, who refunds it to the paying wallet within 7 days under the [refund framework](/legal/refund-framework); an MPP order payment that was charged and then refused also sits with the seller: APIbase records it and asks the seller to return it to the paying wallet, and does not pay it from the refund wallet; shop refunds for returns or cancellations remain the seller's duty as well. APIbase never holds your keys or your balance: the refund wallet holds APIbase's own money. On x402 a failed provider call is not settled: nothing leaves your wallet. APIbase credits back calls paid from the credit balance. The first live weekly run is Monday 2026-11-16 07:00 UTC.
