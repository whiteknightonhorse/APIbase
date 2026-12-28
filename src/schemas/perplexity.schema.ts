import { z, type ZodSchema } from 'zod';

const queryText = z.string().min(1).max(2000);
const usDate = z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/, 'MM/DD/YYYY');

const search = z
  .object({
    query: z
      .union([queryText, z.array(queryText).min(1).max(5)])
      .describe('Search query, or an array of 1-5 queries answered in one call (one price)'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Maximum results across all queries (default 10, max 20)'),
    max_tokens_per_page: z
      .number()
      .int()
      .min(1)
      .max(4096)
      .optional()
      .describe('Maximum snippet tokens per result page (default 1024, max 4096)'),
    country: z
      .string()
      .length(2)
      .optional()
      .describe('ISO 3166-1 alpha-2 country code to localise results (e.g. US, DE)'),
    search_domain_filter: z
      .array(z.string().min(1).max(253))
      .max(20)
      .optional()
      .describe('Domains to include; prefix a domain with "-" to exclude it'),
    search_language_filter: z
      .array(z.string().length(2))
      .max(20)
      .optional()
      .describe('ISO 639-1 language codes of the results (e.g. ["en","fr"])'),
    search_recency_filter: z
      .enum(['hour', 'day', 'week', 'month', 'year'])
      .optional()
      .describe('Only results from this recent period; not combinable with date filters'),
    search_after_date_filter: usDate
      .optional()
      .describe('Only results published after this date (MM/DD/YYYY)'),
    search_before_date_filter: usDate
      .optional()
      .describe('Only results published before this date (MM/DD/YYYY)'),
  })
  .strip();

export const perplexitySchemas: Record<string, ZodSchema> = {
  'perplexity.search': search,
};
