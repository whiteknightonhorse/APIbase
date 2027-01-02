/**
 * AP-3: provider-health.job.ts `run()` end-to-end against a fake Prisma
 * client, a fake Redis, and a mocked fetch — the orchestration around the
 * state machine: priority-queue selection (K=5 most overdue), asap
 * out-of-turn handling + flag consumption, and the probe-budget skip path.
 * State-machine correctness itself is covered by
 * provider-health-state-machine.test.ts; this file is about what `run()`
 * does around it.
 *
 * Each test uses jest.isolateModules so the job's module-level `seeded`
 * flag, and the mocked provider-limits.json/@prisma/client, start fresh —
 * otherwise the second test would silently inherit the first test's
 * "already seeded" state (module registries persist across `it()`s in the
 * same file by default).
 */
import { applyPassiveDegradation } from '../../src/jobs/tool-quality.job';

type FakeRedis = ReturnType<typeof createFakeRedis>;
type FakeDb = ReturnType<typeof createFakeDb>;

function createFakeRedis(asapFlags: string[] = []) {
  const strings = new Map<string, string>();
  for (const p of asapFlags) strings.set(`probe:asap:${p}`, '1');
  const hashes = new Map<string, Record<string, string>>();
  const deleted: string[] = [];
  const expires: Array<{ key: string; seconds: number }> = [];
  return {
    expires,
    strings,
    hashes,
    deleted,
    async get(key: string) {
      return strings.get(key) ?? null;
    },
    async setex(key: string, _seconds: number, value: string) {
      strings.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      strings.delete(key);
      deleted.push(key);
      return 1;
    },
    async hmset(key: string, fields: Record<string, string>) {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return 'OK';
    },
    async expire(key: string, seconds: number) {
      expires.push({ key, seconds });
      return 1;
    },
    async incr(key: string) {
      const next = (Number(strings.get(key)) || 0) + 1;
      strings.set(key, String(next));
      return next;
    },
    // Single-page SCAN is enough for a bounded test fixture — real Redis
    // pagination is exercised implicitly by the cursor-loop in
    // scanAsapFlags(), not re-tested here.
    async scan(_cursor: string, _match: string, _pattern: string, _count: string, _n: number) {
      const keys = [...strings.keys()].filter((k) => k.startsWith('probe:asap:'));
      return ['0', keys];
    },
  };
}

function createFakeDb(seedRows: Record<string, Record<string, unknown>> = {}) {
  const statuses = new Map<string, Record<string, unknown>>(Object.entries(seedRows));
  const probeLogs: Array<Record<string, unknown>> = [];
  return {
    statuses,
    probeLogs,
    providerStatus: {
      async createMany({
        data,
        skipDuplicates,
      }: {
        data: Array<Record<string, unknown>>;
        skipDuplicates?: boolean;
      }) {
        for (const d of data) {
          if (skipDuplicates && statuses.has(d.provider as string)) continue;
          statuses.set(d.provider as string, d);
        }
        return { count: data.length };
      },
      async findMany({
        where,
        orderBy,
        take,
      }: {
        where?: { provider?: { in?: string[] }; next_probe_at?: { lte?: Date } };
        orderBy?: { next_probe_at?: 'asc' | 'desc' };
        take?: number;
      }) {
        let rows = [...statuses.values()];
        if (where?.provider?.in) {
          const allow = new Set(where.provider.in);
          rows = rows.filter((r) => allow.has(r.provider as string));
        }
        // T-07/A6: mirrors the real `next_probe_at: { lte: now }` filter added
        // to run()'s findMany call — without this the fake db would silently
        // keep passing every "not yet due" test fixture regardless of what
        // the real WHERE clause does.
        if (where?.next_probe_at?.lte) {
          const cutoff = where.next_probe_at.lte.getTime();
          rows = rows.filter((r) => new Date(r.next_probe_at as string).getTime() <= cutoff);
        }
        if (orderBy?.next_probe_at === 'asc') {
          rows = rows.sort(
            (a, b) =>
              new Date(a.next_probe_at as string).getTime() -
              new Date(b.next_probe_at as string).getTime(),
          );
        }
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => ({ provider: r.provider }));
      },
      async findUnique({ where }: { where: { provider: string } }) {
        return statuses.get(where.provider) ?? null;
      },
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
        return { ...statuses.get(where.provider) };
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
        return { ...next };
      },
    },
    probeLog: {
      async create({ data }: { data: Record<string, unknown> }) {
        probeLogs.push(data);
        return data;
      },
    },
  };
}

const SEVEN_PROVIDERS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'];

