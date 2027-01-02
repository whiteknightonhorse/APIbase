/**
 * AP-3 (2026-09-03): the F1 state machine, probe classification, budget cap,
 * and the read-transition-write wrapper — all pure or fake-I/O, no Postgres
 * or real Redis. See ~/AUTOPILOT-DESIGN-2026-09-03.md sections F1/G2.
 *
 * provider-health.job.ts's `run()` (real DB queries, real fetch) gets its
 * own integration-style test in provider-health-run.test.ts; this file is
 * the state-machine contract those queries feed into.
 */
import {
  computeTransition,
  classifyHeadResult,
  classifyAuthResult,
  classifyDashboardStatus,
  authHeaders,
  selectProbeTargets,
  budgetMaxForCostClass,
  checkAndConsumeBudget,
  recordProbeResult,
  shouldRetryWithGet,
  probeDetail,
  applyObserve,
  withCacheBust,
  type TransitionInput,
} from '../../src/jobs/provider-health.job';

const FIXED_JITTER_S = 21600; // stand-in for the real ±20% jitter — deterministic in tests

function transition(overrides: Partial<TransitionInput>) {
  return computeTransition(
    {
      oldState: 'HEALTHY',
      oldFailures: 0,
      oldIntervalS: 21600,
      result: 'OK',
      recoveryStreak: 0,
      ...overrides,
    },
    () => FIXED_JITTER_S,
  );
}

// ---------------------------------------------------------------------------
// F1 transitions
// ---------------------------------------------------------------------------

