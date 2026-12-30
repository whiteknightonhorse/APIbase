/** T-INT-27: homepage numbers have one source (sync-counts baseline) and the status line is live. */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getStatusLine,
  resetStatusLineCache,
  STATUS_LINE_FALLBACK,
} from '../../src/services/status-line.service';
import { formatUsd } from '../../scripts/price-range';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const lint = (file: string, cwd = ROOT) =>
  spawnSync('python3', [join(ROOT, 'scripts/home-facts.py'), 'lint', file], {
    cwd,
    encoding: 'utf8',
  });

describe('H1 no fake terminal status', () => {
  it('the homepage HTML has no PID / TTY / Uptime text and no curl box', () => {
    const html = read('static/index.html');
    expect(html).not.toMatch(/\bPID\b/);
    expect(html).not.toMatch(/\bTTY\b/);
    expect(html).not.toMatch(/Uptime/);
    expect(html).not.toMatch(/class="terminal"/);
    expect(html).not.toMatch(/STATUS: ONLINE/);
  });
  it('one SSI status line with the fallback stub', () => {
    const html = read('static/index.html');
    expect(html).toContain('<!--#include virtual="/health/status-line" stub="statusfb" -->');
    expect(html).toContain(`<!--#block name="statusfb"-->${STATUS_LINE_FALLBACK}<!--#endblock-->`);
  });
});

const H2_FILES = ['static/index.html', 'static/ai.txt', 'static/index.md'];

describe('H2 numbers only from sync-counts tokens', () => {
  it('the file list equals LINT_FILES of home-facts.py (the counts job lints the same files)', () => {
    const m = /^LINT_FILES = (\[.*\])$/m.exec(read('scripts/home-facts.py'));
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1])).toEqual(H2_FILES);
  });
  for (const f of H2_FILES) {
    it(`${f}: every number of 2+ digits is a baseline token or allow-listed`, () => {
      const r = lint(f);
      expect([f, r.stdout]).toEqual([f, '']);
      expect(r.status).toBe(0);
    });
  }
  it('mutation: a hardcoded tool count / old price / stale 207 turns lint red', () => {
    const dir = mkdtempSync(join(tmpdir(), 'homenum-'));
    const cwd = ROOT;
    // The counts-sync cron rewrites the tool count, so read it from the pages instead of hardcoding.
    const count = /(\d+) tools/.exec(read('static/index.html'))![1];
    const aiCount = /Tools: (\d+) across/.exec(read('static/ai.txt'))![1];
    const pr = JSON.parse(read('static/.well-known/mcp.json')).price_range_usd;
    const [pmin, pmax] = [String(pr.min), String(pr.max)];
    const cases: Array<[string, string, string, string]> = [
      ['static/index.html', `${count} tools`, '1500 tools', 'baseline'],
      ['static/index.html', `$${pmin} to $${pmax}`, '$0.001 to $1.00', 'baseline'],
      [
        'static/ai.txt',
        `Tools: ${aiCount} across`,
        `Tools: ${Number(aiCount) + 1} across`,
        'baseline',
      ],
      ['static/index.html', 'Who it is for', '77 who it is for', 'untokenized'],
    ];
    for (const [file, from, to, msg] of cases) {
      const src = read(file);
      expect([file, from, src.includes(from)]).toEqual([file, from, true]);
      const tmp = join(dir, file.split('/').pop()!);
      writeFileSync(tmp, src.replace(from, to));
      const r = lint(tmp, cwd);
      expect([file, to, r.status]).toEqual([file, to, 1]);
      expect(r.stdout).toContain(msg);
    }
  });
});

