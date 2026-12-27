import { BaseAdapter } from '../base.adapter';
import type { ProviderRequest, ProviderRawResponse } from '../../types/provider';

export class NameSiloAdapter extends BaseAdapter {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    super({ provider: 'namesilo', baseUrl: 'https://www.namesilo.com', maxRetries: 1 });
    this.apiKey = apiKey;
  }

  buildRequest(req: ProviderRequest): {
    url: string;
    method: string;
    headers: Record<string, string>;
  } {
    const params = (req.params ?? {}) as Record<string, unknown>;
    const base = 'https://www.namesilo.com/api';
    const qs = `version=1&type=json&key=${this.apiKey}`;

    switch (req.toolId) {
      case 'namesilo.domain_check': {
        const domains = String(params.domains ?? '');
        return {
          url: `${base}/checkRegisterAvailability?${qs}&domains=${encodeURIComponent(domains)}`,
          method: 'GET',
          headers: {},
        };
      }

      case 'namesilo.get_prices': {
        return { url: `${base}/getPrices?${qs}`, method: 'GET', headers: {} };
      }

      default:
        throw new Error(`Unknown tool: ${req.toolId}`);
    }
  }

  parseResponse(raw: ProviderRawResponse, req: ProviderRequest): ProviderRawResponse {
    const body = typeof raw.body === 'string' ? JSON.parse(raw.body) : raw.body;
    const reply = body?.reply;

    if (!reply || (reply.code && reply.code !== 300)) {
      return {
        ...raw,
        status: 502,
        body: { error: reply?.detail ?? 'NameSilo request failed', code: reply?.code },
      };
    }

    if (req.toolId === 'namesilo.domain_check') {
      const available = reply.available
        ? Array.isArray(reply.available)
          ? reply.available
          : [reply.available]
        : [];
      const unavailable = reply.unavailable
        ? Array.isArray(reply.unavailable)
          ? reply.unavailable
          : [reply.unavailable]
        : [];
      return {
        ...raw,
        body: {
          available: available.map((d: Record<string, unknown>) => ({
            domain: d.domain,
            price_usd: d.price,
            renew_usd: d.renew,
            premium: d.premium === 1,
          })),
          unavailable: unavailable.map((d: unknown) =>
            typeof d === 'string' ? d : (d as Record<string, unknown>).domain,
          ),
        },
      };
    }

    if (req.toolId === 'namesilo.get_prices') {
      const prices: Record<string, unknown>[] = [];
      const popular = [
        'com',
        'net',
        'org',
        'io',
        'dev',
        'app',
        'ai',
        'co',
        'xyz',
        'me',
        'info',
        'biz',
        'pro',
        'tech',
        'online',
        'store',
        'site',
      ];
      for (const tld of popular) {
        const t = reply[tld];
        if (t) {
          prices.push({
            tld: `.${tld}`,
            register_usd: t.registration,
            renew_usd: t.renew,
            transfer_usd: t.transfer,
          });
        }
      }
      return {
        ...raw,
        body: {
          prices,
          tld_count: Object.keys(reply).filter((k) => k !== 'code' && k !== 'detail').length,
        },
      };
    }

    return raw;
  }
}