function mockProviderLimits(overrides: Record<string, Record<string, unknown>> = {}) {
  const base: Record<string, Record<string, unknown>> = {};
  for (const name of SEVEN_PROVIDERS) {
    base[name] = {
      display_name: name,
      health_url: `https://${name}.test/health`,
      limit_type: 'unlimited',
      free_limit: 0,
      reset_period: 'none',
      ...(overrides[name] ?? {}),
    };
  }
  return base;
}

/** Load a fresh copy of provider-health.job.ts with its own mocked
 *  @prisma/client + provider-limits.json, isolated from any other test. */
function loadJobModule(
  db: FakeDb,
  providerLimits: Record<string, Record<string, unknown>>,
): typeof import('../../src/jobs/provider-health.job') {
  let mod!: typeof import('../../src/jobs/provider-health.job');
  jest.isolateModules(() => {
    jest.doMock('@prisma/client', () => ({ PrismaClient: jest.fn(() => db) }));
    jest.doMock('../../src/config/provider-limits.json', () => providerLimits);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../src/jobs/provider-health.job');
  });
  return mod;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.dontMock('@prisma/client');
  jest.dontMock('../../src/config/provider-limits.json');
  // Restore real time after any test that pinned the clock below — a fake
  // system time leaking into the next test is as bad as not pinning one.
  jest.useRealTimers();
});

/**
 * Pin `Date`/`Date.now()` to a fixed instant for the duration of a test.
 * Only `Date` is faked (timers stay real) so unrelated setTimeout-based
 * retry paths in the code under test aren't affected.
 *
 * AP-3 review fix (Fable, attempt 2): tests that assert a
 * `deterministic_paused_until` pause is still in effect compare a hardcoded
 * `pausedUntil` against `isDeterministicallyPaused`'s `new Date()` call. Left
 * unpinned, that comparison silently flips from true to false the moment the
 * real calendar date catches up to the hardcoded one, and the test starts
 * failing on unchanged, correct code — not proving anything about the pause
 * anymore.
 */
function pinSystemTime(now: Date) {
  jest.useFakeTimers({
    now,
    doNotFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
    ],
  });
}

describe('run() — priority queue + asap out-of-turn (G2)', () => {
  it('probes every asap-flagged provider plus K=5 most overdue from the queue, in order', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));

    const t0 = new Date('2026-09-03T00:00:00Z').getTime();
    const seed: Record<string, Record<string, unknown>> = {};
    // 6 providers staggered most-overdue-first; 'golf' is LEAST overdue but asap-flagged.
    ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'].forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: new Date(t0),
        next_probe_at: new Date(t0 + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      };
    });
    seed.golf = {
      provider: 'golf',
      state: 'HEALTHY',
      state_since: new Date(t0),
      next_probe_at: new Date(t0 + 999_999_000), // far in the future — never picked by the queue alone
      probe_interval_s: 21600,
      consecutive_failures: 0,
    };

    const db = createFakeDb(seed);
    const redis = createFakeRedis(['golf']);
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    const probedProviders = db.probeLogs.map((l) => l.provider);
    // golf (asap, out of turn) + the 5 most-overdue from the queue; foxtrot
    // (6th most overdue) is left for a later tick.
    expect(probedProviders).toEqual(['golf', 'alpha', 'bravo', 'charlie', 'delta', 'echo']);
    expect(probedProviders).not.toContain('foxtrot');

    // the asap flag is consumed once handled, so it doesn't loop forever
    expect(redis.deleted).toContain('probe:asap:golf');
    expect(redis.strings.has('probe:asap:golf')).toBe(false);
  });

  it('T-07/A6: a provider not yet due (next_probe_at in the future) is NOT probed, even with free K slots', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    pinSystemTime(new Date('2026-09-05T12:00:00Z'));

    const now = Date.now();
    const seed: Record<string, Record<string, unknown>> = {
      // one genuinely overdue provider...
      alpha: {
        provider: 'alpha',
        state: 'HEALTHY',
        state_since: new Date(now - 3600_000),
        next_probe_at: new Date(now - 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      },
    };
    // ...and the rest of SEVEN_PROVIDERS NOT yet due (next_probe_at hours in
    // the future, seeded explicitly so ensureSeeded's own "missing provider
    // -> next_probe_at: now" bootstrap doesn't quietly make golf due too) —
    // before this fix these would still fill the other 4 of K=5 free slots
    // purely by sorting ahead of "nothing due at all", re-probing them far
    // sooner than their own computed interval.
    ['bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'].forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: new Date(now - 3600_000),
        next_probe_at: new Date(now + (i + 1) * 3600_000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    const probedProviders = db.probeLogs.map((l) => l.provider);
    expect(probedProviders).toEqual(['alpha']);
  });

  it('seeds provider_status for every configured provider on first run (bootstraps the queue)', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const db = createFakeDb(); // empty — nothing seeded yet
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    for (const name of SEVEN_PROVIDERS) {
      expect(db.statuses.has(name)).toBe(true);
    }
  });

  it('retries seeding on the next tick if the first attempt fails, rather than disabling it forever', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const db = createFakeDb();
    const originalCreateMany = db.providerStatus.createMany.bind(db.providerStatus);
    let calls = 0;
    db.providerStatus.createMany = (async (args: Parameters<typeof originalCreateMany>[0]) => {
      calls++;
      if (calls === 1) throw new Error('transient DB error');
      return originalCreateMany(args);
    }) as typeof originalCreateMany;
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    // First tick: seeding throws, so the whole run() call rejects (matching
    // how the worker's runProviderHealthSafe() wrapper treats any job error).
    await expect(run(redis as never)).rejects.toThrow('transient DB error');
    expect(db.statuses.size).toBe(0);

    // Second tick: seeding must be attempted again, not skipped as
    // "already done".
    await run(redis as never);
    for (const name of SEVEN_PROVIDERS) {
      expect(db.statuses.has(name)).toBe(true);
    }
    expect(calls).toBe(2);
  });
});

