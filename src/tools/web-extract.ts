import { z } from 'zod';
import { publicWebUrl } from '../providers/9router/tools.js';
import type { RouterTools } from '../providers/9router/tools.js';
import { defineTool } from './definition.js';
import { cancelledResearch } from '../providers/research-http.js';
import type { ToolFailure } from './contracts.js';
import { researchError, scopeForResearch, screenResearch, webFailure } from './research-context.js';
import type { ResearchContext, ResearchExecution } from './research-context.js';

const extractArgs = z.strictObject({ urls: z.array(z.string().max(2_048)).min(1).max(3) });

const outsideTurn: ToolFailure = {
  code: 'denied', message: 'URL chưa xuất hiện trong nguồn được phép đọc ở lượt này.',
};

export function defineWebExtractTool(router: RouterTools, context: ResearchContext, inputUrls: ReadonlySet<string>) {
  const { evidence } = context;
  return defineTool('web_extract', 'Đọc tối đa ba URL từ tin hiện tại, tin được reply trực tiếp khi cần tra web, hoặc kết quả web_search. Trả nội dung trang theo Markdown.', extractArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read', 'billable'],
    resultLimitBytes: 64 * 1024,
    availability: router.canFetch ? undefined : { status: 'unavailable', reason: 'provider_not_configured' },
  },
  async ({ urls }, execution?: ResearchExecution) => {
    const scope = scopeForResearch(context.scope, execution);
    evidence.markAttempted();
    const distinct = new Set<string>();
    const requests = urls.flatMap((input, index) => {
      const url = publicWebUrl(input);
      const key = url ?? input;
      if (distinct.has(key)) return [];
      distinct.add(key);
      return [{ url, position: index + 1 }];
    });
    const results = await Promise.all(requests.map(async ({ url, position }) => {
      const fail = (issue: ToolFailure, allowedUrl?: string, fetchFailed = false) =>
        ({ ok: false as const, position, url: allowedUrl, issue, fetchFailed });
      if (!url || (!inputUrls.has(url) && !evidence.hasSearchUrl(url))) return fail(outsideTurn);
      try {
        const result = await router.fetch(url, scope);
        if (result.status !== 'ok') return fail(webFailure(result), url, true);
        const failure = await screenResearch(result.value, { ...context, scope });
        return failure ? fail(failure, url) : { ok: true as const, value: result.value };
      } catch {
        return fail({ code: 'execution_failed', message: 'Trang chưa trả kết quả.' }, url, true);
      }
    }));
    if (!scope.isAllowed()) return researchError(cancelledResearch);
    const issues: ToolFailure[] = [];
    const pages = results.map(item => {
      if (item.ok) return evidence.add(item.value);
      if (item.fetchFailed && item.url) evidence.markLinkReadFailed(item.url, item.issue.message);
      issues.push({ ...item.issue, message: `URL ${item.position}. ${item.issue.message}` });
      return { position: item.position, url: item.url, code: item.issue.code, error: item.issue.message };
    });
    if (!issues.length) return { status: 'ok', data: { pages } };
    if (issues.length < pages.length) return { status: 'partial', data: { pages }, issues };
    const code = issues.every(issue => issue.code === issues[0]?.code) ? issues[0]?.code : 'unavailable';
    const nextStep = results.some(item => !item.ok && item.fetchFailed) ? ' Có thể nhờ người dùng dán nội dung trang.' : '';
    return { ...researchError({ code: code ?? 'unavailable', message: issues.map(issue => issue.message).join(' ') + nextStep }), pages };
  });
}
