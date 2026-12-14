/** T-1055: POST /onboard dedupe and per-contact open limit (mocked prisma). */
import express from 'express';
import type { AddressInfo } from 'node:net';

const findMany = jest.fn();
const create = jest.fn(async () => ({}));
const outboxCreate = jest.fn(async () => ({}));
jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: jest.fn(async () => ({
    incr: async () => 1,
    expire: async () => 1,
    ttl: async () => 1,
  })),
}));
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({
    onboardingSubmission: { findMany, create },
    outbox: { create: outboxCreate },
    $transaction: async (ops: unknown[]) => Promise.all(ops),
  }),
}));

import { onboardRouter } from '../../src/routes/onboard.router';

let server: ReturnType<express.Express['listen']>;
let base: string;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use(onboardRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  findMany.mockReset();
  create.mockClear();
  outboxCreate.mockClear();
});

const valid = {
  company_name: 'Example Co',
  api_url: 'https://api.example.com/v1',
  contact_email: 'A@Example.com',
  category: 'other',
  description: 'An API',
  pay_model: 'api_key',
};
const post = (body: unknown) =>
  fetch(`${base}/onboard`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const row = (id: string, url: string) => ({ submission_id: id, api_url: url });

describe('T-1055 dedupe and limit', () => {
  it('duplicate with other host case and trailing slash returns the first id', async () => {
    findMany.mockResolvedValue([row('sub_first', 'https://API.Example.com/v1/')]);
    const r = await post(valid);
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j).toMatchObject({ status: 'accepted', submission_id: 'sub_first', duplicate: true });
    expect(create).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
  });
  it('fourth distinct URL is held with pending_limit', async () => {
    findMany.mockResolvedValue([
      row('s1', 'https://a.example.com'),
      row('s2', 'https://b.example.com'),
      row('s3', 'https://c.example.com'),
    ]);
    const r = await post(valid);
    const j = await r.json();
    expect(r.status).toBe(429);
    expect(j.status).toBe('pending_limit');
    expect(j.retry_after).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
  });
  it('rows of another contact, rejected or accepted rows do not count (query scope)', async () => {
    findMany.mockResolvedValue([row('s1', 'https://a.example.com')]);
    const r = await post(valid);
    expect(r.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    const arg = findMany.mock.calls[0][0];
    expect(arg.where.status).toEqual({ in: ['pending', 'waitlisted'] });
    expect(arg.where.contact_email).toEqual({ equals: 'A@Example.com', mode: 'insensitive' });
  });
  it('a waitlisted row counts toward the limit', async () => {
    // the query admits waitlisted; three such rows hold the contact
    findMany.mockResolvedValue([
      row('w1', 'https://a.example.com'),
      row('w2', 'https://b.example.com'),
      row('w3', 'https://c.example.com'),
    ]);
    expect((await post(valid)).status).toBe(429);
    expect(findMany.mock.calls[0][0].where.status.in).toContain('waitlisted');
  });
  it('lookup failure is the existing 500', async () => {
    findMany.mockRejectedValue(new Error('db'));
    expect((await post(valid)).status).toBe(500);
  });
});
