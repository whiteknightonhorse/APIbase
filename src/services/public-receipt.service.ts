import { createHash, randomBytes } from 'node:crypto';
import { logger } from '../config/logger';
import { isInternalWallet } from '../config/internal-wallets';
import type { PipelineContext } from '../pipeline/types';

/**
 * A-GA-01: immutable public receipt for every billed on-chain call (apibase-receipt/1).
 *
 * The receipt is planned from the finished pipeline context and written strictly AFTER the response
 * was handed to the transport. It reads billing results; it never computes a price, never touches
 * x402/MPP verification or settlement and never changes the response. Failed (unbilled) calls and
 * calls paid from a prepaid balance (no on-chain payment_tx) get no receipt in v0.
 */

export const RECEIPT_SCHEMA = 'apibase-receipt/1';
/** MCP tool-result `_meta` key carrying the receipt URL. */
export const MCP_RECEIPT_URL_META_KEY = 'apibase/receipt_url';
/** The public origin every absolute URL we hand out is built on (never the request Host). */
export const PUBLIC_ORIGIN = 'https://apibase.pro';
export const RECEIPT_BASE_URL = `${PUBLIC_ORIGIN}/r/`;
/** A-GD-02: MCP tool-result `_meta` key carrying the dispute page URL of the receipt. */
export const MCP_DISPUTE_URL_META_KEY = 'apibase/dispute_url';
export const DISPUTE_BASE_URL = 'https://apibase.pro/dispute/?r=';
/** T-0554: MCP tool-result `_meta` key carrying the signed-retrieve URL. */
export const MCP_RETRIEVE_URL_META_KEY = 'apibase/retrieve_url';
const RETRIEVE_BASE_URL = 'https://apibase.pro/x402/retrieve/';
/** T-0554: the paid response body is kept this long, only if it fits the cap. */
export const RESULT_TTL_SECONDS = 86_400;
export const RESULT_MAX_BYTES = 64 * 1024;
export const resultKey = (receiptId: string): string => `result:${receiptId}`;

/** The ONLY keys a receipt may carry. A test fails on any other key. */
export const RECEIPT_ALLOWED_KEYS = [
  'amount_atomic',
  'asset',
  'billed',
  'chain_id',
  'issued_at',
  'payee',
  'payer',
  'payment_tx',
  'rail',
  'receipt_id',
  'refund_url',
  'response_sha256',
  'result_retained_until',
  'retrieve_url',
  'schema',
  'status',
  'tool',
  'upstream_status',
  'upstream_tx',
] as const;

export interface ReceiptBody {
  schema: typeof RECEIPT_SCHEMA;
  receipt_id: string;
  issued_at: string;
  tool: string;
  upstream_status: number;
  response_sha256: string;
  billed: true;
  rail: 'x402-base' | 'mpp-tempo';
  chain_id: number;
  asset: 'USDC';
  amount_atomic: string;
  payer: string;
  payee: string;
  /** T-0554: where the payer fetches the result (wallet-signed, free). */
  retrieve_url: string;
  /** T-0554: ISO issued_at + 24 h when the body was stored, else null. */
  result_retained_until: string | null;
  /** T-0659: static pointer to the sibling refund resource; part of the attested bytes. Absent on receipts issued before T-0659. */
  refund_url?: string;
  /** Absent while the x402 settle is pending (T-0596); the retrieve route fills it in. */
  payment_tx?: string;
  /** T-0596: 'pending' = settle outcome unknown at call time; resolved at read time from the ledger. */
  status?: 'pending';
  /** T-0655: settlement tx of the provider's own 402 that APIbase paid (upstream-paid tools only). */
  upstream_tx?: string;
}

export interface ReceiptStore {
  insert(receiptId: string, body: string): Promise<void>;
  get(receiptId: string): Promise<string | null>;
}

/** T-0554: Redis-backed holder of paid response bodies (test seam). Returns false on any failure. */
export interface ResultStore {
  put(receiptId: string, body: string, ttlSeconds: number): Promise<boolean>;
}

export interface ReceiptPlan {
  receiptId: string;
  url: string;
  retrieveUrl: string;
  body: string;
}

const ADDR_RE = /^0x[0-9a-f]{40}$/;
const TX_RE = /^0x[0-9a-f]{64}$/;
export const RECEIPT_ID_RE = /^[0-9a-f]{32}$/;

export function newReceiptId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * T-0596: a call whose x402 settle is still pending gets a receipt id derived from its execution id
 * (the uuid without dashes: 32 lowercase hex). The write-once row cannot be updated when the settle
 * lands, so the retrieve route resolves the final state from the ledger by this id.
 */
export function pendingReceiptId(executionId: string): string | null {
  const id = executionId.replace(/-/g, '').toLowerCase();
  return RECEIPT_ID_RE.test(id) ? id : null;
}

