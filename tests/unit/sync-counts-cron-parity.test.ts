/** T-0488: sync-counts-cron.sh runs `page-parity.py --render` on the regenerated tree and refuses to commit on red. */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const SENTENCE = 'Generated straight from the production database';
const COUNTS = 'sync-counts: live active (status != unavailable) = 1 tools / 1 providers';

const run = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 120000 });

const git = (cwd: string, ...args: string[]) => {
  const r = run('git', args, cwd);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

/** Temp fleet tree on branch ci-staging with a local bare origin and a stubbed generator. */
function setup(mutate: boolean, selfHealWrite = '') {
  const dir = mkdtempSync(join(tmpdir(), 'scc-parity-'));
  const work = join(dir, 'work');
  const bare = join(dir, 'origin.git');
  mkdirSync(join(work, 'scripts/lib'), { recursive: true });
  cpSync(join(ROOT, 'scripts/lib/counts-ledger.sh'), join(work, 'scripts/lib/counts-ledger.sh'));
  cpSync(join(ROOT, 'scripts/lib/tree-hygiene.sh'), join(work, 'scripts/lib/tree-hygiene.sh'));
  mkdirSync(join(work, 'static'), { recursive: true });
  mkdirSync(join(work, 'tests/fixtures'), { recursive: true });
  for (const f of ['sync-counts-cron.sh', 'page-parity.py', 'discovery-snapshot.tsv']) {
    cpSync(join(ROOT, 'scripts', f), join(work, 'scripts', f));
  }
  cpSync(join(ROOT, 'tests/fixtures/page-baseline'), join(work, 'tests/fixtures/page-baseline'), {
    recursive: true,
  });
  cpSync(join(ROOT, 'static/catalog.html'), join(work, 'static/catalog.html'));
  const stub = mutate
    ? `python3 -I - <<'PY'\np='static/catalog.html'\ns=open(p).read()\nopen(p,'w').write(s.replace(${JSON.stringify(SENTENCE)},'X'))\nPY\n`
    : '';
  writeFileSync(
    join(work, 'scripts/sync-counts.sh'),
    `#!/usr/bin/env bash\nset -e\ncd "$ROOT"\nif false; then\n  :\nelse\n  : static/catalog.html\n${stub}${selfHealWrite}fi\nfor f in provek.json SECURITY.md docs/*.md packages/*/README.md; do\n  :\ndone\necho "${COUNTS}"\n`,
  );
  git(dir, 'init', '--bare', '-q', bare);
  git(work, 'init', '-q', '-b', 'ci-staging');
  git(work, 'config', 'user.email', 't@example.invalid');
  git(work, 'config', 'user.name', 'T');
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'SECURITY.md'), 'x\n');
  writeFileSync(join(work, 'docs/architecture.md'), 'x\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-q', 'origin', 'HEAD:ci-staging');
  git(work, 'fetch', '-q', 'origin');
  writeFileSync(join(dir, 'config.env'), 'TASK_TIMEOUT=1\n');
  const env = {
    ...process.env,
    HOME: dir,
    SYNC_COUNTS_CRON_LOCK: join(dir, 'state/worktree-fleet.lock'),
    SYNC_COUNTS_CRON_STATE_DIR: join(dir, 'state'),
    SYNC_COUNTS_CRON_LOG_DIR: join(dir, 'logs'),
    SYNC_COUNTS_CRON_CONFIG_ENV: join(dir, 'config.env'),
    SYNC_COUNTS_CRON_GEN_CMD: 'true',
    SYNC_COUNTS_CRON_HOME_CMD: 'true',
    SYNC_COUNTS_CRON_LLMS_CMD: 'true',
    SYNC_COUNTS_CRON_DISCOVERY_CMD: 'true',
    TG_LIB: join(dir, 'no-tg.sh'), // calert must never reach the real sender from a test
  };
  return { dir, work, env };
}

