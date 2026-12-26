import { z, type ZodSchema } from 'zod';

const polymarketSearch = z
  .object({
    query: z.string().describe('Search query for prediction markets'),
    category: z
      .enum([
        'politics',
        'crypto',
        'sports',
        'finance',
        'science',
        'culture',
        'geopolitics',
        'iran',
        'economics',
      ])
      .optional()
      .describe('Filter by market category'),
    status: z.enum(['active', 'resolved', 'all']).optional().describe('Filter by market status'),
    sort_by: z
      .enum(['volume', 'newest', 'ending_soon', 'probability_high', 'probability_low'])
      .optional()
      .describe('Sort order for results'),
    limit: z.number().int().max(100).optional().describe('Max number of results (1-100)'),
  })
  .strip();

const polymarketMarketDetail = z
  .object({
    market_id: z.string().describe('Polymarket condition ID or slug'),
    include_orderbook: z.boolean().optional().describe('Include current order book snapshot'),
    include_history: z.boolean().optional().describe('Include recent price history'),
  })
  .strip();

const polymarketPrices = z
  .object({
    token_id: z.string().describe('Polymarket CLOB token ID'),
  })
  .strip();

const polymarketPriceHistory = z
  .object({
    market_id: z.string().describe('Polymarket condition ID'),
    interval: z
      .enum(['1h', '4h', '1d', '1w'])
      .optional()
      .describe('Price data interval for history (1h, 4h, 1d, or 1w)'),
    days: z.number().int().max(365).optional().describe('Number of days of history (1-365)'),
  })
  .strip();

const polymarketGetOrderbook = z
  .object({
    market_id: z.string().describe('Polymarket condition ID'),
    depth: z.number().int().max(50).optional().describe('Number of price levels per side (1-50)'),
  })
  .strip();

const polymarketTrending = z
  .object({
    sort_by: z
      .enum(['volume_24h', 'newest', 'biggest_move', 'ending_soon'])
      .optional()
      .describe('Sort order for trending markets'),
    category: z
      .enum(['politics', 'crypto', 'sports', 'finance', 'science', 'culture', 'geopolitics'])
      .optional()
      .describe('Filter by market category'),
    limit: z.number().int().max(50).optional().describe('Max number of results (1-50)'),
  })
  .strip();

export const polymarketSchemas: Record<string, ZodSchema> = {
  'polymarket.search': polymarketSearch,
  'polymarket.market_detail': polymarketMarketDetail,
  'polymarket.prices': polymarketPrices,
  'polymarket.price_history': polymarketPriceHistory,
  'polymarket.get_orderbook': polymarketGetOrderbook,
  'polymarket.trending': polymarketTrending,
};