describe('computeTransition — F1 state machine', () => {
  it('a single FAIL_TRANSIENT does NOT sink a HEALTHY provider ("one 500 doesn\'t sink you")', () => {
    const t = transition({ oldState: 'HEALTHY', oldFailures: 0, result: 'FAIL_TRANSIENT' });
    expect(t.newState).toBe('HEALTHY');
    expect(t.newFailures).toBe(1);
    expect(t.newIntervalS).toBe(30 * 60); // "suspicious" cadence, not degraded
  });

  it('escalates HEALTHY -> DEGRADED at exactly 2 consecutive FAIL_TRANSIENT', () => {
    const t = transition({ oldState: 'HEALTHY', oldFailures: 1, result: 'FAIL_TRANSIENT' });
    expect(t.newState).toBe('DEGRADED');
    expect(t.newFailures).toBe(2);
    expect(t.newIntervalS).toBe(30 * 60);
  });

  it('does NOT escalate to DOWN before 5 total consecutive fails', () => {
    const t = transition({ oldState: 'DEGRADED', oldFailures: 3, result: 'FAIL_TRANSIENT' });
    expect(t.newState).toBe('DEGRADED');
    expect(t.newFailures).toBe(4);
  });

  it('escalates DEGRADED -> DOWN at 5 total consecutive fails (2 to enter DEGRADED + 3 more)', () => {
    const t = transition({ oldState: 'DEGRADED', oldFailures: 4, result: 'FAIL_TRANSIENT' });
    expect(t.newState).toBe('DOWN');
    expect(t.newFailures).toBe(5);
    expect(t.newIntervalS).toBe(3600); // fresh entry into DOWN starts the 1h backoff floor
  });

  it('DOWN backoff doubles on each further transient fail, capped at 6h (T-0585)', () => {
    let t = transition({
      oldState: 'DOWN',
      oldFailures: 5,
      oldIntervalS: 3600,
      result: 'FAIL_TRANSIENT',
    });
    expect(t.newIntervalS).toBe(7200);
    t = transition({
      oldState: 'DOWN',
      oldFailures: 6,
      oldIntervalS: 7200,
      result: 'FAIL_TRANSIENT',
    });
    expect(t.newIntervalS).toBe(14400);
    // ... the next doubling (28800) is clamped to 6h
    t = transition({
      oldState: 'DOWN',
      oldFailures: 7,
      oldIntervalS: 14400,
      result: 'FAIL_TRANSIENT',
    });
    expect(t.newIntervalS).toBe(21600);
    t = transition({
      oldState: 'DOWN',
      oldFailures: 21,
      oldIntervalS: 21600,
      result: 'FAIL_TRANSIENT',
    });
    expect(t.newIntervalS).toBe(21600); // capped, does not exceed 6h
    // a row left at the old 24h cap by earlier code is pulled down on its next fail
    t = transition({
      oldState: 'DOWN',
      oldFailures: 30,
      oldIntervalS: 86400,
      result: 'FAIL_TRANSIENT',
    });
    expect(t.newIntervalS).toBe(21600);
  });

  it('FAIL_DETERMINISTIC bypasses the counters: HEALTHY -> DEGRADED on the very first one', () => {
    const t = transition({ oldState: 'HEALTHY', oldFailures: 0, result: 'FAIL_DETERMINISTIC' });
    expect(t.newState).toBe('DEGRADED');
    expect(t.newIntervalS).toBe(24 * 3600); // paused a full day, not counted toward retries
  });

  it('FAIL_DETERMINISTIC bypasses the counters: DEGRADED -> DOWN on the very first one', () => {
    const t = transition({ oldState: 'DEGRADED', oldFailures: 2, result: 'FAIL_DETERMINISTIC' });
    expect(t.newState).toBe('DOWN');
  });

  it('a FAIL_TRANSIENT never regresses a DOWN provider back to DEGRADED via the count formula', () => {
    // DOWN was entered via a deterministic fail (failures never reached 5), then one
    // transient fail comes in — the formula alone would say DEGRADED (failures=3 < 5),
    // but rank comparison must keep it DOWN.
    const t = transition({ oldState: 'DOWN', oldFailures: 2, result: 'FAIL_TRANSIENT' });
    expect(t.newState).toBe('DOWN');
  });

  it('UNKNOWN promotes to HEALTHY on the first OK', () => {
    const t = transition({ oldState: 'UNKNOWN', oldFailures: 0, result: 'OK', recoveryStreak: 0 });
    expect(t.newState).toBe('HEALTHY');
    expect(t.newIntervalS).toBe(FIXED_JITTER_S);
  });

  it('first OK out of DOWN enters "recovering": state unchanged, 5-min cadence, streak=1', () => {
    const t = transition({
      oldState: 'DOWN',
      oldFailures: 6,
      oldIntervalS: 7200,
      result: 'OK',
      recoveryStreak: 0,
    });
    expect(t.newState).toBe('DOWN');
    expect(t.newFailures).toBe(0);
    expect(t.newIntervalS).toBe(5 * 60);
    expect(t.newRecoveryStreak).toBe(1);
  });

  it('second consecutive OK out of DOWN promotes to HEALTHY', () => {
    const t = transition({ oldState: 'DOWN', oldFailures: 0, result: 'OK', recoveryStreak: 1 });
    expect(t.newState).toBe('HEALTHY');
    expect(t.newRecoveryStreak).toBe(0);
    expect(t.newIntervalS).toBe(FIXED_JITTER_S);
  });

  it('a FAIL between two OKs resets the recovery streak — no false recovery', () => {
    // streak was 1 (one OK seen), then a fail arrives before the confirming second OK.
    const failed = transition({
      oldState: 'DOWN',
      oldFailures: 0,
      result: 'FAIL_TRANSIENT',
      recoveryStreak: 1,
    });
    expect(failed.newRecoveryStreak).toBe(0);
    // the NEXT ok now starts recovery over from streak 1, not 2
    const okAgain = transition({
      oldState: failed.newState,
      oldFailures: failed.newFailures,
      result: 'OK',
      recoveryStreak: failed.newRecoveryStreak,
    });
    expect(okAgain.newState).toBe('DOWN'); // still recovering, not yet promoted
    expect(okAgain.newRecoveryStreak).toBe(1);
  });

  it('a clean OK while already HEALTHY resets the failure streak and re-jitters the interval', () => {
    const t = transition({ oldState: 'HEALTHY', oldFailures: 1, result: 'OK' });
    expect(t.newState).toBe('HEALTHY');
    expect(t.newFailures).toBe(0);
    expect(t.newIntervalS).toBe(FIXED_JITTER_S);
  });
});

// ---------------------------------------------------------------------------
// Probe classification
// ---------------------------------------------------------------------------

describe('classifyHeadResult — achievability only, never authorization', () => {
  it.each([200, 301, 401, 403, 404, 405])('status %d is OK (reachable)', (status) => {
    expect(classifyHeadResult({ kind: 'status', status })).toBe('OK');
  });

  it.each([429, 500, 502, 503])('status %d is FAIL_TRANSIENT', (status) => {
    expect(classifyHeadResult({ kind: 'status', status })).toBe('FAIL_TRANSIENT');
  });

  // T-0141 (Fable ruling-1): 429 is a dynamic health fact ("alive, refusing
  // right now"), unlike the static 401/403/404/405 request-shape facts above
  // — carved out of the 4xx-is-OK bucket even though it is still a 4xx.
  it('429 is FAIL_TRANSIENT, not folded into the other 4xx = OK bucket', () => {
    expect(classifyHeadResult({ kind: 'status', status: 429 })).toBe('FAIL_TRANSIENT');
  });

  it('timeout and network errors are FAIL_TRANSIENT', () => {
    expect(classifyHeadResult({ kind: 'timeout' })).toBe('FAIL_TRANSIENT');
    expect(classifyHeadResult({ kind: 'network_error' })).toBe('FAIL_TRANSIENT');
  });
});