describe('sync-counts-cron.sh page-parity gate', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('aborts, commits nothing and leaves a clean tree when PP2 is red', () => {
    const t = setup(true);
    dir = t.dir;
    expect(readFileSync(join(t.work, 'static/catalog.html'), 'utf8')).toContain(SENTENCE);
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- page-parity --render is red');
    expect(log).toContain('PARITY_FAIL');
    expect(log).toContain('failure(s), first 5:');
    expect(log).toContain('full list:');
    expect(readFileSync(join(t.dir, 'logs/page-parity-last.txt'), 'utf8')).toContain('PARITY_FAIL');
    expect(git(t.work, 'status', '--porcelain')).toBe('');
    expect(git(t.work, 'log', 'origin/ci-staging..HEAD', '--oneline')).toBe('');
  });

  it('aborts, commits nothing and leaves a clean tree when gen-discovery --check is red (T-1151)', () => {
    const t = setup(false, '  echo y > docs/architecture.md\n');
    dir = t.dir;
    const stub = join(t.dir, 'discovery-stub.sh');
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\necho "gen-discovery --check: DRIFT in static/.well-known/agent-skills/index.json"\nexit 1\n',
    );
    const before = git(t.work, 'rev-parse', 'HEAD');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, {
      ...t.env,
      SYNC_COUNTS_CRON_DISCOVERY_CMD: `bash ${stub}`,
    });
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- gen-discovery --check is red');
    expect(log).toContain('DRIFT in static/.well-known/agent-skills/index.json');
    expect(git(t.work, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(t.work, 'status', '--porcelain')).toBe('');
  });

  it('exits 0 with 0 drift when the generator changes nothing', () => {
    const t = setup(false);
    dir = t.dir;
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(0);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('0 drift, nothing committed');
    expect(git(t.work, 'log', 'origin/ci-staging..HEAD', '--oneline')).toBe('');
  });

  it('aborts and commits nothing when the rendered bar differs from site-facts (T-0645)', () => {
    const t = setup(false);
    dir = t.dir;
    const stub = join(t.dir, 'home-stub.sh');
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\n[ "$1" = check-bar ] && { echo "static/pricing.html: header bar differs"; exit 1; }\nexit 0\n',
    );
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, {
      ...t.env,
      SYNC_COUNTS_CRON_HOME_CMD: `bash ${stub}`,
    });
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- home-facts.py check-bar exited 1');
    expect(git(t.work, 'status', '--porcelain')).toBe('');
    expect(git(t.work, 'log', 'origin/ci-staging..HEAD', '--oneline')).toBe('');
  });

  it('aborts and commits nothing when the number lint is red (T-0987)', () => {
    const t = setup(false, '  echo y > docs/architecture.md\n');
    dir = t.dir;
    const stub = join(t.dir, 'home-stub.sh');
    writeFileSync(
      stub,
      '#!/usr/bin/env bash\n[ "$1" = lint-all ] && { echo "static/ai.txt: untokenized number"; exit 1; }\nexit 0\n',
    );
    const before = git(t.work, 'rev-parse', 'HEAD');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, {
      ...t.env,
      SYNC_COUNTS_CRON_HOME_CMD: `bash ${stub}`,
    });
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- home-facts.py lint-all exited 1');
    expect(git(t.work, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(t.work, 'status', '--porcelain')).toBe('');
  });

  it('accepts a self-heal write to docs/architecture.md (T-0664)', () => {
    const t = setup(false, '  echo y > docs/architecture.md\n');
    dir = t.dir;
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).not.toContain('outside the allow-list');
    expect(log).not.toContain('FILES is stale');
    expect(r.status).toBe(0);
  });

  it('ABORTs when SECURITY.md is missing from FILES (T-0664)', () => {
    const t = setup(false);
    dir = t.dir;
    const p = join(t.work, 'scripts/sync-counts-cron.sh');
    writeFileSync(p, readFileSync(p, 'utf8').replace(/^ {2}SECURITY\.md\n/m, ''));
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('FILES is stale, update it first): SECURITY.md');
  });

  it('ABORTs and commits nothing when the run rewrites a path that was dirty at start (T-0697)', () => {
    const t = setup(false, '  echo rewritten > notes.txt\n');
    dir = t.dir;
    writeFileSync(join(t.work, 'notes.txt'), 'dirty before the run\n');
    const before = git(t.work, 'rev-parse', 'HEAD');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- pre-dirty path rewritten by this run: notes.txt');
    expect(git(t.work, 'rev-parse', 'HEAD')).toBe(before);
  });

  // T-1163: what a failed sync-counts.sh self-heal prints: status line, cause, detail, closing line.
  const failing = (cause: string, detail: string) =>
    `  echo "${COUNTS}"\n  echo "sync-counts: ${cause}"\n  echo "${detail}"\n  echo "sync-counts: FAILED"\n  exit 1\n`;
  const marker = (stateRoot: string, cause: string) =>
    join(
      stateRoot,
      'state',
      `.calert-sent-sync-counts-failed-${cause}-${new Date().toISOString().slice(0, 10)}`,
    );
  const EXAMPLE_CAUSE = 'STALE_EXAMPLE_TOOLS — a doc names a tool that is not healthy:';
  const EXAMPLE_DETAIL = 'guide page names demo.tool which is not healthy';

  it('names the cause of a failed sync-counts run in the log and the alert marker (T-1163)', () => {
    const t = setup(false, failing(EXAMPLE_CAUSE, EXAMPLE_DETAIL));
    dir = t.dir;
    const before = git(t.work, 'rev-parse', 'HEAD');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain(
      `ABORT -- sync-counts.sh exited 1 (STALE-EXAMPLE-TOOLS): ${EXAMPLE_DETAIL}`,
    );
    expect(existsSync(marker(t.dir, 'STALE-EXAMPLE-TOOLS'))).toBe(true);
    expect(git(t.work, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(t.work, 'status', '--porcelain')).toBe('');
  });

  it('alerts again for a second cause on the same day (T-1163)', () => {
    const t = setup(false, failing(EXAMPLE_CAUSE, EXAMPLE_DETAIL));
    dir = t.dir;
    expect(run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env).status).toBe(1);
    const stub = join(t.work, 'scripts/sync-counts.sh');
    writeFileSync(
      stub,
      readFileSync(stub, 'utf8').replace(EXAMPLE_CAUSE, 'STALE_SITE_FACTS — a page disagrees:'),
    );
    expect(run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env).status).toBe(1);
    expect(existsSync(marker(t.dir, 'STALE-SITE-FACTS'))).toBe(true);
    expect(existsSync(marker(t.dir, 'STALE-EXAMPLE-TOOLS'))).toBe(true);
  });

  // T-0697 R1: mutation proofs for the third assertion, the derivation-failure ABORT and the llms-full ABORT.
  const HF_STUB =
    "FILES=['static/zzz.md']\nBAR_PAGES=[]\nBAR_PRICE_ONLY=[]\nINTEGRATOR_BAR='static/yyy.md'\n";

  it('ABORTs when the generator-path append loop is removed (third assertion, T-0697)', () => {
    const t = setup(false);
    dir = t.dir;
    writeFileSync(join(t.work, 'scripts/home-facts.py'), HF_STUB);
    const p = join(t.work, 'scripts/sync-counts-cron.sh');
    const src = readFileSync(p, 'utf8');
    const mutated = src.replace('[ "$found" = 0 ] && FILES+=("$p")', ':');
    expect(mutated).not.toBe(src);
    writeFileSync(p, mutated);
    git(t.work, 'add', '-A');
    git(t.work, 'commit', '-q', '-m', 'stub');
    git(t.work, 'push', '-q', 'origin', 'HEAD:ci-staging');
    git(t.work, 'fetch', '-q', 'origin');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('generator write path(s) missing from this script');
    expect(log).toContain('static/zzz.md');
  });

  it('ABORTs when the generator derivation crashes (T-0697)', () => {
    const t = setup(false);
    dir = t.dir;
    writeFileSync(join(t.work, 'scripts/home-facts.py'), 'raise RuntimeError("boom")\n');
    git(t.work, 'add', '-A');
    git(t.work, 'commit', '-q', '-m', 'stub');
    git(t.work, 'push', '-q', 'origin', 'HEAD:ci-staging');
    git(t.work, 'fetch', '-q', 'origin');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, t.env);
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('derivation failed');
  });

  it('with the append loop intact the stub generator paths are allowed (T-0697)', () => {
    const t = setup(false);
    dir = t.dir;
    writeFileSync(join(t.work, 'scripts/home-facts.py'), HF_STUB);
    const r = run('bash', ['scripts/sync-counts-cron.sh', '--print-files'], t.work, t.env);
    expect(r.stdout).toContain('static/zzz.md');
    expect(r.stdout).toContain('static/yyy.md');
  });

  it('ABORTs and commits nothing when llms-full.ts fails (T-0697)', () => {
    const t = setup(false);
    dir = t.dir;
    const before = git(t.work, 'rev-parse', 'HEAD');
    const r = run('bash', ['scripts/sync-counts-cron.sh'], t.work, {
      ...t.env,
      SYNC_COUNTS_CRON_LLMS_CMD: 'false',
    });
    expect(r.status).toBe(1);
    const log = readFileSync(join(t.dir, 'logs/sync-counts-cron.log'), 'utf8');
    expect(log).toContain('ABORT -- llms-full.ts exited 1');
    expect(git(t.work, 'rev-parse', 'HEAD')).toBe(before);
  });
});
