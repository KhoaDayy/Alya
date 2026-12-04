import { isIP } from 'node:net';
import { z } from 'zod';
import { picosPerUsd } from '../../budget/pricing.js';
import { toolRate } from '../../budget/tool-pricing.js';
import type { WebToolKind } from '../../budget/tool-pricing.js';
import type { RouterToolRequest, ToolScope } from './tool-request.js';
import { missingResearchData } from '../research-http.js';

export type WebSource = { url: string; title: string };
type SearchHit = WebSource & { snippet?: string; publishedAt?: string };

const webResponse = z.object({ provider: z.string().optional(), usage: z.unknown().optional() });
const searchHits = z.object({ results: z.array(z.unknown()) });
const hit = z.object({
  url: z.string(), title: z.string().nullish(), snippet: z.string().nullish(), published_at: z.string().nullish(),
});
const page = z.object({
  url: z.string().optional(), title: z.string().nullish(),
  content: z.union([z.string(), z.object({ text: z.string() })]),
});
const costUsd = z.number().min(0).nullish();
const costUsage = {
  search: z.object({ search_cost_usd: costUsd }).transform(usage => usage.search_cost_usd),
  fetch: z.object({ fetch_cost_usd: costUsd }).transform(usage => usage.fetch_cost_usd),
};

export function publicWebUrl(input: string): string | undefined {
  if (input.length > 2_048 || !URL.canParse(input)) return;
  const url = new URL(input);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      isIP(host.replace(/^\[|\]$/g, '')) || !/\.[a-z][a-z0-9-]+$/i.test(host) ||
      /\.(?:local|localhost|internal|intranet|lan|corp|home|test|invalid|onion)$/i.test(host)) return;
  url.hostname = host;
  url.hash = '';
  return url.href;
}

function webCost(data: unknown, kind: WebToolKind, directModel: string | undefined): number | undefined {
  const parsed = webResponse.safeParse(data);
  if (!parsed.success) return;
  const { provider, usage } = parsed.data;
  const providerModel = provider === 'brave-search' ? 'brave' : provider;
  const rate = providerModel === undefined ? undefined : toolRate(kind, providerModel);
  if (usage == null) return rate;

  const direct = directModel !== undefined && providerModel === directModel;
  const reported = costUsage[kind].safeParse(usage);
  if (!reported.success) return direct ? -1 : rate;
  const usd = reported.data;
  // Combo members can report zero when their price is unknown.
  return usd == null || usd === 0 && !direct ? rate : Math.round(usd * picosPerUsd);
}

export function createRouterWebEndpoints(config: { searchModel?: string; fetchModel?: string }, request: RouterToolRequest) {
  const searchModel = config.searchModel?.replace(/\/search$/, '');
  const fetchModel = config.fetchModel?.replace(/\/fetch$/, '');
  return {
    search(query: string, scope: ToolScope, timeRange?: 'day' | 'week' | 'month') {
      return request('search', searchModel, scope, {
        query, max_results: 5, search_type: 'web',
        ...(timeRange ? { time_range: timeRange } : {}),
        ...(searchModel === 'brave' ? { provider_options: { safesearch: 'strict' } } : {}),
      }, (data, directModel) => {
        const cost = webCost(data, 'search', directModel);
        const parsed = searchHits.safeParse(data);
        if (!parsed.success) return { cost };
        const results: SearchHit[] = [];
        const seen = new Set<string>();
        let missing = false;
        for (const item of parsed.data.results.slice(0, 5)) {
          const row = hit.safeParse(item);
          const url = row.success ? publicWebUrl(row.data.url) : undefined;
          if (!url || !row.success) {
            missing = true;
            continue;
          }
          if (seen.has(url)) continue;
          seen.add(url);
          results.push({
            url, title: row.data.title?.trim().slice(0, 180) || new URL(url).hostname,
            snippet: row.data.snippet?.slice(0, 550), publishedAt: row.data.published_at?.slice(0, 64),
          });
        }
        return {
          cost, value: results.length || !missing ? results : undefined,
          issues: missing ? [missingResearchData] : undefined,
        };
      });
    },
    fetch(url: string, scope: ToolScope) {
      if (publicWebUrl(url) !== url) return Promise.resolve({ status: 'unavailable' as const });
      return request('fetch', fetchModel, scope, { url, format: 'markdown', max_characters: 5_000 }, (data, directModel) => {
        const cost = webCost(data, 'fetch', directModel);
        const parsed = page.safeParse(data);
        if (!parsed.success) return { cost };
        const content = typeof parsed.data.content === 'string' ? parsed.data.content : parsed.data.content.text;
        if (!content.trim()) return { cost };
        const actual = publicWebUrl(parsed.data.url ?? url);
        if (!actual) return { cost };
        return { cost, value: { url: actual, title: parsed.data.title?.slice(0, 180) || new URL(actual).hostname, content: content.slice(0, 5_000) } };
      });
    },
  };
}
