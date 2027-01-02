import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ZodObject } from 'zod';

// pickX402 lives in the adapter module, which loads the startup config and the Redis client.
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/services/redis.service', () => ({}));

import { toolSchemas } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { pickX402 } from '../../src/adapters/_upstream-402';
import {
  isUpstreamPaidTool,
  parseUpstreamConfig,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402/config';

/** T-1274: PNL first batch (upstream-paid, x402 on Base). No network calls. */

const TRADERS = 'pnl.hyperliquid_top_traders';
const ULTRA = 'pnl.perps_ultra_leaderboard';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0xEc474fE25Fe72dCAc09406e38CB8b5a6838f241B';
const PAYMENT =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered.';
const DESCRIPTIONS: Record<string, string> = {
  [TRADERS]:
    "Returns PNL's ranking of Hyperliquid perpetual-futures traders by profit or loss for one period (24h, 7d or 30d), at most 20 entries: the handle and display name as PNL shows them, profit or loss per period, volume, open positions (long and short) and maximum leverage. With a market, the order changes: the traders with the largest open positions in that market come first. Traders that PNL cannot name are left out, so this is not a ranking of every Hyperliquid account. The provider states that the answer carries no wallet address. The provider's fields and values are delivered as returned, with the time of reading the answer carries, and APIbase keeps no copy. The traders are real people: to have an entry corrected or removed, write to hello@pnl.social or https://pnl.social/contact. A past result is data, not trading advice. Not financial advice. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: PNL.",
  [ULTRA]:
    "Returns PNL's Ultra board for one period (24h, 7d or 30d), at most 20 entries: perpetual-futures traders across venues, ranked by net realised profit or loss. The venues include Hyperliquid builders, Jupiter perps and paper venues, where trading is simulated and no money is won or lost; each entry names its venue, so read it before you take a profit for a real one. Each entry carries the handle as PNL shows it, profit or loss per period, volume, number of trades, maximum leverage and venue. The provider states that the answer carries no wallet address. The provider's fields and values are delivered as returned, with the time of reading the answer carries, and APIbase keeps no copy. The traders are real people: to have an entry corrected or removed, write to hello@pnl.social or https://pnl.social/contact. A past result is data, not trading advice. Not financial advice. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: PNL.",
};

const doc = parse(readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'));
const accepts = (id: string, input: unknown): boolean => toolSchemas[id].safeParse(input).success;
const help = (id: string, field: string): string | undefined =>
  (toolSchemas[id] as ZodObject).shape[field].description;
const pnlConfig = () => {
  const cfg = parseUpstreamConfig(doc).get('pnl');
  if (!cfg) throw new Error('pnl block missing');
  return cfg;
};

describe('PNL config', () => {
  it('upstream_pay.pnl parses with the measured payTo, cap 1, both routes and the price', () => {
    const cfg = pnlConfig();
    expect(cfg).toEqual({
      rail: 'x402',
      network: 'eip155:8453',
      asset: USDC,
      listed_price_usd: '0.01',
      max_price_usd: '0.01',
      daily_cap_usd: '1',
      pay_to_allowlist: [PAY_TO],
      tools: {
        [TRADERS]: { method: 'GET', url: 'https://pnl.social/x402/v1/hyperliquid/top-traders' },
        [ULTRA]: { method: 'GET', url: 'https://pnl.social/x402/v1/leaderboards/perps-ultra' },
      },
    });
    for (const id of [TRADERS, ULTRA]) {
      expect(upstreamToolLimits(cfg, id)).toEqual({ listedUsd: '0.01', maxUsd: '0.01' });
    }
    expect(upstreamToolPriceUsd(0.01, 3000)).toBe('0.013');
  });

  it('the provider has exactly two tool rows, price 0.013, cost 0.01, cache_ttl 0', () => {
    const rows = (doc.tools as Array<Record<string, unknown>>).filter((t) => t.provider === 'pnl');
    expect(rows.map((r) => r.tool_id)).toEqual([TRADERS, ULTRA]);
    for (const row of rows) {
      expect(row).toMatchObject({
        price_usd: '0.013',
        upstream_cost_usd: '0.01',
        upstream_cost_model: 'upstream_402',
        cache_ttl: 0,
      });
    }
  });

  it.each([TRADERS, ULTRA])('%s is an upstream-paid tool', (id) => {
    expect(isUpstreamPaidTool(id)).toBe(true);
  });

  it.each(['Base first', 'Solana first'])('pickX402 takes the Base offer (%s)', (order) => {
    const base = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: USDC,
      amount: '10000',
      payTo: PAY_TO,
      maxTimeoutSeconds: 60,
    };
    const solana = {
      ...base,
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      payTo: '11111111111111111111111111111111',
    };
    const accepts = order === 'Base first' ? [base, solana] : [solana, base];
    expect(pickX402({ x402Version: 2, accepts }, pnlConfig(), '0.01')).toEqual({
      ok: true,
      choice: base,
    });
  });
});

describe('PNL definitions', () => {
  const description = (id: string): string =>
    TOOL_DEFINITIONS.find((t) => t.toolId === id)?.description ?? '';

  it.each([
    { id: TRADERS, mcpName: 'pnl.crypto.hyperliquid_top_traders' },
    { id: ULTRA, mcpName: 'pnl.crypto.perps_ultra_leaderboard' },
  ])('$id carries the exact description, the contact and the payment sentence', (t) => {
    const d = TOOL_DEFINITIONS.find((x) => x.toolId === t.id);
    expect(d?.mcpName).toBe(t.mcpName);
    expect(d?.category).toBe('crypto');
    expect(d?.annotations?.readOnlyHint).toBe(true);
    expect(d?.description).toBe(DESCRIPTIONS[t.id]);
    expect(d?.description).toContain('APIbase keeps no copy');
    expect(d?.description).toContain('hello@pnl.social');
    expect(d?.description).toContain('Not financial advice');
    expect(d?.description.endsWith(`${PAYMENT} Source: PNL.`)).toBe(true);
    expect(d?.description).not.toMatch(/verif/i);
    expect(d?.description).not.toMatch(/guarantee/i);
  });

  it('hyperliquid_top_traders says what a market changes and who is left out', () => {
    expect(description(TRADERS)).toContain('largest open positions');
    expect(description(TRADERS)).toContain('left out');
  });

  it('perps_ultra_leaderboard says that paper venues are in the board', () => {
    expect(description(ULTRA)).toContain('paper venues');
    expect(description(ULTRA)).toContain('net realised');
    expect(description(ULTRA)).toContain('each entry names its venue');
  });
});

describe('PNL schemas', () => {
  it.each([
    { window: '24h' },
    { window: '24h', limit: 3, market: 'BTC' },
    { window: '24h', limit: 3, market: 'xyz:GOLD' },
  ])('hyperliquid_top_traders accepts %j unchanged', (input) => {
    expect(toolSchemas[TRADERS].parse(input)).toEqual(input);
  });

  it.each([
    {},
    { window: '1d' },
    { window: '24h', limit: 0 },
    { window: '24h', limit: 21 },
    { window: '24h', limit: 2.5 },
    { window: '24h', market: 'BTC-USD' },
    { window: '24h', market: 'A'.repeat(25) },
  ])('hyperliquid_top_traders refuses %j', (input) => {
    expect(accepts(TRADERS, input)).toBe(false);
  });

  it.each([{ window: '7d' }, { window: '7d', limit: 20 }])(
    'perps_ultra_leaderboard accepts %j unchanged',
    (input) => {
      expect(toolSchemas[ULTRA].parse(input)).toEqual(input);
    },
  );

  it.each([{}, { window: '1d' }])('perps_ultra_leaderboard refuses %j', (input) => {
    expect(accepts(ULTRA, input)).toBe(false);
  });

  it('perps_ultra_leaderboard strips market', () => {
    expect(toolSchemas[ULTRA].parse({ window: '7d', market: 'BTC' })).toEqual({ window: '7d' });
  });

  it.each([TRADERS, ULTRA])('%s adds no default: only window in, only window out', (id) => {
    expect(Object.keys(toolSchemas[id].parse({ window: '24h' }) as object)).toEqual(['window']);
  });

  it('the field helps state the provider behaviour', () => {
    expect(help(TRADERS, 'market')).toContain('come first');
    for (const id of [TRADERS, ULTRA]) {
      expect(help(id, 'window')).toBe('Ranking period: 24h, 7d or 30d');
      expect(help(id, 'limit')).toBe(
        'Number of traders to return, 1 to 20; when omitted the provider uses 20',
      );
    }
  });
});
