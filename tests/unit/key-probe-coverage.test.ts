/**
 * PROBES-1201 ruling-2: every keyed, non-retired provider has a probe that sends
 * its key, or a `key_probe_exempt` reason in provider-limits.json.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

const ROOT = join(__dirname, '..', '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

interface Entry {
  health_url: string;
  probe?: { url?: string; auth_env?: string; expect_status?: number[] };
  retired?: unknown;
  key_probe_exempt?: unknown;
}

const EXEMPT_PREFIXES = [
  'transport:',
  'no free endpoint',
  'quota:',
  'scope:',
  'status does not depend on the key',
  'endpoint creates a resource',
  'endpoint retired by the provider',
  'no credential sent by the adapter',
];

/** Registry `case` labels whose body reads a credential variable. */
function keyedCases(): Set<string> {
  const src = read('src/adapters/registry.ts');
  const body = src.slice(src.indexOf('switch (provider) {'));
  const parts = body.split(/^ {4}case '([^']+)':/m);
  const keyed = new Set<string>();
  let pending: string[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    pending.push(parts[i]);
    const code = parts[i + 1]
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
      .trim();
    if (code === '' || code === '{') continue; // fall-through label shares the next body
    const vars = [
      ...code.matchAll(/(?:config|unknown>\)|process\.env)\.([A-Z][A-Z0-9_]+)/g),
      ...code.matchAll(/cfgKey\('([A-Z0-9_]+)'\)/g),
    ].map((m) => m[1]);
    // AIPUSH_INTERNAL_URL is an address, not a credential
    if (vars.some((v) => v !== 'AIPUSH_INTERNAL_URL')) pending.forEach((l) => keyed.add(l));
    pending = [];
  }
  // adapters that read their credentials themselves
  keyed.add('device').add('polymarket');
  return keyed;
}

/** Provider name -> the tool-id prefixes (registry case labels) of its tools. */
function prefixesByProvider(): Map<string, Set<string>> {
  const { tools } = parse(read('config/tool_provider_config.yaml')) as {
    tools: { tool_id: string; provider: string }[];
  };
  const out = new Map<string, Set<string>>();
  for (const t of tools) {
    const set = out.get(t.provider) ?? new Set<string>();
    out.set(t.provider, set.add(t.tool_id.split('.')[0]));
  }
  return out;
}

const limits = JSON.parse(read('src/config/provider-limits.json')) as Record<string, Entry>;
const cases = keyedCases();
const prefixes = prefixesByProvider();

const isKeyed = (p: string): boolean => [...(prefixes.get(p) ?? [p])].some((x) => cases.has(x));

const hasKeyProbe = (e: Entry): boolean =>
  Boolean(e.probe?.auth_env && e.probe.url) ||
  (/\$\{[A-Z][A-Z0-9_]*\}/.test(e.health_url) && Boolean(e.probe?.expect_status));

const isExempt = (e: Entry): boolean => {
  const reason = e.key_probe_exempt;
  return typeof reason === 'string' && EXEMPT_PREFIXES.some((x) => reason.startsWith(x));
};

const inScope = Object.keys(limits)
  .filter((p) => !limits[p].retired && isKeyed(p))
  .sort();

describe('key probe coverage', () => {
  it('finds the keyed providers', () => {
    const probed = inScope.filter((p) => hasKeyProbe(limits[p]));
    const exempt = inScope.filter((p) => isExempt(limits[p]));
    const both = probed.filter((p) => isExempt(limits[p]));
    process.stdout.write(
      `KEYED IN SCOPE: ${inScope.length}; WITH KEY PROBE: ${probed.length}; ` +
        `EXEMPT: ${exempt.length}; BOTH: ${both.length}\n${inScope.join(',')}\n`,
    );
    // guards the parsers: an empty or broken parse would pass every other check
    expect(inScope).toEqual(expect.arrayContaining(['openweathermap', 'companieshouse', 'jobs']));
    expect(inScope).not.toContain('crossref');
  });

  it('each keyed provider has a key-sending probe or a named exemption', () => {
    const neither = inScope
      .filter((p) => !hasKeyProbe(limits[p]) && !isExempt(limits[p]))
      .map((p) => `${p}: add a key-sending probe or key_probe_exempt (PROBES-1201 ruling-2)`);
    expect(neither).toEqual([]);
  });

  it('only a keyed provider carries key_probe_exempt', () => {
    const stray = Object.keys(limits)
      .filter((p) => limits[p].key_probe_exempt !== undefined && !isKeyed(p))
      .map((p) => `${p}: not keyed, remove key_probe_exempt (PROBES-1201 ruling-2)`);
    expect(stray).toEqual([]);
  });
});
