/** T-1272: the pay route limiter never refuses a settled MPP payment and does not count a 402. */
import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOrderRouter } from '../../src/shop/routes/order.router';
import { PROBE_LIMIT_PER_MIN } from '../../src/shop/routes/address-limiter';
import { payQuote } from '../../src/shop/pay.service';

jest.mock('../../src/config', () => ({ config: { ENCRYPTION_KEY: 'k'.repeat(40) } }));
jest.mock('../../src/shop/buyer', () => ({
  resolveBuyer: jest.fn(async () => ({ identity: 'ip:test' })),
}));
jest.mock('../../src/shop/pay.service', () => ({ payQuote: jest.fn() }));

const pay = payQuote as jest.Mock;
const A = '203.0.113.1';
const B = '203.0.113.2';

describe('shop pay route limiter', () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    pay.mockReset();
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    // Stands for mppMiddleware, which runs before the routers and settles the payment.
    app.use((req, _res, next) => {
      if (req.headers['x-test-paid']) req.mppPayment = { verified: true } as never;
      next();
    });
    app.use(createOrderRouter({} as never));
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const call = (address: string, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/v1/shop/quotes/x/pay`, {
      method: 'POST',
      headers: { 'x-forwarded-for': address, 'content-type': 'application/json', ...extra },
      body: '{}',
    });
  const answer = (status: number) => pay.mockResolvedValue({ status, body: {} });
  const exhaust = async (address: string) => {
    answer(404);
    for (let i = 0; i < PROBE_LIMIT_PER_MIN; i++) expect((await call(address)).status).toBe(404);
  };

  it('a 402 challenge is never counted', async () => {
    answer(402);
    for (let i = 0; i < 150; i++) expect((await call(A)).status).toBe(402);
    answer(200);
    expect((await call(A)).status).toBe(200);
  });

  it('failed answers are capped per address', async () => {
    await exhaust(A);
    pay.mockClear();
    const blocked = await call(A);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(pay).not.toHaveBeenCalled();
    expect((await call(B)).status).toBe(404);
  });

  it('a settled MPP payment is served from an address over the limit', async () => {
    await exhaust(A);
    expect((await call(A)).status).toBe(429);
    pay.mockClear();
    answer(200);
    expect((await call(A, { 'x-test-paid': '1' })).status).toBe(200);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it('both pay registrations use payProbeLimiter, the other routes probeLimiter', () => {
    const src = readFileSync(join(__dirname, '../../src/shop/routes/order.router.ts'), 'utf8');
    const routes = [...src.matchAll(/router\.(get|post)\(\s*'([^']+)',\s*(\w+),/g)];
    expect(routes).toHaveLength((src.match(/router\.(get|post)\(/g) ?? []).length);
    for (const [, , path, guard] of routes) {
      expect(guard).toBe(path.endsWith('/pay') ? 'payProbeLimiter' : 'probeLimiter');
    }
    expect(routes.filter(([, , path]) => path.endsWith('/pay'))).toHaveLength(2);
  });
});
