import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ZodObject } from 'zod';

// pickX402 lives in the adapter module, which loads the startup config and the Redis client.
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/services/redis.service', () => ({}));

import { toolSchemas } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { zod3Issues } from '../../src/utils/zod3-errors';
import { pickX402 } from '../../src/adapters/_upstream-402';
import {
  isUpstreamPaidTool,
  parseUpstreamConfig,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402/config';

/** T-1312: RICHTEG first batch (upstream-paid, x402 on Base). No network calls. */

const JOURNEY = 'richteg.journey_plan';
const COMPANY = 'richteg.company_lookup';
const VIGNETTES = 'richteg.vignettes';
const IDS = [JOURNEY, COMPANY, VIGNETTES];
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x35fEd6b770805F9B6b30063ca5Af79a375760B6E';
const PAYMENT =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered.';
const DESCRIPTIONS: Record<string, string> = {
  [JOURNEY]:
    "Plans a public-transport journey between two places in Europe from published timetables and returns up to 5 connections: departure and arrival time, duration, changes and every leg with its line or train number, operator and stops, and fare estimates where the provider has a tariff, marked as estimates. Coverage is fullest in Czechia (all passenger trains, Prague city transport, the buses of the national timetable) and Slovakia (all passenger trains, Bratislava city transport); it also holds the trains of more than 20 other European countries and the FlixBus network. It differs by country: in Germany, for example, long-distance trains and only the regional trains that reach Czech stations, in Italy only South Tyrol, and most city transport outside Czechia is missing. The coverage and limitations fields of each answer say what was searched; a connection outside that data is not found, and inside it the earliest one can be missed too: in one measured case (Prague to Salzburg) the connection returned was all-rail, while a coach and train connection on operators the provider lists left and arrived about an hour earlier. So the first connection returned is not always the earliest one that exists; compare another timetable when the earliest arrival matters. All times are Central European time with the UTC offset. The answer is large (one measured answer was 43 KB), so send limit 1 when one connection is enough. Each answer lists its sources with their licences in the sources field (for example FlixBus under ODbL); keep that list with the data when you show it or pass it on. Timetable data, not a ticket or a booking. The provider's terms apply to your use of the data: https://richteg.com/terms/. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: RICHTEG.",
  [COMPANY]:
    "Looks up one company in official company registers and returns its record: registered name, registry id, legal form, status and address and, where the register has them, VAT id, industry codes, size band, share capital, corporate owners and the LEI with parent companies. Search by name with country, by national registry id with country, by VAT id or by LEI; a call with none of these is refused before payment. Registers the provider reads directly: Czechia, Slovakia, France, Norway, Finland, Estonia, Latvia, Ireland, Cyprus, Slovenia, Belgium, Croatia, the United Kingdom, Ukraine, Moldova, Hong Kong, Israel, Japan, Singapore and Taiwan, each with the limits the coverage field of the answer states. In Poland, Romania, Bulgaria and Italy a company is found by its number, and by name only when it holds an LEI; elsewhere only companies with an LEI are found; German companies without an LEI come from an open copy of 2017 to 2019, so whether such a firm still exists is not known. A name can match several companies: the match field says how the result was chosen and alternatives lists the others, so compare the registry id before you rely on the record. The record is what the register published, not proof of who you are dealing with. Registers also hold sole traders, who are people. The provider's terms allow a search by a person's name only to vet a business counterparty, that is, to check who stands behind a company you deal with or are about to deal with; any other use, such as profiling private individuals, marketing or tracing people, is forbidden. Where an answer contains personal data, for example the names of company officers, you are responsible for having a lawful purpose for using it. The provider does not charge for a company it does not find, and then you are not charged either. Each answer lists its sources with their licences in the sources field; keep that list with the data when you show it or pass it on. The provider's terms apply to your use of the data: https://richteg.com/terms/. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: RICHTEG.",
  [VIGNETTES]:
    "Lists the motorway vignettes a car (up to 3.5 t) or a motorcycle needs for a trip. Give the countries on the route, or two towns: then the provider works out the countries and offers other routes to compare. A call with neither is refused before payment. With the first and the last day on toll roads it returns, for each country, whether a vignette is required and the cheapest set of official time-based vignettes that covers every day: product, validity dates, price and currency, the operator, its official e-shop and the page the price was read from. Vignettes are covered for Czechia, Slovakia, Hungary, Austria, Slovenia, Romania, Bulgaria and Switzerland; for other countries, such as Germany, Poland, Croatia, Italy and France, the answer carries toll notes only. Where a price rests on something other than the operator's price list, the price_note of that entry says so; check the official shop before you pay. The tool sells no vignette. Each answer lists its sources in the sources field; keep that list with the data when you show it or pass it on. The provider's terms apply to your use of the data: https://richteg.com/terms/. APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: RICHTEG.",
};

const doc = parse(readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'));
const accepts = (id: string, input: unknown): boolean => toolSchemas[id].safeParse(input).success;
const shapeOf = (id: string) => (toolSchemas[id] as ZodObject).shape;
/** Messages as the pre-payment check returns them to the buyer. */
const refusals = (id: string, input: unknown): string[] => {
  const r = toolSchemas[id].safeParse(input);
  return r.success ? [] : zod3Issues(r.error.issues, toolSchemas[id], input).map((i) => i.message);
};
const richtegConfig = () => {
  const cfg = parseUpstreamConfig(doc).get('richteg');
  if (!cfg) throw new Error('richteg block missing');
  return cfg;
};

describe('RICHTEG config', () => {
  it('upstream_pay.richteg parses with the measured payTo, cap 1 and three routes', () => {
    const cfg = richtegConfig();
    expect(cfg).toEqual({
      rail: 'x402',
      network: 'eip155:8453',
      asset: USDC,
      listed_price_usd: '0.01',
      max_price_usd: '0.01',
      daily_cap_usd: '1',
      pay_to_allowlist: [PAY_TO],
      tools: {
        [JOURNEY]: { method: 'GET', url: 'https://richteg.com/v1/cz/transit/journey' },
        [COMPANY]: { method: 'GET', url: 'https://richteg.com/v1/eu/company/enrich' },
        [VIGNETTES]: {
          method: 'GET',
          url: 'https://richteg.com/v1/eu/road/vignettes',
          listed_price_usd: '0.005',
          max_price_usd: '0.005',
        },
      },
    });
    for (const t of Object.values(cfg.tools)) {
      expect(new URL(t.url).origin).toBe('https://richteg.com');
    }
  });

  it.each([
    { id: JOURNEY, usd: '0.01' },
    { id: COMPANY, usd: '0.01' },
    { id: VIGNETTES, usd: '0.005' },
  ])('upstreamToolLimits of $id is $usd/$usd', ({ id, usd }) => {
    expect(upstreamToolLimits(richtegConfig(), id)).toEqual({ listedUsd: usd, maxUsd: usd });
  });

  it('upstreamToolPriceUsd gives 0.013 for 0.01 and 0.007 for 0.005', () => {
    expect(upstreamToolPriceUsd(0.01, 3000)).toBe('0.013');
    expect(upstreamToolPriceUsd(0.005, 3000)).toBe('0.007');
  });

  it('the provider has exactly three tool rows with their price, cost and cache_ttl 0', () => {
    const rows = (doc.tools as Array<Record<string, unknown>>).filter(
      (t) => t.provider === 'richteg',
    );
    expect(rows.map((r) => [r.tool_id, r.price_usd, r.upstream_cost_usd])).toEqual([
      [JOURNEY, '0.013', '0.01'],
      [COMPANY, '0.013', '0.01'],
      [VIGNETTES, '0.007', '0.005'],
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ upstream_cost_model: 'upstream_402', cache_ttl: 0 });
    }
  });

  it.each(IDS)('%s is an upstream-paid tool', (id) => {
    expect(isUpstreamPaidTool(id)).toBe(true);
  });

  it('pickX402 takes the Base offer within the max price of the tool and refuses one above it', () => {
    const offer = (amount: string) => ({
      scheme: 'exact',
      network: 'eip155:8453',
      asset: USDC,
      amount,
      payTo: PAY_TO,
      maxTimeoutSeconds: 120,
    });
    const pick = (amount: string, id: string) =>
      pickX402(
        { x402Version: 2, accepts: [offer(amount)] },
        richtegConfig(),
        upstreamToolLimits(richtegConfig(), id).maxUsd,
      );
    expect(pick('10000', JOURNEY)).toEqual({ ok: true, choice: offer('10000') });
    expect(pick('10000', COMPANY)).toEqual({ ok: true, choice: offer('10000') });
    expect(pick('5000', VIGNETTES)).toEqual({ ok: true, choice: offer('5000') });
    expect(pick('10000', VIGNETTES)).toEqual({ ok: false, refusal: 'upstream_price_exceeded' });
  });
});

describe('RICHTEG definitions', () => {
  const description = (id: string): string =>
    TOOL_DEFINITIONS.find((t) => t.toolId === id)?.description ?? '';

  it.each([
    { id: JOURNEY, mcpName: 'richteg.travel.journey_plan', category: 'travel' },
    { id: COMPANY, mcpName: 'richteg.business.company_lookup', category: 'business' },
    { id: VIGNETTES, mcpName: 'richteg.travel.vignettes', category: 'travel' },
  ])('$id carries the exact description, the terms link and the payment sentence', (t) => {
    const d = TOOL_DEFINITIONS.find((x) => x.toolId === t.id);
    expect(d?.mcpName).toBe(t.mcpName);
    expect(d?.category).toBe(t.category);
    expect(d?.annotations?.readOnlyHint).toBe(true);
    expect(d?.description).toBe(DESCRIPTIONS[t.id]);
    expect(d?.description.endsWith(`${PAYMENT} Source: RICHTEG.`)).toBe(true);
    expect(d?.description).toContain('sources field');
    expect(d?.description).toContain('https://richteg.com/terms/');
    expect(d?.description).not.toMatch(/verif/i);
    expect(d?.description).not.toMatch(/guarantee/i);
    expect(d?.description).not.toMatch(/real.?time/i);
  });

  it('journey_plan says that an earlier connection can be missed, the size and what it is not', () => {
    for (const s of [
      'not always the earliest',
      'a coach and train connection',
      '43 KB',
      'not a ticket',
    ]) {
      expect(description(JOURNEY)).toContain(s);
    }
  });

  it('company_lookup passes on the person-name rule and the limits of the record', () => {
    for (const s of [
      'only to vet a business counterparty',
      'lawful purpose',
      'refused before payment',
      '2017 to 2019',
      'not proof',
    ]) {
      expect(description(COMPANY)).toContain(s);
    }
    expect(description(COMPANY)).not.toContain('only for vetting');
  });

  it('vignettes names price_note, sells nothing and refuses an empty call before payment', () => {
    for (const s of ['price_note', 'sells no vignette', 'refused before payment']) {
      expect(description(VIGNETTES)).toContain(s);
    }
  });
});

describe('RICHTEG journey_plan schema', () => {
  const base = { from: 'Praha hl.n.', to: 'Salzburg' };

  it('accepts from and to alone and adds no default', () => {
    const parsed = toolSchemas[JOURNEY].parse(base);
    expect(parsed).toEqual(base);
    expect(Object.keys(parsed as object)).toEqual(['from', 'to']);
  });

  it('accepts every wired field unchanged', () => {
    const input = { ...base, date: '2027-01-14', time: '09:00', limit: 1, mode: 'rail,bus' };
    expect(toolSchemas[JOURNEY].parse(input)).toEqual(input);
  });

  it.each([
    {},
    { from: 'Praha hl.n.' },
    { ...base, from: '' },
    { ...base, from: 'a'.repeat(121) },
    { ...base, date: '14.01.2027' },
    { ...base, time: '9:00' },
    { ...base, time: '24:00' },
    { ...base, limit: 0 },
    { ...base, limit: 6 },
    { ...base, limit: 1.5 },
    { ...base, mode: 'car' },
    { ...base, mode: 'rail,' },
  ])('refuses %j', (input) => {
    expect(accepts(JOURNEY, input)).toBe(false);
  });

  it('strips from_id, to_id, planning and free_trial', () => {
    const extra = { from_id: 'a', to_id: 'b', planning: 'x', free_trial: 1 };
    expect(toolSchemas[JOURNEY].parse({ ...base, ...extra })).toEqual(base);
  });
});

describe('RICHTEG company_lookup schema', () => {
  it.each([
    { name: 'Skoda Auto', country: 'CZ' },
    { name: 'Skoda Auto' },
    { registry_id: '00177041', country: 'CZ' },
    { vat_id: 'CZ00177041' },
    { lei: '529900I8XOZDM4ZQSQ21' },
  ])('accepts %j unchanged', (input) => {
    expect(toolSchemas[COMPANY].parse(input)).toEqual(input);
  });

  it.each([
    { name: 'S' },
    { name: 'Skoda Auto', country: 'CZE' },
    { vat_id: '00177041' },
    { lei: '529900I8XOZDM4ZQSQ2' },
  ])('refuses %j', (input) => {
    expect(accepts(COMPANY, input)).toBe(false);
  });

  it.each([{}, { country: 'CZ' }, { domain: 'example.com' }])(
    'refuses %j with the message that names the four identifiers',
    (input) => {
      expect(refusals(COMPANY, input)).toEqual(['Send name, registry_id, vat_id or lei']);
    },
  );

  it('refuses registry_id without country', () => {
    expect(refusals(COMPANY, { registry_id: '00177041' })).toEqual(['registry_id needs country']);
  });

  it('strips domain, siren and free_trial', () => {
    const extra = { domain: 'example.com', siren: '123456789', free_trial: 1 };
    expect(toolSchemas[COMPANY].parse({ name: 'Skoda Auto', ...extra })).toEqual({
      name: 'Skoda Auto',
    });
  });

  it('exposes .shape with its five keys', () => {
    expect(Object.keys(shapeOf(COMPANY))).toEqual([
      'name',
      'country',
      'registry_id',
      'vat_id',
      'lei',
    ]);
  });

  it('the help of name carries the person-name rule and the terms link', () => {
    expect(shapeOf(COMPANY).name.description).toContain('only to vet a business counterparty');
    expect(shapeOf(COMPANY).name.description).toContain('https://richteg.com/terms/');
  });
});

describe('RICHTEG vignettes schema', () => {
  const trip = { countries: 'CZ,SK,HU', start: '2027-01-14', end: '2027-01-17' };

  it.each([trip, { from: 'Prague', to: 'Split', via: 'Vienna;Graz', vehicle: 'motorcycle' }])(
    'accepts %j unchanged',
    (input) => {
      expect(toolSchemas[VIGNETTES].parse(input)).toEqual(input);
    },
  );

  it.each([{}, { from: 'Prague' }, { start: '2027-01-14' }])(
    'refuses %j with the message that names the route fields',
    (input) => {
      expect(refusals(VIGNETTES, input)).toEqual(['Send countries, or from and to']);
    },
  );

  it.each([
    { countries: 'CZ, SK' },
    { countries: 'Czechia' },
    { ...trip, start: '14-01-2027' },
    { ...trip, vehicle: 'truck' },
    { ...trip, cz_fuel: 'diesel' },
    { ...trip, si_class: '2C' },
    { ...trip, ro_class: 'euro7' },
  ])('refuses %j', (input) => {
    expect(accepts(VIGNETTES, input)).toBe(false);
  });

  it('strips free_trial', () => {
    expect(toolSchemas[VIGNETTES].parse({ ...trip, free_trial: 1 })).toEqual(trip);
  });

  it('exposes .shape with its ten keys', () => {
    expect(Object.keys(shapeOf(VIGNETTES))).toEqual([
      'countries',
      'from',
      'to',
      'via',
      'start',
      'end',
      'vehicle',
      'cz_fuel',
      'si_class',
      'ro_class',
    ]);
  });
});
