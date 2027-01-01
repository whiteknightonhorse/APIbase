/**
 * MCP server factory and Express route handlers (§12.42, §6.14, §12.1).
 *
 * Dual transport:
 *   - Streamable HTTP (primary; protocol versions: NEGOTIATED_PROTOCOL_VERSIONS in list-cache.ts, from the SDK) — /mcp
 *   - SSE (deprecated, backward compat, protocol 2024-11-05) — /sse + /messages
 *
 * One McpServer + Transport per session. All tool calls route through the
 * full 14-stage (STAGE_NAMES, src/pipeline/types.ts) pipeline.
 *
 * Session management:
 *   - Max 10,000 concurrent sessions
 *   - 10-minute idle timeout with 60s sweep
 *   - Prometheus gauge: mcp_sessions_active
 */

import express from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { X_REQUEST_ID, resolveX402PaymentHeader } from '../config/http-headers';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../config/logger';
import { mcpSessionsActive, mcpSessionsByViewTotal } from '../services/metrics.service';
import { watchClientDisconnect } from '../pipeline/client-disconnect';
import { registerTools, type PaymentContext } from './tool-adapter';
import {
  endAllSessions,
  endSession,
  noteOutcome,
  noteRequest,
  payerClassOf,
} from './session-funnel';
import { withZod3ToolSchemas } from './zod3-tool-schema';
import { resolveMcpToolAlias } from './tool-alias-resolver';
import { registerPrompts } from './prompt-adapter';
import { withListCacheHints, NEGOTIATED_PROTOCOL_VERSIONS } from './list-cache';
import {
  DEFAULT_LIST_VIEW,
  INVALID_LIST_VIEW_MESSAGE,
  parseListView,
  withListView,
  type ListView,
} from './list-view';
import { withUnknownToolAnswer } from './unknown-tool';
import { registerCatalogTools } from '../shop/tools/catalog.tools';
import { registerOrderTools } from '../shop/tools/order.tools';
import { geoOf } from '../shop/geo-headers';
import type { RegisterCtx } from '../shop/merchant.service';
import { registerMerchantTools } from '../shop/tools/merchant.tools';
import { withDefinitionSha256 } from '../shop/tool-fingerprint';
import { createMerchantMcpServer, loadStorefront } from '../shop/merchant-mcp-server';
import { defaultShopDeps, type ShopDeps } from '../shop/merchant-lifecycle.service';
import {
  StorefrontError,
  mcpUrl,
  publicBase,
  restBase,
} from '../shop/storefront/storefront.service';
import { limiter, PROBE_LIMIT_PER_MIN } from '../shop/routes/address-limiter';

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/** Active sessions: sessionId → transport (both transport types) */
const sessions = new Map<string, SSEServerTransport | StreamableHTTPServerTransport>();

/** Per-session payment context ref — updated on each HTTP request, read by tool callbacks */
const sessionPaymentCtx = new Map<string, PaymentContext>();

/** Sessions opened on a merchant storefront (`/mcp/m/:slug`): sessionId → slug. A session works on its own slug only. */
const sessionSlug = new Map<string, string>();

/** Last activity timestamp per session for idle eviction */
const sessionLastActivity = new Map<string, number>();

const MAX_SESSIONS = 10_000;
const SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

// ---------------------------------------------------------------------------
// Idle sweep (60s interval)
// ---------------------------------------------------------------------------

function touchSession(sessionId: string): void {
  sessionLastActivity.set(sessionId, Date.now());
}

function removeSession(sessionId: string): void {
  sessions.delete(sessionId);
  sessionLastActivity.delete(sessionId);
  sessionPaymentCtx.delete(sessionId);
  sessionSlug.delete(sessionId);
  endSession(sessionId);
  mcpSessionsActive.set(sessions.size);
}

/** T-0795: session-bound funnel hook. Not a key of extractPaymentFromReq(), so the per-request Object.assign keeps it. */
function bindOutcome(ctx: PaymentContext, sessionId: string): void {
  ctx.onOutcome = (outcome, payer) => noteOutcome(sessionId, outcome, payerClassOf(payer));
}

