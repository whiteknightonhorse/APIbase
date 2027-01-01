import { buildPaymentRequiredResponse, escrowQuotePayment } from '../pipeline/stages/escrow.stage';
import type { PipelineContext } from '../pipeline/types';
import type { ShopTx } from './db';
import type { ShopDeps } from './merchant-lifecycle.service';
import { getQuote, type Buyer } from './quote.service';
import {
  findPlacedOrder,
  orderUrl,
  payResponseBody,
  type BuyerAgent,
} from './order-payment.service';
import type { PaymentBinding } from '../pipeline/stages/escrow.stage';
import { parsePiiEnvelopes, PII_DOCS_URL, PiiRejected } from './pii/envelope.schema';
import { checkPiiForPay, storeEnvelopes } from './pii/pii.service';
import { periodRefusal } from './subscription.service';
import { recordPayOutcome } from './quote-outcomes.service';

export interface PayRequest {
  quote_id: string;
  /** The raw X-Payment / PAYMENT-SIGNATURE value; absent -> the 402 challenge. */
  x402PaymentHeader?: string;
  buyer: Buyer;
  requestId: string;
  /** Host the buyer reached us on; names the callable resource url in the 402. */
  host: string;
  waive_withdrawal?: boolean;
  buyer_company?: string;
  /** T-INT-21: `{kind: {kid, alg, ciphertext_b64}}`, untouched caller input; parsed here, never logged. */
  pii?: unknown;
  /** §8.4 client/version (MCP) or user agent (REST), for the PAID event only. */
  buyer_agent?: BuyerAgent;
  /** Set by mppMiddleware after charge() succeeded (REST only; never on /mcp). */
  mpp?: NonNullable<Express.Request['mppPayment']>;
}