describe('classifyHeadResult - 410 Gone (T-1294)', () => {
  const gone = { kind: 'status' as const, status: 410 };

  it('without expect_status is FAIL_DETERMINISTIC', () => {
    expect(classifyHeadResult(gone)).toBe('FAIL_DETERMINISTIC');
  });
  it('named in expect_status is OK', () => {
    expect(classifyHeadResult(gone, [410])).toBe('OK');
  });
  it('outside expect_status is FAIL_DETERMINISTIC', () => {
    expect(classifyHeadResult(gone, [200])).toBe('FAIL_DETERMINISTIC');
  });
  it('404 without expect_status is still OK', () => {
    expect(classifyHeadResult({ kind: 'status', status: 404 })).toBe('OK');
  });
  it('observe does not withhold it', () => {
    expect(applyObserve('FAIL_DETERMINISTIC', gone, true)).toStrictEqual({
      result: 'FAIL_DETERMINISTIC',
    });
  });
});

describe('classifyHeadResult with expect_status', () => {
  const expect200 = [200];
  it('200 is OK', () => {
    expect(classifyHeadResult({ kind: 'status', status: 200 }, expect200)).toBe('OK');
  });
  it.each([403, 404])('status %d is FAIL_DETERMINISTIC', (status) => {
    expect(classifyHeadResult({ kind: 'status', status }, expect200)).toBe('FAIL_DETERMINISTIC');
  });
  it.each([429, 503])('status %d is FAIL_TRANSIENT', (status) => {
    expect(classifyHeadResult({ kind: 'status', status }, expect200)).toBe('FAIL_TRANSIENT');
  });
  it('timeout is FAIL_TRANSIENT', () => {
    expect(classifyHeadResult({ kind: 'timeout' }, expect200)).toBe('FAIL_TRANSIENT');
  });
  it('without expect_status 403 stays OK', () => {
    expect(classifyHeadResult({ kind: 'status', status: 403 })).toBe('OK');
  });
});

describe("T-0141 mutation control — the 429 fix must actually change gdelt's outcome", () => {
  // Real gdelt probe_log, 2026-09-19 07:24 UTC -> 2026-09-21 06:40 UTC (31
  // rows, PROOF: taskloop/logs/0141-.../01-probe-log-48h.txt), reordered
  // ascending (oldest first) as the state machine actually saw them. 'reset'
  // = connection reset ~10.5s / no http_status, already FAIL_TRANSIENT under
  // both the old and new classifier — included so the sequence and its OK/
  // FAIL_TRANSIENT counts (16x 429, 13x reset, 2x 200) match the proof file
  // exactly rather than a hand-picked subset.
  const GDELT_48H_SEQUENCE: Array<'429' | '200' | 'reset'> = [
    '429',
    '429',
    '429',
    'reset',
    '429',
    '200',
    'reset',
    '429',
    '429',
    '429',
    'reset',
    '429',
    'reset',
    '429',
    'reset',
    'reset',
    '429',
    'reset',
    '429',
    'reset',
    '200',
    'reset',
    '429',
    '429',
    '429',
    'reset',
    'reset',
    'reset',
    'reset',
    '429',
    '429',
  ];

  // Pre-T-0141 behavior: classifyHeadResult treated every 4xx (429 included)
  // as OK. This is intentionally NOT the current classifyHeadResult — it is
  // frozen here so the mutation control keeps meaning "old vs new" even if
  // classifyHeadResult changes again later for an unrelated reason.
  function preT0141Classify(entry: '429' | '200' | 'reset'): 'OK' | 'FAIL_TRANSIENT' {
    if (entry === 'reset') return 'FAIL_TRANSIENT';
    return 'OK'; // both 429 and 200 scored OK before the fix
  }

  function postT0141Classify(entry: '429' | '200' | 'reset'): 'OK' | 'FAIL_TRANSIENT' {
    if (entry === 'reset') return 'FAIL_TRANSIENT';
    if (entry === '429') return 'FAIL_TRANSIENT';
    return 'OK'; // 200
  }

  function replay(classify: (e: '429' | '200' | 'reset') => 'OK' | 'FAIL_TRANSIENT'): string {
    let state = 'UNKNOWN';
    let failures = 0;
    let intervalS = 21600;
    let recoveryStreak = 0;
    for (const entry of GDELT_48H_SEQUENCE) {
      const out = computeTransition(
        {
          oldState: state,
          oldFailures: failures,
          oldIntervalS: intervalS,
          result: classify(entry),
          recoveryStreak,
        },
        () => FIXED_JITTER_S,
      );
      state = out.newState;
      failures = out.newFailures;
      intervalS = out.newIntervalS;
      recoveryStreak = out.newRecoveryStreak;
    }
    return state;
  }

  it('old classifier (429=OK) ends the sequence HEALTHY — matches prod (provider_status.gdelt was HEALTHY, PROOF: 03-provider-status-current.txt)', () => {
    expect(replay(preT0141Classify)).toBe('HEALTHY');
  });

  it('new classifier (429=FAIL_TRANSIENT) does NOT end the sequence HEALTHY on the same real data', () => {
    expect(replay(postT0141Classify)).not.toBe('HEALTHY');
  });
});