const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [sid, lastActive] of sessionLastActivity) {
    if (now - lastActive > SESSION_IDLE_TIMEOUT_MS) {
      const transport = sessions.get(sid);
      if (transport) {
        transport.close?.().catch(() => {});
      }
      removeSession(sid);
      logger.info({ session_id: sid }, 'MCP session evicted (idle timeout)');
    }
  }
}, 60_000);
sweepTimer.unref();

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

/**
 * Close all MCP sessions and stop the sweep timer.
 * Called during graceful shutdown (§12.230).
 */
export async function shutdownMcpSessions(): Promise<void> {
  clearInterval(sweepTimer);
  endAllSessions();
  for (const [sid, transport] of sessions) {
    try {
      await transport.close?.();
    } catch {
      // best-effort
    }
    logger.info({ session_id: sid }, 'MCP session closed (shutdown)');
  }
  sessions.clear();
  sessionSlug.clear();
  sessionLastActivity.clear();
  mcpSessionsActive.set(0);
}

// ---------------------------------------------------------------------------
// Server config
// ---------------------------------------------------------------------------

/**
 * Package version, read at runtime rather than hardcoded (T-ZZ-03-04): `package.json`
 * is the single source of truth so `serverInfo.version` can't drift from the shipped
 * build the way the old literal '1.0.0' did.
 *
 * Read via fs, not `import`/`require('../../package.json')`: that path sits outside
 * tsconfig's `rootDir: "./src"`, which `tsc` rejects (TS6059). readFileSync + JSON.parse
 * resolves relative to __dirname, which keeps the same depth under both `dist/mcp/` (built)
 * and `src/mcp/` (tsx dev), so `../../package.json` lands on the repo root either way.
 */
const { version: PACKAGE_VERSION } = JSON.parse(
  readFileSync(join(__dirname, '../../package.json'), 'utf8'),
) as { version: string };

/**
 * Server metadata passed to McpServer constructor.
 *
 * `description` intentionally carries no tool/provider counts (T-ZZ-03-04): a hardcoded
 * count goes stale the moment onboarding adds another provider, and this string is echoed
 * verbatim into every MCP client's `initialize` response — including registry crawlers like
 * Glama, which had been showing a frozen "618/191" widget long after the live catalog moved on.
 * Live counts belong at https://apibase.pro/llms.txt, not here.
 */
const SERVER_INFO = {
  name: 'APIbase',
  version: PACKAGE_VERSION,
  title: 'APIbase — The API Hub for AI Agents',
  description:
    'Unified MCP gateway to hundreds of API providers. Pay-per-call via on-chain USDC micropayments (Base and Tempo networks) — self-hosted facilitator, PayAI fallback. Compatible side-by-side with Base MCP — pay APIbase calls directly from your Base Account in Claude, ChatGPT, or Cursor.',
  websiteUrl: 'https://apibase.pro',
  icons: [
    {
      src: 'https://apibase.pro/icon.png',
      mimeType: 'image/png',
      sizes: ['256x256'],
    },
  ],
};

/**
 * Server options with capabilities and instructions.
 *
 * ZZ-03-05 (zz-03 Q1 ruling-1, "rewrite SERVER_OPTIONS.instructions: the first instruction is to
 * call apibase.discover"): `tools/list` alone returns every active tool's full definition
 * in one shot — with the catalog at hundreds of tools, that is the "load everything into
 * context" outcome discovery exists to avoid. apibase.discover (free, ranked, filterable) is
 * now the first thing an agent is told to reach for; tools/list is the fallback for a caller
 * that already knows its tool_id.
 */
const SERVER_OPTIONS = {
  capabilities: { tools: {}, prompts: {} },
  instructions:
    'APIbase is an MCP gateway for AI agents. Authenticate with Bearer <api_key> header. ' +
    'Find a tool in three steps: apibase.categories (free, lists the categories), then ' +
    'apibase.discover with category, max_price_usd and limit (free, returns pricing, payment rails, ' +
    'live availability and quality per match), then call the one tool by name with tools/call ' +
    '(its full definition is at GET /api/v1/tools/<id>). By default tools/list holds the discovery tools ' +
    '(apibase.categories, apibase.discover, apibase.describe, apibase.call); /mcp?tools=all lists ' +
    'everything. Every tool is callable by name or through apibase.call. ' +
    'All tools are pay-per-call via x402 micropayments (USDC). ' +
    'Use prompts/list for workflow templates.',
} as const;

