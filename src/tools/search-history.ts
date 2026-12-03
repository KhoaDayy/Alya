import { z } from 'zod';
import { defineTool } from './definition.js';
import type { ChatTool } from './definition.js';
import { historyDenied, stateToolError } from './state-policy.js';

const searchArgs = z.strictObject({
  query: z.string().trim().min(2).max(100).describe('Từ hoặc cụm từ có thể xuất hiện nguyên văn trong tin cũ.'),
});
const historyArgs = searchArgs.extend({
  after: z.iso.date().optional().describe('Ngày bắt đầu tìm, tính cả ngày này theo giờ Việt Nam.'),
  before: z.iso.date().optional().describe('Ngày cuối tìm, tính cả ngày này theo giờ Việt Nam.'),
});
const excerptArgs = z.strictObject({
  anchor: z.uuid().describe('Mã anchor từ kết quả search_history trong chính lượt hiện tại.'),
});
export type HistoryRange = { since?: number; until?: number };
export const searchHistoryDescriptionPrefix = 'Tìm tin lưu trong 90 ngày của đúng kênh hiện tại, có thể giới hạn theo ngày.';

export function defineHistoryTool(
  search: (query: string, range: HistoryRange) => unknown,
  canRead = () => true,
  excerpt?: (anchor: string) => unknown,
): ChatTool {
  const description = searchHistoryDescriptionPrefix;
  const schema = excerpt ? z.union([historyArgs, excerptArgs]) : historyArgs;
  return defineTool('search_history', excerpt ? `${description} Để đọc các tin liền trước và sau một kết quả, gọi lại chỉ với mã anchor được trả trong lượt này. Khi dẫn tin, dùng URL do công cụ trả.` : description, schema, {
    turns: ['discord', 'heartbeat'],
    permissions: ['read_archive'],
    effects: ['read'],
    resultLimitBytes: 16 * 1024,
  },
    (args) => {
      if (!canRead()) return historyDenied();
      if ('anchor' in args) return excerpt?.(args.anchor);
      const { query, after, before } = args;
      if (after && before && after > before) {
        return stateToolError('invalid_args', 'Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.');
      }
      return search(query, {
        since: after ? Date.parse(`${after}T00:00:00+07:00`) : undefined,
        until: before ? Date.parse(`${before}T00:00:00+07:00`) + 86_400_000 : undefined,
      });
    });
}
