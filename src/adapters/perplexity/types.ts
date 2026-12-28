export interface PerplexitySearchResult {
  title: string;
  url: string;
  snippet: string;
  date?: string | null;
  last_updated?: string | null;
}

export interface PerplexitySearchResponse {
  id?: string;
  results?: PerplexitySearchResult[];
}
