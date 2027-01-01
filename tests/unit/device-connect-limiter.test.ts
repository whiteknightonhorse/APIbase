/** T-1271 (ROUTE-AUTH-1227 F-B): the Bearer routes of /connect/device limit before the key lookup. */
import express, { type NextFunction, type Request, type Response } from 'express';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deviceConnectRouter } from '../../src/routes/device-connect.router';

const mockFindUnique = jest.fn(async () => null);

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => ({ agent: { findUnique: mockFindUnique } })),
}));
jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/services/device-connection.service', () => ({}));
jest.mock('../../src/pipeline/stages/device-oauth.stage', () => ({}));

const UNKNOWN_KEY = `ak_live_${'0'.repeat(32)}`;

describe('device connect limiters', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(deviceConnectRouter);
    app.use((err: { httpStatus?: number }, _req: Request, res: Response, _next: NextFunction) => {
      res.status(err.httpStatus ?? 500).end();
    });
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => mockFindUnique.mockClear());

  const call = async (method: string, path: string, address: string): Promise<number> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${UNKNOWN_KEY}`, 'x-forwarded-for': address },
    });
    await r.arrayBuffer();
    return r.status;
  };

  it('answers 429 to request 61 on connections, before the lookup, per address', async () => {
    const path = '/connect/device/connections';
    for (let i = 0; i < 60; i++) {
      expect(await call('GET', path, '203.0.113.1')).toBe(401);
    }
    expect(mockFindUnique).toHaveBeenCalledTimes(60);

    expect(await call('GET', path, '203.0.113.1')).toBe(429);
    // revoke shares the bucket of connections
    expect(await call('POST', '/connect/device/x/revoke', '203.0.113.1')).toBe(429);
    expect(mockFindUnique).toHaveBeenCalledTimes(60);

    expect(await call('GET', path, '203.0.113.2')).toBe(401);
  });

  it('answers 429 to request 11 on start with a wrong key, before the lookup', async () => {
    const path = '/connect/device/tuya/start';
    for (let i = 0; i < 10; i++) {
      expect(await call('POST', path, '203.0.113.3')).toBe(401);
    }
    expect(mockFindUnique).toHaveBeenCalledTimes(10);

    expect(await call('POST', path, '203.0.113.3')).toBe(429);
    expect(mockFindUnique).toHaveBeenCalledTimes(10);
  });

  it('lists the limiter before authMiddleware in each of the three registrations', () => {
    const src = readFileSync(join(__dirname, '../../src/routes/device-connect.router.ts'), 'utf8');
    for (const [path, limiter] of [
      ['/connect/device/tuya/start', 'startLimiter'],
      ['/connect/device/connections', 'deviceReadLimiter'],
      ['/connect/device/:connectionId/revoke', 'deviceReadLimiter'],
    ]) {
      const registration = new RegExp(`'${path}',\\s*${limiter},\\s*authMiddleware,`);
      expect(src).toMatch(registration);
    }
  });
});
