/**
 * T-0429: x402 MCP transport v2. A 402 tool result carries the PaymentRequired object in `_meta`
 * (equal to the HTTP 402 body); a payment in `params._meta` is accepted when no X-Payment header
 * is present; header + `_meta` with different payloads -> 400; explicit nulls from Python/Go
 * clients parse; a settled call returns the payment-response in the result `_meta`.
 */
import {
  attachPaymentToMeta,
  MCP_PAYMENT_META_KEY,
  MCP_PAYMENT_RESPONSE_META_KEY,
} from '@x402/mcp';
import { decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { Request } from 'express';

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/config/x402.config', () => ({
  toMicroUsdc: (p: number) => String(Math.round(p * 1_000_000)),
  getX402Config: () => ({
    network: 'eip155:8453',
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    paymentAddress: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
    maxTimeoutSeconds: 120,
  }),
}));
jest.mock('../../src/config/index', () => ({
  config: { ENCRYPTION_KEY: 'k'.repeat(40), X402_NETWORK: 'base' },
}));
jest.mock('../../src/config/mpp.config', () => ({
  getMppConfig: () => ({
    chainId: 4217,
    walletAddress: '0x9E29FF84B0f3EDa9756262d2F950C435495BA8cC',
  }),
}));
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({ $executeRawUnsafe: jest.fn(async () => 1) }),
}));
const mockRun = jest.fn();
jest.mock('../../src/pipeline/pipeline', () => ({ runPipeline: (c: unknown) => mockRun(c) }));

import { x402Middleware, buildPaymentRequiredResponse } from '../../src/middleware/x402.middleware';
import { resolveX402PaymentHeader } from '../../src/config/http-headers';
import { getDefinitionSha256 } from '../../src/mcp/tool-fingerprint';
import { registerTools, type PaymentContext } from '../../src/mcp/tool-adapter';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { AppError } from '../../src/types/errors';

const PAYLOAD = {
  x402Version: 2,
  resource: { url: 'https://h/api/v1/tools/x/call', mimeType: 'application/json' },
  accepted: {
    scheme: 'exact',
    network: 'eip155:8453',
    amount: '1000',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    payTo: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
    maxTimeoutSeconds: 120,
    extra: { name: 'USD Coin', version: '2' },
  },
  payload: { signature: '0xabc', authorization: { from: '0x1', to: '0x2', value: '1000' } },
};

function mcpReq(params: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return {
    method: 'POST',
    path: '/mcp',
    headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
    log: { info: jest.fn(), warn: jest.fn() },
    requestId: 'r1',
  } as unknown as Request;
}

function run(req: Request): Promise<unknown> {
  return new Promise((resolve) => x402Middleware(req, {} as never, (e?: unknown) => resolve(e)));
}

