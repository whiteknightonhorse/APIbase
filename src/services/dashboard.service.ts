import { getPrisma } from './prisma.service';
import { ensureRedisConnected } from './redis.service';
import { logger } from '../config/logger';
import providerLimitsConfig from '../config/provider-limits.json';

/**
 * Dashboard data aggregation service.
 *
 * Assembles provider status from:
 *   - Redis: provider:health:{name} and provider:limits:{name} (written by worker cron)
 *   - PG: execution_ledger aggregate (calls_24h, avg_latency) + tools GROUP BY provider
 *   - PG: provider_status (AP-1..AP-9 durable truth — state/risk/reliability_score/
 *     last_probe_at) + incidents (open count) via one extra LEFT JOIN each (AP-9, L1:
 *     "extend with the fields state, risk, reliability_score, probe_age_s, open_incidents
 *     per provider (from provider_status — one JOIN)").
 *
 * The last answer is kept in Redis; its age is counted from `generated_at`. One build runs at a
 * time in this process (HOST-LOAD-1209), and a caller gets one of three things:
 *   - stored answer younger than 60 s: that answer, no build;
 *   - stored answer 60 to 900 s old: that answer at once, while the build runs in the background;
 *   - no stored answer, older than 900 s, unreadable, or Redis down: the caller waits for the build.
 */

// v2: the old key held an answer for 60 s only. This one keeps it for a day, so after a rollback
// the old code must never read it as fresh.
const DASHBOARD_CACHE_KEY = 'dashboard:data:v2';
const DASHBOARD_FRESH_S = 60;
const DASHBOARD_STALE_MAX_S = 900;
const DASHBOARD_STORE_TTL = 86400;

// T-0586: green is a claim about NOW — a HEALTHY probe older than this expires into 'stale'.
const HEALTH_STALE_AFTER_S = 7200;
// T-0586: red only when this little of the window's free allowance is left.
const LIMIT_RED_PCT = 10;

interface ProviderHealth {
  // 'stale' = PG state says healthy but the last probe is older than HEALTH_STALE_AFTER_S.
  status: 'green' | 'orange' | 'red' | 'unknown' | 'stale';
  latency_ms: number | null;
  last_check: string | null;
  // T-0586: false = provider_status has never recorded a probe (amadeus, jikan, sslchecker...).
  measured: boolean;
  // Redis provider:health status — only colours the latency, never the health.
  latency_status: 'green' | 'orange' | 'red' | null;
  // True when the Redis colour disagrees with the PG-derived one (shown, not hidden).
  conflict: boolean;
}

type LimitWindow = 'hourly' | 'daily' | 'monthly' | 'lifetime';

interface ProviderLimits {
  type: string;
  free_limit: number;
  // T-0586: calls inside `window` (never lifetime calls_total unless window is 'lifetime').
  // null for unlimited: there is nothing to count against.
  used: number | null;
  remaining: number | null;
  pct_remaining: number | null;
  window: LimitWindow | null;
  status: 'green' | 'orange' | 'yellow' | 'red' | 'paid' | 'n/a'; // 'n/a' = unlimited, nothing to measure
}

interface ProviderBalance {
  balance_usd: number | null;
  currency: string;
  last_check: string | null;
}

interface ProviderDashboardEntry {
  provider: string;
  display_name: string;
  health: ProviderHealth;
  limits: ProviderLimits;
  balance: ProviderBalance | null;
  usage: {
    calls_today: number;
    calls_this_month: number;
    calls_total: number;
  };
  calls_24h: number;
  avg_latency_ms: number | null;
  tool_count: number;
  // AP-9 (L1): durable provider_status truth, one JOIN. `null` means "no
  // provider_status row yet" (never fabricated) — distinct from a real
  // UNKNOWN/NOINFO value, which IS one of the enum's own members.
  state: string | null; // UNKNOWN|HEALTHY|DEGRADED|DOWN
  risk: string | null; // NOINFO|NORMAL|ATTENTION|WARNING|CRITICAL|EXHAUSTED
  // 0-100, §20. T-0330/T-0360: null whenever health.status is unknown (Redis key
  // expired / Redis down), and otherwise only with calc + probe within 2x
  // probe_interval_s. A stored score next to a missing or stale probe is NOT
  // reported (it used to surface as 100 for unprobed rows).
  reliability_score: number | null;
  probe_age_s: number | null; // seconds since last_probe_at; null = never probed
  open_incidents: number; // non-RESOLVED incidents for this provider right now
}

