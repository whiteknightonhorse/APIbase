import { zod3Issues } from '../utils/zod3-errors';
import { Router, type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { registerAgent, autoRegisterAnonymous } from '../services/agent.service';
import { AppError, ErrorCode } from '../types/errors';
import { logger } from '../config/logger';
import { X_AGENT_NAME } from '../config/http-headers';

/**
 * Agent registration routes (§9.3).
 *
 * POST /api/v1/agents/register — explicit registration (KYA Basic)
 * POST /api/v1/agents/auto    — implicit auto-registration (KYA Anonymous)
 */
export const agentsRouter = Router();

// ---------------------------------------------------------------------------
// Per-address limiter (T-1142): one instance, so one bucket for both routes.
// ---------------------------------------------------------------------------

export const AGENT_REGISTRATION_LIMIT_PER_HOUR = 30;

const registrationLimiter = rateLimit({
  windowMs: 3_600_000,
  limit: AGENT_REGISTRATION_LIMIT_PER_HOUR,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  passOnStoreError: true,
  handler: (req, _res, next) => {
    const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
    const retryAfter = resetTime
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : 3600;
    next(
      new AppError(
        ErrorCode.RATE_LIMIT_EXCEEDED,
        'Too many registrations from this address. Try again later.',
        retryAfter,
      ),
    );
  },
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

const registerSchema = z
  .object({
    agent_name: z.string().min(1).max(128),
    agent_version: z.string().min(1).max(64),
    public_key: z.string().max(512).optional(),
  })
  .strip();

// ---------------------------------------------------------------------------
// POST /api/v1/agents/register — Explicit registration (§9.3)
// ---------------------------------------------------------------------------

agentsRouter.post(
  '/api/v1/agents/register',
  registrationLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = registerSchema.safeParse(req.body);

      if (!parsed.success) {
        const issues = zod3Issues(parsed.error.issues, registerSchema, req.body)
          .slice(0, 10)
          .map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          }));

        throw new AppError(
          ErrorCode.BAD_REQUEST,
          `Invalid registration body: ${issues.map((i) => i.message).join(', ')}`,
        );
      }

      const result = await registerAgent({
        agentName: parsed.data.agent_name,
        agentVersion: parsed.data.agent_version,
        publicKey: parsed.data.public_key,
      });

      logger.info(
        { agentId: result.agent_id, requestId: req.requestId },
        'Agent registration successful',
      );

      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/v1/agents/auto — Implicit auto-registration (§9.3, §12.84)
// ---------------------------------------------------------------------------

agentsRouter.post(
  '/api/v1/agents/auto',
  registrationLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      const userAgent =
        (req.headers[X_AGENT_NAME] as string) ?? req.headers['user-agent'] ?? 'unknown';

      const result = await autoRegisterAnonymous(ip, userAgent);

      if (!result.api_key) {
        // Existing anonymous agent — return agent_id only
        res.status(200).json({
          agent_id: result.agent_id,
          tier: result.tier,
          message: 'Anonymous agent already exists for this fingerprint',
        });
        return;
      }

      res.status(201).json({
        agent_id: result.agent_id,
        api_key: result.api_key,
        tier: result.tier,
      });
    } catch (err) {
      next(err);
    }
  },
);
