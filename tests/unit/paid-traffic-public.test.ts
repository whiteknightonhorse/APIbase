/**
 * MARKET-SIGNALS-APIBASE-1226 ruling-2: /policy/paid-traffic.json. Paid calls by listed wallets and
 * by other wallets, counts only; a failure publishes no number. No network, no database, no Redis.
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/prisma.service', () => ({ getPrisma: () => ({}) }));

import {
  buildPaidTraffic,
  paidTrafficSql,
  run,
  PAID_TRAFFIC_KEY,
  type PayerRow,
} from '../../src/jobs/paid-traffic-public.job';
import { dbDescribe, migrate, requireTestDb } from './helpers/shop-db';
import { createPaidTrafficRouter } from '../../src/routes/paid-traffic.router';

const ROOT = join(__dirname, '..', '..');
const LISTED = (
  JSON.parse(readFileSync(join(ROOT, 'config/autopilot/internal-wallets.json'), 'utf-8')) as Array<{
    address: string;
  }>
).map((w) => w.address);
const OTHER_A = '0x' + 'a1'.repeat(20);
const OTHER_B = '0x' + 'b2'.repeat(20);
const NOW = new Date('2026-12-26T12:58:00Z');
const AGENT = randomUUID();

const row = (payer: string, calls: number, usd: string, days: number): PayerRow => ({
  payer,
  calls,
  usd,
  days,
});
const both = (rows: PayerRow[]) => ({ 7: rows, 30: rows });

describe('buildPaidTraffic', () => {
  it('a: listed payers only gives numeric zeros for the others', () => {
    const [w7] = buildPaidTraffic(
      both([row(LISTED[0], 3, '0.0030', 2), row(LISTED[1], 4, '0.0041', 1)]),
      NOW,
    ).windows;
    expect(w7.listed).toEqual({ paid_calls: 7, usd: '0.0071' });
    expect(w7.other).toEqual({
      paid_calls: 0,
      usd: '0.0000',
      distinct_payers: 0,
      payers_on_more_than_one_day: 0,
    });
    expect(w7.line).toBe(
      '2026-12-19 to 2026-12-25 (UTC days): 7 paid calls by wallets on our list, 0 paid calls by other wallets, 0 distinct other payers, 0 of them paid on more than one day.',
    );
  });

  it('b: distinct other payers and repeat payers', () => {
    const [w7] = buildPaidTraffic(
      both([row(OTHER_A, 5, '0.0050', 3), row(OTHER_B, 1, '0.0010', 1)]),
      NOW,
    ).windows;
    expect(w7.other).toEqual({
      paid_calls: 6,
      usd: '0.0060',
      distinct_payers: 2,
      payers_on_more_than_one_day: 1,
    });
  });

  it('c: a listed payer in upper case is listed', () => {
    const upper = '0x' + LISTED[0].slice(2).toUpperCase();
    const [w7] = buildPaidTraffic(both([row(upper, 2, '0.0020', 1)]), NOW).windows;
    expect(w7.listed.paid_calls).toBe(2);
    expect(w7.other.distinct_payers).toBe(0);
  });

  it('e: the result names no other payer', () => {
    const json = JSON.stringify(
      buildPaidTraffic(both([row(OTHER_A, 5, '0.0050', 3), row('tempo-payer-x', 1, '1', 1)]), NOW),
    );
    expect(json).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(json).not.toContain(OTHER_A);
    expect(json).not.toContain('tempo-payer-x');
  });

  it('f: windows are complete UTC days; `to` is the last day inside', () => {
    const out = buildPaidTraffic(both([]), NOW);
    expect(out.measured_at).toBe('2026-12-26T12:58:00.000Z');
    expect(out.windows.map((w) => [w.days, w.from, w.to])).toEqual([
      [7, '2026-12-19', '2026-12-25'],
      [30, '2026-11-26', '2026-12-25'],
    ]);
  });
});

describe('paidTrafficSql', () => {
  it('d: filters and binds the bounds as parameters', () => {
    const q = paidTrafficSql(7, NOW);
    const text = q.sql.replace(/\s+/g, ' ');
    expect(text).toContain("billing_status = 'PAID'");
    expect(text).toContain('payer IS NOT NULL');
    expect(text).toContain("payer <> ''");
    expect(text).toContain('x402_onchain_settled IS DISTINCT FROM false');
    expect(text).toContain('created_at >= ?::timestamptz AND created_at < ?::timestamptz');
    expect(text).toContain('GROUP BY lower(payer)');
    expect(text).not.toContain('2026-');
    expect(q.values).toEqual(['2026-12-19T00:00:00.000Z', '2026-12-26T00:00:00.000Z']);
    expect(paidTrafficSql(30, NOW).values[0]).toBe('2026-11-26T00:00:00.000Z');
  });
});

dbDescribe('paidTrafficSql (real Postgres)', () => {
  let db: PrismaClient;
  beforeAll(async () => {
    migrate();
    db = new PrismaClient({ datasourceUrl: requireTestDb() });
    await db.$executeRawUnsafe(
      `CREATE TABLE execution_ledger_t1234 PARTITION OF execution_ledger FOR VALUES FROM ('2031-01-01') TO ('2031-04-01')`,
    );
    await db.$executeRawUnsafe(
      `INSERT INTO agents (agent_id, api_key_hash) VALUES ($1::uuid, $2)`,
      AGENT,
      '7'.repeat(64),
    );
    await db.$executeRawUnsafe(
      `INSERT INTO tools (tool_id, name, provider, category, namespace, status_source, status_reason, status_changed_at)
       VALUES ('t1234.probe', 'probe', 't1234', 'test', 't1234', 'manual', 'test fixture', now())`,
    );
  }, 120_000);
  afterAll(async () => {
    await db.$executeRawUnsafe('DROP TABLE IF EXISTS execution_ledger_t1234');
    await db.$disconnect();
  });

  it('counts PAID, settled-or-unknown rows inside the UTC window, grouped by lower(payer)', async () => {
    const add = (
      payer: string | null,
      at: string,
      billing = 'PAID',
      settled: boolean | null = null,
    ) =>
      db.$executeRaw`
        INSERT INTO execution_ledger
          (execution_id, agent_id, tool_id, status, billing_status, cost_usd, payer, x402_onchain_settled, created_at)
        VALUES (${randomUUID()}::uuid, ${AGENT}::uuid, 't1234.probe', 'success', ${billing}, 0.002,
                ${payer}, ${settled}, ${at}::timestamptz)`;
    await add(OTHER_A, '2031-03-03T00:00:00Z'); // first instant of the window
    await add(OTHER_A.toUpperCase(), '2031-03-03T23:59:59Z', 'PAID', true);
    await add(OTHER_A, '2031-03-09T23:59:59Z'); // last second of the window
    await add(OTHER_A, '2031-03-10T00:00:00Z'); // run day: out
    await add(OTHER_A, '2031-03-02T23:59:59Z'); // before the window: out
    await add(OTHER_B, '2031-03-05T10:00:00Z', 'PAID', false);
    await add(OTHER_B, '2031-03-05T10:00:00Z', 'REFUNDED');
    await add('', '2031-03-05T10:00:00Z');
    await add(null, '2031-03-05T10:00:00Z');

    const set = jest.fn().mockResolvedValue('OK');
    await run({ set }, db, new Date('2031-03-10T12:00:00Z'));
    const [w7, w30] = JSON.parse(set.mock.calls[0][1]).windows;
    expect(w7.other).toEqual({
      paid_calls: 3,
      usd: '0.0060',
      distinct_payers: 1,
      payers_on_more_than_one_day: 1,
    });
    expect(w7.listed.paid_calls).toBe(0);
    expect(w30.other.paid_calls).toBe(4);
  });
});

describe('job', () => {
  it('g: a failed query throws and Redis is not written', async () => {
    const set = jest.fn();
    const db = { $queryRaw: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(run({ set }, db, NOW)).rejects.toThrow('db down');
    expect(set).not.toHaveBeenCalled();
  });

  it('g: a failure of the second window alone writes nothing', async () => {
    const set = jest.fn();
    const db = {
      $queryRaw: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('timeout')),
    };
    await expect(run({ set }, db, NOW)).rejects.toThrow('timeout');
    expect(set).not.toHaveBeenCalled();
  });

  it('g: a failed Redis write throws', async () => {
    const set = jest.fn().mockRejectedValue(new Error('redis down'));
    const db = { $queryRaw: jest.fn().mockResolvedValue([]) };
    await expect(run({ set }, db, NOW)).rejects.toThrow('redis down');
  });

  it('stores the object for 26 hours, converting database types', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const db = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([
          { payer: OTHER_A, calls: 2n, usd: { toString: () => '0.002' }, days: 2n },
        ]),
    };
    await run({ set }, db, NOW);
    expect(set).toHaveBeenCalledTimes(1);
    const [key, value, mode, ttl] = set.mock.calls[0];
    expect([key, mode, ttl]).toEqual([PAID_TRAFFIC_KEY, 'EX', 93600]);
    expect(PAID_TRAFFIC_KEY).toBe('public:paid-traffic');
    const stored = JSON.parse(value);
    expect(Object.keys(stored)).toEqual([
      'schema',
      'measured_at',
      'wallet_list',
      'scope',
      'note',
      'windows',
    ]);
    expect(stored.schema).toBe('apibase-paid-traffic/1');
    expect(stored.windows[0].other).toEqual({
      paid_calls: 2,
      usd: '0.0020',
      distinct_payers: 1,
      payers_on_more_than_one_day: 1,
    });
    expect(value).not.toContain(OTHER_A);
  });
});

async function get(read: () => Promise<string | null>) {
  const app = express();
  app.use(createPaidTrafficRouter(read));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/policy/paid-traffic.json`);
    return { res, body: await res.text() };
  } finally {
    server.close();
  }
}

describe('GET /policy/paid-traffic.json', () => {
  const stored = JSON.stringify(buildPaidTraffic(both([row(OTHER_A, 1, '0.0010', 1)]), NOW));

  it('h: 200 with the stored object', async () => {
    const { res, body } = await get(async () => stored);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(body).toBe(stored);
  });

  it.each([
    ['key absent', async () => null],
    ['unparseable value', async () => '{"windows":'],
    ['value of another shape', async () => '0'],
    [
      'Redis error',
      async (): Promise<string | null> => {
        throw new Error('redis down');
      },
    ],
  ])('h: 503 and no number when %s', async (_name, read) => {
    const { res, body } = await get(read);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('3600');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(JSON.parse(body)).toEqual({
      schema: 'apibase-paid-traffic/1',
      status: 'unavailable',
      error: 'figures_unavailable',
      message: 'The figures could not be computed. No number is published until a run succeeds.',
    });
    expect(body).not.toMatch(/"(paid_calls|usd|distinct_payers)"/);
  });

  it('the route lists its rate limiter literally', () => {
    const src = readFileSync(join(ROOT, 'src/routes/paid-traffic.router.ts'), 'utf-8');
    expect(src).toMatch(/'\/policy\/paid-traffic\.json',\s*paidTrafficLimiter,/);
  });
});

describe('wiring', () => {
  it('nginx proxies the path to the app without a CORS header', () => {
    const conf = readFileSync(join(ROOT, 'nginx/nginx.conf'), 'utf-8');
    const m = /location = \/policy\/paid-traffic\.json \{([^}]*)\}/.exec(conf);
    expect(m).not.toBeNull();
    expect(m![1]).toContain('proxy_pass http://api_backend');
    expect(m![1]).toContain('limit_req zone=api_limit');
    expect(m![1]).not.toContain('Access-Control');
  });

  it('the worker registers the job and the app mounts the router', () => {
    const worker = readFileSync(join(ROOT, 'src/worker/server.ts'), 'utf-8');
    expect(worker).toContain("name: 'paid-traffic-public'");
    expect(worker).toContain("cron: '25 * * * *'");
    const app = readFileSync(join(ROOT, 'src/api/app.ts'), 'utf-8');
    expect(app).toContain('app.use(createPaidTrafficRouter());');
  });
});