interface OperatorWalletStatus {
  address: string;
  balance_eth: number;
  min_balance_eth: number;
  warn_balance_eth: number;
  tier: 'green' | 'orange' | 'red';
  below_threshold: boolean;
  last_check: string;
}

interface LocalSettleHealth {
  // T-0177 (2026-09-23): counted from execution_ledger.x402_onchain_settled
  // (added by that migration) rather than Prometheus, so this shows up here
  // even when Telegram/Alertmanager routing is paused — the gap that let the
  // local facilitator run at 0% settle success from 2026-06-16 to 2026-09-23
  // unnoticed (see project_x402_operator_gas_wallet_empty_since_20260616).
  successes: number;
  failures: number;
  window_minutes: number;
  // 'red' = failures>0 and zero successes in the window (the T-0177 case).
  // 'orange' = a mix. 'green' = all success or no attempts to report on.
  status: 'green' | 'orange' | 'red';
}

interface PaymentSystemStatus {
  mode_a: {
    status: 'green' | 'orange' | 'red' | 'n/a' | 'unknown';
    paid: number | null;
    refunded: number | null;
    stuck: number | null;
    window_minutes: number | null;
    last_check: string | null;
    description: 'Pre-funded balance (PG escrow)';
  };
  mpp_health: {
    status: 'green' | 'orange' | 'red' | 'n/a' | 'unknown';
    latency_ms: number | null;
    rpc_url: string;
    network: string;
    testnet: boolean;
    last_check: string | null;
  } | null;
  mode_b: {
    status: 'green' | 'orange' | 'red' | 'unknown';
    latency_ms: number | null;
    facilitator: string;
    network: string;
    testnet: boolean;
    last_check: string | null;
  };
  operator_wallet: OperatorWalletStatus | null;
  local_settle_health: LocalSettleHealth | null;
}

interface DashboardResponse {
  generated_at: string;
  providers: ProviderDashboardEntry[];
  totals: {
    // Catalog definition (T-0175, ruling 0173 q-1 §1): providers with >=1
    // tool that is actually in the catalog (status != 'unavailable') — same
    // number scripts/sync-counts.sh publishes everywhere else and what
    // /api/v1/tools serves. This is NOT providers.length any more.
    providers: number;
    // Monitoring definition: every provider row the dashboard SQL surfaces,
    // including autopilot-demoted DOWN providers kept visible on purpose
    // (818-autopilot-score-dashboard-api.ruling-3). Was the old `providers`.
    providers_tracked: number;
    // Tracked rows with zero catalog tools that have been probed at least once
    // (T-0586: never-probed rows are counted in providers_unmeasured instead).
    providers_down: number;
    // T-0586: rows with no recorded probe at all — unknown, not down.
    providers_unmeasured: number;
    tools: number;
    calls_24h: number;
  };
  payment_system: PaymentSystemStatus;
  // T-0569: layer-3 (model) catalog review. null = no review recorded yet (never fabricated).
  moderation: { last_llm_review_at: string | null };
  // T-0586: open incidents whose provider has no provider_status row (night-orchestra, email-intake, merchant:*).
  system_incidents: SystemIncident[];
}

interface SystemIncident {
  incident_id: string;
  provider: string;
  kind: string;
  severity: string;
  state: string;
  created_at: string;
}

