import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { toolSchemas, DUTCHOPENDATA_ONE_ADDRESS } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import {
  parseUpstreamConfig,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402/config';

/** T-1072: Dutch Open Data API first batch (upstream-paid, x402 on Base). No network calls. */

const IDS = [
  'dutchopendata.address_check',
  'dutchopendata.knmi_observations',
  'dutchopendata.water_level',
];
const addressCheck = toolSchemas['dutchopendata.address_check'];
const knmi = toolSchemas['dutchopendata.knmi_observations'];
const water = toolSchemas['dutchopendata.water_level'];

describe('dutchopendata config', () => {
  const doc = parse(
    readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'),
  );

  it('upstream_pay.dutchopendata parses with the measured payTo, cap, routes and price', () => {
    const cfg = parseUpstreamConfig(doc).get('dutchopendata');
    expect(cfg).toBeDefined();
    if (!cfg) return;
    expect(cfg.rail).toBe('x402');
    expect(cfg.network).toBe('eip155:8453');
    expect(cfg.asset).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    expect(cfg.daily_cap_usd).toBe('1');
    expect(cfg.pay_to_allowlist).toEqual(['0x4aD3a61be5eF944Ec10ad7472241088C9c2770A3']);
    expect(Object.keys(cfg.tools).sort()).toEqual(IDS);
    expect(cfg.tools['dutchopendata.address_check']).toEqual({
      method: 'GET',
      url: 'https://datapercall.com/v1/adrescheck/batch',
    });
    expect(cfg.tools['dutchopendata.knmi_observations']).toEqual({
      method: 'GET',
      url: 'https://datapercall.com/v1/weather/observations/nl',
    });
    expect(cfg.tools['dutchopendata.water_level']).toEqual({
      method: 'GET',
      url: 'https://datapercall.com/v1/water-level/nl',
    });
    const rows = (doc.tools as Array<Record<string, unknown>>).filter(
      (t) => t.provider === 'dutchopendata',
    );
    expect(rows.map((r) => r.tool_id).sort()).toEqual(IDS);
    for (const id of IDS) {
      expect(upstreamToolLimits(cfg, id)).toEqual({ listedUsd: '0.005', maxUsd: '0.005' });
    }
    for (const r of rows) {
      expect(r).toMatchObject({
        price_usd: '0.007',
        upstream_cost_usd: '0.005',
        upstream_cost_model: 'upstream_402',
        cache_ttl: 0,
      });
    }
    expect(upstreamToolPriceUsd(0.005, 3000)).toBe('0.007');
  });

  it('each tool has a definition with its Data sentence and the payment wording', () => {
    const data: Record<string, string> = {
      'dutchopendata.address_check':
        'Data: BAG (Kadaster), CC0; CBS figures, where included, CBS, CC BY 4.0.',
      'dutchopendata.knmi_observations': 'Data: KNMI, CC BY 4.0.',
      'dutchopendata.water_level': 'Data: Rijkswaterstaat, public domain.',
    };
    for (const id of IDS) {
      const d = TOOL_DEFINITIONS.find((t) => t.toolId === id);
      expect(d).toBeDefined();
      expect(d?.description).toContain(data[id]);
      expect(
        d?.description.endsWith(
          'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: Dutch Open Data API.',
        ),
      ).toBe(true);
      expect(d?.description).not.toMatch(/verif|guarantee/i);
    }
    const weather = TOOL_DEFINITIONS.find((t) => t.toolId === 'dutchopendata.knmi_observations');
    expect(weather?.category).toBe('weather');
  });
});

describe('dutchopendata schemas', () => {
  it('address_check accepts one address and strips extra fields', () => {
    const r = addressCheck.safeParse({ q: 'Coolsingel 40 Rotterdam', extra: 'x' });
    expect(r.success).toBe(true);
    expect(r.data).toEqual({ q: 'Coolsingel 40 Rotterdam' });
  });

  it('address_check refuses two addresses joined by the pipe separator', () => {
    const r = addressCheck.safeParse({ q: 'Coolsingel 40 Rotterdam|1012JS 1' });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toContain(DUTCHOPENDATA_ONE_ADDRESS);
  });

  it('address_check refuses a missing, too short or too long address', () => {
    expect(addressCheck.safeParse({}).success).toBe(false);
    expect(addressCheck.safeParse({ q: 'ab' }).success).toBe(false);
    expect(addressCheck.safeParse({ q: 'a'.repeat(201) }).success).toBe(false);
    expect(addressCheck.safeParse({ q: ['1012JS 1'] }).success).toBe(false);
  });

  it('knmi_observations accepts a station and refuses an empty or missing one', () => {
    expect(knmi.safeParse({ station: 'De Bilt' }).data).toEqual({ station: 'De Bilt' });
    expect(knmi.safeParse({ station: '   ' }).success).toBe(false);
    expect(knmi.safeParse({}).success).toBe(false);
  });

  it('water_level accepts a location and refuses an empty or missing one', () => {
    expect(water.safeParse({ location: 'Lobith', lat: 1 }).data).toEqual({ location: 'Lobith' });
    expect(water.safeParse({ location: '' }).success).toBe(false);
    expect(water.safeParse({ location: 7 }).success).toBe(false);
  });
});