describe('run() — probe budget (G2/C0.5)', () => {
  it('a provider already at its daily cap is SKIPPED_BUDGET, not probed, and state is untouched', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const t0 = new Date('2026-09-03T00:00:00Z');
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: t0,
        next_probe_at: new Date(t0.getTime() + i * 1000), // 'alpha' most overdue -> selected first
        probe_interval_s: 21600,
        consecutive_failures: 0,
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    // pre-spend alpha's entire paid budget (4/day) before this tick
    const dateKey = new Date().toISOString().slice(0, 10);
    redis.strings.set(`probe:budget:alpha:${dateKey}`, '4');

    const { run } = loadJobModule(
      db,
      mockProviderLimits({ alpha: { probe: { cost_class: 'paid' } } }),
    );

    await run(redis as never);

    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'suppressed', result: 'SKIPPED_BUDGET' });
    expect(alphaLog?.detail).toBe('budget 5/4 spent');

    // No HTTP call was made for the skipped provider — that's the whole point
    // of the budget (avoid spending the paid call), and the fetch mock
    // returning 200 for everyone would otherwise mask a missed skip.
    const alphaCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('alpha'));
    expect(alphaCalled).toBe(false);

    // state/failure counters are untouched by a skip — only next_probe_at moves.
    expect(db.statuses.get('alpha')).toMatchObject({ state: 'HEALTHY', consecutive_failures: 0 });

    // The usage/limits bookkeeping (existing dashboard consumer) is a ledger
    // count, not an upstream call — it must still run even when the active
    // probe itself was skipped by budget, or the dashboard's per-provider
    // limits cache silently goes stale for anything hitting its cap.
    expect(redis.hashes.has('provider:limits:alpha')).toBe(true);
  });

  it('a probe.max_per_day override in provider-limits.json replaces the cost-class default end to end', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const t0 = new Date('2026-09-03T00:00:00Z');
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: t0,
        next_probe_at: new Date(t0.getTime() + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    // 'free' cost_class would normally cap at 96/day; an explicit override
    // of 1 must be what actually gates this provider.
    const dateKey = new Date().toISOString().slice(0, 10);
    redis.strings.set(`probe:budget:alpha:${dateKey}`, '1');

    const { run } = loadJobModule(db, mockProviderLimits({ alpha: { probe: { max_per_day: 1 } } }));

    await run(redis as never);

    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'suppressed', result: 'SKIPPED_BUDGET' });
    expect(alphaLog?.detail).toBe('budget 2/1 spent');
  });
});

