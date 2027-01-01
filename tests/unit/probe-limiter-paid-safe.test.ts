/**
 * T-1263: the invalid-key limiter of the REST tool call and the unknown-shop limiter of
 * /mcp/m/:slug count one kind of answer only and never refuse a settled MPP payment.
 * T-1391: an X-Payment header is not proof of payment, so x402 requests are limited too.
 */
import express from 'express';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

jest.mock('../../src/config/index', () => ({
  config: { ENCRYPTION_KEY: 'k'.repeat(40), X402_NETWORK: 'base' },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/pipeline/pipeline', () => ({ runPipeline: jest.fn() }));
jest.mock('../../src/pipeline/stages/tool-status.stage', () => ({
  getActiveToolIds: () => new Set<string>(),
}));
jest.mock('../../src/mcp/tool-adapter', () => ({ registerTools: jest.fn() }));
jest.mock('../../src/services/idempotency.service', () => ({
  finalizePipelineIdempotency: async () => undefined,
}));
jest.mock('../../src/services/public-receipt.service', () => ({
  planReceipt: async () => null,
  writeReceiptSafe: async () => undefined,
  receiptUrl: () => '',
  x402SettleStatus: () => null,
}));
jest.mock('../../src/services/cache.service', () => ({
  NO_RECEIPT: 'none',
  recordDedupAfterCharge: async () => undefined,
}));
jest.mock('../../src/middleware/x402.middleware', () => ({
  buildPaymentRequiredResponse: () => ({ x402Version: 2, accepts: [] }),
}));
jest.mock('../../src/middleware/mpp.middleware', () => ({
  buildMppChallengeHeader: async () => null,
}));
jest.mock('@x402/core/http', () => ({
  encodePaymentRequiredHeader: () => 'x',
  encodePaymentResponseHeader: () => 'x',
}));
jest.mock('../../src/shop/merchant-mcp-server', () => ({
  loadStorefront: jest.fn(),
  createMerchantMcpServer: jest.fn(),
}));

import { runPipeline } from '../../src/pipeline/pipeline';
import { loadStorefront } from '../../src/shop/merchant-mcp-server';
import { executeRouter } from '../../src/routes/execute.router';
import { createMcpRouter } from '../../src/mcp/server';
import { StorefrontError } from '../../src/shop/storefront/storefront.service';

const pipeline = runPipeline as jest.Mock;
const loader = loadStorefront as jest.Mock;

const answer = (code: number) =>
  pipeline.mockImplementation(async () =>
    code === 200
      ? { ok: true, value: { responseStatus: 200, responseBody: {}, cacheHit: false } }
      : { ok: false, error: { code, error: 'unauthorized', message: 'm' } },
  );

describe('T-1263 paid-safe probe limiters', () => {
  let srv: Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    // Stands in for x402Middleware / mppMiddleware, which run before the routers.
    app.use((req, _res, next) => {
      if (req.headers['x-test-pay'] === 'mpp') req.mppPayment = { verified: true } as never;
      if (req.headers['x-test-pay'] === 'x402') req.x402Payment = { verified: true } as never;
      next();
    });
    app.use(createMcpRouter({ shopDeps: { db: {} } as never }));
    app.use(executeRouter);
    srv = await new Promise<Server>((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  });

  const post = async (path: string, ip: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers },
      body: '{}',
    });
    const text = await res.text();
    return { status: res.status, retryAfter: res.headers.get('retry-after'), text };
  };
  const call = (ip: string, headers?: Record<string, string>) =>
    post('/api/v1/tools/a.tool/call', ip, headers);

  async function repeat(n: number, send: () => Promise<{ status: number }>, status: number) {
    for (let i = 0; i < n; i++) expect((await send()).status).toBe(status);
  }

  it('tool call: request 101 after 100 answers 401 gets 429; another address does not', async () => {
    const a = '203.0.113.1';
    answer(401);
    await repeat(100, () => call(a), 401);
    pipeline.mockClear();
    const refused = await call(a);
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    expect(JSON.parse(refused.text)).toMatchObject({
      error: 'rate_limited',
      error_code: 'RATE_LIMITED',
      suggested_action: 'retry_after_delay',
    });
    expect(pipeline).not.toHaveBeenCalled();
    expect((await call('203.0.113.2')).status).toBe(401);
  });

  it('tool call: a 402 is never counted', async () => {
    const a = '203.0.113.3';
    answer(402);
    await repeat(150, () => call(a), 402);
    answer(200);
    expect((await call(a)).status).toBe(200);
  });

  it('tool call: a paid mpp request over the limit is served', async () => {
    const a = '203.0.113.4';
    answer(401);
    await repeat(100, () => call(a), 401);
    expect((await call(a)).status).toBe(429);
    answer(200);
    pipeline.mockClear();
    expect((await call(a, { 'x-test-pay': 'mpp' })).status).toBe(200);
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('tool call: an x402 header from an address over the limit is refused', async () => {
    const a = '203.0.113.5';
    answer(401);
    await repeat(100, () => call(a), 401);
    answer(200);
    pipeline.mockClear();
    const refused = await call(a, { 'x-test-pay': 'x402' });
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    expect(pipeline).not.toHaveBeenCalled();
  });

  it('tool call: 401 answers to requests with an x402 header are counted', async () => {
    const a = '203.0.113.8';
    answer(401);
    await repeat(100, () => call(a, { 'x-test-pay': 'x402' }), 401);
    expect((await call(a, { 'x-test-pay': 'x402' })).status).toBe(429);
  });

  it('/mcp/m: request 101 after 100 unknown slugs gets 429 and the loader is not called', async () => {
    const a = '203.0.113.6';
    loader.mockImplementation(async (_db: unknown, slug: string) => {
      if (slug === 'live-shop') return { slug, name: 'Live' };
      throw new StorefrontError(404, 'merchant_not_found', 'not found');
    });
    // A known shop answered 200 (the card of a GET without a session) is not counted.
    for (let i = 0; i < 120; i++) {
      const res = await fetch(`${base}/mcp/m/live-shop`, { headers: { 'x-forwarded-for': a } });
      expect(res.status).toBe(200);
      await res.text();
    }
    await repeat(100, () => post('/mcp/m/no-such-shop', a), 404);
    loader.mockClear();
    const refused = await post('/mcp/m/no-such-shop', a);
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    // One bucket for the three methods.
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${base}/mcp/m/no-such-shop`, {
        method,
        headers: { 'x-forwarded-for': a },
      });
      expect(res.status).toBe(429);
    }
    expect(loader).not.toHaveBeenCalled();
    expect((await post('/mcp/m/no-such-shop', '203.0.113.7')).status).toBe(404);
    loader.mockClear();
    expect((await post('/mcp/m/no-such-shop', a, { 'x-test-pay': 'x402' })).status).toBe(429);
    expect(loader).not.toHaveBeenCalled();
  });

  it('the four route registrations name their limiter', () => {
    const src = (f: string) => readFileSync(join(__dirname, '../../src', f), 'utf8');
    expect(src('routes/execute.router.ts')).toMatch(
      /executeRouter\.post\(\s*'\/api\/v1\/tools\/:toolId\/call',\s*invalidKeyLimiter,/,
    );
    for (const m of ['post', 'get', 'delete']) {
      expect(src('mcp/server.ts')).toMatch(
        new RegExp(`router\\.${m}\\(\\s*'/mcp/m/:slug',\\s*unknownShopLimiter,`),
      );
    }
  });
});
