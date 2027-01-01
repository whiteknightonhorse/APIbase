import { Router, type Request, type Response, type NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { runBatch } from '../services/batch.service';
import { logger } from '../config/logger';
import type { BatchCallInput } from '../adapters/platform/types';
import { X_REQUEST_ID, X_API_KEY } from '../config/http-headers';

/**
 * Batch execution REST endpoint (F1: Batch API).
 *
 * POST /api/v1/tools/call_batch
 *
 * Accepts array of tool calls, fans out to full 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline per call.
 * Agent authenticates via Bearer token — forwarded to each sub-call's AUTH stage.
 * Each sub-call creates its own escrow and ledger row.
 *
 * Max 20 calls per batch, max 10 concurrent.
 */
export const batchRouter = Router();

// 30 requests per address per minute, every status counted: sub-call failures answer 200, and each
// sub-call runs AUTH. In-process store; a store error passes the request through.
const batchLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  passOnStoreError: true,
  handler: (req, res) => {
    const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
    const retryAfter = resetTime
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : 60;
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({
      error: 'rate_limited',
      message: 'Too many batch requests from this address. Try again later.',
      request_id: (req.headers[X_REQUEST_ID] as string) || randomUUID(),
      retry_after: retryAfter,
    });
  },
});

batchRouter.post(
  '/api/v1/tools/call_batch',
  batchLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    const requestId = (req.headers[X_REQUEST_ID] as string) || randomUUID();

    try {
      const { calls, max_parallel } = req.body as {
        calls?: BatchCallInput[];
        max_parallel?: number;
      };

      if (!calls || !Array.isArray(calls) || calls.length === 0) {
        res.status(400).json({
          error: 'validation_error',
          message: 'calls array is required and must not be empty',
          request_id: requestId,
        });
        return;
      }

      if (calls.length > 20) {
        res.status(400).json({
          error: 'validation_error',
          message: 'Maximum 20 calls per batch',
          request_id: requestId,
        });
        return;
      }

      // Validate each call has tool_id and params
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        if (!call.tool_id || typeof call.tool_id !== 'string') {
          res.status(400).json({
            error: 'validation_error',
            message: `calls[${i}].tool_id is required`,
            request_id: requestId,
          });
          return;
        }
        if (call.params === undefined || call.params === null) {
          calls[i].params = {};
        }
      }

      // Auth is forwarded to sub-pipelines — each runs full AUTH stage
      const authHeader = req.headers.authorization as string | undefined;
      const apiKeyHeader = req.headers[X_API_KEY] as string | undefined;

      if (!authHeader && !apiKeyHeader) {
        res.status(401).json({
          error: 'unauthorized',
          message: 'Authorization header or X-API-Key required for batch API',
          request_id: requestId,
        });
        return;
      }

      const maxParallel = Math.min(Math.max(Number(max_parallel) || 10, 1), 10);

      logger.info(
        {
          request_id: requestId,
          call_count: calls.length,
          max_parallel: maxParallel,
        },
        'Batch REST request received',
      );

      const result = await runBatch({
        authHeader: authHeader || (apiKeyHeader ? `Bearer ${apiKeyHeader}` : undefined),
        parentRequestId: requestId,
        calls,
        maxParallel,
      });

      res.status(200).json({
        ...result,
        request_id: requestId,
      });
    } catch (err) {
      next(err);
    }
  },
);
