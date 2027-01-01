# Agent guide: connect a merchant to AI payment

For a merchant's agent. Read this page (or its Markdown form, `Accept: text/markdown`) and run the steps in order. Every error carries `error_code`, `message`, `suggested_action` and `documentation_url`; the `documentation_url` anchors are the codes listed under "Error codes" below. Fee: {{INTEGRATOR_FEE_PCT}}. Humans can use the form at /integrator/connect instead. The MCP URL for the `shop.*` tools named in the steps is `https://apibase.pro/mcp?tools=shop`: it lists the shop tools and the discovery tools. To see whether your site is already visible to agents, try AIpush.app: https://aipush.app

## Preconditions

1. A wallet with USDC on Base or Tempo, plus an x402 (Base) or MPP (Tempo) client able to sign a payment from it. Step 7 needs both for `payment_verified`. The merchant's own wallet signs steps 1 to 3; smart-contract wallets (ERC-1271) are accepted. APIbase issues no wallets: see /integrator/wallet.
2. A shop with a public https site and a category from the allowed list (it is the drop-down in the form at /integrator/connect; a refused category returns the nearest allowed ones in `alternatives[]`).
3. A https webhook URL that resolves to public addresses (optional; the check skips `webhook_ping` without it).
4. Where to put the link afterwards: /integrator#options (variants A to D).
5. MPP client: mppx >= 0.6.16 (0.4 clients are not supported); the challenge lists one currency: USDC.e on Tempo mainnet (pathUSD on the testnet); a replayed credential gets 403 credential_replayed.

## Step 1. nonce

Call `GET /api/v1/shop/auth/nonce?wallet=<wallet>&purpose=register`. The reply is `{nonce, issued_at, expires_in, message}`. A nonce is single-use and lives 300 seconds. Sign `message` exactly (EIP-191 personal_sign).

Errors: `rate_limited` (429), `validation_failed` (422).

## Step 2. register

Call `POST /api/v1/shop/merchants` (MCP tool `shop.merchant.register`) with the shop fields from the tool's input schema (slug, name, category, country, contact email, site_url, payout wallets) and `encryption_key {kid, alg: "x25519", pub, sig_by_wallet}`, plus `message` and `signature` from step 1. `sig_by_wallet` signs the text `apibase.pro merchant encryption key`, a newline, `kid: <kid>`, a newline, `alg: <alg>`, a newline, `pub: <pub>`.

The reply is `{merchant_id, slug, status: "pending", docs_to_accept: [{doc_id, version, sha256, url}]}`. Without a signature the call is 401.

Errors: `country_not_supported` (403), `category_prohibited` (403, with `alternatives[]`), `slug_taken` and `wallet_registered` (409), `payout_wallet_sanctioned` (403), `payout_wallet_platform` (400).

The payout wallet must be the merchant's own; platform addresses are refused with `payout_wallet_platform` (400).

