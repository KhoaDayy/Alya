import { z } from 'zod';
import { defineTool } from './definition.js';
import { calendarDate } from '../discord/local-time.js';
import type { ChatTool } from './definition.js';

export function defineRecentHistoryTool(read: (since: number, before: number) => unknown, timestamp: number): ChatTool {
  return defineTool('recent_history', 'Đọc tối đa 25 tin trong kênh hiện tại. Mặc định lấy từ đầu ngày Việt Nam.', z.strictObject({
    date: z.iso.date().optional().describe('Một ngày cụ thể theo giờ Việt Nam.'),
    hours: z.number().int().min(1).max(168).optional().describe('Khoảng giờ lùi từ thời điểm hỏi.'),
  }), ({ date, hours }) => {
    const start = Date.parse(`${date ?? calendarDate(timestamp).date}T00:00:00+07:00`);
    if (date) return read(start, Math.min(start + 86_400_000 - 1, timestamp - 1));
    return read(hours ? timestamp - hours * 3_600_000 : start, timestamp - 1);
  });
}
