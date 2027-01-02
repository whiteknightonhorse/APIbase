import https from 'https';
import Redis from 'ioredis';
import { PrismaClient } from '@prisma/client';
import { logger } from '../config/logger';
import { QUOTA_EXHAUSTED_REASON } from '../pipeline/stages/tool-status.stage';
import { substituteEnvPlaceholders } from '../config/url-keys';
import providerLimitsConfig from '../config/provider-limits.json';
import { providerHttpsAgent, type ProviderTlsConfig } from '../utils/provider-tls';
import {
  FAIL_THRESHOLD_DEGRADED,
  FAIL_THRESHOLD_DOWN,
  RECOVERY_STREAK_TO_HEALTHY,
  INTERVAL_HEALTHY_S,
  INTERVAL_HEALTHY_JITTER_PCT,
  INTERVAL_SUSPICIOUS_S,
  INTERVAL_DEGRADED_S,
  INTERVAL_RECOVERING_S,
  INTERVAL_DOWN_START_S,
  INTERVAL_DOWN_CAP_S,
  INTERVAL_DETERMINISTIC_PAUSE_S,
  PROBE_K,
  PROBE_BUDGET_PAID_PER_DAY,
  PROBE_BUDGET_CHEAP_PER_DAY,
  PROBE_BUDGET_FREE_PER_DAY,
  PROBE_BUDGET_KEY_TTL_S,
  ASAP_SCAN_COUNT,
  ASAP_SCAN_MAX_RESULTS,
} from '../config/autopilot';

/**
 * Provider Health Check Job — v2 (AP-3, 2026-09-03).
 *
 * Was: round-robin, 1 provider per run. Fable measured the real number the
 * old docstring here got wrong by 12x: 386 providers / (1 every 2 min) =
 * 12.9h for a full rotation, not the "~66 min" the comment used to claim.
 * Also: HEAD-only probing tests reachability, not authorization — an expired
 * key looks green until a paying client finds it.
 *
 * Now: a priority queue by `provider_status.next_probe_at` (K=5 most overdue
 * per tick, see PROBE_K) plus any provider flagged `probe:asap:{provider}`
 * by BaseAdapter (AP-2) on a live ProviderError — worst case full-rotation
 * time drops from 12.9h to ~2.6h (386 / (5 × 30/hour)), and passive traffic
 * (see tool-quality.job.ts's passive step, G1) skips most of that entirely.
 * See ~/AUTOPILOT-DESIGN-2026-09-03.md section G2 for the full design this
 * implements: adaptive intervals + jitter, exponential DOWN backoff,
 * deterministic-failure classes that bypass the counters, and a probe budget
 * in the same line as the call it gates (SKIPPED_BUDGET is a row, not silence).
 *
 * durable state: provider_status + probe_log (Postgres, AP-1 migration 0009).
 * Redis provider:health:{p} and provider:limits:{p} writes are PRESERVED
 * (existing dashboard consumer) alongside the new durable writes, per G2's
 * "keep the skeleton and the Redis records".
 *
 * G3.4 emergency mode (AP-5 review fix, Fable ruling-1 on
 * 814-autopilot-limits-burnrate): before a `cost_class=paid` probe runs,
 * `probeOne` reads `provider_status.risk` (written hourly by
 * `scripts/provider-limit-alerts.py`) and, at CRITICAL/EXHAUSTED, suppresses
 * it entirely — a free HEAD achievability check runs in its place, and the
 * suppression itself is a real `probe_log` row (`kind='suppressed'`), not a
 * claim made by the script that wrote the risk value. See
 * `currentEmergencyRisk`/`recordEmergencySuppressed` below.
 */

const HEALTH_CHECK_TIMEOUT_MS = 5000;
// T-07/A6 (2026-09-05, Fable ruling-1): a HEAD that times out, network-errors,
// or answers 405/501 is genuinely ambiguous between "down" and "doesn't like
// HEAD" — one same-tick GET retry at this longer timeout settles it before
// the state machine ever sees the HEAD failure. Measured live: autodev's GET
// answered in ~0.1s against a HEAD that took ~8.4s (over the 5s ceiling);
// gdelt and semanticscholar are similarly alive-but-slow. AP-3's own
// principle applies here too — a slow-but-answering probe is OK with a
// larger latencyMs, not a state change; a genuinely unreachable host still
// times out at this longer ceiling too, so nothing here waits unbounded.
const HEALTH_CHECK_GET_TIMEOUT_MS = 12000;
// E5's provider-limits.json `probe.timeout_ms` may raise ONE provider's
// initial-probe timeout above the 5s default (gdelt/semanticscholar below),
// but never past this ceiling — an unbounded per-provider override would
// turn one slow provider into a tick that never finishes.
// INC-b0353f: uk-ea-flood-monitoring requires 25s (HEAD/GET can take 20+s due to
// slow TLS handshake). Measured latency: up to 21.8s for HEAD, 15-20s for GET.
const MAX_PROBE_TIMEOUT_MS = 25000;
const REDIS_HEALTH_TTL = 7200; // 2 hours
const REDIS_LIMITS_TTL = 7200;

interface ProbeConfig {
  url?: string;
  auth_env?: string;
  /** how `auth_env`'s value is sent (AP-3 review fix, Fable — minor #2: the
   *  auth probe only knew `Authorization: Bearer`, which silently isn't
   *  usable for an `x-api-key`-style provider). Unset/omitted keeps the
   *  default `Authorization: Bearer <key>`; set to any other header name
   *  (e.g. `x-api-key`) to send the key verbatim under that header instead,
   *  no `Bearer` prefix. */
  auth_header?: string;
  /** when true and `process.env[auth_env]` is empty, probeOne runs the keyless
   *  achievability probe (probeHead on health_url) instead of probeAuth. Default
   *  false: a configured auth_env with an empty key is a misconfiguration and
   *  must still surface. */
  auth_optional?: boolean;
  /** also honoured on the achievability path (T-0489b); set only from a measured `curl -sI` status of the health_url */
  expect_status?: number[];
  cost_class?: 'free' | 'cheap' | 'paid';
  /** overrides the cost_class default cap (budgetMaxForCostClass) — see
   *  checkAndConsumeBudget's caller in probeOne. */
  max_per_day?: number;
  /** T-07/A6: overrides probeHead's default HEAD-first behavior for a
   *  provider whose HEAD is not the problem being probed for (e.g. HEAD
   *  returns 405 on an endpoint that only implements GET). Applies only to
   *  the achievability-only path (no auth_env) — probeAuth always uses GET
   *  regardless of this field. Do NOT set this for more than the handful of
   *  providers actually measured to need it — most providers are fine with the
   *  default HEAD + same-tick GET fallback.
   *  LAW (PROBES-1201 ruling-1): at most 50 entries carry a probe block that
   *  sends no key (no auth_env and no ${VAR} placeholder in health_url); a
   *  key-checking probe block is not counted, because every keyed provider is
   *  meant to have one. */
  method?: 'HEAD' | 'GET';
  /** T-07/A6: overrides HEALTH_CHECK_TIMEOUT_MS for this provider's initial
   *  probe (HEAD or GET, whichever `method` above resolves to), capped at
   *  MAX_PROBE_TIMEOUT_MS. For a provider that's genuinely just slow (not
   *  down, not a method mismatch) rather than one needing the GET-retry
   *  path. */
  timeout_ms?: number;
  /** PROBES-1201: when true the probe is sent as configured, but a verdict other
   *  than OK that comes only from expect_status or from the 401/403 rule is not
   *  applied; the state machine gets classifyHeadResult(outcome) with no
   *  expect_status, and probe_log.detail records the verdict that enforcement
   *  would have given. Removed by a card once the status with the live key is
   *  measured. */
  observe?: boolean;
  /** INC-GUTENDEX-1227: name of a query parameter the achievability probe appends
   *  with a value that is new on every request, so a CDN or proxy cache cannot
   *  answer for the origin. Set only for a provider measured to answer its
   *  health_url from a cache. Not applied by probeAuth. */
  cache_bust?: string;
  /** set only where the source's own rules require a contact in the User-Agent */
  user_agent?: string;
  /** set only where the adapter retries a 5xx the same way */
  attempts?: number;
}

