/**
 * T-1096 (GENLAYER-PHASE3-1222 ruling-2): claim-book recomputes a published refund rule for a
 * contact-form claim and books it through the ledger writer. Fakes only: no database, no network.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CONTACT_CLAIM_MAX_ATOMIC, PAYMENT_GRACE_SECONDS } from '../../src/payments/dispute-rules';
import type { RefundOwedInput } from '../../src/services/refund-ledger.service';

// The production wiring (env, Postgres) is not under test: claim-book's run() takes it as arguments.
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/config/x402.config', () => ({ getX402Config: jest.fn() }));
jest.mock('../../src/jobs/dispute-verdicts.job', () => ({}));
jest.mock('../../src/services/prisma.service', () => ({}));
jest.mock('../../src/services/refund-ledger.service', () => ({ recordRefundOwed: jest.fn() }));
jest.mock('../../src/services/public-receipt.service', () => ({
  RECEIPT_ID_RE: /^[0-9a-f]{32}$/,
}));

type Result = Record<string, unknown> & { decision: string; reason: string | null };
interface Mod {
  run(argv: unknown[], deps: unknown): Promise<Result>;
  exitCode(result: Result): number;
}
// Loaded per case, so each case reports its own failure.
const mod = (): Mod => jest.requireActual('../../src/refunds/claim-book') as Mod;

const ROOT = resolve(__dirname, '../..');
const PAYER = '0x' + 'a1'.repeat(20);
const PAYEE = '0x' + 'b2'.repeat(20);
const TX = '0x' + 'c3'.repeat(32);
const RID = 'd4'.repeat(16);
const REF = 'msg-2026-12-26.1';
const BLOCK_TIME = 1_800_000_000;
const TEAM = (
  JSON.parse(
    readFileSync(resolve(ROOT, 'config/autopilot/internal-wallets.json'), 'utf-8'),
  ) as Array<{
    address: string;
  }>
)[0]!.address;

const receipt = (over: Record<string, unknown> = {}) => ({
  schema: 'apibase-receipt/1',
  rail: 'x402-base',
  billed: true,
  upstream_status: 502,
  payer: PAYER,
  amount_atomic: '1000000',
  payment_tx: TX,
  ...over,
});

const chain = (from = PAYER, value = '1000000', to = PAYEE) => ({
  status: 1,
  transfers: [{ from, to, value_atomic: value }],
});

interface World {
  body?: Record<string, unknown> | null;
  chain?: ReturnType<typeof chain> | null;
  index?: { payment_tx: string; receipt_ids: string[]; refund_tx: string | null } | Error;
  age?: number;
  cap?: string;
  exists?: boolean;
  verdict?: string | null;
  writes?: boolean;
  stored?: { status: string } | null;
}

function world(w: World = {}) {
  const reads: string[] = [];
  const booked: RefundOwedInput[] = [];
  const row = { refund_id: 'r-1', status: 'owed', detected_at: '2026-12-26T12:00:00.000Z' };
  const read = <T>(name: string, value: T) => {
    reads.push(name);
    return Promise.resolve(value);
  };
  const deps = {
    facts: {
      receiptBody: () => {
        const body = w.body === undefined ? receipt() : w.body;
        return read('receiptBody', body === null ? null : JSON.stringify(body));
      },
      index: () => {
        const index = w.index ?? { payment_tx: TX, receipt_ids: [], refund_tx: null };
        reads.push('index');
        return index instanceof Error ? Promise.reject(index) : Promise.resolve(index);
      },
      baseTx: () => read('baseTx', w.chain === undefined ? chain() : w.chain),
    },
    store: {
      refundExistsFor: () => read('refundExistsFor', w.exists ?? false),
      otherBookedVerdict: () => read('otherBookedVerdict', w.verdict ?? null),
    },
    blockTime: () => read('blockTime', BLOCK_TIME),
    now: () => (BLOCK_TIME + (w.age ?? 3601)) * 1000,
    capAtomic: w.cap ?? '25000000',
    payee: PAYEE,
    book: jest.fn((r: RefundOwedInput) => {
      booked.push(r);
      return Promise.resolve(w.writes === false ? null : row);
    }),
    readBack: () => {
      if (w.stored !== undefined) return read('readBack', w.stored && { ...row, ...w.stored });
      return read('readBack', booked.length > 0 ? row : null);
    },
  };
  return { deps, reads, booked };
}

const byReceipt = (...more: string[]) => ['--receipt', RID, '--ref', REF, ...more];
const byTx = (...more: string[]) => ['--tx', TX, '--ref', REF, ...more];
const sha8 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 8);

describe('claim-book', () => {
  it('a. a billed 502 receipt with a proven payment would book; nothing is written', async () => {
    const { deps } = world();
    const out = await mod().run(byReceipt(), deps);
    expect(out).toMatchObject({
      decision: 'would_book',
      claim: 'upstream_failed_but_billed',
      subject: RID,
      payer_sha256: sha8(PAYER),
      amount_atomic: '1000000',
      payment_tx: TX,
    });
    expect(deps.book).not.toHaveBeenCalled();
    expect(mod().exitCode(out)).toBe(0);
  });

  it('b. --book writes the receipt row once and prints the read-back', async () => {
    const { deps, booked } = world();
    const out = await mod().run(byReceipt('--book'), deps);
    expect(booked).toEqual([
      {
        rail: 'base',
        payer: PAYER,
        amount_usd: '1.000000',
        reason: 'upstream_failed_but_billed',
        source_kind: 'receipt',
        source_id: RID,
        receipt_id: RID,
        original_tx: TX,
        note: { via: 'contact_claim', reference: REF },
      },
    ]);
    expect(out).toMatchObject({ decision: 'booked', refund_id: 'r-1', status: 'owed' });
    expect(mod().exitCode(out)).toBe(0);
  });

  it('c. upstream 404 is not covered; an unknown receipt is not found', async () => {
    const miss = await mod().run(
      byReceipt(),
      world({ body: receipt({ upstream_status: 404 }) }).deps,
    );
    expect(miss).toMatchObject({ decision: 'refused', reason: 'rule_not_met:upstream_status_404' });
    const none = await mod().run(byReceipt(), world({ body: null }).deps);
    expect(none).toMatchObject({ decision: 'refused', reason: 'receipt_not_found' });
    expect(mod().exitCode(none)).toBe(1);
  });

  it('d. a receipt claim needs a payment that landed on Base', async () => {
    const noTx = world({ body: receipt({ payment_tx: undefined }) });
    expect((await mod().run(byReceipt('--book'), noTx.deps)).reason).toBe('no_payment_tx');
    expect(noTx.deps.book).not.toHaveBeenCalled();
    const bad = [
      null,
      { ...chain(), status: 0 },
      chain('0x' + 'e5'.repeat(20)),
      chain(PAYER, '999999'),
      chain(PAYER, '1000000', '0x' + 'e5'.repeat(20)),
    ];
    for (const c of bad) {
      const { deps } = world({ chain: c });
      expect((await mod().run(byReceipt('--book'), deps)).reason).toBe('payment_not_proven');
      expect(deps.book).not.toHaveBeenCalled();
    }
  });

  it('e. a payment without a receipt past the grace period books a request row', async () => {
    const dry = world({ chain: chain(PAYER, '250000') });
    expect(await mod().run(byTx(), dry.deps)).toMatchObject({
      decision: 'would_book',
      claim: 'paid_without_receipt',
      subject: TX,
    });
    expect(dry.deps.book).not.toHaveBeenCalled();
    const live = world({ chain: chain(PAYER, '250000') });
    const upper = '0x' + TX.slice(2).toUpperCase();
    const out = await mod().run(['--tx', upper, '--ref', REF, '--book'], live.deps);
    expect(out.decision).toBe('booked');
    expect(live.booked).toEqual([
      {
        rail: 'base',
        payer: PAYER,
        amount_usd: '0.250000',
        reason: 'paid_without_receipt',
        source_kind: 'request',
        source_id: TX,
        receipt_id: null,
        original_tx: TX,
        note: { via: 'contact_claim', reference: REF },
      },
    ]);
  });

  it('f. the grace period and the by-tx index', async () => {
    const early = world({ age: 3599 });
    expect((await mod().run(byTx('--book'), early.deps)).reason).toBe('grace_not_over');
    expect(early.deps.book).not.toHaveBeenCalled();
    const seen = world({ index: { payment_tx: TX, receipt_ids: [RID], refund_tx: null } });
    expect((await mod().run(byTx(), seen.deps)).reason).toBe(`rule_not_met:receipt_exists:${RID}`);
    const down = world({ index: new Error('down') });
    expect((await mod().run(byTx(), down.deps)).reason).toBe('rule_not_met:index is not readable');
  });

  it('g. a team wallet is never booked', async () => {
    const { deps } = world({ body: receipt({ payer: TEAM }), chain: chain(TEAM) });
    expect((await mod().run(byReceipt('--book'), deps)).reason).toBe('team_wallet');
    expect(deps.book).not.toHaveBeenCalled();
  });

  it('h. the cap is 25 USD, or the configured payer cap when lower', async () => {
    const at = (amount: string, cap?: string) =>
      mod().run(
        byReceipt(),
        world({
          body: receipt({ amount_atomic: amount }),
          chain: chain(PAYER, amount),
          cap,
        }).deps,
      );
    expect((await at('25000001')).reason).toBe('over_cap');
    expect((await at('25000001', '100000000')).reason).toBe('over_cap');
    expect((await at('25000000')).decision).toBe('would_book');
    expect((await at('5000001', '5000000')).reason).toBe('over_cap');
  });

  it('i. an earlier refund or booked verdict stops the booking', async () => {
    for (const w of [{ exists: true }, { verdict: 'd9' }]) {
      const { deps } = world(w);
      expect((await mod().run(byReceipt('--book'), deps)).reason).toBe('already_refunded');
      expect(deps.book).not.toHaveBeenCalled();
    }
    const paid = world({ exists: true });
    expect((await mod().run(byTx('--book'), paid.deps)).reason).toBe('already_refunded');
    expect(paid.deps.book).not.toHaveBeenCalled();
  });

  it('j. a write that leaves no live row is not_booked, exit 1', async () => {
    for (const stored of [null, { status: 'cancelled' }]) {
      const { deps } = world({ writes: false, stored });
      const out = await mod().run(byReceipt('--book'), deps);
      expect(out).toMatchObject({ decision: 'refused', reason: 'not_booked' });
      expect(mod().exitCode(out)).toBe(1);
    }
  });

  it('k. a usage error exits 2 before anything is read', async () => {
    const bad: string[][] = [
      ['--receipt', RID, '--tx', TX, '--ref', REF],
      ['--ref', REF],
      ['--tx', '0x1234', '--ref', REF],
      ['--receipt', `${RID} `, '--ref', REF],
      ['--receipt', RID],
      ['--receipt', RID, '--ref', 'ab'],
      ['--receipt', RID, '--ref', 'has space'],
      ['--receipt', RID, '--ref', 'x'.repeat(65)],
      byReceipt('--amount', '5'),
    ];
    for (const argv of bad) {
      const { deps, reads } = world();
      const out = await mod().run(argv, deps);
      expect(out.reason).toMatch(/^usage:/);
      expect(mod().exitCode(out)).toBe(2);
      expect(reads).toEqual([]);
      expect(deps.book).not.toHaveBeenCalled();
    }
  });

  it('l. the constants equal the published policy', () => {
    mod();
    const policy = JSON.parse(
      readFileSync(resolve(ROOT, 'static/policy/refunds.json'), 'utf-8'),
    ) as {
      claims: Array<{ type: string; grace_seconds?: number }>;
      caps: { per_refund_atomic: string };
    };
    const claim = policy.claims.find((c) => c.type === 'paid_without_receipt');
    expect(PAYMENT_GRACE_SECONDS).toBe(claim?.grace_seconds);
    expect(CONTACT_CLAIM_MAX_ATOMIC).toBe(policy.caps.per_refund_atomic);
  });

  it('m. no output carries a wallet address', async () => {
    const outs = [
      await mod().run(byReceipt(), world().deps),
      await mod().run(byReceipt('--book'), world().deps),
      await mod().run(byTx('--book'), world().deps),
      await mod().run(byReceipt(), world({ chain: null }).deps),
    ];
    for (const out of outs) {
      expect(out.payer_sha256).toBe(sha8(PAYER));
      expect(JSON.stringify(out)).not.toMatch(/(?<![0-9a-f])(0x)?[0-9a-f]{40}(?![0-9a-f])/i);
    }
  });
});
