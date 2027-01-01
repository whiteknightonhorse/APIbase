/**
 * Pipeline typed contracts (§12.170).
 *
 * Result<T,E> pattern — inspired by Rust.
 * Each stage has typed I/O. Pipeline stops on first error.
 * Context is ephemeral in-memory state for one request execution.
 */

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export type Result<T, E = PipelineError> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

// ---------------------------------------------------------------------------
// Pipeline errors
// ---------------------------------------------------------------------------

export interface PipelineError {
  code: number;
  error: string;
  message: string;
  retryAfter?: number;
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Stage interface
// ---------------------------------------------------------------------------

export interface Stage<Input = PipelineContext, Output = PipelineContext> {
  name: StageName;
  execute(ctx: Input): Promise<Result<Output, PipelineError>>;
}

// ---------------------------------------------------------------------------
// Stage names (§12.157 — order is programmatically enforced)
// ---------------------------------------------------------------------------

export const STAGE_NAMES = [
  'AUTH',
  'IDEMPOTENCY',
  'CONTENT_NEG',
  'SCHEMA_VALIDATION',
  'TOOL_STATUS',
  'CACHE_OR_SINGLE_FLIGHT',
  'RATE_LIMIT',
  'ESCROW',
  'MODERATION',
  'PROVIDER_CALL',
  'ESCROW_FINALIZE',
  'LEDGER_WRITE',
  'CACHE_SET',
  'RESPONSE',
] as const;

export type StageName = (typeof STAGE_NAMES)[number];

// ---------------------------------------------------------------------------
// MPP payer
// ---------------------------------------------------------------------------

/** The MPP payer recorded when the paying wallet cannot be read. */
export const UNKNOWN_MPP_PAYER = 'unknown-mpp-payer';

// ---------------------------------------------------------------------------
// Pipeline context (accumulated through stages)
// ---------------------------------------------------------------------------

export interface NormalizedResponse {
  data: unknown;
  metadata?: Record<string, unknown>;
}

export interface PipelineContext {
  // Request metadata
  requestId: string;
  /** Date.now() at context creation; base for execution_ledger.latency_ms. */
  startedAtMs: number;
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  /** T-1131: caller address, only to tell callers of a withdrawn tool apart. */
  clientIp?: string;

  // AUTH stage output
  agentId?: string;
  tier?: 'free' | 'paid' | 'enterprise';
  /** T-1345: the paying wallet is not known; the call has no idempotent replay. */
  payerUnknown?: boolean;

  // Tool resolution
  toolId?: string;
  toolPrice?: number;
  toolCacheTtl?: number;

  // IDEMPOTENCY stage
  idempotencyKey?: string;
  executionId?: string;

  // CACHE_OR_SINGLE_FLIGHT stage
  cacheHit?: boolean;
  cacheKey?: string;
  isLockOwner?: boolean;
  /** T-1273: upstream-paid tool; the answer goes to no cache and no idempotent replay body. */
  answerNotStored?: boolean;

  // RATE_LIMIT stage
  rateLimitRemaining?: number;

