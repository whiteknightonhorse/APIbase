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

/** T-1242: LastWin Studio AI first batch (upstream-paid, x402 on Base, two hosts). No network calls. */

const COMPANY = 'lastwin.company_by_domain';
const DAYS = 'lastwin.joint_business_days';
const OVERLAP = 'lastwinoverlap.work_hours_overlap';
const PAYMENT =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered.';
const DESCRIPTIONS: Record<string, string> = {
  [COMPANY]:
    "Looks up one public website host in the provider's dated edition of company links and returns the candidate legal entities for it: legal name, LEI, jurisdiction, entity and registration status, last update, Wikidata items and the registry URL, with a decision field (one_candidate, review_other_ids or multiple_candidates). The identifiers come from GLEIF and Wikidata. The edition was dated 2026-12-26 when this tool was listed; the provider replaces it without a fixed schedule, the snapshot field of the answer carries its date, and the provider's free file lists the current edition of each of its services: https://lastwin-replay.vocaotri789.chatgpt.site/editions.json. A candidate is not proof of ownership; the notice field of the answer says what to check before relying on it. A host outside the edition is refused by the provider before payment and you are not charged; the provider's free coverage file lists every host it knows: https://lastwin-replay.vocaotri789.chatgpt.site/company-coverage.json. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: LastWin Studio AI.",
  [DAYS]:
    "Adds or subtracts 1 to 90 business days from a start date on the joint calendar of the regions you select, and returns the due date with a day-by-day trace of weekends and closures. Calendars: GB-EW, GB-SCT and GB-NIR (the three UK calendars), US-OPM (US federal offices), JP (Japan), JP-BOJ (Bank of Japan), SG (Singapore) and TARGET. A date is skipped when any selected calendar is closed, and the start date itself never counts. Coverage is 2026 and 2027 only: a start date outside them is refused before payment, and when the result would leave them the call fails and you are not charged. The answer lists the provider's sources and a notice, and its edition field carries the date of the calendar data (2026-12-27 when this tool was listed). Dates are nominal local dates; confirm a critical deadline with the responsible organisation. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: LastWin Studio AI.",
  [OVERLAP]:
    "Compares work hours in two to six IANA time zones over 1 to 14 UTC days and returns the shared ranges in UTC, suggested meeting starts, the daylight-saving transitions in the period and, when the schedules do not meet, the smallest shift changes the provider finds. It works from the zones and hours you give and reads no calendar. Without hours the provider uses 09:00 to 17:00, Monday to Friday, in every zone; without a start date it uses the next UTC day. The provider accepts start dates from 2024-01-01 to two years ahead. The result is the provider's computation and carries no source list. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: LastWin Studio AI.",
};

