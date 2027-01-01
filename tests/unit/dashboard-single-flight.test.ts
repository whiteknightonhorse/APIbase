/**
 * HOST-LOAD-1209 (T-1280): GET /api/v1/dashboard builds its answer once at a time, serves the last
 * answer for up to 900 s while it rebuilds, and limits each caller to 60 requests a minute.
 */

jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: jest.fn(),
}));

const mockStore = new Map<string, string>();
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: jest.fn().mockResolvedValue({
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockStore.set(key, value);
      return 'OK';
    },
    hgetall: async () => ({}),
  }),
}));

import express from 'express';
import type { AddressInfo } from 'node:net';
import { getDashboardData } from '../../src/services/dashboard.service';
import { getPrisma } from '../../src/services/prisma.service';
import { dashboardRouter } from '../../src/routes/dashboard.router';

const KEY = 'dashboard:data:v2';
const mockQuery = jest.fn();

beforeEach(() => {
  mockStore.clear();
  mockQuery.mockReset();
  mockQuery.mockResolvedValue([]);
  (getPrisma as jest.Mock).mockReturnValue({ $queryRawUnsafe: mockQuery });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function store(ageS: number): string {
  const generatedAt = new Date(Date.now() - ageS * 1000).toISOString();
  mockStore.set(KEY, JSON.stringify({ generated_at: generatedAt, providers: [] }));
  return generatedAt;
}

/** A query that stays open until the test releases it. */
function holdQuery(): { release: () => void } {
  const held = { release: () => {} };
  mockQuery.mockImplementation(
    () =>
      new Promise((resolve) => {
        held.release = () => resolve([]);
      }),
  );
  return held;
}

const calls = (n: number) => Array.from({ length: n }, () => getDashboardData());

describe('getDashboardData: one build at a time', () => {
  it('nothing stored, 20 calls at once -> one query, 20 equal answers', async () => {
    const answers = await Promise.all(calls(20));
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(answers).toHaveLength(20);
    for (const a of answers) expect(a).toEqual(answers[0]);
  });

  it('stored, age 10 s -> no query, the stored answer', async () => {
    const generatedAt = store(10);
    const answer = await getDashboardData();
    expect(answer.generated_at).toBe(generatedAt);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('stored, age 300 s -> the stored answer before the build resolves, then the key holds the new one', async () => {
    const generatedAt = store(300);
    const held = holdQuery();
    const answer = await getDashboardData();
    expect(answer.generated_at).toBe(generatedAt);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockStore.get(KEY) as string).generated_at).toBe(generatedAt);
    held.release();
    await settle();
    const stored = JSON.parse(mockStore.get(KEY) as string);
    expect(Date.parse(stored.generated_at)).toBeGreaterThan(Date.parse(generatedAt));
  });

  it('stored, age 300 s, 20 calls at once -> one query', async () => {
    const generatedAt = store(300);
    const held = holdQuery();
    const answers = await Promise.all(calls(20));
    for (const a of answers) expect(a.generated_at).toBe(generatedAt);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    held.release();
    await settle();
  });

  it('stored, age 1000 s -> the call waits and returns the new answer', async () => {
    const generatedAt = store(1000);
    const answer = await getDashboardData();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(Date.parse(answer.generated_at)).toBeGreaterThan(Date.parse(generatedAt));
  });

  it('nothing stored, the build rejects, 5 calls at once -> all reject, one query; the next call builds again', async () => {
    mockQuery.mockRejectedValue(new Error('pg down'));
    const results = await Promise.allSettled(calls(5));
    expect(results.map((r) => r.status)).toEqual(Array(5).fill('rejected'));
    expect(mockQuery).toHaveBeenCalledTimes(1);
    await expect(getDashboardData()).rejects.toThrow('pg down');
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('stored, age 300 s, the build rejects -> still the stored answer, no unhandled rejection', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    const generatedAt = store(300);
    mockQuery.mockRejectedValue(new Error('pg down'));
    const answer = await getDashboardData();
    await settle();
    process.off('unhandledRejection', unhandled);
    expect(answer.generated_at).toBe(generatedAt);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

// The three cases share one server and one limiter window, and run in this order.
describe('dashboard router: age headers and rate limit', () => {
  let server: ReturnType<ReturnType<typeof express>['listen']>;

  beforeAll(() => {
    const app = express();
    app.use(dashboardRouter);
    server = app.listen(0);
  });

  afterAll(() => {
    server.close();
  });

  const request = async () => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/dashboard`);
    return { res, body: (await res.json()) as { error?: string } };
  };

  it('an answer of age 300 s -> Age: 300 and Cache-Control: public, max-age=0', async () => {
    const held = holdQuery();
    store(300);
    const { res } = await request();
    expect(res.headers.get('age')).toBe('300');
    expect(res.headers.get('cache-control')).toBe('public, max-age=0');
    held.release();
    await settle();
  });

  it('an answer of age 10 s -> max-age=50', async () => {
    store(10);
    const { res } = await request();
    expect(res.headers.get('age')).toBe('10');
    expect(res.headers.get('cache-control')).toBe('public, max-age=50');
  });

  it('the 61st request of one minute from one address -> 429 with error: rate_limited', async () => {
    store(10);
    for (let i = 3; i <= 60; i++) expect((await request()).res.status).toBe(200);
    const { res, body } = await request();
    expect(res.status).toBe(429);
    expect(body.error).toBe('rate_limited');
  });
});
