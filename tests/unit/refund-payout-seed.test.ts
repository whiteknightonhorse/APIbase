/**
 * T-1220: the weekly payout gauge is restored from Redis at worker boot.
 */
const get = jest.fn();
jest.mock('../../src/config', () => ({ config: {} }));
const mockQueryRaw = jest.fn();
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({ $queryRaw: mockQueryRaw }),
}));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ get }),
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { LAST_RUN_KEY, makePrismaStore, seedLastRunGauge } from '../../src/jobs/refund-payout.job';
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

describe('owedRows', () => {
  it('reads the note of each owed row and marks the seller-held ones', async () => {
    const base = { payer: '0xa', amount_usd: '1', detected_at: '2026-12-28T07:00:05.000Z' };
    mockQueryRaw.mockResolvedValue([
      { ...base, refund_id: 'r1', note: { tool_id: 'shop.order.pay' } },
      { ...base, refund_id: 'r2', note: { tool_id: 'weather.current' } },
    ]);
    const rows = await makePrismaStore().owedRows('tempo');
    expect(rows.map((r) => r.seller_held)).toEqual([true, false]);
    expect((mockQueryRaw.mock.calls[0][0] as string[]).join('?')).toMatch(
      /SELECT[^]*\bnote\b[^]*FROM/,
    );
  });
});
