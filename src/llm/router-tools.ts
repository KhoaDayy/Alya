import { isIP } from 'node:net';
import { z } from 'zod';
import type { UsageLedger } from '../budget/ledger.js';
import { picosPerUsd } from '../budget/pricing.js';
import { estimateImagePicos, toolRate } from '../budget/tool-pricing.js';
import type { ToolKind } from '../budget/tool-pricing.js';
import type { AssessmentScope } from './jev.js';
import { withAiSlot } from './router.js';

type Turn = AssessmentScope & { userId: string };
type ToolResult<T> = { status: 'ok'; value: T } | { status: 'limit' | 'cancelled' | 'unavailable' };
export type WebSource = { url: string; title: string };
export type GeneratedImage = { buffer: Buffer; mime: 'image/png' | 'image/jpeg'; name: string; altText?: string };

const maxImageBytes = 6 * 1024 * 1024;
const webLimit = 256 * 1024;
const webResponse = z.object({ provider: z.string(), usage: z.unknown().optional() });
const searchHits = z.object({ results: z.array(z.unknown()) });
const hit = z.object({
  url: z.string(), title: z.string().nullish(), snippet: z.string().nullish(), published_at: z.string().nullish(),
});
const page = z.object({
  url: z.string().optional(), title: z.string().nullish(),
  content: z.union([z.string(), z.object({ text: z.string() })]),
});
const images = z.object({ data: z.array(z.object({ b64_json: z.string() })) });
const costUsage = z.object({
  queries_used: z.number().int().min(0).max(1).optional(),
  search_cost_usd: z.number().min(0).optional(),
  fetch_cost_usd: z.number().min(0).optional(),
});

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

function decodingImage(value: string): GeneratedImage | undefined {
  if (!value || value.length > Math.ceil(maxImageBytes / 3) * 4 || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return;
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length > maxImageBytes || buffer.length < 12) return;
  if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    if (buffer.length < 33 || buffer.toString('ascii', 12, 16) !== 'IHDR' ||
        buffer.readUInt32BE(16) > 1024 || buffer.readUInt32BE(20) > 1024) return;
    return { buffer, mime: 'image/png', name: 'alya.png' };
  }
  if (buffer.subarray(0, 3).toString('hex') === 'ffd8ff' && buffer.subarray(-2).toString('hex') === 'ffd9') {
    return { buffer, mime: 'image/jpeg', name: 'alya.jpg' };
  }
}

