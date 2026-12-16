import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { toolSchemas, CLAWFETCH_EXTRACT_REFUSAL } from '../../src/schemas';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import {
  parseUpstreamConfig,
  upstreamToolLimits,
  upstreamToolPriceUsd,
} from '../../src/adapters/_upstream-402/config';

/** T-1071: ClawFetch.ai first batch (upstream-paid, x402 on Base). No network calls. */

const fetchPage = toolSchemas['clawfetch.fetch_page'];
const extractPage = toolSchemas['clawfetch.extract_page'];

describe('clawfetch config', () => {
  const doc = parse(
    readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'),
  );

  it('upstream_pay.clawfetch parses with the measured payTo, cap and per-tool prices', () => {
    const cfg = parseUpstreamConfig(doc).get('clawfetch');
    expect(cfg).toBeDefined();
    if (!cfg) return;
    expect(cfg.rail).toBe('x402');
    expect(cfg.network).toBe('eip155:8453');
    expect(cfg.asset).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    expect(cfg.daily_cap_usd).toBe('1');
    expect(cfg.pay_to_allowlist).toEqual(['0xc2afB91833f4dE19542A025872C6085cC29185eB']);
    expect(Object.keys(cfg.tools).sort()).toEqual([
      'clawfetch.extract_page',
      'clawfetch.fetch_page',
    ]);
    expect(cfg.tools['clawfetch.fetch_page']).toMatchObject({
      method: 'POST',
      url: 'https://api.clawfetch.ai/fetch',
    });
    expect(cfg.tools['clawfetch.extract_page']).toMatchObject({
      method: 'POST',
      url: 'https://api.clawfetch.ai/extract',
    });
    expect(upstreamToolLimits(cfg, 'clawfetch.fetch_page')).toEqual({
      listedUsd: '0.001',
      maxUsd: '0.001',
    });
    expect(upstreamToolLimits(cfg, 'clawfetch.extract_page')).toEqual({
      listedUsd: '0.008',
      maxUsd: '0.008',
    });
    expect(upstreamToolPriceUsd(0.001, 3000)).toBe('0.002');
    expect(upstreamToolPriceUsd(0.008, 3000)).toBe('0.011');
  });

  it('both tools have a definition with the required wording', () => {
    for (const id of ['clawfetch.fetch_page', 'clawfetch.extract_page']) {
      const d = TOOL_DEFINITIONS.find((t) => t.toolId === id);
      expect(d).toBeDefined();
      expect(d?.description).toContain(
        "The content belongs to its source site and stays under that site's terms.",
      );
      expect(
        d?.description.endsWith(
          'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: ClawFetch.ai.',
        ),
      ).toBe(true);
      expect(d?.description).not.toMatch(/verif|guarantee/i);
    }
  });
});

describe('clawfetch.fetch_page schema', () => {
  it('accepts a public https URL and strips a headers object', () => {
    const r = fetchPage.safeParse({
      url: 'https://example.com/',
      headers: { authorization: 'Bearer x' },
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data).toEqual({ url: 'https://example.com/' });
  });

  it('refuses a non-http(s) URL', () => {
    expect(fetchPage.safeParse({ url: 'ftp://example.com/' }).success).toBe(false);
    expect(fetchPage.safeParse({}).success).toBe(false);
  });
});

describe('clawfetch.extract_page schema', () => {
  it.each([
    'https://github.com/colinhacks/zod',
    'https://www.npmjs.com/package/zod',
    'https://pypi.org/project/requests/',
    'https://news.ycombinator.com/item?id=1',
    'https://en.wikipedia.org/wiki/Zod',
    'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000320193',
  ])('accepts %s', (url) => {
    const r = extractPage.safeParse({ url });
    expect(r.success).toBe(true);
  });

  it('strips an extra type field', () => {
    const r = extractPage.safeParse({ url: 'https://www.npmjs.com/package/zod', type: 'npm' });
    expect(r.success && r.data).toEqual({ url: 'https://www.npmjs.com/package/zod' });
  });

  it.each([
    'https://www.amazon.com/dp/B000000000',
    'https://www.imdb.com/title/tt0111161/',
    'https://www.youtube.com/watch?v=abc',
    'https://github.com.evil.example/x',
    'https://evilgithub.com/x',
    'https://en.m.wikipedia.org/wiki/Zod',
    'http://github.com/colinhacks/zod',
    'https://user@github.com/',
    'https://github.com:8443/',
    // R1: the raw string is forwarded, so it must name the host under any URL parser.
    'https://github.com\\@evil.com/x',
    'https://github.com\\evil.com/x',
    'https://git\thub.com/x',
    'https://github.com/x y',
    'https://github.com\n/x',
    // R5: empty userinfo and an explicit default port are refused too.
    'https://:@github.com/x',
    'https://@github.com/x',
    'https://github.com:443/x',
  ])('refuses %s with the source message', (url) => {
    const r = extractPage.safeParse({ url });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues.map((i) => i.message)).toContain(CLAWFETCH_EXTRACT_REFUSAL);
    }
  });
});
