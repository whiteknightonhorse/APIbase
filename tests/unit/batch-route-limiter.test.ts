/**
 * T-1266: POST /api/v1/tools/call_batch accepts 30 requests per address per minute. Every answer
 * counts, whatever its status.
 */
import express from 'express';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/batch.service', () => ({ runBatch: jest.fn() }));

import { runBatch } from '../../src/services/batch.service';
import { batchRouter } from '../../src/routes/batch.router';

const run = runBatch as jest.Mock;
const ADDRESS_A = '203.0.113.1';
const ADDRESS_B = '203.0.113.2';
const CALLS = { calls: [{ tool_id: 'a.b', params: {} }] };

let server: Server;
let url: string;

beforeAll((done) => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(batchRouter);
  server = app.listen(0, '127.0.0.1', () => {
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/tools/call_batch`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

const post = (address: string, body: unknown = CALLS, auth = true): Promise<globalThis.Response> =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': address,
      ...(auth ? { authorization: 'Bearer test' } : {}),
    },
    body: JSON.stringify(body),
  });

describe('call_batch per-address limit', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockResolvedValue({ results: [], total_cost_usd: 0, total_duration_ms: 0 });
  });

  it('refuses request 31 of one address, whatever the earlier statuses, and not another address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await post(ADDRESS_A)).status);
      statuses.push((await post(ADDRESS_A, { calls: [] })).status);
      statuses.push((await post(ADDRESS_A, CALLS, false)).status);
    }
    expect(statuses).toEqual(Array.from({ length: 10 }, () => [200, 400, 401]).flat());
    expect(run).toHaveBeenCalledTimes(10);

    run.mockClear();
    const refused = await post(ADDRESS_A);
    expect(refused.status).toBe(429);
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(await refused.json()).toEqual({
      error: 'rate_limited',
      message: 'Too many batch requests from this address. Try again later.',
      request_id: expect.any(String),
      retry_after: retryAfter,
    });
    expect(run).not.toHaveBeenCalled();

    expect((await post(ADDRESS_B)).status).toBe(200);
  });

  it('names batchLimiter in the route registration, before the handler', () => {
    const source = readFileSync(join(__dirname, '../../src/routes/batch.router.ts'), 'utf8');
    expect(source).toMatch(
      /batchRouter\.post\(\s*'\/api\/v1\/tools\/call_batch',\s*batchLimiter,\s*async/,
    );
  });
});
