/**
 * T-0542: scripts/gen-site-facts.ts and scripts/site-facts.py.
 * The generator is byte-stable and refuses a manual fact whose anchor left the source; the checker
 * reports one STALE_SITE_FACTS line per failing claim row and exits 1 on any.
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const PY = join(ROOT, 'scripts', 'site-facts.py');
const GEN = join(ROOT, 'scripts', 'gen-site-facts.ts');

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'site-facts-'));
  dirs.push(d);
  return d;
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function py(root: string): { status: number | null; out: string } {
  const r = spawnSync('python3', ['-I', PY, 'check', '--root', root], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

const HDR = 'surface\turl\tkind\tpattern\texpect\tfinding\n';
const FACTS = {
  version: '2.2.0',
  tiers: { standard: { count: 24 } },
  example_tools: { 'sabre.search_flights': 'healthy', 'amadeus.flight_search': 'unavailable' },
};

function fixture(rows: string[], pages: Record<string, string>): string {
  const root = tmp();
  put(root, 'static/.well-known/site-facts.json', JSON.stringify(FACTS));
  put(root, 'config/site-claims.tsv', HDR + rows.join('\n') + '\n');
  for (const [p, t] of Object.entries(pages)) put(root, p, t);
  return root;
}

const row = (s: string, kind: string, pat: string, exp: string, f: string): string =>
  [s, 'https://example.invalid/', kind, pat, exp, f].join('\t');

describe('gen-site-facts.ts', () => {
  it('--check is byte-stable against the committed static/.well-known/site-facts.json', () => {
    const r = spawnSync('npx', ['tsx', GEN, '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.stderr).not.toContain('DRIFT');
    expect(r.status).toBe(0);
  }, 180_000);

  it('fails and names the fact when a manual anchor is missing from its source', () => {
    const root = tmp();
    cpSync(
      join(ROOT, 'config', 'site-facts.manual.json'),
      join(root, 'config', 'site-facts.manual.json'),
      {
        recursive: true,
      },
    );
    for (const rel of [
      'src/pipeline/stages/escrow-finalize.stage.ts',
      'src/pipeline/stages/idempotency.stage.ts',
      'src/services/tool-registry.service.ts',
      'src/services/public-receipt.service.ts',
      'src/shop/routes/legal.router.ts',
    ]) {
      put(root, rel, readFileSync(join(ROOT, rel), 'utf8'));
    }
    const efs = join(root, 'src/pipeline/stages/escrow-finalize.stage.ts');
    writeFileSync(
      efs,
      readFileSync(efs, 'utf8')
        .split('refunds are paid automatically by the')
        .join('made elsewhere'),
    );
    const r = spawnSync('npx', ['tsx', GEN, '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, SITE_FACTS_ROOT: root },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refund_on_provider_failure.mpp');
    expect(r.stderr).toContain('anchor not found');
  }, 180_000);
});

describe('site-facts.py check', () => {
  it('one bad row gives exactly one STALE line and exit 1; the fixed row gives 0', () => {
    const rows = [
      row('a.html', 'regex-equals', 'BUILD v([0-9.]+)', '{{version}}', 'APIBASE-028'),
      row('b.md', 'must-not-contain', 'never billed', '-', 'APIBASE-001'),
    ];
    const bad = fixture(rows, { 'a.html': 'BUILD v1.7.0', 'b.md': 'all fine' });
    const r = py(bad);
    const stale = r.out.split('\n').filter((l) => l.startsWith('STALE_SITE_FACTS'));
    expect(stale).toEqual(['STALE_SITE_FACTS APIBASE-028 a.html: expected 2.2.0 got 1.7.0']);
    expect(r.out).toContain('site-facts: 1 failures');
    expect(r.status).toBe(1);

    const good = fixture(rows, { 'a.html': 'BUILD v2.2.0', 'b.md': 'all fine' });
    const g = py(good);
    expect(g.out).toContain('site-facts: 0 failures');
    expect(g.status).toBe(0);
  });

  it('tool-ids-healthy fires on an unavailable id and passes on a healthy one', () => {
    const rows = [row('p.md', 'tool-ids-healthy', '-', '-', 'APIBASE-017')];
    const bad = py(fixture(rows, { 'p.md': 'use `amadeus.flight_search` for flights' }));
    expect(bad.status).toBe(1);
    expect(bad.out).toContain(
      'STALE_SITE_FACTS APIBASE-017 p.md: expected every example tool id healthy got amadeus.flight_search=unavailable',
    );
    const good = py(fixture(rows, { 'p.md': 'use `sabre.search_flights` for flights' }));
    expect(good.status).toBe(0);
  });

  it('a claims row whose surface file is missing is a failure, not a skip', () => {
    const r = py(fixture([row('gone.md', 'must-contain', 'x', '-', 'F-99')], {}));
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'STALE_SITE_FACTS F-99 gone.md: expected surface file in the tree got missing',
    );
  });

  it('a token with no source fails loud and a numeric token compares equal', () => {
    const rows = [
      row(
        'w.html',
        'regex-equals',
        'appeal within (\\d+) days',
        '{{moderation.appeal_window_days}}',
        'APIBASE-023',
      ),
      row('w.html', 'regex-equals', '(\\d+) standard', '{{tiers.standard.count}}', 'APIBASE-015'),
    ];
    const r = py(fixture(rows, { 'w.html': 'appeal within 7 days; 24 standard' }));
    const stale = r.out.split('\n').filter((l) => l.startsWith('STALE_SITE_FACTS'));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain('APIBASE-023');
    expect(stale[0]).toContain('no source');
  });
});

describe('site-facts.py crawl family count', () => {
  function crawl(line: string, counted: number): { status: number | null; out: string } {
    const root = tmp();
    put(root, 'config/pages-to-monitor.txt', line + '\n');
    const code = [
      'import importlib.util,sys',
      `s=importlib.util.spec_from_file_location("sf",${JSON.stringify(PY)})`,
      'm=importlib.util.module_from_spec(s);s.loader.exec_module(m)',
      `m.count_sources=lambda f,b,p:{"/guides/<slug>":${counted}}`,
      'm.check_one=lambda *a,**k:None',
      `for k,d in m.crawl(${JSON.stringify(root)},"b","p",None,{}):print(k,d)`,
    ].join('\n');
    const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  }
  it('68+ with 90 counted passes', () => {
    const r = crawl('family /guides/<slug> 68+ https://x/a', 90);
    expect(r.status).toBe(0);
    expect(r.out.trim()).toBe('');
  });
  it('68+ with 60 counted fails with at least', () => {
    const r = crawl('family /guides/<slug> 68+ https://x/a', 60);
    expect(r.out).toContain('DOCS:page:/guides/<slug>:family-count');
    expect(r.out).toContain('at least 68');
  });
  it('68 exact with 90 counted still fails', () => {
    const r = crawl('family /guides/<slug> 68 https://x/a', 90);
    expect(r.out).toContain('expected 68 members got 90');
  });
  it('bad token gives config failure without traceback', () => {
    const r = crawl('family /guides/<slug> abc https://x/a', 90);
    expect(r.status).toBe(0);
    expect(r.out).toContain('DOCS:page:config:pages-to-monitor');
    expect(r.out).not.toContain('Traceback');
  });
});

describe('site-facts.py check-payto', () => {
  // Synthetic addresses, not the platform address.
  const ADDR = `0x${'ab'.repeat(20)}`;
  const OTHER = `0x${'cd'.repeat(20)}`;
  const NET = 'eip155:8453';
  const file = {
    network: NET,
    payTo: ADDR,
    probe: { method: 'POST', url: 'https://example.invalid/api/v1/tools/a.b/call', body: {} },
  };
  const offer = (payTo: string, network = NET): object => ({ accepts: [{ network, payTo }] });

  // The server answers in this process, so the script must run asynchronously.
  async function run(
    published: object,
    probeStatus: number,
    answer: object,
  ): Promise<{ status: number | null; out: string; probes: string[] }> {
    const probes: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const isFile = req.url === '/.well-known/x402-payment.json';
        if (!isFile) {
          const paid =
            req.headers['x-payment'] ??
            req.headers['payment-signature'] ??
            req.headers.authorization;
          probes.push(`${req.method} ${req.url} ${body} paid=${paid}`);
        }
        res.writeHead(isFile ? 200 : probeStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(isFile ? published : answer));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const child = spawn('python3', ['-I', PY, 'check-payto', '--base', base]);
      let out = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (out += c));
      const status = await new Promise<number | null>((done) => child.on('close', done));
      return { status, out, probes };
    } finally {
      server.close();
    }
  }

  const failures = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('PAY:'));

  it('(a) equal addresses in different case give exit 0 after one unpaid probe', async () => {
    const r = await run(file, 402, offer(`0x${'AB'.repeat(20)}`));
    expect(r.out.trim()).toBe('site-facts: 0 failures');
    expect(r.status).toBe(0);
    expect(r.probes).toEqual(['POST /api/v1/tools/a.b/call {} paid=undefined']);
  });

  it('(b) different addresses give one payto-mismatch line with both values', async () => {
    const r = await run(file, 402, offer(OTHER));
    expect(failures(r.out)).toEqual([
      `PAY:x402:payto-mismatch 402 offer payTo ${OTHER}, published payTo ${ADDR}`,
    ]);
    expect(r.status).toBe(1);
  });

  it('(c) a probe that answers 400 gives payto-probe', async () => {
    const r = await run(file, 400, offer(ADDR));
    expect(failures(r.out)).toEqual([expect.stringContaining('PAY:x402:payto-probe ')]);
    expect(r.out).toContain('answered 400');
    expect(r.status).toBe(1);
  });

  it('(d) a 402 with only an offer of another network gives payto-probe', async () => {
    const r = await run(file, 402, offer(ADDR, 'eip155:1'));
    expect(failures(r.out)).toEqual([expect.stringContaining('PAY:x402:payto-probe ')]);
    expect(r.status).toBe(1);
  });

  it('(e) a file without payTo gives payto-file', async () => {
    const r = await run({ ...file, payTo: undefined }, 402, offer(ADDR));
    expect(failures(r.out)).toEqual([expect.stringContaining('PAY:x402:payto-file ')]);
    expect(r.status).toBe(1);
  });

  describe('site-sync-check.sh keeps PAY: lines', () => {
    it('writes the check-payto mismatch line to site-sync.cur', async () => {
      // The line is taken from the checker itself, so its format is tied to the wrapper's parser.
      const [mismatch] = failures((await run(file, 402, offer(OTHER))).out);
      const home = tmp();
      const printed = [
        mismatch,
        'DOCS:agentready:link-header no Link header',
        'site-facts: 2 failures',
      ];
      put(home, 'stub.py', `print(${JSON.stringify(printed.join('\n'))})\n`);
      const r = spawnSync('bash', [join(ROOT, 'scripts', 'site-sync-check.sh')], {
        encoding: 'utf8',
        env: { ...process.env, TASKLOOP_HOME: home, SITE_FACTS_PY: join(home, 'stub.py') },
      });
      expect(r.status).toBe(0);
      expect(readFileSync(join(home, 'state', 'site-sync.cur'), 'utf8').split('\n')).toEqual([
        `PAY:x402:payto-mismatch\t402 offer payTo ${OTHER}, published payTo ${ADDR}`,
        'DOCS:agentready:link-header\tno Link header',
        '',
      ]);
      expect(readFileSync(join(home, 'logs', 'site-sync.log'), 'utf8')).toContain('keys=2');
    });
  });
});