describe('run() — G3.4 emergency polling (AP-5 review fix, Fable ruling-1 #1 on 814-autopilot-limits-burnrate)', () => {
  it('a CRITICAL-risk paid-cost_class provider has its auth probe suppressed and falls back to a free HEAD', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const t0 = new Date('2026-09-03T00:00:00Z');
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: t0,
        next_probe_at: new Date(t0.getTime() + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
        // provider-limit-alerts.py (AP-5) writes this hourly; the burn-rate
        // math itself is exercised by that script's own --selftest, this is
        // only about what provider-health.job.ts DOES once it's written.
        risk: name === 'alpha' ? 'CRITICAL' : 'NORMAL',
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    const { run } = loadJobModule(
      db,
      mockProviderLimits({
        alpha: {
          health_url: 'https://alpha.test/health',
          probe: { cost_class: 'paid', auth_env: 'ALPHA_KEY', url: 'https://alpha.test/usage' },
        },
      }),
    );

    await run(redis as never);

    // The configured paid auth probe (GET /usage) never fired at all.
    const usageCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('/usage'));
    expect(usageCalled).toBe(false);
    // A free HEAD check ran in its place — "passive only + free HEAD" (G3.4).
    const headCalled = fetchMock.mock.calls.some(
      ([url, init]) => String(url).includes('/health') && (init as RequestInit)?.method === 'HEAD',
    );
    expect(headCalled).toBe(true);

    // The suppression itself is a real row written by the code that actually
    // skipped the call — not a claim made by provider-limit-alerts.py, which
    // never suppressed anything itself (Fable ruling-1's exact objection).
    const suppressedLog = db.probeLogs.find(
      (l) => l.provider === 'alpha' && l.kind === 'suppressed',
    );
    expect(suppressedLog).toMatchObject({ result: 'SKIPPED_BUDGET' });
    expect(String(suppressedLog?.detail)).toContain('emergency mode');
    expect(String(suppressedLog?.detail)).toContain('CRITICAL');

    // The free HEAD probe's own OK result still landed as a normal probe_log row.
    const headLog = db.probeLogs.find((l) => l.provider === 'alpha' && l.kind === 'head');
    expect(headLog).toMatchObject({ result: 'OK' });

    // No paid-budget key was ever touched — the paid probe is skipped
    // upstream of the budget check entirely, not counted against it.
    const dateKey = new Date().toISOString().slice(0, 10);
    expect(redis.strings.has(`probe:budget:alpha:${dateKey}`)).toBe(false);
  });

  it('a NORMAL-risk paid-cost_class provider runs its configured auth probe as usual (no false suppression)', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const t0 = new Date('2026-09-03T00:00:00Z');
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: t0,
        next_probe_at: new Date(t0.getTime() + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
        risk: 'NORMAL',
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    const { run } = loadJobModule(
      db,
      mockProviderLimits({
        alpha: {
          health_url: 'https://alpha.test/health',
          probe: { cost_class: 'paid', auth_env: 'ALPHA_KEY', url: 'https://alpha.test/usage' },
        },
      }),
    );

    await run(redis as never);

    const usageCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('/usage'));
    expect(usageCalled).toBe(true);
    const suppressedLog = db.probeLogs.find(
      (l) => l.provider === 'alpha' && l.kind === 'suppressed',
    );
    expect(suppressedLog).toBeUndefined();
  });
});

describe('run() — "401, zero retries" holds even under an asap flag (AP-2 knowledge entry requirement)', () => {
  it('an asap-flagged provider already paused by FAIL_DETERMINISTIC is NOT re-probed', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const now = new Date('2026-09-03T00:00:00Z');
    pinSystemTime(now); // isDeterministicallyPaused compares against a real new Date()
    const pausedUntil = new Date(now.getTime() + 24 * 3600 * 1000); // still 24h out
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: name === 'alpha' ? 'DEGRADED' : 'HEALTHY',
        state_since: now,
        last_probe_result: name === 'alpha' ? 'FAIL_DETERMINISTIC' : 'OK',
        // AP-3 review fix: the guard reads deterministic_paused_until, NOT
        // last_probe_result/next_probe_at (see below) — those two are kept
        // here anyway because they're the realistic post-transition state
        // and other assertions below still check them.
        deterministic_paused_until: name === 'alpha' ? pausedUntil : null,
        next_probe_at: name === 'alpha' ? pausedUntil : new Date(now.getTime() + i * 1000),
        probe_interval_s: name === 'alpha' ? 24 * 3600 : 21600,
        consecutive_failures: name === 'alpha' ? 1 : 0,
      };
    });

    const db = createFakeDb(seed);
    // alpha's own health check firing a fresh ProviderError re-flags it asap,
    // exactly the scenario the guard exists for.
    const redis = createFakeRedis(['alpha']);
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    // No HTTP call at all for the paused provider — a real network probe
    // here IS the "retry a deterministically-impossible call" the boundary
    // forbids, even though this is our health check and not the client's
    // original request.
    const alphaCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('alpha'));
    expect(alphaCalled).toBe(false);

    // The pause itself is untouched — still DEGRADED, still paused 24h out.
    expect(db.statuses.get('alpha')).toMatchObject({
      state: 'DEGRADED',
      last_probe_result: 'FAIL_DETERMINISTIC',
      next_probe_at: pausedUntil,
      deterministic_paused_until: pausedUntil,
    });

    // The suppression is still a row (C0.5), tagged NOINFO — this measurement
    // did not run, which must be distinguishable from one that ran and passed.
    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'suppressed', result: 'NOINFO' });

    // The asap flag is still consumed either way, so it doesn't loop forever.
    expect(redis.deleted).toContain('probe:asap:alpha');
  });
});

