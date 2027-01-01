/**
 * T-1131: a refused call of a tool withdrawn for a spent quota is counted per provider and hashed
 * caller -- at TOOL_STATUS/precheck, and for MCP, where the withdrawn tool is not registered.
 */
const hincrby = jest.fn().mockResolvedValue(1);
const expire = jest.fn().mockResolvedValue(1);

jest.mock('../../src/services/redis.service', () => ({
  getSharedRedis: () => ({ hincrby, expire }),
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/alternatives.service', () => ({
  getAlternativesForTool: async () => [],
  getCapabilityForTool: () => undefined,
}));
jest.mock('../../src/services/tool-breaker.service', () => ({ isOpen: async () => 0 }));
jest.mock('../../src/adapters/_upstream-402/config', () => ({
  upstreamGateForTool: async () => null,
}));
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: () => ({}) }));

import {
  __setToolCacheEntryForTest,
  checkToolAvailability,
  noteQuotaRefusal,
} from '../../src/pipeline/stages/tool-status.stage';
import { callerIdOf, type CallerHint } from '../../src/services/quota-demand.service';
import { callerHintOf } from '../../src/pipeline/caller-hint';
import { createPipelineContext } from '../../src/pipeline/types';

const entry = (tool_id: string, status: string, status_reason: string | null) => ({
  tool_id,
  status,
  status_reason,
  provider: 'prepaidtest',
  price_usd: 0.014,
  cache_ttl: 0,
  upstream_cost_usd: 0.01,
});

beforeEach(() => {
  hincrby.mockClear();
  __setToolCacheEntryForTest(entry('pp.gone', 'unavailable', 'quota_exhausted'));
  __setToolCacheEntryForTest(entry('pp.down', 'unavailable', 'provider_down'));
  __setToolCacheEntryForTest(entry('pp.live', 'healthy', null));
});

// The counter is fire-and-forget behind a lazy import.
const settled = () => new Promise((r) => setTimeout(r, 20));

describe('T-1131 refused-call count', () => {
  it('counts a refused withdrawn tool once, under the provider and the hashed caller', async () => {
    const res = await checkToolAvailability('pp.gone', { agentId: 'agent-1' });
    expect(res?.code).toBe(503);
    await settled();
    expect(hincrby).toHaveBeenCalledTimes(1);
    expect(hincrby).toHaveBeenCalledWith(
      'quota_refused:prepaidtest',
      callerIdOf({ agentId: 'agent-1' }),
      1,
    );
  });

  it('counts nothing for another reason, a live tool, or a call without a caller', async () => {
    await checkToolAvailability('pp.down', { ip: '203.0.113.1' });
    await checkToolAvailability('pp.live', { ip: '203.0.113.1' });
    await checkToolAvailability('pp.gone');
    noteQuotaRefusal('pp.unknown', { ip: '203.0.113.1' });
    await settled();
    expect(hincrby).not.toHaveBeenCalled();
  });

  it('a Redis failure never reaches the caller', async () => {
    hincrby.mockRejectedValueOnce(new Error('redis down'));
    await expect(checkToolAvailability('pp.gone', { ip: '1.2.3.4' })).resolves.toMatchObject({
      code: 503,
    });
  });

  it('tells callers apart: agent id, then wallet, then address; odd shapes are unknown', () => {
    const ids = [
      callerIdOf({ agentId: 'agent-1', payer: '0xAB', ip: '1.1.1.1' }),
      callerIdOf({ payer: '0xAB', ip: '1.1.1.1' }),
      callerIdOf({ ip: '1.1.1.1' }),
      callerIdOf({ agentId: ['x'], ip: undefined }),
    ];
    expect(ids.map((i) => i[0])).toEqual(['a', 'w', 'i', 'u']);
    expect(callerIdOf({ payer: '0xab' })).toBe(ids[1]);
  });

  it('a hint carrying only a credential is unknown and the key text never reaches Redis', async () => {
    for (const hint of [{ authorization: 'Bearer ak_secret' }, { apiKey: 'ak_secret' }]) {
      await checkToolAvailability('pp.gone', hint as unknown as CallerHint);
    }
    await settled();
    expect(hincrby.mock.calls.map((c) => c[1])).toEqual([callerIdOf({}), callerIdOf({})]);
    expect(callerIdOf({}).startsWith('u:')).toBe(true);
    expect(JSON.stringify([hincrby.mock.calls, expire.mock.calls])).not.toContain('ak_secret');
  });

  it('our own prefetch is not demand', () => {
    const ctx = createPipelineContext('prefetch-r1', 'POST', '/x', {}, {});
    expect(callerHintOf(ctx)).toBeUndefined();
  });
});
