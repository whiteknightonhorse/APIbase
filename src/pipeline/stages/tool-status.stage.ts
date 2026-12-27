import { upstreamGateForTool } from '../../adapters/_upstream-402/config';
import { resolveToolPriceUsd } from '../../pricing/audio-minute';
import { type Stage, ok, err, type PipelineError } from '../types';
import { callerHintOf } from '../caller-hint';
import { getPrisma } from '../../services/prisma.service';
import { logger } from '../../config/logger';
import marginConfig from '../../config/margin.json';
import { isOpen as toolBreakerIsOpen } from '../../services/tool-breaker.service';
import { getAlternativesForTool, getCapabilityForTool } from '../../services/alternatives.service';
import { recordQuotaRefusal, type CallerHint } from '../../services/quota-demand.service';
import {
  apibaseCallAttemptedTotal,
  apibaseCallLostWithAlternativeTotal,
} from '../../services/metrics.service';

/**
 * TOOL_STATUS stage (§12.43 stage 5, §12.114).
 * Check tool exists and is not unavailable.
 *
 * In-memory cache: all 122 tools loaded at startup, refreshed every 60s.
 * Tool data only changes via manual re-seed — 60s staleness is acceptable.
 *
 * F1/C-4 (2026-09-01): also enforces the runtime margin gate — no confirmed
 * payment >= upstream cost + margin, no call to the provider. This is the
 * code-level version of the invariant; nothing about it lives in a role
 * prompt. `upstream_cost_usd` is nullable (NULL = not yet migrated, see
 * config/tool_provider_config.yaml + scripts/migrate-upstream-cost.py); the
 * gate only fires for rows where it has been explicitly set, so populating
 * it is a safe incremental rollout rather than a flag day. A tool that
 * fails the gate is served nowhere near the provider — a separate hourly
 * cron (scripts/margin-gate-alerts.py, same pattern as
 * provider-limit-alerts.py) re-derives the same violation from the DB and
 * files/updates a deduped GitHub issue; the hot path never calls out.
 *
 * F6 (2026-09-02): MARGIN_MULTIPLIER used to be a second hardcoded `1.3` in
 * scripts/margin-gate-alerts.py, independent of this one -- the same policy
 * constant in two places with no link between them. Both now read
 * config/margin.json, one source for TS and Python.
 *
 * T-01 (2026-09-05, Fable ruling-1 decision C1): the gate above only ever fires from a
 * MEASURED upstream_cost_usd. It does nothing for a tool priced below cost when that cost is
 * NULL (never measured) -- which is exactly the scrape.screenshot situation (T-11's finding:
 * structurally costs at least as much as scrape.browser, priced 3x lower, but Zyte publishes
 * no distinct per-screenshot rate to measure). failsMarginGate() now also enforces
 * price_usd >= price_floor_usd, a SEPARATE nullable column (schema.prisma) written only when
 * an operator order or a documented-max fallback sets a floor without a matching cost
 * measurement. This is the lock that survives a provider-wide manual
 * `UPDATE tools SET status='healthy'` reviving a tool whose price was never fixed --
 * sync_tool_status() (scripts/autopilot/incident-engine.py) enforces the same floor on the
 * catalog-honesty side (never auto-promotes a below-floor row to a selling status).
 */

const MARGIN_MULTIPLIER: number = marginConfig.MARGIN_MULTIPLIER;

// ---------------------------------------------------------------------------
// In-memory tool cache
// ---------------------------------------------------------------------------

export interface ToolCacheEntry {
  tool_id: string;
  status: string;
  price_usd: number;
  cache_ttl: number;
  upstream_cost_usd: number | null;
  // T-01 (2026-09-05, Fable ruling-1 decision C1): price floor. NOT the same fact as
  // upstream_cost_usd -- see schema.prisma's own comment on tools.price_floor_usd. Optional
  // so existing test helpers seeding a synthetic entry without it (margin-gate.test.ts) keep
  // compiling; real DB-loaded rows always set it (possibly to null).
  price_floor_usd?: number | null;
  // Optional (not required) so existing test helpers seeding a synthetic
  // cache entry without it (margin-gate.test.ts) keep compiling; real
  // DB-loaded rows always set it.
  provider?: string;
  // T-0584: why an `unavailable` row is unavailable. 'quota_exhausted' = the provider's free
  // upstream quota is spent (provider-health.job.ts reconcileQuotaAvailability); such a tool is
  // answered 503 `tool_unavailable` before any charge, with retry_after from the provider's
  // provider_status.next_probe_at (quota_retry_at, epoch ms; null = unknown, e.g. a spent trial).
  status_reason?: string | null;
  quota_retry_at?: number | null;
}

