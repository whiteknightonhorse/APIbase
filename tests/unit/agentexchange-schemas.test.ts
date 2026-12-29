import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

// pickX402 lives next to the adapter class, whose base class opens Redis through the app config.
jest.mock('../../src/services/redis.service', () => ({}));

import { toolSchemas } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import {
  parseUpstreamConfig,
  pickX402,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402';

/** T-1155: Agent Exchange brand check (upstream-paid, x402 on Base). No network calls. */

const ID = 'agentexchange.brand_check';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0xc91cE6291eDC0713ec753BAFBA002506ffb2b95c';
const PAYMENT =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered.';
const DESCRIPTION =
  "In one request the provider has one open model, llama-3.3-70b on Workers AI, write five buyer questions about the category in one market and list, for each, the brands it expects an AI assistant to name. The provider reports whether the brand is in those lists: a score from 0 to 100, a mention count and the other brands the model listed, which the provider marks as unverified. The model is not told the brand unless it is written in category, so keep it out of category. It is one model's answer, not a measurement of other AI assistants. For the same question the provider can return a stored result for up to 24 hours. It is charged like a fresh one, the answer does not mark it as stored, and its served_at field is the time of the answer, not of the model run. Built with Llama. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: Agent Exchange.";
const SAMPLE = { brand: 'Notion', category: 'note-taking apps' };
const schema = toolSchemas[ID];

const doc = parse(readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'));

describe('Agent Exchange config', () => {
  it('upstream_pay.agentexchange parses with the measured payTo, cap, route and price', () => {
    const cfg = parseUpstreamConfig(doc).get('agentexchange');
    expect(cfg).toEqual({
      rail: 'x402',
      network: 'eip155:8453',
      asset: USDC_BASE,
      listed_price_usd: '0.05',
      max_price_usd: '0.05',
      daily_cap_usd: '1',
      pay_to_allowlist: [PAY_TO],
      tools: { [ID]: { method: 'GET', url: 'https://store.agentexchange.work/brands/check' } },
    });
    if (!cfg) return;
    expect(upstreamToolLimits(cfg, ID)).toEqual({ listedUsd: '0.05', maxUsd: '0.05' });
  });

  it('has exactly one tool row, priced 0.065 = upstreamToolPriceUsd(0.05, 3000)', () => {
    const rows = (doc.tools as Array<Record<string, unknown>>).filter(
      (t) => t.provider === 'agentexchange',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool_id: ID,
      price_usd: '0.065',
      upstream_cost_usd: '0.05',
      upstream_cost_model: 'upstream_402',
      cache_ttl: 0,
    });
    expect(upstreamToolPriceUsd(0.05, 3000)).toBe('0.065');
  });

  it('pickX402 takes the Base offer of a challenge that also carries a Solana offer', () => {
    const cfg = parseUpstreamConfig(doc).get('agentexchange');
    if (!cfg) throw new Error('agentexchange block missing');
    const base = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: USDC_BASE,
      amount: '50000',
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
    };
    const solana = {
      ...base,
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      payTo: '2147pBT4LxoszjvLeGRxyVzpRnMi986VH3FAoprSs8Ez',
    };
    const { maxUsd } = upstreamToolLimits(cfg, ID);
    for (const accepts of [
      [base, solana],
      [solana, base],
    ]) {
      expect(pickX402({ x402Version: 2, accepts }, cfg, maxUsd)).toEqual({
        ok: true,
        choice: base,
      });
    }
    expect(pickX402({ x402Version: 2, accepts: [solana] }, cfg, maxUsd)).toEqual({
      ok: false,
      refusal: 'upstream_network_mismatch',
    });
  });
});

describe('Agent Exchange definition', () => {
  const d = TOOL_DEFINITIONS.find((t) => t.toolId === ID);
  const description = d?.description ?? '';

  it('brand_check has the agreed name, category and exact description', () => {
    expect(d?.mcpName).toBe('agentexchange.marketing.brand_check');
    expect(d?.category).toBe('marketing');
    expect(d?.annotations?.readOnlyHint).toBe(true);
    expect(description).toBe(DESCRIPTION);
  });

  it.each([
    'llama-3.3-70b on Workers AI',
    'unverified',
    'five buyer questions',
    'keep it out of category',
    'up to 24 hours',
    'does not mark it as stored',
    'served_at',
    'Built with Llama',
  ])('the description contains "%s"', (phrase) => {
    expect(description).toContain(phrase);
  });

  it('the description claims nothing about other assistants and nothing on behalf of APIbase', () => {
    expect(description).not.toContain('llama-3.1-8b');
    expect(description).not.toMatch(/assistants (name|recommend)/i);
    expect(description).not.toMatch(/verif(y|ies|ied) by APIbase/i);
    expect(description).not.toMatch(/guarantee/i);
    expect(description.endsWith(`${PAYMENT} Source: Agent Exchange.`)).toBe(true);
  });
});

describe('Agent Exchange schema', () => {
  it('accepts the sample input alone and adds no market', () => {
    const parsed = schema.parse(SAMPLE) as object;
    expect(parsed).toEqual(SAMPLE);
    expect(Object.keys(parsed)).toEqual(['brand', 'category']);
  });

  it('accepts exactly the nine markets', () => {
    for (const market of ['us', 'uk', 'de', 'jp', 'kr', 'fr', 'es', 'br', 'in']) {
      expect(schema.parse({ ...SAMPLE, market })).toEqual({ ...SAMPLE, market });
    }
    expect(schema.safeParse({ ...SAMPLE, market: 'nl' }).success).toBe(false);
  });

  it.each(['brand', 'category'] as const)(
    '%s: refuses missing, empty, blank and 101 characters; accepts 100; trims',
    (field) => {
      const { [field]: _omitted, ...without } = SAMPLE;
      expect(schema.safeParse(without).success).toBe(false);
      for (const bad of ['', '   ', 'a'.repeat(101)]) {
        expect(schema.safeParse({ ...SAMPLE, [field]: bad }).success).toBe(false);
      }
      expect(schema.safeParse({ ...SAMPLE, [field]: 'a'.repeat(100) }).success).toBe(true);
      expect(schema.parse({ ...SAMPLE, [field]: '  x  ' })).toEqual({ ...SAMPLE, [field]: 'x' });
    },
  );

  it('strips an extra key', () => {
    expect(schema.parse({ ...SAMPLE, extra: 1 })).toEqual(SAMPLE);
  });

  it('the field help is the agreed text', () => {
    const { shape } = schema as unknown as {
      shape: Record<string, { description?: string }>;
    };
    expect(shape.brand.description).toBe('Brand name to check (e.g. "Notion")');
    expect(shape.category.description).toContain('Do not write the brand name here');
    expect(shape.category.description).toBe(
      'Product category the buyer questions are about (e.g. "note-taking apps"). Do not write the brand name here: the provider keeps the brand out of the model request, and a brand written in this field reaches the model.',
    );
    expect(shape.market.description).toBe(
      'Market of the buyer questions; when omitted the provider uses us',
    );
  });
});
