import { logger } from '../config/logger';
import { releaseLock } from '../services/cache.service';
import {
  type Stage,
  type PipelineContext,
  type PipelineError,
  type Result,
  type StageName,
  STAGE_NAMES,
  err,
} from './types';

// Import stages
import { authStage } from './stages/auth.stage';
import { idempotencyStage } from './stages/idempotency.stage';
import { contentNegotiationStage } from './stages/content-negotiation.stage';
import { schemaValidationStage } from './stages/schema-validation.stage';
import { toolStatusStage } from './stages/tool-status.stage';
import { cacheStage } from './stages/cache.stage';
import { rateLimitStage } from './stages/rate-limit.stage';
import { escrowStage } from './stages/escrow.stage';
import { moderationStage } from './stages/moderation.stage';
import { providerCallStage } from './stages/provider-call.stage';
import {
  escrowFinalizeStage,
  noChargeOnInputRejected,
  recordMppRefundIfOwed,
} from './stages/escrow-finalize.stage';
import { ledgerWriteStage } from './stages/ledger-write.stage';
import { cacheSetStage } from './stages/cache-set.stage';
import { responseStage } from './stages/response.stage';

/**
 * 14-stage pipeline (§12.43, §12.157, F2/C-2 MODERATION insertion 2026-09-01).
 *
 * Order is NEVER changed. Programmatically enforced at module load.
 * Each stage has typed I/O (Result<T,E> pattern).
 * Pipeline stops on first error.
 */
export const PIPELINE_STAGES: Stage[] = [
  authStage,
  idempotencyStage,
  contentNegotiationStage,
  schemaValidationStage,
  toolStatusStage,
  cacheStage,
  rateLimitStage,
  escrowStage,
  moderationStage,
  providerCallStage,
  escrowFinalizeStage,
  ledgerWriteStage,
  cacheSetStage,
  responseStage,
];

// ---------------------------------------------------------------------------
// Compile-time order verification (§12.157)
// ---------------------------------------------------------------------------

function verifyStageOrder(): void {
  if (PIPELINE_STAGES.length !== STAGE_NAMES.length) {
    throw new Error(
      `Pipeline stage count mismatch: got ${PIPELINE_STAGES.length}, expected ${STAGE_NAMES.length}`,
    );
  }

  for (let i = 0; i < STAGE_NAMES.length; i++) {
    const expected: StageName = STAGE_NAMES[i];
    const actual = PIPELINE_STAGES[i].name;
    if (actual !== expected) {
      throw new Error(
        `Pipeline stage order violation at index ${i}: got "${actual}", expected "${expected}"`,
      );
    }
  }
}

// Verify on module load — fail-fast if stages are reordered
verifyStageOrder();

// ---------------------------------------------------------------------------
// Pipeline executor
// ---------------------------------------------------------------------------

/**
 * Run all 14 pipeline stages sequentially (§12.170).
 * Stops on first error. Returns Result with final context or error.
 */
