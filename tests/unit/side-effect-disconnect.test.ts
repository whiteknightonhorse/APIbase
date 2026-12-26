/**
 * T-1103: a side-effect tool is charged once its provider call succeeded and is not run when the
 * client left first; a call that is not charged leaves no stored idempotency result.
 * runPipeline is real, with PROVIDER_CALL and ESCROW_FINALIZE real. The other stages are doubles;
 * AUTH and SCHEMA_VALIDATION return copies of the context as the real ones do.
 */
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const mockRecord = jest.fn();
jest.mock('../../src/services/refund-ledger.service', () => ({
  recordRefundOwed: (...a: unknown[]) => mockRecord(...a),
}));
jest.mock('../../src/config/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/escrow.service', () => ({ finalize: jest.fn(), refund: jest.fn() }));
const mockSettle = jest.fn();
jest.mock('../../src/pipeline/stages/x402-settle', () => ({
  settleX402: (...a: unknown[]) => mockSettle(...a),
}));
const mockDel = jest.fn().mockResolvedValue(1);
const mockSet = jest.fn().mockResolvedValue('OK');
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ del: mockDel }),
  getSharedRedis: () => ({ del: mockDel, set: mockSet }),
}));
jest.mock('@x402/core/http', () => ({
  decodePaymentSignatureHeader: () => ({ payload: { authorization: { nonce: '0xabc' } } }),
}));

const mockAdapterCall = jest.fn();
jest.mock('../../src/adapters/registry', () => ({
  resolveAdapter: () => ({ call: (...a: unknown[]) => mockAdapterCall(...a) }),
}));
jest.mock('../../src/adapters/_upstream-402', () => ({ Upstream402Adapter: class {} }));
jest.mock('../../src/jobs/provider-health.job', () => ({ recordProbeResult: jest.fn() }));
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: jest.fn() }));
jest.mock('../../src/services/alternatives.service', () => ({
  getAlternativesForTool: jest.fn(),
  getCapabilityForTool: jest.fn(),
}));
jest.mock('../../src/services/tool-breaker.service', () => ({
  recordFailure: jest.fn(),
  recordSuccess: jest.fn(),
}));
jest.mock('../../src/services/cache.service', () => ({ releaseLock: jest.fn() }));

function mockStage(name: string, copy?: (ctx: object) => object) {
  return {
    name,
    execute: async (ctx: object) => ({ ok: true, value: copy ? copy(ctx) : ctx }),
  };
}
jest.mock('../../src/pipeline/stages/auth.stage', () => ({
  authStage: mockStage('AUTH', (c) => ({ ...c, agentId: 'agent-1' })),
}));
jest.mock('../../src/pipeline/stages/idempotency.stage', () => ({
  idempotencyStage: mockStage('IDEMPOTENCY', (c) =>
    Object.assign(c, { idempotencyKey: 'key-0123456789abcdef', executionId: 'exec-1' }),
  ),
}));
jest.mock('../../src/pipeline/stages/content-negotiation.stage', () => ({
  contentNegotiationStage: mockStage('CONTENT_NEG'),
}));
jest.mock('../../src/pipeline/stages/schema-validation.stage', () => ({
  schemaValidationStage: mockStage('SCHEMA_VALIDATION', (c) => ({ ...c })),
}));
jest.mock('../../src/pipeline/stages/tool-status.stage', () => ({
  toolStatusStage: mockStage('TOOL_STATUS'),
}));
jest.mock('../../src/pipeline/stages/cache.stage', () => ({
  cacheStage: mockStage('CACHE_OR_SINGLE_FLIGHT'),
}));
jest.mock('../../src/pipeline/stages/rate-limit.stage', () => ({
  rateLimitStage: mockStage('RATE_LIMIT'),
}));
jest.mock('../../src/pipeline/stages/escrow.stage', () => ({ escrowStage: mockStage('ESCROW') }));
jest.mock('../../src/pipeline/stages/moderation.stage', () => ({
  moderationStage: mockStage('MODERATION'),
}));
const mockLedger = jest.fn();
jest.mock('../../src/pipeline/stages/ledger-write.stage', () => ({
  ledgerWriteStage: {
    name: 'LEDGER_WRITE',
    execute: async (ctx: { billingStatus?: string; notChargedReason?: string }) => {
      mockLedger(ctx.billingStatus, ctx.notChargedReason);
      return { ok: true, value: ctx };
    },
  },
}));
jest.mock('../../src/pipeline/stages/cache-set.stage', () => ({
  cacheSetStage: mockStage('CACHE_SET'),
}));
jest.mock('../../src/pipeline/stages/response.stage', () => ({
  responseStage: mockStage('RESPONSE'),
}));

