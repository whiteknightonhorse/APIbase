/** T-1042 (REQ-AB-1207-1): the partner start view of /integrator/connect (no live handoff, partner with manage_url). */
import express from 'express';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  createIntegratorRouter,
  loadPartners,
  partners,
  type Partner,
} from '../../src/shop/routes/integrator.router';
import type { ShopTx } from '../../src/shop/db';

jest.mock('../../src/config', () => ({ config: {} }));

const SOUK = partners().find((p) => p.id === 'soukbase') as Partner;
const MANAGE = 'https://m.example/manage';
const WITH: Partner = { ...SOUK, id: 'withm', name: 'WithM', manage_url: MANAGE };
const WITHOUT: Partner = {
  ...SOUK,
  id: 'nom',
  name: 'NoM',
  manage_url: undefined,
  permission_url: undefined,
};
const LIVE_ID = '11111111-1111-4111-8111-111111111111';
// a handoff store: LIVE_ID is live for partner `withm` (register, no grant), every other id is dead
const db: ShopTx = {
  $queryRawUnsafe: (async (_q: string, id: string, pid: string) =>
    id === LIVE_ID && pid === 'withm'
      ? [
          {
            handoff_id: LIVE_ID,
            prefill: null,
            expected_wallet: null,
            mode: 'register',
            grant_requested: false,
            requested_scopes: null,
          },
        ]
      : []) as never,
  $executeRawUnsafe: (async () => 0) as never,
};

let server: ReturnType<express.Express['listen']>;
let base: string;
beforeAll(() => {
  const app = express();
  app.use(createIntegratorRouter({ limit: 10_000, db, partners: [WITH, WITHOUT] }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
const get = (q: string) => fetch(`${base}/integrator/connect${q}`);
/** the page body block: from the first `class="lp cn"` to the footer of the page */
const block = (h: string) => h.slice(h.indexOf('<div class="lp cn">'));

describe('T-1042 partner start view', () => {
  it('S1-live: the live registry, default router: soukbase start view, link to its manage_url, no form', async () => {
    const app = express();
    app.use(createIntegratorRouter({ limit: 10_000 }));
    const srv = app.listen(0);
    try {
      const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/integrator/connect?from=soukbase`;
      const h = await (await fetch(u)).text();
      expect(h).toContain('Start on Soukbase');
      expect(h).toContain(`href="${SOUK.manage_url}"`);
      expect(h).not.toContain('<form');
    } finally {
      srv.close();
    }
  });
  it('S1: from=<partner with manage_url>, no handoff: heading, link to manage_url, no form, no script, public cache', async () => {
    const r = await get('?from=withm');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    const h = await r.text();
    const b = block(h).slice(0, block(h).indexOf('</div>\n') + 7);
    expect(h).toContain('<h1>Start on WithM</h1>');
    expect(h).toContain(`<a class="lp-cta" href="${MANAGE}">Open your WithM seller page</a>`);
    expect(h).toContain('Back to WithM');
    expect(h).toContain(
      'This page opens from a link that WithM makes for your store. Open your WithM seller page and start there.',
    );
    expect(h).toContain(
      'No store is created from this page. To open a store on APIbase without WithM, use <a href="/integrator/connect">Connect your store</a>.',
    );
    expect(h).not.toContain('no longer valid');
    expect(b).not.toContain('<form');
    expect(b).not.toContain('<script');
    expect(b).not.toContain('<input');
  });

  it('S2: a dead handoff id adds the "no longer valid" line and keeps the view; cache is private', async () => {
    for (const q of [
      `?from=withm&handoff=${'2'.repeat(8)}-2222-4222-8222-222222222222`,
      '?from=withm&handoff=junk',
      '?from=withm&handoff[]=x',
    ]) {
      const r = await get(q);
      expect(r.headers.get('cache-control')).toBe('private, no-store');
      const h = await r.text();
      expect(h).toContain('<h1>Start on WithM</h1>');
      expect(h).toContain('This link from WithM is no longer valid.');
      expect(h).toContain(`href="${MANAGE}"`);
      expect(block(h)).not.toContain('<form');
      expect(block(h)).not.toContain('<script');
    }
  });

  it('S3: a partner without manage_url renders the form as before', async () => {
    for (const q of ['?from=nom', '?from=nom&handoff=junk']) {
      const h = await (await get(q)).text();
      expect(h).toContain('<form id="f"');
      expect(h).not.toContain('Start on NoM');
    }
    expect(await (await get('?from=nom&handoff=junk')).text()).toContain(
      'This link from NoM is no longer valid. You can still connect your store and return there.',
    );
    expect(await (await get('')).text()).toContain('<form id="f"');
  });

  it('S4: a live handoff of the partner with manage_url renders the existing handoff page', async () => {
    const r = await get(`?from=withm&handoff=${LIVE_ID}`);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    const h = await r.text();
    expect(h).toContain('<form id="f"');
    expect(h).toContain(`name="handoff" value="${LIVE_ID}"`);
    expect(h).not.toContain('Start on WithM');
  });

  it('the Markdown answer is unchanged for a partner with manage_url', async () => {
    const r = await fetch(`${base}/integrator/connect?from=withm`, {
      headers: { accept: 'text/markdown' },
    });
    const plain = await fetch(`${base}/integrator/connect`, {
      headers: { accept: 'text/markdown' },
    });
    expect(await r.text()).toBe(await plain.text());
  });

  it('S5: loadPartners throws on a non-https or empty manage_url and permission_url', () => {
    const d = mkdtempSync(join(tmpdir(), 'ps-'));
    const base = { ...SOUK };
    const load = (e: Record<string, unknown>) => {
      const f = join(d, 'p.json');
      writeFileSync(f, JSON.stringify([e]));
      return loadPartners(f);
    };
    expect(
      load({ ...base, manage_url: MANAGE, permission_url: 'https://m.example/allow' })[0],
    ).toMatchObject({
      manage_url: MANAGE,
      permission_url: 'https://m.example/allow',
    });
    for (const k of ['manage_url', 'permission_url'])
      for (const v of ['http://m.example/x', '', 5, null, ['https://m.example']])
        expect([
          k,
          String(v),
          (() => {
            try {
              load({ ...base, [k]: v });
              return false;
            } catch {
              return true;
            }
          })(),
        ]).toEqual([k, String(v), true]);
  });
});
