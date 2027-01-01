/**
 * T-1264: a probe block may set spaced attempts, for a provider whose adapter
 * retries a 5xx the same way; one probe_log row per probe, not per attempt.
 */
import { probeAttempts } from '../../src/jobs/provider-health.job';
import limits from '../../src/config/provider-limits.json';

type Row = Record<string, unknown>;

/** Runs one health tick for a single GET-probed provider whose upstream answers
 *  the given statuses in order (the last one repeats). */
async function tick(statuses: number[], attempts?: number) {
  const probeLogs: Row[] = [];
  const row: Row = {
    provider: 'alpha',
    state: 'HEALTHY',
    consecutive_failures: 0,
    probe_interval_s: 21600,
  };
  const db = {
    providerStatus: {
      createMany: async () => ({ count: 0 }),
      findMany: async () => [row],
      findUnique: async () => row,
      upsert: async () => row,
      update: async () => row,
    },
    probeLog: {
      create: async ({ data }: { data: Row }) => {
        probeLogs.push(data);
        return data;
      },
    },
  };
  const redis = {
    scan: async () => ['0', []],
    incr: async () => 1,
    expire: async () => 1,
    get: async () => null,
    setex: async () => 'OK',
    del: async () => 1,
    hmset: async () => 'OK',
  };
  const providers = {
    alpha: {
      display_name: 'alpha',
      health_url: 'https://alpha.test/health',
      limit_type: 'unlimited',
      free_limit: 0,
      reset_period: 'none',
      probe: { method: 'GET', expect_status: [200], ...(attempts ? { attempts } : {}) },
    },
  };

  let mod!: typeof import('../../src/jobs/provider-health.job');
  jest.isolateModules(() => {
    jest.doMock('@prisma/client', () => ({ PrismaClient: jest.fn(() => db) }));
    jest.doMock('../../src/config/provider-limits.json', () => providers);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../src/jobs/provider-health.job');
  });

  const calledAt: number[] = [];
  const fetchMock = jest.fn(async () => {
    const status = statuses[Math.min(calledAt.length, statuses.length - 1)];
    calledAt.push(Date.now());
    return new Response(null, { status });
  });
  globalThis.fetch = fetchMock as never;

  jest.useFakeTimers();
  const done = mod.run(redis as never);
  await jest.advanceTimersByTimeAsync(10_000);
  await done;

  const waits = calledAt.slice(1).map((t, i) => t - calledAt[i]);
  return { probeLogs, fetchMock, waits };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.useRealTimers();
  jest.dontMock('@prisma/client');
  jest.dontMock('../../src/config/provider-limits.json');
});

describe('spaced probe attempts (T-1264)', () => {
  it('P1 probeAttempts is an integer from 1 to 3', () => {
    expect(probeAttempts()).toBe(1);
    expect(probeAttempts({ attempts: 0 })).toBe(1);
    expect(probeAttempts({ attempts: 3 })).toBe(3);
    expect(probeAttempts({ attempts: 9 })).toBe(3);
    expect(probeAttempts({ attempts: '3' as unknown as number })).toBe(1);
  });

  it('P2 503, 503, 200 is OK after three calls, 1000 and 2000 ms apart', async () => {
    const { probeLogs, fetchMock, waits } = await tick([503, 503, 200], 3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
    expect(probeLogs).toHaveLength(1);
    expect(probeLogs[0]).toMatchObject({ result: 'OK', http_status: 200 });
    expect(probeLogs[0].detail).toMatch(/ \(attempt 3 of 3\)$/);
  });

  it('P3 three 503 answers write one FAIL_TRANSIENT row', async () => {
    const { probeLogs, fetchMock } = await tick([503], 3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(probeLogs).toHaveLength(1);
    expect(probeLogs[0]).toMatchObject({ result: 'FAIL_TRANSIENT', http_status: 503 });
  });

  it('P4 without attempts one 503 is one call', async () => {
    const { probeLogs, fetchMock } = await tick([503]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probeLogs[0]).toMatchObject({ result: 'FAIL_TRANSIENT', detail: null });
  });

  it('P5 a 404 is not repeated', async () => {
    const { probeLogs, fetchMock } = await tick([404], 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probeLogs[0]).toMatchObject({ result: 'FAIL_DETERMINISTIC', http_status: 404 });
  });

  it('P6 the music entry makes three attempts', () => {
    expect((limits.music.probe as { attempts?: number }).attempts).toBe(3);
  });
});
