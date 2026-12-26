import { TOOL_DEFINITIONS } from '../mcp/tool-definitions';

/**
 * T-1103: tools that change something outside APIbase (send, create, order). For them "delivered"
 * is the successful provider call, not the response reaching the client. This is the only place
 * that decides it. Shop tools keep their own order/payment rules.
 */
const SIDE_EFFECT_TOOL_IDS: ReadonlySet<string> = new Set(
  TOOL_DEFINITIONS.filter(
    (d) =>
      !d.toolId.startsWith('shop.') &&
      (d.annotations?.destructiveHint === true || d.annotations?.readOnlyHint === false),
  ).map((d) => d.toolId),
);

export function isSideEffectTool(toolId: string | undefined): boolean {
  return toolId !== undefined && SIDE_EFFECT_TOOL_IDS.has(toolId);
}