describe('AP-3 review fix (Fable, attempt 1) — the FAIL_DETERMINISTIC pause survives the passive step', () => {
  it('a passive FAIL_TRANSIENT write (real 401 traffic on a dead key) does NOT clear deterministic_paused_until, so a later asap tick still makes zero HTTP calls', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;

    const now = new Date('2026-09-03T00:00:00Z');
    pinSystemTime(now); // isDeterministicallyPaused compares against a real new Date()
    const pausedUntil = new Date(now.getTime() + 24 * 3600 * 1000); // set by an earlier active auth-probe 401
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: name === 'alpha' ? 'DEGRADED' : 'HEALTHY',
        state_since: now,
        last_probe_result: name === 'alpha' ? 'FAIL_DETERMINISTIC' : 'OK',
        deterministic_paused_until: name === 'alpha' ? pausedUntil : null,
        next_probe_at: name === 'alpha' ? pausedUntil : new Date(now.getTime() + i * 1000),
        probe_interval_s: name === 'alpha' ? 24 * 3600 : 21600,
        consecutive_failures: name === 'alpha' ? 1 : 0,
      };
    });

    const db = createFakeDb(seed);

    // Step 1 — the passive step (tool-quality.job, runs every 10 min) sees
    // real client traffic against the dead key: every call 401s, well over
    // the 25% error-rate threshold. Its next_probe_at is deliberately set to
    // ALREADY DUE (past) so this exercises recordProbeResult's own
    // deterministic_paused_until guard directly, independent of the
    // separate F1-spacing gate in applyPassiveDegradation (covered by its
    // own tests in tool-quality-passive.test.ts).
    (db as unknown as { $queryRawUnsafe: jest.Mock }).$queryRawUnsafe = jest
      .fn()
      .mockResolvedValue([
        {
          provider: 'alpha',
          total: 40n,
          failed: 40n,
          next_probe_at: new Date(now.getTime() - 1000).toISOString(),
        },
      ]);
    await applyPassiveDegradation(db as never, createFakeRedis() as never, new Set());

    // The passive step DID write — last_probe_result/next_probe_at moved,
    // proving this isn't a no-op that would trivially pass the assertion
    // below for the wrong reason.
    const afterPassive = db.statuses.get('alpha');
    expect(afterPassive).toMatchObject({ last_probe_result: 'FAIL_TRANSIENT' });
    expect((afterPassive?.next_probe_at as Date).getTime()).not.toBe(pausedUntil.getTime());

    // But the pause anchor itself is untouched by that passive write.
    expect((afterPassive?.deterministic_paused_until as Date).getTime()).toBe(
      pausedUntil.getTime(),
    );

    // Step 2 — 10 minutes later, alpha's own client-facing 401s re-flag it
    // asap (AP-2). The pause must still hold: zero HTTP calls.
    const redis = createFakeRedis(['alpha']);
    const { run } = loadJobModule(db, mockProviderLimits());
    await run(redis as never);

    const alphaCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('alpha'));
    expect(alphaCalled).toBe(false);
  });
});

describe('probeHead — T-07/A6: same-tick GET fallback for an ambiguous HEAD failure', () => {
  it('HEAD times out, GET answers 200 fast -> OK, kind=get (measured: autodev HEAD ~8.4s, GET ~0.1s)', async () => {
    const fetchMock = jest.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') {
        return Promise.reject(Object.assign(new DOMException('aborted', 'TimeoutError')));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    globalThis.fetch = fetchMock as never;

    const db = createFakeDb();
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    // Both a HEAD attempt and a GET retry happened, same tick.
    const methods = fetchMock.mock.calls.map(([, init]: [string, RequestInit]) => init?.method);
    expect(methods).toContain('HEAD');
    expect(methods).toContain('GET');

    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'get', result: 'OK' });
    expect(db.statuses.get('alpha')).toMatchObject({ state: 'HEALTHY' });
  });

  it('HEAD answers 500 -> FAIL_TRANSIENT immediately, NO GET retry (a 5xx is an answer, not unreachability)', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 500 }));
    globalThis.fetch = fetchMock as never;

    const db = createFakeDb();
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    // PROBE_K=5 providers probed per tick (not all SEVEN_PROVIDERS) — exactly
    // one HEAD call each, no GET retry for any of them.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    const methods = fetchMock.mock.calls.map(([, init]: [string, RequestInit]) => init?.method);
    expect(methods.every((m) => m === 'HEAD')).toBe(true);

    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'head', result: 'FAIL_TRANSIENT' });
  });

  it('probe.method="GET" (provider-limits.json) skips the HEAD attempt entirely', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as never;

    const db = createFakeDb();
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits({ alpha: { probe: { method: 'GET' } } }));

    await run(redis as never);

    const alphaCall = fetchMock.mock.calls.find(([url]: [string]) => url.includes('alpha'));
    expect(alphaCall?.[1]?.method).toBe('GET');
    const alphaLog = db.probeLogs.find((l) => l.provider === 'alpha');
    expect(alphaLog).toMatchObject({ kind: 'get', result: 'OK' });
  });
});

