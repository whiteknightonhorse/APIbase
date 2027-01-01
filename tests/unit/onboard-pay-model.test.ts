/** T-0654: POST /onboard requires pay_model in a closed set and stores it. */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { onboardRouter } from '../../src/routes/onboard.router';
import { createSubmission } from '../../src/services/onboard.service';

jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/onboard.service', () => ({
  checkIpRateLimit: jest.fn(async () => ({ allowed: true })),
  createSubmission: jest.fn(async () => ({ submission_id: 'sub_test' })),
  findOpenSubmissions: jest.fn(async () => []),
  normalizeApiUrl: (u: string) => u,
  ONBOARD_OPEN_MAX_PER_CONTACT: 3,
}));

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

const valid = {
  company_name: 'Example Co',
  api_url: 'https://api.example.com',
  contact_email: 'a@example.com',
  category: 'other',
  description: 'An API',
};
const post = (body: unknown) =>
  fetch(`${base}/onboard`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('T-0654 pay_model', () => {
  it('missing pay_model is rejected', async () => {
    expect((await post(valid)).status).toBe(422);
  });
  it.each(['bogus', ['api_key'], { a: 1 }, 5])('invalid pay_model %p is rejected', async (v) => {
    const r = await post({ ...valid, pay_model: v });
    expect(r.status).toBe(422);
  });
  it.each(['api_key', 'x402_upstream'])('valid pay_model %s is stored', async (v) => {
    const r = await post({ ...valid, pay_model: v, upstream_consent: '1' });
    expect(r.status).toBe(200);
    expect(createSubmission).toHaveBeenLastCalledWith(
      expect.objectContaining({ pay_model: v }),
      expect.any(String),
    );
  });
  it('the form carries both radio values', async () => {
    const html = await (
      await fetch(`${base}/onboard`, { headers: { accept: 'text/html' } })
    ).text();
    expect(html).toContain('name="pay_model" value="api_key"');
    expect(html).toContain('name="pay_model" value="x402_upstream"');
  });
});

describe('T-1251 right to offer', () => {
  const sentence =
    "APIbase lists an API only when you operate the service behind it or hold its operator's written authorisation to resell it. A gateway to another company's models or data needs that authorisation.";
  const url =
    'https://github.com/whiteknightonhorse/APIbase/blob/main/docs/payments.md#key-based-providers';

  it('the form states the rule once and links to it', async () => {
    const html = await (
      await fetch(`${base}/onboard`, { headers: { accept: 'text/html' } })
    ).text();
    expect(html.split(sentence)).toHaveLength(2);
    expect(html).toContain(`href="${url}"`);
  });
  it('the JSON description carries the rule', async () => {
    const r = await fetch(`${base}/onboard`, { headers: { accept: 'application/json' } });
    expect(await r.json()).toMatchObject({ rules: { right_to_offer: { text: sentence, url } } });
  });
  it('api_key needs no other new key', async () => {
    expect((await post({ ...valid, pay_model: 'api_key' })).status).toBe(200);
  });
});
