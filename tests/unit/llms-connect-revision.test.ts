import { readFileSync } from 'fs';
import { resolve } from 'path';
import { applyConnectRevision } from '../../scripts/llms-connect-line';
import { NEGOTIATED_PROTOCOL_VERSION } from '../../src/mcp/list-cache';

const ROOT = resolve(__dirname, '../..');
const llms = readFileSync(resolve(ROOT, 'static/llms.txt'), 'utf8');

describe('llms.txt Connect line (T-1039)', () => {
  it('contains the constant value and is idempotent', () => {
    const once = applyConnectRevision(llms, NEGOTIATED_PROTOCOL_VERSION);
    expect(once).toContain(`MCP revision ${NEGOTIATED_PROTOCOL_VERSION};`);
    expect(applyConnectRevision(once, NEGOTIATED_PROTOCOL_VERSION)).toBe(once);
  });
  it('committed llms.txt has exactly one revision mention equal to mcp.json protocolVersion', () => {
    expect(llms.match(/MCP revision/g)).toHaveLength(1);
    const mcp = JSON.parse(readFileSync(resolve(ROOT, 'static/.well-known/mcp.json'), 'utf8'));
    expect(llms).toContain(`MCP revision ${mcp.protocolVersion};`);
  });
});
