/**
 * T-1129: no tool lists or reads the platform's Browserbase, Telnyx, NameSilo or 17TRACK account.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

jest.mock('../../src/services/redis.service', () => ({
  getSharedRedis: () => ({}),
}));

import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { toolSchemas } from '../../src/schemas';

const root = resolve(__dirname, '..', '..');

const REMOVED = [
  'browser.create_session',
  'browser.session_status',
  'browser.session_content',
  'browser.list_sessions',
  'telnyx.balance',
  'telnyx.list_messages',
  'namesilo.domain_list',
  'namesilo.domain_info',
  'tracking.list',
];

const KEPT = [
  'telnyx.send_sms_na',
  'telnyx.send_sms_world',
  'telnyx.send_sms_premium',
  'telnyx.estimate_price',
  'telnyx.message_status',
  'namesilo.domain_check',
  'namesilo.get_prices',
  'tracking.register',
  'tracking.status',
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** `<file>: <needle>` for every file under src/ that contains a needle and is not excepted. */
function srcHits(needles: string[], except: string[]): string[] {
  return filesUnder(join(root, 'src')).flatMap((f) => {
    const name = relative(root, f);
    if (except.includes(name)) return [];
    const text = readFileSync(f, 'utf-8');
    return needles.filter((n) => text.includes(n)).map((n) => `${name}: ${n}`);
  });
}

describe('platform account read tools are removed (T-1129)', () => {
  it('a: no tool definition has one of the ids or an infra.browser. name', () => {
    expect(TOOL_DEFINITIONS.filter((t) => REMOVED.includes(t.toolId))).toEqual([]);
    expect(TOOL_DEFINITIONS.filter((t) => t.mcpName?.startsWith('infra.browser.'))).toEqual([]);
  });

  it('b: no schema', () => {
    expect(Object.keys(toolSchemas).filter((id) => REMOVED.includes(id))).toEqual([]);
  });

  it('c: no code under src/ uses the Browserbase env or the account-wide upstream reads', () => {
    expect(
      srcHits(['BROWSERBASE_API_KEY', 'BROWSERBASE_PROJECT_ID'], ['src/config/env.ts']),
    ).toEqual([]);
    expect(
      srcHits(['connect.browserbase.com', 'listDomains', 'getDomainInfo', 'detail_records'], []),
    ).toEqual([]);
    // provider-limits.json keeps the 17TRACK health probe URL; it is not a tool and T-1129 does
    // not change that file.
    expect(srcHits(['gettracklist'], ['src/config/provider-limits.json'])).toEqual([]);
  });

  it('d: the Browserbase adapter and schema files do not exist', () => {
    expect(existsSync(join(root, 'src/adapters/browserbase/index.ts'))).toBe(false);
    expect(existsSync(join(root, 'src/schemas/browserbase.schema.ts'))).toBe(false);
  });

  it('e: no tool entry in the provider config', () => {
    const yaml = readFileSync(join(root, 'config', 'tool_provider_config.yaml'), 'utf-8');
    const hits = REMOVED.filter((id) =>
      new RegExp(`tool_id: ${id.replace('.', '\\.')}\\s*$`, 'm').test(yaml),
    );
    expect(hits).toEqual([]);
  });

  it('f: the tools that stay are still defined', () => {
    const ids = TOOL_DEFINITIONS.map((t) => t.toolId);
    expect(KEPT.filter((id) => !ids.includes(id))).toEqual([]);
  });
});
