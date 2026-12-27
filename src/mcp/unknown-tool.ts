/**
 * T-1049 (MARKET-SIGNALS-1214): tools/call of a name that is not a registered tool answers with
 * the stable code UNKNOWN_TOOL_ID, the same code apibase.call uses for an unknown tool_id.
 *
 * The SDK handler answers such a call with the free text "MCP error -32602: Tool X not found".
 * This wraps it the way withListView wraps tools/list: the name is looked up in the full map of
 * registered tools (the alias resolver of src/mcp/server.ts has already rewritten legacy names);
 * a registered tool goes to the inner handler unchanged, an unknown one gets the refusal result
 * of apibase-call.ts. No pipeline runs, so nothing is charged, no 402 is minted and no ledger row
 * is written. No fuzzy match, no fallback to another tool.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APIBASE_CALL_NAMES, refusalToolResult } from './apibase-call';
import { TOOL_NAME_ALIASES } from './tool-alias-resolver';
import { TOOL_DEFINITIONS } from './tool-definitions';
import { noteQuotaRefusal } from '../pipeline/stages/tool-status.stage';
import type { CallerHint } from '../services/quota-demand.service';

type Handler = (request: unknown, extra: unknown) => Promise<Record<string, unknown>>;

/**
 * T-1131: a withdrawn tool is not registered, so its call never reaches the pipeline. Count it here:
 * a direct call of an unregistered name, or apibase.call with such a target.
 */
function noteWithdrawnCall(
  name: string,
  args: unknown,
  registered: boolean,
  caller: CallerHint,
): void {
  let target: unknown = registered ? undefined : name;
  if (APIBASE_CALL_NAMES.has(name)) {
    target =
      typeof args === 'object' && args !== null
        ? (args as { tool_id?: unknown }).tool_id
        : undefined;
  }
  if (typeof target !== 'string') return;
  const wanted = TOOL_NAME_ALIASES.get(target) ?? target;
  const def = TOOL_DEFINITIONS.find((d) => d.toolId === wanted || d.mcpName === wanted);
  if (!def) return;
  try {
    noteQuotaRefusal(def.toolId, caller);
  } catch {
    // measurement only: the answer to the caller does not depend on it
  }
}

export function withUnknownToolAnswer(
  server: McpServer,
  requestId: string,
  caller: CallerHint = {},
): McpServer {
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, Handler> })
    ._requestHandlers;
  const holder = server as unknown as { _registeredTools: Record<string, unknown> };
  const inner = handlers.get('tools/call');
  if (!inner) return server;
  handlers.set('tools/call', (request, extra) => {
    const params: unknown = (request as { params?: unknown } | null)?.params;
    const name: unknown =
      typeof params === 'object' && params !== null
        ? (params as { name?: unknown }).name
        : undefined;
    const registered =
      typeof name === 'string' &&
      Object.prototype.hasOwnProperty.call(holder._registeredTools, name);
    if (typeof name === 'string') {
      noteWithdrawnCall(name, (params as { arguments?: unknown }).arguments, registered, caller);
    }
    if (typeof name === 'string' && !registered) {
      return Promise.resolve(
        refusalToolResult(
          {
            error_code: 'UNKNOWN_TOOL_ID',
            message: `Unknown tool: ${name}.`,
            next_step: 'Call apibase.discover to find a tool id.',
          },
          requestId,
          'unknown_tool',
        ),
      );
    }
    return inner(request, extra);
  });
  return server;
}
