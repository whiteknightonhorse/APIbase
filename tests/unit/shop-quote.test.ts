/** T-INT-07 QT1-QT12 against a real Postgres (TEST_DATABASE_URL, disposable). */
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { QuoteError } from '../../src/shop/quote.errors';
import { ShopGateError } from '../../src/shop/auth/terms.guard';
import {
  cancelOrder,
  computeFeeCents,
  PAY_MARGIN_S,
  countPaidTestOrders24h,
  createQuote,
  getQuote,
} from '../../src/shop/quote.service';
import { createOrderRouter } from '../../src/shop/routes/order.router';
import { forMcp } from '../../src/shop/tools/order.tools';
import { toMicroUsdc } from '../../src/config/x402.config';
import { PUBLIC_ORIGIN } from '../../src/services/public-receipt.service';
import { client, dbDescribe, migrate, mkMerchant } from './helpers/shop-db';
import type { ShopDeps } from '../../src/shop/merchant-lifecycle.service';

jest.mock('../../src/config', () => ({ config: { ENCRYPTION_KEY: 'k'.repeat(40) } }));
jest.mock('../../src/config/x402.config', () => ({
  ...jest.requireActual('../../src/config/x402.config'),
  getX402Config: () => ({
    network: 'eip155:8453',
    usdcAddress: '0xUSDC',
    paymentAddress: '0xPLATFORMPAYTO',
  }),
}));
jest.mock('../../src/services/prisma.service', () => ({
  getPrisma: () => ({ agent: { findUnique: async () => ({ agent_id: 'quote-key-agent' }) } }),
}));
jest.mock('../../src/services/moderation-ban.service', () => ({
  checkBan: jest.fn(async () => ({ banned: false, retryAfterSecs: 0 })),
}));
const idemStore = new Map<string, { status: string; code?: number; body?: string }>();
jest.mock('../../src/services/idempotency.service', () => ({
  checkIdempotency: async (a: string, k: string) => {
    const r = idemStore.get(`${a}:${k}`);
    if (!r) return { action: 'proceed' };
    if (r.status === 'PENDING') return { action: 'conflict', retryAfter: 2 };
    return { action: 'return_cached', statusCode: r.code, body: r.body };
  },
  setPending: async (a: string, k: string) =>
    void idemStore.set(`${a}:${k}`, { status: 'PENDING' }),
  finalizeIdempotency: async (
    a: string,
    k: string,
    _e: string,
    s: string,
    code: number,
    body: string,
  ) => void idemStore.set(`${a}:${k}`, { status: s, code, body }),
  clearIdempotency: async (a: string, k: string) => void idemStore.delete(`${a}:${k}`),
}));

type Row = Record<string, any>;
const E = process['env'];

