import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { toolSchemas } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import {
  parseUpstreamConfig,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402/config';

/** T-0934: Edge Signals and Pathmint (upstream-paid, x402 on Base). No network calls. */

const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYMENT =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered.';
const verdict = toolSchemas['edgesignals.token_verdict'];
const listing = toolSchemas['pathmint.listing_check'];

describe('edge.report config', () => {
  const doc = parse(
    readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'),
  );

  it.each([
    {
      provider: 'edgesignals',
      id: 'edgesignals.token_verdict',
      url: 'https://signals.edge.report/v1/token-verdict',
      listed: '0.01',
      price: '0.013',
    },
    {
      provider: 'pathmint',
      id: 'pathmint.listing_check',
      url: 'https://pathmint.edge.report/v1/listing-check',
      listed: '0.02',
      price: '0.026',
    },
  ])(
    'upstream_pay.$provider parses with the measured payTo, cap, route and price',
    ({ provider, id, url, listed, price }) => {
      const cfg = parseUpstreamConfig(doc).get(provider);
      expect(cfg).toEqual({
        rail: 'x402',
        network: 'eip155:8453',
        asset: TOKEN,
        listed_price_usd: listed,
        max_price_usd: listed,
        daily_cap_usd: '1',
        pay_to_allowlist: ['0xE2520f1497ee47645072a6214304807BC3340D58'],
        tools: { [id]: { method: 'GET', url } },
      });
      if (!cfg) return;
      expect(upstreamToolLimits(cfg, id)).toEqual({ listedUsd: listed, maxUsd: listed });
      const rows = (doc.tools as Array<Record<string, unknown>>).filter(
        (t) => t.provider === provider,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool_id: id,
        price_usd: price,
        upstream_cost_usd: listed,
        upstream_cost_model: 'upstream_402',
        cache_ttl: 0,
      });
      expect(upstreamToolPriceUsd(Number(listed), 3000)).toBe(price);
    },
  );
});

describe('edge.report definitions', () => {
  it('token_verdict says whose verdict it is and gives no advice', () => {
    const d = TOOL_DEFINITIONS.find((t) => t.toolId === 'edgesignals.token_verdict');
    expect(d?.mcpName).toBe('edgesignals.crypto.token_verdict');
    expect(d?.category).toBe('crypto');
    expect(d?.description).toContain('Not financial advice.');
    expect(d?.description).toContain(
      'If some data is missing, the provider still returns a verdict, marks it "degraded": true, and the call is charged.',
    );
    expect(d?.description).toContain("the provider's assessment, not APIbase's");
    expect(d?.description).not.toMatch(/safe|buy|sell|recommend/i);
    expect(d?.description.endsWith(`${PAYMENT} Source: Edge Signals.`)).toBe(true);
  });

  it('listing_check does not promise anything on behalf of APIbase', () => {
    const d = TOOL_DEFINITIONS.find((t) => t.toolId === 'pathmint.listing_check');
    expect(d?.mcpName).toBe('pathmint.x402.listing_check');
    expect(d?.category).toBe('developer');
    expect(d?.description).not.toMatch(/verif|guarantee/i);
    expect(d?.description.endsWith(`${PAYMENT} Source: Pathmint.`)).toBe(true);
  });
});

describe('edge.report schemas', () => {
  it('token_verdict accepts the sample input with and without chain, adding no default', () => {
    expect(verdict.parse({ token: TOKEN, chain: 'base' })).toEqual({ token: TOKEN, chain: 'base' });
    expect(Object.keys(verdict.parse({ token: TOKEN }) as object)).toEqual(['token']);
  });

  it('token_verdict accepts exactly the six chains', () => {
    for (const chain of ['base', 'ethereum', 'bsc', 'arbitrum', 'optimism', 'polygon']) {
      expect(verdict.safeParse({ token: TOKEN, chain }).success).toBe(true);
    }
    expect(verdict.safeParse({ token: TOKEN, chain: 'solana' }).success).toBe(false);
  });

  it('token_verdict refuses a 41-character token, a token without 0x and a missing token', () => {
    const short = TOKEN.slice(0, 41);
    expect(short).toHaveLength(41);
    expect(verdict.safeParse({ token: short }).success).toBe(false);
    expect(verdict.safeParse({ token: TOKEN.slice(2) }).success).toBe(false);
    expect(verdict.safeParse({ address: TOKEN }).success).toBe(false);
  });

  it('token_verdict strips the address and contract aliases', () => {
    expect(verdict.parse({ token: TOKEN, address: TOKEN, contract: TOKEN, extra: 1 })).toEqual({
      token: TOKEN,
    });
  });

  it('listing_check accepts the sample input and strips extra fields', () => {
    expect(listing.parse({ url: 'https://api.exa.ai/search', extra: 'x' })).toEqual({
      url: 'https://api.exa.ai/search',
    });
  });

  it('listing_check refuses an http URL, a non-URL and a missing url', () => {
    expect(listing.safeParse({ url: 'http://api.exa.ai/search' }).success).toBe(false);
    expect(listing.safeParse({ url: 'api.exa.ai/search' }).success).toBe(false);
    expect(listing.safeParse({}).success).toBe(false);
  });

  it('listing_check accepts 2048 characters and refuses 2049', () => {
    const base = 'https://example.com/';
    const at = (n: number) => base + 'a'.repeat(n - base.length);
    expect(listing.safeParse({ url: at(2048) }).success).toBe(true);
    expect(at(2049)).toHaveLength(2049);
    expect(listing.safeParse({ url: at(2049) }).success).toBe(false);
  });
});
