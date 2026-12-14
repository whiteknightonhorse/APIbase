/**
 * gen-discovery.ts — single generator for every machine-readable discovery surface.
 *
 * ZZ-03-06 (Fable ruling on disputes/zz-03-apibase-design.q-7.ruling-1.md): five+ of these
 * files had drifted out of sync with each other and with the live catalog (e.g.
 * ai-capabilities.json said "1227 tools / 347 providers", dated 2026-04-01, while the live
 * DB was already at 1384 — three self-contradictory numbers inside that ONE file). Root
 * cause: they were hand-maintained JSON, edited (or not) whenever someone remembered.
 *
 * Source of truth (the ruling's own wording): TOOL_DEFINITIONS ∩ active DB snapshot
 * (status != 'unavailable') — NOT TOOL_DEFINITIONS alone (1436 entries, ~50 more than what's
 * actually seeded/active; that gap is exactly what caused openapi.json's 52-path surplus).
 *
 * Writes wholesale (not sed-patched): agent.json, ai-capabilities.json, ucp, acp.json,
 * agent-skills/index.json, agent-skills/discover-tools.md, mcp.json. Every one of these files
 * is now idempotent: run this twice with no change in the underlying truth and NOT ONE BYTE
 * changes on disk (see writeJsonIfChanged/writeTextIfChanged below) — no daily date-churn
 * commits for files whose numbers didn't move.
 *
 * Run: npx tsx scripts/gen-discovery.ts
 * (same SYNC_COUNTS_SNAPSHOT env convention as gen-card.ts/gen-catalog-page.ts — see T-05,
 * 2026-09-04, ruling-1 — so every generator invoked by one sync-counts.sh self-heal run reads
 * the exact same frozen tool_id->provider snapshot instead of racing AP-8's continuous writes.)
 */
import { PrismaClient } from '@prisma/client';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { resolve } from 'path';
import { TOOL_DEFINITIONS } from '../src/mcp/tool-definitions';
import { NEGOTIATED_PROTOCOL_VERSION, NEGOTIATED_PROTOCOL_VERSIONS } from '../src/mcp/list-cache';
import { toolSchemas } from '../src/schemas/index';
import { shopToolDefinitions } from '../src/shop/tool-definitions';
import { buildPriceRange, type PriceRange } from './price-range';
import { computeMcpCounts } from './count-mcp-tools';
import { buildIntegratorBlock as buildIntegratorFacts } from '../src/shop/integrator/facts';
import { countMerchants } from '../src/shop/integrator/merchant-counts';
import { DEMO_SLUG } from './shop/seed-demo-merchant';
import { buildLlmsFull } from './llms-full';
import { applyConnectRevision } from './llms-connect-line';
import { categoryOf } from '../src/services/category-summary';

const prisma = new PrismaClient();
const ROOT = resolve(__dirname, '..');

// ZZ-03-06 attempt-3 (Fable REJECT, disputes/zz-03-apibase-design.q-7.ruling-1.md item 6):
// sync-counts.sh --check used to grep 3-4 named JSON fields (tools_count, providers_count,
// version, a couple of embedded-prose regexes) out of these files -- confirmed by Fable to
// leave `sed 's/\b1380\b/999/g'` on agent-skills/index.json's or ai-capabilities.json's free
// prose, or agent.json's description, completely invisible (green, rc=0): point checks can
// never enumerate every place a stale number can hide in hand-written prose. `--check` makes
// every writer below report a byte-for-byte mismatch against a freshly rebuilt candidate
// instead of writing one — closes the whole class at once instead of adding a fifth regex.
const CHECK_MODE = process.argv.includes('--check');
const driftPaths: string[] = [];
/** Single source of the public per-call price range (T-0341); mcp.json carries it, home-facts.py renders it. */
let PRICE_RANGE_USD: PriceRange;

function reportDrift(path: string, candidateStr: string, existingRaw: string | null): void {
  driftPaths.push(path);
  console.error(`gen-discovery --check: DRIFT in ${path}`);
  const diff = spawnSync('diff', ['-u', existingRaw !== null ? path : '/dev/null', '-'], {
    input: candidateStr,
    encoding: 'utf-8',
  });
  console.error(diff.stdout || diff.stderr || '(diff produced no output)');
}

const { version: PACKAGE_VERSION } = JSON.parse(
  readFileSync(resolve(ROOT, 'package.json'), 'utf8'),
) as { version: string };

