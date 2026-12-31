/**
 * T-1345: idempotent replay is per API key or per known paying wallet. An MPP caller without a
 * key whose paying wallet is not known has none. authStage and idempotencyStage are real.
 */

jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/x402-server.service', () => ({
  getSharedResourceServer: () => ({ verifyPayment: jest.fn() }),
}));

const mockFindUnique = jest.fn();
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({
    agent: { findUnique: (...a: unknown[]) => mockFindUnique(...a), create: jest.fn() },
  }),
}));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ get: async () => null, set: async () => 'OK' }),
}));

const mockCheck = jest.fn();
const mockSetPending = jest.fn();
jest.mock('../../src/services/idempotency.service', () => ({
  checkIdempotency: (...a: unknown[]) => mockCheck(...a),
  setPending: (...a: unknown[]) => mockSetPending(...a),
}));

import { createHash } from 'node:crypto';
import { authStage } from '../../src/pipeline/stages/auth.stage';
import { idempotencyStage } from '../../src/pipeline/stages/idempotency.stage';
import { createPipelineContext, type PipelineContext } from '../../src/pipeline/types';
import { hashApiKey } from '../../src/services/api-key.service';

const KEY = 'key-0123456789abcdef';
const WALLET = '0x' + '1a'.repeat(20);
const UNKNOWN = 'unknown-mpp-payer';
const API_KEY = 'ak_live_' + 'a'.repeat(32);

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** One agent per key hash, so each identity has its own id. */
const agentIdFor = (keyHash: string) => `agent-${keyHash.slice(0, 12)}`;

async function run(
  mppPayer: string | null,
  headers: Record<string, string>,
): Promise<PipelineContext> {
  const ctx = createPipelineContext('req', 'POST', '/mcp', {}, headers);
  ctx.mppPaid = true;
  ctx.mppPayer = mppPayer ?? undefined;
  const auth = await authStage.execute(ctx);
  if (!auth.ok) throw new Error(`auth refused: ${auth.error.message}`);
  const idem = await idempotencyStage.execute(auth.value);
  if (!idem.ok) throw new Error(`idempotency refused: ${idem.error.message}`);
  return idem.value;
}

/** Both routes into the MPP wallet agent: a keyless session and `Authorization: Payment`. */
const KEYLESS: Array<[string, Record<string, string>]> = [
  ['no Authorization header', { 'x-idempotency-key': KEY }],
  ['Authorization: Payment', { authorization: 'Payment cred', 'x-idempotency-key': KEY }],
];

async function expectNoReplay(mppPayer: string | null): Promise<void> {
  for (const [, headers] of KEYLESS) {
    for (let call = 0; call < 2; call++) {
      const out = await run(mppPayer, headers);
      expect(out.idempotencyKey).toBeUndefined();
      expect(out.executionId).toBeDefined();
    }
  }
  expect(mockCheck).not.toHaveBeenCalled();
  expect(mockSetPending).not.toHaveBeenCalled();
}

beforeEach(() => {
  mockCheck.mockReset().mockResolvedValue({ action: 'proceed' });
  mockSetPending.mockReset().mockResolvedValue(undefined);
  mockFindUnique.mockReset().mockImplementation(async (q: { where: { api_key_hash: string } }) => ({
    agent_id: agentIdFor(q.where.api_key_hash),
    tier: 'paid',
    status: 'active',
  }));
});

it('an MPP caller whose paying wallet is not known has no idempotent replay', async () => {
  await expectNoReplay(UNKNOWN);
});

it('an MPP caller whose paying wallet is absent has no idempotent replay', async () => {
  await expectNoReplay(null);
});

it('an MPP caller with a known paying wallet keeps the idempotent replay', async () => {
  for (const [, headers] of KEYLESS) {
    mockCheck.mockClear();
    const out = await run(WALLET, headers);
    expect(out.idempotencyKey).toBe(KEY);
    expect(mockCheck).toHaveBeenCalledWith(agentIdFor(sha(`mpp:${WALLET}`)), KEY);
  }
});

it('an API key keeps the idempotent replay when the paying wallet is not known', async () => {
  const routes: Array<Record<string, string>> = [
    { 'x-api-key': API_KEY, 'x-idempotency-key': KEY },
    { authorization: 'Payment cred', 'x-api-key': API_KEY, 'x-idempotency-key': KEY },
    { authorization: `Bearer ${API_KEY}`, 'x-idempotency-key': KEY },
  ];
  for (const headers of routes) {
    mockCheck.mockClear();
    const out = await run(UNKNOWN, headers);
    expect(out).not.toHaveProperty('payerUnknown');
    expect(out.idempotencyKey).toBe(KEY);
    expect(mockCheck).toHaveBeenCalledWith(agentIdFor(hashApiKey(API_KEY)), KEY);
  }
});