export const QUOTA_EXHAUSTED_REASON = 'quota_exhausted';

const toolCache = new Map<string, ToolCacheEntry>();
let refreshTimer: ReturnType<typeof setInterval> | null = null;

async function loadToolCache(): Promise<void> {
  const tools = await getPrisma().tool.findMany({
    select: {
      tool_id: true,
      status: true,
      price_usd: true,
      cache_ttl: true,
      upstream_cost_usd: true,
      price_floor_usd: true,
      provider: true,
      status_reason: true,
    },
  });

  const quotaProviders = [
    ...new Set(
      tools
        .filter((t) => t.status === 'unavailable' && t.status_reason === QUOTA_EXHAUSTED_REASON)
        .map((t) => t.provider),
    ),
  ];
  const retryAt = new Map<string, number>();
  if (quotaProviders.length > 0) {
    const rows = await getPrisma().providerStatus.findMany({
      where: { provider: { in: quotaProviders } },
      select: { provider: true, next_probe_at: true },
    });
    for (const r of rows) retryAt.set(r.provider, r.next_probe_at.getTime());
  }

  toolCache.clear();
  for (const t of tools) {
    toolCache.set(t.tool_id, {
      tool_id: t.tool_id,
      status: t.status,
      price_usd: Number(t.price_usd),
      cache_ttl: t.cache_ttl,
      upstream_cost_usd: t.upstream_cost_usd === null ? null : Number(t.upstream_cost_usd),
      price_floor_usd: t.price_floor_usd === null ? null : Number(t.price_floor_usd),
      provider: t.provider,
      status_reason: t.status_reason,
      quota_retry_at: retryAt.get(t.provider) ?? null,
    });
  }

  logger.info({ count: toolCache.size }, 'Tool cache refreshed');
}

/**
 * Initialize the tool cache. Call before app.listen().
 * Starts a 60s refresh interval.
 */
export async function initToolCache(): Promise<void> {
  await loadToolCache();

  refreshTimer = setInterval(() => {
    loadToolCache().catch((err) => {
      logger.warn({ err }, 'Tool cache refresh failed — retaining stale data');
    });
  }, 60_000);
  refreshTimer.unref();
}

/** Returns tool IDs whose DB status is not 'unavailable'. Used by MCP tool registration. */
export function getActiveToolIds(): Set<string> {
  const active = new Set<string>();
  for (const [id, entry] of toolCache) {
    if (entry.status !== 'unavailable') {
      active.add(id);
    }
  }
  return active;
}

/**
 * Returns the cached price (in USD) for a tool, or undefined if the tool
 * is not in the cache. Read-side only — used by middleware that needs the
 * price BEFORE the pipeline runs (e.g. MPP HMAC verification, which signs
 * over the actual amount and must be reconstructed server-side).
 */
export function getToolPriceUsd(toolId: string): number | undefined {
  return toolCache.get(toolId)?.price_usd;
}

/**
 * Returns the tool's provider id (e.g. 'telegram'), or undefined if the
 * tool is not in the cache. Used by MODERATION (F2/C-2) to classify a
 * request as action/outbound vs data/read before running the content check.
 */
export function getToolProvider(toolId: string): string | undefined {
  return toolCache.get(toolId)?.provider;
}

/**
 * Snapshot of every cached tool entry (ZZ-03-05 ruling-2 §5: `discover()` must build its
 * candidate list from this in-memory cache, never a fresh `db.tool.findMany`). Read-only —
 * callers get a new array each time but the entries themselves are the same objects the
 * pipeline stage above already trusts, refreshed on the same 60s interval. Lazy-loads if the
 * cache hasn't been initialized yet, same fallback execute() uses above.
 */