/**
 * T-0129: machine-readable sibling to the prose `limit_proof` fact "API key
 * expires every N days" — a fact needs a place a MACHINE reads, not just a
 * string a human has to notice. Keyed by the exact env var name (an entry
 * can bundle several keys, e.g. 'health' holds both PROVIDER_KEY_USDA and
 * PROVIDER_KEY_OPENFDA) so "which key" is never ambiguous.
 */
interface KeyExpiryFact {
  /** ISO date (YYYY-MM-DD) this credential expires, or the literal string
   *  "unknown" — never fabricated. "unknown" and a real date are two
   *  different facts and must never collapse into the same blank/absent
   *  field (T-0129). */
  date: string;
  /** Where `date` came from. "unknown" iff `date` is "unknown". */
  source: 'provider_email' | 'api_response' | 'operator_announcement' | 'docs' | 'unknown';
}

/**
 * T-0152a (ruling-1 on 0152-gdelt-deprecation-assess-and-plan, Answer 1):
 * "removed from the catalog, code stays" needs a lock on the probe scheduler too —
 * without this, a provider whose key is present in `provider-limits.json`
 * keeps getting probed by AP-3 forever, which keeps writing DEGRADED/DOWN
 * `provider_status` rows, which keeps re-opening incidents (see
 * incident-engine.py's `detect_from_provider_status()` skip for the other
 * half). This field is provider-level, not probe-level — a retired provider
 * has no probe at all, so it lives beside `probe: ProbeConfig`, not inside
 * it. Optional and additive only: no existing provider-limits.json entry's
 * other fields change shape because this field exists.
 */
interface RetiredFact {
  /** ISO date (YYYY-MM-DD) the operator decided to retire this provider. */
  since: string;
  /** taskloop task id that applied the retirement, e.g. "T-0152b". */
  task: string;
  reason: string;
}

interface ProviderLimitEntry {
  display_name: string;
  health_url: string;
  limit_type: string;
  free_limit: number;
  reset_period: string;
  paid_balance?: boolean;
  balance_api?: boolean;
  docs_url?: string;
  limit_proof?: string;
  probe?: ProbeConfig;
  key_expiry?: Record<string, KeyExpiryFact>;
  retired?: RetiredFact;
  /**
   * T-0480: per-provider TLS settings, consumed by providerHttpsAgent()
   * (src/utils/provider-tls.ts) for both adapter calls and health probes.
   * Only `max_version` is supported (T-9642: ECDC breaks on TLS 1.3); an
   * unknown key fails closed. No CA/trust overrides: a server that omits its
   * intermediate is re-measured and handled by a new task, not pinned here.
   */
  tls?: ProviderTlsConfig;
  /** PROBES-1201 ruling-2: why this keyed provider has no key-sending probe. Its
   *  dead key shows only through the passive error rate. */
  key_probe_exempt?: string;
}

const limitsConfig = providerLimitsConfig as Record<string, ProviderLimitEntry>;
// T-0152a: retired providers are filtered out AT THIS SINGLE DEFINITION
// POINT rather than in each of ensureSeeded()/the queue `findMany` below —
// both of those already only ever look at `providerNames`, so filtering
// here covers both without duplicating the `.retired` check. The asap path
// (`scanAsapFlags`) is the one consumer that does NOT go through
// `providerNames` (it reads Redis flags directly, which can be set before a
// provider is retired) — see its own retired-skip in `run()` below.
const providerNames = Object.keys(limitsConfig)
  .filter((p) => !limitsConfig[p].retired)
  .sort();

let prisma: PrismaClient | null = null;
function getPrisma(): PrismaClient {
  if (!prisma) {
    prisma = new PrismaClient();
  }
  return prisma;
}

// ---------------------------------------------------------------------------
// Pure decision logic — exported for unit tests (F1 transitions, budget cap,
// "one 500 doesn't sink you"). No I/O in this section.
// ---------------------------------------------------------------------------

export type ProbeResult = 'OK' | 'FAIL_TRANSIENT' | 'FAIL_DETERMINISTIC';
export type ProbeKind = 'head' | 'get' | 'auth' | 'usage_api' | 'passive' | 'suppressed';

export type ProbeOutcome =
  | { kind: 'timeout' }
  | { kind: 'network_error'; cause?: string }
  | { kind: 'status'; status: number };

const STATE_RANK: Record<string, number> = { UNKNOWN: 0, HEALTHY: 0, DEGRADED: 1, DOWN: 2 };

/**
 * Achievability-only classification (no configured auth): HEAD 2xx/3xx/4xx —
 * INCLUDING 401/403/404/405 — all mean "reachable", honestly labelled
 * kind='head' rather than passed off as proof the provider actually works
 * (G2: "we do not pass reachability off as working order"). Only a genuine
 * transport failure or 5xx counts against the provider.
 *
 * T-0141 (Fable ruling-1, Answer 4): 429 is carved out of that 4xx-is-OK
 * bucket. 401/403/404/405 are STATIC facts about our request (wrong
 * credential/path/method) — the host answered the question and would answer
 * the same way again right now. 429 is a DYNAMIC fact about the provider's
 * health this instant ("alive, but refusing to serve") — exactly what a
 * paying caller experiences as an outage. Measured on gdelt: 16/18 probes
 * this job used to call OK were literally HTTP 429 (probe_log, 48h), while
 * true content success was 2/31. Folding 429 into FAIL_TRANSIENT lets the F1
 * state machine see the real failure rate instead of scoring it HEALTHY.
 *
 * T-1294: 410 Gone is also out of the "reachable" list (FAIL_DETERMINISTIC unless
 * expect_status names it): the resource is removed for good, so no tool on it works.
 *
 * T-0489b: an optional `expectStatus` (probe.expect_status) makes any other
 * non-transient status a static FAIL_DETERMINISTIC. thesportsdb: 10/10 head
 * probes were HTTP 403 (dead key) yet recorded OK while all 4 tools failed.
 */
export function classifyHeadResult(outcome: ProbeOutcome, expectStatus?: number[]): ProbeResult {
  if (outcome.kind === 'timeout' || outcome.kind === 'network_error') return 'FAIL_TRANSIENT';
  if (outcome.status === 429) return 'FAIL_TRANSIENT';
  if (outcome.status >= 500) return 'FAIL_TRANSIENT';
  if (outcome.status === 410 && !expectStatus?.includes(410)) return 'FAIL_DETERMINISTIC';
  if (expectStatus && !expectStatus.includes(outcome.status)) return 'FAIL_DETERMINISTIC';
  return 'OK';
}

/** T-0489b: state_reason for the expect_status mismatch branch, or `410 Gone`
 *  without expect_status; undefined otherwise. */
function expectDetail(
  result: ProbeResult,
  outcome: ProbeOutcome,
  expectStatus?: number[],
): string | undefined {
  if (result !== 'FAIL_DETERMINISTIC' || outcome.kind !== 'status') return undefined;
  if (!expectStatus) return outcome.status === 410 ? '410 Gone' : undefined;
  return `${outcome.status} not in expect_status [${expectStatus.join(',')}]`;
}

