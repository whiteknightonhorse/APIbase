import { decodePaymentSignatureHeader } from '@x402/core/http';
import { parsePaymentPayload, isPaymentPayloadV1 } from '@x402/core/schemas';
// @x402/extensions/bazaar: TS can't resolve subpath exports but module exists at runtime
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any
const bazaarMod = require('@x402/extensions/bazaar') as any;
const declareDiscoveryExtension = bazaarMod.declareDiscoveryExtension as (opts: {
  toolName: string;
  description: string;
  transport: string;
  // T-0177: required by @x402/extensions' DeclareMcpDiscoveryExtensionConfig —
  // omitting it produced an extension that fails the SDK's own
  // validateDiscoveryExtension() with "/input: must have required property
  // 'inputSchema'". Inert on the V1 settle path today (bazaarResourceServerExtension
  // has no enrichSettlementResponse hook), but kept valid for V2 clients.
  inputSchema: Record<string, unknown>;
  // T-0430: Bazaar service metadata (printable ASCII, name/tags <= 32 chars, absolute https icon).
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
}) => Record<string, unknown>;
const bazaarValidateDiscoveryExtension = bazaarMod.validateDiscoveryExtension as (extension: {
  info: unknown;
  schema: unknown;
}) => { valid: boolean; errors?: string[] };
import { getX402Config, buildServerX402Requirements } from '../../config/x402.config';
import { toolCallResourceUrl } from '../../middleware/x402.middleware';
import { getCdpConfig } from '../../config/cdp.config';
import { getSharedResourceServer } from '../../services/x402-server.service';
import { TOOL_DEFINITIONS } from '../../mcp/tool-definitions';
import { toolSchemas } from '../../schemas/index';
import { zodToJsonSchema } from '../../utils/zod-to-json-schema';
import { logger } from '../../config/logger';
import { getPrisma } from '../../services/prisma.service';
import { x402SettleUnknownTotal } from '../../services/metrics.service';
import type { PipelineContext } from '../types';
import {
  extractAuthorization,
  isFacilitatorTimeout,
  isSettlementPending,
  isSigRpcReason,
  isThrownBeforeHash,
  settleOutcomeIsUnknown,
  settleTxHash,
} from '../../payments/settle-outcome';

/**
 * F1/C-7 (2026-09-01): a failed settle here means the client already has the
 * data (this only runs after a successful provider call + response) but we
 * never collected on-chain payment for it — a real revenue leak, not a log
 * line. Durable signal only: write to the outbox table (same table/pattern
 * as onboard.service.ts's form_submission event) rather than calling out to
 * Telegram from this process directly — this app has no TG_BOT_TOKEN in its
 * own .env, and the night-orchestra's hourly cron alert scripts
 * (provider-limit-alerts.py, margin-gate-alerts.py) already own that
 * credential and pattern; scripts/x402-settle-leak-alerts.py reads this
 * event type the same way. Never throw from here — settle is best-effort by
 * design (§8.9), and a broken alert write must not turn into a user-facing
 * pipeline failure on top of an already-successful response.
 */
export async function recordSettleFailure(ctx: PipelineContext, reason: string): Promise<void> {
  try {
    await getPrisma().outbox.create({
      data: {
        event_type: 'x402_settle_failed',
        payload: {
          request_id: ctx.requestId,
          tool_id: ctx.toolId,
          payer: ctx.x402Payer,
          amount_usd: ctx.toolPrice,
          reason,
        },
      },
    });
  } catch (e) {
    logger.error(
      { requestId: ctx.requestId, err: e },
      'x402 settle: FAILED TO RECORD settle-failure outbox event — revenue-leak alert will miss this one',
    );
  }
}

/**
 * T-0428: a settle whose outcome is UNKNOWN (settlement_pending with a broadcast hash, or a
 * facilitator timeout). One `x402_settle_pending` outbox event, never `x402_settle_failed`; the
 * x402-settle-pending job resolves it by reading the chain and nobody settles again. Never throws.
 */
