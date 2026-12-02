import { z } from 'zod';
import { defineTool } from './definition.js';
import { stateToolError } from './state-policy.js';

const historyArgs = z.strictObject({
  hours: z.number().int().min(1).max(168).optional().describe('Khoảng thời gian lùi theo giờ.'),
});

export function defineHeartbeatActivityTool(
  isAllowed: () => boolean,
  start: (hours?: number) => number,
  countsSince: (since: number) => { blocks?: number; chatErrors?: number; heartbeatErrors: number },
  verifyAccess?: () => Promise<boolean>,
) {
  return defineTool('heartbeat_activity', 'Đọc số lần chặn 18+, lỗi chat và lỗi heartbeat trong kênh báo cáo.', historyArgs, {
    turns: ['heartbeat'],
    permissions: ['read_heartbeat_activity'],
    effects: ['read'],
    resultLimitBytes: 1024,
  }, async ({ hours }) => {
    if (!isAllowed() || (verifyAccess && !await verifyAccess())) {
      return stateToolError('denied', 'Lượt chạy đã được dừng.');
    }
    return countsSince(start(hours));
  });
}