const doc = parse(readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'));
const accepts = (id: string, input: unknown): boolean => toolSchemas[id].safeParse(input).success;
const without = (input: Record<string, unknown>, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(input).filter(([k]) => k !== key));

describe('LastWin config', () => {
  it.each([
    {
      provider: 'lastwin',
      listed: '0.01',
      price: '0.013',
      tools: {
        [COMPANY]: {
          method: 'GET',
          url: 'https://lastwin-replay.vocaotri789.chatgpt.site/v1/company-enrichment',
        },
        [DAYS]: {
          method: 'GET',
          url: 'https://lastwin-replay.vocaotri789.chatgpt.site/v1/joint-business-days',
        },
      },
    },
    {
      provider: 'lastwinoverlap',
      listed: '0.02',
      price: '0.026',
      tools: {
        [OVERLAP]: {
          method: 'GET',
          url: 'https://lastwin-overlap.worker.beacon.host/v1/windows',
        },
      },
    },
  ])(
    'upstream_pay.$provider parses with the measured payTo, cap, routes and prices',
    ({ provider, listed, price, tools }) => {
      const cfg = parseUpstreamConfig(doc).get(provider);
      if (!cfg) throw new Error(`${provider} block missing`);
      expect(cfg).toEqual({
        rail: 'x402',
        network: 'eip155:8453',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        listed_price_usd: listed,
        max_price_usd: listed,
        daily_cap_usd: '0.5',
        pay_to_allowlist: ['0x378AaE836e4B99FCAe6181C929ABb262346C141C'],
        tools,
      });
      const rows = (doc.tools as Array<Record<string, unknown>>).filter(
        (t) => t.provider === provider,
      );
      expect(rows.map((r) => r.tool_id)).toEqual(Object.keys(tools));
      for (const row of rows) {
        expect(upstreamToolLimits(cfg, String(row.tool_id))).toEqual({
          listedUsd: listed,
          maxUsd: listed,
        });
        expect(row).toMatchObject({
          price_usd: price,
          upstream_cost_usd: listed,
          upstream_cost_model: 'upstream_402',
          cache_ttl: 0,
        });
      }
    },
  );

  it('the two daily caps sum to at most $1, the operator limit for the seller', () => {
    const all = parseUpstreamConfig(doc);
    const caps = ['lastwin', 'lastwinoverlap'].map((p) => Number(all.get(p)?.daily_cap_usd));
    expect(caps[0] + caps[1]).toBeLessThanOrEqual(1);
  });

  it('prices are 0.013 for a listed 0.01 and 0.026 for a listed 0.02', () => {
    expect(upstreamToolPriceUsd(0.01, 3000)).toBe('0.013');
    expect(upstreamToolPriceUsd(0.02, 3000)).toBe('0.026');
  });
});

describe('LastWin definitions', () => {
  const describedAs = (id: string): string =>
    TOOL_DEFINITIONS.find((t) => t.toolId === id)?.description ?? '';

  it.each([
    [COMPANY, 'lastwin.business.company_by_domain'],
    [DAYS, 'lastwin.business.joint_business_days'],
    [OVERLAP, 'lastwinoverlap.business.work_hours_overlap'],
  ])('%s has the agreed name, category and exact description', (id, mcpName) => {
    const d = TOOL_DEFINITIONS.find((t) => t.toolId === id);
    expect(d?.mcpName).toBe(mcpName);
    expect(d?.category).toBe('business');
    expect(d?.annotations?.readOnlyHint).toBe(true);
    expect(d?.description).toBe(DESCRIPTIONS[id]);
    expect(d?.description.endsWith(`${PAYMENT} Source: LastWin Studio AI.`)).toBe(true);
    expect(d?.description).not.toMatch(/verif/i);
    expect(d?.description).not.toMatch(/guarantee/i);
  });

  it('company_by_domain says a candidate is no proof and names the two free files', () => {
    const text = describedAs(COMPANY);
    expect(text).toContain('not proof of ownership');
    expect(text).toContain('company-coverage.json');
    expect(text).toContain('editions.json');
    expect(text).not.toContain('frozen');
  });

  it('joint_business_days states its coverage and where the edition date is', () => {
    expect(describedAs(DAYS)).toContain('2026 and 2027 only');
    expect(describedAs(DAYS)).toContain('edition field');
  });

  it('work_hours_overlap says it reads no calendar and carries no source list', () => {
    expect(describedAs(OVERLAP)).toContain('reads no calendar');
    expect(describedAs(OVERLAP)).toContain('no source list');
    expect(describedAs(OVERLAP)).not.toContain('2027');
  });
});

describe('lastwin.company_by_domain schema', () => {
  it('accepts siemens.com and strips format', () => {
    expect(toolSchemas[COMPANY].parse({ domain: 'siemens.com', format: 'json' })).toEqual({
      domain: 'siemens.com',
    });
  });

  it('accepts a domain of 253 characters', () => {
    const domain = `${'a'.repeat(249)}.com`;
    expect(domain).toHaveLength(253);
    expect(accepts(COMPANY, { domain })).toBe(true);
  });

  it.each([
    ['an empty object', {}],
    ['an empty domain', { domain: '' }],
    ['a name without a dot', { domain: 'abc' }],
    ['a URL', { domain: 'https://siemens.com' }],
    ['a domain of 254 characters', { domain: `${'a'.repeat(250)}.com` }],
  ])('refuses %s', (_name, input) => {
    expect(accepts(COMPANY, input)).toBe(false);
  });
});

describe('lastwin.joint_business_days schema', () => {
  const SAMPLE = { anchor: '2026-12-30', days: 2, calendars: 'GB-EW,JP-BOJ' };

  it('accepts the sample alone, and the parsed object has no direction', () => {
    const parsed = toolSchemas[DAYS].parse(SAMPLE);
    expect(parsed).toEqual(SAMPLE);
    expect(parsed).not.toHaveProperty('direction');
  });

  it('accepts the sample with direction before', () => {
    const input = { ...SAMPLE, direction: 'before' };
    expect(toolSchemas[DAYS].parse(input)).toEqual(input);
  });

  it('accepts all eight calendar codes at once (46 characters)', () => {
    const calendars = 'GB-EW,GB-SCT,GB-NIR,US-OPM,JP,JP-BOJ,SG,TARGET';
    expect(calendars).toHaveLength(46);
    expect(accepts(DAYS, { ...SAMPLE, calendars })).toBe(true);
  });

  it.each([
    ['an empty object', {}],
    ['a missing anchor', without(SAMPLE, 'anchor')],
    ['a missing days', without(SAMPLE, 'days')],
    ['a missing calendars', without(SAMPLE, 'calendars')],
    ['anchor 2028-01-03', { ...SAMPLE, anchor: '2028-01-03' }],
    ['days 0', { ...SAMPLE, days: 0 }],
    ['days 91', { ...SAMPLE, days: 91 }],
    ['a repeated calendar', { ...SAMPLE, calendars: 'GB-EW,GB-EW' }],
    ['an unknown calendar', { ...SAMPLE, calendars: 'FR' }],
    ['direction up', { ...SAMPLE, direction: 'up' }],
  ])('refuses %s', (_name, input) => {
    expect(accepts(DAYS, input)).toBe(false);
  });
});

describe('lastwinoverlap.work_hours_overlap schema', () => {
  const ZONES = { zones: 'Europe/Berlin,America/New_York' };

  it('accepts zones alone and adds no other field', () => {
    expect(Object.keys(toolSchemas[OVERLAP].parse(ZONES) as object)).toEqual(['zones']);
  });

  it('accepts zones with start, days, minutes and hours', () => {
    const input = {
      ...ZONES,
      start: '2027-01-12',
      days: 1,
      minutes: 60,
      hours: '0900-1700@12345,0800-1600@12345',
    };
    expect(toolSchemas[OVERLAP].parse(input)).toEqual(input);
  });

  it.each([
    ['an empty object', {}],
    ['one zone', { zones: 'Europe/Berlin' }],
    ['seven zones', { zones: Array(7).fill('Europe/Berlin').join(',') }],
    ['days 15', { ...ZONES, days: 15 }],
    ['minutes 20', { ...ZONES, minutes: 20 }],
    ['hours 9-17', { ...ZONES, hours: '9-17' }],
  ])('refuses %s', (_name, input) => {
    expect(accepts(OVERLAP, input)).toBe(false);
  });
});