export async function recordSettlePending(
  ctx: PipelineContext,
  info: { txHash?: string; nonce?: string; validBefore?: string },
): Promise<void> {
  ctx.x402SettleSucceeded = undefined;
  ctx.x402SettleState = 'pending';
  ctx.x402SettleTxHash = info.txHash;
  try {
    await getPrisma().outbox.create({
      data: {
        event_type: 'x402_settle_pending',
        payload: {
          request_id: ctx.requestId,
          execution_id: ctx.executionId,
          tool_id: ctx.toolId,
          payer: ctx.x402Payer,
          amount_usd: ctx.toolPrice,
          ...(info.txHash ? { tx_hash: info.txHash } : {}),
          network: getX402Config().network,
          nonce: info.nonce,
          valid_before: info.validBefore,
        },
      },
    });
  } catch (e) {
    logger.error(
      { requestId: ctx.requestId, err: e },
      'x402 settle: FAILED TO RECORD settle-pending outbox event — nothing will reconcile this one',
    );
  }
}

export const BAZAAR_SERVICE_NAME = 'APIbase';
export const BAZAAR_ICON_URL = 'https://apibase.pro/icon.png';
export const bazaarTags = (category?: string): string[] => [
  ...(category ? [category] : []),
  'mcp',
  'api',
];

/**
 * Bazaar discovery extension for one tool (T-0430): the tool's own description plus
 * service metadata (name, tags = [category, 'mcp', 'api'], icon). Exported for tests.
 */
export function buildBazaarExtensions(
  toolId: string,
  inputSchema: Record<string, unknown>,
): Record<string, unknown> {
  const toolDef = TOOL_DEFINITIONS.find((d) => d.toolId === toolId);
  return declareDiscoveryExtension({
    toolName: toolId,
    description: lookupToolDescription(toolId),
    serviceName: BAZAAR_SERVICE_NAME,
    tags: bazaarTags(toolDef?.category),
    iconUrl: BAZAAR_ICON_URL,
    transport: 'streamable-http',
    inputSchema,
  });
}

/**
 * Look up human description for a toolId, fall back to generic label.
 * Used to populate V1 `requirements.description` so CDP Bazaar indexes
 * each tool with a meaningful string.
 */
function lookupToolDescription(toolId: string): string {
  const def = TOOL_DEFINITIONS.find((d) => d.toolId === toolId);
  return def?.description ?? `APIbase MCP tool: ${toolId}`;
}

/**
 * Settle x402 on-chain payment after successful provider call (§8.9).
 * Best-effort: failure logs a warning but does NOT abort the pipeline.
 * The payment was already verified in middleware, provider was already called,
 * and the agent received their data — settlement failure is a revenue leak,
 * not a user-facing error.
 */