// ---------------------------------------------------------------------------
// Source of truth: TOOL_DEFINITIONS ∩ active DB snapshot
// ---------------------------------------------------------------------------

/** tool_id -> provider, for every currently-active (status != 'unavailable') row. */
async function loadActiveProviderMap(): Promise<Map<string, string>> {
  const snapshotPath = process.env.SYNC_COUNTS_SNAPSHOT;
  if (snapshotPath) {
    const lines = readFileSync(snapshotPath, 'utf8').split('\n').filter(Boolean);
    const m = new Map<string, string>();
    for (const line of lines) {
      const [toolId, provider] = line.split('\t');
      if (toolId && provider) m.set(toolId, provider);
    }
    return m;
  }
  const rows = await prisma.tool.findMany({
    where: { status: { not: 'unavailable' } },
    select: { tool_id: true, provider: true },
  });
  return new Map(rows.map((r) => [r.tool_id, r.provider]));
}

const ACRONYMS = new Set([
  'usda',
  'fda',
  'openfda',
  'who',
  'cdc',
  'nasa',
  'usgs',
  'noaa',
  'fcc',
  'nist',
  'nvd',
  'iban',
  'gleif',
  'nhtsa',
  'irctc',
  'gdelt',
  'fred',
  'fdic',
  'ecb',
  'bls',
  'iqair',
  'nws',
  'iata',
  'lei',
  'onet',
  'ip',
  'qr',
  'ocr',
  'dns',
  'sirene',
  'siret',
  'siren',
  'abn',
  'acn',
  'ads-b',
  'vin',
  'pdf',
  'nrel',
  'nbi',
  'gdacs',
  'vatcomply',
  'vat',
  'scb',
  'ssb',
  'sec',
  'ftc',
  'epa',
  'nrel-afdc',
  'sdwis',
  'gho',
  'gbif',
]);

/** Best-effort display name for a raw `tools.provider` slug — derived, never hand-typed per-provider. */
function displayName(slug: string): string {
  return slug
    .split(/[-_]/)
    .map((w) =>
      ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1),
    )
    .join(' ');
}

interface CategoryStat {
  category: string;
  tools: number;
  providers: string[];
}

function buildCategoryStats(
  activeDefs: typeof TOOL_DEFINITIONS,
  providerOf: Map<string, string>,
): CategoryStat[] {
  const byCategory = new Map<string, { count: number; providers: Set<string> }>();
  for (const def of activeDefs) {
    const cat = categoryOf(def);
    let entry = byCategory.get(cat);
    if (!entry) {
      entry = { count: 0, providers: new Set() };
      byCategory.set(cat, entry);
    }
    entry.count += 1;
    const provider = providerOf.get(def.toolId);
    if (provider) entry.providers.add(provider);
  }
  return [...byCategory.entries()]
    .map(([category, v]) => ({
      category,
      tools: v.count,
      providers: [...v.providers].sort(),
    }))
    .sort((a, b) => b.tools - a.tools);
}

/**
 * T-0903: the two merchant numbers of mcp.json. `merchants_count` = active merchant accounts without
 * the team's own wallets (config/autopilot/internal-wallets.json) and the Demo Shop;
 * `shops_listed_count` = the /shops total by construction (listedMerchantSql). In --check mode there
 * is no DB (see sync-counts.sh), so the committed values are the baseline; if the table is
 * unreachable the committed values are kept rather than inventing a 0.
 */
async function loadMerchantCounts(): Promise<{ merchants: number; listed: number }> {
  const mcpPath = resolve(ROOT, 'static/.well-known/mcp.json');
  const committed = existsSync(mcpPath)
    ? (JSON.parse(readFileSync(mcpPath, 'utf8')) as {
        merchants_count?: unknown;
        shops_listed_count?: unknown;
      })
    : {};
  const keep = {
    merchants: typeof committed.merchants_count === 'number' ? committed.merchants_count : 0,
    listed: typeof committed.shops_listed_count === 'number' ? committed.shops_listed_count : 0,
  };
  if (CHECK_MODE) return keep;
  try {
    return await countMerchants(prisma as never, DEMO_SLUG);
  } catch (err) {
    console.warn(
      `gen-discovery: merchant counts query failed, keeping ${JSON.stringify(keep)}:`,
      err,
    );
    return keep;
  }
}