/** Caller address and edge geo for shop.merchant.register (UC-22). */
function clientCtxOf(req: express.Request): Partial<RegisterCtx> {
  return { ip: req.ip, user_agent: req.get('user-agent'), ...geoOf(req) };
}

/**
 * Create a fully configured McpServer instance with all tools and prompts registered.
 * Payment context ref is a mutable object updated per-request in the POST handler,
 * so tool callbacks always see the payment state from the current HTTP request.
 * `view` (T-0837) filters tools/list only; every tool stays registered and callable by name.
 */
export function createMcpServer(
  apiKey: string,
  requestId: string,
  paymentCtxRef: PaymentContext,
  sessionId?: string,
  clientCtx?: Partial<RegisterCtx>,
  view: ListView = DEFAULT_LIST_VIEW,
): McpServer {
  const mcpServer = new McpServer(SERVER_INFO, SERVER_OPTIONS);
  registerTools(mcpServer, apiKey, requestId, paymentCtxRef);
  const shopServer = withDefinitionSha256(mcpServer);
  registerMerchantTools(shopServer, apiKey, requestId, undefined, clientCtx);
  registerCatalogTools(shopServer, apiKey, requestId);
  registerOrderTools(shopServer, apiKey, requestId, undefined, paymentCtxRef, sessionId);
  registerPrompts(mcpServer);
  // The view filter runs first, so no schema is rendered or mirrored for a tool it drops.
  return withListCacheHints(
    withZod3ToolSchemas(
      withListView(
        withUnknownToolAnswer(mcpServer, requestId, {
          // Read at call time: the session's payment context changes per request.
          get payer() {
            return paymentCtxRef.x402Payer ?? paymentCtxRef.mppPayer;
          },
          ip: clientCtx?.ip ?? paymentCtxRef.clientIp,
        }),
        view,
      ),
    ),
  );
}

/**
 * T-0837: the tools/list view named by the `tools` query parameter, or the JSON-RPC -32602 answer
 * already sent (then null). Read only when a session is opened; the view is fixed for the session.
 */
function listViewOr400(req: express.Request, res: express.Response): ListView | null {
  const view = parseListView(req.query.tools);
  if (view) return view;
  const body: unknown = req.body;
  const id =
    body && typeof body === 'object' && !Array.isArray(body)
      ? ((body as Record<string, unknown>).id ?? null)
      : null;
  res.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32602, message: INVALID_LIST_VIEW_MESSAGE },
    id: typeof id === 'string' || typeof id === 'number' ? id : null,
  });
  return null;
}

/**
 * Extract payment state from an Express request (populated by x402/MPP middleware).
 */
function extractPaymentFromReq(req: express.Request): PaymentContext {
  req.pipelineStarted = true; // T-0790: the MCP handler builds the pipeline context from here
  const x402 = (req as unknown as Record<string, unknown>).x402Payment as
    { verified?: boolean; payer?: string } | undefined;
  const mpp = (req as unknown as Record<string, unknown>).mppPayment as
    | {
        verified?: boolean;
        payer?: string;
        method?: string;
        txHash?: string;
        amount?: string;
        asset?: string;
        header?: string;
      }
    | undefined;
  return {
    clientIp: req.ip,
    x402Paid: !!x402?.verified,
    x402Payer: x402?.payer ?? null,
    x402PaymentHeader: resolveX402PaymentHeader(req.headers) ?? null,
    mppPaid: !!mpp?.verified,
    mppPayer: mpp?.payer ?? null,
    mppMethod: mpp?.method ?? null,
    mppPaymentHeader: mpp?.header ?? null,
    mppAmount: mpp?.amount ?? null,
    mppTxHash: mpp?.txHash ?? null,
    mppAsset: mpp?.asset ?? null,
    watchClient: (ctx) => watchClientDisconnect(req.res as express.Response, ctx),
    host: req.get('host') ?? null,
  };
}

/**
 * Extract Bearer API key from Authorization header.
 */
function extractApiKey(req: express.Request): string | null {
  // Standard: Authorization: Bearer <key>
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }
  // Smithery gateway forwards key as apiKey header
  const smitheryKey = req.headers['apikey'] as string | undefined;
  if (smitheryKey) {
    return smitheryKey;
  }
  // Smithery scanner passes key as query parameter (CWE-598: query strings may be logged)
  // Required for Smithery compatibility — prefer header auth when possible
  const queryKey = req.query.apiKey as string | undefined; // nosemgrep: sensitive-data-in-get
  if (queryKey) {
    logger.warn(
      { path: req.path },
      'API key received via query parameter — prefer Authorization header',
    );
    return queryKey;
  }
  return null;
}