const limitsConfig = providerLimitsConfig as Record<
  string,
  {
    display_name: string;
    health_url: string;
    limit_type: string;
    free_limit: number;
    reset_period: string;
    paid_balance?: boolean;
    balance_api?: boolean;
    docs_url?: string;
    limit_proof?: string;
  }
>;

let building: Promise<DashboardResponse> | null = null;

// Returns the running build, or starts one and stores its answer.
function startBuild(): Promise<DashboardResponse> {
  if (building) return building;
  building = (async () => {
    try {
      const response = await buildDashboardData();
      try {
        const redis = await ensureRedisConnected();
        await redis.set(DASHBOARD_CACHE_KEY, JSON.stringify(response), 'EX', DASHBOARD_STORE_TTL);
      } catch {
        // non-fatal
      }
      return response;
    } finally {
      building = null;
    }
  })();
  return building;
}

export async function getDashboardData(): Promise<DashboardResponse> {
  try {
    const redis = await ensureRedisConnected();
    const cached = await redis.get(DASHBOARD_CACHE_KEY);
    if (cached) {
      const stored = JSON.parse(cached) as DashboardResponse;
      const ageS = (Date.now() - Date.parse(stored.generated_at)) / 1000;
      if (ageS < DASHBOARD_FRESH_S) return stored;
      if (ageS <= DASHBOARD_STALE_MAX_S) {
        startBuild().catch((err: unknown) => {
          logger.warn({ err }, 'dashboard background rebuild failed');
        });
        return stored;
      }
    }
  } catch {
    // Redis unavailable or unreadable answer — wait for a build
  }

  return await startBuild();
}