describe('H6 word-anchored tokens', () => {
  const SF = 'static/.well-known/site-facts.json';
  const AI = 'static/ai.txt';
  function sandbox(): string {
    const dir = mkdtempSync(join(tmpdir(), 'homeanch-'));
    mkdirSync(join(dir, 'static/.well-known'), { recursive: true });
    for (const f of ['static/.well-known/mcp.json', SF, AI]) cpSync(join(ROOT, f), join(dir, f));
    return dir;
  }
  const hf = (dir: string, ...args: string[]) =>
    spawnSync('python3', [join(ROOT, 'scripts/home-facts.py'), ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  const setFree = (dir: string, n: number) => {
    const p = join(dir, SF);
    const d = JSON.parse(readFileSync(p, 'utf8'));
    d.free_tools_count = n;
    writeFileSync(p, JSON.stringify(d));
  };
  const freeNow = (): number => JSON.parse(read(SF)).free_tools_count;

  for (const n of [9, 10, 11, 100]) {
    it(`free_tools_count ${n}: render writes it and lint accepts it`, () => {
      const dir = sandbox();
      setFree(dir, n);
      expect(hf(dir, 'render').status).toBe(0);
      expect(readFileSync(join(dir, AI), 'utf8')).toContain(`${n} platform tools are free`);
      const r = hf(dir, 'lint', AI);
      expect([r.stdout, r.status]).toEqual(['', 0]);
    });
  }

  it('a stale value next to the anchor words is reported against the baseline', () => {
    const dir = sandbox();
    const n = freeNow();
    const p = join(dir, AI);
    const src = readFileSync(p, 'utf8');
    expect(src).toContain(`${n} platform tools are free`);
    writeFileSync(
      p,
      src.replace(`${n} platform tools are free`, `${n + 1} platform tools are free`),
    );
    const r = hf(dir, 'lint', AI);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('baseline');
    expect(r.stdout).toContain('free-tools');
  });

  it('the same number without the anchor words is untokenized', () => {
    const dir = sandbox();
    if (freeNow() < 10) {
      setFree(dir, 37);
      expect(hf(dir, 'render').status).toBe(0);
    }
    const p = join(dir, AI);
    const src = readFileSync(p, 'utf8');
    expect(src).toContain('platform tools are free');
    writeFileSync(p, src.replace('platform tools are free', 'platform widgets are free'));
    const r = hf(dir, 'lint', AI);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('untokenized');
  });

  it('lint-all is clean on the repository tree', () => {
    const r = hf(ROOT, 'lint-all');
    expect([r.stdout, r.status]).toEqual(['', 0]);
  });
});

describe('H3 /index.md', () => {
  it('nginx serves it as text/markdown from the static tree and the page links to it', () => {
    const conf = read('nginx/nginx.conf');
    expect(conf).toMatch(
      /location = \/index\.md \{[^}]*default_type "text\/markdown; charset=utf-8";[^}]*try_files \/index\.md =404;/,
    );
    expect(existsSync(join(ROOT, 'static/index.md'))).toBe(true);
    expect(read('static/index.html')).toContain(
      '<link rel="alternate" type="text/markdown" href="/index.md">',
    );
  });
});

describe('H4 sync-counts consistency', () => {
  it('home-facts check and the integrator facts check exit 0 on the tree', () => {
    execFileSync('python3', ['scripts/home-facts.py', 'check'], { cwd: ROOT });
    execFileSync('python3', ['scripts/integrator-facts.py', 'check'], { cwd: ROOT });
  });
  it('ai.txt is on the sync-counts-cron allow-list and carries no date or old price', () => {
    expect(read('scripts/sync-counts-cron.sh')).toMatch(
      /static\/llms\.txt static\/llms-full\.txt static\/ai\.txt /,
    );
    const ai = read('static/ai.txt');
    expect(ai).not.toMatch(/Last updated/);
    const text = JSON.parse(read('static/.well-known/mcp.json')).price_range_usd.text;
    expect(ai).toContain(`Prices: ${text}`);
  });
  it('mutation: a stale price range makes home-facts check fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'homechk-'));
    for (const f of [
      'static/index.html',
      'static/index.md',
      'static/ai.txt',
      'static/.well-known/mcp.json',
    ]) {
      const dst = join(dir, f);
      execFileSync('mkdir', ['-p', join(dst, '..')]);
      copyFileSync(join(ROOT, f), dst);
    }
    writeFileSync(
      join(dir, 'static/ai.txt'),
      read('static/ai.txt').replace(/Prices: \$[0-9.]+–\$[0-9.]+/, 'Prices: $0.001–$1.00'),
    );
    const r = spawnSync('python3', [join(ROOT, 'scripts/home-facts.py'), 'check'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
  });
});

describe('H7 one text form for a price (T-1152)', () => {
  const MCP = 'static/.well-known/mcp.json';
  const priceRange = (root: string) =>
    JSON.parse(readFileSync(join(root, MCP), 'utf8')).price_range_usd;
  /** Every prose "from $a to $b" of the home page carries the amounts of price_range_usd.text. */
  const expectProseAmounts = (root: string) => {
    const bar = /^\$([\d.]+)–\$([\d.]+) /.exec(priceRange(root).text);
    expect(bar).not.toBeNull();
    const html = readFileSync(join(root, 'static/index.html'), 'utf8');
    const prose = [...html.matchAll(/from \$(\d+(?:\.\d+)?) to \$(\d+(?:\.\d+)?)/gi)];
    expect(prose.length).toBeGreaterThan(0);
    for (const m of prose) expect([m[1], m[2]]).toEqual([bar![1], bar![2]]);
  };

  it('(a) the Python formatter prints what formatUsd prints', () => {
    const code =
      'import runpy, sys; f = runpy.run_path(sys.argv[1])["format_usd"]; ' +
      'print(" ".join(f(float(x)) for x in sys.argv[2:]))';
    const amounts = [0.0005, 23, 29.99, 0.5, 0.003];
    const out = execFileSync(
      'python3',
      ['-c', code, join(ROOT, 'scripts/home-facts.py'), ...amounts.map(String)],
      { encoding: 'utf8' },
    );
    expect(out.trim().split(' ')).toEqual(amounts.map(formatUsd));
  });

  it('(b) the committed home page prose uses the amounts of the bar', () => {
    expectProseAmounts(ROOT);
  });

  // The committed top price may print the same in both forms; a whole number never does.
  it('(b) the same holds after a render at a whole-dollar top price', () => {
    const dir = mkdtempSync(join(tmpdir(), 'homeform-'));
    cpSync(join(ROOT, 'static'), join(dir, 'static'), { recursive: true });
    const mcp = JSON.parse(read(MCP));
    const pr = mcp.price_range_usd;
    const max = Math.floor(pr.max) + 1;
    const text = pr.text.replace(`–$${formatUsd(pr.max)}`, `–$${formatUsd(max)}`);
    expect(text).not.toBe(pr.text);
    mcp.price_range_usd = { ...pr, max, text };
    writeFileSync(join(dir, MCP), JSON.stringify(mcp));
    execFileSync('python3', [join(ROOT, 'scripts/home-facts.py'), 'render'], { cwd: dir });
    expectProseAmounts(dir);
  });

  it('(c) the machine field max_usd keeps the bare number', () => {
    const x402 = read('static/.well-known/x402-payment.json');
    expect(/"max_usd": "([^"]*)"/.exec(x402)![1]).toBe(String(priceRange(ROOT).max));
  });
});

describe('H5 status line', () => {
  beforeEach(resetStatusLineCache);
  it('/health/ready unavailable -> fallback line', async () => {
    const line = await getStatusLine(() => Promise.reject(new Error('down')), 1000);
    expect(line).toBe('status: see /health/ready');
  });
  it('ready -> live line, cached for 10 s', async () => {
    const ready = jest.fn().mockResolvedValue({ status: 'ready' });
    expect(await getStatusLine(ready, 1000)).toBe('status: ready');
    expect(await getStatusLine(ready, 10_999)).toBe('status: ready');
    expect(ready).toHaveBeenCalledTimes(1);
    expect(await getStatusLine(ready, 11_000)).toBe('status: ready');
    expect(ready).toHaveBeenCalledTimes(2);
  });
  it('not ready -> degraded', async () => {
    expect(await getStatusLine(async () => ({ status: 'not_ready' }) as never, 1)).toBe(
      'status: degraded',
    );
  });
});

describe('T-1229 the Premium row of the pricing table follows the tier count', () => {
  const render = (count: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'premium-cell-'));
    mkdirSync(join(dir, 'static/.well-known'), { recursive: true });
    for (const f of ['static/pricing.html', 'static/pricing.md', 'static/.well-known/mcp.json']) {
      copyFileSync(join(ROOT, f), join(dir, f));
    }
    // Start from the stale hand-written cell, so only the generator can produce the expected text.
    const stale = (f: string, rx: RegExp) =>
      writeFileSync(join(dir, f), read(f).replace(rx, '$1Domain registration$2'));
    stale('static/pricing.html', /(<!--tiers:premium-cell-->).*?(<!--\/tiers-->)/);
    stale('static/pricing.md', /^(\| Premium \| \$1 and above \| ).*( \|)$/m);
    const facts = JSON.parse(read('static/.well-known/site-facts.json'));
    facts.tiers.premium.count = count;
    writeFileSync(join(dir, 'static/.well-known/site-facts.json'), JSON.stringify(facts));
    const run = () =>
      execFileSync('python3', [join(ROOT, 'scripts/home-facts.py'), 'render'], {
        cwd: dir,
        encoding: 'utf8',
      });
    run();
    const files = () =>
      ['static/pricing.html', 'static/pricing.md'].map((f) => readFileSync(join(dir, f), 'utf8'));
    const first = files();
    expect(run()).toBe('');
    expect(files()).toEqual(first);
    return first;
  };

  it('count 0 says that no tool is on sale', () => {
    const [html, md] = render(0);
    expect(html).toContain(
      '<!--tiers:premium-cell-->No tool on sale in this tier today<!--/tiers-->',
    );
    expect(md).toContain('| Premium | $1 and above | No tool on sale in this tier today |');
  });

  it('count 2 says `2 tools today`, with a link in the HTML page only', () => {
    const [html, md] = render(2);
    const path = '/api/v1/tools?tier=premium';
    expect(html).toContain(`2 tools today, listed at <a href="${path}">${path}</a><!--/tiers-->`);
    expect(md).toContain(`| Premium | $1 and above | 2 tools today, listed at ${path} |`);
  });
});
