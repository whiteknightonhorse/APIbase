/**
 * T-1239 - stand-in for `ioredis` inside jest (wired by `moduleNameMapper` in jest.config.ts).
 * Every client gets a dead address; the other exports are those of the package.
 * The path import below does not match `^ioredis$`, so it loads the real package.
 */
import { appendFileSync } from 'node:fs';
import type { Redis as RedisClient } from '../../node_modules/ioredis';

const RealRedis: typeof RedisClient = require('../../node_modules/ioredis');

/** Nothing listens here; the `.child.ts` helpers fall back to the same address. */
const DEAD_URL = 'redis://127.0.0.1:55447';

class GuardedRedis extends RealRedis {
  constructor(...args: unknown[]) {
    // AMBIENT_REDIS_LOG=<file>: one line per client, naming the test file and the URL it asked for.
    if (process.env.AMBIENT_REDIS_LOG) {
      const url = typeof args[0] === 'object' || args[0] === undefined ? 'undefined' : args[0];
      appendFileSync(process.env.AMBIENT_REDIS_LOG, `${expect.getState().testPath}\t${url}\n`);
    }
    const options = Object.assign({}, ...args.filter((a) => typeof a === 'object'));
    // Either of these would win over the host and port of the URL.
    delete options.path;
    delete options.sentinels;
    super(DEAD_URL, options);
  }
}

// The package hangs its other exports on the class, so they are inherited; these two must not be.
Object.defineProperty(GuardedRedis, 'default', { enumerable: true, value: GuardedRedis });
Object.defineProperty(GuardedRedis, 'Redis', { enumerable: true, value: GuardedRedis });

export = GuardedRedis;