/**
 * T-07/A6: is a HEAD outcome ambiguous enough to deserve one same-tick GET
 * retry before being trusted? Timeout/network_error and 405/501 all mean
 * "this attempt didn't answer the question", not "the provider is down" —
 * 405 in particular is a server saying "I don't do HEAD", not "I'm dead"
 * (measured live: sdwis/ine-portugal/epa all 405 on HEAD, 200 on GET). A
 * plain 5xx is deliberately EXCLUDED here — that's an answer (the server IS
 * up, it returned an error), not unreachability, and classifyHeadResult
 * already scores it FAIL_TRANSIENT correctly on its own.
 */
export function shouldRetryWithGet(outcome: ProbeOutcome): boolean {
  if (outcome.kind === 'timeout' || outcome.kind === 'network_error') return true;
  return outcome.kind === 'status' && (outcome.status === 405 || outcome.status === 501);
}

/** T-07/A6: provider-limits.json `probe.timeout_ms` override, capped. */
function probeTimeoutMs(probeCfg: ProbeConfig | undefined): number {
  if (!probeCfg?.timeout_ms) return HEALTH_CHECK_TIMEOUT_MS;
  return Math.min(probeCfg.timeout_ms, MAX_PROBE_TIMEOUT_MS);
}

/** See ProbeConfig.attempts: 1 to 3, 1 when unset or invalid. */
export function probeAttempts(probeCfg?: ProbeConfig): number {
  const n: unknown = probeCfg?.attempts;
  if (typeof n !== 'number' || !(n >= 1)) return 1;
  return Math.min(Math.floor(n), 3);
}

/**
 * Auth-probe classification (GET with a real configured key): 401/403 is a
 * deterministic fact about OUR credential, not upstream flakiness — bypasses
 * the fail-streak counters entirely (F1). Anything else unexpected is folded
 * into FAIL_TRANSIENT rather than escalated to deterministic: telling a
 * genuine endpoint/schema drift apart from upstream noise needs adapter-level
 * knowledge this generic probe doesn't have — deliberately out of AP-3's
 * scope (see design G2, "auth-probe is introduced incrementally").
 */
export function classifyAuthResult(outcome: ProbeOutcome, expectStatus: number[]): ProbeResult {
  if (outcome.kind === 'timeout' || outcome.kind === 'network_error') return 'FAIL_TRANSIENT';
  if (outcome.status === 401 || outcome.status === 403) return 'FAIL_DETERMINISTIC';
  if (outcome.status >= 500) return 'FAIL_TRANSIENT';
  if (expectStatus.includes(outcome.status)) return 'OK';
  return 'FAIL_TRANSIENT';
}

/** PROBES-1201: see ProbeConfig.observe. `observed` is set only when the
 *  enforced verdict was withheld. */
export function applyObserve(
  enforced: ProbeResult,
  outcome: ProbeOutcome,
  observe: boolean | undefined,
): { result: ProbeResult; observed?: string } {
  if (observe !== true || enforced === 'OK') return { result: enforced };
  const base = classifyHeadResult(outcome);
  if (base !== 'OK' || outcome.kind !== 'status') return { result: base };
  return { result: 'OK', observed: `observe: ${outcome.status} would be ${enforced}` };
}

export type DashboardStatus = 'green' | 'orange' | 'red';

/**
 * AP-3 review fix (Fable, minor #1): v1's dashboard had three colors — this
 * job's rewrite collapsed it to two (green/red from `result` alone), losing
 * "slow" (>2s) and 405 (HEAD unsupported, service alive) as their own
 * `orange` state. "Slow" and "dead" are different worlds: any non-OK `result`
 * (FAIL_TRANSIENT or FAIL_DETERMINISTIC — a probe that didn't succeed) is
 * `red`; a successful probe that was merely slow, or got the 405 HEAD isn't
 * wired for, is `orange`; everything else `green`. This is presentation
 * only — it never feeds the F1 state machine, only the dashboard's Redis
 * cache (`provider:health:{p}`).
 */
export function classifyDashboardStatus(
  result: ProbeResult,
  httpStatus: number | undefined,
  latencyMs: number,
): DashboardStatus {
  if (result !== 'OK') return 'red';
  if (httpStatus === 405) return 'orange';
  if (latencyMs > 2000) return 'orange';
  return 'green';
}

export interface TransitionInput {
  oldState: string;
  oldFailures: number;
  oldIntervalS: number;
  result: ProbeResult;
  /** consecutive OK probes already seen while DEGRADED/DOWN, before this one
   *  (0 if not in a recovery attempt). Ephemeral — tracked in Redis, not a
   *  durable column; losing it on a Redis restart just costs one extra OK
   *  before recovery, never a wrong health verdict. */
  recoveryStreak: number;
}

export interface TransitionOutput {
  newState: string;
  newFailures: number;
  newIntervalS: number;
  newRecoveryStreak: number;
}

function jitteredHealthyInterval(): number {
  const span = INTERVAL_HEALTHY_S * INTERVAL_HEALTHY_JITTER_PCT;
  return Math.round(INTERVAL_HEALTHY_S + (Math.random() * 2 - 1) * span);
}

/**
 * F1 state machine, pure. See ~/AUTOPILOT-DESIGN-2026-09-03.md section F1 for
 * the diagram this is a direct translation of.
 */
export function computeTransition(
  input: TransitionInput,
  jitterFn: () => number = jitteredHealthyInterval,
): TransitionOutput {
  const { oldState, oldFailures, oldIntervalS, result, recoveryStreak } = input;

  if (result === 'FAIL_DETERMINISTIC') {
    // Counters don't participate — one deterministic fact is enough to
    // advance the bad path by one step (not reset to DEGRADED every time).
    const newState = oldState === 'DEGRADED' || oldState === 'DOWN' ? 'DOWN' : 'DEGRADED';
    return {
      newState,
      newFailures: oldFailures + 1,
      newIntervalS: INTERVAL_DETERMINISTIC_PAUSE_S,
      newRecoveryStreak: 0,
    };
  }

  if (result === 'FAIL_TRANSIENT') {
    const newFailures = oldFailures + 1;
    const candidate =
      newFailures >= FAIL_THRESHOLD_DOWN
        ? 'DOWN'
        : newFailures >= FAIL_THRESHOLD_DEGRADED
          ? 'DEGRADED'
          : oldState;
    // Never move BACKWARDS via the failure-count formula — e.g. a provider
    // already DOWN from a deterministic fail must stay DOWN even if its
    // (unrelated) transient-failure count is still below the DOWN threshold.
    const newState = STATE_RANK[candidate] >= STATE_RANK[oldState] ? candidate : oldState;

    let newIntervalS: number;
    if (newState === 'DOWN') {
      // Exponential backoff only while ALREADY down between probes; a fresh
      // entry into DOWN always starts at the 1h floor.
      newIntervalS =
        oldState === 'DOWN'
          ? Math.min(oldIntervalS * 2, INTERVAL_DOWN_CAP_S)
          : INTERVAL_DOWN_START_S;
    } else if (newState === 'DEGRADED') {
      newIntervalS = INTERVAL_DEGRADED_S;
    } else {
      // Still HEALTHY/UNKNOWN but "suspicious" (1 fail, below threshold) —
      // one bad measurement never sinks the state, but it does earn a
      // closer look sooner than the quiet 6h cadence.
      newIntervalS = INTERVAL_SUSPICIOUS_S;
    }

    return { newState, newFailures, newIntervalS, newRecoveryStreak: 0 };
  }

  // result === 'OK'
  if (oldState === 'DEGRADED' || oldState === 'DOWN') {
    const newRecoveryStreak = recoveryStreak + 1;
    if (newRecoveryStreak >= RECOVERY_STREAK_TO_HEALTHY) {
      return {
        newState: 'HEALTHY',
        newFailures: 0,
        newIntervalS: jitterFn(),
        newRecoveryStreak: 0,
      };
    }
    // First OK out of a bad state: "recovering" — stay put, but check again
    // soon instead of waiting out the DEGRADED/DOWN cadence.
    return {
      newState: oldState,
      newFailures: 0,
      newIntervalS: INTERVAL_RECOVERING_S,
      newRecoveryStreak,
    };
  }

  // oldState HEALTHY or UNKNOWN — clean OK (first-ever OK promotes UNKNOWN).
  return {
    newState: 'HEALTHY',
    newFailures: 0,
    newIntervalS: jitterFn(),
    newRecoveryStreak: 0,
  };
}

