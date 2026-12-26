/**
 * T-1093 (GENLAYER-PHASE3-1222 ruling-1): /attest/ and /dispute/ are in the off state -- no wallet
 * action, no GenLayer request, the contact route named. The live code path stays behind the switch.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as router from '../../src/routes/dispute-page.router';
import type { ReceiptIndex } from '../../src/services/receipt-index.service';

const ROOT = resolve(__dirname, '../..');
const ID = '9dbc77f9fd66bcb8714cd064f5681005';
const TX = '0x' + 'ab'.repeat(32);
const LIVE = { live: true, measured: '2026-12-22' };
const OFF = 'On-chain disputes are switched off';

// The state argument is the last, optional one of each render function.
const render = router as unknown as {
  renderDisputeForm: (state?: unknown) => string;
  renderDisputeReceipt: (
    id: string,
    body: string | null,
    measured: boolean,
    state?: unknown,
  ) => string;
  renderDisputeTx: (tx: string, ix: ReceiptIndex | null, state?: unknown) => string;
};

const BODY = JSON.stringify({
  schema: 'apibase-receipt/1',
  rail: 'x402-base',
  payer: '0x' + '11'.repeat(20),
  amount_atomic: '1000',
  billed: true,
  upstream_status: 502,
});

const INDEX: ReceiptIndex = {
  schema: 'apibase-receipt-index/1',
  payment_tx: TX,
  receipt_ids: [],
  refund_tx: null,
  first_seen_at: null,
};

const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/** The <p> elements of <main> that hold the contact link (nav and footer are outside <main>). */
const contactParagraphs = (html: string): string[] =>
  (
    html.slice(html.indexOf('<main'), html.indexOf('</main>')).match(/<p[ >][\s\S]*?<\/p>/g) ?? []
  ).filter((p) => p.includes('href="/contact"'));

const DEAD = [
  'dispute-btn',
  '/dispute/dispute.js',
  'Connect your wallet',
  'testnet-faucet',
  'Reading existing disputes',
  'rpc-bradbury',
];

function expectOff(html: string, subject: string, badge: string): void {
  expect(html).toContain(OFF);
  expect(html).toContain('href="/contact"');
  expect(contactParagraphs(html).some((p) => p.includes(`<code>${subject}</code>`))).toBe(true);
  expect(html).toContain(router.POLICY_SHA256);
  expect(html).toContain(`<span class="badge">${badge}</span>`);
  for (const dead of DEAD) expect(html).not.toContain(dead);
}

describe('GenLayer off state', () => {
  it('a: the switch is off and dated', async () => {
    const { GENLAYER_STATE } = await import('../../src/genlayer/' + 'gen-state');
    expect(GENLAYER_STATE).toEqual({ live: false, measured: '2026-12-22' });
    expect(Object.isFrozen(GENLAYER_STATE)).toBe(true);
  });

  it('b: the receipt claim page names the contact route and offers no wallet action', () => {
    const html = render.renderDisputeReceipt(ID, BODY, true);
    expectOff(html, ID, 'REFUND');
    expect(html).toContain(`href="/r/${ID}.refund.json"`);
  });

  it('c: the payment claim page does the same without a refund document', () => {
    const html = render.renderDisputeTx(TX, INDEX);
    expectOff(html, TX, 'not_measured');
    expect(html).not.toContain('.refund.json');
  });

  it('d: the form page says it once and keeps the form', () => {
    const html = render.renderDisputeForm();
    expect(html.split(OFF).length - 1).toBe(1);
    expect(html).toContain('<form method="get" action="/dispute/">');
  });

  it('e: the default is GENLAYER_STATE; the live state keeps the wallet path', async () => {
    const { GENLAYER_STATE } = await import('../../src/genlayer/' + 'gen-state');
    expect(render.renderDisputeForm()).toBe(render.renderDisputeForm(GENLAYER_STATE));
    expect(render.renderDisputeReceipt(ID, BODY, true)).toBe(
      render.renderDisputeReceipt(ID, BODY, true, GENLAYER_STATE),
    );
    expect(render.renderDisputeTx(TX, INDEX)).toBe(
      render.renderDisputeTx(TX, INDEX, GENLAYER_STATE),
    );
    for (const html of [
      render.renderDisputeReceipt(ID, BODY, true, LIVE),
      render.renderDisputeTx(TX, INDEX, LIVE),
    ]) {
      expect(html).toContain('dispute-btn');
      expect(html).toContain('<script type="module" src="/dispute/dispute.js"></script>');
      expect(html).toContain('Connect your wallet');
      expect(html).not.toContain('switched off');
    }
    expect(render.renderDisputeForm(LIVE)).not.toContain('switched off');
  });

  it('f: the static attest page says it once and offers no wallet action', () => {
    const html = read('static/attest/index.html');
    expect(html.split('Attesting on GenLayer is switched off').length - 1).toBe(1);
    for (const dead of [
      'read directly from the Bradbury RPC',
      'attest-btn',
      'testnet-faucet',
      'rpc-bradbury',
      'Connect your wallet',
    ]) {
      expect(html).not.toContain(dead);
    }
  });

  it('g: the attest script loads the chain module only on demand', () => {
    const src = read('scripts/attest/entry.ts');
    expect(src).not.toMatch(/^import (?!type )[^;]*from '\.\/chain'/m);
    expect(src).toContain("import('./chain')");
  });

  it('h: the site facts publish the switch', () => {
    const facts = JSON.parse(read('static/.well-known/site-facts.json'));
    expect(facts.genlayer.live).toBe(false);
    expect(facts.genlayer.state_measured).toBe('2026-12-22');
  });
});
