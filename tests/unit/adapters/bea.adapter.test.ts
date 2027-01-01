jest.mock('../../../src/config/provider-limits.json', () => ({
  bea: { limit_type: 'unlimited' },
}));

const fakeRedis = {
  async del() {
    return 1;
  },
  async hmset() {
    return 'OK';
  },
  async expire() {
    return 1;
  },
  async setex() {
    return 'OK';
  },
};
jest.mock('../../../src/services/redis.service', () => ({
  getSharedRedis: () => fakeRedis,
}));

import { BeaAdapter, nipaYear } from '../../../src/adapters/bea';
import { ProviderErrorCode } from '../../../src/types/provider';

const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-27T12:00:00Z'), advanceTimers: true });
});
afterEach(() => {
  jest.useRealTimers();
});

const OK_BODY = { BEAAPI: { Results: { Data: [] } } };

async function urlFor(toolId: string, params: Record<string, unknown>): Promise<string> {
  const fetchMock = jest
    .fn()
    .mockImplementation(async () => new Response(JSON.stringify(OK_BODY), { status: 200 }));
  globalThis.fetch = fetchMock;
  await new BeaAdapter('k1').call({ toolId, params, requestId: 'r1' });
  return String(fetchMock.mock.calls[0][0]);
}

describe('BeaAdapter NIPA years', () => {
  it('B1 bea.gdp with no params sends computed years, not LAST5', async () => {
    const url = await urlFor('bea.gdp', {});
    expect(url).toContain('TableName=T10101');
    expect(url).toContain('Year=2022%2C2023%2C2024%2C2025%2C2026');
    expect(url).not.toContain('LAST5');
  });

  it('B2 bea.personal_income with "last10" sends ten years', async () => {
    const url = await urlFor('bea.personal_income', { year: 'last10' });
    expect(url).toContain('TableName=T20100');
    expect(url).toContain(
      `Year=${encodeURIComponent('2017,2018,2019,2020,2021,2022,2023,2024,2025,2026')}&`,
    );
  });

  it.each(['ALL', 'x'])('B3 year %s sends Year=X', async (year) => {
    expect(await urlFor('bea.gdp', { year })).toContain('Year=X&');
  });

  it('B4 sends a trimmed explicit list', async () => {
    expect(await urlFor('bea.gdp', { year: ' 2021,2022 ' })).toContain('Year=2021%2C2022&');
  });

  it('B5 a non-string year gets the default list', () => {
    const now = new Date('2026-12-27T12:00:00Z');
    expect(nipaYear(['2024'], now)).toBe('2022,2023,2024,2025,2026');
    expect(nipaYear(undefined, now)).toBe('2022,2023,2024,2025,2026');
  });

  it('B6 bea.state_gdp keeps LAST5', async () => {
    expect(await urlFor('bea.state_gdp', {})).toContain('Year=LAST5&');
  });

  it('B7 a BEA error names the tool id', async () => {
    globalThis.fetch = jest.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            BEAAPI: { Error: { APIErrorCode: '201', APIErrorDescription: 'No data' } },
          }),
          { status: 200 },
        ),
    );
    await expect(
      new BeaAdapter('k1').call({ toolId: 'bea.gdp', params: {}, requestId: 'r1' }),
    ).rejects.toMatchObject({
      code: ProviderErrorCode.INPUT_REJECTED,
      httpStatus: 422,
      toolId: 'bea.gdp',
    });
  });

  it('B8 ends with the previous year from 1 January to 31 May', () => {
    for (const day of ['2027-01-01T00:00:00Z', '2027-05-31T23:59:59Z']) {
      expect(nipaYear(undefined, new Date(day))).toBe('2022,2023,2024,2025,2026');
    }
  });

  it('B9 ends with the current year from 1 June', () => {
    expect(nipaYear(undefined, new Date('2027-06-01T00:00:00Z'))).toBe('2023,2024,2025,2026,2027');
  });

  it('B10 does not move a year the caller names', () => {
    expect(nipaYear('2027', new Date('2027-01-01T00:00:00Z'))).toBe('2027');
  });
});
