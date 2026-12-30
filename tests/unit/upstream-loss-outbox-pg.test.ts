/**
 * T-1222: the upstream_loss insert against real Postgres (disposable, TEST_DATABASE_URL): once per
 * request id, and the outbox worker never selects the type (scripts/refund-alerts.py owns it).
 */
import { PrismaClient } from '@prisma/client';
import { TEST_DB_URL, dbDescribe, migrate } from './helpers/shop-db';

let mockPrisma: PrismaClient;
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: () => mockPrisma }));
jest.mock('../../src/services/redis.service', () => ({ getSharedRedis: () => ({}) }));
jest.mock('../../src/adapters/registry', () => ({ resolveAdapter: jest.fn() }));

import { providerCallStage } from '../../src/pipeline/stages/provider-call.stage';
import { resolveAdapter } from '../../src/adapters/registry';
import { createPipelineContext } from '../../src/pipeline/types';
import { HANDLED_EVENT_TYPES } from '../../src/outbox/processor';

dbDescribe('upstream_loss outbox row', () => {
  beforeAll(() => {
    migrate();
    mockPrisma = new PrismaClient({ datasourceUrl: TEST_DB_URL });
  });
  afterAll(() => mockPrisma.$disconnect());

  it('a second failure with the same request id writes none', async () => {
    (resolveAdapter as jest.Mock).mockReturnValue({
      call: jest.fn().mockRejectedValue({
        code: 'provider_error',
        upstream: { provider: 'upmock', lossUsd: 0.02, tx: null },
      }),
    });
    const requestId = `t1222-${Date.now()}`;
    for (let i = 0; i < 2; i++) {
      const ctx = createPipelineContext(requestId, 'POST', '/x', {}, {});
      ctx.toolId = 'upmock.read';
      ctx.x402Paid = true;
      await providerCallStage.execute(ctx);
    }
    const rows = await mockPrisma.$queryRawUnsafe<Array<{ processed: boolean }>>(
      `SELECT processed FROM outbox
        WHERE event_type = 'upstream_loss' AND payload->>'request_id' = $1`,
      requestId,
    );
    expect(rows).toEqual([{ processed: false }]);
    expect(HANDLED_EVENT_TYPES as readonly string[]).not.toContain('upstream_loss');
  });
});