export async function settleX402(ctx: PipelineContext): Promise<void> {
  let authz: ReturnType<typeof extractAuthorization>;
  if (!ctx.x402PaymentHeader) return;
  // Free tools never settle on-chain — guard against an amount:0
  // transferWithAuthorization (issue #103 red-team).
  if ((ctx.toolPrice ?? 0) <= 0) return;

  try {
    const decoded = decodePaymentSignatureHeader(ctx.x402PaymentHeader);
    const parsed = parsePaymentPayload(decoded);

    if (!parsed.success) {
      logger.warn({ requestId: ctx.requestId }, 'x402 settle: failed to re-parse payment payload');
      ctx.x402SettleSucceeded = false;
      await recordSettleFailure(ctx, 'payload_reparse_failed');
      return;
    }

    const payload = parsed.data;
    const cfg = getX402Config();
    const auth = extractAuthorization(payload);
    authz = auth;

    let requirements: {
      scheme: string;
      network: string;
      asset: string;
      amount: string;
      payTo: string;
      maxTimeoutSeconds: number;
      extra: Record<string, unknown>;
      // V1 Bazaar discovery fields (optional — only populated on V1 branch)
      maxAmountRequired?: string;
      resource?: string;
      description?: string;
      mimeType?: string;
      outputSchema?: Record<string, unknown>;
    };

    if (isPaymentPayloadV1(payload)) {
      const amountMicro = String(Math.round((ctx.toolPrice ?? 0) * 1_000_000));
      const toolId = ctx.toolId ?? 'mcp.call';
      const description = lookupToolDescription(toolId);
      const resourceUrl = toolCallResourceUrl('apibase.pro', toolId);

      requirements = {
        scheme: payload.scheme,
        network: payload.network,
        asset: cfg.usdcAddress,
        // Keep `amount` for backwards-compat with current CDP settle acceptance.
        amount: amountMicro,
        // V1 canonical fields required by CDP Bazaar extractDiscoveryInfoV1
        // (@x402/extensions/bazaar/index.js:404-450). Without these, CDP
        // returns null from the V1 discovery-extractor and the merchant never
        // appears in the Bazaar catalog.
        maxAmountRequired: amountMicro,
        resource: resourceUrl,
        description,
        mimeType: 'application/json',
        payTo: cfg.paymentAddress,
        maxTimeoutSeconds: cfg.maxTimeoutSeconds,
        extra: { name: 'USD Coin', version: '2' },
        outputSchema: {
          input: {
            type: 'http',
            method: 'POST',
            bodyType: 'json',
            bodyFields: {
              toolId: { type: 'string', description: 'APIbase tool identifier' },
              arguments: {
                type: 'object',
                description:
                  'Tool-specific arguments. See /api/v1/tools?view=full&limit=2000 for per-tool JSON schemas.',
              },
            },
            discoverable: true,
          },
        },
      };
    } else {
      // v2: settle against SERVER-trusted requirements (NOT client
      // payload.accepted — issue #103). ESCROW already verified the signed
      // authorization matches these exact values, so settle succeeds.
      requirements = buildServerX402Requirements(ctx.toolPrice ?? 0);
    }

    const server = getSharedResourceServer();

    // Build Bazaar discovery extensions for CDP catalog auto-registration
    let bazaarExtensions: Record<string, unknown> | undefined;
    if (getCdpConfig().enabled && ctx.toolId) {
      const toolZodSchema = toolSchemas[ctx.toolId];
      const inputSchema = toolZodSchema ? zodToJsonSchema(toolZodSchema) : { type: 'object' };
      bazaarExtensions = buildBazaarExtensions(ctx.toolId, inputSchema);
      const bazaarExt = bazaarExtensions[bazaarMod.BAZAAR.key] as
        { info: unknown; schema: unknown } | undefined;
      if (bazaarExt) {
        const validation = bazaarValidateDiscoveryExtension(bazaarExt);
        if (!validation.valid) {
          logger.warn(
            { requestId: ctx.requestId, toolId: ctx.toolId, errors: validation.errors },
            'x402 settle: Bazaar discovery extension failed local validation',
          );
        }
      }
    }

    let result: Awaited<ReturnType<typeof server.settlePayment>>;
    try {
      const attempt = (): ReturnType<typeof server.settlePayment> =>
        server.settlePayment(payload as never, requirements as never, bazaarExtensions as never);
      const t0 = Date.now();
      result = await attempt();
      // T-0658 (REFUND-WALLET-1026 ruling-3): settle-time signature verdict after a passed verify
      // is an RPC failure; one retry inside the validBefore window, same payload.
      const r0 = result as unknown as Record<string, unknown>;
      if (
        !result.success &&
        settleOutcomeIsUnknown(r0.errorReason ?? r0.error, result.errorMessage, {
          validBeforeSec: Number(auth?.validBefore),
          nowSec: Math.floor(Date.now() / 1000),
          elapsedMs: Date.now() - t0,
          transaction: settleTxHash(result),
        }) === 'retry'
      ) {
        x402SettleUnknownTotal.inc({ kind: 'verify_rpc_retry' });
        await new Promise((res) => setTimeout(res, 2000));
        result = await attempt();
      }
    } catch (e) {
      if (!isFacilitatorTimeout(e)) throw e;
      logger.warn(
        { requestId: ctx.requestId, error: (e as Error).message },
        'x402 settle: facilitator timed out — outcome unknown, chain reconcile decides',
      );
      x402SettleUnknownTotal.inc({ kind: 'timeout' });
      await recordSettlePending(ctx, { nonce: auth?.nonce, validBefore: auth?.validBefore });
      return;
    }

    if (isSettlementPending(result)) {
      logger.warn(
        { requestId: ctx.requestId, txHash: settleTxHash(result) },
        'x402 settle: settlement_pending — broadcast, receipt not seen; chain reconcile decides',
      );
      x402SettleUnknownTotal.inc({ kind: 'settlement_pending' });
      await recordSettlePending(ctx, {
        txHash: settleTxHash(result),
        nonce: auth?.nonce,
        validBefore: auth?.validBefore,
      });
      return;
    }

    ctx.x402SettleSucceeded = result.success;

    if (result.success) {
      ctx.x402SettleTxHash = settleTxHash(result);
      logger.info(
        { requestId: ctx.requestId, payer: ctx.x402Payer },
        'x402 settle: payment settled successfully',
      );
    } else {
      // T-0177: `result.errorMessage` alone was frequently undefined — the
      // facilitator's actual diagnostic lives in `errorReason` (SettleError
      // shape, @x402/core/dist/cjs/http/index.js) which we were dropping,
      // recording every real-money settle failure as reason "unknown" and
      // making the revenue-leak alert (F1/C-7) undiagnosable.
      const resultAny = result as unknown as Record<string, unknown>;
      const errorReason = resultAny.errorReason ?? resultAny.error;
      const txHash = settleTxHash(result);
      const verdict = settleOutcomeIsUnknown(errorReason, result.errorMessage, {
        transaction: txHash,
      });
      const sigRpc = isSigRpcReason(errorReason);
      logger.warn(
        {
          requestId: ctx.requestId,
          payer: ctx.x402Payer,
          errorMessage: result.errorMessage,
          errorReason,
          rawResult: resultAny,
        },
        'x402 settle: settlement returned failure',
      );
      if (verdict === 'pending' || sigRpc) {
        // Signature after a passed verify = RPC verdict (retry already spent or guard failed).
        logger.warn(
          { requestId: ctx.requestId, errorReason },
          sigRpc
            ? 'x402 settle: signature verdict after passed verify = RPC failure, chain reconcile decides'
            : `x402 settle: outcome unknown (${String(errorReason)}), chain reconcile decides`,
        );
        x402SettleUnknownTotal.inc({
          kind: sigRpc
            ? 'verify_rpc_pending'
            : isThrownBeforeHash(errorReason, txHash)
              ? 'thrown_no_hash'
              : 'thrown_unknown',
        });
        await recordSettlePending(ctx, { nonce: auth?.nonce, validBefore: auth?.validBefore });
        return;
      }
      await recordSettleFailure(
        ctx,
        `settle_returned_failure: ${String(errorReason ?? result.errorMessage ?? 'unknown')}`,
      );
    }
  } catch (error) {
    logger.warn(
      { requestId: ctx.requestId, error: (error as Error).message },
      'x402 settle: settlement call failed (best-effort)',
    );
    if (settleOutcomeIsUnknown('settle_threw', (error as Error).message) === 'pending') {
      logger.warn(
        { requestId: ctx.requestId },
        'x402 settle: outcome unknown (settle_threw transport error), chain reconcile decides',
      );
      x402SettleUnknownTotal.inc({ kind: 'timeout' });
      await recordSettlePending(ctx, { nonce: authz?.nonce, validBefore: authz?.validBefore });
      return;
    }
    ctx.x402SettleSucceeded = false;
    await recordSettleFailure(ctx, `settle_threw: ${(error as Error).message}`);
  }
}