export async function getToolCacheEntries(): Promise<ToolCacheEntry[]> {
  if (toolCache.size === 0) {
    await loadToolCache();
  }
  return Array.from(toolCache.values());
}

/**
 * True if the tool fails the margin gate: either price_usd < upstream_cost_usd * 1.3 (the
 * original measured-cost check), OR price_usd < price_floor_usd (T-01, 2026-09-05, Fable
 * ruling-1 decision C1). The floor check is a SEPARATE lock, not a restatement of the cost
 * check — it exists specifically to survive the case where upstream_cost_usd is NULL (never
 * measured) but a floor was set anyway from an operator order or a documented-max fallback
 * (e.g. scrape.screenshot). A tool with neither on record never fails — see module doc.
 * Exported for the adversarial test suite and for reuse by anything that needs to pre-check
 * margin without running the full pipeline.
 */
export function failsMarginGate(
  entry: Pick<ToolCacheEntry, 'price_usd' | 'upstream_cost_usd' | 'price_floor_usd'>,
): boolean {
  // Prices are USD to 8 decimal places (DB: Decimal(18,8)) but live in JS as
  // IEEE754 doubles here — 0.001 * 1.3 === 0.0013000000000000002, so a naive
  // "<" would reject a tool priced at EXACTLY the break-even point. Round the
  // required minimum to 8dp before comparing; a 1e-9 tolerance is far below
  // any real price granularity, so it can't be used to sneak under the gate.
  if (entry.upstream_cost_usd !== null) {
    const required = Math.round(entry.upstream_cost_usd * MARGIN_MULTIPLIER * 1e8) / 1e8;
    if (entry.price_usd < required - 1e-9) return true;
  }
  if (entry.price_floor_usd != null && entry.price_usd < entry.price_floor_usd - 1e-9) {
    return true;
  }
  return false;
}

