import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../config/logger';
import { PAID_TRAFFIC_KEY, PAID_TRAFFIC_SCHEMA } from '../jobs/paid-traffic-public.job';

/**
 * GET /policy/paid-traffic.json (MARKET-SIGNALS-APIBASE-1226 ruling-2): the object the worker job
 * stored. No ledger read in the request path; without a stored object the answer is 503 and no number.
 */
const paidTrafficLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate limited' },
});

async function readFromRedis(): Promise<string | null> {
  const { ensureRedisConnected } = await import('../services/redis.service');
  const r = await ensureRedisConnected();
  return r.get(PAID_TRAFFIC_KEY);
}

export function createPaidTrafficRouter(
  read: () => Promise<string | null> = readFromRedis,
): Router {
  const router = Router();

  router.get(
    '/policy/paid-traffic.json',
    paidTrafficLimiter,
    async (_req: Request, res: Response): Promise<void> => {
      try {
        const raw = await read();
        if (raw !== null) {
          const stored = JSON.parse(raw) as { schema?: unknown } | null;
          if (stored?.schema === PAID_TRAFFIC_SCHEMA) {
            res.set('Cache-Control', 'public, max-age=300').type('application/json').send(raw);
            return;
          }
        }
      } catch (err) {
        logger.error({ err }, 'paid-traffic: stored figures unreadable');
      }
      res.status(503).set({ 'Cache-Control': 'no-store', 'Retry-After': '3600' }).json({
        schema: PAID_TRAFFIC_SCHEMA,
        status: 'unavailable',
        error: 'figures_unavailable',
        message: 'The figures could not be computed. No number is published until a run succeeds.',
      });
    },
  );

  return router;
}
