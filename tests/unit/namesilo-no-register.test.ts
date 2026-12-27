/**
 * T-1128: no tool registers a domain in the platform's NameSilo account.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

jest.mock('../../src/services/redis.service', () => ({
  getSharedRedis: () => ({
    async del() {
      return 1;
    },
    async hmset() {
      return 'OK';
    },
    async expire() {
      return 1;
    },
    async setex() {
      return 'OK';
    },
  }),
}));

import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { namesiloSchemas } from '../../src/schemas/namesilo.schema';
import { NameSiloAdapter } from '../../src/adapters/namesilo';

const root = resolve(__dirname, '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe('namesilo domain registration is removed (T-1128)', () => {
  const originalFetch = globalThis.fetch;
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('a: no tool definition has the id or the MCP name', () => {
    expect(TOOL_DEFINITIONS.filter((t) => t.toolId === 'namesilo.domain_register')).toEqual([]);
    expect(TOOL_DEFINITIONS.filter((t) => t.mcpName === 'domain.namesilo.register')).toEqual([]);
  });

  it('b: no schema', () => {
    expect(Object.keys(namesiloSchemas)).not.toContain('namesilo.domain_register');
  });

  it('c: no file under src/ names the upstream register operation', () => {
    const hits = filesUnder(join(root, 'src')).filter((f) =>
      readFileSync(f, 'utf-8').includes('registerDomain'),
    );
    expect(hits).toEqual([]);
  });

  it('d: no tool entry in the provider config', () => {
    const yaml = readFileSync(join(root, 'config', 'tool_provider_config.yaml'), 'utf-8');
    expect(yaml).not.toMatch(/tool_id: namesilo\.domain_register/);
  });

  it('e: the adapter rejects the tool id without any upstream request', async () => {
    // A rejecting mock: a surviving register path must show up as a fetch call.
    globalThis.fetch = jest.fn().mockRejectedValue(new Error('no network in tests'));
    await expect(
      new NameSiloAdapter('k').call({
        toolId: 'namesilo.domain_register',
        params: { domain: 'a.com' },
        requestId: 'r',
      }),
    ).rejects.toBeDefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
