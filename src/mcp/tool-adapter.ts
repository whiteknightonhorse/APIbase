/**
 * MCP tool adapter (§12.42, §6.14).
 *
 * Maps all platform tools to MCP server tool registrations.
 * Each tool call routes through the full 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline.
 *
 * mcpName = 3-level dot-notation for MCP clients (Smithery quality score).
 * toolId  = 2-level internal pipeline ID (DB, adapters, schemas).
 */

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toolSchemas } from '../schemas/index';
import { createPipelineContext } from '../pipeline/types';
import { runPipeline } from '../pipeline/pipeline';
import {
  MCP_DISPUTE_URL_META_KEY,
  MCP_RECEIPT_URL_META_KEY,
  MCP_RETRIEVE_URL_META_KEY,
  planReceipt,
  writeReceiptSafe,
  x402SettleStatus,
} from '../services/public-receipt.service';
import { NO_RECEIPT, recordDedupAfterCharge } from '../services/cache.service';
import { finalizePipelineIdempotency } from '../services/idempotency.service';
import { disputeUrl, receiptUrl } from '../services/public-receipt.service';
import { getDefinitionSha256 } from './tool-fingerprint';
import { servedToolDefinitions } from './served-tools';
import { X_PAYMENT, X_IDEMPOTENCY_KEY } from '../config/http-headers';
import { getX402Config } from '../config/x402.config';
import {
  buildPaymentRequiredResponse,
  MCP_PAYMENT_REQUIRED_META_KEY,
  MCP_PAYMENT_RESPONSE_META_KEY,
} from '../middleware/x402.middleware';

import { mcpToolCallOutcomesTotal } from '../services/metrics.service';
import { payerClassOf, type Outcome } from './session-funnel';
import { APIBASE_CALL_TOOL_ID, apibaseCallRefusalResult } from './apibase-call';

// Re-export for backward compatibility
export { TOOL_DEFINITIONS } from './tool-definitions';

const MCP_IDEMPOTENCY_KEY_META_KEY = 'apibase/idempotency_key';
const MCP_CHARGED_META_KEY = 'apibase/charged';
const MCP_REPLAY_META_KEY = 'apibase/idempotent_replay';
const MCP_SETTLE_META_KEY = 'apibase/settle';

/**
 * Default outputSchema applied to every tool that doesn't declare its own.
 * Smithery's "Capability Quality > Output schemas" check requires every tool to
 * declare an outputSchema so callers can type-check responses.
 *
 * The platform's response shape varies per tool, but the wrapper structure is
 * consistent: a JSON-serializable result. We expose `result` (the parsed
 * provider response) and an optional `error` so agents know the basic envelope.
 */
const DEFAULT_OUTPUT_SHAPE: Record<string, z.ZodTypeAny> = {
  result: z
    .unknown()
    .describe(
      'Tool response payload. Shape varies per tool — consult the tool description and inputSchema. May be an object, array, string, or number depending on the upstream provider response.',
    ),
  error: z
    .unknown()
    .optional()
    .describe(
      'Present only when the call failed. Includes error code, message, request_id, and any provider-specific extras.',
    ),
};

/**
 * Payment context — mutable ref updated per HTTP request by server.ts.
 * Tool callbacks read this to set x402Paid/mppPaid on the pipeline context.
 */
export interface PaymentContext {
  /** T-1131: caller address of the current HTTP request. */
  clientIp?: string;
  x402Paid: boolean;
  x402Payer: string | null;
  x402PaymentHeader: string | null;
  mppPaid: boolean;
  mppPayer: string | null;
  mppMethod: string | null;
  mppPaymentHeader: string | null;
  /** Server-verified MPP amount — see PipelineContext.mppAmount. */
  mppAmount: string | null;
  /** On-chain tx hash of the MPP charge — see PipelineContext.mppTxHash. */
  mppTxHash: string | null;
  mppAsset?: string | null;
  /** Host of the current HTTP request, for the absolute resource URL of a 402 body (T-0429). */
  host?: string | null;
  /** T-0662: attaches the current HTTP request's close watcher to a tool call's pipeline context. */
  watchClient?: (ctx: import('../pipeline/types').PipelineContext) => void;
  /** T-0795: session funnel hook, set once per session (not part of the per-request update). */
  onOutcome?: (outcome: Outcome, payer: string | null) => void;
}

/**
 * Register all platform tools on an McpServer instance.
 *
 * Each tool callback creates a PipelineContext and runs the 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline.
 * The API key is injected into synthetic headers so the AUTH stage validates it.
 *
 * MCP clients see mcpName (3-level), pipeline uses toolId (2-level).
 */