describe('x402 over MCP: payment in params._meta (T-0429)', () => {
  it('uses the @x402/mcp 2.28 key names', () => {
    expect(MCP_PAYMENT_META_KEY).toBe('x402/payment');
    expect(MCP_PAYMENT_RESPONSE_META_KEY).toBe('x402/payment-response');
  });

  it('accepts a payment from _meta when there is no header, re-encoded as X-Payment', async () => {
    const params = attachPaymentToMeta({ name: 't', arguments: {} }, PAYLOAD as never);
    const req = mcpReq(params as never);
    expect(await run(req)).toBeUndefined();
    expect((req as unknown as { x402Payment: { verified: boolean } }).x402Payment.verified).toBe(
      true,
    );
    expect(decodePaymentSignatureHeader(req.headers['x-payment'] as string)).toEqual(PAYLOAD);
  });

  it('parses explicit nulls on optional fields (Python/Go clients)', async () => {
    const withNulls = {
      ...PAYLOAD,
      extensions: null,
      resource: { ...PAYLOAD.resource, description: null },
    };
    const req = mcpReq(
      attachPaymentToMeta({ name: 't', arguments: {} }, withNulls as never) as never,
    );
    expect(await run(req)).toBeUndefined();
    const sent = decodePaymentSignatureHeader(req.headers['x-payment'] as string) as Record<
      string,
      unknown
    >;
    expect('extensions' in sent).toBe(false);
  });

  it('header wins when both carry the same payload', async () => {
    const header = encodePaymentSignatureHeader(PAYLOAD as never);
    const req = mcpReq(
      attachPaymentToMeta({ name: 't', arguments: {} }, PAYLOAD as never) as never,
      {
        'x-payment': header,
      },
    );
    expect(await run(req)).toBeUndefined();
    expect(req.headers['x-payment']).toBe(header);
  });

  it('header + _meta with different payloads -> 400', async () => {
    const other = { ...PAYLOAD, payload: { ...PAYLOAD.payload, signature: '0xdef' } };
    const req = mcpReq(
      attachPaymentToMeta({ name: 't', arguments: {} }, PAYLOAD as never) as never,
      {
        'x-payment': encodePaymentSignatureHeader(other as never),
      },
    );
    const err = await run(req);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).httpStatus).toBe(400);
  });

  it('a non-object _meta payment -> 400; no _meta -> untouched', async () => {
    const bad = await run(mcpReq({ name: 't', _meta: { 'x402/payment': 'nope' } }));
    expect((bad as AppError).httpStatus).toBe(400);
    const plain = mcpReq({ name: 't', arguments: {} });
    expect(await run(plain)).toBeUndefined();
    expect(plain.headers['x-payment']).toBeUndefined();
  });

  it('T-0859: 400 messages for a bad X-Payment value (docs/payments.md, @x402/core 2.30 decode)', async () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const notObject = b64('123');
    const badSchema = b64(JSON.stringify({ x402Version: 2, foo: 1 }));
    const rest = (h: string) => {
      const req = mcpReq({ name: 't', arguments: {} }, { 'x-payment': h });
      (req as unknown as { path: string }).path = '/api/v1/tools/x/call';
      return req;
    };
    const cases: Array<[Request, string]> = [
      [rest(notObject), 'Invalid x402 payment header'],
      [rest(badSchema), 'Invalid x402 payment payload'],
      [
        mcpReq(attachPaymentToMeta({ name: 't', arguments: {} }, PAYLOAD as never) as never, {
          'x-payment': notObject,
        }),
        'Invalid x402 payment header',
      ],
    ];
    for (const [req, message] of cases) {
      const err = await run(req);
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).httpStatus).toBe(400);
      expect((err as AppError).code).toBe('bad_request');
      expect((err as AppError).message).toBe(message);
    }
  });

  it('ignores _meta on routes that are not JSON-RPC', async () => {
    const req = mcpReq(attachPaymentToMeta({ name: 't' }, PAYLOAD as never) as never);
    (req as unknown as { path: string }).path = '/api/v1/tools/x/call';
    expect(await run(req)).toBeUndefined();
    expect(req.headers['x-payment']).toBeUndefined();
  });
});

