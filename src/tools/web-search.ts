import { z } from 'zod';
import type { RouterTools } from '../providers/9router/tools.js';
import { defineTool } from './definition.js';
import { cancelledResearch } from '../providers/research-http.js';
import { researchError, scopeForResearch, screenResearch, webFailure } from './research-context.js';
import type { ResearchContext, ResearchExecution } from './research-context.js';

const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(300).describe('Cụm từ tìm kiếm. Không đưa dữ liệu riêng tư vào truy vấn.'),
  time_range: z.enum(['day', 'week', 'month']).optional().describe('Chọn day khi cần tìm tin hôm nay hoặc mới nhất.'),
});

export function defineWebSearchTool(router: RouterTools, context: ResearchContext) {
  const { evidence } = context;
  return defineTool('web_search', 'Tìm nguồn trên web. Trả về tiêu đề, URL, đoạn trích và ngày đăng nếu có.', searchArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 24 * 1024,
    availability: router.canSearch ? undefined : { status: 'unavailable', reason: 'provider_not_configured' },
  },
  async ({ query, time_range }, execution?: ResearchExecution) => {
    const scope = scopeForResearch(context.scope, execution);
    evidence.markAttempted();
    const result = await router.search(query, scope, time_range);
    if (result.status !== 'ok') return researchError(webFailure(result));
    const results = result.value;
    const issues = [...(result.issues ?? [])];
    let safe = results;
    if (results.length) {
      const failure = await screenResearch(results, { ...context, scope });
      if (failure?.code === 'blocked') {
        safe = [];
        for (const hit of results) {
          const rejected = await screenResearch(hit, { ...context, scope });
          if (rejected) issues.push(rejected);
          else safe.push(hit);
        }
        if (!safe.length) return researchError(failure);
      } else if (failure) {
        return researchError(failure);
      }
    }
    if (!scope.isAllowed()) return researchError(cancelledResearch);
    const data = { results: safe.map(evidence.addSearchHit) };
    return issues.length ? { status: 'partial', data, issues } : { status: 'ok', data };
  });
}