/**
 * T-0152a: the generic retired-provider mechanism (ruling-1 on
 * 0152-gdelt-deprecation-assess-and-plan) — a provider marked `retired` in
 * provider-limits.json must be skipped on all three paths AP-3 can reach a
 * provider through: ensureSeeded's bootstrap, the priority-queue tick
 * selection, and the asap out-of-turn flag path. No real provider is marked
 * retired anywhere in this repo by this task — `alpha` here is purely a
 * SEVEN_PROVIDERS test fixture (mockProviderLimits), never gdelt.
 */
describe('run() — retired provider is skipped on every path (T-0152a)', () => {
  const RETIRED_ALPHA = {
    alpha: { retired: { since: '2026-09-21', task: 'T-0152a', reason: 'selftest fixture' } },
  };

  it('ensureSeeded() does not create a provider_status row for a retired provider', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const db = createFakeDb(); // empty — nothing seeded yet
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits(RETIRED_ALPHA));

    await run(redis as never);

    expect(db.statuses.has('alpha')).toBe(false);
    for (const name of SEVEN_PROVIDERS.filter((n) => n !== 'alpha')) {
      expect(db.statuses.has(name)).toBe(true);
    }
  });

  it('a retired provider with a pre-existing overdue row is never selected for a tick', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const t0 = new Date('2026-09-03T00:00:00Z').getTime();
    const seed: Record<string, Record<string, unknown>> = {};
    // All 7 providers already seeded and overdue — 'alpha' (retired) is the
    // MOST overdue of all, so if the retired-skip weren't wired into the
    // queue's own provider list (not just ensureSeeded), it would still win
    // a slot on overdue-ness alone.
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: new Date(t0),
        next_probe_at: new Date(t0 - 999_000 + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      };
    });

    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits(RETIRED_ALPHA));

    await run(redis as never);

    const probedProviders = db.probeLogs.map((l) => l.provider);
    expect(probedProviders).not.toContain('alpha');
    // PROBE_K=5, and only 6 active providers compete for those slots now —
    // still exactly 5, all from the non-retired pool.
    expect(probedProviders).toHaveLength(5);
    expect(probedProviders.every((p) => p !== 'alpha')).toBe(true);
  });

  it('a stale asap flag for a retired provider is dropped silently — never probed, flag deleted, no crash', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;
    // Flag was set (e.g. by BaseAdapter on a live ProviderError) BEFORE
    // 'alpha' was retired — this simulates it still sitting in Redis after.
    const db = createFakeDb();
    const redis = createFakeRedis(['alpha']);
    const { run } = loadJobModule(db, mockProviderLimits(RETIRED_ALPHA));

    await run(redis as never);

    const probedProviders = db.probeLogs.map((l) => l.provider);
    expect(probedProviders).not.toContain('alpha');
    const alphaCalled = fetchMock.mock.calls.some(([url]) => String(url).includes('alpha'));
    expect(alphaCalled).toBe(false);
    // the stale flag must not survive the tick (would otherwise re-trigger
    // every 2-minute tick forever, never actually doing anything)
    expect(redis.deleted).toContain('probe:asap:alpha');
    expect(redis.strings.has('probe:asap:alpha')).toBe(false);
  });

  it('T-0360: provider:health TTL is max(7200, 2 x the probe_interval_s written to provider_status)', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const t0 = Date.now();
    const db = createFakeDb({
      alpha: {
        provider: 'alpha',
        state: 'HEALTHY',
        state_since: new Date(t0 - 3600_000),
        next_probe_at: new Date(t0 - 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
      },
    });
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits());

    await run(redis as never);

    const written = db.statuses.get('alpha')?.probe_interval_s as number;
    expect(written).toBeGreaterThan(0);
    const alpha = redis.expires.filter((e) => e.key === 'provider:health:alpha');
    expect(alpha).toHaveLength(1);
    expect(alpha[0].seconds).toBe(Math.max(7200, 2 * written));
  });
});