import { runPipeline } from '../../src/pipeline/pipeline';
import { createPipelineContext, type PipelineContext } from '../../src/pipeline/types';
import { watchClientDisconnect } from '../../src/pipeline/client-disconnect';
import { isSideEffectTool } from '../../src/pipeline/side-effect-tools';
import { finalizePipelineIdempotency } from '../../src/services/idempotency.service';

const SIDE_EFFECT = 'telegram.send_message';
const READ_ONLY = 'weather.get_current';
const NONCE_KEY = 'payment-nonce:x402:0xabc';

function newCtx(rail: 'x402' | 'mpp', toolId: string) {
  const ctx = createPipelineContext('req-se-1', 'POST', '/x', {}, {});
  ctx.toolId = toolId;
  ctx.toolPrice = 0.002;
  if (rail === 'x402') {
    ctx.x402Paid = true;
    ctx.x402Payer = '0xpayer';
    ctx.x402PaymentHeader = 'hdr';
  } else {
    ctx.mppPaid = true;
    ctx.mppPayer = '0xpayer';
    ctx.mppTxHash = '0xtx';
  }
  return ctx;
}

function watched(ctx: PipelineContext) {
  const res = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
  watchClientDisconnect(res as never, ctx);
  return () => res.emit('close');
}

/** The provider answers; `close` (if given) fires while the call is in flight. */
function providerAnswers(close?: () => void) {
  mockAdapterCall.mockImplementation(async () => {
    close?.();
    return { status: 200, body: { ok: true }, durationMs: 5, byteLength: 11 };
  });
}

function finalValue(r: Awaited<ReturnType<typeof runPipeline>>): PipelineContext {
  if (!r.ok) throw new Error(`pipeline stopped: ${r.error.error}`);
  return r.value;
}

beforeEach(() => {
  mockRecord.mockReset().mockResolvedValue({});
  mockSettle.mockReset();
  mockDel.mockClear();
  mockSet.mockClear();
  mockAdapterCall.mockReset();
  mockLedger.mockClear();
});

describe('isSideEffectTool', () => {
  it('covers side-effect tools and leaves read-only and shop tools out', () => {
    expect(isSideEffectTool(SIDE_EFFECT)).toBe(true);
    expect(isSideEffectTool(READ_ONLY)).toBe(false);
    expect(isSideEffectTool(undefined)).toBe(false);
  });
});

