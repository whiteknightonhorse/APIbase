/**
 * T-0739: partner handoff (SOUKBASE-A16-1109 ruling-1 A-1) against a real Postgres (TEST_DATABASE_URL,
 * disposable): partner key, create/read, prefilled connect page, register binding, sweeper.
 */
import express from 'express';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hashApiKey } from '../../src/services/api-key.service';
import {
  buildSignInMessage,
  GRANT_SCOPE_WORDS,
  issueNonce,
} from '../../src/shop/auth/nonce.service';
import { encryptionKeyMessage, registerMerchant } from '../../src/shop/merchant.service';
import { ALLOWED_CATEGORIES } from '../../src/shop/moderation/categories';
import { sweepHandoffs, validateHandoffInput } from '../../src/shop/partner/handoff.service';
import {
  createIntegratorRouter,
  grantVariant,
  partners,
  type Partner,
} from '../../src/shop/routes/integrator.router';
import { createPartnerRouter } from '../../src/shop/routes/partner.router';
import { client, dbDescribe, migrate } from './helpers/shop-db';

// T-1042: the live registry gives soukbase a manage_url; this suite covers the form of a partner without one.
const noManage = (): Partner[] =>
  partners().map(({ manage_url: _m, permission_url: _p, ...rest }) => rest as Partner);

jest.mock('../../src/config', () => ({ config: {} }));
jest.mock('../../src/config/index', () => ({ config: {} }));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/moderation-ban.service', () => ({
  checkBan: async () => ({ banned: false, retryAfterSecs: 0 }),
  recordBlock: async () => undefined,
}));

type Row = Record<string, any>;

const KEY = 'pk_live_' + 'a1'.repeat(16);
const OTHER_KEY = 'pk_live_' + 'b2'.repeat(16);
const PARTNERS: Partner[] = [
  {
    id: 'soukbase',
    name: 'Soukbase',
    site: 'https://soukbase.com',
    return_url: 'https://soukbase.com/sell/apibase/return',
    key_sha256: hashApiKey(KEY),
    grant_mode: 'key',
  },
  {
    id: 'otherco',
    name: 'Other',
    site: 'https://other.example',
    return_url: 'https://other.example/r',
    key_sha256: hashApiKey(OTHER_KEY),
    grant_mode: 'key',
  },
];
const CONNECT_HTML = readFileSync(
  resolve(__dirname, '../../static/integrator/connect.html'),
  'utf-8',
);
const UUID0 = '00000000-0000-0000-0000-000000000000';

class FakeRedis {
  m = new Map<string, string>();
  async set(k: string, v: string) {
    this.m.set(k, v);
  }
  async getdel(k: string) {
    const v = this.m.get(k) ?? null;
    this.m.delete(k);
    return v;
  }
  async get() {
    return null;
  }
  async incr() {
    return 1;
  }
  async expire() {
    return 1;
  }
}

