import express from 'express';
import { X_POWERED_BY } from '../config/http-headers';
import { requestIdMiddleware } from '../middleware/request-id.middleware';
import { metricsMiddleware } from '../middleware/metrics.middleware';
import { contentTypeMiddleware } from '../middleware/content-type.middleware';
import { errorHandlerMiddleware } from '../middleware/error-handler.middleware';
import { healthRouter } from '../routes/health.router';
import { metricsRouter } from '../routes/metrics.router';
import { toolsRouter } from '../routes/tools.router';
import { agentsRouter } from '../routes/agents.router';
import { AppError, ErrorCode } from '../types/errors';
import { createMcpRouter } from '../mcp/server';
import { no402CacheMiddleware } from '../middleware/no-store-402.middleware';
import { x402Middleware } from '../middleware/x402.middleware';
import { mppMiddleware } from '../middleware/mpp.middleware';
import { apibaseCallRewriteMiddleware } from '../mcp/apibase-call';
import { x402Router } from '../routes/x402.router';
import { onboardRouter } from '../routes/onboard.router';
import { contactRouter } from '../routes/contact.router';
import { appealsRouter } from '../routes/appeals.router';
import { createMerchantRouter } from '../shop/routes/merchant.router';
import { createPartnerRouter } from '../shop/routes/partner.router';
import { createOrderRouter } from '../shop/routes/order.router';
import { createLegalRouter } from '../shop/routes/legal.router';
import { createPaidTrafficRouter } from '../routes/paid-traffic.router';
import { createIntegratorRouter } from '../shop/routes/integrator.router';
import { createOwnerRouter } from '../shop/routes/owner.router';
import { createStorefrontRouter } from '../shop/routes/storefront.router';
import { createStreamRouter } from '../shop/routes/stream.router';
import { createCheckRouter } from '../shop/routes/check.router';
import { createModerationInternalRouter } from '../shop/routes/moderation-internal.router';
import { executeRouter } from '../routes/execute.router';
import { createReceiptRouter } from '../routes/receipt.router';
import { createDisputePageRouter } from '../routes/dispute-page.router';
import { batchRouter } from '../routes/batch.router';
import { dashboardRouter } from '../routes/dashboard.router';
import { incidentsRouter } from '../routes/incidents.router';
import { fleetSeaRouter } from '../routes/fleet-sea.router';
import { oauthRouter } from '../routes/oauth.router';
import { deviceConnectRouter } from '../routes/device-connect.router';
import { apiEntryRouter } from '../routes/api-entry.router';

/**
 * Express application configuration (§6.1, §12.243).
 *
 * Middleware order:
 *   1. X-Request-ID generation/propagation
 *   2. Metrics instrumentation (§12.197)
 *   3. Operational routes (health, metrics — exempt from content-type enforcement)
 *   4. JSON body parser
 *   5. Content-Type enforcement (JSON-only)
 *   6. API routes
 *   7. 404 catch-all
 *   8. Error handler (must be last)
 */
export function createApp(): express.Express {
  const app = express();

  // Disable X-Powered-By header (security)
  app.disable(X_POWERED_BY);

  // Trust proxy (behind nginx)
  app.set('trust proxy', 1);

  // --- Pre-route middleware ---
  app.use(requestIdMiddleware);
  app.use(no402CacheMiddleware);
  app.use(metricsMiddleware);

  // --- Operational routes (exempt from content-type enforcement) ---
  app.use(healthRouter);
  app.use(metricsRouter);
  app.use(x402Router);
  app.use(dashboardRouter);
  app.use(incidentsRouter);
  app.use(fleetSeaRouter);

  // --- x402/MPP entry-point marker (T-0187A) — GET /api, GET /api/v1. Must run
  // before x402Middleware/mppMiddleware below: those verify a real tool-call
  // payment and would swallow an anonymous probe's X-PAYMENT/Payment-Signature
  // header instead of this router's honest "not a payable resource" 400.
  app.use(apiEntryRouter);

  // --- Public immutable call receipts: GET /r/<id>.json (A-GA-01, own rate limit) ---
  // A-GD-02: /dispute/ and the /r/<id> page; bare ids only, `.json` falls through to the receipt router.
  app.use(createDisputePageRouter());
  app.use(createReceiptRouter());

  // --- Public legal documents (GET only, own rate limit) ---
  app.use(createLegalRouter());

  // --- Public paid-call counts: GET /policy/paid-traffic.json (own rate limit) ---
  app.use(createPaidTrafficRouter());

  // --- Public merchant storefront pages: /shops, /m/:slug… (GET only, own rate limit) ---
  app.use(createOwnerRouter());
  app.use(createStorefrontRouter());
  // --- Public connection check: /integrator/check/:slug (statuses and codes only) ---
  app.use(createCheckRouter());
  // --- Public integrator pages: /integrator, /integrator/{agent-guide,buyers,wallet,connect,…} ---
  app.use(createIntegratorRouter());

  // --- Body parsing ---
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  // --- T-0838: apibase.call -> the direct tools/call of its target, in the raw JSON-RPC body of
  // POST /mcp and /messages. First reader of the parsed body: everything below (x402/MPP
  // middleware, session funnel, alias resolver, SDK dispatch) sees only the direct call.
  app.use(apibaseCallRewriteMiddleware);

  // --- Streams (INT-40): MPP session challenge/credentials of ONE route, handled by the route
  // itself, so it runs BEFORE x402Middleware/mppMiddleware (those own tool-call and quote-pay URLs).
  app.use(createStreamRouter());

  // --- OAuth 2.0 compatibility (RFC 6749 + RFC 7591) — before payment + MCP ---
  app.use(oauthRouter);

  // --- Payment verification — dual rail: x402 + MPP (before MCP + pipeline, §8.6) ---
  app.use(x402Middleware);
  app.use(mppMiddleware);

  // --- MCP endpoint (after payment middleware so req.x402Payment/mppPayment are set) ---
  app.use(createMcpRouter());

  // --- Smart Onboarding Form (§6.12, §AP-10 — before content-type enforcement) ---
  app.use(onboardRouter);
  app.use(contactRouter);

  // --- Moderation appeal page + endpoint (F2/C-3 — HTML form posts before
  // content-type enforcement, same reason as onboardRouter above) ---
  app.use(appealsRouter);

  // --- F5 device connect-webview (vendor OAuth redirect callback is a
  // plain browser GET, same "before content-type enforcement" reason as
  // onboardRouter/appealsRouter above) ---
  app.use(deviceConnectRouter);

  // --- Content-type enforcement (JSON-only for API routes) ---
  app.use(contentTypeMiddleware);

  // --- API routes ---
  app.use(agentsRouter);
  app.use(createMerchantRouter());
  app.use(createPartnerRouter());
  app.use(createModerationInternalRouter());
  app.use(createOrderRouter());
  app.use(toolsRouter);
  app.use(executeRouter);
  app.use(batchRouter);

  // --- 404 catch-all (must be after all routes) ---
  app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    next(new AppError(ErrorCode.NOT_FOUND, `Not found: ${req.method} ${req.path}`));
  });

  // --- Error handler (must be last) ---
  app.use(errorHandlerMiddleware);

  return app;
}