async function buildDashboardData(): Promise<DashboardResponse> {
  const prisma = getPrisma();

  // Single aggregate query: tools per provider + 24h + period-aware call stats
  // + AP-9's one extra provider_status/incidents JOIN (L1).
  const providerStats: Array<{
    provider: string;
    tool_count: bigint;
    calls_24h: bigint;
    calls_today: bigint;
    calls_this_month: bigint;
    calls_total: bigint;
    win_hour: bigint | null;
    win_day: bigint | null;
    win_month: bigint | null;
    win_total: bigint | null;
    paid_calls_24h: bigint;
    revenue_24h: number | null;
    avg_latency_ms: number | null;
    provider_state: string | null;
    provider_risk: string | null;
    reliability_score: number | null;
    reliability_calculated_at: Date | null;
    probe_interval_s: number | null;
    last_probe_at: Date | null;
    open_incidents: bigint;
    last_llm_review_at: Date | null;
    system_incidents: SystemIncident[] | string | null;
  }> = await prisma.$queryRawUnsafe(`
    SELECT
      t.provider,
      -- Fable ruling-3 REJECT: this FILTER must stay narrower than the row-level
      -- WHERE below. WHERE keeps an autopilot-demoted provider's ROW visible (so
      -- state/open_incidents surface), but tool_count/totals.tools are a DIFFERENT
      -- number — "how many tools are actually callable right now" — same
      -- definition scripts/sync-counts.sh and the tool catalog already use
      -- (status != 'unavailable', no status_source carve-out). Counting a
      -- demoted tool here would make totals.tools drift from the catalog the
      -- instant AP-8 fires, even though the row itself correctly stays.
      COUNT(DISTINCT t.tool_id) FILTER (WHERE t.status != 'unavailable') AS tool_count,
      COUNT(el.execution_id) FILTER (WHERE el.created_at >= NOW() - INTERVAL '24 hours') AS calls_24h,
      COUNT(el.execution_id) FILTER (WHERE el.created_at >= date_trunc('day', NOW())) AS calls_today,
      COUNT(el.execution_id) FILTER (WHERE el.created_at >= date_trunc('month', NOW())) AS calls_this_month,
      COUNT(el.execution_id) AS calls_total,
      -- T-0586: limit-window usage uses provider-limit-alerts' row filter (provider_called = true,
      -- no status filter), so cache hits never inflate limits.used.
      MAX(wu.h) AS win_hour, MAX(wu.d) AS win_day, MAX(wu.m) AS win_month, MAX(wu.total) AS win_total,
      COUNT(el.execution_id) FILTER (WHERE el.billing_status = 'PAID' AND el.created_at >= NOW() - INTERVAL '24 hours') AS paid_calls_24h,
      SUM(el.cost_usd) FILTER (WHERE el.created_at >= NOW() - INTERVAL '24 hours')::numeric AS revenue_24h,
      ROUND(AVG(el.provider_latency_ms) FILTER (WHERE el.created_at >= NOW() - INTERVAL '24 hours'))::integer AS avg_latency_ms,
      ps.state AS provider_state,
      ps.risk AS provider_risk,
      ps.reliability_score AS reliability_score,
      ps.reliability_calculated_at AS reliability_calculated_at,
      ps.probe_interval_s AS probe_interval_s,
      ps.last_probe_at AS last_probe_at,
      COALESCE(inc.open_incidents, 0) AS open_incidents,
      -- T-0569: same value on every row (uncorrelated), read from the first; keeps this one round trip.
      (SELECT max(r.at) FROM shop_moderation_reviews r WHERE r.layer = 'llm') AS last_llm_review_at,
      -- T-0586: same trick — one uncorrelated scalar on every row, no second round trip.
      (SELECT COALESCE(json_agg(json_build_object(
          'incident_id', i.incident_id, 'provider', i.provider, 'kind', i.kind,
          'severity', i.severity, 'state', i.state, 'created_at', i.created_at
        ) ORDER BY i.severity, i.created_at), '[]'::json)
        FROM incidents i
        WHERE i.state <> 'RESOLVED'
          AND NOT EXISTS (SELECT 1 FROM provider_status sp WHERE sp.provider = i.provider)) AS system_incidents
    FROM tools t
    LEFT JOIN execution_ledger el
      ON el.tool_id = t.tool_id
      AND el.status IN ('success', 'shared_success', 'provider_success')
    LEFT JOIN (
      SELECT t2.provider,
        COUNT(*) FILTER (WHERE e2.created_at >= NOW() - INTERVAL '1 hour') AS h,
        COUNT(*) FILTER (WHERE e2.created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')) AS d,
        COUNT(*) FILTER (WHERE e2.created_at >= date_trunc('month', NOW() AT TIME ZONE 'UTC')) AS m,
        COUNT(*) AS total
      FROM execution_ledger e2 JOIN tools t2 ON t2.tool_id = e2.tool_id
      WHERE e2.provider_called = true
      GROUP BY t2.provider
    ) wu ON wu.provider = t.provider
    LEFT JOIN provider_status ps ON ps.provider = t.provider
    LEFT JOIN (
      SELECT provider, COUNT(*) AS open_incidents FROM incidents WHERE state <> 'RESOLVED' GROUP BY provider
    ) inc ON inc.provider = t.provider
    -- AP-9 (Fable ruling-2 REJECT): must exclude only MANUAL/legacy-NULL
    -- unavailable tools (the ~20 hand-set zyte/api2pdf-style rows this
    -- filter existed for pre-AP-9), never an AP-8 autopilot demotion.
    -- t.status_source is AP-8's own law (incident-engine.py sync_tool_status):
    -- 'manual' and legacy NULL are never overwritten by autopilot, so both
    -- stay excluded here exactly as before; 'autopilot' unavailable tools
    -- must now surface so a DOWN provider's state/open_incidents are
    -- visible instead of the provider silently vanishing from the dashboard
    -- (L1/L2: sort by open_incidents desc, SEV1/SEV2 on top). 'seed' is left
    -- excluded (conservative): no code path writes it on an unavailable row
    -- today, so there is no live case to prove it should bypass this filter.
    WHERE (t.status != 'unavailable' OR t.status_source = 'autopilot')
    GROUP BY t.provider, ps.state, ps.risk, ps.reliability_score, ps.reliability_calculated_at, ps.probe_interval_s, ps.last_probe_at, inc.open_incidents
    ORDER BY t.provider
  `);

  // Read health and limits from Redis
  let redis: Awaited<ReturnType<typeof ensureRedisConnected>> | null = null;
  try {
    redis = await ensureRedisConnected();
  } catch {
    // Redis unavailable
  }

  const providers: ProviderDashboardEntry[] = [];
  let totalTools = 0;
  let totalCalls = 0;

  for (const row of providerStats) {
    const providerName = row.provider;
    const cfg = limitsConfig[providerName];
    const displayName = cfg?.display_name || providerName;
    const toolCount = Number(row.tool_count);
    const calls24h = Number(row.calls_24h);
    const callsToday = Number(row.calls_today);
    const callsThisMonth = Number(row.calls_this_month);
    const callsTotal = Number(row.calls_total);
    const avgLatency = row.avg_latency_ms;

    totalTools += toolCount;
    totalCalls += calls24h;

    // AP-9 (L1): probe_age_s derived from last_probe_at — null (never
    // probed) stays null, never coerced to Infinity/0.
    const probeAgeS = row.last_probe_at
      ? Math.max(0, Math.floor((Date.now() - row.last_probe_at.getTime()) / 1000))
      : null;

    // T-0586: PG provider_status.state is the health; Redis only colours latency.
    let redisHealth: { status?: string; latency_ms?: string; last_check?: string } | null = null;
    if (redis) {
      try {
        const healthData = await redis.hgetall(`provider:health:${providerName}`);
        if (healthData && healthData.status) redisHealth = healthData;
      } catch {
        // skip
      }
    }
    const health = deriveHealth(row.provider_state, probeAgeS, redisHealth);

    // Limits: the window count comes from the ledger (the same window provider-limit-alerts
    // uses); Redis is read only for providers whose balance API reports the real remainder.
    const windowUsed = {
      hourly: Number(row.win_hour ?? 0),
      daily: Number(row.win_day ?? 0),
      monthly: Number(row.win_month ?? 0),
      lifetime: Number(row.win_total ?? 0),
    };
    let limits: ProviderLimits | null = null;
    if (redis && cfg?.balance_api) {
      try {
        const limitsData = await redis.hgetall(`provider:limits:${providerName}`);
        if (limitsData && limitsData.type) {
          const freeLimit = parseInt(limitsData.free_limit || '0', 10);
          const pct = parseInt(limitsData.pct_remaining || '100', 10);
          limits = {
            type: limitsData.type,
            free_limit: freeLimit,
            used: parseInt(limitsData.used || '0', 10),
            remaining: parseInt(limitsData.remaining || '0', 10),
            pct_remaining: pct,
            window: limitWindow(cfg),
            status: freeLimit > 0 ? computeLimitStatus(pct) : 'paid',
          };
        }
      } catch {
        // fall through to the ledger
      }
    }
    if (!limits) limits = buildDefaultLimits(providerName, windowUsed);

    // Fetch real balance for paid providers (cached in Redis 5min)
    let balance: ProviderBalance | null = null;
    if (cfg?.paid_balance) {
      balance = await fetchProviderBalance(providerName, redis);
    }

    providers.push({
      provider: providerName,
      display_name: displayName,
      health,
      limits,
      balance,
      usage: {
        calls_today: callsToday,
        calls_this_month: callsThisMonth,
        calls_total: callsTotal,
      },
      calls_24h: calls24h,
      avg_latency_ms: avgLatency,
      tool_count: toolCount,
      state: row.provider_state,
      risk: row.provider_risk,
      reliability_score: effectiveReliability(row, probeAgeS, health),
      probe_age_s: probeAgeS,
      open_incidents: Number(row.open_incidents),
    });
  }

  // Read x402 health from Redis (written by x402-health.job.ts hourly)
  let paymentSystem: PaymentSystemStatus = {
    mode_a: {
      status: 'unknown',
      paid: null,
      refunded: null,
      stuck: null,
      window_minutes: null,
      last_check: null,
      description: 'Pre-funded balance (PG escrow)',
    },
    mpp_health: null,
    mode_b: {
      status: 'unknown',
      latency_ms: null,
      facilitator: '',
      network: '',
      testnet: false,
      last_check: null,
    },
    operator_wallet: null,
    local_settle_health: null,
  };
  if (redis) {
    try {
      const x402Data = await redis.hgetall('x402:health');
      if (x402Data && x402Data.status) {
        paymentSystem.mode_b = {
          status: x402Data.status as PaymentSystemStatus['mode_b']['status'],
          latency_ms: x402Data.latency_ms ? parseInt(x402Data.latency_ms, 10) : null,
          facilitator: x402Data.facilitator_url || '',
          network: x402Data.network || '',
          testnet: x402Data.testnet === 'true',
          last_check: x402Data.last_check || null,
        };
      }
    } catch {
      // non-fatal
    }

    // T-0372: Mode A (PG escrow) measured by x402-health.job.ts runModeAHealthCheck.
    try {
      const a = await redis.hgetall('payment:mode_a');
      if (a && a.last_check) {
        paymentSystem.mode_a = {
          status: a.status as PaymentSystemStatus['mode_a']['status'],
          paid: parseInt(a.paid || '0', 10),
          refunded: parseInt(a.refunded || '0', 10),
          stuck: parseInt(a.stuck || '0', 10),
          window_minutes: parseInt(a.window_minutes || '0', 10),
          last_check: a.last_check,
          description: 'Pre-funded balance (PG escrow)',
        };
      }
    } catch {
      // non-fatal
    }

    // T-0372: MPP rail RPC probe, written by runMppHealthCheck.
    try {
      const m = await redis.hgetall('mpp:health');
      if (m && m.last_check) {
        paymentSystem.mpp_health = {
          status: m.status as NonNullable<PaymentSystemStatus['mpp_health']>['status'],
          latency_ms: m.latency_ms ? parseInt(m.latency_ms, 10) : null,
          rpc_url: m.rpc_url || '',
          network: m.network || '',
          testnet: m.testnet === 'true',
          last_check: m.last_check,
        };
      }
    } catch {
      // non-fatal
    }

    // T-0177: operator gas wallet balance, written by
    // x402-health.job.ts's hourly runOperatorBalanceProbe (already existed —
    // just wasn't surfaced anywhere Telegram-independent before this).
    try {
      const operatorData = await redis.hgetall('x402:operator');
      if (operatorData && operatorData.address) {
        const below = operatorData.below_threshold === 'true';
        const minEth = parseFloat(operatorData.min_balance_eth || '0');
        const tierRaw = operatorData.tier;
        paymentSystem.operator_wallet = {
          address: operatorData.address,
          balance_eth: parseFloat(operatorData.balance_eth || '0'),
          min_balance_eth: minEth,
          warn_balance_eth: parseFloat(operatorData.warn_balance_eth || String(3 * minEth)),
          tier:
            tierRaw === 'green' || tierRaw === 'orange' || tierRaw === 'red'
              ? tierRaw
              : below
                ? 'red'
                : 'green',
          below_threshold: below,
          last_check: operatorData.last_check || '',
        };
      }
    } catch {
      // non-fatal
    }

    // T-0177: recent x402 on-chain settle outcome. Computed once an hour by
    // x402-health.job.ts (execution_ledger.x402_onchain_settled aggregate)
    // and read from Redis here, NOT queried live — this dashboard's provider
    // loop is already pinned to exactly one PG round trip per request
    // (see tests/unit/dashboard-autopilot-status.test.ts), so a payment-health
    // read belongs in the same Redis-cache pattern as x402:health/x402:operator
    // above, not a second query on every /dashboard hit.
    try {
      const settleData = await redis.hgetall('x402:local_settle');
      if (settleData && settleData.last_check) {
        paymentSystem.local_settle_health = {
          successes: parseInt(settleData.successes || '0', 10),
          failures: parseInt(settleData.failures || '0', 10),
          window_minutes: parseInt(settleData.window_minutes || '0', 10),
          status: settleData.status as LocalSettleHealth['status'],
        };
      }
    } catch {
      // non-fatal
    }
  }

  const providersTracked = providers.length;
  const zeroToolRows = providers.filter((p) => p.tool_count === 0);
  const providersDown = zeroToolRows.filter((p) => p.health.measured).length;
  const providersUnmeasured = providers.filter((p) => !p.health.measured).length;

  const response: DashboardResponse = {
    generated_at: new Date().toISOString(),
    providers,
    totals: {
      providers: providersTracked - zeroToolRows.length,
      providers_tracked: providersTracked,
      providers_down: providersDown,
      providers_unmeasured: providersUnmeasured,
      tools: totalTools,
      calls_24h: totalCalls,
    },
    payment_system: paymentSystem,
    moderation: {
      last_llm_review_at: providerStats[0]?.last_llm_review_at
        ? new Date(providerStats[0].last_llm_review_at).toISOString()
        : null,
    },
    system_incidents: parseSystemIncidents(providerStats[0]?.system_incidents),
  };

  return response;
}