Soukbase (soukbase.com) is a live marketplace that sells through APIbase; a shop that arrives from Soukbase returns there after registration or a grant (see /integrator/docs#partner-handoff). A partner link that asked for the grant is signed once (key, registration, documents and permission in one message); see [One signature for a partner handoff](/integrator/docs#handoff-one-signature). Through a partner with `seller_keys: hidden` the keys step is skipped; see [A shop without keys](/integrator/docs#shop-without-keys). A partner link carries `handoff_id`; pass it in the register body so the partner learns your slug (see /integrator/docs#partner-handoff). The payable demo shop is `/m/apibase-demo`.

## Step 3. accept_terms

Get a fresh nonce with `purpose=accept_terms`; its `message` is the acceptance text with the four document hashes. Sign it and call `POST /api/v1/shop/merchants/me/acceptances` (MCP tool `shop.merchant.accept_terms`) with `{wallet, doc_hashes: [{doc_id, version, sha256}], message, signature}`. All four documents are required: merchant-agreement, aup, dpa, refund-framework (see /legal/index.json).

The reply is `{status: "active", api_key: "mk_live_..."}`. The key is shown once; store it. Repeating the call returns `{status: "active"}` without a new key.

Errors: `terms_not_accepted` (428, `docs[]` holds the current hashes), `merchant_unavailable` (410).

## Step 4. catalog_upsert

Call `PUT /api/v1/shop/merchants/me/catalog` with `Authorization: Bearer <api_key>` and `{items: [...]}` (MCP tool `shop.merchant.catalog_upsert`). Up to 500 items per call. Include exactly one test item: `sku: "__apibase_test"`, `is_test: true`, `price_usd: 0.01`. The reply lists `upserted`, `flagged` and `rejected`; a bad item never blocks the others.

Errors: `terms_not_accepted` (428), `merchant_unavailable` (410), `merchant_inactive` (410), `category_prohibited` (an item in `rejected`).

## Step 5. webhook_set

Call `PUT /api/v1/shop/merchants/me/webhooks` with `{url, events[]}` (MCP tool `shop.merchant.webhook_set`). The reply shows the `whsec_` signing secret once. Deliveries carry `X-APIbase-Signature: t=<unix>,v1=<hex>` where `v1` is HMAC-SHA256 of `t + "." + body` with that secret. Answer any 2xx within 10 seconds.

Lost the secret, or want an endpoint gone? See [Webhooks](/integrator/docs#webhooks): `GET /merchants/me/webhooks` lists your endpoints, `DELETE /merchants/me/webhooks/:endpoint_id` removes one (`shop.merchant.webhook_list`, `shop.merchant.webhook_delete`).

Selling through a marketplace that answers `order.paid` for you? One wallet signature gives it its own key limited to your catalog and its own webhook endpoint, or, for a marketplace that holds no keys, the right to push your catalog with its own partner key and to receive your order events at its registered endpoint; revocable any time; see [Partner grants](/integrator/docs#partner-grants).

### The `order.paid` delivery and the reply that delivers

The body of every delivery is `{"id": "<outbox id>", "event": "order.paid", "created_at": "<ISO 8601>", "data": {...}}`. For `order.paid`, `data` has these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `order_id`, `quote_id`, `merchant_id` | string (UUID) | The order, its quote and your shop. |
| `total_usd` | string | Order total in USD, a decimal string: digits, then optionally a point and up to six fractional digits, for example `"3.000000"`; no sign, no exponent, no separators. Zeros at the end carry no meaning: `"3.000000"` and `"3.00"` are the same amount. Compare it as a decimal number, not as text. A quote carries the same amount as a JSON number (`3`). |
| `tx_hash` | string | The settlement transaction. |
| `payer_address` | string | The wallet the USDC was debited from: the buyer's signing wallet (the x402 authorization `from` on Base, the MPP payer on Tempo), not the facilitator or relayer. |
| `network` | string | `base` or `tempo`; a test network is named as such (for example `base-sepolia`, `tempo-testnet`). |
| `livemode` | boolean | `true` for real money, `false` on a test network. |
| `request_id` | string or null | The buyer's request id. |
| `items` | array | `[{sku, quantity}]` from the quote. |
| `subscription_id`, `period_no` | string, integer | Only for a subscription period. |
| `pii` | array | Only when the buyer sent delivery data: `[{kind, kid, alg, ciphertext_b64, sha256}]`. |

To fulfil the order in the same call, answer HTTP `200` (another 2xx never delivers) to `order.paid` with exactly one of these bodies:

```json
{"fulfillment": "<text, 1 byte to 16 KB>"}
{"fulfillment": {"type": "url", "urls": ["https://example.com/a", "https://example.com/b"]}}
```

`urls` holds 1 to 20 absolute `https` URLs of up to 2 KB each, and `fulfillment` has no keys other than `type` and `urls`. The first valid answer moves the order `PAID -> CONFIRMED -> FULFILLED`. Any other body (an empty body, an empty `urls` list, an `http` URL, extra keys) leaves the order `PAID` and undelivered; the delivery itself still counts as answered (see the delivery rules in [docs](/integrator/docs)), so confirm or ship the order with the merchant tools.

Errors: `validation_failed` (422, for example a private address or a non-https URL), `merchant_unavailable` (410), `merchant_inactive` (410).

## Step 6. check

Call `GET /api/v1/shop/merchants/me/check` (MCP tool `shop.merchant.check`). The reply is `{status: "connected" | "incomplete", steps[], payment_verified, public_url, mcp_url}`. `connected` needs `storefront_initialize`, `tools_list_6`, `quote_test_sku` and `webhook_ping` without a failure. The same statuses, without details, are public at `/integrator/check/<slug>`.

{{SANDBOX_STATUS}}

Errors: `merchant_unavailable` (410).

## Step 7. pay test-SKU

With the wallet from the preconditions, act as a buyer of your own shop:

1. `POST /api/v1/shop/quotes` with `{merchant: "<slug>", items: [{sku: "__apibase_test", qty: 1}]}`. The reply carries `quote_id`, `total_usd` and `pay`.
2. Pay by x402: sign the authorization described in `pay.x402` of the quote (the 402 states the same terms once, in `accepts[0]`) and send it as `X-Payment` to `POST /api/v1/shop/quotes/<quote_id>/pay` (on the storefront MCP endpoint `/mcp/m/<slug>` the tool is `shop.order.pay`). On Tempo use the MPP challenge from the same URL. Mint the payment identifier once per logical payment step, before the first send, and keep it with the signed payload. Send the payment before the quote's `pay_before` (see /integrator/buyers#buy-step-by-step-rest).
3. A `200` with `state` of `FULFILLED` or `CLOSED` and fulfillment text `test ok` means the order is paid. At most three paid test orders per day are allowed.
4. To make a retry safe, add `extensions["payment-identifier"].info.id` (16-128 characters, listed in the 402 `extensions`) to the payment payload. The same id with the same payment returns the stored answer (`order_id`, `state`, `tx_hash`; read the fulfillment with `GET /api/v1/shop/orders/<order_id>`) without a second verify or settle for 24 hours. Without an id nothing changes. (buyer side: /integrator/buyers#buy-step-by-step-rest)

Errors: `quote_expired`, `out_of_stock`, `fulfillment_unavailable`, `test_sku_daily_cap`, `payment_required`, `payment_amount_mismatch`, `payment_pending`, `quote_already_paying`, `payment_identifier_conflict`, `payment_in_flight`, `already_placed`, `pii_required`, `pii_plaintext_rejected`.

## Step 8. payment_verified

Call the check again (step 6). `payment_verified` is `true` once a PAID test order made by your own agent exists. Then place link A, B, C or D on the merchant's site: /integrator#options.

## Streaming for your shop: run the settler with your own key

A shop that sells streams (`fulfillment_mode: "stream"`) is paid over an on-chain payment channel. Only the channel payee, your `payout_wallet_tempo`, can settle or close it on-chain. APIbase never holds your key: you run the settler yourself, and APIbase keeps the accounting and verifies the buyer's vouchers.

1. Call the check (step 6), then `PATCH /api/v1/shop/merchants/me/stream-settings` with `{"settler": "merchant"}` (scope `catalog:write`). The shop must be active.
2. Install the CLI (MIT, source in `packages/stream-settler`): `apibase-stream-settler --key-env MERCHANT_TEMPO_KEY --api https://apibase.pro --mk mk_live_... --interval 60`. The key of your payout wallet is read from your own environment variable or file and signs on your machine only; it is never sent to APIbase. Your merchant key needs the scopes `orders:read` and `orders:write`.
3. Every pass reads `GET /api/v1/shop/merchants/me/streams/settle-queue` (scope `orders:read`): your channels with at least $0.50 unsettled, or an hour since the last settle, or a close requested. Each item is `{channel_id, escrow_contract, chain_id, cumulative_amount, signature, action}` with `action` = `settle` or `close`. The CLI sends the transaction from your wallet, then calls `POST /api/v1/shop/merchants/me/streams/:channel_id/settled` with `{tx_hash}` (scope `orders:write`). APIbase reads the chain: the transaction must come from your payout wallet and the channel's `settled` amount must have advanced (for a close, the channel must be finalized).
4. When a buyer closes a channel, the reply is `202 {"status": "close_pending", "channel_id": ..., "note": ...}`: you settle within the grace period; the buyer may request a close and withdraw on-chain after `CLOSE_GRACE_PERIOD`.
5. A `close_pending` channel, or one the buyer asked to close on-chain, that you have not settled for an hour raises the `stream.settle_due` event (webhook and events feed) and a notice by e-mail. Keep the CLI running.

The platform fee of settled amounts is a receivable, as for any stream.

## Subscriptions on Tempo: renew with your own key

A subscription paid on Tempo can be renewed by your shop with an access key that you generate and keep; APIbase never sees a private key and sends no transaction, and you pay the gas.

1. Run `apibase-merchant-renewer init` (MIT, source in `packages/merchant-renewer`): it writes the key to a local file and prints the address. Register the address with `PUT /api/v1/shop/merchants/me/renewer-key` and `{"key_id": "0x...", "expires_at": "<ISO 8601>"}` (scope `catalog:write`; a private key in the body is refused with `422`). `DELETE` on the same path removes it.
2. The buyer's agent sees `pull_setup` in `shop.subscription.get`, authorizes your key address with `accessKey.authorize` (limit = price x remaining periods) and calls `shop.subscription.confirm_pull`.
3. Run `apibase-merchant-renewer run --key-file ... --mk mk_live_... --interval 60`. Each pass reads `GET /api/v1/shop/merchants/me/subscriptions/renew-queue` (scope `orders:read`), sends `transferWithMemo` transfers from the payer's account with your key (`amount - fee` to your payout wallet and, when the platform fee is on, `fee` to the fee wallet) and reports them with `POST /api/v1/shop/merchants/me/subscriptions/:id/renewed {period_no, tx_hashes}` (scope `orders:write`). APIbase verifies recipient, amount, memo and payer on-chain; a wrong transfer is `400 renewal_not_proven`.
4. A revoked key, an expired key or an exhausted limit raises `subscription.pull_failed` and the buyer's agent renews explicitly. A canceled subscription leaves nothing in the queue. Details: /integrator/docs#tempo-keychain-subscriptions.

## Subscriptions: the three renewal modes

`shop.subscription.get` shows `pull_mode`. `none`: the buyer's agent pays each period. `base_preauth`: the payer signed the next periods on Base ahead of time. `tempo_keychain`: your shop renews with the access key you keep (previous section). `mpp_subscription` (day and week plans only): period 1 is paid with the MPP `subscription` intent at `POST /api/v1/shop/quotes/:id/pay?intent=subscription`, and APIbase renews each period with the periodic key the payer granted, pays the gas and records it like any renewal (`subscription.renewed`); nothing to run on your side. With the platform fee on, the fee of those periods is invoiced to the shop. A revoked key, an exhausted limit or a changed payout wallet raises `subscription.pull_failed` and the buyer's agent renews explicitly. Monthly plans never use `mpp_subscription`. Details: /integrator/docs#mpp-subscriptions.

## Fee-split on Base: two signatures

When the fee is on, the Base 402 of `POST /api/v1/shop/quotes/:id/pay` carries `accepts[0].extra.fee_split`:

```json
{"v": 1, "fee_to": "0x...", "fee_amount": "1340000", "merchant_amount": "87660000", "how": "..."}
```

A client that supports it signs two EIP-3009 `TransferWithAuthorization` messages with the same wallet and different random nonces: the first to `accepts[0].payTo` for `merchant_amount`, the second to `fee_to` for `fee_amount`. It sends the second one inside the payment payload:

```json
{
  "x402Version": 2,
  "accepted": {"scheme": "exact", "network": "eip155:8453"},
  "payload": {
    "authorization": {"from": "0x...", "to": "<payTo>", "value": "<merchant_amount>", "validAfter": "0", "validBefore": "<unix>", "nonce": "0x<32 bytes>"},
    "signature": "0x...",
    "feeAuthorization": {
      "authorization": {"from": "0x...", "to": "<fee_to>", "value": "<fee_amount>", "validAfter": "0", "validBefore": "<unix>", "nonce": "0x<32 bytes>"},
      "signature": "0x..."
    }
  }
}
```

Base64-encode the JSON into the `X-Payment` header as usual. Any other amount, recipient or payer is refused with `payment_amount_mismatch` and nothing is claimed. Without `feeAuthorization` the single authorization for the full total still works and the fee is invoiced. Example client: `scripts/shop/examples/x402-fee-split-client.ts`.

## Payment transport on /mcp

x402: send the payment as the `X-Payment` header, or as `params._meta["x402/payment"]` of the `tools/call` (x402 MCP transport v2, the key names of `@x402/mcp` 2.33). A tool call without payment returns `isError: true`, the JSON text as before, and the same payment-required object as the HTTP 402 body in `_meta["x402/payment-required"]` (also in `structuredContent`). After a settled call the result `_meta["x402/payment-response"]` carries the receipt; an unknown settle outcome returns `_meta["apibase/settle"]` `{status: "pending", receipt_id, retrieve_url}` instead (both shapes: [docs/payments.md](https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md)). Header first, `_meta` second; both present with different payloads is a 400, and so is an `X-Payment` value that is not a valid payment (messages: [docs/payments.md](https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md)). Null optional fields are accepted. `maxTimeoutSeconds` is 120.

MPP: send the credential as `Authorization: Payment <credential>` or, to keep `Authorization: Bearer <api key>`, as `Payment-Authorization: Payment <credential>`. A credential in both headers is a 400.

Idempotency on /mcp: put a string of 16-128 characters in `params._meta["apibase/idempotency_key"]` and the call is handled exactly like REST `X-Idempotency-Key`: 10 minutes, per authenticated agent or paying wallet where known (an unidentified caller is not covered), a duplicate while the first is running returns 409 with `retry_after`, and a repeat of a finished call returns the first result with `_meta["apibase/idempotent_replay"]: true` and is not charged (see the error-code anchors below). A failed call is finished too: its error is returned again and the tool is not run, so use a new key to run it again (for a tool that sends, creates or orders, read the next section first). The exceptions are a 402 and a 429, 502 or 503 given before the tool was called: they are not stored, and the same key runs the call once you have paid or waited. A delivered answer of an upstream-paid tool is not stored either: [No stored answer](https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md#upstream-paid-providers). A shorter or longer key is ignored. `shop.order.pay` keeps the x402 payment-identifier.

## Retrying a tool that sends, creates or orders

Some tools change something outside APIbase: they send a message, create a record, register a domain or place an order (annotations `readOnlyHint: false` or `destructiveHint: true` in `tools/list`). To retry such a call without doing it twice, send an idempotency key with the FIRST attempt (`X-Idempotency-Key` on REST, `params._meta["apibase/idempotency_key"]` on /mcp) and keep the signed payment. After a timeout or a dropped connection, send the same key with the same signed payment again within 10 minutes: the tool is not run a second time. A new payment is a new call: do not sign a new x402 payment or pay a new MPP challenge for the same action unless you want it done twice. Without a key, or after the 10 minutes, do not resend; first check at the destination whether the action happened.

## x402 clients and the $1 default cap

x402 clients on `@x402/fetch` >= 2.23 refuse amounts above $1 by default (`spendControls`); tools priced above $1 need `spendControls: false` or an explicit cap. No API tool on sale is priced above $1 today.

Shop orders are priced by the merchant quote; a `total_usd` above $1 needs the same setting.

## Before you send a payment: write the intent down

Every server-side protection assumes that after a crash you present the same payment identifier and the same signed payload again. So persist first, send second.

1. Derive the payment identifier from your own step (task id, step number, tool name) BEFORE the first call, and write it to your store in the same transaction as your step log. A step with two legitimate payments writes two intents (step + ordinal).
2. Store in the same record: the identifier, the quote id and total (the quote hash), the recipient wallet, and the SIGNED payment payload.
3. After a timeout or crash, RE-SEND the stored signed payload with the stored identifier. Never re-sign: the signed authorization bounds the money (its nonce is single-use on chain); the identifier recovers the work (you get the original answer back).
4. The identifier is kept 24 hours; after that, use the receipt: its `retrieve_url` returns your result for 24 hours after delivery (wallet-signed, free), and the receipt itself (`/r/<receipt_id>.json`) is permanent proof; it never changes after issuance, and refund state is shown at the sibling `/r/<receipt_id>.refund.json` (404 = nothing owed); receipts of one payment transaction are listed at `/r/by-tx/<payment_tx>.json`, and the refund policy is at `/policy/refunds.json`. Signing format: [docs/payments.md](https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md#public-receipts-a-ga-01).
5. A 409 `payment_in_flight` is not final: wait `retry_after` and re-send the same identifier, or read `shop.order.get` (see the `payment_in_flight` anchor below).
6. Make your tool adapter refuse to send a payment that has no stored intent.

## Error codes

### `not_found`

HTTP 404 on `POST /api/v1/shop/quotes`: the `merchant` slug is unknown (`suggested_action: fix_request`). Missing `merchant` or `items` is a 422; details in [the quotes docs](/integrator/docs#quotes).

### `quote_expired`

HTTP 410. The quote is past `expires_at`. The reply carries a fresh quote in `extra.quote` with current prices. Check its `total_usd` against your price rule before paying it: /integrator/buyers#the-price-is-fixed-by-the-quote.

### `out_of_stock`

HTTP 409. Another buyer took the last unit. The reply has `available` and up to three `alternatives`.

### `fulfillment_unavailable`

HTTP 409 on a quote. The store cannot receive an order for this item now. Nothing was held or charged. Buy another item or try later; details in [the quotes docs](/integrator/docs#quotes).

### `payment_required`

HTTP 402. The settle was refused or no payment was sent. Nothing was delivered. Sign a new authorization (new nonce) and pay again before the quote expires.

### `payment_amount_mismatch`

HTTP 402. The signed amount or address differs from the quote. Sign again for exactly `total_usd` to the `payTo` address in the quote.

### `payment_pending`

HTTP 202 with `order_id` and `order_url`. The receipt was not seen in time. Do not pay again; poll `GET /api/v1/shop/orders/<order_id>` until the state changes. A job reconciles the chain. (buyer side: /integrator/buyers#buy-step-by-step-rest)

### `quote_already_paying`

HTTP 409. An MPP payment for this quote is already in progress. Wait and read the order.

### `payment_identifier_conflict`

HTTP 409. The `payment-identifier` id was already used with a different quote, amount, recipient or payer. `reason` is `payer` (another wallet used this id) or `request` (same wallet, another quote, amount or recipient); the other party's data is never echoed. Use a fresh id for each distinct payment. One identifier = one payment, globally: use at least 16 random characters and never reuse an id across payers or quotes.

### `payment_in_flight`

HTTP 409. A request with this `payment-identifier` id is still running. Wait, then retry with the same id to get the stored answer, or read the order. The body carries `retry_after` (seconds; also the `Retry-After` header on REST), `poll: "shop.order.get"` and `order_id` when the order is known: wait `retry_after` seconds, then re-send the SAME id, or read `shop.order.get` with `order_id`. A 409 is not final: do not mint a new id. An attempt that crashed is resolved from the order after 3 minutes; the same id then returns the order (`replayed: true`) or lets you pay again. A supervising worker takes over by re-presenting the same identifier, not by re-signing. If a person is watching, show "payment is being confirmed" with the retry_after wait, not a timeout or a failure: nothing was refused and no second payment is needed; the final state is the one shop.order.get returns. If the payment is confirmed on chain later, APIbase marks the order PAID and delivers it with no call from the buyer (the chain is read every 60 seconds for 24 hours); the buyer's agent picks up the result by itself with shop.order.get, using the payer credential.

The same 409 answers a second payment for an order whose first attempt failed: after a failed payment attempt the same order can be paid again only once the first authorization has expired on chain (`validBefore` + 60 s), and `retry_after` is the time left. Set `validBefore` to now + 120 s as the 402 says; a longer `validBefore` only delays your own retry.

### `pii_required`

HTTP 422; on MPP it is answered before the charge, with `charged: false`. The product needs personal data, encrypted under the merchant's key from `shop.catalog.get`. Add it and retry.

### `pii_plaintext_rejected`

HTTP 400. Personal data was sent in the clear; the value is not echoed. Send it encrypted.

### `merchant_unavailable`

HTTP 410 or 503. The shop is deactivated, suspended or temporarily unavailable. The reason is not disclosed.

### `merchant_inactive`

HTTP 410. The merchant key is suspended or deactivated: it can still read and close open orders, and every other write is refused. Details: /integrator/docs.

### `country_not_supported`

HTTP 403. The entity country or the sign-up address country is not served. See /legal/aup.

### `category_prohibited`

HTTP 403. The category is not supported. `alternatives[]` lists the nearest allowed categories. See /legal/aup.

### `terms_not_accepted`

HTTP 428. The merchant is pending, a document hash or version is not the current one, or a re-acceptance is overdue. `docs[]` holds the current hashes: redo step 3.

### `already_placed`

HTTP 200. The same buyer already paid this quote; the reply is the same order. Nothing is charged twice.

### `test_sku_daily_cap`

HTTP 429. The daily limit of paid test orders is reached. Try again after 24 hours.

### `tool_unavailable`

HTTP 503. The tool is withdrawn (for example its provider's free quota is used up) and is also returned before payment when the tool failed repeatedly in the last minutes (`status_reason: circuit_open`). Honour `retry_after` (seconds); nothing is charged and no payment challenge is issued.
