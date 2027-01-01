/** T-1269: per-address limits on the four appeal routes (ROUTE-AUTH-1227 ruling-1, F-A). */
import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { appealsRouter } from '../../src/routes/appeals.router';
import {
  getAppeal,
  submitAppeal,
  checkAppealSubmitRateLimit,
} from '../../src/services/appeal.service';

jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/appeal.service', () => ({
  getAppeal: jest.fn(),
  submitAppeal: jest.fn(),
  checkAppealSubmitRateLimit: jest.fn(),
  isValidAppealId: () => true,
}));

const ID = '11111111-1111-4111-8111-111111111111';
const A = '203.0.113.1';
const B = '203.0.113.2';

let server: ReturnType<express.Express['listen']>;
let base: string;
beforeAll(() => {
  (getAppeal as jest.Mock).mockResolvedValue(null);
  (checkAppealSubmitRateLimit as jest.Mock).mockResolvedValue({ allowed: true });
  (submitAppeal as jest.Mock).mockResolvedValue({ ok: false, reason: 'not_found' });
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(appealsRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const read = (path: string, ip: string) =>
  fetch(`${base}${path}`, { headers: { 'x-forwarded-for': ip, accept: 'application/json' } });
const submit = (path: string, ip: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'x-forwarded-for': ip,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ message: 'please review' }),
  });

const expectRefused = async (r: Response, windowSec: number) => {
  expect(r.status).toBe(429);
  const retryAfter = Number(r.headers.get('retry-after'));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(windowSec);
  expect(await r.json()).toEqual({
    error: 'rate_limited',
    message: 'Too many requests from this address. Please try again later.',
    retry_after: retryAfter,
  });
};

describe('appeal routes, per-address limits', () => {
  it('refuses read 61 of one address over both GET routes, not another address', async () => {
    for (let i = 0; i < 60; i++) {
      const path = i % 2 ? `/appeals/${ID}` : `/api/v1/appeals/${ID}`;
      expect((await read(path, A)).status).toBe(404);
    }
    (getAppeal as jest.Mock).mockClear();
    await expectRefused(await read(`/appeals/${ID}`, A), 60);
    await expectRefused(await read(`/api/v1/appeals/${ID}`, A), 60);
    expect(getAppeal).not.toHaveBeenCalled();
    expect((await read(`/appeals/${ID}`, B)).status).toBe(404);
  });

  it('refuses submission 21 of one address over both POST routes, not another address', async () => {
    for (let i = 0; i < 20; i++) {
      const path = i % 2 ? `/appeals/${ID}` : `/api/v1/appeals/${ID}`;
      expect((await submit(path, A)).status).toBe(404);
    }
    (submitAppeal as jest.Mock).mockClear();
    await expectRefused(await submit(`/api/v1/appeals/${ID}`, A), 3600);
    await expectRefused(await submit(`/appeals/${ID}`, A), 3600);
    expect(submitAppeal).not.toHaveBeenCalled();
    expect((await submit(`/appeals/${ID}`, B)).status).toBe(404);
  });

  it('names its limiter in each of the four route registrations', () => {
    const src = readFileSync(join(__dirname, '../../src/routes/appeals.router.ts'), 'utf8');
    for (const [method, path, limiter] of [
      ['get', '/appeals/:appealId', 'appealReadLimiter'],
      ['get', '/api/v1/appeals/:appealId', 'appealReadLimiter'],
      ['post', '/appeals/:appealId', 'appealSubmitLimiter'],
      ['post', '/api/v1/appeals/:appealId', 'appealSubmitLimiter'],
    ]) {
      expect(src).toMatch(new RegExp(`appealsRouter\\.${method}\\(\\s*'${path}',\\s*${limiter},`));
    }
  });
});