// T-0330/T-0360/T-0586: a stored reliability_score is reported only when health is known and not stale, and both the daily calc and
// a probe exist and the probe is fresh (<= 2x probe_interval_s). Otherwise null.
function effectiveReliability(
  row: {
    reliability_score: number | null;
    reliability_calculated_at: Date | null;
    probe_interval_s: number | null;
  },
  probeAgeS: number | null,
  health: { status: string },
): number | null {
  if (health.status === 'unknown' || health.status === 'stale') return null;
  if (row.reliability_score === null || row.reliability_score === undefined) return null;
  if (!row.reliability_calculated_at || probeAgeS === null) return null;
  if (!row.probe_interval_s || probeAgeS > 2 * row.probe_interval_s) return null;
  return row.reliability_score;
}

function parseSystemIncidents(raw: unknown): SystemIncident[] {
  let v = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  return Array.isArray(v) ? (v as SystemIncident[]) : [];
}

const STATE_COLOUR: Record<string, 'green' | 'orange' | 'red'> = {
  HEALTHY: 'green',
  DEGRADED: 'orange',
  DOWN: 'red',
};

// T-0586: one health source. The PG state decides; a green older than HEALTH_STALE_AFTER_S is
// 'stale'; a provider with no probe is unmeasured (status unknown). Redis disagreement is flagged.
function deriveHealth(
  state: string | null,
  probeAgeS: number | null,
  redisHealth: { status?: string; latency_ms?: string; last_check?: string } | null,
): ProviderHealth {
  const measured = probeAgeS !== null;
  const pgColour = state ? (STATE_COLOUR[state] ?? null) : null;
  const rs = redisHealth?.status;
  const latencyStatus = rs === 'green' || rs === 'orange' || rs === 'red' ? rs : null;
  let status: ProviderHealth['status'] = 'unknown';
  if (measured && pgColour) {
    status =
      pgColour === 'green' && (probeAgeS as number) > HEALTH_STALE_AFTER_S ? 'stale' : pgColour;
  }
  return {
    status,
    latency_ms: redisHealth?.latency_ms ? parseInt(redisHealth.latency_ms, 10) : null,
    last_check: redisHealth?.last_check || null,
    measured,
    latency_status: latencyStatus,
    conflict: measured && pgColour !== null && latencyStatus !== null && latencyStatus !== pgColour,
  };
}

