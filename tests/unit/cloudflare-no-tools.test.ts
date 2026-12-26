/**
 * T-1110 (MCP-HEARTBEAT-BOT-1223 ruling-3): no tool reads or changes the state of an account the
 * platform owns. The six Cloudflare tools sent the platform's own key for every caller; they are
 * removed and must not come back.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

jest.mock('../../src/config/index', () => ({
  config: { ENCRYPTION_KEY: 'k'.repeat(40), X402_NETWORK: 'base' },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { toolSchemas } from '../../src/schemas';

const ROOT = resolve(__dirname, '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe('T-1110 Cloudflare tools are removed', () => {
  it('a. the catalogue defines no Cloudflare tool', () => {
    expect(
      TOOL_DEFINITIONS.filter(
        (t) => t.toolId.startsWith('cloudflare.') || t.mcpName?.startsWith('infra.cloudflare.'),
      ).map((t) => t.toolId),
    ).toEqual([]);
  });

  it('b. no schema exists for a Cloudflare tool', () => {
    expect(Object.keys(toolSchemas).filter((id) => id.startsWith('cloudflare.'))).toEqual([]);
  });

  it('c. no source file but env.ts names the platform Cloudflare credentials', () => {
    const readers = filesUnder(join(ROOT, 'src'))
      .filter((f) => /CLOUDFLARE_API_KEY|CLOUDFLARE_EMAIL/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(readers).toEqual(['src/config/env.ts']);
  });

  it('d. the adapter and the schema module do not exist', () => {
    const present = ['src/adapters/cloudflare/index.ts', 'src/schemas/cloudflare.schema.ts'].filter(
      (f) => existsSync(join(ROOT, f)),
    );
    expect(present).toEqual([]);
  });

  it('e. the provider config prices no Cloudflare tool', () => {
    const yaml = readFileSync(join(ROOT, 'config/tool_provider_config.yaml'), 'utf8');
    expect(yaml.split('\n').filter((l) => /tool_id: cloudflare\./.test(l))).toEqual([]);
  });
});