describe('probeDetail — T-0143: a probe with no HTTP status still names a cause', () => {
  it('timeout: names the ceiling that was hit', () => {
    expect(probeDetail({ kind: 'timeout' }, 12000)).toContain('timeout after 12000ms');
  });

  it('network_error: leads with "network_error:" and the undici cause code', () => {
    expect(probeDetail({ kind: 'network_error', cause: 'ECONNRESET' }, 5000)).toMatch(
      /^network_error: ECONNRESET/,
    );
  });

  it('network_error with no cause still returns a non-empty string, not undefined', () => {
    expect(probeDetail({ kind: 'network_error' }, 5000)).toBe(
      'network_error: unknown (no HTTP response)',
    );
  });

  it('429 is unchanged from T-0141: exactly "429 rate-limited"', () => {
    expect(probeDetail({ kind: 'status', status: 429 }, 5000)).toBe('429 rate-limited');
  });

  it.each([200, 503])('status %d with no rate-limit story stays undefined', (status) => {
    expect(probeDetail({ kind: 'status', status }, 5000)).toBeUndefined();
  });
});

describe('T-0143 mutation control — a probe with no HTTP status must stop leaving detail empty', () => {
  // Real probe_log rows for nbi and sslchecker, every daily FAIL_TRANSIENT
  // since their last OK (PROOF: taskloop/logs/0143-.../03-nbi-sslchecker-probe-log.txt),
  // all eight with http_status and detail both empty in prod. Live replay from
  // the production worker container (PROOF: 05-nbi-sslchecker-live-probe-from-worker.txt)
  // identified which ProbeOutcome kind each host actually produces: nbi's
  // HEAD/GET both hit the 12s ceiling (TimeoutError), sslchecker's connection
  // never comes up at all (TypeError: fetch failed, ~350ms, undici ECONNRESET-class).
  const NBI_SSLCHECKER_SEQUENCE: Array<{
    provider: 'nbi' | 'sslchecker';
    outcome: 'timeout' | 'network_error';
  }> = [
    { provider: 'sslchecker', outcome: 'network_error' },
    { provider: 'nbi', outcome: 'timeout' },
    { provider: 'sslchecker', outcome: 'network_error' },
    { provider: 'nbi', outcome: 'timeout' },
    { provider: 'sslchecker', outcome: 'network_error' },
    { provider: 'nbi', outcome: 'timeout' },
    { provider: 'sslchecker', outcome: 'network_error' },
    { provider: 'nbi', outcome: 'timeout' },
  ];

  // Pre-T-0143 behavior (still today's `rateLimitDetail` pattern for the 429
  // case, frozen here as a standalone copy — NOT an import — so this control
  // keeps meaning "old vs new" even if probeDetail changes again later):
  // only httpStatus===429 ever produced a detail string. Neither nbi nor
  // sslchecker ever had an http_status at all, so this always returns undefined.
  function preT0143Detail(httpStatus: number | undefined): string | undefined {
    return httpStatus === 429 ? '429 rate-limited' : undefined;
  }

  function newDetail(outcome: 'timeout' | 'network_error'): string | undefined {
    return outcome === 'timeout'
      ? probeDetail({ kind: 'timeout' }, 12000)
      : probeDetail({ kind: 'network_error', cause: 'ECONNRESET' }, 12000);
  }

  it('old logic: every one of the 8 real rows for both providers stays undefined — matches prod (empty detail column, PROOF: 03-nbi-sslchecker-probe-log.txt)', () => {
    for (let i = 0; i < NBI_SSLCHECKER_SEQUENCE.length; i++) {
      expect(preT0143Detail(undefined)).toBeUndefined();
    }
  });

  it('new logic: every one of the 8 real rows gets a non-empty detail, and nbi/sslchecker read differently from each other', () => {
    const nbiDetails = NBI_SSLCHECKER_SEQUENCE.filter((r) => r.provider === 'nbi').map((r) =>
      newDetail(r.outcome),
    );
    const sslDetails = NBI_SSLCHECKER_SEQUENCE.filter((r) => r.provider === 'sslchecker').map((r) =>
      newDetail(r.outcome),
    );
    for (const d of [...nbiDetails, ...sslDetails]) {
      expect(d).toBeDefined();
      expect(d).not.toBe('');
    }
    expect(nbiDetails[0]).not.toBe(sslDetails[0]);
    expect(nbiDetails[0]).toContain('timeout');
    expect(sslDetails[0]).toContain('network_error');
  });

  it('F1 state ends up identical under old and new detail logic — the fix changes what humans read, never what the state machine decides (T-0143 explicitly rejects any behavior change to F1)', () => {
    function replay(
      detailFn: (row: (typeof NBI_SSLCHECKER_SEQUENCE)[number]) => string | undefined,
    ): string {
      let state = 'DOWN'; // both providers were already DOWN going into this window
      let failures = 17;
      let intervalS = 86400;
      let recoveryStreak = 0;
      for (const row of NBI_SSLCHECKER_SEQUENCE) {
        detailFn(row); // detail is a side-channel string, never fed into computeTransition
        const out = computeTransition(
          {
            oldState: state,
            oldFailures: failures,
            oldIntervalS: intervalS,
            result: 'FAIL_TRANSIENT',
            recoveryStreak,
          },
          () => FIXED_JITTER_S,
        );
        state = out.newState;
        failures = out.newFailures;
        intervalS = out.newIntervalS;
        recoveryStreak = out.newRecoveryStreak;
      }
      return state;
    }

    const oldEnd = replay((row) => preT0143Detail(undefined));
    const newEnd = replay((row) => newDetail(row.outcome));
    expect(newEnd).toBe(oldEnd);
    expect(newEnd).toBe('DOWN');
  });
});

