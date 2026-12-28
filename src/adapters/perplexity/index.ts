import { BaseAdapter } from '../base.adapter';
import {
  type ProviderRequest,
  type ProviderRawResponse,
  ProviderErrorCode,
} from '../../types/provider';
import type { PerplexitySearchResponse } from './types';

/**
 * Perplexity Search API adapter (UC-820). Paid per successful request.
 *
 * Supported tools:
 *   perplexity.search -> POST /search (web search only, never a chat/agent model)
 *
 * Auth: Authorization: Bearer <key>.
 */
export class PerplexityAdapter extends BaseAdapter {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    super({ provider: 'perplexity', baseUrl: 'https://api.perplexity.ai', timeoutMs: 15_000 });
    this.apiKey = apiKey;
  }

  protected buildRequest(req: ProviderRequest): {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  } {
    if (req.toolId !== 'perplexity.search') {
      throw {
        code: ProviderErrorCode.INVALID_RESPONSE,
        httpStatus: 502,
        message: `Unsupported tool: ${req.toolId}`,
        provider: this.provider,
        toolId: req.toolId,
        durationMs: 0,
      };
    }
    const params = req.params as Record<string, unknown>;
    // search_type is never sent: the default (web) is the only priced variant sold here.
    const body: Record<string, unknown> = {
      query: params.query,
      max_results: params.max_results ?? 10,
      max_tokens_per_page: params.max_tokens_per_page ?? 1024,
    };
    for (const key of [
      'country',
      'search_domain_filter',
      'search_language_filter',
      'search_recency_filter',
      'search_after_date_filter',
      'search_before_date_filter',
    ]) {
      if (params[key] !== undefined) body[key] = params[key];
    }

    return {
      url: `${this.baseUrl}/search`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    };
  }

  protected parseResponse(raw: ProviderRawResponse): unknown {
    const body = raw.body as unknown as PerplexitySearchResponse;
    if (!Array.isArray(body?.results)) {
      throw {
        code: ProviderErrorCode.INVALID_RESPONSE,
        httpStatus: 502,
        message: 'Perplexity returned no results array',
        provider: this.provider,
        toolId: 'perplexity.search',
        durationMs: raw.durationMs,
      };
    }
    return {
      results: body.results.map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        date: r.date ?? null,
        last_updated: r.last_updated ?? null,
      })),
      count: body.results.length,
    };
  }
}