/**
 * Which providers get probed this tick: every asap-flagged provider
 * (out-of-turn, per G2), plus up to `k` more from the priority queue
 * (already ordered most-overdue-first), skipping anything already covered
 * by the asap set. Pure — no I/O, easy to hit every combination in tests.
 */
export function selectProbeTargets(
  asapProviders: string[],
  queueProviders: string[],
  k: number,
): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const p of asapProviders) {
    if (seen.has(p)) continue;
    seen.add(p);
    targets.push(p);
  }
  let fromQueue = 0;
  for (const p of queueProviders) {
    if (fromQueue >= k) break;
    if (seen.has(p)) continue;
    seen.add(p);
    targets.push(p);
    fromQueue++;
  }
  return targets;
}

export function budgetMaxForCostClass(costClass: 'free' | 'cheap' | 'paid'): number {
  if (costClass === 'paid') return PROBE_BUDGET_PAID_PER_DAY;
  if (costClass === 'cheap') return PROBE_BUDGET_CHEAP_PER_DAY;
  return PROBE_BUDGET_FREE_PER_DAY;
}

// ---------------------------------------------------------------------------
// I/O helpers
// ---------------------------------------------------------------------------

function isTimeoutError(err: unknown): boolean {
  return (
    err instanceof DOMException ||
    (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
  );
}

export async function fetchOutcome(
  url: string,
  method: 'HEAD' | 'GET',
  headers: Record<string, string>,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
  provider?: string,
): Promise<{ outcome: ProbeOutcome; latencyMs: number; httpStatus?: number }> {
  const start = performance.now();
  try {
    // T-9642: undici (Node's built-in fetch) doesn't honor maxVersion on https.Agent.
    // T-0480: a provider with a `tls` block (provider-limits.json) uses https.request directly.
    const agent = provider ? providerHttpsAgent(provider) : undefined;
    if (agent) {
      const parsedUrl = new URL(url);
      const options: https.RequestOptions = {
        method,
        headers,
        timeout: timeoutMs,
        agent,
      };

      return await new Promise((resolve) => {
        let resolved = false;
        const req = https.request(parsedUrl, options, (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
            if (data.length >= 1 && method === 'GET') {
              res.pause();
            }
          });
          res.on('end', () => {
            if (!resolved) {
              resolved = true;
              const latencyMs = Math.round(performance.now() - start);
              resolve({
                outcome: { kind: 'status', status: res.statusCode ?? 500 },
                latencyMs,
                httpStatus: res.statusCode,
              });
            }
          });
        });

        req.on('timeout', () => {
          if (!resolved) {
            resolved = true;
            req.destroy();
            const latencyMs = Math.round(performance.now() - start);
            resolve({
              outcome: { kind: 'timeout' },
              latencyMs,
            });
          }
        });

        req.on('error', (err) => {
          if (!resolved) {
            resolved = true;
            const latencyMs = Math.round(performance.now() - start);
            resolve({
              outcome: { kind: 'network_error', cause: networkCause(err) },
              latencyMs,
            });
          }
        });

        req.end();
      });
    }

    // Standard path for all other providers — use fetch as before
    const fetchOptions: RequestInit & { agent?: https.Agent } = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    const response = await fetch(url, fetchOptions);
    const latencyMs = Math.round(performance.now() - start);
    return {
      outcome: { kind: 'status', status: response.status },
      latencyMs,
      httpStatus: response.status,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    return {
      outcome: isTimeoutError(err)
        ? { kind: 'timeout' }
        : { kind: 'network_error', cause: networkCause(err) },
      latencyMs,
    };
  }
}

/**
 * T-0143: extract a diagnosable cause from a fetch() rejection that never
 * produced an HTTP response — undici's error `code` (ECONNRESET/ENOTFOUND/
 * ECONNREFUSED/CERT_HAS_EXPIRED/UND_ERR_*) when present, else the error
 * message, truncated. Without this, `probe_log.detail` stayed empty for
 * every network-level failure (nbi/sslchecker measured: 18 straight days).
 */
function networkCause(err: unknown): string | undefined {
  const cause = (err as { cause?: unknown })?.cause;
  const code = (cause as { code?: unknown })?.code;
  if (typeof code === 'string') return code;
  const msg =
    cause instanceof Error ? cause.message : err instanceof Error ? err.message : undefined;
  return msg ? msg.slice(0, 120) : undefined;
}

/**
 * T-0143: the one place `detail`/`stateReason` are derived for an active
 * probe outcome. `classifyHeadResult`/`classifyAuthResult` never see this —
 * it only explains a result already classified, never changes it.
 */
export function probeDetail(outcome: ProbeOutcome, timeoutMs: number): string | undefined {
  if (outcome.kind === 'timeout') return `timeout after ${timeoutMs}ms (no HTTP response)`;
  if (outcome.kind === 'network_error') {
    return `network_error: ${outcome.cause ?? 'unknown'} (no HTTP response)`;
  }
  if (outcome.kind === 'status' && outcome.status === 429) return '429 rate-limited';
  return undefined;
}

/** User-Agent of the achievability probe (probeHead); probeAuth does not use it. */
export function probeUserAgent(provider: string, probeCfg?: ProbeConfig): string {
  if (typeof probeCfg?.user_agent === 'string' && probeCfg.user_agent !== '') {
    return probeCfg.user_agent;
  }
  // T-9611: education (OpenAlex) rate-limits APIbase-HealthCheck/2.0 User-Agent; use
  // the adapter's own User-Agent to stay in the polite pool.
  if (provider === 'education') {
    return 'APIbase/1.0 (https://apibase.pro; mailto:contact@apibase.pro)';
  }
  return 'APIbase-HealthCheck/2.0';
}