/** Inverse of pendingReceiptId: the ledger execution uuid for a 32-hex id. */
export function executionIdFromReceiptId(receiptId: string): string {
  const h = receiptId;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * T-0596: what the paying agent is told about the x402 settle of a finished call. Settle is awaited
 * inside ESCROW_FINALIZE, before the response is built, so this is final for the request:
 * settled (tx known), pending (unknown outcome, ledger reconciles), failed (attempt failed).
 */
export function x402SettleStatus(
  ctx: PipelineContext,
): 'settled' | 'pending' | 'failed' | undefined {
  if (!ctx.x402Paid) return undefined;
  if (ctx.x402SettleSucceeded === true) return 'settled';
  if (ctx.x402SettleState === 'pending') return 'pending';
  if (ctx.x402SettleSucceeded === false) return 'failed';
  return undefined;
}

/** T-0659: the sibling resource carrying the refund state (never part of the receipt bytes). */
export function refundUrl(receiptId: string): string {
  return `${RECEIPT_BASE_URL}${receiptId}.refund.json`;
}

function retrieveUrl(receiptId: string): string {
  return `${RETRIEVE_BASE_URL}${receiptId}`;
}

export function disputeUrl(receiptId: string): string {
  return `${DISPUTE_BASE_URL}${receiptId}`;
}

export function receiptUrl(receiptId: string): string {
  return `${RECEIPT_BASE_URL}${receiptId}.json`;
}

/** Canonical JSON: keys sorted at every depth, no whitespace. Byte-stable across calls. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts = Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** USD (number or decimal string) -> integer string of 6-decimal atomic units; null if not positive. */
export function usdToAtomic(usd: unknown): string | null {
  const n = typeof usd === 'string' ? Number(usd) : typeof usd === 'number' ? usd : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  const atomic = Math.round(n * 1e6);
  return atomic > 0 ? String(atomic) : null;
}

function lower(x: unknown): string {
  return typeof x === 'string' ? x.toLowerCase() : '';
}

function retainedUntil(inp: { issuedAt: Date; resultRetained?: boolean }): string | null {
  return inp.resultRetained
    ? new Date(inp.issuedAt.getTime() + RESULT_TTL_SECONDS * 1000).toISOString()
    : null;
}

export interface ReceiptInputs {
  receiptId: string;
  issuedAt: Date;
  responseText: string;
  x402Payee: string;
  x402ChainId: number | null;
  mppPayee: string;
  mppChainId: number;
  /** T-0554: the response body was stored under result:{receipt_id}. */
  resultRetained?: boolean;
}

/**
 * Pure: the receipt body for a finished context, or null when nothing was billed on-chain
 * (or any field fails its strict format, in which case no receipt is better than a wrong one).
 */
export function buildReceiptBody(ctx: PipelineContext, inp: ReceiptInputs): ReceiptBody | null {
  if (ctx.billingStatus !== 'PAID') return null;
  const amount = usdToAtomic(ctx.finalCost ?? ctx.toolPrice);
  if (!amount || !ctx.toolId) return null;

  let rail: ReceiptBody['rail'];
  let chainId: number | null;
  let payer: string;
  let payee: string;
  let tx: string;
  if (ctx.x402Paid) {
    if (ctx.x402SettleState === 'pending') {
      // T-0596: unknown outcome -> a pending body without payment_tx.
      if (
        inp.x402ChainId === null ||
        !ADDR_RE.test(lower(ctx.x402Payer)) ||
        !ADDR_RE.test(lower(inp.x402Payee))
      ) {
        return null;
      }
      return {
        schema: RECEIPT_SCHEMA,
        receipt_id: inp.receiptId,
        issued_at: inp.issuedAt.toISOString(),
        tool: ctx.toolId,
        upstream_status: ctx.responseStatus ?? 200,
        response_sha256: sha256Hex(inp.responseText),
        billed: true,
        rail: 'x402-base',
        chain_id: inp.x402ChainId,
        asset: 'USDC',
        amount_atomic: amount,
        payer: lower(ctx.x402Payer),
        payee: lower(inp.x402Payee),
        refund_url: refundUrl(inp.receiptId),
        retrieve_url: retrieveUrl(inp.receiptId),
        result_retained_until: retainedUntil(inp),
        status: 'pending',
        ...upstreamTxKey(ctx),
      };
    }
    if (ctx.x402SettleSucceeded !== true) return null;
    rail = 'x402-base';
    chainId = inp.x402ChainId;
    payer = lower(ctx.x402Payer);
    payee = lower(inp.x402Payee);
    tx = lower(ctx.x402SettleTxHash);
  } else if (ctx.mppPaid) {
    rail = 'mpp-tempo';
    chainId = inp.mppChainId;
    payer = lower(ctx.mppPayer);
    payee = lower(ctx.mppRecipient ?? inp.mppPayee);
    tx = lower(ctx.mppTxHash);
  } else {
    return null;
  }
  if (chainId === null || !ADDR_RE.test(payer) || !ADDR_RE.test(payee) || !TX_RE.test(tx)) {
    return null;
  }

  return {
    schema: RECEIPT_SCHEMA,
    receipt_id: inp.receiptId,
    issued_at: inp.issuedAt.toISOString(),
    tool: ctx.toolId,
    upstream_status: ctx.responseStatus ?? 200,
    response_sha256: sha256Hex(inp.responseText),
    billed: true,
    rail,
    chain_id: chainId,
    asset: 'USDC',
    amount_atomic: amount,
    payer,
    payee,
    refund_url: refundUrl(inp.receiptId),
    retrieve_url: retrieveUrl(inp.receiptId),
    result_retained_until: retainedUntil(inp),
    payment_tx: tx,
    ...upstreamTxKey(ctx),
  };
}

/** T-0655: additive `upstream_tx` only when the call paid an upstream 402 with a known tx. */
function upstreamTxKey(ctx: PipelineContext): { upstream_tx?: string } {
  const t = lower(ctx.upstreamTx);
  return TX_RE.test(t) ? { upstream_tx: t } : {};
}

let redisDownLogged = false;

const redisResultStore: ResultStore = {
  async put(receiptId, body, ttlSeconds) {
    try {
      const { ensureRedisConnected } = await import('./redis.service');
      const r = await ensureRedisConnected();
      await r.set(resultKey(receiptId), body, 'EX', ttlSeconds);
      redisDownLogged = false;
      return true;
    } catch (e) {
      if (!redisDownLogged) {
        redisDownLogged = true;
        logger.warn({ err: e }, 'receipt: result store unavailable, results not retained');
      }
      return false;
    }
  },
};

/** T-0554: size cap and internal-wallet exclusion. Pure. */
function resultEligible(payer: unknown, responseText: string): boolean {
  if (typeof payer !== 'string' || isInternalWallet(payer)) return false;
  return Buffer.byteLength(responseText, 'utf8') <= RESULT_MAX_BYTES;
}

/** Plans a receipt for a finished, billed call. Pure and non-throwing: null = no receipt. */
export async function planReceipt(
  ctx: PipelineContext,
  responseText: string,
  now: Date = new Date(),
  resultStore: ResultStore = redisResultStore,
): Promise<ReceiptPlan | null> {
  try {
    if (ctx.billingStatus !== 'PAID' || (!ctx.x402Paid && !ctx.mppPaid)) return null;
    const { getX402Config } = await import('../config/x402.config');
    const { getMppConfig } = await import('../config/mpp.config');
    const { isUpstreamPaidTool } = await import('../adapters/_upstream-402/config');
    const x402 = getX402Config();
    const mpp = getMppConfig();
    const m = /^eip155:(\d+)$/.exec(x402.network);
    const pendingId =
      ctx.x402Paid && ctx.x402SettleState === 'pending' && ctx.executionId
        ? pendingReceiptId(ctx.executionId)
        : null;
    if (ctx.x402Paid && ctx.x402SettleState === 'pending' && !pendingId) return null;
    const receiptId = pendingId ?? newReceiptId();
    // T-0554: store the paid body BEFORE the receipt is built, so the receipt states what happened.
    const payer = ctx.x402Paid ? ctx.x402Payer : ctx.mppPayer;
    // T-1311: the answer of an upstream-paid tool is never stored.
    const resultRetained =
      !(ctx.toolId !== undefined && isUpstreamPaidTool(ctx.toolId)) &&
      resultEligible(payer, responseText) &&
      (await resultStore.put(receiptId, responseText, RESULT_TTL_SECONDS));
    const body = buildReceiptBody(ctx, {
      receiptId,
      issuedAt: now,
      resultRetained,
      responseText,
      x402Payee: x402.paymentAddress,
      x402ChainId: m ? Number(m[1]) : null,
      mppPayee: mpp.walletAddress,
      mppChainId: mpp.chainId,
    });
    if (!body) return null;
    return {
      receiptId,
      url: receiptUrl(receiptId),
      retrieveUrl: retrieveUrl(receiptId),
      body: canonicalJson(body),
    };
  } catch (e) {
    logger.error({ err: e, request_id: ctx.requestId }, 'receipt: planning failed, no receipt');
    return null;
  }
}

export const pgReceiptStore: ReceiptStore = {
  async insert(receiptId, body) {
    const { getPrisma } = await import('./prisma.service');
    await getPrisma().$executeRawUnsafe(
      `INSERT INTO public_receipts (receipt_id, body) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      receiptId,
      body,
    );
  },
  async get(receiptId) {
    const { getPrisma } = await import('./prisma.service');
    const rows = (await getPrisma().$queryRawUnsafe(
      `SELECT body FROM public_receipts WHERE receipt_id = $1`,
      receiptId,
    )) as Array<{ body: string }>;
    return rows[0]?.body ?? null;
  },
};

/** Writes a planned receipt. NEVER throws: a failure is logged and the response is unaffected. */
export async function writeReceiptSafe(
  plan: ReceiptPlan | null,
  store: ReceiptStore = pgReceiptStore,
): Promise<void> {
  if (!plan) return;
  try {
    await store.insert(plan.receiptId, plan.body);
  } catch (e) {
    logger.error(
      { err: e, receipt_id: plan.receiptId },
      'receipt: write failed (response unchanged)',
    );
  }
}