/**
 * Open a new Streamable HTTP session for an `initialize` request and hand the request to it.
 * Shared by `/mcp` (slug undefined, the full server) and `/mcp/m/:slug` (one merchant storefront).
 */
async function openStreamableSession(
  req: express.Request,
  res: express.Response,
  slug: string | undefined,
  build: (apiKey: string, requestId: string, ctx: PaymentContext, sessionId: string) => McpServer,
  view?: ListView,
): Promise<void> {
  // Session cap check
  if (sessions.size >= MAX_SESSIONS) {
    res.status(503).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many active sessions' },
      id: null,
    });
    return;
  }

  // No hard-401 here: an absent/invalid key is not actually checked against
  // anything at this point — it is only captured to be replayed as an
  // `authorization` header on each tool call (tool-adapter.ts), where the
  // pipeline's AUTH stage validates it and returns a normal JSON-RPC tool
  // error for a bad key (see e.g. "Invalid API key format"). Rejecting the
  // handshake itself here breaks unauthenticated discovery (tools/list,
  // prompts/list), which this server's own `instructions`
  // field advertises as free — and it makes mcp-proxy (used by Glama's
  // health check, among others) fail before it ever opens its listening
  // port, since mcp-proxy performs this same initialize handshake against
  // the spawned server before serving any client. A tool call needs a key or a
  // payment; anonymous discovery is GET /api/v1/discover.
  const apiKey = extractApiKey(req) ?? '';

  const requestId = (req.headers[X_REQUEST_ID] as string) || randomUUID();

  // Create mutable payment context ref — updated per-request, read by tool callbacks
  const paymentCtxRef: PaymentContext = extractPaymentFromReq(req);

  // Fixed before the server is built: an anonymous buyer's identity is `session:<sid>`.
  const sessionId = randomUUID();
  bindOutcome(paymentCtxRef, sessionId);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => sessionId,
    onsessioninitialized: (sid: string) => {
      noteRequest(sid, slug ? 'storefront' : 'mcp', req.body);
      if (view) mcpSessionsByViewTotal.inc({ view });
      sessions.set(sid, transport);
      if (slug) sessionSlug.set(sid, slug);
      sessionPaymentCtx.set(sid, paymentCtxRef);
      touchSession(sid);
      mcpSessionsActive.set(sessions.size);
      logger.info(
        { request_id: requestId, session_id: sid },
        slug ? 'MCP storefront session created' : 'MCP Streamable HTTP session created',
      );
    },
    onsessionclosed: (sid: string) => {
      removeSession(sid);
      logger.info({ request_id: requestId, session_id: sid }, 'MCP Streamable HTTP session closed');
    },
  });

  transport.onerror = (error: Error) => {
    logger.error({ request_id: requestId, err: error }, 'MCP Streamable HTTP transport error');
  };

  const mcpServer = build(apiKey, requestId, paymentCtxRef, sessionId);
  await mcpServer.connect(transport);

  await transport.handleRequest(req, res, req.body);
}

/**
 * Create Express router for MCP endpoints.
 *
 * Streamable HTTP (primary):
 *   POST   /mcp — JSON-RPC messages (initialize creates session)
 *   GET    /mcp — SSE subscription for server-initiated notifications
 *            GET /mcp without a session and without Accept text/event-stream -> 200 server card (health checkers); with text/event-stream -> 400 (session required)
 *   DELETE /mcp — close session
 *
 * SSE (deprecated, backward compat):
 *   GET  /sse      — SSE stream
 *   POST /messages — JSON-RPC messages
 */