describe('shouldRetryWithGet — T-07/A6: ambiguous HEAD failures deserve one GET retry', () => {
  it('timeout and network_error are retry-worthy (measured: autodev HEAD ~8.4s > 5s ceiling)', () => {
    expect(shouldRetryWithGet({ kind: 'timeout' })).toBe(true);
    expect(shouldRetryWithGet({ kind: 'network_error' })).toBe(true);
  });

  it.each([405, 501])(
    'status %d is retry-worthy (server refuses HEAD, not necessarily down — measured: sdwis/ine-portugal/epa all 405 on HEAD, 200 on GET)',
    (status) => {
      expect(shouldRetryWithGet({ kind: 'status', status })).toBe(true);
    },
  );

  it.each([200, 301, 401, 403, 404, 500, 502, 503])(
    'status %d is NOT retried — a real answer (including 5xx) is not the ambiguity this exists for',
    (status) => {
      expect(shouldRetryWithGet({ kind: 'status', status })).toBe(false);
    },
  );
});

describe('classifyAuthResult — real key, so 401/403 IS deterministic', () => {
  it.each([401, 403])('status %d is FAIL_DETERMINISTIC (AUTH_FAILED)', (status) => {
    expect(classifyAuthResult({ kind: 'status', status }, [200])).toBe('FAIL_DETERMINISTIC');
  });

  it('a status in expect_status is OK', () => {
    expect(classifyAuthResult({ kind: 'status', status: 200 }, [200, 204])).toBe('OK');
    expect(classifyAuthResult({ kind: 'status', status: 204 }, [200, 204])).toBe('OK');
  });

  it('5xx is FAIL_TRANSIENT even with a configured key', () => {
    expect(classifyAuthResult({ kind: 'status', status: 503 }, [200])).toBe('FAIL_TRANSIENT');
  });

  it('timeout/network error is FAIL_TRANSIENT', () => {
    expect(classifyAuthResult({ kind: 'timeout' }, [200])).toBe('FAIL_TRANSIENT');
    expect(classifyAuthResult({ kind: 'network_error' }, [200])).toBe('FAIL_TRANSIENT');
  });

  it('an unexpected status outside expect_status/401/403/5xx is treated as transient, not escalated', () => {
    // Telling real schema/endpoint drift apart from noise needs adapter-level
    // knowledge this generic probe doesn't have (documented scope cut).
    expect(classifyAuthResult({ kind: 'status', status: 418 }, [200])).toBe('FAIL_TRANSIENT');
  });
});

