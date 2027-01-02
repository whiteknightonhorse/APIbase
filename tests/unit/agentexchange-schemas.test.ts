import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

// pickX402 lives next to the adapter class, whose base class opens Redis through the app config.
jest.mock('../../src/services/redis.service', () => ({}));

import { toolSchemas } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import {
  isUpstreamPaidTool,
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
      tools: expect.objectContaining({
        [ID]: { method: 'GET', url: 'https://store.agentexchange.work/brands/check' },
      }),
    });
    if (!cfg) return;
    expect(upstreamToolLimits(cfg, ID)).toEqual({ listedUsd: '0.05', maxUsd: '0.05' });
  });

  it('has exactly one brand_check row, priced 0.065 = upstreamToolPriceUsd(0.05, 3000)', () => {
    const rows = (doc.tools as Array<Record<string, unknown>>).filter((t) => t.tool_id === ID);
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

/** T-1313: tools two and three, truck cost per mile and latest block number. */

const TRUCK = 'agentexchange.truck_cpm';
const BLOCK = 'agentexchange.block_number';
const NEW_TOOLS = [
  {
    id: TRUCK,
    mcpName: 'agentexchange.logistics.truck_cpm',
    category: 'logistics',
    url: 'https://store.agentexchange.work/truck/cpm',
    amount: '10000',
    listed: '0.01',
    price: '0.013',
    description:
      "Computes a trucking operation's cost per mile from the miles driven per year and your cost inputs: truck payment, insurance, other monthly costs, fuel price, miles per gallon, maintenance and tires. Returns the total cost per mile, its parts (fixed, fuel, maintenance, tires, other) and a minimum rate per mile, which the provider computes as the total times 1.15: a fixed margin, not a market rate. Only annual_miles is required. For each input you leave out, the provider uses its own default (truck payment 2200, insurance 1100 and other costs 500 USD per month, 6.5 miles per gallon, maintenance 0.18 and tires 0.04 USD per mile), and the inputs field of the answer shows the values used. Without fuel_price the provider uses the latest U.S. on-highway diesel price of the EIA, or a fixed 3.90 USD per gallon when it cannot read the EIA; the fuel_price_source field of the answer says which. An estimate from your inputs, not financial advice. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: Agent Exchange.",
  },
  {
    id: BLOCK,
    mcpName: 'agentexchange.crypto.block_number',
    category: 'crypto',
    url: 'https://store.agentexchange.work/chain/block-number',
    amount: '1000',
    listed: '0.001',
    price: '0.002',
    description:
      "Returns the latest block number (eth_blockNumber) of one chain: base, ethereum, optimism, polygon or gnosis. The provider states that it reads nodes of the chain's own network, that the answer carries chain, block_number, block_time and the age of the block in seconds, and that it refuses the call and does not charge when its latest block is old. APIbase keeps no copy, so every call is a new reading. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: Agent Exchange.",
  },
];
const truck = toolSchemas[TRUCK];
const block = toolSchemas[BLOCK];
const helpOf = (s: unknown): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries((s as { shape: Record<string, { description?: string }> }).shape).map(
      ([k, v]) => [k, v.description],
    ),
  );

describe('Agent Exchange truck_cpm and block_number config', () => {
  const cfg = parseUpstreamConfig(doc).get('agentexchange');
  if (!cfg) throw new Error('agentexchange block missing');

  it('the block parses with three tools, each with its own limits, and the same payTo and cap', () => {
    expect(Object.keys(cfg.tools)).toEqual([ID, TRUCK, BLOCK]);
    expect(upstreamToolLimits(cfg, TRUCK)).toEqual({ listedUsd: '0.01', maxUsd: '0.01' });
    expect(upstreamToolLimits(cfg, BLOCK)).toEqual({ listedUsd: '0.001', maxUsd: '0.001' });
    expect(upstreamToolLimits(cfg, ID)).toEqual({ listedUsd: '0.05', maxUsd: '0.05' });
    expect(cfg.pay_to_allowlist).toEqual([PAY_TO]);
    expect(cfg.daily_cap_usd).toBe('1');
  });

  it.each(NEW_TOOLS)('$id: route, price $price, cache_ttl 0, upstream-paid', (t) => {
    expect(cfg.tools[t.id]).toMatchObject({ method: 'GET', url: t.url });
    const rows = (doc.tools as Array<Record<string, unknown>>).filter((r) => r.tool_id === t.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'agentexchange',
      price_usd: t.price,
      upstream_cost_usd: t.listed,
      upstream_cost_model: 'upstream_402',
      cache_ttl: 0,
    });
    expect(upstreamToolPriceUsd(Number(t.listed), 3000)).toBe(t.price);
    expect(isUpstreamPaidTool(t.id)).toBe(true);
  });

  const offers = (amount: string) => {
    const base = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: USDC_BASE,
      amount,
      payTo: PAY_TO,
      maxTimeoutSeconds: 300,
    };
    const solana = {
      ...base,
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      payTo: '2147pBT4LxoszjvLeGRxyVzpRnMi986VH3FAoprSs8Ez',
    };
    return { base, solana };
  };

  it.each(NEW_TOOLS)('$id: pickX402 takes the Base offer of $amount, not the Solana one', (t) => {
    const { base, solana } = offers(t.amount);
    const { maxUsd } = upstreamToolLimits(cfg, t.id);
    for (const accepts of [
      [base, solana],
      [solana, base],
    ]) {
      expect(pickX402({ x402Version: 2, accepts }, cfg, maxUsd)).toEqual({
        ok: true,
        choice: base,
      });
    }
  });

  it('block_number: pickX402 refuses amount 10000 with max 0.001', () => {
    const { base, solana } = offers('10000');
    const { maxUsd } = upstreamToolLimits(cfg, BLOCK);
    expect(pickX402({ x402Version: 2, accepts: [base, solana] }, cfg, maxUsd)).toEqual({
      ok: false,
      refusal: 'upstream_price_exceeded',
    });
  });
});

