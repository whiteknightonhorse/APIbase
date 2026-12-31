import { Prisma } from '@prisma/client';
import { isInternalWallet } from '../config/internal-wallets';
import { getPrisma } from '../services/prisma.service';

/**
 * MARKET-SIGNALS-APIBASE-1226 ruling-2: hourly counts of paid calls by listed wallets and by other
 * wallets, served by GET /policy/paid-traffic.json. Counts only: no address of any payer leaves here.
 * A failed query or Redis write throws; nothing is stored and nothing is deleted, so the last good
 * object expires on its own.
 */

export const PAID_TRAFFIC_KEY = 'public:paid-traffic';
export const PAID_TRAFFIC_TTL_SECONDS = 93_600; // 26 h
export const PAID_TRAFFIC_SCHEMA = 'apibase-paid-traffic/1';

const WINDOW_DAYS = [7, 30] as const;
type WindowDays = (typeof WINDOW_DAYS)[number];
const DAY_MS = 86_400_000;

/** One payer in one window. */
export interface PayerRow {
  payer: string;
  calls: number;
  usd: string;
  days: number;
}

function bounds(days: WindowDays, now: Date): { from: Date; to: Date } {
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from: new Date(to.getTime() - days * DAY_MS), to };
}

const day = (d: Date): string => d.toISOString().slice(0, 10);

export function paidTrafficSql(days: WindowDays, now: Date): Prisma.Sql {
  const { from, to } = bounds(days, now);
  return Prisma.sql`
    SELECT lower(payer) AS payer,
           count(*) AS calls,
           sum(cost_usd)::text AS usd,
           count(DISTINCT (created_at AT TIME ZONE 'UTC')::date) AS days
    FROM execution_ledger
    WHERE billing_status = 'PAID'
      AND payer IS NOT NULL
      AND payer <> ''
      AND x402_onchain_settled IS DISTINCT FROM false
      AND created_at >= ${from.toISOString()}::timestamptz AND created_at < ${to.toISOString()}::timestamptz
    GROUP BY lower(payer)`;
}

function total(rows: PayerRow[]): { paid_calls: number; usd: string } {
  return {
    paid_calls: rows.reduce((n, r) => n + r.calls, 0),
    usd: rows.reduce((sum, r) => sum.plus(r.usd), new Prisma.Decimal(0)).toFixed(4),
  };
}

export function buildPaidTraffic(rows: Record<WindowDays, PayerRow[]>, now: Date) {
  return {
    schema: PAID_TRAFFIC_SCHEMA,
    measured_at: now.toISOString(),
    wallet_list: 'https://apibase.pro/policy/test-wallets.json',
    scope: 'Paid platform tool calls on x402 and MPP. Orders paid to merchants are not included.',
    note: 'A wallet that is not on the list is not thereby a customer. How to check a payer: https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md#team-and-test-wallets',
    windows: WINDOW_DAYS.map((days) => {
      const bound = bounds(days, now);
      const from = day(bound.from);
      const to = day(new Date(bound.to.getTime() - DAY_MS));
      const listed = total(rows[days].filter((r) => isInternalWallet(r.payer)));
      const others = rows[days].filter((r) => !isInternalWallet(r.payer));
      const other = {
        ...total(others),
        distinct_payers: others.length,
        payers_on_more_than_one_day: others.filter((r) => r.days > 1).length,
      };
      return {
        days,
        from,
        to,
        listed,
        other,
        line: `${from} to ${to} (UTC days): ${listed.paid_calls} paid calls by wallets on our list, ${other.paid_calls} paid calls by other wallets, ${other.distinct_payers} distinct other payers, ${other.payers_on_more_than_one_day} of them paid on more than one day.`,
      };
    }),
  };
}

interface Db {
  $queryRaw(query: Prisma.Sql): PromiseLike<unknown>;
}

interface Store {
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
}

async function queryWindow(db: Db, days: WindowDays, now: Date): Promise<PayerRow[]> {
  const rows = (await db.$queryRaw(paidTrafficSql(days, now))) as Array<{
    payer: string;
    calls: bigint;
    usd: unknown;
    days: bigint;
  }>;
  return rows.map((r) => ({
    payer: r.payer,
    calls: Number(r.calls),
    usd: String(r.usd),
    days: Number(r.days),
  }));
}

export async function run(
  redis: Store,
  db: Db = getPrisma(),
  now: Date = new Date(),
): Promise<void> {
  const rows = {
    7: await queryWindow(db, 7, now),
    30: await queryWindow(db, 30, now),
  };
  await redis.set(
    PAID_TRAFFIC_KEY,
    JSON.stringify(buildPaidTraffic(rows, now)),
    'EX',
    PAID_TRAFFIC_TTL_SECONDS,
  );
}
