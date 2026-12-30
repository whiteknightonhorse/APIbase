/**
 * T-1227: scripts/geo-db-refresh.sh, run for real with a stub `wget`, once with the host tools and
 * once with BusyBox (the worker image is node:24-alpine, where BusyBox grep misses the MMDB marker).
 */
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const SCRIPT = resolve(__dirname, '../../scripts/geo-db-refresh.sh');
const SIZE = 1_100_000;
const MARKER = Buffer.concat([Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com')]);
const APPLETS = [
  'sh',
  'tail',
  'strings',
  'grep',
  'gzip',
  'wc',
  'mktemp',
  'mkdir',
  'mv',
  'chmod',
  'rm',
  'date',
  'dirname',
];

function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

/** 1.1 MB of binary with NUL bytes and no run of the marker text; optionally one marker. */
function fixture(markerAt?: number): Buffer {
  const buf = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) buf[i] = i % 7;
  if (markerAt !== undefined) MARKER.copy(buf, markerAt);
  return buf;
}

const busybox = which('busybox');
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'geo-refresh-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(useBusybox: boolean, db: Buffer, existing?: Buffer) {
  const dir = mkdtempSync(join(root, 'case-'));
  const stub = join(dir, 'stub');
  mkdirSync(stub);
  const source = join(dir, 'fixture.gz');
  writeFileSync(source, gzipSync(db));
  writeFileSync(
    join(stub, 'wget'),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-O" ] && out="$2"; shift; done\ncp "${source}" "$out"\n`,
  );
  chmodSync(join(stub, 'wget'), 0o755);

  const path = [stub, process.env.PATH ?? ''];
  let shell = 'sh';
  let args = [SCRIPT];
  if (useBusybox) {
    const bin = join(dir, 'busybox-bin');
    mkdirSync(bin);
    for (const applet of APPLETS) symlinkSync(busybox as string, join(bin, applet));
    path.unshift(bin);
    shell = join(bin, 'sh');
    // A standalone BusyBox sh runs its own wget applet whatever PATH says; only a function beats it.
    args = ['-c', `wget() { "${join(stub, 'wget')}" "$@"; }; . "$0"`, SCRIPT];
  }

  const target = join(dir, 'country.mmdb');
  if (existing) writeFileSync(target, existing);
  const res = spawnSync(shell, args, {
    env: { PATH: path.join(delimiter), GEO_MMDB_PATH: target },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, target };
}

const modes: Array<[string, boolean, jest.It]> = [
  ['host tools', false, test],
  [busybox ? 'BusyBox' : 'BusyBox - skipped: no busybox on PATH', true, busybox ? test : test.skip],
];

describe.each(modes)('geo-db-refresh.sh marker check (%s)', (_name, useBusybox, it) => {
  it('installs a file with the marker in the last 128 KiB', () => {
    const db = fixture(SIZE - 1000);
    const res = run(useBusybox, db);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('geo-db-refresh: installed dbip-country-lite-');
    expect(readFileSync(res.target).equals(db)).toBe(true);
  });

  it.each([
    ['without a marker', fixture()],
    ['with the marker only in the first 100 KiB', fixture(50 * 1024)],
  ])('rejects a file %s and keeps the old database', (_case, db) => {
    const existing = Buffer.from('previous database');
    const res = run(useBusybox, db, existing);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('geo-db-refresh: not an MMDB file');
    expect(readFileSync(res.target).equals(existing)).toBe(true);
  });
});

describe('geo-db-refresh.sh without strings', () => {
  it('names the missing tool instead of blaming the file', () => {
    const bin = mkdtempSync(join(root, 'bin-'));
    symlinkSync(which('dirname') as string, join(bin, 'dirname'));
    const res = spawnSync(which('sh') as string, [SCRIPT], {
      env: { PATH: bin, GEO_MMDB_PATH: join(bin, 'country.mmdb') },
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('geo-db-refresh: strings not found');
  });
});
