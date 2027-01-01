import { type Stage, ok } from '../types';
import { finalize, refund } from '../../services/escrow.service';
import { logger } from '../../config/logger';
import { settleX402 } from './x402-settle';
import { createHash } from 'node:crypto';
import { releaseX402NonceClaims, x402NotChargedTotal } from '../client-disconnect';
import { isSideEffectTool } from '../side-effect-tools';
import { recordRefundOwed as recordRefundOwedLedger } from '../../services/refund-ledger.service';

/** T-1417: a quote charge went to the seller's payout wallet; the note says whose, and our fee part. */
function sellerNote(ctx: import('../types').PipelineContext): Record<string, unknown> {
  if (typeof ctx.mppRecipient !== 'string' || ctx.mppRecipient === '') return {};
  const quoteId = (ctx.body as { quote_id?: unknown } | undefined)?.quote_id;
  const feeMicro = (ctx.mppSplits ?? []).reduce(
    (sum, s) => sum + Math.round(Number(s.amount) * 1e6),
    0,
  );
  return {
    seller_wallet: ctx.mppRecipient.toLowerCase(),
    ...(typeof quoteId === 'string' ? { quote_id: quoteId } : {}),
    fee_share_usd: String(feeMicro / 1e6),
  };
}

/**
 * F1/C-5 (2026-09-01): MPP is charged by mppMiddleware BEFORE this pipeline
 * even starts (tempo.charge() settles on-chain at verification time, no
 * facilitator, no internal escrowId — see mpp.middleware.ts). Before this
 * fix, a failed provider call on an MPP-paid request fell through every
 * branch below to the \"no escrow reserved\" early-return (MPP requests never
 * have ctx.escrowId) and left with billingStatus/finalCost simply unset —
 * the client's money was gone and nothing recorded it, let alone refunded
 * it.
 *
 * Operator ruling REFUND-WALLET-1026 (c), 2026-10-24: refunds are paid automatically by the
 * refund payout job (0553) from a dedicated operator-funded refund wallet; this function only
 * records the debt. Until 0553 ships, the payout is still made by hand by the operator
 * (scripts/refund-ledger.py lists what is owed).
 */
export async function recordMppRefundOwed(
  ctx: import('../types').PipelineContext,
  reason: string,
  extraNote: Record<string, unknown> = {},
): Promise<void> {
  // One refund-owed row per request (T-0259): the flag is set BEFORE the
  // write so a failed write is not retried (the ledger logs a failed write
  // as missed) and ESCROW + the pipeline executor can't double-book.
  if (ctx.mppRefundRecorded) return;
  ctx.mppRefundRecorded = true;
  // T-0280: our own Heartbeat wallets are booked with status 'internal' by the ledger (not a debt).
  // Charged amount (HMAC-verified, T-0256) is primary; toolPrice is not yet known if the request
  // stopped before TOOL_STATUS. recordRefundOwed never throws and logs its own failures.
  const amount = ctx.mppAmount ?? ctx.toolPrice;
  await recordRefundOwedLedger({
    rail: 'tempo',
    payer: ctx.mppPayer ?? '',
    amount_usd: amount ?? 0,
    reason,
    source_kind: 'request',
    source_id: ctx.requestId,
    original_tx: ctx.mppTxHash ?? null,
    note: { tool_id: ctx.toolId ?? null, ...extraNote, ...sellerNote(ctx) },
  });
}

/**
 * Pipeline-executor hook (T-0259): runPipeline stops on the first error and
 * never reaches ESCROW_FINALIZE, so an MPP-paid request that stops anywhere
 * leaves no refund trail. Called from pipeline.ts at every stop point.
 * Skips: settle-on-block (finalized, PAID by F2/C-3 decision) and
 * ESCROW/402 (ESCROW itself already decided: recorded for amount/credential
 * rejections, deliberately silent for replay). Never throws.
 */