function limitWindow(cfg: { limit_type: string; reset_period: string }): LimitWindow {
  const t =
    cfg.limit_type === 'credits' || cfg.limit_type === 'trial' ? cfg.reset_period : cfg.limit_type;
  if (t === 'hourly' || t === 'daily' || t === 'monthly') return t;
  return 'lifetime';
}

function buildDefaultLimits(
  providerName: string,
  used: Record<LimitWindow, number>,
): ProviderLimits {
  const cfg = limitsConfig[providerName];
  // T-0330/T-0586: unlimited has nothing to measure — no used, no remaining, never a colour.
  if (!cfg || cfg.limit_type === 'unlimited') {
    return {
      type: 'unlimited',
      free_limit: 0,
      used: null,
      remaining: null,
      pct_remaining: null,
      window: null,
      status: 'n/a',
    };
  }

  const window = limitWindow(cfg);

  // Paid providers with no free tier
  if (cfg.paid_balance && cfg.free_limit === 0) {
    return {
      type: cfg.limit_type,
      free_limit: 0,
      used: used[window],
      remaining: 0,
      pct_remaining: 0,
      window,
      status: 'paid',
    };
  }

  const freeLimit = cfg.free_limit;
  const inWindow = used[window];
  const remaining = Math.max(0, freeLimit - inWindow);
  const pctRemaining = freeLimit > 0 ? Math.round((remaining / freeLimit) * 100) : 100;

  return {
    type: cfg.limit_type,
    free_limit: freeLimit,
    used: inWindow,
    remaining,
    pct_remaining: pctRemaining,
    window,
    status: computeLimitStatus(pctRemaining),
  };
}