/** Stop the refresh timer (graceful shutdown). */
export function stopToolCacheRefresh(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/** Test-only: seed/override a cache entry without touching the DB. */
export function __setToolCacheEntryForTest(entry: ToolCacheEntry): void {
  toolCache.set(entry.tool_id, entry);
}

/** Test-only: remove a cache entry. */
export function __deleteToolCacheEntryForTest(toolId: string): void {
  toolCache.delete(toolId);
}

/** Test-only: wipe every cache entry (discovery-service.test.ts needs a clean cache per test,
 *  unlike the other suites above which each own a small, disjoint set of tool_ids). */
export function __clearToolCacheForTest(): void {
  toolCache.clear();
}

/** Test-only (F6): expose the actual runtime value for the single-source cross-check. */
export function __getMarginMultiplierForTest(): number {
  return MARGIN_MULTIPLIER;
}

/** T-1131: count one refused call of a tool withdrawn for a spent quota; anything else is a no-op. */
export function noteQuotaRefusal(toolId: string, caller: CallerHint): void {
  const tool = toolCache.get(toolId);
  if (tool?.status !== 'unavailable' || tool.status_reason !== QUOTA_EXHAUSTED_REASON) return;
  if (tool.provider) recordQuotaRefusal(tool.provider, caller);
}

/**
 * Unknown tool -> 404, `unavailable` tool -> 503 provider_unavailable (with alternatives).
 * Shared by the TOOL_STATUS stage and the pre-payment check (pipeline/precheck.ts, T-0338)
 * so both build the identical body. Returns null when the tool exists and is not unavailable.
 */
export async function checkToolAvailability(
  toolId: string,
  caller?: CallerHint,
): Promise<PipelineError | null> {
  // Lazy fallback: if cache not yet initialized, load synchronously
  if (toolCache.size === 0) {
    await loadToolCache();
  }

  const tool = toolCache.get(toolId);

  if (!tool) {
    return {
      code: 404,
      error: 'not_found',
      message: `Tool not found: ${toolId}`,
    };
  }

  // T-0207 (ZZ-03-07, R2.4): "attempted" counts every call that reached a real tool_id in a
  // declared capability group, regardless of what happens next — this is the denominator
  // R-3's fallback-demand threshold divides lost-with-alternative by.
  const capability = getCapabilityForTool(tool.tool_id);
  if (capability) {
    apibaseCallAttemptedTotal.inc({ capability });
  }

  if (tool.status === 'unavailable') {
    const quotaExhausted = tool.status_reason === QUOTA_EXHAUSTED_REASON;
    const alternatives = await getAlternativesForTool(tool.tool_id);
    if (capability && alternatives.length > 0) {
      apibaseCallLostWithAlternativeTotal.inc({ capability, tool_id: tool.tool_id });
    }
    if (quotaExhausted) {
      if (caller) noteQuotaRefusal(toolId, caller);
      const untilReset = tool.quota_retry_at
        ? Math.ceil((tool.quota_retry_at - Date.now()) / 1000)
        : 0;
      return {
        code: 503,
        error: 'tool_unavailable',
        message: `Tool ${toolId} is withdrawn until the provider's free quota resets; you are not charged`,
        retryAfter: Math.min(Math.max(untilReset, 30), 86_400),
        ...(alternatives.length > 0 ? { extra: { alternatives } } : {}),
      };
    }
    return {
      code: 503,
      error: 'provider_unavailable',
      message: `Tool ${toolId} is currently unavailable`,
      retryAfter: 30,
      ...(alternatives.length > 0 ? { extra: { alternatives } } : {}),
    };
  }

  // T-0657: per-tool circuit breaker (Redis; fail-open). Nothing is charged or challenged.
  const breakerRemaining = await toolBreakerIsOpen(toolId);
  if (breakerRemaining > 0) {
    const alternatives = await getAlternativesForTool(tool.tool_id);
    return {
      code: 503,
      error: 'tool_unavailable',
      message: `Tool ${toolId} failed repeatedly and is paused briefly; you are not charged`,
      retryAfter: breakerRemaining,
      extra: {
        status_reason: 'circuit_open',
        ...(alternatives.length > 0 ? { alternatives } : {}),
      },
    };
  }

  // T-0655: upstream-paid tool whose payer cannot pay now (key absent/mismatch, balance below
  // 2 x max price, daily cap reached): answered before any 402 or MPP charge.
  const upstream = await upstreamGateForTool(toolId);
  if (upstream) {
    return {
      code: 503,
      error: 'tool_unavailable',
      message: `Tool ${toolId} cannot pay its upstream provider right now; you are not charged`,
      retryAfter: upstream.retryAfter,
      extra: { status_reason: upstream.reason },
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Pipeline stage
// ---------------------------------------------------------------------------

export const toolStatusStage: Stage = {
  name: 'TOOL_STATUS',

  async execute(ctx) {
    if (!ctx.toolId) {
      return err<PipelineError>({ code: 400, error: 'bad_request', message: 'Missing tool_id' });
    }

    const statusError = await checkToolAvailability(ctx.toolId, callerHintOf(ctx));
    if (statusError) return err<PipelineError>(statusError);
    const tool = toolCache.get(ctx.toolId);
    if (!tool)
      return err<PipelineError>({
        code: 404,
        error: 'not_found',
        message: `Tool not found: ${ctx.toolId}`,
      });

    if (failsMarginGate(tool)) {
      logger.error(
        {
          tool_id: tool.tool_id,
          price_usd: tool.price_usd,
          upstream_cost_usd: tool.upstream_cost_usd,
          required_min:
            tool.upstream_cost_usd !== null ? tool.upstream_cost_usd * MARGIN_MULTIPLIER : null,
          price_floor_usd: tool.price_floor_usd ?? null,
        },
        `Margin gate: refusing to serve ${tool.tool_id} — price below cost + margin`,
      );
      return err<PipelineError>({
        // Client-visible code deliberately reuses 'provider_unavailable' — the
        // client-facing surface must not leak that a margin gate exists or
        // which SKU tripped it. 'margin_gate' only appears in the server log
        // line above (and in the DB state scripts/margin-gate-alerts.py reads).
        code: 503,
        error: 'provider_unavailable',
        message: `Tool ${ctx.toolId} is currently unavailable`,
        retryAfter: 30,
      });
    }

    ctx.toolPrice = resolveToolPriceUsd(tool.tool_id, tool.price_usd, ctx.body);
    ctx.toolCacheTtl = tool.cache_ttl;

    return ok(ctx);
  },
};
