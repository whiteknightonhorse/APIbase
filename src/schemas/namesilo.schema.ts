import { z, type ZodSchema } from 'zod';

const domainCheck = z
  .object({
    domains: z
      .string()
      .min(3)
      .describe(
        'Comma-separated domain names to check availability (e.g. "example.com,mysite.io,startup.dev")',
      ),
  })
  .strip();

const getPrices = z
  .object({
    tld: z
      .string()
      .optional()
      .describe('Optional TLD to filter (e.g. "com", "io"). Omit for all popular TLDs'),
  })
  .strip();

export const namesiloSchemas: Record<string, ZodSchema> = {
  'namesilo.domain_check': domainCheck,
  'namesilo.get_prices': getPrices,
};
