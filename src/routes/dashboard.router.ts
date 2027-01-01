import { Router, type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { getDashboardData } from '../services/dashboard.service';

/**
 * Dashboard API route.
 *
 * GET /api/v1/dashboard — public provider status dashboard data.
 * No auth required. The answer may be up to 900 s old while a new one is built (see
 * dashboard.service.ts); `Age` and `Cache-Control` say how old. 60 requests a minute per address.
 */
const dashboardLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store').status(429).json({
      error: 'rate_limited',
      error_description: 'Too many requests — rate limit exceeded',
    });
  },
});

export const dashboardRouter = Router();

dashboardRouter.get(
  '/api/v1/dashboard',
  dashboardLimiter,
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await getDashboardData();
      const ageS = Math.max(0, Math.floor((Date.now() - Date.parse(data.generated_at)) / 1000));
      res.setHeader('Age', String(ageS));
      res.setHeader('Cache-Control', `public, max-age=${Math.max(0, 60 - ageS)}`);
      res.status(200).json(data);
    } catch (err) {
      next(err);
    }
  },
);
