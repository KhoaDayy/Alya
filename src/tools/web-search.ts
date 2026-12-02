import { z } from 'zod';
import type { RouterTools } from '../providers/9router/tools.js';
import { defineTool } from './definition.js';
import { researchUnavailable as unavailable } from './research-context.js';
import type { ResearchContext } from './research-context.js';

const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(300).describe('Cụm từ tìm kiếm. Không đưa dữ liệu riêng tư vào truy vấn.'),
  time_range: z.enum(['day', 'week', 'month']).optional().describe('Chọn day khi cần tìm tin hôm nay hoặc mới nhất.'),
});

export function defineWebSearchTool(router: RouterTools, { guard, scope, evidence }: ResearchContext) {
  return defineTool('web_search', 'Tìm nguồn trên web. Trả về tiêu đề, URL, đoạn trích và ngày đăng nếu có.', searchArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 24 * 1024,
    availability: router.canSearch ? undefined : { status: 'unavailable', reason: 'provider_not_configured' },
  },
  async ({ query, time_range }) => {
    evidence.markAttempted();
    const result = await router.search(query, scope, time_range);
    if (result.status !== 'ok') return { error: unavailable };
    if (await guard.screen(JSON.stringify(result.value), 'tool result', scope) !== 'safe') return { error: unavailable };
    return { results: result.value.map(evidence.add) };
  });
}
