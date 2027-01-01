import { Router, type Request, type Response, type NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { createPipelineContext } from '../pipeline/types';
import { watchClientDisconnect } from '../pipeline/client-disconnect';
import { runPipeline } from '../pipeline/pipeline';
import { logger } from '../config/logger';
import { buildPaymentRequiredResponse } from '../middleware/x402.middleware';
import { buildMppChallengeHeader } from '../middleware/mpp.middleware';
import {
  planReceipt,
  writeReceiptSafe,
  receiptUrl,
  x402SettleStatus,
} from '../services/public-receipt.service';
import { getX402Config } from '../config/x402.config';
import { NO_RECEIPT, recordDedupAfterCharge } from '../services/cache.service';
import { finalizePipelineIdempotency } from '../services/idempotency.service';
import {
  X_REQUEST_ID,
  X_IDEMPOTENCY_KEY,
  X_PAYMENT,
  X_API_KEY,
  X_CACHE,
  X_APIBASE_RECEIPT,
  X_APIBASE_RETRIEVE,
  X_APIBASE_CHARGED,
  X_APIBASE_IDEMPOTENT_REPLAY,
  X_APIBASE_SETTLE,
  resolveX402PaymentHeader,
} from '../config/http-headers';
import { PROBE_LIMIT_PER_MIN } from '../shop/routes/address-limiter';

/**
 * REST tool execution endpoint (thin wrapper around 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline).
 *
 * POST /api/v1/tools/:toolId/call
 *
 * Same pipeline as MCP — auth, escrow, provider call, ledger, response.
 * Agents authenticate via Bearer token in Authorization header.
 */
export const executeRouter = Router();

// A key lookup happens in the pipeline, so one address gets PROBE_LIMIT_PER_MIN invalid-key (401)
// answers a minute. Only 401 counts (every x402 call starts with a 402). A settled MPP payment is
// never refused; an x402 header is not proof of payment before ESCROW, and a refused x402 call is
// not settled.
const invalidKeyLimiter = rateLimit({
  windowMs: 60_000,
  limit: PROBE_LIMIT_PER_MIN,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  passOnStoreError: true,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  skip: (req) => req.mppPayment?.verified === true,
  handler: (req, res) => {
    const resetTime = (req as { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
    const retryAfter = resetTime
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : 60;
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({
      error: 'rate_limited',
      error_code: 'RATE_LIMITED',
      message: 'Too many requests with an invalid API key from this address. Try again later.',
      request_id: (req.headers[X_REQUEST_ID] as string) || randomUUID(),
      suggested_action: 'retry_after_delay',
      documentation_url: 'https://apibase.pro/frameworks#rest',
      retry_after: retryAfter,
    });
  },
});

executeRouter.post(
  '/api/v1/tools/:toolId/call',
  invalidKeyLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    const requestId = (req.headers[X_REQUEST_ID] as string) || randomUUID();
    const toolId = req.params.toolId as string;

    logger.info({ request_id: requestId, tool_id: toolId }, 'REST execute request');

    try {
      const ctx = createPipelineContext(requestId, 'POST', req.path, req.body, {
        authorization: req.headers.authorization,
        'content-type': req.headers['content-type'],
        [X_REQUEST_ID]: requestId,
        [X_IDEMPOTENCY_KEY]: req.headers[X_IDEMPOTENCY_KEY] as string | undefined,
        [X_PAYMENT]: resolveX402PaymentHeader(req.headers),
        [X_API_KEY]: req.headers[X_API_KEY] as string | undefined,
      });
      ctx.toolId = toolId;
      ctx.clientIp = req.ip;
      watchClientDisconnect(res, ctx);

      if (req.x402Payment?.verified) {
        ctx.x402Paid = true;
        ctx.x402Payer = req.x402Payment.payer;
        ctx.x402PaymentHeader = resolveX402PaymentHeader(req.headers) ?? '';
      }

      if (req.mppPayment?.verified) {
        ctx.mppPaid = true;
        ctx.mppPayer = req.mppPayment.payer;
        ctx.mppMethod = req.mppPayment.method;
        ctx.mppPaymentHeader = req.mppPayment.header;
        ctx.mppAmount = req.mppPayment.amount;
        // Needed by escrow-finalize's refund-owed record (F1/C-5 follow-up) —
        // without the original tx hash a human resolving the refund has to
        // re-derive it from logs before they can act.
        ctx.mppTxHash = req.mppPayment.txHash;
        ctx.mppAsset = req.mppPayment.asset;
      }

      req.pipelineStarted = true;
      const result = await runPipeline(ctx);

      if (result.ok) {
        // X-Cache diagnostic (2026-06-29): lets the protocol-tester tell a legit cache-hit
        // replay (HIT, billed against the signed payment) from a real bypass (MISS).
        res.setHeader(X_CACHE, result.value.cacheHit ? 'HIT' : 'MISS');
        const successStatus = result.value.responseStatus || 200;
        await finalizePipelineIdempotency(
          result.value,
          'SUCCESS',
          successStatus,
          JSON.stringify(result.value.responseBody),
        );
        // A-GA-01: public receipt for a billed on-chain call. Planned (id + canonical body) from the
        // finished context, announced in a header, written only after the response was sent.
        // planReceipt never throws and never alters the body; a failed write is only logged.
        const receipt = await planReceipt(
          result.value,
          JSON.stringify(result.value.responseBody) ?? '',
        );
        if (receipt) {
          res.setHeader(X_APIBASE_RECEIPT, receipt.url);
          res.setHeader(X_APIBASE_RETRIEVE, receipt.retrieveUrl);
        }
        // T-0596 REST parity with MCP `_meta`: settle is awaited before this point. Settled ->
        // PAYMENT-RESPONSE (x402 v2 settle response); pending / failed -> X-APIbase-Settle (a pending
        // one also carries the receipt URL in X-APIbase-Receipt; the route resolves the final state).
        const settleStatus = x402SettleStatus(result.value);
        if (settleStatus === 'settled') {
          res.setHeader(
            'PAYMENT-RESPONSE',
            encodePaymentResponseHeader({
              success: true,
              transaction: result.value.x402SettleTxHash ?? '',
              network: getX402Config().network,
              payer: result.value.x402Payer ?? '',
            } as never),
          );
        } else if (settleStatus) {
          res.setHeader(X_APIBASE_SETTLE, settleStatus);
        }
        // T-0526: dedup hit -> answered, not charged, original receipt. A charged call opens the window.
        if (result.value.dedupHit) {
          res.setHeader(X_APIBASE_CHARGED, 'false');
          if (result.value.dedupHit.receiptId !== NO_RECEIPT) {
            res.setHeader(X_APIBASE_RECEIPT, receiptUrl(result.value.dedupHit.receiptId));
          }
        } else {
          await recordDedupAfterCharge(result.value, receipt?.receiptId);
        }
        res.status(successStatus).json(result.value.responseBody);
        void writeReceiptSafe(receipt);
        return;
      }

      const status = result.error.code || 500;

      // T-1238: a repeat of a finished keyed call returns the stored first answer as it was. The
      // record belongs to the first call, so nothing is finalized, settled or recorded here.
      if (result.error.error === 'idempotency_hit') {
        res.setHeader(X_APIBASE_IDEMPOTENT_REPLAY, 'true');
        if (status >= 200 && status < 300) res.setHeader(X_APIBASE_CHARGED, 'false');
        res.status(status).type('application/json').send(result.error.message);
        return;
      }

      if (status === 402) {
        const priceUsd = (result.error.extra?.price_usd as number) ?? 0;
        const priceVersion = (result.error.extra?.price_version as number) ?? 1;
        const body = buildPaymentRequiredResponse(
          toolId,
          priceUsd,
          priceVersion,
          requestId,
          req.get('host') ?? '',
        );

        // T-0187B1 (taskloop 0187 ruling-1, §1/§3): real 402s only ever carried the
        // v2 body — no PAYMENT-REQUIRED header — so the standard x402 client
        // (@x402/fetch) can't parse this response at all. Same encoder as the
        // T-0187A entry marker, so both surfaces stay byte-for-byte consistent.
        res.setHeader(
          'PAYMENT-REQUIRED',
          encodePaymentRequiredHeader(body as unknown as PaymentRequired),
        );

        // Dual-rail: add MPP WWW-Authenticate header alongside x402 body
        const mppHeader = await buildMppChallengeHeader(
          toolId,
          priceUsd,
          `https://${req.get('host')}${req.originalUrl}`,
        );
        if (mppHeader) {
          res.setHeader('WWW-Authenticate', mppHeader);
        }

        await finalizePipelineIdempotency(ctx, 'FAILED', 402, JSON.stringify(body));
        res.status(402).json(body);
        return;
      }

      const suggestedActions: Record<number, string> = {
        400: 'fix_request',
        401: 'fix_request',
        403: 'fix_request',
        404: 'use_different_tool',
        422: 'fix_request',
        429: 'retry_after_delay',
        500: 'contact_support',
        502: 'retry_after_delay',
        503: 'retry_after_delay',
      };
      const errorBody = {
        error: result.error.error,
        error_code: (result.error.error || '').toUpperCase(),
        message: result.error.message,
        request_id: requestId,
        suggested_action: suggestedActions[status] ?? 'contact_support',
        documentation_url: 'https://apibase.pro/frameworks#rest',
        ...(result.error.retryAfter ? { retry_after: result.error.retryAfter } : {}),
        ...(result.error.extra ?? {}),
      };
      await finalizePipelineIdempotency(ctx, 'FAILED', status, JSON.stringify(errorBody));
      res.status(status).json(errorBody);
    } catch (err) {
      next(err);
    }
  },
);
