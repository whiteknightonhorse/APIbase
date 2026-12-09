/**
 * T-1048: a wallet-authenticated call (x402 or MPP, no API key) is refused with 403
 * "Agent is <status>" when the wallet's agent is not active, exactly as the Bearer branch does.
 */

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
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// x402 payload decode/parse -- controlled per test via the module-level
// mock's return value (garbage-vs-well-formed is simulated by parse success).
let decodedPayload: unknown = {
  accepted: {},
  payload: {
    authorization: {
      from: '0xPAYER',
      to: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
      value: '250000',
      validAfter: '0',
      validBefore: String(Math.floor(Date.now() / 1000) + 60),
      nonce: '0xnonce-auth-parity-test',
    },
  },
};
let parseShouldFail = false;
jest.mock('@x402/core/http', () => ({
  decodePaymentSignatureHeader: jest.fn((header: string) => {
    if (header === 'undecodable-garbage') throw new Error('cannot decode');
    return { decoded: true };
  }),
}));
jest.mock('@x402/core/schemas', () => ({
  parsePaymentPayload: jest.fn(() => {
    if (parseShouldFail) return { success: false, error: { issues: [] } };
    return { success: true, data: decodedPayload };
  }),
}));

// The facilitator verify -- controlled per test.
const mockVerify = jest.fn();
jest.mock('../../src/services/x402-server.service', () => ({
  getSharedResourceServer: () => ({ verifyPayment: mockVerify }),
}));

// Agent persistence -- controlled per test, and this is exactly what "zero
// rows created" means in this suite.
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

// Redis: a real in-memory fake so the agent-lookup cache path runs for real.
function createFakeRedis() {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<'OK'> {
      store.set(key, value);
      return 'OK';
    },
    __reset() {
      store.clear();
    },
  };
}
const fakeRedis = createFakeRedis();
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => fakeRedis,
}));

const mockRecord = jest.fn();
jest.mock('../../src/services/refund-ledger.service', () => ({
  recordRefundOwed: (...a: unknown[]) => mockRecord(...a),
}));
jest.mock('../../src/services/escrow.service', () => ({ finalize: jest.fn(), refund: jest.fn() }));
jest.mock('../../src/pipeline/stages/x402-settle', () => ({ settleX402: jest.fn() }));

import { authStage } from '../../src/pipeline/stages/auth.stage';
import { recordMppRefundIfOwed } from '../../src/pipeline/stages/escrow-finalize.stage';
import { createPipelineContext } from '../../src/pipeline/types';

function x402Ctx() {
  const c = createPipelineContext('req-1', 'POST', '/mcp', {}, {});
  c.x402Paid = true;
  c.x402PaymentHeader = 'a-real-signed-x402-payment';
  return c;
}
function mppCtx(withHeader: boolean) {
  const c = createPipelineContext(
    'req-2',
    'POST',
    '/mcp',
    {},
    withHeader ? { authorization: 'Payment abc' } : {},
  );
  c.mppPaid = true;
  c.mppPayer = '0xmpppayer';
  return c;
}
function row(status: string) {
  return { agent_id: 'agent-w-1', tier: 'paid', status };
}

beforeEach(() => {
  fakeRedis.__reset();
  mockVerify.mockReset();
  mockFindUnique.mockReset();
  mockCreate.mockReset();
  mockRecord.mockReset();
  mockVerify.mockResolvedValue({ isValid: true, payer: '0xREALPAYER' });
});

function expectRefused(result: Awaited<ReturnType<typeof authStage.execute>>, msg: string) {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe(403);
    expect(result.error.error).toBe('forbidden');
    expect(result.error.message).toBe(msg);
  }
}

describe('AUTH stage — wallet auto-auth honours agent status (T-1048)', () => {
  it('(a) x402, existing agent deleted -> 403 "Agent is deleted", no create', async () => {
    mockFindUnique.mockResolvedValue(row('deleted'));
    expectRefused(await authStage.execute(x402Ctx()), 'Agent is deleted');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('(b) x402, existing agent suspended -> 403 "Agent is suspended"', async () => {
    mockFindUnique.mockResolvedValue(row('suspended'));
    expectRefused(await authStage.execute(x402Ctx()), 'Agent is suspended');
  });

  it('(c) MPP without Authorization header, agent deleted -> 403, no create', async () => {
    mockFindUnique.mockResolvedValue(row('deleted'));
    expectRefused(await authStage.execute(mppCtx(false)), 'Agent is deleted');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('(d) Authorization: Payment, agent suspended -> 403 "Agent is suspended"', async () => {
    mockFindUnique.mockResolvedValue(row('suspended'));
    expectRefused(await authStage.execute(mppCtx(true)), 'Agent is suspended');
  });

  it('(e) status served from the Redis cache as deleted -> 403', async () => {
    mockFindUnique.mockResolvedValue(row('active'));
    mockVerify.mockResolvedValue({ isValid: true, payer: '0xCACHED' });
    const first = await authStage.execute(x402Ctx());
    expect(first.ok).toBe(true);
    await new Promise((r) => setImmediate(r)); // let the fire-and-forget cache write land
    // Flip the cached entry to deleted; PG must not be read again.
    const { createHash } = await import('node:crypto');
    const h = createHash('sha256').update('x402:0xcached').digest('hex');
    await fakeRedis.set(`agent:${h}`, JSON.stringify(row('deleted')));
    mockFindUnique.mockReset();
    expectRefused(await authStage.execute(x402Ctx()), 'Agent is deleted');
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('(f) x402, active agent -> ok with that agentId', async () => {
    mockFindUnique.mockResolvedValue(row('active'));
    const r = await authStage.execute(x402Ctx());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.agentId).toBe('agent-w-1');
  });

  it('(g) MPP, active agent -> ok', async () => {
    mockFindUnique.mockResolvedValue(row('active'));
    const r = await authStage.execute(mppCtx(false));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.agentId).toBe('agent-w-1');
  });

  it('(h) no row -> a new active agent is created and served', async () => {
    mockFindUnique.mockResolvedValue(null);
    mockCreate.mockResolvedValue(row('active'));
    const r = await authStage.execute(x402Ctx());
    expect(r.ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('(i) a refused MPP payer is booked a refund: reason pipeline_stopped:AUTH:403:forbidden', async () => {
    mockRecord.mockResolvedValue({});
    await recordMppRefundIfOwed(mppCtx(false), 'AUTH', { code: 403, error: 'forbidden' });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord.mock.calls[0][0].reason).toBe('pipeline_stopped:AUTH:403:forbidden');
  });
});