dbDescribe('T-0739 partner handoff', () => {
  const prisma = client();
  const q = (sql: string, ...v: unknown[]) => prisma.$queryRawUnsafe<Row[]>(sql, ...v);
  let server: ReturnType<express.Express['listen']>;
  let base = '';

  beforeAll(() => {
    migrate();
    const app = express();
    app.use(express.json());
    app.use(createPartnerRouter({ db: prisma as never, partners: () => PARTNERS }));
    app.use(createIntegratorRouter({ limit: 10_000, db: prisma as never, partners: noManage() }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await prisma.$disconnect();
  });

  const create = (body: unknown, key = KEY) =>
    fetch(`${base}/api/v1/shop/partners/handoffs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const read = (id: string, key = KEY) =>
    fetch(`${base}/api/v1/shop/partners/handoffs/${id}`, {
      headers: { authorization: `Bearer ${key}` },
    });
  const page = async (qs: string) => (await fetch(`${base}/integrator/connect${qs}`)).text();
  const newHandoff = async (body: Row = {}) => {
    const r = await create(body);
    expect(r.status).toBe(201);
    return (await r.json()) as { handoff_id: string; url: string; expires_at: string };
  };

  describe('partner key', () => {
    it('malformed and unknown keys are 401 partner_key_invalid', async () => {
      for (const auth of [
        undefined,
        'Bearer nope',
        `Bearer ${KEY.slice(0, -1)}`,
        `Basic ${KEY}`,
        `Bearer pk_live_${'c3'.repeat(16)}`,
      ]) {
        const r = await fetch(`${base}/api/v1/shop/partners/handoffs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
          body: '{}',
        });
        expect([auth, r.status]).toEqual([auth, 401]);
        expect((await r.json()).error_code).toBe('partner_key_invalid');
      }
      const r = await read(UUID0, `pk_live_${'c3'.repeat(16)}`);
      expect(r.status).toBe(401);
    });
  });

  describe('create', () => {
    it('201 with handoff_id, the connect url and expires_at (+24 h)', async () => {
      const h = await newHandoff({ seller_ref: 's-1', expected_wallet: '0x' + 'AB'.repeat(20) });
      expect(h.url).toBe(
        `https://apibase.pro/integrator/connect?from=soukbase&handoff=${h.handoff_id}`,
      );
      const ttl = Date.parse(h.expires_at) - Date.now();
      expect(ttl).toBeGreaterThan(23.9 * 3600_000);
      expect(ttl).toBeLessThanOrEqual(24 * 3600_000);
      const [row] = await q(
        `SELECT expected_wallet, state FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        h.handoff_id,
      );
      expect(row).toEqual({ expected_wallet: '0x' + 'ab'.repeat(20), state: 'created' });
    });

    it('validates each prefill field and names it (422 validation_failed)', async () => {
      const bad: Array<[Row, string]> = [
        [{ prefill: { name: '   ' } }, 'prefill.name'],
        [{ prefill: { site_url: 'http://shop.example' } }, 'prefill.site_url'],
        [{ prefill: { contact_email: 'not-an-email' } }, 'prefill.contact_email'],
        [{ prefill: { category: 'weapons-and-stuff' } }, 'prefill.category'],
        [{ prefill: { country: 'usa' } }, 'prefill.country'],
        [{ prefill: { slug: 'No Caps' } }, 'prefill.slug'],
        [{ prefill: { colour: 'red' } }, 'prefill.colour'],
        [{ prefill: { name: 7 } }, 'prefill.name'],
        [{ expected_wallet: '0x123' }, 'expected_wallet'],
        [{ seller_ref: 'x'.repeat(129) }, 'seller_ref'],
      ];
      for (const [body, field] of bad) {
        const r = await create(body);
        const j = await r.json();
        expect([field, r.status, j.error_code, j.field]).toEqual([
          field,
          422,
          'validation_failed',
          field,
        ]);
      }
      const ok = await create({
        prefill: {
          name: 'Northside Kicks',
          site_url: 'https://northside.example',
          contact_email: 'owner@northside.example',
          category: ALLOWED_CATEGORIES[0],
          country: 'DE',
          slug: 'northside-kicks',
        },
      });
      expect(ok.status).toBe(201);
    });

    it('T-0873: scopes ["quotes:read"] with mode grant is 201 and stored; any other scopes value is 422 field scopes', async () => {
      const h = await newHandoff({ mode: 'grant', scopes: ['quotes:read'] });
      const [row] = await q(
        `SELECT mode, requested_scopes FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        h.handoff_id,
      );
      expect(row).toEqual({ mode: 'grant', requested_scopes: ['quotes:read'] });
      const none = await newHandoff({ mode: 'grant', scopes: null });
      const [n] = await q(
        `SELECT requested_scopes FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        none.handoff_id,
      );
      expect(n.requested_scopes).toBeNull();
      const bad: Row[] = [
        { mode: 'register', scopes: ['quotes:read'] },
        { scopes: ['quotes:read'] },
        { mode: 'grant', scopes: [] },
        { mode: 'grant', scopes: ['orders:read'] },
        { mode: 'grant', scopes: ['quotes:read', 'quotes:read'] },
        { mode: 'grant', scopes: 'quotes:read' },
        { mode: 'grant', scopes: [7] },
      ];
      for (const body of bad) {
        const r = await create(body);
        const j = await r.json();
        expect([body, r.status, j.error_code, j.field]).toEqual([
          body,
          422,
          'validation_failed',
          'scopes',
        ]);
      }
    });
  });

  describe('read', () => {
    it('shows created, opened, registered and expired; never the prefill or the wallet', async () => {
      const h = await newHandoff({
        seller_ref: 'ref-7',
        prefill: { contact_email: 'p@x.example' },
        expected_wallet: '0x' + '11'.repeat(20),
      });
      const st = async () => (await (await read(h.handoff_id)).json()) as Row;
      let j = await st();
      expect(j.state).toBe('created');
      expect(j.seller_ref).toBe('ref-7');
      const text = JSON.stringify(j);
      expect(text).not.toContain('p@x.example');
      expect(text).not.toMatch(/prefill|expected_wallet|0x1111/);
      expect(j.opened_at).toBeUndefined();

      await page(`?from=soukbase&handoff=${h.handoff_id}`);
      j = await st();
      expect(j.state).toBe('opened');
      expect(typeof j.opened_at).toBe('string');

      const m = await q(`SELECT gen_random_uuid()::text AS id`);
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET state = 'registered', merchant_id = $2::uuid, slug = 'bound-shop',
            wallet_match = true, registered_at = now() WHERE handoff_id = $1::uuid`,
        h.handoff_id,
        m[0].id,
      );
      j = await st();
      expect(j).toMatchObject({
        state: 'registered',
        slug: 'bound-shop',
        merchant_id: m[0].id,
        wallet_match: true,
      });

      const e = await newHandoff();
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'
          WHERE handoff_id = $1::uuid`,
        e.handoff_id,
      );
      expect(((await (await read(e.handoff_id)).json()) as Row).state).toBe('expired');
    });

    it("another partner's id and an unknown id are 404", async () => {
      const h = await newHandoff();
      expect((await read(h.handoff_id, OTHER_KEY)).status).toBe(404);
      expect((await read(UUID0)).status).toBe(404);
      expect((await read('not-a-uuid')).status).toBe(404);
    });
  });

  describe('connect page', () => {
    it('a live handoff renders the hidden input, #pf with escaped JSON and the hint; state turns opened', async () => {
      const h = await newHandoff({
        prefill: { name: '</script><b>x', contact_email: 'a@b.example' },
        expected_wallet: '0x' + 'cd'.repeat(20),
      });
      const html = await page(`?from=soukbase&handoff=${h.handoff_id}`);
      expect(html).toContain(
        `<input type="hidden" name="handoff" value="${h.handoff_id}" data-partner="Soukbase" form="f">`,
      );
      const pf = /<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(html);
      expect(pf).not.toBeNull();
      expect(pf![1]).toContain('\\u003c/script\\u003e\\u003cb\\u003ex');
      expect(JSON.parse(pf![1])).toEqual({
        prefill: { name: '</script><b>x', contact_email: 'a@b.example' },
        expected_wallet: '0x' + 'cd'.repeat(20),
        mode: 'register', // T-0740
        grant_requested: false,
        seller_keys: 'hidden', // T-0801: the registry value of the partner
        email_given: true, // T-0867: the prefill carries contact_email
      });
      expect(html).toContain('Prefilled from Soukbase. Check the values and continue.');
      expect(html).not.toContain('no longer valid');
      const [row] = await q(
        `SELECT state, opened_at FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        h.handoff_id,
      );
      expect(row.state).toBe('opened');
      // opened once: a second open keeps opened_at
      await page(`?from=soukbase&handoff=${h.handoff_id}`);
      const [again] = await q(
        `SELECT opened_at FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        h.handoff_id,
      );
      expect(again.opened_at).toEqual(row.opened_at);
    });

    it('T-0832: the hint follows the keys the partner passed; without contact_email the page carries email_note', async () => {
      const without = await newHandoff({ prefill: { name: 'Shop' } });
      const html = await page(`?from=soukbase&handoff=${without.handoff_id}`);
      expect(html).toContain(
        '<p class="hint">Some fields are filled in from Soukbase. Check them and continue.</p>',
      );
      expect(html).not.toContain('Prefilled from');
      const pf = /<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(html)!;
      expect(JSON.parse(pf[1]).email_note).toBe(true);
      expect(html).toContain('does not pass your email');
      const withMail = await newHandoff({ prefill: { contact_email: 'a@b.example' } });
      const h2 = await page(`?from=soukbase&handoff=${withMail.handoff_id}`);
      expect(h2).toContain('Prefilled from Soukbase. Check the values and continue.');
      const pf2 = /<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(h2)!;
      expect(JSON.parse(pf2[1]).email_note).toBeUndefined();
    });

    it('T-0867: contact_email in the prefill sets email_given and no email_note; without it the reverse', async () => {
      const pfOf = (html: string) =>
        JSON.parse(/<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(html)![1]);
      const withMail = await newHandoff({ prefill: { contact_email: 'a@b.example' } });
      const a = pfOf(await page(`?from=soukbase&handoff=${withMail.handoff_id}`));
      expect(a.email_given).toBe(true);
      expect(a.email_note).toBeUndefined();
      const without = await newHandoff({ prefill: { name: 'Shop' } });
      const b = pfOf(await page(`?from=soukbase&handoff=${without.handoff_id}`));
      expect(b.email_given).toBeUndefined();
      expect(b.email_note).toBe(true);
    });

    it('T-0869: one_page is in #pf only for register + grant_requested; every other page renders as before', async () => {
      const pfOf = (html: string) =>
        JSON.parse(/<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(html)![1]);
      const prefill = { name: 'One Page Shop', contact_email: 'a@b.example' };
      const one = await page(
        `?from=soukbase&handoff=${(await newHandoff({ prefill, grant_requested: true })).handoff_id}`,
      );
      expect(pfOf(one)).toEqual({
        prefill,
        expected_wallet: null,
        mode: 'register',
        grant_requested: true,
        seller_keys: 'hidden',
        email_given: true,
        one_page: true,
      });
      expect(one).toContain('This is APIbase, the payment partner of Soukbase.');
      expect(one).toContain('<details id="more"><summary>More options</summary>');
      expect(one).not.toContain('Prefilled from Soukbase');
      // without the flag: the #pf of today, no one-page markup; the plain page and a dead link as before
      const plain = await page('?from=soukbase');
      const reg = await newHandoff({ prefill });
      const grant = await newHandoff({ prefill, mode: 'grant' });
      const pages = {
        reg: await page(`?from=soukbase&handoff=${reg.handoff_id}`),
        grant: await page(`?from=soukbase&handoff=${grant.handoff_id}`),
        dead: await page(`?from=soukbase&handoff=${UUID0}`),
      };
      expect(pfOf(pages.reg)).toEqual({
        prefill,
        expected_wallet: null,
        mode: 'register',
        grant_requested: false,
        seller_keys: 'hidden',
        email_given: true,
      });
      expect(pfOf(pages.grant)).toEqual({
        prefill: { name: 'One Page Shop' },
        expected_wallet: null,
        mode: 'grant',
        grant_requested: false,
        seller_keys: 'hidden',
      });
      for (const h of [plain, ...Object.values(pages)]) {
        expect(h).not.toContain('one_page');
        expect(h).not.toContain('the payment partner of');
        expect(h).not.toContain('<details id="more">');
      }
      expect(pages.reg).toContain('<ol class="cn-bar" id="bar">');
      expect(pages.reg).toContain('Prefilled from Soukbase. Check the values and continue.');
      expect(pages.dead).toBe(
        plain.replace(
          'It costs nothing.</p>',
          'It costs nothing.</p><p class="hint">This link from Soukbase is no longer valid. You can still connect your store and return there.</p>',
        ),
      );
    });

    it('T-0873: a scopes handoff page names only what is added; a mode-grant page without scopes is as before', async () => {
      const add = await page(
        `?from=soukbase&handoff=${(await newHandoff({ mode: 'grant', scopes: ['quotes:read'] })).handoff_id}`,
      );
      expect(add).toContain('<h1>One more permission for Soukbase</h1>');
      expect(add).toContain(
        `<p class="lp-sub">Soukbase already sells for your store. This adds one thing: it may ${GRANT_SCOPE_WORDS['quotes:read']}. Nothing else changes. You can stop Soukbase any time at <a href="/integrator/permissions?partner=soukbase">apibase.pro/integrator/permissions</a>.</p>`, // T-0943 (was: Nothing else changes, and you can revoke it any time.)
      );
      const sig = /<ol class="cn-sig" id="sig">([\s\S]*?)<\/ol>/.exec(add)?.[1] ?? '';
      expect(sig.match(/<li /g)).toHaveLength(1);
      expect(sig).toContain(
        "<b>Add this to Soukbase's permission</b><span>One free signature. The message you sign states the whole permission, old and new.</span>",
      );
      expect(add).toContain('<ol class="cn-bar" id="bar" hidden>');
      expect(add).toContain('<b>1 free signature</b>');
      expect(add).toContain('<span id="wtn">1</span> of 1');
      expect(add).not.toContain('Use a different payout wallet');
      expect(add).not.toContain('Allow Soukbase to sell');
      // without scopes: the mode-grant page of today, byte for byte
      const grant = await page(
        `?from=soukbase&handoff=${(await newHandoff({ mode: 'grant' })).handoff_id}`,
      );
      expect(grant).toContain('<h1>Allow Soukbase to sell for your store</h1>');
      expect(grant).toContain(
        '<p class="lp-sub">Soukbase will upload and import your catalog, register its own webhook endpoint and receive your order events, and read the outcome of each quote for your products, never who the buyer is. It gets no access to payouts, keys, orders or refunds. If Soukbase already has this permission, nothing new is given. You can stop Soukbase any time at <a href="/integrator/permissions?partner=soukbase">apibase.pro/integrator/permissions</a>.</p>', // T-0943 (was: You can revoke it any time.)
      );
      expect(grant).toContain(
        '<b>Allow Soukbase to sell for you</b><span>Uploads your catalog and receives your orders.</span>', // T-0943: the lead names where to stop it (was: Revocable any time.)
      );
      expect(grant).not.toContain('One more permission');
      const tpl = CONNECT_HTML;
      const today = grantVariant(tpl, 'Soukbase', { mode: 'grant', grant_requested: false });
      for (const scopes of [null, [], undefined])
        expect(
          grantVariant(tpl, 'Soukbase', { mode: 'grant', grant_requested: false, scopes }),
        ).toBe(today);
    });

    it('T-1099: only the mode-grant page without scopes says that a permission already held gives nothing new; #pt carries data-back', async () => {
      const SENT = 'If Soukbase already has this permission, nothing new is given.';
      // the inline script holds its own text for every page; only the markup differs per page
      const markup = (h: string) => h.replace(/<script>[\s\S]*?<\/script>/g, '');
      const at = async (body: Row) =>
        page(`?from=soukbase&handoff=${(await newHandoff(body)).handoff_id}`);
      const grant = markup(await at({ mode: 'grant' }));
      expect(grant.split(SENT)).toHaveLength(2);
      expect(grant).toContain(`${SENT} You can stop Soukbase any time at `);
      for (const body of [
        { mode: 'grant', scopes: ['quotes:read'] },
        {},
        { grant_requested: true },
      ] as Row[])
        expect(markup(await at(body))).not.toContain('nothing new is given');
      expect(
        grantVariant(CONNECT_HTML, 'Soukbase', { mode: 'register', grant_requested: false }),
      ).toBe(CONNECT_HTML);

      const back = (h: string) => /<a id="pt"[^>]* data-back="([^"]*)"/.exec(h)?.[1];
      expect(back(grant)).toBe('https://soukbase.com'); // no manage_url, no back_url: the site
      const live = partners().find((p) => p.id === 'soukbase') as Partner;
      const bare = noManage().find((p) => p.id === 'soukbase') as Partner;
      const h = await newHandoff({ mode: 'grant' });
      for (const [p, want] of [
        [live, 'https://soukbase.com/manage'],
        [
          { ...bare, back_url: 'https://soukbase.com/b?x=1&y="2"' },
          'https://soukbase.com/b?x=1&amp;y=&quot;2&quot;',
        ],
      ] as Array<[Partner, string]>) {
        const app = express();
        app.use(createIntegratorRouter({ limit: 10_000, db: prisma as never, partners: [p] }));
        const srv = app.listen(0);
        try {
          const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/integrator/connect?from=soukbase&handoff=${h.handoff_id}`;
          expect(back(await (await fetch(u)).text())).toBe(want);
        } finally {
          srv.close();
        }
      }
    });

    it('T-0867: mode grant never puts the prefill e-mail on the page', async () => {
      const g = await newHandoff({
        mode: 'grant',
        prefill: { name: 'Shop', contact_email: 'grant-canary@b.example' },
      });
      const html = await page(`?from=soukbase&handoff=${g.handoff_id}`);
      expect(html).not.toContain('grant-canary@b.example');
      const pf = /<script type="application\/json" id="pf">([^<]*)<\/script>/.exec(html)!;
      const j = JSON.parse(pf[1]);
      expect(j.mode).toBe('grant');
      expect(j.prefill).toEqual({ name: 'Shop' });
      expect(j.email_given).toBeUndefined();
      expect(j.email_note).toBeUndefined();
    });

    it('T-0832/T-0869: the one-signature handoff shows one hint and the four rows under More options; the direct flow is unchanged', async () => {
      const g = await newHandoff({ grant_requested: true });
      const html = await page(`?from=soukbase&handoff=${g.handoff_id}`);
      // T-0869: one-page mode replaces the T-0832 sentence and its own details with the fold
      expect(html).toContain(
        '<p class="hint">One free signature. No gas, no money leaves your wallet.</p>',
      );
      expect(html).not.toContain('One free signature, no gas: it registers your store');
      expect(html).toMatch(
        /<details id="more"><summary>More options<\/summary>\n<h3>What the message says<\/h3>\n<ol class="cn-sig" id="sig">\n(<li data-n="\d">[^\n]*\n){4}<\/ol>\n/,
      );
      expect(html).not.toContain('The one message you sign states');
      const plain = await page('?from=soukbase');
      expect(plain).not.toContain('What the message says');
      expect(plain).toContain('<b>3 free signatures</b>');
      const direct = await newHandoff({});
      expect(await page(`?from=soukbase&handoff=${direct.handoff_id}`)).not.toContain(
        'What the message says',
      );
    });

    it('expired, foreign, registered and malformed handoffs render the plain page plus the hint, no echo', async () => {
      const plain = await page('?from=soukbase');
      const expired = await newHandoff();
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET expires_at = now() - interval '1 second' WHERE handoff_id = $1::uuid`,
        expired.handoff_id,
      );
      const foreign = (await (await create({}, OTHER_KEY)).json()) as { handoff_id: string };
      const registered = await newHandoff();
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET state = 'registered' WHERE handoff_id = $1::uuid`,
        registered.handoff_id,
      );
      const hint =
        '<p class="hint">This link from Soukbase is no longer valid. You can still connect your store and return there.</p>';
      for (const id of [
        expired.handoff_id,
        foreign.handoff_id,
        registered.handoff_id,
        UUID0,
        '%3Cscript%3Ex',
        'nope',
      ]) {
        const html = await page(`?from=soukbase&handoff=${id}`);
        expect(html).toBe(plain.replace('It costs nothing.</p>', `It costs nothing.</p>${hint}`));
        expect(html).not.toContain(decodeURIComponent(id));
        expect(html).not.toContain('id="pf"');
      }
      const [f] = await q(
        `SELECT state FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`,
        foreign.handoff_id,
      );
      expect(f.state).toBe('created');
    });

    it('the page without a handoff is unchanged: no hint, no #pf, no handoff input', async () => {
      const plain = await page('');
      expect(await page('?from=nobody&handoff=' + UUID0)).toBe(plain);
      for (const qs of ['', '?from=soukbase']) {
        const html = await page(qs);
        expect(html).not.toContain('no longer valid');
        expect(html).not.toContain('Prefilled from');
        expect(html).not.toContain('id="pf"');
        expect(html).not.toContain('name="handoff"');
        expect(html).not.toContain('{{HANDOFF_HINT}}');
      }
    });

    it('the Continue href carries apibase_slug and handoff; the register body carries handoff_id', () => {
      expect(CONNECT_HTML).toContain(
        "pt.dataset.return + '?apibase_slug=' + encodeURIComponent(slug) + (F.handoff ? '&handoff=' + encodeURIComponent(F.handoff.value) : '')",
      );
      expect(CONNECT_HTML).toContain('handoff_id: x.handoff');
      expect(CONNECT_HTML).toContain("'⚠ Different wallet'");
      expect(CONNECT_HTML).not.toContain('Continue with this wallet');
      expect(CONNECT_HTML).toContain(
        "Switch to that account in your wallet' + (WL.length ? ', or press Other wallet.' : '.')",
      );
    });
  });

  describe('register binding', () => {
    const redis = new FakeRedis();
    const register = async (
      handoff_id: unknown,
      wallet = privateKeyToAccount(generatePrivateKey()),
    ) => {
      const nonce = await issueNonce(wallet.address, redis as never);
      const message = buildSignInMessage({
        address: wallet.address,
        purpose: 'register',
        nonce,
        issuedAt: new Date().toISOString(),
      });
      const k = { kid: 'k1', alg: 'x25519', pub: 'AAAA' };
      const slug = 'hs-' + wallet.address.slice(2, 10).toLowerCase();
      const r = await registerMerchant(
        {
          wallet: wallet.address,
          slug,
          name: 'Handoff Shop',
          category: ALLOWED_CATEGORIES[0],
          country: 'DE',
          contact_email: 'h@shop.example',
          site_url: 'https://shop.example',
          encryption_key: {
            ...k,
            sig_by_wallet: await wallet.signMessage({ message: encryptionKeyMessage(k) }),
          },
          handoff_id,
          signed: { message, signature: await wallet.signMessage({ message }) },
        },
        { db: prisma as never, redis: redis as never, path: '/api/v1/shop/merchants' },
      );
      return { ...r, slug, wallet: wallet.address.toLowerCase() };
    };
    const row = async (id: string) =>
      (await q(`SELECT * FROM shop_partner_handoffs WHERE handoff_id = $1::uuid`, id))[0];
    const staleEvents = async () =>
      Number(
        (
          await q(
            `SELECT count(*)::int AS n FROM shop_connect_events WHERE error_code = 'handoff_stale'`,
          )
        )[0].n,
      );

    it('a live handoff binds: registered, slug, merchant_id, wallet_match true, prefill nulled', async () => {
      const w = privateKeyToAccount(generatePrivateKey());
      const h = await newHandoff({
        prefill: { contact_email: 'h@shop.example' },
        expected_wallet: w.address,
      });
      await page(`?from=soukbase&handoff=${h.handoff_id}`);
      const r = await register(h.handoff_id, w);
      const b = await row(h.handoff_id);
      expect(b).toMatchObject({
        state: 'registered',
        slug: r.slug,
        merchant_id: r.merchant_id,
        wallet_match: true,
        prefill: null,
      });
      expect(b.registered_at).toBeInstanceOf(Date);
      const j = (await (await read(h.handoff_id)).json()) as Row;
      expect(j).toMatchObject({ state: 'registered', slug: r.slug, wallet_match: true });
      expect(JSON.stringify(j)).not.toContain(r.wallet);
    });

    it('a different signing wallet binds with wallet_match false (a warning, never a refusal)', async () => {
      const h = await newHandoff({ expected_wallet: '0x' + '22'.repeat(20) });
      const r = await register(h.handoff_id);
      expect(r.status).toBe('pending');
      expect(await row(h.handoff_id)).toMatchObject({ state: 'registered', wallet_match: false });
    });

    it('a handoff without expected_wallet binds with wallet_match true', async () => {
      const h = await newHandoff();
      await register(h.handoff_id);
      expect(await row(h.handoff_id)).toMatchObject({ state: 'registered', wallet_match: true });
    });

    it('a stale (expired) handoff: registration succeeds, the handoff stays unbound, one handoff_stale event', async () => {
      const h = await newHandoff({ prefill: { slug: 'stale-one' } });
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET expires_at = now() - interval '1 second' WHERE handoff_id = $1::uuid`,
        h.handoff_id,
      );
      const before = await staleEvents();
      const r = await register(h.handoff_id);
      expect(r.status).toBe('pending');
      const b = await row(h.handoff_id);
      expect(b.state).toBe('created');
      expect(b.merchant_id).toBeNull();
      expect(await staleEvents()).toBe(before + 1);
      // an unknown uuid is stale too; a malformed id is ignored (never an error, no event)
      await register(UUID0);
      expect(await staleEvents()).toBe(before + 2);
      await register('not-a-uuid');
      await register(undefined);
      expect(await staleEvents()).toBe(before + 2);
    });

    it('an already registered handoff is not rebound', async () => {
      const h = await newHandoff();
      const first = await register(h.handoff_id);
      await register(h.handoff_id);
      expect((await row(h.handoff_id)).merchant_id).toBe(first.merchant_id);
    });
  });

  describe('sweeper', () => {
    it('nulls the prefill of expired handoffs and deletes rows older than 30 days', async () => {
      const live = await newHandoff({ prefill: { contact_email: 'live@x.example' } });
      const old = await newHandoff({ prefill: { contact_email: 'old@x.example' } });
      const ancient = await newHandoff({ prefill: { contact_email: 'anc@x.example' } });
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
          WHERE handoff_id = $1::uuid`,
        old.handoff_id,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE shop_partner_handoffs SET created_at = now() - interval '31 days', expires_at = now() - interval '30 days'
          WHERE handoff_id = $1::uuid`,
        ancient.handoff_id,
      );
      const r = await sweepHandoffs(prisma as never, new Date());
      expect(r.prefill_nulled).toBeGreaterThanOrEqual(1);
      expect(r.deleted).toBeGreaterThanOrEqual(1);
      const rows = await q(
        `SELECT handoff_id::text AS id, prefill FROM shop_partner_handoffs WHERE handoff_id = ANY($1::uuid[])`,
        [live.handoff_id, old.handoff_id, ancient.handoff_id],
      );
      const by = Object.fromEntries(rows.map((x) => [x.id, x.prefill]));
      expect(by[live.handoff_id]).toEqual({ contact_email: 'live@x.example' });
      expect(by[old.handoff_id]).toBeNull();
      expect(ancient.handoff_id in by).toBe(false);
    });
  });
});

describe('validateHandoffInput prefill key handling (T-0748)', () => {
  const fieldOf = (body: unknown): string | undefined => {
    try {
      validateHandoffInput(body);
    } catch (e) {
      return (e as { field?: string }).field;
    }
    return undefined;
  };
  const clean = () => {
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'x')).toBe(false);
  };

  it.each([
    ['__proto__', JSON.parse('{"prefill":{"__proto__":"x"}}')],
    ['constructor', { prefill: { constructor: 'x' } }],
    ['toString', { prefill: { toString: 'x' } }],
  ])('rejects prefill.%s without touching the prototype', (name, body) => {
    expect(fieldOf(body)).toBe('prefill.' + name);
    clean();
  });

  it('returns exactly the six own keys for a fully valid prefill', () => {
    const prefill = {
      name: 'Northside Kicks',
      site_url: 'https://northside.example',
      contact_email: 'owner@northside.example',
      category: ALLOWED_CATEGORIES[0],
      country: 'DE',
      slug: 'northside-kicks',
    };
    const out = validateHandoffInput({ prefill }).prefill;
    expect(Object.keys(out ?? {}).sort()).toEqual(Object.keys(prefill).sort());
    expect(out).toEqual(prefill);
    clean();
  });

  it('names the first offending key in input order', () => {
    expect(fieldOf({ prefill: { colour: 'red', name: 7 } })).toBe('prefill.colour');
    expect(fieldOf({ prefill: { name: 7, colour: 'red' } })).toBe('prefill.name');
  });
});