export interface PayResponse {
  status: number;
  body: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUGGESTED: Record<number, string> = {
  402: 'add_payment',
  404: 'use_different_tool',
  409: 'fix_request',
  410: 'fix_request',
  429: 'retry_after_delay',
};

/** A payment that is refused for its period or its buyer data. `extra` may override body defaults. */
export interface PayRefusal {
  code: number;
  error: string;
  message: string;
  extra: Record<string, unknown>;
}

export type PayPreflight =
  { ok: true; pii: ReturnType<typeof parsePiiEnvelopes> } | { ok: false; refusal: PayRefusal };

/**
 * T-1418: every refusal of a quote payment that is known without the payment itself. mppMiddleware
 * calls it before charge() (which cannot be undone), payQuote before ESCROW on both rails.
 *   1. T-INT-41: a period that is already paid, or of a subscription that ended.
 *   2. T-INT-21: the shape of the buyer data, then what the quote requires. Only ciphertext is kept.
 */
export async function payPreflight(
  db: ShopTx,
  quote_id: string,
  piiRaw: unknown,
  settlement: boolean,
): Promise<PayPreflight> {
  const known = UUID_RE.test(quote_id);
  if (known) {
    const no = await periodRefusal(db, quote_id);
    if (no) {
      const extra = { documentation_url: '/integrator/docs#subscriptions' };
      return { ok: false, refusal: { ...no, extra } };
    }
  }
  let pii: ReturnType<typeof parsePiiEnvelopes>;
  try {
    pii = parsePiiEnvelopes(piiRaw);
  } catch (e) {
    if (e instanceof PiiRejected) {
      return { ok: false, refusal: { code: 400, error: e.code, message: e.message, extra: {} } };
    }
    throw e;
  }
  if (known) {
    const q = await db.$queryRawUnsafe<Array<{ merchant_id: string; requires_pii: string[] }>>(
      `SELECT merchant_id, requires_pii FROM shop_quotes WHERE quote_id = $1::uuid`,
      quote_id,
    );
    const refusal = q[0] ? await checkPiiForPay(db, q[0], pii, settlement) : null;
    if (refusal) return { ok: false, refusal };
  }
  return { ok: true, pii };
}

/** The answer body of a PayRefusal, the same before and after a charge. */
export function payRefusalBody(r: PayRefusal, request_id: string): Record<string, unknown> {
  return {
    error: r.error,
    error_code: r.error,
    message: r.message,
    request_id,
    suggested_action: 'fix_request',
    documentation_url: PII_DOCS_URL,
    ...r.extra,
  };
}

/**
 * §6.1 shop.order.pay / §6.3 POST /quotes/:id/pay (x402). The money decision is ESCROW's
 * (`escrowQuotePayment`: verify, claim, settle with receipt, PAID, delivery); this only shapes its
 * outcome for the two transports: 200 `paid` (order incl. fulfillment), 202 `payment_pending`
 * (receipt not seen yet), 200 `already_placed` (repeat without payment by the same payer).
 */
export async function payQuote(deps: ShopDeps, r: PayRequest): Promise<PayResponse> {
  const res = await payQuoteAnswer(deps, r);
  // T-0826: best effort and not awaited: the recorder never delays or changes the answer.
  void recordPayOutcome(deps.db, r.quote_id, {
    presented: Boolean(r.x402PaymentHeader || r.mpp),
    status: res.status,
    error_code: res.body.error_code,
  });
  return res;
}

async function payQuoteAnswer(deps: ShopDeps, r: PayRequest): Promise<PayResponse> {
  if (!r.x402PaymentHeader && !r.mpp) {
    const placed = await findPlacedOrder(deps.db, r.quote_id, r.buyer.identity);
    if (placed) {
      return {
        status: 200,
        body: {
          status: 'already_placed',
          order_id: placed.order_id,
          state: placed.state,
          order: placed,
          order_url: orderUrl(placed.order_id),
        },
      };
    }
  }

  const ctx = {
    requestId: r.requestId,
    method: 'POST',
    path: `/api/v1/shop/quotes/${r.quote_id}/pay`,
    body: {
      quote_id: r.quote_id,
      waive_withdrawal: r.waive_withdrawal,
      buyer_company: r.buyer_company,
    },
    headers: {},
    toolId: 'shop.order.pay',
    agentId: r.buyer.identity,
    x402Paid: Boolean(r.x402PaymentHeader),
    x402PaymentHeader: r.x402PaymentHeader,
    buyerAgent: r.buyer_agent,
    ...(r.mpp
      ? {
          mppPaid: true,
          mppPayer: r.mpp.payer,
          mppMethod: r.mpp.method,
          mppPaymentHeader: r.mpp.header,
          mppAmount: r.mpp.amount,
          mppTxHash: r.mpp.txHash,
          mppAsset: r.mpp.asset,
          mppRecipient: r.mpp.recipient,
          mppSplits: r.mpp.splits,
          mppIntent: r.mpp.intent,
        }
      : {}),
  } as unknown as PipelineContext;

  const refuse = async (refusal: PayRefusal): Promise<PayResponse> => {
    if (r.mpp) {
      // mppMiddleware already charged this credential: a refusal here is a refund owed.
      const { recordMppRefundOwed } = await import('../pipeline/stages/escrow-finalize.stage');
      await recordMppRefundOwed(ctx, `pii_rejected:${refusal.error}`);
    }
    return { status: refusal.code, body: payRefusalBody(refusal, r.requestId) };
  };
  // Before ESCROW, so an x402 payment never settles for it. On MPP the same check ran before the
  // charge; here it is the net for what changed in between (key rotated, period paid).
  const settlement = Boolean(r.x402PaymentHeader || r.mpp);
  const pre = await payPreflight(deps.db, r.quote_id, r.pii, settlement);
  if (!pre.ok) return refuse(pre.refusal);
  const { pii } = pre;
  // The envelopes ride the transaction ESCROW opens first (lock + binding + PAYING): written there
  // or not at all, so a refused or unverified payment leaves no ciphertext behind.
  let first = true;
  const escrowDeps: ShopDeps =
    pii.size === 0
      ? deps
      : {
          ...deps,
          transaction: (fn) =>
            deps.transaction(async (tx) => {
              const res = await fn(tx);
              if (first) {
                first = false;
                const v = res as { ok?: boolean; value?: { order_id?: string } };
                if (v.ok === true && v.value?.order_id) {
                  await storeEnvelopes(tx, v.value.order_id, pii);
                }
              }
              return res;
            }),
        };

  const res = await escrowQuotePayment(escrowDeps, ctx);
  if (res.ok) {
    return payResponseBody(res.value);
  }

  const e = res.error;
  const base = {
    error: e.error,
    error_code: e.error,
    message: e.message,
    request_id: r.requestId,
    suggested_action: SUGGESTED[e.code] ?? 'contact_support',
  };
  const binding = e.extra?.binding as PaymentBinding | undefined;
  if (e.code === 402 && binding) {
    // The challenge (and every refusal) is rebuilt from the SERVER binding, never echoed back.
    let pay: unknown;
    let pay_before: string | undefined;
    let cancel_url: string | undefined;
    try {
      const quote = await getQuote(deps, r.quote_id, undefined, r.buyer);
      // T-0945: the x402 terms are stated once, in accepts[]; the 402 keeps only the other rails.
      const { x402: _x402, ...rest } = quote.pay as unknown as Record<string, unknown>;
      pay = Object.keys(rest).length > 0 ? rest : undefined;
      pay_before = quote.pay_before;
      // T-0944: the free cancel exists only while the order is QUOTED (not after a failed settle).
      const st = await deps.db.$queryRawUnsafe<Array<{ state: string }>>(
        `SELECT state FROM shop_orders WHERE order_id = $1::uuid`,
        quote.order_id,
      );
      if (st[0]?.state === 'QUOTED') cancel_url = quote.cancel_url;
    } catch {
      /* the quote moved on between the lock and now: the accepts[] below is still exact */
    }
    return {
      status: 402,
      body: {
        ...buildPaymentRequiredResponse(binding, { requestId: r.requestId, host: r.host }),
        ...base,
        ...(e.extra?.replayed === true ? { replayed: true } : {}),
        ...(pay_before ? { pay_before } : {}),
        ...(pay ? { pay } : {}),
        ...(cancel_url ? { cancel_url } : {}),
      },
    };
  }
  const { binding: _b, ...extra } = e.extra ?? {};
  return { status: e.code, body: { ...base, ...extra } };
}
