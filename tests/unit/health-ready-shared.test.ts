/**
 * T-1270: GET /health/ready shares one readiness check per second. The check is observed
 * through its Postgres query: one query means one run of getReadiness.
 */
const mockQuery = jest.fn();

jest.mock('pg', () => ({
  Pool: class {
    on(): void {}
    async connect() {
      return { query: mockQuery, release: () => {} };
    }
  },
}));
jest.mock('ioredis', () => ({
  __esModule: true,
  default: class {
    status = 'ready';
    on(): void {}
    async ping() {
      return 'PONG';
    }
  },
}));
jest.mock('../../src/config', () => ({ config: { DATABASE_URL: 'db', REDIS_URL: 'redis' } }));
jest.mock('../../src/config/logger', () => ({ logger: { warn: jest.fn() } }));
jest.mock('../../src/services/prisma.service', () => ({}));
jest.mock('../../src/services/redis.service', () => ({}));
jest.mock('../../src/jobs/refund-payout.job', () => ({}));
jest.mock('../../src/refunds/refund-chains', () => ({}));

import type { Request, Response } from 'express';
import { healthRouter } from '../../src/routes/health.router';
import { getReadinessShared } from '../../src/services/health.service';

async function callReadyRoute(): Promise<{ code: number; body: unknown }> {
  const layer = healthRouter.stack.find((l) => l.route?.path === '/health/ready');
  const out = { code: 0, body: undefined as unknown };
  const res = {
    status(code: number) {
      out.code = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  };
  await layer!.route!.stack[0].handle({} as Request, res as unknown as Response, jest.fn());
  return out;
}

describe('shared readiness check', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  afterEach(async () => {
    // Let the share time of this case run out before the next one.
    await jest.advanceTimersByTimeAsync(5000);
    jest.useRealTimers();
  });

  it('50 concurrent calls run the check once', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => getReadinessShared()));
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.status === 'ready')).toBe(true);
  });

  it('reuses the result at 999 ms and checks again at 1001 ms', async () => {
    // A slow check: the share time counts from its finish, not from its start.
    mockQuery.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 150)));
    const first = getReadinessShared();
    await jest.advanceTimersByTimeAsync(150);
    await first;

    await jest.advanceTimersByTimeAsync(999);
    await getReadinessShared();
    expect(mockQuery).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2);
    await getReadinessShared();
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('route: a not_ready result is shared and answers 503, then recovers', async () => {
    mockQuery.mockRejectedValueOnce(new Error('down'));
    const notReady = {
      code: 503,
      body: { status: 'not_ready', checks: { postgresql: false, redis: true, config: true } },
    };
    expect(await callReadyRoute()).toEqual(notReady);
    await jest.advanceTimersByTimeAsync(999);
    expect(await callReadyRoute()).toEqual(notReady);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2);
    expect((await callReadyRoute()).code).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });
});