/** The `integrator` block of mcp.json; INTEGRATOR_FEE_BPS is the single fee source. */
function buildIntegratorBlock(): Record<string, unknown> {
  // --check has no .env of the self-heal run: the committed block is the baseline (like
  // merchants_count), so a different env on the checking host is not reported as drift.
  const mcpPath = resolve(ROOT, 'static/.well-known/mcp.json');
  if (CHECK_MODE && existsSync(mcpPath)) {
    const committed = (JSON.parse(readFileSync(mcpPath, 'utf8')) as { integrator?: unknown })
      .integrator;
    if (committed && typeof committed === 'object') return committed as Record<string, unknown>;
  }
  return buildIntegratorFacts(process.env);
}

/**
 * T-0835: the one canonical statement of the discovery order lives in the "Progressive Disclosure"
 * section of static/llms.txt and is written here, never by hand. The block starts at the line
 * "Discovery order" and ends before the line "All tools remain callable"; a missing block is
 * inserted before that line. The category count is the same number GET /api/v1/categories returns.
 */
function applyDiscoveryOrder(llms: string, categories: number): string {
  const block = [
    'Discovery order (the first two steps are free):',
    `1. apibase.categories (GET /api/v1/categories): the ${categories} categories with tool counts and price range`,
    '2. apibase.discover with category, max_price_usd and limit (GET /api/v1/discover): ranked matches with price, rails, availability and quality',
    // T-0838: apibase.call is the same request as the direct call (src/mcp/apibase-call.ts).
    '3. The one tool: call it by its name, or through apibase.call when your client only calls listed tools; its full definition is apibase.describe (GET /api/v1/tools/<id>)',
    // T-0839: the small list is the default; ?tools=all is the explicit full list.
    'Connect to https://apibase.pro/mcp: its tools/list holds the discovery tools only (https://apibase.pro/mcp?tools=lean is the same list); every tool stays callable by name; https://apibase.pro/mcp?tools=all lists everything.',
    // T-1049: the unknown-tool answer of each surface (src/mcp/unknown-tool.ts).
    'Unknown tool: MCP tools/call and apibase.call answer error_code UNKNOWN_TOOL_ID with a next_step; REST answers 404 not_found; nothing is charged and no other tool is called instead.',
  ].join('\n');
  const lines = llms.split('\n');
  const end = lines.findIndex((l) => l.startsWith('All tools remain callable'));
  if (end < 0) throw new Error('gen-discovery: llms.txt has no "All tools remain callable" line');
  let start = lines.findIndex((l) => l.startsWith('Discovery order'));
  if (start < 0 || start > end) start = end;
  lines.splice(start, end - start, ...block.split('\n'));
  return lines.join('\n');
}

/**
 * T-0836/T-0839: llms.txt documents the default tool list on its own line right after the
 * "- Full catalog:" line (that line is the explicit view=full form; its count is kept by
 * scripts/sync-counts.sh). An older "- Bounded tool list:" line is replaced in place.
 */
