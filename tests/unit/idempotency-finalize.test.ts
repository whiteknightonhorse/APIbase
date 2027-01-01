/**
 * Idempotency replay semantics (2026-09-01 follow-up).
 *
 * finalizeIdempotency() existed but was never called by any entry point —
 * fixing the header-name mismatch (previous pass) made setPending() actually
 * fire on every real request carrying a key, and with nothing ever closing
 * the record a legitimate retry within the 600s TTL got a PERMANENT 409
 * "in progress" instead of the intended cached-response replay. This proves
 * the three outcomes a replay must produce:
 *  - replay after success  -> cached response (not another live execution)
 *  - replay during execution -> 409 conflict (unchanged, already worked)
 *  - replay after failure  -> the cached failure, NOT a permanent 409
 */

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// Minimal fake Redis: only get/set/del are used by idempotency.service.ts.
function createFakeRedis() {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.has(key) ? store.get(key)! : null;
    },
    async set(key: string, value: string, ..._args: unknown[]): Promise<'OK'> {
      store.set(key, value);
      return 'OK';
    },
    async del(key: string): Promise<number> {
      return store.delete(key) ? 1 : 0;
    },
  };
}

const fakeRedis = createFakeRedis();
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => fakeRedis,
  getSharedRedis: () => fakeRedis,
}));

import {
  checkIdempotency,
  setPending,
  finalizePipelineIdempotency,
} from '../../src/services/idempotency.service';