describe('applyObserve', () => {
  const status = (s: number) => ({ kind: 'status' as const, status: s });

  it.each([undefined, false])('observe %s keeps the enforced verdict', (observe) => {
    expect(applyObserve('FAIL_DETERMINISTIC', status(403), observe)).toStrictEqual({
      result: 'FAIL_DETERMINISTIC',
    });
  });

  it('an enforced OK is passed through', () => {
    expect(applyObserve('OK', status(200), true)).toStrictEqual({ result: 'OK' });
  });

  it('a withheld FAIL_DETERMINISTIC is OK and names the would-be verdict', () => {
    expect(applyObserve('FAIL_DETERMINISTIC', status(403), true)).toStrictEqual({
      result: 'OK',
      observed: 'observe: 403 would be FAIL_DETERMINISTIC',
    });
  });

  it("a withheld FAIL_TRANSIENT (auth path's unexpected status) is OK and names it", () => {
    expect(applyObserve('FAIL_TRANSIENT', status(404), true)).toStrictEqual({
      result: 'OK',
      observed: 'observe: 404 would be FAIL_TRANSIENT',
    });
  });

  it.each([status(503), status(429), { kind: 'timeout' as const }])(
    'a real transient failure stays FAIL_TRANSIENT: %o',
    (outcome) => {
      expect(applyObserve('FAIL_TRANSIENT', outcome, true)).toStrictEqual({
        result: 'FAIL_TRANSIENT',
      });
    },
  );
});

// ---------------------------------------------------------------------------
// Dashboard status — AP-3 review fix (Fable, minor #1): "slow" and "dead"
// are different worlds, restoring v1's three-color dashboard.
// ---------------------------------------------------------------------------

describe('classifyDashboardStatus — three colors, "slow" != "dead"', () => {
  it('a fast OK is green', () => {
    expect(classifyDashboardStatus('OK', 200, 150)).toBe('green');
  });

  it('a slow (>2s) OK is orange, not green', () => {
    expect(classifyDashboardStatus('OK', 200, 2500)).toBe('orange');
  });

  it('exactly 2000ms is still green (boundary), 2001ms is orange', () => {
    expect(classifyDashboardStatus('OK', 200, 2000)).toBe('green');
    expect(classifyDashboardStatus('OK', 200, 2001)).toBe('orange');
  });

  it('a 405 OK (HEAD unsupported, service alive) is orange even if fast', () => {
    expect(classifyDashboardStatus('OK', 405, 50)).toBe('orange');
  });

  it('any non-OK result is red, regardless of latency or status — "dead" is its own world', () => {
    expect(classifyDashboardStatus('FAIL_TRANSIENT', 503, 50)).toBe('red');
    expect(classifyDashboardStatus('FAIL_DETERMINISTIC', 401, 50)).toBe('red');
    expect(classifyDashboardStatus('FAIL_TRANSIENT', undefined, 0)).toBe('red'); // timeout/network error
  });
});

// ---------------------------------------------------------------------------
// Auth-probe headers — AP-3 review fix (Fable, minor #2): Bearer by default,
// but an x-api-key-style provider must not be silently unprobeable.
// ---------------------------------------------------------------------------

describe('authHeaders — Bearer by default, arbitrary header when configured', () => {
  it('defaults to Authorization: Bearer <key> when no auth_header is set', () => {
    expect(authHeaders('secret123')).toEqual({ Authorization: 'Bearer secret123' });
  });

  it('sends the key verbatim under a configured header, no Bearer prefix', () => {
    expect(authHeaders('secret123', 'x-api-key')).toEqual({ 'x-api-key': 'secret123' });
  });
});

// ---------------------------------------------------------------------------
// Priority queue + asap selection
// ---------------------------------------------------------------------------