describe('run() — optional-key auth probe (T-0701)', () => {
  const KEY_ENV = 'T0701_OPTIONAL_KEY';
  const PROBE_URL = 'https://alpha.test/keyed';

  async function runAlpha(probe: Record<string, unknown>) {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock;
    const t0 = new Date('2026-09-03T00:00:00Z');
    const seed: Record<string, Record<string, unknown>> = {};
    SEVEN_PROVIDERS.forEach((name, i) => {
      seed[name] = {
        provider: name,
        state: 'HEALTHY',
        state_since: t0,
        next_probe_at: new Date(t0.getTime() + i * 1000),
        probe_interval_s: 21600,
        consecutive_failures: 0,
        risk: 'NORMAL',
      };
    });
    const db = createFakeDb(seed);
    const redis = createFakeRedis();
    const { run } = loadJobModule(
      db,
      mockProviderLimits({ alpha: { health_url: 'https://alpha.test/health', probe } }),
    );
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    await run(redis as never);
    return { fetchMock, db, timeoutSpy };
  }

  afterEach(() => {
    delete process.env[KEY_ENV];
    jest.restoreAllMocks();
  });

  const optionalProbe = {
    url: PROBE_URL,
    auth_env: KEY_ENV,
    auth_header: 'x-api-key',
    auth_optional: true,
  };

  it('env set: one GET to probe.url carrying x-api-key, kind auth', async () => {
    process.env[KEY_ENV] = 'test-key-value';
    const { fetchMock, db } = await runAlpha(optionalProbe);
    const calls = fetchMock.mock.calls.filter(([u]) => String(u) === PROBE_URL);
    expect(calls).toHaveLength(1);
    const init = calls[0][1] as RequestInit;
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('test-key-value');
    expect(db.probeLogs.some((l) => l.provider === 'alpha' && l.kind === 'auth')).toBe(true);
  });

  it('env empty: no x-api-key header, achievability probe on health_url', async () => {
    const { fetchMock, db } = await runAlpha(optionalProbe);
    expect(fetchMock.mock.calls.some(([u]) => String(u) === PROBE_URL)).toBe(false);
    const withKey = fetchMock.mock.calls.filter(([, init]) =>
      Object.keys(((init as RequestInit)?.headers ?? {}) as Record<string, string>).includes(
        'x-api-key',
      ),
    );
    expect(withKey).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('alpha.test/health'))).toBe(true);
    expect(db.probeLogs.some((l) => l.provider === 'alpha' && l.kind === 'auth')).toBe(false);
  });

  it('auth_optional absent and env empty: probeAuth still runs', async () => {
    const { fetchMock, db } = await runAlpha({
      url: PROBE_URL,
      auth_env: KEY_ENV,
      auth_header: 'x-api-key',
    });
    expect(fetchMock.mock.calls.some(([u]) => String(u) === PROBE_URL)).toBe(true);
    expect(db.probeLogs.some((l) => l.provider === 'alpha' && l.kind === 'auth')).toBe(true);
  });

  it('probeAuth passes probe.timeout_ms (10000) to the fetch timeout', async () => {
    process.env[KEY_ENV] = 'test-key-value';
    const { timeoutSpy } = await runAlpha({ ...optionalProbe, timeout_ms: 10000 });
    expect(timeoutSpy).toHaveBeenCalledWith(10000);
  });
});

describe('run() - probe.observe (T-1113)', () => {
  const KEY_ENV = 'T1113_OBSERVE_KEY';

  afterEach(() => {
    delete process.env[KEY_ENV];
  });

  async function runAlpha(probe: Record<string, unknown>, status: number) {
    globalThis.fetch = jest.fn().mockResolvedValue(new Response(null, { status }));
    const db = createFakeDb();
    const { run } = loadJobModule(db, mockProviderLimits({ alpha: { probe } }));
    await run(createFakeRedis() as never);
    return {
      log: db.probeLogs.find((l) => l.provider === 'alpha'),
      row: db.statuses.get('alpha'),
    };
  }

  it('head path: the would-be verdict goes to probe_log, the provider stays HEALTHY', async () => {
    const { log, row } = await runAlpha(
      { method: 'GET', expect_status: [200], observe: true },
      403,
    );
    expect(log).toMatchObject({
      kind: 'get',
      http_status: 403,
      result: 'OK',
      detail: 'observe: 403 would be FAIL_DETERMINISTIC',
    });
    expect(row).toMatchObject({ state: 'HEALTHY', deterministic_paused_until: null });
    expect(row?.state_reason).toBeUndefined();
  });

  it('auth path: a 401 with the configured key is recorded, not applied', async () => {
    process.env[KEY_ENV] = 'test-key-value';
    const { log } = await runAlpha(
      { url: 'https://alpha.test/keyed', auth_env: KEY_ENV, expect_status: [200], observe: true },
      401,
    );
    expect(log).toMatchObject({
      kind: 'auth',
      result: 'OK',
      detail: 'observe: 401 would be FAIL_DETERMINISTIC',
    });
  });

  it('control: without observe the same head-path entry is enforced', async () => {
    const { log } = await runAlpha({ method: 'GET', expect_status: [200] }, 403);
    expect(log).toMatchObject({
      result: 'FAIL_DETERMINISTIC',
      detail: '403 not in expect_status [200]',
    });
  });
});

