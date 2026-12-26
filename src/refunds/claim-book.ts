/**
 * T-1096 (GENLAYER-PHASE3-1222 ruling-2): book one contact-form claim under a published refund rule
 * (static/policy/refunds.json) after recomputing it with the functions of the dispute lane.
 *
 *   claim-book (--receipt <id> | --tx <hash>) --ref <reference> [--book]
 *
 * Payer and amount are never arguments: they come from the receipt or the USDC Transfer on Base.
 * Without --book nothing is written. The command sends nothing; the weekly payout pays the booked
 * row under its caps. The undo is `scripts/refund-ledger.py cancel`, while the row is `owed`.
 */
import { createHash } from 'node:crypto';
import { createPublicClient, type Hex } from 'viem';
import { base } from 'viem/chains';
import { isInternalWallet } from '../config/internal-wallets';
import { getX402Config } from '../config/x402.config';
import { disputeCfgFromEnv, makeFacts, makePrismaStore } from '../jobs/dispute-verdicts.job';
import { baseTransport } from '../payments/base-transport';
import {
  atomicToUsd,
  CONTACT_CLAIM_MAX_ATOMIC,
  isTxHash,
  judgePayment,
  judgeReceipt,
  PAYMENT_GRACE_SECONDS,
  type ByTxIndex,
  type ClaimType,
  type RuleOutcome,
} from '../payments/dispute-rules';
import type { Facts, WorkerStore } from '../payments/dispute-worker';
import { getPrisma, shutdownPrisma } from '../services/prisma.service';
import { RECEIPT_ID_RE } from '../services/public-receipt.service';
import { recordRefundOwed, type RefundSourceKind } from '../services/refund-ledger.service';

export type ClaimInput =
  | { kind: 'receipt'; id: string; reference: string }
  | { kind: 'tx'; tx: string; reference: string };

export interface ClaimDeps {
  facts: Facts;
  store: Pick<WorkerStore, 'refundExistsFor' | 'otherBookedVerdict'>;
  /** Unix seconds of the block of a Base transaction; null = not known. */
  blockTime(tx: string): Promise<number | null>;
  /** Unix milliseconds. */
  now(): number;
  /** The configured per-payer cap, atomic USDC. */
  capAtomic: string;
  payee: string;
}

export interface BookedRow {
  refund_id: string;
  status: string;
  detected_at: Date | string;
}

export interface RunDeps extends ClaimDeps {
  book: typeof recordRefundOwed;
  readBack(kind: RefundSourceKind, sourceId: string, reason: string): Promise<BookedRow | null>;
}

export interface ClaimDecision {
  decision: 'would_book' | 'refused';
  reason: string | null;
  claim: ClaimType;
  subject: string;
  payer: string | null;
  amount_atomic: string | null;
  payment_tx: string | null;
  checks: string[];
}

export interface ClaimResult {
  decision: 'would_book' | 'booked' | 'refused';
  reason: string | null;
  claim?: ClaimType;
  subject?: string;
  payer_sha256?: string | null;
  amount_atomic?: string | null;
  payment_tx?: string | null;
  checks?: string[];
  refund_id?: string;
  status?: string;
  detected_at?: string;
}

const REF_RE = /^[A-Za-z0-9_.:-]{3,64}$/;
const USAGE = 'usage: (--receipt <id> | --tx <hash>) --ref <reference> [--book]';

/** The checks, in the order of the ruling; the first failure is the result. */
export async function decideClaim(input: ClaimInput, deps: ClaimDeps): Promise<ClaimDecision> {
  const d: ClaimDecision = {
    decision: 'refused',
    reason: null,
    claim: input.kind === 'receipt' ? 'upstream_failed_but_billed' : 'paid_without_receipt',
    subject: input.kind === 'receipt' ? input.id : input.tx,
    payer: null,
    amount_atomic: null,
    payment_tx: input.kind === 'tx' ? input.tx : null,
    checks: [],
  };
  const refuse = (reason: string): ClaimDecision => ({ ...d, reason });

  let rule: RuleOutcome;
  let chain: Awaited<ReturnType<Facts['baseTx']>> = null;
  if (input.kind === 'receipt') {
    const body = await deps.facts.receiptBody(input.id);
    if (body === null) return refuse('receipt_not_found');
    d.checks.push('subject_read');
    let receipt: unknown;
    try {
      receipt = JSON.parse(body);
    } catch {
      return refuse('rule_not_met:receipt body is not JSON');
    }
    rule = judgeReceipt(receipt);
    const tx = (receipt as { payment_tx?: unknown } | null)?.payment_tx;
    if (typeof tx === 'string' && tx) d.payment_tx = tx.toLowerCase();
  } else {
    let index: ByTxIndex | null = null;
    try {
      index = await deps.facts.index(input.tx);
      d.checks.push('subject_read');
    } catch {
      // judgePayment refuses an unreadable index: it is never "no receipt".
    }
    chain = await deps.facts.baseTx(input.tx);
    const otherRefundVerdict = await deps.store.otherBookedVerdict(input.tx, '');
    rule = judgePayment({ tx: input.tx, index, chain, payee: deps.payee, otherRefundVerdict });
  }
  if (rule.verdict !== 'REFUND') return refuse(`rule_not_met:${rule.reason}`);
  d.checks.push('rule_refund');
  const { payer, amount_atomic: amount } = rule;
  d.payer = payer;
  d.amount_atomic = amount;

  if (input.kind === 'receipt') {
    if (!d.payment_tx) return refuse('no_payment_tx');
    chain = isTxHash(d.payment_tx) ? await deps.facts.baseTx(d.payment_tx) : null;
    const payee = deps.payee.toLowerCase();
    const paid =
      chain?.status === 1 &&
      chain.transfers.some(
        (t) =>
          t.from.toLowerCase() === payer &&
          t.to.toLowerCase() === payee &&
          BigInt(t.value_atomic) >= BigInt(amount),
      );
    if (!paid) return refuse('payment_not_proven');
    d.checks.push('payment_proven');
  } else {
    const at = await deps.blockTime(input.tx);
    if (at === null || Math.floor(deps.now() / 1000) - at < PAYMENT_GRACE_SECONDS) {
      return refuse('grace_not_over');
    }
    d.checks.push('grace_over');
  }

  if (isInternalWallet(payer)) return refuse('team_wallet');
  d.checks.push('not_team_wallet');

  const claimCap = BigInt(CONTACT_CLAIM_MAX_ATOMIC);
  const payerCap = BigInt(deps.capAtomic);
  if (BigInt(amount) > (payerCap < claimCap ? payerCap : claimCap)) return refuse('over_cap');
  d.checks.push('under_cap');

  const receiptId = input.kind === 'receipt' ? input.id : null;
  if (
    (await deps.store.refundExistsFor(d.payment_tx, receiptId)) ||
    (d.payment_tx && (await deps.store.otherBookedVerdict(d.payment_tx, '')))
  ) {
    return refuse('already_refunded');
  }
  d.checks.push('not_refunded');
  return { ...d, decision: 'would_book' };
}