/** See ProbeConfig.cache_bust. A `#fragment` stays at the end of the URL. */
export function withCacheBust(url: string, param: string | undefined, nonce: string): string {
  if (!param) return url;
  const hashAt = url.indexOf('#');
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : url.slice(hashAt);
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}${encodeURIComponent(param)}=${nonce}${fragment}`;
}

/**
 * G2 budget: `probe:budget:{provider}:{date}` INCR, gated against the
 * cost-class cap. A skipped probe is not left un-recorded — the caller
 * writes SKIPPED_BUDGET to probe_log either way (C0.5).
 */
export async function checkAndConsumeBudget(
  redis: Redis,
  provider: string,
  costClass: 'free' | 'cheap' | 'paid',
  maxOverride?: number,
): Promise<{ allowed: boolean; used: number; max: number }> {
  const max = maxOverride ?? budgetMaxForCostClass(costClass);
  const dateKey = new Date().toISOString().slice(0, 10); // UTC calendar day
  const key = `probe:budget:${provider}:${dateKey}`;
  const used = await redis.incr(key);
  if (used === 1) {
    await redis.expire(key, PROBE_BUDGET_KEY_TTL_S);
  }
  return { allowed: used <= max, used, max };
}

/**
 * SCAN (never KEYS — this runs against the shared production Redis every
 * 2 min) for outstanding `probe:asap:{provider}` flags written by
 * BaseAdapter (AP-2). Bounded both by SCAN COUNT hint and a hard result cap
 * so a flood can't turn one tick into an unbounded loop.
 */
async function scanAsapFlags(redis: Redis): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      'probe:asap:*',
      'COUNT',
      ASAP_SCAN_COUNT,
    );
    cursor = next;
    for (const k of keys) found.push(k.slice('probe:asap:'.length));
  } while (cursor !== '0' && found.length < ASAP_SCAN_MAX_RESULTS);
  return found;
}

interface RecordMeta {
  httpStatus?: number;
  latencyMs?: number;
  detail?: string;
  stateReason?: string;
}

/**
 * Read-transition-write for one probe result. Shared by the active probe
 * path here AND tool-quality.job.ts's passive step (G1) — both funnel
 * through the same F1 state machine so there is exactly one place that
 * decides what a result means, matching AP-2's "one place, all adapters"
 * pattern for signal capture.
 *
 * AP-3 review fix (Fable): `last_probe_result`/`next_probe_at` are written by
 * BOTH the active path (kind != 'passive') and the passive path (kind ===
 * 'passive') below — that is intentional and unchanged, they drive queue
 * scheduling for either signal. `deterministic_paused_until` is NOT one of
 * those shared fields: it is the durable "401, zero retries" pause anchor,
 * and only an active call may ever write it (set on a fresh
 * FAIL_DETERMINISTIC, cleared on any other active result). The passive path
 * leaves it alone unconditionally — see the `kind === 'passive'` branch
 * below — so real traffic volume can never shorten or erase a pause an
 * active auth probe just set, which is the exact defect this splits away
 * from `last_probe_result` rather than "fixing" with write ordering.
 */
export async function recordProbeResult(
  db: PrismaClient,
  redis: Redis,
  provider: string,
  kind: ProbeKind,
  result: ProbeResult,
  meta: RecordMeta = {},
): Promise<void> {
  const current = await db.providerStatus.upsert({
    where: { provider },
    update: {},
    create: {
      provider,
      state: 'UNKNOWN',
      state_since: new Date(),
      next_probe_at: new Date(),
      probe_interval_s: INTERVAL_SUSPICIOUS_S,
    },
  });

  const recoveryKey = `probe:recovery:${provider}`;
  const recoveryStreak =
    current.state === 'DEGRADED' || current.state === 'DOWN'
      ? Number((await redis.get(recoveryKey)) ?? '0')
      : 0;

  const t = computeTransition({
    oldState: current.state,
    oldFailures: current.consecutive_failures,
    oldIntervalS: current.probe_interval_s,
    result,
    recoveryStreak,
  });

  const now = new Date();

  // `undefined` here means "leave the column exactly as it is" (Prisma skips
  // undefined fields on update — see the fake-db test doubles doing the same
  // for `v !== undefined`). Passive calls never set OR clear the pause; only
  // an active call may do either, and it does one or the other every time it
  // runs (never both), so the anchor's value always traces back to the most
  // recent ACTIVE result alone, never to traffic volume.
  const deterministicPausedUntil: Date | null | undefined =
    kind === 'passive'
      ? undefined
      : result === 'FAIL_DETERMINISTIC'
        ? new Date(now.getTime() + t.newIntervalS * 1000)
        : null;

  await db.providerStatus.update({
    where: { provider },
    data: {
      state: t.newState,
      state_since: t.newState !== current.state ? now : undefined,
      state_reason: meta.stateReason,
      last_probe_at: now,
      last_probe_result: result,
      last_ok_at: result === 'OK' ? now : undefined,
      consecutive_failures: t.newFailures,
      last_latency_ms: meta.latencyMs,
      next_probe_at: new Date(now.getTime() + t.newIntervalS * 1000),
      probe_interval_s: t.newIntervalS,
      deterministic_paused_until: deterministicPausedUntil,
    },
  });

  if (t.newState === 'DEGRADED' || t.newState === 'DOWN') {
    if (t.newRecoveryStreak > 0) {
      await redis.setex(recoveryKey, 3600, String(t.newRecoveryStreak));
    } else {
      await redis.del(recoveryKey);
    }
  } else {
    await redis.del(recoveryKey);
  }

  await db.probeLog.create({
    data: {
      provider,
      kind,
      result,
      http_status: meta.httpStatus ?? null,
      latency_ms: meta.latencyMs ?? null,
      detail: meta.detail ?? null,
    },
  });

  // Preserve the pre-existing Redis cache for the current dashboard (G2:
  // "keep the skeleton and the Redis records") until the dashboard reads
  // provider_status directly (AP-9). Three colors, not two — see
  // classifyDashboardStatus (AP-3 review fix, Fable, minor #1).
  await redis.hmset(`provider:health:${provider}`, {
    status: classifyDashboardStatus(result, meta.httpStatus, meta.latencyMs ?? 0),
    latency_ms: String(meta.latencyMs ?? 0),
    last_check: now.toISOString(),
  });
  // Same 2x predicate as effectiveReliability in dashboard.service: one freshness window.
  await redis.expire(`provider:health:${provider}`, Math.max(REDIS_HEALTH_TTL, 2 * t.newIntervalS));
}

/** SKIPPED_BUDGET: probe_log gets the row, provider_status is left exactly
 *  as-is except next_probe_at, which is pushed out by the CURRENT stored
 *  interval — no state/failure-count change, since no measurement actually
 *  happened (C0.3: this must never look like a clean OK). */
async function recordSkippedBudget(
  db: PrismaClient,
  provider: string,
  budget: { used: number; max: number },
): Promise<void> {
  const current = await db.providerStatus.upsert({
    where: { provider },
    update: {},
    create: {
      provider,
      state: 'UNKNOWN',
      state_since: new Date(),
      next_probe_at: new Date(),
      probe_interval_s: INTERVAL_SUSPICIOUS_S,
    },
  });

  const now = new Date();
  await db.providerStatus.update({
    where: { provider },
    data: {
      last_probe_result: 'SKIPPED_BUDGET',
      next_probe_at: new Date(now.getTime() + current.probe_interval_s * 1000),
      updated_at: now,
    },
  });

  await db.probeLog.create({
    data: {
      provider,
      kind: 'suppressed',
      result: 'SKIPPED_BUDGET',
      detail: `budget ${budget.used}/${budget.max} spent`,
    },
  });

  logger.info(
    { job: 'provider-health', provider, ...budget },
    'Probe skipped — daily budget spent',
  );
}

/**
 * "401 — zero retries" (autopilot-wide boundary, see AP-2's knowledge entry
 * for the explicit requirement this satisfies): a provider paused by a prior
 * FAIL_DETERMINISTIC must stay paused even if `probe:asap:{provider}` fires
 * again in the meantime. The priority-queue path already can't reach a
 * paused provider (its next_probe_at is 24h out, so it never surfaces in
 * the top-K), but the asap path deliberately bypasses next_probe_at
 * ordering — this is the guard that keeps it from turning "there's an asap
 * flag" into "retry the deterministically-impossible call".
 *
 * AP-3 review fix (Fable): reads `deterministic_paused_until` ONLY — not
 * `last_probe_result`/`next_probe_at`, which tool-quality.job.ts's passive
 * step also writes every ~10 minutes for any provider with enough traffic.
 * Keying the pause on a field the passive path can overwrite meant a dead
 * key on a busy provider lost its 24h pause within one passive tick, and got
 * re-probed via the very asap flags this guard exists to stop (see
 * recordProbeResult's `deterministic_paused_until` handling: passive calls
 * never touch it, by construction).
 */
async function isDeterministicallyPaused(
  db: PrismaClient,
  provider: string,
  now: Date,
): Promise<boolean> {
  const row = await db.providerStatus.findUnique({ where: { provider } });
  if (!row) return false;
  return row.deterministic_paused_until != null && row.deterministic_paused_until > now;
}

/** The pause was respected — nothing was measured, so this is NOINFO, not a
 *  fresh probe result (C0.3: "ran and passed" must differ from "didn't run"
 *  in the data, and C0.5: even a suppressed asap request is a row). */
async function recordPauseRespected(db: PrismaClient, provider: string): Promise<void> {
  await db.probeLog.create({
    data: {
      provider,
      kind: 'suppressed',
      result: 'NOINFO',
      detail: 'asap/queue selection ignored — FAIL_DETERMINISTIC pause still active',
    },
  });
}

/**
 * G3.4 emergency mode (AP-5, `scripts/provider-limit-alerts.py`, hourly):
 * that script writes `provider_status.risk` — this is the read side Fable's
 * ruling-1 on 814-autopilot-limits-burnrate flagged as missing (the write
 * existed with nothing consuming it, and the alerts script was logging a
 * "paid probes suppressed" probe_log row that was false — nothing here was
 * actually reading `risk` yet). Returns the risk level iff it's CRITICAL or
 * EXHAUSTED (the two levels G3.4 names), else null — `risk` itself (not
 * `pct_remaining`/`burn_per_hour`) is the single source of truth here, same
 * as the alerts script's own classify_risk() rather than re-deriving it.
 */
async function currentEmergencyRisk(db: PrismaClient, provider: string): Promise<string | null> {
  const row = await db.providerStatus.findUnique({ where: { provider } });
  const risk = row?.risk;
  return risk === 'CRITICAL' || risk === 'EXHAUSTED' ? risk : null;
}

/**
 * G3.4: "cost_class=paid probes stop entirely (emergency mode:
 * passive only + free HEAD)". A real suppression — unlike
 * provider-limit-alerts.py's now-removed row, this one is written by the
 * code that actually skipped the call. `provider_status` itself is left
 * alone here (no state/failure-count change — nothing was measured); the
 * caller runs a free HEAD probe right after, and THAT probe's own
 * recordProbeResult call is what updates provider_status/next_probe_at.
 */
async function recordEmergencySuppressed(
  db: PrismaClient,
  provider: string,
  risk: string,
): Promise<void> {
  await db.probeLog.create({
    data: {
      provider,
      kind: 'suppressed',
      result: 'SKIPPED_BUDGET',
      detail: `emergency mode: cost_class=paid probe suppressed (risk=${risk}, G3.4) — falling back to free HEAD`,
    },
  });
  logger.info(
    { job: 'provider-health', provider, risk },
    'Paid probe suppressed — emergency polling mode (G3.4)',
  );
}

// ---------------------------------------------------------------------------
// Active probe execution
// ---------------------------------------------------------------------------

/**
 * UC-682: is this health-check URL BIS Statistics' SDMX endpoint?
 * Parses the URL and compares the exact hostname (or an exact `stats.bis.org`
 * subdomain) instead of a raw substring check, which a crafted health_url
 * like `https://evil.example/?x=stats.bis.org` could otherwise slip past.
 */