export function createMcpRouter(opts: { shopDeps?: ShopDeps } = {}): express.Router {
  const router = express.Router();

  // =========================================================================
  // Streamable HTTP transport — /mcp (primary; protocol versions from the SDK, see list-cache.ts)
  // =========================================================================

  // --- POST /mcp: JSON-RPC messages ---
  router.post('/mcp', async (req: express.Request, res: express.Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      // Existing session: route to stored transport
      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport || !(transport instanceof StreamableHTTPServerTransport)) {
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Session not found' },
            id: null,
          });
          return;
        }
        touchSession(sessionId);
        noteRequest(sessionId, 'mcp', req.body);
        // Update payment context from current HTTP request headers (per-call)
        const payCtx = sessionPaymentCtx.get(sessionId);
        if (payCtx) {
          const fresh = extractPaymentFromReq(req);
          Object.assign(payCtx, fresh);
        }
        // Alias resolver (T-0182): rewrite a tools/call body in place before the
        // SDK sees it, so legacy names dispatch to the same registered mcpName.
        resolveMcpToolAlias(req.body, (req.headers[X_REQUEST_ID] as string) || sessionId);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      // New session: must be an initialize request
      if (!isInitializeRequest(req.body)) {
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32600,
            message: 'Bad Request: first request must be an initialize request',
          },
          id: null,
        });
        return;
      }

      // T-0837: the tools/list view is fixed here, at initialize, from /mcp?tools=lean|shop|all.
      const view = listViewOr400(req, res);
      if (!view) return;
      await openStreamableSession(
        req,
        res,
        undefined,
        (apiKey, requestId, ctx, sid) =>
          createMcpServer(apiKey, requestId, ctx, sid, clientCtxOf(req), view),
        view,
      );
      return;
    } catch (error) {
      logger.error({ err: error }, 'MCP Streamable HTTP POST error');
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error', message: 'MCP request handling failed' });
      }
    }
  });

  // --- GET /mcp: SSE subscription for server-initiated notifications ---
  router.get('/mcp', async (req: express.Request, res: express.Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      // Browsers (humans following backlinks) send text/html first; MCP clients send text/event-stream.
      if (
        !sessionId &&
        req.accepts(['text/event-stream', 'application/json', 'text/html']) === 'text/html'
      ) {
        res.redirect(302, '/connect');
        return;
      }
      // No session and no text/event-stream in Accept: not an MCP request (health checkers).
      const acceptHeader: unknown = req.headers.accept;
      if (
        !sessionId &&
        !(typeof acceptHeader === 'string' && acceptHeader.includes('text/event-stream'))
      ) {
        res.status(200).set('Cache-Control', 'no-store').json({
          name: SERVER_INFO.name,
          version: SERVER_INFO.version,
          transport: 'streamable-http',
          endpoint: 'https://apibase.pro/mcp',
          protocolVersions: NEGOTIATED_PROTOCOL_VERSIONS,
          connect:
            'POST /mcp with a JSON-RPC initialize request and Accept: application/json, text/event-stream; then send Mcp-Session-Id on every request',
          manifest: 'https://apibase.pro/.well-known/mcp.json',
          registration: 'https://apibase.pro/.well-known/agent-registration.json',
        });
        return;
      }
      if (!sessionId) {
        res.status(400).json({
          error: 'bad_request',
          message: 'Missing mcp-session-id header',
        });
        return;
      }

      const transport = sessions.get(sessionId);
      if (!transport || !(transport instanceof StreamableHTTPServerTransport)) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Session not found' },
          id: null,
        });
        return;
      }

      touchSession(sessionId);
      await transport.handleRequest(req, res);
    } catch (error) {
      logger.error({ err: error }, 'MCP Streamable HTTP GET error');
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error', message: 'MCP SSE subscription failed' });
      }
    }
  });

  // --- DELETE /mcp: close session ---
  router.delete('/mcp', async (req: express.Request, res: express.Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (!sessionId) {
        res.status(400).json({
          error: 'bad_request',
          message: 'Missing mcp-session-id header',
        });
        return;
      }

      const transport = sessions.get(sessionId);
      if (!transport || !(transport instanceof StreamableHTTPServerTransport)) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Session not found' },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res);
      removeSession(sessionId);
    } catch (error) {
      logger.error({ err: error }, 'MCP Streamable HTTP DELETE error');
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error', message: 'MCP session close failed' });
      }
    }
  });

  // =========================================================================
  // Merchant storefront — /mcp/m/:slug (F-3): eight buyer tools bound to one merchant
  // =========================================================================

  const shopDeps = (): ShopDeps => opts.shopDeps ?? defaultShopDeps();

  /** Merchant of the slug, or the 404 / 410 answer already sent (then undefined). */
  const storefrontOr404 = async (req: express.Request, res: express.Response) => {
    try {
      return await loadStorefront(shopDeps().db, req.params.slug);
    } catch (err) {
      if (err instanceof StorefrontError) {
        res
          .status(err.status)
          .json(
            err.status === 410
              ? { error: 'merchant_unavailable', message: err.message }
              : { error: 'not_found', message: err.message },
          );
        return undefined;
      }
      throw err;
    }
  };

  /** The session of this slug, or the "Session not found" answer already sent. */
  const storefrontSession = (req: express.Request, res: express.Response) => {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    const transport = sid ? sessions.get(sid) : undefined;
    if (
      !sid ||
      !(transport instanceof StreamableHTTPServerTransport) ||
      sessionSlug.get(sid) !== req.params.slug
    ) {
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Session not found' },
        id: null,
      });
      return undefined;
    }
    touchSession(sid);
    return { sid, transport };
  };

  // Each unknown slug is a query on shop_merchants: one address gets PROBE_LIMIT_PER_MIN unknown or
  // closed shop answers (404/410) a minute, one bucket for the three methods. A settled MPP payment
  // is never refused.
  const unknownShopLimiter = limiter(60_000, PROBE_LIMIT_PER_MIN, {
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 404 && res.statusCode !== 410,
    skip: (req) => req.mppPayment?.verified === true,
  });

  router.post(
    '/mcp/m/:slug',
    unknownShopLimiter,
    async (req: express.Request, res: express.Response) => {
      try {
        const merchant = await storefrontOr404(req, res);
        if (!merchant) return;
        if (req.headers['mcp-session-id']) {
          const s = storefrontSession(req, res);
          if (!s) return;
          noteRequest(s.sid, 'storefront', req.body);
          const payCtx = sessionPaymentCtx.get(s.sid);
          if (payCtx) Object.assign(payCtx, extractPaymentFromReq(req));
          await s.transport.handleRequest(req, res, req.body);
          return;
        }
        if (!isInitializeRequest(req.body)) {
          res.status(400).json({
            jsonrpc: '2.0',
            error: {
              code: -32600,
              message: 'Bad Request: first request must be an initialize request',
            },
            id: null,
          });
          return;
        }
        await openStreamableSession(req, res, merchant.slug, (apiKey, requestId, ctx, sid) =>
          createMerchantMcpServer(merchant, apiKey, requestId, ctx, shopDeps(), sid),
        );
      } catch (error) {
        logger.error({ err: error }, 'MCP storefront POST error');
        if (!res.headersSent) {
          res.status(500).json({ error: 'internal_error', message: 'MCP request handling failed' });
        }
      }
    },
  );

  router.get(
    '/mcp/m/:slug',
    unknownShopLimiter,
    async (req: express.Request, res: express.Response) => {
      try {
        const merchant = await storefrontOr404(req, res);
        if (!merchant) return;
        // Same branches as GET /mcp: only a request carrying a session reaches the SSE stream.
        if (!req.headers['mcp-session-id']) {
          if (req.accepts(['text/event-stream', 'application/json', 'text/html']) === 'text/html') {
            res.redirect(302, `/m/${merchant.slug}`);
            return;
          }
          const acceptHeader: unknown = req.headers.accept;
          if (!(typeof acceptHeader === 'string' && acceptHeader.includes('text/event-stream'))) {
            res
              .status(200)
              .set('Cache-Control', 'no-store')
              .json({
                name: `${merchant.name} via APIbase`,
                transport: 'streamable-http',
                endpoint: mcpUrl(merchant.slug),
                connect:
                  'POST the endpoint with a JSON-RPC initialize request and Accept: application/json, text/event-stream; then send Mcp-Session-Id on every request',
                rest: { quote: `${restBase()}/quotes`, method: 'POST' },
                storefront: `${publicBase()}/m/${merchant.slug}`,
              });
            return;
          }
        }
        const s = storefrontSession(req, res);
        if (s) await s.transport.handleRequest(req, res);
      } catch (error) {
        logger.error({ err: error }, 'MCP storefront GET error');
        if (!res.headersSent) {
          res.status(500).json({ error: 'internal_error', message: 'MCP SSE subscription failed' });
        }
      }
    },
  );

  router.delete(
    '/mcp/m/:slug',
    unknownShopLimiter,
    async (req: express.Request, res: express.Response) => {
      try {
        if (!(await storefrontOr404(req, res))) return;
        const s = storefrontSession(req, res);
        if (!s) return;
        await s.transport.handleRequest(req, res);
        removeSession(s.sid);
      } catch (error) {
        logger.error({ err: error }, 'MCP storefront DELETE error');
        if (!res.headersSent) {
          res.status(500).json({ error: 'internal_error', message: 'MCP session close failed' });
        }
      }
    },
  );

  // =========================================================================
  // SSE transport — /sse + /messages (deprecated, backward compat)
  // =========================================================================

  // --- GET /sse: establish SSE stream ---
  router.get('/sse', (req: express.Request, res: express.Response) => {
    const apiKey = extractApiKey(req);
    if (!apiKey) {
      res.status(401).json({
        error: 'unauthorized',
        message: 'Missing or invalid Authorization header. Expected: Bearer <api_key>',
      });
      return;
    }

    // T-0837: same tools/list view parameter as POST /mcp (/sse?tools=lean|shop|all).
    const view = listViewOr400(req, res);
    if (!view) return;

    // Session cap check
    if (sessions.size >= MAX_SESSIONS) {
      res.status(503).json({
        error: 'service_unavailable',
        message: 'Too many active sessions',
      });
      return;
    }

    const requestId = (req.headers[X_REQUEST_ID] as string) || randomUUID();

    const transport = new SSEServerTransport('/messages', res);
    const sessionId = transport.sessionId;

    // Create mutable payment context for SSE session
    const paymentCtxRef: PaymentContext = extractPaymentFromReq(req);
    bindOutcome(paymentCtxRef, sessionId);
    const mcpServer = createMcpServer(
      apiKey,
      requestId,
      paymentCtxRef,
      sessionId,
      clientCtxOf(req),
      view,
    );

    sessions.set(sessionId, transport);
    mcpSessionsByViewTotal.inc({ view });
    sessionPaymentCtx.set(sessionId, paymentCtxRef);
    touchSession(sessionId);
    mcpSessionsActive.set(sessions.size);
    logger.info({ request_id: requestId, session_id: sessionId }, 'MCP SSE session created');

    const cleanup = (): void => {
      removeSession(sessionId);
      logger.info({ request_id: requestId, session_id: sessionId }, 'MCP SSE session closed');
    };

    res.on('close', cleanup);
    transport.onclose = cleanup;
    transport.onerror = (error: Error): void => {
      logger.error(
        { request_id: requestId, session_id: sessionId, err: error },
        'MCP SSE transport error',
      );
      removeSession(sessionId);
    };

    mcpServer.connect(transport).catch((error: unknown) => {
      logger.error(
        { request_id: requestId, session_id: sessionId, err: error },
        'MCP server connect failed',
      );
      removeSession(sessionId);
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error', message: 'MCP connection failed' });
      }
    });
  });

  // --- POST /messages: JSON-RPC messages for SSE transport ---
  router.post('/messages', (req: express.Request, res: express.Response) => {
    const sessionId = req.query.sessionId as string | undefined;
    if (!sessionId) {
      res.status(400).json({
        error: 'bad_request',
        message: 'Missing sessionId query parameter',
      });
      return;
    }

    const transport = sessions.get(sessionId);
    if (!transport || !(transport instanceof SSEServerTransport)) {
      res.status(400).json({
        error: 'bad_request',
        message: 'Unknown or expired sessionId',
      });
      return;
    }

    touchSession(sessionId);
    noteRequest(sessionId, 'sse', req.body);

    // Update payment context from current HTTP request (per-call for SSE)
    const payCtx = sessionPaymentCtx.get(sessionId);
    if (payCtx) {
      const fresh = extractPaymentFromReq(req);
      Object.assign(payCtx, fresh);
    }

    // Alias resolver (T-0182): same rewrite as the Streamable HTTP path above.
    resolveMcpToolAlias(req.body, (req.headers[X_REQUEST_ID] as string) || sessionId);

    transport.handlePostMessage(req, res, req.body).catch((error: unknown) => {
      logger.error({ session_id: sessionId, err: error }, 'MCP POST message handling failed');
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal_error', message: 'MCP message handling failed' });
      }
    });
  });

  return router;
}
