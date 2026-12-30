/**
 * T-1220: the weekly payout gauge is restored from Redis at worker boot.
 */
const get = jest.fn();
jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: jest.fn() }));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ get }),
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { LAST_RUN_KEY, seedLastRunGauge } from '../../src/jobs/refund-payout.job';
import { refundPayoutLastRunTimestamp } from '../../src/services/metrics.service';

const gauge = async (): Promise<number> =>
  (await refundPayoutLastRunTimestamp.get()).values[0].value;

beforeEach(() => {
  get.mockReset();
  refundPayoutLastRunTimestamp.set(0);
});

describe('seedLastRunGauge', () => {
  it('sets the gauge to the time of the stored run', async () => {
    get.mockResolvedValue(JSON.stringify({ at: '2026-12-28T07:00:05.000Z', sent: 1 }));
    await seedLastRunGauge();
    expect(get).toHaveBeenCalledWith(LAST_RUN_KEY);
    expect(await gauge()).toBe(Date.parse('2026-12-28T07:00:05.000Z') / 1000);
  });

  it.each([
    ['a missing key', null],
    ['broken JSON', '{"at":'],
    ['JSON null', 'null'],
    ['a non-date at', '{"at":"yesterday"}'],
    ['a numeric at', '{"at":5}'],
  ])('leaves the gauge untouched on %s', async (_name, stored) => {
    refundPayoutLastRunTimestamp.set(7);
    get.mockResolvedValue(stored);
    await expect(seedLastRunGauge()).resolves.toBeUndefined();
    expect(await gauge()).toBe(7);
  });

  it('does not throw when Redis fails', async () => {
    get.mockRejectedValue(new Error('down'));
    await expect(seedLastRunGauge()).resolves.toBeUndefined();
    expect(await gauge()).toBe(0);
  });
});
