/**
 * T-1109 (MCP-HEARTBEAT-BOT-1223 ruling-2): no tool reads or changes the state of an account the
 * platform owns. The five Polymarket account tools signed every caller's request with the
 * platform's own key; they are removed and must not come back.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

jest.mock('../../src/config/index', () => ({
  config: { ENCRYPTION_KEY: 'k'.repeat(40), X402_NETWORK: 'base' },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// The SDKs are ESM-only and Jest cannot parse them. The stubs let this suite report each assertion
// while a trading import is present; after the removal nothing loads them.
jest.mock('@polymarket/clob-client', () => ({ Side: {}, OrderType: {} }), { virtual: true });
jest.mock('@polymarket/builder-signing-sdk', () => ({}), { virtual: true });

import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { polymarketSchemas } from '../../src/schemas/polymarket.schema';
import { PolymarketAdapter } from '../../src/adapters/polymarket';

const ROOT = resolve(__dirname, '..', '..');
const READ_TOOLS = [
  'polymarket.search',
  'polymarket.market_detail',
  'polymarket.prices',
  'polymarket.price_history',
  'polymarket.get_orderbook',
  'polymarket.trending',
].sort();

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe('T-1109 Polymarket account tools are removed', () => {
  it('a. the catalogue defines exactly the six market-data tools', () => {
    const ids = TOOL_DEFINITIONS.map((t) => t.toolId).filter((id) => id.startsWith('polymarket.'));
    expect(ids.sort()).toEqual(READ_TOOLS);
  });

  it('b. schemas exist for exactly the six market-data tools', () => {
    expect(Object.keys(polymarketSchemas).sort()).toEqual(READ_TOOLS);
  });

  it('c. no source file reads the platform key and the adapter has no trading client', () => {
    const src = filesUnder(join(ROOT, 'src'));
    const keyReaders = src
      .filter((f) => readFileSync(f, 'utf8').includes('POLYMARKET_PRIVATE_KEY'))
      .map((f) => relative(ROOT, f));
    expect(keyReaders).toEqual(['src/config/env.ts']);
    const sdkImporters = src
      .filter((f) => relative(ROOT, f).startsWith('src/adapters/polymarket/'))
      .filter((f) => readFileSync(f, 'utf8').includes('@polymarket/clob-client'))
      .map((f) => relative(ROOT, f));
    expect(sdkImporters).toEqual([]);
  });

  it('d. the trading modules do not exist', () => {
    for (const f of ['trading.ts', 'clob-client.ts']) {
      expect(existsSync(join(ROOT, 'src/adapters/polymarket', f))).toBe(false);
    }
  });

  it('e. the adapter refuses an account tool without any upstream request', async () => {
    const realFetch = global.fetch;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      await expect(
        new PolymarketAdapter().call({ toolId: 'polymarket.place_order', params: {} } as never),
      ).rejects.toMatchObject({ message: expect.stringContaining('Unsupported tool') });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });
});