async function readJson(response: Response, max: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return;
      }
      pieces.push(value);
    }
    return JSON.parse(Buffer.concat(pieces, size).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

type ToolConfig = { searchModel?: string; fetchModel?: string; imageModel?: string };
const failedBeforeWork = new Set([400, 401, 402, 403, 404, 422, 429]);

export function createRouterTools(config: ToolConfig & { baseURL: string; apiKey: string }, ledger: UsageLedger, send = fetch) {
  const base = new URL(config.baseURL.replace(/\/+$/, '') + '/');
  const endpoints: Record<ToolKind, string> = { search: 'search', fetch: 'web/fetch', image: 'images/generations' };
  async function request<T>(kind: ToolKind, model: string | undefined, scope: Turn, args: object, parse: (data: unknown) => {
    value?: T; cost?: number;
  }): Promise<ToolResult<T>> {
    const maximum = model ? toolRate(kind, model) : undefined;
    if (!model || maximum === undefined) return { status: 'unavailable' };
    return withAiSlot(async () => {
      if (!scope.isAllowed()) return { status: 'cancelled' };
      const held = ledger.reserveTool(scope.guildId, scope.userId, kind, model);
      if (held.status !== 'reserved') return { status: held.status === 'limit' ? 'limit' : 'unavailable' };
      try {
        const result = await send(new URL(endpoints[kind], base), {
          method: 'POST', redirect: 'error',
          headers: {
            Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', 'X-9Router-Token-Saver': 'off',
          },
          body: JSON.stringify({ model, ...args }),
          signal: AbortSignal.timeout(kind === 'image' ? 60_000 : 15_000),
        });
        if (!result.ok) {
          if (failedBeforeWork.has(result.status)) ledger.settleTool(held.id, 0);
          await result.body?.cancel();
          return { status: 'unavailable' };
        }
        const data = await readJson(result, kind === 'image' ? 9 * 1024 * 1024 : webLimit);
        const checked = parse(data);
        if (checked.cost === undefined || ledger.settleTool(held.id, checked.cost) !== 'settled') {
          return { status: 'unavailable' };
        }
        if (!scope.isAllowed()) return { status: 'cancelled' };
        return checked.value === undefined ? { status: 'unavailable' } : { status: 'ok', value: checked.value };
      } catch {
        return { status: 'unavailable' };
      }
    });
  }

  function webCost(data: unknown, kind: 'search' | 'fetch', model: string | undefined): number | undefined {
    const parsed = webResponse.safeParse(data);
    if (!parsed.success || !model) return;
    const { provider, usage } = parsed.data;
    if (provider !== (model === 'brave' ? 'brave-search' : model)) return -1;
    if (usage === undefined) return toolRate(kind, model);
    const details = costUsage.safeParse(usage);
    if (!details.success) return -1;
    const usd = kind === 'search' ? details.data.search_cost_usd : details.data.fetch_cost_usd;
    return usd === undefined ? toolRate(kind, model) : Math.round(usd * picosPerUsd);
  }

  return {
    canSearch: Boolean(config.searchModel),
    canFetch: Boolean(config.fetchModel),
    canGenerate: Boolean(config.imageModel),
    search(query: string, scope: Turn, timeRange?: 'day' | 'week' | 'month') {
      return request('search', config.searchModel, scope, {
        query, max_results: 5, search_type: 'web',
        ...(timeRange ? { time_range: timeRange } : {}),
        ...(config.searchModel === 'brave' ? { provider_options: { safesearch: 'strict' } } : {}),
      }, data => {
        const cost = webCost(data, 'search', config.searchModel);
        const parsed = searchHits.safeParse(data);
        const value = parsed.success ? parsed.data.results.slice(0, 5).flatMap(item => {
          const row = hit.safeParse(item);
          if (!row.success) return [];
          const url = publicWebUrl(row.data.url);
          if (!url) return [];
          return [{
            url, title: row.data.title?.slice(0, 180) || new URL(url).hostname,
            snippet: row.data.snippet?.slice(0, 550), publishedAt: row.data.published_at?.slice(0, 64),
          }];
        }) : undefined;
        return { cost, value };
      });
    },
    fetch(url: string, scope: Turn) {
      if (publicWebUrl(url) !== url) return Promise.resolve({ status: 'unavailable' as const });
      return request('fetch', config.fetchModel, scope, { url, format: 'markdown', max_characters: 5_000 }, data => {
        const cost = webCost(data, 'fetch', config.fetchModel);
        const parsed = page.safeParse(data);
        if (!parsed.success) return { cost };
        const content = typeof parsed.data.content === 'string' ? parsed.data.content : parsed.data.content.text;
        if (!content.trim()) return { cost };
        const actual = publicWebUrl(parsed.data.url ?? url);
        if (!actual) return { cost };
        return { cost, value: { url: actual, title: parsed.data.title?.slice(0, 180) || new URL(actual).hostname, content: content.slice(0, 5_000) } };
      });
    },
    generate(prompt: string, scope: Turn) {
      return request('image', config.imageModel, scope, {
        prompt: `Create exactly one image. ${prompt}`, n: 1, size: '1024x1024', response_format: 'b64_json',
      }, data => {
        const parsed = images.safeParse(data);
        if (!parsed.success) return {};
        const count = parsed.data.data.filter(item => item.b64_json).length;
        const first = parsed.data.data[0];
        return { cost: estimateImagePicos(count), value: count === 1 && first ? decodingImage(first.b64_json) : undefined };
      });
    },
  };
}

export type RouterTools = ReturnType<typeof createRouterTools>;
