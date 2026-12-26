/**
 * T-1094: the job wrapper of the dispute verdict lane. A failed pass is a failed job run and the
 * third failure in a row writes one outbox alert. Redis, Postgres, Base and GenLayer are fakes.
 */
jest.mock('../../src/config/logger', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/config/x402.config', () => ({
  getX402Config: () => ({ paymentAddress: '0x' + '5'.repeat(40), usdcAddress: '0x0' }),
}));
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: jest.fn() }));
jest.mock('../../src/services/redis.service', () => ({ ensureRedisConnected: jest.fn() }));
jest.mock('../../src/payments/base-transport', () => ({ baseTransport: jest.fn() }));
jest.mock('viem', () => ({ ...jest.requireActual('viem'), createPublicClient: jest.fn() }));
jest.mock('../../src/genlayer/gen-client', () => ({
  makeReadClient: jest.fn(async () => ({})),
  makeWriteClient: jest.fn(),
  sendWrite: jest.fn(),
}));
jest.mock('../../src/genlayer/gen-call', () => ({ genCall: jest.fn() }));

import { runDisputeVerdictsSafe } from '../../src/jobs/dispute-verdicts.job';
import { logger } from '../../src/config/logger';
import { genCall } from '../../src/genlayer/gen-call';
import { baseTransport } from '../../src/payments/base-transport';
import { getPrisma } from '../../src/services/prisma.service';
import { ensureRedisConnected } from '../../src/services/redis.service';

const LOCK = 'dispute:verdicts:run';
const STREAK = 'dispute:verdicts:fail_streak';

const store = new Map<string, string>();
const ttl = new Map<string, number>();
const redis = {
  set: jest.fn(async (k: string, v: string) => {
    if (store.has(k)) return null;
    store.set(k, v);
    return 'OK';
  }),
  del: jest.fn(async (k: string) => void store.delete(k)),
  incr: jest.fn(async (k: string) => {
    const n = Number(store.get(k) ?? 0) + 1;
    store.set(k, String(n));
    return n;
  }),
  expire: jest.fn(async (k: string, s: number) => void ttl.set(k, s)),
};
const outboxCreate = jest.fn();
const alerts = () => outboxCreate.mock.calls.map((c) => c[0].data.payload);

const healthy = () => jest.mocked(genCall).mockResolvedValue('[]');
const failing = () => jest.mocked(genCall).mockRejectedValue(new Error('rpc down'));

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  ttl.clear();
  process.env.GL_DISPUTE_CONTRACT = '0x' + '1'.repeat(40);
  process.env.GL_DISPUTE_PAYMENT_CONTRACT = '';
  process.env.GL_DISPUTE_KEY = '';
  jest.mocked(ensureRedisConnected).mockResolvedValue(redis as never);
  jest.mocked(getPrisma).mockReturnValue({
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe: async () => [],
    outbox: { create: outboxCreate },
  } as never);
});
afterAll(() => {
  process.env = savedEnv;
});

describe('T-1094: dispute verdict job', () => {
  it('c: a failing pass rejects after the lock is released', async () => {
    failing();
    let lockHeldAtRejection: boolean | undefined;
    const err = await runDisputeVerdictsSafe().then(
      () => null,
      (e: Error) => {
        lockHeldAtRejection = store.has(LOCK);
        return e;
      },
    );
    expect(err?.message).toBe('dispute verdict pass failed: rpc down');
    expect(redis.del).toHaveBeenCalledWith(LOCK);
    expect(lockHeldAtRejection).toBe(false);
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'dispute verdict pass done');
  });

  it('c: an exception outside the pass is logged and rejects the same way', async () => {
    jest.mocked(baseTransport).mockImplementationOnce(() => {
      throw new Error('no transport');
    });
    await expect(runDisputeVerdictsSafe()).rejects.toThrow(
      'dispute verdict pass failed: no transport',
    );
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'dispute verdict run failed');
    expect(store.get(STREAK)).toBe('1');
    expect(store.has(LOCK)).toBe(false);
  });

  it('d: the third failure in a row writes one alert; a healthy pass restarts the count', async () => {
    const fail = async (n: number) => {
      failing();
      for (let i = 0; i < n; i++) await expect(runDisputeVerdictsSafe()).rejects.toThrow();
    };
    await fail(2);
    expect(alerts()).toEqual([]);
    await fail(1);
    expect(alerts()).toEqual([
      { kind: 'dispute_lane_unreachable', severity: 'warning', passes: 3, error: 'rpc down' },
    ]);
    expect(outboxCreate.mock.calls[0][0].data.event_type).toBe('refund_alert');
    expect(ttl.get(STREAK)).toBe(86400);
    await fail(2);
    expect(alerts()).toHaveLength(1);
    healthy();
    await expect(runDisputeVerdictsSafe()).resolves.toMatchObject({ judged: 0 });
    expect(store.has(STREAK)).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(expect.anything(), 'dispute verdict pass done');
    await fail(3);
    expect(alerts()).toHaveLength(2);
  });

  it('e: a disabled lane resolves null and touches nothing', async () => {
    process.env.GL_DISPUTE_CONTRACT = '';
    store.set(STREAK, '2');
    await expect(runDisputeVerdictsSafe()).resolves.toBeNull();
    expect(store.get(STREAK)).toBe('2');
    expect(ensureRedisConnected).not.toHaveBeenCalled();
    expect(alerts()).toEqual([]);
  });

  it('f: a busy lock resolves null and leaves the streak', async () => {
    failing();
    store.set(LOCK, 'other');
    store.set(STREAK, '2');
    await expect(runDisputeVerdictsSafe()).resolves.toBeNull();
    expect(store.get(STREAK)).toBe('2');
    expect(store.get(LOCK)).toBe('other');
    expect(alerts()).toEqual([]);
  });

  it('g: Redis that cannot connect rejects with an error that names Redis', async () => {
    jest.mocked(ensureRedisConnected).mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(runDisputeVerdictsSafe()).rejects.toThrow(/redis/i);
  });

  it('g: a lock command that fails rejects with an error that names Redis', async () => {
    redis.set.mockRejectedValueOnce(new Error('Connection is closed.'));
    await expect(runDisputeVerdictsSafe()).rejects.toThrow(/redis/i);
    expect(genCall).not.toHaveBeenCalled();
  });
});
