const fakeRedis = {
  async set() {
    return 'OK';
  },
};
jest.mock('../../../src/services/redis.service', () => ({
  getSharedRedis: () => fakeRedis,
}));

import { DataCiteAdapter } from '../../../src/adapters/datacite';
import providerLimits from '../../../src/config/provider-limits.json';
import type { ProviderRequest } from '../../../src/types/provider';

const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});

const BARE_URL_END = '/dois/10.5281%2Fzenodo.3233118';

function lookup(doi: string): ProviderRequest {
  return { toolId: 'datacite.doi.lookup', params: { doi }, requestId: 'r1' };
}

function mockFetch(): jest.Mock {
  const fetchMock = jest.fn().mockImplementation(
    async () =>
      new Response(JSON.stringify({ data: { id: '10.5281/zenodo.3233118', attributes: {} } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  globalThis.fetch = fetchMock;
  return fetchMock;
}

describe('DataCiteAdapter', () => {
  it('D3 looks up the full URL form by its bare DOI', async () => {
    const fetchMock = mockFetch();
    await new DataCiteAdapter().call(lookup('https://doi.org/10.5281/zenodo.3233118'));
    expect(String(fetchMock.mock.calls[0][0]).endsWith(BARE_URL_END)).toBe(true);
  });

  it('D4 trims and strips the doi: prefix case-insensitively', async () => {
    const fetchMock = mockFetch();
    await new DataCiteAdapter().call(lookup(' DOI:10.5281/zenodo.3233118 '));
    expect(String(fetchMock.mock.calls[0][0]).endsWith(BARE_URL_END)).toBe(true);
  });

  it('D5 rejects a non-DOI as bad input without calling the provider', async () => {
    const fetchMock = mockFetch();
    await expect(new DataCiteAdapter().call(lookup('not a doi'))).rejects.toMatchObject({
      code: 'provider_input_rejected',
      httpStatus: 422,
      message: 'doi must look like 10.5281/zenodo.3233118',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('D6 runs with a 25 s limit', () => {
    expect((new DataCiteAdapter() as unknown as { timeoutMs: number }).timeoutMs).toBe(25_000);
  });

  it('D7 is probed by GET with the same 25 s limit', () => {
    expect((providerLimits.datacite as { probe?: unknown }).probe).toEqual({
      method: 'GET',
      timeout_ms: 25000,
    });
  });
});