describe('idempotency replay semantics', () => {
  const agentId = 'agent-1';

  it('replay after success returns the cached response, not a fresh conflict', async () => {
    const key = 'key-success';
    const executionId = 'exec-success';

    await setPending(agentId, key, executionId);
    // Pipeline ran to completion — the fix under test.
    await finalizePipelineIdempotency(
      { idempotencyKey: key, agentId, executionId, currentStage: 'RESPONSE' },
      'SUCCESS',
      200,
      JSON.stringify({ result: 'ok' }),
    );

    const replay = await checkIdempotency(agentId, key);
    expect(replay.action).toBe('return_cached');
    if (replay.action === 'return_cached') {
      expect(replay.statusCode).toBe(200);
      expect(JSON.parse(replay.body)).toEqual({ result: 'ok' });
    }
  });

  it('replay while still executing (no finalize yet) returns conflict', async () => {
    const key = 'key-inflight';
    await setPending(agentId, key, 'exec-inflight');

    const replay = await checkIdempotency(agentId, key);
    expect(replay.action).toBe('conflict');
  });

  it('replay after failure returns the cached failure, NOT a permanent conflict', async () => {
    const key = 'key-failure';
    const executionId = 'exec-failure';

    await setPending(agentId, key, executionId);
    await finalizePipelineIdempotency(
      { idempotencyKey: key, agentId, executionId, currentStage: 'ESCROW' },
      'FAILED',
      422,
      JSON.stringify({ error: 'provider_rejected' }),
    );

    const replay = await checkIdempotency(agentId, key);
    // The bug this fixes: without finalization this stays 'conflict' (409)
    // forever within the TTL. It must instead resolve to the cached outcome.
    expect(replay.action).toBe('return_cached');
    if (replay.action === 'return_cached') {
      expect(replay.statusCode).toBe(422);
    }
  });

  it('does NOT finalize (and so does not clobber a prior record) when this request never left the IDEMPOTENCY stage', async () => {
    const key = 'key-prior';
    // Simulate: a PRIOR request already succeeded and was finalized.
    await setPending(agentId, key, 'exec-prior');
    await finalizePipelineIdempotency(
      { idempotencyKey: key, agentId, executionId: 'exec-prior', currentStage: 'RESPONSE' },
      'SUCCESS',
      200,
      JSON.stringify({ result: 'prior' }),
    );

    // A second request presents the same key; IDEMPOTENCY stage itself
    // returns 'return_cached' and the pipeline never advances past it —
    // currentStage stays 'IDEMPOTENCY'. The entry point must not re-finalize.
    await finalizePipelineIdempotency(
      { idempotencyKey: key, agentId, executionId: 'exec-prior', currentStage: 'IDEMPOTENCY' },
      'FAILED',
      500,
      JSON.stringify({ error: 'should_not_overwrite' }),
    );

    const replay = await checkIdempotency(agentId, key);
    expect(replay.action).toBe('return_cached');
    if (replay.action === 'return_cached') {
      expect(replay.statusCode).toBe(200);
      expect(JSON.parse(replay.body)).toEqual({ result: 'prior' });
    }
  });

  it('a 402 is never stored: the PENDING record is dropped and the retry proceeds', async () => {
    const key = 'key-402';
    await setPending(agentId, key, 'exec-402');
    await finalizePipelineIdempotency(
      { idempotencyKey: key, agentId, executionId: 'exec-402', currentStage: 'ESCROW' },
      'FAILED',
      402,
      JSON.stringify({ error: 'payment_required' }),
    );

    expect((await checkIdempotency(agentId, key)).action).toBe('proceed');
  });

  it.each([429, 502, 503])(
    'a %i given before the tool was called is not stored: the retry proceeds',
    async (status) => {
      const key = `key-refused-${status}`;
      await setPending(agentId, key, 'exec-refused');
      await finalizePipelineIdempotency(
        { idempotencyKey: key, agentId, executionId: 'exec-refused', currentStage: 'RATE_LIMIT' },
        'FAILED',
        status,
        JSON.stringify({ error: 'refused' }),
      );

      expect(await fakeRedis.get(`idempotency:${agentId}:${key}`)).toBeNull();
      expect((await checkIdempotency(agentId, key)).action).toBe('proceed');
    },
  );

  it('a 502 after the tool was called is stored', async () => {
    const key = 'key-called-502';
    await setPending(agentId, key, 'exec-called');
    await finalizePipelineIdempotency(
      {
        idempotencyKey: key,
        agentId,
        executionId: 'exec-called',
        currentStage: 'PROVIDER_CALL',
        providerCalled: true,
      },
      'FAILED',
      502,
      JSON.stringify({ error: 'bad_gateway' }),
    );

    expect(await checkIdempotency(agentId, key)).toMatchObject({
      action: 'return_cached',
      statusCode: 502,
    });
  });

  it('SUCCESS with answerNotStored leaves no record: the repeat proceeds', async () => {
    const key = 'key-not-stored-success';
    await setPending(agentId, key, 'exec-not-stored');
    await finalizePipelineIdempotency(
      {
        idempotencyKey: key,
        agentId,
        executionId: 'exec-not-stored',
        currentStage: 'RESPONSE',
        providerCalled: true,
        answerNotStored: true,
      },
      'SUCCESS',
      200,
      JSON.stringify({ result: 'upstream-paid' }),
    );

    expect(await fakeRedis.get(`idempotency:${agentId}:${key}`)).toBeNull();
    expect((await checkIdempotency(agentId, key)).action).toBe('proceed');
  });

  it('FAILED with answerNotStored is stored as for any tool', async () => {
    const key = 'key-not-stored-failed';
    await setPending(agentId, key, 'exec-not-stored-failed');
    await finalizePipelineIdempotency(
      {
        idempotencyKey: key,
        agentId,
        executionId: 'exec-not-stored-failed',
        currentStage: 'PROVIDER_CALL',
        providerCalled: true,
        answerNotStored: true,
      },
      'FAILED',
      502,
      JSON.stringify({ error: 'bad_gateway' }),
    );

    expect(await checkIdempotency(agentId, key)).toEqual({
      action: 'return_cached',
      statusCode: 502,
      body: JSON.stringify({ error: 'bad_gateway' }),
    });
  });

  it('no-ops when there is no idempotency key at all', async () => {
    // Must not throw even with agentId/executionId absent.
    await expect(finalizePipelineIdempotency({}, 'SUCCESS', 200, '{}')).resolves.toBeUndefined();
  });
});