export async function recordMppRefundIfOwed(
  ctx: import('../types').PipelineContext,
  stage: string,
  error: { code: number; error: string; extra?: Record<string, unknown> },
  exception = false,
): Promise<void> {
  try {
    if (!ctx.mppPaid || ctx.mppRefundRecorded) return;
    if (error.extra?.settle_on_block) return;
    if (stage === 'ESCROW' && error.code === 402) return;
    await recordMppRefundOwed(
      ctx,
      exception
        ? `pipeline_exception:${stage}`
        : `pipeline_stopped:${stage}:${error.code}:${error.error}`,
    );
  } catch (e) {
    logger.error({ requestId: ctx.requestId, err: e }, 'MPP refund-owed hook failed');
  }
}

/** T-0338: flag read per call so tests and the dispatcher can flip it without a restart. */
export function noChargeOnInputRejected(): boolean {
  return process.env.BILLING_NO_CHARGE_ON_INPUT_REJECTED === 'true';
}

/**
 * ESCROW_FINALIZE stage (§12.43 stage 10, §12.151).
 * Finalize escrow: charge on success, refund on failure.
 * Combined with LEDGER_WRITE in one PG transaction (§12.151).
 * Skip on cache hit (no escrow to finalize).
 */
export const escrowFinalizeStage: Stage = {
  name: 'ESCROW_FINALIZE',

  async execute(ctx) {
    // Something to serve: a successful provider call, a cache hit being
    // replayed, OR a moderation block on an already-paid request
    // (F2/C-3 settle-on-block — the client gets a block response instead of
    // data, but the payment still settles; see moderation.stage.ts and
    // pipeline.ts's MODERATION exception for why this stage runs at all on
    // a request that otherwise stopped at MODERATION).
    const hasResponseToServe =
      (ctx.providerCalled && ctx.providerResponse) || ctx.cacheHit || ctx.moderationBlocked;

    // T-0338: an x402 payer whose input the upstream rejected (422/400) is not charged: release
    // (no settle call, the signed authorization is never submitted) and record NOT_CHARGED.
    // MPP is already settled at the middleware, so it falls through to the refund-owed row below.
    if (
      ctx.x402Paid &&
      ctx.providerInputRejected &&
      !hasResponseToServe &&
      noChargeOnInputRejected()
    ) {
      ctx.billingStatus = 'NOT_CHARGED';
      ctx.finalCost = 0;
      ctx.notChargedReason = 'provider_input_rejected';
      return ok(ctx);
    }

    // T-0526: dedup hit -- the payer was already charged for this exact cached read inside the
    // window. No settle (the signed authorization was never consumed), no receipt, no billed row.
    if (ctx.x402Paid && ctx.dedupHit) {
      ctx.billingStatus = 'NOT_CHARGED';
      ctx.finalCost = 0;
      ctx.notChargedReason = 'dedup_hit';
      logger.info(
        {
          requestId: ctx.requestId,
          toolId: ctx.toolId,
          rail: 'x402',
          payer: createHash('sha256')
            .update((ctx.x402Payer ?? '').toLowerCase())
            .digest('hex')
            .slice(0, 12),
        },
        'dedup_hit',
      );
      return ok(ctx);
    }

    // T-0662: the client connection closed before the result was written (gateway 504, client
    // timeout): nobody received a result, so an x402 authorization is not settled (never submitted)
    // and an MPP charge (already taken at verification) becomes a refund-owed row.
    // T-1103: not for a side-effect tool whose provider call returned: the effect happened, so the
    // call is delivered and falls through to the normal charging branches below.
    const sideEffectDelivered = Boolean(
      isSideEffectTool(ctx.toolId) && ctx.providerCalled && ctx.providerResponse,
    );
    if (ctx.clientDisconnected && sideEffectDelivered && (ctx.x402Paid || ctx.mppPaid)) {
      logger.warn(
        { requestId: ctx.requestId, toolId: ctx.toolId, rail: ctx.x402Paid ? 'x402' : 'mpp' },
        'client_disconnected: side-effect delivered, charged',
      );
    }
    if (ctx.x402Paid && ctx.clientDisconnected && !sideEffectDelivered) {
      ctx.billingStatus = 'NOT_CHARGED';
      ctx.finalCost = 0;
      ctx.notChargedReason = 'client_disconnected';
      x402NotChargedTotal.inc({ reason: 'client_disconnected' });
      await releaseX402NonceClaims(ctx);
      logger.warn(
        {
          requestId: ctx.requestId,
          toolId: ctx.toolId,
          rail: 'x402',
          elapsed_ms: Object.values(ctx.stageTimings ?? {}).reduce((a, b) => a + b, 0),
        },
        'client_disconnected: x402 not settled',
      );
      return ok(ctx);
    }
    if (ctx.mppPaid && ctx.clientDisconnected && !sideEffectDelivered) {
      ctx.billingStatus = 'PAID';
      ctx.finalCost = ctx.toolPrice ?? 0;
      await recordMppRefundOwed(ctx, 'client_disconnected');
      logger.warn(
        {
          requestId: ctx.requestId,
          toolId: ctx.toolId,
          rail: 'mpp',
          elapsed_ms: Object.values(ctx.stageTimings ?? {}).reduce((a, b) => a + b, 0),
        },
        'client_disconnected: mpp refund owed',
      );
      return ok(ctx);
    }

    // x402 on-chain payment — settle with facilitator (§8.9).
    // Cache-hit path added 2026-04-22: anonymous x402 agents with balance=0 need
    // their signed payment to cover cache-hit billing (instead of dead balance debit).
    if (ctx.x402Paid && ctx.x402PaymentHeader && hasResponseToServe) {
      await settleX402(ctx);
      ctx.billingStatus = 'PAID';
      ctx.finalCost = ctx.quoteFeeUsd ?? ctx.toolPrice ?? 0;
      return ok(ctx);
    }

    // MPP on-chain payment — already settled at Tempo verification time (no facilitator).
    // Cache-hit covered by hasResponseToServe same as x402.
    if (ctx.mppPaid && hasResponseToServe) {
      ctx.billingStatus = 'PAID';
      ctx.finalCost = ctx.quoteFeeUsd ?? ctx.toolPrice ?? 0;
      return ok(ctx);
    }

    // F1/C-5: MPP paid but the provider call failed (or never ran) — the money
    // is gone (charged at verification time) and MPP has no escrowId for the
    // generic refund() path below to find. billing_status stays 'PAID' — that
    // honestly describes what happened to OUR ledger; the outbox record is
    // the operational trail for the still-owed refund (see the module doc).
    if (ctx.mppPaid && !hasResponseToServe) {
      ctx.billingStatus = 'PAID';
      ctx.finalCost = ctx.toolPrice ?? 0;
      await recordMppRefundOwed(ctx, 'provider_call_failed_or_not_made');
      return ok(ctx);
    }

    // Cache hit without payment rail — fall through to LEDGER_WRITE (balance debit, §12.173)
    if (ctx.cacheHit) {
      return ok(ctx);
    }

    // No escrow reserved (free tool or error before escrow)
    if (!ctx.escrowId || !ctx.escrowCreatedAt) {
      return ok(ctx);
    }

    // Provider succeeded, OR MODERATION blocked this paid request (settle
    // anyway — F2/C-3) → finalize (charge).
    if ((ctx.providerCalled && ctx.providerResponse) || ctx.moderationBlocked) {
      const updated = await finalize(
        ctx.escrowId,
        ctx.escrowCreatedAt,
        ctx.providerDurationMs,
        ctx.moderationBlocked
          ? {
              ruleId: ctx.moderationRuleId ?? 'unknown',
              category: ctx.moderationCategory ?? 'unknown',
              appealId: ctx.moderationAppealId,
            }
          : undefined,
        ctx.upstreamCostUsd,
      );

      ctx.billingStatus = 'PAID';
      ctx.finalCost = ctx.escrowAmount ?? 0;

      if (updated === 0) {
        logger.warn(
          { executionId: ctx.escrowId, requestId: ctx.requestId },
          'Escrow already finalized (idempotent)',
        );
      }

      return ok(ctx);
    }

    // Provider failed or not called → refund
    if (ctx.agentId && ctx.escrowAmount) {
      await refund(ctx.escrowId, ctx.escrowCreatedAt, ctx.agentId, ctx.escrowAmount);
    }

    ctx.billingStatus = 'REFUNDED';
    ctx.finalCost = 0;

    return ok(ctx);
  },
};