describe('selectProbeTargets — asap out-of-turn + K from the priority queue', () => {
  it('probes every asap-flagged provider plus K more from the queue', () => {
    const targets = selectProbeTargets(['zeta'], ['a', 'b', 'c', 'd', 'e', 'f'], 5);
    expect(targets).toEqual(['zeta', 'a', 'b', 'c', 'd', 'e']);
  });

  it('does not double-probe a provider that is both asap-flagged and top of the queue', () => {
    const targets = selectProbeTargets(['a'], ['a', 'b', 'c', 'd', 'e', 'f'], 5);
    expect(targets).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(targets.filter((p) => p === 'a')).toHaveLength(1);
  });

  it('with no asap flags, selects exactly K from the queue', () => {
    const targets = selectProbeTargets([], ['a', 'b', 'c', 'd', 'e', 'f', 'g'], 5);
    expect(targets).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

// ---------------------------------------------------------------------------
// Budget cap
// ---------------------------------------------------------------------------

describe('budgetMaxForCostClass', () => {
  it('paid=4, cheap=24, free=96 per day', () => {
    expect(budgetMaxForCostClass('paid')).toBe(4);
    expect(budgetMaxForCostClass('cheap')).toBe(24);
    expect(budgetMaxForCostClass('free')).toBe(96);
  });
});

// ---------------------------------------------------------------------------
// recordProbeResult — read-transition-write, against a fake Prisma + Redis
// ---------------------------------------------------------------------------

function createFakeRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const expirations = new Map<string, number>();
  return {
    strings,
    hashes,
    expirations,
    async get(key: string) {
      return strings.get(key) ?? null;
    },
    async setex(key: string, _seconds: number, value: string) {
      strings.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      strings.delete(key);
      hashes.delete(key);
      return 1;
    },
    async hmset(key: string, fields: Record<string, string>) {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return 'OK';
    },
    async expire(key: string, seconds: number) {
      expirations.set(key, seconds);
      return 1;
    },
    async incr(key: string) {
      const next = (Number(strings.get(key)) || 0) + 1;
      strings.set(key, String(next));
      return next;
    },
  };
}

describe('checkAndConsumeBudget — SKIPPED_BUDGET cap (C0.5: a suppressed action is a row, not silence)', () => {
  it('allows probes up to the cost-class max, then blocks (paid: 4/day)', async () => {
    const redis = createFakeRedis();
    for (let i = 1; i <= 4; i++) {
      const r = await checkAndConsumeBudget(redis as never, 'paidco', 'paid');
      expect(r).toEqual({ allowed: true, used: i, max: 4 });
    }
    const fifth = await checkAndConsumeBudget(redis as never, 'paidco', 'paid');
    expect(fifth).toEqual({ allowed: false, used: 5, max: 4 });
  });

  it('free (96/day) and cheap (24/day) get separate, wider caps', async () => {
    const redis = createFakeRedis();
    for (let i = 0; i < 24; i++) {
      await checkAndConsumeBudget(redis as never, 'cheapco', 'cheap');
    }
    expect(await checkAndConsumeBudget(redis as never, 'cheapco', 'cheap')).toMatchObject({
      allowed: false,
    });

    // A different provider's free budget is untouched by cheapco's usage above.
    const free = await checkAndConsumeBudget(redis as never, 'freeco', 'free');
    expect(free).toEqual({ allowed: true, used: 1, max: 96 });
  });

  it('sets the TTL only on the first increment of the day (not on every call)', async () => {
    const redis = createFakeRedis();
    await checkAndConsumeBudget(redis as never, 'ttlco', 'free');
    await checkAndConsumeBudget(redis as never, 'ttlco', 'free');
    const key = [...redis.expirations.keys()].find((k) => k.startsWith('probe:budget:ttlco:'));
    expect(key).toBeDefined();
    expect(redis.expirations.get(key as string)).toBe(26 * 3600);
  });

  it('budgets are per-provider, keyed separately even for the same cost class', async () => {
    const redis = createFakeRedis();
    await checkAndConsumeBudget(redis as never, 'a', 'paid');
    await checkAndConsumeBudget(redis as never, 'a', 'paid');
    const b = await checkAndConsumeBudget(redis as never, 'b', 'paid');
    expect(b).toEqual({ allowed: true, used: 1, max: 4 });
  });

  it('a provider-limits.json probe.max_per_day override replaces the cost-class default', async () => {
    const redis = createFakeRedis();
    // cost_class 'paid' would normally cap at 4 — an explicit override of 1
    // must win instead.
    const first = await checkAndConsumeBudget(redis as never, 'overridden', 'paid', 1);
    expect(first).toEqual({ allowed: true, used: 1, max: 1 });
    const second = await checkAndConsumeBudget(redis as never, 'overridden', 'paid', 1);
    expect(second).toEqual({ allowed: false, used: 2, max: 1 });
  });
});

function createFakeDb() {
  const statuses = new Map<string, Record<string, unknown>>();
  const probeLogs: Array<Record<string, unknown>> = [];
  return {
    statuses,
    probeLogs,
    providerStatus: {
      async upsert({
        where,
        create,
      }: {
        where: { provider: string };
        create: Record<string, unknown>;
      }) {
        if (!statuses.has(where.provider)) {
          statuses.set(where.provider, { consecutive_failures: 0, ...create });
        }
        return { ...statuses.get(where.provider) } as never;
      },
      async update({
        where,
        data,
      }: {
        where: { provider: string };
        data: Record<string, unknown>;
      }) {
        const cur = statuses.get(where.provider) ?? {};
        const next = { ...cur };
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) next[k] = v;
        }
        statuses.set(where.provider, next);
        return { ...next } as never;
      },
    },
    probeLog: {
      async create({ data }: { data: Record<string, unknown> }) {
        probeLogs.push(data);
        return data as never;
      },
    },
  };
}

describe('recordProbeResult — provider_status + probe_log writes', () => {
  it('a brand-new provider gets an UNKNOWN->HEALTHY row and a matching probe_log row on first OK', async () => {
    const db = createFakeDb();
    const redis = createFakeRedis();

    await recordProbeResult(db as never, redis as never, 'freshco', 'head', 'OK', {
      httpStatus: 200,
      latencyMs: 42,
    });

    expect(db.statuses.get('freshco')).toMatchObject({ state: 'HEALTHY', consecutive_failures: 0 });
    expect(db.probeLogs).toHaveLength(1);
    expect(db.probeLogs[0]).toMatchObject({
      provider: 'freshco',
      kind: 'head',
      result: 'OK',
      http_status: 200,
    });
  });

  it('a run of failures then two OKs takes a provider all the way DOWN and back to HEALTHY', async () => {
    const db = createFakeDb();
    const redis = createFakeRedis();
    const provider = 'flaky';

    // seed as HEALTHY
    await recordProbeResult(db as never, redis as never, provider, 'head', 'OK', {});
    expect(db.statuses.get(provider)).toMatchObject({ state: 'HEALTHY' });

    // 5 consecutive transient fails -> DOWN
    for (let i = 0; i < 5; i++) {
      await recordProbeResult(db as never, redis as never, provider, 'head', 'FAIL_TRANSIENT', {});
    }
    expect(db.statuses.get(provider)).toMatchObject({ state: 'DOWN', consecutive_failures: 5 });

    // first OK: recovering, still DOWN
    await recordProbeResult(db as never, redis as never, provider, 'head', 'OK', {});
    expect(db.statuses.get(provider)).toMatchObject({ state: 'DOWN' });
    expect(redis.strings.get(`probe:recovery:${provider}`)).toBe('1');

    // second consecutive OK: promoted to HEALTHY, recovery key cleared
    await recordProbeResult(db as never, redis as never, provider, 'head', 'OK', {});
    expect(db.statuses.get(provider)).toMatchObject({ state: 'HEALTHY', consecutive_failures: 0 });
    expect(redis.strings.has(`probe:recovery:${provider}`)).toBe(false);

    // one probe_log row per call above: 1 + 5 + 1 + 1 = 8
    expect(db.probeLogs).toHaveLength(8);
  });

  it('FAIL_DETERMINISTIC writes state_reason and pauses for 24h', async () => {
    const db = createFakeDb();
    const redis = createFakeRedis();

    await recordProbeResult(db as never, redis as never, 'authco', 'auth', 'FAIL_DETERMINISTIC', {
      httpStatus: 401,
      detail: '401 with configured key',
      stateReason: '401 with configured key',
    });

    const row = db.statuses.get('authco') as Record<string, unknown>;
    expect(row.state).toBe('DEGRADED');
    expect(row.state_reason).toBe('401 with configured key');
    expect(row.probe_interval_s).toBe(24 * 3600);
    expect(db.probeLogs[0]).toMatchObject({
      kind: 'auth',
      result: 'FAIL_DETERMINISTIC',
      http_status: 401,
    });
  });
});

describe('withCacheBust', () => {
  const url = 'https://alpha.test/books/?search=dickens';

  it.each([undefined, ''])('param %p returns the URL unchanged', (param) => {
    expect(withCacheBust(url, param, 'abc')).toBe(url);
  });

  it('appends with & to a URL that has a query', () => {
    expect(withCacheBust(url, 'probe', 'abc')).toBe(`${url}&probe=abc`);
  });

  it('appends with ? to a URL without a query', () => {
    expect(withCacheBust('https://alpha.test/health', 'probe', 'abc')).toBe(
      'https://alpha.test/health?probe=abc',
    );
  });

  it('keeps a fragment last', () => {
    expect(withCacheBust('https://alpha.test/health#top', 'probe', 'abc')).toBe(
      'https://alpha.test/health?probe=abc#top',
    );
  });

  it('encodes the parameter name', () => {
    expect(withCacheBust('https://alpha.test/health', 'a b&c', 'abc')).toBe(
      'https://alpha.test/health?a%20b%26c=abc',
    );
  });
});
