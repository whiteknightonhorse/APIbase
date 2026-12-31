import { createPipelineContext } from '../pipeline/types';
import { runPipeline } from '../pipeline/pipeline';
import { logger } from '../config/logger';
import type { BatchCallInput, BatchCallResult, BatchResponse } from '../adapters/platform/types';
import { finalizePipelineIdempotency } from './idempotency.service';
import { explainBatchError } from './batch-error';
import { X_REQUEST_ID, X_IDEMPOTENCY_KEY } from '../config/http-headers';

/**
 * Batch execution service (F1: Batch API).
 *
 * Fans out multiple tool calls, each running the full 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline
 * independently (own auth, escrow, ledger row). Capped concurrency
 * via chunked Promise.allSettled.
 *
 * Two calling modes:
 *  - MCP path: agentId pre-set from parent pipeline (already authenticated)
 *  - REST path: authHeader forwarded so each sub-call authenticates via AUTH stage
 *
 * Billing (2026-09-02, corrected again — Fable verdict on the C-1 batch
 * regression): BatchCallInput carries NO payment-header field, so a sub-call
 * can never attach a signed x402/MPP payment — but a cache-MISS on a paid
 * tool is no longer a dead end. ESCROW's fund-source resolution
 * (escrow.stage.ts) now falls through to the authenticated agent's prepaid
 * balance (reserve()) whenever no x402/MPP payment is presented, and batch
 * sub-calls authenticate the same way any REST/MCP call does (agentId
 * pre-set on the MCP path, or authHeader forwarded through AUTH on the REST
 * path). So a sub-call is billed one of three ways: a cache HIT (10% direct
 * charge, §12.173), a genuinely free tool, or — the case this fix closes —
 * a cache-MISS paid tool funded from the calling agent's balance. A 402 now
 * means the reserve itself failed (no account, or insufficient balance),
 * not "nowhere to attach a payment" — explainBatchError() below only
 * rewrites the older "provide x402/MPP" message shape, which no live batch
 * code path produces anymore now that the balance rail is reachable.
 */

export interface BatchOptions {
  agentId?: string;
  authHeader?: string;
  parentRequestId: string;
  calls: BatchCallInput[];
  maxParallel: number;
}

export async function runBatch(opts: BatchOptions): Promise<BatchResponse> {
  const { parentRequestId, calls, maxParallel, agentId, authHeader } = opts;
  const batchStart = performance.now();
  const results: BatchCallResult[] = [];

  // Process in chunks of maxParallel
  for (let i = 0; i < calls.length; i += maxParallel) {
    const chunk = calls.slice(i, i + maxParallel);

    const settled = await Promise.allSettled(
      chunk.map((call, idx) =>
        executeSingleCall(agentId, authHeader, parentRequestId, call, i + idx),
      ),
    );

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        results.push(outcome.value);
      } else {
        results.push({
          tool_id: 'unknown',
          status: 'error',
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          cost_usd: 0,
          duration_ms: 0,
        });
      }
    }
  }

  const totalCost = results.reduce((sum, r) => sum + r.cost_usd, 0);
  const totalDuration = Math.round(performance.now() - batchStart);

  logger.info(
    {
      parent_request_id: parentRequestId,
      agent_id: agentId ?? 'from-auth-header',
      total_calls: calls.length,
      successful: results.filter((r) => r.status === 'success').length,
      total_cost_usd: totalCost,
      total_duration_ms: totalDuration,
    },
    'Batch execution completed',
  );

  return {
    results,
    total_cost_usd: Math.round(totalCost * 100000000) / 100000000,
    total_duration_ms: totalDuration,
  };
}

async function executeSingleCall(
  agentId: string | undefined,
  authHeader: string | undefined,
  parentRequestId: string,
  call: BatchCallInput,
  index: number,
): Promise<BatchCallResult> {
  const requestId = `${parentRequestId}-batch-${index}`;
  const start = performance.now();

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [X_REQUEST_ID]: requestId,
  };

  // Forward auth — either Bearer token or API key
  if (authHeader) {
    headers['authorization'] = authHeader;
  }

  if (call.idempotency_key) {
    headers[X_IDEMPOTENCY_KEY] = call.idempotency_key;
  }

  const ctx = createPipelineContext(
    requestId,
    'POST',
    `/api/v1/tools/${call.tool_id}/call`,
    call.params,
    headers,
  );
  ctx.toolId = call.tool_id;

  // If agentId is known (MCP path), pre-set so AUTH stage skips re-validation
  if (agentId) {
    ctx.agentId = agentId;
  }

  const result = await runPipeline(ctx);
  const durationMs = Math.round(performance.now() - start);

  if (result.ok) {
    await finalizePipelineIdempotency(
      result.value,
      'SUCCESS',
      result.value.responseStatus || 200,
      JSON.stringify(result.value.responseBody),
    );
    return {
      tool_id: call.tool_id,
      status: 'success',
      data: result.value.responseBody,
      cost_usd: result.value.finalCost ?? 0,
      duration_ms: durationMs,
    };
  }

  // T-1238: a repeat of a finished keyed item returns the stored first answer, not charged.
  if (result.error.error === 'idempotency_hit') {
    return replayedItem(call.tool_id, result.error.code, result.error.message, durationMs);
  }

  const errorMessage = explainBatchError(call, result.error);
  await finalizePipelineIdempotency(
    ctx,
    'FAILED',
    result.error.code || 500,
    JSON.stringify({ error: result.error.error, message: errorMessage }),
  );
  return {
    tool_id: call.tool_id,
    status: 'error',
    error: errorMessage,
    cost_usd: 0,
    duration_ms: durationMs,
  };
}

function replayedItem(
  toolId: string,
  status: number,
  body: string,
  durationMs: number,
): BatchCallResult {
  const base = {
    tool_id: toolId,
    cost_usd: 0,
    duration_ms: durationMs,
    idempotent_replay: true,
  };
  if (status >= 200 && status < 300) {
    return { ...base, status: 'success', data: JSON.parse(body) as unknown };
  }
  return { ...base, status: 'error', error: storedErrorMessage(body) };
}

/** The `message` of a stored error body, else the stored text. */
function storedErrorMessage(body: string): string {
  try {
    const message = (JSON.parse(body) as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message : body;
  } catch {
    return body;
  }
}
