import { z } from 'zod';
import { publicWebUrl } from '../providers/9router/tools.js';
import type { RouterTools } from '../providers/9router/tools.js';
import { defineTool } from './definition.js';
import { researchUnavailable as unavailable } from './research-context.js';
import type { ResearchContext } from './research-context.js';

const extractArgs = z.strictObject({ urls: z.array(z.string().max(2_048)).min(1).max(3) });

export function defineWebExtractTool(router: RouterTools, { guard, scope, evidence }: ResearchContext, inputUrls: ReadonlySet<string>) {
  return defineTool('web_extract', 'Đọc tối đa ba URL từ tin hiện tại hoặc do web_search trả về. Trả nội dung trang theo Markdown.', extractArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 64 * 1024,
    availability: router.canFetch ? undefined : { status: 'unavailable', reason: 'provider_not_configured' },
  },
  async ({ urls }) => {
    evidence.markAttempted();
    const distinct = [...new Set(urls.map(publicWebUrl))];
    const results = await Promise.all(distinct.map(async url => {
      if (!url || (!inputUrls.has(url) && !evidence.has(url))) return { error: 'URL chưa xuất hiện trong tin hiện tại hoặc kết quả tìm web.' };
      const result = await router.fetch(url, scope);
      if (result.status !== 'ok') return { url, error: unavailable };
      if (await guard.screen(JSON.stringify(result.value), 'tool result', scope) !== 'safe') return { url, error: unavailable };
      return result.value;
    }));
    const pages = results.map(item => 'content' in item && item.content !== undefined ? evidence.add(item) : item);
    return pages.every(item => 'error' in item) ? { error: unavailable, pages } : { pages };
  });
}
