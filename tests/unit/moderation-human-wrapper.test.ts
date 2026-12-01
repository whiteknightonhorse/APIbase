/**
 * T-0986: scripts/shop/moderation-human.sh runs the compiled verdict script inside the api container.
 * A fake `docker` binary records its argv; the real docker is never touched.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WRAPPER = join(__dirname, '..', '..', 'scripts', 'shop', 'moderation-human.sh');
const SECRET_URL = 'postgresql://svc:s3cr3t-pw@db.internal:5432/apibase';

// Fake docker: `ps` prints $FAKE_CID (or nothing); `exec ... test -f` honours $FAKE_SCRIPT;
// any other `exec` is the real run. Every call is appended to $FAKE_LOG, one argv per line group.
const FAKE_DOCKER = `#!/bin/sh
{ echo "CALL"; for a in "$@"; do echo "ARG:$a"; done; } >> "$FAKE_LOG"
case "$1" in
  ps) [ -n "$FAKE_CID" ] && printf '%b\\n' "$FAKE_CID"; exit 0 ;;
  exec)
    for a in "$@"; do
      if [ "$a" = "test" ]; then [ "$FAKE_SCRIPT" = "yes" ] && exit 0; exit 1; fi
    done
    echo '{"dry_run":true}'; exit "\${FAKE_RC:-0}" ;;
esac
exit 99
`;

describe('moderation-human.sh', () => {
  let dir: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'modhuman-'));
    log = join(dir, 'calls.log');
    writeFileSync(join(dir, 'docker'), FAKE_DOCKER);
    chmodSync(join(dir, 'docker'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[], env: Record<string, string>) {
    return spawnSync('bash', [WRAPPER, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_LOG: log,
        DATABASE_URL: SECRET_URL,
        ...env,
      },
    });
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

  it('passes the arguments through unchanged and adds no flag', () => {
    const args = ['--merchant', 'm-1', '--verdict', 'reject:spam', '--note', 'two words; $x "q"'];
    const r = run(args, { FAKE_CID: 'abc123', FAKE_SCRIPT: 'yes' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"dry_run":true}');
    const runCall = calls().split('CALL\n').filter(Boolean).pop() as string;
    const argv = runCall
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(4));
    expect(argv).toEqual([
      'exec',
      'abc123',
      'node',
      'dist-tools/scripts/shop/moderation-human.js',
      ...args,
    ]);
    expect(argv).not.toContain('--apply');
  });

  it('forwards --apply only when the caller gave it, and returns the script exit code', () => {
    const r = run(['--apply'], { FAKE_CID: 'abc123', FAKE_SCRIPT: 'yes', FAKE_RC: '1' });
    expect(r.status).toBe(1);
    expect(calls()).toContain('ARG:--apply');
  });

  it('never puts DATABASE_URL (value or name) into any argv or output', () => {
    const r = run(['--merchant', 'm-1'], { FAKE_CID: 'abc123', FAKE_SCRIPT: 'yes' });
    expect(calls()).not.toContain('s3cr3t-pw');
    expect(calls()).not.toContain('DATABASE_URL');
    expect(r.stdout + r.stderr).not.toContain('s3cr3t-pw');
  });

  it('refuses with rc 2 when the api container is not running', () => {
    const r = run(['--merchant', 'm-1'], { FAKE_CID: '', FAKE_SCRIPT: 'yes' });
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('container is not running');
    expect(calls()).not.toContain('ARG:node');
  });

  it('refuses with rc 2 when the compiled script is absent', () => {
    const r = run(['--merchant', 'm-1'], { FAKE_CID: 'abc123', FAKE_SCRIPT: 'no' });
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('compiled script');
    expect(r.stderr).toContain('absent');
    expect(calls()).not.toContain('ARG:node');
  });

  it('filters on the compose project label (default apibase) and honours an override', () => {
    run(['--merchant', 'm-1'], { FAKE_CID: 'abc123', FAKE_SCRIPT: 'yes' });
    expect(calls()).toContain('ARG:label=com.docker.compose.project=apibase\n');
    rmSync(log);
    run(['--merchant', 'm-1'], {
      FAKE_CID: 'abc123',
      FAKE_SCRIPT: 'yes',
      MODERATION_COMPOSE_PROJECT: 'apibase-sandbox',
    });
    expect(calls()).toContain('ARG:label=com.docker.compose.project=apibase-sandbox\n');
  });

  it('refuses with rc 2 when more than one api container matches', () => {
    const r = run(['--apply'], { FAKE_CID: 'abc123\\ndef456', FAKE_SCRIPT: 'yes' });
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('more than one');
    expect(calls()).not.toContain('ARG:node');
  });
});
