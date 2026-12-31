/**
 * T-1239 - no client built inside jest may reach a Redis that listens on localhost:6379.
 * The import below goes through the `moduleNameMapper` entry of jest.config.ts, as src/ does.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Redis, { Redis as NamedRedis } from 'ioredis';

const DEAD = { host: '127.0.0.1', port: 55447 };
const clients: Redis[] = [];

function build(url: string | undefined, options: object = {}): Redis {
  const client = new Redis(url as string, { lazyConnect: true, ...options });
  clients.push(client);
  return client;
}

afterAll(() => clients.forEach((c) => c.disconnect()));

describe('ioredis guard (T-1239)', () => {
  it('a: no URL goes to the dead port, not to the ioredis default', () => {
    expect(build(undefined).options).toMatchObject(DEAD);
    expect(NamedRedis).toBe(Redis);
  });

  it('b: a localhost URL goes to the dead port too', () => {
    expect(build('redis://localhost:6379').options).toMatchObject(DEAD);
  });

  it('c: the options of the caller are kept', () => {
    const client = build(undefined, { maxRetriesPerRequest: 1, connectTimeout: 1000 });
    expect(client.options).toMatchObject({
      ...DEAD,
      maxRetriesPerRequest: 1,
      connectTimeout: 1000,
      lazyConnect: true,
    });
  });

  it('d: AMBIENT_REDIS_LOG records one line per client', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ambient-redis-'));
    const previous = process.env.AMBIENT_REDIS_LOG;
    process.env.AMBIENT_REDIS_LOG = join(dir, 'log.tsv');
    try {
      build('redis://localhost:6379');
      expect(readFileSync(join(dir, 'log.tsv'), 'utf8')).toBe(
        `${__filename}\tredis://localhost:6379\n`,
      );
    } finally {
      if (previous === undefined) delete process.env.AMBIENT_REDIS_LOG;
      else process.env.AMBIENT_REDIS_LOG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