function isBisStatsHost(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === 'stats.bis.org' || hostname.endsWith('.stats.bis.org');
  } catch {
    return false;
  }
}

/** Appends the attempt note to probe_log.detail; an empty note changes nothing. */
function withSuffix(detail: string | undefined, suffix: string): string | undefined {
  return suffix ? `${detail ?? ''}${suffix}` : detail;
}

async function probeHead(
  db: PrismaClient,
  redis: Redis,
  provider: string,
  cfg: ProviderLimitEntry,
): Promise<void> {
  let healthUrl = cfg.health_url;
  // T-0400c: `${VAR}` placeholders keep keys out of the repo; the substituted
  // URL is never logged. The legacy TOKEN_FROM_ENV_<VAR> form is still honoured.
  healthUrl = substituteEnvPlaceholders(healthUrl, process.env);
  healthUrl = healthUrl.replace(
    /TOKEN_FROM_ENV_([A-Z0-9_]+)/g,
    (_match, varName: string) => process.env[varName] ?? '',
  );
  healthUrl = withCacheBust(healthUrl, cfg.probe?.cache_bust, Date.now().toString(36));

  // T-07/A6: a provider's `probe.method: "GET"` (provider-limits.json) skips
  // the HEAD attempt entirely — for a provider already proven to answer HEAD
  // with 405/a slow response and GET cleanly (sdwis/ine-portugal/epa/
  // autodev), there is no point spending a probe on the attempt known to
  // need the fallback every single time.
  const initialMethod: 'HEAD' | 'GET' = cfg.probe?.method === 'GET' ? 'GET' : 'HEAD';
  const timeoutMs = probeTimeoutMs(cfg.probe);

  // UC-682: BIS Statistics SDMX API requires specific Accept header (406 without it).
  // Include it in all probe headers for SDMX endpoints.
  const userAgent = probeUserAgent(provider, cfg.probe);
  const probeHeaders: Record<string, string> = { 'User-Agent': userAgent };
  if (provider === 'bis-stats' || isBisStatsHost(healthUrl)) {
    probeHeaders['Accept'] = 'application/vnd.sdmx.data+json;version=1.0.0';
  }

  const attempts = probeAttempts(cfg.probe);
  // Repeats one request while it ends with a 5xx or no HTTP response; waits 1 s, then 2 s.
  const repeat = async (
    first: Awaited<ReturnType<typeof fetchOutcome>>,
    method: 'HEAD' | 'GET',
    headers: Record<string, string>,
    limitMs: number,
  ) => {
    let last = first;
    let attempt = 1;
    while (attempt < attempts && (last.outcome.kind !== 'status' || last.outcome.status >= 500)) {
      const waitMs = 1000 * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      last = await fetchOutcome(healthUrl, method, headers, limitMs, provider);
      attempt++;
    }
    return { ...last, suffix: attempt > 1 ? ` (attempt ${attempt} of ${attempts})` : '' };
  };

  const initial = await fetchOutcome(healthUrl, initialMethod, probeHeaders, timeoutMs, provider);

  if (initialMethod === 'HEAD' && shouldRetryWithGet(initial.outcome)) {
    const getHeaders: Record<string, string> = {
      'User-Agent': userAgent,
      Range: 'bytes=0-0',
    };
    // UC-682: preserve SDMX Accept header in GET retry as well
    if (provider === 'bis-stats' || isBisStatsHost(healthUrl)) {
      getHeaders['Accept'] = 'application/vnd.sdmx.data+json;version=1.0.0';
    }
    const getTimeoutMs = cfg.probe?.timeout_ms
      ? probeTimeoutMs(cfg.probe)
      : HEALTH_CHECK_GET_TIMEOUT_MS;
    const getFirst = await fetchOutcome(healthUrl, 'GET', getHeaders, getTimeoutMs, provider);
    const getResult = await repeat(getFirst, 'GET', getHeaders, getTimeoutMs);
    const expectStatus = cfg.probe?.expect_status;
    // T-1294: this GET sends `Range`, so 206 is the success answer to our own request.
    const result = classifyHeadResult(
      getResult.outcome,
      expectStatus?.includes(200) ? [...expectStatus, 206] : expectStatus,
    );
    const detail =
      expectDetail(result, getResult.outcome, expectStatus) ??
      probeDetail(getResult.outcome, getTimeoutMs);
    const o = applyObserve(result, getResult.outcome, cfg.probe?.observe);
    await recordProbeResult(db, redis, provider, 'get', o.result, {
      httpStatus: getResult.httpStatus,
      latencyMs: getResult.latencyMs,
      detail: withSuffix(o.observed ?? detail, getResult.suffix),
      stateReason: o.observed ? undefined : detail,
    });
    return;
  }

  const decided = await repeat(initial, initialMethod, probeHeaders, timeoutMs);
  const expectStatus = cfg.probe?.expect_status;
  const result = classifyHeadResult(decided.outcome, expectStatus);
  // T-0141: surface the 429 fact in probe_log.detail / provider_status.state_reason
  // rather than a bare FAIL_TRANSIENT — incident-engine's RATE_LIMITED routing
  // (detect_from_provider_status) reads the recent probe_log http_status column
  // directly, but state_reason is what a human sees on the incident/dashboard.
  // T-0143: same treatment for outcomes that never got an HTTP status at all.
  const detail =
    expectDetail(result, decided.outcome, expectStatus) ?? probeDetail(decided.outcome, timeoutMs);
  const o = applyObserve(result, decided.outcome, cfg.probe?.observe);
  await recordProbeResult(db, redis, provider, initialMethod === 'GET' ? 'get' : 'head', o.result, {
    httpStatus: decided.httpStatus,
    latencyMs: decided.latencyMs,
    detail: withSuffix(o.observed ?? detail, decided.suffix),
    stateReason: o.observed ? undefined : detail,
  });
}