describe('Agent Exchange truck_cpm and block_number definitions', () => {
  const textOf = (id: string): string =>
    TOOL_DEFINITIONS.find((t) => t.toolId === id)?.description ?? '';

  it.each(NEW_TOOLS)('$id has the agreed name, category and exact description', (t) => {
    const d = TOOL_DEFINITIONS.find((x) => x.toolId === t.id);
    expect(d?.mcpName).toBe(t.mcpName);
    expect(d?.category).toBe(t.category);
    expect(d?.annotations?.readOnlyHint).toBe(true);
    expect(d?.description).toBe(t.description);
    expect(textOf(t.id).endsWith(`${PAYMENT} Source: Agent Exchange.`)).toBe(true);
    expect(textOf(t.id)).not.toMatch(/guarantee/i);
    expect(textOf(t.id)).not.toMatch(/real.?time/i);
  });

  it.each([
    [TRUCK, 'times 1.15'],
    [TRUCK, 'not a market rate'],
    [TRUCK, '3.90'],
    [TRUCK, 'fuel_price_source'],
    [BLOCK, 'The provider states'],
    [BLOCK, 'APIbase keeps no copy'],
  ])('%s: the description contains "%s"', (id, phrase) => {
    expect(textOf(id)).toContain(phrase);
  });
});

describe('Agent Exchange truck_cpm schema', () => {
  const ALL = {
    annual_miles: 110000,
    truck_payment_mo: 0,
    insurance_mo: 0,
    other_mo: 0,
    fuel_price: 4.1,
    mpg: 0.1,
    maintenance_cpm: 0,
    tires_cpm: 0,
  };

  it('accepts annual_miles alone and adds no other field', () => {
    expect(Object.entries(truck.parse({ annual_miles: 110000 }) as object)).toEqual([
      ['annual_miles', 110000],
    ]);
  });

  it('accepts all eight fields, the lower bounds included', () => {
    expect(truck.parse(ALL)).toEqual(ALL);
  });

  it.each([
    {},
    { annual_miles: 0 },
    { annual_miles: -1 },
    { annual_miles: 'abc' },
    { annual_miles: 110000, mpg: 0 },
    { annual_miles: 110000, fuel_price: 0 },
    { annual_miles: 110000, truck_payment_mo: -1 },
    { annual_miles: 110000, insurance_mo: -1 },
    { annual_miles: 110000, other_mo: -1 },
    { annual_miles: 110000, maintenance_cpm: -1 },
    { annual_miles: 110000, tires_cpm: -1 },
  ])('refuses %j', (input) => {
    expect(truck.safeParse(input).success).toBe(false);
  });

  it('refuses a number that is not finite', () => {
    expect(truck.safeParse({ annual_miles: Infinity }).success).toBe(false);
  });

  it('strips an extra key', () => {
    expect(truck.parse({ ...ALL, extra: 1 })).toEqual(ALL);
  });

  it('the field help is the agreed text', () => {
    expect(helpOf(truck)).toEqual({
      annual_miles: 'Miles driven per year, above 0 (e.g. 110000)',
      truck_payment_mo: 'Truck payment in USD per month; when omitted the provider uses 2200',
      insurance_mo: 'Insurance in USD per month; when omitted the provider uses 1100',
      other_mo: 'Other costs in USD per month, such as permits; when omitted the provider uses 500',
      fuel_price:
        'Diesel price in USD per gallon; when omitted the provider uses the latest EIA U.S. on-highway diesel price',
      mpg: 'Miles per gallon; when omitted the provider uses 6.5',
      maintenance_cpm: 'Maintenance in USD per mile; when omitted the provider uses 0.18',
      tires_cpm: 'Tires in USD per mile; when omitted the provider uses 0.04',
    });
  });
});

describe('Agent Exchange block_number schema', () => {
  it.each(['base', 'ethereum', 'optimism', 'polygon', 'gnosis'])('accepts chain %s', (chain) => {
    expect(block.parse({ chain })).toEqual({ chain });
  });

  it.each([{}, { chain: 'arbitrum' }, { chain: 'Base' }])('refuses %j', (input) => {
    expect(block.safeParse(input).success).toBe(false);
  });

  it('strips an extra key', () => {
    expect(block.parse({ chain: 'base', extra: 1 })).toEqual({ chain: 'base' });
  });

  it('the field help is the agreed text', () => {
    expect(helpOf(block)).toEqual({
      chain: 'Chain to read: base, ethereum, optimism, polygon or gnosis',
    });
  });
});
