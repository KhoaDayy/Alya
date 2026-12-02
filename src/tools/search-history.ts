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
export type HistoryRange = { since?: number; until?: number };

export function defineHistoryTool(search: (query: string, range: HistoryRange) => unknown, canRead = () => true): ChatTool {
  return defineTool('search_history', 'Tìm tin lưu trong 90 ngày của đúng kênh hiện tại, có thể giới hạn theo ngày.', historyArgs, {
    turns: ['discord', 'heartbeat'],
    permissions: ['read_archive'],
    effects: ['read'],
    resultLimitBytes: 16 * 1024,
  },
    ({ query, after, before }) => {
      if (!canRead()) return historyDenied();
      if (after && before && after > before) {
        return stateToolError('invalid_args', 'Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.');
      }
      return search(query, {
        since: after ? Date.parse(`${after}T00:00:00+07:00`) : undefined,
        until: before ? Date.parse(`${before}T00:00:00+07:00`) + 86_400_000 : undefined,
      });
    });
}