dbDescribe('shop quotes', () => {
  const prisma = client();
  const counters = new Map<string, number>();
  const deps: ShopDeps = {
    db: prisma as never,
    transaction: (fn) => prisma.$transaction((tx) => fn(tx as never)),
    redis: {
      incr: async (k: string) => {
        counters.set(k, (counters.get(k) ?? 0) + 1);
        return counters.get(k)!;
      },
      expire: async () => 1,
    } as never,
  };
  let n = 0;
  const tag = () => `${Date.now().toString(36)}q${n++}`;
  const buyer = () => ({ identity: `agent:${tag()}` });
  const PLATFORM = '0xPLATFORMPAYTO';
  const PAYOUT = '0x00000000000000000000000000000000000b0b0b';

  beforeAll(() => migrate());
  afterAll(() => prisma.$disconnect());
  beforeEach(() => {
    Object.assign(E, {
      INTEGRATOR_FEE_ENABLED: 'true',
      INTEGRATOR_BASE_ORDERS_ENABLED: 'true',
      MPP_ENABLED: 'true',
      INTEGRATOR_TEST_SKU_DAILY_CAP: '3',
    });
    idemStore.clear();
  });

  async function activate(merchant_id: string, over = '') {
    for (const doc_id of ['merchant-agreement', 'aup', 'dpa', 'refund-framework']) {
      const have = await prisma.$queryRawUnsafe<unknown[]>(
        `SELECT 1 FROM shop_legal_docs WHERE doc_id = $1`,
        doc_id,
      );
      if (have.length === 0) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO shop_legal_docs (doc_id, version, sha256, url, effective_from, body_md)
           VALUES ($1, 'int07', $2, $3, now() - interval '1 day', 'b')`,
          doc_id,
          doc_id.padEnd(64, '0'),
          `/legal/${doc_id}`,
        );
      }
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO shop_acceptances (merchant_id, doc_id, version, sha256, method, signer, signature, message)
       SELECT DISTINCT ON (doc_id) $1::uuid, doc_id, version, sha256, 'wallet_signature', 's', 'sig', 'm'
         FROM shop_legal_docs WHERE doc_id IN ('merchant-agreement','aup','dpa','refund-framework')
        ORDER BY doc_id, effective_from DESC`,
      merchant_id,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE shop_merchants SET status = 'active', payout_wallet_base = $2 ${over}
        WHERE merchant_id = $1::uuid`,
      merchant_id,
      PAYOUT,
    );
  }
  const shop = async (over = '') => {
    const id = await mkMerchant(prisma, tag());
    await activate(id, over);
    return id;
  };
  const OLD = `, created_at = now() - interval '90 days'`;
  async function product(
    merchant_id: string,
    o: {
      sku?: string;
      price?: number;
      stock?: number | null;
      test?: boolean;
      cat?: string;
      mode?: string;
    } = {},
  ) {
    const sku = o.sku ?? `sku-${tag()}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO shop_products (moderation_status, merchant_id, sku, title, price_usd, available, is_test, category, fulfillment_mode, shipping_options)
       VALUES ('ok', $1::uuid, $2, 'Thing', $3::numeric, $4::int, $5, $6, $7,
               '[{"id": "std", "label": "Standard", "price_usd": 5}]'::jsonb)`,
      merchant_id,
      sku,
      o.price ?? 10,
      o.stock === undefined ? null : o.stock,
      o.test ?? false,
      o.cat ?? 'books',
      o.mode ?? 'instant',
    );
    return sku;
  }
  const endpoint = (merchant_id: string, events = ['order.paid'], status = 'active') =>
    prisma.$executeRawUnsafe(
      `INSERT INTO shop_webhook_endpoints (merchant_id, url, secret_hash, events, status)
       VALUES ($1::uuid, 'https://hook.example/h', 'x', $2::text[], $3)`,
      merchant_id,
      events,
      status,
    );
  const q = (id: string, items: Array<{ sku: string; qty?: number }>, b = buyer()) =>
    createQuote(deps, id, b, { items: items.map((i) => ({ sku: i.sku, qty: i.qty ?? 1 })) });
  const fail = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e) => e,
    );
  const row = async (sql: string, ...v: unknown[]) =>
    (await prisma.$queryRawUnsafe<Row[]>(sql, ...v))[0];
  const fee = async (quote_id: string) =>
    (await row(`SELECT fee_usd::float8 AS f FROM shop_quotes WHERE quote_id = $1::uuid`, quote_id))
      .f;
  const reserved = async (m: string, sku: string) =>
    (
      await row(
        `SELECT reserved FROM shop_products WHERE merchant_id = $1::uuid AND sku = $2`,
        m,
        sku,
      )
    ).reserved;

  it('QT1: $89 -> total 89, fee 1.34 (0 when off); $3 -> 0.05; pay block', async () => {
    const m = await shop();
    const sku = await product(m, { price: 89 });
    const r = await q(m, [{ sku }]);
    expect(r.total_usd).toBe(89);
    expect(await fee(r.quote_id)).toBe(1.34);
    expect(r.pay.x402?.payTo).toBe(PAYOUT);
    expect(r.pay.x402?.payTo).not.toBe(PLATFORM);
    expect(r.pay.x402?.amount).toBe(toMicroUsdc(89));
    expect(r.pay.x402?.extra.quote_id).toBe(r.quote_id);
    expect(r.pay.mpp?.url.endsWith(`/api/v1/shop/quotes/${r.quote_id}/pay`)).toBe(true);
    expect(forMcp(r).pay.mpp).toBeUndefined();

    E.INTEGRATOR_FEE_ENABLED = 'false';
    expect(await fee((await q(m, [{ sku }])).quote_id)).toBe(0);

    E.INTEGRATOR_FEE_ENABLED = 'true';
    const cheap = await product(m, { price: 3 });
    expect(await fee((await q(m, [{ sku: cheap }])).quote_id)).toBe(0.05);
    expect(computeFeeCents(8900, false)).toBe(134);

    E.INTEGRATOR_BASE_ORDERS_ENABLED = 'false';
    const r4 = await q(m, [{ sku }]);
    expect('x402' in r4.pay).toBe(false);
  });

  it('QT2: $0.99 -> 422; test SKU alone ok (fee 0, is_test); mixed -> 422', async () => {
    const m = await shop();
    const cheap = await product(m, { price: 0.99 });
    const e = await fail(q(m, [{ sku: cheap }]));
    expect(e).toBeInstanceOf(QuoteError);
    expect(e.status).toBe(422);
    const t = await product(m, { sku: '__apibase_test', price: 0.01, test: true });
    const r = await q(m, [{ sku: t }]);
    expect(r.total_usd).toBe(0.01);
    const s = await row(`SELECT is_test FROM shop_quotes WHERE quote_id = $1::uuid`, r.quote_id);
    expect(s.is_test).toBe(true);
    expect(await fee(r.quote_id)).toBe(0);
    const ok = await product(m, { price: 5 });
    expect((await fail(q(m, [{ sku: t }, { sku: ok }]))).status).toBe(422);
    expect((await fail(q(m, [{ sku: t, qty: 2 }]))).status).toBe(422);
  });

  it('QT3: 3 PAID test orders in 24h -> 4th test quote 429; 25h ago does not count', async () => {
    const m = await shop();
    const t = await product(m, { sku: '__apibase_test', price: 0.01, test: true });
    const paid = async (ago: string) => {
      const qq = await row(
        `INSERT INTO shop_quotes (merchant_id, items, subtotal, total_usd, is_test, expires_at, status)
         VALUES ($1::uuid, '[]'::jsonb, 0.01, 0.01, true, now() + interval '1 hour', 'paid') RETURNING quote_id`,
        m,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO shop_orders (quote_id, merchant_id, state, total_usd, created_at, settled_at)
         VALUES ($1::uuid, $2::uuid, 'PAID', 0.01, now() - $3::interval, now() - $3::interval)`,
        qq.quote_id,
        m,
        ago,
      );
    };
    await paid('25 hours');
    await paid('2 hours');
    await paid('3 hours');
    expect(await countPaidTestOrders24h(prisma as never, m)).toBe(2);
    expect((await q(m, [{ sku: t }])).total_usd).toBe(0.01);
    await paid('1 hour');
    expect(await countPaidTestOrders24h(prisma as never, m)).toBe(3);
    const e = await fail(q(m, [{ sku: t }]));
    expect(e).toBeInstanceOf(QuoteError);
    expect([e.status, e.error_code]).toEqual([429, 'test_sku_daily_cap']);
  });

  it('QT4: stock=1, two parallel quotes -> one 200, one 409 out_of_stock + alternatives', async () => {
    const m = await shop(OLD);
    const sku = await product(m, { stock: 1, cat: 'games' });
    await product(m, { cat: 'games' });
    const res = await Promise.allSettled([q(m, [{ sku }]), q(m, [{ sku }])]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rej = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rej.reason.status).toBe(409);
    expect(rej.reason.error_code).toBe('out_of_stock');
    expect(rej.reason.extra.alternatives.length).toBeGreaterThanOrEqual(1);
    expect(await reserved(m, sku)).toBe(1);
    const c = await row(
      `SELECT count(*)::int AS c FROM shop_quotes WHERE merchant_id = $1::uuid`,
      m,
    );
    expect(c.c).toBe(1);
  });

  it('QT5: expired quote -> getQuote 410 quote_expired with a new quote; old hold released', async () => {
    const m = await shop();
    const sku = await product(m, { stock: 1 });
    const r = await q(m, [{ sku }]);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_quotes SET expires_at = now() - interval '1 minute' WHERE quote_id = $1::uuid`,
      r.quote_id,
    );
    const e = await fail(getQuote(deps, r.quote_id));
    expect(e).toBeInstanceOf(QuoteError);
    expect([e.status, e.error_code]).toEqual([410, 'quote_expired']);
    expect(e.extra.quote.quote_id).not.toBe(r.quote_id);
    const old = await row(
      `SELECT count(*)::int AS c FROM shop_inventory_reservations WHERE quote_id = $1::uuid`,
      r.quote_id,
    );
    expect(old.c).toBe(0);
    expect(
      (await row(`SELECT status FROM shop_quotes WHERE quote_id = $1::uuid`, r.quote_id)).status,
    ).toBe('expired');
    expect(
      (await row(`SELECT state FROM shop_orders WHERE order_id = $1::uuid`, r.order_id)).state,
    ).toBe('EXPIRED');
    expect(await reserved(m, sku)).toBe(1); // only the new quote holds the unit
    expect((await getQuote(deps, e.extra.quote.quote_id)).quote_id).toBe(e.extra.quote.quote_id);
  });

  it('QT6: pending merchant -> 428; deactivated -> 410', async () => {
    const pending = await mkMerchant(prisma, tag());
    const sku = await product(pending);
    const e = await fail(q(pending, [{ sku }]));
    expect(e).toBeInstanceOf(ShopGateError);
    expect([e.status, e.error_code]).toEqual([428, 'terms_not_accepted']);
    const m = await shop();
    const sku2 = await product(m);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_merchants SET status = 'deactivated', status_reason = 'self' WHERE merchant_id = $1::uuid`,
      m,
    );
    expect((await fail(q(m, [{ sku: sku2 }]))).status).toBe(410);
  });

  it('QT7: cancel in QUOTED -> CANCELLED, quote cancelled, reserved 0, event QUOTED -> CANCELLED', async () => {
    const m = await shop();
    const sku = await product(m, { stock: 2 });
    const b = buyer();
    const r = await q(m, [{ sku }], b);
    expect(await reserved(m, sku)).toBe(1);
    expect((await fail(cancelOrder(deps, buyer(), r.order_id, 'x'))).status).toBe(404);
    expect(await cancelOrder(deps, b, r.order_id, 'changed my mind')).toEqual({
      order_id: r.order_id,
      state: 'CANCELLED',
    });
    expect(
      (await row(`SELECT status FROM shop_quotes WHERE quote_id = $1::uuid`, r.quote_id)).status,
    ).toBe('cancelled');
    expect(await reserved(m, sku)).toBe(0);
    const ev = await row(
      `SELECT from_state, to_state, reason FROM shop_order_events WHERE order_id = $1::uuid AND seq = 2`,
      r.order_id,
    );
    expect(ev).toMatchObject({
      from_state: 'QUOTED',
      to_state: 'CANCELLED',
      reason: 'changed my mind',
    });
    // after PAID the free cancel is closed: INT-12 turns it into a refund request (LC5)
    const paid = await q(m, [{ sku }], b);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_orders SET state = 'PAID' WHERE order_id = $1::uuid`,
      paid.order_id,
    );
    expect((await fail(cancelOrder(deps, buyer(), paid.order_id, 'x'))).status).toBe(404);
    expect((await cancelOrder(deps, b, paid.order_id, 'x')).state).toBe('REFUND_PENDING');
    await prisma.$executeRawUnsafe(
      `UPDATE shop_orders SET state = 'PAYING' WHERE order_id = $1::uuid`,
      paid.order_id,
    );
    expect((await fail(cancelOrder(deps, b, paid.order_id, 'x'))).error_code).toBe(
      'not_cancellable',
    );
  });

  it('QT8: human confirmation above the limit; new merchant $250 -> 422 at cap 200', async () => {
    const m = await shop(
      `, created_at = now() - interval '90 days', limits = '{"human_confirm_above_usd": 50}'::jsonb`,
    );
    const big = await product(m, { price: 89 });
    const small = await product(m, { price: 20 });
    expect((await q(m, [{ sku: big }])).requires_human_confirmation).toBe(true);
    expect((await q(m, [{ sku: small }])).requires_human_confirmation).toBe(false);
    const nm = await shop();
    const huge = await product(nm, { price: 250 });
    const e = await fail(q(nm, [{ sku: huge }]));
    expect([e.status, e.error_code]).toEqual([422, 'new_merchant_cap']);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_merchants SET reputation = '{"orders_closed": 10}'::jsonb WHERE merchant_id = $1::uuid`,
      nm,
    );
    expect((await q(nm, [{ sku: huge }])).total_usd).toBe(250);
  });

  it('QT9: the 31st quote within a minute from one identity -> 429', async () => {
    const m = await shop(OLD);
    const sku = await product(m, { price: 5 });
    const b = buyer();
    // T-1334: the limiter window is floor(now / 60 s), so all the quotes need one instant.
    const at = Date.now();
    deps.now = () => at;
    try {
      for (let i = 0; i < 30; i++) await q(m, [{ sku }], b);
      const e = await fail(q(m, [{ sku }], b));
      expect([e.status, e.error_code]).toEqual([429, 'rate_limited']);
      expect((await q(m, [{ sku }], buyer())).total_usd).toBe(5);
    } finally {
      delete deps.now;
    }
  }, 60_000);

  describe('REST', () => {
    let server: Server;
    let base: string;
    beforeAll(async () => {
      const app = express();
      app.use(express.json());
      app.use(createOrderRouter(deps));
      server = app.listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => server.close());
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const slugOf = async (m: string) =>
      (await row(`SELECT slug FROM shop_merchants WHERE merchant_id = $1::uuid`, m)).slug;

    it('QT10: X-Idempotency-Key replay -> same quote_id, one reservation', async () => {
      const m = await shop();
      const sku = await product(m, { stock: 5 });
      const body = { merchant: await slugOf(m), items: [{ sku, qty: 1 }] };
      const a = await post('/api/v1/shop/quotes', body, { 'x-idempotency-key': 'k1' });
      const b = await post('/api/v1/shop/quotes', body, { 'x-idempotency-key': 'k1' });
      expect(a.status).toBe(201);
      const [ja, jb] = [await a.json(), await b.json()];
      expect(jb.quote_id).toBe(ja.quote_id);
      expect(await reserved(m, sku)).toBe(1);
      const got = await fetch(`${base}/api/v1/shop/quotes/${ja.quote_id}`);
      expect((await got.json()).quote_id).toBe(ja.quote_id);
      // anonymous REST buyer: the quote's buyer_token is the identity (T-SHOP-A)
      const c = await post(
        `/api/v1/shop/orders/${ja.order_id}/cancel`,
        { reason: 'bye' },
        { authorization: `Bearer ${ja.buyer_token}` },
      );
      expect((await c.json()).state).toBe('CANCELLED');
    });

    const replayed = async (headers: Record<string, string> = {}) => {
      const m = await shop();
      const sku = await product(m, { stock: 5 });
      const body = { merchant: await slugOf(m), items: [{ sku, qty: 1 }] };
      const h = { 'x-idempotency-key': 'replay-key', ...headers };
      const a = await post('/api/v1/shop/quotes', body, h);
      const b = await post('/api/v1/shop/quotes', body, h);
      expect([a.status, b.status]).toEqual([201, 201]);
      return { m, first: await a.json(), text: await b.text() };
    };

    it('a replayed quote of a buyer without an API key carries no buyer_token', async () => {
      const { m, first, text } = await replayed();
      const second = JSON.parse(text);
      expect(first.buyer_token).toMatch(/^bt_[0-9a-f]{64}$/);
      expect(second.quote_id).toBe(first.quote_id);
      expect('buyer_token' in second).toBe(false);
      expect(text).not.toContain(first.buyer_token);
      const c = await row(
        `SELECT count(*)::int AS c FROM shop_quotes WHERE merchant_id = $1::uuid`,
        m,
      );
      expect(c.c).toBe(1);
    });

    it('the stored answer of a buyer without an API key holds no bt_ value', async () => {
      await replayed();
      const stored = [...idemStore.entries()].filter(([k]) => k.startsWith('ip:'));
      expect(stored).toHaveLength(1);
      expect(stored[0][1].body).not.toContain('bt_');
    });

    it('a replayed quote of an API-key buyer is unchanged', async () => {
      const { first, text } = await replayed({
        authorization: `Bearer ak_test_${'a'.repeat(32)}`,
      });
      expect([...idemStore.keys()]).toEqual(['agent:quote-key-agent:replay-key']);
      expect(JSON.parse(text)).toEqual(first);
    });

    it('QT21: POST cancel_url with the Bearer and an empty body -> 200 CANCELLED; another token -> 404; the quote is then not open', async () => {
      const m = await shop();
      const sku = await product(m, { stock: 2 });
      const body = { merchant: await slugOf(m), items: [{ sku, qty: 1 }] };
      const quote = await (await post('/api/v1/shop/quotes', body)).json();
      expect(await reserved(m, sku)).toBe(1);
      const path = new URL(quote.cancel_url).pathname;
      expect(path).toBe(`/api/v1/shop/orders/${quote.order_id}/cancel`);
      const other = await fetch(base + path, {
        method: 'POST',
        headers: { authorization: `Bearer bt_${'0'.repeat(64)}` },
      });
      expect(other.status).toBe(404);
      const c = await fetch(base + path, {
        method: 'POST',
        headers: { authorization: `Bearer ${quote.buyer_token}` },
      });
      expect(c.status).toBe(200);
      expect((await c.json()).state).toBe('CANCELLED');
      expect(
        (await row(`SELECT status FROM shop_quotes WHERE quote_id = $1::uuid`, quote.quote_id))
          .status,
      ).toBe('cancelled');
      expect(await reserved(m, sku)).toBe(0);
      const ev = await row(
        `SELECT reason FROM shop_order_events WHERE order_id = $1::uuid AND seq = 2`,
        quote.order_id,
      );
      expect(ev.reason).toBe('buyer_cancel');
      const again = await fetch(`${base}/api/v1/shop/quotes/${quote.quote_id}`);
      expect(again.status).toBe(409);
      expect((await again.json()).error_code).toBe('quote_not_open');
    });

    it('QT11: merchant A with the sku of merchant B -> 404', async () => {
      const a = await shop();
      const b = await shop();
      const skuB = await product(b);
      const r = await post('/api/v1/shop/quotes', {
        merchant: await slugOf(a),
        items: [{ sku: skuB, qty: 1 }],
      });
      expect(r.status).toBe(404);
    });
  });

  it('QT20: every quote names pay_before (expires_at - 60 s) and cancel_url on the public origin; also GET, forMcp and the fresh quote of a 410', async () => {
    expect(PAY_MARGIN_S).toBe(60);
    const m = await shop();
    const sku = await product(m);
    const b = buyer();
    const r = await q(m, [{ sku }], b);
    const check = (x: Record<string, any>) => {
      expect(new Date(x.pay_before).getTime()).toBe(new Date(x.expires_at).getTime() - 60_000);
      expect(x.cancel_url).toBe(`${PUBLIC_ORIGIN}/api/v1/shop/orders/${x.order_id}/cancel`);
    };
    check(r);
    check(forMcp(r));
    check(await getQuote(deps, r.quote_id));
    await prisma.$executeRawUnsafe(
      `UPDATE shop_quotes SET expires_at = now() - interval '1 minute' WHERE quote_id = $1::uuid`,
      r.quote_id,
    );
    const e = await fail(getQuote(deps, r.quote_id, b));
    expect(e.error_code).toBe('quote_expired');
    check(e.extra.quote);
  });

  it('QT22: cancel of a QUOTED order needs no reason (event reason buyer_cancel); a reason over 500 characters is 422', async () => {
    const m = await shop();
    const sku = await product(m, { stock: 3 });
    const b = buyer();
    const r1 = await q(m, [{ sku }], b);
    for (const bad of ['x'.repeat(501)]) {
      const e = await fail(cancelOrder(deps, b, r1.order_id, bad));
      expect([e.status, e.error_code]).toEqual([422, 'validation_failed']);
    }
    expect((await cancelOrder(deps, b, r1.order_id, undefined)).state).toBe('CANCELLED');
    const ev = await row(
      `SELECT reason FROM shop_order_events WHERE order_id = $1::uuid AND seq = 2`,
      r1.order_id,
    );
    expect(ev.reason).toBe('buyer_cancel');
    for (const empty of ['', '   ', 5, null, { a: 1 }]) {
      const r = await q(m, [{ sku }], b);
      expect((await cancelOrder(deps, b, r.order_id, empty as never)).state).toBe('CANCELLED');
    }
    expect(await reserved(m, sku)).toBe(0);
  });

  it('QT23: a paid order still needs a reason -> 422 validation_failed with none, empty or non-string', async () => {
    const m = await shop();
    const sku = await product(m);
    const b = buyer();
    const paid = await q(m, [{ sku }], b);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_orders SET state = 'PAID' WHERE order_id = $1::uuid`,
      paid.order_id,
    );
    for (const none of [undefined, '', '  ', 7]) {
      const e = await fail(cancelOrder(deps, b, paid.order_id, none as never));
      expect([e.status, e.error_code]).toEqual([422, 'validation_failed']);
    }
    expect(
      (await row(`SELECT state FROM shop_orders WHERE order_id = $1::uuid`, paid.order_id)).state,
    ).toBe('PAID');
    expect((await cancelOrder(deps, b, paid.order_id, 'x')).state).toBe('REFUND_PENDING');
  });

  it('QT12: QUOTED order row + one event; fee_disclosed false', async () => {
    const m = await shop();
    const sku = await product(m);
    const r = await q(m, [{ sku }]);
    expect(r.fee_disclosed).toBe(false);
    expect('fee_usd' in r).toBe(false);
    expect(
      (await row(`SELECT state FROM shop_orders WHERE order_id = $1::uuid`, r.order_id)).state,
    ).toBe('QUOTED');
    const ev = await row(
      `SELECT count(*)::int AS c FROM shop_order_events WHERE order_id = $1::uuid`,
      r.order_id,
    );
    expect(ev.c).toBe(1);
  });

  it('QT13: price change inside the window -> the open quote keeps its snapshot; a new quote sees the new price', async () => {
    const m = await shop();
    const sku = await product(m, { price: 10 });
    const r = await q(m, [{ sku }]);
    expect(r.total_usd).toBe(10);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_products SET price_usd = 15 WHERE merchant_id = $1::uuid AND sku = $2`,
      m,
      sku,
    );
    const g = await getQuote(deps, r.quote_id);
    expect(g.quote_id).toBe(r.quote_id);
    expect(g.total_usd).toBe(10);
    expect(g.items[0].unit_price_usd).toBe(10);
    expect(g.pay.x402?.amount).toBe(r.pay.x402?.amount);
    expect(
      (
        await row(
          `SELECT total_usd::float8 AS t FROM shop_quotes WHERE quote_id = $1::uuid`,
          r.quote_id,
        )
      ).t,
    ).toBe(10);
    const fresh = await q(m, [{ sku }], buyer());
    expect(fresh.total_usd).toBe(15);
  });

  it('QT14: expired after a price change -> 410 with a fresh quote at the current price', async () => {
    const m = await shop();
    const sku = await product(m, { price: 10 });
    const r = await q(m, [{ sku }]);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_products SET price_usd = 15 WHERE merchant_id = $1::uuid AND sku = $2`,
      m,
      sku,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE shop_quotes SET expires_at = now() - interval '1 minute' WHERE quote_id = $1::uuid`,
      r.quote_id,
    );
    const e = await fail(getQuote(deps, r.quote_id));
    expect(e).toBeInstanceOf(QuoteError);
    expect([e.status, e.error_code]).toEqual([410, 'quote_expired']);
    expect(e.extra.quote.quote_id).not.toBe(r.quote_id);
    expect(e.extra.quote.total_usd).toBe(15);
    expect(e.extra.quote.items[0].unit_price_usd).toBe(15);
    expect(
      (await row(`SELECT status FROM shop_quotes WHERE quote_id = $1::uuid`, r.quote_id)).status,
    ).toBe('expired');
    expect(
      (await row(`SELECT state FROM shop_orders WHERE order_id = $1::uuid`, r.order_id)).state,
    ).toBe('EXPIRED');
  });

  // T-0905: the 410 with a fresh quote carries `changes` next to `quote`.
  const expire = (quote_id: string) =>
    prisma.$executeRawUnsafe(
      `UPDATE shop_quotes SET expires_at = now() - interval '1 minute' WHERE quote_id = $1::uuid`,
      quote_id,
    );
  /** The fields of a quote that do not depend on its id, time or token. */
  const shape = (x: Record<string, any>) => {
    const {
      quote_id: _q,
      order_id: _o,
      expires_at: _e,
      pay_before: _p,
      cancel_url: _c,
      buyer_token: _b,
      pay,
      ...rest
    } = x;
    return { ...rest, pay_amount: pay?.x402?.amount, pay_to: pay?.x402?.payTo };
  };

  it('QT15: same prices -> changes.changed false, lines []; fresh quote equals a plain new quote', async () => {
    const m = await shop();
    const sku = await product(m, { price: 10 });
    const b = buyer();
    const r = await q(m, [{ sku, qty: 2 }], b);
    await expire(r.quote_id);
    const e = await fail(getQuote(deps, r.quote_id, b));
    expect([e.status, e.error_code]).toEqual([410, 'quote_expired']);
    expect(e.extra.changes).toEqual({
      changed: false,
      total_usd: { old: 20, new: 20 },
      lines: [],
    });
    expect('changes' in e.extra.quote).toBe(false);
    const plain = await q(m, [{ sku, qty: 2 }], b);
    expect(Object.keys(e.extra.quote).sort()).toEqual(Object.keys(plain).sort());
    expect(shape(e.extra.quote)).toEqual(shape(plain));
  });

  it('an expired quote without a subscription is replaced for any caller', async () => {
    const m = await shop();
    const sku = await product(m, { price: 10 });
    for (const caller of [buyer(), { identity: `ip:${tag()}` }]) {
      const r = await q(m, [{ sku }]);
      await expire(r.quote_id);
      const e = await fail(getQuote(deps, r.quote_id, caller));
      expect([e.status, e.error_code]).toEqual([410, 'quote_expired']);
      expect(e.extra.quote.quote_id).not.toBe(r.quote_id);
      expect(e.extra.quote.total_usd).toBe(10);
      expect(e.extra.changes.changed).toBe(false);
    }
  });

  it('QT16: one unit price moved -> one line in changes and both totals', async () => {
    const m = await shop();
    const a = await product(m, { price: 10 });
    const c = await product(m, { price: 4 });
    const r = await q(m, [{ sku: a }, { sku: c, qty: 3 }]);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_products SET price_usd = 4.5 WHERE merchant_id = $1::uuid AND sku = $2`,
      m,
      c,
    );
    await expire(r.quote_id);
    const e = await fail(getQuote(deps, r.quote_id));
    expect(e.extra.quote.total_usd).toBe(23.5);
    expect(e.extra.changes).toEqual({
      changed: true,
      total_usd: { old: 22, new: 23.5 },
      lines: [{ sku: c, unit_price_usd: { old: 4, new: 4.5 } }],
    });
  });

  it('QT17: shipping option price moved -> changes.shipping_usd old/new', async () => {
    const m = await shop();
    await endpoint(m);
    const sku = `sku-${tag()}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO shop_products (moderation_status, merchant_id, sku, title, price_usd, available,
          is_test, category, fulfillment_mode, shipping_options)
       VALUES ('ok', $1::uuid, $2, 'Box', 20, NULL, false, 'books', 'physical', $3::jsonb)`,
      m,
      sku,
      JSON.stringify([{ id: 'std', label: 'Standard', price_usd: 5 }]),
    );
    const r = await createQuote(deps, m, buyer(), {
      items: [{ sku, qty: 1 }],
      shipping_option: 'std',
    });
    expect(r.shipping_usd).toBe(5);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_products SET shipping_options = $3::jsonb WHERE merchant_id = $1::uuid AND sku = $2`,
      m,
      sku,
      JSON.stringify([{ id: 'std', label: 'Standard', price_usd: 7 }]),
    );
    await expire(r.quote_id);
    const e = await fail(getQuote(deps, r.quote_id));
    expect(e.extra.quote.shipping_usd).toBe(7);
    expect(e.extra.changes).toEqual({
      changed: true,
      total_usd: { old: 25, new: 27 },
      shipping_usd: { old: 5, new: 7 },
      lines: [],
    });
  });

  it('QT18: expired and the items are gone -> 410 with alternatives and no changes key', async () => {
    const m = await shop();
    const sku = await product(m, { stock: 1 });
    const r = await q(m, [{ sku }]);
    await expire(r.quote_id);
    await prisma.$executeRawUnsafe(
      `UPDATE shop_products SET available = 0 WHERE merchant_id = $1::uuid AND sku = $2`,
      m,
      sku,
    );
    const e = await fail(getQuote(deps, r.quote_id));
    expect([e.status, e.error_code]).toEqual([410, 'quote_expired']);
    expect(e.message).toBe('quote expired and the items are gone');
    expect(Array.isArray(e.extra.alternatives)).toBe(true);
    expect('changes' in e.extra).toBe(false);
    expect('quote' in e.extra).toBe(false);
  });

  it('QT19: subscribe quote, period changed at the same price -> changed false, terms differ (documented)', async () => {
    const m = await shop();
    const sku = await product(m, { price: 10 });
    const sub = (period_unit: string, max_periods: number | null) =>
      prisma.$executeRawUnsafe(
        `UPDATE shop_products SET subscription = $3::jsonb WHERE merchant_id = $1::uuid AND sku = $2`,
        m,
        sku,
        JSON.stringify({ period_unit, period_count: 1, trial: 'none', max_periods }),
      );
    await sub('month', null);
    const r = await createQuote(deps, m, buyer(), { items: [{ sku, qty: 1 }], subscribe: true });
    expect(r.subscription_terms?.period).toEqual({ unit: 'month', count: 1 });
    await sub('week', 2);
    await expire(r.quote_id);
    const e = await fail(getQuote(deps, r.quote_id));
    expect(e.extra.quote.subscription_terms.period).toEqual({ unit: 'week', count: 1 });
    expect(e.extra.quote.subscription_terms.max_periods).toBe(2);
    // `changes` covers prices only; docs.md#quotes tells the buyer to compare subscription_terms.
    expect(e.extra.changes).toEqual({
      changed: false,
      total_usd: { old: 10, new: 10 },
      lines: [],
    });
  });

  // T-1237: a seller-delivered item is not quoted while the store has no way to receive the order.
  describe('T-1237 fulfillment_unavailable', () => {
    const key = (m: string, scopes: string[]) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO shop_merchant_keys (key_hash, merchant_id, scopes)
         VALUES (md5($2) || md5($2), $1::uuid, $3::text[])`,
        m,
        tag(),
        scopes,
      );
    const quotes = async (m: string) =>
      (await row(`SELECT count(*)::int AS c FROM shop_quotes WHERE merchant_id = $1::uuid`, m)).c;
    const refused = async (m: string, items: Array<{ sku: string; qty?: number }>, sku: string) => {
      const before = await quotes(m);
      const e = await fail(q(m, items));
      expect(e).toBeInstanceOf(QuoteError);
      expect([e.status, e.error_code, e.suggested_action]).toEqual([
        409,
        'fulfillment_unavailable',
        'use_different_tool',
      ]);
      expect(e.message).toBe(
        `product ${sku} cannot be bought now: the store has no way to receive the order; nothing was held or charged`,
      );
      expect(e.extra).toEqual({ sku, documentation_url: '/integrator/docs#quotes' });
      expect(await quotes(m)).toBe(before);
      expect(await reserved(m, sku)).toBe(0);
    };
    const own = async () => {
      const m = await shop(OLD);
      return { m, sku: await product(m, { stock: 5, mode: 'merchant' }) };
    };

    it('no endpoint and no key: refused, no quote row, no hold; an active order.paid endpoint: issued', async () => {
      const { m, sku } = await own();
      await refused(m, [{ sku }], sku);
      await endpoint(m);
      expect((await q(m, [{ sku }])).total_usd).toBe(10);
      expect(await reserved(m, sku)).toBe(1);
    });

    it('an endpoint for order.confirmed only, or a deleted order.paid endpoint, does not count', async () => {
      const { m, sku } = await own();
      await endpoint(m, ['order.confirmed']);
      await refused(m, [{ sku }], sku);
      await endpoint(m, ['order.paid'], 'deleted');
      await refused(m, [{ sku }], sku);
    });

    it('a live key with orders:read counts; revoked, or with the scopes of a grant key only, it does not', async () => {
      const { m, sku } = await own();
      await key(m, ['catalog:write', 'webhooks:write']);
      await refused(m, [{ sku }], sku);
      await key(m, ['catalog:write', 'orders:read']);
      expect((await q(m, [{ sku }])).total_usd).toBe(10);
      const r = await own();
      await key(r.m, ['orders:read']);
      await prisma.$executeRawUnsafe(
        `UPDATE shop_merchant_keys SET revoked_at = now() WHERE merchant_id = $1::uuid`,
        r.m,
      );
      await refused(r.m, [{ sku: r.sku }], r.sku);
    });

    it("another store's endpoint and key do not count", async () => {
      const { m, sku } = await own();
      const other = await shop();
      await endpoint(other);
      await key(other, ['orders:read']);
      await refused(m, [{ sku }], sku);
    });

    it('a physical item behaves as the merchant item', async () => {
      const m = await shop(OLD);
      const sku = await product(m, { stock: 5, mode: 'physical' });
      const ask = () =>
        createQuote(deps, m, buyer(), { items: [{ sku, qty: 1 }], shipping_option: 'std' });
      const e = await fail(ask());
      expect([e.status, e.error_code, e.extra.sku]).toEqual([409, 'fulfillment_unavailable', sku]);
      expect([await quotes(m), await reserved(m, sku)]).toEqual([0, 0]);
      await endpoint(m);
      expect((await ask()).total_usd).toBe(15);
    });

    it('an instant item and the test SKU (of any mode) are quoted in the store with neither', async () => {
      const m = await shop(OLD);
      const sku = await product(m, { stock: 5 });
      expect((await q(m, [{ sku }])).total_usd).toBe(10);
      const t = await product(m, {
        sku: '__apibase_test',
        price: 0.01,
        test: true,
        mode: 'merchant',
      });
      expect((await q(m, [{ sku: t }])).total_usd).toBe(0.01);
    });

    it('a mixed quote names the merchant SKU and holds nothing of the instant one', async () => {
      const { m, sku } = await own();
      const inst = await product(m, { stock: 5 });
      await refused(m, [{ sku: inst }, { sku }], sku);
      expect(await reserved(m, inst)).toBe(0);
    });
  });
});
