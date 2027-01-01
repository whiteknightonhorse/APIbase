/** T-1252: the x402/MPP choice of /onboard requires a consent to resale, stored as its version. */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { onboardRouter, UPSTREAM_CONSENT } from '../../src/routes/onboard.router';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom');

const create = jest.fn(async (_args: unknown) => ({}));
const outbox = jest.fn(async (_args: unknown) => ({}));

jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/redis.service', () => ({
  ensureRedisConnected: async () => ({ incr: async () => 1, expire: async () => 1 }),
}));
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({
    onboardingSubmission: { findMany: async () => [], create: (a: unknown) => create(a) },
    outbox: { create: (a: unknown) => outbox(a) },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  }),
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
beforeEach(() => jest.clearAllMocks());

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
const get = async (accept: string) =>
  (await fetch(`${base}/onboard`, { headers: { accept } })).text();

const stored = (v: string | null) => {
  expect(create).toHaveBeenCalledWith({
    data: expect.objectContaining({ upstream_consent: v }),
  });
  expect(outbox).toHaveBeenCalledWith({
    data: expect.objectContaining({
      event_type: 'form_submission',
      payload: expect.objectContaining({ upstream_consent: v }),
    }),
  });
};

describe('T-1252 consent to resale', () => {
  it.each([undefined, '', '2', ['1'], { v: '1' }, 1, 'x'.repeat(17)])(
    'x402_upstream with upstream_consent=%p is 422 and stores nothing',
    async (v) => {
      const r = await post({ ...valid, pay_model: 'x402_upstream', upstream_consent: v });
      expect(r.status).toBe(422);
      const body = (await r.json()) as { errors: { field: string; message: string }[] };
      expect(body).toMatchObject({ status: 'validation_error', consent: UPSTREAM_CONSENT });
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0].field).toBe('upstream_consent');
      expect(body.errors[0].message).toContain('send "upstream_consent": "1"');
      expect(create).not.toHaveBeenCalled();
    },
  );
  it('x402_upstream with the version is accepted and stored', async () => {
    const r = await post({ ...valid, pay_model: 'x402_upstream', upstream_consent: '1' });
    expect(r.status).toBe(200);
    stored('1');
  });
  it.each([undefined, '1'])('api_key with upstream_consent=%p stores null', async (v) => {
    const r = await post({ ...valid, pay_model: 'api_key', upstream_consent: v });
    expect(r.status).toBe(200);
    stored(null);
  });
  it('the JSON description carries the consent', async () => {
    expect(JSON.parse(await get('application/json'))).toMatchObject({
      consent: { version: '1', text: UPSTREAM_CONSENT.text },
      fields: {
        upstream_consent: {
          type: 'string',
          required: 'when pay_model is x402_upstream',
          value: '1',
        },
      },
    });
  });
  it('the form carries the text once, in a row hidden until x402/MPP is chosen', async () => {
    const html = await get('text/html');
    expect(html.split(UPSTREAM_CONSENT.text)).toHaveLength(2);
    expect(html).toContain('<label id="ob-upstream_consent-row" hidden>');
  });
  it('the page script shows the row for x402/MPP only and checks the box', async () => {
    const { window } = new JSDOM(await get('text/html'), { runScripts: 'dangerously' });
    const doc = window.document;
    const sent: { upstream_consent: string }[] = [];
    window.fetch = async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return { status: 500, json: async () => ({}) };
    };
    const pick = (v: string) => doc.querySelector(`input[name=pay_model][value=${v}]`).click();
    const submit = () =>
      doc.getElementById('ob-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    const row = doc.getElementById('ob-upstream_consent-row');
    const box = doc.getElementById('ob-upstream_consent');
    const error = doc.getElementById('ob-upstream_consent-err');
    for (const [k, v] of Object.entries({ ...valid, api_url: 'https://api.example.com/v1' }))
      doc.getElementById(`ob-${k}`).value = v;

    expect(row.hidden).toBe(true);
    pick('x402_upstream');
    expect(row.hidden).toBe(false);
    submit();
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe('Tick the box to allow APIbase to resell your endpoint');
    expect(sent).toHaveLength(0);

    pick('api_key');
    expect(row.hidden).toBe(true);
    expect(error.hidden).toBe(true);
    box.checked = true;
    submit();
    expect(sent[0].upstream_consent).toBe('');

    await new Promise((resolve) => setTimeout(resolve, 0));
    pick('x402_upstream');
    submit();
    expect(sent[1].upstream_consent).toBe('1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    window.close();
  });
});