function parseArgs(argv: unknown[]): { input: ClaimInput; book: boolean } | null {
  const opts = new Map<string, string>();
  let book = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (typeof flag !== 'string') return null;
    if (flag === '--book' && !book) {
      book = true;
      continue;
    }
    const value = argv[(i += 1)];
    if (!['--receipt', '--tx', '--ref'].includes(flag) || opts.has(flag)) return null;
    if (typeof value !== 'string') return null;
    opts.set(flag, value);
  }
  const id = opts.get('--receipt');
  const tx = opts.get('--tx')?.replace(/^0x[0-9a-fA-F]{64}$/, (h) => h.toLowerCase());
  const reference = opts.get('--ref');
  if (reference === undefined || !REF_RE.test(reference)) return null;
  if (id !== undefined && tx === undefined && RECEIPT_ID_RE.test(id)) {
    return { input: { kind: 'receipt', id, reference }, book };
  }
  if (tx !== undefined && id === undefined && isTxHash(tx)) {
    return { input: { kind: 'tx', tx, reference }, book };
  }
  return null;
}

const walletTag = (w: string) => createHash('sha256').update(w).digest('hex').slice(0, 8);

export async function run(argv: unknown[], deps: RunDeps): Promise<ClaimResult> {
  const args = parseArgs(argv);
  if (!args) return { decision: 'refused', reason: USAGE };
  const { input } = args;
  const d = await decideClaim(input, deps);
  const { payer, ...rest } = d;
  const out: ClaimResult = { ...rest, payer_sha256: payer ? walletTag(payer) : null };
  if (!args.book || d.decision !== 'would_book' || !payer || !d.amount_atomic) return out;

  const receiptId = input.kind === 'receipt' ? input.id : null;
  const kind: RefundSourceKind = input.kind === 'receipt' ? 'receipt' : 'request';
  await deps.book({
    rail: 'base',
    payer,
    amount_usd: atomicToUsd(d.amount_atomic),
    reason: d.claim,
    source_kind: kind,
    source_id: d.subject,
    receipt_id: receiptId,
    original_tx: d.payment_tx,
    note: { via: 'contact_claim', reference: input.reference },
  });
  // The writer returns null on a duplicate and on a failure: only the stored row says what happened.
  const row = await deps.readBack(kind, d.subject, d.claim);
  if (!row || row.status === 'cancelled')
    return { ...out, decision: 'refused', reason: 'not_booked' };
  return {
    ...out,
    decision: 'booked',
    refund_id: row.refund_id,
    status: row.status,
    detected_at: new Date(row.detected_at).toISOString(),
  };
}

export function exitCode(result: ClaimResult): number {
  if (result.decision !== 'refused') return 0;
  return result.reason === USAGE ? 2 : 1;
}

function productionDeps(): RunDeps {
  const x = getX402Config();
  const client = createPublicClient({ chain: base, transport: baseTransport(x) });
  return {
    facts: makeFacts(),
    store: makePrismaStore(),
    async blockTime(tx) {
      const rc = await client.getTransactionReceipt({ hash: tx as Hex });
      return Number((await client.getBlock({ blockNumber: rc.blockNumber })).timestamp);
    },
    now: () => Date.now(),
    capAtomic: disputeCfgFromEnv().perRefundAtomic,
    payee: x.paymentAddress.toLowerCase(),
    book: recordRefundOwed,
    async readBack(kind, sourceId, reason) {
      const rows = await getPrisma().$queryRawUnsafe<BookedRow[]>(
        `SELECT refund_id::text AS refund_id, status, detected_at FROM refund_ledger
          WHERE source_kind = $1 AND source_id = $2 AND reason = $3 LIMIT 1`,
        kind,
        sourceId,
        reason,
      );
      return rows[0] ?? null;
    },
  };
}

async function main(): Promise<void> {
  let result: ClaimResult;
  try {
    result = await run(process.argv.slice(2), productionDeps());
  } catch (e) {
    // A read failed. An error text may quote an address or a URL: print only its class.
    result = { decision: 'refused', reason: `error:${(e as Error)?.name ?? 'unknown'}` };
  }
  await shutdownPrisma().catch(() => undefined);
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(exitCode(result)));
}

if (require.main === module) void main();
