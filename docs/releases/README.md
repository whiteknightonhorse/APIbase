# Release procedure

One version number: the git tag equals `version` in `package.json`.

1. In the release PR, bump `version` in `package.json` and add `docs/releases/vX.Y.Z.md`
   (the release notes; it becomes the GitHub release body).
2. Merge the PR.
3. After acceptance, the dispatcher tags the merge commit and pushes the tag:
   `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`
4. `.github/workflows/release.yml` runs `scripts/release-check.sh`, then publishes the
   GitHub release (skipped if it already exists).
5. The next hourly self-heal stamps the site footer BUILD label (T-SITE-A).

Tags are never created before `docs/releases/<tag>.md` is merged: the workflow fails the
check when the tag, `package.json` version, or notes file disagree.

Local check: `bash scripts/release-check.sh vX.Y.Z`; self-test: `bash scripts/release-check.sh --selftest`.

## Tool list routes: bounded and compact on request (T-0836)

`GET /api/tools` and `GET /api/v1/tools` accept `limit` (1 to 2000), `cursor`, `category` and `view=full|compact`; an unknown `view` is a 400. `view=compact` items hold `id`, `name`, `category`, `price_usd` and `summary` (the first sentence of the description, at most 160 characters). When any of the four parameters is sent, the response also carries `total` (rows matching the filters) and `truncated` (true when more rows exist than returned), next to the pagination cursor. A repeated key of `limit`, `cursor`, `category` or `view` is a 400 (on `/api/v1/tools` a repeated `limit` or `category` was silently ignored before). Both routes now sit behind a per-address limit of 120 requests per minute. A request without these parameters returns the same response as before.

Planned: the defaults of both routes become `view=compact&limit=100`, with `view=full` keeping today's response. The date is added when that change ships. Date set by T-0839: 2026-12-01, see "Discovery defaults narrow first (T-0839, 2026-12-01)" below.

## Tool safety hints corrected (T-0857, 2026-11-16)

`shop.order.pay`, `shop.merchant.refund` and `email.transactional.send` declared `destructiveHint: false` in MCP `tools/list`; they now declare `true`, as do ten further tools (`shop.subscription.preauthorize`, `shop.subscription.confirm_pull`, `shop.merchant.rotate_key`, the four SMS tools, `device.registry.command`, `apibase.tools.call`, `platform.batch.call`); `audio.transcribe.submit` is no longer `readOnlyHint: true`. Shop tools version 18. Rule: [architecture](../architecture.md).

## Telegram get_updates is not read-only (T-0880, 2026-11-16)

Extends the T-0857 entry above. `messaging.telegram.get_updates` declared `readOnlyHint: true` in MCP `tools/list`; it now declares `readOnlyHint: false` and `destructiveHint: true`, because a call with `offset` confirms the earlier updates on the bot and they cannot be fetched again.

Superseded by T-0893: the tool is removed.

## Telegram get_updates removed (T-0893, 2026-11-17)

`messaging.telegram.get_updates` is removed from MCP `tools/list` and from REST, because all callers share one platform bot and the tool let any caller read, and with `offset` delete, messages other people sent to that bot. `messaging.telegram.get_chat` no longer returns `invite_link`. Sending tools are unchanged; pass a chat id you already know or an @channel_username.

## MCP registry follows the package version (T-0864, 2026-11-16)

From the next tag on, the MCP registry record `io.github.whiteknightonhorse/apibase` carries the package version: `server.json` takes its `version` from `package.json` (and `packages[0].version` from `packages/mcp-client/package.json`), `scripts/sync-counts.sh --check` fails with `STALE_SERVER_JSON_VERSION` on a mismatch, and the `mcp-registry` job of `.github/workflows/release.yml` sends `server.json` to the registry after the tag's release (GitHub OIDC login; a version already in the registry is a no-op; older versions are marked deprecated). This supersedes step 4 above, which names only the GitHub release. The registry and `.well-known/mcp.json` URLs name `https://apibase.pro/mcp?tools=all`, which returns the same list as `/mcp` today. As of 2026-12-01 `/mcp` lists the lean set and `?tools=all` is the only URL that returns the full list; superseded by T-0839 below.

## Discovery defaults narrow first (T-0839, 2026-12-01)

A client that sends no parameter now gets the narrow answer. `/mcp` (and `/sse`) list only the discovery tools: `apibase.categories`, `apibase.discover`, `apibase.describe` and `apibase.call`; `?tools=lean` is the same list. `GET /api/tools` and `GET /api/v1/tools` without `view` answer the compact page (`id`, `name`, `category`, `price_usd`, `summary`) with 100 rows, `total`, `truncated` and the pagination cursor; a `limit` or `category` alone also gives the compact view. The `initialize` instructions say the same. Every tool stays callable by name or through `apibase.call` in every view; the single-tool route `GET /api/v1/tools/<id>` is unchanged.

To keep the old response: connect to `https://apibase.pro/mcp?tools=all` for the full MCP list, and send `view=full` (for example `GET /api/v1/tools?view=full&limit=2000`) for the full REST items. `view=full` without `limit` keeps the old page size of 2000. This is the change announced in the T-0836 entry above; the MCP registry record, the Smithery listing and `.well-known/mcp.json` already name `https://apibase.pro/mcp?tools=all`. Package version 2.3.0.

## Polymarket account tools removed (T-1109, 2026-12-23)

`polymarket.trading.place_order`, `polymarket.trading.cancel_order`, `polymarket.trading.open_orders`, `polymarket.trading.history` and `polymarket.account.balance` are removed from MCP `tools/list` and from REST; they went off sale on 2026-12-23. They acted on an account held by APIbase and not on the caller's; the six Polymarket market-data tools are unchanged.

## Cloudflare tools removed (T-1110, 2026-12-23)

`infra.cloudflare.zones_list`, `infra.cloudflare.dns_list`, `infra.cloudflare.dns_create`, `infra.cloudflare.dns_delete`, `infra.cloudflare.zone_analytics` and `infra.cloudflare.purge_cache` are removed from MCP `tools/list` and from REST; they went off sale on 2026-12-23. They acted on the Cloudflare account held by APIbase and not on the caller's.

## NameSilo domain registration removed (T-1128, 2026-12-23)

`domain.namesilo.register` is removed from MCP `tools/list` and from REST; it went off sale on 2026-12-23. It registered the domain in an account held by APIbase and gave the buyer no way to move it; the domain availability and price tools are unchanged.

## Platform account read tools removed (T-1129, 2026-12-23)

`infra.browser.create_session`, `infra.browser.session_status`, `infra.browser.session_content`, `infra.browser.list_sessions`, `phone.telnyx.list`, `phone.telnyx.balance`, `domain.namesilo.list`, `domain.namesilo.info` and `logistics.tracking.list` are removed from MCP `tools/list` and from REST; they went off sale on 2026-12-23. They read accounts held by APIbase and not the caller's; SMS sending and message status, domain availability and prices, and package registration and status are unchanged.