describe('x402 over MCP: tool results (T-0429)', () => {
  const def = TOOL_DEFINITIONS[0];
  const ctx = (o: Partial<PaymentContext> = {}): PaymentContext => ({
    x402Paid: false,
    x402Payer: null,
    x402PaymentHeader: null,
    mppPaid: false,
    mppPayer: null,
    mppMethod: null,
    mppPaymentHeader: null,
    mppAmount: null,
    mppTxHash: null,
    host: 'apibase.pro',
    ...o,
  });

  async function call(paymentCtx: PaymentContext) {
    const cbs = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
    registerTools(
      { registerTool: (n: string, _c: unknown, cb: never) => cbs.set(n, cb) } as never,
      'apb_key',
      'req-1',
      paymentCtx,
    );
    const cb = cbs.get(def.mcpName || def.toolId);
    if (!cb) throw new Error('tool not registered');
    return (await cb({})) as Record<string, unknown>;
  }

  it('a 402 keeps isError + JSON text and carries the HTTP 402 body in _meta', async () => {
    mockRun.mockResolvedValue({
      ok: false,
      error: {
        code: 402,
        error: 'payment_required',
        message: 'pay',
        extra: { price_usd: 0.001, price_version: 3 },
      },
    });
    const r = await call(ctx());
    const expected = buildPaymentRequiredResponse(def.toolId, 0.001, 3, 'req-1', 'apibase.pro');
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content as Array<{ text: string }>)[0].text).error).toBe(
      'payment_required',
    );
    expect((r._meta as Record<string, unknown>)['x402/payment-required']).toEqual(expected);
    expect(r.structuredContent).toEqual(expected);
    expect((expected.accepts as Array<{ maxTimeoutSeconds: number }>)[0].maxTimeoutSeconds).toBe(
      120,
    );
  });

  it('non-402 errors get no payment _meta', async () => {
    mockRun.mockResolvedValue({
      ok: false,
      error: { code: 404, error: 'not_found', message: 'x' },
    });
    expect((await call(ctx()))._meta).toBeUndefined();
  });

  it('a settled x402 call returns the payment-response in _meta', async () => {
    mockRun.mockImplementation(async (c: Record<string, unknown>) => {
      // R1/R5: stages return spread copies; the flags live on result.value, never on the input ctx.
      return {
        ok: true,
        value: {
          ...c,
          x402SettleSucceeded: true,
          x402SettleTxHash: '0xtx',
          responseBody: { a: 1 },
        },
      };
    });
    const r = await call(ctx({ x402Paid: true, x402Payer: '0xPAYER', x402PaymentHeader: 'h' }));
    expect(r._meta).toEqual({
      'x402/payment-response': {
        success: true,
        transaction: '0xtx',
        network: 'eip155:8453',
        payer: '0xPAYER',
      },
    });
  });

  it('T-0596: settle that finishes late (2 s facilitator) is awaited, the receipt carries the tx', async () => {
    jest.useFakeTimers();
    try {
      mockRun.mockImplementation(async (c: Record<string, unknown>) => {
        await new Promise((r) => setTimeout(r, 2000));
        return {
          ok: true,
          value: {
            ...c,
            x402SettleSucceeded: true,
            x402SettleTxHash: '0xslow',
            responseBody: { a: 1 },
          },
        };
      });
      const p = call(ctx({ x402Paid: true, x402Payer: '0xPAYER', x402PaymentHeader: 'h' }));
      await jest.advanceTimersByTimeAsync(2000);
      const r = await p;
      expect(r._meta).toEqual({
        'x402/payment-response': expect.objectContaining({ success: true, transaction: '0xslow' }),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('T-0596: a pending settle announces status pending with the receipt id and retrieve url', async () => {
    const EXEC = '0123456789abcdef0123456789abcdef'.replace(
      /^(.{8})(.{4})(.{4})(.{4})(.{12})$/,
      '$1-$2-$3-$4-$5',
    );
    mockRun.mockImplementation(async (c: Record<string, unknown>) => {
      return {
        ok: true,
        value: {
          ...c,
          x402SettleState: 'pending',
          executionId: EXEC,
          toolId: 'weather.current',
          billingStatus: 'PAID',
          finalCost: 0.001,
          responseBody: { a: 1 },
          x402Payer: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
        },
      };
    });
    const r = await call(
      ctx({
        x402Paid: true,
        x402Payer: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
        x402PaymentHeader: 'h',
      }),
    );
    const meta = r._meta as Record<string, Record<string, unknown>>;
    expect(meta['x402/payment-response']).toBeUndefined();
    expect(meta['apibase/settle']).toEqual({
      status: 'pending',
      receipt_id: '0123456789abcdef0123456789abcdef',
      retrieve_url: 'https://apibase.pro/r/0123456789abcdef0123456789abcdef.json',
    });
    expect(r.isError).toBeUndefined();
  });

  it('T-0596: a failed settle is isError false with settle failed, not silence', async () => {
    mockRun.mockImplementation(async (c: Record<string, unknown>) => {
      return { ok: true, value: { ...c, x402SettleSucceeded: false, responseBody: { a: 1 } } };
    });
    const r = await call(ctx({ x402Paid: true, x402Payer: '0x1', x402PaymentHeader: 'h' }));
    expect(r.isError).toBeUndefined();
    expect(r._meta).toEqual({ 'apibase/settle': { status: 'failed' } });
  });

  it('an unpaid or unsettled success has no payment-response', async () => {
    mockRun.mockResolvedValue({ ok: true, value: { responseBody: {} } });
    expect((await call(ctx()))._meta).toBeUndefined();
    expect(
      (await call(ctx({ x402Paid: true, x402Payer: '0x1', x402PaymentHeader: 'h' })))._meta,
    ).toBeUndefined();
  });
});

describe('T-0500: registerTool config carries definition_sha256 in _meta', () => {
  it('every registered tool has _meta["apibase/definition_sha256"] equal to the map value', () => {
    const configs = new Map<string, { _meta?: Record<string, unknown> }>();
    registerTools(
      {
        registerTool: (n: string, c: { _meta?: Record<string, unknown> }) => configs.set(n, c),
      } as never,
      'apb_key',
      'req-1',
    );
    expect(configs.size).toBeGreaterThan(0);
    for (const def of TOOL_DEFINITIONS) {
      const cfg = configs.get(def.mcpName || def.toolId);
      if (!cfg) continue; // skipped at registration (no ZodObject schema)
      expect(cfg._meta?.['apibase/definition_sha256']).toBe(getDefinitionSha256(def.toolId));
      expect(cfg._meta?.['apibase/definition_sha256']).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('definition_sha256 on every served tool, shop.* included (T-0502)', () => {
  it('createMcpServer: every registered tool carries the hash and the set equals the manifest', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const { createMcpServer } = await import('../../src/mcp/server');
    const { getManifest } = await import('../../src/mcp/tool-fingerprint');
    const { getShopToolDefinitions } = await import('../../src/shop/tool-fingerprint');
    const captured = new Map<string, { config: Record<string, unknown>; cb: unknown }>();
    const spy = jest.spyOn(McpServer.prototype, 'registerTool').mockImplementation(((
      name: string,
      config: Record<string, unknown>,
      cb: unknown,
    ) => {
      captured.set(name, { config, cb });
      return undefined;
    }) as never);
    try {
      createMcpServer('k', 'r', {} as never);
    } finally {
      spy.mockRestore();
    }
    const shops = getShopToolDefinitions();
    expect(shops.size).toBeGreaterThan(0);
    for (const [name, { config }] of captured) {
      const sha = (config._meta as Record<string, unknown>)['apibase/definition_sha256'];
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      if (name.startsWith('shop.')) expect(sha).toBe(shops.get(name)?.definition_sha256);
    }
    expect([...captured.keys()].sort()).toEqual(
      getManifest()
        .tools.map((t) => t.name)
        .sort(),
    );
  });

  it('the shim passes the original callback through (same identity)', async () => {
    const { withDefinitionSha256 } = await import('../../src/shop/tool-fingerprint');
    const { z } = await import('zod');
    let got: { name: string; cb: unknown; config: Record<string, unknown> } | undefined;
    const fake = {
      registerTool: (name: string, config: Record<string, unknown>, cb: unknown) => {
        got = { name, cb, config };
      },
    };
    const original = async () => ({ content: [] });
    (withDefinitionSha256(fake as never).registerTool as unknown as (...a: unknown[]) => void)(
      'shop.x.y',
      { description: 'd', inputSchema: { a: z.string() }, title: 'T' },
      original,
    );
    expect(got?.cb).toBe(original);
    expect(got?.name).toBe('shop.x.y');
    expect(got?.config.title).toBe('T');
  });
});

describe('x402 v2 proof on the REST tool-call path and the header alias pair (T-1148)', () => {
  function restReq(headers: Record<string, string>): Request {
    return {
      method: 'POST',
      path: '/api/v1/tools/x/call',
      headers,
      body: {},
      log: { info: jest.fn(), warn: jest.fn() },
      requestId: 'r1',
    } as unknown as Request;
  }

  async function expectVerified(headerName: string) {
    const req = restReq({ [headerName]: encodePaymentSignatureHeader(PAYLOAD as never) });
    expect(await run(req)).toBeUndefined();
    expect((req as unknown as { x402Payment: { verified: boolean } }).x402Payment.verified).toBe(
      true,
    );
  }

  it('REST: a v2 exact proof in x-payment passes x402Middleware', async () => {
    await expectVerified('x-payment');
  });

  it('REST: the same proof in payment-signature passes the same way', async () => {
    await expectVerified('payment-signature');
  });

  it('resolveX402PaymentHeader: x-payment first, payment-signature second, first array element', () => {
    expect(resolveX402PaymentHeader({ 'x-payment': 'a', 'payment-signature': 'b' })).toBe('a');
    expect(resolveX402PaymentHeader({ 'payment-signature': 'b' })).toBe('b');
    expect(resolveX402PaymentHeader({ 'x-payment': ['c', 'd'] })).toBe('c');
    expect(resolveX402PaymentHeader({ 'payment-signature': ['e', 'f'] })).toBe('e');
  });
});