/**
 * AP-3 review fix (Fable, minor #2): default `Authorization: Bearer <key>`,
 * or — when `auth_header` names a different header (e.g. `x-api-key`) — that
 * header with the key sent verbatim, no `Bearer` prefix. Exported (pure) so
 * both providers' shapes are covered without a live probe.
 */
export function authHeaders(key: string, authHeader?: string): Record<string, string> {
  if (authHeader) return { [authHeader]: key };
  return { Authorization: `Bearer ${key}` };
}

async function probeAuth(
  db: PrismaClient,
  redis: Redis,
  provider: string,
  probeCfg: Required<Pick<ProbeConfig, 'url' | 'auth_env'>> & ProbeConfig,
): Promise<void> {
  const key = process.env[probeCfg.auth_env] ?? '';
  const expectStatus = probeCfg.expect_status ?? [200];
  const { outcome, latencyMs, httpStatus } = await fetchOutcome(
    probeCfg.url,
    'GET',
    {
      'User-Agent': 'APIbase-HealthCheck/2.0',
      ...authHeaders(key, probeCfg.auth_header),
    },
    probeTimeoutMs(probeCfg),
    provider,
  );
  const result = classifyAuthResult(outcome, expectStatus);
  const detail =
    result === 'FAIL_DETERMINISTIC'
      ? `${httpStatus} with configured key`
      : probeDetail(outcome, probeTimeoutMs(probeCfg));
  const o = applyObserve(result, outcome, probeCfg.observe);
  await recordProbeResult(db, redis, provider, 'auth', o.result, {
    httpStatus,
    latencyMs,
    detail: o.observed ?? detail,
    stateReason: o.observed ? undefined : detail,
  });
}

async function probeOne(db: PrismaClient, redis: Redis, provider: string): Promise<void> {
  const cfg = limitsConfig[provider];
  if (!cfg) return;

  if (await isDeterministicallyPaused(db, provider, new Date())) {
    await recordPauseRespected(db, provider);
  } else {
    const probeCfg = cfg.probe;
    const costClass = probeCfg?.cost_class ?? 'free';
    const emergencyRisk = costClass === 'paid' ? await currentEmergencyRisk(db, provider) : null;
    if (emergencyRisk) {
      // G3.4: the paid probe does not run at all this tick — not even
      // budget-gated, budget is a separate, lower-severity throttle. Only a
      // free HEAD achievability check runs in its place.
      await recordEmergencySuppressed(db, provider, emergencyRisk);
      await probeHead(db, redis, provider, cfg);
    } else {
      const budget = await checkAndConsumeBudget(redis, provider, costClass, probeCfg?.max_per_day);
      if (!budget.allowed) {
        await recordSkippedBudget(db, provider, budget);
      } else if (
        probeCfg?.auth_env &&
        probeCfg.url &&
        !(probeCfg.auth_optional === true && !process.env[probeCfg.auth_env])
      ) {
        await probeAuth(
          db,
          redis,
          provider,
          probeCfg as Required<Pick<ProbeConfig, 'url' | 'auth_env'>> & ProbeConfig,
        );
      } else {
        await probeHead(db, redis, provider, cfg);
      }
    }
  }

  // Ledger-count bookkeeping, not an upstream call — runs regardless of
  // whether the active HEAD/auth probe above was skipped by budget or paused.
  await updateUsageAndLimits(db, redis, provider, cfg);
}

// ---------------------------------------------------------------------------
// Usage/limits (pre-existing behaviour, preserved verbatim per G2's "Redis-
// records" — this is a ledger-count bookkeeping pass, independent
// of the probe budget above, so it runs for every selected provider
// regardless of whether the active probe itself was skipped by budget).
// ---------------------------------------------------------------------------

async function updateUsageAndLimits(
  db: PrismaClient,
  redis: Redis,
  providerName: string,
  cfg: ProviderLimitEntry,
): Promise<void> {
  const freeLimit = cfg.free_limit;
  const isUnlimited = cfg.limit_type === 'unlimited';
  const isPaid = cfg.paid_balance === true && freeLimit === 0;

  let used = 0;
  if (!isUnlimited && !isPaid) {
    let timeFilter: string;
    switch (cfg.reset_period) {
      case 'none':
        timeFilter = '';
        break;
      case 'monthly':
        timeFilter = `AND el.created_at >= date_trunc('month', NOW())`;
        break;
      case 'hourly':
        timeFilter = `AND el.created_at >= NOW() - INTERVAL '1 hour'`;
        break;
      default:
        timeFilter = `AND el.created_at >= NOW() - INTERVAL '24 hours'`;
        break;
    }

    const usageRows: Array<{ count: bigint }> = await db.$queryRawUnsafe(
      `
      SELECT COUNT(*) AS count
      FROM execution_ledger el
      WHERE el.tool_id IN (SELECT tool_id FROM tools WHERE provider = $1)
        ${timeFilter}
        AND el.status IN ('success', 'shared_success', 'provider_success')
    `,
      providerName,
    );

    used = Number(usageRows[0]?.count || 0);
  }

  const remaining = isUnlimited ? 0 : Math.max(0, freeLimit - used);
  const pctRemaining = isUnlimited
    ? 100
    : freeLimit > 0
      ? Math.round((remaining / freeLimit) * 100)
      : 100;

  let limitStatus: string;
  if (isPaid) limitStatus = 'paid';
  else if (isUnlimited) limitStatus = 'green';
  else if (pctRemaining <= 0) limitStatus = 'red';
  else if (pctRemaining < 25) limitStatus = 'yellow';
  else if (pctRemaining < 50) limitStatus = 'orange';
  else limitStatus = 'green';

  if (cfg.balance_api && providerName === 'zerobounce') {
    try {
      const zbCredits = await fetchZeroBounceCredits();
      if (zbCredits !== null) {
        const zbPct = freeLimit > 0 ? Math.round((zbCredits / freeLimit) * 100) : 100;
        await redis.hmset(`provider:limits:${providerName}`, {
          type: cfg.limit_type,
          free_limit: String(freeLimit),
          used: String(freeLimit - zbCredits),
          remaining: String(zbCredits),
          pct_remaining: String(zbPct),
          limit_status:
            zbPct <= 0 ? 'red' : zbPct < 25 ? 'yellow' : zbPct < 50 ? 'orange' : 'green',
        });
        await redis.expire(`provider:limits:${providerName}`, REDIS_LIMITS_TTL);
        return;
      }
    } catch {
      // Fall through to ledger-based counting
    }
  }

  await redis.hmset(`provider:limits:${providerName}`, {
    type: cfg.limit_type,
    free_limit: String(freeLimit),
    used: String(used),
    remaining: String(remaining),
    pct_remaining: String(pctRemaining),
    limit_status: limitStatus,
  });
  await redis.expire(`provider:limits:${providerName}`, REDIS_LIMITS_TTL);
}