  // ESCROW stage
  escrowId?: string;
  escrowAmount?: number;
  escrowCreatedAt?: Date;
  x402Paid?: boolean;
  x402Payer?: string;
  x402PaymentHeader?: string;
  mppPaid?: boolean;
  mppPayer?: string;
  mppMethod?: string;
  mppPaymentHeader?: string;
  /** Server-side amount (USD string) that mppx HMAC-verified against the
   *  credential. ESCROW binds it to the tool price (T-0256). */
  mppAmount?: string;
  /** On-chain tx hash of the MPP charge (resolved by mpp.middleware.ts via
   *  Payment-Receipt + read-only RPC lookup). Needed so a refund-owed record
   *  (escrow-finalize.stage.ts) can name the original transaction — without
   *  it, a human resolving the refund has to re-derive it from logs. */
  mppTxHash?: string;
  /** T-0426: TIP-20 token address the MPP transfer moved (persisted as execution_ledger.asset). */
  mppAsset?: string;
  /** Set once an mpp_refund_owed row was written (or attempted) for this request. */
  /** Order quotes: the recipient/splits the MPP charge was bound to (mppx HMAC-covered). */
  mppRecipient?: string;
  mppSplits?: Array<{ recipient: string; amount: string }>;
  /** T-0431: `subscription` = one transfer to the merchant; the platform fee is invoiced (receivable). */
  mppIntent?: 'subscription';
  mppRefundRecorded?: boolean;
  /** `quote:*` (shop.order.pay): binding.fee_usd, set by ESCROW; ESCROW_FINALIZE bills this, not the order total. */
  quoteFeeUsd?: number;
  /** T-0177 (2026-09-23): set by settleX402() to the facilitator's actual
   *  on-chain settle outcome — true=confirmed, false=attempted and failed.
   *  Undefined when no settle attempt was made (free tool, no payment
   *  header). billingStatus is set to 'PAID' unconditionally regardless of
   *  this value (§8.9 — client already has the data); this field exists so
   *  LEDGER_WRITE can record what actually happened on-chain instead of
   *  every x402 row silently claiming success. See
   *  project_x402_operator_gas_wallet_empty_since_20260616 memory. */
  x402SettleSucceeded?: boolean;
  /** T-0428: 'pending' = settlement_pending / facilitator timeout (unknown outcome, resolved by
   *  chain reconcile, never a second settle). x402SettleSucceeded stays undefined. */
  x402SettleState?: 'pending';
  /** T-0428: broadcast tx hash of a pending settle, when the facilitator reported one. */
  x402SettleTxHash?: string;

  // MODERATION stage (F2/C-2/C-3, 2026-09-01)
  /** Set when MODERATION blocked this request. Read by ESCROW_FINALIZE
   *  (settle-on-block for a paid request) and LEDGER_WRITE (records the
   *  block on the ledger row) — both invoked directly by pipeline.ts's
   *  settle-on-block exception even though MODERATION itself returned an
   *  error and would otherwise have stopped the pipeline there. */
  moderationBlocked?: boolean;
  moderationRuleId?: string;
  moderationCategory?: string;
  /** Only set for a PAID block — an appeal exists only where something was
   *  charged to contest. */
  moderationAppealId?: string;

  // PROVIDER_CALL stage
  providerResponse?: NormalizedResponse;
  providerDurationMs?: number;
  providerCalled?: boolean;
  /** T-11 (2026-09-05): real per-call cost the upstream provider itself
   *  reported in its parsed response body (currently only api2pdf's `cost`
   *  field). undefined when the provider didn't self-report one — never
   *  defaulted to 0, see execution_ledger.upstream_cost_usd doc comment. */
  upstreamCostUsd?: number;
  /** T-0655: provider-side settlement tx of the upstream 402 APIbase paid (public receipt `upstream_tx`). */
  upstreamTx?: string;

  // ESCROW_FINALIZE stage
  billingStatus?: string;
  /** T-0338: PROVIDER_CALL failed because the upstream rejected the caller's input (422/400). */
  providerInputRejected?: boolean;
  /** T-0662: the client connection closed before the result was written (see client-disconnect.ts). */
  clientDisconnected?: boolean;
  /** T-0338: why billingStatus is NOT_CHARGED. */
  notChargedReason?: string;
  /** T-0526: x402 dedup hit. receiptId = public receipt id of the earlier charged call, or '-'. */
  dedupHit?: { receiptId: string };
  /** T-0526: false when the request was answered without a charge (dedup hit). */
  charged?: boolean;
  finalCost?: number;

  // LEDGER_WRITE stage
  ledgerWritten?: boolean;

  // CACHE_SET stage
  cacheSet?: boolean;

  // Response
  responseStatus?: number;
  responseBody?: unknown;

  // Current stage (for observability)
  currentStage?: StageName;
  stageTimings?: Record<string, number>;
}

/**
 * Create an initial pipeline context from an incoming request.
 */
export function createPipelineContext(
  requestId: string,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
): PipelineContext {
  return {
    requestId,
    startedAtMs: Date.now(),
    method,
    path,
    body,
    headers,
    stageTimings: {},
  };
}