function computeLimitStatus(pctRemaining: number): ProviderLimits['status'] {
  if (pctRemaining <= LIMIT_RED_PCT) return 'red';
  if (pctRemaining < 25) return 'yellow';
  if (pctRemaining < 50) return 'orange';
  return 'green';
}

// ---------------------------------------------------------------------------
// Real-time balance fetching for paid providers
// ---------------------------------------------------------------------------

const BALANCE_CACHE_TTL = 300; // 5 minutes

type RedisClient = Awaited<ReturnType<typeof ensureRedisConnected>>;

async function fetchProviderBalance(
  providerName: string,
  redis: RedisClient | null,
): Promise<ProviderBalance | null> {
  const cacheKey = `provider:balance:${providerName}`;

  // Check Redis cache first
  if (redis) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {
      /* non-fatal */
    }
  }

  // Fetch real balance from upstream
  let balance: ProviderBalance | null = null;
  try {
    balance = await fetchBalanceUpstream(providerName);
  } catch {
    /* non-fatal — return null */
  }

  // Cache result
  if (balance && redis) {
    try {
      await redis.set(cacheKey, JSON.stringify(balance), 'EX', BALANCE_CACHE_TTL);
    } catch {
      /* non-fatal */
    }
  }

  return balance;
}

async function fetchBalanceUpstream(providerName: string): Promise<ProviderBalance | null> {
  const cfg = limitsConfig[providerName as keyof typeof limitsConfig] as
    Record<string, unknown> | undefined;
  if (!cfg) return null;

  switch (providerName) {
    case 'namesilo': {
      const key = process.env.PROVIDER_KEY_NAMESILO;
      if (!key) return null;
      const res = await fetch(
        `https://www.namesilo.com/api/getAccountBalance?version=1&type=json&key=${key}`,
        { signal: AbortSignal.timeout(5000) },
      );
      const data = (await res.json()) as { reply: { balance: string } };
      return {
        balance_usd: parseFloat(data.reply.balance),
        currency: 'USD',
        last_check: new Date().toISOString(),
      };
    }
    case 'zerobounce': {
      const key = process.env.PROVIDER_KEY_ZEROBOUNCE;
      if (!key) return null;
      const res = await fetch(`https://api.zerobounce.net/v2/getcredits?api_key=${key}`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = (await res.json()) as { Credits: string };
      return {
        balance_usd: parseInt(data.Credits, 10),
        currency: 'credits',
        last_check: new Date().toISOString(),
      };
    }
    default:
      return null;
  }
}