export async function runPipeline(
  input: PipelineContext,
): Promise<Result<PipelineContext, PipelineError>> {
  let ctx = input;
  // T-1103: AUTH and SCHEMA_VALIDATION return copies of the context, while watchClientDisconnect
  // writes to the object the caller created. Carry its flag onto the copy the stages read.
  const carryDisconnect = (): void => {
    if (input.clientDisconnected) ctx.clientDisconnected = input.clientDisconnected;
  };
  // A stopped call that carries an idempotency key, or lost its client, hands the caller the live
  // context (agentId, executionId, billing state), so the idempotency record can be completed
  // (T-1104) or dropped (T-1103).
  const handBackToCaller = (): void => {
    if (ctx.idempotencyKey || ctx.clientDisconnected) Object.assign(input, ctx);
  };

  for (const stage of PIPELINE_STAGES) {
    carryDisconnect();
    ctx.currentStage = stage.name;
    const startMs = Date.now();

    try {
      const result = await stage.execute(ctx);

      const durationMs = Date.now() - startMs;
      if (ctx.stageTimings) {
        ctx.stageTimings[stage.name] = durationMs;
      }

      if (!result.ok) {
        carryDisconnect();
        logger.warn(
          {
            request_id: ctx.requestId,
            stage: stage.name,
            duration_ms: durationMs,
            error_code: result.error.code,
          },
          `Pipeline stopped at ${stage.name}: ${result.error.message}`,
        );

        // Settle-on-block (F2/C-3): MODERATION blocking an already-PAID
        // request is a deliberate exception to "stop on first error" — the
        // charge must post and a ledger row with rule_id/category/appeal_id
        // must exist even though the client receives the block, not a
        // success. Scoped by MODERATION's own marker on its error (never
        // triggered by any other stage's failure), so this cannot silently
        // start charging for unrelated errors later.
        if (stage.name === 'MODERATION' && result.error.extra?.settle_on_block) {
          try {
            const finalizeResult = await escrowFinalizeStage.execute(ctx);
            if (finalizeResult.ok) {
              ctx = finalizeResult.value;
              await ledgerWriteStage.execute(ctx);
            } else {
              logger.error(
                { request_id: ctx.requestId, error: finalizeResult.error },
                'Settle-on-block: ESCROW_FINALIZE failed — block still returned, charge may be missing',
              );
            }
          } catch (settleErr) {
            logger.error(
              { request_id: ctx.requestId, err: settleErr },
              'Settle-on-block: unexpected error finalizing/recording a moderation-blocked charge',
            );
          }
        }

        // T-0338: an x402 payer whose input the upstream rejected is released, not settled --
        // run the finalize + ledger pair so a NOT_CHARGED row exists. ESCROW_FINALIZE itself is
        // gated by BILLING_NO_CHARGE_ON_INPUT_REJECTED; with the flag off nothing runs here.
        if (
          stage.name === 'PROVIDER_CALL' &&
          ctx.x402Paid &&
          ctx.providerInputRejected &&
          noChargeOnInputRejected()
        ) {
          try {
            const finalizeResult = await escrowFinalizeStage.execute(ctx);
            if (finalizeResult.ok) {
              ctx = finalizeResult.value;
              await ledgerWriteStage.execute(ctx);
            }
          } catch (releaseErr) {
            logger.error(
              { request_id: ctx.requestId, err: releaseErr },
              'T-0338: releasing an input-rejected x402 call failed -- no NOT_CHARGED row written',
            );
          }
        }

        // T-1103: a side-effect tool was not run because the client had left -- release the x402
        // authorization through the client_disconnected branch and write the NOT_CHARGED row.
        if (
          stage.name === 'PROVIDER_CALL' &&
          ctx.x402Paid &&
          result.error.extra?.client_gone_before_call
        ) {
          try {
            const finalizeResult = await escrowFinalizeStage.execute(ctx);
            if (finalizeResult.ok) {
              ctx = finalizeResult.value;
              await ledgerWriteStage.execute(ctx);
            }
          } catch (releaseErr) {
            logger.error(
              { request_id: ctx.requestId, err: releaseErr },
              'T-1103: releasing a not-run x402 call failed -- no NOT_CHARGED row written',
            );
          }
        }

        // MPP was already charged by the middleware: record the refund owed
        // (T-0259). Skips settle-on-block and ESCROW/402 — see the helper.
        await recordMppRefundIfOwed(ctx, stage.name, result.error);

        // Release single-flight lock if owned (prevents 30s hang on stages 7-12 errors)
        if (ctx.isLockOwner && ctx.cacheKey) {
          await releaseLock(ctx.cacheKey).catch(() => {});
        }
        handBackToCaller();
        return result;
      }

      ctx = result.value;
    } catch (e) {
      const durationMs = Date.now() - startMs;
      logger.error(
        {
          request_id: ctx.requestId,
          stage: stage.name,
          duration_ms: durationMs,
          err: e,
        },
        `Pipeline error at ${stage.name}`,
      );

      carryDisconnect();
      await recordMppRefundIfOwed(ctx, stage.name, { code: 500, error: 'internal_error' }, true);
      handBackToCaller();

      // Release single-flight lock if owned (prevents 30s hang on uncaught errors)
      if (ctx.isLockOwner && ctx.cacheKey) {
        await releaseLock(ctx.cacheKey).catch(() => {});
      }

      return err({
        code: 500,
        error: 'internal_error',
        message: `Unexpected error in ${stage.name}`,
      });
    }
  }

  carryDisconnect();
  return { ok: true, value: ctx };
}
