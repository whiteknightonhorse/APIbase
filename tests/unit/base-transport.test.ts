/** T-0642: Base RPC fallback transport. Local HTTP servers only: no network, no spend. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const mockWarn = jest.fn();
const mockInfo = jest.fn();
jest.mock('../../src/config/logger', () => ({
  logger: { error: jest.fn(), warn: (...a: unknown[]) => mockWarn(...a), info: mockInfo },
}));

import { createPublicClient } from 'viem';
import {
  baseTransport,
  resetBaseTransportLogThrottle,
  watchSettleRpc,
} from '../../src/payments/base-transport';
import {
  register,
  x402RpcFallbackUsedTotal,
  x402RpcRequestsTotal,
  x402SettleRpcOutageTotal,
} from '../../src/services/metrics.service';

type Mode = 'ok' | 'drop' | 'err500';
function server(mode: Mode): Promise<{ url: string; srv: http.Server; hits: () => number }> {
  let n = 0;
  const srv = http.createServer((req, res) => {
    n++;
    req.resume();
    if (mode === 'drop') return void req.socket.destroy();
    if (mode === 'err500') {
      res.statusCode = 500;
      return void res.end('boom');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2105' }));
  });
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/SECRETKEY123`,
        srv,
        hits: () => n,
      }),
    ),
  );
}

async function counter(): Promise<number> {
  const m = await x402RpcFallbackUsedTotal.get();
  return m.values.reduce((a, v) => a + v.value, 0);
}

async function requests(url: string, outcome: 'success' | 'error'): Promise<number> {
  const m = await x402RpcRequestsTotal.get();
  const host = new URL(url).host;
  return m.values
    .filter((v) => v.labels.host === host && v.labels.outcome === outcome)
    .reduce((a, v) => a + v.value, 0);
}

async function outages(): Promise<number> {
  return (await x402SettleRpcOutageTotal.get()).values[0]?.value ?? 0;
}

const servers: http.Server[] = [];
async function start(mode: Mode) {
  const s = await server(mode);
  servers.push(s.srv);
  return s;
}

beforeEach(() => {
  x402RpcFallbackUsedTotal.reset();
  x402RpcRequestsTotal.reset();
  x402SettleRpcOutageTotal.reset();
  mockWarn.mockClear();
  mockInfo.mockClear();
  resetBaseTransportLogThrottle();
});
afterAll(() => servers.forEach((s) => s.close()));

describe('baseTransport', () => {
  it('primary failing -> request served by the fallback, counter 1, log without key', async () => {
    const p = await start('drop');
    const f = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    expect(await c.getChainId()).toBe(8453);
    expect(f.hits()).toBe(1);
    expect(await counter()).toBe(1);
    const logged = JSON.stringify([...mockWarn.mock.calls, ...mockInfo.mock.calls]);
    expect(logged).toContain('fallback 127.0.0.1:');
    expect(logged).not.toContain('SECRETKEY123');
  });

  it('primary healthy -> fallback untouched, counter 0', async () => {
    const p = await start('ok');
    const f = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await c.getChainId();
    expect(f.hits()).toBe(0);
    expect(await counter()).toBe(0);
  });

  it('both fail -> the call rejects as before, counter 0', async () => {
    const p = await start('err500');
    const f = await start('drop');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await expect(c.getChainId()).rejects.toBeDefined();
    expect(await counter()).toBe(0);
  });

  it('both fail -> thrown error text, message chain and logs never contain the reserve key', async () => {
    const p = await start('err500');
    const f = await start('drop');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    let caught: unknown;
    try {
      await c.getChainId();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    const e = caught as { message: string; shortMessage?: string; details?: string };
    const text = JSON.stringify([
      e.message,
      e.shortMessage,
      e.details,
      (e as { metaMessages?: string[] }).metaMessages,
      String((e as { cause?: { message?: string } }).cause?.message),
      mockWarn.mock.calls,
      mockInfo.mock.calls,
    ]);
    expect(text).not.toContain('SECRETKEY123');
  });

  it('single keyed transport failing also hides the key', async () => {
    const f = await start('drop');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [f.url] }) });
    await expect(c.getChainId()).rejects.toThrow(/^(?!.*SECRETKEY123)/s);
  });

  it('no fallback configured -> single transport, counter 0', async () => {
    const p = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url] }) });
    expect(await c.getChainId()).toBe(8453);
    expect(await counter()).toBe(0);
  });

  it('fallback log line is throttled to once per minute', async () => {
    const p = await start('drop');
    const f = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await c.getChainId();
    await c.getChainId();
    expect(await counter()).toBe(2);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('primary ok counts one success on the primary host', async () => {
    const p = await start('ok');
    const f = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await c.getChainId();
    expect(await requests(p.url, 'success')).toBe(1);
    expect(await requests(p.url, 'error')).toBe(0);
    expect(await requests(f.url, 'success')).toBe(0);
  });

  it('single host counts its successes and errors', async () => {
    const p = await start('ok');
    const d = await start('drop');
    await createPublicClient({
      transport: baseTransport({ baseRpcUrls: [p.url] }),
    }).getChainId();
    await expect(
      createPublicClient({ transport: baseTransport({ baseRpcUrls: [d.url] }) }).getChainId(),
    ).rejects.toBeDefined();
    expect(await requests(p.url, 'success')).toBe(1);
    expect(await requests(d.url, 'error')).toBe(1);
  });

  it('primary down counts an error on the primary and a success on the reserve', async () => {
    const p = await start('drop');
    const f = await start('ok');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await c.getChainId();
    expect(await requests(p.url, 'error')).toBe(1);
    expect(await requests(p.url, 'success')).toBe(0);
    expect(await requests(f.url, 'success')).toBe(1);
  });

  it('both down counts two errors; no metric label or log line carries the reserve path', async () => {
    const p = await start('err500');
    const f = await start('drop');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await expect(c.getChainId()).rejects.toBeDefined();
    expect(await requests(p.url, 'error')).toBe(1);
    expect(await requests(f.url, 'error')).toBe(1);
    const exposed = (await register.metrics()) + JSON.stringify(mockWarn.mock.calls);
    expect(exposed).toContain('x402_rpc_requests_total{host="127.0.0.1:');
    expect(exposed).not.toContain('SECRETKEY123');
  });

  it('a settle that fails with both hosts failing is counted once, thrown or returned', async () => {
    const p = await start('err500');
    const f = await start('drop');
    const c = createPublicClient({ transport: baseTransport({ baseRpcUrls: [p.url, f.url] }) });
    await expect(
      watchSettleRpc(async () => ({ success: (await c.getChainId()) > 0 })),
    ).rejects.toBeDefined();
    expect(await outages()).toBe(1);
    await watchSettleRpc(async () => {
      await c.getChainId().catch(() => undefined);
      return { success: false };
    });
    expect(await outages()).toBe(2);
  });

  it('no outage count when the reserve answers, or the settle succeeds, or outside a settle', async () => {
    const down = await start('drop');
    const ok = await start('ok');
    const served = createPublicClient({
      transport: baseTransport({ baseRpcUrls: [down.url, ok.url] }),
    });
    await watchSettleRpc(async () => {
      await served.getChainId();
      return { success: false };
    });
    const dead = createPublicClient({ transport: baseTransport({ baseRpcUrls: [down.url] }) });
    await watchSettleRpc(async () => {
      await dead.getChainId().catch(() => undefined);
      return { success: true };
    });
    await dead.getChainId().catch(() => undefined);
    expect(await outages()).toBe(0);
  });
});