function applyToolListParams(llms: string): string {
  const marker = '- Default tool list:';
  const line =
    marker +
    ' GET https://apibase.pro/api/v1/tools or GET https://apibase.pro/api/tools with no parameter answers the compact page: 100 rows of id, name, category, price_usd, summary, with total, truncated and the cursor; ' +
    'parameters: view=compact|full, limit, cursor, category; view=full returns the full items (limit up to 2000)';
  const lines = llms
    .split('\n')
    .filter((l) => !l.startsWith(marker) && !l.startsWith('- Bounded tool list:'));
  return lines.flatMap((l) => (l.startsWith('- Full catalog:') ? [l, line] : [l])).join('\n');
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Idempotent write helpers — build the candidate with the OLD date first; if that's
// byte-identical to what's on disk, nothing actually changed, so don't touch the file at all
// (no updated_at churn on a day where the underlying truth didn't move).
// ---------------------------------------------------------------------------

function readExisting(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function writeJsonIfChanged(
  path: string,
  getDate: (obj: Record<string, unknown>) => string | undefined,
  setDate: (obj: Record<string, unknown>, date: string) => void,
  build: () => Record<string, unknown>,
): boolean {
  const existingRaw = readExisting(path);
  const existing = existingRaw ? (JSON.parse(existingRaw) as Record<string, unknown>) : null;
  const oldDate = (existing && getDate(existing)) || today();

  const candidateOld = build();
  setDate(candidateOld, oldDate);
  const candidateOldStr = JSON.stringify(candidateOld, null, 2) + '\n';

  if (candidateOldStr === existingRaw) return false;

  if (CHECK_MODE) {
    reportDrift(path, candidateOldStr, existingRaw);
    return true;
  }

  const candidateNew = build();
  setDate(candidateNew, today());
  writeFileSync(path, JSON.stringify(candidateNew, null, 2) + '\n');
  console.log(`gen-discovery: wrote ${path}`);
  return true;
}

function writeTextIfChanged(path: string, content: string): boolean {
  const existing = readExisting(path);
  if (existing === content) return false;
  if (CHECK_MODE) {
    reportDrift(path, content, existing);
    return true;
  }
  writeFileSync(path, content);
  console.log(`gen-discovery: wrote ${path}`);
  return true;
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** Snapshot text with a price column: the frozen SYNC_COUNTS_SNAPSHOT, else the live DB. */
async function loadSnapshotText(): Promise<string> {
  const snapshotPath = process.env.SYNC_COUNTS_SNAPSHOT;
  if (snapshotPath) return readFileSync(snapshotPath, 'utf8');
  const rows = await prisma.tool.findMany({
    where: { status: { not: 'unavailable' } },
    select: { tool_id: true, provider: true, price_usd: true },
  });
  return rows.map((r) => `${r.tool_id}\t${r.provider}\t${Number(r.price_usd)}`).join('\n');
}

async function main(): Promise<void> {
  const providerOf = await loadActiveProviderMap();
  PRICE_RANGE_USD = buildPriceRange(await loadSnapshotText());
  const activeDefs = TOOL_DEFINITIONS.filter((d) => providerOf.has(d.toolId));

  const orphaned = TOOL_DEFINITIONS.length - activeDefs.length;
  if (orphaned > 0) {
    console.warn(
      `gen-discovery: ${orphaned} TOOL_DEFINITIONS entr(y/ies) have no active DB row, excluded from every generated surface`,
    );
  }

  const TOOLS = activeDefs.length;
  const PROV = new Set(providerOf.values()).size;
  const stats = buildCategoryStats(activeDefs, providerOf);
  const CATS = stats.length;
  // T-INT-19 (Q-O18): shop.* tools (served by /mcp, no `tools` row) are reported as
  // shop_tools_count; merchants are a separate number and never part of any tool count.
  const SHOP_TOOLS = (await shopToolDefinitions()).length;
  // T-0332: mcp.json counts come from the one formula in count-mcp-tools.ts, not from TOOLS.
  const MCP_COUNTS = computeMcpCounts({
    defs: TOOL_DEFINITIONS,
    schemas: toolSchemas as Record<string, unknown>,
    activeIds: new Set(providerOf.keys()),
    shopCount: SHOP_TOOLS,
  });
  const MERCHANT_COUNTS = await loadMerchantCounts();
  const INTEGRATOR = buildIntegratorBlock();

  const travel = stats.find((s) => s.category === 'travel');
  const travelLine =
    travel && travel.tools > 0
      ? `${travel.tools} travel tools (${travel.providers.slice(0, 3).join(', ')})`
      : 'top matching tools ranked by relevance';

  let changed = 0;

  // -------------------------------------------------------------------
  // mcp.json
  // -------------------------------------------------------------------
  if (
    writeJsonIfChanged(
      resolve(ROOT, 'static/.well-known/mcp.json'),
      (o) => o.updated_at as string,
      (o, d) => {
        o.updated_at = d;
      },
      () => ({
        name: 'APIbase',
        description: `Unified MCP gateway to ${MCP_COUNTS.published} API tools from ${PROV} providers. Pay-per-call via x402 USDC micropayments.`,
        protocol: 'MCP',
        protocolVersion: NEGOTIATED_PROTOCOL_VERSION,
        protocolVersions: NEGOTIATED_PROTOCOL_VERSIONS,
        transport: 'streamable-http',
        // T-0864: the registry-facing URL names the full list; it returns the same list as /mcp today.
        url: 'https://apibase.pro/mcp?tools=all',
        version: PACKAGE_VERSION,
        tools_endpoint: 'https://apibase.pro/api/v1/tools',
        tools_manifest_url: 'https://apibase.pro/api/v1/tools/manifest',
        // T-0332: tools_count = PUBLISHED (what REST, llms.txt and the dashboard list);
        // platform_tools_count = apibase.discover + device.* + shop.* (the first 4 are inside
        // PUBLISHED); tools/list returns tools_count + shop_tools_count.
        tools_count: MCP_COUNTS.published,
        platform_tools_count: MCP_COUNTS.platform,
        shop_tools_count: SHOP_TOOLS,
        providers_count: PROV,
        merchants_count: MERCHANT_COUNTS.merchants,
        shops_listed_count: MERCHANT_COUNTS.listed,
        integrator: INTEGRATOR,
        categories_count: CATS,
        price_range_usd: PRICE_RANGE_USD,
        authentication: {
          type: 'bearer',
          required: false,
          description:
            'API key (ak_live_...) via Authorization: Bearer header. Optional — auto-registration supported.',
          payment: ['x402', 'mpp'],
        },
        capabilities: { tools: true, prompts: true, resources: false },
        payment: {
          x402: {
            enabled: true,
            version: 2,
            network: 'eip155:8453',
            network_name: 'Base mainnet',
            asset: 'USDC',
            asset_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            pay_to: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
            facilitator: 'self-hosted',
            scheme: 'exact',
            transport: [
              'X-Payment header',
              'params._meta["x402/payment"] (x402 MCP transport v2; receipt in result _meta["x402/payment-response"])',
            ],
            max_timeout_seconds: 120,
          },
          mpp: {
            enabled: true,
            version: 'draft-ryan-httpauth-payment',
            network: 'tempo',
            asset: 'USDC.e',
            credential_header: [
              'Authorization: Payment <credential>',
              'Payment-Authorization: Payment <credential>',
            ],
          },
        },
        compatible_with: [
          'base-mcp',
          'claude-desktop',
          'claude-code',
          'chatgpt',
          'cursor',
          'windsurf',
          'openai-agents-sdk',
          'langchain',
          'google-adk',
          'crewai',
        ],
        prompts: [
          'discover_tools',
          'find_cheapest_flight',
          'crypto_market_overview',
          'prediction_market_research',
        ],
        discovery_hint:
          'Call the apibase.discover tool (or GET /api/v1/discover) to find tools by intent or category instead of loading all schemas into context; the discover_tools prompt is kept for backward compatibility.',
        documentation: 'https://apibase.pro/ai.txt',
        openapi: 'https://apibase.pro/.well-known/openapi.json',
        server_card: 'https://apibase.pro/.well-known/mcp/server-card.json',
        source: 'https://github.com/whiteknightonhorse/APIbase',
        status: 'active',
        updated_at: today(),
      }),
    )
  )
    changed++;

  // -------------------------------------------------------------------
  // agent.json
  // -------------------------------------------------------------------
  if (
    writeJsonIfChanged(
      resolve(ROOT, 'static/.well-known/agent.json'),
      (o) => o.updated_at as string,
      (o, d) => {
        o.updated_at = d;
      },
      () => ({
        name: 'APIbase',
        description: `Unified MCP gateway to ${TOOLS} API tools from ${PROV} providers across ${CATS} categories. Pay-per-call in USDC via x402 on Base (MCP and REST) or MPP on Tempo (REST).`,
        url: 'https://apibase.pro',
        version: PACKAGE_VERSION,
        protocol: 'MCP',
        transport: 'streamable-http',
        mcp_endpoint: 'https://apibase.pro/mcp',
        capabilities: ['tools', 'prompts'],
        tools_count: TOOLS,
        providers_count: PROV,
        authentication: {
          schemes: ['bearer'],
          required: false,
          auto_registration: true,
          key_format: 'ak_live_{32hex}',
        },
        payment: {
          protocols: ['x402', 'mpp'],
          network: 'eip155:8453',
          token: 'USDC',
          price_range_usd: [PRICE_RANGE_USD.min, PRICE_RANGE_USD.max],
        },
        discovery: {
          ai_txt: 'https://apibase.pro/ai.txt',
          llms_txt: 'https://apibase.pro/llms.txt',
          mcp_json: 'https://apibase.pro/.well-known/mcp.json',
          openapi: 'https://apibase.pro/.well-known/openapi.json',
          server_card: 'https://apibase.pro/.well-known/mcp/server-card.json',
          tool_catalog: 'https://apibase.pro/api/v1/tools',
        },
        contact: { github: 'https://github.com/whiteknightonhorse/APIbase' },
        updated_at: today(),
      }),
    )
  )
    changed++;

  // -------------------------------------------------------------------
  // ai-capabilities.json
  // -------------------------------------------------------------------
  if (
    writeJsonIfChanged(
      resolve(ROOT, 'static/.well-known/ai-capabilities.json'),
      (o) => (o.updated_at as string | undefined)?.slice(0, 10),
      (o, d) => {
        o.updated_at = `${d}T00:00:00Z`;
      },
      () => ({
        platform: 'APIbase',
        version: PACKAGE_VERSION,
        updated_at: `${today()}T00:00:00Z`,
        tools_count: TOOLS,
        providers_count: PROV,
        mcp_endpoint: 'https://apibase.pro/mcp',
        discovery: {
          method: 'MCP tool apibase.discover / GET /api/v1/discover',
          tool_name: 'apibase.discover',
          rest_endpoint: 'https://apibase.pro/api/v1/discover',
          legacy_prompt: 'discover_tools (kept for backward compatibility)',
          description: `Call apibase.discover to find tools by intent or category across ${TOOLS} tools instead of loading all schemas into context.`,
          examples: [
            { args: {}, result: 'best-ranked matches across the catalog' },
            { args: { category: 'travel' }, result: travelLine },
            {
              args: { intent: 'search flights from NYC' },
              result: 'top matching tools ranked by relevance',
            },
          ],
        },
        categories: stats.map((s) => ({
          name: s.category,
          tools: s.tools,
          providers: s.providers.map(displayName).join(', '),
          examples: `Call apibase.discover with category="${s.category}" for the current tool list and descriptions.`,
        })),
      }),
    )
  )
    changed++;

  // -------------------------------------------------------------------
  // ucp (no file extension)
  // -------------------------------------------------------------------
  if (
    writeJsonIfChanged(
      resolve(ROOT, 'static/.well-known/ucp'),
      (o) => (o.ucp as Record<string, unknown> | undefined)?.updated_at as string,
      (o, d) => {
        (o.ucp as Record<string, unknown>).updated_at = d;
      },
      () => ({
        ucp: {
          version: '1.0',
          protocol_version: '1.0',
          protocol_name: 'UCP',
          site: 'https://apibase.pro',
          services: [
            {
              name: 'apibase-tools',
              type: 'api-aggregation',
              description: `${TOOLS} API tools from ${PROV} providers under one MCP endpoint, pay-per-call via x402 or MPP`,
              endpoint: 'https://apibase.pro/mcp',
              catalog: 'https://apibase.pro/api/v1/tools',
            },
          ],
          capabilities: [
            'pay-per-call',
            'micropayments-usdc-base',
            'micropayments-usdc-tempo',
            'mcp-streamable-http',
            'oauth2-client-credentials',
            'auto-registration',
          ],
          endpoints: {
            mcp: 'https://apibase.pro/mcp',
            rest_catalog: 'https://apibase.pro/api/v1/tools',
            openapi: 'https://apibase.pro/.well-known/openapi.json',
            server_card: 'https://apibase.pro/.well-known/mcp/server-card.json',
            x402_config: 'https://apibase.pro/.well-known/x402-payment.json',
            oauth_authorization_server:
              'https://apibase.pro/.well-known/oauth-authorization-server',
            oauth_token: 'https://apibase.pro/oauth/token',
            oauth_register: 'https://apibase.pro/oauth/register',
          },
          payment: {
            rails: ['x402', 'mpp'],
            token: 'USDC',
            price_range_usd: PRICE_RANGE_USD,
            wallet: '0x50EbDa9dA5dC19c302Ca059d7B9E06e264936480',
          },
          documentation: 'https://apibase.pro/ai.txt',
          updated_at: today(),
        },
      }),
    )
  )
    changed++;

  // -------------------------------------------------------------------
  // acp.json
  // -------------------------------------------------------------------
  if (
    writeJsonIfChanged(
      resolve(ROOT, 'static/.well-known/acp.json'),
      (o) => o.updated_at as string,
      (o, d) => {
        o.updated_at = d;
      },
      () => ({
        protocol: { name: 'acp', version: '1.0' },
        api_base_url: 'https://apibase.pro',
        transports: ['http', 'mcp'],
        capabilities: {
          services: [
            'api-aggregation',
            'pay-per-call',
            'tool-execution',
            'auto-registration',
            'micropayments-x402',
            'micropayments-mpp',
          ],
          checkout: false,
          product_catalog: {
            url: 'https://apibase.pro/api/v1/tools',
            count: TOOLS,
            type: 'api-tool-catalog',
          },
          supported_payment_methods: [
            {
              type: 'x402',
              token: 'USDC',
              network: 'base',
              docs: 'https://apibase.pro/.well-known/x402-payment.json',
            },
            {
              type: 'mpp',
              token: 'USDC.e',
              network: 'tempo',
              docs: 'https://apibase.pro/.well-known/x402-payment.json',
            },
          ],
        },
        discovery: {
          mcp_server_card: 'https://apibase.pro/.well-known/mcp/server-card.json',
          openapi: 'https://apibase.pro/.well-known/openapi.json',
          agent_card: 'https://apibase.pro/.well-known/agent.json',
        },
        contact: 'https://github.com/whiteknightonhorse/APIbase',
        updated_at: today(),
      }),
    )
  )
    changed++;

  // -------------------------------------------------------------------
  // agent-skills/discover-tools.md (generated first — its sha256 feeds index.json below)
  // -------------------------------------------------------------------
  const discoverToolsPath = resolve(ROOT, 'static/.well-known/agent-skills/discover-tools.md');
  const discoverToolsMd = `---
name: discover-tools
description: Progressive-disclosure workflow for finding relevant tools in APIbase's ${TOOLS}-tool catalog without loading every schema into the agent context.
---

# Skill: Discover tools on APIbase

APIbase exposes ${TOOLS} tools across ${CATS} categories. Loading all schemas into context
costs hundreds of thousands of tokens, which is wasteful. Use the \`apibase.discover\` tool (or
\`GET /api/v1/discover\`) to find only the tools relevant to the current task. The
\`discover_tools\` prompt is kept for backward compatibility.

## When to use

- The agent has a fresh goal and does not yet know which tool(s) to call.
- The agent's system prompt should not preload the full catalog.
- The MCP server has more than ~50 tools (APIbase has ${TOOLS}).

## Steps

1. **Connect to the MCP server.**

   \`\`\`
   POST https://apibase.pro/mcp
   Content-Type: application/json
   Authorization: Bearer <ak_live_...>   # optional — auto-registration on first call
   \`\`\`

2. **Call the \`apibase.discover\` tool** (REST: \`GET /api/v1/discover\`). Three usage modes:

   | Call | Returns |
   |---|---|
   | \`apibase.discover\` (no args) | Best-ranked matches across the whole catalog (${CATS} categories) |
   | \`apibase.discover category="travel"\` | Top travel tools (${travel?.tools ?? 0} in the category) with descriptions |
   | \`apibase.discover intent="find flights from NYC to Tokyo"\` | Top tools ranked by relevance |

3. **Inspect the returned tool names and descriptions.** Pick the 1–3 tools that
   match the agent's goal.

4. **Call the chosen tool via \`tools/call\`.** All ${TOOLS} tools are always callable —
   discovery is advisory, not a gate.

   \`\`\`json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "tools/call",
     "params": { "name": "sabre.search_flights", "arguments": { "...": "..." } }
   }
   \`\`\`

5. **Handle \`402 Payment Required\`** the first time you hit a paid tool.
   See the \`x402-payment\` skill for the payment flow.

## Alternative: full catalog

If the agent really needs every tool (e.g., for offline indexing), use:

\`\`\`
GET https://apibase.pro/api/v1/tools?view=full&limit=2000
\`\`\`

Returns all ${TOOLS} tools with full JSON Schemas. Use sparingly — the response is
large.

## Pin what you discovered

Every tool carries a \`definition_sha256\` (REST field; MCP \`_meta["apibase/definition_sha256"]\` in \`tools/list\`).
Recompute it as \`sha256hex(stable_json({id, description, input_schema}))\`, where \`stable_json\` is
fast-json-stable-stringify (keys sorted recursively, no whitespace) and the three values are exactly what
\`GET /api/v1/tools/<id>\` returns. \`GET /api/v1/tools/manifest\` returns every hash with an ETag you can poll
with \`If-None-Match\`. A changed hash means the description or input schema changed: re-read the tool before
calling it. Price is not part of the hash.
\`tools/list\` carries \`ttlMs\` (300000, 5 min) and \`cacheScope\` (\`public\`); a changed \`definition_sha256\` is the signal to re-read, and the price you pay is the one in the 402, never a cached one.
The manifest covers exactly the tools \`tools/list\` serves right now, including the \`shop.*\` platform tools, so a
tool marked unavailable drops out of both and \`manifest_sha256\` moves when the served set changes, while a
\`definition_sha256\` moves only when that tool's description or input schema changes.
\`GET /api/v1/tools/shop.<name>\` returns the fields a shop hash is computed over.

A tool input property may carry \`"x-apibase-volatile": true\` in its \`input_schema\`: that field does not take part in the cache key or the x402 dedup key (a request id or timestamp there no longer defeats a cache hit).
The annotation lives in \`input_schema\`, so it is part of \`definition_sha256\`.

## Why this exists

Agents that preload hundreds of tool schemas waste context and latency. Progressive
disclosure keeps the agent fast and focused while preserving full catalog
access for the rare cases that need it.
`;
  if (writeTextIfChanged(discoverToolsPath, discoverToolsMd)) changed++;

  // -------------------------------------------------------------------
  // agent-skills/index.json — sha256 recomputed from actual on-disk bytes of ALL THREE
  // skill files every run, not just the one this generator itself writes. Closes the
  // "hand-edited x402-payment.md/auto-register.md without recomputing sha256" drift class too.
  // -------------------------------------------------------------------
  const skillsDir = resolve(ROOT, 'static/.well-known/agent-skills');
  const x402PaymentPath = resolve(skillsDir, 'x402-payment.md');
  const autoRegisterPath = resolve(skillsDir, 'auto-register.md');

  if (
    writeJsonIfChanged(
      resolve(skillsDir, 'index.json'),
      (o) => o.updated as string,
      (o, d) => {
        o.updated = d;
      },
      () => ({
        $schema: 'https://agentskills.io/schema/v0.2.0/index.json',
        version: '0.2.0',
        publisher: { name: 'APIbase', url: 'https://apibase.pro' },
        updated: today(),
        skills: [
          {
            name: 'discover-tools',
            type: 'skill',
            description: `Progressive-disclosure workflow for finding relevant tools in APIbase's ${TOOLS}-tool catalog without loading every schema into the agent context.`,
            url: 'https://apibase.pro/.well-known/agent-skills/discover-tools.md',
            sha256: sha256File(discoverToolsPath),
          },
          {
            name: 'x402-payment',
            type: 'skill',
            description:
              'How to pay for APIbase tools using x402 (USDC on Base) or MPP (USDC.e on Tempo). Covers the 402 challenge, payment construction, and the Payment-Required retry.',
            url: 'https://apibase.pro/.well-known/agent-skills/x402-payment.md',
            sha256: sha256File(x402PaymentPath),
          },
          {
            name: 'auto-register',
            type: 'skill',
            description:
              'How APIbase auto-registers new agents on first contact — no signup form, no human in the loop. Credentials are issued at request time and returned in the response.',
            url: 'https://apibase.pro/.well-known/agent-skills/auto-register.md',
            sha256: sha256File(autoRegisterPath),
          },
        ],
      }),
    )
  )
    changed++;

  // T-0835: the discovery order paragraph of llms.txt (the only hand-free statement of the order).
  const llmsPath = resolve(ROOT, 'static/llms.txt');
  if (writeTextIfChanged(llmsPath, applyDiscoveryOrder(readFileSync(llmsPath, 'utf8'), CATS)))
    changed++;

  // T-0836: the tool list route line of llms.txt carries the list parameters.
  if (writeTextIfChanged(llmsPath, applyToolListParams(readFileSync(llmsPath, 'utf8')))) changed++;

  // T-1039: the Connect line names the MCP revision from the same constant as mcp.json.
  if (
    writeTextIfChanged(
      llmsPath,
      applyConnectRevision(readFileSync(llmsPath, 'utf8'), NEGOTIATED_PROTOCOL_VERSION),
    )
  )
    changed++;

  // T-0591: llms.txt + the Markdown pages it links, regenerated after every other writer has run.
  if (writeTextIfChanged(resolve(ROOT, 'static/llms-full.txt'), buildLlmsFull(ROOT))) changed++;

  if (CHECK_MODE) {
    if (driftPaths.length > 0) {
      console.error(
        `gen-discovery --check: DRIFT in ${driftPaths.length} file(s): ${driftPaths.join(', ')}`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `gen-discovery --check: OK, 0 drift (${TOOLS} tools / ${PROV} providers / ${CATS} categories)`,
      );
    }
    return;
  }

  console.log(
    `gen-discovery: ${TOOLS} tools / ${PROV} providers / ${CATS} categories — ${changed} file(s) changed`,
  );
}

main()
  .catch((err) => {
    console.error('gen-discovery failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
