/**
 * T-1046: a tools/call on an MCP session opened without an API key sends NO Authorization header
 * to the pipeline (it used to send an empty "Bearer "), so AUTH reaches its no-credential branch:
 * a paid call gets the 402 challenge, a verified x402 / MPP payment auto-registers the wallet,
 * a free tool still needs a key.
 */
import { z } from 'zod';

jest.mock('../../src/config/index', () => ({
  config: {
    X402_NETWORK: 'base',
    X402_PAYMENT_ADDRESS: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
    X402_FACILITATOR_URL: 'https://facilitator.example',
    X402_FACILITATOR_MODE: 'local',
    X402_OPERATOR_PRIVATE_KEY: '0x00',
    X402_BASE_RPC_URL: 'https://base.example',
    X402_BASE_SEPOLIA_RPC_URL: 'https://sepolia.example',
    X402_OPERATOR_MIN_ETH_BALANCE: 0.01,
    ENCRYPTION_KEY: 'k'.repeat(40),
  },
}));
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
jest.mock('../../src/config/mpp.config', () => ({
  getMppConfig: () => ({
    chainId: 4217,
    walletAddress: '0x9E29FF84B0f3EDa9756262d2F950C435495BA8cC',
  }),
}));
jest.mock('@x402/core/http', () => ({ decodePaymentSignatureHeader: jest.fn(() => ({})) }));
jest.mock('@x402/core/schemas', () => ({
  parsePaymentPayload: jest.fn(() => ({
    success: true,
    data: {
      accepted: {},
      payload: {
        authorization: {
          from: '0xPAYER',
          to: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
          value: '250000',
        },
      },
    },
  })),
}));
const mockVerify = jest.fn();
jest.mock('../../src/services/x402-server.service', () => ({
  getSharedResourceServer: () => ({ verifyPayment: mockVerify }),
}));
const mockFindUnique = jest.fn();
const mockCreate = jest.fn();
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({
    agent: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      create: (...a: unknown[]) => mockCreate(...a),
    },
  }),
}));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ get: async () => null, set: async () => 'OK' }),
}));
jest.mock('../../src/services/alternatives.service', () => ({
  getCapabilityForTool: () => undefined,
  getAlternativesForTool: async () => [],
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
  NO_RECEIPT: 'none',
  recordDedupAfterCharge: async () => undefined,
}));
// Only AUTH runs; its outcome is what the MCP handler turns into a result.
let lastAuthCtx: { agentId?: string } | undefined;
jest.mock('../../src/pipeline/pipeline', () => {
  const { authStage } = jest.requireActual('../../src/pipeline/stages/auth.stage');
  return {
    runPipeline: async (ctx: unknown) => {
      const r = await authStage.execute(ctx);
      if (r.ok) {
        lastAuthCtx = r.value;
        return { ok: true, value: { ...r.value, responseBody: { served: true } } };
      }
      return r;
    },
  };
});

import { registerTools, type PaymentContext } from '../../src/mcp/tool-adapter';
import { __setToolCacheEntryForTest } from '../../src/pipeline/stages/tool-status.stage';
import { toolSchemas } from '../../src/schemas/index';

type Handler = (
  args: Record<string, unknown>,
  extra?: unknown,
) => Promise<{
  isError?: boolean;
  content: Array<{ text: string }>;
  _meta?: Record<string, unknown>;
}>;

function handlersFor(apiKey: string, paymentCtx?: PaymentContext): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const server = { registerTool: (name: string, _c: unknown, h: Handler) => map.set(name, h) };
  registerTools(server as never, apiKey, 'req-1', paymentCtx);
  return map;
}

const PAID = 'currency.exchange.latest';
const FREE = 'apibase.discovery.search';
const paymentCtx = (over: Partial<PaymentContext>): PaymentContext => ({
  x402Paid: false,
  x402Payer: null,
  x402PaymentHeader: null,
  mppPaid: false,
  mppPayer: null,
  mppMethod: null,
  mppPaymentHeader: null,
  mppAmount: null,
  mppTxHash: null,
  ...over,
});
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

beforeAll(() => {
  void z;
  for (const [id, price] of [
    ['exchangerate.latest', 0.01],
    ['apibase.discover', 0],
  ] as const) {
    __setToolCacheEntryForTest({
      tool_id: id,
      status: 'active',
      price_usd: price,
      cache_ttl: 0,
      upstream_cost_usd: null,
    } as never);
  }
  expect(toolSchemas['exchangerate.latest']).toBeDefined();
});
beforeEach(() => {
  lastAuthCtx = undefined;
  mockVerify.mockReset();
  mockFindUnique.mockReset().mockResolvedValue(null);
  mockCreate
    .mockReset()
    .mockImplementation(async ({ data }: { data: { api_key_hash: string } }) => ({
      agent_id: `agent-${data.api_key_hash.slice(0, 6)}`,
      tier: 'free',
      status: 'active',
    }));
});

describe('MCP tools/call with no API key (T-1046)', () => {
  it('(a) paid tool, no payment -> 402 payment_required with price_usd and payment requirements', async () => {
    const r = await handlersFor('').get(PAID)!({});
    expect(r.isError).toBe(true);
    const body = parse(r);
    expect(body.error).toBe('payment_required');
    expect(typeof body.price_usd).toBe('number');
    expect(r._meta).toBeDefined();
    expect(Object.keys(r._meta!).length).toBeGreaterThan(0);
  });

  it('(b) paid tool, verified x402 payment -> AUTH ok as the payer agent', async () => {
    mockVerify.mockResolvedValue({ isValid: true, payer: '0xPAYER' });
    const r = await handlersFor(
      '',
      paymentCtx({
        x402Paid: true,
        x402Payer: '0xPAYER',
        x402PaymentHeader: 'hdr',
      }),
    ).get(PAID)!({});
    expect(r.isError).toBeUndefined();
    expect(lastAuthCtx?.agentId).toMatch(/^agent-/);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('(c) paid tool, MPP payment context -> AUTH ok as the MPP wallet agent', async () => {
    const r = await handlersFor('', paymentCtx({ mppPaid: true, mppPayer: '0xTEMPO' })).get(PAID)!(
      {},
    );
    expect(r.isError).toBeUndefined();
    expect(lastAuthCtx?.agentId).toMatch(/^agent-/);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('(d) free tool, no key -> 401 Missing Authorization header', async () => {
    const r = await handlersFor('').get(FREE)!({});
    expect(r.isError).toBe(true);
    const body = parse(r);
    expect(body.message).toBe(
      'Missing Authorization header. Send Authorization: Bearer <api_key> or X-API-Key: <api_key>',
    );
  });

  it('(e) non-empty malformed key -> 401 Invalid API key format (unchanged)', async () => {
    const r = await handlersFor('bad').get(PAID)!({});
    expect(parse(r).message).toBe('Invalid API key format');
  });

  it('(f) valid key -> looked up, agent served (unchanged)', async () => {
    const key = 'ak_live_' + 'a'.repeat(32);
    mockFindUnique.mockResolvedValue({ agent_id: 'agent-keyed', tier: 'free', status: 'active' });
    const r = await handlersFor(key).get(PAID)!({});
    if (r.isError) throw new Error(r.content[0].text);
    expect(lastAuthCtx?.agentId).toBe('agent-keyed');
  });
});
