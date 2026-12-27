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

/** T-1120: Space Command Kits first batch (upstream-paid, x402 on Base). No network calls. */

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0x7B97303d62517eA9E26D1E1b199Eac42a487F430';
const ENDING =
  'APIbase pays the provider per call over x402; your payment is settled only when the result is delivered. Source: Space Command Kits.';
const TOOLS = [
  {
    provider: 'scktokenrisk',
    id: 'scktokenrisk.token_risk',
    mcpName: 'scktokenrisk.crypto.token_risk',
    category: 'crypto',
    url: 'https://token-risk.restockalarm.workers.dev/v1/risk',
  },
  {
    provider: 'sckdnsaudit',
    id: 'sckdnsaudit.email_security_audit',
    mcpName: 'sckdnsaudit.developer.email_security_audit',
    category: 'developer',
    url: 'https://dns-email-security.restockalarm.workers.dev/v1/audit',
  },
  {
    provider: 'sckcvecheck',
    id: 'sckcvecheck.package_cve_check',
    mcpName: 'sckcvecheck.developer.package_cve_check',
    category: 'developer',
    url: 'https://pkg-cve-check.restockalarm.workers.dev/v1/check',
  },
];
const risk = toolSchemas['scktokenrisk.token_risk'];
const audit = toolSchemas['sckdnsaudit.email_security_audit'];
const cve = toolSchemas['sckcvecheck.package_cve_check'];
const description = (id: string): string =>
  TOOL_DEFINITIONS.find((t) => t.toolId === id)?.description ?? '';

describe('Space Command Kits config', () => {
  const doc = parse(
    readFileSync(join(__dirname, '../../config/tool_provider_config.yaml'), 'utf8'),
  );
  const blocks = parseUpstreamConfig(doc);

  it.each(TOOLS)(
    'upstream_pay.$provider parses with the measured payTo, cap, route and price',
    ({ provider, id, url }) => {
      const cfg = blocks.get(provider);
      expect(cfg).toEqual({
        rail: 'x402',
        network: 'eip155:8453',
        asset: USDC,
        listed_price_usd: '0.01',
        max_price_usd: '0.01',
        daily_cap_usd: '0.33',
        pay_to_allowlist: [PAY_TO],
        tools: { [id]: { method: 'GET', url } },
      });
      if (!cfg) return;
      expect(upstreamToolLimits(cfg, id)).toEqual({ listedUsd: '0.01', maxUsd: '0.01' });
      const rows = (doc.tools as Array<Record<string, unknown>>).filter(
        (t) => t.provider === provider,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool_id: id,
        price_usd: '0.013',
        upstream_cost_usd: '0.01',
        upstream_cost_model: 'upstream_402',
        cache_ttl: 0,
      });
      expect(upstreamToolPriceUsd(0.01, 3000)).toBe('0.013');
    },
  );

  it('the three daily caps sum to at most 1 USD', () => {
    const caps = TOOLS.map((t) => Number(blocks.get(t.provider)?.daily_cap_usd));
    expect(caps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1);
  });

  it('no other URL of the seller is wired', () => {
    const urls = [...blocks.values()].flatMap((b) => Object.values(b.tools).map((t) => t.url));
    expect(urls.filter((u) => u.includes('restockalarm')).sort()).toEqual(
      TOOLS.map((t) => t.url).sort(),
    );
  });
});

describe('Space Command Kits definitions', () => {
  it.each(TOOLS)('$id has its name, category and payment wording', ({ id, mcpName, category }) => {
    expect(TOOL_DEFINITIONS.find((t) => t.toolId === id)).toMatchObject({ mcpName, category });
    expect(description(id).endsWith(ENDING)).toBe(true);
    expect(description(id)).not.toMatch(/verif|guarantee|credit|starter|lite\b/i);
  });

  it('token_risk gives no advice, states the pause rule and names no chain', () => {
    const d = description('scktokenrisk.token_risk');
    expect(d).toContain('Not financial advice.');
    expect(d).toContain(
      'The provider may have a chain paused; such a call fails and is not charged.',
    );
    expect(d).not.toMatch(/safe|buy|sell|recommend/i);
    expect(d).not.toMatch(/\b(base|ethereum|polygon|bsc|arbitrum|optimism)\b/i);
  });

  it('package_cve_check lists the five ecosystems and says nothing about an unknown package', () => {
    const d = description('sckcvecheck.package_cve_check');
    expect(d).toContain('npm, PyPI, Go, crates.io, Maven');
    expect(d).toContain('an ecosystem outside that list is refused before payment');
    expect(d).not.toContain('unknown package');
  });
});

describe('Space Command Kits schemas', () => {
  it('token_risk accepts the sample input and strips lang', () => {
    expect(risk.parse({ address: USDC, lang: 'en' })).toEqual({ address: USDC });
  });

  it('token_risk refuses a missing or malformed address', () => {
    expect(risk.safeParse({}).success).toBe(false);
    expect(risk.safeParse({ address: USDC.slice(0, 41) }).success).toBe(false);
    expect(risk.safeParse({ address: USDC.slice(2) }).success).toBe(false);
  });

  it('email_security_audit accepts the sample input and strips extra fields', () => {
    expect(audit.parse({ domain: 'apibase.pro', extra: 1 })).toEqual({ domain: 'apibase.pro' });
  });

  it('email_security_audit refuses a missing domain and 254 characters', () => {
    expect(audit.safeParse({}).success).toBe(false);
    expect(audit.safeParse({ domain: 'a'.repeat(253) }).success).toBe(true);
    expect(audit.safeParse({ domain: 'a'.repeat(254) }).success).toBe(false);
  });

  it('package_cve_check accepts the sample input, with and without version', () => {
    const sample = { ecosystem: 'npm', package: 'lodash', version: '4.17.20' };
    expect(cve.parse({ ...sample, extra: 1 })).toEqual(sample);
    expect(cve.parse({ ecosystem: 'npm', package: 'lodash' })).toEqual({
      ecosystem: 'npm',
      package: 'lodash',
    });
  });

  it('package_cve_check accepts exactly the five ecosystems, case-sensitive', () => {
    for (const ecosystem of ['npm', 'PyPI', 'Go', 'crates.io', 'Maven']) {
      expect(cve.safeParse({ ecosystem, package: 'x' }).success).toBe(true);
    }
    for (const ecosystem of ['nuget', 'pypi', 'NPM']) {
      expect(cve.safeParse({ ecosystem, package: 'x' }).success).toBe(false);
    }
  });

  it('package_cve_check refuses a missing package and over-long values', () => {
    expect(cve.safeParse({ ecosystem: 'npm' }).success).toBe(false);
    expect(cve.safeParse({ ecosystem: 'npm', package: 'a'.repeat(215) }).success).toBe(false);
    expect(cve.safeParse({ ecosystem: 'npm', package: 'x', version: '1'.repeat(65) }).success).toBe(
      false,
    );
  });
});