describe('run() - probe.cache_bust (T-1249)', () => {
  const HEALTH_URL = 'https://alpha.test/health';
  const PROBE = { method: 'GET', expect_status: [200], cache_bust: 'probe' };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function runAlpha(probe: Record<string, unknown>, status: number, ticks = 1) {
    const fetchMock = jest.fn().mockResolvedValue(new Response(null, { status }));
    globalThis.fetch = fetchMock;
    const db = createFakeDb();
    const redis = createFakeRedis();
    const { run } = loadJobModule(db, mockProviderLimits({ alpha: { probe } }));
    const nowSpy = jest.spyOn(Date, 'now');
    for (let tick = 1; tick <= ticks; tick++) {
      nowSpy.mockReturnValue(tick * 1_000_000);
      const row = db.statuses.get('alpha');
      if (row) row.next_probe_at = new Date(0); // due again
      await run(redis as never);
    }
    return {
      urls: fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('alpha')),
      log: db.probeLogs.find((l) => l.provider === 'alpha'),
    };
  }

  it('each tick fetches a URL with a new value of the parameter', async () => {
    const { urls } = await runAlpha(PROBE, 200, 2);
    expect(urls).toHaveLength(2);
    for (const u of urls) expect(u).toMatch(/[?&]probe=[0-9a-z]+$/);
    expect(urls[0]).not.toBe(urls[1]);
  });

  it('an origin 503 is recorded as get / FAIL_TRANSIENT', async () => {
    const { log } = await runAlpha(PROBE, 503);
    expect(log).toMatchObject({ kind: 'get', result: 'FAIL_TRANSIENT' });
  });

  it('control: without cache_bust the fetch URL is the health_url', async () => {
    const { urls } = await runAlpha({ method: 'GET', expect_status: [200] }, 200);
    expect(urls).toEqual([HEALTH_URL]);
  });
});

describe('run() - 206 on the Range retry and 410 Gone (T-1294)', () => {
  async function runAlpha(
    overrides: Record<string, unknown>,
    headTimesOut: boolean,
    status: number,
  ) {
    globalThis.fetch = jest.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (headTimesOut && init?.method === 'HEAD') {
        return Promise.reject(new DOMException('aborted', 'TimeoutError'));
      }
      return Promise.resolve(new Response(null, { status }));
    }) as never;
    const db = createFakeDb();
    const { run } = loadJobModule(db, mockProviderLimits({ alpha: overrides }));
    await run(createFakeRedis() as never);
    return {
      log: db.probeLogs.find((l) => l.provider === 'alpha'),
      row: db.statuses.get('alpha'),
    };
  }

  it('HEAD times out, GET answers 206: expect_status [200] is met', async () => {
    const { log } = await runAlpha({ probe: { expect_status: [200] } }, true, 206);
    expect(log).toMatchObject({ kind: 'get', http_status: 206, result: 'OK' });
  });

  it('control: a 206 to the initial GET, which sends no Range, is still a mismatch', async () => {
    const { log } = await runAlpha({ probe: { method: 'GET', expect_status: [200] } }, false, 206);
    expect(log).toMatchObject({
      result: 'FAIL_DETERMINISTIC',
      detail: '206 not in expect_status [200]',
    });
  });

  it('no probe block, HEAD answers 410: FAIL_DETERMINISTIC with detail 410 Gone', async () => {
    const { log, row } = await runAlpha({}, false, 410);
    expect(log).toMatchObject({
      kind: 'head',
      http_status: 410,
      result: 'FAIL_DETERMINISTIC',
      detail: '410 Gone',
    });
    expect(row?.state_reason).toBe('410 Gone');
  });
});
