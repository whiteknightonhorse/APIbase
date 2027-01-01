import type { CallerHint } from '../services/quota-demand.service';
import type { PipelineContext } from './types';

/** T-1131: who is calling, for the refused-call count. A prefetch of our own is no demand. */
export function callerHintOf(ctx: PipelineContext): CallerHint | undefined {
  if (typeof ctx.requestId === 'string' && ctx.requestId.startsWith('prefetch-')) return undefined;
  return {
    agentId: ctx.agentId,
    payer: ctx.x402Payer ?? ctx.mppPayer,
    ip: ctx.clientIp,
  };
}