describe('client disconnect and side-effect tools (T-1103)', () => {
  it('a: x402, closed during the provider call -> settled once, PAID, nonce kept', async () => {
    const ctx = newCtx('x402', SIDE_EFFECT);
    providerAnswers(watched(ctx));
    const v = finalValue(await runPipeline(ctx));
    expect(mockSettle).toHaveBeenCalledTimes(1);
    expect(v.billingStatus).toBe('PAID');
    expect(mockDel).not.toHaveBeenCalledWith(NONCE_KEY);
    expect(v.clientDisconnected).toBe(true);
  });

  it('b: MPP, closed during the provider call -> PAID, no refund-owed row', async () => {
    const ctx = newCtx('mpp', SIDE_EFFECT);
    providerAnswers(watched(ctx));
    const v = finalValue(await runPipeline(ctx));
    expect(v.billingStatus).toBe('PAID');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(v.clientDisconnected).toBe(true);
  });

  it('c: x402, closed before PROVIDER_CALL -> not run, NOT_CHARGED, nonce released, no stored result', async () => {
    const ctx = newCtx('x402', SIDE_EFFECT);
    watched(ctx)();
    const r = await runPipeline(ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe(499);
    expect(mockAdapterCall).not.toHaveBeenCalled();
    expect(mockSettle).not.toHaveBeenCalled();
    expect(mockLedger).toHaveBeenCalledWith('NOT_CHARGED', 'client_disconnected');
    expect(mockDel).toHaveBeenCalledWith(NONCE_KEY);
    // The REST failure path finalizes with the object it created.
    await finalizePipelineIdempotency(ctx, 'FAILED', 499, '{}');
    expect(mockDel).toHaveBeenCalledWith('idempotency:agent-1:key-0123456789abcdef');
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('c: MPP, closed before PROVIDER_CALL -> not run, one refund-owed row', async () => {
    const ctx = newCtx('mpp', SIDE_EFFECT);
    watched(ctx)();
    const r = await runPipeline(ctx);
    expect(r.ok).toBe(false);
    expect(mockAdapterCall).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledTimes(1);
  });

  it('read-only tool, closed during the provider call -> the flag reaches the copy: not settled', async () => {
    const ctx = newCtx('x402', READ_ONLY);
    providerAnswers(watched(ctx));
    const v = finalValue(await runPipeline(ctx));
    expect(mockSettle).not.toHaveBeenCalled();
    expect(v.billingStatus).toBe('NOT_CHARGED');
  });

  it('d: read-only tool, closed before PROVIDER_CALL -> the adapter is still called', async () => {
    const ctx = newCtx('x402', READ_ONLY);
    watched(ctx)();
    providerAnswers();
    const v = finalValue(await runPipeline(ctx));
    expect(mockAdapterCall).toHaveBeenCalledTimes(1);
    expect(mockSettle).not.toHaveBeenCalled();
    expect(v.billingStatus).toBe('NOT_CHARGED');
  });
});

describe('finalizePipelineIdempotency (T-1103 e)', () => {
  const base = { idempotencyKey: 'k', agentId: 'a', executionId: 'e', currentStage: 'RESPONSE' };
  const run = (extra: object) =>
    finalizePipelineIdempotency({ ...base, ...extra }, 'SUCCESS', 200, '{"r":1}');

  it.each([
    ['disconnected, NOT_CHARGED', { clientDisconnected: true, billingStatus: 'NOT_CHARGED' }],
    [
      'disconnected, PAID and owed back',
      { clientDisconnected: true, billingStatus: 'PAID', mppRefundRecorded: true },
    ],
  ])('%s -> record deleted, nothing stored', async (_n, extra) => {
    await run(extra);
    expect(mockDel).toHaveBeenCalledWith('idempotency:a:k');
    expect(mockSet).not.toHaveBeenCalled();
  });

  it.each([
    ['disconnected, PAID', { clientDisconnected: true, billingStatus: 'PAID' }],
    ['connected', { billingStatus: 'NOT_CHARGED' }],
  ])('%s -> SUCCESS stored', async (_n, extra) => {
    await run(extra);
    expect(JSON.parse(mockSet.mock.calls[0][1] as string).status).toBe('SUCCESS');
    expect(mockDel).not.toHaveBeenCalled();
  });
});

describe('watchClientDisconnect on an already closed response (T-1103 f)', () => {
  it('sets the flag at once', () => {
    const ctx: { clientDisconnected?: boolean } = {};
    const res = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: true });
    watchClientDisconnect(res as never, ctx);
    expect(ctx.clientDisconnected).toBe(true);
  });

  it('a real Node response the client abandoned reads as closed to a late watcher', async () => {
    const ctx: { clientDisconnected?: boolean } = {};
    await new Promise<void>((resolve) => {
      const srv = http.createServer((_req, res) => {
        res.once('close', () => {
          watchClientDisconnect(res, ctx);
          srv.close();
          resolve();
        });
        creq.destroy();
      });
      let creq: http.ClientRequest;
      srv.listen(0, () => {
        creq = http.request({ port: (srv.address() as AddressInfo).port, method: 'POST' });
        creq.on('error', () => undefined);
        creq.end('{}');
      });
    });
    expect(ctx.clientDisconnected).toBe(true);
  });
});
