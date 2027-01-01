// T-1273: the answer of an upstream-paid tool never reaches the shared cache or the single-flight
// lock, so every delivered call is one paid call to the provider.

jest.mock('../../src/services/cache.service', () => ({
  generateCacheKey: jest.fn(() => 'mock-key'),
  getCache: jest.fn(),
  setCache: jest.fn(),
  acquireLock: jest.fn(),
  releaseLock: jest.fn(),
  waitForResult: jest.fn(),
}));
jest.mock('../../src/services/prefetch.service', () => ({ enqueuePrefetch: jest.fn() }));

import {
  isUpstreamPaidTool,
  setUpstreamConfig,
  upstreamPaySchema,
} from '../../src/adapters/_upstream-402/config';
import { cacheStage } from '../../src/pipeline/stages/cache.stage';
import { cacheSetStage } from '../../src/pipeline/stages/cache-set.stage';
import * as cacheService from '../../src/services/cache.service';
import type { PipelineContext } from '../../src/pipeline/types';

const PAID_TOOL = 'paidprov.read';

const block = upstreamPaySchema.parse({
  rail: 'x402',
  network: 'eip155:8453',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  listed_price_usd: '0.002',
  max_price_usd: '0.002',
  pay_to_allowlist: [`0x${'1'.repeat(40)}`],
  tools: { [PAID_TOOL]: { method: 'GET', url: 'https://paidprov.example/read' } },
});

function makeCtx(toolId: string): PipelineContext {
  return { requestId: 'req_test', toolId, body: { q: 'same input' } } as unknown as PipelineContext;
}

describe('an upstream-paid answer is never stored (T-1273)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setUpstreamConfig(new Map([['paidprov', block]]));
  });
  afterAll(() => setUpstreamConfig(null));

  it('cacheStage reads no cache and takes no lock for an upstream-paid tool', async () => {
    const ctx = makeCtx(PAID_TOOL);
    const result = await cacheStage.execute(ctx);

    expect(result.ok).toBe(true);
    expect(cacheService.getCache).not.toHaveBeenCalled();
    expect(cacheService.acquireLock).not.toHaveBeenCalled();
    expect(cacheService.waitForResult).not.toHaveBeenCalled();
    expect(ctx.cacheHit).toBe(false);
    expect(ctx.isLockOwner).toBe(true);
    expect(ctx.answerNotStored).toBe(true);
    expect(ctx.cacheKey).toBeUndefined();
  });

  it('cacheStage uses the shared cache as before for a tool outside the block', async () => {
    (cacheService.getCache as jest.Mock).mockResolvedValue(null);
    (cacheService.acquireLock as jest.Mock).mockResolvedValue(true);

    const ctx = makeCtx('weather.get_current');
    await cacheStage.execute(ctx);

    expect(cacheService.getCache).toHaveBeenCalledWith('mock-key');
    expect(ctx.cacheKey).toBe('mock-key');
    expect(ctx.answerNotStored).toBeUndefined();
  });

  it('cacheSetStage writes nothing and releases no lock without a cache key', async () => {
    const ctx = makeCtx(PAID_TOOL);
    await cacheStage.execute(ctx);
    ctx.providerResponse = { data: { text: 'answer' } };
    const result = await cacheSetStage.execute(ctx);

    expect(result.ok).toBe(true);
    expect(cacheService.setCache).not.toHaveBeenCalled();
    expect(cacheService.releaseLock).not.toHaveBeenCalled();
    expect(ctx.cacheSet).toBeUndefined();
  });

  it('isUpstreamPaidTool is true only for a tool listed in the block of its provider', () => {
    expect(isUpstreamPaidTool(PAID_TOOL)).toBe(true);
    expect(isUpstreamPaidTool('paidprov.other')).toBe(false);
    expect(isUpstreamPaidTool('unknownprov.read')).toBe(false);
  });
});
