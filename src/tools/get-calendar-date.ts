import { z } from 'zod';
import { defineTool } from './definition.js';
import { calendarDate } from '../discord/local-time.js';

const calendarArgs = z.strictObject({
  date: z.iso.date().optional().describe('Ngày cụ thể theo YYYY-MM-DD. Mặc định là ngày gửi tin theo giờ Việt Nam.'),
  day_offset: z.number().int().min(-366).max(366).optional().describe('Số ngày cộng vào mốc. Ví dụ: ngày mai là 1.'),
});

export function defineCalendarDateTool(timestamp: number) {
  return defineTool('get_calendar_date', 'Tính ngày và thứ theo lịch Việt Nam.', calendarArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['read'],
    resultLimitBytes: 1024,
  }, ({ date, day_offset }) =>
    calendarDate(timestamp, day_offset, date));
}
