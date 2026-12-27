/**
 * T-1131 (NIGHT-ONBOARD-1203 ruling-3 Q4): unmet demand for tools withdrawn for a spent quota.
 *
 * A refused call leaves no ledger row, so this is the only trace that carries the provider:
 * Redis hash `quota_refused:<provider>`, field = hashed caller, value = refused calls.
 * scripts/provider-limit-alerts.py reads it for a prepaid balance that is spent, and deletes it
 * when a new exhaustion episode starts. Best effort: never throws, never delays the call.
 */
import { createHash } from 'node:crypto';

export const QUOTA_REFUSED_KEY_PREFIX = 'quota_refused:';
const QUOTA_REFUSED_TTL_S = 90 * 24 * 3600;

/** Request-derived values that can name a caller; each may be absent or of any shape. */
export interface CallerHint {
  authorization?: unknown;
  apiKey?: unknown;
  payer?: unknown;
  ip?: unknown;
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** API key first, then paying wallet, then address. Only a truncated hash is ever stored. */
export function callerIdOf(hint: CallerHint): string {
  const { authorization, apiKey, payer, ip } = hint;
  const bearer =
    typeof authorization === 'string' && authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : undefined;
  const [kind, value] = nonEmpty(bearer)
    ? ['k', bearer]
    : nonEmpty(apiKey)
      ? ['k', apiKey]
      : nonEmpty(payer)
        ? ['w', payer.toLowerCase()]
        : nonEmpty(ip)
          ? ['i', ip]
          : ['u', 'unknown'];
  return `${kind}:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

export function recordQuotaRefusal(provider: string, hint: CallerHint): void {
  void count(`${QUOTA_REFUSED_KEY_PREFIX}${provider}`, callerIdOf(hint)).catch(() => {});
}

async function count(key: string, caller: string): Promise<void> {
  // Loaded on first use: redis.service reads the app config when imported, and this module is
  // reached from provider-health.job through tool-status.stage.
  const { getSharedRedis } = await import('./redis.service');
  const redis = getSharedRedis();
  await redis.hincrby(key, caller, 1);
  await redis.expire(key, QUOTA_REFUSED_TTL_S);
}
