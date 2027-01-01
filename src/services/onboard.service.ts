import crypto from 'node:crypto';
import { getPrisma } from './prisma.service';
import { ensureRedisConnected } from './redis.service';
import { logger } from '../config/logger';

// ---------------------------------------------------------------------------
// Rate limiting — 5 submissions per IP per hour (§6.12)
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_SEC = 3600;

export async function checkIpRateLimit(
  ip: string,
): Promise<{ allowed: boolean; retryAfter?: number }> {
  const key = `onboard:ratelimit:${ip}`;

  try {
    const r = await ensureRedisConnected();
    const count = await r.incr(key);

    if (count === 1) {
      await r.expire(key, RATE_LIMIT_WINDOW_SEC);
    }

    if (count > RATE_LIMIT_MAX) {
      const ttl = await r.ttl(key);
      return { allowed: false, retryAfter: ttl > 0 ? ttl : RATE_LIMIT_WINDOW_SEC };
    }

    return { allowed: true };
  } catch (err) {
    // Onboarding is not a financial path — fail open on Redis error
    logger.warn({ err, ip }, 'Onboard rate limit Redis error, allowing submission');
    return { allowed: true };
  }
}

// ---------------------------------------------------------------------------
// Submission creation — PG transaction with outbox event (§6.12)
// ---------------------------------------------------------------------------

interface SubmissionData {
  company_name: string;
  api_url: string;
  contact_email: string;
  category: string;
  description: string;
  affiliate_program?: string;
  monthly_volume?: string;
  pay_model: string;
  upstream_consent?: string;
}

export async function createSubmission(
  data: SubmissionData,
  ip: string,
): Promise<{ submission_id: string }> {
  const db = getPrisma();
  const submissionId = `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  // Version of the consent text the seller agreed to; only the x402/MPP choice has one.
  const consent = data.pay_model === 'x402_upstream' ? data.upstream_consent || null : null;

  await db.$transaction([
    db.onboardingSubmission.create({
      data: {
        submission_id: submissionId,
        company_name: data.company_name,
        api_url: data.api_url,
        contact_email: data.contact_email,
        category: data.category,
        description: data.description,
        affiliate_program: data.affiliate_program || null,
        monthly_volume: data.monthly_volume || null,
        pay_model: data.pay_model,
        upstream_consent: consent,
        ip_address: ip,
      },
    }),
    db.outbox.create({
      data: {
        event_type: 'form_submission',
        payload: {
          submission_id: submissionId,
          company_name: data.company_name,
          api_url: data.api_url,
          contact_email: data.contact_email,
          category: data.category,
          pay_model: data.pay_model,
          upstream_consent: consent,
        },
      },
    }),
  ]);

  return { submission_id: submissionId };
}

// ---------------------------------------------------------------------------
// Open submissions per contact e-mail (ONBOARD-1207 ruling-1)
// ---------------------------------------------------------------------------

export const ONBOARD_OPEN_MAX_PER_CONTACT = 3;

export interface OpenSubmission {
  submission_id: string;
  api_url: string;
}

/** Rows of this contact still in review (pending or waitlisted), e-mail compared case-insensitively. */
export async function findOpenSubmissions(email: unknown): Promise<OpenSubmission[]> {
  if (typeof email !== 'string') return [];
  const trimmed = email.trim();
  if (trimmed === '') return [];
  const rows = await getPrisma().onboardingSubmission.findMany({
    where: {
      status: { in: ['pending', 'waitlisted'] },
      contact_email: { equals: trimmed, mode: 'insensitive' },
    },
    select: { submission_id: true, api_url: true },
    orderBy: { created_at: 'asc' },
  });
  return rows;
}

/** Lower-case host, no fragment, one trailing slash of the path dropped; unparsable values compare trimmed. */
export function normalizeApiUrl(u: unknown): string {
  if (typeof u !== 'string') return '';
  const t = u.trim();
  try {
    const url = new URL(t);
    url.hash = '';
    if (url.pathname.endsWith('/')) url.pathname = url.pathname.slice(0, -1);
    return url.href;
  } catch {
    return t;
  }
}
