/**
 * T-1104: a keyed tools/call completes its idempotency record, a repeat returns the first result,
 * and a 402 challenge is never stored under a key.
 *
 * Real: runPipeline, the IDEMPOTENCY stage, the idempotency service, the MCP adapter and the REST
 * router. The other stages are stubs. The AUTH and SCHEMA_VALIDATION stubs return a COPY of the
 * context, as the real stages do: the caller's own object never gets agentId from them.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { PipelineContext } from '../../src/pipeline/types';

jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/config/x402.config', () => ({
  getX402Config: () => ({ network: 'eip155:8453' }),
}));
jest.mock('../../src/middleware/x402.middleware', () => ({
  buildPaymentRequiredResponse: () => ({ x402Version: 2, accepts: [] }),
  MCP_PAYMENT_REQUIRED_META_KEY: 'x402/payment-required',
  MCP_PAYMENT_RESPONSE_META_KEY: 'x402/payment-response',
}));
jest.mock('../../src/middleware/mpp.middleware', () => ({
  buildMppChallengeHeader: async () => null,
}));
jest.mock('@x402/core/http', () => ({
  encodePaymentRequiredHeader: () => 'x',
  encodePaymentResponseHeader: () => 'x',
}));
jest.mock('../../src/services/public-receipt.service', () => ({
  MCP_DISPUTE_URL_META_KEY: 'd',
  MCP_RECEIPT_URL_META_KEY: 'r',
  MCP_RETRIEVE_URL_META_KEY: 'u',
  planReceipt: async () => null,
  writeReceiptSafe: async () => undefined,
  x402SettleStatus: () => undefined,
  disputeUrl: () => '',
  receiptUrl: () => '',
}));
jest.mock('../../src/services/cache.service', () => ({
  NO_RECEIPT: '-',
  recordDedupAfterCharge: async () => undefined,
  releaseLock: async () => undefined,
}));

const store = new Map<string, string>();
const fakeRedis = {
  get: async (k: string) => store.get(k) ?? null,
  set: async (k: string, v: string) => {
    store.set(k, v);
    return 'OK';
  },
  del: async (k: string) => (store.delete(k) ? 1 : 0),
};
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => fakeRedis,
  getSharedRedis: () => fakeRedis,
}));

// What the stubbed stages do on the next call, and what they saw.
const mockPlan = {
  escrow402: false,
  providerFail: false,
  rateLimited: false,
  gate: undefined as Promise<void> | undefined,
};
const mockSeen = { escrow: 0, provider: 0, settle: 0 };

jest.mock('../../src/pipeline/stages/auth.stage', () => ({
  authStage: {
    name: 'AUTH',
    execute: async (c: object) => ({ ok: true, value: { ...c, agentId: 'agent-1' } }),
  },
}));
jest.mock('../../src/pipeline/stages/content-negotiation.stage', () => ({
  contentNegotiationStage: {
    name: 'CONTENT_NEG',
    execute: async (c: object) => ({ ok: true, value: c }),
  },
}));
jest.mock('../../src/pipeline/stages/schema-validation.stage', () => ({
  schemaValidationStage: {
    name: 'SCHEMA_VALIDATION',
    execute: async (c: object) => ({ ok: true, value: { ...c } }),
  },
}));
jest.mock('../../src/pipeline/stages/tool-status.stage', () => ({
  getActiveToolIds: () => new Set<string>(),
  toolStatusStage: { name: 'TOOL_STATUS', execute: async (c: object) => ({ ok: true, value: c }) },
}));
jest.mock('../../src/pipeline/stages/cache.stage', () => ({
  cacheStage: {
    name: 'CACHE_OR_SINGLE_FLIGHT',
    execute: async (c: object) => ({ ok: true, value: c }),
  },
}));
jest.mock('../../src/pipeline/stages/rate-limit.stage', () => ({
  rateLimitStage: {
    name: 'RATE_LIMIT',
    execute: async (c: object) =>
      mockPlan.rateLimited
        ? {
            ok: false,
            error: { code: 429, error: 'rate_limited', message: 'slow down', retryAfter: 5 },
          }
        : { ok: true, value: c },
  },
}));
jest.mock('../../src/pipeline/stages/escrow.stage', () => ({
  escrowStage: {
    name: 'ESCROW',
    execute: async (c: object) => {
      mockSeen.escrow += 1;
      return mockPlan.escrow402
        ? {
            ok: false,
            error: {
              code: 402,
              error: 'payment_required',
              message: 'pay',
              extra: { price_usd: 0.002 },
            },
          }
        : { ok: true, value: c };
    },
  },
}));
jest.mock('../../src/pipeline/stages/moderation.stage', () => ({
  moderationStage: { name: 'MODERATION', execute: async (c: object) => ({ ok: true, value: c }) },
}));
jest.mock('../../src/pipeline/stages/provider-call.stage', () => ({
  providerCallStage: {
    name: 'PROVIDER_CALL',
    execute: async (c: PipelineContext) => {
      mockSeen.provider += 1;
      await mockPlan.gate;
      c.providerCalled = true;
      return mockPlan.providerFail
        ? { ok: false, error: { code: 422, error: 'provider_rejected', message: 'bad input' } }
        : { ok: true, value: c };
    },
  },
}));
jest.mock('../../src/pipeline/stages/escrow-finalize.stage', () => ({
  escrowFinalizeStage: {
    name: 'ESCROW_FINALIZE',
    execute: async (c: PipelineContext) => {
      if (c.clientDisconnected) {
        c.billingStatus = 'NOT_CHARGED';
      } else {
        mockSeen.settle += 1;
        c.billingStatus = 'PAID';
      }
      return { ok: true, value: c };
    },
  },
  noChargeOnInputRejected: () => false,
  recordMppRefundIfOwed: async () => undefined,
}));
jest.mock('../../src/pipeline/stages/ledger-write.stage', () => ({
  ledgerWriteStage: {
    name: 'LEDGER_WRITE',
    execute: async (c: object) => ({ ok: true, value: c }),
  },
}));
jest.mock('../../src/pipeline/stages/cache-set.stage', () => ({
  cacheSetStage: { name: 'CACHE_SET', execute: async (c: object) => ({ ok: true, value: c }) },
}));
jest.mock('../../src/pipeline/stages/response.stage', () => ({
  responseStage: {
    name: 'RESPONSE',
    execute: async (c: PipelineContext) => {
      c.responseStatus = 200;
      c.responseBody = { data: { run: mockSeen.provider } };
      return { ok: true, value: c };
    },
  },
}));

import { registerTools, type PaymentContext } from '../../src/mcp/tool-adapter';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { executeRouter } from '../../src/routes/execute.router';
import { runBatch } from '../../src/services/batch.service';

const KEY = 'k'.repeat(20);
const def = TOOL_DEFINITIONS[0];

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
};

async function call(key: string | null = KEY, disconnected = false): Promise<ToolResult> {
  const cbs = new Map<string, (a: unknown, e?: unknown) => Promise<ToolResult>>();
  const paymentCtx = {
    x402Paid: true,
    x402Payer: '0xpayer',
    x402PaymentHeader: 'hdr',
    mppPaid: false,
    watchClient: (c: PipelineContext) => {
      if (disconnected) c.clientDisconnected = true;
    },
  } as unknown as PaymentContext;
  registerTools(
    { registerTool: (n: string, _c: unknown, cb: never) => cbs.set(n, cb) } as never,
    'apb_key',
    'req-1',
    paymentCtx,
  );
  const cb = cbs.get(def.mcpName || def.toolId);
  if (!cb) throw new Error('tool not registered');
  return cb({}, key ? { _meta: { 'apibase/idempotency_key': key } } : undefined);
}

beforeEach(() => {
  store.clear();
  Object.assign(mockPlan, {
    escrow402: false,
    providerFail: false,
    rateLimited: false,
    gate: undefined,
  });
  Object.assign(mockSeen, { escrow: 0, provider: 0, settle: 0 });
});

describe('/mcp keyed tools/call (T-1104)', () => {
  it('a: a repeat returns the first result: one provider call, one settle, not charged', async () => {
    const first = await call();
    const second = await call();
    expect(second.isError).toBeUndefined();
    expect(second.content[0].text).toBe(first.content[0].text);
    expect(second.structuredContent).toEqual(first.structuredContent);
    expect(second._meta).toEqual({
      'apibase/idempotent_replay': true,
      'apibase/charged': false,
    });
    expect(mockSeen).toEqual({ escrow: 1, provider: 1, settle: 1 });
  });

  it('b: a failed call is replayed as the same error', async () => {
    mockPlan.providerFail = true;
    const first = await call();
    mockPlan.providerFail = false;
    const second = await call();
    expect(first.isError).toBe(true);
    expect(first._meta).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toBe(first.content[0].text);
    expect(second._meta).toEqual({ 'apibase/idempotent_replay': true });
    expect(mockSeen.provider).toBe(1);
  });

  it('c: a 402 is not stored: the next call with the same key reaches ESCROW and runs', async () => {
    mockPlan.escrow402 = true;
    await call();
    expect(store.size).toBe(0);
    mockPlan.escrow402 = false;
    const paid = await call();
    expect(paid.isError).toBeUndefined();
    expect(mockSeen).toEqual({ escrow: 2, provider: 1, settle: 1 });
  });

  it('d: a duplicate while the first is running -> conflict with retry_after', async () => {
    let release!: () => void;
    mockPlan.gate = new Promise<void>((r) => (release = r));
    const first = call();
    while (mockSeen.provider === 0) await new Promise((r) => setImmediate(r));
    const dup = await call();
    expect(dup.isError).toBe(true);
    expect(dup._meta).toBeUndefined();
    expect(JSON.parse(dup.content[0].text)).toMatchObject({ error: 'conflict', retry_after: 2 });
    release();
    await first;
  });

  it('e: a call that is not charged (client gone) leaves no record: the repeat runs', async () => {
    await call(KEY, true);
    expect(store.size).toBe(0);
    await call();
    expect(mockSeen.provider).toBe(2);
  });

  it('an unkeyed error result carries no retry_after', async () => {
    mockPlan.rateLimited = true;
    const r = await call(null);
    expect(JSON.parse(r.content[0].text)).toEqual({
      error: 'rate_limited',
      message: 'slow down',
      request_id: 'req-1',
    });
  });
});

describe('REST keyed call (T-1104)', () => {
  let server: http.Server;
  let url: string;
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use(executeRouter);
    server = app.listen(0, () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/tools/x.y/call`;
      done();
    });
  });
  afterAll((done) => {
    server.close(done);
  });

  const post = () =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-idempotency-key': KEY },
      body: '{}',
    });

  it('c: a 402 is not stored: the paid retry with the same key reaches ESCROW and runs', async () => {
    mockPlan.escrow402 = true;
    expect((await post()).status).toBe(402);
    expect(store.size).toBe(0);
    mockPlan.escrow402 = false;
    expect((await post()).status).toBe(200);
    expect(mockSeen).toEqual({ escrow: 2, provider: 1, settle: 1 });
  });

  it('a failed call is stored and the repeat does not run the tool', async () => {
    mockPlan.providerFail = true;
    expect((await post()).status).toBe(422);
    const repeat = await post();
    expect(repeat.status).toBe(422);
    expect(await repeat.json()).toMatchObject({ error: 'provider_rejected' });
    expect(mockSeen.provider).toBe(1);
  });

  it('h: a 429 before ESCROW is not stored: the repeat with the same key runs', async () => {
    mockPlan.rateLimited = true;
    expect((await post()).status).toBe(429);
    mockPlan.rateLimited = false;
    expect((await post()).status).toBe(200);
    expect(mockSeen).toEqual({ escrow: 1, provider: 1, settle: 1 });
  });
});

describe('replay shape on REST and in a batch (T-1238)', () => {
  let server: http.Server;
  let url: string;
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use(executeRouter);
    server = app.listen(0, () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/tools/x.y/call`;
      done();
    });
  });
  afterAll((done) => {
    server.close(done);
  });

  const post = (key: string | null = KEY) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { 'x-idempotency-key': key } : {}),
      },
      body: '{}',
    });

  // No pre-set agent id: the REST batch path, AUTH returns a copy.
  const batch = (key: string | null = KEY) =>
    runBatch({
      parentRequestId: 'req-b',
      calls: [{ tool_id: 'x.y', params: {}, ...(key ? { idempotency_key: key } : {}) }],
      maxParallel: 1,
    });

  it('a (m1): a REST repeat of a success is the first answer itself, not charged', async () => {
    const first = await post();
    const firstBody = await first.text();
    const repeat = await post();
    expect(repeat.status).toBe(200);
    expect(await repeat.text()).toBe(firstBody);
    expect(repeat.headers.get('x-apibase-idempotent-replay')).toBe('true');
    expect(repeat.headers.get('x-apibase-charged')).toBe('false');
    expect(repeat.headers.get('content-type')).toBe(first.headers.get('content-type'));
    expect(repeat.headers.get('payment-response')).toBeNull();
    expect(mockSeen).toEqual({ escrow: 1, provider: 1, settle: 1 });
  });

  it('b: a REST repeat of a failure is the same status and bytes, no charged header', async () => {
    mockPlan.providerFail = true;
    const first = await post();
    const firstBody = await first.text();
    mockPlan.providerFail = false;
    const repeat = await post();
    expect(first.status).toBe(422);
    expect(repeat.status).toBe(422);
    expect(await repeat.text()).toBe(firstBody);
    expect(repeat.headers.get('x-apibase-idempotent-replay')).toBe('true');
    expect(repeat.headers.get('x-apibase-charged')).toBeNull();
    expect(mockSeen.provider).toBe(1);
  });

  it('c (m2): a repeated batch item returns the first data, cost 0', async () => {
    const first = (await batch()).results[0];
    const repeat = (await batch()).results[0];
    expect(first.status).toBe('success');
    expect(repeat).toMatchObject({ status: 'success', cost_usd: 0, idempotent_replay: true });
    expect(repeat.data).toEqual(first.data);
    expect(mockSeen.provider).toBe(1);
  });

  it('d: a repeated failed batch item returns the same error', async () => {
    mockPlan.providerFail = true;
    const first = (await batch()).results[0];
    mockPlan.providerFail = false;
    const repeat = (await batch()).results[0];
    expect(first.status).toBe('error');
    expect(repeat).toMatchObject({
      status: 'error',
      error: first.error,
      cost_usd: 0,
      idempotent_replay: true,
    });
    expect(mockSeen.provider).toBe(1);
  });

  it('e: an unkeyed REST call and batch item carry no replay header or field', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await post(null);
      expect(res.headers.get('x-apibase-idempotent-replay')).toBeNull();
      expect(res.headers.get('x-apibase-charged')).toBeNull();
      expect((await batch(null)).results[0]).not.toHaveProperty('idempotent_replay');
    }
    expect(mockSeen.provider).toBe(4);
  });
});