async function fetchZeroBounceCredits(): Promise<number | null> {
  const apiKey = process.env.PROVIDER_KEY_ZEROBOUNCE;
  if (!apiKey) return null;

  try {
    const response = await fetch(
      `https://api.zerobounce.net/v2/getcredits?api_key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { Credits: string };
    const credits = parseInt(data.Credits, 10);
    return isNaN(credits) ? null : credits;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Bootstrap — seed provider_status once per process so the priority queue
// has something to order from the very first tick (an empty table would
// otherwise never select anyone for active probing until passive traffic
// happened to create a row first).
// ---------------------------------------------------------------------------

let seeded = false;

async function ensureSeeded(db: PrismaClient): Promise<void> {
  if (seeded) return;
  const now = new Date();
  // Only flip the flag AFTER a successful write — a transient DB error here
  // must retry on the next tick, not permanently disable seeding for the
  // rest of the process's life.
  await db.providerStatus.createMany({
    data: providerNames.map((provider) => ({
      provider,
      state: 'UNKNOWN',
      state_since: now,
      next_probe_at: now,
      probe_interval_s: INTERVAL_SUSPICIOUS_S,
    })),
    skipDuplicates: true,
  });
  seeded = true;
}

// ---------------------------------------------------------------------------
// Entry point (cron: every 2 min, unchanged from v1 — see worker/server.ts)
// ---------------------------------------------------------------------------

/**
 * T-0584: a provider whose free upstream quota is spent (provider_status.risk = EXHAUSTED, or a
 * one-off `trial` allowance at 0 % remaining, which never resets) has its tools withdrawn
 * (`status = 'unavailable'`, `status_reason = 'quota_exhausted'`) BEFORE a paid call can fail
 * upstream; TOOL_STATUS/precheck then answer 503 `tool_unavailable` with no charge. Restored to
 * `healthy` once risk drops below CRITICAL and the last probe was OK. Only rows the autopilot may
 * own are touched (same eligibility as incident-engine.py sync_tool_status: never `manual`, never
 * a hand-set NULL-source non-healthy row), and a row priced below its floor is never revived.
 */
export async function reconcileQuotaAvailability(db: PrismaClient): Promise<void> {
  const rows = await db.providerStatus.findMany({
    select: { provider: true, risk: true, pct_remaining: true, last_probe_result: true },
  });
  const ownable = {
    OR: [
      { status_source: { in: ['autopilot', 'seed'] } },
      { status_source: null, status: 'healthy' },
    ],
  };
  for (const r of rows) {
    const trialSpent = limitsConfig[r.provider]?.limit_type === 'trial' && r.pct_remaining === 0;
    if (r.risk === 'EXHAUSTED' || trialSpent) {
      const res = await db.tool.updateMany({
        where: { provider: r.provider, status: { not: 'unavailable' }, ...ownable },
        data: {
          status: 'unavailable',
          status_source: 'autopilot',
          status_reason: QUOTA_EXHAUSTED_REASON,
          status_changed_at: new Date(),
        },
      });
      if (res.count > 0) {
        logger.warn(
          { job: 'provider-health', provider: r.provider, tools: res.count, risk: r.risk },
          'Quota exhausted — tools withdrawn (T-0584)',
        );
      }
      continue;
    }
    // NOINFO / null is never a recovery signal (provider-limit-alerts.py, T-0574): only a measured
    // risk below CRITICAL restores. pct_remaining is a rounded Int, so a trial with 1 call left of
    // 300 reads 0 and is withdrawn one call early; accepted.
    if (!r.risk || !['NORMAL', 'ATTENTION', 'WARNING'].includes(r.risk)) continue;
    if (r.last_probe_result !== 'OK') continue;
    const withdrawn = await db.tool.findMany({
      where: { provider: r.provider, status: 'unavailable', status_reason: QUOTA_EXHAUSTED_REASON },
      select: { tool_id: true, price_usd: true, price_floor_usd: true },
    });
    const revive = withdrawn
      .filter((t) => t.price_floor_usd == null || Number(t.price_usd) >= Number(t.price_floor_usd))
      .map((t) => t.tool_id);
    if (revive.length === 0) continue;
    await db.tool.updateMany({
      where: { tool_id: { in: revive } },
      data: {
        status: 'healthy',
        status_source: 'autopilot',
        status_reason: 'quota_recovered',
        status_changed_at: new Date(),
      },
    });
    logger.info(
      { job: 'provider-health', provider: r.provider, tools: revive.length },
      'Quota recovered — tools restored (T-0584)',
    );
  }
}

export async function run(redis: Redis): Promise<void> {
  if (providerNames.length === 0) return;
  const db = getPrisma();

  await ensureSeeded(db);

  // T-0152a: scanAsapFlags reads `probe:asap:{provider}` directly off Redis
  // (BaseAdapter, AP-2), independent of `providerNames` — a flag can already
  // be sitting there from BEFORE the provider was retired. A retired
  // provider must never be probed via this out-of-turn path either, and the
  // stale flag must not be left to accumulate/re-trigger every tick, so it's
  // dropped here, immediately, rather than threaded through
  // selectProbeTargets and relying on the loop below's finally-block cleanup
  // (that cleanup only runs for providers that end up in `targets`).
  const scannedAsapProviders = await scanAsapFlags(redis);
  const asapProviders: string[] = [];
  for (const p of scannedAsapProviders) {
    if (limitsConfig[p]?.retired) {
      await redis.del(`probe:asap:${p}`).catch(() => {});
      continue;
    }
    asapProviders.push(p);
  }
  // T-07 (2026-09-05, Fable ruling-1): this used to have no `next_probe_at`
  // upper bound at all — ORDER BY ascending + take K meant a provider whose
  // next_probe_at is still hours out could still be pulled into the top-K
  // just for sorting ahead of everything else not-yet-due, re-probing it
  // every ~2-6 minutes instead of respecting its actual computed interval
  // (measured: a fivefold-too-fast recheck rate, shrinking the window a
  // flapping provider has to prove it's alive before the next probe fires).
  // asapProviders (above) deliberately bypasses this filter by design — see
  // isDeterministicallyPaused's own comment for why the asap path must be
  // allowed to ignore next_probe_at ordering.
  const now = new Date();
  const queueRows = await db.providerStatus.findMany({
    where: { provider: { in: providerNames }, next_probe_at: { lte: now } },
    orderBy: { next_probe_at: 'asc' },
    select: { provider: true },
    take: PROBE_K + asapProviders.length,
  });

  const targets = selectProbeTargets(
    asapProviders,
    queueRows.map((r) => r.provider),
    PROBE_K,
  );

  for (const provider of targets) {
    try {
      await probeOne(db, redis, provider);
    } catch (err) {
      logger.error({ err, provider, job: 'provider-health' }, 'Probe failed unexpectedly');
    } finally {
      if (asapProviders.includes(provider)) {
        await redis.del(`probe:asap:${provider}`).catch(() => {});
      }
    }
  }

  try {
    await reconcileQuotaAvailability(db);
  } catch (err) {
    logger.error({ err, job: 'provider-health' }, 'Quota availability reconcile failed');
  }

  logger.info(
    { job: 'provider-health', probed: targets.length, asap: asapProviders.length },
    'Provider health tick complete',
  );
}
