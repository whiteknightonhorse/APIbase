/**
 * T-1049: tools/call of a name that is not a registered tool answers UNKNOWN_TOOL_ID.
 * A registered tool outside the lean list is still called; a legacy alias still resolves.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

jest.mock('../../src/config/index', () => ({
  config: { ENCRYPTION_KEY: 'k'.repeat(40), X402_NETWORK: 'base' },
}));
jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const mockRun = jest.fn();
jest.mock('../../src/pipeline/pipeline', () => ({ runPipeline: (c: unknown) => mockRun(c) }));
const mockNote = jest.fn();
jest.mock('../../src/pipeline/stages/tool-status.stage', () => ({
  getActiveToolIds: () => new Set<string>(),
  noteQuotaRefusal: (id: string, caller: unknown) => mockNote(id, caller),
}));

import { createMcpServer } from '../../src/mcp/server';
import { withUnknownToolAnswer } from '../../src/mcp/unknown-tool';
import { resolveMcpToolAlias } from '../../src/mcp/tool-alias-resolver';
import { TOOL_DEFINITIONS } from '../../src/mcp/tool-definitions';
import { toolSchemas } from '../../src/schemas/index';

type CallResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function clientFor(srv: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '1' });
  await Promise.all([srv.connect(a), c.connect(b)]);
  return c;
}

describe('T-1049 unknown tool answer', () => {
  beforeEach(() => mockRun.mockReset());

  it('an unknown name answers UNKNOWN_TOOL_ID, charges nothing, runs no pipeline', async () => {
    const srv = createMcpServer('', 'req-1049', {} as never, undefined, undefined, 'lean');
    const c = await clientFor(srv);
    const r = (await c.callTool({ name: 'no.such_tool', arguments: {} })) as CallResult;
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content[0].text) as Record<string, unknown>;
    expect(body.error_code).toBe('UNKNOWN_TOOL_ID');
    expect(body.message).toBe('Unknown tool: no.such_tool.');
    expect(body.next_step).toBe('Call apibase.discover to find a tool id.');
    expect(body.charged).toBe(false);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('Object.prototype names are not registered tools', async () => {
    const srv = createMcpServer('', 'req-1049', {} as never, undefined, undefined, 'lean');
    const c = await clientFor(srv);
    const r = (await c.callTool({ name: 'constructor', arguments: {} })) as CallResult;
    expect(JSON.parse(r.content[0].text).error_code).toBe('UNKNOWN_TOOL_ID');
  });

  it('a registered tool outside the lean list is still called', async () => {
    const target = TOOL_DEFINITIONS.find(
      (d) =>
        !d.toolId.startsWith('apibase.') &&
        d.mcpName &&
        toolSchemas[d.toolId]?.safeParse({}).success,
    )!;
    mockRun.mockResolvedValue({
      ok: false,
      error: { code: 503, error: 'tool_unavailable', message: `stub ${target.toolId}` },
    });
    const srv = createMcpServer('', 'req-1049', {} as never, undefined, undefined, 'lean');
    const c = await clientFor(srv);
    await c.callTool({ name: target.mcpName as string, arguments: {} });
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect((mockRun.mock.calls[0][0] as { toolId: string }).toolId).toBe(target.toolId);
  });

  it('a legacy alias rewritten by the resolver is a registered name and reaches the handler', async () => {
    const target = TOOL_DEFINITIONS.find(
      (d) =>
        !d.toolId.startsWith('apibase.') &&
        d.mcpName &&
        d.mcpName !== d.toolId &&
        toolSchemas[d.toolId]?.safeParse({}).success,
    )!;
    mockRun.mockResolvedValue({ ok: false, error: { code: 503, error: 'x', message: 'x' } });
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: target.toolId, arguments: {} },
    };
    resolveMcpToolAlias(body, 'req-1049');
    expect(body.params.name).toBe(target.mcpName);
    const srv = createMcpServer('', 'req-1049', {} as never, undefined, undefined, 'lean');
    const c = await clientFor(srv);
    await c.callTool({ name: body.params.name as string, arguments: {} });
    expect((mockRun.mock.calls[0][0] as { toolId: string }).toolId).toBe(target.toolId);
  });

  it('a registered name reaches the inner handler unchanged', async () => {
    const inner = jest.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const srv = new McpServer({ name: 's', version: '1' });
    srv.registerTool('real.name', { description: 'd' }, inner);
    withUnknownToolAnswer(srv, 'req');
    const c = await clientFor(srv);
    const r = (await c.callTool({ name: 'real.name', arguments: {} })) as CallResult;
    expect(r.content[0].text).toBe('ok');
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('T-1131: an unregistered call of a known tool is offered to the refused-call count', async () => {
    const target = TOOL_DEFINITIONS.find((d) => !d.toolId.startsWith('apibase.') && d.mcpName)!;
    const call = TOOL_DEFINITIONS.find((d) => d.toolId === 'apibase.call')!;
    // A server that registers only the wrapper: the target is withdrawn as far as it knows.
    const srv = new McpServer({ name: 's', version: '1' });
    srv.registerTool(call.mcpName as string, { description: 'd' }, async () => ({ content: [] }));
    withUnknownToolAnswer(srv, 'req', { ip: '203.0.113.9' });
    const c = await clientFor(srv);
    mockNote.mockClear();

    await c.callTool({ name: target.mcpName as string, arguments: {} });
    await c.callTool({ name: call.mcpName as string, arguments: { tool_id: target.toolId } });
    await c.callTool({ name: 'no.such_tool', arguments: {} });

    expect(mockNote.mock.calls).toEqual([
      [target.toolId, { ip: '203.0.113.9' }],
      [target.toolId, { ip: '203.0.113.9' }],
    ]);
  });

  it('llms.txt carries the line once, and the claims row names it', () => {
    const txt = readFileSync(join(__dirname, '../../static/llms.txt'), 'utf8');
    expect(txt.split('UNKNOWN_TOOL_ID').length - 1).toBe(1);
    expect(txt).toContain('REST answers 404 not_found; nothing is charged');
    const claims = readFileSync(join(__dirname, '../../config/site-claims.tsv'), 'utf8');
    expect(claims).toContain('UNKNOWN_TOOL_ID with a next_step; REST answers 404 not_found');
  });
});
