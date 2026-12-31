import { type Stage, type PipelineContext, ok, err, type PipelineError } from '../types';
import { checkIdempotency, setPending } from '../../services/idempotency.service';
import { randomUUID } from 'node:crypto';
import { X_IDEMPOTENCY_KEY } from '../../config/http-headers';

/**
 * IDEMPOTENCY stage (§12.43 stage 2, §12.171).
 * Check X-Idempotency-Key header. Set PENDING if new.
 * T-1345: a call whose paying wallet is not known is handled as a call without a key.
 *
 * 2026-09-01: was reading ctx.headers['idempotency-key'], but BOTH real
 * callers (execute.router.ts, batch.service.ts) populate the context under
 * 'x-idempotency-key' (matching the actual wire header, X-Idempotency-Key) —
 * the key never matched, so this stage silently no-opped on every REST
 * request regardless of the header a client sent. A balance-paying agent
 * retrying with the SAME idempotency key got charged twice, protected by
 * nothing (the payment-nonce replay guard, A-01, only covers x402/MPP signed
 * payments, not balance billing). Fixed at the one place that was wrong —
 * the two independent callers already agreed with each other.
 *
 * Fail-open policy: on a Redis failure (catch below) the stage lets the
 * request through WITHOUT idempotency protection. That is acceptable ONLY
 * while accounts.balance_usd stays refund-only (operator decision 2026-09-15,
 * question 1a) — a retry can then at worst repeat a paid x402/MPP call, which
 * the payment-nonce replay guard covers. If a top-up-able balance is ever
 * introduced, this stage MUST fail closed (reject with 503) instead.
 */
export const idempotencyStage: Stage = {
  name: 'IDEMPOTENCY',

  async execute(ctx: PipelineContext) {
    const keyHeader = ctx.headers[X_IDEMPOTENCY_KEY];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;

    const executionId = randomUUID();
    ctx.executionId = executionId;

    if (!key || !ctx.agentId || ctx.payerUnknown === true) {
      return ok(ctx);
    }

    ctx.idempotencyKey = key;

    try {
      const result = await checkIdempotency(ctx.agentId, key);

      switch (result.action) {
        case 'proceed':
          await setPending(ctx.agentId, key, executionId);
          return ok(ctx);

        case 'conflict':
          return err<PipelineError>({
            code: 409,
            error: 'conflict',
            message: 'Request in progress for this idempotency key',
            retryAfter: result.retryAfter,
          });

        case 'return_cached':
          return err<PipelineError>({
            code: result.statusCode,
            error: 'idempotency_hit',
            message: result.body,
            extra: { cached: true },
          });
      }
    } catch {
      // Redis failure — fail-open, valid only while balance_usd is refund-only (see header)
      return ok(ctx);
    }
  },
};