export function registerTools(
  server: McpServer,
  apiKey: string,
  requestId: string,
  paymentCtx?: PaymentContext,
): void {
  for (const def of servedToolDefinitions()) {
    // Predicate (active ids, schema present and a ZodObject) lives in served-tools.ts; the
    // manifest uses the same one.
    const schema = toolSchemas[def.toolId];
    const shape = (schema as z.ZodObject<z.ZodRawShape>).shape as Record<string, z.ZodTypeAny>;

    const mcpName = def.mcpName || def.toolId;
    const toolId = def.toolId;

    // T-0838: apibase.call is never executed here. A call whose target resolves was already
    // rewritten into the direct call (apibase-call.ts, app middleware); this handler only answers
    // the refusals, without the pipeline, so nothing is charged or recorded under apibase.call.
    if (toolId === APIBASE_CALL_TOOL_ID) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same SDK generics as below
      (server.registerTool as any)(
        mcpName,
        {
          title: def.title,
          description: def.description,
          inputSchema: shape,
          outputSchema: DEFAULT_OUTPUT_SHAPE,
          annotations: def.annotations,
          _meta: { 'apibase/definition_sha256': getDefinitionSha256(def.toolId) },
        },
        async (args: Record<string, unknown>) => apibaseCallRefusalResult(args, requestId),
      );
      continue;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- SDK generics cause deep type recursion with complex Zod shapes
    (server.registerTool as any)(
      mcpName,
      {
        title: def.title,
        description: def.description,
        inputSchema: shape,
        outputSchema: DEFAULT_OUTPUT_SHAPE,
        annotations: def.annotations,
        _meta: { 'apibase/definition_sha256': getDefinitionSha256(def.toolId) },
      },
      async (args: Record<string, unknown>, extra?: { _meta?: Record<string, unknown> }) => {
        // T-1046: a session opened without a key sends no Authorization header at all (never an
        // empty "Bearer "), so AUTH reaches its no-credential branch: 402 challenge or payment auth.
        const headers: Record<string, string> = {};
        if (typeof apiKey === 'string' && apiKey.length > 0) {
          headers.authorization = `Bearer ${apiKey}`;
        }
        // Forward payment headers so pipeline recognizes them
        if (paymentCtx?.x402PaymentHeader) {
          headers[X_PAYMENT] = paymentCtx.x402PaymentHeader;
        }
        // T-0526: request-level idempotency key, 16-128 chars, so idempotencyStage covers MCP like REST.
        const metaKey = extra?._meta?.[MCP_IDEMPOTENCY_KEY_META_KEY];
        if (typeof metaKey === 'string' && metaKey.length >= 16 && metaKey.length <= 128) {
          headers[X_IDEMPOTENCY_KEY] = metaKey;
        }
        const ctx = createPipelineContext(requestId, 'POST', '/mcp', args, headers);
        ctx.toolId = toolId;
        ctx.clientIp = paymentCtx?.clientIp;
        paymentCtx?.watchClient?.(ctx);

        // Set payment flags from the current HTTP request's payment context
        if (paymentCtx) {
          if (paymentCtx.x402Paid) {
            ctx.x402Paid = true;
            ctx.x402Payer = paymentCtx.x402Payer ?? undefined;
            ctx.x402PaymentHeader = paymentCtx.x402PaymentHeader ?? '';
          }
          if (paymentCtx.mppPaid) {
            ctx.mppPaid = true;
            ctx.mppPayer = paymentCtx.mppPayer ?? undefined;
            ctx.mppMethod = paymentCtx.mppMethod ?? undefined;
            ctx.mppPaymentHeader = paymentCtx.mppPaymentHeader ?? undefined;
            ctx.mppAmount = paymentCtx.mppAmount ?? undefined;
            ctx.mppTxHash = paymentCtx.mppTxHash ?? undefined;
            ctx.mppAsset = paymentCtx.mppAsset ?? undefined;
          }
        }

        const result = await runPipeline(ctx);
        // T-1104: the IDEMPOTENCY stage answers a repeat with the stored status and body.
        const replay =
          !result.ok && result.error.error === 'idempotency_hit'
            ? {
                ok: result.error.code >= 200 && result.error.code < 300,
                text: result.error.message,
              }
            : undefined;

        // T-0795: internal counters; never throws into or delays the tool call.
        try {
          let outcome: Outcome;
          let payer: string | null = null;
          if (result.ok) {
            const v = result.value;
            if ((v.x402Paid || v.mppPaid) && !v.dedupHit) {
              outcome = 'paid';
              payer = v.x402Payer ?? v.mppPayer ?? null;
            } else {
              outcome = 'ok_unpaid';
            }
          } else if (replay?.ok) {
            outcome = 'ok_unpaid';
          } else {
            outcome = result.error.code === 402 ? 'payment_required' : 'error';
          }
          mcpToolCallOutcomesTotal.inc({ outcome, payer: payerClassOf(payer) });
          paymentCtx?.onOutcome?.(outcome, payer);
        } catch {
          // measurement only
        }

        if (result.ok) {
          // T-0429: x402 MCP transport v2 settlement receipt (verify -> deliver -> settle: the
          // receipt exists only when the settle already succeeded; a pending one is reconciled).
          const settleStatus = x402SettleStatus(result.value);
          const receipt =
            settleStatus === 'settled'
              ? {
                  [MCP_PAYMENT_RESPONSE_META_KEY]: {
                    success: true,
                    transaction: result.value.x402SettleTxHash ?? '',
                    network: getX402Config().network,
                    payer: result.value.x402Payer ?? '',
                  },
                }
              : undefined;
          const responseText = JSON.stringify(result.value.responseBody);
          // T-1104: complete the idempotency record, so a repeat returns this result.
          await finalizePipelineIdempotency(result.value, 'SUCCESS', 200, responseText);
          // A-GA-01: public receipt of a billed on-chain call. Planned here (id + canonical body),
          // announced in `_meta`, written on the next tick -- decoupled from the returned result;
          // a failed write is only logged.
          const publicReceipt = await planReceipt(result.value, responseText);
          if (publicReceipt) setImmediate(() => void writeReceiptSafe(publicReceipt));
          // T-0526: dedup hit -> not charged, original receipt. A charged call opens the window.
          const dedup = result.value.dedupHit;
          if (!dedup) await recordDedupAfterCharge(result.value, publicReceipt?.receiptId);
          // T-0596: pending / failed settle is announced explicitly, never silence. The pending
          // shape carries the receipt id and the retrieve URL (the route resolves the final state).
          const settleMeta =
            settleStatus === 'pending'
              ? {
                  [MCP_SETTLE_META_KEY]: {
                    status: 'pending',
                    ...(publicReceipt
                      ? { receipt_id: publicReceipt.receiptId, retrieve_url: publicReceipt.url }
                      : {}),
                  },
                }
              : settleStatus === 'failed'
                ? { [MCP_SETTLE_META_KEY]: { status: 'failed' } }
                : {};
          const resultMeta = {
            ...(receipt ?? {}),
            ...settleMeta,
            ...(publicReceipt
              ? {
                  [MCP_RECEIPT_URL_META_KEY]: publicReceipt.url,
                  [MCP_DISPUTE_URL_META_KEY]: disputeUrl(publicReceipt.receiptId),
                  [MCP_RETRIEVE_URL_META_KEY]: publicReceipt.retrieveUrl,
                }
              : {}),
            ...(dedup
              ? {
                  [MCP_CHARGED_META_KEY]: false,
                  ...(dedup.receiptId !== NO_RECEIPT
                    ? {
                        [MCP_RECEIPT_URL_META_KEY]: receiptUrl(dedup.receiptId),
                        [MCP_DISPUTE_URL_META_KEY]: disputeUrl(dedup.receiptId),
                      }
                    : {}),
                }
              : {}),
          };
          return {
            content: [
              {
                type: 'text' as const,
                text: responseText,
              },
            ],
            // Every tool registers with DEFAULT_OUTPUT_SHAPE ({ result, error? }) below.
            // The SDK's registerTool (>=1.2x) enforces structuredContent on any non-error
            // result once outputSchema is declared — omitting this throws "Output validation
            // error: ... has an output schema but no structured content was provided" for
            // EVERY tool on EVERY successful call, caught live 2026-09-15 (T-ZZ-03-05
            // attempt 2) because tests/integration/adversarial-payment-e2e.test.ts's
            // makeFakeMcpServer() stubs registerTool and never exercises the real SDK's
            // validateToolOutput path.
            structuredContent: { result: result.value.responseBody },
            ...(Object.keys(resultMeta).length > 0 ? { _meta: resultMeta } : {}),
          };
        }

        if (replay) {
          const text = replay.text;
          return replay.ok
            ? {
                content: [{ type: 'text' as const, text }],
                structuredContent: { result: JSON.parse(text) as unknown },
                _meta: { [MCP_REPLAY_META_KEY]: true, [MCP_CHARGED_META_KEY]: false },
              }
            : {
                isError: true,
                content: [{ type: 'text' as const, text }],
                _meta: { [MCP_REPLAY_META_KEY]: true },
              };
        }

        const errorText = JSON.stringify({
          error: result.error.error,
          message: result.error.message,
          request_id: requestId,
          // T-1104: REST already sends retry_after with a conflict.
          ...(result.error.error === 'conflict' && result.error.retryAfter
            ? { retry_after: result.error.retryAfter }
            : {}),
          ...(result.error.extra ?? {}),
        });
        await finalizePipelineIdempotency(ctx, 'FAILED', result.error.code || 500, errorText);

        // T-0429: x402 MCP transport v2. A 402 keeps isError + the JSON text as before and ALSO
        // carries the PaymentRequired object (the same body the HTTP 402 returns) in `_meta`, plus
        // in structuredContent where @x402/mcp clients look first.
        if (result.error.code === 402 && typeof result.error.extra?.price_usd === 'number') {
          const required = buildPaymentRequiredResponse(
            toolId,
            result.error.extra.price_usd,
            typeof result.error.extra.price_version === 'number'
              ? result.error.extra.price_version
              : 1,
            requestId,
            paymentCtx?.host ?? '',
          );
          return {
            isError: true,
            content: [{ type: 'text' as const, text: errorText }],
            structuredContent: required,
            _meta: { [MCP_PAYMENT_REQUIRED_META_KEY]: required },
          };
        }

        return {
          isError: true,
          content: [{ type: 'text' as const, text: errorText }],
        };
      },
    );
  }
}
