import { z } from 'zod';
import { defineTool } from './definition.js';

const historyArgs = z.strictObject({
  hours: z.number().int().min(1).max(168).optional().describe('Khoảng thời gian lùi theo giờ.'),
});

export function defineHeartbeatActivityTool(
  isAllowed: () => boolean,
  start: (hours?: number) => number,
  countsSince: (since: number) => { blocks?: number; chatErrors?: number; heartbeatErrors: number },
) {
  return defineTool('heartbeat_activity', 'Đọc số lần chặn 18+, lỗi chat và lỗi heartbeat trong kênh báo cáo.', historyArgs, ({ hours }) => {
    if (!isAllowed()) return { error: 'Lượt chạy đã được dừng.' };
    return countsSince(start(hours));
  });
}
