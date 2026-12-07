/**
 * T-1039: the "Connect:" line of static/llms.txt names the MCP spec revision. The value is the
 * constant NEGOTIATED_PROTOCOL_VERSION that gen-discovery also writes to mcp.json (protocolVersion);
 * the line is rewritten in place on every run, so a second run changes nothing.
 */
const CONNECT_PREFIX = '- Connect: POST https://apibase.pro/mcp (MCP Streamable HTTP';

export function applyConnectRevision(llms: string, revision: string): string {
  let found = false;
  const out = llms.split('\n').map((l) => {
    if (!l.startsWith(CONNECT_PREFIX)) return l;
    found = true;
    return `${CONNECT_PREFIX}, MCP revision ${revision}; older revisions accepted: see /.well-known/mcp.json)`;
  });
  if (!found) throw new Error('gen-discovery: llms.txt has no "- Connect: POST" line');
  return out.join('\n');
}
