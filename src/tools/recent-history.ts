import { z } from 'zod';
import { defineTool } from './definition.js';
import { calendarDate } from '../discord/local-time.js';
import type { ChatTool } from './definition.js';
import { historyDenied } from './state-policy.js';

export function defineRecentHistoryTool(read: (since: number, before: number) => unknown, timestamp: number, canRead = () => true): ChatTool {
  return defineTool('recent_history', 'Đọc tối đa 25 tin trong kênh hiện tại. Mặc định lấy từ đầu ngày Việt Nam.', z.strictObject({
    date: z.iso.date().optional().describe('Một ngày cụ thể theo giờ Việt Nam.'),
    hours: z.number().int().min(1).max(168).optional().describe('Khoảng giờ lùi từ thời điểm hỏi.'),
  }), {
    turns: ['discord'],
    permissions: ['read_archive'],
    effects: ['read'],
    resultLimitBytes: 32 * 1024,
  }, ({ date, hours }) => {
    if (!canRead()) return historyDenied();
    const start = Date.parse(`${date ?? calendarDate(timestamp).date}T00:00:00+07:00`);
    if (date) return read(start, Math.min(start + 86_400_000 - 1, timestamp - 1));
    return read(hours ? timestamp - hours * 3_600_000 : start, timestamp - 1);
  });
}

export function defineReportRecentHistoryTool(
  read: (since: number) => unknown,
  start: (hours?: number) => number,
  previous?: number,
  canRead = () => true,
): ChatTool {
  return defineTool(
    'recent_history',
    'Đọc tối đa 25 tin lưu mới nhất trong kênh nhận báo cáo, dùng để tóm tắt.',
    z.strictObject({
      hours: z.number().int().min(1).max(168).optional().describe('Khoảng thời gian lùi theo giờ.'),
      window: z.enum(['since_last_report', 'today']).optional().describe('Mặc định từ lần báo cáo trước. Dùng today nếu được yêu cầu tổng hợp cả ngày.'),
    }), {
      turns: ['heartbeat'],
      permissions: ['read_archive'],
      effects: ['read'],
      resultLimitBytes: 32 * 1024,
    },
    ({ hours, window }) => {
      if (!canRead()) return historyDenied();
      const since = hours === undefined && window !== 'today' && previous !== undefined ? previous + 1 : start(hours);
      return read(since);
    },
  );
}
