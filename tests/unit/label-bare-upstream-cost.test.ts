import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';

const SCRIPT = join(__dirname, '../../scripts/backfill-upstream-cost.py');

const tool = (id: string, provider: string, extra: string[]): string =>
  [
    `  - tool_id: ${id}`,
    `    name: ${id}`,
    `    provider: ${provider}`,
    '    price_usd: "0.001"',
    ...extra.map((l) => `    ${l}`),
    '    cache_ttl: 5',
    '',
  ].join('\n');

const BARE = ['upstream_cost_usd: "0"'];
const SIBLING = [
  'upstream_cost_usd: "0"',
  'upstream_cost_model: free_tier',
  'upstream_cost_note: "https://sib.example/quota - \\"100 a day\\""',
];

describe('T-1223 backfill-upstream-cost.py --label-bare', () => {
  const root = mkdtempSync(join(tmpdir(), 't1223-'));
  mkdirSync(join(root, 'scripts/night-orchestra/state'), { recursive: true });
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'src/config'), { recursive: true });
  const script = join(root, 'scripts/backfill-upstream-cost.py');
  writeFileSync(script, readFileSync(SCRIPT));
  const connected = join(root, 'scripts/night-orchestra/state/connected.json');
  writeFileSync(connected, JSON.stringify({ nokey: { key_required: false } }));
  writeFileSync(
    join(root, 'src/config/provider-limits.json'),
    JSON.stringify({
      proofco: { limit_type: 'unlimited', limit_proof: 'No API key "required"' },
      nokey: { limit_type: 'rate' },
      paidco: { limit_type: 'unlimited', limit_proof: 'No API key', pricing_url: 'https://x' },
    }),
  );
  const y = join(root, 'config/tool_provider_config.yaml');
  const before = [
    'tools:',
    tool('sib.one', 'sib', SIBLING),
    tool('sib.two', 'sib', BARE),
    tool('proof.one', 'proofco', BARE),
    tool('nokey.one', 'nokey', BARE),
    tool('paid.one', 'paidco', BARE),
  ].join('\n');
  writeFileSync(y, before);
  const run = (...args: string[]): string => {
    const r = spawnSync('python3', [script, '--label-bare', ...args]);
    expect(r.status).toBe(0);
    return r.stdout.toString();
  };

  it('dry run writes nothing; --apply ends each row in the expected shape, once', () => {
    const dry = run();
    expect(dry).toContain('bare zeros: 4');
    expect(dry).toContain('rule a (copied from a sibling tool): 1');
    expect(dry).toContain('rule b (free provider evidence): 2');
    expect(dry).toContain('rule c (zero removed, cost unknown): 1');
    expect(dry).toContain('REMOVED paidco (1): paid.one');
    expect(readFileSync(y, 'utf8')).toBe(before);

    run('--apply');
    const after = readFileSync(y, 'utf8');
    const tools = (parse(after) as { tools: Record<string, string>[] }).tools;
    const byId = new Map(tools.map((t) => [t.tool_id, t]));
    const cost = (id: string) => {
      const t = byId.get(id) ?? {};
      return [t.upstream_cost_usd, t.upstream_cost_model, t.upstream_cost_note];
    };
    expect(cost('sib.two')).toEqual(cost('sib.one'));
    expect(cost('proof.one')).toEqual([
      '0',
      'free',
      expect.stringMatching(
        /^provider-limits\.json limit_proof - "No API key "required"" - no key, no pricing marker - \d{4}-\d\d-\d\d$/,
      ),
    ]);
    expect(cost('nokey.one')[2]).toContain('limit_proof - "connected.json key_required false"');
    expect(cost('paid.one')).toEqual([undefined, undefined, undefined]);
    expect(byId.get('paid.one')?.price_usd).toBe('0.001');

    expect(run('--apply')).toContain('bare zeros: 0');
    expect(readFileSync(y, 'utf8')).toBe(after);
  });
});
